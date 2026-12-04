/** @jest-environment node */
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { awaitMainnetLoopAuthorization } from '../playwright/e2e/helpers/mainnet-loop-authorization';
import { releaseMainnetLoopUpload } from './mainnet-loop-upload.mjs';

const fs = jest.requireActual<typeof import('node:fs')>('node:fs');
const writeFile = fs.writeFileSync;
const linkFile = fs.linkSync;
let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(join(tmpdir(), 'mainnet-loop-digest-publication-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const checkpoint = join(directory, 'roundtrip.json');
  const snapshot = join(directory, 'snapshot.json');
  const downloaded = join(directory, 'downloaded.json');
  const gate = join(directory, 'release');
  const authorized = '{"phase":"forward-authorized"}\n';
  const digest = `${createHash('sha256').update(authorized).digest('hex')}\n`;
  for (const path of [checkpoint, snapshot, downloaded]) writeFile(path, authorized);
  const headSha = 'a'.repeat(40);
  const artifactName = 'test-authorization';
  return {
    checkpoint,
    gate,
    digest,
    upload: {
      checkpoint,
      snapshot,
      downloaded,
      gate,
      headSha,
      artifactName,
      artifactId: 1,
      runId: 2,
      artifact: {
        id: 1,
        name: artifactName,
        expired: false,
        size_in_bytes: 200,
        workflow_run: { id: 2, head_sha: headSha }
      }
    }
  };
}

function visibleDigests(destination: string, publish: () => void): string[] {
  const observed: string[] = [];
  const readVisible = () => observed.push(fs.readFileSync(destination, 'utf8'));
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((path, bytes, options) => {
    if (path !== destination) return writeFile(path, bytes, options);
    // Force a waiting reader to run after the destination is opened and before the write starts.
    const descriptor = fs.openSync(path, 'wx', 0o600);
    try {
      readVisible();
      writeFile(descriptor, bytes, options);
    } finally {
      fs.closeSync(descriptor);
    }
  });
  const link = jest.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
    linkFile(source, target);
    if (target === destination) readVisible();
  });
  try {
    publish();
    readVisible();
    return observed;
  } finally {
    write.mockRestore();
    link.mockRestore();
  }
}

it('only makes the complete readiness digest visible to the upload step', async () => {
  const { checkpoint, gate, digest } = fixture();
  const controller = new AbortController();
  let waiting: Promise<void> | undefined;
  const observed = visibleDigests(`${gate}.ready`, () => {
    waiting = awaitMainnetLoopAuthorization(checkpoint, gate, controller.signal);
  });
  controller.abort();
  await expect(waiting).rejects.toThrow('Mainnet authorization wait aborted');
  expect([...new Set(observed)]).toEqual([digest]);
  expect(fs.statSync(`${gate}.ready`).mode & 0o077).toBe(0);
});

it('only makes the complete release digest visible to the waiting wallet', () => {
  const { gate, digest, upload } = fixture();
  writeFile(`${gate}.ready`, digest);

  const observed = visibleDigests(gate, () => releaseMainnetLoopUpload(upload));

  expect([...new Set(observed)]).toEqual([digest]);
  expect(fs.statSync(gate).mode & 0o077).toBe(0);
});

it('keeps an existing release immutable even when the new upload is valid', () => {
  const { gate, digest, upload } = fixture();
  const existing = `${'0'.repeat(64)}\n`;
  writeFile(`${gate}.ready`, digest);
  writeFile(gate, existing);
  const files = fs.readdirSync(directory).sort();

  expect(() => releaseMainnetLoopUpload(upload)).toThrow();
  expect(fs.readFileSync(gate, 'utf8')).toBe(existing);
  expect(fs.readdirSync(directory).sort()).toEqual(files);
});

it('refuses to release when an existing readiness digest is malformed', () => {
  const { gate, upload } = fixture();
  writeFile(`${gate}.ready`, 'incomplete digest');

  expect(() => releaseMainnetLoopUpload(upload)).toThrow('Invalid mainnet readiness digest');
  expect(fs.existsSync(gate)).toBe(false);
});
