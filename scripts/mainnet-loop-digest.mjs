import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, openSync, rmSync, writeFileSync } from 'node:fs';

/**
 * @param {string} path
 * @param {string} digest
 */
export function publishMainnetLoopDigest(path, digest) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(descriptor, digest);
    } finally {
      closeSync(descriptor);
    }
    // Linking publishes the complete bytes and fails if the one-shot marker already exists.
    linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
