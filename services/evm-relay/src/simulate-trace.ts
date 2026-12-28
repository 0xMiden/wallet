// Decode Geth/Reth `debug_traceCall` callTracer frames (with logs) into normalized asset & approval diffs.
import { decodeAbiParameters, hexToBigInt, isAddress, isHex, parseAbiParameters, zeroAddress } from 'viem';

import { isRecord } from './http';
import type { Hex } from './parse';
import type { SimulatedApprovalChange, SimulatedAssetChange } from './types';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const APPROVAL_FOR_ALL_TOPIC = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
const ERC1155_SINGLE_TOPIC = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62';
const ERC1155_BATCH_TOPIC = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb';
const PERMIT2_APPROVAL_TOPIC = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
const CANONICAL_PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';

const UINT256_LIMIT = 1n << 256n;
const UINT256_MAX = UINT256_LIMIT - 1n;
const UINT256_UNLIMITED_THRESHOLD = 1n << 255n;
const UINT160_UNLIMITED_THRESHOLD = 1n << 159n;

const ERC1155_SINGLE_PARAMS = parseAbiParameters('uint256 id, uint256 value');
const ERC1155_BATCH_PARAMS = parseAbiParameters('uint256[] ids, uint256[] values');
const PERMIT2_DATA_PARAMS = parseAbiParameters('uint160 amount, uint48 expiration');
const ADDRESS_TOPIC_WORD = /^0x0{24}([0-9a-fA-F]{40})$/;
const WORD_32_HEX = /^0x[0-9a-fA-F]{64}$/;

export interface SimulationResult {
  ok: boolean;
  gasEstimate: bigint | null;
  limitedSimulation: boolean;
  assetChanges: SimulatedAssetChange[];
  approvalChanges: SimulatedApprovalChange[];
  revertReason?: string;
}

interface TraceAccumulator {
  burner: string;
  deltas: Map<string, { token: Hex; tokenType: SimulatedAssetChange['tokenType']; tokenId?: string; net: bigint }>;
  approvals: Map<string, SimulatedApprovalChange>;
}

function lowerHex(value: Hex): Hex {
  return `0x${value.slice(2).toLowerCase()}`;
}

function addressFromTopic(topic: unknown): Hex | null {
  if (typeof topic !== 'string') return null;
  const match = ADDRESS_TOPIC_WORD.exec(topic);
  if (match === null || match[1] === undefined) return null;
  return `0x${match[1].toLowerCase()}`;
}

function addressFromString(value: unknown): Hex | null {
  if (typeof value !== 'string' || !isAddress(value)) return null;
  return `0x${value.slice(2).toLowerCase()}`;
}

function uint256FromHex(value: unknown): bigint | null {
  if (typeof value !== 'string' || !isHex(value) || value === '0x') return null;
  try {
    const parsed = hexToBigInt(value);
    return parsed < UINT256_LIMIT ? parsed : null;
  } catch {
    return null;
  }
}

function uint256WordFromHex(value: unknown): bigint | null {
  if (typeof value !== 'string' || !WORD_32_HEX.test(value)) return null;
  return uint256FromHex(value);
}

function addDelta(
  acc: TraceAccumulator,
  tokenType: SimulatedAssetChange['tokenType'],
  token: Hex,
  delta: bigint,
  tokenId?: bigint
): void {
  if (delta === 0n) return;
  const idText = tokenId === undefined ? undefined : tokenId.toString();
  const key = `${tokenType}:${token}:${idText ?? ''}`;
  const existing = acc.deltas.get(key);
  if (existing !== undefined) {
    existing.net += delta;
    return;
  }
  acc.deltas.set(key, {
    token,
    tokenType,
    ...(idText !== undefined ? { tokenId: idText } : {}),
    net: delta
  });
}

function recordTransfer(
  acc: TraceAccumulator,
  tokenType: SimulatedAssetChange['tokenType'],
  token: Hex,
  from: Hex,
  to: Hex,
  amount: bigint,
  tokenId?: bigint
): void {
  if (from === to) return;
  if (from === acc.burner) addDelta(acc, tokenType, token, -amount, tokenId);
  if (to === acc.burner) addDelta(acc, tokenType, token, amount, tokenId);
}

function recordApproval(acc: TraceAccumulator, approval: SimulatedApprovalChange): void {
  const key = `${approval.standard}:${approval.token}:${approval.spender}`;
  acc.approvals.set(key, approval);
}

function handleTransferLog(acc: TraceAccumulator, token: Hex, topics: readonly unknown[], data: unknown): void {
  const from = addressFromTopic(topics[1]);
  const to = addressFromTopic(topics[2]);
  if (from === null || to === null) return;
  if (topics.length === 4) {
    const tokenId = uint256WordFromHex(topics[3]);
    if (tokenId !== null) recordTransfer(acc, 'erc721', token, from, to, 1n, tokenId);
    return;
  }
  if (topics.length === 3) {
    const amount = uint256WordFromHex(data);
    if (amount !== null) recordTransfer(acc, 'erc20', token, from, to, amount);
  }
}

function handleApprovalLog(acc: TraceAccumulator, token: Hex, topics: readonly unknown[], data: unknown): void {
  const owner = addressFromTopic(topics[1]);
  const spender = addressFromTopic(topics[2]);
  if (owner === null || spender === null || owner !== acc.burner) return;
  if (topics.length === 3) {
    const amount = uint256WordFromHex(data);
    if (amount === null) return;
    recordApproval(acc, {
      token,
      spender,
      amount: amount.toString(),
      unlimited: amount >= UINT256_UNLIMITED_THRESHOLD,
      standard: 'erc20'
    });
  }
}

function handleApprovalForAllLog(acc: TraceAccumulator, token: Hex, topics: readonly unknown[], data: unknown): void {
  if (topics.length < 3) return;
  const owner = addressFromTopic(topics[1]);
  const operator = addressFromTopic(topics[2]);
  if (owner === null || operator === null || owner !== acc.burner) return;
  const approvedWord = uint256WordFromHex(data);
  if (approvedWord === null) return;
  const approved = approvedWord !== 0n;
  recordApproval(acc, {
    token,
    spender: operator,
    amount: approved ? '1' : '0',
    unlimited: approved,
    standard: 'nft-all'
  });
}

function handlePermit2ApprovalLog(acc: TraceAccumulator, topics: readonly unknown[], data: unknown): void {
  if (topics.length < 4 || typeof data !== 'string' || !isHex(data)) return;
  const owner = addressFromTopic(topics[1]);
  const token = addressFromTopic(topics[2]);
  const spender = addressFromTopic(topics[3]);
  if (owner === null || token === null || spender === null || owner !== acc.burner) return;
  try {
    const [amount] = decodeAbiParameters(PERMIT2_DATA_PARAMS, data);
    recordApproval(acc, {
      token,
      spender,
      amount: amount.toString(),
      unlimited: amount >= UINT160_UNLIMITED_THRESHOLD,
      standard: 'permit2'
    });
  } catch {
    // Ignore malformed non-Permit2 events reusing the same topic.
  }
}

function handleErc1155SingleLog(acc: TraceAccumulator, token: Hex, topics: readonly unknown[], data: unknown): void {
  if (topics.length < 4 || typeof data !== 'string' || !isHex(data)) return;
  const from = addressFromTopic(topics[2]);
  const to = addressFromTopic(topics[3]);
  if (from === null || to === null) return;
  try {
    const [id, value] = decodeAbiParameters(ERC1155_SINGLE_PARAMS, data);
    recordTransfer(acc, 'erc1155', token, from, to, value, id);
  } catch {
    // Ignore malformed logs.
  }
}

function handleErc1155BatchLog(acc: TraceAccumulator, token: Hex, topics: readonly unknown[], data: unknown): void {
  if (topics.length < 4 || typeof data !== 'string' || !isHex(data)) return;
  const from = addressFromTopic(topics[2]);
  const to = addressFromTopic(topics[3]);
  if (from === null || to === null) return;
  try {
    const [ids, values] = decodeAbiParameters(ERC1155_BATCH_PARAMS, data);
    if (ids.length !== values.length) return;
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      const value = values[i];
      if (id !== undefined && value !== undefined) {
        recordTransfer(acc, 'erc1155', token, from, to, value, id);
      }
    }
  } catch {
    // Ignore malformed logs.
  }
}

function processLog(acc: TraceAccumulator, log: unknown): void {
  if (!isRecord(log) || !Array.isArray(log.topics) || log.topics.length === 0) return;
  const token = addressFromString(log.address);
  const topic0 = typeof log.topics[0] === 'string' ? log.topics[0].toLowerCase() : '';
  if (token === null) return;
  switch (topic0) {
    case TRANSFER_TOPIC:
      handleTransferLog(acc, token, log.topics, log.data);
      return;
    case APPROVAL_TOPIC:
      handleApprovalLog(acc, token, log.topics, log.data);
      return;
    case APPROVAL_FOR_ALL_TOPIC:
      handleApprovalForAllLog(acc, token, log.topics, log.data);
      return;
    case PERMIT2_APPROVAL_TOPIC:
      if (token === CANONICAL_PERMIT2) {
        handlePermit2ApprovalLog(acc, log.topics, log.data);
      }
      return;
    case ERC1155_SINGLE_TOPIC:
      handleErc1155SingleLog(acc, token, log.topics, log.data);
      return;
    case ERC1155_BATCH_TOPIC:
      handleErc1155BatchLog(acc, token, log.topics, log.data);
  }
}

function walkFrame(acc: TraceAccumulator, frame: unknown): void {
  if (!isRecord(frame)) return;
  // A reverted subcall rolls back its own state changes, value transfer, logs and nested frames.
  if (typeof frame.error === 'string' && frame.error.length > 0) return;

  const callType = typeof frame.type === 'string' ? frame.type.toUpperCase() : 'CALL';
  if (callType !== 'DELEGATECALL' && callType !== 'STATICCALL') {
    const value = uint256FromHex(frame.value);
    const from = addressFromString(frame.from);
    const to = addressFromString(frame.to);
    if (value !== null && value > 0n && from !== null && to !== null) {
      recordTransfer(acc, 'native', zeroAddress, from, to, value);
    }
  }

  if (Array.isArray(frame.logs)) {
    for (const log of frame.logs) processLog(acc, log);
  }
  if (Array.isArray(frame.calls)) {
    for (const child of frame.calls) walkFrame(acc, child);
  }
}

/** Decode a `debug_traceCall` `callTracer` response into normalized asset deltas and approvals for `burner`. */
export function parseTraceSimulation(burner: Hex, rootFrame: unknown): SimulationResult | null {
  if (!isRecord(rootFrame)) return null;
  if (typeof rootFrame.error === 'string' && rootFrame.error.length > 0) {
    const reason =
      typeof rootFrame.revertReason === 'string' && rootFrame.revertReason.length > 0
        ? rootFrame.revertReason
        : rootFrame.error;
    return {
      ok: false,
      gasEstimate: null,
      limitedSimulation: false,
      assetChanges: [],
      approvalChanges: [],
      revertReason: reason
    };
  }

  const acc: TraceAccumulator = {
    burner: lowerHex(burner),
    deltas: new Map(),
    approvals: new Map()
  };
  walkFrame(acc, rootFrame);

  const assetChanges: SimulatedAssetChange[] = [];
  for (const entry of acc.deltas.values()) {
    if (entry.net === 0n) continue;
    const absNet = entry.net < 0n ? -entry.net : entry.net;
    const boundedNet = absNet >= UINT256_LIMIT ? UINT256_MAX : absNet;
    assetChanges.push({
      token: entry.token,
      amount: boundedNet.toString(),
      direction: entry.net > 0n ? 'in' : 'out',
      tokenType: entry.tokenType,
      ...(entry.tokenId !== undefined ? { tokenId: entry.tokenId } : {})
    });
  }

  const gasEstimate = uint256FromHex(rootFrame.gasUsed);
  return {
    ok: true,
    gasEstimate,
    limitedSimulation: false,
    assetChanges,
    approvalChanges: [...acc.approvals.values()]
  };
}
