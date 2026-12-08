import type { Address, Hex } from 'viem';

import type { IPredictionsTransfer } from 'lib/miden/db/types';
import * as LockModule from 'lib/perps/lock';
import type { PredictionsSignerPort } from 'lib/predictions/signing';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { RelayConfig } from 'lib/remote-config/schema';

import { buildUsdcxCctpPredictionsArbitrumAdapter } from './usdcx-cctp-arbitrum-adapter';

jest.mock('lib/perps/lock', () => {
  const actual = jest.requireActual<typeof import('lib/perps/lock')>('lib/perps/lock');
  return {
    ...actual,
    withPerpsMutex: jest.fn((key: string, fn: (s: AbortSignal) => Promise<unknown>, timeoutMs?: number) =>
      actual.withPerpsMutex(key, fn, timeoutMs)
    )
  };
});

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
const CALIBUR: Address = '0x6666666666666666666666666666666666666666';
const USDC: Address = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const MESSENGER: Address = '0x2222222222222222222222222222222222222222';
const FORWARDER: Address = '0x3333333333333333333333333333333333333333';
const BRIDGE2: Address = '0x9999999999999999999999999999999999999999';
const JOB_ID: Hex = `0x${'ab'.repeat(32)}`;

const RELAY: RelayConfig = {
  baseUrl: 'https://relay.example',
  executor: EXECUTOR,
  feeRecipient: EXECUTOR,
  calibur: { address: CALIBUR, runtimeHash: `0x${'cc'.repeat(32)}`, domainName: 'Calibur', domainVersion: '1' },
  maxFee: { l1: 5_000_000, l2: 500_000 }
};

const SNAPSHOT = {
  status: 'ready',
  network: 'mainnet',
  geo: { state: 'ready', allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: true } },
  config: {
    version: 1,
    network: 'mainnet',
    'bridge-providers': {
      epoch: {},
      agglayer: {},
      usdcx: { midenDomain: 100, irisUrl: 'https://iris.example' }
    },
    supportedEvmChains: {},
    features: { swap: true, earn: true, nearIntents: true, relayDeposit: true, perps: true, predictions: true },
    relay: RELAY,
    predictions: {
      venue: 'hyperliquid-hip4',
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 5,
      minOrderNotionalUsd: 10,
      termsVersion: '2026-12-01',
      funding: {
        cctp: {
          chainId: 42161,
          usdc: USDC,
          tokenMessengerWithFees: MESSENGER,
          cctpForwarder: FORWARDER,
          bridge2: BRIDGE2,
          hyperEvmDomain: 19,
          relay: RELAY
        }
      }
    }
  }
} as unknown as BridgeConfigSnapshot;

function makeDepositRow(overrides: Partial<IPredictionsTransfer> = {}): IPredictionsTransfer {
  return {
    id: 'pred-cctp-dep-1',
    accountId: 'acc1',
    burnerIndex: 0,
    burnerAddress: BURNER,
    direction: 'deposit',
    rail: 'usdcx-cctp',
    status: 'settling',
    externalId: JOB_ID,
    amountUsd: '50',
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    ...overrides
  };
}

describe('Predictions Arbitrum CCTP adapter (deadlock-free Hop 3 & Spot-first)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('transitions Hop 2 succeeded relay to awaiting-hypercore-sweep and handles Hop 3 normal sweep, closeOnly completion, ledger detection, and 30m timeout', async () => {
    let now = 2_000_000;
    const fetchRelayJobFn = jest.fn(async () => ({ id: JOB_ID, state: 'succeeded' as const, txHash: '0xtx1' as Hex }));
    const fetchClearinghouseState = jest.fn(async () => ({
      marginSummary: { accountValue: '49', totalNtlPos: '0', totalRawUsd: '49', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '49', totalNtlPos: '0', totalRawUsd: '49', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '49',
      assetPositions: [],
      time: 1
    }));
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => []);
    const usdClassTransfer = jest.fn(async () => {});

    const adapter = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(),
        fetchClearinghouseState,
        fetchUserNonFundingLedgerUpdates,
        usdClassTransfer,
        withdraw3: jest.fn()
      },
      signer: {} as PredictionsSignerPort,
      fetchRelayJobFn,
      getNow: () => now
    });

    // Hop 2 -> Hop 3
    const hop2 = await adapter.pollTransferStatus(makeDepositRow(), SNAPSHOT);
    expect(hop2).toMatchObject({
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 2_000_000
    });
    expect(fetchRelayJobFn).toHaveBeenCalledTimes(1);

    // Hop 3 normal mode: bypasses pollRelayJobReadOnly and sweeps Perp -> Spot (`toPerp: false`).
    const hop3Row = makeDepositRow({ substage: 'awaiting-hypercore-sweep', sweepPendingSince: 2_000_000 });
    const hop3Ok = await adapter.pollTransferStatus(hop3Row, SNAPSHOT, { closeOnly: false });
    expect(hop3Ok).toEqual({ status: 'completed', clearSubstage: true });
    expect(fetchRelayJobFn).toHaveBeenCalledTimes(1); // MUST NOT call pollRelayJobReadOnly again!
    expect(usdClassTransfer).toHaveBeenCalledWith(
      'mainnet',
      'acc1',
      0,
      BURNER.toLowerCase(),
      '49',
      false,
      expect.any(AbortSignal)
    );

    // Hop 3 Close-Only with perpWithdrawable > DUST: immediately marks completed without sweeping!
    usdClassTransfer.mockClear();
    const hop3CloseOnly = await adapter.pollTransferStatus(hop3Row, SNAPSHOT, { closeOnly: true });
    expect(hop3CloseOnly).toEqual({ status: 'completed', clearSubstage: true });
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Hop 3 when perpWithdrawable <= DUST & ledger shows completed sweep -> completed!
    fetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1
    });
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      { time: 2_001_000, hash: '0x1', delta: { type: 'usdClassTransfer', usdc: '49', toPerp: false } }
    ] as never);
    expect(await adapter.pollTransferStatus(hop3Row, SNAPSHOT)).toEqual({ status: 'completed', clearSubstage: true });

    // Hop 3 when perpWithdrawable <= DUST & > 30m with no ledger update -> fails terminally!
    now = 2_000_000 + 30 * 60_000 + 1;
    expect(await adapter.pollTransferStatus(hop3Row, SNAPSHOT)).toMatchObject({
      status: 'failed',
      clearSubstage: true
    });
  });

  it('acquires 90_000ms dual lock timeout when credential is undefined and rolls back with unlinked signal on withdraw3 error', async () => {
    const mutexSpy = jest.mocked(LockModule.withPerpsMutex);
    mutexSpy.mockClear();
    const store = {
      add: jest.fn(async () => {}),
      update: jest.fn(async () => {}),
      listNonTerminalByBurner: jest.fn(async () => [])
    };
    const usdClassTransfer = jest.fn(async () => {});
    const withdraw3 = jest.fn(async () => {
      throw new Error('user rejected biometric prompt');
    });

    const adapter = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '20', hold: '0' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({
          marginSummary: { accountValue: '5', totalNtlPos: '0', totalRawUsd: '5', totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: '5', totalNtlPos: '0', totalRawUsd: '5', totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: '5',
          assetPositions: [],
          time: 1
        })),
        fetchUserNonFundingLedgerUpdates: jest.fn(async () => []),
        usdClassTransfer,
        withdraw3
      },
      signer: {} as PredictionsSignerPort,
      transferStore: store,
      getNow: () => 3_000_000
    });

    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '20',
        slippageBps: 50,
        credential: undefined
      })
    ).rejects.toThrow('user rejected biometric prompt');

    // Both outer relay lock AND inner spot lock acquired with 90_000ms when credential === undefined!
    const relayCall = mutexSpy.mock.calls.find(c => c[0].startsWith('predictions-relay:'));
    const spotCall = mutexSpy.mock.calls.find(c => c[0].startsWith('predictions-spot:'));
    expect(relayCall?.[2]).toBe(90_000);
    expect(spotCall?.[2]).toBe(90_000);

    // Deficit 15 moved Spot->Perp, then withdraw3 failed -> rolled back Perp->Spot with fresh undefined signal!
    expect(usdClassTransfer).toHaveBeenNthCalledWith(
      1,
      'mainnet',
      'acc1',
      0,
      BURNER,
      '15',
      true,
      expect.any(AbortSignal)
    );
    expect(usdClassTransfer).toHaveBeenNthCalledWith(2, 'mainnet', 'acc1', 0, BURNER, '15', false, undefined);
  });
});
