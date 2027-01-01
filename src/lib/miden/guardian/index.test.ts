/**
 * MultisigService - wraps MultisigClient/Multisig/GuardianHttpClient into a
 * narrower surface used by the wallet. These tests cover:
 *   - constructor / accountId getter
 *   - proposal builders (send, consume, custom)
 *   - signAndExecute / signAndCreateTransactionRequest
 *   - sync retry on "nonce too low", including exhaustion
 *   - importAccountFromGuardian happy + error path
 *   - createSwitchGuardianProposal + finalizeGuardianSwitch
 *
 * All external collaborators are stubbed to keep tests hermetic.
 */

import { Account, NoteScript, NoteType } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient, type Proposal } from '@openzeppelin/miden-multisig-client';

import { signalGuardianStateAdopted } from 'lib/backup/adopt-signal';
import type { MidenClientInterface } from 'lib/miden/sdk/miden-client-interface';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { setDocumentGuardians } from 'lib/miden-chain/guardian-registry';
import { __resetBackgroundTimeForTest, initBackgroundTimeTracking } from 'lib/mobile/background-time';
import { installHiddenDocument } from 'lib/mobile/testing/hidden-document';
import type { GuardianSignatureSwitchTerms } from 'lib/shared/types';
import { snapshotCrashDiagnostics, withProposalStep } from 'lib/telemetry/crash-diagnostics';

import { directSwitchTriggerFor } from './direct-switch';
import { GuardianProbeTimeoutError, OUTGOING_GUARDIAN_DEADLINE_MS } from './discover';
import {
  classifyAccountCommitmentRelation,
  GuardianReRegisterRefusedError,
  isGuardianAuthRejection,
  isProposalChainSyncError,
  isPostPushProposalVerificationFailure,
  isProposalIdMismatchError,
  MAX_SIGNERS,
  MultisigService,
  POST_COMMIT_GUARDIAN_TIMEOUT_MS,
  PRIOR_CANDIDATE_CHECK_TIMEOUT_MS,
  ProposalChainSyncError,
  ProposalIdMismatchError,
  type AbandonTicket,
  type ProposalSyncPhase,
  SignerSetFullError
} from './index';
import {
  GUARDIAN_REGISTER_RETRY_MAX_DELAY_MS,
  GUARDIAN_RETRY_MAX_ATTEMPTS,
  isGuardianStateNotOnChain,
  isNewGuardianAnswer,
  NEW_GUARDIAN_PUBKEY_TIMEOUT_MS
} from './serialize';
import { WalletSigner } from './signer';
import { EmptyIgnoredInputNotesError } from './tip-execution';
import { withWasmClientLock, type WasmClientLockOptions } from '../sdk/miden-client';
import { WASM_LOCK_SYNC_WATCHDOG_MS, WasmClientPoisonedError } from '../sdk/wasm-client-poison';

/**
 * Fire retry BACKOFFS immediately without disabling request DEADLINES.
 *
 * These tests replaced `setTimeout` with an immediate-invoke stub so they would
 * not sit on real backoff timers. That also fires the `withTimeout` deadlines the
 * guardian calls are wrapped in, so every bounded request "timed out" on its
 * first tick - the stub silently rewrote what was under test. Bounded by the cap
 * on the delays being skipped (`GUARDIAN_REGISTER_RETRY_MAX_DELAY_MS`, and the
 * shorter sync retry wait below it), so anything longer - i.e. a deadline - keeps
 * a real timer and never fires before the promise it guards settles.
 */
const skipRetryBackoffs = () => {
  const original = global.setTimeout;
  (global as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
    if ((ms ?? 0) <= GUARDIAN_REGISTER_RETRY_MAX_DELAY_MS) {
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return original(fn, ms);
  }) as typeof setTimeout;
  return () => {
    (global as unknown as { setTimeout: typeof setTimeout }).setTimeout = original;
  };
};

const mockObserveProposalCreateRejection = jest.fn<void, [unknown, string?]>();
jest.mock('lib/telemetry/proposal-create-diagnostics', () => {
  const actual = jest.requireActual('lib/telemetry/proposal-create-diagnostics');
  return {
    ...actual,
    observeProposalCreateRejection: (error: unknown, api?: string) => {
      mockObserveProposalCreateRejection(error, api);
      return actual.observeProposalCreateRejection(error, api);
    }
  };
});

const mockGetEffectiveRpcUrl = jest.fn<string, []>();
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    getEffectiveRpcUrl: () =>
      mockGetEffectiveRpcUrl.getMockImplementation() ? mockGetEffectiveRpcUrl() : actual.getEffectiveRpcUrl()
  };
});

const mockRefreshVerificationBaseFee = jest.fn(async (): Promise<number | null> => 10);
const mockCacheScope = jest.fn(() => 'testnet-scope');
const mockIsVerificationBaseFeeKnownAbsent = jest.fn(() => false);
const mockGetVerificationBaseFeeSync = jest.fn((): number | null => 10);
const mockGetNativeAssetIdSync = jest.fn((): string | null => 'mtst1native');
jest.mock('lib/miden-chain/native-asset', () => ({
  refreshVerificationBaseFee: () => mockRefreshVerificationBaseFee(),
  cacheScope: () => mockCacheScope(),
  isVerificationBaseFeeKnownAbsent: () => mockIsVerificationBaseFeeKnownAbsent(),
  getVerificationBaseFeeSync: () => mockGetVerificationBaseFeeSync(),
  getNativeAssetIdSync: () => mockGetNativeAssetIdSync()
}));

const mockFetchFromStorage = jest.fn();
jest.mock('../front/storage', () => ({
  fetchFromStorage: (...args: unknown[]) => mockFetchFromStorage(...args)
}));

jest.mock('lib/settings/constants', () => ({}));

jest.mock('lib/shared/helpers', () => ({
  u8ToB64: jest.fn(() => 'base64-bytes'),
  b64ToU8: jest.fn(() => new Uint8Array([1, 2, 3]))
}));

// Keep the id parser simple - we only assert it was called with the inputs we
// passed; the real implementation parses bech32/hex, which needs WASM.
const mockAccountRefToSdk = jest.fn((ref: string) => ({ toString: () => `sdk(${ref})` }));
const mockFeeAwareRequestBuilder = jest.fn();
const mockFeeSalt = { kind: 'fee-salt' };
jest.mock('../sdk/helpers', () => ({
  accountRefToSdk: (...args: unknown[]) => mockAccountRefToSdk(...(args as [string])),
  feeAwareRequestBuilder: (...args: unknown[]) => mockFeeAwareRequestBuilder(...args),
  randomFeeSalt: () => mockFeeSalt
}));

// Records which hold each chain sync ran under, and drives the raw client's `syncChain`.
const syncHoldsSeen: Array<object | null> = [];
const mockSyncAndRecordFeeFaucet = jest.fn(
  async (_client: unknown, sync: () => Promise<unknown>, assertLive: () => void = () => {}) => {
    syncHoldsSeen.push(currentWasmHold);
    const summary = await sync();
    assertLive();
    return summary;
  }
);
jest.mock('../sdk/sync-and-record-fee-faucet', () => ({
  syncAndRecordFeeFaucet: (...args: Parameters<typeof mockSyncAndRecordFeeFaucet>) =>
    mockSyncAndRecordFeeFaucet(...args)
}));

const mockGetAccount = jest.fn();
const mockAccountGet = jest.fn();
const mockAccountInspectorFromAccount = jest.fn();
const mockSyncState = jest.fn(async () => {});
const callOrder: string[] = [];
const mockSyncChain = jest.fn(async () => {
  callOrder.push('syncChain');
});
const mockRawWebClient = {
  kind: 'raw-web-client',
  syncChain: () => mockSyncChain(),
  accounts: { get: (...args: unknown[]) => mockAccountGet(...args) }
};
const mockBuildPswapCancelRequest = jest.fn();
const mockBuildPswapConsumeRequest = jest.fn(async (..._args: unknown[]) => new Uint8Array([6, 6, 1]));
type BuildClaimPacketConsumeRequest = MidenClientInterface['buildClaimPacketConsumeRequest'];
const mockBuildClaimPacketConsumeRequest = jest.fn<
  ReturnType<BuildClaimPacketConsumeRequest>,
  Parameters<BuildClaimPacketConsumeRequest>
>(async () => new Uint8Array([6, 6, 2]));
const mockMidenClient = {
  getAccount: (...args: unknown[]) => mockGetAccount(...args),
  syncState: () => mockSyncState(),
  buildPswapCancelRequest: (...args: unknown[]) => mockBuildPswapCancelRequest(...args),
  buildPswapConsumeRequest: (...args: unknown[]) => mockBuildPswapConsumeRequest(...args),
  buildClaimPacketConsumeRequest: (...args: Parameters<BuildClaimPacketConsumeRequest>) =>
    mockBuildClaimPacketConsumeRequest(...args),
  client: mockRawWebClient
};
// The slice-2 offscreen client proxy reads getAccount through the `lib/...` alias
// of miden-client, which jest mocks separately from the relative specifier below;
// delegate the alias to the same mock so the proxy's flag-off passthrough hits it.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
// `wasmLockOptionsSeen` records every hold's options: with a pass-through lock a
// hold on the 5-minute backstop and one on the sync ceiling are otherwise
// indistinguishable, and the guardian sync is the wallet's DEFAULT account type's
// idle sync (#777).
let currentWasmHold: object | null = null;
const mockYieldWasmClientLock = jest.fn(async <T>(operation: () => Promise<T>, hold?: object): Promise<T> => {
  const previous = currentWasmHold;
  if (hold !== undefined && hold !== previous) throw new Error('yielded a hold this test does not own');
  currentWasmHold = null;
  try {
    return await operation();
  } finally {
    currentWasmHold = previous;
  }
});
let wasmLockTail: Promise<void> = Promise.resolve();
// Set by the one test that needs the watchdog to land mid-build.
let evictDuringClientBuild = false;
// Runs before a hold begins: the time a caller spends queued for the mutex.
let beforeWasmHold: (() => void) | undefined;
// Runs inside a hold's client build.
let duringClientBuild: (() => void) | undefined;
const wasmLockOptionsSeen: unknown[] = [];
const mockRetireWasmClientForCaughtTrap = jest.fn();
jest.mock('../sdk/miden-client', () => {
  // The real error class, so the code under test's poison classifiers see the
  // same shape production throws.
  const { WasmClientPoisonedError: PoisonError } = jest.requireActual('../sdk/wasm-client-poison');
  return {
    getMidenClient: async () => {
      if (evictDuringClientBuild) currentWasmHold = null;
      duringClientBuild?.();
      return mockMidenClient;
    },
    // Models hold OWNERSHIP: the code under test re-checks it after the client build, so a
    // pass-through mock with no hold makes that guard both unreachable and a TypeError.
    getCurrentWasmLockHold: () => currentWasmHold,
    yieldWasmClientLock: (...args: Parameters<typeof mockYieldWasmClientLock>) => mockYieldWasmClientLock(...args),
    // The shared post-await re-check (#788 follow-up). Re-implements the
    // comparison against THIS mock's current hold - a no-op stub here would make
    // every eviction test below vacuously green.
    assertWasmHoldCurrent: (hold: object | null, where: string) => {
      if (hold !== null && currentWasmHold === hold) return;
      throw new PoisonError('watchdog', new Error(`operation abandoned ${where}`));
    },
    retireWasmClientForCaughtTrap: (...a: unknown[]) => mockRetireWasmClientForCaughtTrap(...a),
    withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>, options?: unknown) => {
      wasmLockOptionsSeen.push(options);
      const previous = wasmLockTail;
      let release = () => {};
      wasmLockTail = new Promise<void>(resolve => {
        release = resolve;
      });
      await previous;
      beforeWasmHold?.();
      const hold = {};
      currentWasmHold = hold;
      try {
        return await fn(hold);
      } finally {
        if (currentWasmHold === hold) currentWasmHold = null;
        release();
      }
    }
  };
});

const mockInterfaceClient = { accounts: { insert: jest.fn(async () => {}) } };
jest.mock('../sdk/miden-client-interface', () => ({
  MidenClientInterface: {
    create: jest.fn(async () => ({ client: mockInterfaceClient }))
  }
}));

// Guardian SDK stubs - each constructor pulls from a per-test config so the
// same `new GuardianHttpClient(...)` call can return different behavior per
// test without juggling prototypes.
const guardianConfig: {
  getPubkey: jest.Mock;
  getState: jest.Mock;
  setSigner: jest.Mock;
  getDeltaProposal: jest.Mock;
  pushDelta: jest.Mock;
  configure: jest.Mock;
  getStatus?: jest.Mock;
  getCanonicalNonce?: jest.Mock;
} = {
  getPubkey: jest.fn(),
  getState: jest.fn(),
  setSigner: jest.fn(),
  getDeltaProposal: jest.fn(),
  pushDelta: jest.fn(),
  configure: jest.fn(),
  getStatus: undefined,
  getCanonicalNonce: undefined
};
const multisigClientConfig: { load: jest.Mock } = {
  load: jest.fn()
};

const mockBuildUpdateSignersTransactionRequest = jest.fn(async (..._args: unknown[]) => ({
  request: { kind: 'request' },
  salt: { toHex: () => 'salt-hex' }
}));
// The summary commitment the mocked local execution derives. A proposal made from that summary has it as its id.
const SUMMARY_COMMITMENT = `0x${'5e'.repeat(32)}`;
const mockSummaryFree = jest.fn();
const mockExecuteForSummaryAtTip = jest.fn(async (..._args: unknown[]) => ({
  serialize: () => new Uint8Array([0xab]),
  toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }),
  free: () => mockSummaryFree()
}));
const mockRequestBoundBlockNum = jest.fn((_request: unknown): number | undefined => 4242);
const mockSummaryBoundBlockNum = jest.fn((_summary: unknown): number | undefined => 5150);

jest.mock('@openzeppelin/miden-multisig-client', () => ({
  GuardianHttpClient: jest.fn().mockImplementation(() => ({
    getPubkey: (...a: unknown[]) => guardianConfig.getPubkey(...a),
    getState: (...a: unknown[]) => guardianConfig.getState(...a),
    setSigner: (...a: unknown[]) => guardianConfig.setSigner(...a),
    getDeltaProposal: guardianConfig.getDeltaProposal,
    pushDelta: guardianConfig.pushDelta,
    configure: guardianConfig.configure,
    ...(guardianConfig.getStatus ? { getStatus: (...a: unknown[]) => guardianConfig.getStatus!(...a) } : {}),
    ...(guardianConfig.getCanonicalNonce
      ? { getCanonicalNonce: (...a: unknown[]) => guardianConfig.getCanonicalNonce!(...a) }
      : {})
  })),
  MultisigClient: jest.fn().mockImplementation(() => ({
    load: (...a: unknown[]) => multisigClientConfig.load(...a)
  })),
  buildUpdateSignersTransactionRequest: (...a: unknown[]) => mockBuildUpdateSignersTransactionRequest(...a),
  executeForSummaryAtTip: (...a: unknown[]) => mockExecuteForSummaryAtTip(...a),
  requestBoundBlockNum: (a: unknown) => mockRequestBoundBlockNum(a),
  summaryBoundBlockNum: (a: unknown) => mockSummaryBoundBlockNum(a),
  localExecutionReason: (proposal: { metadata?: { proposalType?: string } }) =>
    proposal?.metadata?.proposalType === 'switch_guardian' ? 'switch_guardian' : null,
  AccountInspector: { fromAccount: (...a: unknown[]) => mockAccountInspectorFromAccount(...a) }
}));

const mockGetSignerDetailsFromAccount = jest.fn();
// The cold lookup by membership. Without a test value it finds nothing.
const mockFindOwnSignerCommitment = jest.fn(async (..._a: unknown[]): Promise<string | undefined> => undefined);
// The on-chain signer set and its membership check, from one array a test sets.
let mockSignerCommitments: string[] = [];
const mockGetSignerCommitmentsFromAccount = jest.fn((..._a: unknown[]) => mockSignerCommitments);
const mockHasSignerCommitment = jest.fn((_account: unknown, commitment: string) =>
  mockSignerCommitments.some(c => c.toLowerCase() === commitment.toLowerCase())
);
// The staleness guard itself is a collaborator here, covered against real
// nonces in account.test.ts; these tests only assert that the import path
// routes its write THROUGH it rather than calling accounts.insert directly.
const mockInsertGuardianAccountMonotonically = jest.fn();
jest.mock('./account', () => ({
  getSignerCommitmentsFromAccount: (...a: unknown[]) => mockGetSignerCommitmentsFromAccount(...a),
  findOwnSignerCommitment: (...a: unknown[]) => mockFindOwnSignerCommitment(...a),
  hasSignerCommitment: (account: unknown, commitment: string) => mockHasSignerCommitment(account, commitment),
  // Kept REAL: it is pure string validation, and it is the guard that keeps a
  // guardian's wire response out of the transaction script source.
  assertGuardianKeyCommitment: jest.requireActual('./account').assertGuardianKeyCommitment,
  getSignerDetailsFromAccount: (...a: unknown[]) => mockGetSignerDetailsFromAccount(...a),
  insertGuardianAccountMonotonically: (...a: unknown[]) => mockInsertGuardianAccountMonotonically(...a),
  // Resolve to the per-account endpoint, falling back to the stored value the
  // fetchFromStorage mock returns - mirrors the real resolveGuardianEndpoint.
  resolveGuardianEndpoint: (acc: { guardianEndpoint?: string }) =>
    acc.guardianEndpoint ?? 'https://stored.guardian.test'
}));

// The shared native-HTTP double records each probe's verdict.
jest.mock('./native-http');
// A pubkey-check deadline no other deadline shares, so a test can tell which one a call reads.
jest.mock('./serialize', () => ({ ...jest.requireActual('./serialize'), NEW_GUARDIAN_PUBKEY_TIMEOUT_MS: 45_000 }));
// The wallet's own nonce-only abandon request, covered against the real client in legacy-abandon.test.ts.
const mockAbandonCandidateByNonce = jest.fn(async (..._args: unknown[]): Promise<{ commitment?: string }> => ({}));
jest.mock('./legacy-abandon', () => ({
  ...jest.requireActual('./legacy-abandon'),
  abandonCandidateByNonce: (...a: unknown[]) => mockAbandonCandidateByNonce(...a)
}));
// The chain wait in front of a switch's registration, covered against the node read in direct-switch.test.ts.
const mockWaitForStateOnChain = jest.fn(async (_accountId: string, _commitmentHex: string) => true);
jest.mock('./direct-switch', () => ({
  ...jest.requireActual('./direct-switch'),
  waitForStateOnChain: (accountId: string, commitmentHex: string) => mockWaitForStateOnChain(accountId, commitmentHex)
}));
const { mockProbeVerdicts, resetMockProbes } =
  jest.requireMock<typeof import('./__mocks__/native-http')>('./native-http');

// atob is globally available on Node 16+ but jsdom stubs can vary - provide
// a deterministic polyfill for these tests.
if (typeof global.atob === 'undefined') {
  global.atob = (str: string) => Buffer.from(str, 'base64').toString('binary');
}

// Augment the existing wasmMock with the bits we need: Account.deserialize, and the
// request deserializer + note array the rebased custom proposal rebuilds through.
const mockAccountDeserialize = jest.fn();
const mockTransactionRequestDeserialize = jest.fn();
const mockTransactionSummaryDeserialize = jest.fn();
const mockWordFromFelts = jest.fn();
const mockNoteArray = jest.fn((notes: unknown) => ({ kind: 'note-array', notes }));
const mockGetAccountDetails = jest.fn();
const mockRpcFree = jest.fn();
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const actual = jest.requireActual('../../../../__mocks__/wasmMock.js');
  return {
    ...actual,
    Account: {
      ...(actual.Account ?? {}),
      deserialize: (...args: unknown[]) => mockAccountDeserialize(...args)
    },
    Endpoint: jest.fn((url: string) => ({ url })),
    RpcClient: jest.fn(() => ({
      getAccountDetails: (...args: unknown[]) => mockGetAccountDetails(...args),
      free: () => mockRpcFree()
    })),
    TransactionRequest: {
      deserialize: (...args: unknown[]) => mockTransactionRequestDeserialize(...args)
    },
    TransactionSummary: { deserialize: (...args: unknown[]) => mockTransactionSummaryDeserialize(...args) },
    Word: Object.assign(actual.Word, { newFromFelts: (...args: unknown[]) => mockWordFromFelts(...args) }),
    NoteArray: function (notes: unknown) {
      return mockNoteArray(notes);
    }
  };
});
// Both specifiers map to the same wasmMock file, so whichever factory registers last is the
// module both resolve to: the two must stay identical.
jest.mock('@miden-sdk/miden-sdk', () => {
  const actual = jest.requireActual('../../../../__mocks__/wasmMock.js');
  return {
    ...actual,
    Account: {
      ...(actual.Account ?? {}),
      deserialize: (...args: unknown[]) => mockAccountDeserialize(...args)
    },
    Endpoint: jest.fn((url: string) => ({ url })),
    RpcClient: jest.fn(() => ({
      getAccountDetails: (...args: unknown[]) => mockGetAccountDetails(...args),
      free: () => mockRpcFree()
    })),
    TransactionRequest: {
      deserialize: (...args: unknown[]) => mockTransactionRequestDeserialize(...args)
    },
    TransactionSummary: { deserialize: (...args: unknown[]) => mockTransactionSummaryDeserialize(...args) },
    Word: Object.assign(actual.Word, { newFromFelts: (...args: unknown[]) => mockWordFromFelts(...args) }),
    NoteArray: function (notes: unknown) {
      return mockNoteArray(notes);
    }
  };
});

jest.mock('lib/backup/adopt-signal', () => ({ signalGuardianStateAdopted: jest.fn() }));

const makeMultisig = (overrides: Partial<Record<string, unknown>> = {}) => ({
  accountId: 'acc-id',
  account: {
    nonce: () => ({ asInt: () => 5n })
  },
  threshold: 1,
  getEffectiveThreshold: jest.fn(() => 1),
  createP2idProposal: jest.fn(async () => ({ kind: 'p2id' })),
  createConsumeNotesProposal: jest.fn(async () => ({ kind: 'consume' })),
  createProposal: jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT })),
  createTransactionProposalRequest: jest.fn(async () => 'tx-req'),
  signProposal: jest.fn(async () => ({ signatures: [] })),
  abandonCandidate: jest.fn(async () => ({ state: 'pending' })),
  abandonStatus: jest.fn(async () => 'waiting'),
  executeProposal: jest.fn(async () => {}),
  syncState: jest.fn(async () => {}),
  // Local IS the on-chain state unless a test says otherwise: the re-register's guard (#1233).
  verifyStateCommitment: jest.fn(async () => ({
    accountId: 'acc-id',
    localCommitment: '0xc0',
    onChainCommitment: '0xc0'
  })),
  getConsumableNotes: jest.fn(async () => ['note-a']),
  createSwitchGuardianProposal: jest.fn(async () => ({
    id: 'switch-proposal',
    nonce: 7,
    txSummary: 'txs-b64',
    metadata: { proposalType: 'switch-guardian' }
  })),
  exportProposalToJson: jest.fn((proposalId: string) => JSON.stringify({ commitment: proposalId })),
  importProposal: jest.fn(async () => ({ id: 'imported' })),
  setGuardianClient: jest.fn(),
  registerOnGuardian: jest.fn(async () => {}),
  guardianPublicKey: 'old-pubkey',
  ...overrides
});

const LEGACY_TICKET: AbandonTicket = { legacy: true };

// A service registers on its `MultisigClient`'s Guardian client until a switch moves it on.
const serviceClient = () => ({ guardianClient: new GuardianHttpClient('https://x') });
// The `/configure` request a registration of `data` sends for this account.
const registeredState = (data: string) =>
  expect.objectContaining({ accountId: 'acc-id', initialState: { data, accountId: 'acc-id' } });
// The signer set a loaded service caches; a re-register replaces it only with a complete fresh read.
const CACHED_SIGNERS = ['0xhot', '0xcold'];
// A complete ECDSA read of an account with these signers, as multisig-client 0.19 reports it.
const ecdsaRead = (signerCommitments: string[]) => ({
  numSigners: signerCommitments.length,
  signerCommitments,
  signers: signerCommitments.map(commitment => ({ commitment, scheme: 'ecdsa' })),
  guardianScheme: 'ecdsa'
});
const ECDSA_READ = ecdsaRead(['0xhot', '0xcold']);

// A proposal path abandons through the service itself, handing over the proposal id it holds.
const stubAbandon = (
  service: MultisigService,
  impl: (nonce: number, proposalId: string | undefined) => Promise<AbandonTicket> = async () => LEGACY_TICKET
) => jest.spyOn(service, 'abandonCandidate').mockImplementation(impl);

// The gate that decides whether the sync loop may cold-re-register, i.e.
// whether this device may POST `/configure`, an account-wide write. Every test
// that drives that path lives in guardian-sync.test.ts, which stubs this module,
// so the real classifier had no test of its own: it could have been inverted or
// deleted with the suite staying green. `isGuardianUnreachableError` already has
// a table like this one; this closes the matching gap for the 401.
describe('isGuardianAuthRejection', () => {
  it.each([
    ['an HTTP 401', { status: 401 }],
    ['the authentication_failed code', { code: 'authentication_failed' }],
    ['the signer_not_authorized code', { code: 'signer_not_authorized' }],
    ['a 401 carrying an unrelated code', { status: 401, code: 'something_else' }]
  ])('recognizes %s', (_label, err) => {
    expect(isGuardianAuthRejection(err)).toBe(true);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'unauthorized'],
    ['a plain Error', new Error('unauthorized')],
    // The neighbours it must not swallow: each one routes somewhere else in the
    // sync loop, and misreading any of them as a 401 would spend the cold
    // re-register budget on a condition it cannot repair.
    ['a 429', { status: 429 }],
    ['a 500', { status: 500 }],
    ['an unknown-account verdict', { code: 'account_not_found' }],
    ['a data_unavailable verdict', { code: 'data_unavailable' }],
    ['a stringly-typed status', { status: '401' }]
  ])('does not recognize %s', (_label, err) => {
    expect(isGuardianAuthRejection(err)).toBe(false);
  });
});

describe('isPostPushProposalVerificationFailure', () => {
  const named = (name: string, message = 'unclassified'): Error => Object.assign(new Error(message), { name });

  it.each([
    ['a message that starts with Invalid proposal:', new Error('Invalid proposal: bad binding')],
    ['BoundBlockMismatchError', named('BoundBlockMismatchError')],
    ['ProposalSaltMalformedError', named('ProposalSaltMalformedError')],
    ['ChainBehindBoundBlockError', named('ChainBehindBoundBlockError')],
    ['a malformed boundBlockNum', new Error('malformed boundBlockNum in proposal metadata')]
  ])('abandons after %s', (_label, error) => {
    expect(isPostPushProposalVerificationFailure(error)).toBe(true);
  });

  it.each([
    ['ProposalIdMismatchError', new ProposalIdMismatchError(`0x${'ab'.repeat(32)}`, `0x${'cd'.repeat(32)}`)],
    ['a named ProposalIdMismatchError', named('ProposalIdMismatchError', 'Invalid proposal: id mismatch')],
    ['TransactionSummaryLayoutError', named('TransactionSummaryLayoutError', 'Invalid proposal: layout')],
    [
      'a pending conflict',
      Object.assign(new Error('Invalid proposal: pending'), { status: 409, code: 'conflict_pending_delta' })
    ],
    ['a request that failed to decode', new Error('failed to decode transaction request')],
    ['any other refusal', new Error('proposal refused')]
  ])('does not abandon %s', (_label, error) => {
    expect(isPostPushProposalVerificationFailure(error)).toBe(false);
  });
});

describe('MultisigService', () => {
  // The cold-bound service a signer change runs on: its request signer is the recovery key.
  // Carries over an `abandonCandidate` stub, which `jest.spyOn` installs on the instance it is given.
  const coldBound = (service: MultisigService) => {
    const bound = new MultisigService(service.multisig, service.client, service.guardianEndpoint, {
      publicKey: '0xcoldpk'
    } as never);
    bound.abandonCandidate = service.abandonCandidate;
    return bound;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // A leaked hold/eviction flag from a prior test would flip an unrelated
    // test's ownership re-checks.
    currentWasmHold = null;
    wasmLockTail = Promise.resolve();
    evictDuringClientBuild = false;
    duringClientBuild = undefined;
    callOrder.length = 0;
    syncHoldsSeen.length = 0;
    mockTransactionRequestDeserialize.mockReset();
    mockAccountGet.mockReset();
    mockAccountGet.mockResolvedValue({ nonce: () => ({ asInt: () => 40n }) });
    mockSummaryBoundBlockNum.mockReset();
    mockSummaryBoundBlockNum.mockImplementation((_summary: unknown) => 5150);
    // The request a custom proposal derives its summary commitment from.
    mockTransactionRequestDeserialize.mockImplementation(() => ({ free: () => {} }));
    mockFetchFromStorage.mockResolvedValue('https://stored.guardian.test');
    // Default: AccountInspector reads an empty signer set unless a test overrides it.
    mockAccountInspectorFromAccount.mockReturnValue({ signerCommitments: [] });
    mockSignerCommitments = [];
    mockFindOwnSignerCommitment.mockResolvedValue('cold-commit-no-prefix');
    guardianConfig.configure.mockReset();
    guardianConfig.configure.mockResolvedValue({ success: true, message: 'ok' });
    mockWaitForStateOnChain.mockReset();
    mockWaitForStateOnChain.mockResolvedValue(true);
  });

  describe('constructor + getters', () => {
    it('accountId delegates to the wrapped Multisig', () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      expect(service.accountId).toBe('acc-id');
      expect(service.guardianEndpoint).toBe('https://x');
    });

    it('getAuthInfo reports threshold, signer set, and procedure thresholds', () => {
      const multisig = makeMultisig({
        threshold: 1,
        signerCommitments: ['0xhot', '0xcold'],
        procedureThresholds: new Map<string, number>([['update_guardian', 2]])
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const auth = service.getAuthInfo();
      expect(auth.threshold).toBe(1);
      expect(auth.signerCommitments).toEqual(['0xhot', '0xcold']);
      expect(auth.procedureThresholds).toEqual({ update_guardian: 2 });
    });

    it('getAuthInfo degrades gracefully when the multisig lacks fields', () => {
      const multisig = makeMultisig(); // no signerCommitments / procedureThresholds
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const auth = service.getAuthInfo();
      expect(auth.signerCommitments).toEqual([]);
      expect(auth.procedureThresholds).toEqual({});
    });

    it('getProcedureThreshold reads the procedure map', () => {
      const multisig = makeMultisig({ procedureThresholds: new Map<string, number>([['update_guardian', 2]]) });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      expect(service.getProcedureThreshold('update_guardian')).toBe(2);
      expect(service.getProcedureThreshold('nope')).toBeUndefined();
    });
  });

  describe('proposal builders', () => {
    // Through `accountRefToSdk`, not the bech32-only parser: faucet ids reach
    // the wallet in both hex and bech32 form, and the sibling recallable-send
    // path already accepts both - a hex id it sends fine must not throw here.
    it('createSendProposal normalizes recipient+faucet ids through accountRefToSdk', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      const proposal = await service.createSendProposal('rec', 'fauc', 1000n, 'Private' as never);

      expect(mockAccountRefToSdk).toHaveBeenCalledWith('rec');
      expect(mockAccountRefToSdk).toHaveBeenCalledWith('fauc');
      // Options are the 4th argument since multisig-client 0.17 - they used to
      // sit behind a `nonce` slot that no longer exists.
      expect(multisig.createP2idProposal).toHaveBeenCalledWith('sdk(rec)', 'sdk(fauc)', 1000n, {
        noteType: 'Private'
      });
      expect(proposal).toEqual({ kind: 'p2id' });
    });

    // Was hardcoded Private, so a Public guardian send emitted a private note
    // the recipient was never handed - the row said 'public', so the relay in
    // completeSendTransaction was skipped too.
    it('createSendProposal forwards the caller-resolved note type', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await service.createSendProposal('rec', 'fauc', 1000n, 'Public' as never);

      expect(multisig.createP2idProposal).toHaveBeenCalledWith('sdk(rec)', 'sdk(fauc)', 1000n, {
        noteType: 'Public'
      });
    });

    it('createConsumeNotesProposal forwards note ids untouched', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      const proposal = await service.createConsumeNotesProposal(['n1', 'n2']);

      expect(multisig.createConsumeNotesProposal).toHaveBeenCalledWith(['n1', 'n2']);
      expect(proposal).toEqual({ kind: 'consume' });
    });

    it('createSendProposal and createConsumeNotesProposal with selfExecuted toggle executionMode without loading a second client', async () => {
      const modesDuringCreate: Array<string | undefined> = [];
      const primaryMultisig = makeMultisig({
        executionMode: 'guardian_executable',
        createP2idProposal: jest.fn(async function (this: { executionMode?: string }) {
          modesDuringCreate.push(this.executionMode);
          return {
            id: '0xself-send',
            txSummary: '',
            metadata: { proposalType: 'p2id' }
          };
        }),
        createConsumeNotesProposal: jest.fn(async function (this: { executionMode?: string }) {
          modesDuringCreate.push(this.executionMode);
          return {
            id: '0xself-consume',
            txSummary: '',
            metadata: { proposalType: 'consume_notes' }
          };
        })
      });
      const service = new MultisigService(
        primaryMultisig as never,
        {} as never,
        'https://x',
        new WalletSigner('pub', '0xcommit', async () => 'sig'),
        'guardian_executable'
      );

      const sendProp = await service.createSendProposal('rec', 'fauc', 1000n, 'Private' as never, {
        selfExecuted: true
      });
      const consumeProp = await service.createConsumeNotesProposal(['n1'], undefined, { selfExecuted: true });

      expect(multisigClientConfig.load).not.toHaveBeenCalled();
      expect(modesDuringCreate).toEqual(['self_executed', 'self_executed']);
      expect((primaryMultisig as { executionMode?: string }).executionMode).toBe('guardian_executable');
      expect(primaryMultisig.createP2idProposal).toHaveBeenCalledWith('sdk(rec)', 'sdk(fauc)', 1000n, {
        noteType: 'Private'
      });
      expect(primaryMultisig.createConsumeNotesProposal).toHaveBeenCalledWith(['n1']);
      expect(service.canExecuteViaGuardian(sendProp)).toBe(false);
      expect(service.canExecuteViaGuardian(consumeProp)).toBe(false);
    });

    it('createUpdateProcedureThresholdProposal forwards the procedure and threshold', async () => {
      const createUpdateFn = jest.fn(async () => ({ kind: 'update-threshold' }));
      const multisig = makeMultisig({ createUpdateProcedureThresholdProposal: createUpdateFn });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      const proposal = await service.createUpdateProcedureThresholdProposal('update_guardian', 2);

      expect(createUpdateFn).toHaveBeenCalledWith('update_guardian', 2);
      expect(proposal).toEqual({ kind: 'update-threshold' });
    });

    it('rejects a hyphenated proposal type before executing', async () => {
      const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
      const multisig = makeMultisig({ createProposal });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.createCustomProposal(new Uint8Array([1, 2, 3]), 'my-type')).rejects.toThrow(
        "proposalType 'my-type' must be lowercase snake_case ([a-z0-9_]): no spaces, hyphens, or other characters"
      );
      expect(mockExecuteForSummaryAtTip).not.toHaveBeenCalled();
      expect(createProposal).not.toHaveBeenCalled();
    });

    it.each([
      ['   ', 'proposalType must not be empty'],
      ['add_signer', "'add_signer' is a built-in proposal type; use the typed proposal API instead"]
    ])('rejects proposal type %j before executing', async (proposalType, message) => {
      const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
      const multisig = makeMultisig({ createProposal });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.createCustomProposal(new Uint8Array([1, 2, 3]), proposalType)).rejects.toThrow(message);
      expect(mockExecuteForSummaryAtTip).not.toHaveBeenCalled();
      expect(createProposal).not.toHaveBeenCalled();
    });

    describe('custom proposal id check', () => {
      const bytes = new Uint8Array([1, 2, 3]);

      it('yields the WASM lock while abandoning a mismatched proposal', async () => {
        const otherId = `0x${'77'.repeat(32)}`;
        let holdDuringSummary: object | null = null;
        let holdDuringAbandon: object | null = null;
        mockExecuteForSummaryAtTip.mockImplementationOnce(async () => {
          holdDuringSummary = currentWasmHold;
          return {
            serialize: () => new Uint8Array([0xab]),
            toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }),
            free: () => mockSummaryFree()
          };
        });
        const proposal = { kind: 'custom', id: otherId, nonce: 41 };
        const multisig = makeMultisig({ createProposal: jest.fn(async () => proposal) });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        stubAbandon(service, async () => {
          holdDuringAbandon = currentWasmHold;
          return LEGACY_TICKET;
        });

        await expect(service.createCustomProposal(bytes)).rejects.toBeInstanceOf(ProposalIdMismatchError);

        expect(holdDuringSummary).not.toBeNull();
        expect(holdDuringAbandon).toBeNull();
        expect(mockYieldWasmClientLock).toHaveBeenCalledTimes(1);
        expect(mockYieldWasmClientLock.mock.calls[0]?.[1]).toBe(holdDuringSummary);
      });

      it('executes the custom request once', async () => {
        const createCustomProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        const multisig = makeMultisig({ createCustomProposal, createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        let proposalError: unknown;

        try {
          await service.createCustomProposal(bytes, '  Custom_Transaction ');
        } catch (error) {
          proposalError = error;
        }

        expect(mockExecuteForSummaryAtTip).toHaveBeenCalledTimes(1);
        expect(createProposal).toHaveBeenCalledWith(41, 'base64-bytes', {
          boundBlockNum: 5150,
          proposalType: 'custom',
          description: '',
          rawProposalType: 'custom_transaction',
          requiredSignatures: 1
        });
        expect(createCustomProposal).not.toHaveBeenCalled();
        expect(multisig.getEffectiveThreshold).toHaveBeenCalledWith('custom');
        expect(proposalError).toBeUndefined();
      });

      it('does not propose or abandon when the summary bound block cannot be read', async () => {
        const error = Object.assign(new Error('unsupported layout'), { name: 'TransactionSummaryLayoutError' });
        mockSummaryBoundBlockNum.mockImplementationOnce(() => {
          throw error;
        });
        const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        const multisig = makeMultisig({ createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        const abandonCandidate = stubAbandon(service);

        await expect(service.createCustomProposal(bytes)).rejects.toBe(error);

        expect(createProposal).not.toHaveBeenCalled();
        expect(abandonCandidate).not.toHaveBeenCalled();
      });

      it('abandons the prepared nonce when createCustomProposal throws Invalid proposal', async () => {
        const error = new Error('Invalid proposal: bound block mismatch');
        let proposeHold: object | null = null;
        let holdDuringAbandon: object | null = null;
        const createProposal = jest.fn(async () => {
          proposeHold = currentWasmHold;
          throw error;
        });
        const multisig = makeMultisig({ createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        const abandonCandidate = stubAbandon(service, async () => {
          holdDuringAbandon = currentWasmHold;
          return LEGACY_TICKET;
        });

        await expect(service.createCustomProposal(bytes)).rejects.toBe(error);

        expect(mockAccountGet).toHaveBeenCalledWith('acc-id');
        expect(createProposal).toHaveBeenCalledWith(41, 'base64-bytes', {
          boundBlockNum: 5150,
          proposalType: 'custom',
          description: '',
          rawProposalType: 'custom_transaction',
          requiredSignatures: 1
        });
        expect(abandonCandidate).toHaveBeenCalledTimes(1);
        expect(abandonCandidate).toHaveBeenCalledWith(41, SUMMARY_COMMITMENT);
        expect(holdDuringAbandon).toBeNull();
        expect(mockYieldWasmClientLock).toHaveBeenCalledTimes(1);
        expect(mockYieldWasmClientLock.mock.calls[0]?.[1]).toBe(proposeHold);
      });

      it('keeps the SDK error when abandoning the prepared nonce fails', async () => {
        const error = new Error('Invalid proposal: salt');
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const multisig = makeMultisig({ createProposal: jest.fn(async () => Promise.reject(error)) });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        const abandonCandidate = stubAbandon(service, async () => {
          throw new Error('abandon refused');
        });

        try {
          await expect(service.createCustomProposal(bytes)).rejects.toBe(error);
          expect(abandonCandidate).toHaveBeenCalledWith(41, SUMMARY_COMMITMENT);
          expect(warn).toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      });

      it.each([
        ['proposal refused', new Error('proposal refused')],
        ['a decode failure', new Error('failed to decode transaction request')],
        [
          'a pending conflict',
          Object.assign(new Error('conflict_pending_delta'), { status: 409, code: 'conflict_pending_delta' })
        ],
        [
          'a summary layout error',
          Object.assign(new Error('unsupported layout'), { name: 'TransactionSummaryLayoutError' })
        ]
      ])('does not abandon when createCustomProposal throws %s', async (_label, error) => {
        const multisig = makeMultisig({ createProposal: jest.fn(async () => Promise.reject(error)) });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        const abandonCandidate = stubAbandon(service);

        await expect(service.createCustomProposal(bytes)).rejects.toBe(error);

        expect(abandonCandidate).not.toHaveBeenCalled();
        expect(mockYieldWasmClientLock).not.toHaveBeenCalled();
      });

      it('uses the multisig account snapshot when the store has no account', async () => {
        const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        mockAccountGet.mockResolvedValueOnce(null);
        const multisig = makeMultisig({ createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');

        await service.createCustomProposal(bytes);

        expect(createProposal).toHaveBeenCalledWith(6, 'base64-bytes', {
          boundBlockNum: 5150,
          proposalType: 'custom',
          description: '',
          rawProposalType: 'custom_transaction',
          requiredSignatures: 1
        });
      });

      it('refuses a nonce above the safe integer range before creating a proposal', async () => {
        const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        mockAccountGet.mockResolvedValueOnce({
          nonce: () => ({ asInt: () => BigInt(Number.MAX_SAFE_INTEGER) })
        });
        const multisig = makeMultisig({ createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        const abandonCandidate = stubAbandon(service);

        await expect(service.createCustomProposal(bytes)).rejects.toThrow(/nonce is too large/);

        expect(createProposal).not.toHaveBeenCalled();
        expect(abandonCandidate).not.toHaveBeenCalled();
      });

      it('abandons nothing when the hold is evicted while reading the proposal nonce', async () => {
        const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        mockAccountGet.mockImplementationOnce(async () => {
          currentWasmHold = null;
          return { nonce: () => ({ asInt: () => 40n }) };
        });
        const multisig = makeMultisig({ createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        const abandonCandidate = stubAbandon(service);

        await expect(service.createCustomProposal(bytes)).rejects.toBeInstanceOf(WasmClientPoisonedError);

        expect(createProposal).not.toHaveBeenCalled();
        expect(abandonCandidate).not.toHaveBeenCalled();
      });

      it('derives the summary commitment from the proposed bytes in the same hold, before the proposal', async () => {
        const request = { free: jest.fn() };
        let deriveHold: object | null = null;
        let proposeHold: object | null = null;
        mockTransactionRequestDeserialize.mockImplementation(() => request);
        mockExecuteForSummaryAtTip.mockImplementationOnce(async (..._args: unknown[]) => {
          callOrder.push('executeForSummaryAtTip');
          deriveHold = currentWasmHold;
          return {
            serialize: () => new Uint8Array([0xab]),
            toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }),
            free: () => mockSummaryFree()
          };
        });
        const createProposal = jest.fn(async () => {
          callOrder.push('createProposal');
          proposeHold = currentWasmHold;
          return { kind: 'custom', id: SUMMARY_COMMITMENT };
        });
        const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');

        await service.createCustomProposal(bytes);

        expect(mockTransactionRequestDeserialize).toHaveBeenCalledWith(bytes);
        expect(mockExecuteForSummaryAtTip).toHaveBeenCalledWith(mockRawWebClient, 'acc-id', request);
        expect(callOrder).toEqual(['syncChain', 'executeForSummaryAtTip', 'createProposal']);
        expect(deriveHold).not.toBeNull();
        expect(proposeHold).toBe(deriveHold);
        expect(request.free).toHaveBeenCalledTimes(1);
        expect(mockSummaryFree).toHaveBeenCalledTimes(1);
      });

      it('accepts an id that is the same word in another hex form', async () => {
        const unpadded = `0X${'5E'.repeat(32)}`;
        const service = new MultisigService(
          makeMultisig({ createProposal: jest.fn(async () => ({ kind: 'custom', id: unpadded })) }) as never,
          {} as never,
          'https://x'
        );

        await expect(service.createCustomProposal(bytes)).resolves.toEqual({ kind: 'custom', id: unpadded });
      });

      it('fails with ProposalIdMismatchError when the returned id is not the derived commitment', async () => {
        const otherId = `0x${'77'.repeat(32)}`;
        const multisig = makeMultisig({
          createProposal: jest.fn(async () => ({ kind: 'custom', id: otherId }))
        });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');

        const error: unknown = await service.createCustomProposal(bytes).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ProposalIdMismatchError);
        expect(isProposalIdMismatchError(error)).toBe(true);
        expect(error).toMatchObject({ expectedId: SUMMARY_COMMITMENT, returnedId: otherId });
        // The message names only the local commitment.
        expect(error).toMatchObject({ message: expect.not.stringContaining(otherId) });
        expect(snapshotCrashDiagnostics(error)).toEqual({
          proposalStep: 'proposal_create',
          proposalCreateApi: 'custom_proposal',
          proposalCreateFamily: 'unmatched'
        });
        expect(multisig.signProposal).not.toHaveBeenCalled();
      });

      it('makes no proposal when the hold is evicted during the summary execution', async () => {
        const request = { free: jest.fn() };
        mockTransactionRequestDeserialize.mockImplementation(() => request);
        mockExecuteForSummaryAtTip.mockImplementationOnce(async () => {
          currentWasmHold = null;
          return {
            serialize: () => new Uint8Array([0xab]),
            toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }),
            free: () => mockSummaryFree()
          };
        });
        const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
        const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');

        await expect(service.createCustomProposal(bytes)).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
        expect(createProposal).not.toHaveBeenCalled();
        // Past an eviction the WASM objects belong to an abandoned flow.
        expect(request.free).not.toHaveBeenCalled();
        expect(mockSummaryFree).not.toHaveBeenCalled();
      });

      describe('a read that fails', () => {
        const trap = new WebAssembly.RuntimeError('unreachable');
        const throwing = () => {
          throw new Error('freed after the trap');
        };

        it('rejects with a trap from the commitment read and frees nothing the trap left behind', async () => {
          const request = { free: jest.fn(throwing) };
          mockTransactionRequestDeserialize.mockImplementation(() => request);
          const commitmentFree = jest.fn(throwing);
          mockExecuteForSummaryAtTip.mockImplementationOnce(async () => ({
            serialize: () => new Uint8Array([0xab]),
            toCommitment: () => ({
              toHex: () => {
                throw trap;
              },
              free: commitmentFree
            }),
            free: () => {
              mockSummaryFree();
              throwing();
            }
          }));
          const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
          const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');

          await expect(service.createCustomProposal(bytes)).rejects.toBe(trap);
          expect(commitmentFree).not.toHaveBeenCalled();
          expect(mockSummaryFree).not.toHaveBeenCalled();
          expect(request.free).not.toHaveBeenCalled();
          expect(createProposal).not.toHaveBeenCalled();
        });

        it('rejects with a trap from the summary serialize and frees neither the summary nor the request', async () => {
          const request = { free: jest.fn(throwing) };
          mockTransactionRequestDeserialize.mockImplementation(() => request);
          const commitmentFree = jest.fn();
          mockExecuteForSummaryAtTip.mockImplementationOnce(async () => ({
            serialize: () => {
              throw trap;
            },
            toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: commitmentFree }),
            free: () => {
              mockSummaryFree();
              throwing();
            }
          }));
          const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
          const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');

          await expect(service.createCustomProposal(bytes)).rejects.toBe(trap);
          expect(commitmentFree).toHaveBeenCalledTimes(1);
          expect(mockSummaryFree).not.toHaveBeenCalled();
          expect(request.free).not.toHaveBeenCalled();
        });

        it('still frees the summary and the request when the serialize fails with an ordinary error', async () => {
          const request = { free: jest.fn() };
          mockTransactionRequestDeserialize.mockImplementation(() => request);
          mockExecuteForSummaryAtTip.mockImplementationOnce(async () => ({
            serialize: () => {
              throw new Error('layout');
            },
            toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: jest.fn() }),
            free: () => mockSummaryFree()
          }));
          const service = new MultisigService(makeMultisig() as never, {} as never, 'https://x');

          await expect(service.createCustomProposal(bytes)).rejects.toThrow('layout');
          expect(request.free).toHaveBeenCalledTimes(1);
          expect(mockSummaryFree).toHaveBeenCalledTimes(1);
        });
      });
    });

    it.each([
      {
        label: 'send',
        sdk: 'createP2idProposal',
        expected: {
          proposalStep: 'proposal_create',
          proposalCreateApi: 'send_p2id',
          proposalCreateFamily: 'unmatched'
        },
        create: (service: MultisigService) => service.createSendProposal('rec', 'fauc', 1000n, 'Private' as never)
      },
      {
        label: 'procedure threshold',
        sdk: 'createUpdateProcedureThresholdProposal',
        expected: { proposalStep: 'proposal_create', securityChange: 'update-procedure-threshold' },
        create: (service: MultisigService) => service.createUpdateProcedureThresholdProposal('update_guardian', 2)
      },
      {
        label: 'custom',
        sdk: 'createProposal',
        expected: {
          proposalStep: 'proposal_create',
          proposalCreateApi: 'custom_proposal',
          proposalCreateFamily: 'unmatched'
        },
        create: (service: MultisigService) => service.createCustomProposal(new Uint8Array([1]), 'my_type')
      }
    ])('names a rejected $label proposal creation without replacing its Error', async ({ sdk, create, expected }) => {
      const error = new Error('proposal refused');
      const multisig = makeMultisig({ [sdk]: jest.fn(async () => Promise.reject(error)) });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const abandonCandidate = stubAbandon(service);

      await expect(create(service)).rejects.toBe(error);

      expect(abandonCandidate).not.toHaveBeenCalled();
      expect(snapshotCrashDiagnostics(error)).toEqual(expected);
    });

    // On an id mismatch, every path releases the delta the Guardian holds at the proposal's own nonce, naming the id
    // the Guardian returned for it, and the mismatch error stays the error the caller gets.
    describe('the candidate of a proposal whose id is not the derived commitment', () => {
      const PROPOSAL_NONCE = 41;
      const OTHER_ID = `0x${'77'.repeat(32)}`;
      const paths: Array<{
        path: string;
        sdk: 'createCustomProposal' | 'createProposal';
        create: (service: MultisigService) => Promise<unknown>;
      }> = [
        {
          path: 'custom',
          sdk: 'createProposal',
          create: service => service.createCustomProposal(new Uint8Array([1]))
        },
        {
          path: 'rebased custom',
          sdk: 'createProposal',
          create: service => {
            mockTransactionRequestDeserialize.mockImplementation(() => ({
              expectedOutputOwnNotes: () => [],
              free: () => {}
            }));
            const builder = {
              withOwnOutputNotes: () => builder,
              build: () => ({ serialize: () => new Uint8Array([9]) })
            };
            mockFeeAwareRequestBuilder.mockResolvedValueOnce(builder);
            return service.createRebasedCustomProposal(new Uint8Array([1]), 'swap');
          }
        },
        {
          path: 'PSWAP cancel',
          sdk: 'createProposal',
          create: service => {
            mockBuildPswapCancelRequest.mockResolvedValueOnce(new Uint8Array([4]));
            return service.createPswapCancelProposal('tip', async () => {});
          }
        },
        {
          path: 'PSWAP consume',
          sdk: 'createProposal',
          create: service =>
            service.createPswapConsumeProposal(
              { noteId: 'sale', fillAmount: 1n, creatorAccountId: 'seller' },
              async () => {}
            )
        },
        {
          path: 'replace-hot-key',
          sdk: 'createProposal',
          create: service => {
            mockGetAccount.mockResolvedValueOnce({ kind: 'fresh-account' });
            mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
            return coldBound(service).createReplaceHotKeyProposal(
              { id: () => ({ toString: () => 'acc-id' }) } as never,
              '0xnewhotcommit'
            );
          }
        },
        {
          path: 'add-hot-key',
          sdk: 'createProposal',
          create: service => {
            mockGetAccount.mockResolvedValueOnce({ kind: 'fresh-account' });
            mockSignerCommitments = ['0xhota', '0xcold'];
            return service.createAddHotKeyProposal(
              { id: () => ({ toString: () => 'acc-id' }) } as never,
              '0xnewhotcommit'
            );
          }
        },
        {
          path: 'revoke-device',
          sdk: 'createProposal',
          create: service => {
            mockGetAccount.mockResolvedValueOnce({ kind: 'fresh-account' });
            const hotA = `0x${'a1'.repeat(32)}`;
            const cold = `0x${'c0'.repeat(32)}`;
            const hotB = `0x${'b2'.repeat(32)}`;
            mockSignerCommitments = [hotA, cold, hotB];
            mockFindOwnSignerCommitment.mockImplementation(async (_account, publicKeyHex) =>
              publicKeyHex === 'hotpk' ? hotB : publicKeyHex === 'coldpk' ? cold : undefined
            );
            return service.createRevokeDeviceProposal(hotA, 'hotpk', 'coldpk');
          }
        }
      ];

      const arrange = (
        sdk: string,
        id: string,
        abandon?: (nonce: number, proposalId: string | undefined) => Promise<AbandonTicket>
      ) => {
        let pathHold: object | null = null;
        const respond = jest.fn(async () => {
          pathHold = currentWasmHold;
          return { kind: 'custom', id, nonce: PROPOSAL_NONCE };
        });
        const multisig = makeMultisig({
          threshold: 1,
          [sdk]: respond,
          // Chain-synced paths call createProposal; replace-hot-key already names that method.
          ...(sdk === 'createProposal' ? {} : { createProposal: respond })
        });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        return { multisig, pathHold: () => pathHold, service, abandonCandidate: stubAbandon(service, abandon) };
      };

      it.each(paths)(
        '$path: abandons the candidate at the proposal nonce with the id the Guardian returned, then fails',
        async ({ sdk, create }) => {
          const { multisig, service, abandonCandidate } = arrange(sdk, OTHER_ID);

          await expect(create(service)).rejects.toBeInstanceOf(ProposalIdMismatchError);

          expect(abandonCandidate).toHaveBeenCalledTimes(1);
          expect(abandonCandidate).toHaveBeenCalledWith(PROPOSAL_NONCE, OTHER_ID);
          expect(multisig.signProposal).not.toHaveBeenCalled();
          expect(mockYieldWasmClientLock).toHaveBeenCalledTimes(1);
        }
      );

      it.each(paths)('$path: abandons nothing when the id is the derived commitment', async ({ sdk, create }) => {
        const { service, abandonCandidate } = arrange(sdk, SUMMARY_COMMITMENT);

        await create(service);

        expect(abandonCandidate).not.toHaveBeenCalled();
      });

      it.each(paths)('$path: a failed abandon still ends in ProposalIdMismatchError', async ({ sdk, create }) => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { service, abandonCandidate } = arrange(sdk, OTHER_ID, async () => {
          throw new Error('abandon refused');
        });

        try {
          await expect(create(service)).rejects.toBeInstanceOf(ProposalIdMismatchError);
          expect(abandonCandidate).toHaveBeenCalledWith(PROPOSAL_NONCE, OTHER_ID);
          expect(warn).toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      });

      it.each(paths)('$path: the mismatch abandon observes a null hold', async ({ sdk, create }) => {
        let holdDuringAbandon: object | null = null;
        const { service, pathHold, abandonCandidate } = arrange(sdk, OTHER_ID, async () => {
          holdDuringAbandon = currentWasmHold;
          return LEGACY_TICKET;
        });

        await expect(create(service)).rejects.toBeInstanceOf(ProposalIdMismatchError);

        expect(abandonCandidate).toHaveBeenCalledWith(PROPOSAL_NONCE, OTHER_ID);
        expect(holdDuringAbandon).toBeNull();
        expect(pathHold()).not.toBeNull();
        expect(mockYieldWasmClientLock).toHaveBeenCalledTimes(1);
        expect(mockYieldWasmClientLock.mock.calls[0]?.[1]).toBe(pathHold());
      });

      it('a hanging custom abandon still rejects as ProposalIdMismatchError after the warn', async () => {
        jest.useFakeTimers();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          const { service, abandonCandidate } = arrange('createProposal', OTHER_ID, () => new Promise<never>(() => {}));
          const outcome = service.createCustomProposal(new Uint8Array([1]));
          const rejected = outcome.then(
            () => {
              throw new Error('expected ProposalIdMismatchError');
            },
            error => {
              expect(error).toBeInstanceOf(ProposalIdMismatchError);
            }
          );

          await jest.advanceTimersByTimeAsync(OUTGOING_GUARDIAN_DEADLINE_MS);
          await rejected;
          expect(abandonCandidate).toHaveBeenCalledWith(PROPOSAL_NONCE, OTHER_ID);
          expect(warn).toHaveBeenCalled();
        } finally {
          warn.mockRestore();
          jest.useRealTimers();
        }
      });
    });

    describe('createRebasedCustomProposal', () => {
      const originalBytes = new Uint8Array([1, 2, 3]);
      const rebasedBytes = new Uint8Array([9, 8, 7]);
      const ownNotes = ['own-note-1', 'own-note-2'];

      // Each collaborator records the hold it ran under, so the test can tell one hold
      // from several: a release between the rebuild and the proposal is the gap this
      // method exists to close.
      let holdsSeen: Record<string, object | null>;
      const arrange = () => {
        holdsSeen = {};
        const build = jest.fn(() => ({ serialize: () => rebasedBytes }));
        const builder: { withOwnOutputNotes: jest.Mock; build: typeof build } = {
          withOwnOutputNotes: jest.fn(() => builder),
          build
        };
        mockTransactionRequestDeserialize.mockImplementation(() => {
          holdsSeen.deserialize = currentWasmHold;
          return { expectedOutputOwnNotes: () => ownNotes, free: () => {} };
        });
        mockFeeAwareRequestBuilder.mockImplementation(async () => {
          holdsSeen.builder = currentWasmHold;
          return builder;
        });
        const createProposal = jest.fn(async () => {
          holdsSeen.propose = currentWasmHold;
          return { kind: 'custom', id: SUMMARY_COMMITMENT };
        });
        const multisig = makeMultisig({ createProposal });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        return { service, builder, createProposal };
      };

      it.each(['burn', 'other'])('checks the reviewed Sepolia note before proposing rebased bytes (%s)', async id => {
        const { service, builder, createProposal } = arrange();
        builder.build.mockReturnValueOnce({
          serialize: () => rebasedBytes,
          ...{ expectedOutputOwnNotes: () => [{ id: () => ({ toString: () => id }) }] }
        });
        const proposing = service.createRebasedCustomProposal(originalBytes, 'agglayer_bridged_send', 180, {
          reviewedBurnNote: 'burn'
        });
        const outcome = await proposing.then(
          result => result.requestBytes,
          error => error.message
        );
        expect(outcome).toEqual(id === 'burn' ? rebasedBytes : 'Bridge burn note changed');
        expect(createProposal).toHaveBeenCalledTimes(id === 'burn' ? 1 : 0);
      });

      it('rebuilds the request from its own output notes on the fee-aware builder and proposes exactly those bytes', async () => {
        const { service, builder, createProposal } = arrange();

        const result = await service.createRebasedCustomProposal(originalBytes, 'swap');

        expect(mockTransactionRequestDeserialize).toHaveBeenCalledWith(originalBytes);
        // A fresh fee-aware builder for THIS service's account, on the realm client.
        expect(mockFeeAwareRequestBuilder).toHaveBeenCalledTimes(1);
        // No approval expiration was asked for, so none is bound.
        expect(mockFeeAwareRequestBuilder).toHaveBeenCalledWith(mockRawWebClient, 'acc-id', mockFeeSalt, undefined);
        // The deserialized request's own output notes, carried over as they are.
        expect(mockNoteArray).toHaveBeenCalledWith(ownNotes);
        expect(builder.withOwnOutputNotes).toHaveBeenCalledWith({ kind: 'note-array', notes: ownNotes });
        expect(builder.build).toHaveBeenCalledTimes(1);
        // Proposed from the rebuilt bytes, never the ones passed in, with the caller's type.
        expect(createProposal).toHaveBeenCalledTimes(1);
        expect(createProposal).toHaveBeenCalledWith(41, 'base64-bytes', {
          boundBlockNum: 5150,
          proposalType: 'custom',
          description: '',
          rawProposalType: 'swap',
          requiredSignatures: 1
        });
        expect(result.proposal).toEqual({ kind: 'custom', id: SUMMARY_COMMITMENT });
        expect(result.requestBytes).toBe(rebasedBytes);
        // The id check derives the commitment from the rebuilt bytes, not from the bytes passed in.
        expect(mockTransactionRequestDeserialize).toHaveBeenLastCalledWith(rebasedBytes);
      });

      // The rebuild carries the notes over, and the order is read off the request whose bytes it returns, so the
      // caller records it in the same write as those bytes.
      it('a swap rebuild returns the order its rebuilt request names, beside the bytes', async () => {
        const { service, builder } = arrange();
        const orderNoteId = `0x${'AB'.repeat(32)}`;
        const rebuiltOrderNote = {
          id: () => ({ toString: () => orderNoteId }),
          metadata: () => ({ noteType: () => NoteType.Public }),
          recipient: () => ({
            script: () => ({ root: () => NoteScript.pswap().root() }),
            serialNum: () => ({ toFelts: () => [{ asInt: () => 0n }, { asInt: () => 42n }] })
          })
        };
        const rebuilt = { serialize: () => rebasedBytes, expectedOutputOwnNotes: jest.fn(() => [rebuiltOrderNote]) };
        builder.build.mockReturnValue(rebuilt);

        const result = await service.createRebasedCustomProposal(originalBytes, 'swap');

        expect(result).toEqual({
          proposal: { kind: 'custom', id: SUMMARY_COMMITMENT },
          requestBytes: rebasedBytes,
          order: { orderId: '42', orderNoteId: orderNoteId.toLowerCase() }
        });
        expect(rebuilt.expectedOutputOwnNotes).toHaveBeenCalledTimes(1);
      });

      it('a rebuild of another type reads no order', async () => {
        const { service, builder } = arrange();
        const rebuilt = { serialize: () => rebasedBytes, expectedOutputOwnNotes: jest.fn(() => []) };
        builder.build.mockReturnValue(rebuilt);

        const result = await service.createRebasedCustomProposal(originalBytes, 'earn_deposit');

        expect(result).not.toHaveProperty('order');
        expect(rebuilt.expectedOutputOwnNotes).not.toHaveBeenCalled();
      });

      it('fails with ProposalIdMismatchError when the id is not the commitment of the rebuilt bytes', async () => {
        const { service, createProposal } = arrange();
        createProposal.mockResolvedValueOnce({ kind: 'custom', id: `0x${'77'.repeat(32)}` });

        await expect(service.createRebasedCustomProposal(originalBytes, 'swap')).rejects.toBeInstanceOf(
          ProposalIdMismatchError
        );
      });

      it('syncs the chain in the same hold before rebuilding, so the request binds the fresh height (#1442)', async () => {
        const { service, builder } = arrange();
        mockFeeAwareRequestBuilder.mockImplementationOnce(async () => {
          callOrder.push('feeAwareRequestBuilder');
          holdsSeen.builder = currentWasmHold;
          return builder;
        });

        await service.createRebasedCustomProposal(originalBytes, 'swap');

        expect(callOrder.slice(0, 2)).toEqual(['syncChain', 'feeAwareRequestBuilder']);
        expect(syncHoldsSeen[0]).toBe(holdsSeen.builder);
      });

      it('rebuilds and proposes nothing when the chain sync fails (#1442)', async () => {
        const { service, createProposal } = arrange();
        mockSyncChain.mockRejectedValueOnce(new Error('node unreachable'));

        await expect(service.createRebasedCustomProposal(originalBytes, 'swap')).rejects.toThrow('node unreachable');

        expect(mockFeeAwareRequestBuilder).not.toHaveBeenCalled();
        expect(createProposal).not.toHaveBeenCalled();
      });

      it('names a rejected rebased proposal creation apart from a failed rebuild', async () => {
        const { service, createProposal } = arrange();
        const error = new Error('proposal refused');
        createProposal.mockRejectedValueOnce(error);
        await expect(service.createRebasedCustomProposal(originalBytes, 'swap')).rejects.toBe(error);
        expect(snapshotCrashDiagnostics(error)).toEqual({
          proposalStep: 'proposal_create',
          proposalCreateApi: 'swap',
          proposalCreateFamily: 'unmatched'
        });

        const buildError = new Error('rebuild failed');
        mockFeeAwareRequestBuilder.mockRejectedValueOnce(buildError);
        await expect(service.createRebasedCustomProposal(originalBytes, 'swap')).rejects.toBe(buildError);
        expect(snapshotCrashDiagnostics(buildError)).toEqual({ proposalStep: 'rebase_build' });
      });

      // The rebuild drops the request's own expiration delta, so a Guardian expiration has to be the approval
      // expiration the fee-aware builder binds to the bound block (#1081).
      it('hands the approval expiration it is given to the fee-aware builder', async () => {
        const { service, createProposal } = arrange();

        await service.createRebasedCustomProposal(originalBytes, 'swap', 180);

        expect(mockFeeAwareRequestBuilder).toHaveBeenCalledWith(mockRawWebClient, 'acc-id', mockFeeSalt, 180);
        expect(createProposal).toHaveBeenCalledWith(41, 'base64-bytes', {
          boundBlockNum: 5150,
          proposalType: 'custom',
          description: '',
          rawProposalType: 'swap',
          requiredSignatures: 1
        });
      });

      it('rebuilds and proposes inside one wasm lock hold', async () => {
        const { service } = arrange();
        wasmLockOptionsSeen.length = 0;

        await service.createRebasedCustomProposal(originalBytes, 'earn_deposit');

        expect(wasmLockOptionsSeen).toHaveLength(1);
        expect(holdsSeen.deserialize).toBeInstanceOf(Object);
        expect(holdsSeen.builder).toBe(holdsSeen.deserialize);
        expect(holdsSeen.propose).toBe(holdsSeen.deserialize);
        // And the hold is released once the proposal is made.
        expect(currentWasmHold).toBeNull();
      });

      it('stops before building or proposing when the hold is evicted during the fee-aware builder', async () => {
        const { service, builder, createProposal } = arrange();
        mockFeeAwareRequestBuilder.mockImplementationOnce(async () => {
          currentWasmHold = null;
          return builder;
        });

        await expect(service.createRebasedCustomProposal(originalBytes, 'swap')).rejects.toMatchObject({
          name: 'WasmClientPoisonedError'
        });
        expect(builder.withOwnOutputNotes).not.toHaveBeenCalled();
        expect(builder.build).not.toHaveBeenCalled();
        expect(createProposal).not.toHaveBeenCalled();
      });

      it('stops before touching the request when the hold is evicted during the client build', async () => {
        const { service, createProposal } = arrange();
        evictDuringClientBuild = true;

        await expect(service.createRebasedCustomProposal(originalBytes, 'swap')).rejects.toMatchObject({
          name: 'WasmClientPoisonedError'
        });
        expect(mockTransactionRequestDeserialize).not.toHaveBeenCalled();
        expect(mockFeeAwareRequestBuilder).not.toHaveBeenCalled();
        expect(createProposal).not.toHaveBeenCalled();
      });
    });
  });

  describe('createPswapCancelProposal', () => {
    const cancelBytes = new Uint8Array([4, 4, 7]);

    // Each step records the hold it ran under: the cancel has to be built at the height the proposal is made at.
    let holdsSeen: Record<string, object | null>;
    const arrange = () => {
      holdsSeen = {};
      mockBuildPswapCancelRequest.mockImplementation(
        async (_accountId: string, _noteId: string, assertLive: (step: string) => void) => {
          callOrder.push('buildPswapCancelRequest');
          holdsSeen.build = currentWasmHold;
          assertLive('after the output-note listing');
          return cancelBytes;
        }
      );
      const persistRequest = jest.fn(async (_requestBytes: Uint8Array) => {
        callOrder.push('persistRequest');
        holdsSeen.persist = currentWasmHold;
      });
      const createProposal = jest.fn(async () => {
        callOrder.push('createProposal');
        holdsSeen.propose = currentWasmHold;
        return { kind: 'custom', id: SUMMARY_COMMITMENT };
      });
      const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');
      return { service, persistRequest, createProposal };
    };

    it('builds the cancel after the chain sync, persists it, then proposes exactly those bytes in one hold', async () => {
      const { service, persistRequest, createProposal } = arrange();
      wasmLockOptionsSeen.length = 0;

      const proposal = await service.createPswapCancelProposal('zero-fill-tip', persistRequest);

      // A live order's note never comes from the node (#1487).
      expect(mockBuildPswapCancelRequest).toHaveBeenCalledWith('acc-id', 'zero-fill-tip', expect.any(Function), {
        allowNodeNote: false
      });
      expect(persistRequest).toHaveBeenCalledWith(cancelBytes);
      expect(createProposal).toHaveBeenCalledWith(41, 'base64-bytes', {
        boundBlockNum: 5150,
        proposalType: 'custom',
        description: '',
        rawProposalType: 'custom_transaction',
        requiredSignatures: 1
      });
      expect(callOrder).toEqual(['syncChain', 'buildPswapCancelRequest', 'persistRequest', 'createProposal']);
      expect(wasmLockOptionsSeen).toHaveLength(1);
      expect(holdsSeen.build).toBe(syncHoldsSeen[0]);
      expect(holdsSeen.persist).toBe(syncHoldsSeen[0]);
      expect(holdsSeen.propose).toBe(syncHoldsSeen[0]);
      expect(proposal).toEqual({ kind: 'custom', id: SUMMARY_COMMITMENT });
      expect(mockExecuteForSummaryAtTip).toHaveBeenCalledTimes(1);
      expect(mockTransactionRequestDeserialize).toHaveBeenCalledWith(cancelBytes);
    });

    it('fails with ProposalIdMismatchError when the id is not the commitment of the persisted cancel', async () => {
      const { service, persistRequest, createProposal } = arrange();
      createProposal.mockResolvedValueOnce({ kind: 'custom', id: `0x${'77'.repeat(32)}` });

      await expect(service.createPswapCancelProposal('zero-fill-tip', persistRequest)).rejects.toBeInstanceOf(
        ProposalIdMismatchError
      );
    });

    it("lets a recovered order's rebuild read its note from the node, as its own eligibility says", async () => {
      const { service, persistRequest } = arrange();

      await service.createPswapCancelProposal('remainder-tip', persistRequest, { allowNodeNote: true });

      expect(mockBuildPswapCancelRequest).toHaveBeenCalledWith('acc-id', 'remainder-tip', expect.any(Function), {
        allowNodeNote: true
      });
    });

    it('builds and proposes nothing when the chain sync fails', async () => {
      const { service, persistRequest, createProposal } = arrange();
      mockSyncChain.mockRejectedValueOnce(new Error('node unreachable'));

      await expect(service.createPswapCancelProposal('zero-fill-tip', persistRequest)).rejects.toThrow(
        'node unreachable'
      );
      expect(mockBuildPswapCancelRequest).not.toHaveBeenCalled();
      expect(persistRequest).not.toHaveBeenCalled();
      expect(createProposal).not.toHaveBeenCalled();
    });

    it.each([
      ['inside the build', 'build'],
      ['while the request is persisted', 'persist']
    ])('proposes nothing when the hold is evicted %s', async (_label, step) => {
      const { service, persistRequest, createProposal } = arrange();
      if (step === 'build') {
        mockBuildPswapCancelRequest.mockImplementationOnce(
          async (_accountId: string, _noteId: string, assertLive: (at: string) => void) => {
            currentWasmHold = null;
            assertLive('after the output-note listing');
            return cancelBytes;
          }
        );
      } else {
        persistRequest.mockImplementationOnce(async () => {
          currentWasmHold = null;
        });
      }

      await expect(service.createPswapCancelProposal('zero-fill-tip', persistRequest)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(createProposal).not.toHaveBeenCalled();
    });
  });

  describe('createClaimPacketConsumeProposal', () => {
    it('passes hold-bound assertLive to buildClaimPacketConsumeRequest and aborts on evicted hold', async () => {
      const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
      const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');
      const builtBytes = new Uint8Array([5, 6, 7]);
      const slots = [
        {
          packId: 'pack-1',
          slotIndex: 0,
          noteId: '0xn0',
          faucetId: '0xf1',
          amount: '100',
          senderAccountId: 'acc-id',
          serialHex: `0x${'11'.repeat(32)}`,
          digestHex: `0x${'22'.repeat(32)}`,
          tag: 1,
          createdAtBlock: 10,
          reclaimHeight: 50
        }
      ];
      mockBuildClaimPacketConsumeRequest.mockImplementationOnce(async (_accountId, _slots, _secret, assertLive) => {
        expect(typeof assertLive).toBe('function');
        assertLive?.('during claim build');
        return builtBytes;
      });

      const onBuilt = jest.fn();
      const proposal = await service.createClaimPacketConsumeProposal(slots, undefined, onBuilt);
      expect(onBuilt).toHaveBeenCalledWith(builtBytes);
      expect(proposal).toEqual({ kind: 'custom', id: SUMMARY_COMMITMENT });

      // When hold is evicted mid-build, assertLive rejects with WasmClientPoisonedError and proposes nothing.
      mockBuildClaimPacketConsumeRequest.mockImplementationOnce(async (_accountId, _slots, _secret, assertLive) => {
        currentWasmHold = null;
        assertLive?.('after note lookup');
        return builtBytes;
      });
      createProposal.mockClear();
      await expect(service.createClaimPacketConsumeProposal(slots)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(createProposal).not.toHaveBeenCalled();
    });

    it('refuses to propose a tolerant reclaim when execution dropped every input note', async () => {
      currentWasmHold = { id: 1 };
      const freeRequest = jest.fn();
      const freeSummary = jest.fn();
      const freeNotes = jest.fn();
      mockTransactionRequestDeserialize.mockImplementationOnce(() => ({
        ignoresInvalidInputNotes: () => true,
        expectedOutputOwnNotes: () => [],
        free: freeRequest
      }));
      mockExecuteForSummaryAtTip.mockImplementationOnce(async () => ({
        inputNotes: () => ({ isEmpty: () => true, free: freeNotes }),
        serialize: () => new Uint8Array([0xab]),
        toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }),
        free: freeSummary
      }));
      const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
      const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');
      mockBuildClaimPacketConsumeRequest.mockResolvedValueOnce(new Uint8Array([5, 6, 7]));

      const error: unknown = await service
        .createClaimPacketConsumeProposal([
          {
            packId: 'pack-empty-reclaim',
            slotIndex: 0,
            noteId: '0xn0',
            faucetId: '0xf1',
            amount: '100',
            senderAccountId: 'acc-id',
            serialHex: `0x${'11'.repeat(32)}`,
            digestHex: `0x${'22'.repeat(32)}`,
            tag: 1,
            createdAtBlock: 10,
            reclaimHeight: 50,
            isReclaim: true
          }
        ])
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(EmptyIgnoredInputNotesError);
      expect(snapshotCrashDiagnostics(error)).toEqual({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'claim_packet_reclaim',
        proposalCreateFamily: 'empty_ignored_input_notes'
      });
      expect(createProposal).not.toHaveBeenCalled();
      expect(freeNotes).toHaveBeenCalledTimes(1);
      expect(freeSummary).toHaveBeenCalledTimes(1);
      expect(freeRequest).toHaveBeenCalledTimes(1);
    });

    it('refreshes verification base fee outside the hold for reclaim and custom proposals and refuses when fee is missing or cleared mid-hold', async () => {
      mockRefreshVerificationBaseFee.mockClear();
      mockGetVerificationBaseFeeSync.mockReturnValue(10);
      mockGetNativeAssetIdSync.mockReturnValue('mtst1native');
      mockCacheScope.mockReturnValue('testnet-scope');
      mockIsVerificationBaseFeeKnownAbsent.mockReturnValue(false);
      const feeNote = {
        metadata: jest.fn().mockReturnValue({ tag: () => ({ asU32: () => 0xfee }) }),
        assets: jest.fn().mockReturnValue({
          nonFungibleAssets: () => [],
          fungibleAssets: () => [{ faucetId: () => 'mtst1native', amount: () => 10n }]
        }),
        detailsCommitment: jest.fn(),
        id: jest.fn(),
        intoFull: () => undefined,
        recipientDigest: jest.fn(),
        [Symbol.dispose]: jest.fn(),
        free: jest.fn()
      };
      const reclaimSlot = {
        packId: 'pack-fee-check',
        slotIndex: 0,
        noteId: '0xn0',
        faucetId: '0xf1',
        amount: '100',
        senderAccountId: 'acc-id',
        serialHex: `0x${'11'.repeat(32)}`,
        digestHex: `0x${'22'.repeat(32)}`,
        tag: 1,
        createdAtBlock: 10,
        reclaimHeight: 50,
        isReclaim: true
      };
      const createProposal = jest.fn(async () => ({ kind: 'custom', id: SUMMARY_COMMITMENT }));
      const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');
      mockBuildClaimPacketConsumeRequest.mockResolvedValue(new Uint8Array([5, 6, 7]));
      mockTransactionRequestDeserialize.mockImplementation(() => ({
        ignoresInvalidInputNotes: () => true,
        expectedOutputOwnNotes: () => [],
        free: jest.fn()
      }));
      mockExecuteForSummaryAtTip.mockImplementation(async () => ({
        inputNotes: () => ({ isEmpty: () => true, free: jest.fn() }),
        outputNotes: () => ({ notes: () => [feeNote], free: jest.fn() }),
        serialize: () => new Uint8Array([0xab]),
        toCommitment: () => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }),
        free: jest.fn()
      }));

      // 1. Non-reclaim skips refresh
      await service.createClaimPacketConsumeProposal([{ ...reclaimSlot, isReclaim: false }]).catch(() => {});
      expect(mockRefreshVerificationBaseFee).not.toHaveBeenCalled();

      // 2. Failed refresh fails closed with IgnoredInputNotesFeeUnknownError before createProposal
      mockRefreshVerificationBaseFee.mockResolvedValueOnce(null);
      await expect(service.createClaimPacketConsumeProposal([reclaimSlot])).rejects.toMatchObject({
        name: 'IgnoredInputNotesFeeUnknownError'
      });
      expect(createProposal).not.toHaveBeenCalled();

      // 3. Fee cache cleared mid-hold (e.g. by syncAndRecordFeeFaucet identity adoption) fails closed
      callOrder.length = 0;
      mockRefreshVerificationBaseFee.mockImplementationOnce(async () => {
        callOrder.push('refreshFee');
        return 10;
      });
      mockGetVerificationBaseFeeSync.mockReturnValueOnce(null);
      await expect(service.createCustomProposal(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
        name: 'IgnoredInputNotesFeeUnknownError'
      });
      expect(callOrder[0]).toBe('refreshFee');
      expect(createProposal).not.toHaveBeenCalled();
    });
  });

  describe('signing helpers', () => {
    it.each([
      { name: 'standalone signing', run: (service: MultisigService) => service.signProposal('p') },
      {
        name: 'sign and prepare a request',
        run: (service: MultisigService) => service.signAndCreateTransactionRequest('p')
      }
    ])('serializes $name with account creation on the shared client', async ({ run }) => {
      let finishSigning = () => {};
      const signGate = new Promise<void>(resolve => {
        finishSigning = resolve;
      });
      let enteredSigning = () => {};
      const signingStarted = new Promise<void>(resolve => {
        enteredSigning = resolve;
      });
      let signingBorrowed = false;
      let accountCreationEntered = false;
      const multisig = makeMultisig({
        signProposal: async () => {
          signingBorrowed = true;
          enteredSigning();
          await signGate;
          signingBorrowed = false;
          return { metadata: { proposalType: 'send' } };
        }
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const signing = run(service);
      await signingStarted;
      const accountCreation = withWasmClientLock(async () => {
        accountCreationEntered = true;
        if (signingBorrowed) throw new Error('Keystore already mutably borrowed during account creation');
        return 'created-account';
      });
      const creationResult = accountCreation.then(
        value => value,
        error => error
      );
      try {
        for (let tick = 0; tick < 5; tick++) await Promise.resolve();
        expect(accountCreationEntered).toBe(false);
      } finally {
        finishSigning();
        await signing;
      }
      await expect(creationResult).resolves.toBe('created-account');
    });

    it('vetoes the hot signature at the Sepolia review deadline inside the acquired lock', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
      const signProposal = jest.fn(async () => ({ metadata: { proposalType: 'send' } }));
      const service = new MultisigService(makeMultisig({ signProposal }) as never, {} as never, 'https://x');
      const check = jest.fn(() => {
        expect(currentWasmHold).not.toBeNull();
        if (Date.now() >= 2000) throw new Error('Review expired');
      });
      beforeWasmHold = () => now.mockReturnValue(2000);
      try {
        const signing = service.signAndCreateTransactionRequest('p', new Uint8Array([1]), undefined, check);
        await expect(signing).rejects.toThrow('Review expired');
        expect(signProposal).not.toHaveBeenCalled();
        expect(check).toHaveBeenCalledTimes(1);
      } finally {
        beforeWasmHold = undefined;
        now.mockRestore();
      }
    });

    it.each([
      ['SDK', 0, []],
      ['hot key', 0, []],
      ['authentication', 1, ['0x5678']],
      ['retry authentication', 2, ['0x1234', '0x5678']],
      ['relay', 2, ['0x1234', '0x5678']],
      ['acknowledgment', 2, ['0x1234', '0x5678']],
      ['authorized retry', 0, ['0x1234', '0x1234', 'ack']]
    ] as const)('checks Sepolia consent through Guardian dispatch: %s', async (stage, expireOnAuth, sent) => {
      // Keep the installed SDK's authentication and replay loop. Only the final HTTP handoff is stubbed.
      const { GuardianHttpClient: HttpClient, GuardianHttpError } = jest.requireActual<
        typeof import('@openzeppelin/guardian-client')
      >('../../../../node_modules/@openzeppelin/guardian-client/dist/index.js');
      const guardian = new HttpClient('https://guardian.example');
      const dispatches: string[] = [];
      Reflect.set(guardian, 'fetch', async (path: string, init: RequestInit) => {
        const ack = path === '/delta';
        expect(path).toBe(ack ? '/delta' : '/delta/proposal');
        expect(init).toMatchObject({ method: ack ? 'POST' : 'PUT', headers: { 'x-signature': '0xauth' } });
        const body = JSON.parse(String(init.body));
        const signed = ack ? body.status.cosigner_sigs[0] : body;
        expect(signed.signature.signature).toBe(body.commitment === '0x5678' ? '0xother' : '0xsig');
        dispatches.push(ack ? 'ack' : body.commitment);
        if (ack) return { json: async () => ({ ack_sig: '0xack' }) };
        if (stage.includes('retry') && dispatches.length === 1) {
          const error = { code: 'authentication_replay', message: 'retry', meta: { retryable: true } };
          throw new GuardianHttpError(401, 'Unauthorized', JSON.stringify(error));
        }
        return { json: async () => ({ delta_payload: { data: '' }, status: { status: 'candidate' } }) };
      });
      let now = 1000;
      const signWord = jest.fn(async () => {
        await Promise.resolve();
        if (stage === 'hot key') now = 2000;
        return '0xsig';
      });
      const signer = new WalletSigner('pub', '0xcommit', signWord);
      guardian.setSigner(signer);
      const signature = { scheme: 'ecdsa' as const, publicKey: signer.publicKey, signature: '0xsig' };
      let authCalls = 0;
      jest.spyOn(signer, 'signRequest').mockImplementation(async () => {
        await Promise.resolve();
        authCalls++;
        if (authCalls === expireOnAuth) {
          now = 2000;
          // An unrelated signed proposal on the very same client remains independent.
          await guardian.signDeltaProposal({
            accountId: 'acc-id',
            commitment: '0x5678',
            signature: { ...signature, signature: '0xother' }
          });
        }
        return '0xauth';
      });
      const multisig = makeMultisig({
        guardian,
        async signProposal(this: { guardian: typeof guardian }, commitment: string) {
          if (stage === 'SDK') now = 2000;
          const signed = await signer.signCommitment(commitment);
          await this.guardian.signDeltaProposal({
            accountId: 'acc-id',
            commitment,
            signature: { ...signature, signature: signed }
          });
          return { metadata: { proposalType: 'custom' } };
        },
        async prepareCustomExecution(this: { guardian: typeof guardian }, commitment: string) {
          // A missing stored approval is relayed. A pending one is sent in the acknowledgment's status.
          if (stage === 'relay') return this.guardian.signDeltaProposal({ accountId: 'acc-id', commitment, signature });
          return this.guardian.pushDelta({
            accountId: 'acc-id',
            nonce: 1,
            prevCommitment: '0xprev',
            deltaPayload: { data: '' },
            status: {
              status: 'pending',
              timestamp: '',
              proposerId: 'pub',
              cosignerSigs: [{ signerId: signer.commitment, signature, timestamp: '' }]
            }
          });
        }
      });
      mockTransactionRequestDeserialize.mockReturnValue({ extendAdviceMap: () => 'tx-req' });
      const service = new MultisigService(multisig as never, {} as never, guardian.endpoint, signer);
      const signing = service.signAndCreateTransactionRequest('0x1234', new Uint8Array([1]), undefined, () => {
        if (now >= 2000) throw new Error('Review expired');
      });
      const result = await signing.catch((error: unknown) => error);
      expect(dispatches).toEqual(sent);
      expect(result).toEqual(stage === 'authorized retry' ? 'tx-req' : new Error('Review expired'));
      expect(signWord).toHaveBeenCalledTimes(stage === 'SDK' ? 0 : 1);
      await signer.signCommitment('0x5678');
      expect(signWord).toHaveBeenCalledWith('pub', '0x5678');
    });

    it('normalizes unpadded approval ids and uppercase 0X commitments in WalletSigner.signCommitment', async () => {
      const signWord = jest.fn(async () => '0xsig');
      const { WalletSigner } = await import('./signer');
      const signer = new WalletSigner('pub', '0xcommit', signWord);
      const padded = `0X${'1234'.padStart(64, '0')}`;
      await expect(
        signer.withApprovalGuard(
          '0x1234',
          () => undefined,
          () => signer.signCommitment(padded)
        )
      ).resolves.toBe('0xsig');
      await expect(
        signer.withApprovalGuard(
          '0x1234',
          () => undefined,
          () => signer.signCommitment(`0x${'5678'.padStart(64, '0')}`)
        )
      ).rejects.toThrow('Bridge proposal commitment changed');
      expect(signWord).toHaveBeenCalledTimes(1);
    });

    it('keeps signing and normal request preparation under the same live hold', async () => {
      let signingHold: object | null = null;
      const multisig = makeMultisig({
        signProposal: async () => {
          signingHold = currentWasmHold;
          return { metadata: { proposalType: 'send' } };
        },
        createTransactionProposalRequest: async () => {
          if (signingHold === null || currentWasmHold !== signingHold) {
            throw new Error('normal request preparation lost the signing hold');
          }
          return 'owned-request';
        }
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(service.signAndCreateTransactionRequest('p')).resolves.toBe('owned-request');
    });

    it('keeps custom advice preparation and Rust request access under the signing hold', async () => {
      let signingHold: object | null = null;
      const advice = { kind: 'co-signatures' };
      const request = { kind: 'extended-request' };
      const checkOwner = () => {
        if (signingHold === null || currentWasmHold !== signingHold) {
          throw new Error('custom request preparation lost the signing hold');
        }
      };
      const multisig = makeMultisig({
        signProposal: async () => {
          signingHold = currentWasmHold;
          return { metadata: { proposalType: 'custom' } };
        },
        prepareCustomExecution: async () => {
          checkOwner();
          return advice;
        }
      });
      mockTransactionRequestDeserialize.mockImplementationOnce(() => {
        checkOwner();
        return {
          extendAdviceMap: (received: unknown) => {
            checkOwner();
            if (received !== advice) throw new Error('custom request lost its co-signatures');
            return request;
          }
        };
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(service.signAndCreateTransactionRequest('p', new Uint8Array([1]))).resolves.toBe(request);
    });

    it.each([
      {
        name: 'standalone signing',
        proposalType: 'send',
        run: (service: MultisigService) => service.signProposal('p')
      },
      {
        name: 'normal request preparation',
        proposalType: 'send',
        run: (service: MultisigService) => service.signAndCreateTransactionRequest('p')
      },
      {
        name: 'custom request preparation',
        proposalType: 'custom',
        run: (service: MultisigService) => service.signAndCreateTransactionRequest('p', new Uint8Array([1]))
      }
    ])('stops $name when ownership is evicted during signing', async ({ run, proposalType }) => {
      const readMetadata = jest.fn(() => ({ proposalType }));
      const prepareCustomExecution = jest.fn(async () => ({ kind: 'advice' }));
      mockTransactionRequestDeserialize.mockImplementation(() => ({
        extendAdviceMap: () => ({ kind: 'request' })
      }));
      const multisig = makeMultisig({
        signProposal: async () => {
          currentWasmHold = null;
          return {
            get metadata() {
              return readMetadata();
            }
          };
        },
        prepareCustomExecution
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(run(service)).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      expect(readMetadata).not.toHaveBeenCalled();
      expect(multisig.executeProposal).not.toHaveBeenCalled();
      expect(multisig.createTransactionProposalRequest).not.toHaveBeenCalled();
      expect(prepareCustomExecution).not.toHaveBeenCalled();
      expect(mockTransactionRequestDeserialize).not.toHaveBeenCalled();
    });

    it('stops before deserializing Rust request bytes when custom advice preparation loses its hold', async () => {
      mockTransactionRequestDeserialize.mockImplementation(() => ({
        extendAdviceMap: () => ({ kind: 'request' })
      }));
      const multisig = makeMultisig({
        signProposal: async () => ({ metadata: { proposalType: 'custom' } }),
        prepareCustomExecution: async () => {
          currentWasmHold = null;
          return { kind: 'advice-from-abandoned-client' };
        }
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(service.signAndCreateTransactionRequest('p', new Uint8Array([1]))).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(mockTransactionRequestDeserialize).not.toHaveBeenCalled();
    });

    it('rejects a normal request returned after its preparation hold was evicted', async () => {
      const multisig = makeMultisig({
        signProposal: async () => ({ metadata: { proposalType: 'send' } }),
        createTransactionProposalRequest: async () => {
          currentWasmHold = null;
          return { kind: 'request-from-abandoned-client' };
        }
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(service.signAndCreateTransactionRequest('p')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
    });

    it.each([
      {
        name: 'signProposal',
        run: (service: MultisigService, options?: WasmClientLockOptions) => service.signProposal('p', options)
      },
      {
        name: 'signAndCreateTransactionRequest',
        run: (service: MultisigService, options?: WasmClientLockOptions) =>
          service.signAndCreateTransactionRequest('p', undefined, options)
      }
    ])('$name bounds its hold only with the ceiling its caller passes', async ({ run }) => {
      const multisig = makeMultisig({ signProposal: jest.fn(async () => ({ metadata: { proposalType: 'send' } })) });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const ceiling = { watchdogMs: 30_000, label: 'switch-guardian co-sign' };
      wasmLockOptionsSeen.length = 0;

      await run(service, ceiling);
      await run(service);

      expect(wasmLockOptionsSeen).toEqual([ceiling, undefined]);
    });

    it('post-create lock failure is local and preserves the original rejection', async () => {
      const original = new Error('private lock wait failure');
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      beforeWasmHold = () => {
        throw original;
      };
      try {
        await expect(service.signAndCreateTransactionRequest('p')).rejects.toBe(original);
        expect(snapshotCrashDiagnostics(original)).toEqual({ proposalStep: 'sign_lock' });
        expect(multisig.signProposal).not.toHaveBeenCalled();
      } finally {
        beforeWasmHold = undefined;
      }
    });

    it.each(['proposal_sign', 'custom_advice', 'custom_request_build', 'proposal_request'])(
      'post-create %s annotates the original rejection and makes no extra service call',
      async step => {
        const original = new Error('private post-create account 0xabcdef amount 987654321');
        const custom = step === 'custom_advice' || step === 'custom_request_build';
        const multisig = makeMultisig({
          signProposal: jest.fn(async () => {
            if (step === 'proposal_sign') throw original;
            return { metadata: { proposalType: custom ? 'custom' : 'send' } };
          }),
          prepareCustomExecution: jest.fn(async () => {
            if (step === 'custom_advice') throw original;
            return { kind: 'advice' };
          }),
          createTransactionProposalRequest: jest.fn(async () => {
            throw original;
          })
        });
        mockTransactionRequestDeserialize.mockImplementation(() => {
          throw original;
        });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');
        await expect(service.signAndCreateTransactionRequest('p', new Uint8Array([1, 2]))).rejects.toBe(original);
        expect(snapshotCrashDiagnostics(original)).toEqual({ proposalStep: step });
        expect(multisig.signProposal).toHaveBeenCalledTimes(1);
        expect(multisig.executeProposal).not.toHaveBeenCalled();
      }
    );

    it('signAndCreateTransactionRequest signs then returns the request payload', async () => {
      // Non-custom proposal → the normal createTransactionProposalRequest path.
      const multisig = makeMultisig({
        signProposal: jest.fn(async () => ({ metadata: { proposalType: 'send' } }))
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      const tx = await service.signAndCreateTransactionRequest('p-2');

      expect(multisig.signProposal).toHaveBeenCalledWith('p-2');
      expect(multisig.createTransactionProposalRequest).toHaveBeenCalledWith('p-2');
      expect(tx).toBe('tx-req');
    });

    it('refreshes preSubmitAccountSnapshot on custom proposals and clears stale snapshots when unreadable', async () => {
      const STALE = `0x${'aa'.repeat(32)}`;
      const FRESH = `0x${'bb'.repeat(32)}`;
      const CHAIN = `0x${'cc'.repeat(32)}`;
      let currentCommitment: string | undefined = FRESH;
      let currentNonce = 9n;
      const multisig = makeMultisig({
        account: {
          to_commitment: () => ({ toHex: () => currentCommitment }),
          nonce: () => ({ asInt: () => currentNonce })
        },
        signProposal: jest.fn(async () => ({ metadata: { proposalType: 'custom' } })),
        prepareCustomExecution: jest.fn(async () => ({ kind: 'advice' }))
      });
      mockTransactionRequestDeserialize.mockReturnValueOnce({
        extendAdviceMap: jest.fn(() => 'extended-req')
      });
      mockGetAccountDetails.mockResolvedValueOnce({
        commitment: () => ({ toHex: () => CHAIN, free: jest.fn() }),
        free: jest.fn()
      });
      const getCanonicalNonce = jest.fn(async () => ({ nonce: 9, commitment: CHAIN }));
      const service = new MultisigService(
        multisig as never,
        { guardianClient: { getCanonicalNonce } } as never,
        'https://x'
      );
      (service as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot = {
        localCommitment: STALE,
        localNonce: 1n
      };

      await expect(service.signAndCreateTransactionRequest('p-custom', new Uint8Array([1]))).resolves.toBe(
        'extended-req'
      );
      await expect(service.observeAccountCommitmentRelation()).resolves.toBe('local_behind_chain');
      expect(mockGetAccountDetails).toHaveBeenCalledTimes(1);

      // Unreadable snapshot on custom proposal clears the previous value instead of keeping it.
      mockGetAccountDetails.mockClear();
      getCanonicalNonce.mockClear();
      currentCommitment = undefined;
      mockTransactionRequestDeserialize.mockReturnValueOnce({
        extendAdviceMap: jest.fn(() => 'extended-req-2')
      });
      await service.signAndCreateTransactionRequest('p-custom-2', new Uint8Array([2]));
      await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
      expect(mockGetAccountDetails).not.toHaveBeenCalled();
      expect(getCanonicalNonce).not.toHaveBeenCalled();

      // Same clear behavior on the standard non-custom branch.
      (service as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot = {
        localCommitment: FRESH,
        localNonce: 9n
      };
      multisig.signProposal.mockResolvedValueOnce({ metadata: { proposalType: 'send' } } as never);
      await service.signAndCreateTransactionRequest('p-std');
      await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
      expect(mockGetAccountDetails).not.toHaveBeenCalled();
    });

    it('requires custom request bytes and holds the client lock during preparation', async () => {
      const preparationError = new Error('preparation failed');
      const prepareCustomExecution = jest.fn(async () => {
        expect(currentWasmHold).not.toBeNull();
        throw preparationError;
      });
      const multisig = makeMultisig({
        signProposal: jest.fn(async () => ({ metadata: { proposalType: 'custom' } })),
        prepareCustomExecution
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.signAndCreateTransactionRequest('p-custom')).rejects.toThrow(
        'Request Bytes are required for custom execution'
      );
      expect(prepareCustomExecution).not.toHaveBeenCalled();

      const bytes = new Uint8Array([1, 2, 3]);
      await expect(service.signAndCreateTransactionRequest('p-custom', bytes)).rejects.toBe(preparationError);
      expect(prepareCustomExecution).toHaveBeenCalledWith('p-custom', bytes);
      expect(currentWasmHold).toBeNull();
    });

    const unauthenticated = { code: 'authentication_failed', status: 401 };
    const serviceWithStatus = (multisig: unknown, getStatus: jest.Mock) =>
      new MultisigService(multisig as never, { guardianClient: { getStatus } } as never, 'https://x', {
        publicKey: '0x02aa'
      } as never);

    it('abandonCandidate asks the SDK with the proposal id and returns its commitment', async () => {
      const multisig = makeMultisig({
        abandonCandidate: jest.fn(async () => ({ state: 'pending', commitment: '0xc0ffee' }))
      });
      const getStatus = jest.fn();
      const service = serviceWithStatus(multisig, getStatus);

      await expect(service.abandonCandidate(7, 'prop-7')).resolves.toEqual({ commitment: '0xc0ffee', legacy: false });

      expect(multisig.abandonCandidate).toHaveBeenCalledWith(7, 'prop-7');
      expect(mockAbandonCandidateByNonce).not.toHaveBeenCalled();
      expect(getStatus).not.toHaveBeenCalled();
    });

    it('a 401 from a Guardian reporting 0.18.3 retries once with the nonce-only request', async () => {
      const multisig = makeMultisig({ abandonCandidate: jest.fn(async () => Promise.reject(unauthenticated)) });
      const service = serviceWithStatus(
        multisig,
        jest.fn(async () => ({ version: '0.18.3' }))
      );
      mockAbandonCandidateByNonce.mockResolvedValueOnce({ commitment: '0xc0ffee' });

      await expect(service.abandonCandidate(7, 'prop-7')).resolves.toEqual({ commitment: '0xc0ffee', legacy: true });

      expect(multisig.abandonCandidate).toHaveBeenCalledTimes(1);
      expect(mockAbandonCandidateByNonce).toHaveBeenCalledTimes(1);
      expect(mockAbandonCandidateByNonce).toHaveBeenCalledWith('https://x', { publicKey: '0x02aa' }, 'acc-id', 7);
    });

    it.each([
      ['reports 0.19.0-rc.1', jest.fn(async () => ({ version: '0.19.0-rc.1' })), unauthenticated],
      ['status throws', jest.fn(async () => Promise.reject(new Error('down'))), unauthenticated],
      ['version does not parse', jest.fn(async () => ({ version: 'nightly' })), unauthenticated],
      [
        '401 is another code',
        jest.fn(async () => ({ version: '0.18.3' })),
        { code: 'timestamp_out_of_window', status: 401 }
      ]
    ])('a 401 is rethrown unchanged when the Guardian %s', async (_label, getStatus, error) => {
      const multisig = makeMultisig({ abandonCandidate: jest.fn(async () => Promise.reject(error)) });
      const service = serviceWithStatus(multisig, getStatus);

      await expect(service.abandonCandidate(7, 'prop-7')).rejects.toBe(error);

      expect(mockAbandonCandidateByNonce).not.toHaveBeenCalled();
    });

    it('a record without a proposal id goes straight to the nonce-only request', async () => {
      const multisig = makeMultisig();
      const getStatus = jest.fn();
      const service = serviceWithStatus(multisig, getStatus);

      await expect(service.abandonCandidate(7, undefined)).resolves.toEqual({ legacy: true });

      expect(mockAbandonCandidateByNonce).toHaveBeenCalledWith('https://x', { publicKey: '0x02aa' }, 'acc-id', 7);
      expect(multisig.abandonCandidate).not.toHaveBeenCalled();
      expect(getStatus).not.toHaveBeenCalled();
    });

    it('abandonCandidate refuses without a request signer and sends nothing', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.abandonCandidate(7, undefined)).rejects.toThrow(/request signer/);

      expect(mockAbandonCandidateByNonce).not.toHaveBeenCalled();
      expect(multisig.abandonCandidate).not.toHaveBeenCalled();
    });

    it('abandonStatus reads the abandon by the commitment its Guardian named (#1081)', async () => {
      const multisig = makeMultisig();
      const getDelta = jest.fn();
      const service = new MultisigService(multisig as never, { guardianClient: { getDelta } } as never, 'https://x');

      await expect(service.abandonStatus(7, { commitment: '0xc0ffee', legacy: true })).resolves.toBe('waiting');

      expect(multisig.abandonStatus).toHaveBeenCalledWith(7, '0xc0ffee');
      expect(getDelta).not.toHaveBeenCalled();
    });

    // A 0.18 Guardian names no commitment, so the status of the delta it holds at the nonce answers, mapped as the
    // 0.18.1 client did, with or without a new commitment on that delta.
    it.each([
      ['a nonce-only canonical delta reads landed', { status: 'canonical' }, '0xd31a', 'landed'],
      [
        'a nonce-only client-abandoned discard reads abandoned',
        { status: 'discarded', reason: 'client_abandoned' },
        undefined,
        'abandoned'
      ]
    ])('%s', async (_label, status, newCommitment, expected) => {
      const multisig = makeMultisig();
      const getDelta = jest.fn(async () => ({ accountId: 'acc-id', nonce: 7, newCommitment, status }));
      const service = new MultisigService(multisig as never, { guardianClient: { getDelta } } as never, 'https://x');

      await expect(service.abandonStatus(7, LEGACY_TICKET)).resolves.toBe(expected);

      expect(getDelta).toHaveBeenCalledWith('acc-id', 7);
      expect(multisig.abandonStatus).not.toHaveBeenCalled();
    });

    it('abandonStatus reads a Guardian that holds no delta at the nonce as unexpected, as the SDK does', async () => {
      const multisig = makeMultisig();
      const getDelta = jest.fn(async () => {
        throw Object.assign(new Error('Delta not found'), { status: 404, code: 'delta_not_found' });
      });
      const service = new MultisigService(multisig as never, { guardianClient: { getDelta } } as never, 'https://x');

      await expect(service.abandonStatus(7, LEGACY_TICKET)).resolves.toBe('unexpected');
      expect(multisig.abandonStatus).not.toHaveBeenCalled();
    });

    it('abandonStatus rejects with any other failure of the delta read', async () => {
      const multisig = makeMultisig();
      const unavailable = Object.assign(new Error('Service Unavailable'), { status: 503 });
      const getDelta = jest.fn(async () => {
        throw unavailable;
      });
      const service = new MultisigService(multisig as never, { guardianClient: { getDelta } } as never, 'https://x');

      await expect(service.abandonStatus(7, LEGACY_TICKET)).rejects.toBe(unavailable);
      expect(multisig.abandonStatus).not.toHaveBeenCalled();
    });

    it('getConsumableNotes forwards to the wrapped Multisig', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.getConsumableNotes()).resolves.toEqual(['note-a']);
    });
  });

  describe('pushSwitchDelta (#1233)', () => {
    it('pushes the executed switch delta to the guardian the service loaded from, with its summary as the payload', async () => {
      const txSummary = { data: 'txs-b64' };
      const delta = {
        accountId: 'acc-id',
        nonce: 7,
        prevCommitment: '0xprev',
        newCommitment: '0xnew',
        deltaPayload: { txSummary, signatures: [] },
        status: { status: 'pending' }
      };
      const getDeltaProposal = jest.fn(async () => delta);
      const pushDelta = jest.fn(async () => ({ accountId: 'acc-id', nonce: 7 }));
      const service = new MultisigService(
        makeMultisig() as never,
        { guardianClient: { getDeltaProposal, pushDelta } } as never,
        'https://old.guardian'
      );

      await service.pushSwitchDelta('0xprop');

      expect(getDeltaProposal).toHaveBeenCalledWith('acc-id', '0xprop');
      expect(pushDelta).toHaveBeenCalledWith({ ...delta, deltaPayload: txSummary });
    });

    it('surfaces a failed fetch to its caller, which treats the push as best-effort', async () => {
      const pushDelta = jest.fn();
      const service = new MultisigService(
        makeMultisig() as never,
        {
          guardianClient: {
            getDeltaProposal: jest.fn(async () => {
              throw new Error('proposal not found');
            }),
            pushDelta
          }
        } as never,
        'https://old.guardian'
      );

      await expect(service.pushSwitchDelta('0xprop')).rejects.toThrow('proposal not found');
      expect(pushDelta).not.toHaveBeenCalled();
    });

    const boundedPush = (pushDelta: () => Promise<unknown>) =>
      new MultisigService(
        makeMultisig() as never,
        {
          guardianClient: {
            getDeltaProposal: jest.fn(async () => ({ deltaPayload: { txSummary: {} } })),
            pushDelta: jest.fn(pushDelta)
          }
        } as never,
        'https://old.guardian'
      );

    it('pushSwitchDeltaBounded reads a push that lands in time as pushed, outside the WASM lock', async () => {
      wasmLockOptionsSeen.length = 0;

      await expect(boundedPush(async () => ({})).pushSwitchDeltaBounded('0xprop')).resolves.toBe('pushed');
      expect(wasmLockOptionsSeen).toHaveLength(0);
    });

    it('pushSwitchDeltaBounded reads an outgoing guardian that stays silent past the budget as silent', async () => {
      jest.useFakeTimers();
      try {
        const outcome = boundedPush(() => new Promise(() => {})).pushSwitchDeltaBounded('0xprop');
        await jest.advanceTimersByTimeAsync(OUTGOING_GUARDIAN_DEADLINE_MS);
        await expect(outcome).resolves.toBe('silent');
      } finally {
        jest.useRealTimers();
      }
    });

    // Only a timeout is silent: an unreachable answer came back at once, so it holds nothing next lap.
    it('pushSwitchDeltaBounded reads an unreachable guardian and any other answer as refused', async () => {
      const unreachable = Object.assign(new Error('Service Unavailable'), { status: 503 });
      const conflict = Object.assign(new Error('a pending delta exists'), { status: 409 });

      await expect(
        boundedPush(async () => {
          throw unreachable;
        }).pushSwitchDeltaBounded('0xprop')
      ).resolves.toBe('refused');
      await expect(
        boundedPush(async () => {
          throw conflict;
        }).pushSwitchDeltaBounded('0xprop')
      ).resolves.toBe('refused');
    });
  });

  describe('probeGuardianState (#1233)', () => {
    it('probeGuardianState reads the state over guardian HTTP and never takes the WASM lock', async () => {
      wasmLockOptionsSeen.length = 0;
      const getState = jest.fn(async () => ({ accountId: 'acc-id' }));
      const service = new MultisigService(
        makeMultisig() as never,
        { guardianClient: { getState } } as never,
        'https://old.guardian'
      );

      await service.probeGuardianState();

      expect(getState).toHaveBeenCalledTimes(1);
      expect(getState).toHaveBeenCalledWith('acc-id');
      expect(wasmLockOptionsSeen).toHaveLength(0);
    });
  });

  describe('priorCandidateState (#312)', () => {
    const serviceReading = (getDelta: jest.Mock) =>
      new MultisigService(makeMultisig() as never, { guardianClient: { getDelta } } as never, 'https://g.test');

    it.each([
      ['candidate', 'candidate', { status: 'candidate', timestamp: 't' }],
      ['canonical', 'settled', { status: 'canonical', timestamp: 't' }],
      ['discarded', 'settled', { status: 'discarded', timestamp: 't', reason: 'client_abandoned' }],
      ['retained', 'settled', { status: 'retained', timestamp: 't', reason: 'retry_exhausted' }],
      [
        'pending (a proposal that never became a candidate)',
        'unknown',
        { status: 'pending', timestamp: 't', proposerId: 'p', cosignerSigs: [] }
      ]
    ])('reads a %s delta as %s, over HTTP and outside the WASM lock', async (_label, expected, status) => {
      wasmLockOptionsSeen.length = 0;
      const getDelta = jest.fn(async () => ({ accountId: 'acc-id', nonce: 7, status }));

      await expect(serviceReading(getDelta).priorCandidateState(7)).resolves.toBe(expected);
      expect(getDelta).toHaveBeenCalledWith('acc-id', 7);
      expect(wasmLockOptionsSeen).toHaveLength(0);
    });

    it('reads a Guardian that holds no delta at that nonce as settled', async () => {
      const getDelta = jest.fn(async () => {
        throw Object.assign(new Error('Delta not found'), { status: 404, code: 'delta_not_found' });
      });

      await expect(serviceReading(getDelta).priorCandidateState(7)).resolves.toBe('settled');
    });

    it.each([
      ['a 503', Object.assign(new Error('Service Unavailable'), { status: 503 })],
      [
        'a 401 from a key rotated since',
        Object.assign(new Error('Unauthorized'), { status: 401, code: 'authentication_failed' })
      ],
      ['a network failure', new TypeError('Failed to fetch')]
    ])('reads %s as unknown, never rejecting', async (_label, failure) => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const getDelta = jest.fn(async () => {
          throw failure;
        });

        await expect(serviceReading(getDelta).priorCandidateState(7)).resolves.toBe('unknown');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('gives up after PRIOR_CANDIDATE_CHECK_TIMEOUT_MS and reads the silence as unknown', async () => {
      jest.useFakeTimers();
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const service = serviceReading(jest.fn(() => new Promise(() => undefined)));
        let outcome: string | undefined;
        void service.priorCandidateState(7).then(state => {
          outcome = state;
        });

        await jest.advanceTimersByTimeAsync(PRIOR_CANDIDATE_CHECK_TIMEOUT_MS - 1);
        expect(outcome).toBeUndefined();
        await jest.advanceTimersByTimeAsync(1);
        expect(outcome).toBe('unknown');
      } finally {
        warnSpy.mockRestore();
        jest.useRealTimers();
      }
    });
  });

  describe('claims that another device makes (multi-device)', () => {
    const OWN = '0xaa11';
    const pendingClaim = (proposerId: string, noteIds: string[], ageMs = 1_000) => ({
      accountId: 'acc-id',
      nonce: 8,
      prevCommitment: '0xprev',
      deltaPayload: {
        txSummary: { data: 'c3VtbWFyeQ==' },
        signatures: [],
        metadata: { proposalType: 'consume_notes', noteIds }
      },
      status: {
        status: 'pending',
        timestamp: new Date(Date.now() - ageMs).toISOString(),
        proposerId,
        cosignerSigs: []
      }
    });
    const serviceWith = (guardianClient: Record<string, jest.Mock>, multisig = makeMultisig(), signer = true) =>
      new MultisigService(
        multisig as never,
        { guardianClient } as never,
        'https://g.test',
        (signer ? { commitment: OWN } : undefined) as never
      );

    it('claimStartedElsewhere is true for a recent pending claim of the note by another signer', async () => {
      const getDeltaProposals = jest.fn(async () => [pendingClaim('0xbb22', ['0xN1'])]);

      await expect(serviceWith({ getDeltaProposals }).claimStartedElsewhere(['n1'])).resolves.toBe(true);
      expect(getDeltaProposals).toHaveBeenCalledWith('acc-id');
    });

    it.each([
      ["this device's own proposal", [pendingClaim(OWN, ['n1'])]],
      ['a claim of another note', [pendingClaim('0xbb22', ['n2'])]],
      ['a proposal older than the window', [pendingClaim('0xbb22', ['n1'], 10 * 60_000)]],
      ['no proposal', []]
    ])('claimStartedElsewhere is false for %s', async (_name, proposals) => {
      const getDeltaProposals = jest.fn(async () => proposals);

      await expect(serviceWith({ getDeltaProposals }).claimStartedElsewhere(['n1'])).resolves.toBe(false);
    });

    it('claimStartedElsewhere is false, and never rejects, when the Guardian read fails', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const getDeltaProposals = jest.fn(async () => {
        throw new Error('guardian down');
      });

      await expect(serviceWith({ getDeltaProposals }).claimStartedElsewhere(['n1'])).resolves.toBe(false);
      warn.mockRestore();
    });

    it('claimStartedElsewhere asks nothing for a service that cannot name its own signer', async () => {
      const getDeltaProposals = jest.fn(async () => [pendingClaim('0xbb22', ['n1'])]);
      const service = serviceWith({ getDeltaProposals }, makeMultisig(), false);

      await expect(service.claimStartedElsewhere(['n1'])).resolves.toBe(false);
      expect(getDeltaProposals).not.toHaveBeenCalled();
    });

    it('createConsumeNotesProposal with the gate stops before any proposal work', async () => {
      const multisig = makeMultisig();
      const getDeltaProposals = jest.fn(async () => [pendingClaim('0xbb22', ['n1'])]);
      const service = serviceWith({ getDeltaProposals }, multisig);

      await expect(service.createConsumeNotesProposal(['n1'], { stopIfStartedElsewhere: true })).rejects.toMatchObject({
        name: 'ClaimStartedElsewhereError',
        noteIds: ['n1']
      });
      expect(multisig.createConsumeNotesProposal).not.toHaveBeenCalled();
    });

    it('createConsumeNotesProposal with the gate proposes when no other device has the claim', async () => {
      const multisig = makeMultisig();
      const service = serviceWith({ getDeltaProposals: jest.fn(async () => []) }, multisig);

      await expect(service.createConsumeNotesProposal(['n1'], { stopIfStartedElsewhere: true })).resolves.toEqual({
        kind: 'consume'
      });
      expect(multisig.createConsumeNotesProposal).toHaveBeenCalledWith(['n1']);
    });

    it('createConsumeNotesProposal without the gate asks the Guardian nothing', async () => {
      const getDeltaProposals = jest.fn(async () => [pendingClaim('0xbb22', ['n1'])]);

      await serviceWith({ getDeltaProposals }).createConsumeNotesProposal(['n1']);
      expect(getDeltaProposals).not.toHaveBeenCalled();
    });

    it('notesClaimedByAccount lists the input notes of the newest canonical deltas', async () => {
      const getDeltaHistory = jest.fn(async () => ({
        entries: [
          { nonce: 9, status: 'canonical', timestamp: 't', inputNotes: [{ noteId: '0xAB' }], outputNotes: [] },
          { nonce: 8, status: 'canonical', timestamp: 't', inputNotes: [{ noteId: 'cd' }], outputNotes: [] }
        ]
      }));

      const claimed = await serviceWith({ getDeltaHistory }).notesClaimedByAccount();

      expect([...(claimed ?? [])].sort()).toEqual(['ab', 'cd']);
      expect(getDeltaHistory).toHaveBeenCalledWith('acc-id', { limit: 50 });
    });

    it('notesClaimedByAccount is undefined, and never rejects, when the Guardian read fails', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const getDeltaHistory = jest.fn(async () => {
        throw new Error('guardian down');
      });

      await expect(serviceWith({ getDeltaHistory }).notesClaimedByAccount()).resolves.toBeUndefined();
      warn.mockRestore();
    });

    it('notesClaimedByAccount reports closed read outcomes with decode_warning precedence and ignores callback throws', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const outcomes: string[] = [];
        const record = (outcome: string) => {
          outcomes.push(outcome);
        };

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [
              {
                nonce: 1,
                status: 'canonical',
                timestamp: 't',
                inputNotes: [{ noteId: '0x01' }],
                outputNotes: [],
                decodeWarnings: []
              }
            ]
          }))
        }).notesClaimedByAccount(record);

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [
              {
                nonce: 2,
                status: 'canonical',
                timestamp: 't',
                inputNotes: [],
                outputNotes: [],
                decodeWarnings: [{ section: 'output_notes', reason: 'schema' }]
              }
            ]
          }))
        }).notesClaimedByAccount(record);

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [{ nonce: 3, status: 'canonical', timestamp: 't', inputNotes: [], outputNotes: [] }]
          }))
        }).notesClaimedByAccount(record);

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [],
            nextCursor: 'opaque-cursor'
          }))
        }).notesClaimedByAccount(record);

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [
              {
                nonce: 4,
                status: 'canonical',
                timestamp: 't',
                inputNotes: [],
                outputNotes: [],
                decodeWarnings: [{ section: 'input_notes', reason: 'schema' }]
              }
            ],
            nextCursor: 'opaque-cursor'
          }))
        }).notesClaimedByAccount(record);

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [
              {
                nonce: 6,
                status: 'canonical',
                timestamp: 't',
                inputNotes: [],
                outputNotes: [],
                decodeWarnings: [{ section: 'tx_summary', reason: 'malformed_tx_summary' }]
              }
            ]
          }))
        }).notesClaimedByAccount(record);

        await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [
              {
                nonce: 7,
                status: 'canonical',
                timestamp: 't',
                inputNotes: [],
                outputNotes: [],
                decodeWarnings: [{ section: 'tx_summary', reason: 'malformed_tx_summary' }]
              }
            ],
            nextCursor: 'opaque-cursor'
          }))
        }).notesClaimedByAccount(record);

        const fetchTimeoutError = Object.assign(new Error('Guardian request timed out'), {
          name: 'GuardianRequestTimeoutError'
        });

        await expect(
          serviceWith({
            getDeltaHistory: jest.fn(async () => {
              throw new GuardianProbeTimeoutError('reading the guardian delta history timed out');
            })
          }).notesClaimedByAccount(record)
        ).resolves.toBeUndefined();

        await expect(
          serviceWith({
            getDeltaHistory: jest.fn(async () => {
              throw fetchTimeoutError;
            })
          }).notesClaimedByAccount(record)
        ).resolves.toBeUndefined();

        await expect(
          serviceWith({
            getDeltaHistory: jest.fn(async () => {
              throw new Error('fetch failed', { cause: fetchTimeoutError });
            })
          }).notesClaimedByAccount(record)
        ).resolves.toBeUndefined();

        await expect(
          serviceWith({
            getDeltaHistory: jest.fn(async () => {
              throw new Error('guardian down');
            })
          }).notesClaimedByAccount(record)
        ).resolves.toBeUndefined();

        expect(outcomes).toEqual([
          'complete',
          'complete',
          'complete',
          'page_truncated',
          'decode_warning',
          'decode_warning',
          'decode_warning',
          'read_timeout',
          'read_timeout',
          'read_timeout',
          'read_error'
        ]);

        const throwingClaimed = await serviceWith({
          getDeltaHistory: jest.fn(async () => ({
            entries: [
              { nonce: 5, status: 'canonical', timestamp: 't', inputNotes: [{ noteId: '0xAB' }], outputNotes: [] }
            ]
          }))
        }).notesClaimedByAccount(() => {
          throw new Error('callback blew up');
        });
        expect([...(throwingClaimed ?? [])]).toEqual(['ab']);

        await expect(
          serviceWith({
            getDeltaHistory: jest.fn(async () => {
              throw new Error('guardian down');
            })
          }).notesClaimedByAccount(() => {
            throw new Error('callback blew up');
          })
        ).resolves.toBeUndefined();
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('sync retry logic', () => {
    it('resets retry count after a successful sync', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      service.syncRetryCount = 4;

      await service.sync();

      expect(service.syncRetryCount).toBe(0);
    });

    it('bounds adoptGuardianStateOnce too, not just the retrying sync (#777)', async () => {
      // The read-half adopt takes its own hold, and it is the one a cold restore
      // and the stale-allowlist check go through - an unbounded hold there is the
      // same five-minute app-wide WASM freeze as the retrying sync's.
      wasmLockOptionsSeen.length = 0;
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await service.adoptGuardianStateOnce();

      expect(wasmLockOptionsSeen).toEqual([{ watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-adopt' }]);
    });

    // Another device's transaction is what makes the Guardian's state newer, so a one-shot adopt that changed the
    // local account asks the backup for a history read, as the retrying sync does. The next sync sees no change.
    const adoptingMultisig = (source: string | undefined, after: string) => {
      let commitment = '0xbefore';
      return makeMultisig({
        account: { nonce: () => ({ asInt: () => 5n }), to_commitment: () => ({ toHex: () => commitment }) },
        syncState: jest.fn(async () => {
          commitment = after;
          return source === undefined ? undefined : { source };
        })
      });
    };

    it('signals the backup once when a one-shot Guardian adoption changes the local account', async () => {
      jest.mocked(signalGuardianStateAdopted).mockClear();
      const service = new MultisigService(adoptingMultisig('guardian', '0xafter') as never, {} as never, 'https://x');

      await service.adoptGuardianStateOnce();

      expect(signalGuardianStateAdopted).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an unchanged account', 'guardian', '0xbefore'],
      ['a sync the chain answered', 'chain', '0xafter'],
      ['a sync with no source', undefined, '0xafter']
    ])('does not signal for %s', async (_name, source, after) => {
      jest.mocked(signalGuardianStateAdopted).mockClear();
      const service = new MultisigService(adoptingMultisig(source, after) as never, {} as never, 'https://x');

      await service.adoptGuardianStateOnce();

      expect(signalGuardianStateAdopted).not.toHaveBeenCalled();
    });

    it('reports how long adoptGuardianStateOnce held its lock, from acquisition, even when it fails', async () => {
      let now = 0;
      const perfSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      beforeWasmHold = () => {
        now += 4_000;
      };
      const multisig = makeMultisig({
        syncState: jest.fn(async () => {
          now += 7_000;
          throw new Error('504 Gateway Timeout');
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const onHeld = jest.fn();

      try {
        await expect(service.adoptGuardianStateOnce(onHeld)).rejects.toThrow('504 Gateway Timeout');
      } finally {
        beforeWasmHold = undefined;
        perfSpy.mockRestore();
      }

      expect(onHeld).toHaveBeenCalledWith(7_000);
    });

    it('holds the WASM lock on the bounded sync ceiling (#777)', async () => {
      // A guardian sync is a pure-sync hold whose RPC carries no transport
      // deadline on wasm32, and guardian is the wallet's default account type - on
      // the five-minute backstop one parked guardian sync froze every send, claim
      // and balance read in the app for five minutes at a time.
      wasmLockOptionsSeen.length = 0;
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await service.sync();

      expect(wasmLockOptionsSeen).toEqual([
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-sync', queueKind: expect.any(Function) }
      ]);
    });

    it('rethrows immediately for non-nonce errors', async () => {
      const multisig = makeMultisig({ syncState: jest.fn(async () => Promise.reject(new Error('network down'))) });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.sync()).rejects.toThrow('network down');
    });

    it('throws "Max sync retries reached" after MAX_SYNC_RETRIES consecutive nonce-too-low failures', async () => {
      const restoreTimers = skipRetryBackoffs();

      const nonceErr = new Error('nonce is too low');
      const syncState = jest.fn(async () => {
        throw nonceErr;
      });
      const multisig = makeMultisig({ syncState });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      try {
        await expect(service.sync()).rejects.toThrow('Max sync retries reached');
        // 30 retries + the initial attempt = 31 calls.
        expect(syncState).toHaveBeenCalledTimes(31);
      } finally {
        restoreTimers();
      }
    });

    it('increments the retry counter on a nonce-too-low error', async () => {
      // Short-circuit the wait between retries so the test doesn't sit on a real 3s timer.
      const restoreTimers = skipRetryBackoffs();

      const multisig = makeMultisig({
        syncState: jest.fn().mockRejectedValueOnce(new Error('nonce is too low')).mockResolvedValueOnce(undefined)
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      try {
        await service.sync();
        // After the retry succeeds, the counter resets to 0 again.
        expect(service.syncRetryCount).toBe(0);
        expect(multisig.syncState).toHaveBeenCalledTimes(2);
      } finally {
        restoreTimers();
      }
    });

    it('waits out a canonicalizing guardian without re-registering, then the retried sync succeeds', async () => {
      // "Refusing to overwrite local state" means the guardian is mid-canonicalization
      // (its blob briefly lags on-chain). It's transient, so we WAIT and retry - we must
      // NOT re-register on the first sign (that re-`configure`s the old guardian after a
      // switch and strands the account).
      const restoreTimers = skipRetryBackoffs();

      const syncState = jest
        .fn()
        .mockRejectedValueOnce(
          new Error('Refusing to overwrite local state: incoming commitment does not match on-chain commitment')
        )
        .mockResolvedValueOnce(undefined);
      const multisig = makeMultisig({ syncState });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([1, 2, 3]) });

      try {
        await service.sync();
        expect(guardianConfig.configure).not.toHaveBeenCalled(); // waited, did not re-register
        expect(syncState).toHaveBeenCalledTimes(2); // initial + one retry
      } finally {
        restoreTimers();
      }
    });

    it('re-registers once as a last resort after the canonicalization window, then the retried sync succeeds', async () => {
      // Only after the bounded wait is exhausted do we treat the lag as a genuine
      // divergence and re-register the current on-chain state once, then retry.
      const restoreTimers = skipRetryBackoffs();

      // 30 waited retries, then the 31st failure exhausts the window and
      // re-registers; the 32nd attempt succeeds.
      let calls = 0;
      const syncState = jest.fn(async () => {
        calls++;
        if (calls <= 31) {
          throw new Error('Refusing to overwrite local state');
        }
      });
      const multisig = makeMultisig({ syncState, signerCommitments: CACHED_SIGNERS });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([1, 2, 3]) });
      mockAccountInspectorFromAccount.mockReturnValue(ECDSA_READ);
      wasmLockOptionsSeen.length = 0;

      try {
        await service.sync();
        expect(multisig.verifyStateCommitment).toHaveBeenCalledTimes(1);
        expect(guardianConfig.configure).toHaveBeenCalledTimes(1); // last-resort re-register, once
        expect(syncState).toHaveBeenCalledTimes(32); // 31 lag failures + 1 success after re-register
        // The idle loop reaches this re-register, so its hold is bounded and labelled like the sync's.
        expect(
          wasmLockOptionsSeen.filter(options => (options as { label?: string } | undefined)?.label !== 'guardian-sync')
        ).toEqual([{ watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-sync-realign' }]);
      } finally {
        restoreTimers();
      }
    });

    // The guardian sync laps again, so a Guardian whose node lags ends the last-resort push at its first refusal.
    it('stops the last-resort push at the first state_not_on_chain', async () => {
      const restoreTimers = skipRetryBackoffs();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const syncState = jest.fn(async () => {
        throw new Error('Refusing to overwrite local state');
      });
      const multisig = makeMultisig({ syncState, signerCommitments: CACHED_SIGNERS });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([1, 2, 3]) });
      mockAccountInspectorFromAccount.mockReturnValue(ECDSA_READ);
      guardianConfig.configure.mockRejectedValue(
        Object.assign(new Error('GUARDIAN HTTP error 409: Conflict'), { status: 409, code: 'state_not_on_chain' })
      );

      try {
        await expect(service.sync()).rejects.toThrow('Refusing to overwrite local state');
        expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        restoreTimers();
      }
    });

    // #1233: Stage 2 pushes local state only when it IS the chain's. Each refusal below persists
    // against a local copy that is not the on-chain state, or a chain that cannot be read, so
    // nothing is pushed and the run ends on the original refusal: form 2 is the common real trigger
    // (another device's newer state that the guardian is still canonicalizing), and form 1 with the
    // guardian matching the chain would push a phantom.
    const FORM_2 =
      'Refusing to overwrite local state: incoming commitment does not match on-chain commitment for account acc-id';
    const FORM_1 =
      'Refusing to overwrite local state: incoming nonce 4 equals local nonce 4 but commitments differ for account acc-id';
    const LOCAL_NOT_CHAIN = 'Local account commitment does not match on-chain commitment for account acc-id';
    it.each([
      ['form 2, a guardian ahead of a stale local copy', FORM_2, LOCAL_NOT_CHAIN],
      ['form 1, a guardian that matches the chain', FORM_1, LOCAL_NOT_CHAIN],
      ['form 2 with a chain that cannot be read', FORM_2, 'On-chain account details not found for account acc-id']
    ])('does not push local state at Stage 2 on %s (#1233)', async (_label, refusal, verifyFailure) => {
      const restoreTimers = skipRetryBackoffs();
      const syncState = jest.fn(async () => {
        throw new Error(refusal);
      });
      const verifyStateCommitment = jest.fn(async () => {
        throw new Error(verifyFailure);
      });
      const multisig = makeMultisig({ syncState, verifyStateCommitment });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([1, 2, 3]) });

      try {
        await expect(service.sync()).rejects.toThrow(refusal);
        expect(verifyStateCommitment).toHaveBeenCalledTimes(1);
        expect(mockGetAccount).not.toHaveBeenCalled();
        expect(guardianConfig.configure).not.toHaveBeenCalled();
        // The initial attempt and the thirty waited retries; the last-resort push was refused.
        expect(syncState).toHaveBeenCalledTimes(31);
      } finally {
        restoreTimers();
      }
    });

    it('rethrows a sync error that only mentions a commitment mismatch at once (#1233)', async () => {
      const restoreTimers = skipRetryBackoffs();
      const syncState = jest.fn(async () => {
        throw new Error('GUARDIAN public key commitment mismatch');
      });
      const multisig = makeMultisig({ syncState });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([1]) });

      try {
        await expect(service.sync()).rejects.toThrow('GUARDIAN public key commitment mismatch');
        // Not a canonicalizing guardian: no wait, and never the last-resort push.
        expect(syncState).toHaveBeenCalledTimes(1);
        expect(guardianConfig.configure).not.toHaveBeenCalled();
      } finally {
        restoreTimers();
      }
    });
  });

  describe('reRegisterCurrentStateOnGuardian', () => {
    beforeEach(() => {
      mockAccountInspectorFromAccount.mockReturnValue(ECDSA_READ);
    });

    it('syncs, serializes the current account, and re-registers it on the guardian', async () => {
      const multisig = makeMultisig({ signerCommitments: CACHED_SIGNERS });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([0xaa, 0xbb]) });

      await service.reRegisterCurrentStateOnGuardian();

      expect(mockSyncState).toHaveBeenCalled();
      expect(multisig.verifyStateCommitment).toHaveBeenCalledTimes(1);
      expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
    });

    // rc.1's `registerOnGuardian` reads the WASM client before it posts, so the service posts its own `/configure`.
    it("reRegisterCurrentStateOnGuardian registers freshSignerCommitments on the service's guardian", async () => {
      const multisig = makeMultisig({ signerCommitments: ['0xoldhot', '0xcold'] });
      const client = serviceClient();
      const service = new MultisigService(multisig as never, client as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([0xaa, 0xbb]) });
      mockAccountInspectorFromAccount.mockReturnValue(ecdsaRead(['0xnewhot', '0xcold']));

      await service.reRegisterCurrentStateOnGuardian();

      expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
      expect(guardianConfig.configure).toHaveBeenCalledWith({
        accountId: 'acc-id',
        auth: { MidenEcdsa: { cosigner_commitments: ['0xnewhot', '0xcold'] } },
        initialState: { data: 'base64-bytes', accountId: 'acc-id' }
      });
      expect(guardianConfig.configure.mock.contexts[0]).toBe(client.guardianClient);
      expect(multisig.registerOnGuardian).not.toHaveBeenCalled();
    });

    it('throws when the account is missing from the local client', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue(null);
      const onPushStart = jest.fn();

      await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toThrow('missing from local client');
      expect(onPushStart).not.toHaveBeenCalled();
    });

    it('fails a state sync before the push starts, and registers nothing', async () => {
      const syncError = new Error('node unreachable');
      mockSyncState.mockRejectedValueOnce(syncError);
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      const onPushStart = jest.fn();

      await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toBe(syncError);
      expect(onPushStart).not.toHaveBeenCalled();
      expect(multisig.verifyStateCommitment).not.toHaveBeenCalled();
      expect(mockGetAccount).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('fails a watchdog rejection of the hold itself before the push starts', async () => {
      const evicted = new WasmClientPoisonedError('watchdog');
      beforeWasmHold = () => {
        throw evicted;
      };
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      const onPushStart = jest.fn();

      try {
        await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toBe(evicted);
      } finally {
        beforeWasmHold = undefined;
      }
      expect(onPushStart).not.toHaveBeenCalled();
      expect(mockSyncState).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('starts the push once, before the first registration attempt, when the push fails', async () => {
      const restoreTimers = skipRetryBackoffs();
      guardianConfig.configure.mockRejectedValue(new Error('guardian down'));
      const multisig = makeMultisig({ signerCommitments: CACHED_SIGNERS });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([0xaa, 0xbb]) });
      const onPushStart = jest.fn();

      let error: unknown;
      try {
        error = await service.reRegisterCurrentStateOnGuardian(onPushStart).catch((caught: unknown) => caught);
      } finally {
        restoreTimers();
      }

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(GuardianReRegisterRefusedError);
      expect(guardianConfig.configure).toHaveBeenCalledTimes(8);
      expect(onPushStart).toHaveBeenCalledTimes(1);
      expect(onPushStart.mock.invocationCallOrder[0]).toBeLessThan(
        guardianConfig.configure.mock.invocationCallOrder[0]!
      );
    });

    it('hands the push-start callback the signer set it derived from the chain-verified account (#1233)', async () => {
      const service = new MultisigService(makeMultisig() as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([0xaa, 0xbb]) });
      mockAccountInspectorFromAccount.mockReturnValue(ecdsaRead(['0xnewhot', '0xcold']));
      const onPushStart = jest.fn();

      await service.reRegisterCurrentStateOnGuardian(onPushStart);

      expect(onPushStart).toHaveBeenCalledTimes(1);
      expect(onPushStart).toHaveBeenCalledWith(['0xnewhot', '0xcold']);
    });

    it('holds its lock on the options a caller passes, and on the default hold otherwise', async () => {
      const service = new MultisigService(
        makeMultisig({ signerCommitments: CACHED_SIGNERS }) as never,
        serviceClient() as never,
        'https://x'
      );
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([0xaa, 0xbb]) });
      const options = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-self-heal-reregister' };
      wasmLockOptionsSeen.length = 0;

      await service.reRegisterCurrentStateOnGuardian(undefined, options);
      await service.reRegisterCurrentStateOnGuardian();

      expect(wasmLockOptionsSeen).toEqual([options, undefined]);
    });

    // A cadence caller's next lap asks again, so it stops at the first refusal from a Guardian whose node lags.
    it.each([
      ['stops at the first refusal when the caller asks', true, 1],
      ['retries the refusal through the whole budget otherwise', false, GUARDIAN_RETRY_MAX_ATTEMPTS]
    ])('state_not_on_chain %s', async (_label, stopAtStateNotOnChain, posts) => {
      const restoreTimers = skipRetryBackoffs();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const service = new MultisigService(
        makeMultisig({ signerCommitments: CACHED_SIGNERS }) as never,
        serviceClient() as never,
        'https://x'
      );
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([0xaa, 0xbb]) });
      guardianConfig.configure.mockRejectedValue(
        Object.assign(new Error('GUARDIAN HTTP error 409: Conflict'), { status: 409, code: 'state_not_on_chain' })
      );

      try {
        const error = await service
          .reRegisterCurrentStateOnGuardian(undefined, undefined, stopAtStateNotOnChain)
          .catch((e: unknown) => e);

        expect(isGuardianStateNotOnChain(error)).toBe(true);
        expect(guardianConfig.configure).toHaveBeenCalledTimes(posts);
      } finally {
        warn.mockRestore();
        restoreTimers();
      }
    });

    /**
     * `onBeforeRegister` exists so a caller with an attempt budget can tell the two
     * halves of this method apart, and it is only worth anything if it fires on the
     * right SIDE of the POST. Everything above it is a local WASM hold containing a
     * `syncState()` - the likeliest await here to park - so a caller that flipped
     * its "attempted" flag before calling charged the operator for a request never
     * issued.
     *
     * Asserted through the call ORDER rather than "was called": a callback invoked
     * at the top of the method also gets called, and would satisfy any weaker
     * assertion while restoring exactly the bug it was added to fix.
     */
    it('fires onBeforeRegister after the local reads and immediately before the POST', async () => {
      const order: string[] = [];
      guardianConfig.configure.mockImplementation(async () => {
        order.push('register');
        return { success: true, message: 'ok' };
      });
      const multisig = makeMultisig({ signerCommitments: CACHED_SIGNERS });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockSyncState.mockImplementationOnce(async () => {
        order.push('sync');
      });
      mockGetAccount.mockImplementation(async () => {
        order.push('read');
        return { serialize: () => new Uint8Array([1]) };
      });

      await service.reRegisterCurrentStateOnGuardian(() => order.push('before-register'));

      expect(order).toEqual(['sync', 'read', 'before-register', 'register']);
    });

    // The budget half of the same contract: an eviction inside the hold must leave
    // the callback UNFIRED, because that is what makes the attempt refundable.
    it('does not fire onBeforeRegister when the hold is evicted before the POST', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      const onBeforeRegister = jest.fn();
      mockGetAccount.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return { serialize: () => new Uint8Array([1]) };
      });

      await expect(service.reRegisterCurrentStateOnGuardian(onBeforeRegister)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(onBeforeRegister).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('re-derives the guardian allowlist from the fresh on-chain account before registering (#619 gap 3)', async () => {
      // The multisig was loaded from a possibly-stale guardian blob, so its
      // cached signerCommitments still hold the PRE-rotation [old-hot, cold].
      const multisig = makeMultisig({ signerCommitments: ['0xoldhot', '0xcold'] });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      const freshAccount = { serialize: () => new Uint8Array([1, 2, 3]) };
      mockGetAccount.mockResolvedValue(freshAccount);
      // The freshly-synced on-chain account resolves to the POST-rotation set.
      mockAccountInspectorFromAccount.mockReturnValue(ecdsaRead(['0xnewhot', '0xcold']));

      await service.reRegisterCurrentStateOnGuardian();

      // The allowlist is refreshed from the fresh account (byte-identical to the
      // vendored client.load derivation) AND is in place BEFORE registering, so
      // the guardian gets [new-hot, cold], not the stale [old-hot, cold] that
      // would re-trigger the permanent-401.
      expect(mockAccountInspectorFromAccount).toHaveBeenCalledWith(freshAccount);
      expect((multisig as unknown as { signerCommitments: string[] }).signerCommitments).toEqual([
        '0xnewhot',
        '0xcold'
      ]);
      expect(guardianConfig.configure).toHaveBeenCalledWith(
        expect.objectContaining({ auth: { MidenEcdsa: { cosigner_commitments: ['0xnewhot', '0xcold'] } } })
      );
    });

    // #788 follow-up: this method is reachable from the BACKGROUND runSync
    // stage-2 last resort, i.e. exactly the unattended loop whose failure mode is
    // a client parked on a node that never answers - the population the watchdog
    // eviction exists for. Pre-registration throughout, so stopping is safe.
    it('stops before the account read when the hold is evicted during the sync (#788)', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockSyncState.mockImplementationOnce(async () => {
        currentWasmHold = null;
      });
      const onPushStart = jest.fn();

      await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(onPushStart).not.toHaveBeenCalled();
      expect(mockGetAccount).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('stops before the allowlist derive when the hold is evicted during the account read (#788)', async () => {
      const multisig = makeMultisig({ signerCommitments: ['0xhot', '0xcold'] });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      const serialize = jest.fn(() => new Uint8Array([1]));
      mockGetAccount.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return { serialize };
      });
      const onPushStart = jest.fn();

      await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(onPushStart).not.toHaveBeenCalled();
      // Both post-read touches are borrows: the inspector walks account storage
      // and serialize() reads through the same RefCell.
      expect(mockAccountInspectorFromAccount).not.toHaveBeenCalled();
      expect(serialize).not.toHaveBeenCalled();
      // The cached allowlist survives an abandoned read untouched.
      expect((multisig as unknown as { signerCommitments: string[] }).signerCommitments).toEqual(['0xhot', '0xcold']);
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    // AccountInspector skips what it cannot read, so a truncated storage read comes back short or empty. The cached set
    // is no fallback: the server refuses a set that is not the chain's, so the push would only spend an attempt.
    it.each([
      ['an empty read', { numSigners: 2, signerCommitments: [], signers: [], guardianScheme: 'ecdsa' }],
      ['a short read', { ...ECDSA_READ, signerCommitments: ['0xhot'] }]
    ])('refuses %s before any /configure, keeping the cached allowlist', async (_label, read) => {
      const multisig = makeMultisig({ signerCommitments: ['0xhot', '0xcold'] });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      mockGetAccount.mockResolvedValue({ serialize: () => new Uint8Array([1]) });
      mockAccountInspectorFromAccount.mockReturnValue(read);
      const onPushStart = jest.fn();

      await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toThrow('Refusing to register');

      expect(onPushStart).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
      expect((multisig as unknown as { signerCommitments: string[] }).signerCommitments).toEqual(['0xhot', '0xcold']);
    });

    it('refuses a local copy that is not the on-chain state, writing nothing (#1233)', async () => {
      const mismatch = new Error('Local account commitment does not match on-chain commitment for account acc-id');
      const multisig = makeMultisig({
        verifyStateCommitment: jest.fn(async () => {
          throw mismatch;
        })
      });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');

      const error = await service.reRegisterCurrentStateOnGuardian().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(GuardianReRegisterRefusedError);
      expect(error).toHaveProperty('cause', mismatch);
      expect(mockGetAccount).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('does not push when the chain commitment cannot be read (#1233)', async () => {
      const multisig = makeMultisig({
        verifyStateCommitment: jest.fn(async () => {
          throw new Error('On-chain account details not found for account acc-id');
        })
      });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');

      await expect(service.reRegisterCurrentStateOnGuardian()).rejects.toBeInstanceOf(GuardianReRegisterRefusedError);
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('stops before the account read when the hold is evicted during the chain check (#1233)', async () => {
      const multisig = makeMultisig({
        verifyStateCommitment: jest.fn(async () => {
          currentWasmHold = null;
          return { accountId: 'acc-id', localCommitment: '0xc0', onChainCommitment: '0xc0' };
        })
      });
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://x');
      const onPushStart = jest.fn();

      await expect(service.reRegisterCurrentStateOnGuardian(onPushStart)).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(onPushStart).not.toHaveBeenCalled();
      expect(mockGetAccount).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });
  });

  describe('importAccountFromGuardian', () => {
    const signWordFn = jest.fn(async () => 'sig');

    beforeEach(() => {
      guardianConfig.setSigner.mockReset();
      guardianConfig.getState.mockReset();
    });

    it('fetches state, base64-decodes into Account, and adopts it through the staleness guard', async () => {
      const webClient = {
        accounts: { insert: jest.fn(async () => {}) }
      };
      const stateBase64 = Buffer.from('hello').toString('base64');
      guardianConfig.getState.mockResolvedValueOnce({ stateJson: { data: stateBase64 } });
      const fakeAccount = { id: () => ({ toString: () => 'acc-id' }) };
      mockAccountDeserialize.mockReturnValueOnce(fakeAccount);

      await MultisigService.importAccountFromGuardian('pub', 'commit', signWordFn, 'acc-id', webClient as never);

      expect(guardianConfig.setSigner).toHaveBeenCalled();
      expect(mockAccountDeserialize).toHaveBeenCalled();
      // Routed through the guard, never straight to accounts.insert - an
      // unguarded overwrite here is what let a stale snapshot win.
      expect(mockInsertGuardianAccountMonotonically).toHaveBeenCalledWith(webClient, fakeAccount);
      expect(webClient.accounts.insert).not.toHaveBeenCalled();
    });

    it('rejects (and does not insert) when the guardian returns a mismatched account id', async () => {
      const webClient = { accounts: { insert: jest.fn(async () => {}) } };
      const stateBase64 = Buffer.from('evil').toString('base64');
      guardianConfig.getState.mockResolvedValueOnce({ stateJson: { data: stateBase64 } });
      mockAccountDeserialize.mockReturnValueOnce({ id: () => ({ toString: () => 'attacker-acc' }) });

      await expect(
        MultisigService.importAccountFromGuardian('pub', 'commit', signWordFn, 'acc-id', webClient as never)
      ).rejects.toThrow('Guardian returned account attacker-acc but acc-id was requested');
      expect(webClient.accounts.insert).not.toHaveBeenCalled();
    });

    it('re-throws when the guardian state fetch fails', async () => {
      const webClient = { accounts: { insert: jest.fn() } };
      guardianConfig.getState.mockRejectedValueOnce(new Error('404'));

      await expect(
        MultisigService.importAccountFromGuardian('pub', 'commit', signWordFn, 'acc-id', webClient as never)
      ).rejects.toThrow('404');
      expect(webClient.accounts.insert).not.toHaveBeenCalled();
    });

    it('adopts the guardian account without consulting storage', async () => {
      // importAccountFromGuardian binds to the effective network default. (No
      // production callers today; a future non-default import must thread a
      // per-account endpoint rather than read a stored one.)
      const webClient = { accounts: { insert: jest.fn(async () => {}) } };
      const stateBase64 = Buffer.from('hi').toString('base64');
      guardianConfig.getState.mockResolvedValueOnce({ stateJson: { data: stateBase64 } });
      mockAccountDeserialize.mockReturnValueOnce({ id: () => ({ toString: () => 'acc-id' }) });

      await MultisigService.importAccountFromGuardian('pub', 'commit', signWordFn, 'acc-id', webClient as never);

      // Reached the adoption step, i.e. the import ran to completion.
      expect(mockInsertGuardianAccountMonotonically).toHaveBeenCalled();
      expect(mockFetchFromStorage).not.toHaveBeenCalled();
    });
  });

  describe('init', () => {
    it('loads the Multisig for an existing account and binds the passed endpoint', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const loaded = makeMultisig();
      multisigClientConfig.load.mockResolvedValueOnce(loaded);

      const svc = await MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian');

      expect(svc).toBeInstanceOf(MultisigService);
      expect(svc.multisig).toBe(loaded);
      // Endpoint is supplied by the caller (per-account), not read from storage.
      expect(svc.guardianEndpoint).toBe('https://acct.guardian');
    });

    it('stops before load() when the hold was evicted during the client build (#777)', async () => {
      // Reachable from the unattended guardian sync loop, whose failure mode is exactly a
      // client that parks on a node that never answers. Past the eviction the mutex is
      // somebody else's, and `load()` is a WASM call on the client it now owns.
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      multisigClientConfig.load.mockClear();
      evictDuringClientBuild = true;

      const initializing = withProposalStep('service_load', () =>
        MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian')
      );
      await expect(initializing).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
      expect(multisigClientConfig.load).not.toHaveBeenCalled();
      const diagnostics = await initializing.catch(snapshotCrashDiagnostics);
      expect(diagnostics).toMatchObject({ proposalStep: 'service_load' });
      expect(diagnostics).not.toHaveProperty('proposalServiceLoadPhase');

      // Falsifier: with the hold intact the same init loads as before.
      evictDuringClientBuild = false;
      await MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian');
      expect(multisigClientConfig.load).toHaveBeenCalledTimes(1);
    });

    it('records client_acquire when acquiring the service client rejects', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const error = new Error('client acquisition failed');
      duringClientBuild = () => {
        throw error;
      };

      await expect(
        withProposalStep('service_load', () =>
          MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian')
        )
      ).rejects.toBe(error);
      expect(multisigClientConfig.load).not.toHaveBeenCalled();
      expect(snapshotCrashDiagnostics(error)).toMatchObject({
        proposalStep: 'service_load',
        proposalServiceLoadPhase: 'client_acquire'
      });
    });

    it('records sdk_load when MultisigClient.load rejects', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const error = new Error('load failed');
      multisigClientConfig.load.mockRejectedValueOnce(error);

      await expect(
        withProposalStep('service_load', () =>
          MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian')
        )
      ).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).toMatchObject({
        proposalStep: 'service_load',
        proposalServiceLoadPhase: 'sdk_load'
      });
    });

    it('records sdk_load while a parked service_account_read is still pending', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      let finishAccountRead: () => void = () => {};
      const pendingAccountRead = new Promise<void>(resolve => {
        finishAccountRead = resolve;
      });
      const accountRead = withProposalStep('service_account_read', () => pendingAccountRead);
      const error = new Error('load failed');

      try {
        multisigClientConfig.load.mockRejectedValueOnce(error);
        await expect(
          withProposalStep('service_load', () =>
            MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian')
          )
        ).rejects.toBe(error);
        expect(snapshotCrashDiagnostics(error)).toMatchObject({
          proposalStep: 'service_load',
          proposalServiceLoadPhase: 'sdk_load'
        });
      } finally {
        finishAccountRead();
        await accountRead;
      }
    });

    it('leaves an account handle failure without a service load phase', async () => {
      const error = new Error('account handle failed');
      const account = {
        id: () => {
          throw error;
        }
      } as never;

      await expect(
        withProposalStep('service_load', () =>
          MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian')
        )
      ).rejects.toBe(error);
      expect(multisigClientConfig.load).not.toHaveBeenCalled();
      const diagnostics = snapshotCrashDiagnostics(error);
      expect(diagnostics.proposalStep).toBe('service_load');
      expect(diagnostics).not.toHaveProperty('proposalServiceLoadPhase');
    });

    it('preserves an SDK rejection when the diagnostic observer throws', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const error = new Error('load failed');
      multisigClientConfig.load.mockRejectedValueOnce(error);
      const observe = jest.fn(() => {
        throw new Error('observation failed');
      });

      await expect(
        MultisigService.init(
          account,
          'pub',
          'commit',
          async () => 'sig',
          'https://acct.guardian',
          undefined,
          undefined,
          observe
        )
      ).rejects.toBe(error);
      expect(observe).toHaveBeenCalledWith(error, 'sdk_load');
    });

    it('clears the phase when a later unobserved attempt rejects with the same error', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const error = new Error('reused failure');
      const init = () => MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian');
      const reject = async () => {
        throw error;
      };

      multisigClientConfig.load.mockRejectedValueOnce(error);
      await expect(withProposalStep('service_load', init)).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).toHaveProperty('proposalServiceLoadPhase', 'sdk_load');

      const wrapper = new Error('unobserved wrapper', { cause: error });
      expect(snapshotCrashDiagnostics(wrapper)).not.toHaveProperty('proposalServiceLoadPhase');
      await expect(withProposalStep('service_load', reject)).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('proposalServiceLoadPhase');

      multisigClientConfig.load.mockRejectedValueOnce(error);
      await expect(withProposalStep('service_load', init)).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).toHaveProperty('proposalServiceLoadPhase', 'sdk_load');
      await expect(withProposalStep('chain_sync', reject)).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('proposalServiceLoadPhase');
    });

    it('leaves the phase unset when the hold callback throws the same error as the SDK load', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const error = new Error('shared failure');
      multisigClientConfig.load.mockRejectedValueOnce(error);
      const onHeld = () => {
        throw error;
      };

      await expect(
        withProposalStep('service_load', () =>
          MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian', undefined, onHeld)
        )
      ).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('proposalServiceLoadPhase');
    });

    it.each([
      ['before', 'before'],
      ['before', 'after'],
      ['after', 'before'],
      ['after', 'after']
    ])('omits an overlapping phase when the SDK load starts %s setup and rejects %s it', async (start, finish) => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const error = new Error('overlapping failure');
      let rejectSetup: (reason: Error) => void = () => {};
      const setup = new Promise<never>((_resolve, reject) => {
        rejectSetup = reject;
      });
      let rejectSdk: (reason: Error) => void = () => {};
      let sdkStarted: () => void = () => {};
      const started = new Promise<void>(resolve => {
        sdkStarted = resolve;
      });
      multisigClientConfig.load.mockImplementationOnce(() => {
        sdkStarted();
        return new Promise<never>((_resolve, reject) => {
          rejectSdk = reject;
        });
      });

      const startSdk = () =>
        withProposalStep('service_load', () =>
          MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian')
        );
      const sdkStartedFirst = start === 'before' ? startSdk() : undefined;
      const pendingSetup = withProposalStep('service_load', () => setup);
      const pendingSdk = sdkStartedFirst ?? startSdk();
      await started;
      const operations = [
        { wait: pendingSdk, reject: rejectSdk },
        { wait: pendingSetup, reject: rejectSetup }
      ];
      if (finish === 'after') operations.reverse();
      for (const operation of operations) {
        operation.reject(error);
        await expect(operation.wait).rejects.toBe(error);
        expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('proposalServiceLoadPhase');
      }
    });

    it('holds its lock on the options a caller passes, and on the default hold otherwise', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const options = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-adopt-init' };
      wasmLockOptionsSeen.length = 0;

      await MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian', options);
      await MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian');

      expect(wasmLockOptionsSeen).toEqual([options, undefined]);
    });

    it('reports how long it held its lock, from acquisition, even when load fails', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      let now = 0;
      const perfSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
      beforeWasmHold = () => {
        now += 4_000;
      };
      multisigClientConfig.load.mockImplementationOnce(async () => {
        now += 7_000;
        throw new Error('load failed');
      });
      const onHeld = jest.fn();

      try {
        await expect(
          MultisigService.init(account, 'pub', 'commit', async () => 'sig', 'https://acct.guardian', undefined, onHeld)
        ).rejects.toThrow('load failed');
      } finally {
        beforeWasmHold = undefined;
        perfSpy.mockRestore();
      }

      expect(onHeld).toHaveBeenCalledWith(7_000);
    });
  });

  describe('guardian switch', () => {
    // finalizeGuardianSwitch signs the new Guardian's `/configure` with the service's request signer.
    const REQUEST_SIGNER = new WalletSigner('0x02aa', '0xc0de', async () => '0xsig');
    // A real `GET /pubkey` commitment is a 32-byte word, and the switch path now
    // refuses anything else before it reaches the transaction script.
    const NEW_GUARDIAN_COMMITMENT = `0x${'ab'.repeat(32)}`;
    // The commitment of the post-switch state the finalize serializes.
    const POST_SWITCH_COMMITMENT = `0x${'5c'.repeat(32)}`;
    const postSwitchAccount = () => ({
      serialize: () => new Uint8Array([1]),
      to_commitment: () => ({ toHex: () => POST_SWITCH_COMMITMENT })
    });

    beforeEach(() => {
      resetMockProbes();
      mockAccountInspectorFromAccount.mockReturnValue(ECDSA_READ);
    });

    it('createSwitchGuardianProposal builds the proposal from the new guardian commitment and keeps its origin', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      const { newEndpoint } = await service.createSwitchGuardianProposal('https://new');

      expect(newEndpoint).toBe('https://new');
      expect(multisig.createSwitchGuardianProposal).toHaveBeenCalledWith('https://new', NEW_GUARDIAN_COMMITMENT);
      // `createSwitchGuardianProposal` already creates the proposal - it must NOT
      // be re-created via the generic `createProposal` (that would duplicate it).
      expect(multisig.createProposal).not.toHaveBeenCalled();
      // On mobile the new endpoint stays routed through native HTTP once its key checks out.
      expect(mockProbeVerdicts).toEqual([['https://new', true]]);
    });

    it('syncs chain and adopts guardian state before creating a switch-guardian proposal', async () => {
      const order: string[] = [];
      mockSyncState.mockImplementationOnce(async () => {
        order.push('chainSync');
      });
      const multisig = makeMultisig({
        syncState: jest.fn(async () => {
          order.push('guardianAdopt');
          return { source: 'local' };
        }),
        createSwitchGuardianProposal: jest.fn(async () => {
          order.push('createProposal');
          return { id: 'switch-proposal', nonce: 7 };
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await service.createSwitchGuardianProposal('https://new');

      expect(order).toEqual(['chainSync', 'guardianAdopt', 'createProposal']);
    });

    it('continues switch-guardian proposal creation when guardian adopt throws a canonicalization error', async () => {
      const multisig = makeMultisig({
        syncState: jest.fn(async () => {
          throw new Error('Refusing to overwrite local state: incoming commitment does not match on-chain commitment');
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      const result = await service.createSwitchGuardianProposal('https://new');

      expect(result.newEndpoint).toBe('https://new');
      expect(multisig.createSwitchGuardianProposal).toHaveBeenCalledWith('https://new', NEW_GUARDIAN_COMMITMENT);
    });

    it('preserves directSwitchTriggerFor on outgoing guardian sync failures during switch-guardian proposal creation', async () => {
      const refusal = Object.assign(new Error('Unauthorized'), { status: 401 });
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      const multisig = makeMultisig({
        syncState: jest.fn(async () => {
          expect(phase.syncing).toBe(false);
          throw refusal;
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toBe(refusal);
      expect(isNewGuardianAnswer(refusal)).toBe(false);
      expect(isProposalChainSyncError(refusal)).toBe(false);
      expect(directSwitchTriggerFor(refusal)).toBe('refused the request');
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('wraps node chain-sync failures in ProposalChainSyncError so direct switch does not trigger', async () => {
      const nodeError = new Error('failed to fetch');
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      mockSyncState.mockImplementationOnce(async () => {
        expect(phase.syncing).toBe(true);
        throw nodeError;
      });
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow(ProposalChainSyncError);
      expect(phase.syncing).toBe(false);
      expect(multisig.syncState).not.toHaveBeenCalled();
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('wraps getOnChainCommitment node RPC failures inside adoptGuardianStateOnce without masking guardian errors', async () => {
      const nodeError = new Error('failed to fetch');
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      let syncingDuringNodeRead: boolean | undefined;
      const multisig = makeMultisig({
        getOnChainCommitment: jest.fn(async () => {
          syncingDuringNodeRead = phase.syncing;
          throw nodeError;
        }),
        syncState: jest.fn(async function (this: { getOnChainCommitment: () => Promise<unknown> }) {
          expect(phase.syncing).toBe(false);
          return this.getOnChainCommitment();
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      const thrown = await service.createSwitchGuardianProposal('https://new', phase).catch(error => error);
      expect(thrown).toBeInstanceOf(ProposalChainSyncError);
      expect(isProposalChainSyncError(thrown)).toBe(true);
      expect((thrown as ProposalChainSyncError).cause).toBe(nodeError);
      expect(snapshotCrashDiagnostics(thrown)).toMatchObject({ proposalStep: 'chain_sync' });
      expect(syncingDuringNodeRead).toBe(true);
      expect(phase.syncing).toBe(false);
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();

      // Restores the original getOnChainCommitment method after adopt finishes.
      const getOnChainCommitment = (multisig as { getOnChainCommitment?: () => Promise<unknown> }).getOnChainCommitment;
      expect(getOnChainCommitment).toBeDefined();
      const afterError = await getOnChainCommitment!().catch(error => error);
      expect(afterError).toBe(nodeError);

      // An outgoing guardian rejection during syncState still bypasses ProposalChainSyncError.
      const refusal = Object.assign(new Error('Bad Gateway'), { status: 502 });
      multisig.syncState.mockRejectedValueOnce(refusal);
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toBe(refusal);
      expect(directSwitchTriggerFor(refusal)).toBe('unreachable');
    });

    it('wraps syncChain node RPC failures inside adoptGuardianStateOnce and restores the method', async () => {
      const nodeError = new Error('syncChain timed out');
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      let syncingDuringSyncChain: boolean | undefined;
      const multisig = makeMultisig({
        syncChain: jest.fn(async () => {
          syncingDuringSyncChain = phase.syncing;
          throw nodeError;
        }),
        syncState: jest.fn(async function (this: { syncChain: () => Promise<unknown> }) {
          expect(phase.syncing).toBe(false);
          return this.syncChain();
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      const thrown = await service.createSwitchGuardianProposal('https://new', phase).catch(error => error);
      expect(thrown).toBeInstanceOf(ProposalChainSyncError);
      expect(isProposalChainSyncError(thrown)).toBe(true);
      expect((thrown as ProposalChainSyncError).cause).toBe(nodeError);
      expect(snapshotCrashDiagnostics(thrown)).toMatchObject({ proposalStep: 'chain_sync' });
      expect(syncingDuringSyncChain).toBe(true);
      expect(phase.syncing).toBe(false);
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();

      const syncChain = (multisig as { syncChain?: () => Promise<unknown> }).syncChain;
      expect(syncChain).toBeDefined();
      const afterError = await syncChain!().catch(error => error);
      expect(afterError).toBe(nodeError);
    });

    it('never stacks node wrappers or mutates an abandoned phase when adopt calls overlap after lock eviction', async () => {
      const phase1: ProposalSyncPhase = { syncing: false, abandoned: false };
      const phase2: ProposalSyncPhase = { syncing: false, abandoned: false };
      let resolveFirst = () => {};
      let firstEntered = () => {};
      let releaseFirstPostResume = () => {};
      const firstStarted = new Promise<void>(resolve => {
        firstEntered = resolve;
      });
      const firstBlocked = new Promise<void>(resolve => {
        resolveFirst = resolve;
      });
      const firstPostResumeBlocked = new Promise<void>(resolve => {
        releaseFirstPostResume = resolve;
      });
      let firstSecondReadEntered = () => {};
      const firstSecondReadStarted = new Promise<void>(resolve => {
        firstSecondReadEntered = resolve;
      });
      let releaseSecond = () => {};
      let secondEntered = () => {};
      const secondStarted = new Promise<void>(resolve => {
        secondEntered = resolve;
      });
      const secondBlocked = new Promise<void>(resolve => {
        releaseSecond = resolve;
      });
      const secondError = new Error('second node failure');
      let commitmentCalls = 0;
      const originalGetOnChainCommitment = jest.fn(async () => {
        commitmentCalls += 1;
        if (commitmentCalls === 1) {
          firstEntered();
          await firstBlocked;
          return '0x11';
        }
        if (commitmentCalls === 2) {
          secondEntered();
          await secondBlocked;
          throw secondError;
        }
        firstSecondReadEntered();
        await firstPostResumeBlocked;
        return '0x22';
      });
      let syncChainCalls = 0;
      const originalSyncChain = jest.fn(async () => {
        syncChainCalls += 1;
      });
      let syncStateCalls = 0;
      const multisig = makeMultisig({
        getOnChainCommitment: originalGetOnChainCommitment,
        syncChain: originalSyncChain,
        syncState: jest.fn(async function (this: {
          getOnChainCommitment: () => Promise<unknown>;
          syncChain: () => Promise<unknown>;
        }) {
          syncStateCalls += 1;
          const isFirst = syncStateCalls === 1;
          await this.getOnChainCommitment();
          if (isFirst) {
            await this.getOnChainCommitment();
            await this.syncChain();
          }
          return { source: 'local' as const };
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');

      // Start first guarded adopt and hold until it is inside getOnChainCommitment.
      const first = service.adoptGuardianStateOnce(undefined, phase1);
      await firstStarted;
      expect(phase1.syncing).toBe(true);
      expect(phase1.chainSyncTimeoutOwner).toBe('adopt_commitment_read');
      expect((multisig as { getOnChainCommitment?: unknown }).getOnChainCommitment).toBe(originalGetOnChainCommitment);
      expect((multisig as { syncChain?: unknown }).syncChain).toBe(originalSyncChain);
      phase1.abandoned = true;

      // Simulate watchdog eviction releasing the mutex while first is still awaiting getOnChainCommitment.
      wasmLockTail = Promise.resolve();
      const second = service.adoptGuardianStateOnce(undefined, phase2);
      await secondStarted;
      expect(phase2.syncing).toBe(true);
      expect(phase2.chainSyncTimeoutOwner).toBe('adopt_commitment_read');
      expect(phase1.syncing).toBe(true);
      expect(phase1.chainSyncTimeoutOwner).toBe('adopt_commitment_read');

      // First resumes while second still holds the lock and runs a second node read + syncChain:
      // must not hijack or clear second's phase/owner.
      resolveFirst();
      await firstSecondReadStarted;
      expect(phase2.syncing).toBe(true);
      expect(phase2.chainSyncTimeoutOwner).toBe('adopt_commitment_read');
      releaseFirstPostResume();
      await first;
      expect(syncChainCalls).toBe(1);
      expect(phase2.syncing).toBe(true);
      expect(phase2.chainSyncTimeoutOwner).toBe('adopt_commitment_read');
      expect(phase1.syncing).toBe(true);
      expect(phase1.chainSyncTimeoutOwner).toBe('adopt_commitment_read');

      // Second fails once: must wrap secondError once (never double-wrap) and leave original methods untouched.
      releaseSecond();
      const thrown2 = await second.catch(error => error);
      expect(thrown2).toBeInstanceOf(ProposalChainSyncError);
      expect((thrown2 as ProposalChainSyncError).cause).toBe(secondError);
      expect(phase1.syncing).toBe(true);
      expect(phase1.chainSyncTimeoutOwner).toBe('adopt_commitment_read');
      expect(phase2.syncing).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(phase2, 'chainSyncTimeoutOwner')).toBe(false);
      expect((multisig as { getOnChainCommitment?: unknown }).getOnChainCommitment).toBe(originalGetOnChainCommitment);
      expect((multisig as { syncChain?: unknown }).syncChain).toBe(originalSyncChain);
    });

    it('does not mask a new guardian key-fetch rejection with an outgoing guardian sync failure', async () => {
      const newGuardianRefusal = Object.assign(new Error('Forbidden'), { status: 403 });
      const outgoingError = Object.assign(new Error('Bad Gateway'), { status: 502 });
      const multisig = makeMultisig({
        syncState: jest.fn(async () => {
          throw outgoingError;
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockRejectedValueOnce(newGuardianRefusal);

      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toBe(newGuardianRefusal);
      expect(isNewGuardianAnswer(newGuardianRefusal)).toBe(true);
      expect(directSwitchTriggerFor(newGuardianRefusal)).toBeUndefined();
      expect(multisig.syncState).not.toHaveBeenCalled();
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('stops before adopting guardian state when the switch-guardian sync phase is abandoned mid-sync', async () => {
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      mockSyncState.mockImplementationOnce(async () => {
        phase.abandoned = true;
      });
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow(/abandoned/i);
      expect(multisig.syncState).not.toHaveBeenCalled();
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('keeps phase.syncing false while queued for the WASM lock and skips sync and adopt if abandoned in queue', async () => {
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      let releaseHolder = () => {};
      const lockHeld = new Promise<void>(resolve => {
        releaseHolder = resolve;
      });
      const holder = withWasmClientLock(() => lockHeld);
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      const pending = service.createSwitchGuardianProposal('https://new', phase);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(phase.syncing).toBe(false);
      phase.abandoned = true;
      releaseHolder();

      await holder;
      await expect(pending).rejects.toThrow(/abandoned/i);
      expect(mockSyncState).not.toHaveBeenCalled();
      expect(multisig.syncState).not.toHaveBeenCalled();
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('skips signalGuardianStateAdopted and proposal creation when abandoned during guardian adopt', async () => {
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      let commitment = `0x${'11'.repeat(32)}`;
      const multisig = makeMultisig({
        account: { to_commitment: () => ({ toHex: () => commitment }) },
        syncState: jest.fn(async () => {
          commitment = `0x${'22'.repeat(32)}`;
          phase.abandoned = true;
          return { source: 'guardian' };
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
      jest.mocked(signalGuardianStateAdopted).mockClear();

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow(/abandoned/i);
      expect(signalGuardianStateAdopted).not.toHaveBeenCalled();
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('returns the SDK export captured under the switch creation hold', async () => {
      const proposal = { id: 'switch-proposal', nonce: 7 };
      const exportBytes = '{"commitment":"switch-proposal"}';
      let creationHold: object | null = null;
      let exportHold: object | null = null;
      const exportProposalToJson = jest.fn(() => {
        exportHold = currentWasmHold;
        return exportBytes;
      });
      const multisig = makeMultisig({
        createSwitchGuardianProposal: jest.fn(async () => {
          creationHold = currentWasmHold;
          return proposal;
        }),
        exportProposalToJson
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      const result = await service.createSwitchGuardianProposal('https://new');

      expect(exportProposalToJson).toHaveBeenCalledWith(proposal.id);
      expect(creationHold).not.toBeNull();
      expect(exportHold).toBe(creationHold);
      expect(result).toMatchObject({ proposal, exportedProposal: exportBytes });
    });

    it('names a rejected switch-guardian proposal creation but not the new guardian key fetch', async () => {
      const error = new Error('proposal refused');
      const multisig = makeMultisig({ createSwitchGuardianProposal: jest.fn(async () => Promise.reject(error)) });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).toEqual({
        proposalStep: 'proposal_create',
        securityChange: 'switch-guardian'
      });

      const fetchError = new Error('unreachable');
      guardianConfig.getPubkey.mockRejectedValueOnce(fetchError);
      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toBe(fetchError);
      expect(snapshotCrashDiagnostics(fetchError)).toEqual({});
    });

    it('marks the new guardian key fetch rejection as the new guardian answer, without wrapping it', async () => {
      const fetchRefusal = Object.assign(new Error('Forbidden'), { status: 403 });
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockRejectedValueOnce(fetchRefusal);
      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toBe(fetchRefusal);
      expect(isNewGuardianAnswer(fetchRefusal)).toBe(true);

      // The outgoing guardian's own 403 from the proposal push is never marked.
      const pushRefusal = Object.assign(new Error('Forbidden'), { status: 403 });
      const pushMultisig = makeMultisig({
        createSwitchGuardianProposal: jest.fn(async () => Promise.reject(pushRefusal))
      });
      const pushService = new MultisigService(pushMultisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
      await expect(pushService.createSwitchGuardianProposal('https://new')).rejects.toBe(pushRefusal);
      expect(isNewGuardianAnswer(pushRefusal)).toBe(false);
    });

    it('createSwitchGuardianProposal re-throws when the new guardian fetch fails and releases its origin', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockRejectedValueOnce(new Error('unreachable'));

      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toThrow('unreachable');
      expect(mockProbeVerdicts).toEqual([['https://new', false]]);
    });

    // The SDK interpolates this value into MASM source after a `normalizeHexWord`
    // that only lowercases and left-pads to 64, so an over-long response passes
    // through with whatever followed it - including newlines. The coordinated path
    // has the same sink as the direct one and gets the same guard.
    it('createSwitchGuardianProposal refuses a malformed commitment and releases the new origin', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({
        commitment: `${'0'.repeat(64)}\ncall.0x${'1'.repeat(64)}`,
        pubkey: 'new-pubkey'
      });

      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toThrow('malformed key commitment');
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
      expect(mockProbeVerdicts).toEqual([['https://new', false]]);
    });

    // The probe settles only when its check does, so a new guardian that never answers would hold
    // its origin routed for the session unless the check carries its own deadline.
    it('createSwitchGuardianProposal gives up on a new guardian whose pubkey never answers and releases its origin', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockImplementationOnce(() => new Promise(() => {}));

      jest.useFakeTimers();
      try {
        let outcome: string | undefined;
        void service.createSwitchGuardianProposal('https://new').then(
          () => {
            outcome = 'resolved';
          },
          (err: Error) => {
            outcome = err.message;
          }
        );
        // The check runs before the commit, so the post-commit deadline must not end it.
        await jest.advanceTimersByTimeAsync(POST_COMMIT_GUARDIAN_TIMEOUT_MS + 1);
        expect(outcome).toBeUndefined();
        await jest.advanceTimersByTimeAsync(NEW_GUARDIAN_PUBKEY_TIMEOUT_MS - POST_COMMIT_GUARDIAN_TIMEOUT_MS);
        expect(outcome).toMatch(/pubkey fetch timed out/);
      } finally {
        jest.useRealTimers();
      }
      expect(multisig.createSwitchGuardianProposal).not.toHaveBeenCalled();
      expect(mockProbeVerdicts).toEqual([['https://new', false]]);
    });

    it('createSwitchGuardianProposal takes the answer a freeze held back, so it never rotates a live guardian away (#2060)', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      let answer: (value: { commitment: string }) => void = () => undefined;
      guardianConfig.getPubkey.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            answer = resolve;
          })
      );

      jest.useFakeTimers();
      const doc = installHiddenDocument();
      initBackgroundTimeTracking();
      try {
        let failure: unknown;
        void service.createSwitchGuardianProposal('https://new').catch((err: unknown) => {
          failure = err;
        });
        await jest.advanceTimersByTimeAsync(0);
        doc.setHidden(true);
        doc.freezeFor(NEW_GUARDIAN_PUBKEY_TIMEOUT_MS + 1);
        doc.setHidden(false);
        await jest.advanceTimersByTimeAsync(0);
        answer({ commitment: NEW_GUARDIAN_COMMITMENT });
        await jest.advanceTimersByTimeAsync(0);

        expect(failure).toBeUndefined();
        expect(multisig.createSwitchGuardianProposal).toHaveBeenCalledWith('https://new', NEW_GUARDIAN_COMMITMENT);
      } finally {
        __resetBackgroundTimeForTest();
        doc.restore();
        jest.useRealTimers();
      }
    });

    // A service that has signed a switch proposal, ready to finalize it; the history read answers with `delta`.
    const setUpSignedSwitch = async () => {
      const multisig = makeMultisig({
        signProposal: jest.fn(async () => ({ metadata: { proposalType: 'switch_guardian' } }))
      });
      multisigClientConfig.load.mockResolvedValueOnce(multisig);
      mockAccountDeserialize.mockReturnValueOnce({ id: () => ({ toString: () => 'acc-id' }) });
      const account = Account.deserialize(new Uint8Array());
      const service = await MultisigService.init(account, 'key', 'commitment', jest.fn(), 'https://old');
      const delta = {
        accountId: 'acc-id',
        nonce: 5,
        prevCommitment: 'previous',
        deltaPayload: { txSummary: { data: 'summary' }, signatures: [] }
      };
      guardianConfig.getDeltaProposal.mockResolvedValueOnce(delta);
      await service.signAndCreateTransactionRequest('proposal-id');
      return { multisig, service, delta };
    };
    const queueFinalize = () => {
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT });
    };
    const flushPush = () => new Promise(resolve => setTimeout(resolve, 0));

    it.each([false, true])(
      'records switch history on the old operator without holding up registration (old source fails: %s)',
      async fails => {
        const { service, delta } = await setUpSignedSwitch();
        guardianConfig.pushDelta.mockImplementationOnce(async () => {
          if (fails) throw new Error('Old Guardian is unavailable');
        });
        queueFinalize();

        expect(guardianConfig.pushDelta).not.toHaveBeenCalled();
        await service.finalizeGuardianSwitch('https://new');
        await flushPush();

        expect(guardianConfig.getDeltaProposal).toHaveBeenCalledWith('acc-id', 'proposal-id');
        expect(guardianConfig.pushDelta).toHaveBeenCalledWith({ ...delta, deltaPayload: { data: 'summary' } });
        expect(guardianConfig.configure).toHaveBeenCalledWith(registeredState('base64-bytes'));
        const constructed = jest.mocked(GuardianHttpClient).mock;
        const pushedOn = constructed.results.findIndex(
          result => result.value === guardianConfig.pushDelta.mock.contexts[0]
        );
        expect(constructed.calls[pushedOn]?.[0]).toBe('https://old');
      }
    );

    it('registers on the new Guardian while the old operator never answers, and returns once the history read times out', async () => {
      const { service } = await setUpSignedSwitch();
      guardianConfig.getDeltaProposal.mockReset();
      guardianConfig.getDeltaProposal.mockImplementationOnce(() => new Promise(() => {}));
      queueFinalize();

      jest.useFakeTimers();
      try {
        let settled = false;
        void service.finalizeGuardianSwitch('https://new').then(() => {
          settled = true;
        });
        await jest.advanceTimersByTimeAsync(POST_COMMIT_GUARDIAN_TIMEOUT_MS - 1);
        expect(guardianConfig.configure).toHaveBeenCalledWith(registeredState('base64-bytes'));
        expect(settled).toBe(false);

        await jest.advanceTimersByTimeAsync(2);
        expect(settled).toBe(true);
      } finally {
        jest.useRealTimers();
        // A finalize left waiting on the push would leave its queued results to the next test.
        mockGetAccount.mockReset();
        guardianConfig.getPubkey.mockReset();
      }
    });

    it('returns only after the history push, so the push signs inside the switch', async () => {
      const { service, delta } = await setUpSignedSwitch();
      let answerHistory: (value: typeof delta) => void = () => {};
      guardianConfig.getDeltaProposal.mockReset();
      guardianConfig.getDeltaProposal.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            answerHistory = resolve;
          })
      );
      queueFinalize();

      let settled = false;
      const finalized = service.finalizeGuardianSwitch('https://new').then(() => {
        settled = true;
      });
      // A macrotask at a time: finalize would resolve a few microtasks after registration if it did not wait.
      while (!guardianConfig.configure.mock.calls.length) await flushPush();
      await flushPush();
      expect(settled).toBe(false);
      expect(guardianConfig.pushDelta).not.toHaveBeenCalled();

      answerHistory(delta);
      await finalized;
      expect(guardianConfig.pushDelta).toHaveBeenCalledWith({ ...delta, deltaPayload: { data: 'summary' } });
    });

    it("pushes a switch's history at most once, even after a failed push", async () => {
      const { service } = await setUpSignedSwitch();
      guardianConfig.pushDelta.mockRejectedValueOnce(new Error('Old Guardian is unavailable'));
      queueFinalize();
      queueFinalize();

      await service.finalizeGuardianSwitch('https://new');
      await flushPush();
      await service.finalizeGuardianSwitch('https://new');
      await flushPush();

      expect(guardianConfig.getDeltaProposal).toHaveBeenCalledTimes(1);
      expect(guardianConfig.configure).toHaveBeenCalledTimes(2);
    });

    // A 0.19 Guardian stores a state past nonce 0 only once the chain holds it.
    it('finalizeGuardianSwitch waits for the post-switch commitment before its first /configure', async () => {
      const { service } = await setUpSignedSwitch();
      queueFinalize();
      let landed: (onChain: boolean) => void = () => {};
      const lockHeldDuringWait: boolean[] = [];
      mockWaitForStateOnChain.mockImplementationOnce(async () => {
        lockHeldDuringWait.push(currentWasmHold !== null);
        return new Promise<boolean>(resolve => {
          landed = resolve;
        });
      });

      const finalized = service.finalizeGuardianSwitch('https://new');
      for (let turn = 0; turn < 50 && !mockWaitForStateOnChain.mock.calls.length; turn++) await flushPush();
      await flushPush();

      expect(mockWaitForStateOnChain).toHaveBeenCalledWith('acc-id', POST_SWITCH_COMMITMENT);
      expect(lockHeldDuringWait).toEqual([false]);
      expect(guardianConfig.configure).not.toHaveBeenCalled();

      landed(true);
      await finalized;
      expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
      expect(guardianConfig.configure).toHaveBeenCalledWith(registeredState('base64-bytes'));
    });

    // Review Focus 2 on the coordinated path: a 0.18 Guardian accepts the state as before.
    it('finalizeGuardianSwitch registers once when the chain wait runs out', async () => {
      const { service } = await setUpSignedSwitch();
      queueFinalize();
      mockWaitForStateOnChain.mockResolvedValueOnce(false);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await service.finalizeGuardianSwitch('https://new');

      expect(mockWaitForStateOnChain).toHaveBeenCalledTimes(1);
      expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('finalizeGuardianSwitch serializes post-switch state and re-registers with the new guardian', async () => {
      const multisig = makeMultisig();
      const signer = REQUEST_SIGNER;
      const service = new MultisigService(multisig as never, {} as never, 'https://old', signer);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await service.finalizeGuardianSwitch('https://new');

      expect(mockSyncState).toHaveBeenCalled();
      expect(multisig.setGuardianClient).toHaveBeenCalled();
      expect(multisig.guardianPublicKey).toBe(NEW_GUARDIAN_COMMITMENT);
      expect(service.guardianEndpoint).toBe('https://new');
      expect(guardianConfig.configure).toHaveBeenCalledWith(registeredState('base64-bytes'));
    });

    it('finalizeGuardianSwitch clears cached execution state and refreshes executionMode from new guardian', async () => {
      const oldMultisig = makeMultisig({
        executionMode: 'guardian_executable',
        createP2idProposal: jest.fn(async () => ({
          id: '0xold-prop',
          txSummary: '',
          metadata: { proposalType: 'p2id' }
        }))
      });
      const service = new MultisigService(
        oldMultisig as never,
        {} as never,
        'https://old-022',
        REQUEST_SIGNER,
        'guardian_executable'
      );
      const oldProposal = await service.createSendProposal('rec', 'fauc', 100n, 'Public' as never);
      expect(service.canExecuteViaGuardian(oldProposal)).toBe(true);

      // Switch 0.22 -> 0.20 (self_executed)
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
      guardianConfig.getStatus = jest.fn(async () => ({ version: '0.20.0' }));
      try {
        await service.finalizeGuardianSwitch('https://new-020');
        expect(service.executionMode).toBe('self_executed');
        expect((oldMultisig as { executionMode?: string }).executionMode).toBe('self_executed');
        expect(service.canExecuteViaGuardian(oldProposal)).toBe(false);

        // Switch 0.20 -> 0.22 (guardian_executable)
        mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
        guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
        guardianConfig.getStatus = jest.fn(async () => ({ version: '0.22.0', execution: { enabled: true } }));
        await service.finalizeGuardianSwitch('https://new-022');
        expect(service.executionMode).toBe('guardian_executable');
        expect((oldMultisig as { executionMode?: string }).executionMode).toBe('guardian_executable');
        expect(multisigClientConfig.load).not.toHaveBeenCalled();
      } finally {
        guardianConfig.getStatus = undefined;
      }
    });

    // `/configure` authenticates, so the client it posts on carries this service's signer itself.
    it('the new guardian client is signed before configure', async () => {
      const multisig = makeMultisig();
      const signer = REQUEST_SIGNER;
      const service = new MultisigService(multisig as never, {} as never, 'https://old', signer);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await service.finalizeGuardianSwitch('https://new');

      const constructed = jest.mocked(GuardianHttpClient).mock;
      const newAt = constructed.invocationCallOrder[constructed.calls.findIndex(call => call[0] === 'https://new')]!;
      const signedAt = guardianConfig.setSigner.mock.calls.findIndex(call => call[0] === signer);
      expect(signedAt).toBeGreaterThanOrEqual(0);
      expect(guardianConfig.setSigner.mock.invocationCallOrder[signedAt]).toBeGreaterThan(newAt);
      expect(guardianConfig.setSigner.mock.invocationCallOrder[signedAt]).toBeLessThan(
        guardianConfig.configure.mock.invocationCallOrder[0]!
      );
    });

    it('an abandoned self_executed proposal call does not overwrite executionMode after finalizeGuardianSwitch', async () => {
      const multisig = makeMultisig();
      (multisig as unknown as { executionMode: string }).executionMode = 'guardian_executable';
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      (service as unknown as { executionMode: string }).executionMode = 'guardian_executable';
      let releaseCreate!: () => void;
      const createGate = new Promise<void>(resolve => {
        releaseCreate = resolve;
      });
      const pending = (
        service as unknown as {
          withProposalExecutionMode: <T>(mode: string, op: () => Promise<T>) => Promise<T>;
        }
      ).withProposalExecutionMode('self_executed', async () => {
        await createGate;
      });
      expect((multisig as unknown as { executionMode: string }).executionMode).toBe('self_executed');
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });
      guardianConfig.getStatus = jest.fn(async () => ({ version: '0.20.0', execution: { enabled: false } }));
      try {
        await service.finalizeGuardianSwitch('https://new');
        expect((multisig as unknown as { executionMode: string }).executionMode).toBe('self_executed');
        releaseCreate();
        await pending;
        expect((multisig as unknown as { executionMode: string }).executionMode).toBe('self_executed');
      } finally {
        guardianConfig.getStatus = undefined;
      }
    });

    it('finalizeGuardianSwitch refuses before any /configure without a request signer', async () => {
      const service = new MultisigService(makeMultisig() as never, {} as never, 'https://old');
      jest.spyOn(console, 'error').mockImplementation(() => {});

      await expect(service.finalizeGuardianSwitch('https://new')).rejects.toThrow(/request signer/);

      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('finalizeGuardianSwitch registers the cosigners read in its own hold on the new guardian', async () => {
      const multisig = makeMultisig({ signerCommitments: ['0xstale', '0xcold'] });
      const oldClient = serviceClient();
      const service = new MultisigService(multisig as never, oldClient as never, 'https://old', REQUEST_SIGNER);
      const account = postSwitchAccount();
      mockGetAccount.mockResolvedValueOnce(account);
      const readInHold: boolean[] = [];
      mockAccountInspectorFromAccount.mockImplementation(() => {
        readInHold.push(currentWasmHold !== null);
        return ECDSA_READ;
      });
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await service.finalizeGuardianSwitch('https://new');

      expect(mockAccountInspectorFromAccount).toHaveBeenCalledWith(account);
      expect(readInHold).toEqual([true]);
      expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
      expect(guardianConfig.configure).toHaveBeenCalledWith({
        accountId: 'acc-id',
        auth: { MidenEcdsa: { cosigner_commitments: ['0xhot', '0xcold'] } },
        initialState: { data: 'base64-bytes', accountId: 'acc-id' }
      });
      const constructed = jest.mocked(GuardianHttpClient).mock;
      const postedOn = constructed.results.findIndex(
        result => result.value === guardianConfig.configure.mock.contexts[0]
      );
      expect(constructed.calls[postedOn]?.[0]).toBe('https://new');
      expect(guardianConfig.configure.mock.contexts[0]).not.toBe(oldClient.guardianClient);
      expect(multisig.registerOnGuardian).not.toHaveBeenCalled();
    });

    it.each([
      ['a truncated read', { ...ECDSA_READ, signerCommitments: ['0xhot'] }],
      ['a Falcon Guardian scheme', { ...ECDSA_READ, guardianScheme: 'falcon' }],
      ['an unread guardian scheme', { ...ECDSA_READ, guardianScheme: null }]
    ])('finalizeGuardianSwitch refuses %s before any /configure', async (_label, read) => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, serviceClient() as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      mockAccountInspectorFromAccount.mockReturnValue(read);

      await expect(service.finalizeGuardianSwitch('https://new')).rejects.toThrow('Refusing to register');
      expect(guardianConfig.getPubkey).not.toHaveBeenCalled();
      expect(multisig.setGuardianClient).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    // The post-commit sibling of the proposal-path guard above, and it needed its
    // own case: every other `finalizeGuardianSwitch` test feeds a well-formed
    // 32-byte word, so the validation could be deleted with all of them still
    // green. `commitment` becomes `multisig.guardianPublicKey`, which is what the
    // co-signing config is built from, so a non-commitment stored here surfaces
    // later as an opaque authorization failure rather than a named refusal.
    it.each([
      ['an over-long body with MASM appended', `${'0'.repeat(64)}\ncall.0x${'1'.repeat(64)}`],
      ['a non-string body', 1234]
    ])('finalizeGuardianSwitch refuses %s from the new guardian', async (_label, commitment) => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment, pubkey: 'new-pubkey' });

      await expect(service.finalizeGuardianSwitch('https://new')).rejects.toThrow('malformed key commitment');
      // Throwing before any of the three writes is the point: a half-configured
      // service pointed at the new operator with an unusable key is worse than a
      // refusal the caller books as `registerFailed` and the self-heal retries.
      expect(multisig.setGuardianClient).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('finalizeGuardianSwitch throws when the SDK has no record of the switched account', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(null);

      await expect(service.finalizeGuardianSwitch('https://new')).rejects.toThrow(
        `Updated account acc-id is missing from local client`
      );
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    // #788 follow-up: syncState is the canonical parking await (a node that never
    // answers), and both the account read and its serialize() are borrows of the
    // client's RefCell. Everything in this hold is pre-registration, so stopping
    // an abandoned finalize is strictly cheaper than the double borrow.
    it('finalizeGuardianSwitch stops before the account read when the hold is evicted during the sync', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockSyncState.mockImplementationOnce(async () => {
        currentWasmHold = null;
      });

      await expect(service.finalizeGuardianSwitch('https://new')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(mockGetAccount).not.toHaveBeenCalled();
      expect(multisig.setGuardianClient).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('finalizeGuardianSwitch stops before serializing when the hold is evicted during the account read', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      const serialize = jest.fn(() => new Uint8Array([1]));
      mockGetAccount.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return { serialize };
      });

      await expect(service.finalizeGuardianSwitch('https://new')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(serialize).not.toHaveBeenCalled();
      expect(multisig.setGuardianClient).not.toHaveBeenCalled();
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('finalizeGuardianSwitch retries a transient registration failure then succeeds', async () => {
      const restoreTimers = skipRetryBackoffs();

      guardianConfig.configure.mockRejectedValueOnce(new Error('guardian down'));
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      try {
        await service.finalizeGuardianSwitch('https://new');
        expect(guardianConfig.configure).toHaveBeenCalledTimes(2);
      } finally {
        restoreTimers();
      }
    });

    // Both calls this makes to the NEW guardian sit PAST the on-chain commit, and
    // `GuardianHttpClient` uses bare `fetch` with no `AbortSignal` - so an operator
    // that accepts the connection and then goes silent produces no error at all.
    // The retry budget bounds REJECTIONS and never advances on silence, so an
    // unbounded wait here parks `completeSwitchGuardianTransaction` before its
    // terminal status write: a committed rotation stuck at GeneratingTransaction,
    // with `registerFailed` - the flag whose self-heal would finish the job -
    // never written. F-144 bounded the endpoint persist beside it and left these.
    it('finalizeGuardianSwitch gives up on a new guardian whose /pubkey never answers', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockImplementationOnce(() => new Promise(() => {}));

      jest.useFakeTimers();
      try {
        // Reduced to a value BEFORE advancing: the rejection has to have a handler
        // attached while the timers move, or it lands as an unhandled rejection.
        const outcome = service.finalizeGuardianSwitch('https://new').then(
          () => 'resolved',
          (err: Error) => err.message
        );
        await jest.advanceTimersByTimeAsync(POST_COMMIT_GUARDIAN_TIMEOUT_MS + 1);
        expect(await outcome).toMatch(/timed out/);
      } finally {
        jest.useRealTimers();
      }
      expect(guardianConfig.configure).not.toHaveBeenCalled();
    });

    it('finalizeGuardianSwitch gives up on a new guardian whose registration never answers', async () => {
      guardianConfig.configure.mockImplementation(() => new Promise(() => {}));
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      jest.useFakeTimers();
      try {
        const outcome = service.finalizeGuardianSwitch('https://new').then(
          () => 'resolved',
          (err: Error) => err.message
        );
        // Every attempt has to expire on its own deadline, so the whole budget is
        // what bounds the silence - and it terminates.
        await jest.advanceTimersByTimeAsync(POST_COMMIT_GUARDIAN_TIMEOUT_MS * 10 + 60_000 * 10);
        expect(await outcome).toMatch('Failed to register account on the new guardian');
      } finally {
        jest.useRealTimers();
      }
    });

    // Newly reachable now that an attempt can TIME OUT: a `/configure` the server
    // applied but answered too late leaves the account registered, and the next
    // attempt says so. Retrying that into a failure would report `registerFailed`
    // for a state that needs no healing, arming a self-heal against nothing.
    it('finalizeGuardianSwitch treats "already registered" as the goal state', async () => {
      const alreadyThere = Object.assign(new Error('nope'), { code: 'account_already_exists' });
      guardianConfig.configure.mockRejectedValue(alreadyThere);
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      await expect(service.finalizeGuardianSwitch('https://new')).resolves.toBeUndefined();
      // Not retried into the budget: one look is enough.
      expect(guardianConfig.configure).toHaveBeenCalledTimes(1);
    });

    it('finalizeGuardianSwitch throws after exhausting registration retries', async () => {
      const restoreTimers = skipRetryBackoffs();

      guardianConfig.configure.mockRejectedValue(new Error('guardian down'));
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://old', REQUEST_SIGNER);
      mockGetAccount.mockResolvedValueOnce(postSwitchAccount());
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' });

      try {
        await expect(service.finalizeGuardianSwitch('https://new')).rejects.toThrow(
          'Failed to register account on the new guardian after switching'
        );
        // GUARDIAN_RETRY_MAX_ATTEMPTS attempts.
        expect(guardianConfig.configure).toHaveBeenCalledTimes(8);
      } finally {
        restoreTimers();
      }
    });
  });

  describe('proposal creation syncs the chain first (#1442)', () => {
    const NEW_GUARDIAN_COMMITMENT = `0x${'ab'.repeat(32)}`;

    beforeEach(() => {
      resetMockProbes();
    });

    let multisigHold: object | null = null;

    const switchService = () => {
      const createSwitchGuardianProposal = jest.fn(async () => {
        callOrder.push('createSwitchGuardianProposal');
        multisigHold = currentWasmHold;
        expect(currentWasmHold).not.toBeNull();
        return {
          id: 'switch-proposal',
          nonce: 7,
          txSummary: 'txs-b64',
          metadata: { proposalType: 'switch-guardian' }
        };
      });
      const multisig = makeMultisig({ createSwitchGuardianProposal });
      return {
        service: new MultisigService(multisig as never, {} as never, 'https://old'),
        createSwitchGuardianProposal
      };
    };

    it('syncs the chain in the same hold, before the switch proposal executes its summary', async () => {
      const { service } = switchService();
      let holdDuringProbe: object | null = {};
      guardianConfig.getPubkey.mockImplementationOnce(async () => {
        holdDuringProbe = currentWasmHold;
        return { commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'new-pubkey' };
      });

      await service.createSwitchGuardianProposal('https://new');

      expect(callOrder).toEqual(['syncChain', 'createSwitchGuardianProposal']);
      expect(syncHoldsSeen).toHaveLength(1);
      expect(syncHoldsSeen[0]).not.toBeNull();
      expect(syncHoldsSeen[0]).toBe(multisigHold);
      // The new Guardian's pubkey probe stays outside the WASM hold.
      expect(holdDuringProbe).toBeNull();
    });

    it('syncs again on every call, so a 409 retry builds on a fresh height', async () => {
      const { service } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });

      await service.createSwitchGuardianProposal('https://new');
      await service.createSwitchGuardianProposal('https://new');

      expect(callOrder).toEqual([
        'syncChain',
        'createSwitchGuardianProposal',
        'syncChain',
        'createSwitchGuardianProposal'
      ]);
    });

    it('makes no switch proposal when the sync fails', async () => {
      const { service, createSwitchGuardianProposal } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      mockSyncChain.mockRejectedValueOnce(new Error('node unreachable'));

      await expect(service.createSwitchGuardianProposal('https://new')).rejects.toThrow('node unreachable');
      expect(createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('wraps a sync failure in ProposalChainSyncError, keeping the cause and its message', async () => {
      const { service } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      const cause = new Error('node unreachable');
      mockSyncChain.mockRejectedValueOnce(cause);

      const error: unknown = await service.createSwitchGuardianProposal('https://new').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ProposalChainSyncError);
      expect(isProposalChainSyncError(error)).toBe(true);
      expect(error).toMatchObject({ message: expect.stringContaining('node unreachable'), cause });
    });

    it('refuses as evicted when the hold is lost during the sync', async () => {
      const { service, createSwitchGuardianProposal } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      mockSyncChain.mockImplementationOnce(async () => {
        currentWasmHold = null;
      });

      const error: unknown = await service.createSwitchGuardianProposal('https://new').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(WasmClientPoisonedError);
      expect(isProposalChainSyncError(error)).toBe(false);
      expect(createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    // A trap rewrapped before it is retired never reaches the lock as a trap, so its client would stay in the slot.
    it('retires a trap from the sync and rethrows it raw, never as a chain sync failure', async () => {
      const { service, createSwitchGuardianProposal } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      const trap = new WebAssembly.RuntimeError('unreachable');
      mockSyncChain.mockRejectedValueOnce(trap);

      const error: unknown = await service.createSwitchGuardianProposal('https://new').catch((e: unknown) => e);

      expect(error).toBe(trap);
      expect(isProposalChainSyncError(error)).toBe(false);
      expect(syncHoldsSeen[0]).not.toBeNull();
      expect(mockRetireWasmClientForCaughtTrap).toHaveBeenCalledWith(syncHoldsSeen[0], trap);
      expect(createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    // The caller's deadline gave up while the hold synced, so nobody awaits a proposal pushed after the sync.
    it('pushes no switch proposal once its caller abandoned the hold during the sync', async () => {
      const { service, createSwitchGuardianProposal } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      const syncingSeen: boolean[] = [];
      mockSyncChain.mockImplementationOnce(async () => {
        syncingSeen.push(phase.syncing);
        phase.abandoned = true;
      });

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow(
        'switch-guardian proposal'
      );

      expect(createSwitchGuardianProposal).not.toHaveBeenCalled();
      expect(syncingSeen).toEqual([true]);
      expect(phase.syncing).toBe(false);
    });

    it('neither syncs nor proposes once its caller abandoned the hold while it was queued', async () => {
      const { service, createSwitchGuardianProposal } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      const phase: ProposalSyncPhase = { syncing: false, abandoned: true };
      let clientBuilds = 0;
      duringClientBuild = () => {
        clientBuilds += 1;
      };

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow(
        'switch-guardian proposal'
      );

      expect(mockSyncChain).not.toHaveBeenCalled();
      expect(createSwitchGuardianProposal).not.toHaveBeenCalled();
      // The after-build check alone would also stop the sync; only the admission check skips the client build.
      expect(clientBuilds).toBe(0);
    });

    it('neither syncs nor proposes once its caller abandoned the hold during the client build', async () => {
      const { service, createSwitchGuardianProposal } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      duringClientBuild = () => {
        phase.abandoned = true;
      };

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow(
        'switch-guardian proposal'
      );

      expect(mockSyncChain).not.toHaveBeenCalled();
      expect(createSwitchGuardianProposal).not.toHaveBeenCalled();
    });

    it('clears the syncing flag when the sync fails', async () => {
      const { service } = switchService();
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
      const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
      mockSyncChain.mockRejectedValueOnce(new Error('node unreachable'));

      await expect(service.createSwitchGuardianProposal('https://new', phase)).rejects.toThrow('node unreachable');

      expect(phase).toEqual({ syncing: false, abandoned: false });
    });

    it('syncs the chain in the same hold before the procedure-threshold proposal', async () => {
      let multisigHold: object | null = null;
      const createUpdateProcedureThresholdProposal = jest.fn(async () => {
        callOrder.push('createUpdateProcedureThresholdProposal');
        multisigHold = currentWasmHold;
        return { kind: 'threshold' };
      });
      const multisig = makeMultisig({ createUpdateProcedureThresholdProposal });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await service.createUpdateProcedureThresholdProposal('send', 2);

      expect(callOrder).toEqual(['syncChain', 'createUpdateProcedureThresholdProposal']);
      expect(syncHoldsSeen[0]).not.toBeNull();
      expect(syncHoldsSeen[0]).toBe(multisigHold);
    });

    it('makes no procedure-threshold proposal when the sync fails', async () => {
      const createUpdateProcedureThresholdProposal = jest.fn(async () => ({ kind: 'threshold' }));
      const service = new MultisigService(
        makeMultisig({ createUpdateProcedureThresholdProposal }) as never,
        {} as never,
        'https://x'
      );
      mockSyncChain.mockRejectedValueOnce(new Error('node unreachable'));

      await expect(service.createUpdateProcedureThresholdProposal('send', 2)).rejects.toThrow('node unreachable');
      expect(createUpdateProcedureThresholdProposal).not.toHaveBeenCalled();
    });
    const wrapperCases: Array<[string, string, (s: MultisigService) => Promise<unknown>]> = [
      ['createSendProposal', 'createP2idProposal', s => s.createSendProposal('rec', 'fauc', 5n, 'Public' as never)],
      ['createConsumeNotesProposal', 'createConsumeNotesProposal', s => s.createConsumeNotesProposal(['note-a'])],
      ['createCustomProposal', 'createProposal', s => s.createCustomProposal(new Uint8Array([1]))]
    ];

    it.each(wrapperCases)(
      '%s syncs the chain in the same hold before the multisig call',
      async (_name, multisigMethod, call) => {
        let multisigHold: object | null = null;
        const multisigCall = jest.fn(async () => {
          callOrder.push(multisigMethod);
          multisigHold = currentWasmHold;
          return { kind: multisigMethod, id: SUMMARY_COMMITMENT };
        });
        const service = new MultisigService(
          makeMultisig({ [multisigMethod]: multisigCall }) as never,
          {} as never,
          'https://x'
        );

        await call(service);

        expect(callOrder).toEqual(['syncChain', multisigMethod]);
        expect(syncHoldsSeen[0]).not.toBeNull();
        expect(syncHoldsSeen[0]).toBe(multisigHold);
      }
    );

    it.each(wrapperCases)('%s makes no proposal when the sync fails', async (_name, multisigMethod, call) => {
      const multisigCall = jest.fn(async () => ({ kind: multisigMethod }));
      const service = new MultisigService(
        makeMultisig({ [multisigMethod]: multisigCall }) as never,
        {} as never,
        'https://x'
      );
      mockSyncChain.mockRejectedValueOnce(new Error('node unreachable'));

      await expect(call(service)).rejects.toThrow('node unreachable');
      expect(multisigCall).not.toHaveBeenCalled();
    });

    // Only the sync is tagged: a 409 the proposal itself answers must reach withGuardianConflictRetry as it is.
    it.each<[string, string, (s: MultisigService) => Promise<unknown>]>([
      ...wrapperCases,
      [
        'createSwitchGuardianProposal',
        'createSwitchGuardianProposal',
        s => {
          guardianConfig.getPubkey.mockResolvedValueOnce({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'p' });
          return s.createSwitchGuardianProposal('https://new');
        }
      ]
    ])('%s passes the multisig call rejection through unwrapped', async (_name, multisigMethod, call) => {
      const conflict = Object.assign(new Error('GUARDIAN HTTP error 409: Conflict'), {
        status: 409,
        code: 'conflict_pending_delta'
      });
      const multisigCall = jest.fn(async () => {
        throw conflict;
      });
      const service = new MultisigService(
        makeMultisig({ [multisigMethod]: multisigCall }) as never,
        {} as never,
        'https://x'
      );

      const error: unknown = await call(service).catch((e: unknown) => e);

      expect(multisigCall).toHaveBeenCalledTimes(1);
      expect(error).toBe(conflict);
      expect(isProposalChainSyncError(error)).toBe(false);
    });
  });

  describe('signProposal pass-through', () => {
    it('forwards signProposal to the wrapped Multisig and does not finalize the proposal', async () => {
      const multisig = makeMultisig();
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await service.signProposal('p-3');

      expect(multisig.signProposal).toHaveBeenCalledWith('p-3');
      expect(multisig.importProposal).not.toHaveBeenCalled();
      expect(multisig.executeProposal).not.toHaveBeenCalled();
      expect(multisig.createTransactionProposalRequest).not.toHaveBeenCalled();
    });

    // #2225: the SDK looks for a proposal that is not in its cache in the Guardian's full pending list, and
    // one pending proposal that does not parse (a signature from a replaced hot key) fails that read.
    it('adopts a known proposal before it signs, so the SDK finds it in its cache', async () => {
      const calls: string[] = [];
      const importedId = `0x${'cd'.repeat(32)}`;
      const exported = JSON.stringify({
        accountId: 'acc-id',
        nonce: 7,
        commitment: '0xPROP',
        txSummaryBase64: 'txs-b64',
        signatures: [
          {
            commitment: '0xhot',
            signatureHex: '0xsig',
            scheme: 'ecdsa',
            publicKey: '0xpub',
            messageFormat: 'eip712',
            timestamp: '2026-11-19T00:00:00.000Z'
          },
          {
            commitment: '0xfalcon',
            signatureHex: '0xfsig',
            scheme: 'falcon',
            timestamp: '2026-11-19T00:00:01.000Z'
          }
        ],
        metadata: { proposalType: 'switch_guardian' }
      });
      const importProposal = jest.fn(async (json: string) => {
        calls.push('import');
        return { id: json === exported ? importedId : 'other-spelling' };
      });
      const multisig = makeMultisig({
        importProposal,
        signProposal: jest.fn(async () => {
          calls.push('sign');
          return { signatures: [] };
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await service.signProposal('0xPROP', undefined, exported);

      expect(calls).toEqual(['import', 'sign']);
      expect(importProposal).toHaveBeenCalledWith(exported);
      expect(multisig.signProposal).toHaveBeenCalledWith(importedId);
    });

    it('does not sign when the known proposal fails its adoption', async () => {
      const multisig = makeMultisig({
        importProposal: jest.fn(async () => {
          throw new Error('Invalid proposal: metadata salt does not match');
        })
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.signProposal('0xprop', undefined, '{"commitment":"0xprop"}')).rejects.toThrow(
        'metadata salt does not match'
      );
      expect(multisig.signProposal).not.toHaveBeenCalled();
    });

    it('does not start cold adoption after its caller stops waiting', async () => {
      const importProposal = jest.fn(async () => ({}));
      const multisig = makeMultisig({ importProposal });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      const phase: ProposalSyncPhase = { syncing: false, abandoned: true };

      await expect(service.signProposal('0xprop', undefined, '{"commitment":"0xprop"}', phase)).rejects.toThrow(
        'abandoned'
      );
      expect(importProposal).not.toHaveBeenCalled();
      expect(multisig.signProposal).not.toHaveBeenCalled();
    });

    it('labels a Guardian proposal from the persisted header without loading the full account', async () => {
      const { Multisig } = jest.requireActual<typeof import('@openzeppelin/miden-multisig-client')>(
        '../../../../node_modules/@openzeppelin/miden-multisig-client/dist/multisig.js'
      );
      const accountId = '0x000000000000000000000000000001';
      const otherAccountId = '0x000000000000000000000000000002';
      const commitment = `0x${'11'.repeat(32)}`;
      const makeTrackedHeader = (idValue: string, nonceValue = 6n, commitmentValue = commitment) => {
        const idFree = jest.fn();
        const nonceFree = jest.fn();
        const commitmentFree = jest.fn();
        const headerFree = jest.fn();
        const trackedHeader = {
          id: () => ({ toString: () => idValue, free: idFree }),
          nonce: () => ({ asInt: () => nonceValue, free: nonceFree }),
          to_commitment: () => ({ toHex: () => commitmentValue, free: commitmentFree }),
          free: headerFree
        };
        return { header: trackedHeader, idFree, nonceFree, commitmentFree, headerFree };
      };
      const makeMultisigWithAccounts = (accounts: Record<string, unknown>, id = accountId) => {
        const snapshot = makeTrackedHeader(accountId).header;
        const instance = new Multisig(
          snapshot as never,
          { threshold: 1, signerCommitments: [commitment], guardianCommitment: commitment },
          {} as never,
          { commitment, scheme: 'falcon' } as never,
          { accounts } as never,
          id,
          'https://node.test'
        );
        return instance as unknown as {
          resolveProposalLabel(method: string, options: object): Promise<{ nonce: number; baseCommitment: string }>;
        };
      };

      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const leading = makeTrackedHeader(otherAccountId, 1n);
        const target = makeTrackedHeader(accountId, 6n);
        const trailing = makeTrackedHeader(otherAccountId, 2n);
        const get = jest.fn(async () => makeTrackedHeader(accountId).header);
        const list = jest.fn(async () => [leading.header, target.header, trailing.header]);
        const labeler = makeMultisigWithAccounts({ get, list });

        await expect(labeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(get).not.toHaveBeenCalled();
        expect(list).toHaveBeenCalledTimes(1);
        expect(leading.idFree).toHaveBeenCalledTimes(1);
        expect(leading.headerFree).toHaveBeenCalledTimes(1);
        expect(target.idFree).toHaveBeenCalledTimes(1);
        expect(target.nonceFree).toHaveBeenCalledTimes(1);
        expect(target.commitmentFree).toHaveBeenCalledTimes(1);
        expect(target.headerFree).toHaveBeenCalledTimes(1);
        expect(trailing.idFree).not.toHaveBeenCalled();
        expect(trailing.headerFree).toHaveBeenCalledTimes(1);

        const trap = new WebAssembly.RuntimeError('synthetic header read trap');
        const circularStopped: Error & { cause?: unknown } = new Error('Circular stopped');
        circularStopped.cause = Object.assign(new Error('Stopped node', { cause: circularStopped }), {
          name: 'OperationAbortedError'
        });
        const throwingCauseError = new Error('Unreadable error');
        Object.defineProperty(throwingCauseError, 'cause', {
          get: () => {
            throw new Error('synthetic getter failure');
          }
        });
        const stopped = [
          trap,
          new WasmClientPoisonedError('watchdog'),
          new Error('Header read aborted', {
            cause: Object.assign(new Error('Stopped'), { name: 'OperationAbortedError' })
          }),
          new DOMException('The operation was cancelled.', 'AbortError'),
          new Error('WebClient terminated'),
          new Error('Client terminated'),
          circularStopped,
          throwingCauseError
        ];
        for (const error of stopped) {
          const callsBefore = list.mock.calls.length;
          list.mockRejectedValueOnce(error);
          await expect(labeler.resolveProposalLabel('createP2idProposal', {})).rejects.toBe(error);
          expect(list).toHaveBeenCalledTimes(callsBefore + 1);
        }
        expect(get).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();

        // Missing list() and empty / unmatched list() fall back to get() and free unmatched headers.
        const missingListGet = jest.fn(async () => makeTrackedHeader(accountId).header);
        const missingListLabeler = makeMultisigWithAccounts({ get: missingListGet });
        await expect(missingListLabeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(missingListGet).toHaveBeenCalledWith(accountId);

        const fallbackFromEmpty = makeTrackedHeader(accountId);
        list.mockResolvedValueOnce([]);
        get.mockResolvedValueOnce(fallbackFromEmpty.header);
        await expect(labeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(fallbackFromEmpty.nonceFree).toHaveBeenCalledTimes(1);
        expect(fallbackFromEmpty.commitmentFree).toHaveBeenCalledTimes(1);

        const onlyUnmatched = makeTrackedHeader(otherAccountId);
        const fallbackFromUnmatched = makeTrackedHeader(accountId);
        list.mockResolvedValueOnce([onlyUnmatched.header]);
        get.mockResolvedValueOnce(fallbackFromUnmatched.header);
        await expect(labeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(onlyUnmatched.idFree).toHaveBeenCalledTimes(1);
        expect(onlyUnmatched.headerFree).toHaveBeenCalledTimes(1);
        expect(fallbackFromUnmatched.nonceFree).toHaveBeenCalledTimes(1);
        expect(fallbackFromUnmatched.commitmentFree).toHaveBeenCalledTimes(1);

        // Non-stopped list() failure (including circular cause) warns once per instance and falls back.
        const circularNonStopped: Error & { cause?: unknown } = new Error('Invalid header for another account');
        circularNonStopped.cause = circularNonStopped;
        const fallbackAccountOne = makeTrackedHeader(accountId);
        const fallbackAccountTwo = makeTrackedHeader(accountId);
        list.mockRejectedValueOnce(circularNonStopped);
        get.mockResolvedValueOnce(fallbackAccountOne.header);
        await expect(labeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(fallbackAccountOne.nonceFree).toHaveBeenCalledTimes(1);
        expect(fallbackAccountOne.commitmentFree).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);

        list.mockRejectedValueOnce(new Error('Second unreadable header'));
        get.mockResolvedValueOnce(fallbackAccountTwo.header);
        await expect(labeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(get).toHaveBeenLastCalledWith(accountId);

        // Non-stopped error inside read(header) frees child and all headers and does not fall back.
        const readError = new Error('synthetic nonce decode error');
        const badChildFree = jest.fn();
        const badHeaderFree = jest.fn();
        const badSibling = makeTrackedHeader(otherAccountId);
        const badTarget = {
          id: () => ({ toString: () => accountId, free: jest.fn() }),
          nonce: () => ({
            asInt: () => {
              throw readError;
            },
            free: badChildFree
          }),
          to_commitment: () => ({ toHex: () => commitment, free: jest.fn() }),
          free: badHeaderFree
        };
        const getCallsBeforeReadErr = get.mock.calls.length;
        list.mockResolvedValueOnce([badTarget, badSibling.header]);
        await expect(labeler.resolveProposalLabel('createP2idProposal', {})).rejects.toBe(readError);
        expect(get).toHaveBeenCalledTimes(getCallsBeforeReadErr);
        expect(badChildFree).toHaveBeenCalledTimes(1);
        expect(badHeaderFree).toHaveBeenCalledTimes(1);
        expect(badSibling.headerFree).toHaveBeenCalledTimes(1);

        // Uppercase/mixed-case hex account IDs match via the header path without falling back to get().
        const upperHex = `0x${'0'.repeat(27)}A1B`;
        const lowerHex = upperHex.toLowerCase();
        const upperHeader = makeTrackedHeader(upperHex);
        const lowerLabelerGet = jest.fn();
        const lowerLabeler = makeMultisigWithAccounts(
          {
            get: lowerLabelerGet,
            list: jest.fn(async () => [upperHeader.header])
          },
          lowerHex
        );
        await expect(lowerLabeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(lowerLabelerGet).not.toHaveBeenCalled();

        const lowerHeader = makeTrackedHeader(lowerHex);
        const upperLabelerGet = jest.fn();
        const upperLabeler = makeMultisigWithAccounts(
          {
            get: upperLabelerGet,
            list: jest.fn(async () => [lowerHeader.header])
          },
          upperHex
        );
        await expect(upperLabeler.resolveProposalLabel('createP2idProposal', {})).resolves.toEqual({
          nonce: 7,
          baseCommitment: commitment
        });
        expect(upperLabelerGet).not.toHaveBeenCalled();

        // Both child-handle traps and direct header-method traps skip child and header free().
        const readTrap = () => {
          throw trap;
        };
        const free = jest.fn(() => {
          throw new Error('synthetic cleanup failure after WASM trap');
        });
        const headerFree = jest.fn(() => {
          throw new Error('synthetic header cleanup failure after WASM trap');
        });
        const trappedSibling = {
          id: () => ({ toString: () => otherAccountId, free: jest.fn() }),
          nonce: () => ({ asInt: () => 1n, free: jest.fn() }),
          to_commitment: () => ({ toHex: () => commitment, free: jest.fn() }),
          free: headerFree
        };
        const baseTarget = {
          id: () => ({ toString: () => accountId, free: jest.fn() }),
          nonce: () => ({ asInt: () => 6n, free: jest.fn() }),
          to_commitment: () => ({ toHex: () => commitment, free: jest.fn() }),
          free: headerFree
        };
        const trappedHeaders = [
          { ...baseTarget, id: () => ({ toString: readTrap, free }) },
          { ...baseTarget, nonce: () => ({ asInt: readTrap, free }) },
          { ...baseTarget, to_commitment: () => ({ toHex: readTrap, free }) },
          { ...baseTarget, id: readTrap },
          { ...baseTarget, nonce: readTrap },
          { ...baseTarget, to_commitment: readTrap }
        ];
        const warnCountBeforeTraps = warnSpy.mock.calls.length;
        for (const trappedHeader of trappedHeaders) {
          list.mockResolvedValueOnce([trappedSibling, trappedHeader, trappedSibling]);
          await expect(labeler.resolveProposalLabel('createP2idProposal', {})).rejects.toBe(trap);
        }
        expect(free).not.toHaveBeenCalled();
        expect(headerFree).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledTimes(warnCountBeforeTraps);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('reuses validated Guardian signer config only while the stored commitment matches', async () => {
      const { Multisig } = jest.requireActual<typeof import('@openzeppelin/miden-multisig-client')>(
        '../../../../node_modules/@openzeppelin/miden-multisig-client/dist/multisig.js'
      );
      const { AccountInspector } = jest.requireActual<typeof import('@openzeppelin/miden-multisig-client')>(
        '../../../../node_modules/@openzeppelin/miden-multisig-client/dist/inspector.js'
      );
      const accountId = '0x000000000000000000000000000001';
      const firstSigner = `0x${'11'.repeat(32)}`;
      const secondSigner = `0x${'22'.repeat(32)}`;
      const makeState = (commitment: string, signer: string) => {
        const accountCommitmentFree = jest.fn();
        const headerIdFree = jest.fn();
        const headerCommitmentFree = jest.fn();
        const headerFree = jest.fn();
        return {
          commitment,
          account: { to_commitment: () => ({ toHex: () => commitment, free: accountCommitmentFree }) },
          header: {
            id: () => ({ toString: () => accountId, free: headerIdFree }),
            to_commitment: () => ({ toHex: () => commitment, free: headerCommitmentFree }),
            free: headerFree
          },
          signer,
          accountCommitmentFree,
          headerIdFree,
          headerCommitmentFree,
          headerFree
        };
      };
      const first = makeState(`0x${'33'.repeat(32)}`, firstSigner);
      const replacement = makeState(`0x${'44'.repeat(32)}`, secondSigner);
      let stored = first;
      const get = jest.fn(async () => stored.account);
      const list = jest.fn(async () => [stored.header]);
      const getDeltaProposal = jest.fn(async () => ({}));
      const inspect = jest.spyOn(AccountInspector, 'fromAccount').mockImplementation(account => {
        const signer = Object.is(account, first.account) ? first.signer : replacement.signer;
        return {
          threshold: 1,
          numSigners: 1,
          signerCommitments: [signer],
          signers: [{ commitment: signer, scheme: 'falcon' }],
          guardianCommitment: firstSigner,
          guardianScheme: 'falcon',
          procedureThresholds: new Map([['send_asset', 1]]),
          vaultBalances: []
        } as ReturnType<typeof AccountInspector.fromAccount>;
      });
      const multisig = new Multisig(
        first.account as never,
        { threshold: 1, signerCommitments: [firstSigner], guardianCommitment: firstSigner },
        { getDeltaProposal } as never,
        { commitment: firstSigner, scheme: 'falcon' } as never,
        { accounts: { get, list }, syncChain: jest.fn(async () => {}) } as never,
        accountId,
        'https://node.test'
      );
      const sdk = multisig as unknown as {
        refreshConfigFromStore(useSnapshot?: boolean): Promise<string | null>;
        adoptConfigFromAccount(account: unknown): unknown;
        getLocalProposal(id: string): { accountId: string; metadata: { proposalType: string } };
        verifyProposalMetadataBinding(proposal: unknown): Promise<void>;
        proposalFactory(): { fromDelta(): { metadata: { proposalType: string } } };
      };
      const refresh = (useSnapshot?: boolean) => sdk.refreshConfigFromStore(useSnapshot);

      try {
        await refresh();
        await refresh();
        expect(get).toHaveBeenCalledTimes(1);
        expect(first.accountCommitmentFree).toHaveBeenCalledTimes(1);
        expect(first.headerIdFree).toHaveBeenCalledTimes(1);
        expect(first.headerCommitmentFree).toHaveBeenCalledTimes(1);
        expect(first.headerFree).toHaveBeenCalledTimes(1);

        stored = replacement;
        await refresh();
        expect(multisig.signerCommitments).toEqual([secondSigner]);
        expect(get).toHaveBeenCalledTimes(2);

        stored = first;
        await refresh();
        expect(multisig.signerCommitments).toEqual([firstSigner]);
        expect(get).toHaveBeenCalledTimes(3);

        // Mutating public config fields and nested collections in place must not corrupt cached config.
        multisig.signerCommitments.push(secondSigner);
        const firstSignerSpec = multisig.signers[0];
        if (!firstSignerSpec) {
          throw new Error('Expected first signer entry');
        }
        firstSignerSpec.scheme = 'ecdsa';
        multisig.procedureThresholds.set('send_asset', 2);
        multisig.threshold = 9;
        multisig.guardianCommitment = secondSigner;
        multisig.guardianScheme = 'ecdsa';
        await refresh();
        expect(multisig.signerCommitments).toEqual([firstSigner]);
        expect(multisig.signers).toEqual([{ commitment: firstSigner, scheme: 'falcon' }]);
        expect(multisig.procedureThresholds).toEqual(new Map([['send_asset', 1]]));
        expect(multisig.threshold).toBe(1);
        expect(multisig.guardianCommitment).toBe(firstSigner);
        expect(multisig.guardianScheme).toBe('falcon');
        expect(get).toHaveBeenCalledTimes(3);

        const lookup = jest
          .spyOn(sdk, 'getLocalProposal')
          .mockReturnValue({ accountId, metadata: { proposalType: 'custom' } });
        const verify = jest.spyOn(sdk, 'verifyProposalMetadataBinding').mockResolvedValue(undefined);
        try {
          await expect(multisig.createTransactionProposalRequest(firstSigner)).rejects.toThrow(
            'Cannot execute a custom proposal via executeProposal'
          );
          expect(get).toHaveBeenCalledTimes(3);

          const factory = jest.spyOn(sdk, 'proposalFactory').mockReturnValue({
            fromDelta: () => ({ metadata: { proposalType: 'p2id' } })
          });
          try {
            await expect(multisig.prepareCustomExecution(firstSigner, new Uint8Array())).rejects.toThrow(
              'prepareCustomExecution is only for custom proposals'
            );
            expect(getDeltaProposal).toHaveBeenCalledTimes(1);
            expect(get).toHaveBeenCalledTimes(3);
          } finally {
            factory.mockRestore();
          }
        } finally {
          lookup.mockRestore();
          verify.mockRestore();
        }

        // Missing store record with useSnapshot=false clears storeConfig and returns null.
        list.mockResolvedValueOnce([]);
        get.mockResolvedValueOnce(null as never);
        await expect(refresh(false)).resolves.toBeNull();
        expect(get).toHaveBeenCalledTimes(4);

        // Missing store record with useSnapshot=true falls back to this.account without repopulating storeConfig.
        const listCallsAfterClear = list.mock.calls.length;
        multisig.signerCommitments = [secondSigner];
        get.mockResolvedValueOnce(null as never);
        await expect(refresh(true)).resolves.toBe(first.commitment);
        expect(multisig.signerCommitments).toEqual([firstSigner]);
        expect(list).toHaveBeenCalledTimes(listCallsAfterClear);
        expect(get).toHaveBeenCalledTimes(5);

        await refresh(true);
        expect(list).toHaveBeenCalledTimes(listCallsAfterClear);
        expect(get).toHaveBeenCalledTimes(6);

        // Concurrent invalidation while list() is in flight must not restore stale cached config.
        let resolveList!: (headers: Array<typeof first.header>) => void;
        list.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveList = resolve;
            })
        );
        const inflight = refresh();
        sdk.adoptConfigFromAccount(replacement.account);
        stored = replacement;
        resolveList([first.header]);
        await inflight;
        expect(multisig.signerCommitments).toEqual([secondSigner]);
        expect(get).toHaveBeenCalledTimes(7);
      } finally {
        inspect.mockRestore();
      }
    });

    it('signs an imported switch proposal from the SDK cache without listing pending proposals', async () => {
      const { Multisig } = jest.requireActual<typeof import('@openzeppelin/miden-multisig-client')>(
        '../../../../node_modules/@openzeppelin/miden-multisig-client/dist/multisig.js'
      );
      const commitment = `0x${'11'.repeat(32)}`;
      const salt = `0x${'22'.repeat(32)}`;
      const signerCommitment = `0x${'33'.repeat(32)}`;
      const accountId = '0x000000000000000000000000000001';
      const proposal: Proposal = {
        id: commitment,
        accountId,
        nonce: 7,
        status: 'pending',
        txSummary: 'AQ==',
        signatures: [],
        metadata: {
          description: 'Switch Guardian',
          proposalType: 'switch_guardian',
          newGuardianPubkey: signerCommitment,
          newGuardianEndpoint: 'https://new.test',
          saltHex: salt
        },
        verification: { status: 'unchecked' }
      };
      const summaryBytes = new Uint8Array(87);
      summaryBytes[0] = 1;
      mockTransactionSummaryDeserialize.mockReturnValue({
        toCommitment: () => ({ toHex: () => commitment }),
        serialize: () => summaryBytes,
        blockCommitment: () => ({ serialize: () => new Uint8Array(32), free: () => {} }),
        userParams: () => Array.from({ length: 6 }, () => ({ asInt: () => 0n })),
        expirationDelta: () => 0
      });
      mockWordFromFelts.mockReturnValue({ toHex: () => salt });
      const getDeltaProposals = jest.fn(async () => {
        throw new Error('The test does not list pending proposals');
      });
      const signDeltaProposal = jest.fn(async () => ({
        accountId,
        nonce: proposal.nonce,
        deltaPayload: { txSummary: { data: proposal.txSummary } },
        status: { status: 'candidate' }
      }));
      const guardian = { getDeltaProposals, signDeltaProposal };
      const signer = { commitment: signerCommitment, scheme: 'falcon', signCommitment: async () => '0x01' };
      const client = {
        defaultProver: null,
        accounts: { get: async () => null },
        syncChain: async () => {}
      };
      const multisig = new Multisig(
        {} as never,
        { threshold: 1, signerCommitments: [signerCommitment], guardianCommitment: signerCommitment },
        guardian as never,
        signer as never,
        client as never,
        accountId,
        'https://node.test'
      );
      const service = new MultisigService(multisig, {} as never, 'https://old.test');
      const exportedProposal = JSON.stringify({
        accountId: proposal.accountId,
        nonce: proposal.nonce,
        commitment: proposal.id,
        txSummaryBase64: proposal.txSummary,
        signatures: [],
        metadata: proposal.metadata
      });

      let outcome: PromiseSettledResult<void>;
      try {
        await service.signProposal(commitment, undefined, exportedProposal);
        outcome = { status: 'fulfilled', value: undefined };
      } catch (reason) {
        outcome = { status: 'rejected', reason };
      }

      expect(getDeltaProposals).not.toHaveBeenCalled();
      expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
      expect(signDeltaProposal).toHaveBeenCalledWith(expect.objectContaining({ accountId, commitment }));
    });
  });

  describe('buildColdMultisigService', () => {
    it('records the SDK load after cold signer setup awaits', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const walletAccount = { publicKey: 'acc-id', coldPublicKey: 'cold-pub' } as never;
      const error = new Error('cold load failed');
      multisigClientConfig.load.mockRejectedValueOnce(error);

      await expect(
        withProposalStep('service_load', () =>
          MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig')
        )
      ).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).toMatchObject({
        proposalStep: 'service_load',
        proposalServiceLoadPhase: 'sdk_load'
      });
    });

    it('finds the cold commitment by membership of the cold public key and inits a service with cold pubkey', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const walletAccount = { publicKey: 'acc-id', coldPublicKey: 'cold-pub' } as never;
      const loaded = makeMultisig();
      multisigClientConfig.load.mockResolvedValueOnce(loaded);
      mockFindOwnSignerCommitment.mockResolvedValueOnce('cold-commit-no-prefix');

      const signWordFn = jest.fn(async () => 'sig');
      const svc = await MultisigService.buildColdMultisigService(account, walletAccount, signWordFn);

      expect(mockFindOwnSignerCommitment).toHaveBeenCalledWith(account, 'cold-pub');
      // Not by position: an add rotation can put a hot key at any index.
      expect(mockGetSignerDetailsFromAccount).not.toHaveBeenCalled();
      expect(svc).toBeInstanceOf(MultisigService);
      // The service initialized via init forwards the COLD pubkey/commitment
      // (each prefixed with 0x) to the WalletSigner. We can't introspect that
      // directly here, so we assert load was called - proving init proceeded.
      expect(multisigClientConfig.load).toHaveBeenCalledWith('acc-id', expect.anything());
      // Endpoint is resolved per-account (here falling back to the stored value).
      expect(svc.guardianEndpoint).toBe('https://stored.guardian.test');
    });

    it('records the cold signer facts on the service, and on a Guardian authentication refusal while loading', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const walletAccount = { publicKey: 'acc-id', coldPublicKey: 'cold-pub', requiresHotKeyRotation: true } as never;
      const facts = { guardianSignerInSet: 'unknown', guardianSigningKey: 'cold', hotKeyRotationPending: 'yes' };
      multisigClientConfig.load.mockResolvedValueOnce(makeMultisig());
      const svc = await MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig');
      expect(svc.authFacts).toEqual(facts);
      const refusal = Object.assign(new Error('authentication failed for acc-id'), {
        name: 'GuardianHttpError',
        status: 401,
        code: 'authentication_failed'
      });
      multisigClientConfig.load.mockRejectedValueOnce(refusal);
      await expect(MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig')).rejects.toBe(
        refusal
      );
      expect(snapshotCrashDiagnostics(refusal)).toEqual(facts);
    });

    it('throws when the WalletAccount has no coldPublicKey', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const walletAccount = { publicKey: 'acc-id' } as never; // missing coldPublicKey
      const signWordFn = jest.fn(async () => 'sig');

      await expect(MultisigService.buildColdMultisigService(account, walletAccount, signWordFn)).rejects.toThrow(
        /missing coldPublicKey/
      );
      expect(multisigClientConfig.load).not.toHaveBeenCalled();
    });

    it('throws before init when the cold public key is not an on-chain signer', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const walletAccount = { publicKey: 'acc-id', coldPublicKey: 'cold-pub' } as never;
      mockFindOwnSignerCommitment.mockResolvedValueOnce(undefined);

      await expect(MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig')).rejects.toThrow(
        'Guardian account acc-id: the recovery (cold) key is not an on-chain signer of this account'
      );
      expect(multisigClientConfig.load).not.toHaveBeenCalled();
    });

    it('holds its commitment read and its init on the options a caller passes, and on the default hold otherwise', async () => {
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      const walletAccount = { publicKey: 'acc-id', coldPublicKey: 'cold-pub' } as never;
      const options = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-self-heal-init' };
      wasmLockOptionsSeen.length = 0;

      await MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig', options);
      await MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig');

      // Both holds the build takes: the cold-commitment read and `init`'s.
      expect(wasmLockOptionsSeen).toEqual([options, options, undefined, undefined]);
    });

    it('never reads mutable commitment or nonce fields from the pre-lock account handle', async () => {
      const toCommitment = jest.fn(() => ({ toHex: () => `0x${'11'.repeat(32)}` }));
      const nonce = jest.fn(() => ({ asInt: () => 5n }));
      const account = { id: () => ({ toString: () => 'acc-id' }), to_commitment: toCommitment, nonce } as never;
      const walletAccount = { publicKey: 'acc-id', coldPublicKey: 'cold-pub' } as never;
      mockFindOwnSignerCommitment.mockResolvedValueOnce('cold-commit');
      multisigClientConfig.load.mockResolvedValueOnce(undefined);

      const svc = await MultisigService.buildColdMultisigService(account, walletAccount, async () => 'sig');

      expect(toCommitment).not.toHaveBeenCalled();
      expect(nonce).not.toHaveBeenCalled();
      expect((svc as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot).toBeUndefined();
    });
  });

  describe('createReplaceHotKeyProposal', () => {
    // A Replace runs on the cold-bound service, whose request signer is the recovery key.
    const replaceFreshAccount = { kind: 'fresh-replace-account' };
    const replaceService = (multisig: unknown) =>
      new MultisigService(multisig as never, {} as never, 'https://x', { publicKey: '0xcoldpk' } as never);
    beforeEach(() => {
      // A test that fails before the recovery key read leaves its queued values behind.
      mockGetAccount.mockReset().mockResolvedValue(replaceFreshAccount);
      mockFindOwnSignerCommitment.mockReset().mockResolvedValue('cold-commit-no-prefix');
    });

    it('builds a single-proposal swap with target list [newHot, cold] from the commitment it is given', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;

      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommitnoprefix');
      const builtRequest = { kind: 'request' };
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: builtRequest,
        salt: { toHex: () => 'salt-hex' }
      });
      // Only the built request binds a block, so reading any other object leaves the proposal unbound.
      mockRequestBoundBlockNum.mockImplementationOnce(request => (request === builtRequest ? 4242 : undefined));

      const result = await service.createReplaceHotKeyProposal(account, '0xnewhotcommit');

      expect(mockRequestBoundBlockNum).toHaveBeenCalledTimes(1);
      expect(mockRequestBoundBlockNum.mock.calls[0]?.[0]).toBe(builtRequest);
      expect(mockFindOwnSignerCommitment).toHaveBeenCalledWith(replaceFreshAccount, '0xcoldpk');
      // Order preservation: newHot at index 0, cold at index 1.
      expect(mockBuildUpdateSignersTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        1,
        ['0xnewhotcommit', '0xcoldcommitnoprefix'],
        // `accountId` pinned: the builder commits the multisig auth args for it and
        // refuses a request that carries none.
        {
          accountId: 'acc-id',
          signatureScheme: 'ecdsa'
        }
      );
      expect(mockRequestBoundBlockNum).toHaveBeenCalledWith({ kind: 'request' });
      expect(mockExecuteForSummaryAtTip).toHaveBeenCalledWith(expect.anything(), 'acc-id', { kind: 'request' });
      // Proposal label is cosmetic; on-chain effect is dictated by targetSignerCommitments.
      expect(multisig.createProposal).toHaveBeenCalledWith(
        expect.any(Number),
        'base64-bytes',
        expect.objectContaining({
          proposalType: 'add_signer',
          targetThreshold: 1,
          targetSignerCommitments: ['0xnewhotcommit', '0xcoldcommitnoprefix'],
          saltHex: 'salt-hex',
          boundBlockNum: 4242
        })
      );
      expect(multisig.createProposal).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.anything(),
        expect.not.objectContaining({ chainAnchor: expect.anything() })
      );
      expect(result).toEqual({ kind: 'custom', id: SUMMARY_COMMITMENT });
    });

    it('authorizes the ECDSA replacement proposal with the existing Falcon recovery signer', async () => {
      const initialCommitment = `0x${'10'.repeat(32)}`;
      const guardianCommitment = `0x${'20'.repeat(32)}`;
      const oldHotCommitment = `0x${'30'.repeat(32)}`;
      const oldColdCommitment = `0x${'40'.repeat(32)}`;
      const newHotCommitment = `0x${'50'.repeat(32)}`;
      const newColdCommitment = `0x${'60'.repeat(32)}`;
      const terms = {
        guardianEndpoint: 'https://x',
        initialCommitment,
        guardianCommitment,
        oldSignerCommitments: [oldHotCommitment, oldColdCommitment],
        newHotCommitment,
        newColdCommitment,
        maxFee: '10000',
        targetScheme: 'ecdsa'
      } satisfies GuardianSignatureSwitchTerms & { targetScheme: 'ecdsa' };
      const multisig = makeMultisig({ threshold: 2 });
      const signer = new WalletSigner('11'.repeat(897), oldColdCommitment, async () => 'sig');
      const service = new MultisigService(multisig as never, serviceClient() as never, terms.guardianEndpoint, signer);
      const account = {
        to_commitment: () => ({ toHex: () => initialCommitment, free: () => {} })
      } as never;
      mockGetAccount.mockResolvedValue(account);
      mockFindOwnSignerCommitment.mockResolvedValue(oldColdCommitment);
      mockAccountInspectorFromAccount.mockReturnValue({
        ...ecdsaRead(terms.oldSignerCommitments),
        signers: terms.oldSignerCommitments.map(commitment => ({ commitment, scheme: 'falcon' })),
        guardianCommitment,
        threshold: 2
      });

      const network = getEffectiveNetworkName();
      setDocumentGuardians(network, [
        {
          id: 'test',
          name: 'Test Guardian',
          operatedBy: 'Test',
          location: 'Test',
          endpoint: terms.guardianEndpoint,
          falconWalletKeyAckCommitment: guardianCommitment
        }
      ]);
      try {
        await expect(service.createReplaceHotKeyProposal(account, newHotCommitment, terms)).resolves.toMatchObject({
          id: SUMMARY_COMMITMENT
        });
      } finally {
        setDocumentGuardians(network, undefined);
      }
      expect(mockBuildUpdateSignersTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        2,
        [
          { commitment: newHotCommitment, scheme: 'ecdsa' },
          { commitment: newColdCommitment, scheme: 'ecdsa' }
        ],
        { accountId: 'acc-id', signatureScheme: 'falcon' }
      );
      expect(multisig.createProposal).toHaveBeenCalledWith(
        expect.any(Number),
        'base64-bytes',
        expect.objectContaining({
          targetThreshold: 2,
          targetSignerCommitments: [newHotCommitment, newColdCommitment],
          targetSignerSchemes: ['ecdsa', 'ecdsa']
        })
      );
    });

    // After a revoke of the slot-0 device, `[hotA, cold, hotB]` re-packs to `[cold, hotB]`:
    // slot 1 is another device's hot key. The recovery key is found by membership, so the
    // Replace keeps it and drops the other device.
    it('keeps the recovery key when a revoke moved it off slot 1', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      mockSignerCommitments = ['0xcold', '0xhotb'];
      mockGetSignerDetailsFromAccount.mockResolvedValueOnce({ commitment: '0xhotb' });
      mockFindOwnSignerCommitment.mockImplementation(async (_account, publicKeyHex) =>
        publicKeyHex === '0xcoldpk' ? '0xcold' : undefined
      );
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: { kind: 'request' },
        salt: { toHex: () => 'salt-hex' }
      });
      mockRequestBoundBlockNum.mockReturnValueOnce(4242);

      await service.createReplaceHotKeyProposal(account, '0xnewhot');

      expect(mockBuildUpdateSignersTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        1,
        ['0xnewhot', '0xcold'],
        { accountId: 'acc-id', signatureScheme: 'ecdsa' }
      );
      expect(mockFindOwnSignerCommitment).toHaveBeenCalledWith(replaceFreshAccount, '0xcoldpk');
    });

    it('refuses before any build when the recovery key is in no signer slot', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      mockFindOwnSignerCommitment.mockResolvedValueOnce(undefined);

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhot')).rejects.toThrow(
        'the recovery (cold) key is not an on-chain signer'
      );
      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });

    it('fails with ProposalIdMismatchError when the id is not the commitment of the summary it sent', async () => {
      const otherId = `0x${'77'.repeat(32)}`;
      const multisig = makeMultisig({
        threshold: 1,
        createProposal: jest.fn(async () => ({ kind: 'custom', id: otherId, nonce: 7 }))
      });
      const service = replaceService(multisig);
      const abandonCandidate = stubAbandon(service);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: { kind: 'request' },
        salt: { toHex: () => 'salt-hex' }
      });
      mockRequestBoundBlockNum.mockReturnValueOnce(4242);

      const error: unknown = await service
        .createReplaceHotKeyProposal(account, '0xnewhotcommit')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ProposalIdMismatchError);
      expect(error).toMatchObject({ expectedId: SUMMARY_COMMITMENT, returnedId: otherId });
      expect(snapshotCrashDiagnostics(error)).toEqual({
        proposalStep: 'proposal_create',
        securityChange: 'replace-hot-key'
      });
      expect(multisig.signProposal).not.toHaveBeenCalled();
      expect(abandonCandidate).toHaveBeenCalledTimes(1);
      expect(abandonCandidate).toHaveBeenCalledWith(7, otherId);
    });

    it('labels the proposal with the store nonce plus one and creates it inside the build hold', async () => {
      let holdDuringCreate: object | null = null;
      const multisig = makeMultisig({
        threshold: 1,
        createProposal: jest.fn(async () => {
          holdDuringCreate = currentWasmHold;
          return { kind: 'custom', id: SUMMARY_COMMITMENT, nonce: 5 };
        })
      });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      mockAccountGet.mockResolvedValue({ nonce: () => ({ asInt: () => 4n }) });
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: { kind: 'request' },
        salt: { toHex: () => 'salt-hex' }
      });
      mockRequestBoundBlockNum.mockReturnValueOnce(4242);

      await service.createReplaceHotKeyProposal(account, '0xnewhotcommit');

      expect(multisig.createProposal).toHaveBeenCalledWith(5, 'base64-bytes', expect.anything());
      expect(holdDuringCreate).not.toBeNull();
    });

    it('a post-push verification failure abandons nonce 5 with the summary commitment', async () => {
      const error = new Error('Invalid proposal: bound block mismatch');
      const multisig = makeMultisig({ threshold: 1, createProposal: jest.fn(async () => Promise.reject(error)) });
      const service = replaceService(multisig);
      const abandonCandidate = stubAbandon(service);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      mockAccountGet.mockResolvedValue({ nonce: () => ({ asInt: () => 4n }) });
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: { kind: 'request' },
        salt: { toHex: () => 'salt-hex' }
      });
      mockRequestBoundBlockNum.mockReturnValueOnce(4242);

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toBe(error);

      expect(abandonCandidate).toHaveBeenCalledTimes(1);
      expect(abandonCandidate).toHaveBeenCalledWith(5, SUMMARY_COMMITMENT);
      expect(mockYieldWasmClientLock).toHaveBeenCalledTimes(1);
    });

    it('does not abandon a pre-push failure or a pending conflict', async () => {
      const refused = new Error('proposal refused');
      const pending = Object.assign(new Error('conflict_pending_delta'), {
        status: 409,
        code: 'conflict_pending_delta'
      });
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      for (const error of [refused, pending]) {
        const multisig = makeMultisig({ threshold: 1, createProposal: jest.fn(async () => Promise.reject(error)) });
        const service = replaceService(multisig);
        const abandonCandidate = stubAbandon(service);
        mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
        mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
          request: { kind: 'request' },
          salt: { toHex: () => 'salt-hex' }
        });
        mockRequestBoundBlockNum.mockReturnValueOnce(4242);

        await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toBe(error);

        expect(abandonCandidate).not.toHaveBeenCalled();
        expect(mockYieldWasmClientLock).not.toHaveBeenCalled();
      }
    });

    it('names a rejected replace-hot-key proposal creation but not its request build', async () => {
      const error = new Error('proposal refused');
      const multisig = makeMultisig({ threshold: 1, createProposal: jest.fn(async () => Promise.reject(error)) });
      const service = replaceService(multisig);
      const abandonCandidate = stubAbandon(service);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: { kind: 'request' },
        salt: { toHex: () => 'salt-hex' }
      });
      mockRequestBoundBlockNum.mockReturnValueOnce(4242);
      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toBe(error);
      expect(abandonCandidate).not.toHaveBeenCalled();
      expect(snapshotCrashDiagnostics(error)).toEqual({
        proposalStep: 'proposal_create',
        securityChange: 'replace-hot-key'
      });

      const buildError = new Error('request build failed');
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockBuildUpdateSignersTransactionRequest.mockRejectedValueOnce(buildError);
      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toBe(buildError);
      expect(snapshotCrashDiagnostics(buildError)).toEqual({});
    });

    // #788 follow-up: an eviction ABANDONS this flow rather than cancelling it -
    // the mutex belongs to a successor the instant the watchdog fires, so every
    // WASM call after a parking await would be a second borrow of a client
    // somebody else is inside. All three transitions here are pre-sign/pre-submit,
    // so stopping costs a user-visible retry and nothing else.
    const seedReplaceHotKeyCollaborators = () => {
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
    };

    it('stops before the request build when the hold is evicted during the client build', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      seedReplaceHotKeyCollaborators();
      evictDuringClientBuild = true;

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
      expect(mockExecuteForSummaryAtTip).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();

      // Falsifier: with the hold intact the same rotation goes through.
      evictDuringClientBuild = false;
      seedReplaceHotKeyCollaborators();
      await service.createReplaceHotKeyProposal(account, '0xnewhotcommit');
      expect(multisig.createProposal).toHaveBeenCalledTimes(1);
    });

    it('stops before the summary execution when the hold is evicted during the request build', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      seedReplaceHotKeyCollaborators();
      mockBuildUpdateSignersTransactionRequest.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return { request: { kind: 'request' }, salt: { toHex: () => 'salt-hex' } };
      });

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(mockExecuteForSummaryAtTip).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });

    it('stops before serializing when the hold is evicted during execution', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      seedReplaceHotKeyCollaborators();
      const summarySerialize = jest.fn(() => new Uint8Array([0xab]));
      const summaryToCommitment = jest.fn(() => ({ toHex: () => SUMMARY_COMMITMENT, free: () => {} }));
      mockExecuteForSummaryAtTip.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return { serialize: summarySerialize, toCommitment: summaryToCommitment, free: () => mockSummaryFree() };
      });

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      // The summary and salt are borrows of the client a successor now owns.
      expect(summarySerialize).not.toHaveBeenCalled();
      expect(summaryToCommitment).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });

    it('rejects with a trap from the commitment read without freeing the commitment', async () => {
      const trap = new WebAssembly.RuntimeError('unreachable');
      const commitmentFree = jest.fn(() => {
        throw new Error('freed after the trap');
      });
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => ({ toString: () => 'acc-id' }) } as never;
      seedReplaceHotKeyCollaborators();
      mockExecuteForSummaryAtTip.mockImplementationOnce(async () => ({
        serialize: () => new Uint8Array([0xab]),
        toCommitment: () => ({
          toHex: () => {
            throw trap;
          },
          free: commitmentFree
        }),
        free: () => mockSummaryFree()
      }));

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toBe(trap);
      expect(commitmentFree).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });

    it('adds the 0x prefix to a commitment given without one', async () => {
      // Defensive: not all commitment producers may prefix. We normalize.
      const multisig = makeMultisig({ threshold: 1 });
      const service = replaceService(multisig);
      const account = { id: () => 'acc-id' } as never;

      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldnoprefix');

      await service.createReplaceHotKeyProposal(account, 'newhotnoprefix');

      expect(mockBuildUpdateSignersTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        1,
        ['0xnewhotnoprefix', '0xcoldnoprefix'],
        // `accountId` pinned: the builder commits the multisig auth args for it and
        // refuses a request that carries none.
        {
          accountId: 'acc-id',
          signatureScheme: 'ecdsa'
        }
      );
    });

    // Built through `init` so the #904 cases need no casts: `Account.deserialize` and
    // `MultisigClient.load` are this file's stubs.
    const initRotationService = async (multisig: ReturnType<typeof makeMultisig>) => {
      mockAccountDeserialize.mockReturnValueOnce({ id: () => ({ toString: () => 'acc-id' }) });
      const account = Account.deserialize(new Uint8Array());
      multisigClientConfig.load.mockResolvedValueOnce(multisig);
      const service = await MultisigService.init(account, '0xcold-pub', '0xcoldcommit', async () => 'sig', 'https://x');
      return { service, account };
    };

    it('syncs the chain and adopts the guardian state before it builds, and reads the threshold after (#904)', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      // The adopt refreshes the loaded config from the adopted account.
      multisig.syncState.mockImplementationOnce(async () => {
        multisig.threshold = 2;
      });
      const { service, account } = await initRotationService(multisig);
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      wasmLockOptionsSeen.length = 0;

      await service.createReplaceHotKeyProposal(account, '0xnewhotcommit');

      expect(mockSyncState).toHaveBeenCalledTimes(1);
      expect(multisig.syncState).toHaveBeenCalledTimes(1);
      const chainSyncedAt = mockSyncState.mock.invocationCallOrder[0]!;
      const adoptedAt = multisig.syncState.mock.invocationCallOrder[0]!;
      const builtAt = mockBuildUpdateSignersTransactionRequest.mock.invocationCallOrder[0]!;
      expect(chainSyncedAt).toBeLessThan(adoptedAt);
      expect(adoptedAt).toBeLessThan(builtAt);
      // Both refresh holds are pure-sync holds on the sync ceiling (#777); the build
      // hold that follows names itself but stays on the default watchdog ceiling,
      // since it continues past the sync into a build and an execute.
      expect(wasmLockOptionsSeen.slice(0, 3)).toEqual([
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'replace-hot-key-sync' },
        { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-adopt' },
        { label: 'replace-hot-key-build' }
      ]);
      expect(mockBuildUpdateSignersTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        2,
        ['0xnewhotcommit', '0xcoldcommit'],
        expect.anything()
      );
    });

    it('builds on local state when the guardian refuses to import its state (#904)', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const multisig = makeMultisig({ threshold: 1 });
      multisig.syncState.mockRejectedValueOnce(
        new Error(
          'Refusing to overwrite local state: incoming nonce 4 equals local nonce 4 but commitments differ for account 0xabc'
        )
      );
      const { service, account } = await initRotationService(multisig);
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');

      await service.createReplaceHotKeyProposal(account, '0xnewhotcommit');

      expect(multisig.syncState).toHaveBeenCalledTimes(1);
      expect(multisig.createProposal).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('does not build when reading the guardian state fails for another reason (#904)', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const unreachable = Object.assign(new Error('GUARDIAN HTTP error 503: Service Unavailable'), { status: 503 });
      multisig.syncState.mockRejectedValueOnce(unreachable);
      const { service, account } = await initRotationService(multisig);

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toBe(unreachable);

      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });

    // The Guardian's verifier refuses a proposal with no bound block only after the push.
    it('refuses a request that carries no multisig auth args before executing it or pushing a proposal', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const { service, account } = await initRotationService(multisig);
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockRequestBoundBlockNum.mockReturnValueOnce(undefined);

      await expect(service.createReplaceHotKeyProposal(account, '0xnewhotcommit')).rejects.toMatchObject({
        name: 'UnboundGuardianRequestError',
        message: 'Guardian account acc-id: the update-signers request carries no multisig auth args'
      });

      expect(mockExecuteForSummaryAtTip).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });
  });

  describe('createAddHotKeyProposal', () => {
    const staleAccount = { id: () => ({ toString: () => 'acc-id' }) } as never;
    const freshAccount = { kind: 'fresh-account' };

    it('builds a proposal whose target list is the current set plus the new hot key, threshold unchanged', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      // The adopt refreshes the loaded config; the threshold is read after it.
      multisig.syncState.mockImplementationOnce(async () => {
        multisig.threshold = 2;
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      mockSignerCommitments = ['0xhot1', 'coldcommit', '0xhot2'];
      mockGetAccount.mockResolvedValueOnce(freshAccount);
      wasmLockOptionsSeen.length = 0;

      const result = await service.createAddHotKeyProposal(staleAccount, 'newhot');

      // The set comes from a fresh read after the sync and the adopt, not from the stale copy.
      expect(mockGetAccount).toHaveBeenCalledWith('acc-id');
      expect(mockGetSignerCommitmentsFromAccount).toHaveBeenCalledWith(freshAccount);
      expect(mockGetSignerCommitmentsFromAccount).not.toHaveBeenCalledWith(staleAccount);
      expect(mockBuildUpdateSignersTransactionRequest).toHaveBeenCalledWith(
        expect.anything(),
        2,
        ['0xhot1', '0xcoldcommit', '0xhot2', '0xnewhot'],
        { accountId: 'acc-id', signatureScheme: 'ecdsa' }
      );
      expect(wasmLockOptionsSeen).toContainEqual({ label: 'add-hot-key-build' });
      expect(multisig.createProposal).toHaveBeenCalledWith(
        expect.any(Number),
        'base64-bytes',
        expect.objectContaining({
          proposalType: 'add_signer',
          targetThreshold: 2,
          targetSignerCommitments: ['0xhot1', '0xcoldcommit', '0xhot2', '0xnewhot'],
          saltHex: 'salt-hex',
          boundBlockNum: 4242,
          requiredSignatures: 1,
          description: 'Add device (hot) signer'
        })
      );
      expect(multisig.getEffectiveThreshold).toHaveBeenCalledWith('add_signer');
      expect(result).toEqual({ kind: 'custom', id: SUMMARY_COMMITMENT });
    });

    it('refuses a new hot key that is already a signer, before it builds', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      mockSignerCommitments = ['0xhot1', '0xcold', '0xNEWHOT'];
      mockGetAccount.mockResolvedValueOnce(freshAccount);

      await expect(service.createAddHotKeyProposal(staleAccount, '0xnewhot')).rejects.toMatchObject({
        name: 'HotKeyAlreadySignerError'
      });
      expect(mockHasSignerCommitment).toHaveBeenCalledWith(freshAccount, '0xnewhot');
      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });

    it('refuses when the set already holds MAX_SIGNERS signers, and builds one below it', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      mockSignerCommitments = Array.from({ length: MAX_SIGNERS }, (_, i) => `0xsigner${i}`);
      mockGetAccount.mockResolvedValueOnce(freshAccount);

      const refusal = service.createAddHotKeyProposal(staleAccount, '0xnewhot');
      await expect(refusal).rejects.toBeInstanceOf(SignerSetFullError);
      await expect(refusal).rejects.toThrow(`it already has ${MAX_SIGNERS} signers`);
      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();

      // Falsifier: one signer fewer goes through, and the new key is the last of MAX_SIGNERS.
      mockSignerCommitments = mockSignerCommitments.slice(1);
      mockGetAccount.mockResolvedValueOnce(freshAccount);
      await service.createAddHotKeyProposal(staleAccount, '0xnewhot');
      const targets = mockBuildUpdateSignersTransactionRequest.mock.calls[0]?.[2];
      expect(Array.isArray(targets) ? targets.length : 0).toBe(MAX_SIGNERS);
    });

    it('refuses an account whose signer set cannot be read', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      mockSignerCommitments = [];
      mockGetAccount.mockResolvedValueOnce(freshAccount);

      await expect(service.createAddHotKeyProposal(staleAccount, '0xnewhot')).rejects.toThrow(
        'Account acc-id: its on-chain signer set cannot be read'
      );
      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
    });

    it('stops before it reads the signer set when the hold is evicted during the account read', async () => {
      const multisig = makeMultisig({ threshold: 1 });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      mockSignerCommitments = ['0xhot1', '0xcold'];
      mockGetAccount.mockImplementationOnce(async () => {
        currentWasmHold = null;
        return freshAccount;
      });

      await expect(service.createAddHotKeyProposal(staleAccount, '0xnewhot')).rejects.toMatchObject({
        name: 'WasmClientPoisonedError'
      });
      expect(mockGetSignerCommitmentsFromAccount).not.toHaveBeenCalled();
      expect(mockBuildUpdateSignersTransactionRequest).not.toHaveBeenCalled();
      expect(multisig.createProposal).not.toHaveBeenCalled();
    });
  });

  describe('sync de-duplication', () => {
    it('prioritizes a shared periodic sync when a submitted send joins it', async () => {
      let resolveSync: () => void = () => {};
      const syncState = jest.fn(
        () =>
          new Promise<void>(resolve => {
            resolveSync = resolve;
          })
      );
      const multisig = makeMultisig({ syncState });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      const first = service.sync({ reuseLocalAccount: true });
      expect(service.sync()).toBe(first);
      const { queueKind } = wasmLockOptionsSeen.at(-1) as WasmClientLockOptions;
      expect(typeof queueKind === 'function' && queueKind()).toBeUndefined();

      expect(service.sync({ postSubmit: true })).toBe(first);
      expect(typeof queueKind === 'function' && queueKind()).toBe('guardian-post-submit');

      await Promise.resolve();
      resolveSync();
      await first;
      expect(syncState).toHaveBeenCalledTimes(1);
      expect(syncState).toHaveBeenNthCalledWith(1, expect.any(Function));

      // After settling, a fresh call starts a new run.
      const third = service.sync();
      expect(third).not.toBe(first);
      const { queueKind: nextQueueKind } = wasmLockOptionsSeen.at(-1) as WasmClientLockOptions;
      expect(typeof nextQueueKind === 'function' && nextQueueKind()).toBeUndefined();
      await Promise.resolve();
      resolveSync();
      await third;
      expect(syncState).toHaveBeenCalledTimes(2);
      expect(syncState).toHaveBeenNthCalledWith(2);
    });

    it('forwards live multisig.account and hold checks through the syncState callback', async () => {
      const idHex = '0x1111';
      const commitHex = `0x${'12'.repeat(32)}`;
      const makeAccount = () => ({
        id: () => ({ toString: () => idHex, free: jest.fn() }),
        to_commitment: () => ({ toHex: () => commitHex, free: jest.fn() }),
        free: jest.fn()
      });
      const cached = makeAccount();
      const swapped = makeAccount();
      const readFullAccount = jest.fn().mockResolvedValue(swapped);
      const list = jest.fn();
      const previousImpl = mockAccountRefToSdk.getMockImplementation();
      mockAccountRefToSdk.mockImplementation(() => ({ toString: () => idHex, free: jest.fn() }));
      try {
        const multisig = makeMultisig({
          account: cached,
          syncState: jest.fn(async (readLocalAccount?: (...args: unknown[]) => Promise<unknown>) => {
            list.mockResolvedValueOnce([makeAccount()]);
            const reused = await readLocalAccount?.({ accounts: { list } }, cached, idHex, readFullAccount);
            expect(reused).toBe(cached);
            expect(list).toHaveBeenCalledTimes(1);
            expect(readFullAccount).not.toHaveBeenCalled();

            list.mockImplementationOnce(async () => {
              multisig.account = swapped as never;
              return [makeAccount()];
            });
            const picked = await readLocalAccount?.({ accounts: { list } }, cached, idHex, readFullAccount);
            expect(picked).toBe(swapped);
            expect(list).toHaveBeenCalledTimes(2);
            expect(readFullAccount).toHaveBeenCalledTimes(1);

            list.mockImplementationOnce(async () => {
              currentWasmHold = null;
              return [makeAccount()];
            });
            await expect(
              readLocalAccount?.({ accounts: { list } }, cached, idHex, readFullAccount)
            ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });
            expect(list).toHaveBeenCalledTimes(3);
            expect(readFullAccount).toHaveBeenCalledTimes(1);
            return { source: 'local' };
          })
        });
        const service = new MultisigService(multisig as never, {} as never, 'https://x');

        await service.sync({ reuseLocalAccount: true });
        expect(multisig.syncState).toHaveBeenCalledTimes(1);
      } finally {
        if (previousImpl) mockAccountRefToSdk.mockImplementation(previousImpl);
      }
    });

    it('frees the commitment Word handle in localAccountCommitment on success and skips free on a trap', async () => {
      const okFree = jest.fn();
      const multisig = makeMultisig({
        account: {
          to_commitment: () => ({ toHex: () => `0x${'ab'.repeat(32)}`, free: okFree })
        },
        syncState: jest.fn(async () => ({ source: 'local' }))
      });
      await new MultisigService(multisig as never, {} as never, 'https://x').sync();
      expect(okFree).toHaveBeenCalledTimes(1);

      const trapFree = jest.fn();
      const trap = new WebAssembly.RuntimeError('unreachable');
      const trappedMultisig = makeMultisig({
        account: {
          to_commitment: () => ({
            toHex: () => {
              throw trap;
            },
            free: trapFree
          })
        },
        syncState: jest.fn(async () => ({ source: 'local' }))
      });
      await expect(new MultisigService(trappedMultisig as never, {} as never, 'https://x').sync()).rejects.toBe(trap);
      expect(trapFree).not.toHaveBeenCalled();
    });

    it.each([
      new WebAssembly.RuntimeError('unreachable'),
      new WasmClientPoisonedError('watchdog'),
      new Error('Client terminated')
    ])('rethrows a trap or pipeline kill from localAccountCommitment during sync: %s', async error => {
      const multisig = makeMultisig({
        account: {
          to_commitment: () => {
            throw error;
          }
        },
        syncState: jest.fn(async () => ({ source: 'local' }))
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');

      await expect(service.sync()).rejects.toBe(error);
      expect(multisig.syncState).not.toHaveBeenCalled();
    });
  });

  describe('security-change proposal failures', () => {
    const accountId = 'mtst1qprivateaccount00';
    const hex = '0xabcdef1234';
    const amount = '987654321';
    const privateFailure = () => new Error(`fungible vault withdrawal account ${accountId} ${hex} amount ${amount}`);
    const expectClosedChange = (error: Error, securityChange: string) => {
      expect(error.message).toContain(accountId);
      expect(error.message).toContain(hex);
      expect(error.message).toContain(amount);
      const snapshot = snapshotCrashDiagnostics(error);
      expect(snapshot).toEqual({ proposalStep: 'proposal_create', securityChange });
      const reported = JSON.stringify(snapshot);
      expect(reported).not.toContain(accountId);
      expect(reported).not.toContain(hex);
      expect(reported).not.toContain(amount);
      expect(reported).not.toMatch(/0x[0-9a-f]/i);
    };

    it('names a rejected threshold update and leaves the account, hex and amount on the failure only', async () => {
      const error = privateFailure();
      const procedure = 'update_guardian';
      const multisig = makeMultisig({
        createUpdateProcedureThresholdProposal: jest.fn(async () => Promise.reject(error))
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(service.createUpdateProcedureThresholdProposal(procedure, 2)).rejects.toBe(error);
      expectClosedChange(error, 'update-procedure-threshold');
      expect(JSON.stringify(snapshotCrashDiagnostics(error))).not.toContain(procedure);
    });

    it('names a rejected guardian switch and leaves the account, hex and amount on the failure only', async () => {
      const error = privateFailure();
      const endpoint = 'https://private-new-guardian.example/rotate';
      const commitment = `0x${'ab'.repeat(32)}`;
      const multisig = makeMultisig({ createSwitchGuardianProposal: jest.fn(async () => Promise.reject(error)) });
      const service = new MultisigService(multisig as never, {} as never, 'https://old');
      guardianConfig.getPubkey.mockResolvedValueOnce({ commitment, pubkey: 'new-pubkey' });
      await expect(service.createSwitchGuardianProposal(endpoint)).rejects.toBe(error);
      expectClosedChange(error, 'switch-guardian');
      const reported = JSON.stringify(snapshotCrashDiagnostics(error));
      expect(reported).not.toContain(endpoint);
      expect(reported).not.toContain(commitment);
      expect(reported).not.toContain('private-new-guardian.example');
    });

    it('names a rejected key rotation and leaves the account, hex and amount on the failure only', async () => {
      const error = privateFailure();
      const hotCommitment = '0xnewhotcommit';
      const multisig = makeMultisig({
        threshold: 1,
        createProposal: jest.fn(async () => Promise.reject(error))
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x', {
        publicKey: '0xcoldpk'
      } as never);
      const account = { id: () => ({ toString: () => accountId }) } as never;
      mockGetAccount.mockResolvedValueOnce({ kind: 'fresh-account' });
      mockFindOwnSignerCommitment.mockResolvedValueOnce('coldcommit');
      mockBuildUpdateSignersTransactionRequest.mockResolvedValueOnce({
        request: { kind: 'request' },
        salt: { toHex: () => 'salt-hex' }
      });
      mockRequestBoundBlockNum.mockReturnValueOnce(4242);
      await expect(service.createReplaceHotKeyProposal(account, hotCommitment)).rejects.toBe(error);
      expectClosedChange(error, 'replace-hot-key');
      const reported = JSON.stringify(snapshotCrashDiagnostics(error));
      expect(reported).not.toContain(hotCommitment);
      expect(reported).not.toContain('coldcommit');
      expect(reported).not.toContain('salt-hex');
    });

    it('does not read a security change from the text of another proposal failure', async () => {
      const error = privateFailure();
      const multisig = makeMultisig({
        createConsumeNotesProposal: jest.fn(async () => Promise.reject(error))
      });
      const service = new MultisigService(multisig as never, {} as never, 'https://x');
      await expect(service.createConsumeNotesProposal([accountId])).rejects.toBe(error);
      const snapshot = snapshotCrashDiagnostics(error);
      expect(snapshot).toEqual({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'consume_notes',
        proposalCreateFamily: 'unmatched'
      });
      expect(snapshot).not.toHaveProperty('securityChange');
      const reported = JSON.stringify(snapshot);
      expect(reported).not.toContain(accountId);
      expect(reported).not.toContain(hex);
      expect(reported).not.toContain(amount);
    });
  });

  describe('accountCommitmentRelation diagnostics', () => {
    const LOCAL = `0x${'11'.repeat(32)}`;
    const GUARDIAN = `0x${'22'.repeat(32)}`;
    const CHAIN = `0x${'33'.repeat(32)}`;
    const ZERO = `0x${'00'.repeat(32)}`;

    beforeEach(() => {
      mockGetAccountDetails.mockReset();
      mockRpcFree.mockReset();
      guardianConfig.getCanonicalNonce = jest.fn();
    });

    it('classifies every closed commitment relation accurately and rejects malformed inputs', () => {
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: CHAIN,
          guardianCommitment: CHAIN.toUpperCase().slice(2),
          chainCommitment: CHAIN
        })
      ).toBe('matched_before_submit');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: LOCAL,
          guardianCommitment: CHAIN,
          chainCommitment: CHAIN
        })
      ).toBe('local_behind_chain');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: LOCAL,
          localNonce: 6n,
          guardianCommitment: CHAIN,
          guardianNonce: 5n,
          chainCommitment: CHAIN
        })
      ).toBe('unavailable');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: CHAIN,
          localNonce: 5n,
          guardianCommitment: GUARDIAN,
          guardianNonce: 5n,
          chainCommitment: CHAIN
        })
      ).toBe('guardian_behind_chain');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: CHAIN,
          localNonce: 6n,
          guardianCommitment: GUARDIAN,
          guardianNonce: 5n,
          chainCommitment: CHAIN
        })
      ).toBe('local_ahead_of_guardian');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: CHAIN,
          localNonce: 5n,
          guardianCommitment: GUARDIAN,
          guardianNonce: 6n,
          chainCommitment: CHAIN
        })
      ).toBe('unavailable');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: LOCAL,
          guardianCommitment: GUARDIAN,
          chainCommitment: CHAIN
        })
      ).toBe('both_behind_chain');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: LOCAL,
          guardianCommitment: CHAIN,
          chainCommitment: ZERO
        })
      ).toBe('unavailable');
      expect(
        classifyAccountCommitmentRelation({
          localCommitment: 'not-hex',
          guardianCommitment: CHAIN,
          chainCommitment: CHAIN
        })
      ).toBe('unavailable');
      expect(classifyAccountCommitmentRelation({ localCommitment: LOCAL, chainCommitment: CHAIN })).toBe('unavailable');
    });

    it('reads chain details and guardian canonical head without throwing or leaking handles', async () => {
      const detailsFree = jest.fn();
      const commitmentFree = jest.fn();
      mockGetAccountDetails.mockResolvedValueOnce({
        commitment: () => ({ toHex: () => CHAIN, free: commitmentFree }),
        free: detailsFree
      });
      const getCanonicalNonce = jest.fn(async () => ({ nonce: 7, commitment: CHAIN }));
      const multisig = makeMultisig({
        account: {
          to_commitment: () => ({ toHex: () => LOCAL }),
          nonce: () => ({ asInt: () => 6n })
        }
      });
      const service = new MultisigService(
        multisig as never,
        { guardianClient: { getCanonicalNonce } } as never,
        'https://old'
      );
      (service as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot = {
        localCommitment: LOCAL,
        localNonce: 6n
      };

      await expect(service.observeAccountCommitmentRelation()).resolves.toBe('local_behind_chain');
      expect(mockGetAccountDetails).toHaveBeenCalledTimes(1);
      expect(getCanonicalNonce).toHaveBeenCalledWith('acc-id');
      expect(commitmentFree).toHaveBeenCalledTimes(1);
      expect(detailsFree).toHaveBeenCalledTimes(1);
      expect(mockRpcFree).toHaveBeenCalledTimes(1);
    });

    it('falls back to unavailable when getAccountDetails or getCanonicalNonce fails', async () => {
      mockGetAccountDetails.mockRejectedValueOnce(new Error('rpc down'));
      const getCanonicalNonce = jest.fn(async () => ({ nonce: 7, commitment: CHAIN }));
      const service = new MultisigService(
        makeMultisig() as never,
        { guardianClient: { getCanonicalNonce } } as never,
        'https://old'
      );
      (service as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot = {
        localCommitment: LOCAL,
        localNonce: 6n
      };

      await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
      expect(mockRpcFree).toHaveBeenCalledTimes(1);
    });

    it('skips network reads when no pre-submit local commitment was captured', async () => {
      const getCanonicalNonce = jest.fn();
      const service = new MultisigService(
        makeMultisig() as never,
        { guardianClient: { getCanonicalNonce } } as never,
        'https://old'
      );

      await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
      expect(mockGetAccountDetails).not.toHaveBeenCalled();
      expect(getCanonicalNonce).not.toHaveBeenCalled();
    });

    it('frees the borrowed AccountId handle on success, sync throw, and timeout, and skips free on WASM trap', async () => {
      const prevAccountRef = mockAccountRefToSdk.getMockImplementation();
      const accountIdFree = jest.fn();
      mockAccountRefToSdk.mockImplementation((ref: string) => ({
        toString: () => `sdk(${ref})`,
        free: accountIdFree
      }));
      try {
        const detailsFree = jest.fn();
        const commitmentFree = jest.fn();
        mockGetAccountDetails.mockResolvedValueOnce({
          commitment: () => ({ toHex: () => CHAIN, free: commitmentFree }),
          free: detailsFree
        });
        const getCanonicalNonce = jest.fn(async () => ({ nonce: 7, commitment: CHAIN }));
        const service = new MultisigService(
          makeMultisig() as never,
          { guardianClient: { getCanonicalNonce } } as never,
          'https://old'
        );
        (service as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot = {
          localCommitment: LOCAL,
          localNonce: 6n
        };
        await expect(service.observeAccountCommitmentRelation()).resolves.toBe('local_behind_chain');
        expect(accountIdFree).toHaveBeenCalledTimes(1);
        expect(commitmentFree).toHaveBeenCalledTimes(1);
        expect(detailsFree).toHaveBeenCalledTimes(1);
        expect(mockRpcFree).toHaveBeenCalledTimes(1);

        // Synchronous throw from getAccountDetails still frees AccountId and RpcClient.
        accountIdFree.mockClear();
        mockRpcFree.mockClear();
        mockGetAccountDetails.mockImplementationOnce(() => {
          throw new Error('sync failure');
        });
        await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
        expect(accountIdFree).toHaveBeenCalledTimes(1);
        expect(mockRpcFree).toHaveBeenCalledTimes(1);

        // WASM trap skips freeing AccountId, commitment, details, and RpcClient.
        accountIdFree.mockClear();
        mockRpcFree.mockClear();
        const trapDetailsFree = jest.fn();
        const trapCommitFree = jest.fn();
        mockGetAccountDetails.mockResolvedValueOnce({
          commitment: () => ({
            toHex: () => {
              throw new WebAssembly.RuntimeError('unreachable');
            },
            free: trapCommitFree
          }),
          free: trapDetailsFree
        });
        await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
        expect(accountIdFree).not.toHaveBeenCalled();
        expect(trapCommitFree).not.toHaveBeenCalled();
        expect(trapDetailsFree).not.toHaveBeenCalled();
        expect(mockRpcFree).not.toHaveBeenCalled();

        // getCanonicalNonce rejection / malformed payload falls back to unavailable.
        mockGetAccountDetails.mockResolvedValueOnce({
          commitment: () => ({ toHex: () => CHAIN, free: jest.fn() }),
          free: jest.fn()
        });
        getCanonicalNonce.mockRejectedValueOnce(new Error('guardian down'));
        await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
      } finally {
        if (prevAccountRef) mockAccountRefToSdk.mockImplementation(prevAccountRef);
      }
    });

    it('defers rpc.free on timeout until settlement and discards results after a mid-request RPC URL change', async () => {
      const prevAccountRef = mockAccountRefToSdk.getMockImplementation();
      const accountIdFree = jest.fn();
      mockAccountRefToSdk.mockImplementation((ref: string) => ({
        toString: () => `sdk(${ref})`,
        free: accountIdFree
      }));
      mockGetEffectiveRpcUrl.mockImplementation(() => 'https://rpc-a.test');
      jest.useFakeTimers();
      try {
        let resolveLate: (value: unknown) => void = () => {};
        const lateDetailsFree = jest.fn();
        mockGetAccountDetails.mockImplementationOnce(
          () =>
            new Promise(resolve => {
              resolveLate = resolve;
            })
        );
        const getCanonicalNonce = jest.fn(async () => ({ nonce: 7, commitment: CHAIN }));
        const service = new MultisigService(
          makeMultisig() as never,
          { guardianClient: { getCanonicalNonce } } as never,
          'https://old'
        );
        (service as unknown as { preSubmitAccountSnapshot?: unknown }).preSubmitAccountSnapshot = {
          localCommitment: LOCAL,
          localNonce: 6n
        };

        const timedOut = service.observeAccountCommitmentRelation();
        await jest.advanceTimersByTimeAsync(5_001);
        await expect(timedOut).resolves.toBe('unavailable');
        expect(accountIdFree).toHaveBeenCalledTimes(1);
        expect(mockRpcFree).not.toHaveBeenCalled();

        resolveLate({ commitment: () => ({ toHex: () => CHAIN, free: jest.fn() }), free: lateDetailsFree });
        await jest.runAllTimersAsync();
        await Promise.resolve();
        await Promise.resolve();
        expect(lateDetailsFree).toHaveBeenCalledTimes(1);
        expect(mockRpcFree).toHaveBeenCalledTimes(1);

        // Mid-request RPC URL change returns unavailable while freeing handles.
        mockRpcFree.mockClear();
        const staleDetailsFree = jest.fn();
        mockGetAccountDetails.mockImplementationOnce(async () => {
          mockGetEffectiveRpcUrl.mockImplementation(() => 'https://rpc-b.test');
          return {
            commitment: () => ({ toHex: () => CHAIN, free: jest.fn() }),
            free: staleDetailsFree
          };
        });
        await expect(service.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
        expect(staleDetailsFree).toHaveBeenCalledTimes(1);
        expect(mockRpcFree).toHaveBeenCalledTimes(1);

        // Endpoint change between snapshot capture and observation returns unavailable without issuing RPC/Guardian calls.
        mockGetEffectiveRpcUrl.mockImplementation(() => 'https://rpc-a.test');
        mockGetAccountDetails.mockClear();
        getCanonicalNonce.mockClear();
        const customMultisig = makeMultisig({
          account: {
            to_commitment: () => ({ toHex: () => LOCAL }),
            nonce: () => ({ asInt: () => 6n })
          },
          signProposal: jest.fn(async () => ({ metadata: { proposalType: 'custom' } })),
          prepareCustomExecution: jest.fn(async () => ({
            transactionRequestBytes: new Uint8Array([1]),
            deltaBytes: new Uint8Array([2])
          }))
        });
        mockTransactionRequestDeserialize.mockReturnValueOnce({
          extendAdviceMap: jest.fn(() => 'extended-req-rpc-change')
        });
        const freshService = new MultisigService(
          customMultisig as never,
          { guardianClient: { getCanonicalNonce } } as never,
          'https://old'
        );
        await freshService.signAndCreateTransactionRequest('p-rpc-change', new Uint8Array([1]));
        mockGetEffectiveRpcUrl.mockImplementation(() => 'https://rpc-b.test');
        await expect(freshService.observeAccountCommitmentRelation()).resolves.toBe('unavailable');
        expect(mockGetAccountDetails).not.toHaveBeenCalled();
        expect(getCanonicalNonce).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
        mockGetEffectiveRpcUrl.mockReset();
        if (prevAccountRef) mockAccountRefToSdk.mockImplementation(prevAccountRef);
      }
    });
  });

  describe('proposeCheckedCustomRequest proposalCreate diagnostics', () => {
    const fakeNoteId = `0x${'ab'.repeat(32)}`;
    const fakeAddress = 'mm1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    const fakeAmount = '777666555';
    const fakeUrl = 'https://rpc.example.invalid/v1';

    it('records closed proposalCreateApi and proposalCreateFamily for non-shortfall custom proposal rejections without leaks', async () => {
      const slot = {
        packId: 'pack-diag-1',
        slotIndex: 0,
        noteId: fakeNoteId,
        faucetId: '0xf1',
        amount: fakeAmount,
        senderAccountId: fakeAddress,
        serialHex: `0x${'11'.repeat(32)}`,
        digestHex: `0x${'22'.repeat(32)}`,
        tag: 1,
        createdAtBlock: 10,
        reclaimHeight: 50
      };

      const cases: Array<{
        name: string;
        api: string;
        family: string;
        error: Error;
        run: (service: MultisigService) => Promise<unknown>;
      }> = [
        {
          name: 'createPswapCancelProposal',
          api: 'pswap_cancel',
          family: 'unmatched',
          error: new Error(`invalid custom note ${fakeNoteId} ${fakeAddress} amount=${fakeAmount} ${fakeUrl}`),
          run: service => {
            mockBuildPswapCancelRequest.mockResolvedValueOnce(new Uint8Array([4, 4, 7]));
            return service.createPswapCancelProposal(fakeNoteId, async () => {});
          }
        },
        {
          name: 'createPswapConsumeProposal',
          api: 'pswap_consume',
          family: 'sdk_request_build',
          error: new Error(`failed to build transaction request: ${fakeNoteId} ${fakeAddress} ${fakeUrl}`),
          run: service =>
            service.createPswapConsumeProposal(
              { noteId: fakeNoteId, fillAmount: 1n, creatorAccountId: fakeAddress },
              async () => {}
            )
        },
        {
          name: 'createClaimPacketConsumeProposal (consume)',
          api: 'claim_packet_consume',
          family: 'request_note_consumed',
          error: new Error(
            `failed to execute transaction: invalid transaction request: note with details commitment ${fakeNoteId} has already been consumed`
          ),
          run: service => {
            mockBuildClaimPacketConsumeRequest.mockResolvedValueOnce(new Uint8Array([5, 6, 7]));
            return service.createClaimPacketConsumeProposal([slot]);
          }
        },
        {
          name: 'createClaimPacketConsumeProposal (reclaim)',
          api: 'claim_packet_reclaim',
          family: 'empty_ignored_input_notes',
          error: new EmptyIgnoredInputNotesError(),
          run: service => {
            mockBuildClaimPacketConsumeRequest.mockResolvedValueOnce(new Uint8Array([5, 6, 7]));
            return service.createClaimPacketConsumeProposal([{ ...slot, isReclaim: true }]);
          }
        },
        {
          name: 'createCustomProposal',
          api: 'custom_proposal',
          family: 'unmatched',
          error: new Error(`invalid request ${fakeNoteId} ${fakeAddress} ${fakeUrl}`),
          run: service => service.createCustomProposal(new Uint8Array([1, 2, 3]))
        },
        {
          name: 'createRebasedCustomProposal (swap)',
          api: 'swap',
          family: 'unmatched',
          error: new Error(`invalid swap ${fakeNoteId} ${fakeAddress} ${fakeUrl}`),
          run: service => {
            mockTransactionRequestDeserialize.mockReturnValueOnce({
              expectedOutputOwnNotes: () => [],
              free: jest.fn()
            });
            mockFeeAwareRequestBuilder.mockResolvedValueOnce({
              withOwnOutputNotes: () => ({
                build: () => ({
                  serialize: () => new Uint8Array([9]),
                  expectedOutputOwnNotes: () => []
                })
              })
            });
            return service.createRebasedCustomProposal(new Uint8Array([1, 2, 3]), 'swap');
          }
        }
      ];

      for (const testCase of cases) {
        const createProposal = jest.fn(async () => Promise.reject(testCase.error));
        const service = new MultisigService(makeMultisig({ createProposal }) as never, {} as never, 'https://x');
        await expect(testCase.run(service)).rejects.toBe(testCase.error);
        const snapshot = snapshotCrashDiagnostics(testCase.error);
        expect(snapshot).toEqual({
          proposalStep: 'proposal_create',
          proposalCreateApi: testCase.api,
          proposalCreateFamily: testCase.family
        });
        const serialized = JSON.stringify(snapshot);
        for (const secret of [fakeNoteId, fakeAddress, fakeAmount, fakeUrl]) {
          expect(serialized).not.toContain(secret);
        }
      }
    });

    it('replaces a reused proposal_sign Error with custom proposal_create diagnostics', async () => {
      const reused = new Error(`invalid proposal ${fakeNoteId} ${fakeAddress}`);
      const signProposal = jest.fn(async () => Promise.reject(reused));
      const createProposal = jest.fn(async () => Promise.reject(reused));
      const service = new MultisigService(
        makeMultisig({ signProposal, createProposal }) as never,
        {} as never,
        'https://x'
      );
      await expect(service.signAndCreateTransactionRequest('p-reuse')).rejects.toBe(reused);
      expect(snapshotCrashDiagnostics(reused)).toHaveProperty('proposalStep', 'proposal_sign');

      mockBuildPswapCancelRequest.mockResolvedValueOnce(new Uint8Array([4, 4, 7]));
      await expect(service.createPswapCancelProposal(fakeNoteId, async () => {})).rejects.toBe(reused);
      expect(snapshotCrashDiagnostics(reused)).toEqual({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'pswap_cancel',
        proposalCreateFamily: 'unmatched'
      });
    });

    it('observes vault-shortfall rejections once via onReject and rebinds reused proposal_sign errors for send_p2id', async () => {
      const shortfallMessage = 'assertion failed with error code: 644413868907058392';
      mockObserveProposalCreateRejection.mockClear();

      // createConsumeNotesProposal
      const consumeErr = new Error(shortfallMessage);
      const consumeService = new MultisigService(
        makeMultisig({ createConsumeNotesProposal: jest.fn(async () => Promise.reject(consumeErr)) }) as never,
        {} as never,
        'https://x'
      );
      await expect(consumeService.createConsumeNotesProposal([fakeNoteId])).rejects.toBe(consumeErr);
      expect(mockObserveProposalCreateRejection).toHaveBeenCalledTimes(1);
      expect(snapshotCrashDiagnostics(consumeErr)).toMatchObject({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'consume_notes',
        proposalCreateFamily: 'vault_shortfall'
      });

      // createPswapConsumeProposal
      mockObserveProposalCreateRejection.mockClear();
      const pswapErr = new Error(shortfallMessage);
      const pswapService = new MultisigService(
        makeMultisig({ createProposal: jest.fn(async () => Promise.reject(pswapErr)) }) as never,
        {} as never,
        'https://x'
      );
      await expect(
        pswapService.createPswapConsumeProposal(
          { noteId: fakeNoteId, fillAmount: 1n, creatorAccountId: fakeAddress },
          async () => {}
        )
      ).rejects.toBe(pswapErr);
      expect(mockObserveProposalCreateRejection).toHaveBeenCalledTimes(1);
      expect(snapshotCrashDiagnostics(pswapErr)).toMatchObject({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'pswap_consume',
        proposalCreateFamily: 'vault_shortfall'
      });

      // createSendProposal vault shortfall (reusing a proposal_sign Error)
      mockObserveProposalCreateRejection.mockClear();
      const sendShortfall = new Error(shortfallMessage);
      const sendService = new MultisigService(
        makeMultisig({
          signProposal: jest.fn(async () => Promise.reject(sendShortfall)),
          createP2idProposal: jest.fn(async () => Promise.reject(sendShortfall))
        }) as never,
        {} as never,
        'https://x'
      );
      await expect(sendService.signAndCreateTransactionRequest('p-send-reuse')).rejects.toBe(sendShortfall);
      expect(snapshotCrashDiagnostics(sendShortfall)).toHaveProperty('proposalStep', 'proposal_sign');
      await expect(sendService.createSendProposal('rec', 'fauc', 1000n, 'Private' as never)).rejects.toBe(
        sendShortfall
      );
      expect(mockObserveProposalCreateRejection).toHaveBeenCalledTimes(1);
      expect(snapshotCrashDiagnostics(sendShortfall)).toMatchObject({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'send_p2id',
        proposalCreateFamily: 'vault_shortfall'
      });

      // createSendProposal non-shortfall also observes send_p2id and proposalCreateFamily
      mockObserveProposalCreateRejection.mockClear();
      const sendOther = new Error(
        'invalid recipient private-account 0xabcdef1234 amount 987654321 https://private-boundary.example/path'
      );
      const sendOtherService = new MultisigService(
        makeMultisig({ createP2idProposal: jest.fn(async () => Promise.reject(sendOther)) }) as never,
        {} as never,
        'https://x'
      );
      await expect(sendOtherService.createSendProposal('rec', 'fauc', 1000n, 'Private' as never)).rejects.toBe(
        sendOther
      );
      expect(mockObserveProposalCreateRejection).toHaveBeenCalledTimes(1);
      expect(snapshotCrashDiagnostics(sendOther)).toEqual({
        proposalStep: 'proposal_create',
        proposalCreateApi: 'send_p2id',
        proposalCreateFamily: 'unmatched'
      });
    });
  });
});
