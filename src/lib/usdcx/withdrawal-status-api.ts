import { Capacitor, CapacitorHttp, registerPlugin } from '@capacitor/core';
import { isHash } from 'viem';

import { CircleStatusUnavailableError, getCircleJson } from 'lib/bridge/providers/xreserve/circle-http';
import { withRequestTimeout } from 'lib/remote-json';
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
const WITHDRAWAL_MAX_BYTES = 256 * 1024;
const WITHDRAWAL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type WithdrawalRequest = { network: WithdrawalNetwork; kind: 'mapping' | 'status'; id: string };
interface UsdcxWithdrawalHttpPlugin {
  get(request: WithdrawalRequest): Promise<{ status: number; data: string }>;
}
let nativeHttp: UsdcxWithdrawalHttpPlugin | undefined;

async function readWithdrawalJson(url: string, request: WithdrawalRequest): Promise<unknown> {
  const platform = Capacitor.getPlatform();
  if (platform === 'ios') {
    // The public mapping endpoint does not allow the iOS WebView's origin.
    nativeHttp ??= registerPlugin<UsdcxWithdrawalHttpPlugin>('UsdcxWithdrawalHttp');
    const plugin = nativeHttp;
    return readNativeWithdrawalJson(() => plugin.get(request));
  }
  if (platform === 'android' && request.kind === 'mapping') {
    // The Android WebView adds request headers for which the mapping endpoint omits CORS headers.
    return readNativeWithdrawalJson(async () => {
      const response = await CapacitorHttp.request({
        url,
        method: 'GET',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache, no-store' },
        responseType: 'text',
        disableRedirects: true,
        connectTimeout: WITHDRAWAL_TIMEOUT_MS,
        readTimeout: WITHDRAWAL_TIMEOUT_MS
      });
      // Android hands back a JSON body already parsed, whatever the requested response type.
      const data: unknown = response.data;
      return {
        status: response.status,
        data: typeof data === 'string' ? data : data == null ? '' : JSON.stringify(data)
      };
    });
  }
  return getCircleJson(url, WITHDRAWAL_TIMEOUT_MS);
}

async function readNativeWithdrawalJson(get: () => Promise<{ status: number; data: unknown }>): Promise<unknown> {
  let status: number | undefined;
  try {
    return await withRequestTimeout(WITHDRAWAL_TIMEOUT_MS, async signal => {
      const timedOut = new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const response = await Promise.race([get(), timedOut]);
      if (!(response.status >= 200 && response.status < 300)) {
        status = response.status;
        throw new Error('Withdrawal status request failed');
      }
      if (
        typeof response.data !== 'string' ||
        new TextEncoder().encode(response.data).byteLength > WITHDRAWAL_MAX_BYTES
      ) {
        throw new Error('Invalid withdrawal status response');
      }
      return JSON.parse(response.data);
    });
  } catch {
    throw new CircleStatusUnavailableError(status);
  }
}

export async function readUsdcxWithdrawal(network: WithdrawalNetwork, noteId: string) {
  if (!isHash(noteId)) return;
  const lookupId = noteId.toLowerCase();
  const { miden } = PUBLIC_WITHDRAWAL_ENDPOINTS[network];
  try {
    const body = await readWithdrawalJson(`${miden}/withdrawals/${lookupId}.json`, {
      network,
      kind: 'mapping',
      id: lookupId
    });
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
  const body = await readWithdrawalJson(`${circle}/v1/withdrawal/${withdrawalId}`, {
    network,
    kind: 'status',
    id: withdrawalId
  });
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
