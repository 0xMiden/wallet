import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';
import { GuardianProbeTimeoutError } from 'lib/miden/guardian/discover';
import { GuardianRequestTimeoutError } from 'lib/miden/guardian/native-http';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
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

  it('classifies every closed timeout source and matches precedence rules', () => {
    expect(classifySigningTimeoutSource(new WasmClientPoisonedError('watchdog'))).toBe('wasm_lock_watchdog');
    expect(
      classifySigningTimeoutSource(
        new Error(`wrapped ${secretTail}`, { cause: new WasmClientPoisonedError('watchdog') })
      )
    ).toBe('wasm_lock_watchdog');
    expect(classifySigningTimeoutSource(new WasmClientPoisonedError('realm-error', new Error('timed out')))).toBe(
      undefined
    );

    expect(classifySigningTimeoutSource(new OperationAbortedError(`op-${FAKE_SECRETS.hex}`, 'deadline'))).toBe(
      'offscreen_deadline'
    );
    expect(classifySigningTimeoutSource(new OperationAbortedError(`op-${FAKE_SECRETS.hex}`, 'deadline-no-kill'))).toBe(
      'offscreen_deadline'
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
      'guardian_probe_timeout'
    );
    expect(classifySigningTimeoutSource(new RpcTimeoutError(`rpc ${secretTail}`, 15_000))).toBe('rpc_timeout');
    expect(
      classifySigningTimeoutSource(Object.assign(new Error(`timeout ${secretTail}`), { name: 'TimeoutError' }))
    ).toBe('other_timeout');
    expect(classifySigningTimeoutSource(new Error(`request timed out ${secretTail}`))).toBe('other_timeout');
    expect(classifySigningTimeoutSource(new Error(`plain failure ${secretTail}`))).toBe(undefined);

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

    const sourceSet = new Set<string>(SIGNING_TIMEOUT_SOURCES);
    const bucketSet = new Set<string>(SIGNING_STEP_WAIT_BUCKETS);
    expect(sourceSet.has('guardian_request_timeout')).toBe(true);
    expect(bucketSet.has('60_to_120s')).toBe(true);
  });

  it('stores only root-bound validated pairs and clears on non-inner proposal boundary changes', () => {
    const cause = new Error('inner timeout');
    annotateSigningTimeout(cause, {
      signingTimeoutSource: 'rpc_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    const wrapper = new Error('outer', { cause });
    expect(snapshotSigningTimeout(cause)).toEqual({
      signingTimeoutSource: 'rpc_timeout',
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotSigningTimeout(wrapper)).toBeUndefined();

    annotateSigningTimeout(wrapper, {
      signingTimeoutSource: 'rpc_timeout',
      signingStepWaitBucket: '10_to_30s',
      extra: FAKE_SECRETS.url
    } as never);
    expect(snapshotSigningTimeout(wrapper)).toBeUndefined();

    annotateSigningTimeout(wrapper, {
      signingTimeoutSource: FAKE_SECRETS.account as never,
      signingStepWaitBucket: '10_to_30s'
    });
    expect(snapshotSigningTimeout(wrapper)).toBeUndefined();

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
