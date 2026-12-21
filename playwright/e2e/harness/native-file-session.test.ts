/** @jest-environment node */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NATIVE_CAPTURE_BUFFER_SIZE_KB, NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS } from './native-file-capture.mjs';
import { NativeFileCaptureSession } from './native-file-session.mjs';
import type { WalletLabel } from './types';

function encodeVarint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    out.push(byte);
  } while (remaining > 0n);
  return Buffer.from(out);
}

function encodeFieldVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 0n), encodeVarint(value)]);
}

function encodeFieldBytes(field: number, payload: Buffer | string): Buffer {
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 2n), encodeVarint(bytes.length), bytes]);
}

function encodeValidTrace(wallet: WalletLabel): Buffer {
  const buffer = Buffer.concat([
    encodeFieldVarint(1, NATIVE_CAPTURE_BUFFER_SIZE_KB),
    encodeFieldVarint(4, 1),
    encodeFieldVarint(8, 1)
  ]);
  const config = Buffer.concat([
    encodeFieldBytes(1, buffer),
    encodeFieldVarint(8, 1),
    encodeFieldVarint(9, NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS)
  ]);
  const event = (name: string, seq: number) =>
    encodeFieldBytes(1, Buffer.concat([encodeFieldVarint(10, seq), encodeFieldBytes(11, encodeFieldBytes(23, name))]));
  const stats = encodeFieldBytes(1, encodeFieldBytes(35, encodeFieldBytes(1, Buffer.alloc(0))));
  return Buffer.concat([
    encodeFieldBytes(1, encodeFieldBytes(33, config)),
    event(`wallet.capture.run.${wallet}.page.start`, 1),
    event(`wallet.capture.run.${wallet}.worker.start`, 2),
    event('Transaction::CommitPhaseTwo.TransactionCompleteCallbacks', 2),
    event(`wallet.capture.run.${wallet}.page.end`, 1),
    event(`wallet.capture.run.${wallet}.worker.end`, 2),
    stats
  ]);
}

it('accepts all WalletLabel values in NativeFileCaptureSession.prepare signature', () => {
  const check: (dir: string, wallet: WalletLabel) => Promise<NativeFileCaptureSession> =
    NativeFileCaptureSession.prepare;
  expect(typeof check).toBe('function');
});

it('keeps the recorded trace when the browser cannot mark the end of capture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    await mkdir(join(root, 'browser-0001'));
    const save = jest.fn(() => writeFile(file, 'partial trace'));
    const close = jest.fn();
    const capture: NativeFileCaptureSession = Object.assign(Object.create(NativeFileCaptureSession.prototype), {
      root,
      wallet: 'A',
      verified: true,
      endedAt: 0,
      plan: { file },
      perfetto: { save, close, pendingFile: `${file}.pending` }
    });

    await expect(capture.finish(false)).resolves.toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    await expect(readFile(file, 'utf8')).resolves.toBe('partial trace');
    expect(JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'))).toMatchObject({
      complete: false,
      partial: true,
      problem: 'Browser or workload closed with incomplete coverage'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reports partial: true with pendingFile when save fails after streaming bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    const pendingFile = `${file}.pending`;
    await mkdir(join(root, 'browser-0001'));
    await writeFile(pendingFile, 'streamed-partial-bytes', { mode: 0o600 });
    const save = jest.fn(async () => {
      throw new Error('consumer exit 1');
    });
    const close = jest.fn();
    const capture: NativeFileCaptureSession = Object.assign(Object.create(NativeFileCaptureSession.prototype), {
      root,
      wallet: 'A',
      verified: true,
      endedAt: 1,
      plan: { file },
      perfetto: { save, close, pendingFile }
    });

    await expect(capture.finish(true)).resolves.toBe(false);
    const summary = JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'));
    expect(summary).toMatchObject({
      complete: false,
      partial: true,
      partialFile: 'browser-0001/browser.pftrace.pending',
      pendingBytes: 22,
      problem: 'consumer exit 1'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('still writes summary.json and preserves earlier problem when perfetto.close rejects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    await mkdir(join(root, 'browser-0001'));
    const save = jest.fn(async () => {
      throw new Error('save failed');
    });
    const close = jest.fn(async () => {
      throw new Error('Perfetto did not exit');
    });
    const capture: NativeFileCaptureSession = Object.assign(Object.create(NativeFileCaptureSession.prototype), {
      root,
      wallet: 'A',
      verified: true,
      endedAt: 1,
      plan: { file },
      perfetto: { save, close, pendingFile: `${file}.pending` }
    });

    await expect(capture.finish(true)).resolves.toBe(false);
    const summary = JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'));
    expect(summary).toMatchObject({
      complete: false,
      problem: 'save failed',
      closeError: 'Perfetto did not exit'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('records closeError as problem when save succeeds but close rejects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-close-only-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    await mkdir(join(root, 'browser-0001'));
    const capture = new NativeFileCaptureSession(
      root,
      'A',
      { directory: join(root, 'browser-0001'), file },
      {
        pendingFile: `${file}.pending`,
        start: jest.fn(async () => {}),
        assertRunning: jest.fn(),
        save: jest.fn(async () => {
          await writeFile(file, encodeValidTrace('A'), { mode: 0o600 });
          await chmod(file, 0o600);
        }),
        close: jest.fn(async () => {
          throw new Error('Perfetto did not exit');
        }),
        env: {}
      }
    );
    Reflect.set(capture, 'verified', true);
    await capture.end({ evaluate: jest.fn(async () => {}) } as never, { evaluate: jest.fn(async () => {}) } as never);
    await expect(capture.finish(true)).resolves.toBe(false);
    expect(JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'))).toMatchObject({
      complete: false,
      problem: 'Perfetto did not exit',
      closeError: 'Perfetto did not exit'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses the built-in IndexedDB probe when start is called with 2 arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    const pendingFile = `${file}.pending`;
    await mkdir(join(root, 'browser-0001'));
    await writeFile(pendingFile, 'wallet.capture.run.A.page.start wallet.capture.run.A.worker.start', { mode: 0o600 });
    const capture = new NativeFileCaptureSession(
      root,
      'A',
      { directory: join(root, 'browser-0001'), file },
      {
        pendingFile,
        start: jest.fn(async () => {}),
        assertRunning: jest.fn(),
        save: jest.fn(async () => {}),
        close: jest.fn(async () => {}),
        env: {}
      }
    );

    const originalIndexedDbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    const originalPerformanceDesc = Object.getOwnPropertyDescriptor(globalThis, 'performance');
    const closeDb = jest.fn();
    const createObjectStore = jest.fn();
    const count = jest.fn();
    const objectStore = jest.fn(() => ({ count }));
    const transaction = jest.fn(() => {
      const tx: Record<string, unknown> = { objectStore };
      queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
      return tx;
    });
    const deleteDatabase = jest.fn(() => {
      const req: Record<string, unknown> = {};
      queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
      return req;
    });
    const mark = jest.fn();
    const clearMarks = jest.fn();
    Reflect.set(globalThis, 'indexedDB', {
      open: () => {
        const req: Record<string, unknown> = {
          result: {
            createObjectStore,
            transaction,
            close: closeDb
          }
        };
        queueMicrotask(() => {
          (req.onupgradeneeded as (() => void) | undefined)?.();
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
      deleteDatabase
    });
    Reflect.set(globalThis, 'performance', { mark, clearMarks });
    try {
      await capture.start(
        { evaluate: (fn: (arg?: unknown) => Promise<unknown>, arg?: unknown) => fn(arg) } as never,
        { evaluate: (fn: (arg?: unknown) => Promise<unknown>, arg?: unknown) => fn(arg) } as never
      );
      expect(createObjectStore).toHaveBeenCalledTimes(2);
      expect(createObjectStore).toHaveBeenCalledWith('probe');
      expect(transaction).toHaveBeenCalledTimes(2);
      expect(transaction).toHaveBeenCalledWith('probe', 'readonly');
      expect(objectStore).toHaveBeenCalledTimes(2);
      expect(objectStore).toHaveBeenCalledWith('probe');
      expect(count).toHaveBeenCalledTimes(2);
      expect(closeDb).toHaveBeenCalledTimes(2);
      expect(mark).toHaveBeenCalledWith('wallet.capture.run.A.page.start');
      expect(mark).toHaveBeenCalledWith('wallet.capture.run.A.worker.start');
      expect(clearMarks).toHaveBeenCalledWith('wallet.capture.run.A.page.start');
      expect(clearMarks).toHaveBeenCalledWith('wallet.capture.run.A.worker.start');
      expect(deleteDatabase).toHaveBeenCalledWith('playwright-native-trace-probe');
    } finally {
      if (originalIndexedDbDesc) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDbDesc);
      else Reflect.deleteProperty(globalThis, 'indexedDB');
      if (originalPerformanceDesc) Object.defineProperty(globalThis, 'performance', originalPerformanceDesc);
      else Reflect.deleteProperty(globalThis, 'performance');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects start() when indexedDB.open reports onblocked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-blocked-'));
  const originalIndexedDbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const originalPerformanceDesc = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    await mkdir(join(root, 'browser-0001'));
    const capture = new NativeFileCaptureSession(
      root,
      'A',
      { directory: join(root, 'browser-0001'), file },
      {
        pendingFile: `${file}.pending`,
        start: jest.fn(async () => {}),
        assertRunning: jest.fn(),
        save: jest.fn(async () => {}),
        close: jest.fn(async () => {}),
        env: {}
      }
    );
    Reflect.set(globalThis, 'indexedDB', {
      open: () => {
        const req: Record<string, unknown> = {};
        queueMicrotask(() => (req.onblocked as (() => void) | undefined)?.());
        return req;
      }
    });
    Reflect.set(globalThis, 'performance', { mark: jest.fn(), clearMarks: jest.fn() });
    await expect(
      capture.start(
        { evaluate: (fn: (arg?: unknown) => Promise<unknown>, arg?: unknown) => fn(arg) } as never,
        { evaluate: (fn: (arg?: unknown) => Promise<unknown>, arg?: unknown) => fn(arg) } as never
      )
    ).rejects.toThrow(/blocked/i);
  } finally {
    if (originalIndexedDbDesc) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDbDesc);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
    if (originalPerformanceDesc) Object.defineProperty(globalThis, 'performance', originalPerformanceDesc);
    else Reflect.deleteProperty(globalThis, 'performance');
    await rm(root, { recursive: true, force: true });
  }
});

it('preserves interruptReason as problem and records saveError when interrupted save fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-interrupt-save-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    await mkdir(join(root, 'browser-0001'));
    const capture = new NativeFileCaptureSession(
      root,
      'A',
      { directory: join(root, 'browser-0001'), file },
      {
        pendingFile: `${file}.pending`,
        start: jest.fn(async () => {}),
        assertRunning: jest.fn(),
        save: jest.fn(async () => {
          throw new Error('Perfetto stopped during the workload');
        }),
        close: jest.fn(async () => {}),
        env: {}
      }
    );
    Reflect.set(capture, 'verified', true);
    capture.interrupt('relaunch reason');
    await expect(capture.finish(false)).resolves.toBe(false);
    expect(JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'))).toMatchObject({
      complete: false,
      problem: 'relaunch reason',
      saveError: 'Perfetto stopped during the workload'
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reports distinct reasons for unverified start, interrupt, explicit closeReason, and end failure', async () => {
  const cases: Array<{
    setup: (capture: NativeFileCaptureSession) => void;
    contextClosed: boolean;
    closeReason?: string;
    expectedProblem: string;
  }> = [
    { setup: () => {}, contextClosed: false, expectedProblem: 'Capture startup was never verified' },
    {
      setup: capture => {
        Reflect.set(capture, 'verified', true);
        capture.interrupt('custom relaunch reason');
      },
      contextClosed: true,
      expectedProblem: 'custom relaunch reason'
    },
    {
      setup: capture => {
        Reflect.set(capture, 'verified', true);
      },
      contextClosed: false,
      closeReason: 'Wallet page closed before capture teardown',
      expectedProblem: 'Wallet page closed before capture teardown'
    }
  ];
  for (const testCase of cases) {
    const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-'));
    try {
      const file = join(root, 'browser-0001', 'browser.pftrace');
      await mkdir(join(root, 'browser-0001'));
      const capture = new NativeFileCaptureSession(
        root,
        'C',
        { directory: join(root, 'browser-0001'), file },
        {
          pendingFile: `${file}.pending`,
          start: jest.fn(async () => {}),
          assertRunning: jest.fn(),
          save: jest.fn(async () => {}),
          close: jest.fn(async () => {}),
          env: {}
        }
      );
      testCase.setup(capture);
      await expect(capture.finish(testCase.contextClosed, testCase.closeReason)).resolves.toBe(false);
      const summary = JSON.parse(await readFile(join(root, 'summary.json'), 'utf8'));
      expect(summary.problem).toBe(testCase.expectedProblem);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

it('records endMarkerError when end() fails and passes finish(true) on a valid trace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wallet-native-trace-'));
  try {
    const file = join(root, 'browser-0001', 'browser.pftrace');
    await mkdir(join(root, 'browser-0001'));
    const capture = new NativeFileCaptureSession(
      root,
      'A',
      { directory: join(root, 'browser-0001'), file },
      {
        pendingFile: `${file}.pending`,
        start: jest.fn(async () => {}),
        assertRunning: jest.fn(),
        save: jest.fn(async () => {
          await writeFile(file, encodeValidTrace('A'), { mode: 0o600 });
          await chmod(file, 0o600);
        }),
        close: jest.fn(async () => {}),
        env: {}
      }
    );
    Reflect.set(capture, 'verified', true);
    await capture.end(
      { evaluate: jest.fn(async () => Promise.reject(new Error('page crashed'))) } as never,
      { evaluate: jest.fn(async () => {}) } as never
    );
    await expect(capture.finish(true)).resolves.toBe(false);
    expect(JSON.parse(await readFile(join(root, 'summary.json'), 'utf8')).problem).toBe('page crashed');

    const rootOk = await mkdtemp(join(tmpdir(), 'wallet-native-trace-ok-'));
    try {
      const okFile = join(rootOk, 'browser-0001', 'browser.pftrace');
      await mkdir(join(rootOk, 'browser-0001'));
      const okCapture = new NativeFileCaptureSession(
        rootOk,
        'C',
        { directory: join(rootOk, 'browser-0001'), file: okFile },
        {
          pendingFile: `${okFile}.pending`,
          start: jest.fn(async () => {}),
          assertRunning: jest.fn(),
          save: jest.fn(async () => {
            await writeFile(okFile, encodeValidTrace('C'), { mode: 0o600 });
            await chmod(okFile, 0o600);
          }),
          close: jest.fn(async () => {}),
          env: {}
        }
      );
      Reflect.set(okCapture, 'verified', true);
      await okCapture.end(
        { evaluate: jest.fn(async () => {}) } as never,
        { evaluate: jest.fn(async () => {}) } as never
      );
      await expect(okCapture.finish(true)).resolves.toBe(true);
      expect(JSON.parse(await readFile(join(rootOk, 'summary.json'), 'utf8'))).toMatchObject({
        complete: true,
        wallet: 'C',
        partial: false,
        saved: 1,
        failures: 0
      });
    } finally {
      await rm(rootOk, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
