/** @jest-environment node */

import { MidenClientInterface } from './miden-client-interface';
import { WalletStorageUnavailableError } from '../storage-health';

const mockInputFree = jest.fn();
const mockNoteFileFree = jest.fn();
const mockFromInputNote = jest.fn((..._args: unknown[]) => ({ free: mockNoteFileFree }));
const mockListNotes = jest.fn();
const mockImportNote = jest.fn();
const mockRetireTrap = jest.fn();
const mockAssertHold = jest.fn();
let mockScope = 'scope-a';

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  NoteFile: {
    fromInputNote: (...args: unknown[]) => mockFromInputNote(...args)
  },
  NoteScript: {
    p2id: () => ({ root: () => ({ toHex: () => 'p2id-root' }) }),
    p2ide: () => ({ root: () => ({ toHex: () => 'p2ide-root' }) })
  }
}));

jest.mock('./consumable-notes', () => {
  const actual = jest.requireActual('./consumable-notes');
  return {
    ...actual,
    isStandardPayment: (details: { standard?: boolean; recipient?: () => unknown }) => {
      if (details.recipient) return actual.isStandardPayment(details);
      return details.standard === true;
    }
  };
});

jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: () => mockScope
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'localnet',
  getEffectiveRpcUrl: () => 'https://rpc.example',
  getEffectiveProverUrl: () => undefined,
  getEffectiveNoteTransportUrl: () => undefined,
  getEffectiveFeeFaucetId: () => '0xfee'
}));

jest.mock('./helpers', () => ({
  getBech32AddressFromAccountId: (id: { toString: () => string }) => id.toString().replace(/^hex:/, 'bech32:'),
  accountRefToSdk: (id: string) => ({ toString: () => id }),
  walletAccountIdToSdk: (id: string) => ({ toString: () => id }),
  buildSendTransactionRequest: jest.fn(),
  buildConsumeTransactionRequest: jest.fn(),
  buildPswapCreateRequest: jest.fn(),
  canonicalWalletAccountId: (id: string) => id
}));

jest.mock('./miden-client', () => ({
  assertWasmHoldCurrent: (...args: unknown[]) => mockAssertHold(...args),
  getCurrentWasmLockHold: () => ({}),
  retireWasmClientForCaughtTrap: (...args: unknown[]) => mockRetireTrap(...args),
  withWasmLockWatchdogPaused: async (fn: () => Promise<unknown>) => fn(),
  yieldWasmClientLock: async () => undefined
}));

function makeRecord(opts: {
  id: string;
  orderId: bigint;
  depth: bigint;
  standard?: boolean;
  faucet?: string;
  authenticated?: boolean;
  consumed?: boolean;
  inclusionPending?: boolean;
}) {
  return {
    id: () => ({ toString: () => opts.id }),
    attachments: () => [
      {
        toWords: () => [
          {
            toU64s: () => [10n, opts.orderId, opts.depth, 0n]
          }
        ]
      }
    ],
    details: () => ({
      standard: opts.standard ?? true,
      assets: () => ({
        fungibleAssets: () => [{ faucetId: () => ({ toString: () => opts.faucet ?? 'faucet-a' }) }]
      })
    }),
    toInputNote: () => ({ free: mockInputFree, noteId: opts.id }),
    isAuthenticated: () => opts.authenticated ?? false,
    isConsumed: () => opts.consumed ?? false,
    isInclusionPending: () => opts.inclusionPending ?? false
  };
}

function makeClient(): MidenClientInterface {
  const instance = Object.create(MidenClientInterface.prototype) as MidenClientInterface;
  Object.assign(instance, {
    client: { notes: { list: mockListNotes, import: mockImportNote } },
    scope: 'scope-a'
  });
  Object.defineProperty(instance, 'isDisposed', { value: false, configurable: true });
  return instance;
}

describe('MidenClientInterface.verifyUnverifiedSwapNotes', () => {
  beforeEach(() => {
    mockScope = 'scope-a';
    mockInputFree.mockReset();
    mockNoteFileFree.mockReset();
    mockFromInputNote.mockClear();
    mockListNotes.mockReset();
    mockImportNote.mockReset();
    mockRetireTrap.mockReset();
    mockAssertHold.mockReset();
  });

  it('filters to wanted P2ID paybacks matching faucet/depth/skipNoteIds, reports hasMore, and frees handles', async () => {
    mockListNotes
      .mockResolvedValueOnce([
        makeRecord({ id: 'skip-me', orderId: 7n, depth: 1n }),
        makeRecord({ id: 'depth-0', orderId: 7n, depth: 0n }),
        makeRecord({ id: 'non-p2id', orderId: 7n, depth: 1n, standard: false }),
        makeRecord({ id: 'wrong-faucet', orderId: 7n, depth: 1n, faucet: 'faucet-b' }),
        makeRecord({ id: 'ok-1', orderId: 7n, depth: 1n, authenticated: true }),
        makeRecord({ id: 'ok-2', orderId: 7n, depth: 2n, consumed: true })
      ])
      .mockResolvedValueOnce([makeRecord({ id: 'ok-1', orderId: 7n, depth: 1n, authenticated: true })]);
    mockImportNote.mockResolvedValueOnce('ok-1');

    const res = await makeClient().verifyUnverifiedSwapNotes(['7'], {} as never, ['skip-me'], { '7': ['faucet-a'] });

    expect(res).toEqual({ result: { noteId: 'ok-1', orderId: '7', verified: true }, hasMore: true });
    expect(mockImportNote).toHaveBeenCalledTimes(1);
    expect(mockInputFree).toHaveBeenCalledTimes(1);
    expect(mockNoteFileFree).toHaveBeenCalledTimes(1);
  });

  it('prefers priorityOrderIds in one scan without importing a non-priority note first', async () => {
    mockListNotes
      .mockResolvedValueOnce([
        makeRecord({ id: 'regular', orderId: 7n, depth: 1n }),
        makeRecord({ id: 'priority', orderId: 9n, depth: 1n, authenticated: true })
      ])
      .mockResolvedValueOnce([makeRecord({ id: 'priority', orderId: 9n, depth: 1n, authenticated: true })]);
    mockImportNote.mockResolvedValueOnce('priority');

    const res = await makeClient().verifyUnverifiedSwapNotes(['7', '9'], {} as never, [], undefined, ['9']);

    expect(res).toEqual({ result: { noteId: 'priority', orderId: '9', verified: true }, hasMore: true });
    expect(mockImportNote).toHaveBeenCalledTimes(1);
  });

  it('returns import error on the single failed note while still freeing handles and reporting hasMore', async () => {
    mockListNotes.mockResolvedValueOnce([
      makeRecord({ id: 'bad', orderId: 7n, depth: 1n }),
      makeRecord({ id: 'good', orderId: 7n, depth: 2n })
    ]);
    mockImportNote.mockRejectedValueOnce(new Error('header missing'));

    const res = await makeClient().verifyUnverifiedSwapNotes(['7'], {} as never);

    expect(res).toEqual({
      result: { noteId: 'bad', orderId: '7', verified: false, error: 'header missing' },
      hasMore: true
    });
    expect(mockInputFree).toHaveBeenCalledTimes(1);
    expect(mockNoteFileFree).toHaveBeenCalledTimes(1);
  });

  it('propagates WalletStorageUnavailableError and retires WASM traps', async () => {
    mockListNotes.mockResolvedValueOnce([makeRecord({ id: 'n1', orderId: 7n, depth: 1n })]);
    mockImportNote.mockRejectedValueOnce(new WalletStorageUnavailableError());
    await expect(makeClient().verifyUnverifiedSwapNotes(['7'], {} as never)).rejects.toBeInstanceOf(
      WalletStorageUnavailableError
    );

    const trap = new WebAssembly.RuntimeError('unreachable');
    mockListNotes.mockResolvedValueOnce([makeRecord({ id: 'n2', orderId: 7n, depth: 1n })]);
    mockImportNote.mockRejectedValueOnce(trap);
    await expect(makeClient().verifyUnverifiedSwapNotes(['7'], {} as never)).rejects.toBe(trap);
    expect(mockRetireTrap).toHaveBeenCalledWith(expect.anything(), trap);
  });

  it('treats notes still inclusion-pending as unverified even if isAuthenticated is true', async () => {
    mockListNotes
      .mockResolvedValueOnce([makeRecord({ id: 'n1', orderId: 7n, depth: 1n })])
      .mockResolvedValueOnce([
        makeRecord({ id: 'n1', orderId: 7n, depth: 1n, authenticated: true, inclusionPending: true })
      ]);
    mockImportNote.mockResolvedValueOnce('n1');

    const res = await makeClient().verifyUnverifiedSwapNotes(['7'], {} as never);

    expect(res).toEqual({ result: { noteId: 'n1', orderId: '7', verified: false }, hasMore: false });
  });

  it('retires WASM traps thrown inside attachmentOrderAndDepth or isStandardPayment', async () => {
    const attachTrap = new WebAssembly.RuntimeError('attachments trapped');
    mockListNotes.mockResolvedValueOnce([
      {
        ...makeRecord({ id: 'n1', orderId: 7n, depth: 1n }),
        attachments: () => {
          throw attachTrap;
        }
      }
    ]);
    await expect(makeClient().verifyUnverifiedSwapNotes(['7'], {} as never)).rejects.toBe(attachTrap);
    expect(mockRetireTrap).toHaveBeenCalledWith(expect.anything(), attachTrap);
    expect(mockImportNote).not.toHaveBeenCalled();

    mockRetireTrap.mockReset();
    const recipientTrap = new WebAssembly.RuntimeError('recipient trapped');
    mockListNotes.mockResolvedValueOnce([
      {
        ...makeRecord({ id: 'n2', orderId: 7n, depth: 1n }),
        details: () => ({
          recipient: () => {
            throw recipientTrap;
          }
        })
      }
    ]);
    await expect(makeClient().verifyUnverifiedSwapNotes(['7'], {} as never)).rejects.toBe(recipientTrap);
    expect(mockRetireTrap).toHaveBeenCalledWith(expect.anything(), recipientTrap);
    expect(mockImportNote).not.toHaveBeenCalled();
  });

  it('returns immediately when there are no unverified notes', async () => {
    mockListNotes.mockResolvedValueOnce([]);
    const res = await makeClient().verifyUnverifiedSwapNotes(['7'], {} as never, [], { '7': ['hex:faucet-a'] });
    expect(res).toEqual({ result: null, hasMore: false });
    expect(mockImportNote).not.toHaveBeenCalled();
  });

  it('normalizes hex faucet ids via normalizedFaucetId and treats already-consumed imports as verified', async () => {
    mockListNotes.mockResolvedValueOnce([makeRecord({ id: 'n1', orderId: 7n, depth: 1n, faucet: 'bech32:faucet-a' })]);
    mockImportNote.mockRejectedValueOnce(new Error('Note has already been consumed'));

    const res = await makeClient().verifyUnverifiedSwapNotes(['7'], {} as never, [], { '7': ['hex:faucet-a'] });

    expect(res).toEqual({ result: { noteId: 'n1', orderId: '7', verified: true }, hasMore: false });
  });

  it('aborts with WalletStorageUnavailableError if cacheScope changes before listing', async () => {
    mockScope = 'scope-b';
    await expect(makeClient().verifyUnverifiedSwapNotes(['7'], {} as never)).rejects.toBeInstanceOf(
      WalletStorageUnavailableError
    );
    expect(mockListNotes).not.toHaveBeenCalled();
  });
});
