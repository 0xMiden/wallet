import {
  GuardianExecutionInDoubtError,
  GuardianExecutionRefusedError,
  GuardianHttpError,
  type Proposal
} from '@openzeppelin/miden-multisig-client';

import { splitExecutedOutputNotes } from 'lib/miden/activity/fee-notes';

import {
  cacheGuardianExecutionDisabled,
  clearGuardianExecutionCache,
  extractConsumeMetadataFromProposalNotes,
  extractNoteB64FromNoteFileBytes,
  extractSummaryOutputInfo,
  extractSummarySubmitEvidence,
  fetchGuardianExecutionEnabled,
  getDefaultGuardianExecutionWaitMs,
  getGuardianSubmitEvidence,
  GuardianExecutionFailedError,
  inspectNoteFileBytes,
  isConclusiveGuardianExecutionRefusal,
  isGuardianExecutionBusyInDoubt,
  isGuardianExecutionInDoubt,
  isGuardianExecutionNotFound,
  isGuardianExecutionStatusEnabled,
  shouldRequestGuardianExecution,
  withYieldedGuardianExecutionHttp
} from './execution';
import { MultisigService } from './index';
import { getBech32AddressFromAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, yieldWasmClientLock, type WasmLockHold } from '../sdk/miden-client';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';

const mockSyncChain = jest.fn(async () => ({}));
const mockSyncAndRecordFeeFaucet = jest.fn(async (_client: unknown, sync: () => Promise<unknown>) => sync());
const mockTransactionSummaryDeserialize = jest.fn();
const mockNoteFileDeserialize = jest.fn();
const mockNoteDeserialize = jest.fn();

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  Note: { deserialize: (...args: unknown[]) => mockNoteDeserialize(...args) },
  NoteFile: { deserialize: (...args: unknown[]) => mockNoteFileDeserialize(...args) },
  TransactionSummary: { deserialize: (...args: unknown[]) => mockTransactionSummaryDeserialize(...args) }
}));

let lockHeld = false;
let mockClientGeneration = 0;
const activeHold = {} as WasmLockHold;
const lockEvents: string[] = [];

jest.mock('../sdk/wasm-client-poison', () => ({
  ...jest.requireActual('../sdk/wasm-client-poison'),
  wasmClientGeneration: jest.fn(() => mockClientGeneration)
}));

jest.mock('../sdk/miden-client', () => ({
  getMidenClient: jest.fn(async () => ({
    client: {
      syncChain: () => {
        lockEvents.push(`syncChain:lock=${lockHeld}`);
        return mockSyncChain();
      }
    }
  })),
  withWasmClientLock: jest.fn(async (fn: (hold: WasmLockHold) => Promise<unknown>) => {
    lockHeld = true;
    try {
      return await fn(activeHold);
    } finally {
      lockHeld = false;
    }
  }),
  yieldWasmClientLock: jest.fn(async (op: () => Promise<unknown>) => {
    const prev = lockHeld;
    lockHeld = false;
    try {
      return await op();
    } finally {
      lockHeld = prev;
    }
  }),
  assertWasmHoldCurrent: jest.fn(),
  getCurrentWasmLockHold: jest.fn(() => (lockHeld ? activeHold : null)),
  retireWasmClientForCaughtTrap: jest.fn(),
  retireWasmClientForUnheldTrap: jest.fn()
}));

jest.mock('lib/miden/activity/fee-notes', () => ({
  splitExecutedOutputNotes: jest.fn()
}));

jest.mock('../sdk/helpers', () => ({
  ...jest.requireActual('../sdk/helpers'),
  getBech32AddressFromAccountId: jest.fn(() => 'mlcl1nativefee')
}));

jest.mock('../sdk/sync-and-record-fee-faucet', () => ({
  syncAndRecordFeeFaucet: (...args: unknown[]) => mockSyncAndRecordFeeFaucet(args[0], args[1] as () => Promise<unknown>)
}));

const makeProposal = (proposalType: Proposal['metadata']['proposalType'], id = '0xabc'): Proposal =>
  ({
    id,
    nonce: 1,
    txSummary: '',
    metadata: {
      proposalType,
      description: '',
      requiredSignatures: 1
    },
    signatures: []
  }) as unknown as Proposal;

describe('guardian execution capability detection', () => {
  beforeEach(() => {
    clearGuardianExecutionCache();
  });

  it('returns true only when GET /status reports execution.enabled === true', async () => {
    const getStatus = jest.fn(async () => ({
      status: 'ok',
      version: '0.22.0',
      git_commit: 'abc',
      environment: 'local',
      started_at: '2026-01-01T00:00:00Z',
      uptime_seconds: 10,
      execution: { enabled: true }
    }));
    await expect(fetchGuardianExecutionEnabled({ getStatus } as never, 'http://localhost:3000/')).resolves.toBe(true);
    // Cached on repeat call with normalized endpoint.
    await expect(fetchGuardianExecutionEnabled({ getStatus } as never, 'http://LOCALHOST:3000')).resolves.toBe(true);
    expect(getStatus).toHaveBeenCalledTimes(1);
  });

  it('returns false for disabled, pre-0.22, missing method, and failing GET /status', async () => {
    await expect(
      fetchGuardianExecutionEnabled(
        {
          getStatus: async () => ({ version: '0.22.0', execution: { enabled: false, reason: 'prover_not_configured' } })
        } as never,
        'http://localhost:3001'
      )
    ).resolves.toBe(false);
    await expect(
      fetchGuardianExecutionEnabled({ getStatus: async () => ({}) } as never, 'http://localhost:3002')
    ).resolves.toBe(false);
    await expect(fetchGuardianExecutionEnabled(undefined, 'http://localhost:3003')).resolves.toBe(false);
    await expect(
      fetchGuardianExecutionEnabled(
        {
          getStatus: async () => {
            throw new Error('offline');
          }
        } as never,
        'http://localhost:3004'
      )
    ).resolves.toBe(false);
  });

  it.each([
    ['0.20.0', true, false],
    ['0.21.0', true, false],
    ['0.22.0', true, true],
    ['0.22.1', true, true],
    ['1.0.0', true, true],
    [undefined, true, false],
    ['', true, false],
    ['0.22', true, false],
    ['invalid', true, false],
    ['0.22.0', false, false]
  ])('isGuardianExecutionStatusEnabled(version=%p, enabled=%p) === %p', (version, enabled, expected) => {
    expect(isGuardianExecutionStatusEnabled({ version, execution: { enabled } } as never)).toBe(expected);
  });
});

describe('shouldRequestGuardianExecution', () => {
  it('allows guardian_executable p2id/consume proposals and refuses switch_guardian and self_executed', () => {
    expect(shouldRequestGuardianExecution('guardian_executable', makeProposal('p2id'))).toBe(true);
    expect(shouldRequestGuardianExecution('guardian_executable', makeProposal('consume_notes'))).toBe(true);
    expect(shouldRequestGuardianExecution('guardian_executable', makeProposal('switch_guardian'))).toBe(false);
    expect(shouldRequestGuardianExecution('self_executed', makeProposal('p2id'))).toBe(false);
  });
});

describe('withYieldedGuardianExecutionHttp', () => {
  it('yields WASM lock around HTTP calls and restores original methods on throw', async () => {
    const origExec = jest.fn(async (_accountId: string, _proposalId: string) => {
      expect(lockHeld).toBe(false);
      throw new Error('boom');
    });
    const guardian = { executeDeltaProposal: origExec };
    lockHeld = true;
    await expect(
      withYieldedGuardianExecutionHttp(guardian as never, {} as WasmLockHold, () =>
        guardian.executeDeltaProposal('0x1', '0x2')
      )
    ).rejects.toThrow('boom');
    expect(yieldWasmClientLock).toHaveBeenCalledTimes(1);
    expect(guardian.executeDeltaProposal).toBe(origExec);
    expect(lockHeld).toBe(true);
    lockHeld = false;
  });

  it('refcounts concurrent HTTP wrappers so overlapping calls restore originals cleanly', async () => {
    const origExec = jest.fn(async () => 'ok');
    const guardian = { executeDeltaProposal: origExec };
    let resolveFirst!: () => void;
    const firstGate = new Promise<void>(resolve => {
      resolveFirst = resolve;
    });
    const p1 = withYieldedGuardianExecutionHttp(guardian as never, null, async () => {
      await firstGate;
      return guardian.executeDeltaProposal();
    });
    const p2 = withYieldedGuardianExecutionHttp(guardian as never, null, async () => guardian.executeDeltaProposal());
    await p2;
    expect(guardian.executeDeltaProposal).not.toBe(origExec);
    resolveFirst();
    await p1;
    expect(guardian.executeDeltaProposal).toBe(origExec);
  });

  it('checks assertWasmHoldCurrent when a yielded HTTP call rejects and isolates overlapping hold frames', async () => {
    const assertMock = assertWasmHoldCurrent as jest.Mock;
    assertMock.mockClear();
    const holdA = { id: 'a' } as unknown as WasmLockHold;
    const holdB = { id: 'b' } as unknown as WasmLockHold;
    const origExec = jest.fn(async () => {
      throw new Error('http 500');
    });
    const guardian = { executeDeltaProposal: origExec };
    await expect(
      withYieldedGuardianExecutionHttp(guardian as never, holdA, () => guardian.executeDeltaProposal())
    ).rejects.toThrow('http 500');
    expect(assertMock).toHaveBeenCalledWith(holdA, 'guardian execution: before yielding WASM lock for HTTP');
    expect(assertMock).toHaveBeenCalledWith(holdA, 'guardian execution: after resuming WASM lock from HTTP failure');

    assertMock.mockClear();
    const onExecuteStart = jest.fn();
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => {
      releaseA = resolve;
    });
    const origGet = jest.fn(async () => 'meta');
    const origExecOk = jest.fn(async () => 'ok');
    const shared = { getDeltaProposal: origGet, executeDeltaProposal: origExecOk };
    const pA = withYieldedGuardianExecutionHttp(shared as never, holdA, async () => {
      await gateA;
    });
    await withYieldedGuardianExecutionHttp(
      shared as never,
      holdB,
      async () => {
        await shared.getDeltaProposal();
        expect(onExecuteStart).not.toHaveBeenCalled();
        await shared.executeDeltaProposal();
        expect(onExecuteStart).toHaveBeenCalledTimes(1);
      },
      { onExecuteStart }
    );
    expect(assertMock).toHaveBeenCalledWith(holdB, 'guardian execution: before yielding WASM lock for HTTP');
    expect(assertMock).not.toHaveBeenCalledWith(holdA, expect.anything());
    releaseA();
    await pA;
  });

  it('rejects outer promise and never resumes SDK catch/continuation when hold is evicted mid-yield', async () => {
    const assertMock = assertWasmHoldCurrent as jest.Mock;
    assertMock.mockClear();
    const holdA = { id: 'evicted' } as unknown as WasmLockHold;
    const poison = new WasmClientPoisonedError('watchdog', 100);
    assertMock
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw poison;
      });
    const afterCatch = jest.fn();
    const guardian = {
      getDeltaProposal: jest.fn(async () => ({ id: '0x1' }))
    };
    await expect(
      withYieldedGuardianExecutionHttp(guardian as never, holdA, async () => {
        try {
          await guardian.getDeltaProposal();
        } catch {
          afterCatch();
        }
        afterCatch();
      })
    ).rejects.toBe(poison);
    await Promise.resolve();
    expect(afterCatch).not.toHaveBeenCalled();
  });
});

describe('in-doubt and not-found classifiers', () => {
  it('identifies busy in-doubt errors and execution_not_found errors', () => {
    const busyCause = new GuardianExecutionRefusedError({
      code: 'execution_busy',
      message: 'busy',
      retryable: true,
      retryAfterSecs: null,
      blockingProposalId: null,
      cause: new GuardianHttpError(
        409,
        'Conflict',
        JSON.stringify({ code: 'GUARDIAN_EXECUTION_BUSY', message: 'busy', meta: { retryable: true } })
      )
    });
    const inDoubt = new GuardianExecutionInDoubtError({
      proposalId: '0x1',
      pendingTransactionId: '0x2',
      cause: busyCause
    });
    expect(isGuardianExecutionInDoubt(inDoubt)).toBe(true);
    expect(isGuardianExecutionBusyInDoubt(inDoubt)).toBe(true);
    expect(isGuardianExecutionNotFound({ code: 'execution_not_found' })).toBe(true);
    expect(isGuardianExecutionNotFound({ rawCode: 'GUARDIAN_EXECUTION_NOT_FOUND' })).toBe(true);
    expect(isGuardianExecutionNotFound({ code: 'execution_conflict' })).toBe(false);
    expect(
      isConclusiveGuardianExecutionRefusal(
        GuardianExecutionRefusedError.fromGuardian(
          new GuardianHttpError(
            403,
            'Forbidden',
            JSON.stringify({ code: 'GUARDIAN_PROVING_UNAVAILABLE', message: 'disabled', meta: { retryable: false } })
          )
        )
      )
    ).toBe(true);
    expect(
      isConclusiveGuardianExecutionRefusal(
        new GuardianExecutionRefusedError({
          code: 'rate_limit_exceeded',
          message: 'slow down',
          retryable: true,
          retryAfterSecs: null,
          blockingProposalId: null,
          cause: new GuardianHttpError(
            429,
            'Too Many Requests',
            JSON.stringify({ code: 'GUARDIAN_RATE_LIMITED', message: 'slow down', meta: { retryable: true } })
          )
        })
      )
    ).toBe(true);
    expect(
      isConclusiveGuardianExecutionRefusal(
        new GuardianExecutionRefusedError({
          code: 'storage_error',
          message: 'storage failed',
          retryable: false,
          retryAfterSecs: null,
          blockingProposalId: null,
          cause: new GuardianHttpError(
            500,
            'Internal Server Error',
            JSON.stringify({ code: 'GUARDIAN_STORAGE_ERROR', message: 'storage failed', meta: { retryable: false } })
          )
        })
      )
    ).toBe(false);
    expect(
      isConclusiveGuardianExecutionRefusal(
        new GuardianExecutionRefusedError({
          code: 'GUARDIAN_PROVING_UNAVAILABLE',
          message: 'missing cause',
          retryable: false,
          retryAfterSecs: null,
          blockingProposalId: null
        })
      )
    ).toBe(false);
    expect(isConclusiveGuardianExecutionRefusal(busyCause)).toBe(false);
    expect(isConclusiveGuardianExecutionRefusal(new Error('network drop'))).toBe(false);
    const notHeld = new Error('not held');
    notHeld.name = 'ProposalNotHeldLocallyError';
    expect(isConclusiveGuardianExecutionRefusal(notHeld)).toBe(true);
  });
});

describe('MultisigService.executeViaGuardian', () => {
  beforeEach(() => {
    lockHeld = false;
    mockClientGeneration = 0;
    lockEvents.length = 0;
    jest.clearAllMocks();
  });

  const makeService = (overrides: Record<string, unknown> = {}) => {
    const guardianClient = {
      executeDeltaProposal: jest.fn(async (_accountId: string, _proposalId: string) => {
        lockEvents.push(`executeDeltaProposal:lock=${lockHeld}`);
        return { proposalId: '0xabc', state: 'queued', attempt: 1 };
      }),
      getDeltaProposal: jest.fn(),
      signDeltaProposal: jest.fn()
    };
    const multisig = {
      accountId: '0xacc',
      signProposal: jest.fn(async () => {
        lockEvents.push(`signProposal:lock=${lockHeld}`);
      }),
      requestGuardianExecution: jest.fn(async () => {
        await guardianClient.executeDeltaProposal('0xacc', '0xabc');
        return { proposalId: '0xabc', state: 'queued', attempt: 1 };
      }),
      waitForGuardianExecution: jest.fn(async () => {
        lockEvents.push(`waitForGuardianExecution:lock=${lockHeld}`);
        return { proposalId: '0xabc', state: 'committed', attempt: 1 };
      }),
      pendingExecutionTransactionId: jest.fn(async () => '0xpendingtx'),
      discardFailedExecution: jest.fn(async () => true),
      discardPendingExecution: jest.fn(async () => true),
      syncState: jest.fn(async () => {
        lockEvents.push(`syncState:lock=${lockHeld}`);
        return { source: 'local', localNonce: 1n, guardianNonce: 1n };
      }),
      ...overrides
    };
    const client = { guardianClient };
    const service = new MultisigService(
      multisig as never,
      client as never,
      'http://localhost:3000',
      undefined,
      'guardian_executable'
    );
    return { service, multisig, guardianClient };
  };

  it('keeps lock free during HTTP waits and calls syncChain before syncState after commit', async () => {
    const { service, multisig } = makeService();
    const res = await service.executeViaGuardian(makeProposal('p2id'));
    expect(res.execution.state).toBe('committed');
    expect(res.pendingTransactionId).toBe('0xpendingtx');
    expect(lockEvents).toEqual([
      'signProposal:lock=true',
      'executeDeltaProposal:lock=false',
      'waitForGuardianExecution:lock=false',
      'syncChain:lock=true',
      'syncState:lock=true'
    ]);
    expect(multisig.syncState).toHaveBeenCalledTimes(1);
  });

  it('rolls back failed execution via discardFailedExecution', async () => {
    const failedExecution = {
      proposalId: '0xabc',
      state: 'failed',
      attempt: 1,
      error: { code: 'proving_failed', message: 'boom' }
    };
    const { service, multisig } = makeService({
      waitForGuardianExecution: jest.fn(async () => failedExecution),
      pendingExecutionTransactionId: jest.fn(async () => '0xpendingtx')
    });
    await expect(service.executeViaGuardian(makeProposal('p2id'))).rejects.toThrow(GuardianExecutionFailedError);
    expect(multisig.discardFailedExecution).toHaveBeenCalledWith(failedExecution);
    expect(mockSyncChain).not.toHaveBeenCalled();
  });

  it('calls discardFailedExecution when pendingExecutionTransactionId throws on failed execution and reports real rollback result', async () => {
    const failedExecution = {
      proposalId: '0xabc',
      state: 'failed',
      attempt: 1,
      error: { code: 'proving_failed', message: 'boom' }
    };
    const { service, multisig } = makeService({
      waitForGuardianExecution: jest.fn(async () => failedExecution),
      pendingExecutionTransactionId: jest
        .fn()
        .mockResolvedValueOnce('0xpendingtx')
        .mockRejectedValueOnce(new Error('store read failed')),
      discardFailedExecution: jest.fn(async () => false)
    });
    await expect(service.executeViaGuardian(makeProposal('p2id'))).rejects.toMatchObject({
      name: 'GuardianExecutionFailedError',
      rolledBack: false
    });
    expect(multisig.discardFailedExecution).toHaveBeenCalledWith(failedExecution);
  });

  it('wraps post-request waitForGuardianExecution network/timeout errors in GuardianExecutionInDoubtError', async () => {
    const waitError = new Error('network timeout');
    const { service } = makeService({
      waitForGuardianExecution: jest.fn(async () => {
        throw waitError;
      })
    });
    const caught = await service.executeViaGuardian(makeProposal('p2id')).catch(error => error);
    expect(caught).toBeInstanceOf(GuardianExecutionInDoubtError);
    expect(caught.proposalId).toBe('0xabc');
    expect(caught.pendingTransactionId).toBe('0xpendingtx');
    expect(caught.cause).toBe(waitError);
  });

  it('returns committed result even if post-commit syncChain throws', async () => {
    mockSyncChain.mockRejectedValueOnce(new Error('rpc blip'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { service } = makeService();
      const res = await service.executeViaGuardian(makeProposal('p2id'));
      expect(res.execution.state).toBe('committed');
      expect(res.pendingTransactionId).toBe('0xpendingtx');
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('recovers from GuardianExecutionInDoubtError when status reports committed', async () => {
    const inDoubt = new GuardianExecutionInDoubtError({
      proposalId: '0xabc',
      pendingTransactionId: '0xindoubt',
      cause: new Error('network drop')
    });
    const { service, multisig } = makeService({
      requestGuardianExecution: jest.fn(async () => {
        throw inDoubt;
      })
    });
    const res = await service.executeViaGuardian(makeProposal('p2id'));
    expect(res.execution.state).toBe('committed');
    expect(res.pendingTransactionId).toBe('0xindoubt');
    expect(multisig.discardPendingExecution).not.toHaveBeenCalled();
    expect(mockSyncChain).toHaveBeenCalledTimes(1);
  });

  it('retracts crossing and rethrows busy cause when busy in-doubt consume_notes returns execution_not_found and discards pending tx', async () => {
    const busyCause = new GuardianExecutionRefusedError({
      code: 'execution_busy',
      message: 'busy',
      retryable: true,
      retryAfterSecs: null,
      blockingProposalId: null,
      cause: new GuardianHttpError(
        409,
        'Conflict',
        JSON.stringify({ code: 'GUARDIAN_EXECUTION_BUSY', message: 'busy', meta: { retryable: true } })
      )
    });
    const inDoubt = new GuardianExecutionInDoubtError({
      proposalId: '0xabc',
      pendingTransactionId: '0xindoubt',
      cause: busyCause
    });
    const onExecuteNotSubmitted = jest.fn(async () => undefined);
    const { service, multisig, guardianClient } = makeService({
      requestGuardianExecution: jest.fn(async () => {
        await guardianClient.executeDeltaProposal('0xacc', '0xabc');
        throw inDoubt;
      }),
      waitForGuardianExecution: jest.fn(async () => {
        throw new GuardianExecutionRefusedError({
          code: 'execution_not_found',
          message: 'not found',
          retryable: false,
          retryAfterSecs: null,
          blockingProposalId: null
        });
      })
    });
    await expect(
      service.executeViaGuardian(makeProposal('consume_notes'), {
        onBeforeExecute: async () => undefined,
        onExecuteNotSubmitted
      })
    ).rejects.toBe(busyCause);
    expect(multisig.discardPendingExecution).toHaveBeenCalledWith('0xabc');
    expect(onExecuteNotSubmitted).toHaveBeenCalledTimes(1);
  });

  it('keeps busy in-doubt error and submit evidence for consume_notes when discardPendingExecution returns false or throws, and for non-consume proposals without discarding', async () => {
    const makeBusyInDoubt = () => {
      const busyCause = new GuardianExecutionRefusedError({
        code: 'execution_busy',
        message: 'busy',
        retryable: true,
        retryAfterSecs: null,
        blockingProposalId: null,
        cause: new GuardianHttpError(
          409,
          'Conflict',
          JSON.stringify({ code: 'GUARDIAN_EXECUTION_BUSY', message: 'busy', meta: { retryable: true } })
        )
      });
      return new GuardianExecutionInDoubtError({
        proposalId: '0xabc',
        pendingTransactionId: '0xindoubt',
        cause: busyCause
      });
    };
    const notFound = () =>
      new GuardianExecutionRefusedError({
        code: 'execution_not_found',
        message: 'not found',
        retryable: false,
        retryAfterSecs: null,
        blockingProposalId: null
      });

    for (const discardPendingExecution of [
      jest.fn(async () => false),
      jest.fn(async () => {
        throw new Error('store unavailable');
      })
    ]) {
      const inDoubt = makeBusyInDoubt();
      const onExecuteNotSubmitted = jest.fn(async () => undefined);
      const { service, multisig, guardianClient } = makeService({
        discardPendingExecution,
        requestGuardianExecution: jest.fn(async () => {
          await guardianClient.executeDeltaProposal('0xacc', '0xabc');
          throw inDoubt;
        }),
        waitForGuardianExecution: jest.fn(async () => {
          throw notFound();
        })
      });
      await expect(
        service.executeViaGuardian(makeProposal('consume_notes'), {
          onBeforeExecute: async () => undefined,
          onExecuteNotSubmitted
        })
      ).rejects.toBe(inDoubt);
      expect(multisig.discardPendingExecution).toHaveBeenCalledWith('0xabc');
      expect(getGuardianSubmitEvidence(inDoubt)).toEqual(expect.objectContaining({ transactionId: '0xindoubt' }));
      expect(onExecuteNotSubmitted).not.toHaveBeenCalled();
    }

    const sendInDoubt = makeBusyInDoubt();
    const sendRetract = jest.fn(async () => undefined);
    const sendCtx = makeService({
      requestGuardianExecution: jest.fn(async () => {
        await sendCtx.guardianClient.executeDeltaProposal('0xacc', '0xabc');
        throw sendInDoubt;
      }),
      waitForGuardianExecution: jest.fn(async () => {
        throw notFound();
      })
    });
    await expect(
      sendCtx.service.executeViaGuardian(makeProposal('p2id'), {
        onBeforeExecute: async () => undefined,
        onExecuteNotSubmitted: sendRetract
      })
    ).rejects.toBe(sendInDoubt);
    expect(sendCtx.multisig.discardPendingExecution).not.toHaveBeenCalled();
    expect(getGuardianSubmitEvidence(sendInDoubt)).toEqual(expect.objectContaining({ transactionId: '0xindoubt' }));
    expect(sendRetract).not.toHaveBeenCalled();

    const sameProposalBusyCause = new GuardianExecutionRefusedError({
      code: 'GUARDIAN_EXECUTION_BUSY',
      message: 'busy',
      retryable: true,
      retryAfterSecs: null,
      blockingProposalId: ' 0xABC ',
      cause: new GuardianHttpError(
        409,
        'Conflict',
        JSON.stringify({ code: 'GUARDIAN_EXECUTION_BUSY', message: 'busy', meta: { retryable: true } })
      )
    });
    const sameProposalInDoubt = new GuardianExecutionInDoubtError({
      proposalId: '0xabc',
      pendingTransactionId: '0xindoubt',
      cause: sameProposalBusyCause
    });
    const sameProposalRetract = jest.fn(async () => undefined);
    const sameProposalCtx = makeService({
      requestGuardianExecution: jest.fn(async () => {
        await sameProposalCtx.guardianClient.executeDeltaProposal('0xacc', '0xabc');
        throw sameProposalInDoubt;
      }),
      waitForGuardianExecution: jest.fn(async () => {
        throw notFound();
      })
    });
    await expect(
      sameProposalCtx.service.executeViaGuardian(makeProposal('consume_notes'), {
        onBeforeExecute: async () => undefined,
        onExecuteNotSubmitted: sameProposalRetract
      })
    ).rejects.toBe(sameProposalInDoubt);
    expect(sameProposalCtx.multisig.discardPendingExecution).not.toHaveBeenCalled();
    expect(getGuardianSubmitEvidence(sameProposalInDoubt)).toEqual(
      expect.objectContaining({ transactionId: '0xindoubt' })
    );
    expect(sameProposalRetract).not.toHaveBeenCalled();

    const httpMetaBusyCause = new GuardianHttpError(
      409,
      'Conflict',
      JSON.stringify({
        code: 'GUARDIAN_EXECUTION_BUSY',
        message: 'busy',
        meta: { retryable: true, blocking_proposal_id: 'abc' }
      })
    );
    const httpMetaInDoubt = new GuardianExecutionInDoubtError({
      proposalId: `0x${'0'.repeat(61)}abc`,
      pendingTransactionId: '0xindoubt',
      cause: httpMetaBusyCause
    });
    const httpMetaRetract = jest.fn(async () => undefined);
    const httpMetaCtx = makeService({
      requestGuardianExecution: jest.fn(async () => {
        await httpMetaCtx.guardianClient.executeDeltaProposal('0xacc', `0x${'0'.repeat(61)}abc`);
        throw httpMetaInDoubt;
      }),
      waitForGuardianExecution: jest.fn(async () => {
        throw notFound();
      })
    });
    await expect(
      httpMetaCtx.service.executeViaGuardian(
        { ...makeProposal('consume_notes'), id: `0x${'0'.repeat(61)}abc` },
        {
          onBeforeExecute: async () => undefined,
          onExecuteNotSubmitted: httpMetaRetract
        }
      )
    ).rejects.toBe(httpMetaInDoubt);
    expect(httpMetaCtx.multisig.discardPendingExecution).not.toHaveBeenCalled();
    expect(getGuardianSubmitEvidence(httpMetaInDoubt)).toEqual(expect.objectContaining({ transactionId: '0xindoubt' }));
    expect(httpMetaRetract).not.toHaveBeenCalled();
  });

  it('excludes kernel fee note from outputNoteIds and extracts feeAmount and feeFaucetId', () => {
    const free = jest.fn();
    mockTransactionSummaryDeserialize.mockReturnValueOnce({ free });
    (splitExecutedOutputNotes as jest.Mock).mockReturnValueOnce({
      feeNote: {
        id: () => ({ toString: () => '0xfee' }),
        assets: () => ({
          fungibleAssets: () => [{ amount: () => 12345n, faucetId: () => ({ id: 'native' }) }]
        })
      },
      userNotes: [{ id: () => ({ toString: () => '0xuser' }) }]
    });

    const info = extractSummaryOutputInfo('AQID');
    expect(splitExecutedOutputNotes).toHaveBeenCalledWith(expect.anything(), 'recorded');
    expect(getBech32AddressFromAccountId).toHaveBeenCalled();
    expect(info).toEqual({
      outputNoteIds: ['0xuser'],
      feeAmount: 12345n,
      feeFaucetId: 'mlcl1nativefee'
    });
    expect(free).toHaveBeenCalledTimes(1);
  });

  it('returns fee fields from executeViaGuardian after syncChain and syncState', async () => {
    const free = jest.fn();
    mockTransactionSummaryDeserialize.mockReturnValueOnce({ free });
    (splitExecutedOutputNotes as jest.Mock).mockImplementationOnce(() => {
      lockEvents.push('extractSummaryOutputInfo');
      return {
        feeNote: {
          id: () => ({ toString: () => '0xfee' }),
          assets: () => ({
            fungibleAssets: () => [{ amount: () => 500n, faucetId: () => ({ id: 'native' }) }]
          })
        },
        userNotes: [{ id: () => ({ toString: () => '0xuser1' }) }]
      };
    });
    const { service } = makeService();
    const proposal = { ...makeProposal('p2id'), txSummary: 'AQID' };
    const res = await service.executeViaGuardian(proposal);
    expect(res.outputNoteIds).toEqual(['0xuser1']);
    expect(res.feeAmount).toBe(500n);
    expect(res.feeFaucetId).toBe('mlcl1nativefee');
    expect(lockEvents).toEqual([
      'signProposal:lock=true',
      'executeDeltaProposal:lock=false',
      'waitForGuardianExecution:lock=false',
      'syncChain:lock=true',
      'syncState:lock=true',
      'extractSummaryOutputInfo'
    ]);
  });

  it('retries exportP2idNoteToBytes until NoteFile carries an inclusion proof and frees temporary handles', async () => {
    const firstFileFree = jest.fn();
    const secondNoteFree = jest.fn();
    const secondProofFree = jest.fn();
    const secondFileFree = jest.fn();
    mockNoteFileDeserialize
      .mockReturnValueOnce({ note: () => undefined, inclusionProof: () => undefined, free: firstFileFree })
      .mockReturnValueOnce({
        note: () => ({ serialize: () => new Uint8Array([2]), free: secondNoteFree }),
        inclusionProof: () => ({ free: secondProofFree }),
        free: secondFileFree
      });

    const exportP2idNoteToBytes = jest
      .fn()
      .mockResolvedValueOnce(new Uint8Array([1]))
      .mockResolvedValueOnce(new Uint8Array([2]));
    const { service } = makeService({ exportP2idNoteToBytes });

    jest.useFakeTimers();
    try {
      const pending = service.exportP2idNoteToBytes(makeProposal('p2id'));
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(500);
      const bytes = await pending;
      expect(bytes).toEqual(new Uint8Array([2]));
    } finally {
      jest.useRealTimers();
    }
    expect(exportP2idNoteToBytes).toHaveBeenCalledTimes(2);
    expect(firstFileFree).toHaveBeenCalledTimes(1);
    expect(secondProofFree).toHaveBeenCalledTimes(1);
    expect(secondFileFree).toHaveBeenCalledTimes(1);
  });

  it('suppresses multisig.rollBackFailedExecution during waitForGuardianExecution and rolls back under lock', async () => {
    const failedExecution = {
      proposalId: '0xabc',
      state: 'failed',
      attempt: 1,
      error: { code: 'proving_failed', message: 'boom' }
    };
    const sdkRollback = jest.fn(async () => {
      lockEvents.push(`sdkRollback:lock=${lockHeld}`);
    });
    const { service, multisig } = makeService({
      rollBackFailedExecution: sdkRollback,
      waitForGuardianExecution: jest.fn(async function (this: { rollBackFailedExecution: () => Promise<void> }) {
        await this.rollBackFailedExecution();
        return failedExecution;
      }),
      discardFailedExecution: jest.fn(async () => {
        lockEvents.push(`discardFailedExecution:lock=${lockHeld}`);
        return true;
      })
    });
    await expect(service.executeViaGuardian(makeProposal('p2id'))).rejects.toThrow(GuardianExecutionFailedError);
    expect(sdkRollback).not.toHaveBeenCalled();
    expect((multisig as { rollBackFailedExecution?: unknown }).rollBackFailedExecution).toBe(sdkRollback);
    expect(lockEvents).toContain('discardFailedExecution:lock=true');
  });

  it('recovers from non-conclusive requestGuardianExecution failure after executeDeltaProposal started', async () => {
    const netError = new Error('connection reset');
    const { service, multisig, guardianClient } = makeService({
      requestGuardianExecution: jest.fn(async () => {
        await guardianClient.executeDeltaProposal('0xacc', '0xabc');
        throw netError;
      }),
      pendingExecutionTransactionId: jest.fn(async () => null)
    });
    const res = await service.executeViaGuardian(makeProposal('p2id'));
    expect(res.execution.state).toBe('committed');
    expect(multisig.waitForGuardianExecution).toHaveBeenCalledWith('0xabc', {
      deadlineMs: getDefaultGuardianExecutionWaitMs()
    });
  });

  it('rethrows pre-executeDeltaProposal WasmClientPoisonedError without polling and invokes onRequestingExecution after signProposal', async () => {
    const poison = new WasmClientPoisonedError('watchdog', 100);
    const events: string[] = [];
    const { service, multisig } = makeService({
      signProposal: jest.fn(async () => {
        events.push('sign');
        return makeProposal('p2id');
      }),
      requestGuardianExecution: jest.fn(async () => {
        events.push('request');
        throw poison;
      })
    });
    await expect(
      service.executeViaGuardian(makeProposal('p2id'), {
        onRequestingExecution: () => {
          events.push('proving');
        }
      })
    ).rejects.toBe(poison);
    expect(events).toEqual(['sign', 'proving', 'request']);
    expect(multisig.waitForGuardianExecution).not.toHaveBeenCalled();
  });

  it('retries transient non-trap exportP2idNoteToBytes RPC errors and retires traps via inspectNoteFileBytes', async () => {
    jest.useFakeTimers();
    const proofFree = jest.fn();
    const fileFree = jest.fn();
    const exportP2idNoteToBytes = jest
      .fn()
      .mockRejectedValueOnce(new Error('rpc timeout'))
      .mockResolvedValueOnce(new Uint8Array([4, 5, 6]));
    mockNoteFileDeserialize.mockReturnValueOnce({
      note: () => ({ serialize: () => new Uint8Array([1, 2, 3]), free: jest.fn() }),
      inclusionProof: () => ({ free: proofFree }),
      free: fileFree
    });
    const { service } = makeService({ exportP2idNoteToBytes });
    try {
      const pending = service.exportP2idNoteToBytes(makeProposal('p2id'));
      await jest.advanceTimersByTimeAsync(500);
      await expect(pending).resolves.toEqual(new Uint8Array([4, 5, 6]));
    } finally {
      jest.useRealTimers();
    }
    expect(exportP2idNoteToBytes).toHaveBeenCalledTimes(2);
    expect(proofFree).toHaveBeenCalledTimes(1);
    expect(fileFree).toHaveBeenCalledTimes(1);

    const retireUnheld = jest.requireMock('../sdk/miden-client').retireWasmClientForUnheldTrap as jest.Mock;
    retireUnheld.mockClear();
    mockNoteFileDeserialize.mockImplementationOnce(() => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    exportP2idNoteToBytes.mockResolvedValueOnce(new Uint8Array([7]));
    await expect(service.exportP2idNoteToBytes(makeProposal('p2id'))).rejects.toThrow(WebAssembly.RuntimeError);
    expect(retireUnheld).toHaveBeenCalledTimes(1);
  });

  it('extractConsumeMetadataFromProposalNotes extracts fields across multi-note batches and retires traps', () => {
    const free1 = jest.fn();
    const free2 = jest.fn();
    mockNoteDeserialize
      .mockReturnValueOnce({
        metadata: () => ({ sender: () => ({ id: 's' }), noteType: () => 2 }),
        assets: () => ({ fungibleAssets: () => [{ faucetId: () => ({ id: 'f1' }), amount: () => 10n }] }),
        free: free1
      })
      .mockReturnValueOnce({
        metadata: () => ({ sender: () => ({ id: 's' }), noteType: () => 2 }),
        assets: () => ({
          fungibleAssets: () => [
            { faucetId: () => ({ id: 'f1' }), amount: () => 5n },
            { faucetId: () => ({ id: 'f2' }), amount: () => 7n }
          ]
        }),
        free: free2
      });
    (getBech32AddressFromAccountId as jest.Mock)
      .mockReturnValueOnce('mtst1sender')
      .mockReturnValueOnce('mtst1faucet1')
      .mockReturnValueOnce('mtst1faucet1')
      .mockReturnValueOnce('mtst1faucet1')
      .mockReturnValueOnce('mtst1faucet2');
    expect(extractConsumeMetadataFromProposalNotes(['AQ==', 'Ag=='])).toEqual({
      sender: 'mtst1sender',
      faucetId: 'mtst1faucet1',
      amount: 15n,
      assetTotals: [
        { faucetId: 'mtst1faucet1', amount: 15n },
        { faucetId: 'mtst1faucet2', amount: 7n }
      ],
      noteType: 'private'
    });
    expect(free1).toHaveBeenCalledTimes(1);
    expect(free2).toHaveBeenCalledTimes(1);
  });

  it('extractSummarySubmitEvidence omits expirationBlock and frees WASM handles', () => {
    const inputFree = jest.fn();
    const summaryFree = jest.fn();
    mockTransactionSummaryDeserialize.mockReturnValueOnce({
      inputNotes: () => ({
        notes: () => [{ note: () => ({ nullifier: () => ({ toHex: () => '0xNULL1' }) }) }],
        free: inputFree
      }),
      blockCommitment: () => ({ toHex: () => '0xBLK1' }),
      expirationDelta: () => 50,
      free: summaryFree
    });
    (splitExecutedOutputNotes as jest.Mock).mockReturnValueOnce({
      userNotes: [{ id: () => ({ toString: () => '0xOUT1' }) }]
    });
    const ev = extractSummarySubmitEvidence('AQID', 100);
    expect(ev).toEqual({
      outputNoteIds: ['0xout1'],
      nullifiers: ['0xnull1'],
      refBlockCommitment: '0xblk1',
      refBlock: 100
    });
    expect(ev).not.toHaveProperty('expirationBlock');
    expect(inputFree).toHaveBeenCalledTimes(1);
    expect(summaryFree).toHaveBeenCalledTimes(1);
  });

  it('exportP2idNoteToBytes respects maxAttempts=1 and retires traps thrown directly by multisig', async () => {
    const exportP2idNoteToBytes = jest.fn().mockResolvedValueOnce(new Uint8Array([1]));
    mockNoteFileDeserialize.mockReturnValueOnce({
      note: () => undefined,
      inclusionProof: () => undefined,
      free: jest.fn()
    });
    const { service } = makeService({ exportP2idNoteToBytes });
    await expect(service.exportP2idNoteToBytes(makeProposal('p2id'), { maxAttempts: 1 })).resolves.toEqual(
      new Uint8Array([1])
    );
    expect(exportP2idNoteToBytes).toHaveBeenCalledTimes(1);

    const retireUnheld = jest.requireMock('../sdk/miden-client').retireWasmClientForUnheldTrap as jest.Mock;
    retireUnheld.mockClear();
    exportP2idNoteToBytes.mockRejectedValueOnce(new WebAssembly.RuntimeError('unreachable'));
    await expect(service.exportP2idNoteToBytes(makeProposal('p2id'))).rejects.toThrow(WebAssembly.RuntimeError);
    expect(retireUnheld).toHaveBeenCalledTimes(1);
  });

  it('exportP2idNoteFallbackB64 verifies summary commitment and output membership and frees handles', () => {
    const noteFree = jest.fn();
    const summaryFree = jest.fn();
    const proposal = { ...makeProposal('p2id', '0xabc'), txSummary: 'AQID' };
    const { service } = makeService({
      rebuildP2idNote: jest.fn(() => ({
        id: () => ({ toString: () => '0xnote1' }),
        serialize: () => new Uint8Array([1, 2, 3]),
        free: noteFree
      }))
    });
    mockTransactionSummaryDeserialize.mockReturnValueOnce({
      toCommitment: () => ({ toHex: () => '0xABC' }),
      free: summaryFree
    });
    (splitExecutedOutputNotes as jest.Mock).mockReturnValueOnce({
      userNotes: [{ id: () => ({ toString: () => '0xnote1' }) }]
    });
    expect(service.exportP2idNoteFallbackB64(proposal)).toBe('AQID');
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(summaryFree).toHaveBeenCalledTimes(1);

    mockTransactionSummaryDeserialize.mockReturnValueOnce({
      toCommitment: () => ({ toHex: () => '0xdeadbeef' }),
      free: jest.fn()
    });
    expect(service.exportP2idNoteFallbackB64(proposal)).toBeUndefined();

    mockTransactionSummaryDeserialize.mockReturnValueOnce({
      toCommitment: () => ({ toHex: () => '0xabc' }),
      free: jest.fn()
    });
    (splitExecutedOutputNotes as jest.Mock).mockReturnValueOnce({
      userNotes: [{ id: () => ({ toString: () => '0xother' }) }]
    });
    expect(service.exportP2idNoteFallbackB64(proposal)).toBeUndefined();
  });

  it('rethrows WASM trap out of withWasmClientLock while still polling Guardian when execution was requested, and downgrades on execution_not_enabled', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const waitError = new Error('poll failed');
    const { service } = makeService({
      pendingExecutionTransactionId: jest.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(trap),
      waitForGuardianExecution: jest.fn(async () => {
        throw waitError;
      })
    });
    const caught = await service.executeViaGuardian(makeProposal('p2id')).catch(error => error);
    expect(caught).toBeInstanceOf(GuardianExecutionInDoubtError);
    expect(caught.cause).toBe(trap);
    const lockMock = jest.requireMock('../sdk/miden-client').withWasmClientLock as jest.Mock;
    const lockResults = lockMock.mock.results;
    await expect(lockResults[lockResults.length - 1]!.value).rejects.toBe(trap);

    const refused = GuardianExecutionRefusedError.fromGuardian(
      new GuardianHttpError(
        503,
        'Service Unavailable',
        JSON.stringify({ code: 'GUARDIAN_PROVING_UNAVAILABLE', message: 'disabled', meta: { retryable: false } })
      )
    );
    const svc = makeService({
      requestGuardianExecution: jest.fn(async () => {
        throw refused;
      })
    });
    expect(svc.service.executionMode).toBe('guardian_executable');
    await expect(svc.service.executeViaGuardian(makeProposal('p2id'))).rejects.toBe(refused);
    expect(svc.service.executionMode).toBe('self_executed');
    expect((svc.multisig as unknown as { executionMode: string }).executionMode).toBe('self_executed');

    const wrappedRefused = new GuardianExecutionInDoubtError({
      proposalId: '0xabc',
      pendingTransactionId: '0xpending503',
      cause: refused
    });
    const wrappedSvc = makeService({
      requestGuardianExecution: jest.fn(async () => {
        throw wrappedRefused;
      })
    });
    await expect(wrappedSvc.service.executeViaGuardian(makeProposal('p2id'))).rejects.toBe(refused);
    expect(wrappedSvc.service.executionMode).toBe('self_executed');
    expect(wrappedSvc.multisig.discardPendingExecution).toHaveBeenCalledWith('0xabc');
    expect(wrappedSvc.multisig.waitForGuardianExecution).not.toHaveBeenCalled();

    const wrappedKeepSvc = makeService({
      requestGuardianExecution: jest.fn(async () => {
        throw wrappedRefused;
      }),
      discardPendingExecution: jest.fn(async () => false)
    });
    await expect(wrappedKeepSvc.service.executeViaGuardian(makeProposal('p2id'))).rejects.toBe(wrappedRefused);
    expect(wrappedKeepSvc.service.executionMode).toBe('self_executed');
    expect(wrappedKeepSvc.multisig.waitForGuardianExecution).not.toHaveBeenCalled();
  });

  it('preserves GuardianExecutionFailedError and GuardianExecutionInDoubtError when rollback or evidence extraction traps', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const retireCaught = jest.requireMock('../sdk/miden-client').retireWasmClientForCaughtTrap as jest.Mock;
    const retireUnheld = jest.requireMock('../sdk/miden-client').retireWasmClientForUnheldTrap as jest.Mock;
    retireCaught.mockClear();
    retireUnheld.mockClear();
    mockTransactionSummaryDeserialize.mockImplementationOnce(() => {
      throw trap;
    });

    const failedSvc = makeService({
      waitForGuardianExecution: jest.fn(async () => ({ proposalId: '0xabc', state: 'failed', attempt: 1 })),
      pendingExecutionTransactionId: jest.fn(async () => '0xpendingtx'),
      discardFailedExecution: jest.fn(async () => {
        throw trap;
      })
    });
    const failedErr = await failedSvc.service.executeViaGuardian(makeProposal('p2id')).catch(error => error);
    expect(failedErr).toBeInstanceOf(GuardianExecutionFailedError);
    expect(failedErr.rolledBack).toBe(false);
    expect(retireCaught.mock.calls.length + retireUnheld.mock.calls.length).toBeGreaterThan(0);

    const noAttemptSvc = makeService({
      waitForGuardianExecution: jest.fn(async () => ({ proposalId: '0xabc', state: 'failed', attempt: null })),
      pendingExecutionTransactionId: jest.fn(async () => null)
    });
    const noAttemptErr = await noAttemptSvc.service.executeViaGuardian(makeProposal('p2id')).catch(error => error);
    expect(noAttemptErr).toBeInstanceOf(GuardianExecutionFailedError);
    expect(noAttemptErr.rolledBack).toBe(false);

    const staleAttemptSvc = makeService({
      requestGuardianExecution: jest.fn(async () => ({ proposalId: '0xabc', state: 'queued', attempt: 2 })),
      waitForGuardianExecution: jest.fn(async () => ({ proposalId: '0xabc', state: 'failed', attempt: 1 })),
      pendingExecutionTransactionId: jest.fn(async () => null)
    });
    const staleAttemptErr = await staleAttemptSvc.service
      .executeViaGuardian(makeProposal('p2id'))
      .catch(error => error);
    expect(staleAttemptErr).toBeInstanceOf(GuardianExecutionFailedError);
    expect(staleAttemptErr.rolledBack).toBe(false);
  });

  it('does not let an in-flight getStatus overwrite clearGuardianExecutionCache or cacheGuardianExecutionDisabled', async () => {
    clearGuardianExecutionCache();
    let resolveStatus!: (status: { version: string; execution: { enabled: boolean } }) => void;
    const getStatus = jest.fn(
      () =>
        new Promise<{ version: string; execution: { enabled: boolean } }>(resolve => {
          resolveStatus = resolve;
        })
    );
    const probe = fetchGuardianExecutionEnabled({ getStatus } as never, 'https://g.example', { nowMs: 1_000 });
    cacheGuardianExecutionDisabled('https://g.example', 1_000);
    resolveStatus({ version: '0.22.0', execution: { enabled: true } });
    await expect(probe).resolves.toBe(true);
    await expect(
      fetchGuardianExecutionEnabled({ getStatus } as never, 'https://g.example', { nowMs: 2_000 })
    ).resolves.toBe(false);
    expect(getStatus).toHaveBeenCalledTimes(1);
    clearGuardianExecutionCache();
  });

  it('aborts promptly with GuardianExecutionInDoubtError without reusing evicted multisig or deadlocking discardFailedExecution', async () => {
    const poison = new WasmClientPoisonedError('watchdog', 100);
    const assertMock = assertWasmHoldCurrent as jest.Mock;
    assertMock.mockReset();
    const executionRequests = new Map<string, Promise<unknown>>();
    const { service, multisig, guardianClient } = makeService({
      requestGuardianExecution: jest.fn((proposalId: string) => {
        const key = proposalId.toLowerCase();
        const req = (async () => {
          await guardianClient.executeDeltaProposal('0xacc', proposalId);
          return { proposalId, state: 'queued', attempt: 1 };
        })().finally(() => {
          executionRequests.delete(key);
        });
        executionRequests.set(key, req);
        return req;
      }),
      waitForGuardianExecution: jest.fn(async () => ({ proposalId: '0xabc', state: 'failed', attempt: 1 })),
      discardFailedExecution: jest.fn(async () => {
        const stuck = executionRequests.get('0xabc');
        if (stuck) await stuck;
        return true;
      })
    });
    assertMock.mockImplementation((_hold: unknown, label?: string) => {
      if (label === 'guardian execution: after resuming WASM lock from HTTP') {
        throw poison;
      }
    });

    try {
      const caught = await service.executeViaGuardian(makeProposal('p2id')).catch(error => error);
      expect(caught).toBeInstanceOf(GuardianExecutionInDoubtError);
      expect(caught.cause).toBe(poison);
      expect(multisig.waitForGuardianExecution).not.toHaveBeenCalled();
      expect(multisig.pendingExecutionTransactionId).toHaveBeenCalledTimes(1);
      expect(multisig.discardFailedExecution).not.toHaveBeenCalled();
      expect(multisig.syncState).not.toHaveBeenCalled();
    } finally {
      assertMock.mockReset();
    }
  });

  it('does not mark execution requested when readAccountSnapshot traps before executeDeltaProposal', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    const { service, multisig, guardianClient } = makeService({
      account: {
        to_commitment: jest
          .fn()
          .mockReturnValueOnce({ toHex: () => '0xbefore', free: jest.fn() })
          .mockImplementationOnce(() => {
            throw trap;
          }),
        nonce: jest.fn(() => ({ asInt: () => 1n, free: jest.fn() }))
      }
    });

    await expect(service.executeViaGuardian(makeProposal('p2id'))).rejects.toBe(trap);
    expect(guardianClient.executeDeltaProposal).not.toHaveBeenCalled();
    expect(multisig.waitForGuardianExecution).not.toHaveBeenCalled();
  });

  it('skips summary.free() and retires unheld client when splitExecutedOutputNotes throws a WASM trap', () => {
    const free = jest.fn();
    mockTransactionSummaryDeserialize.mockReturnValueOnce({ free });
    (splitExecutedOutputNotes as jest.Mock).mockImplementationOnce(() => {
      throw new WebAssembly.RuntimeError('unreachable');
    });
    expect(() => extractSummaryOutputInfo('AQID')).toThrow(WebAssembly.RuntimeError);
    expect(free).not.toHaveBeenCalled();
    expect(jest.requireMock('../sdk/miden-client').retireWasmClientForUnheldTrap).toHaveBeenCalledTimes(1);
  });

  it('inspectNoteFileBytes distinguishes authenticated NoteFiles from proofless ones', () => {
    const noteFree = jest.fn();
    const proofFree = jest.fn();
    const fileFree = jest.fn();
    mockNoteFileDeserialize.mockReturnValueOnce({
      note: () => ({ serialize: () => new Uint8Array([1, 2, 3]), free: noteFree }),
      inclusionProof: () => ({ free: proofFree }),
      free: fileFree
    });
    expect(inspectNoteFileBytes(new Uint8Array([9]))).toEqual({ noteB64: 'AQID', authenticated: true });
    expect(proofFree).toHaveBeenCalledTimes(1);
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(fileFree).toHaveBeenCalledTimes(1);

    const noteFree2 = jest.fn();
    const fileFree2 = jest.fn();
    mockNoteFileDeserialize.mockReturnValueOnce({
      note: () => ({ serialize: () => new Uint8Array([1, 2, 3]), free: noteFree2 }),
      inclusionProof: () => undefined,
      free: fileFree2
    });
    expect(inspectNoteFileBytes(new Uint8Array([8]))).toEqual({ noteB64: 'AQID', authenticated: false });
    expect(noteFree2).toHaveBeenCalledTimes(1);
    expect(fileFree2).toHaveBeenCalledTimes(1);
  });

  it('extractNoteB64FromNoteFileBytes returns base64 note bytes, ignores missing note, and frees handles', () => {
    const noteFree = jest.fn();
    const fileFree = jest.fn();
    mockNoteFileDeserialize.mockReturnValueOnce({
      note: () => ({ serialize: () => new Uint8Array([1, 2, 3]), free: noteFree }),
      inclusionProof: () => undefined,
      free: fileFree
    });
    expect(extractNoteB64FromNoteFileBytes(new Uint8Array([9]))).toBe('AQID');
    expect(noteFree).toHaveBeenCalledTimes(1);
    expect(fileFree).toHaveBeenCalledTimes(1);

    const emptyFileFree = jest.fn();
    mockNoteFileDeserialize.mockReturnValueOnce({
      note: () => undefined,
      inclusionProof: () => undefined,
      free: emptyFileFree
    });
    expect(extractNoteB64FromNoteFileBytes(new Uint8Array([8]))).toBeUndefined();
    expect(emptyFileFree).toHaveBeenCalledTimes(1);

    mockNoteFileDeserialize.mockImplementationOnce(() => {
      throw new Error('corrupt note file');
    });
    expect(extractNoteB64FromNoteFileBytes(new Uint8Array([7]))).toBeUndefined();
  });

  it('aligns GuardianHttpError and GuardianExecutionRefusedError mocks with shipped SDK shapes', () => {
    const httpErr = new GuardianHttpError(
      409,
      'Conflict',
      JSON.stringify({
        code: 'GUARDIAN_EXECUTION_BUSY',
        message: 'already running',
        meta: { retryable: true, blocking_proposal_id: '0xblock', retry_after_secs: 7 }
      })
    );
    expect(httpErr.message).toBe('GUARDIAN HTTP error 409: Conflict - already running');
    expect(httpErr.meta?.blockingProposalId).toBe('0xblock');
    expect(httpErr.meta?.retryAfterSecs).toBe(7);
    expect(httpErr.retryAfterSecs()).toBe(7);

    const refused = GuardianExecutionRefusedError.fromGuardian(httpErr) as GuardianExecutionRefusedError & {
      userMessage?: string;
    };
    expect(refused).toBeInstanceOf(GuardianExecutionRefusedError);
    expect(refused.message).toBe('GUARDIAN refused execution (GUARDIAN_EXECUTION_BUSY): already running');
    expect(refused.userMessage).toBe('already running');
    expect(refused.blockingProposalId).toBe('0xblock');
    expect(refused.retryAfterSecs).toBe(7);
  });

  it('runs onBeforeExecute before executeDeltaProposal, aborts on failure, and calls onExecuteNotSubmitted only on proven non-submit', async () => {
    const events: string[] = [];
    const onBeforeExecute = jest.fn(async () => {
      events.push('before');
    });
    const onExecuteNotSubmitted = jest.fn(async () => {
      events.push('retract');
    });
    const { service, guardianClient } = makeService({
      requestGuardianExecution: jest.fn(async () => {
        await guardianClient.executeDeltaProposal('0xacc', '0xabc');
        return { proposalId: '0xabc', state: 'pending', attempt: 1 };
      }),
      waitForGuardianExecution: jest.fn(async () => ({ proposalId: '0xabc', state: 'committed', attempt: 1 }))
    });
    guardianClient.executeDeltaProposal.mockImplementationOnce(async () => {
      events.push('execute');
      return { proposalId: '0xabc', state: 'queued', attempt: 1 };
    });

    await service.executeViaGuardian(makeProposal('p2id'), { onBeforeExecute, onExecuteNotSubmitted });
    expect(events).toEqual(['before', 'execute']);
    expect(onExecuteNotSubmitted).not.toHaveBeenCalled();

    // Failing onBeforeExecute prevents executeDeltaProposal from running, unwraps SDK in-doubt wrapper,
    // skips waitForGuardianExecution, and discards pre-recorded pending tx.
    const crossingErr = new Error('storage full');
    const failingBefore = makeService({
      requestGuardianExecution: jest.fn(async () => {
        try {
          await failingBefore.guardianClient.executeDeltaProposal('0xacc', '0xabc');
        } catch (err) {
          throw new GuardianExecutionInDoubtError({
            proposalId: '0xabc',
            pendingTransactionId: '0xpending-before',
            cause: err
          });
        }
        return { proposalId: '0xabc', state: 'queued', attempt: 1 };
      })
    });
    await expect(
      failingBefore.service.executeViaGuardian(makeProposal('p2id'), {
        onBeforeExecute: async () => {
          throw crossingErr;
        },
        onExecuteNotSubmitted
      })
    ).rejects.toBe(crossingErr);
    expect(failingBefore.guardianClient.executeDeltaProposal).not.toHaveBeenCalled();
    expect(failingBefore.multisig.waitForGuardianExecution).not.toHaveBeenCalled();
    expect(failingBefore.multisig.discardPendingExecution).toHaveBeenCalledWith('0xabc');
    expect(onExecuteNotSubmitted).not.toHaveBeenCalled();

    // When onBeforeExecute throws SubmitCrossingUnrecordedError (e.g. retainWalletTransfer failed after writing the
    // crossing), retractCrossingOnce must still run so the stale crossing is rolled back.
    const { SubmitCrossingUnrecordedError } = await import('../sdk/sdk-error-code');
    const unrecordedErr = new SubmitCrossingUnrecordedError(
      'tx-1',
      new Error('journal full'),
      'retain_journal_capacity'
    );
    const retractUnrecorded = jest.fn(async () => undefined);
    const unrecordedBefore = makeService({
      requestGuardianExecution: jest.fn(async () => {
        try {
          await unrecordedBefore.guardianClient.executeDeltaProposal('0xacc', '0xabc');
        } catch (err) {
          throw new GuardianExecutionInDoubtError({
            proposalId: '0xabc',
            pendingTransactionId: '0xpending-unrecorded',
            cause: err
          });
        }
        return { proposalId: '0xabc', state: 'queued', attempt: 1 };
      })
    });
    await expect(
      unrecordedBefore.service.executeViaGuardian(makeProposal('p2id'), {
        onBeforeExecute: async () => {
          throw unrecordedErr;
        },
        onExecuteNotSubmitted: retractUnrecorded
      })
    ).rejects.toBe(unrecordedErr);
    expect(unrecordedBefore.guardianClient.executeDeltaProposal).not.toHaveBeenCalled();
    expect(unrecordedBefore.multisig.discardPendingExecution).toHaveBeenCalledWith('0xabc');
    expect(retractUnrecorded).toHaveBeenCalledTimes(1);

    const { markSubmitCrossingState } = await import('../sdk/sdk-error-code');
    for (const [state, expectedRetracts] of [
      ['unwritten', 0],
      ['retired', 0],
      ['unretired', 1]
    ] as const) {
      const taggedErr = new SubmitCrossingUnrecordedError('tx-1', new Error('journal full'), 'retain_journal_capacity');
      markSubmitCrossingState(taggedErr, state);
      const retractTagged = jest.fn(async () => undefined);
      const taggedBefore = makeService({
        requestGuardianExecution: jest.fn(async () => {
          try {
            await taggedBefore.guardianClient.executeDeltaProposal('0xacc', '0xabc');
          } catch (err) {
            throw new GuardianExecutionInDoubtError({
              proposalId: '0xabc',
              pendingTransactionId: `0xpending-${state}`,
              cause: err
            });
          }
          return { proposalId: '0xabc', state: 'queued', attempt: 1 };
        })
      });
      await expect(
        taggedBefore.service.executeViaGuardian(makeProposal('p2id'), {
          onBeforeExecute: async () => {
            throw taggedErr;
          },
          onExecuteNotSubmitted: retractTagged
        })
      ).rejects.toBe(taggedErr);
      expect(taggedBefore.guardianClient.executeDeltaProposal).not.toHaveBeenCalled();
      expect(taggedBefore.multisig.discardPendingExecution).toHaveBeenCalledWith('0xabc');
      expect(retractTagged).toHaveBeenCalledTimes(expectedRetracts);
    }

    // Rolled-back failed execution retracts the crossing.
    const rolledBack = makeService({
      waitForGuardianExecution: jest.fn(async () => ({
        proposalId: '0xabc',
        state: 'failed',
        attempt: 1,
        error: { code: 'proving_failed', message: 'boom' }
      })),
      pendingExecutionTransactionId: jest.fn(async () => null)
    });
    const retractRolledBack = jest.fn(async () => {});
    await expect(
      rolledBack.service.executeViaGuardian(makeProposal('p2id'), {
        onBeforeExecute: async () => {},
        onExecuteNotSubmitted: retractRolledBack
      })
    ).rejects.toBeInstanceOf(GuardianExecutionFailedError);
    expect(retractRolledBack).toHaveBeenCalledTimes(1);

    // In-doubt execution keeps the crossing (no retract).
    const retractInDoubt = jest.fn(async () => {});
    const inDoubtSvc = makeService({
      waitForGuardianExecution: jest.fn(async () => {
        throw new Error('network lost');
      })
    });
    await expect(
      inDoubtSvc.service.executeViaGuardian(makeProposal('p2id'), {
        onBeforeExecute: async () => {},
        onExecuteNotSubmitted: retractInDoubt
      })
    ).rejects.toBeInstanceOf(GuardianExecutionInDoubtError);
    expect(retractInDoubt).not.toHaveBeenCalled();
  });

  it('checks boundClientGeneration inside lock holds and on yield resume without killing the hold', async () => {
    const { withWasmClientLock } = jest.requireMock('../sdk/miden-client') as { withWasmClientLock: jest.Mock };
    mockClientGeneration = 1;
    const { service, multisig, guardianClient } = makeService();
    // Bump generation right as lock is acquired for signProposal, pendingExecutionTransactionId, discards.
    const realLockImpl = withWasmClientLock.getMockImplementation()!;
    withWasmClientLock.mockImplementationOnce(async (fn: (hold: WasmLockHold) => Promise<unknown>) => {
      mockClientGeneration = 2;
      return realLockImpl(fn);
    });
    await expect(service.executeViaGuardian(makeProposal('p2id'))).rejects.toMatchObject({
      name: 'GuardianClientStaleError'
    });
    expect(multisig.signProposal).not.toHaveBeenCalled();

    mockClientGeneration = 1;
    withWasmClientLock.mockImplementationOnce(async (fn: (hold: WasmLockHold) => Promise<unknown>) => {
      mockClientGeneration = 2;
      return realLockImpl(fn);
    });
    await expect(service.pendingExecutionTransactionId('0xabc')).rejects.toMatchObject({
      name: 'GuardianClientStaleError'
    });
    expect(multisig.pendingExecutionTransactionId).not.toHaveBeenCalled();

    mockClientGeneration = 1;
    withWasmClientLock.mockImplementationOnce(async (fn: (hold: WasmLockHold) => Promise<unknown>) => {
      mockClientGeneration = 2;
      return realLockImpl(fn);
    });
    await expect(service.discardFailedExecution({ proposalId: '0xabc', state: 'failed' } as never)).resolves.toBe(
      false
    );
    expect(multisig.discardFailedExecution).not.toHaveBeenCalled();

    mockClientGeneration = 1;
    withWasmClientLock.mockImplementationOnce(async (fn: (hold: WasmLockHold) => Promise<unknown>) => {
      mockClientGeneration = 2;
      return realLockImpl(fn);
    });
    await expect(service.discardPendingExecution('0xabc')).resolves.toBe(false);
    expect(multisig.discardPendingExecution).not.toHaveBeenCalled();

    // Bump generation mid-yield during executeDeltaProposal without throwing from assertWasmHoldCurrent.
    // Pre-yield pendingExecutionTransactionId already ran under generation 1; no post-bump read happens.
    mockClientGeneration = 1;
    guardianClient.executeDeltaProposal.mockImplementationOnce(async () => {
      mockClientGeneration = 2;
      return { proposalId: '0xabc', state: 'queued', attempt: 1 };
    });
    const caught = await service.executeViaGuardian(makeProposal('p2id')).catch(error => error);
    expect(caught).toBeInstanceOf(GuardianExecutionInDoubtError);
    expect(caught.pendingTransactionId).toBe('0xpendingtx');
    expect(caught.cause?.name).toBe('GuardianClientStaleError');
    expect(multisig.pendingExecutionTransactionId).toHaveBeenCalledTimes(1);
    expect(multisig.waitForGuardianExecution).not.toHaveBeenCalled();
  });

  it('captures pendingExecutionTransactionId before HTTP yield so concurrent commit and mid-HTTP eviction preserve txId and finalCommitment', async () => {
    const proposal = { ...makeProposal('p2id'), nonce: 5 };
    let nonce = 4n;
    let commitment = '0xbefore';
    const pendingExecutionTransactionId = jest
      .fn()
      .mockResolvedValueOnce('0xcaptured-before-yield')
      .mockResolvedValueOnce(null);
    let evidenceAtBeforeExecute: ReturnType<typeof import('./execution').getGuardianSubmitEvidence>;
    const { service, guardianClient } = makeService({
      account: {
        to_commitment: jest.fn(() => ({ toHex: () => commitment, free: jest.fn() })),
        nonce: jest.fn(() => ({ asInt: () => nonce, free: jest.fn() }))
      },
      pendingExecutionTransactionId,
      requestGuardianExecution: jest.fn(async () => {
        nonce = 5n;
        commitment = '0xfinal-5';
        await guardianClient.executeDeltaProposal('0xacc', '0xabc');
        return { proposalId: '0xabc', state: 'queued', attempt: 1 };
      })
    });
    const res = await service.executeViaGuardian(proposal, {
      onBeforeExecute: async evidence => {
        evidenceAtBeforeExecute = evidence;
      }
    });
    expect(res.pendingTransactionId).toBe('0xcaptured-before-yield');
    expect(evidenceAtBeforeExecute?.transactionId).toBe('0xcaptured-before-yield');
    expect(evidenceAtBeforeExecute?.finalCommitment).toBe('0xfinal-5');
    expect(pendingExecutionTransactionId).toHaveBeenCalledTimes(1);

    // Mid-HTTP generation bump preserves both pendingTransactionId and finalCommitment on the in-doubt error.
    nonce = 4n;
    commitment = '0xbefore';
    mockClientGeneration = 1;
    const evictedPending = jest.fn(async () => '0xevicted-tx');
    const evictedSvc = makeService({
      account: {
        to_commitment: jest.fn(() => ({ toHex: () => commitment, free: jest.fn() })),
        nonce: jest.fn(() => ({ asInt: () => nonce, free: jest.fn() }))
      },
      pendingExecutionTransactionId: evictedPending,
      requestGuardianExecution: jest.fn(async () => {
        nonce = 5n;
        commitment = '0xevicted-final';
        await evictedSvc.guardianClient.executeDeltaProposal('0xacc', '0xabc');
        return { proposalId: '0xabc', state: 'queued', attempt: 1 };
      })
    });
    evictedSvc.guardianClient.executeDeltaProposal.mockImplementationOnce(async () => {
      mockClientGeneration = 2;
      return { proposalId: '0xabc', state: 'queued', attempt: 1 };
    });
    const caught = await evictedSvc.service.executeViaGuardian(proposal).catch(error => error);
    expect(caught).toBeInstanceOf(GuardianExecutionInDoubtError);
    expect(caught.pendingTransactionId).toBe('0xevicted-tx');
    const { getGuardianSubmitEvidence } = await import('./execution');
    expect(getGuardianSubmitEvidence(caught)?.transactionId).toBe('0xevicted-tx');
    expect(getGuardianSubmitEvidence(caught)?.finalCommitment).toBe('0xevicted-final');
    expect(evictedPending).toHaveBeenCalledTimes(1);
  });

  it('allocates a fresh NoteId handle per getNotesById retry in local exportP2idNoteToBytes', async () => {
    const lazy = jest.requireMock('@miden-sdk/miden-sdk/lazy') as Record<string, unknown>;
    const origRpc = lazy.RpcClient;
    const origEndpoint = lazy.Endpoint;
    const origInputNote = lazy.InputNote;
    const origFromInputNote = (lazy.NoteFile as { fromInputNote?: unknown }).fromInputNote;
    const movedHandles = new Set<object>();
    const inclusionProof = { free: jest.fn() };
    let lookupCalls = 0;
    const getNotesById = jest.fn(async (ids: object[]) => {
      lookupCalls += 1;
      const id = ids[0]!;
      if (movedHandles.has(id)) {
        throw new WebAssembly.RuntimeError('reused moved NoteId handle');
      }
      movedHandles.add(id);
      return lookupCalls === 1 ? [] : [{ noteId: '0xnote-local', inclusionProof }];
    });
    const rpcFree = jest.fn();
    lazy.RpcClient = jest.fn(() => ({ getNotesById, free: rpcFree }));
    lazy.Endpoint = jest.fn((url: string) => ({ url }));
    lazy.InputNote = { authenticated: jest.fn(() => ({ free: jest.fn() })) };
    (lazy.NoteFile as { fromInputNote?: unknown }).fromInputNote = jest.fn(() => ({
      serialize: () => new Uint8Array([9, 8, 7]),
      free: jest.fn()
    }));
    const note = {
      id: jest.fn(() => ({ toString: () => '0xnote-local', free: jest.fn() })),
      serialize: () => new Uint8Array([1, 2, 3]),
      free: jest.fn()
    };
    mockNoteDeserialize.mockReset().mockReturnValueOnce(note);
    mockTransactionSummaryDeserialize.mockReset().mockReturnValueOnce({
      toCommitment: () => ({ toHex: () => '0xabc', free: jest.fn() }),
      free: jest.fn()
    });
    (splitExecutedOutputNotes as jest.Mock).mockReset().mockReturnValueOnce({
      userNotes: [{ id: () => ({ toString: () => '0xnote-local', free: jest.fn() }) }]
    });
    const { service } = makeService({
      rebuildP2idNote: jest.fn(() => ({
        id: () => ({ toString: () => '0xnote-local', free: jest.fn() }),
        serialize: () => new Uint8Array([1, 2, 3]),
        free: jest.fn()
      }))
    });
    jest.useFakeTimers();
    try {
      const pending = service.exportP2idNoteToBytes({ ...makeProposal('p2id'), txSummary: 'AQID' } as Proposal, {
        maxAttempts: 2
      });
      await Promise.resolve();
      await jest.advanceTimersByTimeAsync(500);
      await expect(pending).resolves.toEqual(new Uint8Array([9, 8, 7]));
      expect(getNotesById).toHaveBeenCalledTimes(2);
      expect(rpcFree).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      lazy.RpcClient = origRpc;
      lazy.Endpoint = origEndpoint;
      lazy.InputNote = origInputNote;
      (lazy.NoteFile as { fromInputNote?: unknown }).fromInputNote = origFromInputNote;
    }
  });

  it('omits finalCommitment from submitEvidence when pendingTransactionId is empty after concurrent nonce advance', async () => {
    const proposal = { ...makeProposal('p2id'), nonce: 5 };
    let nonce = 4n;
    let commitment = '0xbefore';
    const { service, guardianClient } = makeService({
      account: {
        to_commitment: jest.fn(() => ({ toHex: () => commitment, free: jest.fn() })),
        nonce: jest.fn(() => ({ asInt: () => nonce, free: jest.fn() }))
      },
      pendingExecutionTransactionId: jest.fn(async () => null),
      requestGuardianExecution: jest.fn(async () => {
        // Simulate concurrent syncState advancing account to proposal.nonce with another commitment.
        nonce = 5n;
        commitment = '0xunrelated';
        await guardianClient.executeDeltaProposal('0xacc', '0xabc');
        throw new GuardianExecutionInDoubtError({
          proposalId: '0xabc',
          pendingTransactionId: '',
          cause: new Error('timeout')
        });
      }),
      waitForGuardianExecution: jest.fn(async () => {
        throw new Error('still unknown');
      })
    });
    const caught = await service.executeViaGuardian(proposal).catch(err => err);
    expect(caught).toBeInstanceOf(GuardianExecutionInDoubtError);
    const { getGuardianSubmitEvidence } = await import('./execution');
    const evidence = getGuardianSubmitEvidence(caught);
    expect(evidence?.initialCommitment).toBe('0xbefore');
    expect(evidence?.finalCommitment).toBeUndefined();
  });

  it('bounds exportP2idNoteToBytes attempts when multisig.exportP2idNoteToBytes hangs', async () => {
    const exportP2idNoteToBytes = jest.fn(() => new Promise<Uint8Array>(() => {}));
    const { service } = makeService({ exportP2idNoteToBytes });
    jest.useFakeTimers();
    try {
      const pending = service.exportP2idNoteToBytes(makeProposal('p2id'), { maxAttempts: 1 });
      await Promise.all([jest.advanceTimersByTimeAsync(15_000), expect(pending).rejects.toThrow(/timed out/i)]);
    } finally {
      jest.useRealTimers();
    }
  });
});
