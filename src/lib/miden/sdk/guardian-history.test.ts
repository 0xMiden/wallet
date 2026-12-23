import { getNativeAssetId, getVerificationBaseFee } from 'lib/miden-chain/native-asset';

import {
  decodeGuardianSummary,
  decodeGuardianSummaryWithCandidates,
  guardianResultCommitment
} from './guardian-history';
import { getCurrentWasmLockHold, getMidenClient, onWasmClientPoisoned, withWasmClientLock } from './miden-client';
import { WasmClientPoisonedError } from './wasm-client-poison';
import {
  GuardianHistoryDataError,
  GuardianHistoryFeeLookupError,
  GuardianHistoryFeeUnavailableError
} from '../guardian/history-errors';

let mockAssetId = 'asset';
let mockNativeLoaded = false;
let mockFeeLoaded = false;
let mockFeeKnownAbsent = false;
let mockB64Error: unknown;
let mockDeserializeError: unknown;
let mockInputNotesError: unknown;
const mockAssets = () => ({
  fungibleAssets: () => [{ faucetId: () => mockAssetId, amount: () => 17n }],
  nonFungibleAssets: () => []
});
const mockSerialize = jest.fn(() => new Uint8Array([9, 8]));
let mockSender = 'sender';
let mockNoteType = 1;
const mockMetadata = () => ({ sender: () => mockSender, noteType: () => mockNoteType });
let mockStorage: bigint[];
let mockRoot: string;
let mockAttachment: bigint[] = [];
const mockFull = {
  id: () => ({ toString: () => 'note' }),
  serialize: () => mockSerialize(),
  attachments: () => [{ toWords: () => [{ toU64s: () => mockAttachment }] }],
  assets: mockAssets,
  metadata: mockMetadata,
  recipient: () => ({
    serialNum: () => ({ toFelts: () => [0n, 42n, 0n, 0n].map(value => ({ asInt: () => value })) }),
    script: () => ({ root: () => ({ toHex: () => mockRoot }) }),
    storage: () => ({ items: () => mockStorage.map(value => ({ asInt: () => value })) })
  })
};
const mockFree = jest.fn();
let mockPartial = false;
type SummaryOutputNote = {
  id?: () => { toString: () => string };
  intoFull?: () => typeof mockFull | undefined;
  assets: () => {
    fungibleAssets: () => Array<{ faucetId: () => string; amount: () => bigint }>;
    nonFungibleAssets: () => unknown[];
  };
  metadata: () => {
    tag?: () => { asU32: () => number };
    sender?: () => string;
    noteType?: () => number;
  };
};
const summaryUserNote: SummaryOutputNote = {
  id: () => ({ toString: () => 'output' }),
  intoFull: () => (mockPartial ? undefined : mockFull),
  assets: mockAssets,
  metadata: () => ({ sender: () => mockSender, noteType: () => mockNoteType, tag: () => ({ asU32: () => 1 }) })
};
const defaultSummaryOutputNotes = (): { notes: () => SummaryOutputNote[] } => ({
  notes: () => [
    {
      assets: () => ({
        fungibleAssets: () => [{ faucetId: () => 'fee', amount: () => 3n }],
        nonFungibleAssets: () => []
      }),
      metadata: () => ({ tag: () => ({ asU32: () => 0xfee }) })
    },
    summaryUserNote
  ]
});
const mockClientFree = jest.fn();
const mockClientMarkPoisoned = jest.fn();
const mockCreateClient = jest.fn(async () => ({ free: mockClientFree, markPoisoned: mockClientMarkPoisoned }));
let mockResultDeserializeError: unknown;
let mockExecutedError: unknown;
const mockResultFree = jest.fn();
const mockResult = {
  free: mockResultFree,
  executedTransaction: () => {
    if (mockExecutedError) throw mockExecutedError;
    return { finalAccountHeader: () => ({ to_commitment: () => ({ toHex: () => 'final-commitment' }) }) };
  }
};
const mockSummary = {
  free: mockFree,
  accountDelta: () => ({ id: () => ({ toString: () => 'account' }) }),
  inputNotes: () => {
    if (mockInputNotesError) throw mockInputNotesError;
    return { notes: () => [{ note: () => mockFull }] };
  },
  outputNotes: defaultSummaryOutputNotes
};

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  TransactionSummary: {
    deserialize: () => {
      if (mockDeserializeError) throw mockDeserializeError;
      return mockSummary;
    }
  },
  TransactionResult: {
    deserialize: () => {
      if (mockResultDeserializeError) throw mockResultDeserializeError;
      return mockResult;
    }
  },
  AccountId: {
    fromPrefixSuffix: (prefix: { asInt(): bigint }, suffix: { asInt(): bigint }) =>
      `${prefix.asInt()}-${suffix.asInt()}`
  },
  NoteScript: {
    pswap: () => ({ root: () => ({ toHex: () => 'pswap' }) }),
    p2id: () => ({ root: () => ({ toHex: () => 'p2id' }) }),
    p2ide: () => ({ root: () => ({ toHex: () => 'p2ide' }) })
  },
  NoteType: { Public: 1, Private: 0 }
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: jest.fn(),
  getVerificationBaseFee: jest.fn(),
  refreshVerificationBaseFee: jest.fn(),
  getNativeAssetIdSync: () => (mockNativeLoaded ? 'fee' : null),
  getVerificationBaseFeeSync: () => (mockFeeLoaded ? 3 : null),
  isVerificationBaseFeeKnownAbsent: () => mockFeeKnownAbsent
}));
jest.mock('./helpers', () => ({
  getBech32AddressFromAccountId: (id: string) => id,
  walletAccountIdToSdk: (id: string) => ({ toString: () => id })
}));
// The real lock and client singleton run against a fake client, so a retire is observable.
jest.mock('./miden-client-interface', () => ({
  MidenClientInterface: class {
    static create(): Promise<unknown> {
      return mockCreateClient();
    }
  }
}));
jest.mock('lib/shared/helpers', () => ({
  b64ToU8: () => {
    if (mockB64Error) throw mockB64Error;
    return new Uint8Array();
  }
}));

const decode = (encoded: unknown) => withWasmClientLock(hold => decodeGuardianSummary(encoded as string, hold));

beforeEach(() => {
  mockFree.mockClear();
  mockCreateClient.mockClear();
  mockClientFree.mockClear();
  mockClientMarkPoisoned.mockClear();
  mockResultFree.mockClear();
  mockResultDeserializeError = undefined;
  mockExecutedError = undefined;
  jest.mocked(getVerificationBaseFee).mockClear();
  jest.mocked(getNativeAssetId).mockClear();
  mockB64Error = undefined;
  mockDeserializeError = undefined;
  mockInputNotesError = undefined;
  mockAssetId = 'asset';
  mockNativeLoaded = false;
  mockFeeLoaded = false;
  mockFeeKnownAbsent = false;
  jest.mocked(getNativeAssetId).mockImplementation(async () => {
    mockNativeLoaded = true;
    return 'fee';
  });
  jest.mocked(getVerificationBaseFee).mockImplementation(async () => {
    mockFeeLoaded = true;
    return 3;
  });
  mockPartial = false;
  mockSummary.outputNotes = defaultSummaryOutputNotes;
  mockAttachment = [];
  mockRoot = 'p2id';
  mockSender = 'sender';
  mockNoteType = 1;
  mockSerialize.mockClear();
  mockStorage = [11n, 22n, 33n, 44n];
});

it('decodes P2ID recipients, input assets and the separate fee', async () => {
  const decoded = await decode('summary');
  expect(decoded.outputNotes[0]?.recipient).toBe('22-11');
  expect(decoded.inputNotes[0]?.assets).toEqual([{ faucetId: 'asset', amount: '17' }]);
  expect(decoded.inputNotes[0]?.visibility).toBe('public');
  expect(decoded.fee).toEqual({ faucetId: 'fee', amount: '3' });
  expect(mockFree).toHaveBeenCalledTimes(1);
});

it('identifies a past fee note above the kernel ceiling of the fee this realm knows', async () => {
  const outputNotes = mockSummary.outputNotes;
  const userNote = outputNotes().notes()[1];
  if (!userNote) throw new Error('missing user note');
  // 3 * 30 + 1. Partial, so a note left among the user outputs decodes instead of throwing.
  mockPartial = true;
  mockSummary.outputNotes = () => ({
    notes: () => [
      {
        id: () => ({ toString: () => 'fee-note' }),
        intoFull: () => undefined,
        assets: () => ({
          fungibleAssets: () => [{ faucetId: () => 'fee', amount: () => 91n }],
          nonFungibleAssets: () => []
        }),
        metadata: () => ({
          tag: () => ({ asU32: () => 0xfee }),
          sender: () => 'sender',
          noteType: () => 0
        })
      },
      userNote
    ]
  });
  try {
    const decoded = await decode('summary');
    expect(decoded.fee).toEqual({ faucetId: 'fee', amount: '91' });
    expect(decoded.outputNotes.map(note => note.id)).toEqual(['output']);
  } finally {
    mockSummary.outputNotes = outputNotes;
  }
});

it('decodes the recipient and reclaim height from the full P2IDE note', async () => {
  mockRoot = 'p2ide';
  mockStorage = [99n, 88n, 11n, 22n, 500n, 0n];
  expect((await decode('summary')).outputNotes[0]).toMatchObject({
    recipient: '22-11',
    reclaimHeight: 500
  });
});

it('retains partial private output assets without a fabricated recipient', async () => {
  mockPartial = true;
  mockNoteType = 0;
  expect((await decode('summary')).outputNotes[0]).toEqual({
    id: 'output',
    assets: [{ faucetId: 'asset', amount: '17' }],
    sender: 'sender',
    visibility: 'private'
  });
});

it('does not read a recipient from an unsupported script or storage layout', async () => {
  mockRoot = 'custom';
  expect((await decode('summary')).outputNotes[0]?.recipient).toBeUndefined();
  mockRoot = 'p2ide';
  expect((await decode('summary')).outputNotes[0]?.recipient).toBeUndefined();
});

it('bounds the summary before deserialization', async () => {
  const error = await decode('x'.repeat(4_000_001)).catch((reason: unknown) => reason);
  expect((error as Error).name).toBe('GuardianHistoryDataError');
  expect(error).toBeInstanceOf(GuardianHistoryDataError);
  expect((error as Error).message).toBe('Guardian summary is too large');
  expect(mockFree).not.toHaveBeenCalled();
  expect(getVerificationBaseFee).not.toHaveBeenCalled();
});

it.each([null, undefined, 42, ''])(
  'reports a missing summary (%p) as invalid data before the fee lookup',
  async value => {
    const error = await decode(value).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(GuardianHistoryDataError);
    expect((error as Error).name).toBe('GuardianHistoryDataError');
    expect((error as Error).message).toBe('Guardian summary is missing');
    expect(getNativeAssetId).not.toHaveBeenCalled();
    expect(getVerificationBaseFee).not.toHaveBeenCalled();
    expect(mockFree).not.toHaveBeenCalled();
  }
);

it.each<[string, (failure: Error) => void]>([
  [
    'b64ToU8',
    failure => {
      mockB64Error = failure;
    }
  ],
  [
    'TransactionSummary.deserialize',
    failure => {
      mockDeserializeError = failure;
    }
  ]
])('reports a summary %s rejects as invalid data', async (_step, fail) => {
  const failure = new Error('malformed summary');
  fail(failure);
  const error = await decode('summary').catch((reason: unknown) => reason);
  expect((error as Error).name).toBe('GuardianHistoryDataError');
  expect(error).toBeInstanceOf(GuardianHistoryDataError);
  expect((error as Error).cause).toBe(failure);
  expect(mockFree).not.toHaveBeenCalled();
});

it('reports a summary whose notes do not decode as invalid data and still frees it', async () => {
  const failure = new Error('bad note');
  mockInputNotesError = failure;
  const error = await decode('summary').catch((reason: unknown) => reason);
  expect((error as Error).name).toBe('GuardianHistoryDataError');
  expect(error).toBeInstanceOf(GuardianHistoryDataError);
  expect((error as Error).cause).toBe(failure);
  expect(mockFree).toHaveBeenCalledTimes(1);
});

const eviction = new WasmClientPoisonedError('realm-error');
const summarySites: Array<[string, (failure: Error) => void, string, number]> = [
  [
    'b64ToU8',
    failure => {
      mockB64Error = failure;
    },
    'Guardian summary does not deserialize',
    0
  ],
  [
    'TransactionSummary.deserialize',
    failure => {
      mockDeserializeError = failure;
    },
    'Guardian summary does not deserialize',
    0
  ],
  [
    'the note walk',
    failure => {
      mockInputNotesError = failure;
    },
    'Guardian summary notes do not decode',
    1
  ],
  [
    "the fee note's tag read",
    failure => {
      mockSummary.outputNotes = () => ({
        notes: () => [
          {
            id: () => ({ toString: () => 'fee-note' }),
            intoFull: () => undefined,
            assets: () => ({
              fungibleAssets: () => [{ faucetId: () => 'fee', amount: () => 3n }],
              nonFungibleAssets: () => []
            }),
            metadata: () => ({
              tag: () => {
                throw failure;
              },
              sender: () => 'account',
              noteType: () => 1
            })
          },
          summaryUserNote
        ]
      });
    },
    'Guardian summary notes do not decode',
    1
  ]
];
// A fresh trap per site: the lock module is shared by every row, and it retires a trap object only once.
const summaryCrossings = summarySites.flatMap(([site, fail, message, evictionFrees]) => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  return [
    {
      site,
      fail,
      kind: 'a trap',
      failure: trap,
      rejection: expect.objectContaining({ name: 'GuardianHistoryDataError', message, cause: trap }),
      retired: 1,
      summaryFrees: 0
    },
    { site, fail, kind: 'an eviction', failure: eviction, rejection: eviction, retired: 0, summaryFrees: evictionFrees }
  ];
});

it.each(summaryCrossings)(
  'charges $kind at $site to the summary only after retiring a trapped client through its own hold',
  async ({ fail, failure, rejection, retired, summaryFrees }) => {
    fail(failure);
    const before = await getMidenClient();
    const listener = jest.fn();
    const unsubscribe = onWasmClientPoisoned(listener);
    try {
      let owner = false;
      const error = await withWasmClientLock(async hold => {
        const outcome = await decodeGuardianSummary('summary', hold).catch((reason: unknown) => reason);
        owner = getCurrentWasmLockHold() === hold;
        return outcome;
      });
      expect(owner).toBe(true);
      expect(error).toEqual(rejection);
      expect(error instanceof GuardianHistoryDataError).toBe(retired === 1);
      expect(error === failure).toBe(retired === 0);
      expect(mockClientMarkPoisoned).toHaveBeenCalledTimes(retired);
      expect(listener).toHaveBeenCalledTimes(retired);
      expect(mockFree).toHaveBeenCalledTimes(summaryFrees);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockClientFree).toHaveBeenCalledTimes(retired);
      expect((await getMidenClient()) === before).toBe(retired === 0);
    } finally {
      unsubscribe();
    }
  }
);

const resultSites: Array<[string, (failure: Error) => void, number]> = [
  [
    'TransactionResult.deserialize',
    failure => {
      mockResultDeserializeError = failure;
    },
    0
  ],
  [
    'the executedTransaction chain',
    failure => {
      mockExecutedError = failure;
    },
    1
  ]
];
const resultCrossings = resultSites.flatMap(([site, fail, evictionFrees]) => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  return [
    { site, fail, kind: 'a trap', failure: trap, retired: 1, resultFrees: 0 },
    { site, fail, kind: 'an eviction', failure: eviction, retired: 0, resultFrees: evictionFrees }
  ];
});

it.each(resultCrossings)(
  'passes $kind at $site through unchanged, retiring a trapped client through its own hold',
  async ({ fail, failure, retired, resultFrees }) => {
    fail(failure);
    const before = await getMidenClient();
    const listener = jest.fn();
    const unsubscribe = onWasmClientPoisoned(listener);
    try {
      const error = await withWasmClientLock(async hold => {
        await getMidenClient();
        try {
          return guardianResultCommitment(new Uint8Array([1]), hold);
        } catch (reason) {
          return reason;
        }
      });
      expect(error).toBe(failure);
      expect(mockClientMarkPoisoned).toHaveBeenCalledTimes(retired);
      expect(listener).toHaveBeenCalledTimes(retired);
      expect(mockResultFree).toHaveBeenCalledTimes(resultFrees);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockClientFree).toHaveBeenCalledTimes(retired);
      expect((await getMidenClient()) === before).toBe(retired === 0);
    } finally {
      unsubscribe();
    }
  }
);

it('decodes the requested asset and order ID from a PSWAP note', async () => {
  mockRoot = 'pswap';
  mockStorage = [11n, 22n, 300n, 0n, 1n, 33n, 44n];
  expect((await decode('summary')).outputNotes[0]?.swap).toEqual({
    orderId: '42',
    requestedAsset: { faucetId: '22-11', amount: '300' }
  });
});

it('links a payback attachment only when its order matches the serial number', async () => {
  mockAttachment = [300n, 42n, 1n, 0n];
  expect((await decode('summary')).inputNotes[0]?.swap).toEqual({ orderId: '42' });
  mockAttachment = [300n, 43n, 1n, 0n];
  expect((await decode('summary')).inputNotes[0]?.swap).toBeUndefined();
  mockAttachment = [0n, 0n, 0n, 0n];
  expect((await decode('summary')).inputNotes[0]?.swap).toBeUndefined();
});

it('loads fee metadata before decoding a retained summary', async () => {
  await decode('summary');
  expect(getNativeAssetId).toHaveBeenCalled();
  expect(getVerificationBaseFee).toHaveBeenCalled();
});

it('does not decode inflated amounts when fee metadata is unavailable', async () => {
  jest.mocked(getVerificationBaseFee).mockResolvedValue(null);
  mockFeeKnownAbsent = true;
  await expect(decode('summary')).rejects.toBeInstanceOf(GuardianHistoryFeeUnavailableError);
  expect(mockFree).not.toHaveBeenCalled();
});

it('reports a failed native asset lookup as a fee lookup failure', async () => {
  const failure = new Error('rpc down');
  jest.mocked(getNativeAssetId).mockRejectedValue(failure);
  const error = await decode('summary').catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(GuardianHistoryFeeLookupError);
  expect((error as Error).cause).toBe(failure);
  expect(mockFree).not.toHaveBeenCalled();
});

it('reports a fee the chain has not answered for as a retryable failure', async () => {
  jest.mocked(getVerificationBaseFee).mockResolvedValue(null);
  const error = await decode('summary').catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(GuardianHistoryFeeLookupError);
  expect(error).not.toBeInstanceOf(GuardianHistoryFeeUnavailableError);
  expect((error as Error).name).not.toBe('GuardianHistoryDataError');
  expect(mockFree).not.toHaveBeenCalled();
});

it.each<[string, Error]>([
  ['a trap', new WebAssembly.RuntimeError('unreachable')],
  ['an eviction', new WasmClientPoisonedError('realm-error')]
])('passes %s from the native asset lookup through unchanged', async (_kind, failure) => {
  jest.mocked(getNativeAssetId).mockRejectedValue(failure);
  await expect(decode('summary')).rejects.toBe(failure);
  expect(mockFree).not.toHaveBeenCalled();
});

it('separates a native-token send from its fee with an empty metadata cache', async () => {
  mockAssetId = 'fee';
  const summary = await decode('summary');
  expect(summary.outputNotes).toHaveLength(1);
  expect(summary.outputNotes[0]?.assets).toEqual([{ faucetId: 'fee', amount: '17' }]);
  expect(summary.fee).toEqual({ faucetId: 'fee', amount: '3' });
});

describe('decodeGuardianSummaryWithCandidates', () => {
  it('collects only own full P2IDE output notes without double-deserializing', async () => {
    mockRoot = 'p2ide';
    mockSender = 'account';
    mockStorage = [99n, 88n, 11n, 22n, 500n, 0n];
    const decoded = await decodeGuardianSummaryWithCandidates('summary', 'account');
    expect(decoded.summary.accountId).toBe('account');
    expect(decoded.p2ideCandidates).toEqual({
      fullNotes: [{ id: 'note', bytes: new Uint8Array([9, 8]) }],
      partialPublicNoteIds: []
    });
    expect(mockSerialize).toHaveBeenCalledTimes(1);
    expect(mockFree).toHaveBeenCalledTimes(1);
  });

  it('skips non-P2IDE full notes and foreign-sender full P2IDE notes', async () => {
    mockRoot = 'p2id';
    mockSender = 'account';
    expect((await decodeGuardianSummaryWithCandidates('summary', 'account')).p2ideCandidates).toEqual({
      fullNotes: [],
      partialPublicNoteIds: []
    });
    expect(mockSerialize).not.toHaveBeenCalled();

    mockRoot = 'p2ide';
    mockSender = 'other';
    expect((await decodeGuardianSummaryWithCandidates('summary', 'account')).p2ideCandidates).toEqual({
      fullNotes: [],
      partialPublicNoteIds: []
    });
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it('collects only own public partial output note ids', async () => {
    mockPartial = true;
    mockSender = 'account';
    mockNoteType = 1;
    expect((await decodeGuardianSummaryWithCandidates('summary', 'account')).p2ideCandidates).toEqual({
      fullNotes: [],
      partialPublicNoteIds: ['output']
    });

    mockNoteType = 0;
    expect((await decodeGuardianSummaryWithCandidates('summary', 'account')).p2ideCandidates).toEqual({
      fullNotes: [],
      partialPublicNoteIds: []
    });

    mockNoteType = 1;
    mockSender = 'other';
    expect((await decodeGuardianSummaryWithCandidates('summary', 'account')).p2ideCandidates).toEqual({
      fullNotes: [],
      partialPublicNoteIds: []
    });
  });

  it('rejects a summary from another account with its exact data error', async () => {
    const error = await decodeGuardianSummaryWithCandidates('summary', 'other-account').catch(
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(GuardianHistoryDataError);
    expect((error as Error).message).toBe('Guardian summary account does not match');
    expect(mockFree).toHaveBeenCalledTimes(1);
  });

  it('retires the client when a trap occurs with a hold or without a hold', async () => {
    const firstTrap = new WebAssembly.RuntimeError('unreachable');
    mockInputNotesError = firstTrap;
    const beforeUnheld = await getMidenClient();
    const listener = jest.fn();
    const unsubscribe = onWasmClientPoisoned(listener);
    try {
      const lockFreeError = await decodeGuardianSummaryWithCandidates('summary', 'account').catch(
        (reason: unknown) => reason
      );
      expect(lockFreeError).toBeInstanceOf(GuardianHistoryDataError);
      expect(mockClientMarkPoisoned).not.toHaveBeenCalled();
      expect(mockClientFree).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect((await getMidenClient()) === beforeUnheld).toBe(false);

      const secondTrap = new WebAssembly.RuntimeError('unreachable');
      mockInputNotesError = secondTrap;
      const beforeHeld = await getMidenClient();
      const heldError = await withWasmClientLock(hold =>
        decodeGuardianSummaryWithCandidates('summary', 'account', hold).catch((reason: unknown) => reason)
      );
      expect(heldError).toBeInstanceOf(GuardianHistoryDataError);
      expect(mockClientMarkPoisoned).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(2);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect((await getMidenClient()) === beforeHeld).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('retires the client when fee metadata lookup traps without a hold', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    jest.mocked(getNativeAssetId).mockRejectedValueOnce(trap);
    const before = await getMidenClient();
    const listener = jest.fn();
    const unsubscribe = onWasmClientPoisoned(listener);
    try {
      await expect(decodeGuardianSummaryWithCandidates('summary', 'account')).rejects.toBe(trap);
      expect(mockClientMarkPoisoned).not.toHaveBeenCalled();
      expect(mockClientFree).toHaveBeenCalledTimes(1);
      expect((await getMidenClient()) === before).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('rejects with WasmClientPoisonedError if a hold is lost during fee metadata lookup', async () => {
    const staleHold = {} as Parameters<typeof decodeGuardianSummaryWithCandidates>[2];
    const error = await decodeGuardianSummaryWithCandidates('summary', 'account', staleHold).catch(
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(WasmClientPoisonedError);
    expect(mockFree).not.toHaveBeenCalled();
  });
});
