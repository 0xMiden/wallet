import {
  type Address,
  decodeFunctionData,
  erc20Abi,
  type Hex,
  isAddressEqual,
  maxUint256,
  parseEther,
  parseUnits,
  zeroAddress
} from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import { buildExecutorBurnIntent } from 'lib/usdcx/executor';
import { TOKEN_MESSENGER_WITH_FEES_ABI } from 'lib/usdcx/protocol';

import { AAVE_POOL_ABI, SWAP_ROUTER_ABI, WETH_DEPOSIT_ABI } from './abi';
import {
  type BorrowBatch,
  buildAddCalls,
  buildMoreCalls,
  buildOpenCalls,
  buildRepayCalls,
  buildReturnUsdcCalls,
  buildSellCalls,
  buildTakeCalls,
  buildUnwrapCalls,
  burnTotal,
  type BurnTerms,
  MAX_BORROW_CALLS,
  relayFeeAssetOf
} from './batches';
import { TEST_BASE_MARKET, testExecutorSource } from './testing';

const market = TEST_BASE_MARKET;
const { pool, swapRouter } = market;
const WETH = market.collateral.contractAddress;
const USDC = market.loan.contractAddress;
const LOAN: Address = '0x1111111111111111111111111111111111111111';
const owner = { market, address: LOAN };
const usdc = (amount: string) => parseUnits(amount, 6);

const SOURCE = testExecutorSource(market);
const MESSENGER = SOURCE.tokenMessengerWithFees;
const RECIPIENT: Hex = `0x${'ab'.repeat(32)}`;
const CIRCLE_FEE = 24_500n;
const burnOf = (amount: string): BurnTerms => ({
  source: SOURCE,
  plan: {
    intent: buildExecutorBurnIntent(amount, SOURCE, RECIPIENT, LOAN),
    quote: { signedQuote: '0xabcd', feeTotalAmount: CIRCLE_FEE }
  }
});

const ABI = [...AAVE_POOL_ABI, ...SWAP_ROUTER_ABI, ...WETH_DEPOSIT_ABI, ...erc20Abi, ...TOKEN_MESSENGER_WITH_FEES_ABI];
const read = ({ data }: BatchCall) => decodeFunctionData({ abi: ABI, data });
const namesOf = (calls: readonly BatchCall[]) => calls.map(call => read(call).functionName);

/** What each call takes of the last approval of its token. The batch leaves an allowance when something stays. */
function allowancesAfter(calls: readonly BatchCall[]): bigint[] {
  const allowances = new Map<string, bigint>();
  const use = (token: Address, spender: Address, units: bigint) => {
    const key = `${token}:${spender}`.toLowerCase();
    allowances.set(key, (allowances.get(key) ?? 0n) - units);
  };
  for (const call of calls) {
    const { functionName, args } = read(call);
    switch (functionName) {
      case 'approve':
        allowances.set(`${call.to}:${args[0]}`.toLowerCase(), args[1]);
        break;
      case 'supply':
        use(WETH, call.to, args[1]);
        break;
      case 'depositForBurnWithHookAndFees':
        use(USDC, call.to, args[0] + CIRCLE_FEE);
        break;
    }
  }
  return [...allowances.values()];
}

const FEE = 50_000n;
const FEE_WEI = parseEther('0.00003');
const ONE = parseEther('1');
const open = () =>
  buildOpenCalls({ ...owner, feeUnits: FEE, supplyWei: ONE, borrowUnits: usdc('600'), burn: burnOf('599') });
const more = () => buildMoreCalls({ ...owner, feeUnits: FEE, borrowUnits: usdc('10'), burn: burnOf('9') });
const take = (all: boolean, idleWethWei?: bigint) =>
  buildTakeCalls({ ...owner, feeUnits: FEE_WEI, take: { wei: ONE, all }, idleWethWei });
const sell = (closes: boolean) =>
  buildSellCalls({
    ...owner,
    feeUnits: closes ? FEE_WEI : FEE,
    sellWei: parseEther('0.4'),
    minimumUsdcUnits: usdc('700'),
    collateralWei: ONE,
    closes
  });
const repay = (closes: boolean, idleWethWei?: bigint) =>
  buildRepayCalls({
    ...owner,
    feeUnits: closes ? FEE_WEI : FEE,
    availableUnits: usdc('100'),
    collateralWei: ONE,
    closes,
    idleWethWei
  });
const add = () => buildAddCalls({ ...owner, feeUnits: FEE_WEI, availableWei: ONE });
const returnUsdc = () =>
  buildReturnUsdcCalls({ ...owner, feeUnits: FEE, availableUnits: usdc('10'), burn: burnOf('9') });

const SUPPLY = ['deposit', 'approve', 'supply'];
const BURN = ['approve', 'depositForBurnWithHookAndFees'];
const REPAY = ['approve', 'repay', 'approve'];
const TAKE = ['withdraw', 'unwrapWETH9'];

const BATCHES: [string, () => BorrowBatch, string[], Address, bigint][] = [
  ['open', open, [...SUPPLY, 'borrow', ...BURN], USDC, FEE],
  ['more', more, ['borrow', ...BURN], USDC, FEE],
  ['take a part', () => take(false), TAKE, zeroAddress, FEE_WEI],
  ['take all', () => take(true), TAKE, zeroAddress, FEE_WEI],
  ['take with WETH', () => take(false, 5n), ['withdraw', 'transfer', 'unwrapWETH9'], zeroAddress, FEE_WEI],
  ['sell a part', () => sell(false), ['withdraw', 'exactInputSingle', ...REPAY], USDC, FEE],
  ['sell and close', () => sell(true), ['withdraw', 'exactInputSingle', ...REPAY, ...TAKE], zeroAddress, FEE_WEI],
  ['repay a part', () => repay(false), REPAY, USDC, FEE],
  ['repay and close', () => repay(true), [...REPAY, ...TAKE], zeroAddress, FEE_WEI],
  ['add', add, SUPPLY, zeroAddress, FEE_WEI],
  ['return the USDC', returnUsdc, BURN, USDC, FEE]
];

describe.each(BATCHES)('%s', (_name, build, names, feeToken, feeUnits) => {
  it('has the calls in order, and room for the fee call', () => {
    const { calls } = build();
    expect(namesOf(calls)).toEqual(names);
    expect(calls.length).toBeLessThanOrEqual(MAX_BORROW_CALLS);
  });

  it('names its fee', () => {
    const { fee } = build();
    expect(fee).toEqual({ address: feeToken, decimals: feeToken === zeroAddress ? 18 : 6, units: feeUnits });
  });

  it('leaves no allowance', () => {
    expect(allowancesAfter(build().calls).every(units => units === 0n)).toBe(true);
  });

  it('calls only the contracts of the market and Circle', () => {
    const known = [pool, swapRouter, WETH, USDC, MESSENGER];
    expect(build().calls.every(({ to }) => known.some(address => isAddressEqual(address, to)))).toBe(true);
  });
});

it('locks the ETH for the loan address, and borrows at the variable rate', () => {
  const [wrap, , supply, borrow] = open().calls;
  expect(wrap?.value).toBe(ONE);
  expect(supply && read(supply).args).toEqual([expect.stringMatching(new RegExp(WETH, 'i')), ONE, LOAN, 0]);
  const args = borrow && read(borrow).args;
  expect(args?.slice(1)).toEqual([usdc('600'), 2n, 0, LOAN]);
});

it('burns the amount and lets Circle take its fee on top', () => {
  const burn = burnOf('599');
  expect(burnTotal(burn.plan)).toBe(usdc('599') + CIRCLE_FEE);
  const [approve, depositForBurn] = open().calls.slice(-2);
  expect(approve && read(approve).args).toEqual([MESSENGER, usdc('599') + CIRCLE_FEE]);
  expect(depositForBurn?.to).toBe(MESSENGER);
});

it('sends the ETH through the router to the loan address only', () => {
  const [withdraw, transfer, unwrap] = take(false, 5n).calls;
  expect(withdraw && read(withdraw).args?.slice(1)).toEqual([ONE, expect.stringMatching(new RegExp(swapRouter, 'i'))]);
  expect(transfer && read(transfer).args).toEqual([expect.stringMatching(new RegExp(swapRouter, 'i')), 5n]);
  expect(unwrap && read(unwrap).args).toEqual([ONE + 5n, LOAN]);
});

it('takes everything with the largest number, and accepts the rounding of Aave', () => {
  const [withdraw, unwrap] = take(true).calls;
  expect(withdraw && read(withdraw).args?.[1]).toBe(maxUint256);
  expect(unwrap && read(unwrap).args).toEqual([ONE - 10n, LOAN]);
});

it('sells the WETH that the router holds, and never below the minimum', () => {
  const swap = sell(false).calls[1];
  expect(swap && read(swap).args?.[0]).toMatchObject({
    fee: 500,
    recipient: LOAN,
    amountIn: 0n,
    amountOutMinimum: usdc('700'),
    sqrtPriceLimitX96: 0n
  });
});

it('repays what is left after the fee, or the whole debt', () => {
  const amountOf = ({ calls }: BorrowBatch) => calls.map(read).find(call => call.functionName === 'repay')?.args?.[1];
  expect(amountOf(repay(false))).toBe(usdc('100') - FEE);
  expect(amountOf(sell(false))).toBe(usdc('700') - FEE);
  expect(amountOf(repay(true))).toBe(maxUint256);
  expect(amountOf(sell(true))).toBe(maxUint256);
});

it('keeps the fee of an addition out of Aave', () => {
  expect(add().calls[0]?.value).toBe(ONE - FEE_WEI);
});

it('unwraps the WETH of a return', () => {
  const calls = buildUnwrapCalls({ ...owner, wethWei: 7n });
  expect(namesOf(calls)).toEqual(['transfer', 'unwrapWETH9']);
  for (const call of calls) expect(read(call).args).toContain(7n);
});

it('changes only amounts when the fee changes', () => {
  const shape = (units: bigint) =>
    buildRepayCalls({
      ...owner,
      feeUnits: units,
      availableUnits: usdc('100'),
      collateralWei: ONE,
      closes: false
    }).calls.map(call => [call.to, call.data.slice(0, 10), call.data.length]);
  expect(shape(20_000n)).toEqual(shape(61_234n));
});

it('pays in USDC while there is no free ETH', () => {
  expect(relayFeeAssetOf('sell', false, market).address).toBe(USDC);
  expect(relayFeeAssetOf('sell', true, market).address).toBe(zeroAddress);
  expect(relayFeeAssetOf('return', false, market).address).toBe(zeroAddress);
});

describe('wrong inputs', () => {
  it.each<[string, () => unknown]>([
    [
      'a burn that takes the relay fee',
      () => buildMoreCalls({ ...owner, feeUnits: FEE, borrowUnits: usdc('9.05'), burn: burnOf('9') })
    ],
    [
      'a fee that takes all of the ETH',
      () => buildTakeCalls({ ...owner, feeUnits: ONE, take: { wei: ONE, all: false } })
    ],
    [
      'a fee that takes all of the repayment',
      () => buildRepayCalls({ ...owner, feeUnits: FEE, availableUnits: FEE, collateralWei: ONE, closes: false })
    ],
    ['a fee that takes all of the addition', () => buildAddCalls({ ...owner, feeUnits: ONE, availableWei: ONE })],
    ['a fee below zero', () => buildAddCalls({ ...owner, feeUnits: -1n, availableWei: ONE })],
    [
      'a closing sale of all the ETH',
      () =>
        buildSellCalls({ ...owner, feeUnits: 0n, sellWei: ONE, minimumUsdcUnits: 1n, collateralWei: ONE, closes: true })
    ],
    [
      'a sale with no minimum',
      () =>
        buildSellCalls({ ...owner, feeUnits: 0n, sellWei: 1n, minimumUsdcUnits: 0n, collateralWei: ONE, closes: false })
    ],
    ['a return of no WETH', () => buildUnwrapCalls({ ...owner, wethWei: 0n })]
  ])('refuses %s', (_name, build) => {
    expect(build).toThrow(TypeError);
  });

  it('refuses a Circle route of another token', () => {
    const burn = burnOf('9');
    const other = { ...burn, source: { ...SOURCE, usdc: WETH } };
    expect(() => buildMoreCalls({ ...owner, feeUnits: FEE, borrowUnits: usdc('10'), burn: other })).toThrow(TypeError);
  });
});
