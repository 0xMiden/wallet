import { OperationAbortedError } from 'lib/miden/back/offscreen-codec';

import { snapshotCrashDiagnostics } from './crash-diagnostics';
import {
  OFFSCREEN_DEADLINE_KILLERS,
  OFFSCREEN_DEADLINE_METHODS,
  OFFSCREEN_DEADLINE_OWNERS,
  OFFSCREEN_DEADLINE_TIMERS,
  OFFSCREEN_TRANSPORT_CALL_SITES,
  OFFSCREEN_TRANSPORT_ERROR_KINDS,
  OFFSCREEN_TRANSPORT_MESSAGE_SHAPES,
  TIMEOUT_ORIGINS,
  annotateOffscreenDeadline,
  annotateOffscreenDeadlineFacts,
  annotateOffscreenTransport,
  annotateTimeoutOrigin,
  annotateTimeoutOriginReport,
  classifyOffscreenTransportError,
  classifyTimeoutOrigin,
  isOwnStartedWriteDeadline,
  resolveTimeoutOrigin,
  snapshotOffscreenDeadline,
  snapshotOffscreenDeadlineFacts,
  snapshotOffscreenTransport,
  snapshotTimeoutOrigin,
  transferOffscreenTransport,
  validateOffscreenDeadlineDiagnostics,
  validateOffscreenDeadlineFacts,
  validateOffscreenTransportDiagnostics,
  validateTimeoutOrigin
} from './offscreen-deadline-diagnostics';

it('requires closed own data and replaces reused-root evidence without following causes', () => {
  const payload = { offscreenDeadlineMethod: 'guardianPipeline', offscreenDeadlineStage: 'proving' };
  const error = new Error('private-canary');
  annotateOffscreenDeadline(error, payload);
  expect(snapshotOffscreenDeadline(error)).toEqual(payload);
  expect(snapshotOffscreenDeadline(new Error('wrapper', { cause: error }))).toBeUndefined();
  expect(snapshotOffscreenDeadline(Object.assign(new Error('forged'), payload))).toBeUndefined();
  for (const value of [
    {},
    { ...payload, extra: 'private' },
    Object.create(payload),
    new Proxy(
      {},
      {
        getOwnPropertyDescriptor: () => {
          throw new Error('private');
        }
      }
    )
  ]) {
    annotateOffscreenDeadline(error, value);
    expect(snapshotOffscreenDeadline(error)).toBeUndefined();
    expect(validateOffscreenDeadlineDiagnostics(value)).toBeUndefined();
    annotateOffscreenDeadline(error, payload);
  }
  const getter = jest.fn();
  const hostile = Object.defineProperty({}, Object.keys(payload)[0]!, { get: getter });
  expect(validateOffscreenDeadlineDiagnostics(hostile)).toBeUndefined();
  expect(getter).not.toHaveBeenCalled();
  expect(() => annotateOffscreenDeadline('primitive', payload)).not.toThrow();
});

it.each(OFFSCREEN_DEADLINE_METHODS)('validates method %s only with canonical stage', method => {
  expect(
    validateOffscreenDeadlineDiagnostics({ offscreenDeadlineMethod: method, offscreenDeadlineStage: 'submitting' })
  ).toEqual({ offscreenDeadlineMethod: method, offscreenDeadlineStage: 'submitting' });
  expect(
    validateOffscreenDeadlineDiagnostics({ offscreenDeadlineMethod: method, offscreenDeadlineStage: 'private' })
  ).toBeUndefined();
});

it.each([
  ['deadline', true, 'own', 'started', 'write', true],
  ['deadline', true, 'collateral', 'started', 'write', false],
  ['deadline', true, 'own', 'resumed', 'write', false],
  ['deadline', true, 'own', 'backstop', 'write', false],
  ['deadline', true, 'own', 'dispatch', 'write', false],
  ['deadline', false, 'own', 'started', 'write', false],
  ['deadline', true, 'own', 'started', 'read', false],
  ['deadline-no-kill', true, 'own', 'started', 'write', false],
  ['doc-closed', true, 'own', 'started', 'write', false],
  ['transport', true, 'own', 'started', 'write', false]
] as const)(
  'requires exact own started-write eligibility %s %s %s %s %s',
  (reason, started, owner, timer, killer, eligible) => {
    const error = new OperationAbortedError('private-operation', reason, {
      started,
      deadline: { owner, timer, killer }
    });
    annotateOffscreenDeadline(error, { offscreenDeadlineMethod: 'newTransaction', offscreenDeadlineStage: 'proving' });
    expect(isOwnStartedWriteDeadline(error)).toBe(eligible);
    expect(snapshotCrashDiagnostics(error)).toEqual(
      eligible
        ? {
            offscreenDeadlineMethod: 'newTransaction',
            offscreenDeadlineStage: 'proving'
          }
        : {}
    );
  }
);

it('validates closed deadline facts, timeoutOrigin, and transport diagnostics without reading hostile getters', () => {
  const getter = jest.fn(() => {
    throw new Error('private-getter');
  });
  const facts = {
    offscreenDeadlineOwner: 'collateral',
    offscreenDeadlineKiller: 'read',
    offscreenDeadlineTimer: 'dispatch'
  };
  expect(validateOffscreenDeadlineFacts(facts)).toEqual(facts);
  expect(validateOffscreenDeadlineFacts({ ...facts, extra: 'private' })).toBeUndefined();
  expect(validateOffscreenDeadlineFacts({ ...facts, offscreenDeadlineOwner: 'private' })).toBeUndefined();
  expect(OFFSCREEN_DEADLINE_OWNERS).toContain('unavailable');
  expect(OFFSCREEN_DEADLINE_KILLERS).toContain('unavailable');
  expect(OFFSCREEN_DEADLINE_TIMERS).toContain('unavailable');

  const deadlineError = new Error('deadline');
  annotateOffscreenDeadlineFacts(deadlineError, facts);
  expect(snapshotOffscreenDeadlineFacts(deadlineError)).toEqual(facts);
  expect(snapshotCrashDiagnostics(deadlineError)).toEqual(facts);

  for (const origin of TIMEOUT_ORIGINS) {
    expect(validateTimeoutOrigin(origin)).toBe(origin);
  }
  expect(validateTimeoutOrigin('private')).toBeUndefined();

  const timeoutError = new Error('timeout');
  annotateTimeoutOrigin(timeoutError, 'rpc_timeout');
  expect(snapshotTimeoutOrigin(timeoutError)).toBe('rpc_timeout');
  expect(snapshotCrashDiagnostics(timeoutError)).toEqual({});
  annotateTimeoutOriginReport(timeoutError, 'rpc_timeout');
  expect(snapshotCrashDiagnostics(timeoutError)).toEqual({ timeoutOrigin: 'rpc_timeout' });

  const hostile = Object.defineProperty(new Error('safe'), 'message', { get: getter });
  expect(classifyOffscreenTransportError(hostile, 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'accessor_or_non_own'
  });
  expect(getter).not.toHaveBeenCalled();

  const transport = {
    offscreenTransportCallSite: 'sync_throw',
    offscreenTransportErrorKind: 'dom_exception',
    offscreenTransportMessageShape: 'port_or_channel'
  } as const;
  expect(validateOffscreenTransportDiagnostics(transport)).toEqual(transport);
  expect(OFFSCREEN_TRANSPORT_CALL_SITES).toContain('unavailable');
  expect(OFFSCREEN_TRANSPORT_ERROR_KINDS).toContain('unavailable');
  expect(OFFSCREEN_TRANSPORT_MESSAGE_SHAPES).toContain('unavailable');

  const abort = new OperationAbortedError('op-1', 'transport', { started: true, transportReason: 'unknown' });
  const nonTransport = new OperationAbortedError('op-2', 'doc-closed', { started: true });
  annotateOffscreenTransport(abort, transport);
  annotateOffscreenTransport(nonTransport, transport);
  expect(snapshotOffscreenTransport(abort)).toEqual(transport);
  const report = new Error('report');
  transferOffscreenTransport(nonTransport, report);
  expect(snapshotCrashDiagnostics(report)).toEqual({});
  transferOffscreenTransport(abort, report);
  expect(snapshotCrashDiagnostics(report)).toEqual(transport);
});

it.each([
  [Object.assign(new Error('RPC "secret-label" timed out after 4000ms'), { name: 'RpcTimeoutError' }), 'rpc_timeout'],
  [new Error('Offscreen call \'guardianPipeline\' failed: RPC "chain tip" timed out after 4000ms'), 'rpc_timeout'],
  [
    new Error('Delegated guardian prove timed out after 30000ms waiting for the remote prover'),
    'delegated_prove_timeout'
  ],
  [
    Object.assign(new Error('Local prove failed in the prove worker (init-timeout)'), {
      name: 'ProveWorkerError',
      kind: 'init-timeout'
    }),
    'prove_worker_init_timeout'
  ],
  [
    Object.assign(new Error('Local prove failed in the prove worker (prove-timeout)'), {
      name: 'ProveWorkerError',
      kind: 'prove-timeout'
    }),
    'prove_worker_prove_timeout'
  ],
  [new Error('Local prove failed in the prove worker (init-timeout)'), 'prove_worker_init_timeout'],
  [new Error('Local prove failed in the prove worker (prove-timeout)'), 'prove_worker_prove_timeout'],
  [new Error('Transaction confirmation timed out after 60000ms'), 'confirmation_timeout'],
  [
    Object.assign(new Error('Guardian request to https://secret.example timed out after 60000 ms'), {
      name: 'GuardianRequestTimeoutError'
    }),
    'guardian_request_timeout'
  ],
  [
    new Error(
      "Offscreen call 'guardianPipeline' failed: Guardian request to https://secret.example timed out after 60000 ms"
    ),
    'guardian_request_timeout'
  ],
  [new Error('Sync timeout'), 'sync_timeout'],
  [new Error('Offscreen prover ready signal timed out (>30s)'), 'offscreen_ready_timeout'],
  [
    new Error(
      "Offscreen call 'guardianPipeline' failed: request to Miden node timed out; the node may be under heavy load"
    ),
    'grpc_deadline_exceeded'
  ],
  [new Error('wrapped', { cause: new Error('DeadlineExceeded: rpc') }), 'grpc_deadline_exceeded'],
  [
    Object.assign(new Error('Local prove failed in the prove worker (crashed)'), {
      name: 'ProveWorkerError',
      kind: 'crashed'
    }),
    undefined
  ],
  [new Error('ordinary error'), undefined]
] as const)('classifies timeoutOrigin for %p as %s', (error, expected) => {
  expect(classifyTimeoutOrigin(error)).toBe(expected);
});

it('resolves timeoutOrigin outer-first across WeakMap annotations and cause chains up to the link bound', () => {
  const innerAnnotated = new Error('custom wrapper with no timeout text');
  annotateTimeoutOrigin(innerAnnotated, 'guardian_request_timeout');
  const wrapped = new Error('outer failure', { cause: innerAnnotated });
  expect(resolveTimeoutOrigin(wrapped)).toBe('guardian_request_timeout');

  const outerAnnotated = new Error('outer annotated', { cause: innerAnnotated });
  annotateTimeoutOrigin(outerAnnotated, 'rpc_timeout');
  expect(resolveTimeoutOrigin(outerAnnotated)).toBe('rpc_timeout');

  const outerText = new Error('Sync timeout', { cause: innerAnnotated });
  expect(resolveTimeoutOrigin(outerText)).toBe('sync_timeout');

  const throwingCause = new Error('outer no match');
  Object.defineProperty(throwingCause, 'cause', {
    get: () => {
      throw new Error('hostile cause getter');
    }
  });
  expect(resolveTimeoutOrigin(throwingCause)).toBeUndefined();

  const buildChain = (depth: number): Error => {
    const leaf = new Error('leaf');
    annotateTimeoutOrigin(leaf, 'rpc_timeout');
    let cur = leaf;
    for (let i = 0; i < depth; i++) {
      cur = new Error(`wrap-${i}`, { cause: cur });
    }
    return cur;
  };
  expect(resolveTimeoutOrigin(buildChain(63))).toBe('rpc_timeout');
  expect(resolveTimeoutOrigin(buildChain(64))).toBeUndefined();
});

it('classifies transport error kinds and message shapes without leaking raw text', () => {
  expect(classifyOffscreenTransportError('The message channel closed unexpectedly.', 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'string',
    offscreenTransportMessageShape: 'port_or_channel'
  });
  expect(classifyOffscreenTransportError(new TypeError('Message exceeded maximum allowed size'), 'sync_throw')).toEqual(
    {
      offscreenTransportCallSite: 'sync_throw',
      offscreenTransportErrorKind: 'type_error',
      offscreenTransportMessageShape: 'message_size'
    }
  );
  expect(classifyOffscreenTransportError(new Error('   '), 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'empty'
  });
  expect(classifyOffscreenTransportError({ note: '0xdeadbeef' }, 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'plain_object',
    offscreenTransportMessageShape: 'missing_or_null'
  });
  expect(classifyOffscreenTransportError(new Error('Could not be cloned'), 'sync_throw')).toEqual({
    offscreenTransportCallSite: 'sync_throw',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'clone_error'
  });
  expect(classifyOffscreenTransportError(new Error('Frame with ID 0 was removed.'), 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'frame_removed'
  });
  expect(classifyOffscreenTransportError(new Error('unrecognized private account 0xabc'), 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'unrecognized_text'
  });
  expect(classifyOffscreenTransportError(null, 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'null',
    offscreenTransportMessageShape: 'missing_or_null'
  });
  expect(classifyOffscreenTransportError(undefined, 'sync_throw')).toEqual({
    offscreenTransportCallSite: 'sync_throw',
    offscreenTransportErrorKind: 'undefined',
    offscreenTransportMessageShape: 'missing_or_null'
  });
  expect(classifyOffscreenTransportError(new DOMException('channel disconnected'), 'async_reject')).toEqual({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'dom_exception',
    offscreenTransportMessageShape: 'accessor_or_non_own'
  });
  expect(
    classifyOffscreenTransportError(
      new Error('Could not establish connection. Receiving end does not exist.'),
      'async_reject'
    ).offscreenTransportMessageShape
  ).toBe('no_receiver');
  expect(
    classifyOffscreenTransportError('receiving end does not exist', 'async_reject').offscreenTransportMessageShape
  ).toBe('no_receiver');
  expect(
    classifyOffscreenTransportError('Response payload too large', 'sync_throw').offscreenTransportMessageShape
  ).toBe('message_size');
  for (const [err, expectedKind] of [
    [new RangeError('Maximum call stack size exceeded'), 'range_error'],
    ['QuotaExceededError', 'string'],
    ['Storage quota exceeded', 'string'],
    ['Account does not exist', 'string'],
    ['Note too large', 'string'],
    ['support ticket closed', 'string'],
    ['timeframe removed', 'string']
  ] as const) {
    expect(classifyOffscreenTransportError(err, 'async_reject')).toEqual({
      offscreenTransportCallSite: 'async_reject',
      offscreenTransportErrorKind: expectedKind,
      offscreenTransportMessageShape: 'unrecognized_text'
    });
  }
});
