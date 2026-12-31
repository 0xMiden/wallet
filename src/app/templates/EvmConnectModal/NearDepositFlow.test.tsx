import React from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { requestOneClickQuote } from 'lib/one-click/client';
import { persistNearIntentsDeposit } from 'lib/one-click/tracking';
import type {
  NearIntentsCatalog,
  NearIntentsConfig,
  OneClickQuoteRequest,
  OneClickQuoteResponse
} from 'lib/one-click/types';
import { USD_QUOTE_MAX_AGE_MS } from 'lib/prices/amount';
import type { TokenPriceInfo } from 'lib/prices/binance';
import type { WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';
import type { DepositAmountViewProps } from 'screens/deposit-flow/DepositAmountView';
import type { DepositReviewViewProps } from 'screens/deposit-flow/DepositReviewView';
import type { DepositTokenSheetProps } from 'screens/deposit-flow/DepositTokenSheet';
import { PREVIEW_DEBOUNCE_MS } from 'screens/near-intents-flow/usePolledPreview';
import { WalletType } from 'screens/onboarding/types';

import type { BridgeInBalanceCapVerdict } from './bridge-in-balance-cap';
import { type DepositPairs, nearPairId } from './deposit-pairs';
import { NearDepositFlow, type NearDepositFlowProps } from './NearDepositFlow';
import type { NearDepositQuote, NearDepositQuoteInput } from './useNearDepositQuote';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) => (params ? `${key} ${JSON.stringify(params)}` : key)
  })
}));
let mockPublicKey = 'miden-account';
jest.mock('lib/miden/front', () => ({ useAccount: () => ({ publicKey: mockPublicKey }) }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'mainnet',
  getEffectiveRpcUrl: () => 'https://rpc.test'
}));
let mockPriceSymbols: Record<string, string | undefined> = {};
let mockTokenQuotes: Record<string, TokenPriceInfo | undefined> = {};
jest.mock('lib/miden/swap/tokens', () => ({
  priceSymbolFor: (faucetId: string) => mockPriceSymbols[faucetId],
  tokenQuote: (_prices: unknown, faucetId: string | undefined) =>
    faucetId === undefined ? undefined : mockTokenQuotes[faucetId]
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));
let mockBackHandler: (() => boolean | void) | undefined;
jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: (handler: () => boolean | void) => {
    mockBackHandler = handler;
  }
}));
const { OneClickHttpError } = jest.requireActual<typeof import('lib/one-click/client')>('lib/one-click/client');
jest.mock('lib/one-click/client', () => ({
  OneClickHttpError:
    jest.requireActual<typeof import('lib/one-click/client')>('lib/one-click/client').OneClickHttpError,
  requestOneClickQuote: jest.fn()
}));
jest.mock('lib/one-click/tracking', () => ({ persistNearIntentsDeposit: jest.fn() }));
let mockMobile = false;
jest.mock('lib/platform', () => ({ isExtension: () => false, isMobile: () => mockMobile }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
let mockPageActive = true;
jest.mock('app/layouts/page-active', () => ({ usePageActive: () => mockPageActive }));
let mockClipboard: { value: string; type?: string } | Error = { value: '', type: 'text/plain' };
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: {
    read: async () => {
      if (mockClipboard instanceof Error) throw mockClipboard;
      return mockClipboard;
    }
  }
}));
jest.mock('components/NetworkModeBanner', () => ({
  NetworkModeBanner: () => null,
  NetworkNamedByShell: ({ children }: { children: React.ReactNode }) => <>{children}</>
}));
jest.mock('components/PageHeader', () => ({
  PageHeader: ({ title, onBack, onClose }: { title: string; onBack?: () => void; onClose?: () => void }) => (
    <div data-testid="header">
      {title}
      {onBack && (
        <button type="button" onClick={onBack}>
          header-back
        </button>
      )}
      {onClose && (
        <button type="button" onClick={onClose}>
          header-close
        </button>
      )}
    </div>
  )
}));

let mockUseRealQuote = false;
let mockQuote: NearDepositQuote = { loading: false };
const mockQuoteInputs: NearDepositQuoteInput[] = [];
jest.mock('./useNearDepositQuote', () => ({
  useNearDepositQuote: (input: NearDepositQuoteInput) => {
    mockQuoteInputs.push(input);
    const useQuote = mockUseRealQuote
      ? jest.requireActual<typeof import('./useNearDepositQuote')>('./useNearDepositQuote').useNearDepositQuote
      : () => mockQuote;
    return useQuote(input);
  }
}));
let mockCap: BridgeInBalanceCapVerdict = { state: 'none' };
jest.mock('./bridge-in-balance-cap', () => ({ useBridgeInBalanceCap: () => mockCap }));
let mockExpired = false;
jest.mock('screens/near-intents-flow/useNearIntentsQuote', () => ({
  ...jest.requireActual<typeof import('screens/near-intents-flow/useNearIntentsQuote')>(
    'screens/near-intents-flow/useNearIntentsQuote'
  ),
  nearIntentsQuoteExpired: () => mockExpired
}));

let amountProps: DepositAmountViewProps | undefined;
let reviewProps: DepositReviewViewProps | undefined;
let tokenSheetProps: DepositTokenSheetProps | undefined;
jest.mock('screens/deposit-flow/DepositAmountView', () => ({
  DepositAmountView: (props: DepositAmountViewProps) => {
    amountProps = props;
    return (
      <div data-testid="amount-view">
        {props.field}
        {props.notice}
        <button type="button" onClick={props.onReview} disabled={!props.isValidAmount}>
          review
        </button>
        <button type="button" onClick={props.onSelectToken}>
          token
        </button>
      </div>
    );
  }
}));
jest.mock('screens/deposit-flow/DepositReviewView', () => ({
  DepositReviewView: (props: DepositReviewViewProps) => {
    reviewProps = props;
    return (
      <div data-testid="review-view">
        {props.notice}
        <button type="button" onClick={props.onConfirm} disabled={props.confirmDisabled}>
          slide
        </button>
      </div>
    );
  }
}));
jest.mock('screens/deposit-flow/DepositTokenSheet', () => ({
  DepositTokenSheet: (props: DepositTokenSheetProps) => {
    tokenSheetProps = props;
    return null;
  }
}));

const RELAY = '0x1111111111111111111111111111111111111111';
const CONFIG: NearIntentsConfig = { serviceUrl: 'https://one-click.test', chains: [], midenAssets: [] };
const WSOL = { assetId: 'miden:wsol', blockchain: 'miden', symbol: 'wSOL', decimals: 8, faucetId: 'wsol' };
const USDCX = { assetId: 'miden:usdcx', blockchain: 'miden', symbol: 'USDCx', decimals: 6, faucetId: 'usdcx' };
const CATALOG: NearIntentsCatalog = {
  chains: [
    {
      id: 'sol',
      name: 'Solana',
      addressKind: 'solana',
      tokens: [
        {
          symbol: 'SOL',
          asset: { assetId: 'sol:SOL', blockchain: 'sol', symbol: 'SOL', decimals: 9 },
          outputs: [WSOL]
        }
      ]
    },
    {
      id: 'eth',
      name: 'Ethereum',
      addressKind: 'evm',
      tokens: [
        {
          symbol: 'USDC',
          asset: { assetId: 'eth:USDC', blockchain: 'eth', symbol: 'USDC', decimals: 6, contractAddress: '0xc1' },
          outputs: [USDCX]
        }
      ]
    },
    {
      id: 'btc',
      name: 'Bitcoin',
      addressKind: 'bitcoin',
      tokens: [
        {
          symbol: 'BTC',
          asset: { assetId: 'btc:BTC', blockchain: 'btc', symbol: 'BTC', decimals: 8 },
          outputs: [WSOL]
        }
      ]
    }
  ]
};
const SOLANA = { id: 'solana', name: 'Solana' };
const ETHEREUM = { id: 'ethereum', name: 'Ethereum' };
const SOL_ID = 'near:sol:sol:SOL:miden:wsol';
const BTC_ID = 'near:btc:btc:BTC:miden:wsol';
const PAIRS: DepositPairs = {
  networks: [ETHEREUM, SOLANA, { id: 'bitcoin', name: 'Bitcoin' }],
  pairs: [
    {
      option: {
        id: '1:CIRCLE_USDC',
        symbol: 'USDC',
        receivedSymbol: 'USDCx',
        logoFaucetId: 'usdcx',
        network: ETHEREUM
      },
      relay: {
        option: {
          id: '1:CIRCLE_USDC',
          symbol: 'USDC',
          receivedSymbol: 'USDCx',
          logoFaucetId: 'usdcx',
          network: ETHEREUM
        },
        chainId: 1,
        token: 'CIRCLE_USDC',
        address: '0xc1',
        routes: ['usdcx', 'epoch']
      },
      near: { chainId: 'eth', tokenAssetId: 'eth:USDC', outputAssetId: 'miden:usdcx' }
    },
    {
      option: { id: '1:ETH', symbol: 'ETH', receivedSymbol: 'ETH', logoFaucetId: undefined, network: ETHEREUM },
      relay: {
        option: { id: '1:ETH', symbol: 'ETH', receivedSymbol: 'ETH', logoFaucetId: undefined, network: ETHEREUM },
        chainId: 1,
        token: 'ETH',
        address: '0x0000000000000000000000000000000000000000',
        routes: ['agglayer']
      }
    },
    {
      option: { id: SOL_ID, symbol: 'SOL', receivedSymbol: 'wSOL', logoFaucetId: 'wsol', network: SOLANA },
      near: { chainId: 'sol', tokenAssetId: 'sol:SOL', outputAssetId: 'miden:wsol' }
    },
    {
      option: { id: BTC_ID, symbol: 'BTC', receivedSymbol: 'wSOL', logoFaucetId: 'wsol', network: SOLANA },
      near: { chainId: 'btc', tokenAssetId: 'btc:BTC', outputAssetId: 'miden:wsol' }
    }
  ]
};

function request(refundTo: string): OneClickQuoteRequest {
  return {
    amount: '2000000000',
    originAsset: { assetId: 'sol:SOL', blockchain: 'sol', symbol: 'SOL', decimals: 9 },
    destinationAsset: WSOL,
    refundTo,
    recipient: 'miden-account',
    deadline: '2026-11-27T00:05:00.000Z',
    slippageTolerance: 100
  };
}

function quote(refundTo: string, dry = true): OneClickQuoteResponse {
  return {
    correlationId: 'c',
    timestamp: '2026-11-27T00:00:00.000Z',
    signature: 's',
    quoteRequest: {
      dry,
      swapType: 'EXACT_INPUT',
      slippageTolerance: 100,
      originAsset: 'sol:SOL',
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: 'miden:wsol',
      amount: '2000000000',
      refundTo,
      refundType: 'ORIGIN_CHAIN',
      recipient: 'miden-account',
      recipientType: 'DESTINATION_CHAIN',
      deadline: '2026-11-27T00:05:00.000Z'
    },
    quote: {
      amountIn: '2000000000',
      amountInFormatted: '2',
      amountInUsd: '360',
      minAmountIn: '2000000000',
      amountOut: '196000000',
      amountOutFormatted: '1.96',
      amountOutUsd: '352.8',
      minAmountOut: '195000000',
      timeEstimate: 120,
      ...(dry ? {} : { depositAddress: 'DepositAddr', deadline: '2026-11-27T00:30:00.000Z' })
    }
  };
}

// The wrapped SOL mint: 32 bytes in base58, a valid Solana refund address.
const SOL_REFUND = 'So11111111111111111111111111111111111111112';
const ACCOUNT: WalletAccount = {
  publicKey: 'miden-account',
  name: 'Account 1',
  isPublic: true,
  type: WalletType.Guardian,
  hdIndex: 0,
  authScheme: 'ecdsa',
  relayEvmAddress: RELAY
};

function props(overrides: Partial<NearDepositFlowProps> = {}): NearDepositFlowProps {
  return {
    config: CONFIG,
    catalog: CATALOG,
    midenAccount: ACCOUNT,
    pairs: PAIRS,
    initialPairId: SOL_ID,
    initialAmount: '2',
    onRelay: jest.fn(),
    onClose: jest.fn(),
    ...overrides
  };
}

function lastQuoteInput(): NearDepositQuoteInput | undefined {
  return mockQuoteInputs[mockQuoteInputs.length - 1];
}

function typeRefund(value: string) {
  fireEvent.change(screen.getByTestId('near-deposit-refund'), { target: { value } });
}

beforeEach(() => {
  mockUseRealQuote = false;
  mockQuote = { loading: false };
  mockQuoteInputs.length = 0;
  mockCap = { state: 'none' };
  mockExpired = false;
  mockMobile = false;
  mockPriceSymbols = {};
  mockTokenQuotes = {};
  useWalletStore.setState({ tokenPrices: {} });
  mockPublicKey = 'miden-account';
  mockPageActive = true;
  mockBackHandler = undefined;
  amountProps = undefined;
  reviewProps = undefined;
  tokenSheetProps = undefined;
  jest.mocked(requestOneClickQuote).mockReset();
  jest.mocked(persistNearIntentsDeposit).mockReset();
  jest.mocked(navigate).mockReset();
  jest.mocked(reportUserVisibleError).mockReset();
});
afterEach(cleanup);

describe('NearDepositFlow amount step', () => {
  it('opens on the pair and amount it is given, with the NEAR Intents route and the quote values', () => {
    mockQuote = {
      loading: false,
      request: request(SOL_REFUND),
      quote: quote(SOL_REFUND),
      amountUnits: 2_000_000_000n
    };
    render(<NearDepositFlow {...props()} />);

    expect(screen.getByTestId('header')).toHaveTextContent('depositFlowTitle');
    expect(amountProps).toMatchObject({
      amount: '2',
      decimals: 9,
      amountUsd: 360,
      sourceToken: { symbol: 'SOL', logoFaucetId: 'wsol' },
      receivedToken: { symbol: 'wSOL', logoFaucetId: 'wsol' },
      network: SOLANA,
      routeName: 'depositFlowNearRoute',
      routes: [expect.objectContaining({ id: 'near-intents', selected: true })],
      arrivesIn: 'depositFlowNearArrives',
      networkGas: 'depositFlowNearGasIncluded',
      received: { amount: 196_000_000n, decimals: 8 },
      receivedUsd: 352.8,
      bridgeFee: { kind: 'amount', value: { amount: 40_000_000n, decimals: 9 } }
    });
    expect(lastQuoteInput()).toMatchObject({ config: CONFIG, amount: '2', recipient: 'miden-account', active: true });
    expect(lastQuoteInput()?.route?.chain.id).toBe('sol');
  });

  it('opens on the first NEAR Intents pair when the pair it is given has none', () => {
    render(<NearDepositFlow {...props({ initialPairId: '1:ETH' })} />);
    expect(amountProps?.sourceToken.symbol).toBe('USDC');
  });

  it('keeps the NEAR Intents pair and amount when the relay adds a route for that pair', () => {
    const shared = PAIRS.pairs.find(pair => pair.option.id === '1:CIRCLE_USDC');
    const selection = shared?.near;
    if (shared === undefined || selection === undefined) throw new Error('The shared pair is missing');
    const nearId = nearPairId(selection);
    const pairs = {
      ...PAIRS,
      pairs: [
        ...PAIRS.pairs.filter(pair => pair.relay === undefined),
        { option: { ...shared.option, id: nearId }, near: selection }
      ]
    };
    const flowProps = props({ pairs, initialPairId: nearId });
    const { rerender } = render(<NearDepositFlow {...flowProps} />);

    const relayPairs = {
      ...PAIRS,
      pairs: [...PAIRS.pairs.filter(pair => pair.relay === undefined), ...PAIRS.pairs.filter(pair => pair.relay)]
    };
    rerender(<NearDepositFlow {...flowProps} pairs={relayPairs} />);

    expect(lastQuoteInput()).toMatchObject({ amount: '2', route: { chain: { id: 'eth' } } });
    expect(amountProps?.routes).toHaveLength(3);
  });

  it('draws nothing when no pair has a NEAR Intents route', () => {
    const { container } = render(
      <NearDepositFlow {...props({ pairs: { networks: [], pairs: [] }, initialPairId: undefined })} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the fee as loading while a quote is on its way, and a dash with no amount', () => {
    mockQuote = { loading: true, request: request(SOL_REFUND), amountUnits: 2_000_000_000n };
    const { rerender } = render(<NearDepositFlow {...props()} />);
    expect(amountProps?.bridgeFee).toEqual({ kind: 'rate', text: 'loading' });
    expect(amountProps?.received).toBeUndefined();
    expect(amountProps?.isValidAmount).toBe(false);

    mockQuote = { loading: false };
    rerender(<NearDepositFlow {...props({ initialAmount: '' })} />);
    expect(amountProps?.bridgeFee).toEqual({ kind: 'rate', text: '–' });
  });

  it('says a failed quote, and that 1Click has no liquidity for the amount', async () => {
    jest.useFakeTimers();
    try {
      mockQuote = { loading: false, request: request(SOL_REFUND), error: new Error('down') };
      const { rerender } = render(<NearDepositFlow {...props()} />);
      expect(screen.getByTestId('near-deposit-quote-failed')).toHaveTextContent('oneClickQuoteUnavailable');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      expect(reportUserVisibleError).toHaveBeenCalledWith('oneClickQuoteUnavailable', 'notice', {
        kind: 'one_click_quote',
        oneClickQuoteFailure: 'other'
      });

      mockQuote = {
        loading: false,
        request: request(SOL_REFUND),
        error: Object.assign(new Error('none'), { code: 'no_liquidity' })
      };
      rerender(<NearDepositFlow {...props()} />);
      expect(screen.getByTestId('near-deposit-quote-failed')).toHaveTextContent('depositFlowRouteUnavailableAmount');
      expect(amountProps?.routes[0]?.unavailable).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('forwards the closed 1Click quote failure category for an HTTP error on the notice warning', async () => {
    jest.useFakeTimers();
    try {
      mockQuote = { loading: false, request: request(SOL_REFUND), error: new OneClickHttpError(503) };
      render(<NearDepositFlow {...props()} />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      expect(reportUserVisibleError).toHaveBeenCalledWith('oneClickQuoteUnavailable', 'notice', {
        kind: 'one_click_quote',
        oneClickQuoteFailure: 'upstream'
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('shows the cap notice and holds Review over the cap', () => {
    mockQuote = { loading: false, request: request(SOL_REFUND), quote: quote(SOL_REFUND), amountUnits: 1n };
    mockCap = { state: 'exceeded', capUsd: 1232, heldUsd: 1000, depositUsd: 352.8 };
    const { rerender } = render(<NearDepositFlow {...props()} />);
    typeRefund(SOL_REFUND);
    expect(amountProps?.depositCapUsd).toBe(1232);
    expect(amountProps?.isValidAmount).toBe(false);

    mockCap = { state: 'unpriced', capUsd: 1232 };
    rerender(<NearDepositFlow {...props()} />);
    expect(amountProps?.depositCapUsd).toBeUndefined();
    expect(amountProps?.depositCapUnpriced).toContain('bridgeDepositBalanceCapUnpriced');
    expect(amountProps?.isValidAmount).toBe(false);
  });

  it('holds Review on an expired quote', () => {
    mockQuote = { loading: false, request: request(SOL_REFUND), quote: quote(SOL_REFUND), amountUnits: 1n };
    mockExpired = true;
    render(<NearDepositFlow {...props()} />);
    typeRefund(SOL_REFUND);
    expect(amountProps?.isValidAmount).toBe(false);
  });
});

describe('NearDepositFlow refund address', () => {
  it('asks for the address on an EVM chain and never fills in an address of the account', () => {
    const evmAddress = '0x2222222222222222222222222222222222222222';
    mockQuote = { loading: false, request: request(evmAddress), quote: quote(evmAddress), amountUnits: 1n };
    render(
      <NearDepositFlow {...props({ initialPairId: '1:CIRCLE_USDC', midenAccount: { ...ACCOUNT, evmAddress } })} />
    );
    expect(screen.getByTestId('near-deposit-refund')).toHaveValue('');
    expect(lastQuoteInput()?.refundTo).toBeUndefined();
    expect(amountProps?.isValidAmount).toBe(false);

    typeRefund(evmAddress);
    expect(lastQuoteInput()?.refundTo).toBe(evmAddress);
    expect(amountProps?.isValidAmount).toBe(true);
  });

  it('asks for the address on another chain, refuses one that is not valid, and quotes with a valid one', async () => {
    jest.useFakeTimers();
    try {
      mockQuote = { loading: false, request: request(SOL_REFUND), quote: quote(SOL_REFUND), amountUnits: 1n };
      render(<NearDepositFlow {...props()} />);
      expect(screen.getByTestId('near-deposit-refund-hint')).toHaveTextContent('nearIntentsRefundHint');
      expect(lastQuoteInput()?.refundTo).toBeUndefined();
      expect(amountProps?.isValidAmount).toBe(false);

      typeRefund('0xnot-solana');
      expect(screen.getByTestId('near-deposit-refund-error')).toHaveTextContent('nearIntentsRefundInvalid');
      expect(screen.getByTestId('near-deposit-refund')).toHaveAttribute('aria-invalid', 'true');
      expect(amountProps?.isValidAmount).toBe(false);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      expect(reportUserVisibleError).toHaveBeenCalledWith('invalidAddress', 'field');

      typeRefund(` ${SOL_REFUND} `);
      expect(screen.queryByTestId('near-deposit-refund-error')).not.toBeInTheDocument();
      expect(lastQuoteInput()?.refundTo).toBe(SOL_REFUND);
      expect(amountProps?.isValidAmount).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('pastes the address from the clipboard on mobile', async () => {
    mockMobile = true;
    mockClipboard = { value: ` ${SOL_REFUND} `, type: 'text/plain' };
    render(<NearDepositFlow {...props()} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('near-deposit-refund-paste'));
    });
    expect(screen.getByTestId('near-deposit-refund')).toHaveValue(SOL_REFUND);
    await waitFor(() => expect(screen.queryByTestId('near-deposit-refund-paste')).not.toBeInTheDocument());
  });

  it('keeps the field as it is when the clipboard has no text or cannot be read', async () => {
    mockMobile = true;
    mockClipboard = { value: 'image', type: 'image/png' };
    render(<NearDepositFlow {...props()} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('near-deposit-refund-paste'));
    });
    expect(screen.getByTestId('near-deposit-refund')).toHaveValue('');
    mockClipboard = new Error('denied');
    await act(async () => {
      fireEvent.click(screen.getByTestId('near-deposit-refund-paste'));
    });
    expect(screen.getByTestId('near-deposit-refund')).toHaveValue('');
  });

  it('clears a typed address when the next pair is on a chain of another kind', () => {
    render(<NearDepositFlow {...props()} />);
    typeRefund(SOL_REFUND);
    act(() => tokenSheetProps?.onSelect(BTC_ID));
    expect(screen.getByTestId('near-deposit-refund')).toHaveValue('');
    expect(amountProps?.sourceToken.symbol).toBe('BTC');
  });
});

describe('NearDepositFlow review and slide', () => {
  function toReview(overrides?: Partial<NearDepositFlowProps>) {
    mockQuote = {
      loading: false,
      request: request(SOL_REFUND),
      quote: quote(SOL_REFUND),
      amountUnits: 2_000_000_000n
    };
    const view = render(<NearDepositFlow {...props(overrides)} />);
    typeRefund(SOL_REFUND);
    fireEvent.click(screen.getByRole('button', { name: 'review' }));
    return view;
  }

  it('shows the review with the quote values and the fee share', () => {
    toReview();
    expect(screen.getByTestId('header')).toHaveTextContent('depositFlowReviewTitle');
    expect(reviewProps).toMatchObject({
      received: { amount: 196_000_000n, decimals: 8 },
      receivedUsd: 352.8,
      amount: { amount: 2_000_000_000n, decimals: 9 },
      routeName: 'depositFlowNearRoute',
      arrivesIn: 'depositFlowNearArrives',
      networkGas: 'depositFlowNearGasIncluded',
      confirmDisabled: false
    });
    expect(reviewProps?.feeShare).toBeCloseTo(0.02);
  });

  it('keeps the reviewed quote visible while requesting a deposit address and after a request error', async () => {
    mockUseRealQuote = true;
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let fail: (error: Error) => void = () => undefined;
    jest
      .mocked(requestOneClickQuote)
      .mockResolvedValueOnce(quote(SOL_REFUND))
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));

    try {
      render(<NearDepositFlow {...props()} />);
      typeRefund(SOL_REFUND);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS);
      });
      fireEvent.click(screen.getByRole('button', { name: 'review' }));
      const reviewed = {
        received: { amount: 196_000_000n, decimals: 8 },
        receivedUsd: 352.8,
        bridgeFee: reviewProps?.bridgeFee,
        feeShare: reviewProps?.feeShare
      };
      expect(reviewed.feeShare).toBeCloseTo(0.02);

      fireEvent.click(screen.getByRole('button', { name: 'slide' }));
      const pending = reviewProps;
      await act(async () => {
        fail(new Error('unavailable'));
      });

      expect(pending).toMatchObject({ ...reviewed, confirmDisabled: true });
      expect(reviewProps).toMatchObject({ ...reviewed, confirmDisabled: true });
      expect(screen.getByTestId('near-deposit-submit-failed')).toBeInTheDocument();
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('asks for the deposit quote, saves the row and opens its deposit page on the slide', async () => {
    toReview();
    const depositQuote = quote(SOL_REFUND, false);
    jest.mocked(requestOneClickQuote).mockResolvedValue(depositQuote);
    jest.mocked(persistNearIntentsDeposit).mockResolvedValue('row 1');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    });

    const [config, sent, dry] = jest.mocked(requestOneClickQuote).mock.calls[0] ?? [];
    expect(config).toBe(CONFIG);
    expect(dry).toBe(false);
    expect(sent).toMatchObject({ amount: '2000000000', refundTo: SOL_REFUND, recipient: 'miden-account' });
    expect(persistNearIntentsDeposit).toHaveBeenCalledWith(
      expect.objectContaining({
        quote: depositQuote,
        config: CONFIG,
        network: 'mainnet',
        accountId: 'miden-account',
        accountAddress: 'miden-account',
        faucetId: 'wsol'
      })
    );
    expect(navigate).toHaveBeenCalledWith('/receive/near-intents/row%201');
  });

  it('reports a deposit address only after its tracking row is saved and before navigation', async () => {
    const recordReport = jest.fn();
    const reportDeposit: NonNullable<NearDepositFlowProps['reportDeposit']> = async attempt => {
      recordReport();
      const result = await attempt();
      expect(persistNearIntentsDeposit).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
      return result;
    };
    toReview({ reportDeposit });
    jest.mocked(requestOneClickQuote).mockResolvedValue(quote(SOL_REFUND, false));
    jest.mocked(persistNearIntentsDeposit).mockResolvedValue('row 1');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    });

    expect(recordReport).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/receive/near-intents/row%201');
  });

  it('says a failed deposit quote and puts the slide back', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    toReview();
    const resetKey = reviewProps?.confirmResetKey;
    jest.mocked(requestOneClickQuote).mockRejectedValue(new Error('expired'));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    });

    expect(screen.getByTestId('near-deposit-submit-failed')).toHaveTextContent('nearIntentsDepositAddressFailed');
    expect(reviewProps?.confirmResetKey).not.toBe(resetKey);
    expect(persistNearIntentsDeposit).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    jest.mocked(console.warn).mockRestore();
  });

  it('saves no row when the route changed while the deposit quote was on its way', async () => {
    const view = toReview();
    let answer: (value: OneClickQuoteResponse) => void = () => undefined;
    jest.mocked(requestOneClickQuote).mockReturnValue(new Promise(resolve => (answer = resolve)));

    fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    expect(reviewProps?.confirmDisabled).toBe(true);
    mockQuote = { ...mockQuote, request: { ...request(SOL_REFUND), amount: '3000000000' } };
    view.rerender(<NearDepositFlow {...props()} />);
    await act(async () => {
      answer(quote(SOL_REFUND, false));
    });

    expect(persistNearIntentsDeposit).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(reviewProps?.confirmDisabled).toBe(false);
  });

  it('ends a submit when the account changes while the deposit quote is out, and frees the review', async () => {
    const view = toReview();
    let answer: (value: OneClickQuoteResponse) => void = () => undefined;
    jest.mocked(requestOneClickQuote).mockReturnValue(new Promise(resolve => (answer = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    expect(reviewProps?.confirmDisabled).toBe(true);
    const resetKey = reviewProps?.confirmResetKey;
    const [, , , , signal] = jest.mocked(requestOneClickQuote).mock.calls[0] ?? [];

    mockPublicKey = 'other-account';
    view.rerender(<NearDepositFlow {...props()} />);
    await act(async () => {
      answer(quote(SOL_REFUND, false));
    });

    expect(persistNearIntentsDeposit).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('near-deposit-submit-failed')).not.toBeInTheDocument();
    expect(reviewProps?.confirmDisabled).toBe(false);
    // The slide is put back: a completed slide takes no second confirmation until its reset key changes.
    expect(reviewProps?.confirmResetKey).not.toBe(resetKey);
    expect(signal?.aborted).toBe(true);
    // The back works again: the review is not a dead end.
    act(() => {
      mockBackHandler?.();
    });
    expect(screen.getByTestId('header')).toHaveTextContent('depositFlowTitle');
  });

  it('ends a submit when another page covers the flow while the deposit quote is out', async () => {
    const view = toReview();
    let answer: (value: OneClickQuoteResponse) => void = () => undefined;
    jest.mocked(requestOneClickQuote).mockReturnValue(new Promise(resolve => (answer = resolve)));
    jest.mocked(persistNearIntentsDeposit).mockResolvedValue('row 1');
    fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    const resetKey = reviewProps?.confirmResetKey;
    const [, , , , signal] = jest.mocked(requestOneClickQuote).mock.calls[0] ?? [];

    mockPageActive = false;
    view.rerender(<NearDepositFlow {...props()} />);
    await act(async () => {
      answer(quote(SOL_REFUND, false));
    });

    expect(persistNearIntentsDeposit).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(true);
    // Back on screen, the slide can run again: it is enabled and put back.
    mockPageActive = true;
    view.rerender(<NearDepositFlow {...props()} />);
    expect(reviewProps?.confirmDisabled).toBe(false);
    expect(reviewProps?.confirmResetKey).not.toBe(resetKey);
  });

  it('refuses a second slide and the back while a submit is out, and says a failed save', async () => {
    toReview();
    let answer: (value: OneClickQuoteResponse) => void = () => undefined;
    jest.mocked(requestOneClickQuote).mockReturnValue(new Promise(resolve => (answer = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'slide' }));
    // A second slide and the back are refused while the first is out.
    act(() => {
      reviewProps?.onConfirm();
      mockBackHandler?.();
    });
    expect(requestOneClickQuote).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('review-view')).toBeInTheDocument();
    jest.mocked(persistNearIntentsDeposit).mockRejectedValue(new Error('storage'));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await act(async () => {
      answer(quote(SOL_REFUND, false));
    });
    expect(screen.getByTestId('near-deposit-submit-failed')).toBeInTheDocument();
    jest.mocked(console.warn).mockRestore();
  });

  it('refuses a slide whose request carries a preview refund address', () => {
    mockQuote = {
      loading: false,
      request: request('ES452S7HwooFCN93gENCAzQ8oSywVFpjNHFGRv4kUgtx'),
      quote: quote(SOL_REFUND),
      amountUnits: 1n
    };
    render(<NearDepositFlow {...props()} />);
    typeRefund(SOL_REFUND);
    fireEvent.click(screen.getByRole('button', { name: 'review' }));
    act(() => {
      reviewProps?.onConfirm();
    });
    expect(requestOneClickQuote).not.toHaveBeenCalled();
  });

  it('goes back to the amount step from the review, and leaves from the amount step', () => {
    const onClose = jest.fn();
    mockQuote = { loading: false, request: request(SOL_REFUND), quote: quote(SOL_REFUND), amountUnits: 1n };
    render(<NearDepositFlow {...props({ onClose })} />);
    typeRefund(SOL_REFUND);
    fireEvent.click(screen.getByRole('button', { name: 'review' }));
    fireEvent.click(screen.getByRole('button', { name: 'header-close' }));
    expect(screen.getByTestId('amount-view')).toBeInTheDocument();
    act(() => {
      mockBackHandler?.();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'header-back' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('NearDepositFlow hand-over', () => {
  it('offers the union in the token sheet and hands a pair that the relay serves to the relay', () => {
    const onRelay = jest.fn();
    render(<NearDepositFlow {...props({ onRelay })} />);
    fireEvent.click(screen.getByRole('button', { name: 'token' }));
    expect(tokenSheetProps).toMatchObject({ open: true, networkId: 'solana', selectedId: SOL_ID });
    expect(tokenSheetProps?.tokens.map(token => token.id)).toEqual(['1:CIRCLE_USDC', '1:ETH', SOL_ID, BTC_ID]);
    expect(tokenSheetProps?.networks).toBe(PAIRS.networks);

    act(() => tokenSheetProps?.onSelect('1:ETH'));
    expect(onRelay).toHaveBeenCalledWith({ pairId: '1:ETH', amount: '2' });
    expect(tokenSheetProps?.open).toBe(false);
  });

  it('keeps the flow on a pick of the same row or of an unknown id', () => {
    const onRelay = jest.fn();
    render(<NearDepositFlow {...props({ onRelay })} />);
    act(() => tokenSheetProps?.onSelect(SOL_ID));
    act(() => tokenSheetProps?.onSelect('nothing'));
    expect(onRelay).not.toHaveBeenCalled();
    expect(amountProps?.sourceToken.symbol).toBe('SOL');
  });

  it('lists the relay routes of a pair that the relay also serves, and hands a relay route back with the amount', () => {
    const onRelay = jest.fn();
    const evmQuote = quote(RELAY);
    mockQuote = {
      loading: false,
      request: request(RELAY),
      // 2 USDC in, 1.96 USDCx out.
      quote: { ...evmQuote, quote: { ...evmQuote.quote, amountOut: '1960000' } },
      amountUnits: 2_000_000n
    };
    render(<NearDepositFlow {...props({ initialPairId: '1:CIRCLE_USDC', onRelay })} />);

    // Only NEAR Intents has a quote here, so only its row has an amount; the relay rows follow it.
    expect(amountProps?.routes.map(option => [option.id, option.selected, option.received])).toEqual([
      ['near-intents', true, { amount: 1_960_000n, decimals: 6 }],
      ['usdcx', false, undefined],
      ['epoch', false, undefined]
    ]);
    expect(amountProps?.routePicked).toBe(false);

    act(() => amountProps?.onSelectRoute('near-intents'));
    expect(onRelay).not.toHaveBeenCalled();
    act(() => amountProps?.onSelectRoute('epoch'));
    expect(onRelay).toHaveBeenCalledWith({ pairId: '1:CIRCLE_USDC', amount: '2', route: 'epoch' });
  });

  it('shows what the relay screen knew when its list picked NEAR Intents, for that amount only', () => {
    const onRelay = jest.fn();
    const evmQuote = quote(RELAY);
    const shown = { ...evmQuote, quote: { ...evmQuote.quote, amountOut: '1960000' } };
    const relayReceived = { amount: 1_970_000n, decimals: 6 };
    const picked = {
      relayRoutes: [
        { id: 'usdcx', name: 'Circle', arrivesIn: '', received: relayReceived, selected: true },
        { id: 'epoch', name: 'Epoch', arrivesIn: '', unavailable: true, selected: false }
      ],
      quote: shown
    };
    mockQuote = { loading: true, request: request(RELAY), amountUnits: 2_000_000n };
    render(<NearDepositFlow {...props({ initialPairId: '1:CIRCLE_USDC', initialAmount: '2', picked, onRelay })} />);

    expect(amountProps?.routePicked).toBe(true);
    // The numbers of the list, with no jump to 0.00; Review still waits for a quote of this flow.
    expect(amountProps?.received).toEqual({ amount: 1_960_000n, decimals: 6 });
    expect(amountProps?.isValidAmount).toBe(false);
    expect(amountProps?.routes.map(option => [option.id, option.received, option.unavailable])).toEqual([
      ['usdcx', relayReceived, undefined],
      ['near-intents', { amount: 1_960_000n, decimals: 6 }, false],
      ['epoch', undefined, true]
    ]);
    act(() => amountProps?.onSelectRoute('usdcx'));
    expect(onRelay).toHaveBeenLastCalledWith({
      pairId: '1:CIRCLE_USDC',
      amount: '2',
      route: 'usdcx',
      received: relayReceived
    });

    act(() => amountProps?.onAmountChange('3'));
    expect(amountProps?.received).toBeUndefined();
    expect(amountProps?.routes.every(option => option.received === undefined && !option.unavailable)).toBe(true);
  });

  it('gives a relay route no amount in the list of routes, Agglayer too', () => {
    const pairs: DepositPairs = {
      ...PAIRS,
      pairs: PAIRS.pairs.map(pair =>
        pair.relay === undefined || pair.option.id !== '1:CIRCLE_USDC'
          ? pair
          : { ...pair, relay: { ...pair.relay, routes: ['agglayer'] } }
      )
    };
    // An amount is typed and NEAR Intents has no quote yet: the flow knows the numbers of no route.
    mockQuote = { loading: true, request: request(RELAY), amountUnits: 2_000_000n };
    render(<NearDepositFlow {...props({ pairs, initialPairId: '1:CIRCLE_USDC' })} />);
    const agglayer = amountProps?.routes.find(option => option.id === 'agglayer');
    expect(agglayer).toBeDefined();
    expect(agglayer?.received).toBeUndefined();
  });

  it('never uses the destination token price for a cross-asset deposit and rejects nominal or stale quotes', () => {
    const now = Date.now();
    const ready: TokenPriceInfo = {
      price: 150,
      change24h: 0,
      percentageChange24h: 0,
      observedAt: now,
      kind: 'market'
    };
    mockPriceSymbols = { wsol: 'SOL' };
    mockTokenQuotes = { wsol: ready };
    useWalletStore.setState({ tokenPrices: { SOL: ready } });

    mockQuote = { loading: true, request: request(RELAY), amountUnits: 100_000_000n };
    const btcView = render(<NearDepositFlow {...props({ pairs: PAIRS, initialPairId: BTC_ID })} />);
    expect(amountProps?.amountUsd).toBeUndefined();
    btcView.unmount();

    // Same underlying asset (SOL -> wSOL) uses the ready market quote.
    mockQuote = { loading: true, request: request(RELAY), amountUnits: 2_000_000_000n };
    const solView = render(<NearDepositFlow {...props({ pairs: PAIRS, initialPairId: SOL_ID })} />);
    expect(amountProps?.amountUsd).toBe(300);

    // Nominal quote is rejected.
    const nominal: TokenPriceInfo = { ...ready, kind: 'nominal' };
    mockTokenQuotes = { wsol: nominal };
    solView.rerender(<NearDepositFlow {...props({ pairs: PAIRS, initialPairId: SOL_ID })} />);
    expect(amountProps?.amountUsd).toBeUndefined();

    // Stale quote (> USD_QUOTE_MAX_AGE_MS) is rejected.
    const stale: TokenPriceInfo = { ...ready, observedAt: now - USD_QUOTE_MAX_AGE_MS - 1 };
    mockTokenQuotes = { wsol: stale };
    solView.rerender(<NearDepositFlow {...props({ pairs: PAIRS, initialPairId: SOL_ID })} />);
    expect(amountProps?.amountUsd).toBeUndefined();

    solView.unmount();
  });

  it('keeps the ready USD fallback for USDC -> USDCx when priceSymbolFor returns USDCX', () => {
    const readyUsdc: TokenPriceInfo = {
      price: 1,
      change24h: 0,
      percentageChange24h: 0,
      kind: 'fixed'
    };
    mockPriceSymbols = { usdcx: 'USDCX' };
    mockTokenQuotes = { usdcx: readyUsdc };
    useWalletStore.setState({ tokenPrices: { USDCX: readyUsdc } });
    mockQuote = { loading: true, request: request(RELAY), amountUnits: 5_000_000n };

    render(<NearDepositFlow {...props({ pairs: PAIRS, initialPairId: '1:CIRCLE_USDC' })} />);
    expect(amountProps?.amountUsd).toBe(5);
  });

  it('clears a ready market quote fallback when USD_QUOTE_MAX_AGE_MS elapses without rerendering', () => {
    jest.useFakeTimers();
    try {
      const now = Date.now();
      const ready: TokenPriceInfo = {
        price: 150,
        change24h: 0,
        percentageChange24h: 0,
        observedAt: now,
        kind: 'market'
      };
      mockPriceSymbols = { wsol: 'SOL' };
      mockTokenQuotes = { wsol: ready };
      useWalletStore.setState({ tokenPrices: { SOL: ready } });
      mockQuote = { loading: true, request: request(RELAY), amountUnits: 2_000_000_000n };

      render(<NearDepositFlow {...props({ pairs: PAIRS, initialPairId: SOL_ID })} />);
      expect(amountProps?.amountUsd).toBe(300);

      act(() => {
        jest.advanceTimersByTime(USD_QUOTE_MAX_AGE_MS + 1);
      });
      expect(amountProps?.amountUsd).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
