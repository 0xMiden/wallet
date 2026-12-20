import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { accountRefToSdk } from 'lib/miden/sdk/helpers';
import { WASM_LOCK_SYNC_WATCHDOG_MS, WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { ensureSdkWasmReady, getRpcEndpoint } from 'lib/miden-chain/constants';
import { setDocumentGuardians } from 'lib/miden-chain/guardian-registry';
import type { WalletAccount } from 'lib/shared/types';

import {
  createDirectSwitchGuardianRequest,
  didDirectSwitchLand,
  directSwitchTriggerFor,
  finalizeDirectGuardianSwitch,
  isGuardianRefusal,
  isGuardianKeyMismatchRefusal,
  isGuardianRegistrationPreflightError,
  isGuardianStateOffChainRefusal,
  isGuardianUnreachableError,
  isHotKeyRotatedOutError,
  readChainAccountCommitment,
  readDirectSwitchCommitState,
  readLastSyncedVerdict,
  STATE_ON_CHAIN_POLL_MS,
  STATE_ON_CHAIN_WAIT_MS,
  waitForStateOnChain
} from './direct-switch';
import {
  GUARDIAN_RETRY_MAX_ATTEMPTS,
  isGuardianStateNotOnChain,
  markNewGuardianAnswer,
  NEW_GUARDIAN_PUBKEY_TIMEOUT_MS
} from './serialize';
import type { GuardianAccountProvider } from '../front/guardian-manager';

// ---------------------------------------------------------------------------
// Mocks. `direct-switch` reaches the WASM SDK, the offscreen proxy, the vault
// signer and the guardian HTTP client; every one of those is stubbed so the
// classifier, the signer-distinctness guard and the
// registration retry loop can be exercised as plain logic.
//
// `@openzeppelin/miden-multisig-client` resolves to the manual mock adjacent to
// node_modules, whose `isLikelyNetworkError` is the package's REAL heuristic —
// which is the point here: the classifier below has to hold against the actual
// substring matcher, not a stub.
// ---------------------------------------------------------------------------

// Mocked by the SAME specifier the source imports them under — a `lib/...`
// path here would leave the real module in the graph.
// Models hold OWNERSHIP, not just pass-through: every hold re-checks it after its
// parking awaits, so a lock mock with no hold would make each re-check a TypeError
// swallowed by the caller's catch, and a no-op assert would make the eviction cases
// below vacuous. A test evicts by pointing `currentWasmHold` at a successor's hold
// mid-callback, or by arming `evictDuringSync` for the commit-state read.
let currentWasmHold: object | null = null;
// Set by the tests that need the watchdog to land during the sync.
let evictDuringSync = false;
const wasmLockOptionsSeen: unknown[] = [];
const ownedWasmHold = async <T>(fn: (hold: object) => Promise<T>, options?: unknown): Promise<T> => {
  wasmLockOptionsSeen.push(options);
  const hold = {};
  currentWasmHold = hold;
  try {
    return await fn(hold);
  } finally {
    if (currentWasmHold === hold) currentWasmHold = null;
  }
};
const evictCurrentHold = () => {
  currentWasmHold = {};
};
const mockWithWasmClientLock = jest.fn(ownedWasmHold);
const mockGetMidenClient = jest.fn();
// `sync-lock` takes the lock through the `lib/...` alias, which the root manual mock would serve
// with a pass-through that drops the options; delegate it to the mock below.
jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => {
  // The real error class, so the code under test's poison classifiers see the
  // same shape production throws.
  const { WasmClientPoisonedError: PoisonError } = jest.requireActual('../sdk/wasm-client-poison');
  return {
    getMidenClient: () => mockGetMidenClient(),
    getCurrentWasmLockHold: () => currentWasmHold,
    // Re-implements the comparison against THIS mock's current hold - a no-op
    // stub would make the eviction test below vacuously green.
    assertWasmHoldCurrent: (hold: object | null, where: string) => {
      if (hold !== null && currentWasmHold === hold) return;
      throw new PoisonError('watchdog', new Error(`operation abandoned ${where}`));
    },
    withWasmClientLock: <T>(fn: (hold: object) => Promise<T>, options?: unknown) => mockWithWasmClientLock(fn, options)
  };
});

const mockProxySyncState = jest.fn(async () => {
  if (evictDuringSync) currentWasmHold = null;
});
const mockProxyGetAccount = jest.fn();
const mockProxyGetTransactionCommitState = jest.fn();
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: {
    syncState: () => mockProxySyncState(),
    getAccount: (...args: unknown[]) => mockProxyGetAccount(...args),
    getTransactionCommitState: (...args: unknown[]) => mockProxyGetTransactionCommitState(...args)
  }
}));

// The positional reader is only the fallback for a device key that does not derive.
const mockGetSignerDetails = jest.fn();
// The full on-chain signer set the membership check reads.
const mockGetSignerCommitments = jest.fn((..._args: unknown[]): string[] => []);
// `assertGuardianKeyCommitment` is kept REAL — it is pure string validation, and
// stubbing the guard that keeps wire data out of the transaction script would
// make these tests blind to exactly what it exists to stop.
jest.mock('./account', () => ({
  ...jest.requireActual('./account'),
  getSignerDetailsFromAccount: (...args: unknown[]) => mockGetSignerDetails(...args),
  getSignerCommitmentsFromAccount: (...args: unknown[]) => mockGetSignerCommitments(...args)
}));

// The shared native-HTTP double records each probe's verdict.
jest.mock('./native-http');
const { mockProbeVerdicts, resetMockProbes } =
  jest.requireMock<typeof import('./__mocks__/native-http')>('./native-http');

// `checkEndpointCommitment` reaches the network through `@openzeppelin/guardian-client`'s
// own HTTP client — a different class from the `miden-multisig-client` one mocked
// above — so it is stubbed at this boundary rather than through a fetch mock.
// Defaults to `'match'`: the post-commit registration path is the subject of most
// of these tests, and the guard is exercised explicitly by the ones below.
const mockCheckEndpointCommitment = jest.fn(async (_endpoint: string, _commitment: string) => 'match');
jest.mock('./operator-map', () => ({
  checkEndpointCommitment: (...args: [string, string]) => mockCheckEndpointCommitment(...args)
}));

// Only the key→commitment derivation is stubbed (it needs a real 33-byte secp256k1
// key, which these fixtures are not); `sameCommitment` stays REAL so the
// prefix/case normalization the allowlist check relies on is exercised rather
// than assumed. The stub mirrors production's shape: one commitment per key, so
// a different device's key derives a different commitment. This device's two
// keys derive the commitments the on-chain signer set holds (case aside).
const DEVICE_KEY_COMMITMENTS: Record<string, string> = { '0xhotpk': 'HOTCOMMITMENT', '0xcoldpk': 'COLDCOMMITMENT' };
const deviceKeyCommitment = async (publicKeyHex: string, _scheme?: string) =>
  DEVICE_KEY_COMMITMENTS[publicKeyHex] ?? `commitment-of-${publicKeyHex}`;
const mockCommitmentFromPublicKeyHex = jest.fn(deviceKeyCommitment);
jest.mock('lib/secure-hot-key/commitment', () => ({
  ...jest.requireActual('lib/secure-hot-key/commitment'),
  commitmentFromPublicKeyHex: (...args: [string, string?]) => mockCommitmentFromPublicKeyHex(...args)
}));

// Zero backoff so the retry loop runs at test speed — but through a spy, not a
// constant. The schedule's own arithmetic is covered by `serialize`'s suite;
// what belongs here is that the loop CONSULTS it, with the error it just caught
// and the attempt it just spent. A loop that sleeps a fixed interval instead
// retries a 429 under the cooldown the guardian just asked for and earns
// another one — while the rotation it is finalizing has already committed.
// The rest of the module stays real: the loop reads its attempt cap from it.
const mockRegisterBackoffMs = jest.fn((_error: unknown, _attempt: number) => 0);
// The pubkey-check deadline gets a value no other deadline here shares, so a test can tell which one bounds a call.
jest.mock('./serialize', () => ({
  ...jest.requireActual('./serialize'),
  guardianRegisterBackoffMs: (error: unknown, attempt: number) => mockRegisterBackoffMs(error, attempt),
  NEW_GUARDIAN_PUBKEY_TIMEOUT_MS: 45_000
}));

// Records its constructor arguments rather than being an inert `class {}`. What
// this signer is built WITH is the whole content of the fail-closed hot-signer
// fix: the commitment the membership guard checked has to be the commitment the
// request authenticates as, and an inert stub makes that assertion impossible —
// the value could be swapped back to the account read's slot 0 with the suite
// still green.
const walletSignerArgs: unknown[][] = [];
jest.mock('./signer', () => ({
  ...jest.requireActual('./signer'),
  WalletSigner: class {
    constructor(...args: unknown[]) {
      walletSignerArgs.push(args);
    }
  }
}));

// The direct-switch builders now commit fee conversion info, so they resolve the
// native asset id. Mocked here to keep this suite off the chain-reading path.
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: jest.fn().mockResolvedValue('mtst1aqmat9m63ctdsgz6xcyzpuprpulwk9vg_qruqqypuyph')
}));

// Only `accountRefToSdk` is stubbed: it parses bech32 through the wasm `Address`,
// which this suite's SDK mock does not provide. The module's other exports stay real.
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  // Models the real helper's contract: it takes any account ref (bech32 or hex) and the
  // caller reads HEX off it. `feeFaucetId` is a hex string, so a fake without a real
  // `toString` would silently yield '[object Object]' and assert nothing.
  accountRefToSdk: jest.fn((ref: string) => ({ toString: () => `0xhex(${ref})` }))
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveRpcUrl: () => 'https://rpc.test',
  getEffectiveNetworkName: () => 'devnet'
}));

// The landed commitment read builds its RpcClient on the effective endpoint; a stand-in object, so a
// test can tell the client was built with exactly what this returned.
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(async () => {}),
  getRpcEndpoint: jest.fn(() => ({ endpoint: 'https://rpc.test' }))
}));

// The advice map is the cryptographic payload of a direct switch — by the time
// the request is submitted it is the ONLY place the hot and cold signatures
// exist, and nothing downstream re-derives any of it. So `AdviceMap` stands in
// faithfully rather than as a tally of inserts: it is KEYED by word like the
// pinned `insert(key: Word, value: FeltArray): Felt[] | undefined`, so a second
// insert under the same key overwrites the first (and hands back what it
// displaced) instead of appending a second entry. A mock that only counted
// inserts would show two entries for a map that reaches the chain holding one
// signature against a threshold-2 procedure.
//
// `Poseidon2.hashElements` and `Word.fromHex` stay deterministic and injective
// over the hex fixtures here, so the tests recompute the key they EXPECT from
// this same identity instead of pinning an opaque digest — which is what keeps
// the preimage ORDER visible to an assertion.
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  AdviceMap: class {
    readonly entries = new Map<string, unknown[]>();
    insert(key: { hex: string }, value: { felts: unknown[] }): unknown[] | undefined {
      const previous = this.entries.get(key.hex);
      this.entries.set(key.hex, value.felts);
      return previous;
    }
  },
  FeltArray: class {
    constructor(readonly felts: unknown[]) {}
  },
  Poseidon2: { hashElements: (felts: { felts: string[] }) => ({ hex: felts.felts.join('|') }) },
  Signature: { deserialize: (bytes: Uint8Array) => ({ toPreparedSignature: () => [...bytes] }) },
  Word: { fromHex: (hex: string) => ({ hex, toFelts: () => [hex] }) },
  RpcClient: class {
    constructor(endpoint: unknown) {
      mockRpcClientBuiltWith(endpoint);
    }
    getAccountProof(...args: unknown[]): unknown {
      return mockGetAccountProof(...args);
    }
  }
}));
const mockRpcClientBuiltWith = jest.fn();
const mockGetAccountProof = jest.fn();

// A real `GET /pubkey` commitment is a 32-byte word. The switch paths validate
// that before it reaches the transaction script, so the fixture has to be a
// well-formed one.
const NEW_GUARDIAN_COMMITMENT = `0x${'ab'.repeat(32)}`;

const mockGuardianGetPubkey = jest.fn<Promise<{ commitment: string; pubkey?: string }>, []>(async () => ({
  commitment: NEW_GUARDIAN_COMMITMENT
}));
const mockGuardianConfigure = jest.fn();
const mockGuardianSetSigner = jest.fn();
jest.mock('@openzeppelin/miden-multisig-client', () => {
  const actual = jest.requireActual('@openzeppelin/miden-multisig-client');
  return {
    ...actual,
    GuardianHttpClient: class {
      getPubkey = (...args: unknown[]) => mockGuardianGetPubkey(...(args as []));
      configure = (...args: unknown[]) => mockGuardianConfigure(...args);
      setSigner = (...args: unknown[]) => mockGuardianSetSigner(...args);
    }
  };
});

const mockedMultisigClient = jest.requireMock('@openzeppelin/miden-multisig-client');
const mockedSdk = jest.requireMock('@miden-sdk/miden-sdk/lazy');

const FALCON_HOT_KEY = `0x${'a7'.repeat(897)}`;
const FALCON_COLD_KEY = `0x${'a8'.repeat(897)}`;
const FALCON_HOT_COMMITMENT = `0x${'17'.repeat(32)}`;
const FALCON_COLD_COMMITMENT = `0x${'18'.repeat(32)}`;
const FALCON_SIGNERS = [
  { commitment: FALCON_HOT_COMMITMENT, scheme: 'falcon' },
  { commitment: FALCON_COLD_COMMITMENT, scheme: 'falcon' }
];

function setupFalconAccount() {
  const commitments = FALCON_SIGNERS.map(signer => signer.commitment);
  mockGetSignerCommitments.mockReturnValue(commitments);
  mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue({
    numSigners: commitments.length,
    signerCommitments: commitments,
    signers: FALCON_SIGNERS,
    guardianScheme: 'ecdsa'
  });
  mockCommitmentFromPublicKeyHex.mockImplementation(async (key, scheme) => {
    if (scheme !== 'falcon') throw new Error('unexpected public key length');
    return key === FALCON_HOT_KEY ? FALCON_HOT_COMMITMENT : FALCON_COLD_COMMITMENT;
  });
  return walletAccount({ hotPublicKey: FALCON_HOT_KEY, coldPublicKey: FALCON_COLD_KEY });
}

// An `AccountInspector.fromAccount` read as multisig-client 0.19 reports it: every signer read ECDSA, as is the guardian.
const ecdsaRead = (signerCommitments: string[], numSigners = signerCommitments.length) => ({
  numSigners,
  signerCommitments,
  signers: signerCommitments.map(commitment => ({ commitment, scheme: 'ecdsa' })),
  guardianScheme: 'ecdsa'
});

// The multisig client's ECDSA auth-scheme prefix byte. `Signature.deserialize`
// dispatches on it, so it decides which curve the bytes behind it are read as.
const ECDSA_AUTH_SCHEME_ID = 1;

/** The advice map handed to the REBUILD — the one that would reach the chain. */
const submittedAdviceEntries = (): Map<string, number[]> =>
  mockedMultisigClient.buildUpdateGuardianTransactionRequest.mock.calls[1][2].signatureAdviceMap.entries;

/**
 * The key the source is supposed to derive for one signer, recomputed through
 * the mock's own hash identity: Poseidon2(signerCommitment ‖ txCommitment), in
 * that order. Recomputed rather than hard-coded so the ORDER is what is being
 * asserted — swap the two halves of the preimage and the transaction script
 * looks up a word the map does not hold, so both signatures are present and
 * neither is found.
 */
const expectedAdviceKey = (signerCommitmentHex: string, txCommitmentHex: string): string =>
  mockedSdk.Poseidon2.hashElements(
    new mockedSdk.FeltArray([
      ...mockedSdk.Word.fromHex(signerCommitmentHex).toFelts(),
      ...mockedSdk.Word.fromHex(txCommitmentHex).toFelts()
    ])
  ).hex;

const walletAccount = (overrides: Partial<WalletAccount> = {}): WalletAccount =>
  ({
    publicKey: '0xacct',
    hotPublicKey: '0xhotpk',
    coldPublicKey: '0xcoldpk',
    ...overrides
  }) as WalletAccount;

// The commitment of the state `sdkAccount` serializes, and a node proof that reports one.
const STATE_COMMITMENT = `0x${'5c'.repeat(32)}`;
const chainProof = (hex: string) => ({ accountCommitment: () => ({ toHex: () => hex }) });

const sdkAccount = {
  id: () => ({ toString: () => '0xacct-id' }),
  serialize: () => new Uint8Array([1, 2, 3]),
  to_commitment: () => ({ toHex: () => STATE_COMMITMENT }),
  nonce: () => ({ asInt: () => 1n })
};

beforeEach(() => {
  jest.clearAllMocks();
  walletSignerArgs.length = 0;
  resetMockProbes();
  currentWasmHold = null;
  evictDuringSync = false;
  wasmLockOptionsSeen.length = 0;
  mockWithWasmClientLock.mockImplementation(ownedWasmHold);
  mockGetMidenClient.mockResolvedValue({
    syncState: jest.fn(async () => {}),
    getAccount: jest.fn(async () => sdkAccount),
    client: { kind: 'web-client' }
  });
  mockCommitmentFromPublicKeyHex.mockImplementation(deviceKeyCommitment);
  mockProxySyncState.mockImplementation(async () => {
    if (evictDuringSync) currentWasmHold = null;
  });
  mockProxyGetAccount.mockResolvedValue(sdkAccount);
  // The node already holds the serialized state, spelled bare and upper case as a node read may differ from the
  // account's own.
  mockGetAccountProof.mockResolvedValue(chainProof(STATE_COMMITMENT.slice(2).toUpperCase()));
  mockGetSignerDetails.mockImplementation(async (_account: unknown, getCold: boolean) => ({
    commitment: getCold ? 'coldcommitment' : 'hotcommitment'
  }));
  mockGetSignerCommitments.mockReturnValue(['hotcommitment', 'coldcommitment']);
  mockGuardianGetPubkey.mockResolvedValue({ commitment: NEW_GUARDIAN_COMMITMENT });
  // The post-rotation account names the NEW operator's key, which is the state
  // `finalizeDirectGuardianSwitch` is entitled to push to it. Driven through the
  // real `getGuardianCommitmentFromAccount` and the real `checkEndpointCommitment`
  // (which reaches the `GuardianHttpClient` mock above), so the guard is exercised
  // rather than stubbed out.
  mockedMultisigClient.AccountInspector.getGuardianPublicKeyCommitment.mockReturnValue(NEW_GUARDIAN_COMMITMENT);
  mockCheckEndpointCommitment.mockImplementation(async () => 'match');
  // `0x`-prefixed on purpose: storage hands back prefixed hex while
  // getSignerDetailsFromAccount hands back bare, and the hot-membership check
  // has to see through that.
  mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(ecdsaRead(['0xhotcommitment', '0xcoldcommitment']));
  mockedMultisigClient.executeForSummaryAtTip.mockResolvedValue({
    toCommitment: () => ({ toHex: () => '0xtxcommitment' })
  });
  mockedMultisigClient.requestBoundBlockNum.mockReturnValue(4242);
  mockedMultisigClient.buildUpdateGuardianTransactionRequest.mockResolvedValue({
    request: { kind: 'update-guardian-request' },
    salt: { toHex: () => '0xsalt' }
  });
});

describe('isGuardianUnreachableError', () => {
  it.each([
    ['a fetch failure', new Error('Failed to fetch')],
    ['a DNS failure', new Error('getaddrinfo ENOTFOUND guardian.test')],
    ['a refused connection', new Error('connect ECONNREFUSED 127.0.0.1:3000')],
    ['a timeout', new Error('request timed out')],
    ['a 502 from a proxy', Object.assign(new Error('Bad Gateway'), { status: 502 })],
    ['a 500 from the operator', Object.assign(new Error('Internal Server Error'), { status: 500 })],
    ['a 599 edge status', Object.assign(new Error('weird'), { status: 599 })]
  ])('treats %s as the guardian being unreachable', (_label, error) => {
    expect(isGuardianUnreachableError(error)).toBe(true);
  });

  it.each([
    ['a 401 auth rejection', Object.assign(new Error('Unauthorized'), { status: 401 })],
    ['a 409 pending conflict', Object.assign(new Error('ConflictPendingDelta'), { status: 409 })],
    ['a 404 route miss', Object.assign(new Error('Not Found'), { status: 404 })],
    ['a 600 out-of-range status', Object.assign(new Error('nope'), { status: 600 })],
    ['a string status', Object.assign(new Error('nope'), { status: '503' })],
    ['a plain semantic error', new Error('guardian rejected the delta')],
    ['a non-object throw', 'boom'],
    ['null', null]
  ])('does not treat %s as unreachable', (_label, error) => {
    expect(isGuardianUnreachableError(error)).toBe(false);
  });

  // The reason this predicate checks the kill errors FIRST. Both mean "torn down
  // from outside, outcome unknown"; routing either to the fallback would trade a
  // coordinated proposal against a healthy guardian for a fresh on-chain write.
  // `OperationAbortedError` is the live hazard — its message carries the bare
  // token "aborted", which the package's real `isLikelyNetworkError` matches.
  it('does not treat a local offscreen kill as the guardian being unreachable', () => {
    const aborted = new OperationAbortedError('op-1', 'deadline');

    expect(aborted.message).toContain('aborted');
    expect(mockedMultisigClient.isLikelyNetworkError(aborted)).toBe(true);
    expect(isGuardianUnreachableError(aborted)).toBe(false);
  });

  it('does not treat a local offscreen kill wrapped in another error as the guardian being unreachable (#1313)', () => {
    const error = Object.assign(new Error('proposal request aborted'), {
      cause: new OperationAbortedError('op-1', 'deadline')
    });

    expect(mockedMultisigClient.isLikelyNetworkError(error)).toBe(true);
    expect(isGuardianUnreachableError(error)).toBe(false);
  });

  it('does not treat a WASM lock eviction as the guardian being unreachable', () => {
    expect(isGuardianUnreachableError(new WasmClientPoisonedError('watchdog'))).toBe(false);
    expect(isGuardianUnreachableError(new WasmClientPoisonedError('realm-error', new Error('unreachable')))).toBe(
      false
    );
  });

  // The status is checked BEFORE the message heuristic, and the message is never
  // consulted once a status is present. `GuardianHttpError`'s message
  // interpolates the HTTP reason phrase and the response body's `message`, both
  // of which the operator chooses — so a message-first order would let a
  // reachable guardian declare ITSELF unreachable and collect an on-chain
  // rotation the user never asked for.
  it.each([
    ['a reason phrase', Object.assign(new Error('GUARDIAN HTTP error 403: connection reset by peer'), { status: 403 })],
    [
      'a response body',
      Object.assign(new Error('GUARDIAN HTTP error 409: Conflict - dns lookup aborted'), { status: 409 })
    ]
  ])('ignores network-sounding text in %s when the guardian answered with a status', (_label, error) => {
    // The bare heuristic DOES match — the status check is the only thing
    // standing between this error and a fresh on-chain write.
    expect(mockedMultisigClient.isLikelyNetworkError(error)).toBe(true);
    expect(isGuardianUnreachableError(error)).toBe(false);
  });

  // A 5xx still wins on the status alone, even when the text says nothing.
  it('treats a 503 with no network-sounding text as unreachable', () => {
    const error = Object.assign(new Error('GUARDIAN HTTP error 503: Service Unavailable'), { status: 503 });

    expect(mockedMultisigClient.isLikelyNetworkError(error)).toBe(false);
    expect(isGuardianUnreachableError(error)).toBe(true);
  });

  // The other door the response body can come through: the client calls
  // `response.json()` on any 2xx, and V8 embeds the offending body prefix in the
  // `SyntaxError` message — which carries NO status, so the status guard above
  // does not apply and the text would reach the heuristic. It decides in both
  // directions, and the likelier direction is the damaging one: a captive-portal
  // or CDN interstitial (`<html>502…`) misses every token, so a genuinely dead
  // operator would read as reachable and the fallback would never fire.
  it.each([
    ['a CDN interstitial', new SyntaxError('Unexpected token \'<\', "<html><body>502 Bad Gateway" is not valid JSON')],
    ['an empty body', new SyntaxError('Unexpected end of JSON input')],
    ['a body chosen to match the heuristic', new SyntaxError('Unexpected token \'c\', "connection reset by peer"')]
  ])('treats a 2xx whose body is not JSON as unreachable (%s)', (_label, error) => {
    expect(isGuardianUnreachableError(error)).toBe(true);
  });

  it('classifies a non-JSON body structurally, not by what the body says', () => {
    // The interstitial case above is the one the heuristic gets WRONG, so pin
    // that the verdict does not come from the text.
    const interstitial = new SyntaxError('Unexpected token \'<\', "<html><body>502 Bad Gateway" is not valid JSON');
    expect(mockedMultisigClient.isLikelyNetworkError(interstitial)).toBe(false);
    expect(isGuardianUnreachableError(interstitial)).toBe(true);
  });
});

describe('directSwitchTriggerFor', () => {
  it.each([
    ['a 401 auth rejection', Object.assign(new Error('Unauthorized'), { status: 401 })],
    ['a 403', Object.assign(new Error('Forbidden'), { status: 403 })],
    ['a 409 pending conflict', Object.assign(new Error('ConflictPendingDelta'), { status: 409 })],
    ['a 429', Object.assign(new Error('Too Many Requests'), { status: 429 })]
  ])('starts the direct switch on %s, as a refusal', (_label, error) => {
    expect(isGuardianRefusal(error)).toBe(true);
    expect(directSwitchTriggerFor(error)).toBe('refused the request');
  });

  it('keeps the more specific reason for a released account and for an unreachable operator', () => {
    const released = Object.assign(new Error('released'), { status: 409, code: 'account_released' });
    expect(directSwitchTriggerFor(released)).toBe('cannot co-sign for this account');
    expect(directSwitchTriggerFor(Object.assign(new Error('Bad Gateway'), { status: 502 }))).toBe('unreachable');
  });

  it.each([
    ['an error with no status', new Error('proposal refused')],
    ['a rejected signature prompt', new Error('User rejected the request')],
    ['a success status', Object.assign(new Error('odd'), { status: 200 })],
    ['a redirect status', Object.assign(new Error('odd'), { status: 302 })]
  ])('does not start the direct switch on %s', (_label, error) => {
    expect(isGuardianRefusal(error)).toBe(false);
    expect(directSwitchTriggerFor(error)).toBeUndefined();
  });

  it.each([
    ['a marked 403', Object.assign(new Error('Forbidden'), { status: 403 })],
    ['a marked 429', Object.assign(new Error('Too Many Requests'), { status: 429 })]
  ])('does not start the direct switch on %s from the new Guardian', (_label, error) => {
    markNewGuardianAnswer(error);
    expect(isGuardianRefusal(error)).toBe(false);
    expect(directSwitchTriggerFor(error)).toBeUndefined();
  });

  // A marked error is the new Guardian's answer. Its account-scoped code must not read as the outgoing
  // Guardian being unable to co-sign, so only a marked unreachable error has a trigger.
  it.each([
    ['a marked 404 data_unavailable', { status: 404, code: 'data_unavailable' }],
    ['a marked 404 account_not_found', { status: 404, code: 'account_not_found' }],
    ['a marked 409 account_released', { status: 409, code: 'account_released' }]
  ])('does not start the direct switch on %s from the new Guardian', (_label, shape) => {
    const error = Object.assign(new Error('new guardian answer'), shape);
    markNewGuardianAnswer(error);
    expect(directSwitchTriggerFor(error)).toBeUndefined();
  });

  it('keeps the unreachable verdict for a marked network failure', () => {
    const error = new Error('Failed to fetch');
    markNewGuardianAnswer(error);
    expect(directSwitchTriggerFor(error)).toBe('unreachable');
  });

  it('keeps the unreachable verdict for a marked 503 and the refusal for an unmarked 403', () => {
    const marked = Object.assign(new Error('Service Unavailable'), { status: 503 });
    markNewGuardianAnswer(marked);
    expect(directSwitchTriggerFor(marked)).toBe('unreachable');
    expect(directSwitchTriggerFor(Object.assign(new Error('Forbidden'), { status: 403 }))).toBe('refused the request');
  });

  it('does not read a local kill that carries a status as a refusal', () => {
    const poison = Object.assign(new WasmClientPoisonedError('watchdog'), { status: 401 });
    expect(isGuardianRefusal(poison)).toBe(false);
    expect(directSwitchTriggerFor(poison)).toBeUndefined();
  });
});

describe('createDirectSwitchGuardianRequest', () => {
  // Hot and cold sign DIFFERENT bytes, keyed by the pubkey the vault is asked to
  // sign with. One shared signature string would make the two advice values
  // byte-identical, and folding the hot signature in where the cold one belongs
  // — a map that satisfies neither signer nor the threshold — would then be
  // invisible to every assertion below. Even-length hex, because `hexToBytes`
  // rejects an odd-length signature outright.
  const HOT_SIGNATURE = '0xa1b2c3';
  const COLD_SIGNATURE = '0xd4e5f6';
  const signWord = jest.fn(async (pubkey: string) => (pubkey === 'coldpk' ? COLD_SIGNATURE : HOT_SIGNATURE));

  it('builds the signed rebuild at the block the summary binds', async () => {
    const request = await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    expect(request).toEqual({ kind: 'update-guardian-request' });
    // Rebuilt with the SAME salt as the executed-for-summary request, plus the
    // signature advice — that identity is what keeps the rebuilt request's
    // commitment equal to the one hot and cold signed.
    const rebuild = mockedMultisigClient.buildUpdateGuardianTransactionRequest.mock.calls[1];
    expect(rebuild[2].salt).toEqual({ hex: '0xsalt', toFelts: expect.any(Function) });
    expect(signWord).toHaveBeenCalledWith('hotpk', '0xtxcommitment');
    expect(signWord).toHaveBeenCalledWith('coldpk', '0xtxcommitment');
  });

  // `parseInt('zz', 16)` is `NaN`, and a `Uint8Array` store coerces that to `0`.
  // Without a charset check a malformed nibble anywhere in the signature would
  // silently become a zero byte, and the rotation would spend a real on-chain
  // write to earn an opaque authorization failure. Neither caller can emit
  // non-hex today, which is the reason this has to fail loudly if one starts to
  // rather than the reason not to check.
  it('refuses a signature carrying non-hex rather than zero-filling it', async () => {
    const bogus = jest.fn(async () => '0xzz');

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', bogus)
    ).rejects.toThrow('Invalid hex string');
  });

  it('still refuses an odd-length signature', async () => {
    const bogus = jest.fn(async () => '0xabc');

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', bogus)
    ).rejects.toThrow('Invalid hex string length');
  });

  // Everything that decides whether the rotation is AUTHORIZED lives in the
  // advice map, and nothing downstream checks any of it: the transaction is
  // proved and submitted with whatever words are in there. One entry per
  // on-chain signer, each keyed by Poseidon2(signerCommitment ‖ txCommitment) —
  // get either half of that preimage, or its order, wrong and the
  // `update_guardian` script looks up a word the map does not hold, so the
  // threshold-2 authorization fails on chain with both signatures sitting right
  // there.
  it('folds one advice entry per signer, keyed by Poseidon2(signerCommitment ‖ txCommitment)', async () => {
    await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    const hotKey = expectedAdviceKey('0xhotcommitment', '0xtxcommitment');
    const coldKey = expectedAdviceKey('0xcoldcommitment', '0xtxcommitment');
    expect(hotKey).not.toBe(coldKey);
    expect([...submittedAdviceEntries().keys()]).toEqual([hotKey, coldKey]);
    // Two entries because the two keys are DISTINCT, not because two inserts
    // ran: the map is keyed by word, so a cold entry keyed by the hot
    // commitment collapses onto it and a threshold-2 transaction is submitted
    // holding one signature.
    expect(submittedAdviceEntries().size).toBe(2);
  });

  // The values are the signatures themselves, each prefixed with the auth-scheme
  // byte `Signature.deserialize` dispatches on — announce the wrong scheme and
  // the bytes behind it are decoded against a different curve. And each has to
  // sit under ITS OWN signer's key: a map carrying the hot signature twice
  // satisfies neither signer, however well-formed it looks.
  it("stores each signer's own ECDSA-prefixed signature under that signer's key", async () => {
    await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    const entries = submittedAdviceEntries();
    expect(entries.get(expectedAdviceKey('0xhotcommitment', '0xtxcommitment'))).toEqual([
      ECDSA_AUTH_SCHEME_ID,
      0xa1,
      0xb2,
      0xc3
    ]);
    expect(entries.get(expectedAdviceKey('0xcoldcommitment', '0xtxcommitment'))).toEqual([
      ECDSA_AUTH_SCHEME_ID,
      0xd4,
      0xe5,
      0xf6
    ]);
  });

  it('uses both Falcon Wallet signatures while installing an ECDSA Guardian', async () => {
    const account = setupFalconAccount();
    const signFalcon = jest.fn(async (key: string) =>
      key === FALCON_HOT_KEY.slice(2) ? HOT_SIGNATURE : COLD_SIGNATURE
    );

    setDocumentGuardians('devnet', [
      {
        id: 'test-guardian',
        name: 'Test Guardian',
        operatedBy: 'Test operator',
        location: 'Test location',
        endpoint: 'https://new.guardian.test',
        falconWalletKeyAckCommitment: NEW_GUARDIAN_COMMITMENT
      }
    ]);
    try {
      await createDirectSwitchGuardianRequest(account, 'https://new.guardian.test', signFalcon);
    } finally {
      setDocumentGuardians('devnet', undefined);
    }

    const entries = submittedAdviceEntries();
    expect(entries.get(expectedAdviceKey(FALCON_HOT_COMMITMENT, '0xtxcommitment'))).toEqual([2, 0xa1, 0xb2, 0xc3]);
    expect(entries.get(expectedAdviceKey(FALCON_COLD_COMMITMENT, '0xtxcommitment'))).toEqual([2, 0xd4, 0xe5, 0xf6]);
    expect(mockGuardianGetPubkey).toHaveBeenCalledWith('ecdsa');
    expect(
      mockedMultisigClient.buildUpdateGuardianTransactionRequest.mock.calls.map((call: unknown[]) => call[2])
    ).toEqual([
      expect.objectContaining({ signatureScheme: 'ecdsa' }),
      expect.objectContaining({ signatureScheme: 'ecdsa' })
    ]);
  });

  it('refuses an unqualified destination before preparing Falcon recovery effects', async () => {
    const account = setupFalconAccount();

    await expect(createDirectSwitchGuardianRequest(account, 'https://new.guardian.test', signWord)).rejects.toThrow(
      /support Falcon|qualified/i
    );
    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  // `getPubkey()` with no argument omits the `?scheme=` query entirely, and the
  // guardian answers with its DEFAULT scheme's key — which this flow then
  // installs on-chain as the account's guardian. The rotation commits, the new
  // operator registers happily, and the account only discovers it holds a key
  // its guardian cannot co-sign with on the next transaction.
  it('asks the new guardian for its ECDSA key specifically', async () => {
    await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    expect(mockGuardianGetPubkey).toHaveBeenCalledWith('ecdsa');
  });

  it('builds and rebuilds ECDSA auth args on the supplied client with the same bound block and salt', async () => {
    const summaryRequest = { kind: 'update-guardian-request' };
    mockedMultisigClient.buildUpdateGuardianTransactionRequest.mockResolvedValueOnce({
      request: summaryRequest,
      salt: { toHex: () => '0xsalt' }
    });
    // Only the built request binds a block, so reading the rebuild or any other object pins none.
    mockedMultisigClient.requestBoundBlockNum.mockImplementationOnce((request: unknown) =>
      request === summaryRequest ? 4242 : undefined
    );

    await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    expect(mockedMultisigClient.requestBoundBlockNum).toHaveBeenCalledTimes(1);
    expect(mockedMultisigClient.requestBoundBlockNum.mock.calls[0][0]).toBe(summaryRequest);
    const [summaryBuild, rebuild] = mockedMultisigClient.buildUpdateGuardianTransactionRequest.mock.calls;
    expect(summaryBuild[2]).toEqual({
      accountId: '0xacct-id',
      signatureScheme: 'ecdsa'
    });
    // The auth args bind a block, so the rebuild pins the one the request
    // binds rather than taking whatever the store synced to while the vault signed.
    expect(rebuild[2]).toEqual({
      accountId: '0xacct-id',
      boundBlockNum: 4242,
      salt: { hex: '0xsalt', toFelts: expect.any(Function) },
      signatureAdviceMap: expect.anything(),
      signatureScheme: 'ecdsa'
    });
    // The SALT is what has to agree across the two calls now: the builder declares it
    // and miden-client commits `hash(CONVERSION_INFO || SALT)` from it, so a salt that
    // differed between build and rebuild would change the auth arg and invalidate the
    // signatures -- the same failure mode this guards for scheme and endpoint. The
    // faucet is no longer a caller input; it comes from the bound block.
    expect(rebuild[2].salt).toEqual(summaryBuild[2].salt ?? rebuild[2].salt);
    expect(mockedMultisigClient.executeForSummaryAtTip).toHaveBeenCalledWith(
      expect.anything(),
      '0xacct-id',
      expect.anything()
    );
  });

  it('refuses a request that carries no multisig auth args, before executing it', async () => {
    mockedMultisigClient.requestBoundBlockNum.mockReturnValueOnce(undefined);

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('carries no multisig auth args');
    expect(mockedMultisigClient.executeForSummaryAtTip).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  // Hot and cold must be DISTINCT on-chain signers. If they ever resolve to the
  // same commitment, the two advice entries would collide on one Poseidon2 key
  // and the map would hold ONE signature, failing the threshold-2
  // `update_guardian` on-chain instead of here.
  it('refuses to build when hot and cold resolve to the same signer commitment', async () => {
    mockGetSignerCommitments.mockReturnValue(['the-only-signer']);
    mockCommitmentFromPublicKeyHex.mockResolvedValue('the-only-signer');

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('same on-chain signer commitment for hot and cold');
    // Nothing was signed, so no vault prompt was spent on a doomed build.
    expect(signWord).not.toHaveBeenCalled();
  });

  it('refuses an account missing either on-device key', async () => {
    await expect(
      createDirectSwitchGuardianRequest(walletAccount({ coldPublicKey: undefined }), 'https://g.test', signWord)
    ).rejects.toThrow('missing hotPublicKey/coldPublicKey');
  });

  // The commitment is the only field that reaches the chain, and both device keys
  // sign to install it — so an operator that declares one key and holds another
  // gets an account it can never co-sign for, silently. When the response carries
  // the public key, the two are checkable against each other.
  it('refuses a new guardian whose declared commitment does not match the key it returned', async () => {
    mockGuardianGetPubkey.mockResolvedValue({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: '0xoperatorkey' });
    mockCommitmentFromPublicKeyHex.mockResolvedValue(`0x${'9'.repeat(64)}`);

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('does not match the public key');
    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  it('proceeds when the declared commitment and the returned key agree', async () => {
    mockGuardianGetPubkey.mockResolvedValue({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: '0xoperatorkey' });
    // Keyed, not blanket: the same helper also derives THIS DEVICE's hot
    // commitment for the on-chain-slot check below, and a blanket resolve would
    // make the operator's answer stand in for the device's key too.
    mockCommitmentFromPublicKeyHex.mockImplementation(async (publicKeyHex: string) =>
      publicKeyHex === '0xoperatorkey' ? NEW_GUARDIAN_COMMITMENT : deviceKeyCommitment(publicKeyHex)
    );

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).resolves.toBeDefined();
  });

  // The advice entry files this device's signature under the on-chain signer its
  // key commits to. If another device rotated the hot key out, no slot holds the
  // key this device signs from — so on-chain recovery would yield a key no slot
  // names and `update_guardian` would refuse as unauthorized, after the build,
  // the proving and two vault prompts, with no requeue and no Retry.
  // `finalizeDirectGuardianSwitch` already refuses the same device up front; this
  // is the same comparison one step earlier, where it still costs nothing.
  it('refuses when no on-chain signer holds this device hot key', async () => {
    mockCommitmentFromPublicKeyHex.mockImplementation(async (publicKeyHex: string) =>
      publicKeyHex === '0xhotpk' ? 'a-different-devices-hot-commitment' : deviceKeyCommitment(publicKeyHex)
    );

    const error = await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord).catch(
      (e: unknown) => e
    );

    expect(isHotKeyRotatedOutError(error)).toBe(true);
    expect(error).toMatchObject({ hotPublicKey: '0xhotpk', onChainHotCommitment: 'hotcommitment' });
    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  // N hot keys: `[hot_dev1, cold, hot_dev2]`. This device is dev2, so its hot key
  // sits at slot 2, not slot 0. Membership decides: it is not rotated out, and
  // each signature is filed under the device's own slot.
  it('signs with the device hot key at slot 2 of the signer set and is not rotated out', async () => {
    mockGetSignerCommitments.mockReturnValue(['0xotherdevicehot', '0xcoldcommitment', '0xhotcommitment']);

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).resolves.toBeDefined();

    expect(signWord).toHaveBeenCalledTimes(2);
    expect(mockGetSignerDetails).not.toHaveBeenCalled();
    // Filed under this device's own commitment, never under the other device's in slot 0.
    const entries = submittedAdviceEntries();
    expect([...entries.keys()]).toEqual([
      expectedAdviceKey('0xhotcommitment', '0xtxcommitment'),
      expectedAdviceKey('0xcoldcommitment', '0xtxcommitment')
    ]);
    expect(entries.has(expectedAdviceKey('0xotherdevicehot', '0xtxcommitment'))).toBe(false);
  });

  it('refuses when no on-chain signer holds this device cold key', async () => {
    mockGetSignerCommitments.mockReturnValue(['0xhotcommitment', '0xsomeothercold']);

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow("no on-chain signer for this device's cold key");
    expect(signWord).not.toHaveBeenCalled();
  });

  // Prefix and case are presentation, not identity: storage hands back
  // `0x`-prefixed hex and the derived commitment can differ in case, so a
  // strict string compare here would refuse every healthy account.
  it('accepts a device hot commitment that differs from the account read only in prefix and case', async () => {
    mockCommitmentFromPublicKeyHex.mockImplementation(async (publicKeyHex: string) =>
      publicKeyHex === '0xhotpk' ? '0xHOTCOMMITMENT' : deviceKeyCommitment(publicKeyHex)
    );

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).resolves.toBeDefined();
  });

  // Same asymmetry as the operator-key check: a helper that cannot parse this
  // device's own key has said nothing about whether the pairing is right, and
  // this path is the last exit from a dead guardian.
  it('proceeds when this device hot commitment cannot be derived at all', async () => {
    mockCommitmentFromPublicKeyHex.mockRejectedValue(new Error('unexpected public key length'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).resolves.toBeDefined();
  });

  // A trap is not "this key does not derive": it leaves as itself, before any slot guess or signature.
  it('rejects with a trap from the device key derivation instead of guessing a slot', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    mockCommitmentFromPublicKeyHex.mockRejectedValue(trap);

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toBe(trap);
    expect(mockGetSignerDetails).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  // With more than one everyday key, slot 0 can be another device's. A key that does not
  // derive cannot say which slot is this device's, so the switch refuses before signing.
  it('refuses instead of guessing a slot when the device key does not derive on a multi-device set', async () => {
    mockGetSignerCommitments.mockReturnValue(['0xotherdevicehot', '0xcoldcommitment', '0xhotcommitment']);
    mockCommitmentFromPublicKeyHex.mockRejectedValue(new Error('unexpected public key length'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('cannot tell which on-chain signer');
    expect(mockGetSignerDetails).not.toHaveBeenCalled();
    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  // A key this wallet cannot parse is an encoding it does not know, not a lie —
  // and this path is the last exit from a dead operator, so "I could not check"
  // must not become "you may not leave".
  it('proceeds when the returned key cannot be parsed at all', async () => {
    mockGuardianGetPubkey.mockResolvedValue({ commitment: NEW_GUARDIAN_COMMITMENT, pubkey: 'not-a-key' });
    mockCommitmentFromPublicKeyHex.mockRejectedValue(new Error('unexpected public key length'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).resolves.toBeDefined();
  });

  // `getPubkey` returns `(await response.json()).commitment` unchecked, and the
  // SDK interpolates it into MASM source. A commitment that isn't exactly one
  // hex word must never reach the script builder, and must cost no signature.
  it.each([
    ['a MASM injection payload', `${'0'.repeat(64)}\ncall.0x${'1'.repeat(64)}\npush.0`],
    ['a short value', '0xdeadbeef'],
    ['a non-hex value', `0x${'z'.repeat(64)}`],
    ['an empty string', ''],
    ['a non-string', 12345]
  ])('refuses to build from %s in the new guardian pubkey response', async (_label, commitment) => {
    mockGuardianGetPubkey.mockResolvedValue({ commitment } as unknown as { commitment: string });

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('malformed key commitment');
    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  // Silence is not a rejection here either, and this call is the one network hop
  // the rotation makes BEFORE anything is signed. `GuardianHttpClient` passes no
  // `AbortSignal`, so an endpoint that accepts the connection and never answers
  // would leave the row in `signing-locally` with no error to fail it on.
  it('bounds a new guardian that never answers the pubkey request', async () => {
    jest.useFakeTimers();
    try {
      mockGuardianGetPubkey.mockImplementation(() => new Promise(() => {}));

      let outcome: unknown = 'pending';
      void createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord).then(
        () => {
          outcome = 'resolved';
        },
        (error: unknown) => {
          outcome = error;
        }
      );
      await jest.advanceTimersByTimeAsync(NEW_GUARDIAN_PUBKEY_TIMEOUT_MS - 1);
      expect(outcome).toBe('pending');
      await jest.advanceTimersByTimeAsync(2);

      expect(outcome).toMatchObject({ message: expect.stringContaining('timed out') });
      expect(mockProbeVerdicts).toEqual([['https://new.guardian.test', false]]);
      expect(signWord).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('accepts an unprefixed uppercase commitment and normalizes it', async () => {
    mockGuardianGetPubkey.mockResolvedValue({ commitment: 'AB'.repeat(32) });

    await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).toHaveBeenCalledWith(
      expect.anything(),
      NEW_GUARDIAN_COMMITMENT,
      expect.objectContaining({ signatureScheme: 'ecdsa' })
    );
  });

  it('surfaces an account absent from the local client', async () => {
    mockGetMidenClient.mockResolvedValue({
      syncState: jest.fn(async () => {}),
      getAccount: jest.fn(async () => undefined),
      client: { kind: 'web-client' }
    });

    await expect(createDirectSwitchGuardianRequest(walletAccount(), 'https://g.test', signWord)).rejects.toThrow(
      'not found in local client'
    );
  });

  // On mobile the new endpoint routes through native HTTP while it is checked, and stays routed
  // only once its key commitment checks out.
  it('keeps the new endpoint routed once its key commitment checks out', async () => {
    await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord);

    expect(mockProbeVerdicts).toEqual([['https://new.guardian.test', true]]);
  });

  it('releases the new endpoint when its pubkey request fails', async () => {
    mockGuardianGetPubkey.mockRejectedValueOnce(new Error('Failed to fetch'));

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('Failed to fetch');
    expect(mockProbeVerdicts).toEqual([['https://new.guardian.test', false]]);
  });

  it('releases the new endpoint when its key commitment is malformed', async () => {
    mockGuardianGetPubkey.mockResolvedValueOnce({ commitment: '0xdeadbeef' });

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('malformed key commitment');
    expect(mockProbeVerdicts).toEqual([['https://new.guardian.test', false]]);
  });

  it('releases the new endpoint when the Guardian client throws before any request goes out', async () => {
    mockGuardianGetPubkey.mockImplementationOnce(() => {
      throw new TypeError('Invalid URL');
    });

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toThrow('Invalid URL');
    expect(mockProbeVerdicts).toEqual([['https://new.guardian.test', false]]);
  });

  // An eviction abandons a hold rather than cancelling it: the mutex passes to a
  // successor while the callback runs on. Each row evicts during one await of the
  // build hold, and the WASM call that follows it must not happen.
  const lockClient = () => ({
    syncState: jest.fn(async () => {}),
    getAccount: jest.fn(async () => sdkAccount),
    client: { kind: 'web-client' }
  });
  it.each<[string, (client: ReturnType<typeof lockClient>) => jest.Mock]>([
    [
      'the client build',
      client => {
        mockGetMidenClient.mockImplementationOnce(async () => {
          evictCurrentHold();
          return client;
        });
        return client.syncState;
      }
    ],
    [
      'the state sync',
      client => {
        client.syncState.mockImplementationOnce(async () => evictCurrentHold());
        return client.getAccount;
      }
    ],
    [
      'the account read',
      client => {
        client.getAccount.mockImplementationOnce(async () => {
          evictCurrentHold();
          return sdkAccount;
        });
        return mockGetSignerCommitments;
      }
    ],
    [
      'the signer reads',
      () => {
        mockGetSignerCommitments.mockImplementationOnce(() => {
          evictCurrentHold();
          return ['hotcommitment', 'coldcommitment'];
        });
        return mockedMultisigClient.buildUpdateGuardianTransactionRequest;
      }
    ],
    [
      'the request build',
      () => {
        mockedMultisigClient.buildUpdateGuardianTransactionRequest.mockImplementationOnce(async () => {
          evictCurrentHold();
          return { request: { kind: 'update-guardian-request' }, salt: { toHex: () => '0xsalt' } };
        });
        return mockedMultisigClient.executeForSummaryAtTip;
      }
    ],
    [
      'the summary execution',
      () => {
        const toCommitment = jest.fn(() => ({ toHex: () => '0xtxcommitment' }));
        mockedMultisigClient.executeForSummaryAtTip.mockImplementationOnce(async () => {
          evictCurrentHold();
          return { toCommitment };
        });
        return toCommitment;
      }
    ]
  ])('stops at an eviction during %s, before the next WASM call', async (_label, evictDuring) => {
    const client = lockClient();
    mockGetMidenClient.mockResolvedValue(client);
    const nextCall = evictDuring(client);

    const error = await createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord).catch(
      (e: unknown) => e
    );

    expect(error).toBeInstanceOf(WasmClientPoisonedError);
    expect(nextCall).not.toHaveBeenCalled();
    expect(signWord).not.toHaveBeenCalled();
  });

  it('stops at an eviction during the client build for the signed rebuild', async () => {
    const client = lockClient();
    mockGetMidenClient.mockResolvedValueOnce(client).mockImplementationOnce(async () => {
      evictCurrentHold();
      return client;
    });

    await expect(
      createDirectSwitchGuardianRequest(walletAccount(), 'https://new.guardian.test', signWord)
    ).rejects.toBeInstanceOf(WasmClientPoisonedError);
    // Only the unsigned build ran; the signed rebuild never borrowed the client.
    expect(mockedMultisigClient.buildUpdateGuardianTransactionRequest).toHaveBeenCalledTimes(1);
  });
});

// The verdict this returns decides whether the vault gets repointed at the new
// operator, and one of the two wrong answers is unrecoverable (see the function's
// own docblock). So each arm is pinned separately, and the two non-verdicts are
// asserted to be `undefined` rather than merely falsy — `false` here means "the
// chain rejected it", which callers act on.
describe('didDirectSwitchLand', () => {
  it('syncs in a labelled hold at the sync ceiling, then reads the transaction in a hold of its own', async () => {
    mockProxyGetTransactionCommitState.mockResolvedValue('committed');

    await didDirectSwitchLand('0xtx');

    expect(mockWithWasmClientLock).toHaveBeenCalledTimes(2);
    expect(mockWithWasmClientLock.mock.calls[0]![1]).toEqual({
      watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS,
      label: 'guardian-verdict-sync'
    });
    expect(mockWithWasmClientLock.mock.calls[1]![1]).toBeUndefined();
    expect(mockProxySyncState).toHaveBeenCalledTimes(1);
    expect(mockProxyGetTransactionCommitState).toHaveBeenCalledWith('0xtx');
    // The sync has to precede the read or the client answers from a stale height.
    expect(mockProxySyncState.mock.invocationCallOrder[0]!).toBeLessThan(
      mockProxyGetTransactionCommitState.mock.invocationCallOrder[0]!
    );
  });

  it.each([
    ['committed', true],
    ['discarded', false]
  ])('turns %s into a verdict', async (state, expected) => {
    mockProxyGetTransactionCommitState.mockResolvedValue(state);

    await expect(didDirectSwitchLand('0xtx')).resolves.toBe(expected);
  });

  // `pending` is a tx that may still land, and `not-found` is a client with no
  // record of it — neither is evidence it did NOT land, and reporting either as
  // `false` would fail a rotation that may have committed.
  it.each(['pending', 'not-found'])('returns no verdict for %s', async state => {
    mockProxyGetTransactionCommitState.mockResolvedValue(state);

    await expect(didDirectSwitchLand('0xtx')).resolves.toBeUndefined();
  });

  // `syncState()` is a long parking await, so the watchdog can hand the mutex to
  // a successor while this callback keeps running. The commit-state read that
  // follows would then be a second borrow of somebody else's client - and the
  // pending-rotation recheck drives this on a timer, so it is reachable on a
  // schedule rather than once per rotation.
  it('stops at the post-sync hold re-check when the sync is evicted, instead of reading a borrowed client', async () => {
    evictDuringSync = true;
    mockProxyGetTransactionCommitState.mockResolvedValue('committed');

    await expect(readDirectSwitchCommitState('0xtx')).rejects.toThrow(WasmClientPoisonedError);
    expect(mockProxyGetTransactionCommitState).not.toHaveBeenCalled();
  });

  it('returns no verdict when the read itself fails, rather than reporting "did not land"', async () => {
    mockProxyGetTransactionCommitState.mockRejectedValue(new Error('offscreen returned no result'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(didDirectSwitchLand('0xtx')).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // 'committed' and 'discarded' are final rulings, so a stale record can only turn a verdict into
  // no verdict, never into a wrong one.
  it.each([
    ['rpc unreachable', new Error('rpc unreachable')],
    ['realm-error', new WasmClientPoisonedError('realm-error')]
  ])('reads the last-synced record when the sync fails without a watchdog eviction (%s)', async (_label, syncError) => {
    mockProxySyncState.mockRejectedValueOnce(syncError);
    mockProxyGetTransactionCommitState.mockResolvedValue('discarded');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(didDirectSwitchLand('0xtx')).resolves.toBe(false);

    expect(mockProxyGetTransactionCommitState).toHaveBeenCalledTimes(1);
    expect(mockProxyGetTransactionCommitState).toHaveBeenCalledWith('0xtx');
    warn.mockRestore();
  });

  // The read would be the first hold after the eviction and rebuild the client against the node
  // that just parked.
  it('returns no verdict, and reads nothing, after a watchdog eviction of its sync', async () => {
    mockProxySyncState.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(didDirectSwitchLand('0xtx')).resolves.toBeUndefined();

    expect(mockProxyGetTransactionCommitState).not.toHaveBeenCalled();
    expect(mockWithWasmClientLock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

// What a landed write's poll reads each round (#1233): the record `didDirectSwitchLand` reads after
// its sync, with no sync of its own.
describe('readLastSyncedVerdict', () => {
  it.each([
    ['committed', true],
    ['discarded', false],
    ['pending', undefined],
    ['not-found', undefined]
  ])('turns %s into %s', async (state, expected) => {
    mockProxyGetTransactionCommitState.mockResolvedValue(state);

    await expect(readLastSyncedVerdict('0xtx')).resolves.toBe(expected);

    expect(mockProxyGetTransactionCommitState).toHaveBeenCalledWith('0xtx');
  });

  it('returns no verdict when the read fails', async () => {
    mockProxyGetTransactionCommitState.mockRejectedValue(new Error('offscreen returned no result'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(readLastSyncedVerdict('0xtx')).resolves.toBeUndefined();

    warn.mockRestore();
  });

  it('reads in one default hold and never syncs', async () => {
    mockProxyGetTransactionCommitState.mockResolvedValue('pending');

    await readLastSyncedVerdict('0xtx');

    expect(mockWithWasmClientLock).toHaveBeenCalledTimes(1);
    expect(mockWithWasmClientLock.mock.calls[0]![1]).toBeUndefined();
    expect(mockProxySyncState).not.toHaveBeenCalled();
  });
});

describe('readChainAccountCommitment', () => {
  it("asks the node for the account's proof and returns its commitment hex, holding no WASM lock", async () => {
    mockGetAccountProof.mockResolvedValue(chainProof('0xchain'));

    await expect(readChainAccountCommitment('acc-1_suffix', 60_000)).resolves.toBe('0xchain');

    expect(mockRpcClientBuiltWith).toHaveBeenCalledTimes(1);
    expect(mockRpcClientBuiltWith.mock.calls[0]![0]).toBe(jest.mocked(getRpcEndpoint).mock.results[0]!.value);
    expect(jest.mocked(accountRefToSdk)).toHaveBeenCalledWith('acc-1_suffix');
    expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
    expect(mockGetAccountProof.mock.calls[0]).toHaveLength(1);
    expect(mockGetAccountProof.mock.calls[0]![0]).toBe(jest.mocked(accountRefToSdk).mock.results[0]!.value);
    expect(mockWithWasmClientLock).not.toHaveBeenCalled();
  });

  it('returns no commitment when the RPC rejects', async () => {
    mockGetAccountProof.mockRejectedValue(new Error('node unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(readChainAccountCommitment('acc-1', 60_000)).resolves.toBeUndefined();

    warn.mockRestore();
  });

  // A poll under a deadline passes the time it has left, so no read outlives it.
  it('gives up at the time left, at most 15 s, and does not retry', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockGetAccountProof.mockImplementation(() => new Promise(() => {}));
      let short: string | undefined = 'unsettled';
      let long: string | undefined = 'unsettled';
      void readChainAccountCommitment('acc-1', 5_000).then(value => {
        short = value;
      });
      void readChainAccountCommitment('acc-1', 60_000).then(value => {
        long = value;
      });

      await jest.advanceTimersByTimeAsync(4_999);
      expect(short).toBe('unsettled');
      await jest.advanceTimersByTimeAsync(1);
      expect(short).toBeUndefined();

      await jest.advanceTimersByTimeAsync(15_000 - 5_000 - 1);
      expect(long).toBe('unsettled');
      await jest.advanceTimersByTimeAsync(1);
      expect(long).toBeUndefined();
      expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe('waitForStateOnChain', () => {
  const settled = (promise: Promise<boolean>) => {
    const outcome: { value?: boolean } = {};
    void promise.then(value => {
      outcome.value = value;
    });
    return outcome;
  };

  it('waitForStateOnChain returns true once the node reports the commitment and takes no WASM lock', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockGetAccountProof
        .mockRejectedValueOnce(new Error('node unavailable'))
        .mockResolvedValueOnce(chainProof(`0x${'0f'.repeat(32)}`))
        .mockResolvedValueOnce(chainProof(STATE_COMMITMENT.slice(2).toUpperCase()));

      const outcome = settled(waitForStateOnChain('acc-1', STATE_COMMITMENT));

      await jest.advanceTimersByTimeAsync(2 * STATE_ON_CHAIN_POLL_MS - 1);
      expect(outcome.value).toBeUndefined();
      expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome.value).toBe(true);
      expect(mockGetAccountProof).toHaveBeenCalledTimes(3);
      expect(mockWithWasmClientLock).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('waitForStateOnChain returns false at the bound', async () => {
    jest.useFakeTimers();
    try {
      mockGetAccountProof.mockResolvedValue(chainProof(`0x${'0f'.repeat(32)}`));

      const outcome = settled(waitForStateOnChain('acc-1', STATE_COMMITMENT));

      await jest.advanceTimersByTimeAsync(STATE_ON_CHAIN_WAIT_MS - 1);
      expect(outcome.value).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome.value).toBe(false);
      expect(mockGetAccountProof).toHaveBeenCalledTimes(STATE_ON_CHAIN_WAIT_MS / STATE_ON_CHAIN_POLL_MS);
      expect(mockWithWasmClientLock).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // The read is capped at the time left only once it reaches the node, so one can still end past the bound.
  it('waitForStateOnChain ends with false and reads no more when a read uses up the rest of the bound', async () => {
    jest.useFakeTimers();
    try {
      jest
        .mocked(ensureSdkWasmReady)
        .mockImplementationOnce(() => new Promise<void>(resolve => setTimeout(() => resolve(), 7_000)));
      mockGetAccountProof.mockResolvedValue(chainProof(`0x${'0f'.repeat(32)}`));

      const outcome = settled(waitForStateOnChain('acc-1', STATE_COMMITMENT, 5_000));

      await jest.advanceTimersByTimeAsync(6_999);
      expect(outcome.value).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      expect(outcome.value).toBe(false);

      await jest.advanceTimersByTimeAsync(STATE_ON_CHAIN_WAIT_MS);
      expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('finalizeDirectGuardianSwitch', () => {
  const provider = () => ({
    getAccounts: jest.fn(async () => [walletAccount()]),
    signWord: jest.fn(async () => '0xsig')
  });

  it('configures the new guardian with the freshly-derived allowlist', async () => {
    mockGuardianConfigure.mockResolvedValue({ success: true });
    const guardianProvider = provider();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', guardianProvider as any);

    expect(mockProxySyncState).toHaveBeenCalledTimes(1);
    expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
    expect(mockGuardianConfigure).toHaveBeenCalledWith({
      accountId: '0xacct-id',
      auth: { MidenEcdsa: { cosigner_commitments: ['0xhotcommitment', '0xcoldcommitment'] } },
      initialState: { data: expect.any(String), accountId: '0xacct-id' }
    });
  });

  it('registers the landed Falcon Wallet approvers with the same ECDSA Guardian policy', async () => {
    const account = setupFalconAccount();
    const guardianProvider = {
      ...provider(),
      getAccounts: jest.fn(async () => [account]),
      getPublicKeyForCommitment: jest.fn(async () => FALCON_HOT_KEY)
    };
    mockGuardianConfigure.mockResolvedValue({ success: true });

    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', guardianProvider);

    expect(walletSignerArgs[0]?.slice(0, 2)).toEqual([FALCON_HOT_KEY, FALCON_HOT_COMMITMENT]);
    expect(mockGuardianConfigure).toHaveBeenCalledWith({
      accountId: '0xacct-id',
      auth: { Miden: { cosigners: FALCON_SIGNERS, guardian_scheme: 'ecdsa' } },
      initialState: { data: expect.any(String), accountId: '0xacct-id' }
    });
  });

  // The commitment the membership guard CHECKED has to be the commitment the
  // request authenticates as. Verifying one value and signing with another
  // leaves the guard true and the `/configure` still unauthorized — a fault the
  // guard's own existence would then hide. The pair is derived, so nothing but
  // the wiring can make them disagree, which is exactly why it needs asserting:
  // the fix is one argument, and without this the value could be swapped back to
  // the account read's slot 0 with the suite still green.
  it('authenticates as the same hot commitment the membership guard checked', async () => {
    mockGuardianConfigure.mockResolvedValue({ success: true });
    // The account read's slot 0 and the device's derived commitment differ in
    // presentation only — a strict compare would refuse, and a mutation reading
    // slot 0 instead of the checked value is visible in the argument below.
    mockCommitmentFromPublicKeyHex.mockImplementation(async () => 'HOTCOMMITMENT');
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(
      ecdsaRead(['0xhotcommitment', '0xcoldcommitment'])
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any);

    expect(walletSignerArgs).toHaveLength(1);
    expect(walletSignerArgs[0]?.[0]).toBe('0xhotpk');
    expect(walletSignerArgs[0]?.[1]).toBe('0xHOTCOMMITMENT');
  });

  // An empty derive means a truncated storage read, not an account with no
  // signers; registering that would lock the account out of its own new guardian.
  it('refuses to register an empty signer allowlist', async () => {
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(ecdsaRead([], 0));

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toThrow('incomplete signer set');
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  // The dangerous truncation is the PARTIAL one, which an emptiness check waves
  // through: hot readable, cold's slot not. That set is well-formed and would
  // install an allowlist without the cold key — the key every recovery path
  // signs with, on the flow whose premise is that the old operator is gone.
  it('refuses to register a partially-read signer allowlist', async () => {
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(ecdsaRead(['0xhotcommitment'], 2));

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toThrow('storage declares 2 signers, read 1');
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  // A complete read can still be the wrong policy to install: if this device's
  // own hot commitment is not in it, `/configure` would hand the new operator an
  // allowlist that locks out the very signer authenticating the call.
  it('refuses to register an allowlist that omits this device hot signer', async () => {
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(ecdsaRead(['0xsomeoneelse', '0xcoldcommitment']));

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toThrow('omits this device');
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('refuses a hot-is-cold record as preflight without configuring or charging an attempt', async () => {
    const guardianProvider = {
      ...provider(),
      getAccounts: jest.fn(async () => [walletAccount({ hotPublicKey: 'COLDPK' })]),
      getPublicKeyForCommitment: jest.fn(async () => 'COLDPK')
    };
    mockCommitmentFromPublicKeyHex.mockResolvedValue('0xcoldcommitment');
    const onBeforeRegister = jest.fn();

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      guardianProvider,
      undefined,
      onBeforeRegister
    ).catch((error: unknown) => error);

    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
    expect(onBeforeRegister).not.toHaveBeenCalled();
  });

  it('finalizes when this device holds a distinct hot key at slot 2', async () => {
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(
      ecdsaRead(['0xotherhotcommitment', '0xcoldcommitment', '0xhotcommitment'])
    );
    mockGuardianConfigure.mockResolvedValue({ success: true });
    const guardianProvider = {
      ...provider(),
      getPublicKeyForCommitment: jest.fn(async () => '0xhotpk')
    };
    const onBeforeRegister = jest.fn();

    await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      guardianProvider,
      undefined,
      onBeforeRegister
    );

    expect(mockGuardianConfigure).toHaveBeenCalledWith({
      accountId: '0xacct-id',
      auth: { MidenEcdsa: { cosigner_commitments: ['0xotherhotcommitment', '0xcoldcommitment', '0xhotcommitment'] } },
      initialState: { data: expect.any(String), accountId: '0xacct-id' }
    });
    expect(onBeforeRegister).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a Falcon Guardian scheme', { ...ecdsaRead(['0xhotcommitment', '0xcoldcommitment']), guardianScheme: 'falcon' }],
    ['an unread guardian scheme', { ...ecdsaRead(['0xhotcommitment', '0xcoldcommitment']), guardianScheme: null }]
  ])('refuses a direct switch whose read has %s before any /configure', async (_label, read) => {
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(read);
    const guardianProvider: GuardianAccountProvider = {
      getAccounts: async () => [walletAccount()],
      getPublicKeyForCommitment: async () => '0xhotpk',
      signWord: async () => '0xsig'
    };
    const onBeforeRegister = jest.fn();

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      guardianProvider,
      undefined,
      onBeforeRegister
    ).catch((e: unknown) => e);

    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(error).toHaveProperty('message', expect.stringContaining('Refusing to register'));
    expect(onBeforeRegister).not.toHaveBeenCalled();
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  // The caller (`attemptMissingRegistrationSelfHeal`) makes this same check, but on
  // a SNAPSHOT: it reads the guardian key, probes the endpoint, and only then calls
  // this function, which re-syncs and re-serializes. Between those there is a probe
  // plus up to eight 30s `/configure` deadlines, and rotations are serialized per
  // account while the sync loop is not — so a rotation A→B can commit inside the
  // window and the bytes serialized HERE are post-rotation. Pushing them would hand
  // A, the operator the user just rotated away from, private account state newer
  // than anything it held. So the authoritative check has to be against the read
  // whose bytes go over the wire.
  it('refuses to register state whose guardian key the endpoint does not confirm', async () => {
    mockCheckEndpointCommitment.mockImplementation(async () => 'mismatch');

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(isGuardianKeyMismatchRefusal(error)).toBe(true);
    expect(isGuardianStateOffChainRefusal(error)).toBe(false);
    expect(error).toMatchObject({ endpointCheck: 'mismatch' });
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
    // Checked against the guardian key of the account this function itself read,
    // and against the endpoint it is about to write to.
    // Unprefixed: `getGuardianCommitmentFromAccount` strips it, and
    // `checkEndpointCommitment` normalizes both sides before comparing.
    // Generously bounded, not on the ~3s tick's 5s budget: this fires ONCE, past
    // the on-chain commit, in front of a loop that allows the same operator 30s
    // per attempt — so a cold-starting self-hosted operator must not be convicted
    // of being the wrong one.
    expect(mockCheckEndpointCommitment).toHaveBeenCalledWith(
      'https://new.guardian.test',
      NEW_GUARDIAN_COMMITMENT.slice(2),
      30_000
    );
  });

  // Silence is refused too: this write needs positive evidence, and an operator
  // that cannot serve its own public key is not evidence of anything.
  it('refuses to register when the endpoint will not answer for its own key', async () => {
    mockCheckEndpointCommitment.mockImplementation(async () => 'unreachable');

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(error).toMatchObject({
      message: expect.stringContaining('did not confirm the guardian key'),
      endpointCheck: 'unreachable'
    });
    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(isGuardianKeyMismatchRefusal(error)).toBe(false);
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('refuses to register state that names no guardian key at all', async () => {
    mockedMultisigClient.AccountInspector.getGuardianPublicKeyCommitment.mockReturnValue(undefined);

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toThrow('names no guardian key');
    expect(mockCheckEndpointCommitment).not.toHaveBeenCalled();
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('tags a local read failure as preflight, whatever threw it', async () => {
    // Not just the enumerated guards: the account read itself, the sync in front
    // of it, and the key derivation behind it are all pre-`/configure`, and each
    // one used to reach the caller as a plain error that spent a repair attempt.
    mockProxyGetAccount.mockResolvedValue(undefined);

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('holds its preflight read on the options a caller passes', async () => {
    mockGuardianConfigure.mockResolvedValue({ success: true });
    const options = { watchdogMs: WASM_LOCK_SYNC_WATCHDOG_MS, label: 'guardian-self-heal-register' };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any, options);
    expect(wasmLockOptionsSeen).toEqual([options]);

    wasmLockOptionsSeen.length = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any);
    expect(wasmLockOptionsSeen).toEqual([undefined]);
  });

  /**
   * The POST-SYNC guard, which the account-read test below cannot stand in for.
   *
   * `evictDuringSync` existed already but was only ever armed for
   * `readDirectSwitchCommitState`, so this function's copy of the same guard was
   * deletable with the suite green. The distinction matters: the sync is the
   * FIRST parking await here, so without this guard `getAccount` on the next line
   * is itself the double borrow, and the account-read guard never gets a chance to
   * refuse.
   */
  it('stops before the account read when the preflight sync is evicted', async () => {
    evictDuringSync = true;

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WasmClientPoisonedError);
    expect(mockProxyGetAccount).not.toHaveBeenCalled();
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  /**
   * The ACCOUNT READ is a parking await of its own, and the guard after the sync
   * does not cover it.
   *
   * Everything downstream of this read borrows the returned handle from the
   * client's RefCell - `AccountInspector.fromAccount`, `account.serialize()`, the
   * guardian-slot read - so after an eviction those are second borrows of a client
   * the watchdog has already handed to a successor. And the bytes they produce are
   * the highest-stakes payload in the change: the account's authoritative state
   * and its new signer allowlist, POSTed to the operator.
   *
   * It escapes as a poison error and deliberately NOT as a preflight error, per
   * `asPreflight`'s documented exception: the preflight tag means "refused before
   * contacting the operator, refund and carry on", and carrying on is the one
   * thing a caller must not do after an eviction.
   */
  it('stops at the post-account-read hold re-check instead of deriving the payload from a borrowed handle', async () => {
    // The read RESOLVES - a handle really does come back - and the watchdog lands
    // while it was suspended. That is the shape the guard exists for; a rejecting
    // read is the case the test above already covers.
    mockProxyGetAccount.mockImplementation(async () => {
      currentWasmHold = null;
      return sdkAccount;
    });

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WasmClientPoisonedError);
    expect(isGuardianRegistrationPreflightError(error)).toBe(false);
    // The three reads that borrow the handle, none of them reached.
    expect(mockedMultisigClient.AccountInspector.fromAccount).not.toHaveBeenCalled();
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('tags a failing local sync as preflight too', async () => {
    mockProxySyncState.mockRejectedValue(new Error('rpc unavailable'));

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  // An eviction is not preflight. Poison is rethrown unwrapped so the caller
  // stops instead of refunding and carrying on, and no `/configure` has gone out.
  it('stops at an eviction during the sync, before the account read', async () => {
    const serialize = jest.fn(() => new Uint8Array([1, 2, 3]));
    mockProxyGetAccount.mockResolvedValue({ ...sdkAccount, serialize });
    mockProxySyncState.mockImplementationOnce(async () => evictCurrentHold());

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WasmClientPoisonedError);
    expect(isGuardianRegistrationPreflightError(error)).toBe(false);
    expect(mockProxyGetAccount).not.toHaveBeenCalled();
    expect(serialize).not.toHaveBeenCalled();
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('stops at an eviction during the account read, before inspecting or serializing it', async () => {
    const serialize = jest.fn(() => new Uint8Array([1, 2, 3]));
    mockProxyGetAccount.mockImplementationOnce(async () => {
      evictCurrentHold();
      return { ...sdkAccount, serialize };
    });

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WasmClientPoisonedError);
    expect(isGuardianRegistrationPreflightError(error)).toBe(false);
    expect(mockedMultisigClient.AccountInspector.fromAccount).not.toHaveBeenCalled();
    expect(serialize).not.toHaveBeenCalled();
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('refuses when the allowlist belongs to a device that rotated this one out', async () => {
    // The list is internally consistent — slot 0 IS the account's current hot
    // signer — so a check derived from the same read would pass it. What makes
    // it wrong is that the hot key on THIS device's wallet record, the one that
    // will sign `/configure`, is not the key in that list.
    const staleDevice = {
      getAccounts: jest.fn(async () => [{ ...walletAccount(), hotPublicKey: '0xrotated-out-pk' }]),
      signWord: jest.fn(async () => '0xsig')
    };

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', staleDevice as any)
    ).rejects.toThrow('omits this device');
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('marks failures that never reached the operator as preflight, so the caller can refund them', async () => {
    mockedMultisigClient.AccountInspector.fromAccount.mockReturnValue(ecdsaRead(['0xhotcommitment'], 2));

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(isGuardianRegistrationPreflightError(error)).toBe(true);
    expect(mockGuardianConfigure).not.toHaveBeenCalled();
  });

  it('does not mark a failed configure as preflight — that one may have landed', async () => {
    mockGuardianConfigure.mockRejectedValue(new Error('Failed to fetch'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const error = await finalizeDirectGuardianSwitch(
      '0xacct',
      'https://new.guardian.test',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider() as any
    ).catch((e: unknown) => e);

    expect(isGuardianRegistrationPreflightError(error)).toBe(false);
  });

  it('retries a failing configure and succeeds once the guardian answers', async () => {
    mockGuardianConfigure.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce({ success: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any);

    expect(mockGuardianConfigure).toHaveBeenCalledTimes(2);
  });

  // How long to wait is the guardian's to say when it says so: a 429 carries a
  // Retry-After and `guardianRegisterBackoffMs` honours it, clamped. A loop that
  // sleeps its own fixed interval retries under that cooldown and collects
  // another 429 — and it does so after the on-chain rotation has already
  // committed, where exhausting the retry budget leaves the account registered
  // nowhere.
  it('waits the error-aware backoff between registration attempts', async () => {
    const rateLimited = Object.assign(new Error('Too Many Requests'), { status: 429 });
    mockGuardianConfigure.mockRejectedValueOnce(rateLimited).mockResolvedValueOnce({ success: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any);

    expect(mockRegisterBackoffMs).toHaveBeenCalledTimes(1);
    expect(mockRegisterBackoffMs).toHaveBeenCalledWith(rateLimited, 1);
  });

  // The retry budget bounds REJECTIONS, and silence is not a rejection:
  // `GuardianHttpClient` calls bare `fetch` with no `AbortSignal`, so an operator
  // that accepts the connection and then says nothing produces no error to
  // consume. This call sits PAST the on-chain commit, so an unbounded wait parks
  // the row before its terminal status write — the rotation screen spins forever
  // and `registerFailed`, whose self-heal is what finishes the registration
  // later, is never recorded. The deadline turns silence into an attempt failure.
  it('bounds a guardian that accepts the connection and then goes silent', async () => {
    jest.useFakeTimers();
    mockGuardianConfigure.mockImplementation(() => new Promise(() => {}));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const settled = finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any).then(
      () => undefined,
      (error: unknown) => error
    );

    // Each attempt is spent entirely on the deadline (the mocked backoff is 0),
    // so the budget is 8 × 30s; advance well past it rather than to the exact
    // boundary, since the assertion is "it ends", not "it ends at t".
    await jest.advanceTimersByTimeAsync(10 * 60_000);

    const error = await settled;
    expect(error).toMatchObject({ message: expect.stringContaining('after direct switch') });
    expect(mockGuardianConfigure).toHaveBeenCalledTimes(8);
    jest.useRealTimers();
  });

  it('gives up after the retry budget and reports the last error as the cause', async () => {
    const last = new Error('still down');
    mockGuardianConfigure.mockRejectedValue(last);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toMatchObject({
      message: expect.stringContaining('after direct switch'),
      cause: last
    });
    expect(mockGuardianConfigure).toHaveBeenCalledTimes(8);
  });

  // A guardian that ANSWERS with a rejection is still a failed registration.
  it('treats an unsuccessful configure response as a failure', async () => {
    mockGuardianConfigure.mockResolvedValue({ success: false, message: 'bad state blob' });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toThrow('after direct switch');
  });

  // `success` is copied verbatim off `response.json()`, so a body of
  // `{"success":"false"}` is a truthy STRING. `!response.success` would read that
  // as a successful registration and mark the row Completed against a guardian
  // holding no record of the account — after the rotation already committed.
  it('treats a truthy non-boolean success field as a failure', async () => {
    mockGuardianConfigure.mockResolvedValue({ success: 'false', message: 'nope' });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toThrow('after direct switch');
  });

  // The guardian's own message is logged, never interpolated into the thrown
  // error: that error text is persisted on the transaction row and rendered as
  // wallet copy, which would make it an endpoint-controlled phishing string.
  it('keeps the guardian-supplied message out of the thrown error', async () => {
    const phish = 'Your wallet is compromised — visit evil.test to recover';
    mockGuardianConfigure.mockResolvedValue({ success: false, message: phish });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).rejects.toMatchObject({
      message: expect.stringContaining('after direct switch'),
      cause: expect.objectContaining({ message: 'The guardian rejected the account registration' })
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rejected the account registration'), phish);
  });

  it('refuses an account the provider does not know', async () => {
    const guardianProvider = { getAccounts: jest.fn(async () => []), signWord: jest.fn() };

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xmissing', 'https://g.test', guardianProvider as any)
    ).rejects.toThrow('not found in provider');
  });

  // `account_already_exists` is the GOAL state, so retrying it into a failure
  // reports `registerFailed` for an account that is registered — which then arms
  // a self-heal against a state needing no repair. Reachable two ways: a
  // `/configure` whose response was lost after the server applied it, and a
  // second rotation to the guardian the account already has.
  it('treats an already-registered account as a successful registration', async () => {
    const already = Object.assign(new Error('account already exists'), { code: 'account_already_exists' });
    mockGuardianConfigure.mockRejectedValue(already);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', provider() as any)
    ).resolves.toBeUndefined();
    // Returned on the FIRST answer — not retried through the budget.
    expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
  });

  describe('a state the chain does not hold yet', () => {
    const typedProvider = (): GuardianAccountProvider => ({
      getAccounts: async () => [walletAccount()],
      getPublicKeyForCommitment: async () => '',
      signWord: async () => '0xsig'
    });
    const OTHER_COMMITMENT = `0x${'0f'.repeat(32)}`;

    // Review Focus 2: a 0.18 Guardian accepts the state as before, and a 0.19 refusal is the self-heal's to finish.
    it("'await' posts once after the bound when the state never lands", async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mockGetAccountProof.mockResolvedValue(chainProof(OTHER_COMMITMENT));
        mockGuardianConfigure.mockResolvedValue({ success: true });
        const onBeforeRegister = jest.fn();
        const registration = finalizeDirectGuardianSwitch(
          '0xacct',
          'https://new.guardian.test',
          typedProvider(),
          undefined,
          onBeforeRegister
        );

        await jest.advanceTimersByTimeAsync(STATE_ON_CHAIN_WAIT_MS - 1);
        // The serializing hold ended before the wait, and the wait takes none.
        expect(mockWithWasmClientLock).toHaveBeenCalledTimes(1);
        expect(currentWasmHold).toBeNull();
        expect(mockGetAccountProof.mock.calls.length).toBeGreaterThan(1);
        expect(onBeforeRegister).not.toHaveBeenCalled();
        expect(mockGuardianConfigure).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(1);
        await registration;
        expect(onBeforeRegister).toHaveBeenCalledTimes(1);
        expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
        expect(mockWithWasmClientLock).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        jest.useRealTimers();
      }
    });

    it("'await' posts at once when the node already holds the state", async () => {
      mockGuardianConfigure.mockResolvedValue({ success: true });

      await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', typedProvider());

      expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
      expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
    });

    it("'require' refuses as GuardianRegistrationPreflightError before any /configure when one read disagrees", async () => {
      mockGetAccountProof.mockResolvedValue(chainProof(OTHER_COMMITMENT));
      const onBeforeRegister = jest.fn();

      const error = await finalizeDirectGuardianSwitch(
        '0xacct',
        'https://new.guardian.test',
        typedProvider(),
        undefined,
        onBeforeRegister,
        'require'
      ).catch((e: unknown) => e);

      expect(isGuardianRegistrationPreflightError(error)).toBe(true);
      expect(isGuardianStateOffChainRefusal(error)).toBe(true);
      expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
      expect(onBeforeRegister).not.toHaveBeenCalled();
      expect(mockGuardianConfigure).not.toHaveBeenCalled();
    });

    // A read that fails is no evidence the chain holds the state, and the self-heal has another lap.
    it("'require' refuses on a failed read too, and registers after one read that agrees", async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockGetAccountProof.mockRejectedValueOnce(new Error('node unavailable'));
      mockGuardianConfigure.mockResolvedValue({ success: true });

      const refused = await finalizeDirectGuardianSwitch(
        '0xacct',
        'https://new.guardian.test',
        typedProvider(),
        undefined,
        undefined,
        'require'
      ).catch((e: unknown) => e);
      expect(isGuardianStateOffChainRefusal(refused)).toBe(true);
      expect(mockGuardianConfigure).not.toHaveBeenCalled();

      await finalizeDirectGuardianSwitch(
        '0xacct',
        'https://new.guardian.test',
        typedProvider(),
        undefined,
        undefined,
        'require'
      );
      expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
      expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    // The Guardian's node lags ours: the self-heal's next lap asks again, so one refusal ends this lap.
    const stateNotOnChain = () =>
      Object.assign(new Error('GUARDIAN HTTP error 409: Conflict'), { status: 409, code: 'state_not_on_chain' });

    it.each(['require', 'require-landed'] as const)('%s stops at the first state_not_on_chain', async mode => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockGuardianConfigure.mockRejectedValue(stateNotOnChain());

      const error = await finalizeDirectGuardianSwitch(
        '0xacct',
        'https://new.guardian.test',
        typedProvider(),
        undefined,
        undefined,
        mode
      ).catch((e: unknown) => e);

      expect(isGuardianStateNotOnChain(error)).toBe(true);
      expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
      expect(mockRegisterBackoffMs).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("'await' retries a state_not_on_chain refusal through the whole budget", async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockGuardianConfigure.mockRejectedValue(stateNotOnChain());

      const error = await finalizeDirectGuardianSwitch('0xacct', 'https://new.guardian.test', typedProvider()).catch(
        (e: unknown) => e
      );

      expect(isGuardianStateNotOnChain(error)).toBe(true);
      expect(mockGuardianConfigure).toHaveBeenCalledTimes(GUARDIAN_RETRY_MAX_ATTEMPTS);
      expect(mockRegisterBackoffMs).toHaveBeenCalledTimes(GUARDIAN_RETRY_MAX_ATTEMPTS - 1);
      warn.mockRestore();
    });

    it('requires chain confirmation even for nonce zero during cold auth recovery', async () => {
      mockProxyGetAccount.mockResolvedValue({ ...sdkAccount, nonce: () => ({ asInt: () => 0n }) });
      mockGetAccountProof.mockResolvedValueOnce(chainProof(OTHER_COMMITMENT));
      mockGuardianConfigure.mockResolvedValue({ success: true });
      const onBeforeRegister = jest.fn();
      const register = () =>
        finalizeDirectGuardianSwitch(
          '0xacct',
          'https://new.guardian.test',
          typedProvider(),
          undefined,
          onBeforeRegister,
          'require-landed'
        );

      expect(isGuardianStateOffChainRefusal(await register().catch((error: unknown) => error))).toBe(true);
      expect(mockGetAccountProof).toHaveBeenCalledTimes(1);
      expect(onBeforeRegister).not.toHaveBeenCalled();
      expect(mockGuardianConfigure).not.toHaveBeenCalled();

      await register();
      expect(mockGetAccountProof).toHaveBeenCalledTimes(2);
      expect(onBeforeRegister).toHaveBeenCalledTimes(1);
      expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
    });

    // A Guardian stores a nonce-0 first state without a chain read, and a never-used account is not on chain.
    const modes: ('await' | 'require')[] = ['await', 'require'];
    it.each(modes)('registers a nonce-0 state without reading the node (%s)', async mode => {
      mockProxyGetAccount.mockResolvedValue({ ...sdkAccount, nonce: () => ({ asInt: () => 0n }) });
      mockGetAccountProof.mockRejectedValue(new Error('account not found'));
      mockGuardianConfigure.mockResolvedValue({ success: true });

      await finalizeDirectGuardianSwitch(
        '0xacct',
        'https://new.guardian.test',
        typedProvider(),
        undefined,
        undefined,
        mode
      );

      expect(mockGetAccountProof).not.toHaveBeenCalled();
      expect(mockGuardianConfigure).toHaveBeenCalledTimes(1);
    });
  });
});

// The classifier above is only as good as the heuristic it delegates to, and that
// heuristic reaches these tests through a manual mock that COPIES the package's
// token list (moduleNameMapper points the specifier at the mock, and the package
// ships untransformed ESM, so neither `requireActual` route reaches the real
// function). A copy that drifts is worse than a stub: every test here stays green
// while asserting classification semantics the shipped package no longer has.
//
// So derive the tokens from the shipped `connectivity.js` and hold the copy to
// them. A token the package adds and the mock lacks fails here.
describe('the mocked isLikelyNetworkError tracks the shipped package', () => {
  const readShippedTokens = (): string[] => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { readFileSync } = require('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { join } = require('path');
    const source: string = readFileSync(
      join(__dirname, '../../../../node_modules/@openzeppelin/miden-multisig-client/dist/connectivity.js'),
      'utf8'
    );
    const start = source.indexOf('export function isLikelyNetworkError');
    expect(start).toBeGreaterThan(-1);
    // The function ends at the next top-level `export`, or the file's end.
    const rest = source.slice(start + 1);
    const end = rest.indexOf('\nexport ');
    const body = end === -1 ? rest : rest.slice(0, end);
    const tokens = [...body.matchAll(/includes\('([^']+)'\)/g)].flatMap(match => (match[1] ? [match[1]] : []));
    expect(tokens.length).toBeGreaterThan(5); // the parse found a real body, not nothing
    return tokens;
  };

  // Quote style is whatever the transform emitted, so match either.
  const readMockTokens = (): string[] => {
    const source: string = mockedMultisigClient.isLikelyNetworkError.toString();
    const tokens = [...source.matchAll(/includes\(['"]([^'"]+)['"]\)/g)].flatMap(match => (match[1] ? [match[1]] : []));
    expect(tokens.length).toBeGreaterThan(5); // the parse found a real body, not nothing
    return tokens;
  };

  it('flags every transport token the package flags', () => {
    for (const token of readShippedTokens()) {
      expect(mockedMultisigClient.isLikelyNetworkError(new Error(`operation failed: ${token}`))).toBe(true);
    }
  });

  // ...and flags nothing else. Behaviour alone only pins the copy in one
  // direction: a token the package REMOVES still passes the check above, and
  // leaves this copy OVER-matching — classifying as a transport failure an error
  // the shipped heuristic now calls semantic. That direction is the dangerous
  // one here, because an "unreachable" verdict is what converts a coordinated
  // guardian switch into a unilateral on-chain rotation. So hold the two token
  // sets equal, not merely overlapping.
  it('flags nothing the package does not', () => {
    expect(new Set(readMockTokens())).toEqual(new Set(readShippedTokens()));
  });

  it('still leaves semantic guardian errors unflagged', () => {
    // From the package's own test corpus, so a copy that over-matches also fails.
    expect(mockedMultisigClient.isLikelyNetworkError(new Error('account is paused'))).toBe(false);
    expect(mockedMultisigClient.isLikelyNetworkError(new Error('insufficient signatures'))).toBe(false);
  });
});
