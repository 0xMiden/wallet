import React from 'react';

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import type {
  NearIntentsCatalog,
  NearIntentsConfig,
  OneClickAsset,
  OneClickQuoteRequest,
  OneClickQuoteResponse
} from 'lib/one-click/types';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';

import { NearIntentsForm } from './NearIntentsForm';
import { previewRefundAddress } from './preview-refund';
import { PREVIEW_DEBOUNCE_MS } from './useNearIntentsQuote';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}));

// The shared manual mock of this module has no `toLocalFormat`; the form needs the real helpers.
jest.mock('lib/i18n/numbers', () => jest.requireActual('lib/i18n/numbers'));
jest.mock('lib/telemetry/use-user-visible-error', () => ({ useUserVisibleError: jest.fn() }));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticSelection: jest.fn()
}));
jest.mock('@capacitor/clipboard', () => ({ Clipboard: { read: jest.fn(), write: jest.fn() } }));
jest.mock('components/TokenLogo', () => ({
  TokenLogo: ({ faucetId }: { faucetId: string | undefined }) => (
    <span data-testid="token-logo" data-faucet-id={faucetId} />
  )
}));

const mockRequestQuote = jest.fn<
  Promise<OneClickQuoteResponse>,
  [NearIntentsConfig, OneClickQuoteRequest, boolean, typeof fetch | undefined, AbortSignal | undefined]
>();
const { OneClickHttpError } = jest.requireActual<typeof import('lib/one-click/client')>('lib/one-click/client');
jest.mock('lib/one-click/client', () => ({
  OneClickHttpError:
    jest.requireActual<typeof import('lib/one-click/client')>('lib/one-click/client').OneClickHttpError,
  requestOneClickQuote: (
    config: NearIntentsConfig,
    request: OneClickQuoteRequest,
    dry: boolean,
    fetcher?: typeof fetch,
    signal?: AbortSignal
  ) => mockRequestQuote(config, request, dry, fetcher, signal)
}));
jest.mock('lib/one-click/address', () => jest.requireActual('lib/one-click/address'));
const mockPersist = jest.fn<Promise<string>, [unknown]>();
jest.mock('lib/one-click/tracking', () => ({
  persistNearIntentsDeposit: (input: unknown) => mockPersist(input)
}));
let mockPublicKey = 'mm1account';
let mockNetworkName = 'mainnet';
let mockRpcUrl = 'https://rpc.mainnet.example';
jest.mock('lib/miden/front', () => ({ useAccount: () => ({ publicKey: mockPublicKey }) }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => mockNetworkName,
  getEffectiveRpcUrl: () => mockRpcUrl
}));
const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  navigate: (path: string) => mockNavigate(path)
}));

const usdc: OneClickAsset = {
  assetId: 'nep141:eth-usdc',
  blockchain: 'eth',
  symbol: 'USDC',
  decimals: 6,
  contractAddress: '0x2222222222222222222222222222222222222222',
  chainId: 1
};
const usdt: OneClickAsset = { ...usdc, assetId: 'nep141:eth-usdt', symbol: 'USDT' };
const sol: OneClickAsset = { assetId: 'nep141:sol', blockchain: 'sol', symbol: 'SOL', decimals: 9 };
const usdcx: OneClickAsset = {
  assetId: 'miden:usdcx',
  blockchain: 'miden',
  symbol: 'USDCx',
  decimals: 6,
  faucetId: 'mm1faucetusdcx'
};
const midenToken: OneClickAsset = { ...usdcx, assetId: 'miden:other', symbol: 'MIDEN', faucetId: 'mm1faucetmiden' };

const catalog: NearIntentsCatalog = {
  chains: [
    {
      id: 'eth',
      name: 'Ethereum',
      addressKind: 'evm',
      tokens: [
        { symbol: 'USDC', asset: usdc, outputs: [usdcx, midenToken] },
        { symbol: 'USDT', asset: usdt, outputs: [usdcx] }
      ]
    },
    {
      id: 'sol',
      name: 'Solana',
      addressKind: 'solana',
      tokens: [{ symbol: 'SOL', asset: sol, outputs: [midenToken] }]
    }
  ]
};

const config: NearIntentsConfig = {
  serviceUrl: 'https://1click.example',
  chains: [],
  midenAssets: []
};

const REFUND = '0x91b2000000000000000000000000000000007f0a';

function quoteFor(request: OneClickQuoteRequest, dry: boolean): OneClickQuoteResponse {
  return {
    correlationId: 'c',
    timestamp: '2026-11-10T00:00:00Z',
    signature: 's',
    quoteRequest: {
      dry,
      swapType: 'EXACT_INPUT',
      slippageTolerance: request.slippageTolerance,
      originAsset: request.originAsset.assetId,
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: request.destinationAsset.assetId,
      amount: request.amount,
      refundTo: request.refundTo,
      refundType: 'ORIGIN_CHAIN',
      recipient: request.recipient,
      recipientType: 'DESTINATION_CHAIN',
      deadline: request.deadline
    },
    quote: {
      depositAddress: dry ? undefined : '0xdeposit',
      amountIn: request.amount,
      amountInFormatted: '46',
      amountInUsd: '45.99',
      minAmountIn: request.amount,
      amountOut: '45910000',
      amountOutFormatted: '45.91',
      amountOutUsd: '45.91',
      minAmountOut: '45000000',
      deadline: request.deadline,
      timeEstimate: 110
    }
  };
}

const renderForm = () => render(<NearIntentsForm config={config} catalog={catalog} />);

const typeAmount = (value: string) =>
  fireEvent.change(screen.getByTestId('near-intents-amount'), { target: { value } });
const typeRefund = (value: string) =>
  fireEvent.change(screen.getByTestId('near-intents-refund-address'), { target: { value } });

const flushQuote = async () => {
  await act(async () => {
    jest.advanceTimersByTime(PREVIEW_DEBOUNCE_MS);
  });
  await act(async () => {
    await Promise.resolve();
  });
};

beforeEach(() => {
  mockPublicKey = 'mm1account';
  mockNetworkName = 'mainnet';
  mockRpcUrl = 'https://rpc.mainnet.example';
  jest.useFakeTimers();
  mockRequestQuote.mockReset();
  mockRequestQuote.mockImplementation(async (_config, request, dry) => quoteFor(request, dry));
  mockPersist.mockReset();
  mockPersist.mockResolvedValue('row-1');
  mockNavigate.mockReset();
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

describe('NearIntentsForm', () => {
  it('keeps the deposit-address button reachable in the Command presentation', () => {
    render(
      <FlowPresentationProvider value="command">
        <NearIntentsForm config={config} catalog={catalog} />
      </FlowPresentationProvider>
    );
    expect(screen.getByTestId('near-intents-form')).toBeInTheDocument();
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeInTheDocument();
  });

  it('selects the first chain, its first token and that token’s first output', () => {
    renderForm();
    expect(screen.getByTestId('near-intents-send-token-pill')).toHaveTextContent('USDC');
    expect(screen.getByTestId('near-intents-receive-token-pill')).toHaveTextContent('USDCx');
    expect(screen.getByTestId('near-intents-send-card')).toHaveTextContent('nearIntentsOnChain:{"chain":"Ethereum"}');
  });

  it('selects the first token of a new chain, and the first output of a new token', () => {
    renderForm();
    fireEvent.click(screen.getByTestId('near-intents-send-token-pill'));
    fireEvent.click(screen.getByTestId('near-intents-network-filter'));
    fireEvent.click(screen.getByTestId('near-intents-network-sol'));
    fireEvent.click(screen.getByTestId('near-intents-token-nep141:sol'));

    expect(screen.getByTestId('near-intents-send-token-pill')).toHaveTextContent('SOL');
    expect(screen.getByTestId('near-intents-receive-token-pill')).toHaveTextContent('MIDEN');
    expect(screen.getByTestId('near-intents-send-card')).toHaveTextContent('nearIntentsOnChain:{"chain":"Solana"}');
  });

  it('opens the receive drawer with one output and selects another output of the token', () => {
    renderForm();
    fireEvent.click(screen.getByTestId('near-intents-receive-token-pill'));
    expect(screen.getByTestId('near-intents-receive-token-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('near-intents-output-miden:other'));
    expect(screen.getByTestId('near-intents-receive-token-pill')).toHaveTextContent('MIDEN');

    // A new token selects its first output again.
    fireEvent.click(screen.getByTestId('near-intents-send-token-pill'));
    fireEvent.click(screen.getByTestId('near-intents-token-nep141:eth-usdt'));
    expect(screen.getByTestId('near-intents-send-token-pill')).toHaveTextContent('USDT');
    expect(screen.getByTestId('near-intents-receive-token-pill')).toHaveTextContent('USDCx');
  });

  it('keeps the send logo tied to the origin token', () => {
    const originFaucetId = 'mm1originusdc';
    const originCatalog: NearIntentsCatalog = {
      chains: catalog.chains.map(chain => ({
        ...chain,
        tokens: chain.tokens.map(token =>
          token.asset.assetId === usdc.assetId ? { ...token, asset: { ...usdc, faucetId: originFaucetId } } : token
        )
      }))
    };
    render(<NearIntentsForm config={config} catalog={originCatalog} />);
    const sendLogo = () => within(screen.getByTestId('near-intents-send-card')).getByTestId('token-logo');
    const receiveLogo = () => within(screen.getByTestId('near-intents-receive-card')).getByTestId('token-logo');
    expect(sendLogo()).toHaveAttribute('data-faucet-id', originFaucetId);

    fireEvent.click(screen.getByTestId('near-intents-receive-token-pill'));
    fireEvent.click(screen.getByTestId('near-intents-output-miden:other'));
    expect(sendLogo()).toHaveAttribute('data-faucet-id', originFaucetId);
    expect(receiveLogo()).toHaveAttribute('data-faucet-id', 'mm1faucetmiden');

    fireEvent.click(screen.getByTestId('near-intents-send-token-pill'));
    const usdcRow = screen.getByTestId('near-intents-token-nep141:eth-usdc');
    const usdtRow = screen.getByTestId('near-intents-token-nep141:eth-usdt');
    expect(within(usdcRow).getByTestId('token-logo')).toHaveAttribute('data-faucet-id', originFaucetId);
    expect(within(usdtRow).getByTestId('token-logo')).not.toHaveAttribute('data-faucet-id');

    fireEvent.click(screen.getByTestId('near-intents-network-filter'));
    fireEvent.click(screen.getByTestId('near-intents-network-sol'));
    fireEvent.click(screen.getByTestId('near-intents-token-nep141:sol'));
    expect(sendLogo()).not.toHaveAttribute('data-faucet-id');
    expect(receiveLogo()).toHaveAttribute('data-faucet-id', 'mm1faucetmiden');
  });

  it('names a missing-liquidity refusal and shows the general text for any other quote failure', async () => {
    mockRequestQuote.mockRejectedValue(new OneClickHttpError(400, 'no_liquidity'));
    renderForm();
    typeAmount('46');
    await flushQuote();
    expect(screen.getByTestId('near-intents-quote-error')).toHaveTextContent('nearIntentsNoLiquidity');
    expect(useUserVisibleError).toHaveBeenCalledWith('oneClickQuoteUnavailable', 'inline', undefined, {
      kind: 'one_click_quote',
      oneClickQuoteFailure: 'no_liquidity'
    });

    mockRequestQuote.mockRejectedValue(new Error('1Click request failed (400)'));
    typeAmount('47');
    await flushQuote();
    expect(screen.getByTestId('near-intents-quote-error')).toHaveTextContent('oneClickQuoteUnavailable');
    expect(useUserVisibleError).toHaveBeenCalledWith('oneClickQuoteUnavailable', 'inline', undefined, {
      kind: 'one_click_quote',
      oneClickQuoteFailure: 'other'
    });
  });

  it('shows a dry quote from the amount alone with a placeholder refund address, and keeps the button disabled', async () => {
    renderForm();
    const button = screen.getByTestId('near-intents-get-deposit-address');
    expect(button).toBeDisabled();
    expect(mockRequestQuote).not.toHaveBeenCalled();

    typeAmount('46');
    await flushQuote();
    expect(mockRequestQuote).toHaveBeenCalledTimes(1);
    const [, request, dry, , signal] = mockRequestQuote.mock.calls[0]!;
    expect(dry).toBe(true);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(request.refundTo).toBe(previewRefundAddress('evm'));
    expect(button).toBeDisabled();

    typeRefund('not-an-address');
    await flushQuote();
    expect(screen.getByTestId('near-intents-refund-error')).toHaveTextContent('nearIntentsRefundInvalid');
    expect(button).toBeDisabled();

    // The placeholder itself is refused as a refund address, so it can never go into a deposit quote.
    typeRefund(previewRefundAddress('evm'));
    await flushQuote();
    expect(screen.getByTestId('near-intents-refund-error')).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    await flushQuote();
    expect(mockRequestQuote.mock.calls.every(call => call[2] === true)).toBe(true);
  });

  it('shows the dry quote, its rate and its time once the inputs are valid, then enables the button', async () => {
    renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();

    expect(mockRequestQuote).toHaveBeenCalledTimes(1);
    const [, request, dry] = mockRequestQuote.mock.calls[0]!;
    expect(dry).toBe(true);
    expect(request).toMatchObject({
      amount: '46000000',
      originAsset: usdc,
      destinationAsset: usdcx,
      refundTo: REFUND,
      recipient: 'mm1account',
      slippageTolerance: 100
    });
    expect(Date.parse(request.deadline) - Date.now()).toBeGreaterThan(4 * 60_000);

    expect(screen.getByTestId('near-intents-quoted-amount')).toHaveValue('45.91');
    expect(screen.getByTestId('near-intents-send-usd')).toHaveTextContent('$45.99');
    expect(screen.getByTestId('near-intents-rate')).toHaveTextContent(
      'nearIntentsRate:{"from":"USDC","rate":"0.998043","to":"USDCx"}'
    );
    expect(screen.getByTestId('near-intents-time-estimate')).toHaveTextContent(
      'nearIntentsTimeEstimate:{"minutes":"2"}'
    );
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeEnabled();
  });

  it('asks for the deposit quote, saves the row and opens its deposit page', async () => {
    renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();

    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const wet = mockRequestQuote.mock.calls.find(call => call[2] === false);
    expect(wet).toBeDefined();
    expect(mockPersist).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        network: 'mainnet',
        accountId: 'mm1account',
        accountAddress: 'mm1account',
        originAsset: usdc,
        destinationAsset: usdcx,
        faucetId: 'mm1faucetusdcx',
        request: expect.objectContaining({ amount: '46000000', refundTo: REFUND })
      })
    );
    expect(mockNavigate).toHaveBeenCalledWith('/receive/near-intents/row-1');
  });

  it('aborts the deposit quote and does not persist or navigate when the form unmounts before the quote resolves', async () => {
    const view = renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();

    let wetRequest: OneClickQuoteRequest | undefined;
    let wetSignal: AbortSignal | undefined;
    let resolveWet: ((quote: OneClickQuoteResponse) => void) | undefined;
    mockRequestQuote.mockImplementation((_config, request, dry, _fetcher, signal) => {
      if (dry) return Promise.resolve(quoteFor(request, dry));
      wetRequest = request;
      wetSignal = signal;
      return new Promise(resolve => {
        resolveWet = resolve;
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    expect(wetSignal).toBeInstanceOf(AbortSignal);
    expect(wetSignal?.aborted).toBe(false);

    view.unmount();
    expect(wetSignal?.aborted).toBe(true);

    const request = wetRequest;
    const resolveQuote = resolveWet;
    if (!request || !resolveQuote) throw new Error('the deposit quote never started');
    await act(async () => {
      resolveQuote(quoteFor(request, false));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('aborts stale deposit quotes on account switch (including A -> B -> A) and ignores stale settlement', async () => {
    const { rerender } = renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();

    const wetRequests: OneClickQuoteRequest[] = [];
    const wetSignals: Array<AbortSignal | undefined> = [];
    const resolves: Array<(quote: OneClickQuoteResponse) => void> = [];
    mockRequestQuote.mockImplementation((_config, request, dry, _fetcher, signal) => {
      if (dry) return Promise.resolve(quoteFor(request, dry));
      wetRequests.push(request);
      wetSignals.push(signal);
      return new Promise(resolve => {
        resolves.push(resolve);
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    expect(wetSignals[0]?.aborted).toBe(false);
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeDisabled();

    // Switch A -> B: first submission aborts and button is immediately re-enabled once dry quote is ready.
    mockPublicKey = 'mm1account2';
    rerender(<NearIntentsForm config={config} catalog={catalog} />);
    await flushQuote();
    expect(wetSignals[0]?.aborted).toBe(true);
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeEnabled();

    // Switch back B -> A and start a second submission on account A.
    mockPublicKey = 'mm1account';
    rerender(<NearIntentsForm config={config} catalog={catalog} />);
    await flushQuote();
    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    expect(wetSignals[1]?.aborted).toBe(false);
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeDisabled();

    // Settle submission 1 after returning to A: must NOT persist, navigate, or unlock submission 2.
    const wetCountBeforeStale = wetRequests.length;
    await act(async () => {
      resolves[0]!(quoteFor(wetRequests[0]!, false));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeDisabled();
    // Advancing timers/clicks while submission 2 is pending proves `submitting` and `submittingRef` stayed locked.
    await flushQuote();
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    expect(wetRequests.length).toBe(wetCountBeforeStale);

    // Only submission 2 persists and navigates.
    await act(async () => {
      resolves[1]!(quoteFor(wetRequests[1]!, false));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/receive/near-intents/row-1');
  });

  it('ignores stale persist resolution and aborted rejections across effective network/RPC switches', async () => {
    const { rerender } = renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();

    let resolvePersist: ((rowId: string) => void) | undefined;
    mockPersist.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvePersist = resolve;
        })
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
      await Promise.resolve();
    });
    expect(resolvePersist).toBeDefined();

    // Network switches mainnet -> testnet -> mainnet while persistNearIntentsDeposit is awaiting.
    mockNetworkName = 'testnet';
    rerender(<NearIntentsForm config={config} catalog={catalog} />);
    mockNetworkName = 'mainnet';
    rerender(<NearIntentsForm config={config} catalog={catalog} />);
    await flushQuote();

    await act(async () => {
      resolvePersist!('row-stale');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockNavigate).not.toHaveBeenCalled();

    // Next check: silent RPC switch mid-quote blocks persist and aborted error stays hidden.
    mockPersist.mockResolvedValue('row-2');
    let rejectWet: ((err: unknown) => void) | undefined;
    mockRequestQuote.mockImplementation((_config, request, dry) => {
      if (dry) return Promise.resolve(quoteFor(request, dry));
      return new Promise((_resolve, reject) => {
        rejectWet = reject;
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    expect(rejectWet).toBeDefined();
    mockRpcUrl = 'https://rpc.other.example';
    rerender(<NearIntentsForm config={config} catalog={catalog} />);
    await act(async () => {
      rejectWet!(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('near-intents-submit-error')).not.toBeInTheDocument();
  });

  it('shows an inline error and stays on the form when the deposit quote fails', async () => {
    renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();
    mockRequestQuote.mockImplementation(async (_config, request, dry) => {
      if (!dry) throw new Error('quote refused');
      return quoteFor(request, dry);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('near-intents-get-deposit-address'));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('near-intents-submit-error')).toBeInTheDocument();
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('reports a closed 1Click dry quote failure category', async () => {
    const failures = [
      ['46', new OneClickHttpError(503), 'upstream'],
      ['47', new OneClickHttpError(429), 'http_refused'],
      ['48', new OneClickHttpError(400, 'invalid_recipient'), 'invalid_recipient']
    ] as const;
    renderForm();

    for (const [amount, error, category] of failures) {
      mockRequestQuote.mockRejectedValue(error);
      typeAmount(amount);
      await flushQuote();

      expect(screen.getByTestId('near-intents-quote-error')).toHaveTextContent('oneClickQuoteUnavailable');
      expect(useUserVisibleError).toHaveBeenCalledWith('oneClickQuoteUnavailable', 'inline', undefined, {
        kind: 'one_click_quote',
        oneClickQuoteFailure: category
      });
    }
  });

  it('reports an unavailable quote inline', async () => {
    mockRequestQuote.mockRejectedValue(new Error('no route'));
    renderForm();
    typeAmount('46');
    typeRefund(REFUND);
    await flushQuote();

    expect(screen.getByTestId('near-intents-quote-error')).toHaveTextContent('oneClickQuoteUnavailable');
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeDisabled();
  });

  it('accepts a valid non-checksummed mixed-case EVM refund address', async () => {
    renderForm();
    typeAmount('46');
    typeRefund('0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed');
    await flushQuote();

    expect(screen.queryByTestId('near-intents-refund-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('near-intents-get-deposit-address')).toBeEnabled();
  });
});
