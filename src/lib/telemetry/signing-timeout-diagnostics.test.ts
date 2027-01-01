import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { GuardianProbeTimeoutError } from 'lib/miden/guardian/discover';
import { GuardianRequestTimeoutError } from 'lib/miden/guardian/native-http';
import { WasmClientPoisonedError, markLockWatchdogEviction } from 'lib/miden/sdk/wasm-client-poison';
import { RpcTimeoutError } from 'lib/miden-chain/rpc-timeout';
import { markHotKeyFailure } from 'lib/secure-hot-key/failure';

import { annotateCrash, snapshotCrashDiagnostics } from './crash-diagnostics';
import {
  SIGNING_STEP_WAIT_BUCKETS,
  SIGNING_TIMEOUT_SOURCES,
  annotateSigningTimeout,
  classifySigningTimeoutSource,
  signingStepWaitBucketOf,
  snapshotSigningTimeout
} from './signing-timeout-diagnostics';

const FAKE_SECRETS = {
  account: 'mtst1qfakeaccount0000000000000000',
  hex: `0x${'ab'.repeat(32)}`,
  amount: '987654321',
  url: 'https://private-boundary.example/secret-path?key=fake'
};
const secretTail = `${FAKE_SECRETS.account} ${FAKE_SECRETS.hex} ${FAKE_SECRETS.amount} ${FAKE_SECRETS.url}`;

describe('signing-timeout-diagnostics', () => {
  it.each([
    [NaN, 'unavailable'],
    [-1, 'unavailable'],
    [Infinity, 'unavailable'],
    [0, 'under_10s'],
    [9_999, 'under_10s'],
    [10_000, '10_to_30s'],
    [29_999, '10_to_30s'],
    [30_000, '30_to_60s'],
    [59_999, '30_to_60s'],
    [60_000, '60_to_120s'],
    [119_999, '60_to_120s'],
    [120_000, 'over_120s'],
    [300_000, 'over_120s']
  ] as const)('buckets %s ms as %s', (elapsedMs, expected) => {
    expect(signingStepWaitBucketOf(elapsedMs)).toBe(expected);
  });

  it('keeps closed timeout sources scoped to reachable producers and matches precedence rules', () => {
    expect(SIGNING_TIMEOUT_SOURCES).toEqual(['wasm_lock_watchdog', 'guardian_request_timeout', 'other_timeout']);
    expect(new Set<string>(SIGNING_STEP_WAIT_BUCKETS).has('60_to_120s')).toBe(true);

    const watchdogError = new WasmClientPoisonedError('watchdog');
    markLockWatchdogEviction(watchdogError);
    expect(classifySigningTimeoutSource(watchdogError)).toBe('wasm_lock_watchdog');
    expect(classifySigningTimeoutSource(new Error(`wrapped ${secretTail}`, { cause: watchdogError }))).toBe(
      'wasm_lock_watchdog'
    );
    expect(
      classifySigningTimeoutSource(
        new WasmClientPoisonedError('watchdog', new Error('sign requested on a replaced WASM client'))
      )
    ).toBe(undefined);
    expect(classifySigningTimeoutSource(new WasmClientPoisonedError('realm-error', new Error('timed out')))).toBe(
      undefined
    );

    expect(classifySigningTimeoutSource(new OperationAbortedError(`op-${FAKE_SECRETS.hex}`, 'deadline'))).toBe(
      undefined
    );
    expect(classifySigningTimeoutSource(new OperationAbortedError(`op-${FAKE_SECRETS.hex}`, 'deadline-no-kill'))).toBe(
      undefined
    );
    expect(
      classifySigningTimeoutSource(
        new OperationAbortedError(`op-${FAKE_SECRETS.hex} timeout`, 'doc-closed', { started: true })
      )
    ).toBe(undefined);

    expect(classifySigningTimeoutSource(new GuardianRequestTimeoutError(FAKE_SECRETS.url, 60_000))).toBe(
      'guardian_request_timeout'
    );
    expect(
      classifySigningTimeoutSource(
        new Error(`wrapper ${secretTail}`, { cause: new GuardianRequestTimeoutError(FAKE_SECRETS.url, 60_000) })
      )
    ).toBe('guardian_request_timeout');

    expect(classifySigningTimeoutSource(new GuardianProbeTimeoutError(`probe ${secretTail} timed out`))).toBe(
      'other_timeout'
    );
    expect(classifySigningTimeoutSource(new RpcTimeoutError(`rpc ${secretTail}`, 15_000))).toBe('other_timeout');
    const opaqueTimeoutError = Object.assign(new Error(`deadline exceeded ${secretTail}`), { name: 'TimeoutError' });
    expect(classifySigningTimeoutSource(opaqueTimeoutError)).toBe('other_timeout');
    expect(classifySigningTimeoutSource(new Error(`wrapper ${secretTail}`, { cause: opaqueTimeoutError }))).toBe(
      'other_timeout'
    );
    expect(classifySigningTimeoutSource(new Error(`request timed out ${secretTail}`))).toBe('other_timeout');
    expect(classifySigningTimeoutSource(new Error(`plain failure ${secretTail}`))).toBe(undefined);

    expect(
      classifySigningTimeoutSource(
        new Error('WebClient terminated', { cause: new GuardianRequestTimeoutError(FAKE_SECRETS.url, 60_000) })
      )
    ).toBe(undefined);
    expect(classifySigningTimeoutSource(new Error(`WebClient terminated: timed out ${secretTail}`))).toBe(undefined);

    const wrapDepth = (leaf: unknown, depth: number): unknown => {
      let current = leaf;
      for (let i = 0; i < depth; i++) {
        current = new Error(`wrapper ${i}`, { cause: current });
      }
      return current;
    };
    const terminatedLeaf = new Error('WebClient terminated');
    expect(classifySigningTimeoutSource(wrapDepth(terminatedLeaf, 5))).toBe(undefined);
    expect(
      classifySigningTimeoutSource(new Error(`timed out ${secretTail}`, { cause: wrapDepth(terminatedLeaf, 62) }))
    ).toBe(undefined);
    expect(
      classifySigningTimeoutSource(new Error(`timed out ${secretTail}`, { cause: wrapDepth(terminatedLeaf, 64) }))
    ).toBe('other_timeout');

    expect(
      classifySigningTimeoutSource(new Error(`assertion failed with error code: 123 timed out ${secretTail}`))
    ).toBe(undefined);
    expect(
      classifySigningTimeoutSource(
        new Error(`outer timed out ${secretTail}`, {
          cause: new Error('assertion failed with error code: 123')
        })
      )
    ).toBe(undefined);
    expect(
      classifySigningTimeoutSource(
        new Error(
          `u32 assertion failed: u32assert2 requires both stack values to be valid 32-bit unsigned integers; error code: 123 timed out ${secretTail}`
        )
      )
    ).toBe(undefined);
    expect(classifySigningTimeoutSource(new Error(`advice stack read failed: timed out ${secretTail}`))).toBe(
      undefined
    );
    expect(classifySigningTimeoutSource(new Error(`failed to execute transaction: timed out ${secretTail}`))).toBe(
      undefined
    );
    expect(
      classifySigningTimeoutSource(
        new Error(`failed to execute transaction: ${secretTail}`, {
          cause: new GuardianRequestTimeoutError(FAKE_SECRETS.url, 60_000)
        })
      )
    ).toBe(undefined);
    expect(
      classifySigningTimeoutSource(new Error(`advice stack read failed: ${secretTail}`, { cause: opaqueTimeoutError }))
    ).toBe(undefined);
    expect(
      classifySigningTimeoutSource(
        new Error(`assertion failed with error code: 123 ${secretTail}`, {
          cause: new GuardianRequestTimeoutError(FAKE_SECRETS.url, 60_000)
        })
      )
    ).toBe(undefined);

    const guardianHttp = Object.assign(new Error(`timed out ${secretTail}`), {
      name: 'GuardianHttpError',
      status: 504,
      code: 'network_error'
    });
    expect(classifySigningTimeoutSource(guardianHttp)).toBe(undefined);
    expect(classifySigningTimeoutSource(new Error('wrapper', { cause: guardianHttp }))).toBe(undefined);

    const hotKey = new Error(`timed out ${secretTail}`);
    markHotKeyFailure(hotKey);
    expect(classifySigningTimeoutSource(hotKey)).toBe(undefined);

    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile getter');
        }
      }
    );
    expect(classifySigningTimeoutSource(hostile)).toBe(undefined);
  });

  it('stores only root-bound validated pairs, gates snapshotCrashDiagnostics on signing steps, and clears on boundary changes', () => {
    const cause = new Error('inner timeout');
    annotateSigningTimeout(cause, {
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    const wrapper = new Error('outer', { cause });
    expect(snapshotSigningTimeout(cause)).toEqual({
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotSigningTimeout(wrapper)).toBeUndefined();

    annotateSigningTimeout(wrapper, {
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s',
      extra: FAKE_SECRETS.url
    } as never);
    expect(snapshotSigningTimeout(wrapper)).toBeUndefined();

    annotateSigningTimeout(wrapper, {
      signingTimeoutSource: FAKE_SECRETS.account as never,
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotSigningTimeout(wrapper)).toBeUndefined();

    const nonErrorTimeout = { name: 'TimeoutError', message: `timed out ${secretTail}` };
    annotateSigningTimeout(nonErrorTimeout, {
      signingTimeoutSource: 'other_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotCrashDiagnostics(nonErrorTimeout)).toEqual({});
    annotateCrash(nonErrorTimeout, { proposalStep: 'proposal_create' });
    expect(snapshotCrashDiagnostics(nonErrorTimeout)).toEqual({});

    const createError = new Error(`timed out ${secretTail}`);
    annotateCrash(createError, { proposalStep: 'proposal_create' });
    annotateSigningTimeout(createError, {
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotCrashDiagnostics(createError)).toEqual({ proposalStep: 'proposal_create' });

    const completedCause = new Error('inner signing timeout');
    annotateCrash(completedCause, { proposalStep: 'proposal_sign' });
    const completed = new Error(`timed out ${secretTail}`, { cause: completedCause });
    annotateCrash(completed, { completionStep: 'result_read' });
    annotateSigningTimeout(completed, {
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotCrashDiagnostics(completed)).toEqual({
      proposalStep: 'proposal_sign',
      completionStep: 'result_read'
    });

    const signError = new Error(`timed out ${secretTail}`);
    annotateCrash(signError, { proposalStep: 'proposal_sign' });
    annotateSigningTimeout(signError, {
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotCrashDiagnostics(signError)).toEqual({
      proposalStep: 'proposal_sign',
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    annotateCrash(signError, { completionStep: 'result_read' });
    expect(snapshotSigningTimeout(signError)).toBeUndefined();

    annotateSigningTimeout('not-an-object', {
      signingTimeoutSource: 'other_timeout',
      signingStepWaitBucket: 'under_10s'
    });
    expect(snapshotSigningTimeout('not-an-object')).toBeUndefined();

    annotateCrash(cause, { proposalStep: 'proposal_create' });
    expect(snapshotSigningTimeout(cause)).toBeUndefined();
    expect(snapshotCrashDiagnostics(cause)).toEqual({ proposalStep: 'proposal_create' });
  });
});
