/**
 * Runs each Borrow batch on a local copy of Base or Ethereum, with the builders and the reads of `src/lib/borrow`.
 * It sends no transaction to a live chain. It asks Circle for a price of a burn and Epoch for its public settings.
 * `run.sh` starts the local nodes and runs this file.
 */
import { resolveServiceConfiguration } from '@epoch-protocol/epoch-intents-sdk/dist/services/shared.js';
import {
  type Address,
  type Chain,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  erc20Abi,
  formatEther,
  formatGwei,
  formatUnits,
  type Hex,
  http,
  keccak256,
  maxUint256,
  pad,
  parseAbi,
  parseEther,
  toHex,
  zeroAddress
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base, mainnet } from 'viem/chains';

import { compactDepositCalls } from 'app/templates/EvmConnectModal/relay-fee-estimate';
import { AAVE_ADDRESSES_PROVIDER_ABI, AAVE_ORACLE_ABI, AAVE_POOL_ABI } from 'lib/borrow/abi';
import {
  type BorrowBatch,
  buildAddCalls,
  buildMoreCalls,
  buildOpenCalls,
  buildRepayCalls,
  buildReturnUsdcCalls,
  buildSellCalls,
  buildTakeCalls,
  buildUnwrapCalls
} from 'lib/borrow/batches';
import {
  collateralFor,
  debtWithReserve,
  estimateSale,
  ethToUsdc,
  largestSaleWei,
  minimumSaleUnits,
  roomToFallBps,
  salePrice
} from 'lib/borrow/math';
import { createBorrowClient, readBorrowMarkets, readLoanPositions, readSaleOutput } from 'lib/borrow/reads';
import { TEST_BASE_MARKET, TEST_ETHEREUM_MARKET, testExecutorSource } from 'lib/borrow/testing';
import type { BorrowMarketState, LoanPosition } from 'lib/borrow/types';
import {
  type BatchCall,
  batchDigest,
  batchNonceOf,
  buildFeeCall,
  type CaliburPin,
  encodeExecution,
  isCaliburDelegation
} from 'lib/evm-relay/batch';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';
import { quoteExecutorBurnForBudget } from 'lib/usdcx/executor';

const [chainName = 'base', port = '8701', liveGasPrice = '0', only = ''] = process.argv.slice(2);

const PIN: CaliburPin = {
  address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
  runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
  domainName: 'Calibur',
  domainVersion: '1.0.0'
};
const FEE_TO: Address = '0x00000000000000000000000000000000000fee00';
/** A made-up Miden account. No real account goes to Circle. */
const MIDEN_RECIPIENT: Hex = pad('0xaabbccddeeff00112233445566770100', { size: 32 });
const EPOCH_ALLOCATOR = 'https://mainnet-api.epochprotocol.xyz';
const IRIS = 'https://iris-api.circle.com';

function marketOf(name: string): BorrowMarketConfig {
  switch (name) {
    case 'base':
      return TEST_BASE_MARKET;
    case 'ethereum':
      return TEST_ETHEREUM_MARKET;
    default:
      throw new Error(`Unknown chain ${name}`);
  }
}

const market = marketOf(chainName);
const chain: Chain = market.chainId === base.id ? base : mainnet;
const WETH = market.collateral.contractAddress;
const USDC = market.loan.contractAddress;
const SOURCE: UsdcxExecutorSource = { ...testExecutorSource(market), irisApi: IRIS };

const nodeUrl = `http://127.0.0.1:${port}`;
const transport = http(nodeUrl, { timeout: 60_000 });
const node = createPublicClient({ chain, transport });
const reader = createBorrowClient({ ...chain, rpcUrls: { default: { http: [nodeUrl] } } });
const forkClient = () => reader;
const relayer = privateKeyToAccount(generatePrivateKey());
const relay = createWalletClient({ account: relayer, chain, transport });

async function rpc(method: string, params: readonly unknown[]) {
  const response = await fetch(nodeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  const body = await response.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const setEth = (owner: Address, wei: bigint) => rpc('anvil_setBalance', [owner, toHex(wei)]);
/** USDC keeps its balances in slot 9 on both chains. */
const setUsdc = (owner: Address, units: bigint) =>
  rpc('anvil_setStorageAt', [
    USDC,
    keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, 9n])),
    pad(toHex(units), { size: 32 })
  ]);
async function wait(seconds: number) {
  await rpc('evm_increaseTime', [seconds]);
  await rpc('evm_mine', []);
}

const SOURCE_ABI = parseAbi(['function getSourceOfAsset(address asset) view returns (address)']);
/** Replaces the price source of ETH with code that always answers `price`. */
async function setEthPrice(price: bigint) {
  const provider = await node.readContract({
    address: market.pool,
    abi: AAVE_POOL_ABI,
    functionName: 'ADDRESSES_PROVIDER'
  });
  const oracle = await node.readContract({
    address: provider,
    abi: AAVE_ADDRESSES_PROVIDER_ABI,
    functionName: 'getPriceOracle'
  });
  const source = await node.readContract({
    address: oracle,
    abi: SOURCE_ABI,
    functionName: 'getSourceOfAsset',
    args: [WETH]
  });
  await rpc('anvil_setCode', [source, `0x7f${pad(toHex(price), { size: 32 }).slice(2)}5f5260205ff3`]);
  const now = await node.readContract({
    address: oracle,
    abi: AAVE_ORACLE_ABI,
    functionName: 'getAssetPrice',
    args: [WETH]
  });
  if (now !== price) throw new Error('The price of the fork did not change');
}

/** Waits for the local block before it asks for the receipt. Before that, the node asks the live chain, which refuses. */
async function mined(send: () => Promise<Hex>) {
  const before = await node.getBlockNumber({ cacheTime: 0 });
  const hash = await send();
  while ((await node.getBlockNumber({ cacheTime: 0 })) <= before) await new Promise(done => setTimeout(done, 100));
  return node.getTransactionReceipt({ hash });
}

let scenario = '';
const say = (text: string) => console.log(`[${chainName}] ${scenario}: ${text}`);
function check(ok: boolean, what: string) {
  if (!ok) process.exitCode = 1;
  say(`${ok ? 'PASS' : 'FAIL'} ${what}`);
}
const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;
const eth = (wei: bigint) => `${formatEther(wei)} ETH`;
const near = (a: bigint, b: bigint, difference: bigint) => (a > b ? a - b : b - a) <= difference;
/** The yield of the ETH between two local blocks is less than this. */
const YIELD_WEI = parseEther('0.0000005');

const balanceOf = (token: Address, owner: Address) =>
  node.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });

interface Loan {
  user: ReturnType<typeof privateKeyToAccount>;
  sequence: bigint;
}
const newLoan = (): Loan => ({ user: privateKeyToAccount(generatePrivateKey()), sequence: 0n });

async function positionOf({ user }: Loan): Promise<LoanPosition> {
  const position = (await readLoanPositions([{ key: 'loan', market, address: user.address }], forkClient)).get('loan');
  if (position === undefined) throw new Error('The position read failed');
  return position;
}

async function stateNow(): Promise<BorrowMarketState> {
  // The local node gets its data from a public node, which can be slower than the timeout of the wallet's read.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const state = (await readBorrowMarkets([market], forkClient)).get(market.id);
    if (state !== undefined) return state;
  }
  throw new Error('The market read failed');
}

/** The gas of each batch, and its bytes: Base also charges for them. */
const costs: { name: string; gas: bigint; data: Hex }[] = [];

async function runBatch(loan: Loan, batch: BorrowBatch, name: string) {
  const { user } = loan;
  const feeCall = buildFeeCall({ token: batch.fee.address, recipient: FEE_TO, amount: batch.fee.units });
  const calls = [...batch.calls, feeCall];
  const [block, code, nonce] = await Promise.all([
    node.getBlock(),
    node.getCode({ address: user.address }),
    node.getTransactionCount({ address: user.address })
  ]);
  const envelope = {
    chainId: chain.id,
    evmAddress: user.address,
    executor: relayer.address,
    batchNonce: batchNonceOf(loan.sequence),
    // The salt of Calibur's domain holds the address of the implementation.
    salt: pad(PIN.address, { size: 32 }),
    deadline: block.timestamp + 3600n
  };
  const signature = await user.sign({ hash: batchDigest(PIN, envelope, calls) });
  const data = encodeExecution(envelope, calls, signature);
  const delegated = code !== undefined && isCaliburDelegation(code, PIN);
  const authorizationList = delegated
    ? undefined
    : [await user.signAuthorization({ contractAddress: PIN.address, chainId: chain.id, nonce })];
  const feeBalance = () =>
    batch.fee.address === zeroAddress ? node.getBalance({ address: FEE_TO }) : balanceOf(USDC, FEE_TO);
  const router = () => Promise.all([balanceOf(WETH, market.swapRouter), balanceOf(USDC, market.swapRouter)]);
  const [feeBefore, routerBefore] = await Promise.all([feeBalance(), router()]);
  const receipt = await mined(() =>
    // eslint-disable-next-line no-restricted-syntax -- an EVM transaction to the local node, not a Miden write
    relay.sendTransaction({
      to: user.address,
      data,
      gas: 3_000_000n,
      ...(authorizationList === undefined ? {} : { authorizationList })
    })
  );
  const ok = receipt.status === 'success';
  check(ok, `${name}: ${calls.length} calls with the fee, gas ${receipt.gasUsed}${delegated ? '' : ' (with setup)'}`);
  if (!ok) throw new Error(`${name} reverted`);
  loan.sequence += 1n;
  costs.push({ name, gas: receipt.gasUsed, data });
  const [feeAfter, routerAfter] = await Promise.all([feeBalance(), router()]);
  check(feeAfter - feeBefore === batch.fee.units, `${name}: the relay got its exact fee`);
  check(
    routerAfter[0] === routerBefore[0] && routerAfter[1] === routerBefore[1],
    `${name}: the router holds no WETH and no USDC of the batch`
  );
  const pairs: [Address, Address][] = [
    [WETH, market.pool],
    [WETH, market.swapRouter],
    [USDC, market.pool],
    [USDC, market.swapRouter],
    [USDC, SOURCE.tokenMessengerWithFees]
  ];
  const allowances = await Promise.all(
    pairs.map(([token, spender]) =>
      node.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [user.address, spender] })
    )
  );
  check(
    allowances.every(units => units === 0n),
    `${name}: no allowance stays at the loan address`
  );
}

const USDC_FEE = 50_000n;
const ETH_FEE = parseEther('0.00003');

const burnOf = async ({ user }: Loan, budget: bigint) => ({
  source: SOURCE,
  plan: await quoteExecutorBurnForBudget(budget, SOURCE, MIDEN_RECIPIENT, user.address)
});

/** The calls that put ETH in The Compact, as Epoch's deposit to Miden does. */
async function depositCalls(wei: bigint): Promise<BatchCall[]> {
  const service = await resolveServiceConfiguration({ apiBaseUrl: EPOCH_ALLOCATOR, walletClient: relay }, chain.id);
  const lock = {
    chainId: chain.id,
    compact: service.compactAddress,
    allocator: service.allocatorAddress,
    resetPeriod: service.compactLockResetPeriod,
    scope: service.compactLockScope
  };
  return compactDepositCalls(lock, zeroAddress, wei);
}

/** Opens a loan of `usdcUnits` at 40% of the value of the ETH. */
async function openLoan(usdcUnits: bigint, name = 'open'): Promise<Loan> {
  const loan = newLoan();
  const address = loan.user.address;
  const supplyWei = collateralFor(usdcUnits, await stateNow(), 4000n);
  await setEth(address, supplyWei);
  const burn = await burnOf(loan, usdcUnits - USDC_FEE);
  const batch = buildOpenCalls({ market, address, feeUnits: USDC_FEE, supplyWei, borrowUnits: usdcUnits, burn });
  await runBatch(loan, batch, name);
  const position = await positionOf(loan);
  check(
    near(position.collateralWei, supplyWei, YIELD_WEI) && near(position.debtUnits, usdcUnits, 100n),
    `${name}: ${eth(position.collateralWei)} locked, ${usdc(position.debtUnits)} owed`
  );
  check(
    position.idleEthWei === 0n && position.idleWethWei === 0n && position.idleUsdcUnits <= 1n,
    `${name}: ${usdc(burn.plan.intent.value)} burned for Miden, ${usdc(position.idleUsdcUnits)} stays at the address`
  );
  return loan;
}

const SMALL = 60_000_000n;
const LARGE = 6_000_000_000n;

/** Another person sells the ETH of the loan, as much as Aave permits in one sale. */
async function sellByForce({ user }: Loan, owed: bigint) {
  await setUsdc(relayer.address, owed * 2n);
  await mined(() =>
    relay.writeContract({
      address: USDC,
      abi: erc20Abi,
      functionName: 'approve',
      args: [market.pool, maxUint256],
      gas: 100_000n
    })
  );
  const sale = await mined(() =>
    relay.writeContract({
      address: market.pool,
      abi: parseAbi([
        'function liquidationCall(address collateral, address debt, address user, uint256 debtToCover, bool receiveAToken)'
      ]),
      functionName: 'liquidationCall',
      args: [WETH, USDC, user.address, maxUint256, false],
      gas: 2_000_000n
    })
  );
  if (sale.status !== 'success') throw new Error('The forced sale reverted');
}

/** Lets ETH fall to `partBps` of the sale line, makes one forced sale, and gives what `estimateSale` says for it. */
async function forcedSale(loan: Loan, partBps: bigint) {
  const before = await positionOf(loan);
  const price = (salePrice(before, await stateNow()) * partBps) / 10_000n;
  await setEthPrice(price);
  const estimate = estimateSale(before, await stateNow());
  if (estimate === null) throw new Error('The model gives no sale');
  await sellByForce(loan, before.debtUnits);
  return { before, after: await positionOf(loan), estimate, price };
}

const WETH_ABI = parseAbi([
  'function deposit() payable',
  'function transfer(address to, uint256 amount) returns (bool)'
]);
async function giveWeth(to: Address, wei: bigint) {
  await mined(() =>
    relay.writeContract({ address: WETH, abi: WETH_ABI, functionName: 'deposit', value: wei, gas: 100_000n })
  );
  await mined(() =>
    relay.writeContract({ address: WETH, abi: WETH_ABI, functionName: 'transfer', args: [to, wei], gas: 100_000n })
  );
}

const SCENARIOS: Readonly<Record<string, () => Promise<void>>> = {
  async open() {
    await openLoan(SMALL);
  },
  async more() {
    const loan = await openLoan(SMALL, 'open for more');
    const address = loan.user.address;
    const borrowUnits = 10_000_000n;
    const burn = await burnOf(loan, borrowUnits - USDC_FEE);
    await runBatch(loan, buildMoreCalls({ market, address, feeUnits: USDC_FEE, borrowUnits, burn }), 'more');
    const { debtUnits } = await positionOf(loan);
    check(near(debtUnits, SMALL + borrowUnits, 100n), `the debt is ${usdc(debtUnits)}`);
  },
  async take() {
    const loan = await openLoan(SMALL, 'open for take');
    const address = loan.user.address;
    const before = await positionOf(loan);
    const wei = parseEther('0.005');
    // Some WETH waits at the address. It must come out with the rest.
    const idleWethWei = parseEther('0.001');
    await giveWeth(address, idleWethWei);
    const take = { wei, all: false };
    await runBatch(loan, buildTakeCalls({ market, address, feeUnits: ETH_FEE, take, idleWethWei }), 'take');
    const after = await positionOf(loan);
    check(near(after.collateralWei, before.collateralWei - wei, YIELD_WEI), 'the ETH left Aave');
    check(after.idleWethWei === 0n && after.idleEthWei === wei + idleWethWei - ETH_FEE, `${eth(after.idleEthWei)} out`);
  },
  async sell() {
    const loan = await openLoan(SMALL, 'open for sell');
    const address = loan.user.address;
    const before = await positionOf(loan);
    const sellWei = parseEther('0.01');
    const state = await stateNow();
    const output = await readSaleOutput(market, sellWei, forkClient);
    const minimumUsdcUnits = minimumSaleUnits(sellWei, state);
    say(`the pool gives ${usdc(output)}, the oracle says ${usdc(ethToUsdc(sellWei, state))}`);
    const { collateralWei } = before;
    const input = { market, address, feeUnits: USDC_FEE, sellWei, minimumUsdcUnits, collateralWei, closes: false };
    await runBatch(loan, buildSellCalls(input), 'sell');
    const after = await positionOf(loan);
    check(near(after.debtUnits, before.debtUnits - minimumUsdcUnits + USDC_FEE, 100n), `debt ${usdc(after.debtUnits)}`);
    say(`${usdc(after.idleUsdcUnits)} above the minimum stays at the address`);
  },
  /** A loan in danger: one batch can sell only a part of the ETH, and each batch makes room for the next one. */
  async 'sell-limit'() {
    const loan = await openLoan(SMALL, 'open for the largest sale');
    const address = loan.user.address;
    // 15% of room: the sale line is at 85% of the price.
    await setEthPrice((salePrice(await positionOf(loan), await stateNow()) * 10_000n) / 8_500n);
    for (const name of ['largest sale', 'second largest sale']) {
      const before = await positionOf(loan);
      const state = await stateNow();
      const sellWei = largestSaleWei(before, state);
      const minimumUsdcUnits = minimumSaleUnits(sellWei, state);
      const { collateralWei } = before;
      const input = { market, address, feeUnits: USDC_FEE, sellWei, minimumUsdcUnits, collateralWei, closes: false };
      await runBatch(loan, buildSellCalls(input), name);
      const [room, roomAfter] = [roomToFallBps(before, state), roomToFallBps(await positionOf(loan), state)];
      const part = (sellWei * 10_000n) / collateralWei;
      check(roomAfter > room, `${name}: ${part} bps of the ETH, the room goes from ${room} to ${roomAfter} bps`);
    }
  },
  /** The amounts of the sample that the relayer runs for the fee of a new loan (`SAMPLE_WEI` in `quote.ts`). */
  async sample() {
    const loan = newLoan();
    const address = loan.user.address;
    const supplyWei = parseEther('0.0005');
    await setEth(address, supplyWei);
    const burn = await burnOf(loan, 130_000n);
    const input = { market, address, feeUnits: 1_000n, supplyWei, borrowUnits: 131_000n, burn };
    await runBatch(loan, buildOpenCalls(input), 'sample');
  },
  async 'sell-all'() {
    const loan = await openLoan(SMALL, 'open for sell-all');
    const address = loan.user.address;
    await wait(30 * 86_400);
    const { collateralWei, debtUnits } = await positionOf(loan);
    const minimumUsdcUnits = debtWithReserve(debtUnits, await stateNow());
    // The size that `quoteLoanAction` uses: the live price of the pool and 0.5% more.
    const sample = parseEther('0.04');
    const output = await readSaleOutput(market, sample, forkClient);
    const sellWei = (sample * minimumUsdcUnits * 10_050n) / (output * 10_000n);
    const input = { market, address, feeUnits: ETH_FEE, sellWei, minimumUsdcUnits, collateralWei, closes: true };
    await runBatch(loan, buildSellCalls(input), 'sell all');
    const after = await positionOf(loan);
    check(after.debtUnits === 0n && after.collateralWei === 0n, 'no debt and no ETH stay in Aave');
    check(
      near(after.idleEthWei, collateralWei - sellWei - ETH_FEE, YIELD_WEI),
      `${eth(after.idleEthWei)} and ${usdc(after.idleUsdcUnits)} at the address`
    );
  },
  async repay() {
    const loan = await openLoan(SMALL, 'open for repay');
    const address = loan.user.address;
    const { debtUnits, collateralWei } = await positionOf(loan);
    const availableUnits = 20_000_000n;
    await setUsdc(address, availableUnits);
    const input = { market, address, feeUnits: USDC_FEE, collateralWei, closes: false };
    await runBatch(loan, buildRepayCalls({ ...input, availableUnits }), 'repay a part');
    const after = await positionOf(loan);
    check(near(after.debtUnits, debtUnits - availableUnits + USDC_FEE, 100n), `debt ${usdc(after.debtUnits)}`);
    check(after.idleUsdcUnits === 0n, 'no USDC stays at the address');
    // A part that is more than the debt: Aave takes the debt only.
    await setUsdc(address, 50_000_000n);
    await runBatch(loan, buildRepayCalls({ ...input, availableUnits: 50_000_000n }), 'repay more than the debt');
    const paid = await positionOf(loan);
    check(paid.debtUnits === 0n && paid.collateralWei > 0n, `no debt, ${usdc(paid.idleUsdcUnits)} at the address`);
  },
  async close() {
    const loan = await openLoan(SMALL, 'open for close');
    const address = loan.user.address;
    await wait(30 * 86_400);
    const { debtUnits, collateralWei } = await positionOf(loan);
    const availableUnits = debtWithReserve(debtUnits, await stateNow());
    await setUsdc(address, availableUnits);
    // The money needs time to come from Miden, and the interest grows.
    await wait(86_400);
    const input = { market, address, feeUnits: ETH_FEE, availableUnits, collateralWei, closes: true };
    await runBatch(loan, buildRepayCalls(input), 'repay all and close');
    const after = await positionOf(loan);
    check(after.debtUnits === 0n && after.collateralWei === 0n, 'no debt and no ETH stay in Aave');
    check(after.idleEthWei >= collateralWei - ETH_FEE - 10n, `${eth(after.idleEthWei)} at the address`);
    say(`${usdc(after.idleUsdcUnits)} of the reserve stays at the address`);
    const fee = { address: zeroAddress, decimals: 18, units: ETH_FEE };
    await runBatch(loan, { calls: await depositCalls(after.idleEthWei - ETH_FEE), fee }, 'return');
    check((await positionOf(loan)).idleEthWei === 0n, 'all the ETH left the address');
  },
  async add() {
    const loan = await openLoan(SMALL, 'open for add');
    const address = loan.user.address;
    const before = await positionOf(loan);
    const availableWei = parseEther('0.03');
    await setEth(address, availableWei);
    await runBatch(loan, buildAddCalls({ market, address, feeUnits: ETH_FEE, availableWei }), 'add');
    const after = await positionOf(loan);
    const expected = before.collateralWei + availableWei - ETH_FEE;
    check(near(after.collateralWei, expected, YIELD_WEI), `${eth(after.collateralWei)} locked`);
    check(after.idleEthWei === 0n && after.idleWethWei === 0n, 'no ETH stays at the address');
  },
  async return() {
    const loan = newLoan();
    const address = loan.user.address;
    const [ethWei, wethWei, units] = [parseEther('0.02'), parseEther('0.003'), 5_000_000n];
    await setEth(address, ethWei);
    await giveWeth(address, wethWei);
    await setUsdc(address, units);
    const burn = await burnOf(loan, units - USDC_FEE);
    const usdcInput = { market, address, feeUnits: USDC_FEE, availableUnits: units, burn };
    await runBatch(loan, buildReturnUsdcCalls(usdcInput), 'return the USDC');
    const deposit = await depositCalls(ethWei + wethWei - ETH_FEE);
    const calls = [...buildUnwrapCalls({ market, address, wethWei }), ...deposit];
    const fee = { address: zeroAddress, decimals: 18, units: ETH_FEE };
    await runBatch(loan, { calls, fee }, 'return ETH and WETH');
    const left = await positionOf(loan);
    check(left.idleEthWei === 0n && left.idleWethWei === 0n && left.idleUsdcUnits <= 1n, 'the address is empty');
  },
  async 'forced-sale'() {
    const loan = await openLoan(SMALL, 'open for a sale');
    const address = loan.user.address;
    const { before, after, estimate, price } = await forcedSale(loan, 9_900n);
    say(`ETH at ${formatUnits(price, 8)} USD: the sale took ${eth(before.collateralWei - after.collateralWei)}`);
    check(after.debtUnits === 0n && estimate.whole, 'one sale paid the whole small debt, as the model says');
    check(
      near(after.collateralWei, estimate.leftWei, before.collateralWei / 1_000n),
      `${eth(after.collateralWei)} is left, the model says ${eth(estimate.leftWei)}`
    );
    const take = { wei: after.collateralWei, all: true };
    await runBatch(loan, buildTakeCalls({ market, address, feeUnits: ETH_FEE, take }), 'take after a sale');
    const left = await positionOf(loan);
    check(
      left.collateralWei === 0n && near(left.idleEthWei, after.collateralWei - ETH_FEE, YIELD_WEI),
      `the clean-up brought ${eth(left.idleEthWei)} out of Aave`
    );
  },
  async 'forced-sale-large'() {
    const loan = await openLoan(LARGE, 'open a large loan');
    const { before, after } = await forcedSale(loan, 9_900n);
    const paid = before.debtUnits - after.debtUnits;
    check(near(paid, before.debtUnits / 2n, before.debtUnits / 100n), `one sale paid ${usdc(paid)}: half of the debt`);
  },
  async 'forced-sale-crash'() {
    const loan = await openLoan(LARGE, 'open before a crash');
    const { after, estimate } = await forcedSale(loan, 7_000n);
    check(
      estimate.leftWei === 0n && estimate.leftDebtUnits === 0n,
      'the model says: all the ETH goes, no debt is left'
    );
    check(after.collateralWei <= 2n && after.debtUnits === 0n, 'Aave took all the ETH and wrote off the rest');
  }
};

const GAS_ORACLE_ABI = parseAbi(['function getL1Fee(bytes data) view returns (uint256)']);

/** What each batch costs in USD. Base adds a data fee for the bytes, from its own price contract. */
async function reportCosts() {
  const { ethPrice } = await stateNow();
  const dataFee = async (data: Hex) =>
    chain.id === base.id
      ? node.readContract({
          address: '0x420000000000000000000000000000000000000F',
          abi: GAS_ORACLE_ABI,
          functionName: 'getL1Fee',
          args: [data]
        })
      : 0n;
  const inUsd = (wei: bigint) => (Number(formatEther(wei)) * Number(formatUnits(ethPrice, 8))).toFixed(4);
  const live = BigInt(liveGasPrice);
  const prices = chain.id === base.id ? [] : [50_000_000n, 500_000_000n, 1_000_000_000n, 5_000_000_000n];
  console.log(`[${chainName}] COST gas price now ${formatGwei(live)} gwei, ETH ${formatUnits(ethPrice, 8)} USD`);
  for (const { name, gas, data } of costs) {
    const now = inUsd(gas * live + (await dataFee(data)));
    const others = prices.map(price => `, ${formatGwei(price)} gwei $${inUsd(gas * price)}`);
    console.log(`[${chainName}] COST ${name}: gas ${gas}, now $${now}${others.join('')}`);
  }
}

const picked = only === '' ? Object.keys(SCENARIOS) : only.split(',');
for (const name of picked) {
  scenario = name;
  const run = SCENARIOS[name];
  if (run === undefined) throw new Error(`Unknown scenario ${name}`);
  const snapshot = await rpc('evm_snapshot', []);
  await setEth(relayer.address, parseEther('100'));
  // The relay's fee account exists and has money, so a fee does not pay to create it.
  await setEth(FEE_TO, parseEther('1'));
  await setUsdc(FEE_TO, 1_000_000n);
  try {
    await run();
  } catch (error) {
    check(false, `stopped: ${error instanceof Error ? error.message.slice(0, 600) : String(error)}`);
  }
  // Each scenario starts from the same block, so a changed price does not reach the next one.
  await rpc('evm_revert', [snapshot]);
}
await reportCosts();
process.exit();
