// The full private bridge-out of a user, with a real release and a real payout on Base Sepolia.
//
// Usage: PRIVATE_BRIDGE_URL=… node checks/e2e-release.mjs
//   --delay <seconds>    the wait of the Worker, 60 by default
//   --amount <USDCx>     a whole number, 6 by default
//   --wait <seconds>     the longest wait for the payout of Circle, 300 by default
//   --resume [file]      continue a run that stopped. Without a file: the newest run that is not complete
//
// The exit code 75 means: all is correct so far, but Circle did not pay in time. Use --resume later.
import { parseArgs } from 'node:util';

import { readNotes } from '../contracts/release-request.mjs';
import {
  artifact,
  blockTimeMs,
  chainTip,
  faucetStatus,
  passthroughTag,
  publicNote,
  sdk,
  spentAtBlock,
  usdcOnBaseSepolia
} from './lib/chain.mjs';
import { newestRecord, newRecordFile, readRecord, saveRecord } from './lib/records.mjs';
import { isFinal, makeReleaseClient, newReleaseId, sleep, workerUrl } from './lib/release-client.mjs';
import { EXIT_RESUME, makeReport, seconds } from './lib/report.mjs';
import { COST_MARGIN, openTestUser } from './lib/test-user.mjs';

const STORE = 'private-bridge-e2e-release';
const RELEASE_MARGIN_MS = 240_000;
const FAUCET_WAIT_MS = 90_000;
// The time of a block is in whole seconds, and the clock of the block producer can be different.
const CLOCK_MARGIN_MS = 5_000;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    delay: { type: 'string', default: '60' },
    amount: { type: 'string', default: '6' },
    wait: { type: 'string', default: '300' },
    resume: { type: 'boolean', default: false }
  }
});

const report = makeReport();
const worker = makeReleaseClient(workerUrl());

const { file, record } = options.resume ? findRun(positionals[0]) : await startRun();
report.info('record', file);
await followRun();

/** @param {string | undefined} path */
function findRun(path) {
  if (path) return { file: path, record: readRecord(path) };
  const found = newestRecord(({ kind, paidAt, takenBackAt }) => kind === 'release' && !paidAt && !takenBackAt);
  if (!found) throw new Error('There is no run to continue.');
  return found;
}

/** Makes the bridge-out, gives it to the Worker, and sends the private note. */
async function startRun() {
  const health = await worker.health();
  report.check('the Worker uses the passthrough of the artifact', health.passthroughId === artifact.passthroughId);

  const amount = BigInt(options.amount) * 1_000_000n;
  const user = await openTestUser(STORE, { minBalance: amount + COST_MARGIN, log: report.info });
  const releaseAt = Date.now() + Number(options.delay) * 1_000;
  const { body, note, evmAddress, total, send } = await user.makeBridgeOut({ amount, releaseAt });

  const run = {
    kind: 'release',
    store: STORE,
    workerUrl: workerUrl(),
    passthroughId: artifact.passthroughId,
    releaseId: newReleaseId(),
    evmAddress,
    amount: String(amount),
    startBlock: await chainTip(),
    startedAt: Date.now(),
    body
  };
  const runFile = newRecordFile('release');
  saveRecord(runFile, run);
  report.info('saved the release body and the ID before the first request');
  report.check('the new Base Sepolia address has no USDC', (await usdcOnBaseSepolia(evmAddress)) === 0n);

  const scheduled = await worker.put(run.releaseId, body);
  report.check('the Worker scheduled the release', scheduled.httpStatus === 201 && scheduled.status === 'scheduled');
  report.check('the Worker keeps the release time', scheduled.releaseAt === releaseAt);

  const balanceBefore = await user.balance();
  await send();
  run.sentAt = Date.now();
  saveRecord(runFile, run);
  report.info('sent the private note in', seconds(run.sentAt - run.startedAt));
  const cost = balanceBefore - (await user.balance());
  report.check(
    'the user paid the note and one network fee',
    cost >= total && cost < total + COST_MARGIN,
    `${cost} units`
  );

  const seen = await publicNote(note.id());
  report.check('the network has the private note', seen !== null);
  if (seen) {
    report.check('the network does not have the details of the note', !seen.detailsArePublic);
    report.check('the sender of the note is the user', seen.sender === user.userId.toString());
    report.check('the note has no public attachment', seen.attachmentCount === 0);
    report.check('the tag is not the tag of the passthrough', seen.tag !== passthroughTag(), `tag ${seen.tag}`);
  }
  await user.close();
  return { file: runFile, record: run };
}

/** Waits for the end of the release, then verifies it on the two networks. */
async function followRun() {
  const { note, burn } = readNotes({ sdk, body: record.body });
  if (!record.sentAt && !(await publicNote(note.id()))) {
    report.info('the run stopped before the send, so the money is still in the account');
    await worker.cancel(record.releaseId).catch(error => report.info('no cancel:', error.message));
    report.check('the private note is on the network', false);
    report.finish();
    return;
  }

  if (!record.releasedAt) {
    const { releaseAt } = record.body;
    report.info('the release starts in', seconds(Math.max(0, releaseAt - Date.now())));
    const state = await worker.waitForFinal(record.releaseId, {
      timeoutMs: Math.max(0, releaseAt - Date.now()) + RELEASE_MARGIN_MS,
      onChange: ({ status, failure }) =>
        report.info(`Worker status: ${status}`, failure ?? '', `| release time ${offset(Date.now(), releaseAt)}`)
    });
    if (!isFinal(state.status)) {
      report.info('the Worker is not at the end. Continue later with --resume', file);
      process.exitCode = EXIT_RESUME;
      return;
    }
    if (!report.check('the Worker released the note', state.status === 'released', state.failure ?? '')) {
      report.finish();
      return;
    }
    record.releasedAt = Date.now();
    saveRecord(file, record);
  }

  await verifyBurn(note, burn);
  await verifyPayout();
}

/**
 * @param {object} note
 * @param {object} burn
 */
async function verifyBurn(note, burn) {
  const [seen, spentAt] = await Promise.all([publicNote(burn.id()), spentAtBlock(note, record.startBlock)]);
  report.check('the network spent the private note', spentAt !== null);
  if (!report.check('the network has the burn note', seen !== null)) return;
  const burnedAt = await blockTimeMs(seen.blockNum);
  const { releaseAt } = record.body;
  report.check('the burn and the spend are in the same block', spentAt === seen.blockNum);
  report.check('the sender of the burn is the passthrough', seen.sender === record.passthroughId);
  report.check(
    'the burn is not before the release time',
    burnedAt >= releaseAt - CLOCK_MARGIN_MS,
    `release time ${offset(burnedAt, releaseAt)}`
  );

  const end = Date.now() + FAUCET_WAIT_MS;
  let consumedAt = await spentAtBlock(burn, seen.blockNum);
  while (consumedAt === null && Date.now() < end) {
    await sleep(3_000);
    consumedAt = await spentAtBlock(burn, seen.blockNum);
  }
  const { status, lastError } = await faucetStatus(burn.id());
  const detail = consumedAt === null ? (lastError ?? status) : `${status}, ${consumedAt - seen.blockNum} blocks later`;
  report.check('the USDCx faucet consumed the burn', consumedAt !== null, detail);
}

async function verifyPayout() {
  const end = Date.now() + Number(options.wait) * 1_000;
  let paid = await readPayout();
  while (paid === 0n && Date.now() < end) {
    await sleep(5_000);
    paid = await readPayout();
  }
  if (paid === 0n) {
    report.info('Circle did not pay yet. Continue later with --resume', file);
    if (report.finish()) process.exitCode = EXIT_RESUME;
    return;
  }
  const amount = BigInt(record.amount);
  record.paidAt = Date.now();
  record.paid = String(paid);
  saveRecord(file, record);
  report.check('Circle paid the USDC to the address', paid <= amount, `${paid} of ${amount} units`);
  report.info('from the release time to the payout, at most', seconds(record.paidAt - record.body.releaseAt));
  report.info('from the start to the payout, at most', seconds(record.paidAt - record.startedAt));
  report.finish();
}

/** A failed read of the public Base Sepolia node counts as no payout yet. */
function readPayout() {
  return usdcOnBaseSepolia(record.evmAddress).catch(() => 0n);
}

/**
 * @param {number} time
 * @param {number} reference
 */
function offset(time, reference) {
  const sign = time < reference ? '-' : '+';
  return `${sign}${seconds(Math.abs(time - reference))}`;
}
