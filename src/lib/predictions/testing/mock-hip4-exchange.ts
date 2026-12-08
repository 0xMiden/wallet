import BigNumber from 'bignumber.js';
import { padHex, recoverTypedDataAddress, type Address, type Hex } from 'viem';

import {
  hashPerpsL1Action,
  recoverPerpsUserActionAddress,
  type HyperliquidNetwork,
  type HyperliquidUserActionPayload
} from 'lib/miden/perps-key/hyperliquid-digest';
import { formatPerpsDecimal } from 'lib/perps/precision';
import { quantizeOutcomePrice } from 'lib/predictions/precision';
import type {
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  L2BookLevel,
  L2BookSnapshot,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  PredictionSideIndex,
  SpotClearinghouseState
} from 'lib/predictions/types';
import {
  encodeOutcome,
  outcomeBalanceCoin,
  outcomeCoin,
  parseOutcomeAssetId
} from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import type {
  RawOutcomeMetaResponse,
  RawSettledOutcomeResponse,
  RawSpotAssetCtx,
  RawSpotMetaAndAssetCtxsResponse
} from 'lib/predictions/venues/hyperliquid-hip4/info-client';
import type {
  RawHip4OutcomeMetaEntry,
  RawHip4OutcomeTemplate
} from 'lib/predictions/venues/hyperliquid-hip4/templates';

interface MockOutcomeDefinition {
  outcomeId: number;
  questionId?: number;
  name: string;
  description: string;
  sideSpecs: [{ name: string }, { name: string }];
  yesPx: string;
  prevYesPx: string;
  dayNtlVlm: string;
  settled: boolean;
  settledNamedOutcome?: string;
  closeTime?: number;
  settledResolution?: RawSettledOutcomeResponse;
}

interface MockShareHolding {
  total: BigNumber;
  hold: BigNumber;
  entryNtl: BigNumber;
}

interface MockHip4Account {
  spotUsdc: BigNumber;
  spotUsdcHold: BigNumber;
  perpRawUsd: BigNumber;
  shares: Map<string, MockShareHolding>;
  openOrders: Array<PerpsOpenOrder & { reservedUsd?: string; sideIndex?: PredictionSideIndex }>;
  fills: PerpsUserFill[];
  nonFundingLedgerUpdates: PerpsNonFundingLedgerUpdate[];
  maxBuilderFeeByAddress: Map<string, number>;
  activated: boolean;
}

export interface MockHip4FaultState {
  rateLimitRemaining: number;
  failTimeoutRemaining: number;
  expireAgentsOnce: boolean;
  rejectNextWith?: string;
}

function lowerAddr(addr: string): Address {
  return addr.toLowerCase() as Address;
}

function wireSigToHex(sig: { r: Hex; s: Hex; v: number }): Hex {
  const r = padHex(sig.r, { size: 32 }).slice(2);
  const s = padHex(sig.s, { size: 32 }).slice(2);
  const v = sig.v === 28 ? '1c' : '1b';
  return `0x${r}${s}${v}` as Hex;
}

function defaultOutcomes(nowMs: number): MockOutcomeDefinition[] {
  return [
    {
      outcomeId: 101,
      name: 'Will BTC close above $100,000 on Dec 31?',
      description: 'category:crypto|Resolves Yes if BTC settles strictly above $100,000 USD on Dec 31.',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
      yesPx: '0.64',
      prevYesPx: '0.60',
      dayNtlVlm: '1250000',
      settled: false,
      closeTime: nowMs + 14 * 86_400_000
    },
    {
      outcomeId: 102,
      questionId: 10,
      name: 'template:fed_decision',
      description: 'category:macro|label:Cut 25bps|FOMC cuts target range by 25 bps.',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
      yesPx: '0.58',
      prevYesPx: '0.52',
      dayNtlVlm: '780000',
      settled: false,
      closeTime: nowMs + 10 * 86_400_000
    },
    {
      outcomeId: 105,
      questionId: 10,
      name: 'template:fed_decision',
      description: 'category:macro|label:Hold Steady|FOMC holds target range unchanged.',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
      yesPx: '0.35',
      prevYesPx: '0.39',
      dayNtlVlm: '540000',
      settled: false,
      closeTime: nowMs + 10 * 86_400_000
    },
    {
      outcomeId: 106,
      questionId: 10,
      name: 'template:fed_decision',
      description: 'category:macro|label:Hike 25bps|FOMC raises target range by 25 bps.',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
      yesPx: '0.07',
      prevYesPx: '0.09',
      dayNtlVlm: '190000',
      settled: false,
      closeTime: nowMs + 10 * 86_400_000
    },
    {
      outcomeId: 103,
      name: 'BTC Settlement Price Index',
      description:
        'category:macro|class:scalarPrice|low:80000|high:120000|unit:USD|Linear payout across $80,000-$120,000 index range.',
      sideSpecs: [{ name: 'Long' }, { name: 'Short' }],
      yesPx: '0.46',
      prevYesPx: '0.42',
      dayNtlVlm: '620000',
      settled: false,
      closeTime: nowMs + 7 * 86_400_000
    },
    {
      outcomeId: 104,
      name: 'Will ETH hold above $3,000?',
      description: 'category:crypto|Resolved Yes based on daily reference index close.',
      sideSpecs: [{ name: 'Yes' }, { name: 'No' }],
      yesPx: '0.99',
      prevYesPx: '0.88',
      dayNtlVlm: '950000',
      settled: true,
      settledNamedOutcome: 'Yes',
      settledResolution: {
        outcome: 104,
        settledPx: ['1', '0'],
        winningSide: 0,
        settledAt: nowMs - 86_400_000
      }
    }
  ];
}

const DEFAULT_TEMPLATES: RawHip4OutcomeTemplate[] = [
  {
    name: 'fed_decision',
    title: 'Fed Decision: {label}',
    description: 'category:macro|FOMC policy rate resolution for {label}.'
  }
];

/**
 * Deterministic in-memory Hyperliquid HIP-4 Prediction Markets venue supporting
 * binary, multi-outcome template, scalar, and settled contracts alongside real
 * L1/user-action ECDSA recovery and Spot `+<enc>` share clearinghouse state.
 */
export class MockHip4Exchange {
  readonly outcomes = new Map<number, MockOutcomeDefinition>();
  readonly templates: RawHip4OutcomeTemplate[] = DEFAULT_TEMPLATES.map(t => ({ ...t }));
  readonly accounts = new Map<Address, MockHip4Account>();
  readonly agentToMaster = new Map<Address, Address>();
  readonly lastNonceBySigner = new Map<Address, number>();
  readonly withdrawals: Array<{ user: Address; destination: Address; grossAmount: string; time: number }> = [];
  readonly spotSends: Array<{ user: Address; destination: Address; token: string; amount: string; time: number }> = [];
  faults: MockHip4FaultState = {
    rateLimitRemaining: 0,
    failTimeoutRemaining: 0,
    expireAgentsOnce: false
  };

  private nextOid = 3000;
  private nextTid = 7000;
  private onBroadcast?: (channel: string, data: unknown) => void;

  constructor(readonly network: HyperliquidNetwork = 'testnet') {
    this.seedDefaults();
  }

  private seedDefaults(): void {
    this.outcomes.clear();
    for (const def of defaultOutcomes(Date.now())) {
      this.outcomes.set(def.outcomeId, def);
    }
  }

  setBroadcastHook(fn: (channel: string, data: unknown) => void): void {
    this.onBroadcast = fn;
  }

  reset(): void {
    this.accounts.clear();
    this.agentToMaster.clear();
    this.lastNonceBySigner.clear();
    this.withdrawals.length = 0;
    this.spotSends.length = 0;
    this.faults = { rateLimitRemaining: 0, failTimeoutRemaining: 0, expireAgentsOnce: false };
    this.seedDefaults();
  }

  private getOrCreateAccount(address: Address): MockHip4Account {
    const key = lowerAddr(address);
    let acc = this.accounts.get(key);
    if (!acc) {
      acc = {
        spotUsdc: new BigNumber(0),
        spotUsdcHold: new BigNumber(0),
        perpRawUsd: new BigNumber(0),
        shares: new Map(),
        openOrders: [],
        fills: [],
        nonFundingLedgerUpdates: [],
        maxBuilderFeeByAddress: new Map(),
        activated: false
      };
      this.accounts.set(key, acc);
    }
    return acc;
  }

  creditSpotUsdc(address: Address, usdcAmount: BigNumber.Value): { credited: string } {
    const acc = this.getOrCreateAccount(address);
    const amt = new BigNumber(usdcAmount);
    if (!amt.isFinite() || amt.lte(0)) throw new Error('Spot credit must be positive');
    acc.activated = true;
    acc.spotUsdc = acc.spotUsdc.plus(amt);
    return { credited: formatPerpsDecimal(amt) };
  }

  creditPerpUsdc(address: Address, usdcAmount: BigNumber.Value): void {
    const acc = this.getOrCreateAccount(address);
    const amt = new BigNumber(usdcAmount);
    if (!amt.isFinite() || amt.lte(0)) throw new Error('Perp credit must be positive');
    acc.activated = true;
    acc.perpRawUsd = acc.perpRawUsd.plus(amt);
  }

  creditShares(
    address: Address,
    outcomeId: number,
    side: PredictionSideIndex,
    sharesCount: BigNumber.Value,
    entryPx?: string
  ): void {
    const acc = this.getOrCreateAccount(address);
    const count = new BigNumber(sharesCount);
    if (!count.isFinite() || count.lte(0)) throw new Error('Share credit must be positive');
    acc.activated = true;
    const enc = encodeOutcome(outcomeId, side);
    const coin = outcomeBalanceCoin(enc);
    const cur = acc.shares.get(coin) ?? { total: new BigNumber(0), hold: new BigNumber(0), entryNtl: new BigNumber(0) };
    const px = new BigNumber(entryPx ?? this.outcomes.get(outcomeId)?.yesPx ?? '0.5');
    cur.total = cur.total.plus(count);
    cur.entryNtl = cur.entryNtl.plus(count.times(px));
    acc.shares.set(coin, cur);
  }

  setOutcomeMidPrice(outcomeId: number, yesPx: string): void {
    const def = this.outcomes.get(outcomeId);
    if (!def) throw new Error(`Unknown outcome ${outcomeId}`);
    const clamped = quantizeOutcomePrice(yesPx, 'nearest');
    def.yesPx = clamped;
    const yesCoin = outcomeCoin(encodeOutcome(outcomeId, 0));
    this.onBroadcast?.('l2Book', this.buildL2Book(yesCoin));
  }

  settleOutcome(outcomeId: number, settleFractionSide0: number): void {
    const def = this.outcomes.get(outcomeId);
    if (!def) throw new Error(`Unknown outcome ${outcomeId}`);
    const frac0 = Math.min(1, Math.max(0, settleFractionSide0));
    const frac1 = Math.max(0, 1 - frac0);
    def.settled = true;
    def.settledResolution = {
      outcome: outcomeId,
      settledPx: [String(frac0), String(frac1)],
      winningSide: frac0 >= 0.99 ? 0 : frac0 <= 0.01 ? 1 : undefined,
      settledAt: Date.now()
    };
  }

  getUserRole(address: Address): PerpsUserRole {
    const key = lowerAddr(address);
    if (this.agentToMaster.has(key)) return 'agent';
    const acc = this.accounts.get(key);
    return acc?.activated ? 'user' : 'missing';
  }

  private assertAndBumpNonce(signer: Address, nonce: number): void {
    const prev = this.lastNonceBySigner.get(signer) ?? -1;
    if (!Number.isSafeInteger(nonce) || nonce <= prev) {
      throw new Error(`Invalid or stale nonce ${nonce} <= ${prev} for ${signer}`);
    }
    this.lastNonceBySigner.set(signer, nonce);
  }

  private buildOutcomeMeta(): RawOutcomeMetaResponse {
    const outcomes: RawHip4OutcomeMetaEntry[] = [];
    for (const def of this.outcomes.values()) {
      outcomes.push({
        outcome: def.outcomeId,
        name: def.name,
        description: def.description,
        sideSpecs: def.sideSpecs,
        question: def.questionId,
        settled: def.settled,
        settledNamedOutcome: def.settledNamedOutcome,
        closeTime: def.closeTime
      });
    }
    return {
      outcomes,
      questions: [
        {
          question: 10,
          name: 'Federal Reserve December Rate Decision',
          outcomes: [102, 105, 106]
        }
      ]
    };
  }

  private buildSpotMetaAndAssetCtxs(): RawSpotMetaAndAssetCtxsResponse {
    const tokens: Array<{ name: string; index: number }> = [{ name: 'USDC', index: 0 }];
    const universe: Array<{ name: string; tokens: [number, number]; index: number }> = [];
    const ctxs: RawSpotAssetCtx[] = [];

    let idx = 0;
    for (const def of this.outcomes.values()) {
      const yesCoin = outcomeCoin(encodeOutcome(def.outcomeId, 0));
      const tokenIdx = idx + 1;
      tokens.push({ name: yesCoin, index: tokenIdx });
      const pairName = `${yesCoin}/USDC`;
      universe.push({ name: pairName, tokens: [tokenIdx, 0], index: idx });
      ctxs.push({
        coin: pairName,
        midPx: def.yesPx,
        markPx: def.yesPx,
        prevDayPx: def.prevYesPx,
        dayNtlVlm: def.dayNtlVlm
      });
      idx += 1;
    }

    return [{ tokens, universe }, ctxs];
  }

  buildL2Book(coin: string): L2BookSnapshot {
    const outcomeIdMatch = coin.match(/^#(\d+)$/);
    const enc = outcomeIdMatch ? Number(outcomeIdMatch[1]) : 1010;
    const outcomeId = Math.floor(enc / 10);
    const def = this.outcomes.get(outcomeId);
    const mid = Number(def?.yesPx ?? '0.5');

    const bids: L2BookLevel[] = [];
    const asks: L2BookLevel[] = [];
    for (let i = 0; i < 6; i += 1) {
      const bidRaw = Math.max(0.01, mid - 0.01 * (i + 1));
      const askRaw = Math.min(0.99, mid + 0.01 * (i + 1));
      if (bidRaw < mid && bidRaw > 0) {
        bids.push({ px: quantizeOutcomePrice(bidRaw, 'nearest'), sz: String(50 + i * 35), n: 2 + i });
      }
      if (askRaw > mid && askRaw < 1) {
        asks.push({ px: quantizeOutcomePrice(askRaw, 'nearest'), sz: String(50 + i * 35), n: 2 + i });
      }
    }
    return { coin, time: Date.now(), levels: [bids, asks] };
  }

  private buildCandles(coin: string, interval: CandleInterval, startTime: number, endTime: number): CandleBar[] {
    const outcomeIdMatch = coin.match(/^#(\d+)$/);
    const enc = outcomeIdMatch ? Number(outcomeIdMatch[1]) : 1010;
    const outcomeId = Math.floor(enc / 10);
    const mid = Number(this.outcomes.get(outcomeId)?.yesPx ?? '0.5');
    const stepMs = 3_600_000;
    const count = 16;
    const bars: CandleBar[] = [];
    for (let i = 0; i < count; i += 1) {
      const t = Math.max(startTime, endTime - (count - i) * stepMs);
      const wave = Math.sin(i * 0.6) * 0.03;
      const o = Math.min(0.95, Math.max(0.05, mid - 0.02 + wave));
      const c =
        i === count - 1
          ? Math.min(0.99, Math.max(0.01, mid))
          : Math.min(0.96, Math.max(0.04, o + (i % 2 === 0 ? 0.015 : -0.01)));
      const h = Math.min(0.99, Math.max(o, c) + 0.015);
      const l = Math.max(0.01, Math.min(o, c) - 0.015);
      bars.push({
        t,
        T: t + stepMs - 1,
        s: coin,
        i: interval,
        o: o.toFixed(2),
        c: c.toFixed(2),
        h: h.toFixed(2),
        l: l.toFixed(2),
        v: '4200',
        n: 28
      });
    }
    return bars;
  }

  async handleInfo(body: Record<string, unknown>): Promise<unknown> {
    const type = String(body.type ?? '');
    switch (type) {
      case 'outcomeMeta':
        return this.buildOutcomeMeta();
      case 'outcomeTemplates':
        return this.templates;
      case 'spotMetaAndAssetCtxs':
        return this.buildSpotMetaAndAssetCtxs();
      case 'settledOutcome': {
        const outcomeId = Number(body.outcome);
        return this.outcomes.get(outcomeId)?.settledResolution ?? null;
      }
      case 'l2Book':
        return this.buildL2Book(String(body.coin ?? '#1010'));
      case 'candleSnapshot': {
        const req = (body.req ?? {}) as {
          coin?: string;
          interval?: CandleInterval;
          startTime?: number;
          endTime?: number;
        };
        return this.buildCandles(
          req.coin ?? '#1010',
          req.interval ?? '1h',
          Number(req.startTime ?? 0),
          Number(req.endTime ?? Date.now())
        );
      }
      case 'spotClearinghouseState': {
        const acc = this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
        const balances = [
          {
            coin: 'USDC',
            token: 0,
            total: formatPerpsDecimal(acc.spotUsdc),
            hold: formatPerpsDecimal(acc.spotUsdcHold)
          }
        ];
        for (const [coin, row] of acc.shares.entries()) {
          if (row.total.lte(0)) continue;
          balances.push({
            coin,
            token: 1,
            total: formatPerpsDecimal(row.total),
            hold: formatPerpsDecimal(row.hold),
            ...(row.entryNtl.gt(0) ? { entryNtl: formatPerpsDecimal(row.entryNtl) } : {})
          } as (typeof balances)[number]);
        }
        return { balances } satisfies SpotClearinghouseState;
      }
      case 'clearinghouseState': {
        const acc = this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
        const raw = formatPerpsDecimal(acc.perpRawUsd);
        return {
          marginSummary: { accountValue: raw, totalNtlPos: '0', totalRawUsd: raw, totalMarginUsed: '0' },
          crossMarginSummary: { accountValue: raw, totalNtlPos: '0', totalRawUsd: raw, totalMarginUsed: '0' },
          crossMaintenanceMarginUsed: '0',
          withdrawable: raw,
          assetPositions: [],
          time: Date.now()
        } satisfies ClearinghouseState;
      }
      case 'frontendOpenOrders':
      case 'openOrders':
        return this.getOrCreateAccount(lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000')))
          .openOrders;
      case 'userFillsByTime':
      case 'userFills': {
        const acc = this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
        const startTime = Number(body.startTime ?? 0);
        const endTime = Number(body.endTime ?? Number.MAX_SAFE_INTEGER);
        return acc.fills.filter(f => f.time >= startTime && f.time <= endTime);
      }
      case 'userNonFundingLedgerUpdates': {
        const acc = this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
        const startTime = Number(body.startTime ?? 0);
        const endTime = Number(body.endTime ?? Number.MAX_SAFE_INTEGER);
        return acc.nonFundingLedgerUpdates.filter(u => u.time >= startTime && u.time <= endTime);
      }
      case 'userRole':
        return { role: this.getUserRole(lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))) };
      case 'maxBuilderFee': {
        const acc = this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
        const builder = lowerAddr(String(body.builder ?? '0x0000000000000000000000000000000000000000'));
        return acc.maxBuilderFeeByAddress.get(builder) ?? 0;
      }
      default:
        return {};
    }
  }

  private async resolveMasterForL1(
    action: unknown,
    nonce: number,
    sigHex: Hex,
    vaultAddress?: Address,
    expiresAfter?: number
  ): Promise<{ signer: Address; master: Address }> {
    const { typedData } = hashPerpsL1Action(this.network, action, nonce, vaultAddress, expiresAfter);
    const recovered = lowerAddr(await recoverTypedDataAddress({ ...typedData, signature: sigHex }));
    this.assertAndBumpNonce(recovered, nonce);
    if (this.faults.expireAgentsOnce) {
      this.faults.expireAgentsOnce = false;
      this.agentToMaster.delete(recovered);
      throw new Error('User or API Wallet does not exist');
    }
    const master = this.agentToMaster.get(recovered) ?? recovered;
    if (!this.accounts.get(master)?.activated && !this.agentToMaster.has(recovered)) {
      throw new Error('User or API Wallet does not exist');
    }
    return { signer: recovered, master };
  }

  async handleExchange(body: {
    action: Record<string, unknown>;
    nonce: number;
    signature: { r: Hex; s: Hex; v: number };
    vaultAddress?: Address;
    expiresAfter?: number;
  }): Promise<unknown> {
    if (this.faults.rejectNextWith) {
      const msg = this.faults.rejectNextWith;
      this.faults.rejectNextWith = undefined;
      return { status: 'err', response: msg };
    }

    try {
      const action = body.action;
      const type = String(action?.type ?? '');
      const sigHex = wireSigToHex(body.signature);

      if (type === 'approveAgent') {
        const userAction = action as unknown as HyperliquidUserActionPayload;
        const master = lowerAddr(await recoverPerpsUserActionAddress(this.network, userAction, sigHex));
        this.assertAndBumpNonce(master, body.nonce);
        const acc = this.getOrCreateAccount(master);
        if (!acc.activated) {
          throw new Error('Must deposit before performing actions');
        }
        const agentAddr = lowerAddr(String((action as { agentAddress: string }).agentAddress));
        this.agentToMaster.set(agentAddr, master);
        return { status: 'ok', response: { type: 'default' } };
      }

      if (type === 'usdClassTransfer' || type === 'withdraw3' || type === 'spotSend' || type === 'approveBuilderFee') {
        const userAction = action as unknown as HyperliquidUserActionPayload;
        const master = lowerAddr(await recoverPerpsUserActionAddress(this.network, userAction, sigHex));
        this.assertAndBumpNonce(master, body.nonce);
        const acc = this.getOrCreateAccount(master);
        if (!acc.activated) {
          return { status: 'err', response: 'Must deposit before performing actions' };
        }

        if (userAction.type === 'usdClassTransfer') {
          const amt = new BigNumber(userAction.amount);
          if (amt.lte(0)) return { status: 'err', response: 'Invalid amount' };
          if (userAction.toPerp) {
            const avail = acc.spotUsdc.minus(acc.spotUsdcHold);
            if (avail.lt(amt)) return { status: 'err', response: 'Insufficient spot USDC' };
            acc.spotUsdc = acc.spotUsdc.minus(amt);
            acc.perpRawUsd = acc.perpRawUsd.plus(amt);
          } else {
            if (acc.perpRawUsd.lt(amt)) return { status: 'err', response: 'Insufficient withdrawable perp margin' };
            acc.perpRawUsd = acc.perpRawUsd.minus(amt);
            acc.spotUsdc = acc.spotUsdc.plus(amt);
          }
          return { status: 'ok', response: { type: 'default' } };
        }

        if (userAction.type === 'withdraw3') {
          const gross = new BigNumber(userAction.amount);
          if (gross.lt(2)) return { status: 'err', response: 'Minimum Arbitrum withdrawal is 2 USDC' };
          if (acc.perpRawUsd.lt(gross)) return { status: 'err', response: 'Insufficient withdrawable balance' };
          acc.perpRawUsd = acc.perpRawUsd.minus(gross);
          this.withdrawals.push({
            user: master,
            destination: lowerAddr(userAction.destination),
            grossAmount: formatPerpsDecimal(gross),
            time: userAction.time
          });
          acc.nonFundingLedgerUpdates.push({
            time: userAction.time,
            hash: `0x${this.withdrawals.length.toString(16).padStart(64, '0')}`,
            delta: { type: 'withdraw', usdc: formatPerpsDecimal(gross), fee: '1', nonce: body.nonce }
          });
          return { status: 'ok', response: { type: 'default' } };
        }

        if (userAction.type === 'spotSend') {
          const amt = new BigNumber(userAction.amount);
          const avail = acc.spotUsdc.minus(acc.spotUsdcHold);
          if (amt.lte(0) || avail.lt(amt)) {
            return { status: 'err', response: 'Insufficient spot balance' };
          }
          acc.spotUsdc = acc.spotUsdc.minus(amt);
          this.spotSends.push({
            user: master,
            destination: lowerAddr(userAction.destination),
            token: userAction.token,
            amount: formatPerpsDecimal(amt),
            time: userAction.time
          });
          const destAcc = this.getOrCreateAccount(lowerAddr(userAction.destination));
          destAcc.activated = true;
          destAcc.spotUsdc = destAcc.spotUsdc.plus(amt);
          return { status: 'ok', response: { type: 'default' } };
        }

        if (userAction.type === 'approveBuilderFee') {
          const pct = Number(userAction.maxFeeRate.replace('%', ''));
          const tenths = Math.round(pct * 1000);
          acc.maxBuilderFeeByAddress.set(lowerAddr(userAction.builder), tenths);
          return { status: 'ok', response: { type: 'default' } };
        }
      }

      const { master } = await this.resolveMasterForL1(
        action,
        body.nonce,
        sigHex,
        body.vaultAddress,
        body.expiresAfter
      );
      const acc = this.getOrCreateAccount(master);

      if (type === 'cancel') {
        const cancels = (action.cancels ?? []) as Array<{ a: number; o: number }>;
        const oids = new Set(cancels.map(c => c.o));
        const statuses = cancels.map(c =>
          acc.openOrders.some(o => o.oid === c.o)
            ? 'success'
            : { error: 'Order was never placed, already canceled, or filled' }
        );
        for (const ord of acc.openOrders) {
          if (!oids.has(ord.oid)) continue;
          if (ord.side === 'B' && ord.reservedUsd) {
            acc.spotUsdcHold = BigNumber.max(0, acc.spotUsdcHold.minus(ord.reservedUsd));
          } else if (ord.side === 'A') {
            const parsedAsset = ord.coin.match(/^#(\d+)$/);
            if (parsedAsset) {
              const balCoin = outcomeBalanceCoin(Number(parsedAsset[1]));
              const row = acc.shares.get(balCoin);
              if (row) row.hold = BigNumber.max(0, row.hold.minus(ord.sz));
            }
          }
        }
        acc.openOrders = acc.openOrders.filter(o => !oids.has(o.oid));
        return { status: 'ok', response: { type: 'cancel', data: { statuses } } };
      }

      if (type === 'cancelByCloid') {
        const cancels = (action.cancels ?? []) as Array<{ asset: number; cloid: string }>;
        const cloids = new Set(cancels.map(c => c.cloid.toLowerCase()));
        acc.openOrders = acc.openOrders.filter(o => !o.cloid || !cloids.has(o.cloid.toLowerCase()));
        return { status: 'ok', response: { type: 'cancel', data: { statuses: cancels.map(() => 'success') } } };
      }

      if (type === 'scheduleCancel') {
        return { status: 'ok', response: { type: 'default' } };
      }

      if (type === 'order') {
        const rawOrders = (action.orders ?? []) as Array<{
          a: number;
          b: boolean;
          p: string;
          s: string;
          r: boolean;
          t: { limit?: { tif: string } };
          c?: Hex;
        }>;
        const builderCfg = (action.builder as { f?: number } | undefined) ?? undefined;
        const statuses: Array<Record<string, unknown>> = [];

        for (const ord of rawOrders) {
          if (ord.r !== false) {
            statuses.push({ error: 'HIP-4 orders must set reduceOnly=false' });
            continue;
          }
          const parsed = parseOutcomeAssetId(ord.a);
          if (!parsed) {
            statuses.push({ error: `Unknown outcome asset ${ord.a}` });
            continue;
          }
          const def = this.outcomes.get(parsed.outcomeId);
          if (!def) {
            statuses.push({ error: `Unknown outcome ${parsed.outcomeId}` });
            continue;
          }
          const sharesBn = new BigNumber(ord.s);
          const limitPx = new BigNumber(ord.p);
          if (!sharesBn.isInteger() || sharesBn.lte(0) || limitPx.lte(0) || limitPx.gte(1)) {
            statuses.push({ error: 'Invalid HIP-4 share count or price' });
            continue;
          }

          const tif = ord.t?.limit?.tif ?? 'Gtc';
          const coin = outcomeCoin(parsed.encoding);
          const balCoin = outcomeBalanceCoin(parsed.encoding);
          const midSidePx = parsed.side === 0 ? new BigNumber(def.yesPx) : new BigNumber(1).minus(def.yesPx);
          const shouldFillNow =
            tif === 'Ioc' || tif === 'FrontendMarket' || (ord.b ? limitPx.gte(midSidePx) : limitPx.lte(midSidePx));

          const oid = this.nextOid++;
          const execPx = shouldFillNow
            ? ord.b
              ? BigNumber.min(limitPx, midSidePx)
              : BigNumber.max(limitPx, midSidePx)
            : limitPx;

          if (ord.b) {
            const feeBps = (builderCfg?.f ?? 0) / 10;
            const reserveCost = sharesBn.times(limitPx).times(1 + feeBps / 10_000);
            const availUsd = acc.spotUsdc.minus(acc.spotUsdcHold);
            if (availUsd.lt(reserveCost)) {
              statuses.push({ error: 'Insufficient spot balance' });
              continue;
            }
            if (!shouldFillNow) {
              acc.spotUsdcHold = acc.spotUsdcHold.plus(reserveCost);
              acc.openOrders.push({
                coin,
                side: 'B',
                limitPx: formatPerpsDecimal(limitPx),
                sz: formatPerpsDecimal(sharesBn),
                origSz: formatPerpsDecimal(sharesBn),
                oid,
                timestamp: Date.now(),
                cloid: ord.c,
                reservedUsd: formatPerpsDecimal(reserveCost),
                sideIndex: parsed.side
              });
              statuses.push({ resting: { oid } });
              continue;
            }

            const actualCost = sharesBn.times(execPx).times(1 + feeBps / 10_000);
            acc.spotUsdc = BigNumber.max(0, acc.spotUsdc.minus(actualCost));
            const cur = acc.shares.get(balCoin) ?? {
              total: new BigNumber(0),
              hold: new BigNumber(0),
              entryNtl: new BigNumber(0)
            };
            cur.total = cur.total.plus(sharesBn);
            cur.entryNtl = cur.entryNtl.plus(sharesBn.times(execPx));
            acc.shares.set(balCoin, cur);

            const tid = this.nextTid++;
            acc.fills.unshift({
              coin,
              px: formatPerpsDecimal(execPx),
              sz: formatPerpsDecimal(sharesBn),
              side: 'B',
              time: Date.now(),
              startPosition: formatPerpsDecimal(cur.total.minus(sharesBn)),
              dir: 'Buy',
              closedPnl: '0',
              hash: `0x${tid.toString(16).padStart(64, '0')}`,
              oid,
              crossed: true,
              fee: '0',
              tid
            });
            statuses.push({
              filled: {
                totalSz: formatPerpsDecimal(sharesBn),
                avgPx: formatPerpsDecimal(execPx),
                oid
              }
            });
            continue;
          }

          // Sell shares
          const cur = acc.shares.get(balCoin);
          const availShares = cur ? cur.total.minus(cur.hold) : new BigNumber(0);
          if (!cur || availShares.lt(sharesBn)) {
            statuses.push({ error: 'Insufficient shares available to sell' });
            continue;
          }
          if (!shouldFillNow) {
            cur.hold = cur.hold.plus(sharesBn);
            acc.openOrders.push({
              coin,
              side: 'A',
              limitPx: formatPerpsDecimal(limitPx),
              sz: formatPerpsDecimal(sharesBn),
              origSz: formatPerpsDecimal(sharesBn),
              oid,
              timestamp: Date.now(),
              cloid: ord.c,
              sideIndex: parsed.side
            });
            statuses.push({ resting: { oid } });
            continue;
          }

          const avgEntry = cur.total.gt(0) ? cur.entryNtl.div(cur.total) : execPx;
          const closedPnl = execPx.minus(avgEntry).times(sharesBn);
          cur.entryNtl = BigNumber.max(0, cur.entryNtl.minus(avgEntry.times(sharesBn)));
          cur.total = BigNumber.max(0, cur.total.minus(sharesBn));
          if (cur.total.isZero()) acc.shares.delete(balCoin);
          const proceeds = sharesBn.times(execPx);
          acc.spotUsdc = acc.spotUsdc.plus(proceeds);

          const tid = this.nextTid++;
          acc.fills.unshift({
            coin,
            px: formatPerpsDecimal(execPx),
            sz: formatPerpsDecimal(sharesBn),
            side: 'A',
            time: Date.now(),
            startPosition: formatPerpsDecimal(cur.total.plus(sharesBn)),
            dir: 'Sell',
            closedPnl: formatPerpsDecimal(closedPnl),
            hash: `0x${tid.toString(16).padStart(64, '0')}`,
            oid,
            crossed: true,
            fee: '0',
            tid
          });
          statuses.push({
            filled: {
              totalSz: formatPerpsDecimal(sharesBn),
              avgPx: formatPerpsDecimal(execPx),
              oid
            }
          });
        }

        return { status: 'ok', response: { type: 'order', data: { statuses } } };
      }

      return { status: 'err', response: `Unsupported exchange action type: ${type}` };
    } catch (err) {
      return { status: 'err', response: err instanceof Error ? err.message : String(err) };
    }
  }
}
