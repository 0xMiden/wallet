/* eslint-disable import/first */
/**
 * Unit tests for backend Guardian cosign & multisig proposal approval handlers in `lib/miden/back/dapp.ts`.
 */

import extensionBrowser from 'webextension-polyfill';

import {
  type GuardianAuthOperation,
  MidenDAppErrorType,
  MidenDAppMessageType,
  type MidenDAppGuardianAuthRequest,
  type MidenDAppMultisigProposalApprovalRequest
} from 'lib/adapter/types';
import { formatGuardianRequestPayloadPreview, MAX_TX_SUMMARY_B64_CHARS } from 'lib/miden/guardian-auth/digest';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { MidenMessageType } from 'lib/miden/types';
import { bytesToHex, u8ToB64 } from 'lib/shared/helpers';
import { type AuthScheme, WalletStatus } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

const MULTISIG_ADDR = 'mtst1azcw08rget79fqp8ymr0zqkv5v4lj3s7_qruqqypuyph';
const ACCOUNT = 'acc-1';
const HOT_PUB_HEX = `02${'11'.repeat(32)}`;
const SESSION_PUB_HEX = `0x02${'aa'.repeat(32)}`;

const _g = globalThis as Record<string, unknown>;
const testState = {
  intercomListeners: [] as Array<(req: Record<string, unknown>, port?: unknown) => Promise<unknown> | unknown>,
  storage: {} as Record<string, unknown>,
  storeListeners: new Set<(state: unknown) => void>(),
  currentAccount: ACCOUNT,
  accounts: [] as Array<Record<string, unknown>>,
  commitments: [new Uint8Array(32).fill(7)],
  isExtension: false,
  isDesktop: false,
  walletStatus: WalletStatus.Ready,
  lockLabels: [] as Array<string | undefined>
};
_g.__dappCosignTest = testState;

const cosignState = () => _g.__dappCosignTest as typeof testState;

const mockNanoid = jest.fn(() => 'cosign-confirm-1');
jest.mock('nanoid', () => ({ nanoid: () => mockNanoid() }));

const mockGetCurrentAccountPublicKey = jest.fn(async () => testState.currentAccount);
const mockFetchAccounts = jest.fn(async () => testState.accounts);
const mockSignGuardianAuth = jest.fn();
const mockSignMultisigProposal = jest.fn();
const mockSignData = jest.fn(async () => ({ signature: 'sig', signedCommitment: SIGNER_COMMIT_B64 }));
const mockWithUnlocked = jest.fn(async (fn: (ctx: unknown) => unknown) =>
  fn({
    vault: {
      fetchAccounts: mockFetchAccounts,
      signGuardianAuth: mockSignGuardianAuth,
      signMultisigProposal: mockSignMultisigProposal,
      signData: mockSignData
    }
  })
);

jest.mock('lib/miden/back/store', () => ({
  store: {
    getState: () => ({
      currentAccount: { publicKey: cosignState().currentAccount },
      status: cosignState().walletStatus,
      accounts: cosignState().accounts
    }),
    updates: {
      watch: (listener: (state: unknown) => void) => {
        cosignState().storeListeners.add(listener);
        return () => cosignState().storeListeners.delete(listener);
      }
    }
  },
  withUnlocked: (fn: (ctx: unknown) => unknown) => mockWithUnlocked(fn)
}));

jest.mock('lib/miden/back/vault', () => ({
  Vault: {
    getCurrentAccountPublicKey: () => mockGetCurrentAccountPublicKey()
  }
}));

jest.mock('lib/platform', () => ({
  isExtension: () =>
    Boolean((globalThis as { __dappCosignTest?: { isExtension?: boolean } }).__dappCosignTest?.isExtension),
  isDesktop: () => Boolean((globalThis as { __dappCosignTest?: { isDesktop?: boolean } }).__dappCosignTest?.isDesktop),
  isMobile: () => {
    const s = (globalThis as { __dappCosignTest?: { isExtension?: boolean; isDesktop?: boolean } }).__dappCosignTest;
    return !s?.isExtension && !s?.isDesktop;
  }
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) out[k] = testState.storage[k];
      return out;
    },
    set: async (kv: Record<string, unknown>) => Object.assign(testState.storage, kv),
    delete: async (keys: string[]) => {
      for (const k of keys) delete testState.storage[k];
    }
  })
}));

const mockRequestConfirmation = jest.fn();
jest.mock('lib/dapp-browser/confirmation-store', () => ({
  dappConfirmationStore: {
    requestConfirmation: (...args: unknown[]) => mockRequestConfirmation(...args),
    resolveConfirmation: jest.fn(),
    hasPendingRequest: jest.fn(() => false),
    getPendingRequest: jest.fn(() => null),
    getAllPendingRequests: jest.fn(() => []),
    subscribe: jest.fn(() => () => undefined),
    getInstanceId: () => 'cosign-test-store'
  }
}));

jest.mock('lib/miden/back/defaults', () => ({
  intercom: {
    onRequest: jest.fn((cb: (req: Record<string, unknown>, port?: unknown) => Promise<unknown> | unknown) => {
      testState.intercomListeners.push(cb);
      return () => {
        const idx = testState.intercomListeners.indexOf(cb);
        if (idx !== -1) testState.intercomListeners.splice(idx, 1);
      };
    }),
    broadcast: jest.fn()
  }
}));

let currentWasmHold: object | null = null;
const mockMidenClient = {
  getAccount: jest.fn(async () => ({
    getPublicKeyCommitments: () =>
      testState.commitments.map(bytes => ({
        serialize: () => bytes,
        toHex: () => `0x${bytesToHex(bytes)}`,
        free: jest.fn()
      }))
  })),
  on: jest.fn()
};

jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => mockMidenClient,
  withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>, options?: { label?: string }) => {
    cosignState().lockLabels.push(options?.label);
    const hold = { mock: 'cosign-hold' };
    currentWasmHold = hold;
    try {
      return await fn(hold);
    } finally {
      if (currentWasmHold === hold) currentWasmHold = null;
    }
  },
  assertWasmHoldCurrent: (hold: object | null, where: string) => {
    if (hold !== null && hold === currentWasmHold) return;
    throw new WasmClientPoisonedError('watchdog', new Error(`abandoned ${where}`));
  },
  runWhenClientIdle: () => {}
}));

jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));

const mockAccountRefToSdk = jest.fn((id: string) => {
  if (id === 'invalid-account-id') {
    throw new Error('invalid account id');
  }
  return { toString: () => id };
});

jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  getBech32AddressFromAccountId: () => 'mtst1bech32',
  accountRefToSdk: (id: string) => mockAccountRefToSdk(id),
  sameWalletAccountId: (a: string, b: string) => (a.split('_')[0] ?? a) === (b.split('_')[0] ?? b)
}));

jest.mock('@miden-sdk/miden-wallet-adapter-base', () => ({
  PrivateDataPermission: { UponRequest: 'UPON_REQUEST', Auto: 'AUTO' },
  AllowedPrivateData: { None: 0, Assets: 1, Notes: 2, Storage: 4, All: 65535 }
}));

jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(async () => {})
}));

const mockRefreshVerificationBaseFee = jest.fn(async (): Promise<number | null> => 2);
const mockIsFeeKnownAbsent = jest.fn(() => false);
let mockSyncFee: number | null = 2;
const mockCacheScope = jest.fn(() => 'rpc|testnet');
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual('lib/miden-chain/native-asset'),
  refreshVerificationBaseFee: () => mockRefreshVerificationBaseFee(),
  isVerificationBaseFeeKnownAbsent: () => mockIsFeeKnownAbsent(),
  getVerificationBaseFeeSync: () => mockSyncFee,
  getNativeAssetId: jest.fn(async () => 'faucet-native'),
  cacheScope: () => mockCacheScope()
}));

jest.mock('lib/miden/metadata/utils', () => ({
  ...jest.requireActual('lib/miden/metadata/utils'),
  getTokenMetadata: jest.fn(async () => ({ decimals: 6, symbol: 'MIDEN' }))
}));

const mockCommitmentFromPublicKeyHex = jest.fn(async (_hex: string) => '0x' + '99'.repeat(32));
jest.mock('lib/secure-hot-key/commitment', () => ({
  ...jest.requireActual('lib/secure-hot-key/commitment'),
  commitmentFromPublicKeyHex: (hex: string) => mockCommitmentFromPublicKeyHex(hex)
}));

jest.mock('lib/miden/transaction', () => ({
  initiateSendTransaction: jest.fn(),
  requestCustomTransaction: jest.fn(),
  initiateConsumeTransactionFromId: jest.fn(),
  waitForTransactionCompletion: jest.fn()
}));
jest.mock('lib/miden/activity', () => ({ queueNoteImport: jest.fn() }));
jest.mock('lib/miden/back/transaction-processor', () => ({ startTransactionProcessing: jest.fn(async () => {}) }));
jest.mock('lib/miden/spending-limits/queue', () => ({
  assessOutgoingSpendingLimitDetails: jest.fn(async () => undefined),
  hasSpendingLimits: jest.fn(async () => false)
}));

const mockSummaryToView = jest.fn();
const mockToHoldingsView = jest.fn();
jest.mock('app/confirm/decode', () => ({
  ...jest.requireActual('app/confirm/decode'),
  summaryToView: (...args: unknown[]) => mockSummaryToView(...args),
  toHoldingsView: (...args: unknown[]) => mockToHoldingsView(...args),
  simulatedBytesToView: jest.fn(),
  simulatedOutputRecipients: jest.fn(() => [])
}));

const mockNoteFlowFromTransaction = jest.fn();
jest.mock('app/confirm/note-flow', () => ({
  ...jest.requireActual('app/confirm/note-flow'),
  noteFlowFromTransaction: (...args: unknown[]) => mockNoteFlowFromTransaction(...args)
}));

const mockComputeGuardianAuthDigest = jest.fn();
jest.mock('lib/miden/guardian-auth/digest', () => ({
  ...jest.requireActual('lib/miden/guardian-auth/digest'),
  computeGuardianAuthDigest: (...args: unknown[]) => mockComputeGuardianAuthDigest(...args)
}));

jest.mock('webextension-polyfill', () => {
  const browser = {
    runtime: {
      getPlatformInfo: async () => ({ os: 'mac' }),
      getURL: (path: string) => `chrome-extension://test/${path}`,
      onMessage: { addListener: jest.fn(), removeListener: jest.fn() },
      onInstalled: { addListener: jest.fn(), removeListener: jest.fn() },
      onUpdateAvailable: { addListener: jest.fn(), removeListener: jest.fn() },
      sendMessage: jest.fn(),
      connect: jest.fn(() => ({
        onMessage: { addListener: jest.fn(), removeListener: jest.fn() },
        onDisconnect: { addListener: jest.fn(), removeListener: jest.fn() },
        postMessage: jest.fn()
      })),
      getManifest: () => ({ manifest_version: 3 })
    },
    windows: {
      create: jest.fn(async () => ({ id: 777, left: 0, state: 'normal' })),
      get: jest.fn(async () => ({ id: 777 })),
      remove: jest.fn(async () => {}),
      update: jest.fn(async () => {}),
      getLastFocused: jest.fn(async () => ({ type: 'normal', left: 0, top: 0, width: 1024, height: 768 })),
      onRemoved: { addListener: jest.fn(), removeListener: jest.fn() }
    },
    storage: { local: { get: jest.fn(async () => ({})), set: jest.fn(async () => {}) } },
    tabs: { create: jest.fn(), query: jest.fn(async () => []), remove: jest.fn() }
  };
  return { __esModule: true, default: browser, ...browser };
});

import * as dapp from './dapp';
import { _resetLockedPromptCooldownsForTest, noteLockedPromptEnded, WALLET_LOCKED_REFUSAL } from './dapp-locked';

const ORIGIN = 'https://app.example';
const SIGNER_COMMIT_BYTES = new Uint8Array(32).fill(7);
const SIGNER_COMMIT_B64 = u8ToB64(SIGNER_COMMIT_BYTES);
const SIGNER_COMMIT_HEX = `0x${bytesToHex(SIGNER_COMMIT_BYTES)}`;
const HOT_COMMIT_BYTES = new Uint8Array(32).fill(0x99);
const HOT_COMMIT_B64 = u8ToB64(HOT_COMMIT_BYTES);
const HOT_COMMIT_HEX = `0x${bytesToHex(HOT_COMMIT_BYTES)}`;
const DIGEST_HEX = `0x${'ab'.repeat(32)}`;
const STORAGE_KEY = 'dapp_sessions';
const DEFAULT_SIGNED = {
  signature: u8ToB64(new Uint8Array(65).fill(9)),
  scheme: 'ecdsa' as AuthScheme,
  publicKey: u8ToB64(new Uint8Array(33).fill(2)),
  signedCommitment: SIGNER_COMMIT_B64
};

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function seedSession(origin = ORIGIN, overrides: Record<string, unknown> = {}) {
  testState.storage[STORAGE_KEY] = {
    [origin]: [
      {
        network: 'testnet',
        appMeta: { name: 'Cosign DApp', url: origin },
        accountId: ACCOUNT,
        privateDataPermission: 'UPON_REQUEST',
        allowedPrivateData: 0,
        publicKey: SIGNER_COMMIT_B64,
        ...overrides
      }
    ]
  };
}

function makeLookupOp(): GuardianAuthOperation {
  return {
    version: 1,
    kind: 'lookup',
    guardianEndpoint: 'https://guardian.testnet.miden.io',
    signerCommitment: SIGNER_COMMIT_HEX,
    keyCommitment: SIGNER_COMMIT_HEX,
    timestampMs: 1_700_000_000_000
  };
}

function makeGuardianAuthReq(
  operation: GuardianAuthOperation = makeLookupOp(),
  overrides: Partial<MidenDAppGuardianAuthRequest> = {}
): MidenDAppGuardianAuthRequest {
  return {
    type: MidenDAppMessageType.GuardianAuthRequest,
    version: 1,
    sourceAccountId: ACCOUNT,
    sourcePublicKey: SIGNER_COMMIT_B64,
    operation,
    ...overrides
  };
}

function makeProposalReq(
  overrides: Partial<MidenDAppMultisigProposalApprovalRequest> = {}
): MidenDAppMultisigProposalApprovalRequest {
  return {
    type: MidenDAppMessageType.MultisigProposalApprovalRequest,
    version: 1,
    sourceAccountId: ACCOUNT,
    sourcePublicKey: SIGNER_COMMIT_B64,
    txSummary: u8ToB64(new Uint8Array([1, 2, 3, 4])),
    multisigAccountId: MULTISIG_ADDR,
    ...overrides
  };
}

async function runExtensionPopup<T>(start: () => Promise<T>) {
  const create = jest.mocked(extensionBrowser.windows.create);
  const before = create.mock.calls.length;
  const listenersBefore = testState.intercomListeners.length;
  let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  const promise = start().then(
    value => {
      settled = { ok: true, value };
    },
    error => {
      settled = { ok: false, error };
    }
  );
  for (
    let i = 0;
    i < 25 &&
    (create.mock.calls.length === before || testState.intercomListeners.length === listenersBefore) &&
    !settled;
    i++
  ) {
    await flush();
  }
  const url = String(create.mock.calls.at(-1)?.[0]?.url ?? '');
  const id = url.match(/[?&]id=([^&]+)/)?.[1] ?? '';
  const port = { id: 'p' };
  const dispatch = async (msg: Record<string, unknown>) => {
    for (const listener of [...testState.intercomListeners].reverse()) {
      const res = await listener(msg, port);
      if (res !== undefined) return res;
    }
    return undefined;
  };
  return {
    promise,
    getSettled: () => settled,
    getPayload: () => dispatch({ type: MidenMessageType.DAppGetPayloadRequest, id: [id] }),
    decide: (type: MidenMessageType, fields: Record<string, unknown>) => dispatch({ type, id, ...fields })
  };
}

const sdk = require('@miden-sdk/miden-sdk/lazy') as Record<string, unknown>;
const originalTransactionSummary = sdk.TransactionSummary;

beforeEach(() => {
  _resetLockedPromptCooldownsForTest();
  jest.clearAllMocks();
  testState.isExtension = false;
  testState.isDesktop = false;
  testState.walletStatus = WalletStatus.Ready;
  testState.currentAccount = ACCOUNT;
  testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.Guardian, hotPublicKey: HOT_PUB_HEX }];
  testState.commitments = [SIGNER_COMMIT_BYTES];
  testState.intercomListeners.length = 0;
  testState.storeListeners.clear();
  testState.lockLabels.length = 0;
  for (const k of Object.keys(testState.storage)) delete testState.storage[k];

  mockWithUnlocked.mockImplementation(async (fn: (ctx: unknown) => unknown) =>
    fn({
      vault: {
        fetchAccounts: mockFetchAccounts,
        signGuardianAuth: mockSignGuardianAuth,
        signMultisigProposal: mockSignMultisigProposal,
        signData: mockSignData
      }
    })
  );
  mockGetCurrentAccountPublicKey.mockImplementation(async () => testState.currentAccount);
  mockFetchAccounts.mockImplementation(async () => testState.accounts);
  mockSignGuardianAuth.mockResolvedValue(DEFAULT_SIGNED);
  mockSignMultisigProposal.mockResolvedValue(DEFAULT_SIGNED);
  mockSignData.mockResolvedValue({ signature: 'sig', signedCommitment: SIGNER_COMMIT_B64 });
  mockRequestConfirmation.mockResolvedValue({ confirmed: true });
  mockRefreshVerificationBaseFee.mockResolvedValue(2);
  mockIsFeeKnownAbsent.mockReturnValue(false);
  mockSyncFee = 2;
  mockCacheScope.mockReturnValue('rpc|testnet');
  mockCommitmentFromPublicKeyHex.mockResolvedValue(SIGNER_COMMIT_HEX);

  mockComputeGuardianAuthDigest.mockImplementation(async () => ({
    wordBytes: new Uint8Array(32).fill(0xab),
    wordHex: DIGEST_HEX
  }));

  const commitmentBytes = new Uint8Array(32).fill(0xcd);
  sdk.TransactionSummary = {
    deserialize: jest.fn(() => ({
      accountDelta: () => ({ id: () => ({ toString: () => MULTISIG_ADDR, free: jest.fn() }), free: jest.fn() }),
      toCommitment: () => ({
        serialize: () => commitmentBytes,
        toHex: () => `0x${bytesToHex(commitmentBytes)}`,
        free: jest.fn()
      }),
      free: jest.fn()
    }))
  };
  mockSummaryToView.mockReturnValue({
    account: MULTISIG_ADDR,
    outgoing: [{ faucetId: 'faucet-1', amount: 1_000_000n }],
    incoming: [],
    outgoingNfts: [],
    incomingNfts: [],
    unlistedAssets: 0,
    inputNotesConsumed: 0,
    outputNotesCreated: 1,
    storageChanged: false,
    fee: { faucetId: 'faucet-native', amount: 100n },
    viewConsumedNotes: [],
    createdNotes: []
  });
  mockToHoldingsView.mockImplementation((view: Record<string, unknown>) => view);
  mockNoteFlowFromTransaction.mockReturnValue({
    inputCount: 0,
    inputs: [],
    outputs: [{ id: 'note-out-1', kind: 'P2ID', visibility: 'public', assets: [] }]
  });

  seedSession();
});

afterEach(() => {
  sdk.TransactionSummary = originalTransactionSummary;
});

describe('requestGuardianAuth', () => {
  it('approves all 4 GuardianAuthOperation kinds (with and without requestPayload / guardianEndpoint) on mobile/desktop', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const payloadB64 = u8ToB64(new Uint8Array(Buffer.from('{"a":"ok","z":1}', 'utf8')));
    const ops: GuardianAuthOperation[] = [
      {
        version: 1,
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.testnet.miden.io',
        signerCommitment: SIGNER_COMMIT_HEX,
        grant: {
          signerCommitment: SIGNER_COMMIT_HEX,
          sessionPublicKey: SESSION_PUB_HEX,
          origin: ORIGIN,
          issuedAt: nowSec - 60,
          expiresAt: nowSec + 600,
          guardianCommitment: `0x${'33'.repeat(32)}`,
          network: 'testnet'
        }
      },
      {
        kind: 'sessionRevokeAll',
        signerCommitment: SIGNER_COMMIT_HEX,
        timestampMs: 1_700_000_000_123
      },
      makeLookupOp(),
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian.testnet.miden.io',
        signerCommitment: SIGNER_COMMIT_HEX,
        accountId: MULTISIG_ADDR,
        timestamp: 1_700_000_000_456,
        requestPayload: payloadB64
      },
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER_COMMIT_HEX,
        accountId: MULTISIG_ADDR,
        timestamp: 1_700_000_000_789
      }
    ];

    for (const op of ops) {
      mockRequestConfirmation.mockClear();
      mockSignGuardianAuth.mockClear();
      const res = await dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq(op));
      expect(res).toEqual({
        type: MidenDAppMessageType.GuardianAuthResponse,
        ...DEFAULT_SIGNED
      });
      const prompt = mockRequestConfirmation.mock.calls[0]![0] as Record<string, unknown>;
      expect(prompt.type).toBe('guardianAuth');
      const rows = prompt.transactionMessages as string[];
      const endpoint = op.guardianEndpoint;
      expect(rows.some(line => line.startsWith('Guardian,'))).toBe(Boolean(endpoint));
      expect(endpoint === undefined || rows.some(line => line.includes(endpoint))).toBe(true);
      expect(mockSignGuardianAuth).toHaveBeenCalledWith(ACCOUNT, SIGNER_COMMIT_B64, ORIGIN, op);
    }

    // accountRequest with requestPayload formats decoded Payload row; bodyless omits Payload & adds Format row
    // and uses single dapp-guardian-auth-prepare lock without repeating atob
    const acctOp = ops[3] as Extract<GuardianAuthOperation, { kind: 'accountRequest' }>;
    mockRequestConfirmation.mockClear();
    testState.lockLabels.length = 0;
    const atobSpy = jest.spyOn(globalThis, 'atob');
    try {
      mockComputeGuardianAuthDigest.mockResolvedValueOnce({
        wordBytes: new Uint8Array(32).fill(0xab),
        wordHex: DIGEST_HEX,
        requestPayloadBytes: Uint8Array.from(Buffer.from(payloadB64, 'base64'))
      });
      await dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq(acctOp));
      const expectedPreview = formatGuardianRequestPayloadPreview(payloadB64);
      expect(mockRequestConfirmation.mock.calls[0]![0].transactionMessages).toContain(
        `Payload, ${expectedPreview.payloadText}`
      );
      expect(testState.lockLabels).toEqual(['dapp-guardian-auth-prepare', 'dapp-cosign-confirm-auth']);
      // Only expectedPreview decoded payloadB64; dapp.requestGuardianAuth reused requestPayloadBytes with 0 extra atob.
      expect(atobSpy.mock.calls.filter(([arg]) => arg === payloadB64)).toHaveLength(1);

      // Empty string requestPayload vs undefined requestPayload
      mockRequestConfirmation.mockClear();
      mockComputeGuardianAuthDigest.mockResolvedValueOnce({
        wordBytes: new Uint8Array(32).fill(0xab),
        wordHex: DIGEST_HEX,
        requestPayloadBytes: new Uint8Array(0)
      });
      await dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq({ ...acctOp, requestPayload: '' }));
      expect(mockRequestConfirmation.mock.calls[0]![0].transactionMessages).toContain('Payload, (empty)');
    } finally {
      atobSpy.mockRestore();
    }

    mockRequestConfirmation.mockClear();
    await dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq(ops[4]!));
    const legacyRows = mockRequestConfirmation.mock.calls[0]![0].transactionMessages as string[];
    expect(legacyRows.some(r => r.startsWith('Payload,'))).toBe(false);
    expect(legacyRows).toContain('Format, Account timestamp');
  });

  it('supports extension unlocked & locked popup flows (with & without publicKey) and non-extension unlock wait', async () => {
    // 1. Extension unlocked popup carrying requestPayloadPreview + digestHex, Falcon omits publicKey
    testState.isExtension = true;
    mockSignGuardianAuth.mockResolvedValueOnce({
      signature: DEFAULT_SIGNED.signature,
      scheme: 'falcon',
      signedCommitment: SIGNER_COMMIT_B64
    });
    const payloadOp: GuardianAuthOperation = {
      kind: 'accountRequest',
      guardianEndpoint: 'https://guardian.testnet.miden.io',
      signerCommitment: SIGNER_COMMIT_HEX,
      accountId: MULTISIG_ADDR,
      timestamp: 1_700_000_000_456,
      requestPayload: u8ToB64(new Uint8Array(Buffer.from('{"a":1,"b":2}', 'utf8')))
    };
    const ext = await runExtensionPopup(() => dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq(payloadOp)));
    const payloadRes = (await ext.getPayload()) as { payload: Record<string, unknown> };
    expect(payloadRes.payload).toMatchObject({
      type: 'guardianAuth',
      origin: ORIGIN,
      sourcePublicKey: SIGNER_COMMIT_B64,
      accountId: ACCOUNT,
      requestPayloadPreview: { payloadText: '{"a":1,"b":2}', byteLength: 13 },
      digestHex: DIGEST_HEX
    });
    // Ignores unrelated message before deciding
    expect(await ext.decide(MidenMessageType.DAppGetPayloadRequest, { confirmed: true })).toBeUndefined();
    await ext.decide(MidenMessageType.DAppSignConfirmationRequest, { confirmed: true });
    await ext.promise;
    const extSettled = ext.getSettled();
    expect(extSettled).toEqual({
      ok: true,
      value: {
        type: MidenDAppMessageType.GuardianAuthResponse,
        signature: DEFAULT_SIGNED.signature,
        scheme: 'falcon',
        signedCommitment: SIGNER_COMMIT_B64
      }
    });
    if (!extSettled || !extSettled.ok) throw new Error('expected settled approval');
    expect('publicKey' in extSettled.value).toBe(false);

    // 2. Extension popup decline
    const declinedExt = await runExtensionPopup(() => dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq()));
    await declinedExt.getPayload();
    await declinedExt.decide(MidenMessageType.DAppSignConfirmationRequest, { confirmed: false });
    await declinedExt.promise;
    const declinedSettled = declinedExt.getSettled();
    expect(declinedSettled?.ok).toBe(false);

    // 3. Extension locked -> waitForUnlock -> popup confirm
    testState.walletStatus = WalletStatus.Locked;
    mockWithUnlocked.mockRejectedValue(Object.assign(new Error('Wallet is locked'), { reason: 'locked' }));
    const lockedExt = await runExtensionPopup(() => dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq()));
    testState.walletStatus = WalletStatus.Ready;
    mockWithUnlocked.mockImplementation(async (fn: (ctx: unknown) => unknown) =>
      fn({
        vault: {
          fetchAccounts: mockFetchAccounts,
          signGuardianAuth: mockSignGuardianAuth,
          signMultisigProposal: mockSignMultisigProposal
        }
      })
    );
    for (const listener of [...testState.storeListeners]) listener({ status: WalletStatus.Ready });
    await flush();
    await lockedExt.getPayload();
    await lockedExt.decide(MidenMessageType.DAppSignConfirmationRequest, { confirmed: true });
    await lockedExt.promise;
    expect(lockedExt.getSettled()).toEqual({
      ok: true,
      value: { type: MidenDAppMessageType.GuardianAuthResponse, ...DEFAULT_SIGNED }
    });

    // 4. Non-extension locked waits on store unlock before calling dappConfirmationStore
    testState.isExtension = false;
    testState.isDesktop = true;
    testState.walletStatus = WalletStatus.Locked;
    mockWithUnlocked.mockRejectedValue(Object.assign(new Error('Wallet is locked'), { reason: 'locked' }));
    const pendingMobile = dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq());
    await flush();
    expect(mockRequestConfirmation).not.toHaveBeenCalled();
    testState.walletStatus = WalletStatus.Ready;
    mockWithUnlocked.mockImplementation(async (fn: (ctx: unknown) => unknown) =>
      fn({
        vault: {
          fetchAccounts: mockFetchAccounts,
          signGuardianAuth: mockSignGuardianAuth,
          signMultisigProposal: mockSignMultisigProposal
        }
      })
    );
    for (const listener of [...testState.storeListeners]) listener({ status: WalletStatus.Ready });
    await expect(pendingMobile).resolves.toEqual({
      type: MidenDAppMessageType.GuardianAuthResponse,
      ...DEFAULT_SIGNED
    });
  });

  it('refuses invalid params, unknown session, wrong account, wrong signer commitment, decline, and locked cooldown', async () => {
    await expect(
      dapp.requestGuardianAuth(ORIGIN, {
        ...makeGuardianAuthReq(),
        operation: undefined as unknown as GuardianAuthOperation
      })
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq(makeLookupOp(), { sourceAccountId: '' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq(makeLookupOp(), { version: 2 as unknown as 1 }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);

    await expect(dapp.requestGuardianAuth('https://other.example', makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );

    testState.currentAccount = 'other-account';
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );

    // Wrong signing commitment relative to session
    testState.currentAccount = ACCOUNT;
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq(makeLookupOp(), { sourcePublicKey: u8ToB64(new Uint8Array(32).fill(5)) })
      )
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);

    // signerCommitment mismatches across sessionRevokeAll, lookup, and accountRequest
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq({
          kind: 'sessionRevokeAll',
          signerCommitment: `0x${'22'.repeat(32)}`,
          timestampMs: 1_700_000_000_000
        })
      )
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq({
          kind: 'lookup',
          signerCommitment: `0x${'22'.repeat(32)}`,
          keyCommitment: `0x${'22'.repeat(32)}`,
          timestampMs: 1_700_000_000_000
        })
      )
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq({
          kind: 'accountRequest',
          signerCommitment: `0x${'22'.repeat(32)}`,
          accountId: MULTISIG_ADDR,
          timestamp: 1_700_000_000_000
        })
      )
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);

    // Client digest mismatch reported by computeGuardianAuthDigest rejects as InvalidParams
    mockComputeGuardianAuthDigest.mockImplementationOnce(() => {
      throw new Error('Guardian auth digest does not match the reconstructed request');
    });
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.InvalidParams
    );

    // Session grant origin mismatch rejects before confirmation
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq({
          kind: 'sessionGrant',
          signerCommitment: SIGNER_COMMIT_HEX,
          grant: {
            signerCommitment: SIGNER_COMMIT_HEX,
            sessionPublicKey: SESSION_PUB_HEX,
            origin: 'https://evil.example',
            issuedAt: 1_700_000_000,
            expiresAt: 1_700_003_600,
            guardianCommitment: `0x${'33'.repeat(32)}`,
            network: 'testnet'
          }
        })
      )
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);

    // Declined confirmation
    mockRequestConfirmation.mockResolvedValueOnce({ confirmed: false });
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    expect(mockSignGuardianAuth).not.toHaveBeenCalled();

    // Cooldown refusal when wallet is locked
    noteLockedPromptEnded(ORIGIN);
    testState.walletStatus = WalletStatus.Locked;
    mockWithUnlocked.mockRejectedValue(Object.assign(new Error('Wallet is locked'), { reason: 'locked' }));
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(WALLET_LOCKED_REFUSAL);
  });

  it('authorizes via ownHotCommitmentOf for Guardian accounts and refuses missing pre/post-confirm keys and self targets', async () => {
    // Hot key commitment in slot 1 succeeds via ownHotCommitmentOf even when slot 0 is a different signer
    testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.Guardian, hotPublicKey: HOT_PUB_HEX }];
    testState.commitments = [new Uint8Array(32).fill(9), HOT_COMMIT_BYTES];
    mockCommitmentFromPublicKeyHex.mockResolvedValue(HOT_COMMIT_HEX);
    seedSession(ORIGIN, { publicKey: HOT_COMMIT_B64 });
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq(
          {
            kind: 'lookup',
            guardianEndpoint: 'https://guardian.testnet.miden.io',
            signerCommitment: HOT_COMMIT_HEX,
            keyCommitment: HOT_COMMIT_HEX,
            timestampMs: 1_700_000_000_000
          },
          { sourcePublicKey: HOT_COMMIT_B64 }
        )
      )
    ).resolves.toMatchObject({ type: MidenDAppMessageType.GuardianAuthResponse });

    mockCommitmentFromPublicKeyHex.mockResolvedValue(SIGNER_COMMIT_HEX);

    // Pre-confirm commitment missing
    mockRequestConfirmation.mockClear();
    seedSession(ORIGIN, { publicKey: SIGNER_COMMIT_B64 });
    testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.Guardian }];
    testState.commitments = [new Uint8Array(32).fill(9)];
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    expect(mockRequestConfirmation).not.toHaveBeenCalled();

    // Post-confirm key rotation removes commitment while modal was open
    mockSignGuardianAuth.mockClear();
    testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.Guardian, hotPublicKey: HOT_PUB_HEX }];
    testState.commitments = [SIGNER_COMMIT_BYTES];
    mockRequestConfirmation.mockImplementationOnce(async () => {
      testState.commitments = [new Uint8Array(32).fill(8)];
      return { confirmed: true };
    });
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    expect(mockSignGuardianAuth).not.toHaveBeenCalled();

    // Self-account / second wallet account target refusal
    testState.commitments = [SIGNER_COMMIT_BYTES];
    testState.accounts = [
      { publicKey: ACCOUNT, type: WalletType.Guardian, hotPublicKey: HOT_PUB_HEX },
      { publicKey: 'mtst1wallet2', type: WalletType.OnChain }
    ];
    await expect(
      dapp.requestGuardianAuth(
        ORIGIN,
        makeGuardianAuthReq({
          kind: 'accountRequest',
          guardianEndpoint: 'https://guardian.testnet.miden.io',
          signerCommitment: SIGNER_COMMIT_HEX,
          accountId: 'mtst1wallet2',
          timestamp: 1_700_000_000_000
        })
      )
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);
  });

  it('propagates retryable WasmClientPoisonedError during commitment lookup and digest validation', async () => {
    mockMidenClient.getAccount.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog', new Error('evicted')));
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(WasmClientPoisonedError);
  });
});

describe('requestMultisigProposalApproval', () => {
  it('approves with and without optional commitment/endpoint/signerCommitment and noteFlow, and renders preview rows', async () => {
    const commitHex = `0x${'cd'.repeat(32)}`;
    const req = makeProposalReq({
      commitment: commitHex,
      guardianEndpoint: 'https://guardian.testnet.miden.io/',
      signerCommitment: SIGNER_COMMIT_HEX
    });
    const res = await dapp.requestMultisigProposalApproval(ORIGIN, req);
    expect(res).toEqual({
      type: MidenDAppMessageType.MultisigProposalApprovalResponse,
      ...DEFAULT_SIGNED
    });
    expect(mockRequestConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'multisigProposalApproval',
        noteFlow: {
          inputCount: 0,
          inputs: [],
          outputs: [{ id: 'note-out-1', kind: 'P2ID', visibility: 'public', assets: [] }]
        },
        transactionMessages: expect.arrayContaining([
          'Guardian, https://guardian.testnet.miden.io',
          expect.stringContaining('Multisig account, mtst1azc'),
          expect.stringContaining('Proposal commitment, 0xcdcd'),
          'Sending, -1 MIDEN',
          'Notes, 0 consumed / 1 created',
          'Network fee, -0.0001 MIDEN'
        ])
      })
    );
    expect(mockSignMultisigProposal).toHaveBeenCalledWith(ACCOUNT, SIGNER_COMMIT_B64, req.txSummary, {
      expectedMultisigAccountId: MULTISIG_ADDR,
      expectedCommitment: commitHex,
      expectedSignerCommitment: SIGNER_COMMIT_HEX
    });

    // Without optional fields and when noteFlowFromTransaction throws non-trap error -> still approves without noteFlow
    mockRequestConfirmation.mockClear();
    mockSignMultisigProposal.mockResolvedValueOnce({
      signature: DEFAULT_SIGNED.signature,
      scheme: 'falcon',
      signedCommitment: SIGNER_COMMIT_B64
    });
    mockNoteFlowFromTransaction.mockImplementationOnce(() => {
      throw new Error('note detail decode unavailable');
    });
    const reqWithoutOpt = makeProposalReq({ multisigAccountId: undefined });
    const falconRes = await dapp.requestMultisigProposalApproval(ORIGIN, reqWithoutOpt);
    expect(falconRes).toEqual({
      type: MidenDAppMessageType.MultisigProposalApprovalResponse,
      signature: DEFAULT_SIGNED.signature,
      scheme: 'falcon',
      signedCommitment: SIGNER_COMMIT_B64
    });
    expect('publicKey' in falconRes).toBe(false);
    const secondPrompt = mockRequestConfirmation.mock.calls[0]![0] as Record<string, unknown>;
    expect(secondPrompt.noteFlow).toBeNull();
    expect(mockSignMultisigProposal).toHaveBeenLastCalledWith(ACCOUNT, SIGNER_COMMIT_B64, reqWithoutOpt.txSummary, {
      expectedMultisigAccountId: undefined,
      expectedCommitment: undefined,
      expectedSignerCommitment: undefined
    });
  });

  it('approves via extension popup and handles decline, invalid params, commitment/signer mismatch, unknown fee, and kills', async () => {
    // Extension popup happy path + ignore unrelated intercom message
    testState.isExtension = true;
    const ext = await runExtensionPopup(() =>
      dapp.requestMultisigProposalApproval(
        ORIGIN,
        makeProposalReq({ guardianEndpoint: 'https://guardian.testnet.miden.io/' })
      )
    );
    const payloadRes = (await ext.getPayload()) as { payload: Record<string, unknown> };
    expect(payloadRes.payload).toMatchObject({
      type: 'multisigProposalApproval',
      origin: ORIGIN,
      multisigAccountId: MULTISIG_ADDR,
      guardianEndpoint: 'https://guardian.testnet.miden.io',
      sourcePublicKey: SIGNER_COMMIT_B64
    });
    expect(await ext.decide(MidenMessageType.DAppGetPayloadRequest, { confirmed: true })).toBeUndefined();
    await ext.decide(MidenMessageType.DAppSignConfirmationRequest, { confirmed: true });
    await ext.promise;
    expect(ext.getSettled()).toEqual({
      ok: true,
      value: { type: MidenDAppMessageType.MultisigProposalApprovalResponse, ...DEFAULT_SIGNED }
    });

    // Validation & parameter failures
    testState.isExtension = false;
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ version: 2 as 1 }))).rejects.toThrow(
      MidenDAppErrorType.InvalidParams
    );
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ txSummary: '' }))).rejects.toThrow(
      MidenDAppErrorType.InvalidParams
    );
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ commitment: '0x1234' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ guardianEndpoint: 'http://insecure.example' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ signerCommitment: 'bad' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ commitment: `0x${'ff'.repeat(32)}` }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ signerCommitment: `0x${'22'.repeat(32)}` }))
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ txSummary: 'not-valid-base64!!!' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ txSummary: u8ToB64(new Uint8Array(0)) }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(
        ORIGIN,
        makeProposalReq({ txSummary: 'A'.repeat(MAX_TX_SUMMARY_B64_CHARS + 1) })
      )
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: '   ' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: 'invalid-account-id' }))
    ).rejects.toThrow(MidenDAppErrorType.InvalidParams);

    // Pre-confirm commitment missing
    testState.commitments = [new Uint8Array(32).fill(9)];
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    testState.commitments = [SIGNER_COMMIT_BYTES];

    // Mismatched declared multisigAccountId
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: 'mtst1different' }))
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);

    // Summary targets a wallet account
    (sdk.TransactionSummary as { deserialize: jest.Mock }).deserialize.mockImplementationOnce(() => ({
      accountDelta: () => ({ id: () => ({ toString: () => ACCOUNT, free: jest.fn() }), free: jest.fn() }),
      toCommitment: () => ({ toHex: () => `0x${'cd'.repeat(32)}`, free: jest.fn() }),
      free: jest.fn()
    }));
    await expect(
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: ACCOUNT }))
    ).rejects.toThrow(MidenDAppErrorType.NotGranted);

    // Unknown chain fee (sync/refresh null & cacheScope change)
    mockRefreshVerificationBaseFee.mockResolvedValueOnce(null);
    mockIsFeeKnownAbsent.mockReturnValueOnce(false);
    mockSyncFee = null;
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    mockSyncFee = 2;
    mockCacheScope.mockReturnValueOnce('rpc|testnet').mockReturnValueOnce('rpc|devnet');
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    mockCacheScope.mockReturnValue('rpc|testnet');

    // Bad TransactionSummary bytes throw InvalidParams; non-extension decline throws NotGranted
    (sdk.TransactionSummary as { deserialize: jest.Mock }).deserialize.mockImplementationOnce(() => {
      throw new Error('corrupt summary');
    });
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      MidenDAppErrorType.InvalidParams
    );

    mockRequestConfirmation.mockResolvedValueOnce({ confirmed: false });
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );

    // Retryable kill preserved across deserialize & noteFlowFromTransaction
    (sdk.TransactionSummary as { deserialize: jest.Mock }).deserialize.mockImplementationOnce(() => {
      throw new WasmClientPoisonedError('watchdog', new Error('evicted during deserialize'));
    });
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      WasmClientPoisonedError
    );

    mockNoteFlowFromTransaction.mockImplementationOnce(() => {
      throw new WasmClientPoisonedError('watchdog', new Error('evicted during noteFlow'));
    });
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      WasmClientPoisonedError
    );
  });

  it('rejects unconnected cosign requests with NotGranted before ensureSdkWasmReady, atob, or accountRefToSdk', async () => {
    delete testState.storage[STORAGE_KEY];
    const { ensureSdkWasmReady } = jest.requireMock('lib/miden-chain/constants') as {
      ensureSdkWasmReady: jest.Mock;
    };
    const atobSpy = jest.spyOn(globalThis, 'atob');
    try {
      await expect(
        dapp.requestGuardianAuth('https://unconnected.example', {
          ...makeGuardianAuthReq(),
          operation: undefined as never
        })
      ).rejects.toThrow(MidenDAppErrorType.InvalidParams);

      seedSession(ORIGIN);
      testState.currentAccount = 'other-account';
      ensureSdkWasmReady.mockClear();
      mockWithUnlocked.mockClear();
      mockGetCurrentAccountPublicKey.mockClear();
      await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
        MidenDAppErrorType.NotGranted
      );
      expect(ensureSdkWasmReady).not.toHaveBeenCalled();
      expect(mockWithUnlocked).not.toHaveBeenCalled();
      expect(mockGetCurrentAccountPublicKey).toHaveBeenCalledTimes(1);

      // Cross-encoding mismatch ('0x...' vs 'acc-1') defers to locked prepare rather than pre-WASM check.
      testState.currentAccount = `0x${'11'.repeat(15)}`;
      ensureSdkWasmReady.mockClear();
      mockWithUnlocked.mockClear();
      mockGetCurrentAccountPublicKey.mockClear();
      await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
        MidenDAppErrorType.NotGranted
      );
      expect(ensureSdkWasmReady).toHaveBeenCalledTimes(1);
      expect(mockWithUnlocked).toHaveBeenCalledTimes(1);
      expect(mockGetCurrentAccountPublicKey).toHaveBeenCalledTimes(2);
      testState.currentAccount = ACCOUNT;

      delete testState.storage[STORAGE_KEY];
      ensureSdkWasmReady.mockClear();
      mockAccountRefToSdk.mockClear();
      await expect(
        dapp.requestGuardianAuth(
          ORIGIN,
          makeGuardianAuthReq({
            kind: 'accountRequest',
            guardianEndpoint: 'https://guardian.testnet.miden.io',
            signerCommitment: SIGNER_COMMIT_HEX,
            accountId: MULTISIG_ADDR,
            timestamp: 1_700_000_000_000,
            requestPayload: '!!!invalid-base64!!!'
          })
        )
      ).rejects.toThrow(MidenDAppErrorType.NotGranted);
      expect(ensureSdkWasmReady).not.toHaveBeenCalled();
      expect(atobSpy).not.toHaveBeenCalled();

      await expect(
        dapp.requestMultisigProposalApproval(
          ORIGIN,
          makeProposalReq({ txSummary: '!!!invalid-base64!!!', multisigAccountId: 'bad-id' })
        )
      ).rejects.toThrow(MidenDAppErrorType.NotGranted);
      expect(ensureSdkWasmReady).not.toHaveBeenCalled();
      expect(mockAccountRefToSdk).not.toHaveBeenCalled();
      expect(atobSpy).not.toHaveBeenCalled();
    } finally {
      atobSpy.mockRestore();
    }
  });

  it('rejects invalid multisigAccountId for a connected session when locked without opening unlock UI, and runs accountRefToSdk in WASM lock with trap-safe free', async () => {
    testState.walletStatus = WalletStatus.Locked;
    try {
      mockAccountRefToSdk.mockImplementationOnce(() => {
        expect(currentWasmHold).not.toBeNull();
        throw new Error('invalid account ref');
      });
      await expect(
        dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: 'invalid-account-id' }))
      ).rejects.toThrow(MidenDAppErrorType.InvalidParams);
      expect(mockWithUnlocked).not.toHaveBeenCalled();
      expect(mockRequestConfirmation).not.toHaveBeenCalled();
    } finally {
      testState.walletStatus = WalletStatus.Ready;
    }

    const freeSpy = jest.fn();
    mockAccountRefToSdk.mockImplementationOnce(() => {
      expect(currentWasmHold).not.toBeNull();
      return { free: freeSpy };
    });
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).resolves.toMatchObject({
      type: MidenDAppMessageType.MultisigProposalApprovalResponse
    });
    expect(freeSpy).toHaveBeenCalledTimes(1);

    mockAccountRefToSdk.mockImplementationOnce(() => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      WebAssembly.RuntimeError
    );

    const summaryTrapFreeSpy = jest.fn();
    (sdk.TransactionSummary as { deserialize: jest.Mock }).deserialize.mockImplementationOnce(() => ({
      accountDelta: () => {
        throw new WebAssembly.RuntimeError('unreachable');
      },
      free: summaryTrapFreeSpy
    }));
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      /RuntimeError: unreachable/
    );
    expect(summaryTrapFreeSpy).not.toHaveBeenCalled();
  });

  it('refuses missing or rotated Guardian hotPublicKey pre-prompt with NotGranted and maps CosignNotGrantedError to NotGranted', async () => {
    // Guardian without hotPublicKey must be rejected pre-prompt even if slot 0 matches signer commitment
    mockRequestConfirmation.mockClear();
    testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.Guardian }];
    testState.commitments = [SIGNER_COMMIT_BYTES];
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(/no active everyday key/i);
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    expect(mockRequestConfirmation).not.toHaveBeenCalled();

    // Rotated Guardian hot key -> NotGranted pre-prompt even if old signer commitment is still on-chain
    testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.Guardian, hotPublicKey: HOT_PUB_HEX }];
    mockCommitmentFromPublicKeyHex.mockResolvedValue(HOT_COMMIT_HEX);
    await expect(dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    expect(mockRequestConfirmation).not.toHaveBeenCalled();
    mockCommitmentFromPublicKeyHex.mockResolvedValue(SIGNER_COMMIT_HEX);

    // Current account changing mid-prompt fails post-approval check, with Vault.getCurrentAccountPublicKey called outside lock
    mockSignGuardianAuth.mockClear();
    let switchedAccount = ACCOUNT;
    mockGetCurrentAccountPublicKey.mockImplementation(async () => {
      expect(currentWasmHold).toBeNull();
      return switchedAccount;
    });
    mockRequestConfirmation.mockImplementationOnce(async () => {
      switchedAccount = 'acc-2';
      return { confirmed: true };
    });
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      MidenDAppErrorType.NotGranted
    );
    expect(mockSignGuardianAuth).not.toHaveBeenCalled();

    // CosignNotGrantedError from Vault maps through dappRequestFailure to NotGranted
    mockGetCurrentAccountPublicKey.mockImplementation(async () => testState.currentAccount);
    const publicErrMod = jest.requireActual('lib/miden/back/public-error') as {
      CosignNotGrantedError?: new (message: string) => Error;
    };
    expect(publicErrMod.CosignNotGrantedError).toBeDefined();
    mockSignGuardianAuth.mockRejectedValueOnce(new publicErrMod.CosignNotGrantedError!('signer rotated'));
    await expect(dapp.requestGuardianAuth(ORIGIN, makeGuardianAuthReq())).rejects.toThrow(
      `${MidenDAppErrorType.NotGranted}: signer rotated`
    );
  });

  it('uses canonical Bech32 view.account and surfaces storageChanged rows in mobile/desktop and extension', async () => {
    const hexId = `0x${'12'.repeat(15)}`;
    const bech32Multisig = 'mtst1ap32p23354g7sqqpq7g4369p555qqqqz7g5';
    (sdk.TransactionSummary as { deserialize: jest.Mock }).deserialize.mockImplementationOnce(() => ({
      accountDelta: () => ({ id: () => ({ toString: () => hexId, free: jest.fn() }), free: jest.fn() }),
      toCommitment: () => ({
        toHex: () => `0x${'cd'.repeat(32)}`,
        serialize: () => new Uint8Array(32).fill(0xcd),
        free: jest.fn()
      }),
      free: jest.fn()
    }));
    mockSummaryToView.mockReturnValueOnce({
      account: bech32Multisig,
      outgoing: [],
      incoming: [],
      outgoingNfts: [],
      incomingNfts: [],
      unlistedAssets: 0,
      inputNotesConsumed: 0,
      outputNotesCreated: 0,
      storageChanged: true
    });

    await dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: undefined }));
    expect(mockRequestConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({
        transactionMessages: [
          `Multisig account, ${bech32Multisig}`,
          `Proposal commitment, 0x${'cd'.repeat(32)}`,
          'Signing, a multisig proposal that changes account storage',
          'Assets, no fungible asset moves',
          'Notes, 0 consumed / 0 created',
          'Changes this account\u2019s stored data'
        ]
      })
    );

    // Extension path with omitted req.multisigAccountId and hex delta.id().toString()
    testState.isExtension = true;
    (sdk.TransactionSummary as { deserialize: jest.Mock }).deserialize.mockImplementationOnce(() => ({
      accountDelta: () => ({ id: () => ({ toString: () => hexId, free: jest.fn() }), free: jest.fn() }),
      toCommitment: () => ({
        toHex: () => `0x${'cd'.repeat(32)}`,
        serialize: () => new Uint8Array(32).fill(0xcd),
        free: jest.fn()
      }),
      free: jest.fn()
    }));
    mockSummaryToView.mockReturnValueOnce({
      account: bech32Multisig,
      outgoing: [],
      incoming: [],
      outgoingNfts: [],
      incomingNfts: [],
      unlistedAssets: 0,
      inputNotesConsumed: 0,
      outputNotesCreated: 1,
      storageChanged: true
    });
    const extPopup = await runExtensionPopup(() =>
      dapp.requestMultisigProposalApproval(ORIGIN, makeProposalReq({ multisigAccountId: undefined }))
    );
    const payloadRes = (await extPopup.getPayload()) as { payload?: { multisigAccountId?: string } };
    expect(payloadRes.payload?.multisigAccountId).toBe(bech32Multisig);
    await extPopup.decide(MidenMessageType.DAppSignConfirmationRequest, { confirmed: true });
    await extPopup.promise;
    expect(extPopup.getSettled()).toMatchObject({
      ok: true,
      value: { type: MidenDAppMessageType.MultisigProposalApprovalResponse }
    });
    testState.isExtension = false;
  });

  it('frees Word[] commitment handles in requestPermission and requestSign while keeping vault.fetchAccounts outside the lock', async () => {
    testState.isExtension = true;
    delete testState.storage[STORAGE_KEY];
    const permWords = [
      { serialize: () => SIGNER_COMMIT_BYTES, toHex: () => SIGNER_COMMIT_HEX, free: jest.fn() },
      { serialize: () => HOT_COMMIT_BYTES, toHex: () => HOT_COMMIT_HEX, free: jest.fn() }
    ];
    mockFetchAccounts.mockClear();
    mockFetchAccounts.mockImplementationOnce(async () => {
      expect(currentWasmHold).toBeNull();
      return testState.accounts;
    });
    mockCommitmentFromPublicKeyHex.mockImplementationOnce(async () => {
      expect(currentWasmHold).not.toBeNull();
      return SIGNER_COMMIT_HEX;
    });
    mockMidenClient.getAccount.mockResolvedValueOnce({
      getPublicKeyCommitments: () => permWords
    });
    const permPopup = await runExtensionPopup(() =>
      dapp.requestPermission(ORIGIN, {
        type: MidenDAppMessageType.PermissionRequest,
        appMeta: { name: 'Cosign DApp' },
        privateDataPermission: 'UPON_REQUEST' as never,
        allowedPrivateData: 0 as never,
        force: false,
        network: 'testnet' as never
      })
    );
    await permPopup.getPayload();
    await permPopup.decide(MidenMessageType.DAppPermConfirmationRequest, {
      confirmed: true,
      accountPublicKey: ACCOUNT,
      privateDataPermission: 'UPON_REQUEST'
    });
    await permPopup.promise;
    expect(permPopup.getSettled()).toMatchObject({ ok: true, value: { accountId: ACCOUNT } });
    expect(mockFetchAccounts).toHaveBeenCalledTimes(1);
    expect(permWords[0]!.free).toHaveBeenCalledTimes(1);
    expect(permWords[1]!.free).toHaveBeenCalledTimes(1);

    // Non-extension readApprovedKeyBefore keeps vault.fetchAccounts outside lock and frees Word[] handles
    testState.isExtension = false;
    delete testState.storage[STORAGE_KEY];
    const mobileWords = [
      { serialize: () => SIGNER_COMMIT_BYTES, toHex: () => SIGNER_COMMIT_HEX, free: jest.fn() },
      { serialize: () => HOT_COMMIT_BYTES, toHex: () => HOT_COMMIT_HEX, free: jest.fn() }
    ];
    mockFetchAccounts.mockClear();
    mockFetchAccounts.mockImplementationOnce(async () => {
      expect(currentWasmHold).toBeNull();
      return testState.accounts;
    });
    mockCommitmentFromPublicKeyHex.mockImplementationOnce(async () => {
      expect(currentWasmHold).not.toBeNull();
      return SIGNER_COMMIT_HEX;
    });
    mockMidenClient.getAccount.mockResolvedValueOnce({
      getPublicKeyCommitments: () => mobileWords
    });
    mockRequestConfirmation.mockResolvedValueOnce({
      confirmed: true,
      accountPublicKey: ACCOUNT,
      privateDataPermission: 'UPON_REQUEST'
    });
    await expect(
      dapp.requestPermission(ORIGIN, {
        type: MidenDAppMessageType.PermissionRequest,
        appMeta: { name: 'Cosign DApp' },
        privateDataPermission: 'UPON_REQUEST' as never,
        allowedPrivateData: 0 as never,
        force: false,
        network: 'testnet' as never
      })
    ).resolves.toMatchObject({ accountId: ACCOUNT });
    expect(mockFetchAccounts).toHaveBeenCalledTimes(1);
    expect(mobileWords[0]!.free).toHaveBeenCalledTimes(1);
    expect(mobileWords[1]!.free).toHaveBeenCalledTimes(1);
    testState.isExtension = true;

    seedSession(ORIGIN);
    testState.accounts = [{ publicKey: ACCOUNT, type: WalletType.OnChain, hotPublicKey: HOT_PUB_HEX }];
    const signWords = [
      { serialize: () => new Uint8Array(32).fill(5), toHex: () => `0x${'05'.repeat(32)}`, free: jest.fn() },
      { serialize: () => SIGNER_COMMIT_BYTES, toHex: () => SIGNER_COMMIT_HEX, free: jest.fn() }
    ];
    mockFetchAccounts.mockImplementationOnce(async () => {
      expect(currentWasmHold).toBeNull();
      return testState.accounts;
    });
    mockCommitmentFromPublicKeyHex.mockImplementationOnce(async () => {
      expect(currentWasmHold).not.toBeNull();
      return SIGNER_COMMIT_HEX;
    });
    mockMidenClient.getAccount.mockResolvedValueOnce({
      getPublicKeyCommitments: () => signWords
    });
    const signPopup = await runExtensionPopup(() =>
      dapp.requestSign(ORIGIN, {
        type: MidenDAppMessageType.SignRequest,
        sourceAccountId: ACCOUNT,
        sourcePublicKey: SIGNER_COMMIT_B64,
        kind: 'word',
        payload: u8ToB64(new Uint8Array(32).fill(1))
      })
    );
    await signPopup.getPayload();
    await signPopup.decide(MidenMessageType.DAppSignConfirmationRequest, { confirmed: true });
    await signPopup.promise;
    expect(signPopup.getSettled()).toMatchObject({ ok: true, value: { signature: 'sig' } });
    expect(signWords[0]!.free).toHaveBeenCalledTimes(1);
    expect(signWords[1]!.free).toHaveBeenCalledTimes(1);
    testState.isExtension = false;
  });
});
