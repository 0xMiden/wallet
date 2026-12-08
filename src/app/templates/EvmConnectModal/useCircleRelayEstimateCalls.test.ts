import { act, renderHook, waitFor } from '@testing-library/react';
import { decodeFunctionData } from 'viem';

import type { CctpBurnQuote } from 'lib/usdcx/cctp';
import { ERC20_APPROVE_ABI, TOKEN_MESSENGER_WITH_FEES_ABI, type UsdcxSourceChain } from 'lib/usdcx/constant';
import { usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { buildDepositForBurnWithHookAndFeesArgs, buildExecutorBurnIntent } from 'lib/usdcx/executor';

import { executorDepositCalls } from './relay-fee-estimate';
import { useCircleRelayEstimateCalls } from './useCircleRelayEstimateCalls';

const mockQuoteExecutorBurn = jest.fn();
jest.mock('lib/usdcx/executor', () => ({
  ...jest.requireActual('lib/usdcx/executor'),
  quoteExecutorBurn: (...args: unknown[]) => mockQuoteExecutorBurn(...args)
}));
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: jest.fn(() => `0x${'ab'.repeat(32)}`) }));

const CHAIN = {
  id: 11155111,
  name: 'Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.test'] } }
};
const SOURCE: UsdcxSourceChain = {
  route: 'cctp-executor',
  chain: CHAIN,
  usdc: '0x00000000000000000000000000000000000000c1',
  domain: 0,
  midenDomain: 10007,
  tokenMessengerWithFees: '0x00000000000000000000000000000000000000f1',
  irisApi: 'https://iris.test',
  target: {
    midenDomain: 10007,
    chain: { ...CHAIN, id: 5042002, name: 'Arc Testnet' },
    domain: 26,
    executor: '0x0000000000000000000000000000000000000a01',
    handler: '0x0000000000000000000000000000000000000a02',
    xReserve: '0x0000000000000000000000000000000000000a03',
    usdc: '0x0000000000000000000000000000000000000a04',
    attestationApi: 'https://attest.test',
    irisApi: 'https://iris.test'
  }
};
const DIRECT_SOURCE: UsdcxSourceChain = {
  route: 'xreserve',
  chain: CHAIN,
  usdc: '0x00000000000000000000000000000000000000c1',
  domain: 0,
  midenDomain: 10007,
  xReserve: '0x00000000000000000000000000000000000000d1',
  attestationApi: 'https://attest.test'
};
const EXECUTOR: `0x${string}` = '0x0000000000000000000000000000000000000a01';
const FEE = 25n;
const QUOTE: CctpBurnQuote = { signedQuote: '0x0102', feeTotalAmount: FEE };

describe('useCircleRelayEstimateCalls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not request a quote unless enabled for the executor route with an executor', async () => {
    const disabled = renderHook(() => useCircleRelayEstimateCalls(SOURCE, EXECUTOR, 'mtst1account', false));
    const direct = renderHook(() => useCircleRelayEstimateCalls(DIRECT_SOURCE, EXECUTOR, 'mtst1account', true));
    const noSource = renderHook(() => useCircleRelayEstimateCalls(undefined, EXECUTOR, 'mtst1account', true));
    const noExecutor = renderHook(() => useCircleRelayEstimateCalls(SOURCE, undefined, 'mtst1account', true));
    await act(async () => Promise.resolve());

    expect(disabled.result.current).toEqual({ calls: undefined, pending: false });
    expect(direct.result.current).toEqual({ calls: undefined, pending: false });
    expect(noSource.result.current).toEqual({ calls: undefined, pending: false });
    expect(noExecutor.result.current).toEqual({ calls: undefined, pending: false });
    expect(mockQuoteExecutorBurn).not.toHaveBeenCalled();
  });

  it('quotes the sample burn and keeps the calls pending until Circle answers', async () => {
    let answer: (quote: typeof QUOTE) => void = () => undefined;
    mockQuoteExecutorBurn.mockReturnValue(new Promise(resolve => (answer = resolve)));
    const { result } = renderHook(() => useCircleRelayEstimateCalls(SOURCE, EXECUTOR, 'mtst1account', true));

    await waitFor(() => expect(mockQuoteExecutorBurn).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual({ calls: undefined, pending: true });
    const recipient = usdcxRemoteRecipientFor('mtst1account');
    const intent = buildExecutorBurnIntent('0.001', SOURCE, recipient, EXECUTOR);
    expect(mockQuoteExecutorBurn).toHaveBeenCalledWith(SOURCE, intent);

    await act(async () => answer(QUOTE));
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.calls).toEqual(
      executorDepositCalls(SOURCE, buildDepositForBurnWithHookAndFeesArgs(SOURCE, intent, QUOTE, EXECUTOR), {
        spender: SOURCE.tokenMessengerWithFees,
        value: intent.value + FEE
      })
    );
    expect(result.current.calls).toHaveLength(2);
    const [approval, burn] = result.current.calls ?? [];
    expect(decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approval?.data ?? '0x' }).args).toEqual([
      SOURCE.tokenMessengerWithFees,
      intent.value + FEE
    ]);
    const decodedBurn = decodeFunctionData({ abi: TOKEN_MESSENGER_WITH_FEES_ABI, data: burn?.data ?? '0x' });
    expect(decodedBurn.args?.[0]).toBe(intent.value);
    expect(decodedBurn.args?.[6]).toEqual({ signedQuote: QUOTE.signedQuote, refundAddress: EXECUTOR });
  });
});
