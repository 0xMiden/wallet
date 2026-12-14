import { requestSWTransactionProcessing, startBackgroundTransactionProcessing } from 'lib/miden/activity';
import { ITransactionStatus, type IPerpsTransfer } from 'lib/miden/db/types';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import * as Repo from 'lib/miden/repo';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { isExtension } from 'lib/platform';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import {
  buildDexiePerpsTransferStore,
  markPerpsTransferFailedBestEffort,
  selectPerpsFundingAdapter,
  type PerpsFundingAdapter,
  wakePerpsMidenTransactionProcessor
} from './adapter';
import { buildDefaultPerpsFundingAdapters } from './default-adapters';

jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: jest.fn(() => false)
}));
jest.mock('lib/miden/activity', () => ({
  requestSWTransactionProcessing: jest.fn(),
  startBackgroundTransactionProcessing: jest.fn()
}));
jest.mock('lib/miden/front/guardian-sync', () => ({
  zustandProvider: { kind: 'mock-guardian-provider' }
}));
jest.mock('lib/store', () => ({
  useWalletStore: { getState: jest.fn(() => ({ status: 'IDLE' })) }
}));

jest.mock('lib/evm-relay/client', () => ({
  fetchRelayAccount: jest.fn(async () => ({
    address: '0xaabbccddeeff0011223344556677889900112233',
    mode: 'sponsor',
    executor: '0x4444444444444444444444444444444444444444',
    feeRecipient: null,
    needsAuthorization: false,
    authorizationNonce: 0,
    salt: `0x${'00'.repeat(32)}`,
    sequence: 0n,
    feeTokens: [],
    allowedTargets: null,
    balances: [{ token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', balance: 0n }]
  })),
  fetchRelayJob: jest.fn(),
  fetchRelayQuote: jest.fn(),
  submitRelay: jest.fn()
}));

jest.mock('lib/miden/repo', () => {
  const rows: IPerpsTransfer[] = [];
  const txs = new Map<string, { status: ITransactionStatus }>();
  return {
    __rows: rows,
    __txs: txs,
    transactions: {
      get: jest.fn(async (id: string) => txs.get(id))
    },
    perpsTransfers: {
      put: jest.fn(async (row: IPerpsTransfer) => {
        rows.push(row);
      }),
      update: jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
        const idx = rows.findIndex(r => r.id === id);
        if (idx >= 0) rows[idx] = { ...rows[idx]!, ...patch };
      }),
      filter: (fn: (row: IPerpsTransfer) => boolean) => ({
        toArray: async () => rows.filter(fn)
      })
    }
  };
});

describe('buildDexiePerpsTransferStore', () => {
  const mockRows = (Repo as unknown as { __rows: IPerpsTransfer[] }).__rows;

  beforeEach(() => {
    mockRows.length = 0;
    jest.clearAllMocks();
  });

  const makeRow = (id: string, overrides: Partial<IPerpsTransfer> = {}): IPerpsTransfer => ({
    id,
    accountId: 'acc-1',
    burnerIndex: 0,
    burnerAddress: '0xAaBbCcDdEeFf0011223344556677889900112233',
    direction: 'deposit',
    rail: 'usdcx-cctp',
    status: 'submitted',
    amountUsd: '10',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  });

  it('filters listNonTerminalByBurner to active non-restored usdcx-cctp rows on the matching account and burner', async () => {
    const store = buildDexiePerpsTransferStore();
    await store.add(makeRow('active-exact'));
    await store.add(makeRow('active-lower', { burnerAddress: '0xaabbccddeeff0011223344556677889900112233' }));
    await store.add(makeRow('other-acc', { accountId: 'acc-2' }));
    await store.add(makeRow('other-burner', { burnerAddress: '0x9999999999999999999999999999999999999999' }));
    await store.add(makeRow('near-rail', { rail: 'near-intents' }));
    await store.add(makeRow('done', { status: 'completed' }));
    await store.add(makeRow('failed', { status: 'failed' }));
    await store.add(makeRow('refunded', { status: 'refunded' }));
    await store.add(makeRow('restored-status', { status: 'restored' }));
    await store.add(makeRow('restored-flag', { restoredFromBackup: true }));

    const listed = await store.listNonTerminalByBurner!('acc-1', '0xAABBCCDDEEFF0011223344556677889900112233');
    expect(listed.map(r => r.id)).toEqual(['active-exact', 'active-lower']);

    await store.update('active-lower', { status: 'completed' });
    const afterUpdate = await store.listNonTerminalByBurner!('acc-1', '0xaabbccddeeff0011223344556677889900112233');
    expect(afterUpdate.map(r => r.id)).toEqual(['active-exact']);

    const txs = (Repo as unknown as { __txs: Map<string, Record<string, unknown>> }).__txs;
    txs.set('tx-failed', { status: ITransactionStatus.Failed });
    await expect(store.getTransactionStatus?.('tx-failed')).resolves.toBe(ITransactionStatus.Failed);
    txs.set('tx-may-submit', { status: ITransactionStatus.Failed, mayHaveSubmitted: true });
    await expect(store.getTransactionStatus?.('tx-may-submit')).resolves.toBe(ITransactionStatus.Unconfirmed);
    await expect(store.getTransactionStatus?.('tx-missing')).resolves.toBeUndefined();
  });

  it('buildDefaultPerpsFundingAdapters forwards infoClient to the usdcx-cctp adapter for pending withdraw verification', async () => {
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => [
      { time: 1_700_000_000_000, hash: '0xhl', delta: { type: 'withdraw', usdc: '10', fee: '1' } }
    ]);
    const adapters = buildDefaultPerpsFundingAdapters({
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: { fetchUserNonFundingLedgerUpdates } as unknown as PerpsInfoClient
    });
    const cctpAdapter = adapters.find(a => a.rail === 'usdcx-cctp');
    expect(cctpAdapter).toBeDefined();

    const snap: BridgeConfigSnapshot = {
      status: 'ready',
      network: 'mainnet',
      derived: null,
      lastFetch: null,
      config: {
        network: 'mainnet',
        version: 1,
        'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
        supportedEvmChains: {},
        features: { earn: true, nearIntents: false, relayDeposit: true, perps: true },
        relay: {
          baseUrl: 'https://relay.example.com',
          executor: '0x4444444444444444444444444444444444444444',
          calibur: {
            address: '0x6666666666666666666666666666666666666666',
            runtimeHash: `0x${'ab'.repeat(32)}`,
            domainName: 'Calibur',
            domainVersion: '1'
          },
          maxFee: { l1: 500_000, l2: 50_000 }
        },
        perps: {
          apiUrl: 'https://api.hyperliquid.xyz',
          wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
          isTestnet: false,
          platforms: { ios: true, android: true, extension: true, desktop: true },
          maxBuilderFeeBps: 0,
          maxLeverage: 40,
          termsVersion: 'v1',
          funding: {
            cctp: {
              chainId: 42161,
              usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
              tokenMessengerWithFees: '0x28b5a0e9c621a5badaa536219b3a228c8168cf6d',
              cctpForwarder: '0x38b5a0e9c621a5badaa536219b3a228c8168cf6d',
              bridge2: '0x2df1c51e09aecf9cacb7bc98cb1742757f163df7',
              hyperEvmDomain: 999
            }
          }
        }
      }
    };

    const res = await cctpAdapter!.pollTransferStatus(
      makeRow('pending-wd', { direction: 'withdraw', status: 'pending', createdAt: 1_700_000_000_000 }),
      snap
    );
    expect(fetchUserNonFundingLedgerUpdates).toHaveBeenCalledTimes(1);
    expect(res.status).toBe('submitted');
  });
});

describe('selectPerpsFundingAdapter', () => {
  const snapshot: BridgeConfigSnapshot = {
    status: 'loading',
    network: 'testnet',
    config: null,
    derived: null,
    lastFetch: null
  };

  const adapter = (rail: PerpsFundingAdapter['rail'], available: boolean): PerpsFundingAdapter => ({
    rail,
    isAvailable: jest.fn(() => available),
    quoteDeposit: jest.fn(),
    executeDeposit: jest.fn(),
    quoteWithdraw: jest.fn(),
    executeWithdraw: jest.fn(),
    pollTransferStatus: jest.fn()
  });

  it('prefers USDCx CCTP on testnet regardless of adapter order', () => {
    const near = adapter('near-intents', true);
    const cctp = adapter('usdcx-cctp', true);

    expect(selectPerpsFundingAdapter([near, cctp], snapshot, 'withdraw')).toBe(cctp);
    expect(cctp.isAvailable).toHaveBeenCalledWith(snapshot, 'withdraw');
    expect(near.isAvailable).not.toHaveBeenCalled();
  });

  it('returns no adapter when neither rail is available for the requested direction', () => {
    const near = adapter('near-intents', false);
    const cctp = adapter('usdcx-cctp', false);

    expect(selectPerpsFundingAdapter([near, cctp], snapshot, 'deposit')).toBeNull();
    expect(near.isAvailable).toHaveBeenCalledWith(snapshot, 'deposit');
    expect(cctp.isAvailable).toHaveBeenCalledWith(snapshot, 'deposit');
  });
});

describe('markPerpsTransferFailedBestEffort', () => {
  it('persists a rejection reason even when the transport rejected with a string', async () => {
    const update = jest.fn<Promise<void>, [string, Partial<IPerpsTransfer>]>().mockResolvedValue(undefined);
    const store = { add: jest.fn(), update };

    await markPerpsTransferFailedBestEffort(store, 'transfer-1', 'request rejected', 42);

    expect(update).toHaveBeenCalledWith('transfer-1', {
      status: 'failed',
      errorMessage: 'request rejected',
      updatedAt: 42
    });
  });

  it('does not mask the transfer error when persisting the failed state also rejects', async () => {
    const update = jest
      .fn<Promise<void>, [string, Partial<IPerpsTransfer>]>()
      .mockRejectedValue(new Error('store unavailable'));

    await expect(
      markPerpsTransferFailedBestEffort({ add: jest.fn(), update }, 'transfer-1', new Error('request rejected'), 42)
    ).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledWith('transfer-1', {
      status: 'failed',
      errorMessage: 'request rejected',
      updatedAt: 42
    });
  });
});

describe('wakePerpsMidenTransactionProcessor', () => {
  const mockedIsExtension = jest.mocked(isExtension);
  const mockedRequestSW = jest.mocked(requestSWTransactionProcessing);
  const mockedStartBg = jest.mocked(startBackgroundTransactionProcessing);
  const mockedGetState = jest.mocked(useWalletStore.getState);

  beforeEach(() => {
    jest.clearAllMocks();
    mockedIsExtension.mockReturnValue(false);
    mockedGetState.mockReturnValue({ status: WalletStatus.Idle } as unknown as ReturnType<
      typeof useWalletStore.getState
    >);
  });

  it('calls requestSWTransactionProcessing on extension without touching off-extension loop', async () => {
    mockedIsExtension.mockReturnValue(true);
    await wakePerpsMidenTransactionProcessor();
    expect(mockedRequestSW).toHaveBeenCalledTimes(1);
    expect(mockedStartBg).not.toHaveBeenCalled();
  });

  it('calls startBackgroundTransactionProcessing when off-extension and WalletStatus.Ready', async () => {
    const signTransaction = jest.fn();
    mockedGetState.mockReturnValue({
      status: WalletStatus.Ready,
      signTransaction
    } as unknown as ReturnType<typeof useWalletStore.getState>);
    await wakePerpsMidenTransactionProcessor();
    expect(mockedStartBg).toHaveBeenCalledWith(signTransaction, false, zustandProvider);
    expect(mockedRequestSW).not.toHaveBeenCalled();
  });

  it('does not start off-extension loop when wallet is Locked or Idle', async () => {
    for (const status of [WalletStatus.Locked, WalletStatus.Idle]) {
      mockedGetState.mockReturnValue({
        status,
        signTransaction: jest.fn()
      } as unknown as ReturnType<typeof useWalletStore.getState>);
      await wakePerpsMidenTransactionProcessor();
      expect(mockedStartBg).not.toHaveBeenCalled();
      expect(mockedRequestSW).not.toHaveBeenCalled();
    }
  });

  it('swallows wake errors without rejecting', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockedIsExtension.mockReturnValue(true);
      mockedRequestSW.mockImplementationOnce(() => {
        throw new Error('intercom unavailable');
      });
      await expect(wakePerpsMidenTransactionProcessor()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
