import { isHash } from 'viem';

import { CircleStatusUnavailableError, getCircleJson } from 'lib/bridge/providers/xreserve/circle-http';
import { isRecord } from 'lib/update/guards';

const PUBLIC_WITHDRAWAL_ENDPOINTS = {
  mainnet: {
    miden: 'https://usdcx.mainnet.miden.io',
    circle: 'https://xreserve-api.circle.com'
  },
  testnet: {
    miden: 'https://usdcx.testnet.miden.io',
    circle: 'https://xreserve-api-testnet.circle.com'
  }
};
type WithdrawalNetwork = keyof typeof PUBLIC_WITHDRAWAL_ENDPOINTS;

const WITHDRAWAL_TIMEOUT_MS = 10_000;
const WITHDRAWAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function readUsdcxWithdrawal(network: WithdrawalNetwork, noteId: string) {
  if (!isHash(noteId)) return;
  const { miden } = PUBLIC_WITHDRAWAL_ENDPOINTS[network];
  try {
    const body = await getCircleJson(`${miden}/withdrawals/${noteId.toLowerCase()}.json`, WITHDRAWAL_TIMEOUT_MS);
    if (!isRecord(body)) return;
    const { withdrawal_id: id, revision } = body;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return;
    if (id === null) return { id, revision };
    if (typeof id === 'string' && WITHDRAWAL_ID.test(id)) return { id: id.toLowerCase(), revision };
  } catch (error) {
    if (error instanceof CircleStatusUnavailableError && error.status === 404) return;
    throw error;
  }
  return undefined;
}

export async function readCircleWithdrawalStatus(
  network: WithdrawalNetwork,
  noteId: string,
  withdrawalId: string
): Promise<{ status: 'confirmed' | 'finalized' | 'failed' | 'expired'; transactionHash?: `0x${string}` } | undefined> {
  if (!WITHDRAWAL_ID.test(withdrawalId)) return;
  const { circle } = PUBLIC_WITHDRAWAL_ENDPOINTS[network];
  const body = await getCircleJson(`${circle}/v1/withdrawal/${withdrawalId}`, WITHDRAWAL_TIMEOUT_MS);
  if (!isRecord(body)) return;
  const { withdrawalId: id, burnTxId, status, transactionHash } = body;
  if (
    typeof id !== 'string' ||
    id.toLowerCase() !== withdrawalId.toLowerCase() ||
    typeof burnTxId !== 'string' ||
    burnTxId.toLowerCase() !== noteId.toLowerCase()
  ) {
    return;
  }
  if (status === 'failed' || status === 'expired') return { status };
  if (status === 'confirmed' || status === 'finalized') {
    return {
      status,
      transactionHash: typeof transactionHash === 'string' && isHash(transactionHash) ? transactionHash : undefined
    };
  }
  return undefined;
}
