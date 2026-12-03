import invocations from './invocations.cjs';
import producer from './report.cjs';

const { INVOCATIONS, TITLES } = invocations;
const { formatReport, matches, schema, testId } = producer;
const defs = schema.$defs;
const identityFields = ['sourceSha', 'sourceRef', 'event', 'runId', 'runNumber', 'runAttempt'];
const gateKeys = new Set(['setup', 'recovery_gate']);
const solverOperations = new Map([
  ['swap-prepare', ['swap-forward', 'setup']],
  ['swap-forward', ['swap-forward', 'swap']],
  ['swap-reverse', ['swap-reverse', 'swap']],
  ['swap-recover', ['swap-recovery', 'recovery']],
  ['swap-recovery-grant', ['swap-recovery', 'recovery']],
  ['swap-recovered-return', ['swap-recovery', 'recovery']]
]);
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
  'cleanup'
]);
const ran = new Set(['passed', 'failed', 'timed_out', 'interrupted', 'in_progress']);

// Keep one allowlist for the public copy and the independent writer-side validation.
// Leaf types (including nullable measurements and stock error explanations) are the producer's.
function fields(source, keys, children = {}) {
  const properties = Object.fromEntries(keys.map(key => [key, source.properties[key]]));
  Object.assign(properties, children);
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

const arrayOf = (source, items) => ({ type: 'array', maxItems: source.maxItems, items });
const times = ['startAt', 'endAt', 'elapsedMs', 'timeoutMs'];
const stage = fields(defs.stage, [
  'key',
  'status',
  'origin',
  'evidence',
  'reason',
  ...times,
  'deadlineAt',
  'error',
  'endpoint',
  'httpStatus',
  'priceAgeMs'
]);
const operation = fields(
  defs.operation,
  ['key', 'kind', 'surface', 'sourceRunId', 'recoveryEffect', 'outcome', 'offered', 'minimum', 'received', 'fee'],
  { stages: arrayOf(defs.operation.properties.stages, stage) }
);
const attempt = fields(defs.attempt, ['retry', 'status', 'expectedStatus', 'error', ...times], {
  operations: arrayOf(defs.attempt.properties.operations, operation)
});
const test = fields(defs.test, ['id', 'title', 'project', 'status', 'outcome'], {
  attempts: arrayOf(defs.test.properties.attempts, attempt)
});
const invocation = fields(
  defs.invocation,
  ['id', 'suite', 'spec', 'status', ...times, 'deadlineAt', 'exitCode', 'playwrightOutcome', 'shard'],
  { tests: arrayOf(defs.invocation.properties.tests, test) }
);
const publicReport = fields(
  schema,
  [
    'schemaVersion',
    'synthetic',
    'fixture',
    'network',
    'repository',
    'workflowId',
    'workflowPath',
    ...identityFields,
    'jobKey',
    'jobId',
    'availability'
  ],
  {
    coverage: fields(schema.properties.coverage, ['swap', 'freshSwapsStarted']),
    stages: arrayOf(schema.properties.stages, fields(defs.stage, ['key', 'status', 'error'])),
    invocations: arrayOf(schema.properties.invocations, invocation)
  }
);

function copyFields(value, rule) {
  if (rule.type === 'array') return value.map(item => copyFields(item, rule.items));
  if (rule.type === 'object') {
    return Object.fromEntries(
      Object.entries(rule.properties).map(([key, child]) => [key, copyFields(value[key], child)])
    );
  }
  return value;
}

function requireValid(condition) {
  if (!condition) throw new Error('Invalid wallet swap report');
}

function requireIdentity(report, row, job) {
  requireValid(row.trustedSource === true && report.fixture === false && report.jobKey === 'mainnet');
  requireValid(job.jobKey === report.jobKey && matches(job.jobId, defs.id));
  requireValid(report.jobId.value === null || report.jobId.value === job.jobId);
  requireValid(identityFields.every(key => report[key] === row[key]));
}

function requireDistinct(items, key) {
  requireValid(new Set(items.map(item => item[key])).size === items.length);
}

function requireTimes(record) {
  for (const key of ['startAt', 'endAt', 'deadlineAt']) {
    const value = record[key]?.value;
    if (value == null) continue;
    const time = new Date(value);
    requireValid(Number.isFinite(time.valueOf()) && time.toISOString().slice(0, 19) === value.slice(0, 19));
  }
  const start = record.startAt?.value;
  const end = record.endAt?.value;
  requireValid(start == null || end == null || Date.parse(start) <= Date.parse(end));
}

function requireTests(inv) {
  requireDistinct(inv.tests, 'id');
  for (const test of inv.tests) {
    requireValid(TITLES.get(inv.suite).includes(test.title) && test.id === testId(inv.spec, test.title));
    requireDistinct(test.attempts, 'retry');
    for (const attempt of test.attempts) {
      requireTimes(attempt);
      requireValid(attempt.error?.code !== 'bridge_failed');
      requireDistinct(attempt.operations, 'key');
      for (const op of attempt.operations) {
        const [key, kind] = solverOperations.get(inv.id);
        requireValid(op.key === key && op.kind === kind && op.outcome !== 'bridge_completion_asserted');
        for (const stage of op.stages) {
          requireValid(swapStages.has(stage.key));
          requireValid(stage.error?.code !== 'bridge_failed');
          requireTimes(stage);
        }
      }
    }
  }
}

export function validateProjectedReport(report, row, job) {
  requireValid(matches(report, publicReport));
  requireIdentity(report, row, job);
  requireDistinct(report.stages, 'key');
  for (const stage of report.stages) {
    const error = stage.key === 'setup' ? 'setup_failed' : 'recovery_gate_failed';
    requireValid(gateKeys.has(stage.key) && (stage.error === null || stage.error.code === error));
  }
  requireDistinct(report.invocations, 'id');
  for (const inv of report.invocations) {
    requireValid(solverOperations.has(inv.id) && inv.suite === 'solver' && inv.spec === INVOCATIONS.get(inv.id).spec);
    requireTimes(inv);
    requireTests(inv);
  }
  return report;
}

export function projectReport(report, row, job) {
  // The producer validates its complete closed schema, calendar times, duplicate IDs and maximum byte size.
  formatReport(report);
  requireIdentity(report, row, job);
  for (const inv of report.invocations) {
    const definition = INVOCATIONS.get(inv.id);
    requireValid(
      definition.jobKey === job.jobKey && ['mode', 'suite', 'spec'].every(key => definition[key] === inv[key])
    );
  }
  const projected = copyFields(
    {
      ...report,
      stages: report.stages.filter(stage => gateKeys.has(stage.key)),
      invocations: report.invocations.filter(inv => inv.suite === 'solver')
    },
    publicReport
  );
  return validateProjectedReport(projected, row, job);
}

// Keep the index consistent with the swap dashboard's v1 detail reader. A recovery test can
// precede a fresh swap, and a passing, empty recovery check never counts as recovery work.
export function summarizeSwap(report) {
  const { swap, freshSwapsStarted } = report.coverage;
  let testedAt = null;
  let recovery = false;
  for (const inv of report.invocations) {
    if (!inv.tests.some(test => ran.has(test.status))) continue;
    if (inv.id === 'swap-forward' || inv.id === 'swap-reverse') {
      const start = inv.startAt.value;
      if (start !== null && (testedAt === null || Date.parse(start) < Date.parse(testedAt))) testedAt = start;
    } else if (inv.id === 'swap-recovery-grant' || inv.id === 'swap-recovered-return') {
      recovery = true;
    } else if (inv.id === 'swap-recover') {
      recovery ||=
        inv.status !== 'passed' ||
        inv.tests.some(test =>
          test.attempts.some(attempt =>
            attempt.operations.some(
              op => op.key === 'swap-recovery' && !['no_work', 'not_applicable'].includes(op.recoveryEffect)
            )
          )
        );
    }
  }
  return { ...swap, started: freshSwapsStarted.value, testedAt, recovery };
}
