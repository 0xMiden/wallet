/**
 * The chain reads of Borrow: the live values of a market, what a loan address holds, and the price of a sale. They use
 * the wallet's RPC of each chain and one multicall per read. They need no wallet, no WASM client and no lock.
 */
import { type Address, type Chain, createPublicClient, http } from 'viem';

import { evmRpcChain } from 'lib/evm/rpc-chain';
import type { BorrowMarketConfig } from 'lib/remote-config/schema';

import {
  AAVE_ADDRESSES_PROVIDER_ABI,
  AAVE_DATA_PROVIDER_ABI,
  AAVE_ORACLE_ABI,
  AAVE_POOL_ABI,
  BALANCE_ABI,
  SWAP_ROUTER_ABI
} from './abi';
import { SALE_POOL_FEE } from './batches';
import { BORROW_ETH_DECIMALS, BORROW_USDC_DECIMALS, BPS, type BorrowMarketState, type LoanPosition } from './types';

const READ_TIMEOUT_MS = 10_000;
/** Aave governance can replace its oracle, so the wallet reads the addresses again after this time. */
const CONTRACTS_TTL_MS = 60 * 60_000;
/** Aave gives rates with 27 decimals. */
const RAY = 1e27;

/** A read-only client of one chain. The fork test gives its own, for its local node. */
export function createBorrowClient(chain: Chain) {
  return createPublicClient({
    chain,
    transport: http(chain.rpcUrls.default.http[0], { timeout: READ_TIMEOUT_MS, retryCount: 1 })
  });
}

export type BorrowClient = ReturnType<typeof createBorrowClient>;
export type BorrowClientFor = (chainId: number) => BorrowClient;

const clients = new Map<string, BorrowClient>();

/** The client of `chainId` on the wallet's RPC. Throws for a chain that the wallet does not know. */
export function borrowClientFor(chainId: number): BorrowClient {
  const chain = evmRpcChain(chainId);
  if (chain === null) throw new Error(`borrow: chain ${chainId} is not supported`);
  const key = `${chainId}:${chain.rpcUrls.default.http[0]}`;
  const known = clients.get(key);
  if (known !== undefined) return known;
  const client = createBorrowClient(chain);
  clients.set(key, client);
  return client;
}

/** The contracts of a market that the pool names. */
interface MarketContracts {
  oracle: Address;
  dataProvider: Address;
  /** The tokens that show the locked ETH and the USDC debt of an address. */
  collateralToken: Address;
  debtToken: Address;
}

type Cached = { at: number; value: Promise<MarketContracts> };
const contractsCache = new WeakMap<BorrowClient, Map<string, Cached>>();

async function readContracts(client: BorrowClient, market: BorrowMarketConfig): Promise<MarketContracts> {
  const provider = await client.readContract({
    address: market.pool,
    abi: AAVE_POOL_ABI,
    functionName: 'ADDRESSES_PROVIDER'
  });
  const [oracle, dataProvider] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: provider, abi: AAVE_ADDRESSES_PROVIDER_ABI, functionName: 'getPriceOracle' },
      { address: provider, abi: AAVE_ADDRESSES_PROVIDER_ABI, functionName: 'getPoolDataProvider' }
    ]
  });
  const data = { address: dataProvider, abi: AAVE_DATA_PROVIDER_ABI };
  const [collateral, loan] = await client.multicall({
    allowFailure: false,
    contracts: [
      { ...data, functionName: 'getReserveTokensAddresses', args: [market.collateral.contractAddress] },
      { ...data, functionName: 'getReserveTokensAddresses', args: [market.loan.contractAddress] }
    ]
  });
  return { oracle, dataProvider, collateralToken: collateral[0], debtToken: loan[2] };
}

/** The contracts of `market`, from memory when they are fresh. Two reads at the same time share one request. */
function contractsOf(client: BorrowClient, market: BorrowMarketConfig): Promise<MarketContracts> {
  const known = contractsCache.get(client) ?? new Map<string, Cached>();
  contractsCache.set(client, known);
  const key = [market.pool, market.collateral.contractAddress, market.loan.contractAddress].join(':').toLowerCase();
  const cached = known.get(key);
  if (cached !== undefined && Date.now() - cached.at < CONTRACTS_TTL_MS) return cached.value;
  const entry: Cached = { at: Date.now(), value: readContracts(client, market) };
  known.set(key, entry);
  entry.value.catch(() => {
    if (known.get(key) === entry) known.delete(key);
  });
  return entry.value;
}

/** The yearly rate with its compound interest, as Aave shows it: 0.0466 is 4.66%. */
const yearlyRate = (ray: bigint) => Math.expm1(Number(ray) / RAY);

const smaller = (a: bigint, b: bigint) => (a < b ? a : b);

/** What a cap leaves. A cap of 0 is no cap. Aave gives a cap in whole tokens. */
const roomUnderCap = (cap: bigint, used: bigint, decimals: number): bigint | null =>
  cap === 0n ? null : smaller(cap * 10n ** BigInt(decimals) - used, cap * 10n ** BigInt(decimals));

async function readMarket(client: BorrowClient, market: BorrowMarketConfig): Promise<BorrowMarketState> {
  const { oracle, dataProvider } = await contractsOf(client, market);
  const weth = market.collateral.contractAddress;
  const usdc = market.loan.contractAddress;
  const data = { address: dataProvider, abi: AAVE_DATA_PROVIDER_ABI };
  const [
    ethPrice,
    usdcPrice,
    collateral,
    loan,
    collateralPaused,
    loanPaused,
    collateralCaps,
    loanCaps,
    collateralReserve,
    loanReserve,
    liquidity
  ] = await client.multicall({
    allowFailure: false,
    batchSize: 0,
    contracts: [
      { address: oracle, abi: AAVE_ORACLE_ABI, functionName: 'getAssetPrice', args: [weth] },
      { address: oracle, abi: AAVE_ORACLE_ABI, functionName: 'getAssetPrice', args: [usdc] },
      { ...data, functionName: 'getReserveConfigurationData', args: [weth] },
      { ...data, functionName: 'getReserveConfigurationData', args: [usdc] },
      { ...data, functionName: 'getPaused', args: [weth] },
      { ...data, functionName: 'getPaused', args: [usdc] },
      { ...data, functionName: 'getReserveCaps', args: [weth] },
      { ...data, functionName: 'getReserveCaps', args: [usdc] },
      { ...data, functionName: 'getReserveData', args: [weth] },
      { ...data, functionName: 'getReserveData', args: [usdc] },
      { ...data, functionName: 'getVirtualUnderlyingBalance', args: [usdc] }
    ]
  });
  const [collateralDecimals, maxLtvBps, liquidationThresholdBps, liquidationBonusBps, , usableAsCollateral] =
    collateral;
  const [loanDecimals, , , , , , borrowingEnabled] = loan;
  if (collateralDecimals !== BigInt(BORROW_ETH_DECIMALS) || loanDecimals !== BigInt(BORROW_USDC_DECIMALS)) {
    throw new Error(`borrow: market ${market.id} names a token with other decimals`);
  }
  if (ethPrice <= 0n || usdcPrice <= 0n || liquidationThresholdBps <= 0n || liquidationBonusBps < BPS) {
    throw new Error(`borrow: market ${market.id} gives no valid price or limit`);
  }
  const borrowRoom = roomUnderCap(loanCaps[0], loanReserve[4], BORROW_USDC_DECIMALS) ?? liquidity;
  const supplyRoom = roomUnderCap(collateralCaps[1], collateralReserve[2], BORROW_ETH_DECIMALS);
  const room = smaller(liquidity, borrowRoom);
  const availableUsdc = room > 0n ? room : 0n;
  const [, , , , , , , , collateralActive, collateralFrozen] = collateral;
  const [, , , , , , , , loanActive, loanFrozen] = loan;
  const open = collateralActive && loanActive && !collateralFrozen && !loanFrozen && !collateralPaused && !loanPaused;
  return {
    market,
    ethPrice,
    usdcPrice,
    maxLtvBps,
    liquidationThresholdBps,
    liquidationPenaltyBps: liquidationBonusBps - BPS,
    borrowRate: yearlyRate(loanReserve[6]),
    supplyRate: yearlyRate(collateralReserve[5]),
    availableUsdc,
    takesLoans:
      open &&
      usableAsCollateral &&
      maxLtvBps > 0n &&
      borrowingEnabled &&
      availableUsdc > 0n &&
      (supplyRoom === null || supplyRoom > 0n),
    readAt: Date.now()
  };
}

/** The live values of each market by its id. A market whose read fails is absent, and does not stop the others. */
export async function readBorrowMarkets(
  markets: readonly BorrowMarketConfig[],
  clientFor: BorrowClientFor = borrowClientFor
): Promise<Map<string, BorrowMarketState>> {
  const states = await Promise.all(
    markets.map(async market => {
      try {
        return await readMarket(clientFor(market.chainId), market);
      } catch (error) {
        console.warn('[borrow] The market read failed', market.id, error);
        return null;
      }
    })
  );
  return new Map(states.flatMap(state => (state === null ? [] : [[state.market.id, state]])));
}

export interface LoanPositionQuery {
  key: string;
  market: BorrowMarketConfig;
  address: Address;
}

interface BalanceCall {
  address: Address;
  abi: typeof BALANCE_ABI;
  functionName: 'balanceOf' | 'getEthBalance';
  args: readonly [Address];
}

const balanceCall = (token: Address, owner: Address): BalanceCall => ({
  address: token,
  abi: BALANCE_ABI,
  functionName: 'balanceOf',
  args: [owner]
});

async function readChainPositions(
  client: BorrowClient,
  queries: readonly LoanPositionQuery[]
): Promise<[string, LoanPosition][]> {
  const multicall3 = client.chain?.contracts?.multicall3?.address;
  if (multicall3 === undefined) throw new Error('borrow: the chain has no multicall contract');
  const loans = await Promise.all(
    queries.map(async query => ({ ...query, contracts: await contractsOf(client, query.market) }))
  );
  const results = await client.multicall({
    allowFailure: true,
    batchSize: 0,
    contracts: loans.flatMap(({ market, address, contracts }): BalanceCall[] => [
      balanceCall(contracts.collateralToken, address),
      balanceCall(contracts.debtToken, address),
      balanceCall(market.collateral.contractAddress, address),
      balanceCall(market.loan.contractAddress, address),
      { address: multicall3, abi: BALANCE_ABI, functionName: 'getEthBalance', args: [address] }
    ])
  });
  const readAt = Date.now();
  return queries.flatMap(({ key }, index): [string, LoanPosition][] => {
    const values = results.slice(index * 5, index * 5 + 5).map(({ result }) => result);
    const [collateralWei, debtUnits, idleWethWei, idleUsdcUnits, idleEthWei] = values;
    if (
      collateralWei === undefined ||
      debtUnits === undefined ||
      idleWethWei === undefined ||
      idleUsdcUnits === undefined ||
      idleEthWei === undefined
    )
      return [];
    return [[key, { collateralWei, debtUnits, idleEthWei, idleWethWei, idleUsdcUnits, readAt }]];
  });
}

/**
 * What each loan address holds, by the key of its query, with one multicall per chain. A position whose read fails is
 * absent: it is never zero. A chain that fails does not stop the others.
 */
export async function readLoanPositions(
  queries: readonly LoanPositionQuery[],
  clientFor: BorrowClientFor = borrowClientFor
): Promise<Map<string, LoanPosition>> {
  const chainIds = [...new Set(queries.map(({ market }) => market.chainId))];
  const positions = await Promise.all(
    chainIds.map(async chainId => {
      const own = queries.filter(({ market }) => market.chainId === chainId);
      try {
        return await readChainPositions(clientFor(chainId), own);
      } catch (error) {
        console.warn('[borrow] The position read failed', chainId, error);
        return [];
      }
    })
  );
  return new Map(positions.flat());
}

/** The number and the time (unix seconds) of the newest block that the node has. */
export async function readChainTip(
  chainId: number,
  clientFor: BorrowClientFor = borrowClientFor
): Promise<{ number: number; timestamp: number }> {
  const { number, timestamp } = await clientFor(chainId).getBlock();
  return { number: Number(number), timestamp: Number(timestamp) };
}

/**
 * USDC that the Uniswap pool gives for this ETH now, its fee included. The read simulates the sale with the native coin
 * from the WETH contract, which always holds ETH, so it needs no funds and no approval.
 */
export async function readSaleOutput(
  market: BorrowMarketConfig,
  sellWei: bigint,
  clientFor: BorrowClientFor = borrowClientFor
): Promise<bigint> {
  const weth = market.collateral.contractAddress;
  const { result } = await clientFor(market.chainId).simulateContract({
    account: weth,
    address: market.swapRouter,
    abi: SWAP_ROUTER_ABI,
    functionName: 'exactInputSingle',
    args: [
      {
        tokenIn: weth,
        tokenOut: market.loan.contractAddress,
        fee: SALE_POOL_FEE,
        recipient: weth,
        amountIn: sellWei,
        amountOutMinimum: 0n,
        sqrtPriceLimitX96: 0n
      }
    ],
    value: sellWei
  });
  return result;
}
