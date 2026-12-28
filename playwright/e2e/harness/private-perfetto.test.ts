/** @jest-environment node */
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrivatePerfetto } from './private-perfetto.mjs';

jest.mock('node:child_process', () => ({
  spawn: jest.fn(),
  execFile: jest.fn()
}));

const mockExecFile = jest.mocked(execFile);

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    stderr: EventEmitter;
    stdio: [null, null, EventEmitter, EventEmitter];
    kill: jest.Mock;
  };
  child.pid = 12345;
  child.exitCode = null;
  child.signalCode = null;
  child.stderr = new EventEmitter();
  child.stdio = [null, null, new EventEmitter(), new EventEmitter()];
  child.kill = jest.fn(() => {
    child.exitCode = 0;
    queueMicrotask(() => child.emit('close', 0, null));
    return true;
  });
  return child;
}

describe('PrivatePerfetto', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
  });

  it('rejects missing or relative binary paths', async () => {
    await expect(PrivatePerfetto.prepare('/tmp/x.pftrace', undefined)).rejects.toThrow(/STRESS_PERFETTO_BIN/);
    await expect(PrivatePerfetto.prepare('/tmp/x.pftrace', 'tracebox')).rejects.toThrow(/STRESS_PERFETTO_BIN/);
  });

  it('stops polling immediately when traced emits spawn error with null exitCode and signalCode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wallet-perfetto-test-'));
    try {
      const child = makeFakeChild();
      const perfetto = new PrivatePerfetto(root, join(root, 'browser.pftrace'), process.execPath);
      Reflect.set(perfetto, 'daemon', {
        child,
        exited: new Promise(resolve => {
          child.once('error', error => resolve({ error }));
          child.once('close', (code, signal) => resolve({ code, signal }));
        }),
        explain: (result: { error?: Error }) => result.error?.message ?? 'failed'
      });
      const waitPromise = perfetto.waitForSocket();
      setTimeout(() => child.emit('error', new Error('EAGAIN spawn failed')), 5);
      await expect(waitPromise).rejects.toThrow('EAGAIN spawn failed');
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps browser.pftrace.pending intact when save() fails on non-zero exit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wallet-perfetto-save-'));
    try {
      const file = join(root, 'browser.pftrace');
      const perfetto = new PrivatePerfetto(root, file, process.execPath);
      await writeFile(perfetto.pendingFile, 'partial-bytes', { mode: 0o600 });
      const daemonChild = makeFakeChild();
      const consumerChild = makeFakeChild();
      consumerChild.kill = jest.fn(() => {
        consumerChild.exitCode = 1;
        queueMicrotask(() => consumerChild.emit('close', 1, null));
        return true;
      });
      Reflect.set(perfetto, 'daemon', {
        child: daemonChild,
        exited: new Promise(resolve => daemonChild.once('close', (code, signal) => resolve({ code, signal }))),
        explain: () => 'daemon failed'
      });
      Reflect.set(perfetto, 'consumer', {
        child: consumerChild,
        exited: new Promise(resolve => consumerChild.once('close', (code, signal) => resolve({ code, signal }))),
        explain: () => 'consumer exit 1'
      });

      await expect(perfetto.save()).rejects.toThrow('consumer exit 1');
      expect(existsSync(file)).toBe(false);
      await expect(readFile(perfetto.pendingFile, 'utf8')).resolves.toBe('partial-bytes');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('terminates consumer and daemon and removes temp directory on close()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wallet-perfetto-close-'));
    const perfetto = new PrivatePerfetto(root, join(root, 'browser.pftrace'), process.execPath);
    const daemonChild = makeFakeChild();
    const consumerChild = makeFakeChild();
    Reflect.set(perfetto, 'daemon', {
      child: daemonChild,
      exited: new Promise(resolve => daemonChild.once('close', (code, signal) => resolve({ code, signal }))),
      explain: () => 'daemon failed'
    });
    Reflect.set(perfetto, 'consumer', {
      child: consumerChild,
      exited: new Promise(resolve => consumerChild.once('close', (code, signal) => resolve({ code, signal }))),
      explain: () => 'consumer failed'
    });

    await perfetto.close();
    expect(consumerChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(daemonChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(existsSync(root)).toBe(false);
  });

  it('rejects unsupported tracebox versions', async () => {
    mockExecFile.mockImplementation(((
      _bin: string,
      _args: string[],
      _opts: unknown,
      cb: (e: null, res: { stdout: string }) => void
    ) => {
      cb(null, { stdout: 'Perfetto v0.0-wrong\n' });
    }) as never);
    await expect(PrivatePerfetto.prepare('/tmp/x.pftrace', process.execPath)).rejects.toThrow(/v59\.1/);
  });
});
