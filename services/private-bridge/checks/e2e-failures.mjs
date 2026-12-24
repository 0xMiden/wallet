// The refusals and the final states of the Worker. This check sends no note and needs no money.
// It uses the note that an earlier `e2e-cancel.mjs` run took back.
//
// Usage: PRIVATE_BRIDGE_URL=… node checks/e2e-failures.mjs
//   --spent <file>   the record of that run. Without it: the newest one
import { parseArgs } from 'node:util';

import { readNotes } from '../contracts/release-request.mjs';
import { sdk } from './lib/chain.mjs';
import { findSpentRecord, newestRecord } from './lib/records.mjs';
import { makeReleaseClient, newReleaseId, sleep, workerUrl } from './lib/release-client.mjs';
import { makeReport, seconds } from './lib/report.mjs';
import { openTestUser } from './lib/test-user.mjs';

const HOUR_MS = 3_600_000;
/** The amount is unusual, so the search for private data cannot find it by accident. */
const AMOUNT = 3_141_593n;
const FOREIGN_ORIGIN = 'https://other.invalid';
const NOTE_SPENT_TIMEOUT_MS = 90_000;
const RATE_LIMIT_WAIT_MS = 10_000;
const RATE_LIMIT_TRIES = 8;

const { values: options } = parseArgs({ options: { spent: { type: 'string' } } });

const report = makeReport();
const url = workerUrl();
const answers = [];
const worker = makeReleaseClient(url, (text, headers) => answers.push(`${text}\n${JSON.stringify([...headers])}`));
let limited = 0;

/** This check sends more requests than a wallet, so it waits and tries again when the Worker limits the rate. */
async function send(method, id, body, origin) {
  const request = {
    body: typeof body === 'object' ? JSON.stringify(body) : body,
    origin
  };
  for (let tries = 1; ; tries += 1) {
    const answer = await worker.raw(method, `/v1/releases/${id}`, request);
    if (answer.status !== 429 || tries === RATE_LIMIT_TRIES) return answer;
    limited += 1;
    await sleep(RATE_LIMIT_WAIT_MS);
  }
}

/**
 * @param {string} name
 * @param {{ status: number, json: { error?: string } | null }} answer
 * @param {number} status
 * @param {string} code
 */
const expectError = (name, answer, status, code) =>
  report.check(
    `${name} -> ${status} ${code}`,
    answer.status === status && answer.json?.error === code && typeof answer.json.message === 'string',
    answer.status === status && answer.json?.error === code ? '' : `got ${answer.status} ${answer.json?.error}`
  );

const spent = findSpentRecord(options.spent);
const user = await openTestUser('private-bridge-e2e-failures');
const later = Date.now() + HOUR_MS;
const [first, other] = [
  await user.makeBridgeOut({ amount: AMOUNT, releaseAt: later }),
  await user.makeBridgeOut({ amount: AMOUNT, releaseAt: later })
];
await user.close();

// The slow part runs at the same time as the other parts.
const spentNote = checkSpentNote();
await checkAccess();
await checkRefusedBodies();
await checkStates();
await checkReleasedNote();
await spentNote;
checkPrivateData();
if (limited > 0) report.info('the Worker limited the rate', limited, 'times');
report.finish();

async function checkAccess() {
  const id = newReleaseId();
  expectError('GET of an unknown ID', await send('GET', id), 404, 'not_found');
  expectError('DELETE of an unknown ID', await send('DELETE', id), 404, 'not_found');
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const answer = await send(method, id, method === 'PUT' ? first.body : undefined, FOREIGN_ORIGIN);
    expectError(`${method} of a page with another origin`, answer, 403, 'origin_not_allowed');
  }
  expectError('POST of a release', await send('POST', id, first.body), 405, 'method_not_allowed');

  for (const [name, badId] of [
    ['a short ID', id.slice(2)],
    ['an ID in uppercase', 'AB'.repeat(32)]
  ]) {
    const { status } = await send('PUT', badId, first.body);
    report.check(`PUT with ${name} is refused`, status === 400 || status === 404, `status ${status}`);
  }
  const health = await worker.raw('GET', '/healthz');
  report.check('the health route answers', health.status === 200 && health.json?.network === 'testnet');
}

/** Each body has one defect. All of them use the same ID, and at the end the correct body must still be new. */
async function checkRefusedBodies() {
  const id = newReleaseId();
  const { body } = first;
  const [target, burnData] = body.attachments;
  const changedFelts = burnData.felts.map((value, index) => (index === 9 ? String(BigInt(value) ^ 1n) : value));
  const changedHash = sdk.Poseidon2.hashElements(changedFelts.map(value => new sdk.Felt(BigInt(value)))).toHex();

  const defects = {
    'an Ethereum address that does not have the hash': {
      attachments: [target, { ...burnData, felts: changedFelts }]
    },
    'a changed Ethereum address with its correct hash': {
      attachments: [target, { commitment: changedHash, felts: changedFelts }]
    },
    'the burn of a different address': { burn: other.body.burn },
    'the burn and the attachments of a different address': {
      burn: other.body.burn,
      attachments: other.body.attachments
    },
    'the sponsorship of a different burn': { sponsorship: other.body.sponsorship },
    'attachments in the wrong order': { attachments: [burnData, target] },
    'only one attachment': { attachments: [target] },
    'a value that is not a field element': {
      attachments: [target, { ...burnData, felts: burnData.felts.with(0, '18446744073709551615') }]
    },
    'a note with a different script': { note: body.burn },
    'a note with missing bytes': { note: body.note.slice(0, -8) },
    'a note that is not hex': { note: `zz${body.note.slice(2)}` },
    'no burn': { burn: undefined },
    'a release time 73 hours ahead': { releaseAt: Date.now() + 73 * HOUR_MS },
    'a release time that is text': { releaseAt: String(later) },
    'no release time': { releaseAt: undefined }
  };
  for (const [name, defect] of Object.entries(defects)) {
    expectError(name, await send('PUT', id, { ...body, ...defect }), 400, 'invalid_request');
  }
  expectError('a body that is not JSON', await send('PUT', id, '{'), 400, 'invalid_request');
  expectError('a body of 4 MB', await send('PUT', id, 'a'.repeat(4_000_000)), 413, 'payload_too_large');
  expectError('the Worker stored nothing', await send('GET', id), 404, 'not_found');

  const atLimit = await send('PUT', id, { ...body, releaseAt: Date.now() + 71 * HOUR_MS });
  report.check('a release time 71 hours ahead is accepted', atLimit.status === 201, `status ${atLimit.status}`);
  report.check('and it can be cancelled', (await send('DELETE', id)).json?.status === 'cancelled');
}

async function checkStates() {
  const id = newReleaseId();
  const { body } = other;
  const pair = await Promise.all([send('PUT', id, body), send('PUT', id, body)]);
  const statuses = pair.map(({ status }) => status).sort();
  report.check('two equal requests at the same time give 200 and 201', String(statuses) === '200,201', `${statuses}`);
  const again = await send('PUT', id, body);
  report.check(
    'the same body again gives 200 and the same state',
    again.status === 200 && again.json?.status === 'scheduled' && again.json.releaseAt === body.releaseAt
  );
  const changed = { ...body, releaseAt: body.releaseAt + 1 };
  expectError('a different body for the same ID', await send('PUT', id, changed), 409, 'conflict');
  const state = await send('GET', id);
  report.check('the conflict changed nothing', state.json?.releaseAt === body.releaseAt);

  report.check('the cancel gives cancelled', (await send('DELETE', id)).json?.status === 'cancelled');
  expectError('a second cancel', await send('DELETE', id), 409, 'not_cancellable');
  const afterCancel = await send('PUT', id, body);
  report.check(
    'the same body after the cancel does not schedule it again',
    afterCancel.status === 200 && afterCancel.json?.status === 'cancelled',
    `${afterCancel.status} ${afterCancel.json?.status}`
  );
  expectError('a different body after the cancel', await send('PUT', id, changed), 409, 'conflict');
}

async function checkSpentNote() {
  const id = newReleaseId();
  const start = Date.now();
  const created = await send('PUT', id, { ...spent.body, releaseAt: start });
  if (!report.check('the Worker accepts a spent note, because it does not read the chain', created.status === 201)) {
    return;
  }
  const state = await worker.waitForFinal(id, { timeoutMs: NOTE_SPENT_TIMEOUT_MS });
  report.check(
    'a spent note gives failed and note_spent',
    state.status === 'failed' && state.failure === 'note_spent',
    `${state.status} ${state.failure ?? ''} in ${seconds(Date.now() - start)}`
  );
  expectError('the cancel of a failed release', await send('DELETE', id), 409, 'not_cancellable');
}

/** The ID of a real release is known only after a run of `e2e-release.mjs` against the same Worker. */
async function checkReleasedNote() {
  const found = newestRecord(
    ({ kind, releasedAt, workerUrl: usedUrl }) =>
      kind === 'release' && usedUrl === url && releasedAt > Date.now() - 23 * HOUR_MS
  );
  if (!found) {
    report.info('SKIPPED: the cancel after a release. Run e2e-release.mjs against this Worker first');
    return;
  }
  const { releaseId, body } = found.record;
  const answer = await send('DELETE', releaseId);
  if (answer.status === 404) {
    report.info('SKIPPED: the cancel after a release. This Worker does not have the newest release');
    return;
  }
  expectError('the cancel of a released note', answer, 409, 'not_cancellable');
  report.check('the status is still released', (await send('GET', releaseId)).json?.status === 'released');

  // The burn note is on the network, so the Worker finds the result and submits nothing.
  const newId = newReleaseId();
  await send('PUT', newId, { ...body, releaseAt: Date.now() });
  const state = await worker.waitForFinal(newId, { timeoutMs: NOTE_SPENT_TIMEOUT_MS });
  report.check('a released note under a new ID gives released', state.status === 'released', state.failure ?? '');
}

function checkPrivateData() {
  const secrets = [first.body, other.body, spent.body].flatMap(body => {
    const { note, burn, sponsorship } = readNotes({ sdk, body });
    return [
      note.id().toString(),
      note.nullifier().toHex(),
      note.metadata().sender().toString(),
      burn.id().toString(),
      sponsorship.id().toString(),
      ...body.attachments.map(({ commitment }) => commitment)
    ];
  });
  const values = [first, other, spent].map(({ evmAddress }) => evmAddress).filter(Boolean);
  const needles = [...secrets, ...values].map(value => value.replace('0x', '').toLowerCase());
  needles.push(String(AMOUNT), String(first.total));
  const text = answers.join('\n').toLowerCase();
  const leaks = needles.filter(needle => text.includes(needle));
  report.check(
    'no answer contains a note ID, an account, an address or an amount',
    leaks.length === 0,
    `${answers.length} answers, ${needles.length} values`
  );
}
