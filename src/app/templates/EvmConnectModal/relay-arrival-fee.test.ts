import { type Address, decodeFunctionData, getAddress } from 'viem';

import { AGGLAYER_BRIDGE_ABI } from 'lib/agglayer/constant';
import type { CompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';
import type { BatchCall } from 'lib/evm-relay/batch';
import {
  RelayApiError,
  RelayExpiredError,
  RelayNotSubmittedError,
  RelayRefusedError,
  RelayRevertedError,
  RelayStillPendingError,
  RelayUnknownOutcomeError
} from 'lib/evm-relay/errors';
import type { RelayReviewedFee } from 'lib/evm-relay/guards';
import type { PendingRelayApproval } from 'lib/evm-relay/pending-deposit';
import { type quoteRelayFee, type RelayCheckedQuote, relayQuoteFee } from 'lib/evm-relay/quote';
import type { RelaySource } from 'lib/evm-relay/source';
import { FEE_RECIPIENT, NATIVE, QUOTE_PROOF, RELAY_ADDRESS, USDC, USDC_VALUE } from 'lib/evm-relay/testing';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type { AgglayerRecoveryConfig } from 'lib/remote-config/schema';
import { ERC20_APPROVE_ABI } from 'lib/usdcx/constant';

import {
  approvalThresholdOf,
  arrivalPricingDue,
  CompactAddressMismatchError,
  priceRelayArrival,
  pricedFeesOf,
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

const DESTINATION: Address = '0x00000000000000000000000000000000000000a1';
const BRIDGE: Address = '0x00000000000000000000000000000000000000b2';
const COMPACT: Address = '0x00000000000000000000000000000000000000cc';
const OTHER_COMPACT = '0x00000000000000000000000000000000000000dd';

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

const checkedQuote = (fee: bigint): RelayCheckedQuote => ({
  chainId: 8453,
  token: USDC,
  recipient: FEE_RECIPIENT,
  fee,
  ...QUOTE_PROOF,
  tokenValue: USDC_VALUE
});

/** The job of the approval relay of the fakes. */
const JOB: RelayJobRef = { chainId: 8453, id: `0x${'ab'.repeat(32)}`, deadline: 1_900_000_000 };

interface FakeOptions {
  balance?: bigint;
  allowance?: bigint;
  /** The fee of each quote, in the order of the quotes. */
  fees?: bigint[];
  quoteError?: Error;
  /** The relay fails with this error after it stored its job (the POST or the wait failed). */
  relayError?: Error;
  /** The follow of a stored approval relay fails with this error. */
  resumeError?: Error;
}

type OnJob = (job: RelayJobRef) => Promise<void>;

interface Fakes {
  effects: RelayArrivalEffects;
  /** The order of the reads and the sends. The writes of the record are in `saveApproval` only. */
  log: string[];
  readBalance: jest.Mock<Promise<bigint>, []>;
  readAllowance: jest.Mock<Promise<bigint>, [Address]>;
  relay: jest.Mock<Promise<void>, [BatchCall[], RelayReviewedFee, OnJob]>;
  resumeApproval: jest.Mock<Promise<void>, [RelayJobRef]>;
  saveApproval: jest.Mock<Promise<void>, [PendingRelayApproval | null]>;
  quote: jest.Mock<Promise<RelayCheckedQuote>, Parameters<typeof quoteRelayFee>>;
}

function fakes({
  balance = TYPED,
  allowance = 0n,
  fees = [1_000n],
  quoteError,
  relayError,
  resumeError
}: FakeOptions = {}): Fakes {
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
  // As the relay provider does: the job goes to the caller before the POST.
  const relay = jest.fn<Promise<void>, [BatchCall[], RelayReviewedFee, OnJob]>(async (_calls, _fee, onJob) => {
    await onJob(JOB);
    log.push('relay');
    if (relayError !== undefined) throw relayError;
  });
  const resumeApproval = jest.fn<Promise<void>, [RelayJobRef]>(async () => {
    log.push('resume');
    if (resumeError !== undefined) throw resumeError;
  });
  const saveApproval = jest.fn<Promise<void>, [PendingRelayApproval | null]>(async () => undefined);
  const quote = jest.fn<Promise<RelayCheckedQuote>, Parameters<typeof quoteRelayFee>>(async () => {
    log.push('quote');
    if (quoteError !== undefined) throw quoteError;
    return checkedQuote(queue.shift() ?? 0n);
  });
  return {
    effects: { readBalance, readAllowance, relay, resumeApproval, saveApproval, quote },
    log,
    readBalance,
    readAllowance,
    relay,
    resumeApproval,
    saveApproval,
    quote
  };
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
    expect(fake.relay).not.toHaveBeenCalled();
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
  it('relays the approval first when the allowance is 0, then quotes the deposit call alone', async () => {
    const fake = fakes({ allowance: 0n, balance: TYPED - 2_000n, fees: [2_000n, 5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fake.log).toEqual(['allowance', 'quote', 'relay', 'balance', 'quote']);
    expect(fake.readAllowance).toHaveBeenCalledWith(COMPACT);
    const approval = [erc20ApproveCall(USDC, { spender: COMPACT, value: TYPED })];
    expect(quotedCalls(fake, 0)).toEqual(approval);
    expect(approveArgs(approval[0])).toEqual([getAddress(COMPACT), TYPED]);
    expect(fake.relay).toHaveBeenCalledWith(approval, relayQuoteFee(checkedQuote(2_000n)), expect.any(Function));
    expect(quotedCalls(fake, 1)).toEqual([compactDepositCall(USDC)]);
    const deposit = decodeFunctionData({ abi: COMPACT_DEPOSIT_ABI, data: quotedCalls(fake, 1)[0]?.data ?? '0x' });
    expect(deposit.functionName).toBe('depositERC20AndRegister');
    expect(deposit.args?.[2]).toBe(PROVISIONAL);
    expect(fees).toEqual({
      depositId: 'deposit-1',
      route: 'epoch',
      paidUnits: 2_000n,
      fee: relayQuoteFee(checkedQuote(5_000n))
    });
  });

  it('stores the approval relay on the record before its POST, with the fee of its quote', async () => {
    const fake = fakes({ allowance: 0n, balance: TYPED - 2_000n, fees: [2_000n, 5_000n] });

    await priceRelayArrival(epochInput(fake));

    expect(fake.saveApproval).toHaveBeenCalledTimes(1);
    expect(fake.saveApproval).toHaveBeenCalledWith({ feeBaseUnits: '2000', job: JOB });
    // The fake relay gives its job before it sends, as the relay provider does: the record is written before the read
    // of the balance that follows the relay.
    expect(fake.saveApproval.mock.invocationCallOrder[0]).toBeLessThan(
      fake.readBalance.mock.invocationCallOrder[0] ?? 0
    );
  });

  describe('with an approval relay that an earlier pricing stored', () => {
    const STORED: PendingRelayApproval = { feeBaseUnits: '2000', job: JOB };
    const storedInput = (fake: Fakes) =>
      epochInput(fake, {
        deposit: {
          id: 'deposit-1',
          amountBaseUnits: TYPED.toString(),
          feeReserveBaseUnits: RESERVE.toString(),
          approval: STORED
        }
      });
    const MINED: `0x${string}` = `0x${'12'.repeat(32)}`;

    it('follows the stored relay, takes its fee as paid, and sends no second approval', async () => {
      // The address holds the funds of another deposit too, so the balance does not show the fee.
      const fake = fakes({ allowance: TYPED, balance: TYPED + 50_000n, fees: [5_000n] });

      const fees = await priceRelayArrival(storedInput(fake));

      expect(fake.log).toEqual(['resume', 'balance', 'quote']);
      expect(fake.resumeApproval).toHaveBeenCalledWith(JOB);
      expect(fake.readAllowance).not.toHaveBeenCalled();
      expect(fake.relay).not.toHaveBeenCalled();
      expect(fake.saveApproval).not.toHaveBeenCalled();
      expect(quotedCalls(fake, 0)).toEqual([compactDepositCall(USDC)]);
      expect(fees).toEqual({
        depositId: 'deposit-1',
        route: 'epoch',
        paidUnits: 2_000n,
        fee: relayQuoteFee(checkedQuote(5_000n))
      });
    });

    it.each<[string, Error]>([
      ['reverted', new RelayRevertedError(JOB.id, MINED)],
      ['expired', new RelayExpiredError(JOB.id, MINED)],
      ['was never submitted', new RelayNotSubmittedError(JOB)]
    ])('removes a stored relay that %s, and prices the deposit as a new one', async (_case, resumeError) => {
      const fake = fakes({ allowance: 0n, balance: TYPED - 3_000n, fees: [3_000n, 5_000n], resumeError });

      const fees = await priceRelayArrival(storedInput(fake));

      // The stored relay paid no fee: the record loses it, and a new approval relay goes out and is stored.
      expect(fake.log).toEqual(['resume', 'allowance', 'quote', 'relay', 'balance', 'quote']);
      expect(fake.saveApproval.mock.calls).toEqual([[null], [{ feeBaseUnits: '3000', job: JOB }]]);
      expect(fees?.paidUnits).toBe(3_000n);
    });

    it.each<[string, Error]>([
      ['has no known end', new RelayUnknownOutcomeError(JOB)],
      ['is still pending', new RelayStillPendingError(JOB, MINED)]
    ])('fails and keeps a stored relay that %s', async (_case, resumeError) => {
      const fake = fakes({ resumeError });

      await expect(priceRelayArrival(storedInput(fake))).rejects.toBe(resumeError);
      expect(fake.log).toEqual(['resume']);
      expect(fake.saveApproval).not.toHaveBeenCalled();
    });
  });

  it('removes the stored relay when the approval relay fails and its end is known', async () => {
    const relayError = new RelayRevertedError(JOB.id, `0x${'12'.repeat(32)}`);
    const fake = fakes({ allowance: 0n, fees: [2_000n, 5_000n], relayError });

    await expect(priceRelayArrival(epochInput(fake))).rejects.toBe(relayError);
    expect(fake.saveApproval.mock.calls).toEqual([[{ feeBaseUnits: '2000', job: JOB }], [null]]);
    expect(fake.readBalance).not.toHaveBeenCalled();
  });

  it.each<[string, Error]>([
    ['has no known end', new RelayUnknownOutcomeError(JOB)],
    ['is still pending', new RelayStillPendingError(JOB, `0x${'12'.repeat(32)}`)]
  ])('keeps the stored relay when the approval relay %s', async (_case, relayError) => {
    const fake = fakes({ allowance: 0n, fees: [2_000n, 5_000n], relayError });

    await expect(priceRelayArrival(epochInput(fake))).rejects.toBe(relayError);
    expect(fake.saveApproval.mock.calls).toEqual([[{ feeBaseUnits: '2000', job: JOB }]]);
  });

  it('sets the allowance to 0 first when it is not 0 and below the typed amount', async () => {
    const fake = fakes({ allowance: 10n, balance: TYPED - 2_000n, fees: [2_000n, 5_000n] });

    await priceRelayArrival(epochInput(fake));

    const approval = quotedCalls(fake, 0);
    expect(approval).toEqual([
      erc20ApproveCall(USDC, { spender: COMPACT, value: 0n }),
      erc20ApproveCall(USDC, { spender: COMPACT, value: TYPED })
    ]);
    expect(fake.relay.mock.calls[0]?.[0]).toEqual(approval);
  });

  it('relays nothing and asks one quote when the allowance is sufficient', async () => {
    const fake = fakes({ allowance: TYPED, fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fake.relay).not.toHaveBeenCalled();
    expect(fake.quote).toHaveBeenCalledTimes(1);
    expect(quotedCalls(fake, 0)).toEqual([compactDepositCall(USDC)]);
    expect(fees?.paidUnits).toBe(0n);
  });

  it('reads no allowance and relays nothing for the native coin', async () => {
    const fake = fakes({ fees: [5_000n] });

    const fees = await priceRelayArrival(epochInput(fake, { token: { address: NATIVE, decimals: 18 } }));

    expect(fake.readAllowance).not.toHaveBeenCalled();
    expect(fake.relay).not.toHaveBeenCalled();
    const calls = quotedCalls(fake, 0);
    expect(calls).toEqual([compactDepositCall(NATIVE)]);
    expect(calls[0]?.value).toBe(PROVISIONAL);
    expect(fees?.fee.amount).toBe(5_000n);
  });

  it('takes the approval fee as paid when the balance shows less (funds of another deposit)', async () => {
    const fake = fakes({ allowance: 0n, balance: TYPED + 50_000n, fees: [2_000n, 5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fees?.paidUnits).toBe(2_000n);
  });

  it('takes the balance shortfall as paid when it is above the approval fee', async () => {
    const fake = fakes({ allowance: 0n, balance: TYPED - 7_000n, fees: [2_000n, 5_000n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fees?.paidUnits).toBe(7_000n);
  });

  it('refuses a Compact address that is not the known one, and reads and sends nothing', async () => {
    const fake = fakes();

    await expect(priceRelayArrival(epochInput(fake, { knownCompact: OTHER_COMPACT }))).rejects.toBeInstanceOf(
      CompactAddressMismatchError
    );
    expect(fake.readAllowance).not.toHaveBeenCalled();
    expect(fake.readBalance).not.toHaveBeenCalled();
    expect(fake.quote).not.toHaveBeenCalled();
    expect(fake.relay).not.toHaveBeenCalled();
  });

  it('accepts the known Compact address in another letter case', async () => {
    const fake = fakes({ allowance: TYPED });

    const fees = await priceRelayArrival(epochInput(fake, { knownCompact: `0x${COMPACT.slice(2).toUpperCase()}` }));

    expect(fees?.route).toBe('epoch');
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
    expect(fake.relay).not.toHaveBeenCalled();
  });
});

describe('priceRelayArrival: refusals', () => {
  it('refuses an approval fee above the reserve of one relay, and relays nothing', async () => {
    // Two Epoch relays for an ERC-20: one relay has half of the reserve.
    const fake = fakes({ allowance: 0n, fees: [RESERVE / 2n + 1n] });

    const refused = priceRelayArrival(epochInput(fake));

    await expect(refused).rejects.toBeInstanceOf(RelayFeeRefusedError);
    await expect(refused).rejects.toMatchObject({ refusal: 'above-reserve', message: 'above the review' });
    expect(fake.relay).not.toHaveBeenCalled();
    expect(fake.readBalance).not.toHaveBeenCalled();
  });

  it('accepts an approval fee equal to the reserve of one relay', async () => {
    const fake = fakes({ allowance: 0n, fees: [RESERVE / 2n, 1n] });

    const fees = await priceRelayArrival(epochInput(fake));

    expect(fees?.paidUnits).toBe(RESERVE / 2n);
  });

  it('refuses when the paid part takes all of the reserve, before the quote', async () => {
    const fake = fakes({ balance: TYPED - RESERVE });

    await expect(priceRelayArrival(input(fake))).rejects.toMatchObject({ refusal: 'above-reserve' });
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

  it('gives an error of relay to the caller as it is', async () => {
    const error = new Error('relay failed');
    const fake = fakes({ allowance: 0n, fees: [2_000n, 5_000n] });
    fake.relay.mockRejectedValueOnce(error);

    await expect(priceRelayArrival(epochInput(fake))).rejects.toBe(error);
    expect(fake.readBalance).not.toHaveBeenCalled();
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
  const priced: RelayArrivalPricing = { depositId: 'deposit-1', fees: null };

  it('is due in deduct mode with a reserve and no pricing of the deposit', () => {
    expect(arrivalPricingDue('deduct', deposit, null)).toBe(true);
    expect(arrivalPricingDue('deduct', deposit, { depositId: 'deposit-2', fees: FEES })).toBe(true);
  });

  it('is not due once the deposit has its pricing, with fees or with null', () => {
    expect(arrivalPricingDue('deduct', deposit, priced)).toBe(false);
    expect(arrivalPricingDue('deduct', deposit, { depositId: 'deposit-1', fees: FEES })).toBe(false);
  });

  it('is not due in sponsor mode or without a reserve', () => {
    expect(arrivalPricingDue('sponsor', deposit, null)).toBe(false);
    expect(arrivalPricingDue('deduct', { id: 'deposit-1' }, null)).toBe(false);
    expect(arrivalPricingDue('deduct', { id: 'deposit-1', feeReserveBaseUnits: '0' }, null)).toBe(false);
  });
});

describe('pricedFeesOf', () => {
  it('gives the fees of the pricing of the same deposit', () => {
    expect(pricedFeesOf({ id: 'deposit-1' }, { depositId: 'deposit-1', fees: FEES })).toBe(FEES);
    expect(pricedFeesOf({ id: 'deposit-1' }, { depositId: 'deposit-1', fees: null })).toBeNull();
  });

  it('gives null with no deposit, no pricing, or the pricing of another deposit', () => {
    expect(pricedFeesOf(null, { depositId: 'deposit-1', fees: FEES })).toBeNull();
    expect(pricedFeesOf({ id: 'deposit-1' }, null)).toBeNull();
    expect(pricedFeesOf({ id: 'deposit-2' }, { depositId: 'deposit-1', fees: FEES })).toBeNull();
  });
});

describe('approvalThresholdOf', () => {
  it('adds the reserve to the amount, and nothing for an unknown reserve', () => {
    expect(approvalThresholdOf(900n, 100n)).toBe(1_000n);
    expect(approvalThresholdOf(900n, 0n)).toBe(900n);
    expect(approvalThresholdOf(900n, null)).toBe(900n);
  });
});
