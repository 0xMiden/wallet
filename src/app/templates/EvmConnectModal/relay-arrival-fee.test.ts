import { type Address, decodeFunctionData, getAddress, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';

import { AGGLAYER_BRIDGE_ABI } from 'lib/agglayer/constant';
import type { CompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import type { BatchCall } from 'lib/evm-relay/batch';
import { RelayApiError, RelayRefusedError } from 'lib/evm-relay/errors';
import { type quoteRelayFee, type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import { FEE_RECIPIENT, NATIVE, QUOTE_PROOF, RELAY_ADDRESS, USDC, USDC_VALUE } from 'lib/evm-relay/testing';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import { ERC20_APPROVE_ABI, getUsdcxExecutorSource, type UsdcxSourceChain, XRESERVE_ABI } from 'lib/usdcx/constant';
import { buildExecutorBurnIntent, type ExecutorBurnPlan, type quoteExecutorBurnForBudget } from 'lib/usdcx/executor';

import {
  approvalThresholdOf,
  ARRIVAL_PRICING_MAX_AGE_MS,
  arrivalPricingDue,
  arrivalPricingStale,
  CompactAddressMismatchError,
  DepositFundsShortError,
  isFinalPricingError,
  priceRelayArrival,
  pricedFeesOf,
  reserveMissingForDeduct,
  type RelayArrivalEffects,
  type RelayArrivalFeeInput,
  type RelayArrivalPricing
} from './relay-arrival-fee';
import { agglayerBridgeCalls, COMPACT_DEPOSIT_ABI, compactDepositCalls, erc20ApproveCall } from './relay-fee-estimate';
import { type RelayArrivalFees, RelayFeeRefusedError, type RelayFeeTexts } from './relay-fee-reserve';

jest.mock('lib/agglayer', () => ({
  ...jest.requireActual('lib/agglayer/constant'),
  midenAddrToEvmAddr: (id: string) => {
    if (id === 'not-an-account') throw new Error('the account id does not parse');
    return '0x00000000000000000000000000000000000000a1';
  }
}));
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: () => `0x${'ab'.repeat(32)}` }));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => jest.requireActual('lib/remote-config/testing/fixture').testBridgeSnapshot()
}));

const DESTINATION: Address = '0x00000000000000000000000000000000000000a1';
const BRIDGE: Address = '0x00000000000000000000000000000000000000b2';
const COMPACT: Address = '0x00000000000000000000000000000000000000cc';
const OTHER_COMPACT = '0x00000000000000000000000000000000000000dd';
const REMOTE_RECIPIENT: Hex = `0x${'ab'.repeat(32)}`;

const TYPED = 1_000_000n;
const RESERVE = 100_000n;
const PROVISIONAL = TYPED - RESERVE;

const SOURCE: RelaySource = { accountPublicKey: 'mtst1account', address: RELAY_ADDRESS };
const TEXTS: RelayFeeTexts = {
  'above-reserve': 'above the review',
  'price-unavailable': 'no price',
  'token-not-accepted': 'not this token'
};
const AGGLAYER: AgglayerRecoveryConfig = {
  chainId: 8453,
  contractAddress: BRIDGE,
  midenBridgeId: 'bridge',
  indexerUrl: 'https://indexer.test',
  rollupId: 77,
  evmNetworkId: 0
};
const EPOCH_LOCK: CompactLockConfig = {
  chainId: 8453,
  compact: COMPACT,
  allocator: '0x00000000000000000000000000000000000000e2',
  resetPeriod: 3,
  scope: 0
};
const XRESERVE_SOURCE: UsdcxSourceChain = {
  route: 'xreserve',
  chain: { ...baseSepolia, rpcUrls: { default: { http: ['https://rpc.test'] } } },
  usdc: USDC,
  domain: 0,
  midenDomain: 10007,
  xReserve: '0x00000000000000000000000000000000000000d1',
  attestationApi: 'https://attest.test'
};

const checkedQuote = (fee: bigint): RelayCheckedQuote => ({
  chainId: 8453,
  token: USDC,
  recipient: FEE_RECIPIENT,
  fee,
  ...QUOTE_PROOF,
  tokenValue: USDC_VALUE
});

interface FakeOptions {
  balance?: bigint;
  allowance?: bigint;
  /** The fee of each quote, in the order of the quotes. */
  fees?: bigint[];
  quoteError?: Error;
}

interface Fakes {
  effects: RelayArrivalEffects;
  /** The order of the reads and the quotes. */
  log: string[];
  readBalance: jest.Mock<Promise<bigint>, []>;
  readAllowance: jest.Mock<Promise<bigint>, [Address]>;
  quote: jest.Mock<Promise<RelayCheckedQuote>, Parameters<typeof quoteRelayFee>>;
}

function fakes({ balance = TYPED, allowance = 0n, fees = [1_000n], quoteError }: FakeOptions = {}): Fakes {
  const log: string[] = [];
  const queue = [...fees];
  const readBalance = jest.fn<Promise<bigint>, []>(async () => {
    log.push('balance');
    return balance;
  });
  const readAllowance = jest.fn<Promise<bigint>, [Address]>(async () => {
    log.push('allowance');
    return allowance;
  });
  const quote = jest.fn<Promise<RelayCheckedQuote>, Parameters<typeof quoteRelayFee>>(async () => {
    log.push('quote');
    if (quoteError !== undefined) throw quoteError;
    return checkedQuote(queue.shift() ?? 0n);
  });
  return { effects: { readBalance, readAllowance, quote }, log, readBalance, readAllowance, quote };
}

function input(fake: Fakes, overrides: Partial<RelayArrivalFeeInput> = {}): RelayArrivalFeeInput {
  return {
    deposit: { id: 'deposit-1', amountBaseUnits: TYPED.toString(), feeReserveBaseUnits: RESERVE.toString() },
    route: 'agglayer',
    source: SOURCE,
    chainId: 8453,
    token: { address: USDC, decimals: 6 },
    midenAccountId: 'mtst1receiver',
    agglayer: AGGLAYER,
    epochLock: EPOCH_LOCK,
    knownCompact: COMPACT,
    texts: TEXTS,
    effects: fake.effects,
    ...overrides
  };
}

const epochInput = (fake: Fakes, overrides: Partial<RelayArrivalFeeInput> = {}) =>
  input(fake, { route: 'epoch', ...overrides });

/** The calls of the quote with index `index`. */
function quotedCalls(fake: Fakes, index: number): readonly BatchCall[] {
  return fake.quote.mock.calls[index]?.[2] ?? [];
}

function agglayerCalls(token: Address, native: boolean, approve: boolean): BatchCall[] {
  const { approveCall, depositCall } = agglayerBridgeCalls(
    { bridge: BRIDGE, rollupId: 77, destination: DESTINATION, token, amount: PROVISIONAL, native },
    approve
  );
  return approveCall === null ? [depositCall] : [approveCall, depositCall];
}

function compactDepositCall(token: Address): BatchCall {
  const call = compactDepositCalls(EPOCH_LOCK, token, PROVISIONAL).at(-1);
  if (call === undefined) throw new Error('no deposit call');
  return call;
}

function approveArgs(call: BatchCall | undefined): readonly unknown[] | undefined {
  return decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: call?.data ?? '0x' }).args;
}

describe('priceRelayArrival: Agglayer', () => {
  it('puts the approval in the batch when the allowance is below the typed amount', async () => {
    const fake = fakes({ allowance: TYPED - 1n, fees: [3_000n] });

    const fees = await priceRelayArrival(input(fake));

    expect(fake.readAllowance).toHaveBeenCalledWith(BRIDGE);
    expect(fake.quote).toHaveBeenCalledTimes(1);
    expect(fake.quote).toHaveBeenCalledWith(SOURCE, 8453, agglayerCalls(USDC, false, true), {
      address: USDC,
      decimals: 6
    });
    const [approve, deposit] = quotedCalls(fake, 0);
    expect(approveArgs(approve)).toEqual([getAddress(BRIDGE), PROVISIONAL]);
    const bridged = decodeFunctionData({ abi: AGGLAYER_BRIDGE_ABI, data: deposit?.data ?? '0x' });
    expect(bridged.args?.[2]).toBe(PROVISIONAL);
    expect(fees).toEqual({
      depositId: 'deposit-1',
      route: 'agglayer',
      paidUnits: 0n,
      fee: relayQuoteFee(checkedQuote(3_000n))
    });
  });

  it.each([TYPED, TYPED + 1n])('sends no approval when the allowance is %s', async allowance => {
    const fake = fakes({ allowance });

    await priceRelayArrival(input(fake));

    expect(quotedCalls(fake, 0)).toEqual(agglayerCalls(USDC, false, false));
    expect(quotedCalls(fake, 0)).toHaveLength(1);
  });

  it('reads no allowance for the native coin and sends one call with the provisional value', async () => {
    const fake = fakes();

    const fees = await priceRelayArrival(input(fake, { token: { address: NATIVE, decimals: 18 } }));

    expect(fake.readAllowance).not.toHaveBeenCalled();
    const calls = quotedCalls(fake, 0);
    expect(calls).toEqual(agglayerCalls(NATIVE, true, false));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.value).toBe(PROVISIONAL);
    expect(fake.quote.mock.calls[0]?.[3]).toEqual({ address: NATIVE, decimals: 18 });
    expect(fees?.paidUnits).toBe(0n);
  });
});

describe('priceRelayArrival: Epoch', () => {
  it('asks ONE quote, for the approval and the deposit as one batch, when the allowance is 0', async () => {
    const fake = fakes({ allowance: 0n, fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    // The pricing reads and quotes. It relays nothing: the Epoch SDK sends the batch.
    expect(fake.log).toEqual(['allowance', 'balance', 'quote']);
    expect(fake.readAllowance).toHaveBeenCalledWith(COMPACT);
    const calls = quotedCalls(fake, 0);
    expect(calls).toEqual(compactDepositCalls(EPOCH_LOCK, USDC, PROVISIONAL));
    expect(calls).toHaveLength(2);
    // The same calls as the SDK builds: the approval of the deposit amount, then the deposit.
    expect(approveArgs(calls[0])).toEqual([getAddress(COMPACT), PROVISIONAL]);
    const deposit = decodeFunctionData({ abi: COMPACT_DEPOSIT_ABI, data: calls[1]?.data ?? '0x' });
    expect(deposit.functionName).toBe('depositERC20AndRegister');
    expect(deposit.args?.[2]).toBe(PROVISIONAL);
    expect(fees).toEqual({
      depositId: 'deposit-1',
      route: 'epoch',
      paidUnits: 0n,
      fee: relayQuoteFee(checkedQuote(5_000n))
    });
  });

  it('puts an approval of 0 in front when the allowance is not 0 and below the typed amount', async () => {
    const fake = fakes({ allowance: 10n, fees: [5_000n] });

    await priceRelayArrival(epochInput(fake));

    // The SDK sends this call for some tokens only. The quote always has it, so the quote is never too low.
    expect(quotedCalls(fake, 0)).toEqual([
      erc20ApproveCall(USDC, { spender: COMPACT, value: 0n }),
      ...compactDepositCalls(EPOCH_LOCK, USDC, PROVISIONAL)
    ]);
  });

  it.each([TYPED, TYPED + 1n])('quotes the deposit call alone when the allowance is %s', async allowance => {
    const fake = fakes({ allowance, fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fake.quote).toHaveBeenCalledTimes(1);
    expect(quotedCalls(fake, 0)).toEqual([compactDepositCall(USDC)]);
    expect(fees?.paidUnits).toBe(0n);
  });

  it('keeps the approval in the quote for an allowance one unit below the typed amount', async () => {
    const fake = fakes({ allowance: TYPED - 1n, fees: [5_000n] });

    await priceRelayArrival(epochInput(fake));

    expect(quotedCalls(fake, 0)).toHaveLength(3);
  });

  it('reads no allowance for the native coin, and quotes the one deposit call', async () => {
    const fake = fakes({ fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake, { token: { address: NATIVE, decimals: 18 } }));

    expect(fake.readAllowance).not.toHaveBeenCalled();
    const calls = quotedCalls(fake, 0);
    expect(calls).toEqual([compactDepositCall(NATIVE)]);
    expect(calls[0]?.value).toBe(PROVISIONAL);
    expect(fees?.fee.amount).toBe(5_000n);
  });

  it('takes what the address no longer holds of the typed amount as paid', async () => {
    const fake = fakes({ allowance: TYPED, balance: TYPED - 7_000n, fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fees?.paidUnits).toBe(7_000n);
  });

  it('takes nothing as paid when the address holds more than the typed amount', async () => {
    const fake = fakes({ allowance: 0n, balance: TYPED + 50_000n, fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fees?.paidUnits).toBe(0n);
  });

  it('refuses a Compact address that is not the known one, and reads nothing', async () => {
    const fake = fakes();

    await expect(priceRelayArrival(epochInput(fake, { knownCompact: OTHER_COMPACT }))).rejects.toBeInstanceOf(
      CompactAddressMismatchError
    );
    expect(fake.readAllowance).not.toHaveBeenCalled();
    expect(fake.readBalance).not.toHaveBeenCalled();
    expect(fake.quote).not.toHaveBeenCalled();
  });

  it('accepts the known Compact address in another letter case', async () => {
    const fake = fakes({ allowance: TYPED });

    const fees = await priceRelayArrival(epochInput(fake, { knownCompact: `0x${COMPACT.slice(2).toUpperCase()}` }));

    expect(fees?.route).toBe('epoch');
  });
});

describe('priceRelayArrival: Circle', () => {
  it('quotes the xReserve approval and provisional deposit when allowance is below the typed amount', async () => {
    const fake = fakes({ allowance: TYPED - 1n, fees: [3_000n] });
    const fees = await priceRelayArrival(input(fake, { route: 'usdcx', usdcxSource: XRESERVE_SOURCE }));

    expect(fake.readAllowance).toHaveBeenCalledWith(XRESERVE_SOURCE.xReserve);
    expect(fake.quote).toHaveBeenCalledTimes(1);
    const [approve, deposit] = quotedCalls(fake, 0);
    expect(approveArgs(approve)).toEqual([getAddress(XRESERVE_SOURCE.xReserve), PROVISIONAL]);
    const decoded = decodeFunctionData({ abi: XRESERVE_ABI, data: deposit?.data ?? '0x' });
    expect(decoded.functionName).toBe('depositToRemote');
    expect(decoded.args?.[0]).toBe(PROVISIONAL);
    expect(decoded.args?.[2]).toBe(REMOTE_RECIPIENT);
    expect(fees?.fee.amount).toBe(3_000n);
    expect(fees?.circleBurn).toBeUndefined();
  });

  it('quotes only the xReserve deposit when allowance covers the typed amount', async () => {
    const fake = fakes({ allowance: TYPED });
    await priceRelayArrival(input(fake, { route: 'usdcx', usdcxSource: XRESERVE_SOURCE }));

    expect(fake.quote).toHaveBeenCalledTimes(1);
    expect(quotedCalls(fake, 0)).toHaveLength(1);
    const deposit = quotedCalls(fake, 0)[0];
    const decoded = decodeFunctionData({ abi: XRESERVE_ABI, data: deposit?.data ?? '0x' });
    expect(decoded.functionName).toBe('depositToRemote');
    expect(decoded.args?.[0]).toBe(PROVISIONAL);
  });

  it('uses the signed relay fee to increase the burn and quotes Circle for the new amount', async () => {
    const fake = fakes({ fees: [36_760n] });
    const source = getUsdcxExecutorSource(baseSepolia.id);
    const recipient: Hex = `0x${'ab'.repeat(32)}`;
    const circleFee = 29_008n;
    const planExecutorBurn = jest.fn<Promise<ExecutorBurnPlan>, Parameters<typeof quoteExecutorBurnForBudget>>(
      async budget => {
        const originalIntent = buildExecutorBurnIntent('0.1', source, recipient, RELAY_ADDRESS);
        return {
          intent: { ...originalIntent, value: budget - circleFee },
          quote: { signedQuote: '0xab', feeTotalAmount: circleFee }
        };
      }
    );
    const fees = await priceRelayArrival(
      input(fake, {
        route: 'usdcx',
        usdcxSource: source,
        deposit: { id: 'deposit-1', amountBaseUnits: '1000000', feeReserveBaseUnits: '50000' },
        effects: { ...fake.effects, planExecutorBurn }
      })
    );

    expect(planExecutorBurn.mock.calls.map(([budget]) => budget)).toEqual([950_000n, 963_240n]);
    expect(fees?.fee.amount).toBe(36_760n);
    expect(fees?.circleBurn?.intent.value).toBe(934_232n);
    expect(quotedCalls(fake, 0)).toHaveLength(2);
  });
});

describe('priceRelayArrival: the deposit keeps the reserve of the review', () => {
  it.each<[string, (fake: Fakes) => RelayArrivalFeeInput]>([
    ['the token is not known', fake => input(fake, { token: { address: undefined, decimals: 6 } })],
    ['the token is not an address', fake => input(fake, { token: { address: 'usdc', decimals: 6 } })],
    [
      'the record has no reserve',
      fake => input(fake, { deposit: { id: 'deposit-1', amountBaseUnits: TYPED.toString() } })
    ],
    [
      'the reserve is 0',
      fake => input(fake, { deposit: { id: 'deposit-1', amountBaseUnits: '1000', feeReserveBaseUnits: '0' } })
    ],
    [
      'the reserve takes all of the typed amount',
      fake => input(fake, { deposit: { id: 'deposit-1', amountBaseUnits: '1000', feeReserveBaseUnits: '1000' } })
    ],
    ['the route is Circle', fake => input(fake, { route: 'usdcx' })],
    ['the chain has no Agglayer route', fake => input(fake, { agglayer: undefined })],
    ['the Epoch lock settings are not known', fake => epochInput(fake, { epochLock: undefined })],
    ['the wallet knows no Compact address', fake => epochInput(fake, { knownCompact: undefined })],
    ['the Miden account id does not parse', fake => input(fake, { midenAccountId: 'not-an-account' })]
  ])('returns null when %s', async (_, make) => {
    const fake = fakes();

    await expect(priceRelayArrival(make(fake))).resolves.toBeNull();
    expect(fake.readAllowance).not.toHaveBeenCalled();
    expect(fake.readBalance).not.toHaveBeenCalled();
    expect(fake.quote).not.toHaveBeenCalled();
  });
});

describe('priceRelayArrival: refusals', () => {
  it('refuses an Epoch fee above the reserve, and accepts a fee equal to it', async () => {
    const above = priceRelayArrival(epochInput(fakes({ allowance: 0n, fees: [RESERVE + 1n] })));
    await expect(above).rejects.toBeInstanceOf(RelayFeeRefusedError);
    await expect(above).rejects.toMatchObject({ refusal: 'above-reserve', message: 'above the review' });

    const fees = await priceRelayArrival(epochInput(fakes({ allowance: 0n, fees: [RESERVE] })));
    expect(fees?.fee.amount).toBe(RESERVE);
  });

  it('says that the address holds too little when the paid part takes all of the reserve, before the quote', async () => {
    const fake = fakes({ balance: TYPED - RESERVE });

    // Not a fee refusal: the funds left the address, for example in the bridge of an earlier deposit.
    const short = priceRelayArrival(input(fake));
    await expect(short).rejects.toBeInstanceOf(DepositFundsShortError);
    await expect(short).rejects.toMatchObject({ balance: TYPED - RESERVE });
    await expect(short).rejects.not.toBeInstanceOf(RelayFeeRefusedError);
    expect(fake.quote).not.toHaveBeenCalled();
  });

  it('refuses when the paid part and the fee are above the reserve', async () => {
    const fake = fakes({ balance: TYPED - 60_000n, fees: [40_001n] });

    await expect(priceRelayArrival(input(fake))).rejects.toMatchObject({
      refusal: 'above-reserve',
      message: 'above the review'
    });
  });

  it('accepts the paid part and the fee when they are equal to the reserve', async () => {
    const fake = fakes({ balance: TYPED - 60_000n, fees: [40_000n] });

    const fees = await priceRelayArrival(input(fake));

    expect(fees?.paidUnits).toBe(60_000n);
    expect(fees?.fee.amount).toBe(40_000n);
  });

  it.each<[Error, string, string]>([
    [new RelayRefusedError('fee-not-accepted'), 'above-reserve', 'above the review'],
    [new RelayRefusedError('fee-price-unavailable'), 'price-unavailable', 'no price'],
    [new RelayApiError('fee_token_not_accepted', 400, 'no'), 'token-not-accepted', 'not this token']
  ])('maps a relay refusal of the quote (%s) to its user text', async (cause, refusal, message) => {
    const fake = fakes({ quoteError: cause });

    const refused = priceRelayArrival(input(fake));

    await expect(refused).rejects.toBeInstanceOf(RelayFeeRefusedError);
    await expect(refused).rejects.toMatchObject({ refusal, message, cause });
  });

  it('gives a quote error that is not a refusal to the caller as it is', async () => {
    const error = new RelayApiError('simulation_failed', 409, 'the calls revert');
    const fake = fakes({ quoteError: error });

    await expect(priceRelayArrival(input(fake))).rejects.toBe(error);
  });
});

describe('priceRelayArrival: errors of the effects', () => {
  it('gives an error of readBalance to the caller as it is', async () => {
    const error = new Error('balance read failed');
    const fake = fakes();
    fake.readBalance.mockRejectedValueOnce(error);

    await expect(priceRelayArrival(input(fake))).rejects.toBe(error);
  });

  it('gives an error of readAllowance to the caller as it is', async () => {
    const error = new Error('allowance read failed');
    const fake = fakes();
    fake.readAllowance.mockRejectedValueOnce(error);

    await expect(priceRelayArrival(epochInput(fake))).rejects.toBe(error);
  });
});

const FEES: RelayArrivalFees = {
  depositId: 'deposit-1',
  route: 'agglayer',
  paidUnits: 0n,
  fee: relayQuoteFee(checkedQuote(1_000n))
};

describe('arrivalPricingDue', () => {
  const deposit = { id: 'deposit-1', feeReserveBaseUnits: '100' };
  const priced: RelayArrivalPricing = { depositId: 'deposit-1', fees: null, pricedAt: 0 };

  it('is due in deduct mode with a reserve and no pricing of the deposit', () => {
    expect(arrivalPricingDue('deduct', deposit, null)).toBe(true);
    expect(arrivalPricingDue('deduct', deposit, { depositId: 'deposit-2', fees: FEES, pricedAt: 0 })).toBe(true);
  });

  it('is not due once the deposit has its pricing, with fees or with null', () => {
    expect(arrivalPricingDue('deduct', deposit, priced)).toBe(false);
    expect(arrivalPricingDue('deduct', deposit, { depositId: 'deposit-1', fees: FEES, pricedAt: 0 })).toBe(false);
  });

  it('is not due in sponsor mode or without a reserve', () => {
    expect(arrivalPricingDue('sponsor', deposit, null)).toBe(false);
    expect(arrivalPricingDue('deduct', { id: 'deposit-1' }, null)).toBe(false);
    expect(arrivalPricingDue('deduct', { id: 'deposit-1', feeReserveBaseUnits: '0' }, null)).toBe(false);
  });
});

// The checks of the start of a pending deposit, before it is claimed: a send that is sure to be refused for its fee
// terms would fail the row after the pending record is gone.
describe('reserveMissingForDeduct', () => {
  it('is true for a record with no reserve when the relay deducts its fee', () => {
    expect(reserveMissingForDeduct('deduct', {})).toBe(true);
    expect(reserveMissingForDeduct('deduct', { feeReserveBaseUnits: '0' })).toBe(true);
  });

  it('is false with a reserve, and in sponsor mode', () => {
    expect(reserveMissingForDeduct('deduct', { feeReserveBaseUnits: '100' })).toBe(false);
    expect(reserveMissingForDeduct('sponsor', {})).toBe(false);
    expect(reserveMissingForDeduct('sponsor', { feeReserveBaseUnits: '100' })).toBe(false);
  });
});

describe('arrivalPricingStale', () => {
  const PRICED_AT = 1_800_000_000_000;
  const priced: RelayArrivalPricing = { depositId: 'deposit-1', fees: FEES, pricedAt: PRICED_AT };

  it('keeps the exact fees for half the life of their quote', () => {
    // The relay signs a quote for 120 s (`QUOTE_VALID_SECONDS` of the service).
    expect(ARRIVAL_PRICING_MAX_AGE_MS).toBe(60_000);
    expect(arrivalPricingStale(priced, PRICED_AT)).toBe(false);
    expect(arrivalPricingStale(priced, PRICED_AT + ARRIVAL_PRICING_MAX_AGE_MS - 1)).toBe(false);
  });

  it('is stale from that age on: the send could ask for a new quote and be refused', () => {
    expect(arrivalPricingStale(priced, PRICED_AT + ARRIVAL_PRICING_MAX_AGE_MS)).toBe(true);
    expect(arrivalPricingStale(priced, PRICED_AT + 10 * ARRIVAL_PRICING_MAX_AGE_MS)).toBe(true);
  });

  it('is never stale with no pricing, or with a pricing that keeps the reserve (no signed fee to go out of date)', () => {
    const later = PRICED_AT + 10 * ARRIVAL_PRICING_MAX_AGE_MS;
    expect(arrivalPricingStale(null, later)).toBe(false);
    expect(arrivalPricingStale({ ...priced, fees: null }, later)).toBe(false);
  });
});

describe('isFinalPricingError', () => {
  it('is true for a refusal that another try cannot change', () => {
    expect(isFinalPricingError(new RelayFeeRefusedError('above-reserve', 'the fee is above the reserve'))).toBe(true);
    expect(isFinalPricingError(new CompactAddressMismatchError('another Compact address'))).toBe(true);
    expect(isFinalPricingError(new DepositFundsShortError(1n))).toBe(true);
  });

  it('is false for a read or a transport that failed', () => {
    expect(isFinalPricingError(new Error('the RPC did not answer'))).toBe(false);
    expect(isFinalPricingError(new RelayApiError('simulation_failed', 409, 'the batch reverts'))).toBe(false);
    expect(isFinalPricingError('text')).toBe(false);
  });
});

describe('pricedFeesOf', () => {
  it('gives the fees of the pricing of the same deposit', () => {
    expect(pricedFeesOf({ id: 'deposit-1' }, { depositId: 'deposit-1', fees: FEES, pricedAt: 0 })).toBe(FEES);
    expect(pricedFeesOf({ id: 'deposit-1' }, { depositId: 'deposit-1', fees: null, pricedAt: 0 })).toBeNull();
  });

  it('gives null with no deposit, no pricing, or the pricing of another deposit', () => {
    expect(pricedFeesOf(null, { depositId: 'deposit-1', fees: FEES, pricedAt: 0 })).toBeNull();
    expect(pricedFeesOf({ id: 'deposit-1' }, null)).toBeNull();
    expect(pricedFeesOf({ id: 'deposit-2' }, { depositId: 'deposit-1', fees: FEES, pricedAt: 0 })).toBeNull();
  });
});

describe('approvalThresholdOf', () => {
  it('adds the reserve to the amount, and nothing for an unknown reserve', () => {
    expect(approvalThresholdOf(900n, 100n)).toBe(1_000n);
    expect(approvalThresholdOf(900n, 0n)).toBe(900n);
    expect(approvalThresholdOf(900n, null)).toBe(900n);
  });
});
