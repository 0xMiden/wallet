import type { Hex } from 'viem';

import { readMainnetJson } from '../../../scripts/mainnet-read-json.mjs';
import { bridgeLoops } from './mainnet-bridge-plan';
import type { MainnetUsdcxDocument } from './mainnet-bridge-sources';
import type { AgglayerDeposit } from '../../../src/lib/agglayer/status';

const CONFIG_URL = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main/mainnet.json';
export const AGGLAYER_INDEXER = 'https://bridge-cedar-miden.eu-north-3.gateway.fm/api';

/** The nightly's Ethereum key, shared by every EVM chain it bridges on. */
export function mainnetEvmKey(): Hex {
  const raw = (process.env.E2E_MAINNET_EVM_KEY ?? '').trim();
  return raw.startsWith('0x') ? `0x${raw.slice(2)}` : `0x${raw}`;
}

function isFetchTimeout(error: unknown): error is Error {
  return error instanceof Error && error.name === 'TimeoutError';
}

export async function loadMainnetDocument(): Promise<MainnetUsdcxDocument> {
  try {
    const response = await fetch(CONFIG_URL, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`the mainnet config answered ${response.status}`);
    const doc: MainnetUsdcxDocument = await response.json();
    return doc;
  } catch (error) {
    if (!isFetchTimeout(error)) throw error;
    throw new Error('the mainnet config was not read within 15s', { cause: error });
  }
}

export async function isMainnetAgglayerConfigured(): Promise<boolean> {
  const doc = await loadMainnetDocument();
  return bridgeLoops(Object.values(doc.supportedEvmChains)).some(loop => loop.kind === 'agglayer');
}

const EXITS_PAGE = 10;
/** The address lists a bridge-in and an exit a night: 200 pages cover about 1000 nights. */
const MAX_EXIT_PAGES = 200;
const INDEXER_TIMEOUT_MS = 15_000;

/**
 * `total_cnt` is a non-negative integer, whether the JSON value is a number or a string of digits. Missing, blank,
 * negative, and non-whole values are not a complete listing.
 */
function indexedDepositTotal(value: unknown, url: string): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  throw new Error(`the AggLayer indexer answered ${url} with a total_cnt that is not a non-negative integer`);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function isDeposit(value: unknown): value is AgglayerDeposit {
  if (!isRecord(value)) return false;
  return (
    typeof value.network_id === 'number' &&
    typeof value.dest_net === 'number' &&
    typeof value.dest_addr === 'string' &&
    typeof value.deposit_cnt === 'number' &&
    typeof value.amount === 'string' &&
    /^\d+$/.test(value.amount) &&
    typeof value.global_index === 'string' &&
    typeof value.ready_for_claim === 'boolean' &&
    (value.ready_to_claim === undefined || typeof value.ready_to_claim === 'boolean') &&
    (value.status === undefined || typeof value.status === 'string') &&
    (value.claim_tx_hash === undefined || typeof value.claim_tx_hash === 'string')
  );
}

/** The part of a fetch Response the indexer read uses. */
export interface IndexerResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

type ReadIndexer = (url: string) => Promise<IndexerResponse>;

export async function readAgglayerIndexerWithRetry(url: string): Promise<IndexerResponse> {
  const body: unknown = await readMainnetJson(url, {
    label: 'AggLayer indexer',
    timeoutMs: 6_000,
    delays: [1_000, 3_000]
  });
  return { ok: true, status: 200, json: async () => body };
}

async function readIndexedDepositPage(indexerUrl: string, address: string, offset: number, read: ReadIndexer) {
  const url = `${indexerUrl}/bridges/${address}?limit=${EXITS_PAGE}&offset=${offset}`;
  const response = await read(url);
  if (!response.ok) throw new Error(`the AggLayer indexer answered ${response.status} for ${url}`);
  const body: unknown = await response.json();
  const deposits = isRecord(body) ? body.deposits : undefined;
  if (!Array.isArray(deposits) || !deposits.every(isDeposit)) {
    throw new Error(`the AggLayer indexer answered ${url} with an unreadable deposit list`);
  }
  return { deposits, total: indexedDepositTotal(isRecord(body) ? body.total_cnt : undefined, url) };
}

export async function probeIndexedDeposits(indexerUrl: string, address: string): Promise<void> {
  const { deposits, total } = await readIndexedDepositPage(indexerUrl, address, 0, readAgglayerIndexerWithRetry);
  if (deposits.length < Math.min(total, EXITS_PAGE)) throw new Error('Incomplete AggLayer indexer first page');
}

/**
 * Every deposit the indexer files under `address`, all pages. The listing mixes Miden exits with L1 deposits and is
 * not ordered by exit number, so a single page cannot answer which exit is the newest.
 */
export async function fetchIndexedDeposits(
  indexerUrl: string,
  address: string,
  read: ReadIndexer = url => fetch(url, { signal: AbortSignal.timeout(INDEXER_TIMEOUT_MS) })
): Promise<AgglayerDeposit[]> {
  const found: AgglayerDeposit[] = [];
  let total = Number.POSITIVE_INFINITY;
  for (let page = 0; page < MAX_EXIT_PAGES && page * EXITS_PAGE < total; page += 1) {
    const { deposits, total: indexedTotal } = await readIndexedDepositPage(indexerUrl, address, page * EXITS_PAGE, read);
    found.push(...deposits);
    total = indexedTotal;
    if (deposits.length === 0) break;
  }
  if (found.length < total && Number.isFinite(total)) {
    throw new Error(`the AggLayer indexer lists ${total} deposits for ${address}, more than ${found.length} read`);
  }
  return found;
}
