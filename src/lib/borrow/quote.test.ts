import { type Address, decodeFunctionData, formatUnits, parseEther, parseUnits, zeroAddress } from 'viem';

import { TEST_BRIDGE_CONFIG, TEST_BRIDGE_CONFIG_SNAPSHOT } from 'lib/epoch/testing/bridge-config';
import type { RelayClientOptions, RelayQuoteQuery } from 'lib/evm-relay/client';
import type { RelayFeeEstimate, RelayQuote } from 'lib/evm-relay/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig, RelayConfig } from 'lib/remote-config/schema';
import type { CctpBurnQuote } from 'lib/usdcx/cctp';

import { AAVE_POOL_ABI } from './abi';
import { buildTakeCalls } from './batches';
import { BORROW_EXIT_MAX_FEE_MICRO_USD, debtWithReserve, largestSaleWei, minimumSaleUnits } from './math';
import {
  type BorrowFeeLine,
  BorrowQuoteError,
  isEpochRefusal,
  type LoanActionInput,
  priceBorrowBatch,
  quoteLoanAction,
  quoteLoanBurn,
  quoteLoanReturn,
  quoteOpenLoan,
  readFastEthLimit,
  relayFeeLimitMicroUsd,
  resetBorrowQuotes
} from './quote';
import { TEST_BASE_MARKET, TEST_ETHEREUM_MARKET } from './testing';
import type { BorrowMarketState, LoanPosition } from './types';

let mockSnapshot: BridgeConfigSnapshot;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockSnapshot)
);
jest.mock('lib/usdcx/constant', () => {
  const markets = jest.requireActual<typeof import('./testing')>('./testing');
  return {
    ...jest.requireActual<typeof import('lib/usdcx/constant')>('lib/usdcx/constant'),
    getUsdcxExecutorSource: (chainId: number) =>
      markets.testExecutorSource(
        chainId === markets.TEST_BASE_MARKET.chainId ? markets.TEST_BASE_MARKET : markets.TEST_ETHEREUM_MARKET
      )
  };
});
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: () => `0x${'ab'.repeat(32)}` }));
const mockCircleQuote = jest.fn<Promise<CctpBurnQuote>, [number]>();
jest.mock('lib/usdcx/cctp', () => ({
  ...jest.requireActual<typeof import('lib/usdcx/cctp')>('lib/usdcx/cctp'),
  fetchCctpBurnQuote: (sourceDomain: number) => mockCircleQuote(sourceDomain)
}));

interface EpochSend {
  amount: bigint;
  faucetId: string;
}
const mockEpochOut = jest.fn<Promise<{ amount: string }>, [EpochSend]>();
jest.mock('lib/epoch/epoch-send', () => ({ quoteEpochSendOutput: (input: EpochSend) => mockEpochOut(input) }));
const mockEpochBack = jest.fn<Promise<{ params: { minTokenOut: string } }>, [{ tokenInAmount: string }]>();
jest.mock('lib/epoch/bridge', () => ({
  reviewedEpochMinimum: jest.requireActual<typeof import('lib/epoch/bridge')>('lib/epoch/bridge').reviewedEpochMinimum,
  getEVMToMidenSendQuote: (_sdk: object, input: { tokenInAmount: string }) => mockEpochBack(input)
}));
jest.mock('@epoch-protocol/epoch-intents-sdk', () => ({
  ...jest.requireActual<typeof import('@epoch-protocol/epoch-intents-sdk')>('@epoch-protocol/epoch-intents-sdk'),
  EpochIntentSDK: class {}
}));
jest.mock('lib/epoch/client', () => ({ buildEpochReadOnlyWalletClient: () => ({}) }));
jest.mock('lib/epoch/bridge-in-lock-scan', () => ({
  readCompactLockConfig: async (_url: string, chainId: number) => ({
    chainId,
    compact: '0x00000000000000171ede64904551eeDF3C6C9788',
    allocator: '0xC7a2E29b7ef4543a3e7c50057d83beDfCdE2fb0C',
    resetPeriod: 4,
    scope: 0
  })
}));

const mockRelayQuote = jest.fn<Promise<RelayQuote>, [RelayQuoteQuery, RelayClientOptions | undefined]>();
const mockRelayEstimate = jest.fn<Promise<RelayFeeEstimate>, [RelayQuoteQuery, RelayClientOptions | undefined]>();
jest.mock('lib/evm-relay/client', () => ({
  fetchRelayQuote: (query: RelayQuoteQuery, options?: RelayClientOptions) => mockRelayQuote(query, options),
  fetchRelayEstimate: (query: RelayQuoteQuery, options?: RelayClientOptions) => mockRelayEstimate(query, options)
}));
jest.mock('lib/evm-relay/fee-price', () => ({
  relayFeeTokenPriceMicroUsd: async (_chainId: number, token: Address) =>
    /^0x0+$/.test(token) ? 2_000_000_000n : 1_000_000n
}));
const mockSaleOutput = jest.fn<Promise<bigint>, [BorrowMarketConfig, bigint]>();
const mockChainTip = jest.fn<Promise<{ number: number; timestamp: number }>, [number]>();
jest.mock('./reads', () => ({
  readSaleOutput: (market: BorrowMarketConfig, wei: bigint) => mockSaleOutput(market, wei),
  readChainTip: (chainId: number) => mockChainTip(chainId)
}));

const usdc = (amount: string) => parseUnits(amount, 6);
const ETH_FAUCET = '0x0b372f2735e33e91216d995bf29b91';
const USDC_FAUCET = '0x537c15a622074e91188aa894456c52';
const EXECUTOR: Address = '0x2222222222222222222222222222222222222222';
const FEE_RECIPIENT: Address = '0x2323232323232323232323232323232323232323';
const LOAN: Address = '0x1111111111111111111111111111111111111111';
const ACCOUNT = '0x0123456789abcdef0123456789abcd';
const RELAY_URL = 'https://borrow-relay.test';
const MARKETS = [TEST_BASE_MARKET, TEST_ETHEREUM_MARKET];
const CIRCLE_FEE = 24_500n;
/** The gas that the fee of an estimate pays for. */
const SAMPLE_GAS = 230_000n;

const RELAY: RelayConfig = {
  baseUrl: RELAY_URL,
  executor: EXECUTOR,
  feeRecipient: FEE_RECIPIENT,
  calibur: {
    address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
    runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFee: { l1: 1_000_000, l2: 50_000 }
};

const READ: { state: 'ok' } = { state: 'ok' };
const readToken = (symbol: string, decimals: number, midenFaucetId: string, midenDecimals: number) => ({
  ...READ,
  value: { symbol, decimals, midenFaucetId, midenSymbol: symbol, midenDecimals }
});

/** A document with both markets and a relay of their own. The deposit relay is off. */
function testSnapshot(): BridgeConfigSnapshot {
  const { derived } = TEST_BRIDGE_CONFIG_SNAPSHOT;
  const unread = Object.values(derived?.chains ?? {})[0];
  if (!derived || !unread) throw new Error('The test document has no chain');
  const chainOf = ({ chainId, loan }: BorrowMarketConfig) => {
    const tokens = {
      ETH: { contractAddress: zeroAddress, outputs: [] },
      USDC: { contractAddress: loan.contractAddress, outputs: [] }
    };
    return { chainId, bridges: { epoch: { depositEnabled: true, withdrawalEnabled: true, tokens } } };
  };
  const tokens = { ETH: readToken('ETH', 18, ETH_FAUCET, 8), USDC: readToken('USDC', 6, USDC_FAUCET, 6) };
  return {
    ...TEST_BRIDGE_CONFIG_SNAPSHOT,
    config: {
      ...TEST_BRIDGE_CONFIG,
      supportedEvmChains: Object.fromEntries(MARKETS.map(market => [market.id, chainOf(market)])),
      features: { ...TEST_BRIDGE_CONFIG.features, borrow: true, relayDeposit: false },
      borrow: { markets: MARKETS, relay: RELAY }
    },
    derived: {
      ...derived,
      chains: Object.fromEntries(MARKETS.map(({ chainId }) => [chainId, { ...unread, epoch: { tokens } }]))
    }
  };
}

const stateOf = (market: BorrowMarketConfig): BorrowMarketState => ({
  market,
  ethPrice: parseUnits('2000', 8),
  usdcPrice: parseUnits('1', 8),
  maxLtvBps: 8000n,
  liquidationThresholdBps: 8300n,
  liquidationPenaltyBps: 500n,
  borrowRate: 0.03,
  supplyRate: 0.01,
  availableUsdc: usdc('1000000'),
  takesLoans: true,
  readAt: 1
});
const POSITION: LoanPosition = {
  collateralWei: parseEther('1'),
  debtUnits: usdc('600'),
  idleEthWei: 0n,
  idleWethWei: 0n,
  idleUsdcUnits: 0n,
  readAt: 1
};

class EpochRefusal extends Error {
  readonly code = 'NO_QUOTE_AVAILABLE';
}

/** The fast route takes 0.05% and refuses more than `limitWei` of ETH. */
let limitWei = parseEther('100');
/** What the relay takes for each batch, in USD with 6 decimals. */
let relayMicroUsd = 20_000n;

const relayTerms = ({ chainId, feeToken }: RelayQuoteQuery): RelayFeeEstimate => ({
  chainId,
  token: feeToken,
  recipient: FEE_RECIPIENT,
  // ETH is 2000 USD, so one micro-dollar is 5 * 10^8 wei.
  fee: /^0x0+$/.test(feeToken) ? relayMicroUsd * 500_000_000n : relayMicroUsd,
  gas: SAMPLE_GAS
});

const NOW_SECONDS = 1_800_000_000;
const TIP = 26_757_000;

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_SECONDS * 1000);
  resetBorrowQuotes();
  mockSnapshot = testSnapshot();
  limitWei = parseEther('100');
  relayMicroUsd = 20_000n;
  // Circle gives a time on Base, and a block 14 blocks ahead on Ethereum.
  mockCircleQuote.mockReset().mockImplementation(async domain => ({
    signedQuote: '0xabcd',
    feeTotalAmount: CIRCLE_FEE,
    issuedAt: NOW_SECONDS,
    expiry:
      domain === 0
        ? { mode: 'BLOCK_NUMBER', expiresAtBlock: TIP + 14, blockEstimatedAt: NOW_SECONDS + 168 }
        : { mode: 'TIMESTAMP', expiresAt: NOW_SECONDS + 120 }
  }));
  mockChainTip.mockReset().mockResolvedValue({ number: TIP, timestamp: NOW_SECONDS - 8 });
  mockEpochOut.mockReset().mockImplementation(async ({ amount, faucetId }) => {
    const eth = faucetId === ETH_FAUCET;
    if (eth && amount * 10n ** 10n > limitWei) throw new EpochRefusal('no quote');
    return { amount: formatUnits((amount * 9_995n) / 10_000n, eth ? 8 : 6) };
  });
  mockEpochBack.mockReset().mockImplementation(async ({ tokenInAmount }) => {
    const wei = BigInt(tokenInAmount);
    if (wei > limitWei) throw new EpochRefusal('no quote');
    return { params: { minTokenOut: ((wei * 9_995n) / 10_000n / 10n ** 10n).toString() } };
  });
  mockRelayEstimate.mockReset().mockImplementation(async query => relayTerms(query));
  mockRelayQuote.mockReset().mockImplementation(async query => ({
    ...relayTerms(query),
    sequence: 0n,
    validUntil: NOW_SECONDS + 120,
    signature: '0xabcd'
  }));
  mockSaleOutput.mockReset().mockImplementation(async (_market, wei) => (wei * 1_999n) / 10n ** 12n);
});
afterEach(() => jest.restoreAllMocks());

const openLoan = (market = TEST_BASE_MARKET, usdcUnits = usdc('600')) =>
  quoteOpenLoan({ market, state: stateOf(market), usdcUnits, ltvBps: 3000n, accountId: ACCOUNT, address: LOAN });
const act = (
  kind: LoanActionInput['kind'],
  amount: bigint,
  { market = TEST_BASE_MARKET, ...more }: Partial<LoanActionInput> = {}
) =>
  quoteLoanAction({
    market,
    state: stateOf(market),
    position: POSITION,
    kind,
    amount,
    accountId: ACCOUNT,
    address: LOAN,
    ...more
  });
const goBack = (wei: bigint, usdcUnits: bigint, market = TEST_BASE_MARKET, wethWei?: bigint) =>
  quoteLoanReturn({ market, state: stateOf(market), accountId: ACCOUNT, address: LOAN, wei, wethWei, usdcUnits });

async function failureOf(promise: Promise<unknown>): Promise<BorrowQuoteError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  if (!(error instanceof BorrowQuoteError)) throw new Error(`Expected a BorrowQuoteError: ${String(error)}`);
  return error;
}

const networkLines = (fees: readonly BorrowFeeLine[]) => fees.filter(({ kind }) => kind === 'network');
const unitsOf = (fees: readonly BorrowFeeLine[], kind: BorrowFeeLine['kind'], index = 0) =>
  fees.filter(line => line.kind === kind)[index]?.units ?? 0n;

type Limits = Pick<
  Awaited<ReturnType<typeof openLoan>>,
  'fees' | 'feeLimitMicroUsd' | 'returnFeeLimitMicroUsd' | 'returnParts'
>;
const half = parseEther('0.5');
const WITHOUT_RETURN: [string, (market: BorrowMarketConfig) => Promise<Limits>][] = [
  ['open', market => openLoan(market)],
  ['more', market => act('more', usdc('50'), { market })],
  ['sell a part', market => act('sell', parseEther('0.1'), { market })],
  ['repay a part', market => act('repay', usdc('100'), { market })],
  ['add', market => act('add', half, { market })],
  ['return the USDC', market => goBack(0n, usdc('10'), market)]
];
const WITH_RETURN: [string, (market: BorrowMarketConfig) => Promise<Limits>][] = [
  ['take', market => act('take', parseEther('0.1'), { market })],
  ['repay and close', market => act('repay', 0n, { market, closes: true })],
  ['sell and close', market => act('sell', 0n, { market, closes: true })],
  ['return both', market => goBack(half, usdc('10'), market)]
];

describe.each(MARKETS)('the relay fee in $name', market => {
  it.each(WITHOUT_RETURN)('is the limit that the page shows: %s', async (_name, quote) => {
    const { fees, feeLimitMicroUsd, returnFeeLimitMicroUsd, returnParts } = await quote(market);
    expect(networkLines(fees).map(line => line.microUsd)).toEqual([feeLimitMicroUsd]);
    expect(feeLimitMicroUsd).toBeGreaterThan(relayMicroUsd);
    expect([returnFeeLimitMicroUsd, returnParts]).toEqual([undefined, undefined]);
  });

  it.each(WITH_RETURN)('is the limit that the page shows, also for the way back: %s', async (_name, quote) => {
    const { fees, feeLimitMicroUsd, returnFeeLimitMicroUsd, returnParts } = await quote(market);
    expect(networkLines(fees).map(line => line.microUsd)).toEqual([feeLimitMicroUsd, returnFeeLimitMicroUsd]);
    expect(feeLimitMicroUsd).toBeGreaterThan(relayMicroUsd);
    expect(returnFeeLimitMicroUsd).toBeGreaterThan(relayMicroUsd);
    expect(returnParts).toBe(1);
  });

  it('has one line for the way back of ETH alone', async () => {
    const { fees, feeLimitMicroUsd, returnFeeLimitMicroUsd } = await goBack(half, 0n, market);
    expect(feeLimitMicroUsd).toBe(0n);
    expect(networkLines(fees).map(line => line.microUsd)).toEqual([returnFeeLimitMicroUsd]);
  });

  it('adds the margin of the chain, and sums all lines', async () => {
    const { fees, feesMicroUsd, feeLimitMicroUsd } = await openLoan(market);
    expect(feeLimitMicroUsd).toBe(market === TEST_BASE_MARKET ? 25_000n : 30_000n);
    expect(feesMicroUsd).toBe(fees.reduce((sum, { microUsd }) => sum + microUsd, 0n));
  });
});

describe('the amounts hold when the relay takes its maximum', () => {
  it('open', async () => {
    const quote = await openLoan();
    expect(quote.receive.expected).toBe(usdc('600') - unitsOf(quote.fees, 'network') - CIRCLE_FEE);
    expect(quote.receive.minimum).toBe(quote.receive.expected - CIRCLE_FEE);
    expect(quote.position).toMatchObject({ collateralWei: quote.send.minimum, debtUnits: usdc('600') });
    expect(quote.send.minimum).toBe(parseEther('1'));
    expect(quote.send.expected).toBeGreaterThanOrEqual(quote.send.minimum);
    expect(quote.send.units).toBeGreaterThan(quote.send.expected);
  });

  it('more', async () => {
    const quote = await act('more', usdc('50'));
    expect(quote.receiveUsdc?.expected).toBe(usdc('50') - unitsOf(quote.fees, 'network') - CIRCLE_FEE);
    expect(quote.position.debtUnits).toBe(usdc('650'));
  });

  it('add', async () => {
    const quote = await act('add', half);
    const locked = (quote.send?.minimum ?? 0n) - unitsOf(quote.fees, 'network');
    expect(quote.position.collateralWei).toBe(POSITION.collateralWei + locked);
  });

  it('repay a part', async () => {
    const quote = await act('repay', usdc('100'));
    expect(quote.send?.minimum).toBe(usdc('100') + unitsOf(quote.fees, 'network'));
    expect(quote.position).toMatchObject({ debtUnits: usdc('500'), idleUsdcUnits: 0n });
  });

  it('repay a part with USDC that is at the address', async () => {
    const position = { ...POSITION, idleUsdcUnits: usdc('200') };
    const quote = await act('repay', usdc('100'), { position });
    expect(quote.send).toBeUndefined();
    expect(quote.position.idleUsdcUnits).toBe(usdc('100') - unitsOf(quote.fees, 'network'));
  });

  it('sell a part', async () => {
    const quote = await act('sell', parseEther('0.1'));
    const minimum = quote.sale?.minimumUsdcUnits ?? 0n;
    expect(minimum).toBeGreaterThanOrEqual(minimumSaleUnits(parseEther('0.1'), stateOf(TEST_BASE_MARKET)));
    expect(quote.position.debtUnits).toBe(usdc('600') - minimum + unitsOf(quote.fees, 'network'));
  });

  it('take', async () => {
    const quote = await act('take', parseEther('0.1'));
    const sent = parseEther('0.1') - unitsOf(quote.fees, 'network') - unitsOf(quote.fees, 'network', 1);
    expect(quote.receiveEth?.expected).toBe((sent * 9_995n) / 10_000n);
  });

  it('repay and close, with the reserve for the interest', async () => {
    const quote = await act('repay', 0n, { closes: true });
    expect(quote.send?.minimum).toBe(debtWithReserve(usdc('600'), stateOf(TEST_BASE_MARKET)));
    expect(quote.position).toMatchObject({ collateralWei: 0n, debtUnits: 0n });
    expect(quote.receiveEth?.minimum).toBeLessThan(quote.receiveEth?.expected ?? 0n);
  });

  it('sell and close, with a sale that pays the whole debt', async () => {
    const quote = await act('sell', 0n, { closes: true });
    const { sellWei = 0n, minimumUsdcUnits = 0n } = quote.sale ?? {};
    expect(minimumUsdcUnits).toBe(debtWithReserve(usdc('600'), stateOf(TEST_BASE_MARKET)));
    expect((sellWei * 1_999n) / 10n ** 12n).toBeGreaterThan(minimumUsdcUnits);
    expect(quote.receiveEth?.expected).toBeLessThan(POSITION.collateralWei - sellWei);
  });
});

describe('a relay fee that is too high', () => {
  it('stops a new loan at the limit of the document, and names the fee', async () => {
    relayMicroUsd = 60_000n;
    const error = await failureOf(openLoan());
    expect(error).toMatchObject({ code: 'fee-too-high', fee: { microUsd: 60_000n, limitMicroUsd: 50_000n } });
  });

  it('lets a loan be saved at that fee, and says that it is more than usual', async () => {
    expect((await act('add', half)).aboveUsualFee).toBe(false);
    resetBorrowQuotes();
    relayMicroUsd = 60_000n;
    expect((await act('add', half)).aboveUsualFee).toBe(true);
  });

  it('stops the other operations at their own limit, and never shows more than it', async () => {
    relayMicroUsd = 900_000n;
    expect((await act('repay', usdc('100'))).feeLimitMicroUsd).toBe(BORROW_EXIT_MAX_FEE_MICRO_USD.l2);
    resetBorrowQuotes();
    relayMicroUsd = 1_000_001n;
    expect((await failureOf(act('repay', usdc('100')))).code).toBe('fee-too-high');
    expect((await act('repay', usdc('100'), { market: TEST_ETHEREUM_MARKET })).aboveUsualFee).toBe(true);
  });

  it('has one limit for each chain and operation', () => {
    const onBase = { chainId: 8453, maxFeeMicroUsd: 50_000 };
    const onEthereum = { chainId: 1, maxFeeMicroUsd: 1_000_000 };
    expect(relayFeeLimitMicroUsd('open', onBase)).toBe(50_000n);
    expect(relayFeeLimitMicroUsd('more', onEthereum)).toBe(1_000_000n);
    expect(relayFeeLimitMicroUsd('repay', onBase)).toBe(1_000_000n);
    expect(relayFeeLimitMicroUsd('return', onEthereum)).toBe(50_000_000n);
    expect(relayFeeLimitMicroUsd('take', { ...onBase, maxFeeMicroUsd: 2_000_000 })).toBe(2_000_000n);
  });
});

describe('the relay of the loans', () => {
  it('gives the quote of a repayment while the deposit relay is off', async () => {
    expect(mockSnapshot.config?.features.relayDeposit).toBe(false);
    const { feeLimitMicroUsd } = await act('repay', usdc('100'));
    expect(feeLimitMicroUsd).toBe(25_000n);
    expect(mockRelayEstimate).toHaveBeenCalledTimes(1);
    expect(mockRelayEstimate.mock.calls[0]?.[1]).toEqual({ baseUrl: RELAY_URL });
  });

  it('also gets each real quote', async () => {
    await act('more', usdc('50'));
    expect(mockRelayQuote.mock.calls[0]?.[1]).toEqual({ baseUrl: RELAY_URL });
  });

  it('is no route when the document has no relay', async () => {
    const { config } = mockSnapshot;
    if (config === null) throw new Error('No document');
    mockSnapshot = { ...mockSnapshot, config: { ...config, borrow: { markets: MARKETS } } };
    expect((await failureOf(act('repay', usdc('100')))).code).toBe('no-route');
  });

  it('runs its sample calls with the relayer as the only owner, and with little ETH', async () => {
    await openLoan();
    await act('add', half);
    await act('repay', usdc('100'));
    const samples = mockRelayEstimate.mock.calls.map(([{ calls }]) => calls);
    expect(samples).toHaveLength(3);
    const calls = samples.flat();
    expect(calls.every(({ value }) => value <= parseEther('0.001'))).toBe(true);
    const owners = calls
      .filter(({ to }) => to === TEST_BASE_MARKET.pool)
      .map(({ data }) => {
        const call = decodeFunctionData({ abi: AAVE_POOL_ABI, data });
        switch (call.functionName) {
          case 'supply':
            return call.args[2];
          case 'borrow':
            return call.args[4];
          default:
            return call.functionName;
        }
      });
    expect(owners).toEqual([EXECUTOR, EXECUTOR, EXECUTOR, EXECUTOR]);
  });

  it('scales the sample to the gas of a full repayment', async () => {
    const part = await act('repay', usdc('100'));
    const all = await act('repay', 0n, { closes: true });
    expect(part.feeLimitMicroUsd).toBe(25_000n);
    // 400,000 gas in place of 230,000.
    expect(Number(all.feeLimitMicroUsd) / Number(part.feeLimitMicroUsd)).toBeCloseTo(400 / 230, 3);
  });
});

describe('the limit of one sale', () => {
  const state = stateOf(TEST_BASE_MARKET);
  /** 15% of room. */
  const inDanger = { ...POSITION, debtUnits: usdc('1411') };

  it('takes the largest sale, and refuses one more wei with the limit', async () => {
    const largestWei = largestSaleWei(inDanger, state);
    expect((await act('sell', largestWei, { position: inDanger })).sale?.sellWei).toBe(largestWei);
    const error = await failureOf(act('sell', largestWei + 1n, { position: inDanger }));
    expect(error).toMatchObject({ code: 'above-sale-limit', largestWei });
  });

  it('refuses a sale that closes the loan but is above the limit', async () => {
    const error = await failureOf(act('sell', 0n, { position: inDanger, closes: true }));
    expect(error).toMatchObject({ code: 'above-sale-limit', largestWei: largestSaleWei(inDanger, state) });
  });
});

describe('the end of the quote of Circle', () => {
  const burnOn = (market: BorrowMarketConfig) =>
    quoteLoanBurn({ market, accountId: ACCOUNT, address: LOAN, budget: usdc('10') });

  it.each(MARKETS)('is in unix seconds in $name', async market => {
    const { expiresAt } = await burnOn(market);
    expect(expiresAt - NOW_SECONDS).toBeGreaterThanOrEqual(65);
    expect(expiresAt - NOW_SECONDS).toBeLessThanOrEqual(150);
  });

  it('is the time of Circle on Base, and before the last block on Ethereum', async () => {
    expect((await burnOn(TEST_BASE_MARKET)).expiresAt).toBe(NOW_SECONDS + 120);
    // 13 blocks after the newest one, and the last block of the quote is the 14th.
    expect((await burnOn(TEST_ETHEREUM_MARKET)).expiresAt).toBe(NOW_SECONDS - 8 + 13 * 12);
  });

  it('is in the past when the last block is there', async () => {
    mockChainTip.mockResolvedValue({ number: TIP + 20, timestamp: NOW_SECONDS - 8 });
    expect((await burnOn(TEST_ETHEREUM_MARKET)).expiresAt).toBeLessThan(NOW_SECONDS);
  });

  it('is an error when Circle names no end', async () => {
    mockCircleQuote.mockResolvedValue({ signedQuote: '0xabcd', feeTotalAmount: CIRCLE_FEE });
    expect((await failureOf(burnOn(TEST_BASE_MARKET))).code).toBe('unavailable');
  });
});

describe('the limit of the fast route', () => {
  it('refuses a loan above it', async () => {
    limitWei = parseEther('0.04');
    expect((await failureOf(openLoan())).code).toBe('above-fast-limit');
  });

  it('is no route when the route refuses a tiny amount too', async () => {
    limitWei = 0n;
    expect((await failureOf(openLoan())).code).toBe('no-route');
  });

  it('is unavailable when Epoch does not answer', async () => {
    mockEpochOut.mockRejectedValue(new Error('fetch failed'));
    expect((await failureOf(openLoan())).code).toBe('unavailable');
  });

  it('brings ETH back in equal parts, and one line has the fees of all of them', async () => {
    limitWei = parseEther('0.2');
    const quote = await goBack(parseEther('1'), 0n);
    expect(quote.returnParts).toBe(5);
    expect(quote.returnFeeLimitMicroUsd).toBe(5n * 25_000n);
    expect(networkLines(quote.fees)).toHaveLength(1);
    expect(unitsOf(quote.fees, 'network')).toBe(5n * 25_000n * 500_000_000n);
    // Five usual fees are not one high fee.
    expect(quote.aboveUsualFee).toBe(false);
  });

  it('finds the limit within 7%, and keeps it', async () => {
    limitWei = parseEther('0.0437');
    const read = () => readFastEthLimit({ market: TEST_BASE_MARKET, accountId: ACCOUNT, address: LOAN });
    const limit = await read();
    expect(limit).toBeLessThanOrEqual(limitWei);
    expect(limit).toBeGreaterThan((limitWei * 93n) / 100n);
    const asked = mockEpochOut.mock.calls.length;
    expect(await read()).toBe(limit);
    expect(mockEpochOut).toHaveBeenCalledTimes(asked);
  });

  it('is zero when the route takes nothing, and an error when Epoch does not answer', async () => {
    const input = { market: TEST_BASE_MARKET, accountId: ACCOUNT, address: LOAN };
    limitWei = 0n;
    expect(await readFastEthLimit(input)).toBe(0n);
    resetBorrowQuotes();
    mockEpochOut.mockRejectedValue(new Error('fetch failed'));
    expect((await failureOf(readFastEthLimit(input))).code).toBe('unavailable');
  });
});

it('reads only the refusal code of Epoch as a refusal', () => {
  expect(isEpochRefusal(new EpochRefusal('no quote'))).toBe(true);
  expect(isEpochRefusal(new TypeError('Failed to fetch'))).toBe(false);
  expect(isEpochRefusal(Object.assign(new Error('Too many requests'), { status: 429 }))).toBe(false);
  expect(isEpochRefusal({ code: 'NO_QUOTE_AVAILABLE' })).toBe(false);
});

describe('a return with no operation before it', () => {
  it('leaves an amount that cannot pay its own fees, and brings the other one', async () => {
    const dust = await goBack(half, 50_000n);
    expect(dust.receiveUsdc).toBeUndefined();
    expect([dust.staysWei, dust.staysUsdcUnits]).toEqual([0n, 50_000n]);
    expect(dust.receiveEth?.expected).toBeGreaterThan(0n);

    const few = await goBack(1_000n, usdc('10'));
    expect(few.receiveEth).toBeUndefined();
    expect([few.staysWei, few.staysUsdcUnits]).toEqual([1_000n, 0n]);
    expect(few.receiveUsdc?.expected).toBe(usdc('10') - unitsOf(few.fees, 'network') - CIRCLE_FEE);
  });

  it('gives neither amount when there is nothing', async () => {
    const nothing = await goBack(0n, 0n);
    expect([nothing.receiveEth, nothing.receiveUsdc, nothing.fees]).toEqual([undefined, undefined, []]);
  });

  it('prices the unwrap of WETH', async () => {
    await goBack(half, 0n, TEST_BASE_MARKET, parseEther('0.1'));
    const [query] = mockRelayEstimate.mock.calls[0] ?? [];
    expect(query?.calls).toHaveLength(4);
  });

  it('does not hide a service that is down', async () => {
    mockEpochBack.mockRejectedValue(new Error('fetch failed'));
    expect((await failureOf(goBack(half, usdc('10')))).code).toBe('unavailable');
  });
});

describe('priceBorrowBatch', () => {
  const build = jest.fn((feeUnits: bigint) =>
    buildTakeCalls({ market: TEST_BASE_MARKET, address: LOAN, feeUnits, take: { wei: parseEther('0.1'), all: false } })
  );
  const price = (limitMicroUsd: bigint) =>
    priceBorrowBatch({ kind: 'take', market: TEST_BASE_MARKET, address: LOAN, build, limitMicroUsd });
  beforeEach(() => build.mockClear());

  it('builds the batch again with the fee of its quote', async () => {
    const { batch, quote, feeMicroUsd, limitMicroUsd } = await price(25_000n);
    expect(build.mock.calls).toEqual([[0n], [quote.fee]]);
    expect(batch.fee.units).toBe(quote.fee);
    expect([feeMicroUsd, limitMicroUsd]).toEqual([20_000n, 25_000n]);
  });

  it('refuses a fee above what the user reviewed', async () => {
    const error = await failureOf(price(19_999n));
    expect(error).toMatchObject({ code: 'fee-too-high', fee: { microUsd: 20_000n, limitMicroUsd: 19_999n } });
  });

  it('never goes above the limit of the operation', async () => {
    expect((await price(10n ** 12n)).limitMicroUsd).toBe(BORROW_EXIT_MAX_FEE_MICRO_USD.l2);
  });
});

describe('inputs that a page must not send', () => {
  const state = stateOf(TEST_BASE_MARKET);
  const above = { market: TEST_BASE_MARKET, state, usdcUnits: 1n, ltvBps: 4001n, accountId: ACCOUNT, address: LOAN };
  it.each<[string, () => Promise<unknown>]>([
    ['a loan above 40%', () => quoteOpenLoan(above)],
    ['more USDC above 40%', () => act('more', usdc('201'))],
    ['less ETH above 40%', () => act('take', parseEther('0.26'))],
    ['a repayment of the whole debt as a part', () => act('repay', usdc('600'))]
  ])('refuses %s', async (_name, quote) => {
    await expect(quote()).rejects.toThrow(TypeError);
  });

  it('gives no loan while the pool is closed, but takes a repayment', async () => {
    const closed = { ...state, takesLoans: false };
    expect((await failureOf(act('more', usdc('50'), { state: closed }))).code).toBe('no-route');
    expect((await act('repay', usdc('100'), { state: closed })).kind).toBe('repay');
  });

  it('refuses a sale far below the oracle price', async () => {
    mockSaleOutput.mockResolvedValue(usdc('1'));
    expect((await failureOf(act('sell', parseEther('0.1')))).code).toBe('unavailable');
  });
});
