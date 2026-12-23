// The funding deadline. This check sends no note and needs no money. It needs a local Worker with a short deadline:
//   npm run dev -- --var LOCAL_FUNDING_DEADLINE_MS:20000
// The funded release uses the note that an earlier `e2e-cancel.mjs` run took back: the network has it.
//
// Usage: PRIVATE_BRIDGE_URL=http://127.0.0.1:8791 node checks/e2e-funding.mjs
//   --deadline <seconds>   the deadline of the Worker, 20 by default
//   --spent <file>         the record of that run. Without it: the newest one
import { parseArgs } from 'node:util';

import { findSpentRecord } from './lib/records.mjs';
import { makeReleaseClient, newReleaseId, sleep, workerUrl } from './lib/release-client.mjs';
import { makeReport, seconds } from './lib/report.mjs';
import { openTestUser } from './lib/test-user.mjs';

const HOUR_MS = 3_600_000;
/** The two looks, and the time that the Releaser needs for them. */
const END_MARGIN_MS = 20_000;

const { values: options } = parseArgs({
  options: { deadline: { type: 'string', default: '20' }, spent: { type: 'string' } }
});
const deadlineMs = Number(options.deadline) * 1_000;

const report = makeReport();
const worker = makeReleaseClient(workerUrl());
const spent = findSpentRecord(options.spent);
const user = await openTestUser('private-bridge-e2e-funding');
const releaseAt = Date.now() + HOUR_MS;
const { body } = await user.makeBridgeOut({ amount: 2_000_000n, releaseAt });
await user.close();

const [unfunded, funded] = [newReleaseId(), newReleaseId()];
await worker.put(funded, { ...spent.body, releaseAt });
await worker.put(unfunded, body);
const start = Date.now();

const state = await worker.waitForFinal(unfunded, { timeoutMs: deadlineMs + END_MARGIN_MS, intervalMs: 1_000 });
const endedAfter = Date.now() - start;
report.check(
  'a release with no note on the network gives failed and note_not_found',
  state.status === 'failed' && state.failure === 'note_not_found',
  `${state.status} ${state.failure ?? ''} in ${seconds(endedAfter)}`
);
report.check('it does not end before the deadline', endedAfter >= deadlineMs);

await sleep(Math.max(0, start + deadlineMs + END_MARGIN_MS - Date.now()));
const kept = await worker.get(funded);
report.check('a release with its note on the network stays scheduled', kept.status === 'scheduled');
report.check('and it can be cancelled', (await worker.cancel(funded)).status === 'cancelled');
report.finish();
