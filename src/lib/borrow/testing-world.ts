/**
 * A small chain for the engine tests. It runs the real calls of `batches.ts` for one loan address, as a whole or not at
 * all, and counts where each wei and each USDC unit goes. Epoch, Circle and the relay are simple doubles.
 */
import { type Address, decodeFunctionData, erc20Abi, type Hash, type Hex, maxUint256, zeroAddress } from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import type { RelayJobCheck } from 'lib/evm-relay/submit';
import type { RelayJobRef } from 'lib/evm-relay/types';
import { TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';

import { AAVE_POOL_ABI, SWAP_ROUTER_ABI, WETH_DEPOSIT_ABI } from './abi';
import type { LoanBurn } from './batches';
import type { EthDeposit, EthLock, LockCall } from './eth-return';
import { ethToUsdc } from './math';
import { TEST_BASE_MARKET, testExecutorSource } from './testing';
import type { BorrowMarketState, LoanPosition } from './types';

const COMPACT: Address = '0x00000000000000171ede64904551eedf3c6c9788';
/** The faucet of ETH on Miden has 8 decimals. */
export const WORLD_ETH_FAUCET_DECIMALS = 8;
const TO_MIDEN = 10n ** 10n;
const source = testExecutorSource(TEST_BASE_MARKET);
const MESSENGER = source.tokenMessengerWithFees.toLowerCase();

const COMPACT_DATA = {
  deposit: '0xde',
  enable: '0xe1',
  disable: '0xd1',
  withdraw: '0xf1'
} satisfies Record<'deposit' | LockCall, Hex>;

/** All money of the address, and what left it. */
interface Money {
  eth: bigint;
  weth: bigint;
  usdc: bigint;
  collateral: bigint;
  debt: bigint;
  /** ETH in The Compact. */
  locked: bigint;
  routerWeth: bigint;
  allowance: bigint;
  /** What left the address for good. */
  ethToMiden: bigint;
  ethSold: bigint;
  ethFees: bigint;
  usdcBurned: bigint;
  usdcFees: bigint;
  /** What came in. */
  borrowed: bigint;
  usdcFromSales: bigint;
  repaid: bigint;
}

const NOTHING: Money = {
  eth: 0n,
  weth: 0n,
  usdc: 0n,
  collateral: 0n,
  debt: 0n,
  locked: 0n,
  routerWeth: 0n,
  allowance: 0n,
  ethToMiden: 0n,
  ethSold: 0n,
  ethFees: 0n,
  usdcBurned: 0n,
  usdcFees: 0n,
  borrowed: 0n,
  usdcFromSales: 0n,
  repaid: 0n
};

export interface WorldBatch {
  calls: readonly BatchCall[];
  fee?: { token: Address; amount: bigint };
}

/** What the relay does with the next batch. Each value is used one time. */
export type RelayMood =
  /** The wallet dies after the signature, before the job is stored. */
  | 'dies-unsigned'
  /** The wallet dies after the job is stored, before the POST. */
  | 'dies-unsent'
  /** The relay runs the batch, and the wallet dies before it learns that. */
  | 'dies-sent'
  /** The batch runs, but the relay gives no answer for a while. */
  | 'silent'
  | 'reverts'
  | 'expires';

export class World {
  money: Money = { ...NOTHING };
  ethPrice = 3_000n * 10n ** 8n;
  availableUsdc = 10n ** 15n;
  takesLoans = true;
  feeWei = 2n * 10n ** 13n;
  feeUsdc = 30_000n;
  feeMicroUsd = 30_000n;
  circleFee = 25_000n;
  withdrawal: EthLock['withdrawal'] = { status: 'Disabled' };
  /** Epoch takes at most this much in one trip. 0n means that its route is off. */
  epochLimitWei = 10n ** 24n;
  /** Epoch refuses the intent after the deposit is mined. */
  epochRefusesIntent = false;
  batches: WorldBatch[] = [];
  private jobs = new Map<Hex, RelayJobCheck>();
  private accepted = new Set<string>();
  private serial = 0;

  constructor(
    readonly address: Address,
    private readonly now: () => number
  ) {}

  state(): BorrowMarketState {
    return {
      market: TEST_BASE_MARKET,
      ethPrice: this.ethPrice,
      usdcPrice: 10n ** 8n,
      maxLtvBps: 8_000n,
      liquidationThresholdBps: 8_300n,
      liquidationPenaltyBps: 500n,
      borrowRate: 0.05,
      supplyRate: 0.02,
      availableUsdc: this.availableUsdc,
      takesLoans: this.takesLoans,
      readAt: this.now()
    };
  }

  position(address: Address): LoanPosition {
    const { collateral, debt, eth, weth, usdc } = address === this.address ? this.money : NOTHING;
    return {
      collateralWei: collateral,
      debtUnits: debt,
      idleEthWei: eth,
      idleWethWei: weth,
      idleUsdcUnits: usdc,
      readAt: this.now()
    };
  }

  lock(address: Address): EthLock {
    const config = {
      chainId: TEST_BASE_MARKET.chainId,
      compact: COMPACT,
      allocator: COMPACT,
      resetPeriod: 4,
      scope: 0
    };
    const mine = address === this.address;
    return {
      config,
      id: 77n,
      balance: mine ? this.money.locked : 0n,
      withdrawal: mine ? this.withdrawal : { status: 'Disabled' }
    };
  }

  /** Other people repay `paidUnits` of the debt and take `wei`. */
  forcedSale(wei: bigint, paidUnits: bigint): void {
    this.money.collateral -= wei;
    this.money.debt -= paidUnits;
  }

  burn(budget: bigint): LoanBurn {
    const value = budget - this.circleFee;
    const hash: Hash = `0x${'ab'.repeat(32)}`;
    return {
      source,
      plan: {
        intent: { value, destinationCaller: hash, hookData: '0x' },
        quote: { signedQuote: '0xabcd', feeTotalAmount: this.circleFee }
      },
      expiresAt: Math.floor(this.now() / 1000) + 120
    };
  }

  deposit(wei: bigint): EthDeposit {
    this.serial += 1;
    const nonce = String(1_000 + this.serial);
    const hash: Hash = `0x${nonce.padStart(64, '0')}`;
    const expires = String(Math.floor(this.now() / 1000) + 3_600);
    const compact = { nonce, expires };
    return {
      calls: [{ to: COMPACT, value: wei, data: COMPACT_DATA.deposit }],
      record: {
        wei: wei.toString(),
        ...compact,
        minimumUnits: (wei / TO_MIDEN).toString(),
        faucetId: 'eth-faucet',
        midenDecimals: WORLD_ETH_FAUCET_DECIMALS,
        allocatorUrl: 'https://epoch.test',
        request: {
          chainId: String(TEST_BASE_MARKET.chainId),
          compact: {
            arbiter: COMPACT,
            sponsor: this.address,
            ...compact,
            id: '77',
            lockTag: '0x',
            token: zeroAddress,
            amount: wei.toString(),
            mandate: {
              tokenIn: zeroAddress,
              tokenInAmount: wei.toString(),
              tokenOut: zeroAddress,
              minTokenOut: '0',
              destinationChainId: '0',
              taskType: '0x',
              recipient: this.address
            }
          },
          sponsorSignature: hash,
          isRegisteredOnchain: true,
          witnessTypeString: ''
        }
      }
    };
  }

  lockCall(kind: LockCall): BatchCall {
    return { to: COMPACT, value: 0n, data: COMPACT_DATA[kind] };
  }

  /** Epoch takes the ETH of a mined intent out of the lock. */
  startTrip(nonce: string, wei: bigint): void {
    if (this.money.locked < wei) throw new Error('epoch: nothing in the lock');
    this.money.locked -= wei;
    this.money.ethToMiden += wei;
    this.accepted.add(nonce);
  }

  knowsIntent = (nonce: string): boolean => this.accepted.has(nonce);

  /** Posts a batch. The relay gives the same answer for a job that it knows. */
  post(batch: WorldBatch, outcome: 'runs' | 'reverts' | 'expires' = 'runs'): { ref: RelayJobRef; run: () => void } {
    this.serial += 1;
    const id: Hex = `0x${this.serial.toString(16).padStart(64, '0')}`;
    const ref = { chainId: TEST_BASE_MARKET.chainId, id, deadline: Math.floor(this.now() / 1000) + 110 };
    const run = () => {
      switch (outcome) {
        case 'runs':
          this.execute(batch);
          this.batches.push(batch);
          this.jobs.set(id, { state: 'succeeded', hash: id });
          return;
        case 'reverts':
          this.jobs.set(id, { state: 'reverted', hash: id });
          return;
        case 'expires':
          this.jobs.set(id, { state: 'expired', hash: id });
      }
    };
    return { ref, run };
  }

  check({ id, deadline }: RelayJobRef): RelayJobCheck {
    const known = this.jobs.get(id);
    if (known !== undefined) return known;
    if (this.now() / 1000 > deadline + 120) return { state: 'not-submitted' };
    return { state: 'unknown', cause: new Error('not found') };
  }

  /** The relay forgets its final jobs after a day. */
  forgetJobs(): void {
    this.jobs.clear();
  }

  /** Runs the calls and the fee as a whole. A throw changes nothing. */
  private execute({ calls, fee }: WorldBatch): void {
    const before = { ...this.money };
    const lockBefore = this.withdrawal;
    try {
      calls.forEach(call => this.run(call));
      if (fee !== undefined) this.payFee(fee.token, fee.amount);
      const { eth, weth, usdc, allowance, routerWeth } = this.money;
      if (eth < 0n || weth < 0n || usdc < 0n) throw new Error('revert: not enough money');
      if (allowance !== 0n || routerWeth !== 0n) throw new Error('revert: the batch leaves something open');
    } catch (error) {
      this.money = before;
      this.withdrawal = lockBefore;
      throw error;
    }
  }

  private payFee(token: Address, amount: bigint): void {
    const { money } = this;
    if (token === zeroAddress) {
      money.eth -= amount;
      money.ethFees += amount;
    } else {
      money.usdc -= amount;
      money.usdcFees += amount;
    }
  }

  private run({ to, value, data }: BatchCall): void {
    const { money } = this;
    if (money.eth < value) throw new Error('revert: not enough ETH');
    switch (to.toLowerCase()) {
      case TEST_BASE_MARKET.collateral.contractAddress:
        return value > 0n ? this.wrap(value, data) : this.runWeth(data);
      case TEST_BASE_MARKET.loan.contractAddress:
        return this.runUsdc(data);
      case TEST_BASE_MARKET.pool:
        return this.runPool(data);
      case TEST_BASE_MARKET.swapRouter:
        return this.runRouter(data);
      case MESSENGER:
        return this.runBurn(data);
      case COMPACT:
        return this.runCompact(data, value);
      default:
        throw new Error(`revert: unknown target ${to}`);
    }
  }

  private wrap(value: bigint, data: Hex): void {
    decodeFunctionData({ abi: WETH_DEPOSIT_ABI, data });
    this.money.eth -= value;
    this.money.weth += value;
  }

  private runWeth(data: Hex): void {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
    // An approval of WETH is always used up by the next call, so only the transfer to the router counts here.
    if (functionName !== 'transfer') return;
    this.money.weth -= args[1];
    this.money.routerWeth += args[1];
  }

  private runUsdc(data: Hex): void {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data });
    if (functionName !== 'approve') throw new Error('revert: unexpected USDC call');
    this.money.allowance = args[1];
  }

  private runPool(data: Hex): void {
    const { money } = this;
    const call = decodeFunctionData({ abi: AAVE_POOL_ABI, data });
    switch (call.functionName) {
      case 'supply':
        money.weth -= call.args[1];
        money.collateral += call.args[1];
        return;
      case 'borrow':
        if (call.args[1] > this.availableUsdc) throw new Error('revert: the pool is empty');
        money.usdc += call.args[1];
        money.debt += call.args[1];
        money.borrowed += call.args[1];
        return;
      case 'repay': {
        const units = call.args[1] > money.debt ? money.debt : call.args[1];
        if (units > money.allowance) throw new Error('revert: the allowance is too small');
        money.usdc -= units;
        money.allowance -= units;
        money.debt -= units;
        money.repaid += units;
        return;
      }
      case 'withdraw': {
        if (call.args[1] === maxUint256 && money.debt > 0n) throw new Error('revert: there is a debt');
        const wei = call.args[1] === maxUint256 ? money.collateral : call.args[1];
        if (wei > money.collateral) throw new Error('revert: not enough collateral');
        money.collateral -= wei;
        money.routerWeth += wei;
        return;
      }
      default:
        throw new Error('revert: unexpected pool call');
    }
  }

  private runRouter(data: Hex): void {
    const { money } = this;
    const call = decodeFunctionData({ abi: SWAP_ROUTER_ABI, data });
    const wei = money.routerWeth;
    money.routerWeth = 0n;
    switch (call.functionName) {
      case 'exactInputSingle': {
        const units = (ethToUsdc(wei, this.state()) * 9_990n) / 10_000n;
        if (units < call.args[0].amountOutMinimum) throw new Error('revert: the sale gives too little');
        money.ethSold += wei;
        money.usdc += units;
        money.usdcFromSales += units;
        return;
      }
      case 'unwrapWETH9':
        if (wei < call.args[0]) throw new Error('revert: too little WETH');
        money.eth += wei;
    }
  }

  private runBurn(data: Hex): void {
    decodeFunctionData({ abi: TOKEN_MESSENGER_WITH_FEES_ABI, data });
    const { money } = this;
    money.usdc -= money.allowance;
    money.usdcBurned += money.allowance;
    money.allowance = 0n;
  }

  private runCompact(data: Hex, value: bigint): void {
    const { money } = this;
    switch (data) {
      case COMPACT_DATA.deposit:
        if (this.withdrawal.status !== 'Disabled') throw new Error('revert: a forced withdrawal is on');
        money.eth -= value;
        money.locked += value;
        return;
      case COMPACT_DATA.enable:
        this.withdrawal = { status: 'Pending', withdrawableAt: Math.floor(this.now() / 1000) + 600 };
        return;
      case COMPACT_DATA.disable:
        this.withdrawal = { status: 'Disabled' };
        return;
      case COMPACT_DATA.withdraw: {
        const { status, withdrawableAt = 0 } = this.withdrawal;
        if (status === 'Disabled' || withdrawableAt * 1000 > this.now()) throw new Error('revert: the lock is closed');
        money.eth += money.locked;
        money.locked = 0n;
        return;
      }
      default:
        throw new Error('revert: unexpected lock call');
    }
  }

  /** ETH that the address ever had, wherever it is now. It must never change but for an arrival or a forced sale. */
  ethTotal(): bigint {
    const { eth, weth, collateral, locked, ethToMiden, ethSold, ethFees } = this.money;
    return eth + weth + collateral + locked + ethToMiden + ethSold + ethFees;
  }

  /** The same for USDC: what came in less what left. It must be what is at the address. */
  usdcBalanced(arrived: bigint): boolean {
    const { usdc, borrowed, usdcFromSales, repaid, usdcBurned, usdcFees } = this.money;
    return usdc === arrived + borrowed + usdcFromSales - repaid - usdcBurned - usdcFees;
  }
}
