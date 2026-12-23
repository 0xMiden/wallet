// A user cancels a scheduled release and takes the money back on chain.
//
// Usage: PRIVATE_BRIDGE_URL=… node checks/e2e-cancel.mjs
//   --delay <seconds>    the release time that the check cancels, 40 by default
//   --amount <USDCx>     a whole number, 2 by default
//   --take-back <file>   only take back the money of one record. Use it after a run that stopped or failed
import { parseArgs } from 'node:util';

import { readNotes } from '../contracts/release-request.mjs';
import { artifact, chainTip, publicNote, sdk, spentAtBlock } from './lib/chain.mjs';
import { newRecordFile, readRecord, saveRecord } from './lib/records.mjs';
import { makeReleaseClient, newReleaseId, ReleaseError, sleep, workerUrl } from './lib/release-client.mjs';
import { makeReport, seconds } from './lib/report.mjs';
import { COST_MARGIN, openTestUser } from './lib/test-user.mjs';

const STORE = 'private-bridge-e2e-cancel';
/** The Worker must stay quiet for this time after the release time. A release needs less time than this. */
const QUIET_MS = 30_000;

const { values: options } = parseArgs({
  options: {
    delay: { type: 'string', default: '40' },
    amount: { type: 'string', default: '2' },
    'take-back': { type: 'string' }
  }
});

const report = makeReport();
if (options['take-back']) {
  const file = options['take-back'];
  const record = readRecord(file);
  await takeBack(await openTestUser(record.store), file, record);
} else {
  await cancelAndTakeBack();
}
report.finish();

async function cancelAndTakeBack() {
  const worker = makeReleaseClient(workerUrl());
  const amount = BigInt(options.amount) * 1_000_000n;
  const user = await openTestUser(STORE, { minBalance: amount + COST_MARGIN, log: report.info });
  const releaseAt = Date.now() + Number(options.delay) * 1_000;
  const { body, note, burn, send } = await user.makeBridgeOut({ amount, releaseAt });
  const record = {
    kind: 'cancel',
    store: STORE,
    passthroughId: artifact.passthroughId,
    releaseId: newReleaseId(),
    amount: String(amount),
    startBlock: await chainTip(),
    startedAt: Date.now(),
    body
  };
  const file = newRecordFile('cancel');
  saveRecord(file, record);
  report.info('record', file);

  const scheduled = await worker.put(record.releaseId, body);
  report.check('the Worker scheduled the release', scheduled.status === 'scheduled');
  await send();
  report.check('the network has the private note', (await publicNote(note.id())) !== null);

  const cancelled = await worker.cancel(record.releaseId);
  report.check(
    'the Worker cancelled the release',
    cancelled.status === 'cancelled',
    `${seconds(releaseAt - Date.now())} before the release time`
  );
  report.check('the status stays cancelled', (await worker.get(record.releaseId)).status === 'cancelled');
  const second = await worker.cancel(record.releaseId).catch(error => error);
  report.check(
    'a second cancel gives 409 not_cancellable',
    second instanceof ReleaseError && second.httpStatus === 409 && second.code === 'not_cancellable'
  );

  report.info('wait until', seconds(QUIET_MS), 'after the release time');
  await sleep(Math.max(0, releaseAt + QUIET_MS - Date.now()));
  const [spentAt, burnSeen, state] = await Promise.all([
    spentAtBlock(note, record.startBlock),
    publicNote(burn.id()),
    worker.get(record.releaseId)
  ]);
  report.check('nobody spent the private note', spentAt === null);
  report.check('the network has no burn note', burnSeen === null);
  report.check('the status is still cancelled', state.status === 'cancelled');

  await takeBack(user, file, record);
}

/**
 * Takes the money back and verifies it on chain.
 * @param {Awaited<ReturnType<typeof openTestUser>>} user
 * @param {string} file
 * @param {object} record
 */
async function takeBack(user, file, record) {
  const { note, burn } = readNotes({ sdk, body: record.body });
  const before = await user.balance();
  const start = Date.now();
  await user.takeBack(record.body);
  const gained = (await user.balance()) - before;
  record.takenBackAt = Date.now();
  saveRecord(file, record);
  report.check(
    'the user has the money again',
    gained > BigInt(record.amount),
    `${gained} units in ${seconds(Date.now() - start)}`
  );
  report.check('the network spent the private note', (await spentAtBlock(note, record.startBlock)) !== null);
  report.check('the network still has no burn note', (await publicNote(burn.id())) === null);
  await user.close();
}
