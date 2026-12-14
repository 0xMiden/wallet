import type { Address, Hex } from 'viem';

import { ITransactionStatus, type IPredictionsTransfer } from 'lib/miden/db/types';
import { CCTP_CLOSE_ONLY_REFUND_NOTE } from 'lib/perps/funding/cctp-arbitrum-core';
import * as LockModule from 'lib/perps/lock';
import { getStorageProvider } from 'lib/platform/storage-adapter';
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

const mockFetchCctpQuote = () => jest.fn(async () => ({ signedQuote: '0x1234' as Hex, feeTotalAmount: 0n }));
const mockFetchRelayAccount = () =>
  jest.fn(async () => ({
    chainId: 42161,
    address: BURNER,
    mode: 'deduct' as const,
    executor: EXECUTOR,
    feeRecipient: EXECUTOR,
    needsAuthorization: false,
    authorizationNonce: 0,
    salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}` as Hex,
    sequence: 0n,
    feeTokens: [USDC],
    allowedTargets: null,
    relayerFunded: null,
    balances: [{ token: USDC, balance: 0n }]
  }));
const mockFetchRelayQuote = () =>
  jest.fn(async () => ({
    chainId: 42161,
    token: USDC,
    recipient: EXECUTOR,
    fee: 25_000n,
    gas: 120_000n,
    sequence: 0n,
    validUntil: Math.floor(Date.now() / 1000) + 600,
    signature: '0x55' as Hex
  }));
const mockGetRemoteRecipientHex = () => `0x${'00'.repeat(16)}${'12'.repeat(16)}` as Hex;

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
    supportedEvmChains: {
      arbitrum: {
        chainId: 42161,
        bridges: {
          usdcx: {
            domain: 3,
            deposit: { route: 'executor', executorChain: 'ethereum' },
            tokens: { USDC: { contractAddress: USDC } }
          }
        }
      },
      ethereum: {
        chainId: 1,
        bridges: {
          usdcx: {
            domain: 0,
            deposit: { route: 'xreserve', xReserve: EXECUTOR },
            executor: { address: EXECUTOR, handler: EXECUTOR },
            tokens: { USDC: { contractAddress: USDC } }
          }
        }
      }
    },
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
    const emptyClearinghouse = {
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1
    };
    Reflect.deleteProperty(emptyClearinghouse, 'withdrawable');
    fetchClearinghouseState.mockResolvedValue(emptyClearinghouse);
    // Pre-creation, dust, missing-amount, or sub-expected entries keep settling
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: hop3Row.createdAt - 1_000,
        hash: '0xold',
        delta: { type: 'usdClassTransfer', toPerp: false, usdc: '49' }
      },
      { time: 2_001_000, hash: '0xdust', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '0.005' } },
      { time: 2_001_000, hash: '0xnoamt', delta: { type: 'usdClassTransfer', toPerp: false } },
      { time: 2_001_000, hash: '0xempty', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '' } },
      { time: 2_001_000, hash: '0xsmall', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '1' } }
    ] as never);
    expect(await adapter.pollTransferStatus(hop3Row, SNAPSHOT)).toEqual({
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 2_000_000
    });

    // Late observation (>5s after sweep executed at createdAt + 1_000) still finds the ledger entry
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      { time: hop3Row.createdAt + 1_000, hash: '0x1', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '49' } }
    ] as never);
    expect(await adapter.pollTransferStatus(hop3Row, SNAPSHOT)).toEqual({
      status: 'completed',
      clearSubstage: true
    });
    expect(fetchUserNonFundingLedgerUpdates).toHaveBeenLastCalledWith(
      BURNER.toLowerCase(),
      hop3Row.createdAt,
      undefined,
      expect.any(AbortSignal)
    );
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Hop 3 when perpWithdrawable <= DUST & ledger shows completed sweep -> completed!
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      { time: 2_001_000, hash: '0x1', delta: { type: 'usdClassTransfer', toPerp: false, usdc: '49' } }
    ] as never);
    expect(await adapter.pollTransferStatus({ ...hop3Row, sweepPendingSince: undefined }, SNAPSHOT)).toEqual({
      status: 'completed',
      clearSubstage: true
    });
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Hop 3 when perpWithdrawable <= DUST & > 30m with no ledger update -> fails terminally while preserving substage!
    now = 2_000_000 + 30 * 60_000 + 1;
    const timedOutHop3 = await adapter.pollTransferStatus(hop3Row, SNAPSHOT);
    expect(timedOutHop3).toMatchObject({
      status: 'failed',
      substage: 'awaiting-hypercore-sweep'
    });
    expect(timedOutHop3.clearSubstage).toBeUndefined();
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
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayAccount: mockFetchRelayAccount(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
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

  it('covers Hop 3 ignore/settling paths, withdraw validation, ambiguous errors, rollback failure, and happy path', async () => {
    const store = {
      add: jest.fn(async () => {}),
      update: jest.fn(async () => {}),
      listNonTerminalByBurner: jest.fn(async () => [])
    };
    const fetchClearinghouseState = jest.fn(async () => ({
      marginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '25',
      assetPositions: [],
      time: 1
    }));
    const fetchSpotClearinghouseState = jest.fn(async () => ({
      balances: [{ coin: 'USDC', token: 0, total: '10', hold: '0' }]
    }));
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => [
      { time: 990_000, hash: '0x0', delta: { type: 'usdClassTransfer', usdc: '49', toPerp: false } }, // too old (< createdAt)
      { time: 2_001_000, hash: '0x1', delta: { type: 'usdClassTransfer', usdc: '49', toPerp: true } }, // wrong dir
      { time: 2_001_000, hash: '0x2', delta: { type: 'usdClassTransfer', usdc: '0.001', toPerp: false } } // dust
    ]);
    const usdClassTransfer = jest.fn(async () => {});
    const withdraw3 = jest.fn(async () => {});

    const fetchRelayJobFn = jest.fn(async () => ({ id: JOB_ID, state: 'succeeded' as const, txHash: '0xtx2' as Hex }));
    const estimateBurnFee = jest.fn(async () => ({
      outcome: 'measured' as const,
      faucetId: '0xfaucet',
      reserve: 1000n,
      scope: 'single' as const
    }));

    const adapter = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState,
        fetchClearinghouseState,
        fetchUserNonFundingLedgerUpdates: fetchUserNonFundingLedgerUpdates as never,
        usdClassTransfer,
        withdraw3
      },
      signer: {} as PredictionsSignerPort,
      transferStore: store,
      fetchRelayJobFn,
      estimateBurnFee: estimateBurnFee as never,
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayAccount: mockFetchRelayAccount(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
      getNow: () => 2_050_000
    });

    // Non-sweep substage falls through to pollRelayJobReadOnly
    const nonSweep = await adapter.pollTransferStatus(
      makeDepositRow({ status: 'settling', substage: 'bridging' as never }),
      SNAPSHOT
    );
    expect(nonSweep).toMatchObject({ status: 'settling', substage: 'awaiting-hypercore-sweep' });

    // Withdraw, Close-Only refund, restored row, pending relay job, and failed relay job outcomes
    expect(
      await adapter.pollTransferStatus(makeDepositRow({ direction: 'withdraw', status: 'settling' }), SNAPSHOT)
    ).toMatchObject({ status: 'completed', clearSubstage: true });

    expect(
      await adapter.pollTransferStatus(
        makeDepositRow({
          status: 'settling',
          errorMessage: CCTP_CLOSE_ONLY_REFUND_NOTE
        }),
        SNAPSHOT
      )
    ).toMatchObject({ status: 'refunded', clearSubstage: true });

    expect(
      await adapter.pollTransferStatus(makeDepositRow({ status: 'restored', restoredFromBackup: true }), SNAPSHOT)
    ).toMatchObject({ status: 'completed', clearSubstage: true });

    fetchRelayJobFn.mockResolvedValueOnce({ id: JOB_ID, state: 'pending' } as never);
    expect(await adapter.pollTransferStatus(makeDepositRow({ status: 'settling' }), SNAPSHOT)).toMatchObject({
      status: 'settling'
    });

    fetchRelayJobFn.mockResolvedValueOnce({ id: JOB_ID, state: 'failed' } as never);
    expect(await adapter.pollTransferStatus(makeDepositRow({ status: 'settling' }), SNAPSHOT)).toMatchObject({
      status: 'failed',
      clearSubstage: true
    });

    fetchRelayJobFn.mockResolvedValueOnce({ id: JOB_ID, state: 'failed' } as never);
    const restoredFailedSweep = await adapter.pollTransferStatus(
      makeDepositRow({ status: 'restored', restoredFromBackup: true, substage: 'awaiting-hypercore-sweep' }),
      SNAPSHOT
    );
    expect(restoredFailedSweep.status).toBe('failed');
    expect(restoredFailedSweep.clearSubstage).toBeUndefined();

    // isAvailable, quoteDeposit, quoteWithdraw validation & success paths
    expect(adapter.isAvailable(SNAPSHOT, 'deposit')).toBe(true);
    expect(adapter.isAvailable(SNAPSHOT, 'withdraw')).toBe(true);
    expect(adapter.isAvailable({ ...SNAPSHOT, config: null } as never, 'withdraw')).toBe(false);

    expect(
      await adapter.quoteDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '50',
        burnerActivated: true
      })
    ).toMatchObject({ rail: 'usdcx-cctp', direction: 'deposit', activationFeeUsd: '0' });

    expect(
      await adapter.quoteDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '50',
        burnerActivated: false
      })
    ).toMatchObject({ activationFeeUsd: '1', estimatedNetUsd: '48.975' });

    await expect(
      adapter.quoteDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '1.5',
        burnerActivated: true
      })
    ).rejects.toThrow(RangeError);

    estimateBurnFee.mockResolvedValueOnce({ outcome: 'failed', failure: 'no notes' } as never);
    await expect(
      adapter.quoteDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '10',
        burnerActivated: true
      })
    ).rejects.toThrow(/Unable to estimate Miden USDCx burn fee/);

    expect(
      await adapter.quoteWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '10'
      })
    ).toMatchObject({
      rail: 'usdcx-cctp',
      direction: 'withdraw',
      estimatedNetUsd: '8.975'
    });
    await expect(
      adapter.quoteWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '2'
      })
    ).rejects.toThrow(RangeError);

    // Hop 3 with <= DUST perp withdrawable and non-qualifying ledger updates stays settling before 30m timeout
    fetchClearinghouseState.mockResolvedValueOnce({
      marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '0',
      assetPositions: [],
      time: 1
    });
    const stillSettling = await adapter.pollTransferStatus(
      makeDepositRow({ substage: 'awaiting-hypercore-sweep', sweepPendingSince: 2_000_000 }),
      SNAPSHOT
    );
    expect(stillSettling).toMatchObject({
      status: 'settling',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 2_000_000
    });

    // Withdraw validation: < min, active transfer, insufficient balance
    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '2.4',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(RangeError);

    store.listNonTerminalByBurner.mockResolvedValueOnce([{ id: 'existing' }] as never);
    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(/already active/i);

    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '100',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(/Insufficient HyperCore USDC/i);

    // Ambiguous network error on withdraw3 does NOT rollback or mark failed
    withdraw3.mockRejectedValueOnce(new Error('HTTP 429 rate limited'));
    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '30',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(/429/);
    expect(usdClassTransfer).toHaveBeenCalledTimes(1); // only forward move, no rollback

    // Rollback throwing does not mask the original definite withdraw3 error
    usdClassTransfer.mockClear();
    usdClassTransfer.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('rollback failed'));
    withdraw3.mockRejectedValueOnce(new Error('Invalid signature'));
    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '30',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow('Invalid signature');

    // Happy path with perpWithdrawable >= gross (no usdClassTransfer required) and 15_000ms lock timeout
    usdClassTransfer.mockClear();
    const ok = await adapter.executeWithdraw({
      snapshot: SNAPSHOT,
      accountPublicKey: 'acc1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '10',
      slippageBps: 50,
      credential: {} as never
    });
    expect(ok.transfer.status).toBe('submitted');
    expect(usdClassTransfer).not.toHaveBeenCalled();
    expect(ok.transfer.expectedNetUsd).toBe('9');
  });

  it('rolls back 429 Spot-first deficit across restarts and clears on definite/submitted outcomes', async () => {
    let now = 2_000_000;
    let storedRows: IPredictionsTransfer[] = [];
    const transferStore = {
      add: jest.fn(async (row: IPredictionsTransfer) => {
        storedRows.push(row);
      }),
      update: jest.fn(async (id: string, patch: Partial<IPredictionsTransfer>) => {
        storedRows = storedRows.map(r => (r.id === id ? { ...r, ...patch } : r));
      }),
      listNonTerminalByBurner: jest.fn(async () => [])
    };

    const fetchClearinghouseState = jest.fn(async () => ({
      marginSummary: { accountValue: '1', totalNtlPos: '0', totalRawUsd: '1', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '1', totalNtlPos: '0', totalRawUsd: '1', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '1',
      assetPositions: [],
      time: 1
    }));
    const fetchSpotClearinghouseState = jest.fn(async () => ({
      balances: [{ coin: 'USDC', token: 0, total: '10', hold: '0' }]
    }));
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => []);
    const usdClassTransfer = jest.fn(async () => {});
    const withdraw3 = jest.fn(async () => {});
    const readRelayAccountFn = jest.fn(async () => ({
      mode: 'deduct' as const,
      balances: [{ token: USDC, balance: 0n }],
      needsAuthorization: false,
      sequence: 0n
    }));

    const adapter1 = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState,
        fetchClearinghouseState,
        fetchUserNonFundingLedgerUpdates: fetchUserNonFundingLedgerUpdates as never,
        usdClassTransfer,
        withdraw3
      },
      signer: {} as PredictionsSignerPort,
      transferStore,
      readRelayAccountFn: readRelayAccountFn as never,
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
      getNow: () => now
    });

    // Ambiguous 429 Spot-first withdraw3 + 120s negative ledger reconciliation on a FRESH adapter instance rolls back persisted perpDeficit.
    now = 3_000_000;
    usdClassTransfer.mockClear();
    fetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '25',
      assetPositions: [],
      time: 1
    });
    withdraw3.mockRejectedValueOnce(new Error('HTTP 429 rate limited'));
    await expect(
      adapter1.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '30',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(/429/);

    expect(storedRows).toHaveLength(1);
    const pendingWithdrawRow = storedRows[0]!;
    expect(usdClassTransfer).toHaveBeenCalledTimes(1); // 5 moved Spot->Perp, no immediate rollback on 429

    // Fresh adapter instance after 120s with withdrawable clamped to 3 (< 5 deficit) and no withdrawal on ledger:
    now = 3_125_000;
    usdClassTransfer.mockClear();
    fetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '3', totalNtlPos: '0', totalRawUsd: '3', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '3', totalNtlPos: '0', totalRawUsd: '3', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '3',
      assetPositions: [],
      time: 1
    });
    fetchUserNonFundingLedgerUpdates.mockResolvedValue([]);

    const adapter2 = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState,
        fetchClearinghouseState,
        fetchUserNonFundingLedgerUpdates: fetchUserNonFundingLedgerUpdates as never,
        usdClassTransfer,
        withdraw3
      },
      signer: {} as PredictionsSignerPort,
      transferStore,
      readRelayAccountFn: readRelayAccountFn as never,
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
      getNow: () => now
    });

    const negPoll = await adapter2.pollTransferStatus(pendingWithdrawRow, SNAPSHOT, { closeOnly: false });
    expect(negPoll).toMatchObject({ status: 'failed' });
    expect(usdClassTransfer).toHaveBeenCalledWith(
      'mainnet',
      'acc1',
      0,
      BURNER.toLowerCase(),
      '3',
      false,
      expect.any(AbortSignal)
    );

    // Must not double-sweep on repeated poll once deficit rollback completes, nor sweep when closeOnly: true.
    usdClassTransfer.mockClear();
    expect(await adapter2.pollTransferStatus(pendingWithdrawRow, SNAPSHOT, { closeOnly: false })).toMatchObject({
      status: 'failed'
    });
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Close-Only guard on a second ambiguous 429 withdrawal must skip Perp->Spot rollback.
    storedRows = [];
    withdraw3.mockRejectedValueOnce(new Error('HTTP 429 rate limited'));
    fetchClearinghouseState.mockResolvedValue({
      marginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
      crossMarginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
      crossMaintenanceMarginUsed: '0',
      withdrawable: '25',
      assetPositions: [],
      time: 1
    });
    await expect(
      adapter2.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '30',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(/429/);
    const closeOnlyRow = storedRows[0]!;
    now += 125_000;
    usdClassTransfer.mockClear();
    expect(await adapter2.pollTransferStatus(closeOnlyRow, SNAPSHOT, { closeOnly: true })).toMatchObject({
      status: 'failed'
    });
    expect(usdClassTransfer).not.toHaveBeenCalled();

    // Definite withdraw3 error and normal submitted Spot-first withdrawal both clear persisted movedPerpDeficit.
    withdraw3.mockRejectedValueOnce(new Error('Invalid signature'));
    await expect(
      adapter2.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '30',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow('Invalid signature');
    const submittedSpotFirst = await adapter2.executeWithdraw({
      snapshot: SNAPSHOT,
      accountPublicKey: 'acc1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '30',
      slippageBps: 50,
      credential: {} as never
    });
    const persistedDeficits = (await getStorageProvider().get(['predictions_cctp_moved_perp_deficit_v1']))
      ?.predictions_cctp_moved_perp_deficit_v1 as Record<string, string> | undefined;
    expect(persistedDeficits?.[submittedSpotFirst.transfer.id]).toBeUndefined();
    expect(persistedDeficits?.[closeOnlyRow.id]).toBe('5');
  });

  it('rolls back the cached Spot deficit once when durable storage is unavailable', async () => {
    let now = 2_000_000;
    const transferStore = {
      add: jest.fn<Promise<void>, [IPredictionsTransfer]>(),
      update: jest.fn(),
      listNonTerminalByBurner: jest.fn(async () => [])
    };
    const storage = {
      get: jest.fn().mockRejectedValue(new Error('Storage unavailable')),
      set: jest.fn().mockRejectedValue(new Error('Storage unavailable')),
      remove: jest.fn()
    };
    const usdClassTransfer = jest.fn();
    const withdraw3 = jest.fn().mockRejectedValueOnce(new Error('HTTP 429 rate limited'));
    const adapter = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '10', hold: '0' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({
          marginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: '25', totalNtlPos: '0', totalRawUsd: '25', totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: '25',
          assetPositions: [],
          time: 1
        })),
        fetchUserNonFundingLedgerUpdates: jest.fn(async () => []),
        usdClassTransfer,
        withdraw3
      },
      signer: {} as PredictionsSignerPort,
      storage,
      transferStore,
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayAccount: mockFetchRelayAccount(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
      getNow: () => now
    });

    await expect(
      adapter.executeWithdraw({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '30',
        slippageBps: 50
      })
    ).rejects.toThrow('HTTP 429 rate limited');
    expect(storage.set).toHaveBeenCalledTimes(1);
    expect(transferStore.add).toHaveBeenCalledTimes(1);
    const pending = transferStore.add.mock.calls[0]![0];
    expect(pending).toMatchObject({ status: 'pending', direction: 'withdraw' });

    now += 125_000;
    await expect(adapter.pollTransferStatus(pending, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });
    expect(usdClassTransfer).toHaveBeenNthCalledWith(
      2,
      'mainnet',
      'acc1',
      0,
      BURNER,
      '5',
      false,
      expect.any(AbortSignal)
    );
    await expect(adapter.pollTransferStatus(pending, SNAPSHOT)).resolves.toMatchObject({ status: 'failed' });
    expect(usdClassTransfer).toHaveBeenCalledTimes(2);
  });

  it('fails closed on missing withdraw executor config and wakes Miden transaction processor after deposit submission', async () => {
    const withdraw3 = jest.fn(async () => {});
    const events: string[] = [];
    const wakeTransactionProcessor = jest.fn(async () => {
      events.push('wakeTransactionProcessor');
    });
    const initiateBurn = jest.fn(async () => {
      events.push('initiateBurn');
      return 'miden-pred-burn-1';
    });
    const rows: IPredictionsTransfer[] = [];

    const adapter = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({
          marginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: '0', totalNtlPos: '0', totalRawUsd: '0', totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: '0',
          assetPositions: [],
          time: 1
        })),
        fetchUserNonFundingLedgerUpdates: jest.fn(async () => []),
        usdClassTransfer: jest.fn(async () => {}),
        withdraw3
      },
      signer: {} as PredictionsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 0n,
        faucetId: '0xfaucet',
        scope: 'single' as const
      })) as never,
      initiateBurn: initiateBurn as never,
      getUsdcxFaucetId: () => '0xfaucet',
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayAccount: mockFetchRelayAccount(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
      wakeTransactionProcessor,
      transferStore: {
        add: async r => {
          events.push(`add:${r.status}`);
          rows.push({ ...r });
        },
        update: async (id, patch) => {
          events.push(`update:${patch.status ?? 'patch'}:${patch.midenTxId ?? ''}`);
          const idx = rows.findIndex(r => r.id === id);
          if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
        },
        listNonTerminalByBurner: async () => []
      }
    });

    const noExecSnap = {
      ...SNAPSHOT,
      config: {
        ...SNAPSHOT.config,
        supportedEvmChains: {}
      }
    } as unknown as BridgeConfigSnapshot;

    expect(adapter.isAvailable(noExecSnap, 'withdraw')).toBe(false);
    await expect(
      adapter.quoteWithdraw({
        snapshot: noExecSnap,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '10'
      })
    ).rejects.toThrow(/Missing Arbitrum xReserve executor/i);
    await expect(
      adapter.executeWithdraw({
        snapshot: noExecSnap,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        slippageBps: 50,
        amountUsd: '10',
        credential: {} as never
      })
    ).rejects.toThrow(/Missing Arbitrum xReserve executor/i);
    expect(withdraw3).not.toHaveBeenCalled();

    const ok = await adapter.executeDeposit({
      snapshot: SNAPSHOT,
      accountPublicKey: 'acc1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(ok.transfer.status).toBe('submitted');
    expect(events).toEqual([
      'add:pending',
      'initiateBurn',
      'update:submitted:miden-pred-burn-1',
      'wakeTransactionProcessor'
    ]);

    wakeTransactionProcessor.mockClear();
    initiateBurn.mockRejectedValueOnce(new Error('burn queue failed'));
    await expect(
      adapter.executeDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('burn queue failed');
    expect(wakeTransactionProcessor).not.toHaveBeenCalled();

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      wakeTransactionProcessor.mockRejectedValueOnce(new Error('wake failed'));
      const res = await adapter.executeDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      });
      expect(res.transfer.status).toBe('submitted');
      expect(res.transfer.midenTxId).toBe('miden-pred-burn-1');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('heals stale failed-Miden submitted deposit rows under burner mutex in executeDeposit and executeWithdraw', async () => {
    const staleFailedRow: IPredictionsTransfer = {
      id: 'pred-stale-failed-miden',
      accountId: 'acc1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'usdcx-cctp',
      status: 'submitted',
      amountUsd: '20',
      midenTxId: 'miden-pred-failed',
      substage: 'awaiting-hypercore-sweep',
      sweepPendingSince: 2_000,
      createdAt: 2_000,
      updatedAt: 2_000
    };
    const update = jest.fn(async () => undefined);
    let currentRows: IPredictionsTransfer[] = [staleFailedRow];
    const adapter = buildUsdcxCctpPredictionsArbitrumAdapter({
      venueClient: {
        fetchSpotClearinghouseState: jest.fn(),
        fetchClearinghouseState: jest.fn(),
        fetchUserNonFundingLedgerUpdates: jest.fn(),
        usdClassTransfer: jest.fn(),
        withdraw3: jest.fn()
      },
      signer: {} as PredictionsSignerPort,
      estimateBurnFee: jest.fn(async () => ({
        outcome: 'measured' as const,
        reserve: 0n,
        faucetId: '0xfaucet',
        scope: 'single' as const
      })) as never,
      initiateBurn: jest.fn(async () => 'miden-pred-retry-1') as never,
      getUsdcxFaucetId: () => '0xfaucet',
      fetchCctpQuote: mockFetchCctpQuote(),
      fetchRelayAccount: mockFetchRelayAccount(),
      fetchRelayQuote: mockFetchRelayQuote(),
      getRemoteRecipientHex: mockGetRemoteRecipientHex,
      wakeTransactionProcessor: jest.fn(async () => undefined),
      getNow: () => 7_000_000,
      transferStore: {
        add: jest.fn(async () => undefined),
        update,
        listNonTerminalByBurner: async () => currentRows,
        getTransactionStatus: async (id: string) =>
          id === 'miden-pred-failed' ? ITransactionStatus.Failed : ITransactionStatus.Queued
      }
    });

    const dep = await adapter.executeDeposit({
      snapshot: SNAPSHOT,
      accountPublicKey: 'acc1',
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(dep.transfer.midenTxId).toBe('miden-pred-retry-1');
    expect(update).toHaveBeenCalledWith('pred-stale-failed-miden', {
      status: 'failed',
      errorMessage: 'Miden funding transaction failed',
      substage: undefined,
      sweepPendingSince: undefined,
      updatedAt: 7_000_000
    });

    update.mockClear();
    currentRows = [staleFailedRow];
    await expect(
      adapter.executeWithdraw({
        snapshot: { ...SNAPSHOT, config: { ...SNAPSHOT.config, supportedEvmChains: {} } } as BridgeConfigSnapshot,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '10',
        slippageBps: 50,
        credential: {} as never
      })
    ).rejects.toThrow(/Missing Arbitrum xReserve executor/i);
    expect(update).toHaveBeenCalledWith('pred-stale-failed-miden', {
      status: 'failed',
      errorMessage: 'Miden funding transaction failed',
      substage: undefined,
      sweepPendingSince: undefined,
      updatedAt: 7_000_000
    });

    // Queued Miden tx or row with txHash remains blocking.
    currentRows = [{ ...staleFailedRow, id: 'live-queued', midenTxId: 'miden-pred-queued' }];
    await expect(
      adapter.executeDeposit({
        snapshot: SNAPSHOT,
        accountPublicKey: 'acc1',
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow(/Another Arbitrum CCTP transfer is already active/);
  });
});
