import BigNumber from 'bignumber.js';
import { padHex, recoverTypedDataAddress, type Address, type Hex } from 'viem';

import {
  hashPerpsL1Action,
  recoverPerpsUserActionAddress,
  type HyperliquidNetwork,
  type HyperliquidUserActionPayload
} from '../../miden/perps-key/hyperliquid-digest';
import { formatPerpsDecimal } from '../precision';
import type {
  AssetPosition,
  CandleBar,
  CandleInterval,
  ClearinghouseState,
  L2BookSnapshot,
  PerpsAssetCtx,
  PerpsAssetMeta,
  PerpsFundingPayment,
  PerpsNonFundingLedgerUpdate,
  PerpsOpenOrder,
  PerpsUserFill,
  PerpsUserRole,
  SpotClearinghouseState
} from '../types';

interface MockPositionState {
  coin: string;
  szi: BigNumber;
  entryPx: BigNumber;
  leverage: number;
  marginMode: 'cross' | 'isolated';
  isolatedMargin: BigNumber;
}

interface MockUserAccount {
  spotUsdc: BigNumber;
  perpRawUsd: BigNumber;
  positions: Map<string, MockPositionState>;
  leverages: Map<string, { type: 'cross' | 'isolated'; value: number }>;
  openOrders: PerpsOpenOrder[];
  fills: PerpsUserFill[];
  funding: PerpsFundingPayment[];
  nonFundingLedgerUpdates: PerpsNonFundingLedgerUpdate[];
  maxBuilderFeeByAddress: Map<string, number>;
  activated: boolean;
}

export interface MockWithdrawalRecord {
  user: Address;
  destination: Address;
  grossAmount: string;
  feeAmount: string;
  netAmount: string;
  time: number;
}

export interface MockSpotSendRecord {
  user: Address;
  destination: Address;
  token: string;
  amount: string;
  time: number;
}

export interface MockFaultState {
  rateLimitRemaining: number;
  failTimeoutRemaining: number;
  expireAgentsOnce: boolean;
  rejectNextWith?: string;
}

const DEFAULT_UNIVERSE: PerpsAssetMeta[] = [
  { name: 'BTC', szDecimals: 5, maxLeverage: 50 },
  { name: 'ETH', szDecimals: 4, maxLeverage: 50 },
  { name: 'SOL', szDecimals: 2, maxLeverage: 20 }
];

const DEFAULT_MARKS: Record<string, string> = {
  BTC: '95000',
  ETH: '3400',
  SOL: '190'
};

function lowerAddr(addr: string): Address {
  return addr.toLowerCase() as Address;
}

function wireSigToHex(sig: { r: Hex; s: Hex; v: number }): Hex {
  const r = padHex(sig.r, { size: 32 }).slice(2);
  const s = padHex(sig.s, { size: 32 }).slice(2);
  const v = sig.v === 28 ? '1c' : '1b';
  return `0x${r}${s}${v}` as Hex;
}

export class MockHyperliquidExchange {
  readonly universe: PerpsAssetMeta[] = DEFAULT_UNIVERSE.map(u => ({ ...u }));
  readonly marks = new Map<string, string>(Object.entries(DEFAULT_MARKS));
  readonly prevDayMarks = new Map<string, string>([
    ['BTC', '92000'],
    ['ETH', '3300'],
    ['SOL', '185']
  ]);
  readonly accounts = new Map<Address, MockUserAccount>();
  readonly agentToMaster = new Map<Address, Address>();
  readonly lastNonceBySigner = new Map<Address, number>();
  readonly withdrawals: MockWithdrawalRecord[] = [];
  readonly spotSends: MockSpotSendRecord[] = [];
  faults: MockFaultState = {
    rateLimitRemaining: 0,
    failTimeoutRemaining: 0,
    expireAgentsOnce: false
  };

  private nextOid = 1000;
  private nextTid = 5000;
  private onBroadcast?: (channel: string, data: unknown) => void;

  constructor(
    readonly network: HyperliquidNetwork = 'mainnet',
    onBroadcast?: (channel: string, data: unknown) => void
  ) {
    this.onBroadcast = onBroadcast;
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
    this.marks.clear();
    for (const [k, v] of Object.entries(DEFAULT_MARKS)) this.marks.set(k, v);
    this.faults = { rateLimitRemaining: 0, failTimeoutRemaining: 0, expireAgentsOnce: false };
  }

  private getOrCreateAccount(address: Address): MockUserAccount {
    const key = lowerAddr(address);
    let acc = this.accounts.get(key);
    if (!acc) {
      acc = {
        spotUsdc: new BigNumber(0),
        perpRawUsd: new BigNumber(0),
        positions: new Map(),
        leverages: new Map(),
        openOrders: [],
        fills: [],
        funding: [],
        nonFundingLedgerUpdates: [],
        maxBuilderFeeByAddress: new Map(),
        activated: false
      };
      this.accounts.set(key, acc);
    }
    return acc;
  }

  getUserRole(address: Address): PerpsUserRole {
    const key = lowerAddr(address);
    if (this.agentToMaster.has(key)) return 'agent';
    const acc = this.accounts.get(key);
    return acc?.activated ? 'user' : 'missing';
  }

  getSpotBalance(address: Address): string {
    return formatPerpsDecimal(this.getOrCreateAccount(address).spotUsdc);
  }

  creditSpotDeposit(address: Address, usdcAmount: BigNumber.Value): { feeCharged: string; credited: string } {
    const acc = this.getOrCreateAccount(address);
    const gross = new BigNumber(usdcAmount);
    if (gross.lte(0)) throw new Error('Deposit must be positive');
    const fee = acc.activated ? new BigNumber(0) : new BigNumber(1);
    const net = BigNumber.max(0, gross.minus(fee));
    acc.activated = true;
    acc.spotUsdc = acc.spotUsdc.plus(net);
    return { feeCharged: formatPerpsDecimal(fee), credited: formatPerpsDecimal(net) };
  }

  creditPerpBalance(address: Address, usdcAmount: BigNumber.Value): void {
    const acc = this.getOrCreateAccount(address);
    if (!acc.activated) acc.activated = true;
    acc.perpRawUsd = acc.perpRawUsd.plus(usdcAmount);
    acc.nonFundingLedgerUpdates.push({
      time: Date.now(),
      hash: `0x${(acc.nonFundingLedgerUpdates.length + 1).toString(16).padStart(64, '0')}`,
      delta: {
        type: 'deposit',
        usdc: formatPerpsDecimal(usdcAmount)
      }
    });
  }

  setMarkPrice(coin: string, price: string): void {
    this.marks.set(coin, price);
    this.onBroadcast?.('allMids', { mids: Object.fromEntries(this.marks.entries()) });
    this.onBroadcast?.('l2Book', this.buildL2Book(coin));
  }

  setFaults(patch: Partial<MockFaultState>): void {
    this.faults = { ...this.faults, ...patch };
  }

  private assertAndBumpNonce(signer: Address, nonce: number): void {
    const prev = this.lastNonceBySigner.get(signer) ?? -1;
    if (!Number.isSafeInteger(nonce) || nonce <= prev) {
      throw new Error(`Invalid or stale nonce ${nonce} <= ${prev} for ${signer}`);
    }
    this.lastNonceBySigner.set(signer, nonce);
  }

  private assetIndexToCoin(assetIndex: number): string {
    const meta = this.universe[assetIndex];
    if (!meta) throw new Error(`Unknown asset index ${assetIndex}`);
    return meta.name;
  }

  private computeUnrealizedPnl(acc: MockUserAccount): BigNumber {
    let total = new BigNumber(0);
    for (const pos of acc.positions.values()) {
      const mark = new BigNumber(this.marks.get(pos.coin) ?? pos.entryPx);
      total = total.plus(mark.minus(pos.entryPx).times(pos.szi));
    }
    return total;
  }

  private buildClearinghouseState(address: Address): ClearinghouseState {
    const acc = this.getOrCreateAccount(address);
    const assetPositions: AssetPosition[] = [];
    let totalNtl = new BigNumber(0);
    let totalMargin = new BigNumber(0);
    let totalMaint = new BigNumber(0);
    const upnl = this.computeUnrealizedPnl(acc);

    for (const pos of acc.positions.values()) {
      if (pos.szi.isZero()) continue;
      const meta = this.universe.find(u => u.name === pos.coin) ?? { name: pos.coin, szDecimals: 4, maxLeverage: 20 };
      const mark = new BigNumber(this.marks.get(pos.coin) ?? pos.entryPx);
      const ntl = mark.times(pos.szi.abs());
      const marginUsed = pos.marginMode === 'isolated' ? pos.isolatedMargin : ntl.div(pos.leverage);
      const mmr = 1 / (2 * meta.maxLeverage);
      const maint = ntl.times(mmr);
      const posUpnl = mark.minus(pos.entryPx).times(pos.szi);
      const isLong = pos.szi.gt(0);
      const equity = pos.marginMode === 'isolated' ? pos.isolatedMargin : acc.perpRawUsd.plus(upnl);
      const liqOffset = equity.minus(maint).div(pos.szi.abs());
      const liqPx = isLong ? pos.entryPx.minus(liqOffset) : pos.entryPx.plus(liqOffset);

      totalNtl = totalNtl.plus(ntl);
      totalMargin = totalMargin.plus(marginUsed);
      totalMaint = totalMaint.plus(maint);

      assetPositions.push({
        type: 'oneWay',
        position: {
          coin: pos.coin,
          szi: formatPerpsDecimal(pos.szi),
          leverage: {
            type: pos.marginMode,
            value: pos.leverage,
            ...(pos.marginMode === 'isolated' ? { rawUsd: formatPerpsDecimal(pos.isolatedMargin) } : {})
          },
          entryPx: formatPerpsDecimal(pos.entryPx),
          positionValue: formatPerpsDecimal(ntl),
          unrealizedPnl: formatPerpsDecimal(posUpnl),
          returnOnEquity: formatPerpsDecimal(marginUsed.gt(0) ? posUpnl.div(marginUsed) : 0),
          liquidationPx: liqPx.gt(0) ? formatPerpsDecimal(liqPx) : null,
          marginUsed: formatPerpsDecimal(marginUsed),
          maxLeverage: meta.maxLeverage
        }
      });
    }

    const accountValue = acc.perpRawUsd.plus(upnl);
    const withdrawable = BigNumber.max(0, accountValue.minus(totalMargin));

    return {
      marginSummary: {
        accountValue: formatPerpsDecimal(accountValue),
        totalNtlPos: formatPerpsDecimal(totalNtl),
        totalRawUsd: formatPerpsDecimal(acc.perpRawUsd),
        totalMarginUsed: formatPerpsDecimal(totalMargin)
      },
      crossMarginSummary: {
        accountValue: formatPerpsDecimal(accountValue),
        totalNtlPos: formatPerpsDecimal(totalNtl),
        totalRawUsd: formatPerpsDecimal(acc.perpRawUsd),
        totalMarginUsed: formatPerpsDecimal(totalMargin)
      },
      crossMaintenanceMarginUsed: formatPerpsDecimal(totalMaint),
      withdrawable: formatPerpsDecimal(withdrawable),
      assetPositions,
      time: Date.now()
    };
  }

  buildL2Book(coin: string): L2BookSnapshot {
    const mid = new BigNumber(this.marks.get(coin) ?? '100');
    const step = mid.times(0.0005);
    const bids = Array.from({ length: 8 }, (_, i) => ({
      px: formatPerpsDecimal(mid.minus(step.times(i + 1))),
      sz: formatPerpsDecimal(new BigNumber(1.5 + i * 0.7)),
      n: 2 + i
    }));
    const asks = Array.from({ length: 8 }, (_, i) => ({
      px: formatPerpsDecimal(mid.plus(step.times(i + 1))),
      sz: formatPerpsDecimal(new BigNumber(1.2 + i * 0.6)),
      n: 2 + i
    }));
    return { coin, time: Date.now(), levels: [bids, asks] };
  }

  private buildCandles(coin: string, interval: CandleInterval, startTime: number, endTime: number): CandleBar[] {
    const mid = Number(this.marks.get(coin) ?? '100');
    const stepMs = 60_000;
    const bars: CandleBar[] = [];
    const count = 24;
    for (let i = 0; i < count; i += 1) {
      const t = Math.max(startTime, endTime - (count - i) * stepMs);
      const drift = (i - count / 2) * mid * 0.0008;
      const o = mid + drift;
      const c = o + mid * 0.0005 * (i % 2 === 0 ? 1 : -1);
      const h = Math.max(o, c) + mid * 0.001;
      const l = Math.min(o, c) - mid * 0.001;
      bars.push({
        t,
        T: t + stepMs - 1,
        s: coin,
        i: interval,
        o: o.toFixed(2),
        c: c.toFixed(2),
        h: h.toFixed(2),
        l: l.toFixed(2),
        v: '125.4',
        n: 42
      });
    }
    return bars;
  }

  async handleInfo(body: Record<string, unknown>): Promise<unknown> {
    const type = String(body.type ?? '');
    switch (type) {
      case 'metaAndAssetCtxs': {
        const ctxs: PerpsAssetCtx[] = this.universe.map(u => {
          const mark = this.marks.get(u.name) ?? '100';
          const prev = this.prevDayMarks.get(u.name) ?? mark;
          return {
            funding: '0.0000125',
            openInterest: '15000',
            prevDayPx: prev,
            dayNtlVlm: '185000000',
            oraclePx: mark,
            markPx: mark,
            midPx: mark
          };
        });
        return [{ universe: this.universe }, ctxs];
      }
      case 'allMids':
        return Object.fromEntries(this.marks.entries());
      case 'clearinghouseState':
        return this.buildClearinghouseState(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
      case 'spotClearinghouseState': {
        const acc = this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        );
        return {
          balances: [{ coin: 'USDC', token: 0, total: formatPerpsDecimal(acc.spotUsdc), hold: '0' }]
        } satisfies SpotClearinghouseState;
      }
      case 'frontendOpenOrders':
        return this.getOrCreateAccount(lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000')))
          .openOrders;
      case 'userFillsByTime': {
        const startTime = Number(body.startTime ?? 0);
        const endTime = Number(body.endTime ?? Number.MAX_SAFE_INTEGER);
        return this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        ).fills.filter(f => f.time >= startTime && f.time <= endTime);
      }
      case 'userFunding':
        return this.getOrCreateAccount(lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000')))
          .funding;
      case 'userNonFundingLedgerUpdates': {
        const startTime = Number(body.startTime ?? 0);
        const endTime = Number(body.endTime ?? Number.MAX_SAFE_INTEGER);
        return this.getOrCreateAccount(
          lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'))
        ).nonFundingLedgerUpdates.filter(u => u.time >= startTime && u.time <= endTime);
      }
      case 'l2Book':
        return this.buildL2Book(String(body.coin ?? 'BTC'));
      case 'candleSnapshot': {
        const req = (body.req ?? {}) as {
          coin?: string;
          interval?: CandleInterval;
          startTime?: number;
          endTime?: number;
        };
        return this.buildCandles(
          req.coin ?? 'BTC',
          req.interval ?? '15m',
          Number(req.startTime ?? 0),
          Number(req.endTime ?? Date.now())
        );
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
      case 'extraAgents': {
        const user = lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'));
        const list: Array<{ name: string; address: Address; validUntil: number }> = [];
        for (const [agent, master] of this.agentToMaster.entries()) {
          if (master === user) list.push({ name: 'Bread', address: agent, validUntil: Date.now() + 86_400_000 });
        }
        return list;
      }
      case 'activeAssetData': {
        const user = lowerAddr(String(body.user ?? '0x0000000000000000000000000000000000000000'));
        const coin = String(body.coin ?? 'BTC');
        const acc = this.getOrCreateAccount(user);
        const lev = acc.leverages.get(coin) ?? { type: 'cross' as const, value: 10 };
        const ch = this.buildClearinghouseState(user);
        return {
          user,
          coin,
          leverage: lev,
          maxTradeSzs: ['100', '100'],
          availableToTrade: [ch.withdrawable, ch.withdrawable],
          markPx: this.marks.get(coin) ?? '100'
        };
      }
      default:
        return {};
    }
  }

  private async recoverMasterForUserAction(action: HyperliquidUserActionPayload, sigHex: Hex): Promise<Address> {
    const recovered = await recoverPerpsUserActionAddress(this.network, action, sigHex);
    return lowerAddr(recovered);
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
        const master = await this.recoverMasterForUserAction(userAction, sigHex);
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
        const master = await this.recoverMasterForUserAction(userAction, sigHex);
        this.assertAndBumpNonce(master, body.nonce);
        const acc = this.getOrCreateAccount(master);
        if (!acc.activated) {
          return { status: 'err', response: 'Must deposit before performing actions' };
        }

        if (userAction.type === 'usdClassTransfer') {
          const amt = new BigNumber(userAction.amount);
          if (amt.lte(0)) return { status: 'err', response: 'Invalid amount' };
          if (userAction.toPerp) {
            if (acc.spotUsdc.lt(amt)) return { status: 'err', response: 'Insufficient spot USDC' };
            acc.spotUsdc = acc.spotUsdc.minus(amt);
            acc.perpRawUsd = acc.perpRawUsd.plus(amt);
          } else {
            const ch = this.buildClearinghouseState(master);
            if (new BigNumber(ch.withdrawable).lt(amt)) {
              return { status: 'err', response: 'Insufficient withdrawable perp margin' };
            }
            acc.perpRawUsd = acc.perpRawUsd.minus(amt);
            acc.spotUsdc = acc.spotUsdc.plus(amt);
          }
          return { status: 'ok', response: { type: 'default' } };
        }

        if (userAction.type === 'withdraw3') {
          const gross = new BigNumber(userAction.amount);
          if (gross.lt(2)) return { status: 'err', response: 'Minimum Arbitrum withdrawal is 2 USDC' };
          const ch = this.buildClearinghouseState(master);
          if (new BigNumber(ch.withdrawable).lt(gross)) {
            return { status: 'err', response: 'Insufficient withdrawable balance' };
          }
          acc.perpRawUsd = acc.perpRawUsd.minus(gross);
          const net = gross.minus(1);
          this.withdrawals.push({
            user: master,
            destination: lowerAddr(userAction.destination),
            grossAmount: formatPerpsDecimal(gross),
            feeAmount: '1',
            netAmount: formatPerpsDecimal(net),
            time: userAction.time
          });
          acc.nonFundingLedgerUpdates.push({
            time: userAction.time,
            hash: `0x${this.withdrawals.length.toString(16).padStart(64, '0')}`,
            delta: {
              type: 'withdraw',
              usdc: formatPerpsDecimal(gross),
              fee: '1',
              nonce: body.nonce
            }
          });
          return { status: 'ok', response: { type: 'default' } };
        }

        if (userAction.type === 'spotSend') {
          const amt = new BigNumber(userAction.amount);
          if (amt.lte(0) || acc.spotUsdc.lt(amt)) {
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
          // Also credit recipient inside the mock when transferring between test addresses
          const destAcc = this.getOrCreateAccount(lowerAddr(userAction.destination));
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

      // L1 Agent-signed actions
      const { master } = await this.resolveMasterForL1(
        action,
        body.nonce,
        sigHex,
        body.vaultAddress,
        body.expiresAfter
      );
      const acc = this.getOrCreateAccount(master);

      if (type === 'updateLeverage') {
        const coin = this.assetIndexToCoin(Number(action.asset));
        const mode = action.isCross ? 'cross' : 'isolated';
        const lev = Number(action.leverage);
        const existingPos = acc.positions.get(coin);
        if (existingPos && !existingPos.szi.isZero()) {
          if (existingPos.marginMode !== mode) {
            return { status: 'err', response: 'Cannot switch margin mode while a position is open' };
          }
          existingPos.leverage = lev;
        }
        acc.leverages.set(coin, { type: mode, value: lev });
        return { status: 'ok', response: { type: 'default' } };
      }

      if (type === 'updateIsolatedMargin') {
        const coin = this.assetIndexToCoin(Number(action.asset));
        const pos = acc.positions.get(coin);
        if (!pos) return { status: 'err', response: 'No position to adjust margin' };
        const deltaUsd = new BigNumber(Number(action.ntli)).div(1_000_000);
        if (deltaUsd.gt(0)) {
          const ch = this.buildClearinghouseState(master);
          if (new BigNumber(ch.withdrawable).lt(deltaUsd)) {
            return { status: 'err', response: 'Insufficient margin to add' };
          }
          pos.isolatedMargin = pos.isolatedMargin.plus(deltaUsd);
          acc.perpRawUsd = acc.perpRawUsd.minus(deltaUsd);
        } else {
          pos.isolatedMargin = BigNumber.max(0, pos.isolatedMargin.plus(deltaUsd));
          acc.perpRawUsd = acc.perpRawUsd.minus(deltaUsd);
        }
        return { status: 'ok', response: { type: 'default' } };
      }

      if (type === 'cancel') {
        const cancels = (action.cancels ?? []) as Array<{ a: number; o: number }>;
        const oids = new Set(cancels.map(c => c.o));
        const statuses = cancels.map(c =>
          acc.openOrders.some(o => o.oid === c.o)
            ? 'success'
            : { error: 'Order was never placed, already canceled, or filled' }
        );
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
          t: { limit?: { tif: string }; trigger?: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } };
          c?: Hex;
        }>;
        const statuses: Array<Record<string, unknown>> = [];

        for (const ord of rawOrders) {
          const coin = this.assetIndexToCoin(ord.a);
          const mark = new BigNumber(this.marks.get(coin) ?? ord.p);
          const limitPx = new BigNumber(ord.p);
          const sz = new BigNumber(ord.s);
          const oid = this.nextOid++;
          const levCfg = acc.leverages.get(coin) ?? { type: 'cross' as const, value: 10 };
          const curPos = acc.positions.get(coin);
          const deltaSzi = ord.b ? sz : sz.negated();

          if (ord.r) {
            if (!curPos || curPos.szi.isZero() || curPos.szi.gt(0) === deltaSzi.gt(0)) {
              statuses.push({ error: 'Reduce only order would increase position.' });
              continue;
            }
          }

          if (ord.t.trigger) {
            acc.openOrders.push({
              coin,
              side: ord.b ? 'B' : 'A',
              limitPx: ord.p,
              sz: ord.s,
              origSz: ord.s,
              oid,
              timestamp: Date.now(),
              cloid: ord.c,
              reduceOnly: ord.r,
              isTrigger: true,
              triggerPx: ord.t.trigger.triggerPx,
              orderType: ord.t.trigger.tpsl === 'tp' ? 'Take Profit Market' : 'Stop Market'
            });
            statuses.push({ resting: { oid, ...(ord.c ? { cloid: ord.c } : {}) } });
            continue;
          }

          const tif = ord.t.limit?.tif ?? 'Gtc';
          const crossesBook = ord.b ? limitPx.gte(mark) : limitPx.lte(mark);

          if (tif === 'Alo' && crossesBook) {
            statuses.push({ error: 'Order would immediately match (Post only)' });
            continue;
          }

          if (!crossesBook && tif === 'Gtc') {
            acc.openOrders.push({
              coin,
              side: ord.b ? 'B' : 'A',
              limitPx: ord.p,
              sz: ord.s,
              origSz: ord.s,
              oid,
              timestamp: Date.now(),
              cloid: ord.c,
              reduceOnly: ord.r,
              orderType: 'Limit'
            });
            statuses.push({ resting: { oid, ...(ord.c ? { cloid: ord.c } : {}) } });
            continue;
          }

          // Check initial margin before opening/increasing
          const reqMargin = mark.times(sz).div(levCfg.value);
          const ch = this.buildClearinghouseState(master);
          if (!ord.r && new BigNumber(ch.withdrawable).lt(reqMargin)) {
            statuses.push({ error: 'Insufficient margin to open order' });
            continue;
          }

          // Match immediately at mark price (One-Way netting)
          let realizedPnl = new BigNumber(0);
          if (!curPos || curPos.szi.isZero()) {
            acc.positions.set(coin, {
              coin,
              szi: deltaSzi,
              entryPx: mark,
              leverage: levCfg.value,
              marginMode: levCfg.type,
              isolatedMargin: levCfg.type === 'isolated' ? reqMargin : new BigNumber(0)
            });
          } else {
            const sameDir = curPos.szi.gt(0) === deltaSzi.gt(0);
            const nextSzi = curPos.szi.plus(deltaSzi);
            if (sameDir) {
              const absCur = curPos.szi.abs();
              const absAdd = deltaSzi.abs();
              curPos.entryPx = absCur.times(curPos.entryPx).plus(absAdd.times(mark)).div(absCur.plus(absAdd));
              curPos.szi = nextSzi;
            } else {
              const closedAbs = BigNumber.min(curPos.szi.abs(), deltaSzi.abs());
              const sign = curPos.szi.gt(0) ? 1 : -1;
              realizedPnl = mark.minus(curPos.entryPx).times(sign).times(closedAbs);
              acc.perpRawUsd = acc.perpRawUsd.plus(realizedPnl);
              if (nextSzi.isZero()) {
                acc.positions.delete(coin);
              } else {
                const flipped = curPos.szi.gt(0) !== nextSzi.gt(0);
                curPos.szi = nextSzi;
                if (flipped) curPos.entryPx = mark;
              }
            }
          }

          acc.fills.unshift({
            coin,
            px: formatPerpsDecimal(mark),
            sz: formatPerpsDecimal(sz),
            side: ord.b ? 'B' : 'A',
            time: Date.now(),
            startPosition: curPos ? formatPerpsDecimal(curPos.szi) : '0',
            dir: ord.b ? 'Open Long' : 'Close Long',
            closedPnl: formatPerpsDecimal(realizedPnl),
            hash: `0x${(this.nextTid++).toString(16).padStart(64, '0')}`,
            oid,
            crossed: true,
            fee: '0.02',
            tid: this.nextTid++,
            cloid: ord.c
          });

          statuses.push({
            filled: {
              totalSz: formatPerpsDecimal(sz),
              avgPx: formatPerpsDecimal(mark),
              oid,
              ...(ord.c ? { cloid: ord.c } : {})
            }
          });
        }

        this.onBroadcast?.('webData2', {
          clearinghouseState: this.buildClearinghouseState(master),
          openOrders: acc.openOrders
        });
        return { status: 'ok', response: { type: 'order', data: { statuses } } };
      }

      return { status: 'err', response: `Unsupported mock action: ${type}` };
    } catch (err) {
      return {
        status: 'err',
        response: err instanceof Error ? err.message : String(err)
      };
    }
  }
}
