import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { auditNativeFileCapture } from './native-file-capture.mjs';
import { PrivatePerfetto } from './private-perfetto.mjs';

const END_MARKER_TIMEOUT_MS = 5_000;
const RELATIVE_TRACE_FILE = 'browser-0001/browser.pftrace';
const RELATIVE_PENDING_FILE = 'browser-0001/browser.pftrace.pending';

async function withDeadline(task, deadlineMs, message) {
  const remaining = Math.max(1, deadlineMs - Date.now());
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), remaining);
        timer.unref();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function recordBoundary({ marker, requireProbe }) {
  const record = async () => {
    if (requireProbe) {
      const database = await new Promise((resolveDb, rejectDb) => {
        const open = indexedDB.open('playwright-native-trace-probe', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('probe');
        open.onsuccess = () => resolveDb(open.result);
        open.onerror = () => rejectDb(open.error);
        open.onblocked = () => rejectDb(new Error('Opening native trace probe database was blocked'));
      });
      try {
        await new Promise((resolveTx, rejectTx) => {
          const transaction = database.transaction('probe', 'readonly');
          transaction.objectStore('probe').count();
          transaction.oncomplete = resolveTx;
          transaction.onabort = () => rejectTx(transaction.error);
        });
      } finally {
        database.close();
      }
    }
    performance.mark(marker);
    performance.clearMarks(marker);
  };
  return record();
}

// At startup Chromium is still filling a private temporary file. The final
// packet audit runs after the browser closes and the file is renamed.
async function fileContainsMarkers(file, markers) {
  const labels = markers.map(marker => Buffer.from(marker));
  const pending = new Set(labels);
  const suffixSize = Math.max(...labels.map(label => label.length)) - 1;
  let suffix = Buffer.alloc(0);
  const initialBytes = (await stat(file)).size;
  if (!initialBytes) return false;
  for await (const chunk of createReadStream(file, { end: initialBytes - 1 })) {
    const bytes = suffix.length ? Buffer.concat([suffix, chunk]) : chunk;
    for (const label of pending) {
      if (bytes.includes(label)) pending.delete(label);
    }
    if (pending.size === 0) return true;
    suffix = bytes.subarray(Math.max(0, bytes.length - suffixSize));
  }
  return false;
}

async function fileSizeIfPositive(file) {
  if (!file) return 0;
  try {
    const info = await stat(file);
    return info.isFile() && info.size > 0 ? info.size : 0;
  } catch {
    return 0;
  }
}

export class NativeFileCaptureSession {
  static async prepare(dir, wallet) {
    if (process.platform !== 'linux') throw new Error('Direct native file capture requires Linux Chromium');
    const root = resolve(dir);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const traceDirectory = resolve(join(root, 'browser-0001'));
    await mkdir(traceDirectory, { mode: 0o700 });
    const plan = { directory: traceDirectory, file: resolve(traceDirectory, 'browser.pftrace') };
    const perfetto = await PrivatePerfetto.prepare(plan.file, process.env.STRESS_PERFETTO_BIN);
    return new NativeFileCaptureSession(root, wallet, plan, perfetto);
  }

  constructor(root, wallet, plan, perfetto) {
    this.root = root;
    this.wallet = wallet;
    this.plan = plan;
    this.perfetto = perfetto;
    this.args = ['--enable-features=EnablePerfettoSystemTracing'];
    this.env = perfetto.env;
    this.interrupted = false;
    this.interruptReason = undefined;
    this.verified = false;
    this.started = false;
    this.startedAt = 0;
    this.endedAt = 0;
  }

  markers(boundary) {
    return ['page', 'worker'].map(realm => `wallet.capture.run.${this.wallet}.${realm}.${boundary}`);
  }

  async log(event, fields = {}) {
    await appendFile(
      join(this.root, 'manifest.ndjson'),
      JSON.stringify({ event, timestamp: new Date().toISOString(), segment: 1, ...fields }) + '\n',
      { mode: 0o600 }
    );
  }

  async start(page, worker) {
    const [pageMark, workerMark] = this.markers('start');
    await this.perfetto.start();
    this.started = true;
    await sleep(1_500);
    const limit = Date.now() + 20_000;
    do {
      this.perfetto.assertRunning();
      await withDeadline(
        Promise.all([
          page.evaluate(recordBoundary, { marker: pageMark, requireProbe: true }),
          worker.evaluate(recordBoundary, { marker: workerMark, requireProbe: true })
        ]),
        limit,
        `Wallet ${this.wallet} continuous capture startup markers timed out`
      );
      await sleep(1_000);
      if (await fileContainsMarkers(this.perfetto.pendingFile, [pageMark, workerMark])) {
        await withDeadline(
          page.evaluate(
            () =>
              new Promise((resolveDelete, rejectDelete) => {
                const remove = indexedDB.deleteDatabase('playwright-native-trace-probe');
                remove.onsuccess = resolveDelete;
                remove.onerror = () => rejectDelete(remove.error);
                remove.onblocked = () => rejectDelete(new Error('Deleting native trace probe database was blocked'));
              })
          ),
          limit,
          `Wallet ${this.wallet} native trace probe cleanup timed out`
        );
        this.startedAt = Date.now();
        this.verified = true;
        await this.log('verified', { startedAt: this.startedAt });
        return;
      }
      await sleep(500);
    } while (Date.now() < limit);
    throw new Error(`Wallet ${this.wallet} continuous capture startup markers are missing from the live file`);
  }

  interrupt(reason = 'Browser relaunch interrupted continuous capture') {
    this.interrupted = true;
    this.interruptReason ??= reason;
  }

  async end(page, worker) {
    if (!this.verified || this.interrupted || this.endedAt) return;
    const [pageMark, workerMark] = this.markers('end');
    let timer;
    try {
      await Promise.race([
        Promise.all([
          page.evaluate(recordBoundary, { marker: pageMark, requireProbe: false }),
          worker.evaluate(recordBoundary, { marker: workerMark, requireProbe: false })
        ]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Wallet capture end markers timed out')), END_MARKER_TIMEOUT_MS);
        })
      ]);
      this.endedAt = Date.now();
    } catch (error) {
      this.endMarkerError = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async finish(contextClosed, closeReason) {
    let stats;
    let problem;
    let saveError;
    let closeError;
    const required = [...this.markers('start'), ...this.markers('end')];
    try {
      // Save what Perfetto already recorded even if the browser could not mark the end.
      if (this.verified) {
        try {
          await this.perfetto.save();
        } catch (error) {
          if (this.interrupted) {
            saveError = error instanceof Error ? error.message : String(error);
          } else {
            throw error;
          }
        }
      }
      if (!this.verified) {
        throw new Error('Capture startup was never verified');
      }
      if (this.interrupted) {
        throw new Error(this.interruptReason ?? 'Browser relaunch interrupted continuous capture');
      }
      if (!contextClosed) {
        throw new Error(closeReason ?? 'Browser or workload closed with incomplete coverage');
      }
      if (!this.endedAt) {
        throw new Error(this.endMarkerError ?? 'Workload end markers were not recorded');
      }
      stats = await auditNativeFileCapture(this.plan.file, `wallet.capture.run.${this.wallet}.`);
      if (!stats.streamingV2) throw new Error('Perfetto trace lacks the effective streaming buffer configuration');
      if (stats.flaggedLossPackets || stats.reportedBufferLoss) throw new Error('Perfetto reported lost trace packets');
      if (!required.every(mark => stats.markers.includes(mark))) throw new Error('Workload trace markers are missing');
      if (!stats.nativeEvents.includes('Transaction::CommitPhaseTwo.TransactionCompleteCallbacks')) {
        throw new Error('Required native IndexedDB events are missing');
      }
      await this.log('saved', {
        file: RELATIVE_TRACE_FILE,
        bytes: stats.bytes,
        startedAt: this.startedAt,
        endedAt: this.endedAt
      }).catch(() => {});
    } catch (error) {
      problem = error instanceof Error ? error.message : 'Native trace audit failed';
      await this.log('capture-failed', { phase: 'finalization', reason: problem }).catch(() => {});
    } finally {
      try {
        await this.perfetto.close();
      } catch (error) {
        closeError = error instanceof Error ? error.message : String(error);
        problem ??= closeError;
        await this.log('capture-failed', { phase: 'close', reason: closeError }).catch(() => {});
      }
    }
    const complete = problem === undefined;
    const hasFinalFile = existsSync(this.plan.file);
    const pendingBytes = hasFinalFile ? 0 : await fileSizeIfPositive(this.perfetto?.pendingFile);
    const hasPendingBytes = pendingBytes > 0;
    const summary = {
      format: 'perfetto-file',
      wallet: this.wallet,
      file: RELATIVE_TRACE_FILE,
      complete,
      verified: this.verified,
      finished: true,
      started: Number(Boolean(this.started || this.verified)),
      saved: Number(complete),
      failures: Number(!complete),
      partial: !complete && (hasFinalFile || hasPendingBytes),
      ...(hasPendingBytes ? { partialFile: RELATIVE_PENDING_FILE, pendingBytes } : {}),
      problem,
      ...(saveError ? { saveError } : {}),
      ...(closeError ? { closeError } : {}),
      stats
    };
    await writeFile(join(this.root, 'summary.json'), JSON.stringify(summary) + '\n', { mode: 0o600 });
    return complete;
  }
}
