import invocations from './invocations.cjs';
import producer from './report.cjs';

const identity = ['sourceSha', 'sourceRef', 'event', 'runId', 'runNumber', 'runAttempt'];
const times = ['startAt', 'endAt', 'elapsedMs', 'timeoutMs'];
const measuredQuote = ['endpoint', 'httpStatus', 'priceAgeMs'];
const amounts = ['offered', 'minimum', 'received', 'fee'];
const ran = new Set(['passed', 'failed', 'timed_out', 'interrupted', 'in_progress']);
const swapStages = new Set([
  'wallet_session',
  'quote_request',
  'quote_availability',
  'quote',
  'preparation',
  'approval',
  'execution',
  'proof',
  'submission',
  'inclusion',
  'order',
  'payback',
  'claim',
  'usable_receipt',
  'recovery_gate',
  'cleanup'
]);
const operations = {
  'swap-prepare': ['swap-forward', 'setup'],
  'swap-forward': ['swap-forward', 'swap'],
  'swap-reverse': ['swap-reverse', 'swap'],
  'swap-recover': ['swap-recovery', 'recovery'],
  'swap-recovery-grant': ['swap-recovery', 'recovery'],
  'swap-recovered-return': ['swap-recovery', 'recovery'],
  'swap-nightly': [
    ['swap-forward', 'swap'],
    ['swap-reverse', 'swap']
  ]
};

function requireValid(condition) {
  if (!condition) throw new Error('Invalid wallet swap report');
}

// A v1 field is a scalar, a stock error or a { value, reason } measurement. Name the
// nested amount fields too so additions to the producer cannot enter public Git history.
function publicValue(key, field) {
  if (key === 'error') {
    requireValid(field?.code !== 'bridge_failed');
    return field && producer.errorFor(field.code);
  }
  if (field === null || typeof field !== 'object') return field;
  const { value, reason } = field;
  if (value !== null && typeof value === 'object') {
    const { asset, decimals, baseUnits } = value;
    return { value: { asset, decimals, baseUnits }, reason };
  }
  return { value, reason };
}

function fields(record, ...keys) {
  return Object.fromEntries(keys.map(key => [key, publicValue(key, record[key])]));
}

function projectOperation(op, invocationId) {
  const allowed = operations[invocationId];
  const pairs = Array.isArray(allowed[0]) ? allowed : [allowed];
  requireValid(
    pairs.some(([key, kind]) => op.key === key && op.kind === kind) && op.outcome !== 'bridge_completion_asserted'
  );
  return {
    ...fields(op, 'key', 'kind', 'surface', 'sourceRunId', 'recoveryEffect', 'outcome', ...amounts),
    stages: op.stages.map(stage => {
      requireValid(swapStages.has(stage.key));
      return fields(
        stage,
        'key',
        'status',
        'origin',
        'evidence',
        'reason',
        ...times,
        'deadlineAt',
        'error',
        ...measuredQuote
      );
    })
  };
}

function projectInvocation(inv) {
  requireValid(Object.hasOwn(operations, inv.id));
  return {
    ...fields(inv, 'id', 'suite', 'spec', 'status', ...times, 'deadlineAt', 'exitCode', 'playwrightOutcome', 'shard'),
    tests: inv.tests.map(test => {
      requireValid(invocations.TITLES.get('solver').includes(test.title));
      requireValid(test.id === producer.testId(inv.spec, test.title));
      return {
        ...fields(test, 'id', 'title', 'project', 'status', 'outcome'),
        attempts: test.attempts.map(attempt => ({
          ...fields(attempt, 'retry', 'status', 'expectedStatus', 'error', ...times),
          operations: attempt.operations.map(op => projectOperation(op, inv.id))
        }))
      };
    })
  };
}

export function projectReport(report, row, job) {
  producer.formatReport(report);
  requireValid(row.trustedSource === true && !report.fixture);
  requireValid(report.jobKey === 'mainnet' && job.jobKey === report.jobKey);
  requireValid(producer.matches(job.jobId, producer.schema.$defs.id));
  requireValid(report.jobId.value === null || report.jobId.value === job.jobId);
  requireValid(identity.every(key => report[key] === row[key]));
  for (const inv of report.invocations) {
    const def = invocations.INVOCATIONS.get(inv.id);
    requireValid(def?.jobKey === job.jobKey && ['mode', 'suite', 'spec'].every(key => def[key] === inv[key]));
  }
  const gates = report.stages.filter(stage => ['setup', 'recovery_gate'].includes(stage.key));
  requireValid(new Set(gates.map(stage => stage.key)).size === gates.length);
  return {
    ...fields(report, 'schemaVersion', 'synthetic', 'fixture', 'network', 'repository', 'workflowId', 'workflowPath'),
    ...fields(report, ...identity, 'jobKey', 'jobId', 'availability'),
    coverage: {
      swap: fields(report.coverage.swap, 'selection', 'status', 'reason'),
      ...fields(report.coverage, 'freshSwapsStarted')
    },
    stages: gates.map(stage => {
      requireValid(stage.error === null || stage.error.code === `${stage.key}_failed`);
      return fields(stage, 'key', 'status', 'error');
    }),
    invocations: report.invocations.filter(inv => inv.suite === 'solver').map(projectInvocation)
  };
}

// Match the dashboard's v1 detail summary. An empty recovery check is not recovery work.
export function summarizeSwap(report) {
  const { swap, freshSwapsStarted } = report.coverage;
  let testedAt = null;
  let recovery = false;
  for (const inv of report.invocations) {
    if (!inv.tests.some(test => ran.has(test.status))) continue;
    if (inv.id === 'swap-forward' || inv.id === 'swap-reverse' || inv.id === 'swap-nightly') {
      const start = inv.startAt.value;
      if (start !== null && (testedAt === null || Date.parse(start) < Date.parse(testedAt))) testedAt = start;
    } else if (inv.id === 'swap-recovery-grant' || inv.id === 'swap-recovered-return') {
      recovery = true;
    } else if (inv.id === 'swap-recover') {
      recovery ||=
        inv.status !== 'passed' ||
        inv.tests.some(test =>
          test.attempts.some(attempt =>
            attempt.operations.some(op => !['no_work', 'not_applicable'].includes(op.recoveryEffect))
          )
        );
    }
  }
  return { ...swap, started: freshSwapsStarted.value, testedAt, recovery };
}
