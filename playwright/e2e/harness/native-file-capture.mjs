import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const NATIVE_CAPTURE_BUFFER_SIZE_KB = 65536;
export const NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS = 1000;

const MAX_PROTO_FIELD_NUMBER = 536870911n;
const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function toSafeNumber(value, label = 'trace value') {
  if (typeof value !== 'bigint' || value > MAX_SAFE_BIGINT) {
    throw new Error(`Invalid ${label}: expected safe integer varint`);
  }
  return Number(value);
}

// Trace.packet is field 1. Varints are accumulated with BigInt so values past
// 2^53 - 1 never lose precision; non-canonical 10-byte uint64 varints fail.
function varint(bytes, start, readValue = true) {
  let value = 0n;
  let shift = 0n;
  for (let offset = start; offset < bytes.length && offset < start + 10; offset++) {
    const part = bytes[offset];
    if (offset === start + 9 && part > 1) throw new Error('Invalid trace varint');
    if (readValue) {
      value |= BigInt(part & 127) << shift;
      shift += 7n;
    }
    if ((part & 128) === 0) return { value, end: offset + 1 };
  }
  if (bytes.length - start >= 10) throw new Error('Invalid trace varint');
  return undefined;
}

function requireVarint(bytes, start, readValue = true) {
  const read = varint(bytes, start, readValue);
  if (!read) throw new Error('Incomplete trace varint');
  return read;
}

function scanMessage(bytes, wanted, visit) {
  for (let cursor = 0; cursor < bytes.length; ) {
    const tag = requireVarint(bytes, cursor);
    if (tag.value > 0xffffffffn) throw new Error('Invalid trace field');
    const rawField = tag.value >> 3n;
    if (rawField < 1n || rawField > MAX_PROTO_FIELD_NUMBER) throw new Error('Invalid trace field');
    const field = Number(rawField);
    const wire = Number(tag.value & 7n);
    const expectedWire = wanted.get(field);
    if (expectedWire !== undefined && wire !== expectedWire) {
      throw new Error('Invalid trace field wire type');
    }
    cursor = tag.end;

    switch (wire) {
      case 0: {
        const v = requireVarint(bytes, cursor, expectedWire === 0);
        if (expectedWire === 0) visit(field, v.value);
        cursor = v.end;
        break;
      }
      case 1:
        cursor += 8;
        break;
      case 2: {
        const length = requireVarint(bytes, cursor);
        const byteLength = toSafeNumber(length.value, 'trace field length');
        cursor = length.end + byteLength;
        if (cursor > bytes.length) throw new Error('Incomplete trace field');
        if (expectedWire === 2) visit(field, bytes.subarray(length.end, cursor));
        break;
      }
      case 5:
        cursor += 4;
        break;
      default:
        throw new Error('Invalid trace wire type');
    }
    if (cursor > bytes.length) throw new Error('Invalid trace field');
  }
}

async function* tracePackets(stream) {
  let carry = Buffer.alloc(0);
  for await (const chunk of stream) {
    const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let cursor = 0;
    while (cursor < bytes.length) {
      if (bytes[cursor] !== 10) throw new Error('Expected a Perfetto trace packet');
      const length = varint(bytes, cursor + 1);
      if (!length) break;
      if (length.value > BigInt(MAX_PACKET_BYTES)) throw new Error('Perfetto packet exceeds the inspection limit');
      const byteLength = toSafeNumber(length.value, 'Perfetto packet length');
      const end = length.end + byteLength;
      if (end > bytes.length) break;
      yield bytes.subarray(length.end, end);
      cursor = end;
    }
    carry = bytes.subarray(cursor);
  }
  if (carry.length) throw new Error('Incomplete Perfetto trace packet at EOF');
}

const packetFields = new Map([
  [10, 0],
  [11, 2],
  [12, 2],
  [33, 2],
  [35, 2],
  [42, 0]
]);
const internedDataFields = new Map([[2, 2]]);
const eventNameFields = new Map([[2, 2]]);
const trackEventNameFields = new Map([[23, 2]]);
const configFields = new Map([
  [1, 2],
  [8, 0],
  [9, 0]
]);
const bufferConfigFields = new Map([
  [1, 0],
  [4, 0],
  [8, 0]
]);
const statsFields = new Map([
  [1, 2],
  [8, 0],
  [9, 0],
  [10, 0],
  [14, 0],
  [15, 0]
]);
// TraceStats.BufferStats counters reporting known data loss.
const lossFields = new Map([
  [3, 0],
  [6, 0],
  [9, 0],
  [18, 0],
  [19, 0],
  [22, 0]
]);

function recordEventName(bytes, markerPrefix, markers, nativeEvents) {
  const value = bytes.toString('utf8');
  if (value.startsWith(markerPrefix)) markers.add(value);
  if (
    value === 'Database::RegisterAndScheduleTransaction' ||
    value === 'Database::PutOperation' ||
    value === 'Transaction::CommitPhaseTwo.TransactionCompleteCallbacks'
  ) {
    nativeEvents.add(value);
  }
}

function processPacket(packet, state) {
  let sequence;
  let previousPacketDropped = 0;
  scanMessage(packet, packetFields, (field, val) => {
    switch (field) {
      case 10:
        sequence = toSafeNumber(val, 'packet sequence');
        break;
      case 11:
        scanMessage(val, trackEventNameFields, (_, name) =>
          recordEventName(name, state.markerPrefix, state.markers, state.nativeEvents)
        );
        break;
      case 12:
        scanMessage(val, internedDataFields, (_, eventName) => {
          scanMessage(eventName, eventNameFields, (_, name) =>
            recordEventName(name, state.markerPrefix, state.markers, state.nativeEvents)
          );
        });
        break;
      case 33: {
        let sawBuffer = false;
        let allBuffersV2 = true;
        let writesToFile = false;
        let writePeriod;
        scanMessage(val, configFields, (key, value) => {
          if (key === 1) {
            sawBuffer = true;
            const config = new Map();
            scanMessage(value, bufferConfigFields, (bufField, number) => {
              config.set(bufField, toSafeNumber(number, 'buffer config'));
            });
            const matches =
              config.get(1) === NATIVE_CAPTURE_BUFFER_SIZE_KB && config.get(4) === 1 && config.get(8) === 1;
            allBuffersV2 = allBuffersV2 && matches;
          } else if (key === 8) {
            writesToFile = toSafeNumber(value, 'write_into_file') === 1;
          } else if (key === 9) {
            writePeriod = toSafeNumber(value, 'file_write_period_ms');
          }
        });
        state.sawConfig = true;
        state.streamingV2 =
          state.streamingV2 &&
          sawBuffer &&
          allBuffersV2 &&
          writesToFile &&
          writePeriod === NATIVE_CAPTURE_FILE_WRITE_PERIOD_MS;
        break;
      }
      case 35: {
        state.statsPackets++;
        let discardedAtSnapshot = 0;
        let bufferLossAtSnapshot = 0;
        scanMessage(val, statsFields, (statsField, value) => {
          if (statsField === 1) {
            scanMessage(value, lossFields, (counter, loss) => {
              const count = toSafeNumber(loss, 'buffer stats counter');
              if (counter === 18) discardedAtSnapshot += count;
              else bufferLossAtSnapshot += count;
            });
          } else if (statsField === 15) {
            bufferLossAtSnapshot += Number(toSafeNumber(value, 'final flush outcome') === 2);
          } else {
            bufferLossAtSnapshot += toSafeNumber(value, 'trace stats counter');
          }
        });
        state.discardedChunks = Math.max(state.discardedChunks, discardedAtSnapshot);
        state.reportedBufferLoss = Math.max(state.reportedBufferLoss, bufferLossAtSnapshot);
        break;
      }
      case 42:
        previousPacketDropped = toSafeNumber(val, 'previous_packet_dropped');
        break;
      default:
        break;
    }
  });
  // Perfetto sets previous_packet_dropped on the first packet of a newly seen
  // sequence. Packets without a sequence ID or on an already-seen sequence
  // (even if firstOnSequence repeats) count as real flagged loss.
  if (previousPacketDropped === 1 && sequence !== undefined && !state.seqs.has(sequence)) {
    state.firstPacketFlags++;
  } else if (previousPacketDropped) {
    state.flaggedLossPackets++;
  }
  if (sequence !== undefined) state.seqs.add(sequence);
}

export async function auditNativeFileCapture(file, markerPrefix) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let fileStat;
  let stream;
  try {
    fileStat = await handle.stat();
    if (!fileStat.isFile() || (fileStat.mode & 0o077) !== 0) {
      throw new Error('Native trace file is not private');
    }
    stream = handle.createReadStream({ highWaterMark: 1024 * 1024, autoClose: true });
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  const state = {
    markerPrefix,
    seqs: new Set(),
    markers: new Set(),
    nativeEvents: new Set(),
    statsPackets: 0,
    flaggedLossPackets: 0,
    firstPacketFlags: 0,
    reportedBufferLoss: 0,
    discardedChunks: 0,
    sawConfig: false,
    streamingV2: true
  };
  let packets = 0;
  for await (const packet of tracePackets(stream)) {
    packets++;
    processPacket(packet, state);
  }
  if (!packets || !state.statsPackets) throw new Error('Perfetto output is missing trace packets or trace stats');
  const streamingV2 = state.sawConfig && state.streamingV2;
  // On the pinned v59.1 TraceBufferV2 ring, with no ProtoVM, counter 18
  // records commits for chunks already read by the consumer. Count them
  // separately from unread overwrites and service-level discards.
  // https://github.com/google/perfetto/blob/v59.1/src/tracing/service/trace_buffer_v2.cc#L994-L1004
  const lateDuplicateChunks = streamingV2 ? state.discardedChunks : 0;
  return {
    bytes: fileStat.size,
    packets,
    statsPackets: state.statsPackets,
    reportedBufferLoss: state.reportedBufferLoss + state.discardedChunks - lateDuplicateChunks,
    flaggedLossPackets: state.flaggedLossPackets,
    firstPacketFlags: state.firstPacketFlags,
    streamingV2,
    lateDuplicateChunks,
    markers: [...state.markers].sort(),
    nativeEvents: [...state.nativeEvents].sort()
  };
}
