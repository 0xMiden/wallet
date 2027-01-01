import {
  type Address,
  decodeFunctionData,
  encodeFunctionResult,
  type Hex,
  isAddressEqual,
  multicall3Abi,
  numberToHex,
  parseEther,
  parseUnits
} from 'viem';
import { base, mainnet } from 'viem/chains';

import {
  AAVE_ADDRESSES_PROVIDER_ABI,
  AAVE_DATA_PROVIDER_ABI,
  AAVE_ORACLE_ABI,
  AAVE_POOL_ABI,
  BALANCE_ABI,
  SWAP_ROUTER_ABI
} from './abi';
import { createBorrowClient, readBorrowMarkets, readChainTip, readLoanPositions, readSaleOutput } from './reads';
import { TEST_BASE_MARKET, TEST_ETHEREUM_MARKET } from './testing';

interface RpcRequest {
  method: string;
  params: [{ to: Address; data: Hex; value?: Hex; from?: Address }];
}

// The reads run with their real encoding against this answer of a node.
const mockRequest = jest.fn<Promise<Hex>, [string, RpcRequest]>();
jest.mock('viem', () => {
  const actual = jest.requireActual<typeof import('viem')>('viem');
  return {
    ...actual,
    http: (url: string) =>
      actual.custom({ request: (request: RpcRequest) => mockRequest(url, request) }, { retryCount: 0 })
  };
});

const PROVIDER: Address = '0x0000000000000000000000000000000000000b01';
const ORACLE: Address = '0x0000000000000000000000000000000000000b02';
const DATA: Address = '0x0000000000000000000000000000000000000b03';
const A_TOKEN: Address = '0x0000000000000000000000000000000000000b04';
const DEBT_TOKEN: Address = '0x0000000000000000000000000000000000000b05';
const NO_TOKEN: Address = '0x0000000000000000000000000000000000000000';
const LOAN: Address = '0x1111111111111111111111111111111111111111';
const OTHER_LOAN: Address = '0x2222222222222222222222222222222222222222';
const MULTICALL = base.contracts.multicall3.address;
const WETHS = [TEST_BASE_MARKET, TEST_ETHEREUM_MARKET].map(({ collateral }) => collateral.contractAddress);

const ABI = [
  ...AAVE_POOL_ABI,
  ...AAVE_ADDRESSES_PROVIDER_ABI,
  ...AAVE_ORACLE_ABI,
  ...AAVE_DATA_PROVIDER_ABI,
  ...BALANCE_ABI,
  ...SWAP_ROUTER_ABI
];

const usdc = (amount: string) => parseUnits(amount, 6);
const RAY = 10n ** 27n;

/** What the node holds. Each test changes what it needs. */
const healthy = () => ({
  ethPrice: 1600n * 10n ** 8n,
  wethDecimals: 18n,
  bonus: 10_500n,
  frozen: false,
  paused: false,
  borrowingEnabled: true,
  borrowCap: 0n,
  supplyCap: 0n,
  totalDebt: usdc('900'),
  liquidity: usdc('5000'),
  /** Balance reads that fail: `token:owner`. */
  broken: new Set<string>()
});
let node = healthy();

const isWeth = (token: Address) => WETHS.some(weth => isAddressEqual(weth, token));

function balanceIn(token: Address, owner: Address): bigint {
  const scale = isAddressEqual(owner, LOAN) ? 1n : 2n;
  switch (true) {
    case isAddressEqual(token, A_TOKEN):
      return parseEther('1') * scale;
    case isAddressEqual(token, DEBT_TOKEN):
      return usdc('600') * scale;
    case isWeth(token):
      return 3n * scale;
    default:
      return 4n * scale;
  }
}

function answer(to: Address, data: Hex): Hex {
  const call = decodeFunctionData({ abi: ABI, data });
  switch (call.functionName) {
    case 'ADDRESSES_PROVIDER':
      return encodeFunctionResult({ abi: AAVE_POOL_ABI, functionName: 'ADDRESSES_PROVIDER', result: PROVIDER });
    case 'getPriceOracle':
      return encodeFunctionResult({ abi: AAVE_ADDRESSES_PROVIDER_ABI, functionName: 'getPriceOracle', result: ORACLE });
    case 'getPoolDataProvider':
      return encodeFunctionResult({
        abi: AAVE_ADDRESSES_PROVIDER_ABI,
        functionName: 'getPoolDataProvider',
        result: DATA
      });
    case 'getAssetPrice': {
      const result = isWeth(call.args[0]) ? node.ethPrice : 10n ** 8n;
      return encodeFunctionResult({ abi: AAVE_ORACLE_ABI, functionName: 'getAssetPrice', result });
    }
    case 'getReserveTokensAddresses':
      return encodeFunctionResult({
        abi: AAVE_DATA_PROVIDER_ABI,
        functionName: 'getReserveTokensAddresses',
        result: [A_TOKEN, NO_TOKEN, DEBT_TOKEN]
      });
    case 'getReserveConfigurationData': {
      const weth = isWeth(call.args[0]);
      const decimals = weth ? node.wethDecimals : 6n;
      return encodeFunctionResult({
        abi: AAVE_DATA_PROVIDER_ABI,
        functionName: 'getReserveConfigurationData',
        result: [decimals, 8000n, 8300n, node.bonus, 1000n, true, node.borrowingEnabled, false, true, node.frozen]
      });
    }
    case 'getPaused':
      return encodeFunctionResult({ abi: AAVE_DATA_PROVIDER_ABI, functionName: 'getPaused', result: node.paused });
    case 'getReserveCaps':
      return encodeFunctionResult({
        abi: AAVE_DATA_PROVIDER_ABI,
        functionName: 'getReserveCaps',
        result: [node.borrowCap, node.supplyCap]
      });
    case 'getVirtualUnderlyingBalance':
      return encodeFunctionResult({
        abi: AAVE_DATA_PROVIDER_ABI,
        functionName: 'getVirtualUnderlyingBalance',
        result: node.liquidity
      });
    case 'getReserveData': {
      const supplied = parseEther('100');
      const result = [0n, 0n, supplied, 0n, node.totalDebt, RAY / 100n, RAY / 20n, 0n, 0n, RAY, RAY, 0] satisfies [
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        bigint,
        number
      ];
      return encodeFunctionResult({ abi: AAVE_DATA_PROVIDER_ABI, functionName: 'getReserveData', result });
    }
    case 'balanceOf': {
      if (node.broken.has(`${to}:${call.args[0]}`.toLowerCase())) throw new Error('reverted');
      const result = balanceIn(to, call.args[0]);
      return encodeFunctionResult({ abi: BALANCE_ABI, functionName: 'balanceOf', result });
    }
    case 'getEthBalance':
      return encodeFunctionResult({ abi: BALANCE_ABI, functionName: 'getEthBalance', result: 5n });
    case 'exactInputSingle':
      return encodeFunctionResult({
        abi: SWAP_ROUTER_ABI,
        functionName: 'exactInputSingle',
        result: call.args[0].amountIn / 1_000_000_000n
      });
    default:
      throw new Error(`No answer for ${call.functionName}`);
  }
}

function tryAnswer(to: Address, data: Hex): { success: boolean; returnData: Hex } {
  try {
    return { success: true, returnData: answer(to, data) };
  } catch {
    return { success: false, returnData: '0x' };
  }
}

function ethCall(to: Address, data: Hex): Hex {
  if (!isAddressEqual(to, MULTICALL)) return answer(to, data);
  const call = decodeFunctionData({ abi: multicall3Abi, data });
  if (call.functionName !== 'aggregate3') throw new Error('Another multicall function');
  const result = call.args[0].map(({ target, callData }) => tryAnswer(target, callData));
  return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result });
}

const DOWN = 'https://ethereum.down';
/** A new client for each test, so that no test reads the kept contracts of another one. */
function clientsOf(ethereumUrl = 'https://ethereum.test') {
  const at = (chain: typeof base | typeof mainnet, url: string) =>
    createBorrowClient({ ...chain, rpcUrls: { default: { http: [url] } } });
  const clients = { base: at(base, 'https://base.test'), ethereum: at(mainnet, ethereumUrl) };
  return (chainId: number) => (chainId === base.id ? clients.base : clients.ethereum);
}
const requestsTo = (url: string) => mockRequest.mock.calls.filter(([to]) => to === url);

beforeEach(() => {
  node = healthy();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockRequest.mockReset().mockImplementation(async (url, { method, params }) => {
    if (url === DOWN) throw new Error('The node does not answer');
    if (method !== 'eth_call') return numberToHex(0);
    return ethCall(params[0].to, params[0].data);
  });
});
afterEach(() => jest.restoreAllMocks());

describe('readBorrowMarkets', () => {
  const stateOf = async () => (await readBorrowMarkets([TEST_BASE_MARKET], clientsOf())).get(TEST_BASE_MARKET.id);

  it('gives the live values of a market', async () => {
    const state = await stateOf();
    expect(state).toMatchObject({
      market: TEST_BASE_MARKET,
      ethPrice: node.ethPrice,
      usdcPrice: 10n ** 8n,
      maxLtvBps: 8000n,
      liquidationThresholdBps: 8300n,
      liquidationPenaltyBps: 500n,
      availableUsdc: usdc('5000'),
      takesLoans: true
    });
    // 5% and 1% in each year, with the interest on the interest.
    expect(state?.borrowRate).toBeCloseTo(0.05127, 5);
    expect(state?.supplyRate).toBeCloseTo(0.01005, 5);
  });

  it('keeps the borrow cap of the pool', async () => {
    node.borrowCap = 1000n;
    expect((await stateOf())?.availableUsdc).toBe(usdc('100'));
    node.totalDebt = usdc('1200');
    expect(await stateOf()).toMatchObject({ availableUsdc: 0n, takesLoans: false });
  });

  it.each([
    ['is frozen', { frozen: true }],
    ['is paused', { paused: true }],
    ['lends no USDC', { borrowingEnabled: false }],
    ['has no USDC', { liquidity: 0n }],
    ['takes no more ETH', { supplyCap: 100n }]
  ])('takes no loans when the pool %s', async (_name, change) => {
    Object.assign(node, change);
    expect((await stateOf())?.takesLoans).toBe(false);
  });

  it.each([
    ['a price of zero', { ethPrice: 0n }],
    ['other decimals', { wethDecimals: 8n }],
    ['a bonus below 100%', { bonus: 9_000n }]
  ])('gives no state for %s', async (_name, change) => {
    Object.assign(node, change);
    expect(await stateOf()).toBeUndefined();
  });

  it('still gives the other market when one chain fails', async () => {
    const states = await readBorrowMarkets([TEST_ETHEREUM_MARKET, TEST_BASE_MARKET], clientsOf(DOWN));
    expect([...states.keys()]).toEqual([TEST_BASE_MARKET.id]);
  });

  it('keeps the contracts of the market for the next read, but not after a failure', async () => {
    const clientFor = clientsOf();
    await readBorrowMarkets([TEST_BASE_MARKET], clientFor);
    expect(requestsTo('https://base.test')).toHaveLength(4);
    await readBorrowMarkets([TEST_BASE_MARKET], clientFor);
    expect(requestsTo('https://base.test')).toHaveLength(5);

    const retry = clientsOf('https://ethereum.test');
    mockRequest.mockRejectedValueOnce(new Error('The node does not answer'));
    expect((await readBorrowMarkets([TEST_ETHEREUM_MARKET], retry)).size).toBe(0);
    expect((await readBorrowMarkets([TEST_ETHEREUM_MARKET], retry)).size).toBe(1);
  });
});

describe('readLoanPositions', () => {
  const first = { key: 'first', market: TEST_BASE_MARKET, address: LOAN };
  const second = { key: 'second', market: TEST_BASE_MARKET, address: OTHER_LOAN };
  const onEthereum = { key: 'ethereum', market: TEST_ETHEREUM_MARKET, address: LOAN };

  it('gives what each address holds, with one multicall for a chain', async () => {
    const clientFor = clientsOf();
    await readLoanPositions([first], clientFor);
    mockRequest.mockClear();
    const positions = await readLoanPositions([first, second], clientFor);
    expect(mockRequest).toHaveBeenCalledTimes(1);
    expect(positions.get('first')).toMatchObject({
      collateralWei: parseEther('1'),
      debtUnits: usdc('600'),
      idleWethWei: 3n,
      idleUsdcUnits: 4n,
      idleEthWei: 5n
    });
    expect(positions.get('second')).toMatchObject({ collateralWei: parseEther('2'), debtUnits: usdc('1200') });
  });

  it('leaves out a position with a failed part, and never shows it as zero', async () => {
    node.broken.add(`${DEBT_TOKEN}:${LOAN}`.toLowerCase());
    const positions = await readLoanPositions([first, second], clientsOf());
    expect([...positions.keys()]).toEqual(['second']);
  });

  it('still gives the other chain when one chain fails', async () => {
    const positions = await readLoanPositions([onEthereum, first], clientsOf(DOWN));
    expect([...positions.keys()]).toEqual(['first']);
  });

  it('asks nothing for no loans', async () => {
    expect((await readLoanPositions([], clientsOf())).size).toBe(0);
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

it('reads the newest block, with its time in seconds', async () => {
  const getBlock = jest.fn(async () => ({ number: 26_757_000n, timestamp: 1_800_000_000n }));
  const client = Object.assign(createBorrowClient(mainnet), { getBlock });
  expect(await readChainTip(mainnet.id, () => client)).toEqual({ number: 26_757_000, timestamp: 1_800_000_000 });
});

it('reads the price of a sale with the native coin, so it needs no approval', async () => {
  const sellWei = parseEther('0.01');
  expect(await readSaleOutput(TEST_BASE_MARKET, sellWei, clientsOf())).toBe(sellWei / 1_000_000_000n);
  const call = mockRequest.mock.calls.at(-1)?.[1].params[0];
  expect(call?.value).toBe(numberToHex(sellWei));
  expect(call?.from).toBe(TEST_BASE_MARKET.collateral.contractAddress);
});
