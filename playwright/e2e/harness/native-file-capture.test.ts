/** @jest-environment node */
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NATIVE_CAPTURE_BUFFER_SIZE_KB,
  NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS,
  auditNativeFileCapture
} from './native-file-capture.mjs';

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

function encodeFieldVarint(field: number | bigint, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 0n), encodeVarint(value)]);
}

function encodeFieldBytes(field: number | bigint, payload: Buffer | string): Buffer {
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([encodeVarint((BigInt(field) << 3n) | 2n), encodeVarint(bytes.length), bytes]);
}

function encodePacket(body: Buffer): Buffer {
  return encodeFieldBytes(1, body);
}

function encodeStreamingConfig(options?: {
  bufferSizeKb?: number;
  fillPolicy?: number;
  experimentalMode?: number;
  writeIntoFile?: number;
  writePeriodMs?: number;
  extraBuffer?: Buffer;
}): Buffer {
  const buffer = Buffer.concat([
    encodeFieldVarint(1, options?.bufferSizeKb ?? NATIVE_CAPTURE_BUFFER_SIZE_KB),
    encodeFieldVarint(4, options?.fillPolicy ?? 1),
    encodeFieldVarint(8, options?.experimentalMode ?? 1)
  ]);
  const config = Buffer.concat([
    encodeFieldBytes(1, buffer),
    ...(options?.extraBuffer ? [encodeFieldBytes(1, options.extraBuffer)] : []),
    encodeFieldVarint(8, options?.writeIntoFile ?? 1),
    encodeFieldVarint(9, options?.writePeriodMs ?? NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS)
  ]);
  return encodePacket(encodeFieldBytes(33, config));
}

function encodeStats(bufferLoss: number, discardedChunks: number, flushFailures = 0): Buffer {
  const bufferStats = Buffer.concat([
    ...(bufferLoss ? [encodeFieldVarint(3, bufferLoss)] : []),
    ...(discardedChunks ? [encodeFieldVarint(18, discardedChunks)] : [])
  ]);
  const stats = Buffer.concat([
    encodeFieldBytes(1, bufferStats),
    ...(flushFailures ? [encodeFieldVarint(15, flushFailures)] : [])
  ]);
  return encodePacket(encodeFieldBytes(35, stats));
}

function encodeTrackEventPacket(name: string, sequence: number, previousDropped = 0, firstOnSequence = false): Buffer {
  const trackEvent = encodeFieldBytes(23, name);
  return encodePacket(
    Buffer.concat([
      encodeFieldVarint(10, sequence),
      encodeFieldBytes(11, trackEvent),
      ...(previousDropped ? [encodeFieldVarint(42, previousDropped)] : []),
      ...(firstOnSequence ? [encodeFieldVarint(87, 1)] : [])
    ])
  );
}

function encodeValidTrace(extra: Buffer[] = []): Buffer {
  return Buffer.concat([
    encodeStreamingConfig(),
    encodeTrackEventPacket('wallet.capture.run.A.page.start', 1, 1, true),
    encodeTrackEventPacket('wallet.capture.run.A.worker.start', 2),
    encodeTrackEventPacket('Transaction::CommitPhaseTwo.TransactionCompleteCallbacks', 2),
    encodeTrackEventPacket('wallet.capture.run.A.page.end', 1),
    encodeTrackEventPacket('wallet.capture.run.A.worker.end', 2),
    encodeStats(0, 3),
    ...extra
  ]);
}

async function withTempTrace(bytes: Buffer, fn: (file: string) => Promise<void>, mode = 0o600): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'wallet-trace-audit-'));
  const file = join(root, 'browser.pftrace');
  try {
    await writeFile(file, bytes, { mode });
    await chmod(file, mode);
    await fn(file);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('auditNativeFileCapture', () => {
  it('accepts a valid streaming v2 trace and separates counter 18 late duplicates', async () => {
    await withTempTrace(encodeValidTrace(), async file => {
      const stats = await auditNativeFileCapture(file, 'wallet.capture.run.A.');
      expect(stats.streamingV2).toBe(true);
      expect(stats.firstPacketFlags).toBe(1);
      expect(stats.flaggedLossPackets).toBe(0);
      expect(stats.lateDuplicateChunks).toBe(3);
      expect(stats.reportedBufferLoss).toBe(0);
      expect(stats.markers).toEqual([
        'wallet.capture.run.A.page.end',
        'wallet.capture.run.A.page.start',
        'wallet.capture.run.A.worker.end',
        'wallet.capture.run.A.worker.start'
      ]);
      expect(stats.nativeEvents).toContain('Transaction::CommitPhaseTwo.TransactionCompleteCallbacks');
    });
  });

  it('rejects non-private files and symlinks', async () => {
    await withTempTrace(
      encodeValidTrace(),
      async file => {
        await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/private/i);
      },
      0o644
    );
    const root = await mkdtemp(join(tmpdir(), 'wallet-trace-symlink-'));
    try {
      const target = join(root, 'target.pftrace');
      const link = join(root, 'link.pftrace');
      await writeFile(target, encodeValidTrace(), { mode: 0o600 });
      await chmod(target, 0o600);
      await symlink(target, link);
      await expect(auditNativeFileCapture(link, 'wallet.capture.run.A.')).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('flags repeated previousPacketDropped on explicit sequence 0 and repeated firstOnSequence', async () => {
    const trace = encodeValidTrace([
      encodeTrackEventPacket('ignored', 0, 1, false),
      encodeTrackEventPacket('ignored', 0, 1, false),
      encodeTrackEventPacket('ignored', 1, 1, true)
    ]);
    await withTempTrace(trace, async file => {
      const stats = await auditNativeFileCapture(file, 'wallet.capture.run.A.');
      expect(stats.firstPacketFlags).toBe(2);
      expect(stats.flaggedLossPackets).toBe(2);
    });
  });

  it('takes Math.max across cumulative TraceStats snapshots rather than summing them', async () => {
    const trace = encodeValidTrace([encodeStats(5, 4, 2), encodeStats(5, 7, 2)]);
    await withTempTrace(trace, async file => {
      const stats = await auditNativeFileCapture(file, 'wallet.capture.run.A.');
      expect(stats.lateDuplicateChunks).toBe(7);
      expect(stats.reportedBufferLoss).toBe(6);
    });
  });

  it('rejects tags >= 2^32 instead of wrapping to valid field numbers', async () => {
    const wrappedTag = Buffer.concat([encodeVarint((1n << 32n) | (10n << 3n) | 0n), encodeVarint(1)]);
    await withTempTrace(encodePacket(wrappedTag), async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/field/i);
    });
  });

  it('rejects non-canonical 10-byte uint64 varints', async () => {
    const badVarint = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
    const body = Buffer.concat([encodeVarint((10n << 3n) | 0n), badVarint]);
    await withTempTrace(encodePacket(body), async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/varint/i);
    });
  });

  it('requires every buffers entry to match streaming v2 config', async () => {
    const nonStreamingBuffer = Buffer.concat([encodeFieldVarint(1, 1024), encodeFieldVarint(4, 1)]);
    const trace = Buffer.concat([encodeStreamingConfig({ extraBuffer: nonStreamingBuffer }), encodeStats(0, 0)]);
    await withTempTrace(trace, async file => {
      const stats = await auditNativeFileCapture(file, 'wallet.capture.run.A.');
      expect(stats.streamingV2).toBe(false);
    });
  });

  it('flags previousPacketDropped on packets without a sequence id', async () => {
    const noSeqPacket = encodePacket(
      Buffer.concat([encodeFieldBytes(11, encodeFieldBytes(23, 'ignored')), encodeFieldVarint(42, 1)])
    );
    await withTempTrace(encodeValidTrace([noSeqPacket]), async file => {
      const stats = await auditNativeFileCapture(file, 'wallet.capture.run.A.');
      expect(stats.firstPacketFlags).toBe(1);
      expect(stats.flaggedLossPackets).toBe(1);
    });
  });

  it('skips valid >53-bit uint64 varints on unrelated fields and rejects mismatched config', async () => {
    const largeUnrelatedField = encodePacket(encodeFieldVarint(99, (1n << 60n) + 123n));
    const mismatchedConfig = Buffer.concat([
      encodeStreamingConfig({ writePeriodMs: NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS + 1 }),
      largeUnrelatedField,
      encodeStats(0, 0)
    ]);
    await withTempTrace(mismatchedConfig, async file => {
      const stats = await auditNativeFileCapture(file, 'wallet.capture.run.A.');
      expect(stats.streamingV2).toBe(false);
    });
  });

  it('rejects wrong wire types on wanted fields', async () => {
    const wrongField42 = encodePacket(encodeFieldBytes(42, Buffer.alloc(0)));
    await withTempTrace(wrongField42, async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/wire type/i);
    });
    const fixed32Field3 = Buffer.concat([encodeVarint((3n << 3n) | 5n), Buffer.alloc(4)]);
    const wrongStats = encodePacket(encodeFieldBytes(35, encodeFieldBytes(1, fixed32Field3)));
    await withTempTrace(wrongStats, async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/wire type/i);
    });
  });

  it('rejects traces missing packets or stats and truncated packets', async () => {
    await withTempTrace(Buffer.alloc(0), async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/missing/i);
    });
    await withTempTrace(encodeStreamingConfig(), async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/missing/i);
    });
    await withTempTrace(Buffer.from([10, 5, 1, 2]), async file => {
      await expect(auditNativeFileCapture(file, 'wallet.capture.run.A.')).rejects.toThrow(/Incomplete/i);
    });
  });
});
