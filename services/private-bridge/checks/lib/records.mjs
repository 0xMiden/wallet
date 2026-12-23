// The private local files of the checks. A record holds the note details, so it is the only way to get the money back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadArtifact } from '../../contracts/bridge-out.mjs';

/** The directory is outside the repository. */
export const recordsDir = process.env.PRIVATE_BRIDGE_DATA ?? path.join(os.homedir(), '.miden', 'private-bridge-checks');

/**
 * Writes a record. The file replaces the old one in one step, so a stop during the write loses nothing.
 * @param {string} file
 * @param {object} record
 */
export function saveRecord(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next`;
  const handle = fs.openSync(next, 'w', 0o600);
  fs.writeFileSync(handle, `${JSON.stringify(record, null, 2)}\n`);
  fs.fsyncSync(handle);
  fs.closeSync(handle);
  fs.renameSync(next, file);
}

/** @param {string} file */
export const readRecord = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** @param {string} kind The name of the check. */
export const newRecordFile = kind =>
  path.join(recordsDir, `${kind}-${new Date().toISOString().replaceAll(':', '-').slice(0, 19)}.json`);

/**
 * Gives the newest record that agrees with the condition, or null.
 * @param {(record: object) => boolean} accepts
 */
export function newestRecord(accepts) {
  if (!fs.existsSync(recordsDir)) return null;
  const files = fs
    .readdirSync(recordsDir)
    .filter(name => name.endsWith('.json'))
    .map(name => path.join(recordsDir, name))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const file of files) {
    const record = readRecord(file);
    if (accepts(record)) return { file, record };
  }
  return null;
}

/**
 * Gives a record whose user took the private note back, for the checks that need no money. The note is spent, and the
 * burn note does not exist, so the only correct result of a release is `note_spent`.
 * @param {string | undefined} file Without a file: the newest record that agrees with the artifact.
 */
export function findSpentRecord(file) {
  if (file) return readRecord(file);
  const { passthroughId } = loadArtifact();
  const found = newestRecord(record => record.passthroughId === passthroughId && Boolean(record.takenBackAt));
  if (!found) throw new Error('There is no record with a note that was taken back. Run e2e-cancel.mjs first.');
  return found.record;
}
