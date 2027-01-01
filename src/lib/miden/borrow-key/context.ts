import { COMPACT_ADDRESS } from '@epoch-protocol/epoch-intents-sdk/dist/constants.js';
import { createLockTag, getAllocatorId } from '@epoch-protocol/epoch-intents-sdk/dist/helpers/chains.js';
import { getAddress, numberToHex, zeroAddress, type Hex } from 'viem';

import { PublicError } from 'lib/miden/back/public-error';
import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import {
  selectBorrowMarkets,
  selectBorrowRelayChain,
  selectEpochAllocator,
  selectEpochTokens
} from 'lib/remote-config/values';
import { fetchBoundedJson } from 'lib/remote-json';
import { isRecord } from 'lib/update/guards';
import { usdcxSourceChains } from 'lib/usdcx/constant';

import type { BorrowEpochTerms } from './epoch-claim';
import type { BorrowEpochContext, BorrowSignContext } from './sign-rules';

/**
 * The part of `BorrowSignContext` that comes from the wallet's own config and from the Epoch allocator that the config
 * names. The request gives only its chain, and whether it calls The Compact.
 */
export type BorrowChainContext = Pick<BorrowSignContext, 'chain' | 'markets' | 'circle' | 'epoch'>;

const HEALTH_TIMEOUT_MS = 10_000;
const HEALTH_MAX_BYTES = 32 * 1_024;
const LOCK_TAG = /^0x[0-9a-f]{24}$/;
/** An allocator changes its lock settings very rarely. */
const MAX_LOCK_TAGS = 16;

/**
 * The lock settings that this wallet read from the allocator of a chain. A lock keeps the setting of its deposit, so
 * the recovery calls of an old lock need the old setting, and they must work while the allocator does not answer.
 */
export const borrowLockTagsKey = (chainId: number): string => `borrow_epoch_lock_tags_v1:${chainId}`;

const isLockTag = (value: unknown): value is Hex => typeof value === 'string' && LOCK_TAG.test(value);

async function readLockTags(chainId: number): Promise<Hex[]> {
  const stored = await fetchFromStorage(borrowLockTagsKey(chainId));
  return Array.isArray(stored) ? stored.filter(isLockTag) : [];
}

function rememberLockTag(chainId: number, lockTag: Hex): Promise<Hex[]> {
  return inStorageTurn(borrowLockTagsKey(chainId), async () => {
    const known = await readLockTags(chainId);
    if (known.includes(lockTag)) return known;
    const next = [lockTag, ...known].slice(0, MAX_LOCK_TAGS);
    await putToStorage(borrowLockTagsKey(chainId), next);
    return next;
  });
}

const integerIn = (value: unknown, max: number): bigint => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new Error('the Epoch allocator gave an invalid lock setting');
  }
  return BigInt(value);
};

function serviceAddress(addresses: unknown, chainId: number): Hex {
  const address = isRecord(addresses) ? addresses[String(chainId)] : undefined;
  if (typeof address !== 'string') throw new Error('the Epoch allocator gave no address for the chain');
  return getAddress(address);
}

/** The arbiter and the lock tag of `chainId`, from the allocator's `/health`, with the bounds of the Epoch SDK. */
async function readAllocator(
  allocatorUrl: string,
  chainId: number,
  compact: Hex
): Promise<Pick<BorrowEpochTerms, 'arbiter' | 'lockTag'>> {
  const health = await fetchBoundedJson((url, init) => fetch(url, init), `${allocatorUrl}/health`, {
    maxBytes: HEALTH_MAX_BYTES,
    timeoutMs: HEALTH_TIMEOUT_MS
  });
  if (!isRecord(health) || health.status !== 'healthy') throw new Error('the Epoch allocator is not healthy');
  if (serviceAddress(health.compactAddresses, chainId) !== compact) {
    throw new Error('the Epoch allocator names another Compact');
  }
  const lockTag = createLockTag(
    integerIn(health.compactLockResetPeriod, 7),
    integerIn(health.compactLockScope, 1),
    getAllocatorId(serviceAddress(health.allocatorAddresses, chainId))
  );
  return { arbiter: serviceAddress(health.arbiterAddresses, chainId), lockTag: numberToHex(lockTag, { size: 12 }) };
}

async function readEpochContext(
  snapshot: BridgeConfigSnapshot,
  chainId: number,
  compact: Hex
): Promise<BorrowEpochContext> {
  const allocatorUrl = selectEpochAllocator(snapshot)?.allocatorUrl;
  const midenFaucetId = selectEpochTokens(snapshot, chainId).find(
    token => token.address === zeroAddress
  )?.midenFaucetId;
  try {
    if (allocatorUrl === undefined) throw new Error('the config names no Epoch allocator');
    const allocator = await readAllocator(allocatorUrl, chainId, compact);
    // Stored before the deposit is signed, so the lock of each deposit from this device stays known.
    const lockTags = await rememberLockTag(chainId, allocator.lockTag);
    return { compact, terms: midenFaucetId === undefined ? null : { ...allocator, midenFaucetId }, lockTags };
  } catch (error) {
    console.warn('[borrow-key] the Epoch settings are not available:', error);
    return { compact, terms: null, lockTags: await readLockTags(chainId) };
  }
}

function callsContract(request: unknown, address: string): boolean {
  const calls: unknown = isRecord(request) ? request.calls : undefined;
  return (
    Array.isArray(calls) &&
    calls.some(
      (call: unknown) =>
        isRecord(call) && typeof call.to === 'string' && call.to.toLowerCase() === address.toLowerCase()
    )
  );
}

/**
 * Builds the context for a request on `chainId`. It does not read `features.borrow`: a user must always be able to
 * repay. It asks the allocator only when the batch calls The Compact, so a repayment does not depend on Epoch.
 */
export async function readBorrowChainContext(chainId: number, request: unknown): Promise<BorrowChainContext> {
  const snapshot = getBridgeConfigSnapshot();
  const chain = selectBorrowRelayChain(snapshot, chainId);
  if (chain === null) throw new PublicError('The relay does not serve this chain');
  const source = usdcxSourceChains(snapshot).get(chainId);
  const compact = COMPACT_ADDRESS[chainId];
  return {
    chain,
    markets: selectBorrowMarkets(snapshot).filter(market => market.chainId === chainId),
    circle: source?.route === 'cctp-executor' ? source : null,
    epoch:
      compact !== undefined && callsContract(request, compact)
        ? await readEpochContext(snapshot, chainId, getAddress(compact))
        : null
  };
}
