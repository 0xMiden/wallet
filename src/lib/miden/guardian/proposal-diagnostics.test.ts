import { Account } from '@miden-sdk/miden-sdk/lazy';

import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { WasmClientPoisonedError, markLockWatchdogEviction } from 'lib/miden/sdk/wasm-client-poison';
import { u8ToB64 } from 'lib/shared/helpers';
import { annotateCrash, snapshotCrashDiagnostics, withProposalStep } from 'lib/telemetry/crash-diagnostics';
import { snapshotChainSyncTimeout, snapshotSigningTimeout } from 'lib/telemetry/signing-timeout-diagnostics';

import { ColdProposalAdoptionError, MultisigService, ProposalChainSyncError, type ProposalSyncPhase } from './index';
import { GuardianRequestTimeoutError } from './native-http';

const hold = {};
const mockChainSync = jest.fn(async () => {});
const mockGetMidenClient = jest.fn(async () => ({
  client: {
    syncChain: () => mockChainSync(),
    accounts: { get: async () => ({ nonce: () => ({ asInt: () => 40n }) }) }
  }
}));
const mockLockAdmission = jest.fn(async () => {});
let mockLockEviction: Promise<never> | undefined;
let mockRunningNow: (() => number) | undefined;
const mockAssertHold = jest.fn((_hold: object, _label: string) => {});
const mockRetireTrap = jest.fn();
const mockBuildReclaim = jest.fn(async (..._args: unknown[]) => new Uint8Array([3, 4]));
const mockConsumeProposal = jest.fn(async (..._args: unknown[]) => ({ id: 'private-proposal', nonce: 7 }));
const mockSendProposal = jest.fn(async (..._args: unknown[]) => ({ id: 'private-send-proposal', nonce: 9 }));
const mockReclaimProposal = jest.fn(async (..._args: unknown[]) => ({ id: 'private-reclaim-proposal', nonce: 8 }));
const mockSwitchProposal = jest.fn(async (..._args: unknown[]) => ({ id: 'private-switch-proposal', nonce: 10 }));
const mockSignProposal = jest.fn(async (..._args: unknown[]) => ({ metadata: { proposalType: 'consume_notes' } }));
const mockImportProposal = jest.fn(async (..._args: unknown[]) => ({ id: 'imported-proposal' }));
const mockPrepareCustom = jest.fn(async (..._args: unknown[]) => ({}));
const mockCreateRequest = jest.fn(async (..._args: unknown[]) => 'private-request');
const mockSyncState = jest.fn(async () => ({ source: 'local' as const }));
const mockGetOnChainCommitment = jest.fn(async () => '0x0');
const mockMultisigSyncChain = jest.fn(async () => {});
const mockLoad = jest.fn(async (..._args: unknown[]) => ({
  accountId: 'private-account',
  signProposal: (...args: unknown[]) => mockSignProposal(...args),
  importProposal: (...args: unknown[]) => mockImportProposal(...args),
  prepareCustomExecution: (...args: unknown[]) => mockPrepareCustom(...args),
  createTransactionProposalRequest: (...args: unknown[]) => mockCreateRequest(...args),
  createConsumeNotesProposal: (...args: unknown[]) => mockConsumeProposal(...args),
  createP2idProposal: (...args: unknown[]) => mockSendProposal(...args),
  createSwitchGuardianProposal: (...args: unknown[]) => mockSwitchProposal(...args),
  exportProposalToJson: () => '{}',
  createProposal: (...args: unknown[]) => mockReclaimProposal(...args),
  syncState() {
    return mockSyncState.call(this);
  },
  getOnChainCommitment: () => mockGetOnChainCommitment(),
  syncChain: () => mockMultisigSyncChain(),
  getEffectiveThreshold: () => 1
}));

const mockRequestDeserialize = jest.fn((_bytes: Uint8Array) => ({ expectedOutputOwnNotes: () => [], free: () => {} }));
// The custom proposal id check derives this commitment locally; it is the id the custom proposal mock returns.
const mockExecuteForSummary = jest.fn(async (..._args: unknown[]) => ({
  serialize: () => Uint8Array.of(9),
  toCommitment: () => ({ toHex: () => 'private-reclaim-proposal', free: () => {} }),
  free: () => {}
}));
const mockRebasedSerialize = jest.fn(() => new Uint8Array([5, 6]));
const mockFeeBuilder = jest.fn(async (..._args: unknown[]) => ({
  withOwnOutputNotes: () => ({ build: () => ({ serialize: () => mockRebasedSerialize() }) })
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  Account: { deserialize: () => ({ id: () => ({ toString: () => 'private-account' }) }) },
  TransactionRequest: { deserialize: (bytes: Uint8Array) => mockRequestDeserialize(bytes) },
  NoteArray: class {}
}));
jest.mock('../sdk/helpers', () => ({
  ...jest.requireActual('../sdk/helpers'),
  accountRefToSdk: (id: string) => ({ toString: () => id }),
  feeAwareRequestBuilder: (...args: unknown[]) => mockFeeBuilder(...args),
  randomFeeSalt: () => ({})
}));
jest.mock('@openzeppelin/miden-multisig-client', () => ({
  ...jest.requireActual('@openzeppelin/miden-multisig-client'),
  executeForSummaryAtTip: (...args: unknown[]) => mockExecuteForSummary(...args),
  summaryBoundBlockNum: () => 100,
  MultisigClient: class {
    load(...args: unknown[]) {
      return mockLoad(...args);
    }
  }
}));
jest.mock('./signer', () => ({
  ...jest.requireActual('./signer'),
  WalletSigner: class {}
}));
jest.mock('./native-http', () => ({
  ...jest.requireActual('./native-http'),
  registerGuardianOrigin: () => {}
}));
jest.mock('lib/mobile/background-time', () => ({
  ...jest.requireActual('lib/mobile/background-time'),
  runningNow: () => (mockRunningNow ? mockRunningNow() : jest.requireActual('lib/mobile/background-time').runningNow())
}));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: () => mockGetMidenClient(),
  withWasmClientLock: async <T>(body: (held: object) => Promise<T>) => {
    await mockLockAdmission();
    if (!mockLockEviction) return body(hold);
    const running = body(hold);
    running.catch(() => {});
    return Promise.race([running, mockLockEviction]);
  },
  getCurrentWasmLockHold: () => hold,
  assertWasmHoldCurrent: (...args: [object, string]) => mockAssertHold(...args),
  retireWasmClientForCaughtTrap: (...args: unknown[]) => mockRetireTrap(...args)
}));
const mockProxySyncState = jest.fn(async () => {});
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: {
    buildPswapCancelRequest: (...args: unknown[]) => mockBuildReclaim(...args),
    syncState: () => mockProxySyncState()
  }
}));
const mockSyncPhaseOverride: { current?: 'sync_chain' | 'fee_faucet_read' | 'undefined' } = {};
jest.mock('../sdk/sync-and-record-fee-faucet', () => ({
  syncAndRecordFeeFaucet: async (
    _client: unknown,
    sync: () => Promise<void>,
    _assertLive?: () => void,
    onPhase?: (phase: 'sync_chain' | 'fee_faucet_read' | undefined) => void
  ) => {
    const phase =
      mockSyncPhaseOverride.current === 'undefined' ? undefined : (mockSyncPhaseOverride.current ?? 'sync_chain');
    onPhase?.(phase);
    return sync();
  }
}));

const privateFailure = () =>
  new Error('unclassified private-account 0xabcdef1234 amount 987654321 https://private-boundary.example/path');
const service = async () => {
  const account = Account.deserialize(new Uint8Array());
  return MultisigService.init(
    account,
    'private-key',
    'private-commitment',
    async () => 'signature',
    'https://guardian.invalid'
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  mockSyncPhaseOverride.current = undefined;
});

it('keeps a plain chain-sync rejection as the existing wrapper and original cause', async () => {
  const error = privateFailure();
  mockChainSync.mockRejectedValueOnce(error);
  const loaded = await service();
  const rejected: unknown = await loaded.createConsumeNotesProposal(['private-note']).catch(value => value);
  expect(rejected).toBeInstanceOf(ProposalChainSyncError);
  expect(rejected instanceof ProposalChainSyncError ? rejected.cause : undefined).toBe(error);
  expect(snapshotCrashDiagnostics(rejected)).toEqual({ proposalStep: 'chain_sync' });
  expect(mockConsumeProposal).not.toHaveBeenCalled();
  expect(mockRetireTrap).not.toHaveBeenCalled();
});

it.each(['lock admission', 'client build', 'hold validation'])(
  'keeps a pre-sync %s rejection raw and unlabelled',
  async boundary => {
    const loaded = await service();
    const error = privateFailure();
    if (boundary === 'lock admission') mockLockAdmission.mockRejectedValueOnce(error);
    else if (boundary === 'client build') mockGetMidenClient.mockRejectedValueOnce(error);
    else {
      mockAssertHold.mockImplementationOnce(() => {
        throw error;
      });
    }
    await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({});
    expect(mockChainSync).not.toHaveBeenCalled();
    expect(mockConsumeProposal).not.toHaveBeenCalled();
    expect(mockReclaimProposal).not.toHaveBeenCalled();
    expect(mockRetireTrap).not.toHaveBeenCalled();
  }
);

it('retires a sync trap in its hold and rethrows it raw without a chain-sync diagnostic', async () => {
  const loaded = await service();
  const trap = new WebAssembly.RuntimeError('unreachable');
  mockChainSync.mockRejectedValueOnce(trap);
  await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(trap);
  expect(snapshotCrashDiagnostics(trap)).toEqual({});
  expect(mockRetireTrap).toHaveBeenCalledTimes(1);
  expect(mockRetireTrap).toHaveBeenCalledWith(hold, trap);
  expect(mockConsumeProposal).not.toHaveBeenCalled();
  expect(mockReclaimProposal).not.toHaveBeenCalled();
});

it.each([
  { label: 'watchdog eviction', failure: () => new WasmClientPoisonedError('watchdog') },
  { label: 'realm-error eviction', failure: () => new WasmClientPoisonedError('realm-error') },
  { label: 'offscreen abort', failure: () => new OperationAbortedError('private-operation', 'deadline') },
  { label: 'terminated client', failure: () => new Error('Client terminated') },
  { label: 'terminated web client', failure: () => new Error('WebClient terminated') }
])('keeps a sync $label raw without retirement, proposal or a chain-sync diagnostic', async ({ failure }) => {
  const loaded = await service();
  const error = failure();
  mockChainSync.mockRejectedValueOnce(error);
  await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({});
  expect(mockChainSync).toHaveBeenCalledTimes(1);
  expect(mockRetireTrap).not.toHaveBeenCalled();
  expect(mockConsumeProposal).not.toHaveBeenCalled();
  expect(mockReclaimProposal).not.toHaveBeenCalled();
});

it('names the signer facts beside the step on a Guardian authentication refusal, and only on one', async () => {
  const facts = { guardianSignerInSet: 'no', guardianSigningKey: 'hot', hotKeyRotationPending: 'yes' } as const;
  const refusal = Object.assign(privateFailure(), {
    name: 'GuardianHttpError',
    status: 401,
    code: 'authentication_failed'
  });
  mockConsumeProposal.mockRejectedValueOnce(refusal);
  const loaded = await service();
  loaded.authFacts = facts;
  await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(refusal);
  expect(snapshotCrashDiagnostics(refusal)).toEqual({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'unmatched',
    ...facts
  });
  const other = privateFailure();
  mockConsumeProposal.mockRejectedValueOnce(other);
  await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(other);
  expect(snapshotCrashDiagnostics(other)).toEqual({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'unmatched'
  });
});

it('names the signer facts on a Guardian authentication refusal while signing, for either signing path', async () => {
  const facts = { guardianSignerInSet: 'yes', guardianSigningKey: 'cold', hotKeyRotationPending: 'no' } as const;
  const loaded = await service();
  loaded.authFacts = facts;
  for (const { sign, expected } of [
    { sign: () => loaded.signProposal('private-proposal'), expected: facts },
    {
      sign: () => loaded.signAndCreateTransactionRequest('private-proposal'),
      expected: { ...facts, proposalStep: 'proposal_sign' }
    }
  ]) {
    const refusal = Object.assign(privateFailure(), {
      name: 'GuardianHttpError',
      status: 401,
      code: 'authentication_failed'
    });
    mockSignProposal.mockRejectedValueOnce(refusal);
    await expect(sign()).rejects.toBe(refusal);
    expect(snapshotCrashDiagnostics(refusal)).toEqual(expected);
  }
  const other = privateFailure();
  mockSignProposal.mockRejectedValueOnce(other);
  await expect(loaded.signProposal('private-proposal')).rejects.toBe(other);
  expect(snapshotCrashDiagnostics(other)).toEqual({});
});

it('names the consume proposal rejection without wrapping the original Error', async () => {
  const error = privateFailure();
  mockConsumeProposal.mockRejectedValueOnce(error);
  const loaded = await service();
  await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'unmatched'
  });
});

it('keeps a reclaim build failure before persistence or proposal creation', async () => {
  const error = privateFailure();
  mockBuildReclaim.mockRejectedValueOnce(error);
  const persist = jest.fn(async () => {});
  const loaded = await service();
  await expect(loaded.createPswapCancelProposal('private-note', persist)).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'reclaim_build' });
  expect(persist).not.toHaveBeenCalled();
  expect(mockReclaimProposal).not.toHaveBeenCalled();
});

it('keeps a reclaim persistence failure before proposal creation', async () => {
  const error = privateFailure();
  const loaded = await service();
  const bytesSeen: Uint8Array[] = [];
  await expect(
    loaded.createPswapCancelProposal('private-note', async bytes => {
      bytesSeen.push(bytes);
      throw error;
    })
  ).rejects.toBe(error);
  expect(bytesSeen).toEqual([new Uint8Array([3, 4])]);
  expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'reclaim_persist' });
  expect(mockReclaimProposal).not.toHaveBeenCalled();
});

it('names a reclaim proposal rejection only after its bytes were persisted', async () => {
  const error = privateFailure();
  const order: string[] = [];
  mockReclaimProposal.mockImplementationOnce(async () => {
    order.push('proposal');
    throw error;
  });
  const loaded = await service();
  await expect(
    loaded.createPswapCancelProposal('private-note', async () => {
      order.push('persist');
    })
  ).rejects.toBe(error);
  expect(order).toEqual(['persist', 'proposal']);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'pswap_cancel',
    proposalCreateFamily: 'unmatched'
  });
});

it('returns successful ordinary and reclaim proposals with unchanged request bytes', async () => {
  const loaded = await service();
  expect(await loaded.createConsumeNotesProposal(['private-note'])).toEqual({ id: 'private-proposal', nonce: 7 });
  const persisted: Uint8Array[] = [];
  expect(
    await loaded.createPswapCancelProposal('private-note', async bytes => {
      persisted.push(bytes);
    })
  ).toEqual({ id: 'private-reclaim-proposal', nonce: 8 });
  expect(persisted).toEqual([new Uint8Array([3, 4])]);
  expect(mockReclaimProposal).toHaveBeenCalledWith(41, u8ToB64(Uint8Array.of(9)), {
    boundBlockNum: 100,
    proposalType: 'custom',
    description: '',
    rawProposalType: 'custom_transaction',
    requiredSignatures: 1
  });
});

describe('a rebased custom proposal (Sentry BREAD-WALLET-35)', () => {
  it.each([
    {
      boundary: 'request read',
      fail: (error: Error) =>
        mockRequestDeserialize.mockImplementationOnce(() => {
          throw error;
        })
    },
    { boundary: 'fee builder', fail: (error: Error) => mockFeeBuilder.mockRejectedValueOnce(error) },
    {
      boundary: 'request rebuild',
      fail: (error: Error) =>
        mockRebasedSerialize.mockImplementationOnce(() => {
          throw error;
        })
    }
  ])('names a failed $boundary as the rebase build, before any proposal', async ({ fail }) => {
    const error = privateFailure();
    fail(error);
    const loaded = await service();
    await expect(loaded.createRebasedCustomProposal(new Uint8Array([1]), 'swap')).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'rebase_build' });
    expect(mockReclaimProposal).not.toHaveBeenCalled();
  });

  it('keeps a lost hold after the rebuild unlabelled', async () => {
    const error = privateFailure();
    const loaded = await service();
    mockAssertHold.mockImplementation((_hold, label) => {
      if (label.includes('after the fee-aware builder')) throw error;
    });
    try {
      await expect(loaded.createRebasedCustomProposal(new Uint8Array([1]), 'swap')).rejects.toBe(error);
    } finally {
      mockAssertHold.mockImplementation(() => {});
    }
    expect(snapshotCrashDiagnostics(error)).toEqual({});
  });

  it('names the guardian rejecting the rebuilt request as proposal creation, not the rebuild', async () => {
    const error = privateFailure();
    mockReclaimProposal.mockRejectedValueOnce(error);
    const loaded = await service();
    await expect(loaded.createRebasedCustomProposal(new Uint8Array([1]), 'swap')).rejects.toBe(error);
    expect(mockReclaimProposal).toHaveBeenCalledWith(41, u8ToB64(Uint8Array.of(9)), {
      boundBlockNum: 100,
      proposalType: 'custom',
      description: '',
      rawProposalType: 'swap',
      requiredSignatures: 1
    });
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'proposal_create',
      proposalCreateApi: 'swap',
      proposalCreateFamily: 'unmatched'
    });
  });

  it('returns the proposal and the bytes it was made from', async () => {
    const loaded = await service();
    await expect(loaded.createRebasedCustomProposal(new Uint8Array([1]), 'swap')).resolves.toEqual({
      proposal: { id: 'private-reclaim-proposal', nonce: 8 },
      requestBytes: new Uint8Array([5, 6])
    });
  });
});

it.each([
  ['LegacyConsumeNotesNoteMissingError', 'consume_notes_legacy_note_missing', 'consume_note_missing'],
  ['ConsumeNoteNotAuthenticatedError', 'consume_notes_note_not_authenticated', 'consume_note_not_verified'],
  ['ConsumeNotesMetadataOversizeError', 'consume_notes_metadata_oversize', 'consume_metadata_oversize'],
  ['MultisigAuthArgsMissingError', 'multisig_auth_args_missing', 'multisig_required_args_missing'],
  ['BoundBlockNotDeclaredError', 'bound_block_not_declared', 'bound_block_not_declared'],
  ['TransactionSummaryLayoutError', 'transaction_summary_layout_unsupported', 'summary_layout_unsupported']
])('observes only the actual consume rejection family %s without changing the SDK call', async (name, code, family) => {
  const loaded = await service();
  const ids = ['private-note'];
  const error = Object.assign(new Error('failed to get input note: private-canary'), { name, code });
  mockConsumeProposal.mockRejectedValueOnce(error);
  await expect(loaded.createConsumeNotesProposal(ids)).rejects.toBe(error);
  expect(mockConsumeProposal).toHaveBeenCalledTimes(1);
  expect(mockConsumeProposal).toHaveBeenCalledWith(ids);
  const snapshot = snapshotCrashDiagnostics(error);
  expect(snapshot).toMatchObject({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: family
  });
  expect(Object.prototype.hasOwnProperty.call(snapshot, 'proposalCreateNoteVerifyReason')).toBe(
    family === 'consume_note_not_verified'
  );
  expect(snapshot.proposalCreateNoteVerifyReason).toBe(
    family === 'consume_note_not_verified' ? 'unreadable' : undefined
  );
});

it('observes the exact consume-note verify reason for a 0.22.0 ConsumeNoteNotAuthenticatedError', async () => {
  const loaded = await service();
  const noteId = `0x${'12'.repeat(32)}`;
  const reason = 'the local store holds no inclusion proof to pin it with';
  const error = Object.assign(new Error(`consume_notes: note ${noteId} could not be authenticated: ${reason}`), {
    name: 'ConsumeNoteNotAuthenticatedError',
    code: 'consume_notes_note_not_authenticated',
    noteId,
    reason
  });
  mockConsumeProposal.mockRejectedValueOnce(error);
  await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toEqual({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'consume_note_not_verified',
    proposalCreateNoteVerifyReason: 'local_proof_missing'
  });
});

it('does not carry a reused consume rejection observation into later signing', async () => {
  const loaded = await service();
  const error = new Error('failed to get account: private');
  mockConsumeProposal.mockRejectedValueOnce(error);
  await expect(loaded.createConsumeNotesProposal(['private'])).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toHaveProperty('proposalCreateFamily', 'sdk_account_read');
  mockSignProposal.mockRejectedValueOnce(error);
  await loaded.signAndCreateTransactionRequest('private-proposal').catch(() => {});
  expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('proposalCreateFamily');
  const { snapshotProposalCreateDiagnostics } = await import('lib/telemetry/proposal-create-diagnostics');
  expect(snapshotProposalCreateDiagnostics(error)).toBeUndefined();
});

it('clears an earlier inline proving observation when the same Error is rejected by creation', async () => {
  const { annotateGuardianProving } = await import('lib/telemetry/guardian-proving-diagnostics');
  const error = new Error('failed to get account: private');
  annotateGuardianProving(error, { guardianProvingSubstep: 'prove_local' });
  const loaded = await service();
  mockConsumeProposal.mockRejectedValueOnce(error);
  await expect(loaded.createConsumeNotesProposal(['private'])).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toHaveProperty('proposalCreateFamily', 'sdk_account_read');
  expect(snapshotCrashDiagnostics(error)).not.toHaveProperty('guardianProvingSubstep');
});

it('rebinds a reused signing rejection to the next actual consume-creation boundary', async () => {
  const loaded = await service();
  const error = new Error('failed to get account: private');
  mockSignProposal.mockRejectedValueOnce(error);
  await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
  expect(snapshotCrashDiagnostics(error)).toHaveProperty('proposalStep', 'proposal_sign');
  const ids = ['private-note'];
  mockConsumeProposal.mockRejectedValueOnce(error);
  await expect(loaded.createConsumeNotesProposal(ids)).rejects.toBe(error);
  expect(mockSignProposal).toHaveBeenCalledTimes(1);
  expect(mockConsumeProposal).toHaveBeenCalledTimes(1);
  expect(mockConsumeProposal).toHaveBeenCalledWith(ids);
  expect(snapshotCrashDiagnostics(error)).toMatchObject({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'sdk_account_read'
  });
});

it('keeps current innermost creation evidence while an older outer boundary propagates the rejection', async () => {
  const loaded = await service();
  const error = new Error('failed to get account: private');
  mockConsumeProposal.mockRejectedValueOnce(error);
  await expect(withProposalStep('sign_lock', () => loaded.createConsumeNotesProposal(['private-note']))).rejects.toBe(
    error
  );
  expect(snapshotCrashDiagnostics(error)).toMatchObject({
    proposalStep: 'proposal_create',
    proposalCreateApi: 'consume_notes',
    proposalCreateFamily: 'sdk_account_read'
  });
  expect(mockConsumeProposal).toHaveBeenCalledTimes(1);
});

it.each(['proposal_sign', 'proposal_create'] as const)(
  'replaces the complete stale %s group when a new consume rejection is observed',
  async proposalStep => {
    const loaded = await service();
    const error = new Error('failed to get account: private');
    annotateCrash(error, { proposalStep, proposalGuard: 'hot_key_missing', securityChange: 'switch-guardian' });
    mockConsumeProposal.mockRejectedValueOnce(error);
    await expect(
      withProposalStep('sign_lock', () => loaded.createConsumeNotesProposal(['private-note']), 'replace-hot-key')
    ).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'proposal_create',
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'sdk_account_read'
    });
    expect(mockConsumeProposal).toHaveBeenCalledTimes(1);
  }
);

describe('signing timeout diagnostics in signAndCreateTransactionRequest', () => {
  const fakeUrl = 'https://private-guardian.invalid/delta?id=secret';
  const fakeSecrets = 'mtst1qfake000000000000000000000000 0x' + 'cd'.repeat(32) + ' amount 987654321 ' + fakeUrl;
  let nowMs = 1_000;

  beforeEach(() => {
    nowMs = 1_000;
    mockRunningNow = () => nowMs;
    mockLockEviction = undefined;
  });

  afterEach(() => {
    mockRunningNow = undefined;
    mockLockEviction = undefined;
  });

  it('annotates closed source and wait bucket for proposal_sign timeout without altering the rejection', async () => {
    const loaded = await service();
    const error = new GuardianRequestTimeoutError(fakeUrl, 60_000);
    mockLockAdmission.mockImplementationOnce(async () => {
      nowMs += 65_000;
    });
    mockSignProposal.mockImplementationOnce(async () => {
      nowMs += 60_000;
      throw error;
    });
    await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'proposal_sign',
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '60_to_120s'
    });
  });

  it('excludes mobile JS freeze gaps from signingStepWaitBucket using runningNow', async () => {
    const loaded = await service();
    const error = new GuardianRequestTimeoutError(fakeUrl, 60_000);
    const perfSpy = jest.spyOn(performance, 'now');
    let wallMs = 200_000;
    perfSpy.mockImplementation(() => wallMs);
    try {
      mockSignProposal.mockImplementationOnce(async () => {
        wallMs += 130_000;
        nowMs += 5_000;
        throw error;
      });
      await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
      expect(snapshotCrashDiagnostics(error)).toEqual({
        proposalStep: 'proposal_sign',
        signingTimeoutSource: 'guardian_request_timeout',
        signingStepWaitBucket: 'under_10s'
      });
    } finally {
      perfSpy.mockRestore();
    }
  });

  it('annotates sign_lock wait bucket from lock entry when lock admission times out', async () => {
    const loaded = await service();
    const error = new Error(`lock wait timed out ${fakeSecrets}`);
    mockLockAdmission.mockImplementationOnce(async () => {
      nowMs += 15_000;
      throw error;
    });
    await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'sign_lock',
      signingTimeoutSource: 'other_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
  });

  it('annotates watchdog eviction from withWasmClientLock using immutable lock entry time', async () => {
    const loaded = await service();
    const error = new WasmClientPoisonedError('watchdog');
    markLockWatchdogEviction(error);
    let evict!: (reason: unknown) => void;
    mockLockEviction = new Promise<never>((_resolve, reject) => {
      evict = reject;
    });
    mockLockAdmission.mockImplementationOnce(async () => {
      nowMs += 25_000;
    });
    mockSignProposal.mockImplementationOnce(async () => {
      nowMs += 35_000;
      return { metadata: { proposalType: 'send' } };
    });
    mockCreateRequest.mockImplementationOnce(
      () =>
        new Promise(() => {
          nowMs += 5_000;
          evict(error);
        })
    );
    await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'sign_lock',
      signingTimeoutSource: 'wasm_lock_watchdog',
      signingStepWaitBucket: '60_to_120s'
    });
  });

  it('annotates proposal_request watchdog error with the active step start time', async () => {
    const loaded = await service();
    const error = new WasmClientPoisonedError('watchdog');
    markLockWatchdogEviction(error);
    mockLockAdmission.mockImplementationOnce(async () => {
      nowMs += 40_000;
    });
    mockSignProposal.mockImplementationOnce(async () => {
      nowMs += 25_000;
      return { metadata: { proposalType: 'send' } };
    });
    mockCreateRequest.mockImplementationOnce(async () => {
      nowMs += 15_000;
      throw error;
    });
    await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'proposal_request',
      signingTimeoutSource: 'wasm_lock_watchdog',
      signingStepWaitBucket: '10_to_30s'
    });
  });

  it('annotates custom_advice timeouts, leaves synchronous custom_request_build unannotated, and clears reused errors', async () => {
    const loaded = await service();
    const adviceError = new GuardianRequestTimeoutError(fakeUrl, 60_000);
    mockLockAdmission.mockImplementationOnce(async () => {
      nowMs += 20_000;
    });
    mockSignProposal.mockImplementationOnce(async () => {
      nowMs += 20_000;
      return { metadata: { proposalType: 'custom' } };
    });
    mockPrepareCustom.mockImplementationOnce(async () => {
      nowMs += 12_000;
      throw adviceError;
    });
    await expect(loaded.signAndCreateTransactionRequest('private-proposal', new Uint8Array([1]))).rejects.toBe(
      adviceError
    );
    expect(snapshotCrashDiagnostics(adviceError)).toEqual({
      proposalStep: 'custom_advice',
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });

    const buildError = new GuardianRequestTimeoutError(fakeUrl, 60_000);
    mockSignProposal.mockResolvedValueOnce({ metadata: { proposalType: 'custom' } });
    mockPrepareCustom.mockResolvedValueOnce({});
    mockRequestDeserialize.mockImplementationOnce(() => {
      nowMs += 31_000;
      throw buildError;
    });
    await expect(loaded.signAndCreateTransactionRequest('private-proposal', new Uint8Array([1]))).rejects.toBe(
      buildError
    );
    expect(snapshotSigningTimeout(buildError)).toBeUndefined();
    expect(snapshotCrashDiagnostics(buildError)).toEqual({
      proposalStep: 'custom_request_build'
    });

    mockConsumeProposal.mockRejectedValueOnce(adviceError);
    await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(adviceError);
    expect(snapshotSigningTimeout(adviceError)).toBeUndefined();
    expect(snapshotCrashDiagnostics(adviceError)).toEqual({
      proposalStep: 'proposal_create',
      proposalCreateApi: 'consume_notes',
      proposalCreateFamily: 'unmatched'
    });

    const reusedInBuild = new GuardianRequestTimeoutError(fakeUrl, 60_000);
    mockSignProposal.mockResolvedValueOnce({ metadata: { proposalType: 'custom' } });
    mockPrepareCustom.mockRejectedValueOnce(reusedInBuild);
    await expect(loaded.signAndCreateTransactionRequest('private-proposal', new Uint8Array([1]))).rejects.toBe(
      reusedInBuild
    );
    expect(snapshotCrashDiagnostics(reusedInBuild)).toMatchObject({
      proposalStep: 'custom_advice',
      signingTimeoutSource: 'guardian_request_timeout'
    });
    mockSignProposal.mockResolvedValueOnce({ metadata: { proposalType: 'custom' } });
    mockPrepareCustom.mockResolvedValueOnce({});
    mockRequestDeserialize.mockImplementationOnce(() => {
      throw reusedInBuild;
    });
    await expect(loaded.signAndCreateTransactionRequest('private-proposal', new Uint8Array([1]))).rejects.toBe(
      reusedInBuild
    );
    expect(snapshotSigningTimeout(reusedInBuild)).toBeUndefined();
    expect(snapshotCrashDiagnostics(reusedInBuild)).toEqual({
      proposalStep: 'custom_request_build'
    });
  });

  it('does not annotate non-timeout errors during signing', async () => {
    const loaded = await service();
    const error = privateFailure();
    mockSignProposal.mockRejectedValueOnce(error);
    await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(error);
    expect(snapshotCrashDiagnostics(error)).toEqual({ proposalStep: 'proposal_sign' });
  });
});

describe('chain_sync timeout owner diagnostics', () => {
  it.each([
    ['sync_chain', 'proposal_sync_chain'],
    ['fee_faucet_read', 'proposal_fee_faucet_read']
  ] as const)('tags %s timeout inside withChainSyncedHold as %s', async (phase, owner) => {
    mockSyncPhaseOverride.current = phase;
    mockChainSync.mockRejectedValueOnce(new Error('request timed out'));
    const loaded = await service();
    const rejected: unknown = await loaded.createConsumeNotesProposal(['private-note']).catch(value => value);
    expect(rejected).toBeInstanceOf(ProposalChainSyncError);
    expect(snapshotCrashDiagnostics(rejected)).toEqual({
      proposalStep: 'chain_sync',
      chainSyncTimeoutOwner: owner
    });
  });

  it('omits chainSyncTimeoutOwner when withChainSyncedHold phase is cleared before failure', async () => {
    mockSyncPhaseOverride.current = 'undefined';
    mockChainSync.mockRejectedValueOnce(new Error('request timed out'));
    const loaded = await service();
    const rejected: unknown = await loaded.createConsumeNotesProposal(['private-note']).catch(value => value);
    expect(rejected).toBeInstanceOf(ProposalChainSyncError);
    expect(snapshotChainSyncTimeout(rejected)).toBeUndefined();
    expect(snapshotCrashDiagnostics(rejected)).toEqual({ proposalStep: 'chain_sync' });
  });

  it('omits chainSyncTimeoutOwner on non-timeout chain_sync failures and clears on reused errors', async () => {
    mockChainSync.mockRejectedValueOnce(privateFailure());
    const loaded = await service();
    const plain: unknown = await loaded.createConsumeNotesProposal(['private-note']).catch(value => value);
    expect(plain).toBeInstanceOf(ProposalChainSyncError);
    expect(snapshotChainSyncTimeout(plain)).toBeUndefined();
    expect(snapshotCrashDiagnostics(plain)).toEqual({ proposalStep: 'chain_sync' });

    mockChainSync.mockRejectedValueOnce(new Error('request timed out'));
    const timeoutError: unknown = await loaded.createConsumeNotesProposal(['private-note']).catch(value => value);
    expect(snapshotCrashDiagnostics(timeoutError)).toEqual({
      proposalStep: 'chain_sync',
      chainSyncTimeoutOwner: 'proposal_sync_chain'
    });
    mockSignProposal.mockRejectedValueOnce(timeoutError);
    await expect(loaded.signAndCreateTransactionRequest('private-proposal')).rejects.toBe(timeoutError);
    expect(snapshotChainSyncTimeout(timeoutError)).toBeUndefined();
    expect(snapshotCrashDiagnostics(timeoutError)).toEqual({
      proposalStep: 'proposal_sign',
      signingTimeoutSource: 'other_timeout',
      signingStepWaitBucket: 'under_10s'
    });
  });

  it('tags adoptGuardianStateOnce hook timeouts and rotation syncState timeouts', async () => {
    const loaded = await service();
    const phase = { syncing: false, abandoned: false };
    mockSyncState.mockImplementationOnce(async function (this: {
      getOnChainCommitment: (accountId: string) => Promise<string>;
    }) {
      await this.getOnChainCommitment('private-account');
      return { source: 'local' as const };
    });
    mockGetOnChainCommitment.mockRejectedValueOnce(new Error('commitment read timed out'));
    const commitmentErr: unknown = await loaded.adoptGuardianStateOnce(undefined, phase).catch(value => value);
    expect(commitmentErr).toBeInstanceOf(ProposalChainSyncError);
    expect(snapshotCrashDiagnostics(commitmentErr)).toEqual({
      proposalStep: 'chain_sync',
      chainSyncTimeoutOwner: 'adopt_commitment_read'
    });

    mockSyncState.mockImplementationOnce(async function (this: { syncChain: () => Promise<void> }) {
      await this.syncChain();
      return { source: 'local' as const };
    });
    mockMultisigSyncChain.mockRejectedValueOnce(new Error('syncChain timed out'));
    const adoptSyncErr: unknown = await loaded.adoptGuardianStateOnce(undefined, phase).catch(value => value);
    expect(adoptSyncErr).toBeInstanceOf(ProposalChainSyncError);
    expect(snapshotCrashDiagnostics(adoptSyncErr)).toEqual({
      proposalStep: 'chain_sync',
      chainSyncTimeoutOwner: 'adopt_sync_chain'
    });

    mockProxySyncState.mockRejectedValueOnce(new Error('syncState timed out'));
    const rotationErr: unknown = await (
      loaded as unknown as {
        syncBeforeRotationBuild: (label: string, syncPhase: { syncing: boolean; abandoned: boolean }) => Promise<void>;
      }
    )
      .syncBeforeRotationBuild('switch-guardian-sync', { syncing: false, abandoned: false })
      .catch(value => value);
    expect(rotationErr).toBeInstanceOf(ProposalChainSyncError);
    expect(snapshotCrashDiagnostics(rotationErr)).toEqual({
      proposalStep: 'chain_sync',
      chainSyncTimeoutOwner: 'switch_guardian_sync_state'
    });
  });

  it('keeps kills and traps raw without chainSyncTimeoutOwner', async () => {
    const loaded = await service();
    const poison = new WasmClientPoisonedError('watchdog');
    markLockWatchdogEviction(poison);
    mockProxySyncState.mockRejectedValueOnce(poison);
    await expect(
      (
        loaded as unknown as {
          syncBeforeRotationBuild: (
            label: string,
            syncPhase: { syncing: boolean; abandoned: boolean }
          ) => Promise<void>;
        }
      ).syncBeforeRotationBuild('switch-guardian-sync', { syncing: false, abandoned: false })
    ).rejects.toBe(poison);
    expect(snapshotChainSyncTimeout(poison)).toBeUndefined();

    const holdPoison = new WasmClientPoisonedError('watchdog', new Error('timed out'));
    mockSyncPhaseOverride.current = 'sync_chain';
    mockChainSync.mockRejectedValueOnce(holdPoison);
    await expect(loaded.createConsumeNotesProposal(['private-note'])).rejects.toBe(holdPoison);
    expect(snapshotChainSyncTimeout(holdPoison)).toBeUndefined();

    const syncBeforeRotation = (
      loaded as unknown as {
        syncBeforeRotationBuild: (label: string, syncPhase: { syncing: boolean; abandoned: boolean }) => Promise<void>;
      }
    ).syncBeforeRotationBuild.bind(loaded);
    const phase = { syncing: false, abandoned: false };
    const rawErrors = [
      () => new WebAssembly.RuntimeError('unreachable'),
      () => new OperationAbortedError('op-test', 'deadline')
    ];
    for (const makeError of rawErrors) {
      const rotationRaw = makeError();
      mockProxySyncState.mockRejectedValueOnce(rotationRaw);
      await expect(syncBeforeRotation('switch-guardian-sync', { syncing: false, abandoned: false })).rejects.toBe(
        rotationRaw
      );
      expect(snapshotChainSyncTimeout(rotationRaw)).toBeUndefined();

      const commitmentRaw = makeError();
      mockSyncState.mockImplementationOnce(async function (this: {
        getOnChainCommitment: (accountId: string) => Promise<string>;
      }) {
        await this.getOnChainCommitment('private-account');
        return { source: 'local' as const };
      });
      mockGetOnChainCommitment.mockRejectedValueOnce(commitmentRaw);
      await expect(loaded.adoptGuardianStateOnce(undefined, phase)).rejects.toBe(commitmentRaw);
      expect(snapshotChainSyncTimeout(commitmentRaw)).toBeUndefined();

      const adoptSyncRaw = makeError();
      mockSyncState.mockImplementationOnce(async function (this: { syncChain: () => Promise<void> }) {
        await this.syncChain();
        return { source: 'local' as const };
      });
      mockMultisigSyncChain.mockRejectedValueOnce(adoptSyncRaw);
      await expect(loaded.adoptGuardianStateOnce(undefined, phase)).rejects.toBe(adoptSyncRaw);
      expect(snapshotChainSyncTimeout(adoptSyncRaw)).toBeUndefined();
    }
  });

  it('tracks and restores phase.chainSyncTimeoutOwner across rotation, adopt, and withChainSyncedHold', async () => {
    const loaded = await service();
    const phase: ProposalSyncPhase = { syncing: false, abandoned: false };
    const seen: Array<{ syncing: boolean; owner: ProposalSyncPhase['chainSyncTimeoutOwner'] }> = [];
    const record = () => seen.push({ syncing: phase.syncing, owner: phase.chainSyncTimeoutOwner });
    mockProxySyncState.mockImplementationOnce(async () => {
      record();
    });
    mockSyncState.mockImplementationOnce(async function (this: {
      getOnChainCommitment: (accountId: string) => Promise<string>;
      syncChain: () => Promise<void>;
    }) {
      await this.getOnChainCommitment('private-account');
      await this.syncChain();
      return { source: 'local' as const };
    });
    mockGetOnChainCommitment.mockImplementationOnce(async () => {
      record();
      return '0x0';
    });
    mockMultisigSyncChain.mockImplementationOnce(async () => {
      record();
    });
    await (
      loaded as unknown as {
        syncBeforeRotationBuild: (label: string, syncPhase: ProposalSyncPhase) => Promise<void>;
      }
    ).syncBeforeRotationBuild('switch-guardian-sync', phase);
    expect(seen).toEqual([
      { syncing: true, owner: 'switch_guardian_sync_state' },
      { syncing: true, owner: 'adopt_commitment_read' },
      { syncing: true, owner: 'adopt_sync_chain' }
    ]);
    expect(phase).toEqual({ syncing: false, abandoned: false });
    expect(Object.prototype.hasOwnProperty.call(phase, 'chainSyncTimeoutOwner')).toBe(false);

    const holdSeen: Array<{ syncing: boolean; owner: ProposalSyncPhase['chainSyncTimeoutOwner'] }> = [];
    const recordHold = () => holdSeen.push({ syncing: phase.syncing, owner: phase.chainSyncTimeoutOwner });
    mockSyncPhaseOverride.current = 'sync_chain';
    mockChainSync.mockImplementationOnce(async () => {
      recordHold();
    });
    await (
      loaded as unknown as {
        withChainSyncedHold: <T>(label: string, body: () => Promise<T>, syncPhase?: ProposalSyncPhase) => Promise<T>;
      }
    ).withChainSyncedHold('switch-guardian proposal', async () => 'ok', phase);
    mockSyncPhaseOverride.current = 'fee_faucet_read';
    mockChainSync.mockImplementationOnce(async () => {
      recordHold();
    });
    await (
      loaded as unknown as {
        withChainSyncedHold: <T>(label: string, body: () => Promise<T>, syncPhase?: ProposalSyncPhase) => Promise<T>;
      }
    ).withChainSyncedHold('switch-guardian proposal', async () => 'ok', phase);
    expect(holdSeen).toEqual([
      { syncing: true, owner: 'proposal_sync_chain' },
      { syncing: true, owner: 'proposal_fee_faucet_read' }
    ]);
    expect(phase).toEqual({ syncing: false, abandoned: false });
    expect(Object.prototype.hasOwnProperty.call(phase, 'chainSyncTimeoutOwner')).toBe(false);

    const nestedPhase: ProposalSyncPhase = {
      syncing: true,
      abandoned: false,
      chainSyncTimeoutOwner: 'proposal_sync_chain'
    };
    mockProxySyncState.mockRejectedValueOnce(new Error('syncState timed out'));
    await expect(
      (
        loaded as unknown as {
          syncBeforeRotationBuild: (label: string, syncPhase: ProposalSyncPhase) => Promise<void>;
        }
      ).syncBeforeRotationBuild('switch-guardian-sync', nestedPhase)
    ).rejects.toBeInstanceOf(ProposalChainSyncError);
    expect(nestedPhase).toEqual({
      syncing: true,
      abandoned: false,
      chainSyncTimeoutOwner: 'proposal_sync_chain'
    });
  });

  it('keeps chainSyncTimeoutOwner unset and preserves pre-existing owner during signProposal importProposal', async () => {
    const loaded = await service();
    mockSignProposal.mockClear();

    const emptyPhase: ProposalSyncPhase = { syncing: false, abandoned: false };
    let seenEmpty: { syncing: boolean; hasOwner: boolean } | undefined;
    mockImportProposal.mockImplementationOnce(async () => {
      seenEmpty = {
        syncing: emptyPhase.syncing,
        hasOwner: Object.prototype.hasOwnProperty.call(emptyPhase, 'chainSyncTimeoutOwner')
      };
      return { id: 'imported-proposal' };
    });
    await loaded.signProposal('prop-id', undefined, '{}', emptyPhase);
    expect(seenEmpty).toEqual({ syncing: true, hasOwner: false });
    expect(emptyPhase).toEqual({ syncing: false, abandoned: false });
    expect(Object.prototype.hasOwnProperty.call(emptyPhase, 'chainSyncTimeoutOwner')).toBe(false);
    expect(mockSignProposal).toHaveBeenCalledWith('imported-proposal');

    const ownedPhase: ProposalSyncPhase = {
      syncing: false,
      abandoned: false,
      chainSyncTimeoutOwner: 'adopt_sync_chain'
    };
    let seenOwned: ProposalSyncPhase | undefined;
    mockImportProposal.mockImplementationOnce(async () => {
      seenOwned = { ...ownedPhase };
      return { id: 'imported-owned' };
    });
    await loaded.signProposal('prop-id', undefined, '{}', ownedPhase);
    expect(seenOwned).toEqual({
      syncing: true,
      abandoned: false,
      chainSyncTimeoutOwner: 'adopt_sync_chain'
    });
    expect(ownedPhase).toEqual({
      syncing: false,
      abandoned: false,
      chainSyncTimeoutOwner: 'adopt_sync_chain'
    });

    const rejectEmptyPhase: ProposalSyncPhase = { syncing: false, abandoned: false };
    const importError = new Error('import failed');
    mockImportProposal.mockRejectedValueOnce(importError);
    await expect(loaded.signProposal('prop-id', undefined, '{}', rejectEmptyPhase)).rejects.toBeInstanceOf(
      ColdProposalAdoptionError
    );
    expect(rejectEmptyPhase).toEqual({ syncing: false, abandoned: false });
    expect(Object.prototype.hasOwnProperty.call(rejectEmptyPhase, 'chainSyncTimeoutOwner')).toBe(false);

    const rejectOwnedPhase: ProposalSyncPhase = {
      syncing: false,
      abandoned: false,
      chainSyncTimeoutOwner: 'adopt_sync_chain'
    };
    mockImportProposal.mockRejectedValueOnce(importError);
    await expect(loaded.signProposal('prop-id', undefined, '{}', rejectOwnedPhase)).rejects.toBeInstanceOf(
      ColdProposalAdoptionError
    );
    expect(rejectOwnedPhase).toEqual({
      syncing: false,
      abandoned: false,
      chainSyncTimeoutOwner: 'adopt_sync_chain'
    });
  });

  it('observes send_p2id proposalCreateFamily for non-shortfall validation rejections without leaking text', async () => {
    const error = new Error(
      'invalid recipient private-account 0xabcdef1234 amount 987654321 https://private-boundary.example/path'
    );
    mockSendProposal.mockRejectedValueOnce(error);
    const loaded = await service();
    await expect(loaded.createSendProposal('private-recipient', 'private-faucet', 100n, 0 as never)).rejects.toBe(
      error
    );
    expect(snapshotCrashDiagnostics(error)).toEqual({
      proposalStep: 'proposal_create',
      proposalCreateApi: 'send_p2id',
      proposalCreateFamily: 'unmatched'
    });
  });
});
