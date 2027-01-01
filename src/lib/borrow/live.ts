/**
 * The newest live values of the loans and the markets, in memory and in storage, so a page has numbers in its first
 * frame. A read that fails keeps the old values. All pages and the watcher share one read.
 */
import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
import { getBridgeConfigSnapshot, initBridgeConfig } from 'lib/remote-config/runtime';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectBorrowMarket, selectBorrowMarkets } from 'lib/remote-config/values';
import { isRecord } from 'lib/update/guards';

import { tellBorrowNotices } from './alert-delivery';
import { readEthLock } from './eth-return';
import { readBorrowMarkets, readLoanPositions } from './reads';
import type { BorrowLoanRecord } from './record';
import { allLoans } from './repo';
import type { BorrowLoanView, BorrowMarketState, LoanPosition } from './types';
import { recordLoanPosition } from './watch';

export const BORROW_LIVE_KEY = 'borrow_live_v1';

export interface BorrowLive {
  /** All loans of the wallet. Undefined until the first read of the database. */
  loans: readonly BorrowLoanRecord[] | undefined;
  /** By market id, loan id and loan id. */
  states: ReadonlyMap<string, BorrowMarketState>;
  positions: ReadonlyMap<string, LoanPosition>;
  locks: ReadonlyMap<string, bigint>;
  /** The markets and the loans whose newest read failed. */
  failedMarkets: ReadonlySet<string>;
  failedLoans: ReadonlySet<string>;
}

const EMPTY: BorrowLive = {
  loans: undefined,
  states: new Map(),
  positions: new Map(),
  locks: new Map(),
  failedMarkets: new Set(),
  failedLoans: new Set()
};

let live = EMPTY;
const listeners = new Set<() => void>();
let stopLoans: (() => void) | undefined;

function change(next: Partial<BorrowLive>): void {
  live = { ...live, ...next };
  listeners.forEach(listener => listener());
}

export const getBorrowLive = (): BorrowLive => live;

/** Follows the live values. The first listener also starts to follow the stored loans. */
export function subscribeBorrowLive(listener: () => void): () => void {
  listeners.add(listener);
  stopLoans ??= subscribeToLiveQuery(allLoans, {
    next: loans => change({ loans: [...loans].sort((a, b) => b.createdAt - a.createdAt || b.loanIndex - a.loanIndex) }),
    error: error => console.warn('[borrow] The loans cannot be read from the database', error)
  });
  hydrate().catch(error => console.warn('[borrow] The stored values cannot be read', error));
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stopLoans?.();
    stopLoans = undefined;
  };
}

// ── Storage ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const bigOf = (value: unknown): bigint | undefined =>
  typeof value === 'string' && /^\d{1,78}$/.test(value) ? BigInt(value) : undefined;
const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const storedState = ({ market, ...state }: BorrowMarketState) => ({
  ...state,
  ethPrice: state.ethPrice.toString(),
  usdcPrice: state.usdcPrice.toString(),
  maxLtvBps: state.maxLtvBps.toString(),
  liquidationThresholdBps: state.liquidationThresholdBps.toString(),
  liquidationPenaltyBps: state.liquidationPenaltyBps.toString(),
  availableUsdc: state.availableUsdc.toString(),
  marketId: market.id
});

const storedPosition = (position: LoanPosition) => ({
  collateralWei: position.collateralWei.toString(),
  debtUnits: position.debtUnits.toString(),
  idleEthWei: position.idleEthWei.toString(),
  idleWethWei: position.idleWethWei.toString(),
  idleUsdcUnits: position.idleUsdcUnits.toString(),
  readAt: position.readAt
});

function stateOf(value: unknown, config: BridgeConfigSnapshot): BorrowMarketState | undefined {
  if (!isRecord(value) || typeof value.marketId !== 'string') return undefined;
  const market = selectBorrowMarket(config, value.marketId);
  const ethPrice = bigOf(value.ethPrice);
  const usdcPrice = bigOf(value.usdcPrice);
  const maxLtvBps = bigOf(value.maxLtvBps);
  const liquidationThresholdBps = bigOf(value.liquidationThresholdBps);
  const liquidationPenaltyBps = bigOf(value.liquidationPenaltyBps);
  const availableUsdc = bigOf(value.availableUsdc);
  const borrowRate = numberOf(value.borrowRate);
  const supplyRate = numberOf(value.supplyRate);
  const readAt = numberOf(value.readAt);
  if (
    market === null ||
    ethPrice === undefined ||
    usdcPrice === undefined ||
    maxLtvBps === undefined ||
    liquidationThresholdBps === undefined ||
    liquidationPenaltyBps === undefined ||
    availableUsdc === undefined ||
    borrowRate === undefined ||
    supplyRate === undefined ||
    readAt === undefined
  ) {
    return undefined;
  }
  const takesLoans = value.takesLoans === true;
  const limits = { maxLtvBps, liquidationThresholdBps, liquidationPenaltyBps };
  return { market, ethPrice, usdcPrice, ...limits, borrowRate, supplyRate, availableUsdc, takesLoans, readAt };
}

function positionOf(value: unknown): LoanPosition | undefined {
  if (!isRecord(value)) return undefined;
  const collateralWei = bigOf(value.collateralWei);
  const debtUnits = bigOf(value.debtUnits);
  const idleEthWei = bigOf(value.idleEthWei);
  const idleWethWei = bigOf(value.idleWethWei);
  const idleUsdcUnits = bigOf(value.idleUsdcUnits);
  const readAt = numberOf(value.readAt);
  if (
    collateralWei === undefined ||
    debtUnits === undefined ||
    idleEthWei === undefined ||
    idleWethWei === undefined ||
    idleUsdcUnits === undefined ||
    readAt === undefined
  ) {
    return undefined;
  }
  return { collateralWei, debtUnits, idleEthWei, idleWethWei, idleUsdcUnits, readAt };
}

/** The entries of a stored object that `read` accepts. */
function entriesOf<T>(value: unknown, read: (entry: unknown) => T | undefined): [string, T][] {
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, entry]): [string, T][] => {
    const parsed = read(entry);
    return parsed === undefined ? [] : [[key, parsed]];
  });
}

let hydration: Promise<void> | undefined;

/** Reads the values of the last session, one time. A value that was read from the chain before stays. */
function hydrate(): Promise<void> {
  hydration ??= (async () => {
    const [stored, config] = await Promise.all([fetchFromStorage(BORROW_LIVE_KEY), initBridgeConfig()]);
    if (!isRecord(stored)) return;
    change({
      states: new Map([...entriesOf(stored.states, entry => stateOf(entry, config)), ...live.states]),
      positions: new Map([...entriesOf(stored.positions, positionOf), ...live.positions])
    });
  })();
  return hydration;
}

function keep(): void {
  const states = Object.fromEntries([...live.states].map(([id, state]) => [id, storedState(state)]));
  const positions = Object.fromEntries([...live.positions].map(([id, position]) => [id, storedPosition(position)]));
  putToStorage(BORROW_LIVE_KEY, { states, positions }).catch(error =>
    console.warn('[borrow] The live values cannot be stored', error)
  );
}

// ── Reads ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Shares a read that runs with the callers that ask for the same. */
const reads = new Map<string, Promise<void>>();

function once(key: string, read: () => Promise<void>): Promise<void> {
  const running = reads.get(key);
  if (running !== undefined) return running;
  const started = read().finally(() => reads.delete(key));
  reads.set(key, started);
  return started;
}

function keepStates(asked: readonly string[], states: ReadonlyMap<string, BorrowMarketState>): void {
  const others = [...live.failedMarkets].filter(id => !asked.includes(id));
  change({
    states: new Map([...live.states, ...states]),
    failedMarkets: new Set([...others, ...asked.filter(id => !states.has(id))])
  });
}

/** Reads the live values of each listed market. */
export function refreshBorrowMarkets(): Promise<void> {
  return once('markets', async () => {
    const markets = selectBorrowMarkets(await initBridgeConfig());
    if (markets.length === 0) return;
    keepStates(
      markets.map(({ id }) => id),
      await readBorrowMarkets(markets)
    );
    keep();
  });
}

/** ETH can wait in The Compact after an operation that stopped. A running one has the amount in its record. */
const canHoldLock = ({ phase, operation }: BorrowLoanRecord) =>
  operation?.status !== 'running' && (phase === 'refused' || phase === 'ended' || operation?.status === 'failed');

async function readLocks(loans: readonly BorrowLoanRecord[]): Promise<[string, bigint][]> {
  const read = loans.filter(canHoldLock).map(async ({ id, chainId, address }): Promise<[string, bigint][]> => {
    try {
      return [[id, (await readEthLock(chainId, address)).balance]];
    } catch (error) {
      console.warn('[borrow] The lock of a loan cannot be read now', error);
      return [];
    }
  });
  return (await Promise.all(read)).flat();
}

/** Reads `loans` and their markets, records a forced sale, and gives the notices. */
export function refreshBorrowLoans(loans: readonly BorrowLoanRecord[]): Promise<void> {
  if (loans.length === 0) return Promise.resolve();
  const key = loans
    .map(({ id }) => id)
    .sort()
    .join();
  return once(key, async () => {
    const config = await initBridgeConfig();
    const listed = loans.flatMap(loan => {
      const market = selectBorrowMarket(config, loan.marketId);
      return market === null ? [] : [{ loan, market }];
    });
    const markets = [...new Map(listed.map(({ market }) => [market.id, market])).values()];
    const [states, positions, locks] = await Promise.all([
      readBorrowMarkets(markets),
      readLoanPositions(listed.map(({ loan, market }) => ({ key: loan.id, market, address: loan.address }))),
      readLocks(loans)
    ]);
    const asked = loans.map(({ id }) => id);
    keepStates(
      markets.map(({ id }) => id),
      states
    );
    change({
      positions: new Map([...live.positions, ...positions]),
      locks: new Map([...live.locks, ...locks]),
      failedLoans: new Set([
        ...[...live.failedLoans].filter(id => !asked.includes(id)),
        ...asked.filter(id => !positions.has(id))
      ])
    });
    keep();
    const stored = await Promise.all(
      loans.map(loan => {
        const position = positions.get(loan.id);
        return position === undefined ? loan : recordLoanPosition(loan, position);
      })
    );
    await tellBorrowNotices(stored.map(loan => viewOf(loan, live, config)));
  });
}

/** A loan with its newest live values. */
export function viewOf(loan: BorrowLoanRecord, values: BorrowLive, config = getBridgeConfigSnapshot()): BorrowLoanView {
  const { operation } = loan;
  const unlocks = operation?.status === 'running' && operation.step === 'unlock';
  const lockedWei = unlocks ? BigInt(operation.lockedWei ?? 0) : canHoldLock(loan) ? values.locks.get(loan.id) : 0n;
  return {
    loan,
    market: selectBorrowMarket(config, loan.marketId),
    position: values.positions.get(loan.id) ?? null,
    state: values.states.get(loan.marketId) ?? null,
    stale: values.failedLoans.has(loan.id) || values.failedMarkets.has(loan.marketId),
    lockedWei: lockedWei === undefined || lockedWei === 0n ? undefined : lockedWei
  };
}

/** Tests only. */
export function _resetBorrowLiveForTest(): void {
  stopLoans?.();
  stopLoans = undefined;
  hydration = undefined;
  listeners.clear();
  reads.clear();
  live = EMPTY;
}
