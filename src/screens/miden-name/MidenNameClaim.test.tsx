import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import type { MidenNameQuote } from 'lib/miden/name/reads';
import { _resetCanonicalWalletAccountIdsForTest } from 'lib/miden/sdk/helpers';
import { SpendingLimitAuthorizationRequiredError } from 'lib/miden/spending-limits/types';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { MidenNameClaim } from './MidenNameClaim';

jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual<typeof import('lib/telemetry/user-visible-error')>('lib/telemetry/user-visible-error'),
  reportUserVisibleError: jest.fn()
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const values = opts ? Object.values(opts) : [];
      return values.length > 0 ? `${key}_${values.join('_')}` : key;
    }
  })
}));

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  navigate: (...args: unknown[]) => mockNavigate(...args),
  HistoryAction: { Push: 'push', Replace: 'replace' }
}));

jest.mock('app/hooks/useBackWithFallback', () => ({
  useBackWithFallback: () => jest.fn()
}));

jest.mock('lib/platform', () => ({
  isExtension: jest.fn(() => true),
  hasExtensionRuntime: jest.fn(() => true),
  isMobile: jest.fn(() => false)
}));

const mockHapticMedium = jest.fn();
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: () => mockHapticMedium()
}));

jest.mock('components/NetworkModeBanner', () => ({ NetworkModeBanner: () => null }));
jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { CheckboxCircleFill: 'checkbox-circle-fill', ChevronLeft: 'chevron-left', Close: 'close' }
}));

jest.mock('lib/shared/format', () => ({
  formatAmount: (amount: bigint, decimals: number) => String(Number(amount) / 10 ** decimals)
}));

let mockWasmReady = false;
const mockEnsureSdkWasmReady = jest.fn(async () => {
  mockWasmReady = true;
});
jest.mock('lib/miden-chain/constants', () => ({
  ensureSdkWasmReady: () => mockEnsureSdkWasmReady()
}));
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const actual = jest.requireActual('@miden-sdk/miden-sdk/lazy');
  const map: Record<string, string> = {
    mtst1faucetqqqqqqqqqqqqqqqqqqqqqqqqqqqq: '0x4cbdcaffe75f0a317482224dae6436',
    mtst1feeqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq: '0xfeefee00000000000000000000000000',
    mtst1regqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq: '0x16fb70069eed60110c6207189c8237'
  };
  return {
    ...actual,
    AccountId: Object.assign(jest.fn(), actual.AccountId, {
      fromHex: jest.fn((hex: string) => {
        if (!mockWasmReady) throw new Error('WASM not initialized');
        return { toString: () => hex.toLowerCase() };
      })
    }),
    Address: Object.assign(jest.fn(), actual.Address, {
      fromBech32: jest.fn((bech32: string) => {
        if (!mockWasmReady) throw new Error('WASM not initialized');
        const hex = map[bech32];
        if (!hex) throw new Error(`Unknown bech32 address: ${bech32}`);
        return { accountId: () => ({ toString: () => hex }) };
      })
    })
  };
});

jest.mock('lib/miden/name/config', () => ({
  getMidenNameConfig: () => ({ paymentFaucetIdHex: '0x4cbdcaffe75f0a317482224dae6436' }),
  MIDEN_NAME_PAYMENT_METADATA: { decimals: 6, symbol: 'USDCX' }
}));

let mockScope = 'testnet:scope-1';
jest.mock('lib/miden/name/scope', () => ({
  getMidenNameScope: () => mockScope
}));

const mockFetchMidenNameQuote = jest.fn<Promise<MidenNameQuote>, [string]>();
jest.mock('lib/miden/name/reads', () => ({
  fetchMidenNameQuote: (label: string) => mockFetchMidenNameQuote(label)
}));

const mockAssertPreconditions = jest.fn();
jest.mock('lib/miden/name/guard', () => ({
  assertRegistrationPreconditions: (...args: unknown[]) => mockAssertPreconditions(...args)
}));

const mockBuildRequest = jest.fn();
jest.mock('lib/miden/name/note', () => ({
  buildRegisterNameRequest: (...args: unknown[]) => mockBuildRequest(...args),
  registerNameRowAccounts: () => ({
    network: 'testnet',
    paymentFaucetId: 'mtst1miden',
    registryAccountId: 'mtst1registry'
  })
}));

const mockInitiateRegister = jest.fn();
jest.mock('lib/miden/transaction/initiate', () => ({
  initiateRegisterNameTransaction: (...args: unknown[]) => mockInitiateRegister(...args)
}));

const mockRequestSWProcessing = jest.fn();
jest.mock('lib/miden/activity', () => ({
  requestSWTransactionProcessing: () => mockRequestSWProcessing(),
  startBackgroundTransactionProcessing: jest.fn()
}));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/settings/helpers', () => ({ isDelegateProofEnabled: () => true }));

interface BalanceRow {
  tokenId: string;
  balance: number;
  balanceBaseUnits?: string;
  metadata: { decimals?: number; symbol?: string };
}

const PAYMENT_BECH32 = 'mtst1faucetqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const NATIVE_BECH32 = 'mtst1feeqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const PAYMENT_ROW = { tokenId: PAYMENT_BECH32, balance: 100, metadata: { decimals: 6, symbol: 'USDCX' } };
const FUNDED_PAYMENT = { ...PAYMENT_ROW, balance: 20, balanceBaseUnits: '20000000' };
const NATIVE_ROW = { tokenId: NATIVE_BECH32, balance: 1, metadata: { decimals: 3, symbol: 'MIDEN' } };
const FUNDED_NATIVE = { ...NATIVE_ROW, balanceBaseUnits: '3210' };
const SHORT_NATIVE = { ...NATIVE_ROW, balanceBaseUnits: '3209' };

let mockBalanceRows: BalanceRow[] = [PAYMENT_ROW];
let mockBalancesLoading = false;
let mockNativeFeeFaucetId: string | null = PAYMENT_BECH32;
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: 'mtst1account', name: 'Account 1' }),
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => ({ data: mockBalanceRows, isLoading: mockBalancesLoading })
}));
jest.mock('lib/miden/front/client', () => ({
  useMidenContext: () => ({ signTransaction: jest.fn() })
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => mockNativeFeeFaucetId }));
jest.mock('app/hooks/useVerificationBaseFee', () => ({ __esModule: true, default: () => 100 }));
jest.mock('app/hooks/useNetworkFeeEstimate', () => ({ useNetworkFeeEstimate: () => '0.003 USDCX' }));

const mockStore = { assessSpendingLimit: jest.fn(), readSpendingLimit: jest.fn() };
jest.mock('lib/store', () => ({
  useWalletStore: <T,>(selector: (state: typeof mockStore) => T) => selector(mockStore)
}));

jest.mock('components/SpendingLimitChallenge', () => ({
  SpendingLimitChallenge: (props: SpendingLimitChallengeProps) => (
    <div data-testid="spending-limit-challenge">
      <button
        type="button"
        onClick={() =>
          props.onResult({
            kind: 'usd',
            id: 'authorization-1',
            accountId: props.assessment?.accountId ?? 'mtst1account',
            usdAmount: 1n,
            revision: 'revision-1',
            issuedAt: 100,
            expiresAt: 220,
            spendsDigest: 'digest'
          })
        }
      >
        authorize-limit
      </button>
    </div>
  )
}));

function quote(label: string, overrides: Partial<MidenNameQuote> = {}): MidenNameQuote {
  return {
    label,
    available: true,
    priced: true,
    priceBaseUnits: 20_000_000n,
    networkFeeBaseUnits: 210n,
    scriptAllowed: true,
    blockNum: 1,
    ...overrides
  };
}

const REQUEST = {
  requestBytes: new Uint8Array([1, 2, 3]),
  registrationNoteId: '0xnote',
  reclaimHeight: 1300,
  builtAtBlock: 1000
};

const SPENDING_LIMIT_BREACH = {
  accountId: 'mtst1account',
  usdAmount: 1n,
  revision: 'revision-1',
  assessedAt: 100,
  breach: { spent: 1n, proposedTotal: 2n, limit: 1n, overBy: 1n, resetAt: null }
};

async function typeLabel(value: string) {
  fireEvent.change(screen.getByTestId('miden-name-input'), { target: { value } });
  await act(async () => {
    jest.advanceTimersByTime(400);
    await Promise.resolve();
  });
}

describe('MidenNameClaim', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockWasmReady = false;
    mockScope = 'testnet:scope-1';
    _resetCanonicalWalletAccountIdsForTest();
    mockEnsureSdkWasmReady.mockReset();
    mockEnsureSdkWasmReady.mockImplementation(async () => {
      mockWasmReady = true;
    });
    mockBalanceRows = [PAYMENT_ROW];
    mockBalancesLoading = false;
    mockNativeFeeFaucetId = PAYMENT_BECH32;
    mockFetchMidenNameQuote.mockResolvedValue(quote('alice'));
    mockAssertPreconditions.mockResolvedValue(quote('alice'));
    mockBuildRequest.mockResolvedValue(REQUEST);
    mockInitiateRegister.mockResolvedValue('tx-1');
    mockStore.assessSpendingLimit.mockResolvedValue(undefined);
    mockStore.readSpendingLimit.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('shows the rules hint and a disabled CTA before any input', async () => {
    await act(async () => {
      render(<MidenNameClaim />);
      await Promise.resolve();
    });
    expect(screen.getByText('midenNameRules')).toBeInTheDocument();
    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
    expect(screen.getByTestId('miden-name-claim-cta')).toHaveTextContent('midenNameClaimCta');
  });

  it('shows the invalid copy and reads nothing', async () => {
    render(<MidenNameClaim />);
    await typeLabel('al!ce');
    expect(screen.getByTestId('miden-name-input-error')).toHaveTextContent('midenNameInvalidChars');
    expect(mockFetchMidenNameQuote).not.toHaveBeenCalled();
  });

  it('shows the checking copy while the quote is read', async () => {
    mockFetchMidenNameQuote.mockReturnValue(new Promise(() => undefined));
    render(<MidenNameClaim />);
    await typeLabel('alice');
    expect(screen.getByTestId('miden-name-availability')).toHaveTextContent('midenNameChecking');
    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
  });

  it.each<[string, Partial<MidenNameQuote>, string]>([
    ['available', {}, 'midenNameAvailable_alice.miden'],
    ['taken', { available: false }, 'midenNameTaken_alice.miden'],
    ['unsupported', { scriptAllowed: false }, 'midenNameRegistryUnavailable']
  ])('shows the %s copy', async (_name, overrides, copy) => {
    mockFetchMidenNameQuote.mockResolvedValue(quote('alice', overrides));
    render(<MidenNameClaim />);
    await typeLabel('alice');
    expect(screen.getByTestId('miden-name-availability')).toHaveTextContent(copy);
  });

  it('shows the error copy when the read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockFetchMidenNameQuote.mockRejectedValue(new Error('rpc down'));
    render(<MidenNameClaim />);
    await typeLabel('alice');
    expect(screen.getByTestId('miden-name-availability')).toHaveTextContent('midenNameServiceUnavailable');
    warn.mockRestore();
  });

  it('shows price, fees, total and the account, and enables the CTA', async () => {
    render(<MidenNameClaim />);
    await typeLabel('Alice');
    expect(screen.getByTestId('miden-name-price')).toHaveTextContent('midenNamePrice_5+');
    const quoteList = screen.getByTestId('miden-name-price').closest('.divide-y');
    expect(quoteList).toHaveClass('face-heading');
    expect(quoteList).not.toHaveClass('[&_[data-slot=label]]:font-semibold');
    expect(screen.getByTestId('miden-name-price')).toHaveTextContent('20 USDCX');
    expect(screen.getByTestId('miden-name-network-fee')).toHaveTextContent('0.00021 USDCX');
    expect(screen.getByTestId('miden-name-tx-fee')).toHaveTextContent('0.003 USDCX');
    // 20 + 0.00021 + 30 x 100 base units.
    expect(screen.getByTestId('miden-name-total')).toHaveTextContent('20.00321 USDCX');
    expect(screen.getByTestId('miden-name-goes-to')).toHaveTextContent('Account 1');
    const cta = screen.getByTestId('miden-name-claim-cta');
    expect(cta).toBeEnabled();
    expect(cta).toHaveTextContent('midenNameClaimName_alice.miden_20 USDCX');
  });

  it.each<[string, BalanceRow[], string | RegExp]>([
    ['the native row is missing after loading', [FUNDED_PAYMENT], /^notEnoughFunds$/],
    [
      'the payment is one base unit short',
      [{ ...FUNDED_PAYMENT, balanceBaseUnits: '19999999' }, FUNDED_NATIVE],
      'notEnoughCurrencyFunds_USDCX'
    ],
    ['the native fee is one base unit short', [FUNDED_PAYMENT, SHORT_NATIVE], 'notEnoughCurrencyFunds_MIDEN'],
    [
      'the native fee is short and its symbol is missing',
      [FUNDED_PAYMENT, { ...SHORT_NATIVE, metadata: { decimals: 3 } }],
      /^notEnoughFunds$/
    ],
    ['the payment row is missing after loading', [FUNDED_NATIVE], 'notEnoughCurrencyFunds_USDCX'],
    [
      'the native display balance is short at its own decimals',
      [FUNDED_PAYMENT, { ...NATIVE_ROW, balance: 3.209 }],
      'notEnoughCurrencyFunds_MIDEN'
    ]
  ])('disables a distinct-asset claim when %s', async (_, rows, shortfall) => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = rows;
    render(<MidenNameClaim />);
    await typeLabel('alice');

    const cta = screen.getByTestId('miden-name-claim-cta');
    expect(cta).toBeDisabled();
    expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent(shortfall);
    await act(async () => {
      fireEvent.click(cta);
    });
    expect(mockInitiateRegister).not.toHaveBeenCalled();
  });

  it.each<[string, string | null, boolean, BalanceRow[]]>([
    [
      'the loading same-asset row is a zero placeholder',
      PAYMENT_BECH32,
      true,
      [{ ...PAYMENT_ROW, balance: 0, balanceBaseUnits: '0' }]
    ],
    [
      'the loading native row is a zero placeholder',
      NATIVE_BECH32,
      true,
      [FUNDED_PAYMENT, { ...NATIVE_ROW, balance: 0, balanceBaseUnits: '0' }]
    ],
    ['the native faucet is not known', null, false, [FUNDED_PAYMENT]],
    [
      'the native row has no base units or decimals',
      NATIVE_BECH32,
      false,
      [FUNDED_PAYMENT, { ...NATIVE_ROW, balance: 100, metadata: { symbol: 'MIDEN' } }]
    ]
  ])('disables the CTA without a shortfall message when %s', async (_, feeFaucet, loading, rows) => {
    mockNativeFeeFaucetId = feeFaucet;
    mockBalancesLoading = loading;
    mockBalanceRows = rows;
    render(<MidenNameClaim />);
    await typeLabel('alice');

    const cta = screen.getByTestId('miden-name-claim-cta');
    expect(cta).toBeDisabled();
    expect(screen.queryByTestId('miden-name-insufficient')).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(cta);
    });
    expect(mockInitiateRegister).not.toHaveBeenCalled();
  });

  it.each<[string, boolean, BalanceRow]>([
    ['both assets cover their exact base-unit requirements', false, FUNDED_NATIVE],
    ['both balances are positive during loading', true, FUNDED_NATIVE],
    ['the native display balance covers the fee at its own decimals', false, { ...NATIVE_ROW, balance: 3.21 }]
  ])('enables a distinct-asset claim when %s', async (_, loading, nativeRow) => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalancesLoading = loading;
    mockBalanceRows = [FUNDED_PAYMENT, nativeRow];
    render(<MidenNameClaim />);
    await typeLabel('alice');

    expect(screen.getByTestId('miden-name-price')).toHaveTextContent('20 USDCX');
    expect(screen.getByTestId('miden-name-network-fee')).toHaveTextContent('0.21 MIDEN');
    expect(screen.queryByTestId('miden-name-total')).not.toBeInTheDocument();
    expect(screen.queryByTestId('miden-name-insufficient')).not.toBeInTheDocument();
    expect(screen.getByTestId('miden-name-claim-cta')).toBeEnabled();
  });

  it('disables the CTA when the balance does not cover price + network fee + fee reserve', async () => {
    mockBalanceRows = [{ ...PAYMENT_ROW, balance: 20 }];
    render(<MidenNameClaim />);
    await typeLabel('alice');
    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
    expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent('notEnoughCurrencyFunds_USDCX');
  });

  it('requires the same-asset verification reserve even when base units cover price and sponsorship', async () => {
    mockBalanceRows = [{ ...PAYMENT_ROW, balanceBaseUnits: '20000210' }];
    render(<MidenNameClaim />);
    await typeLabel('alice');
    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
    expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent('notEnoughCurrencyFunds_USDCX');
  });

  it('checks, builds, queues, starts processing and replaces the form with the status page', async () => {
    render(<MidenNameClaim />);
    await typeLabel('alice');
    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });

    expect(mockHapticMedium).toHaveBeenCalled();
    expect(mockAssertPreconditions).toHaveBeenCalledWith('alice', 20_000_000n);
    expect(mockBuildRequest).toHaveBeenCalledWith({
      senderAccountId: 'mtst1account',
      label: 'alice',
      priceBaseUnits: 20_000_000n
    });
    expect(mockInitiateRegister).toHaveBeenCalledWith({
      accountId: 'mtst1account',
      label: 'alice',
      priceBaseUnits: 20_000_000n,
      networkFeeBaseUnits: 210n,
      request: REQUEST,
      delegateTransaction: true,
      spendingLimitAuthorization: undefined
    });
    expect(mockRequestSWProcessing).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/miden-name/status/tx-1', 'replace');
  });

  it('shows the taken copy when the fresh check refuses the name', async () => {
    const error = new Error('taken');
    error.name = 'MidenNameTakenError';
    mockAssertPreconditions.mockRejectedValue(error);
    render(<MidenNameClaim />);
    await typeLabel('alice');
    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });
    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('midenNameTaken_alice.miden');
    expect(mockBuildRequest).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('opens the spending-limit challenge and re-submits the SAME request object', async () => {
    const assessment = {
      accountId: 'mtst1account',
      usdAmount: 1_000_000_000n,
      revision: 'revision-1',
      assessedAt: 100,
      breach: { spent: 1n, proposedTotal: 1_000_000_001n, limit: 2n, overBy: 999_999_999n, resetAt: 200 }
    };
    mockInitiateRegister.mockRejectedValueOnce(new SpendingLimitAuthorizationRequiredError(assessment));
    render(<MidenNameClaim />);
    await typeLabel('alice');
    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });

    expect(await screen.findByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
    });

    await waitFor(() => expect(mockInitiateRegister).toHaveBeenCalledTimes(2));
    expect(mockBuildRequest).toHaveBeenCalledTimes(1);
    const first = mockInitiateRegister.mock.calls[0]?.[0];
    const second = mockInitiateRegister.mock.calls[1]?.[0];
    expect(second.request).toBe(first.request);
    expect(second.spendingLimitAuthorization).toMatchObject({ id: 'authorization-1' });
    expect(mockNavigate).toHaveBeenCalledWith('/miden-name/status/tx-1', 'replace');
  });

  it('opens the challenge from the pre-check without queueing', async () => {
    mockStore.assessSpendingLimit.mockResolvedValue(SPENDING_LIMIT_BREACH);
    render(<MidenNameClaim />);
    await typeLabel('alice');
    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(mockStore.assessSpendingLimit).toHaveBeenCalledWith('mtst1account', [
      { faucetId: 'mtst1miden', amount: 20_000_000n }
    ]);
    expect(mockInitiateRegister).not.toHaveBeenCalled();
  });

  it('does not queue an authorized claim when the native balance fell below the fee during the challenge', async () => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    mockStore.assessSpendingLimit.mockResolvedValue(SPENDING_LIMIT_BREACH);
    const { rerender } = render(<MidenNameClaim />);
    await typeLabel('alice');
    const cta = screen.getByTestId('miden-name-claim-cta');
    expect(cta).toBeEnabled();
    await act(async () => {
      fireEvent.click(cta);
    });
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();
    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(mockRequestSWProcessing).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    mockBalanceRows = [FUNDED_PAYMENT, SHORT_NATIVE];
    rerender(<MidenNameClaim />);
    const ctaDisabled = screen.getByTestId('miden-name-claim-cta').matches(':disabled');
    const shortfall = screen.queryByTestId('miden-name-insufficient')?.textContent;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
    });

    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(mockRequestSWProcessing).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockBuildRequest).toHaveBeenCalledTimes(1);
    expect(ctaDisabled).toBe(true);
    expect(shortfall).toBe('notEnoughCurrencyFunds_MIDEN');
    expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent('notEnoughCurrencyFunds_MIDEN');
    expect(screen.queryByTestId('miden-name-error')).not.toBeInTheDocument();
  });

  it('does not queue the first claim when the native balance fell below the fee during spending assessment', async () => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    let finishAssessment: () => void = () => undefined;
    mockStore.assessSpendingLimit.mockReturnValueOnce(
      new Promise<undefined>(resolve => {
        finishAssessment = () => resolve(undefined);
      })
    );
    const { rerender } = render(<MidenNameClaim />);
    await typeLabel('alice');
    const cta = screen.getByTestId('miden-name-claim-cta');
    expect(cta).toBeEnabled();
    await act(async () => {
      fireEvent.click(cta);
    });
    expect(mockAssertPreconditions).toHaveBeenCalledTimes(1);
    expect(mockBuildRequest).toHaveBeenCalledTimes(1);
    expect(mockStore.assessSpendingLimit).toHaveBeenCalledTimes(1);
    expect(mockInitiateRegister).not.toHaveBeenCalled();

    mockBalanceRows = [FUNDED_PAYMENT, SHORT_NATIVE];
    rerender(<MidenNameClaim />);
    await act(async () => {
      finishAssessment();
    });

    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(mockRequestSWProcessing).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent('notEnoughCurrencyFunds_MIDEN');
    expect(screen.queryByTestId('miden-name-error')).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
  });

  it('treats hex vs bech32 asset funding as unknown until WASM initializes without flashing a false shortfall', async () => {
    let resolveWasm!: () => void;
    mockEnsureSdkWasmReady.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveWasm = () => {
            mockWasmReady = true;
            resolve();
          };
        })
    );
    mockBalanceRows = [{ ...PAYMENT_ROW, balance: 20 }];
    render(<MidenNameClaim />);
    await typeLabel('alice');

    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
    expect(screen.queryByTestId('miden-name-insufficient')).not.toBeInTheDocument();
    expect(screen.queryByTestId('miden-name-total')).not.toBeInTheDocument();

    await act(async () => {
      resolveWasm();
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent('notEnoughCurrencyFunds_USDCX')
    );
    expect(screen.getByTestId('miden-name-total')).toHaveTextContent('20.00321 USDCX');
    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
  });

  it('hides distinct-asset sponsorship fee label until WASM is ready, then enables the claim', async () => {
    let resolveWasm!: () => void;
    mockEnsureSdkWasmReady.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveWasm = () => {
            mockWasmReady = true;
            resolve();
          };
        })
    );
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    render(<MidenNameClaim />);
    await typeLabel('alice');

    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
    expect(screen.getByTestId('miden-name-price').querySelector('[data-slot="value"]')?.firstElementChild).toBeNull();
    expect(screen.queryByTestId('miden-name-network-fee')).not.toBeInTheDocument();
    expect(screen.queryByTestId('miden-name-total')).not.toBeInTheDocument();

    await act(async () => {
      resolveWasm();
      await Promise.resolve();
    });

    await waitFor(() => expect(screen.getByTestId('miden-name-network-fee')).toHaveTextContent('0.21 MIDEN'));
    expect(screen.getByTestId('miden-name-claim-cta')).toBeEnabled();
  });

  it('aborts before building the request, rechecks, and renders shortfall when fresh networkFeeBaseUnits rises past balances', async () => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    mockAssertPreconditions.mockResolvedValueOnce(quote('alice', { networkFeeBaseUnits: 211n }));
    render(<MidenNameClaim />);
    await typeLabel('alice');

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });

    expect(mockBuildRequest).not.toHaveBeenCalled();
    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('notEnoughCurrencyFunds_MIDEN');
    expect(screen.getByTestId('miden-name-claim-cta')).toBeDisabled();
    jest.mocked(reportUserVisibleError).mockClear();
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('miden-name-claim-cta')).toBeEnabled();
    await act(async () => {
      jest.advanceTimersByTime(600);
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_miden_name_registration_failed', 'inline', {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'short_native'
    });
  });

  it('reports short_payment when fresh priceBaseUnits rises past payment balance', async () => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [{ ...FUNDED_PAYMENT, balanceBaseUnits: '20000000' }, FUNDED_NATIVE];
    mockAssertPreconditions.mockResolvedValueOnce(quote('alice', { priceBaseUnits: 20_000_001n }));
    render(<MidenNameClaim />);
    await typeLabel('alice');
    jest.mocked(reportUserVisibleError).mockClear();

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });

    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('notEnoughCurrencyFunds_USDCX');
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_miden_name_registration_failed', 'inline', {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'short_payment'
    });
  });

  it('aborts before building without duplicating miden-name-error when balances fall short at an unchanged fee during preconditions', async () => {
    let resolvePreconditions!: (value: MidenNameQuote) => void;
    mockAssertPreconditions.mockReturnValueOnce(
      new Promise<MidenNameQuote>(resolve => {
        resolvePreconditions = resolve;
      })
    );
    mockBalanceRows = [{ ...PAYMENT_ROW, balanceBaseUnits: '20003210' }];
    const { rerender } = render(<MidenNameClaim />);
    await typeLabel('alice');

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });
    mockBalanceRows = [{ ...PAYMENT_ROW, balanceBaseUnits: '20000210' }];
    rerender(<MidenNameClaim />);
    await act(async () => {
      resolvePreconditions(quote('alice'));
    });

    expect(mockBuildRequest).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-insufficient')).toHaveTextContent('notEnoughCurrencyFunds_USDCX');
    expect(screen.queryByTestId('miden-name-error')).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
  });

  it('rechecks and shows tokenDetailBalanceUnavailable when funding becomes unknown during the spending-limit challenge', async () => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    mockStore.assessSpendingLimit.mockResolvedValueOnce(SPENDING_LIMIT_BREACH);
    const { rerender } = render(<MidenNameClaim />);
    await typeLabel('alice');

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();

    mockBalancesLoading = true;
    mockBalanceRows = [];
    rerender(<MidenNameClaim />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
    });

    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('tokenDetailBalanceUnavailable');
    jest.mocked(reportUserVisibleError).mockClear();
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
    await act(async () => {
      jest.advanceTimersByTime(600);
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_miden_name_registration_failed', 'inline', {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'funding_unavailable'
    });
  });

  it('rechecks and shows tokenDetailBalanceUnavailable when funding becomes unknown during spending assessment', async () => {
    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    let finishAssessment!: () => void;
    mockStore.assessSpendingLimit.mockReturnValueOnce(
      new Promise<undefined>(resolve => {
        finishAssessment = () => resolve(undefined);
      })
    );
    const { rerender } = render(<MidenNameClaim />);
    await typeLabel('alice');

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });

    mockBalancesLoading = true;
    mockBalanceRows = [];
    rerender(<MidenNameClaim />);
    await act(async () => {
      finishAssessment();
    });

    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('tokenDetailBalanceUnavailable');
    jest.mocked(reportUserVisibleError).mockClear();
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
    await act(async () => {
      jest.advanceTimersByTime(600);
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_miden_name_registration_failed', 'inline', {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'funding_unavailable'
    });
  });

  it('localizes MidenNameRegistryMismatchError to midenNameRegistryUnavailable and rechecks on scope rotation', async () => {
    mockAssertPreconditions.mockImplementationOnce(async () => {
      mockScope = 'testnet:scope-2';
      return quote('alice');
    });
    const { unmount } = render(<MidenNameClaim />);
    await typeLabel('alice');

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });

    expect(mockBuildRequest).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('midenNameRegistryUnavailable');
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
    unmount();

    mockScope = 'testnet:scope-1';
    mockFetchMidenNameQuote.mockClear();
    mockStore.assessSpendingLimit.mockResolvedValueOnce(SPENDING_LIMIT_BREACH);
    const second = render(<MidenNameClaim />);
    await typeLabel('alice');

    await act(async () => {
      fireEvent.click(screen.getByTestId('miden-name-claim-cta'));
    });
    expect(screen.getByTestId('spending-limit-challenge')).toBeInTheDocument();

    mockScope = 'testnet:scope-2';
    second.rerender(<MidenNameClaim />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'authorize-limit' }));
    });

    expect(mockInitiateRegister).not.toHaveBeenCalled();
    expect(screen.getByTestId('miden-name-error')).toHaveTextContent('midenNameRegistryUnavailable');
    await act(async () => {
      jest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(mockFetchMidenNameQuote).toHaveBeenCalledTimes(2);
  });

  it('omits TokenLogo on fee rows until native fee faucet ID resolves', async () => {
    mockNativeFeeFaucetId = null;
    mockBalanceRows = [FUNDED_PAYMENT];
    const { rerender } = render(<MidenNameClaim />);
    await typeLabel('Alice');

    const txFeeRow = screen.getByTestId('miden-name-tx-fee');
    expect(txFeeRow).toHaveTextContent('0.003 USDCX');
    expect(txFeeRow.querySelector('[data-slot="value"]')?.firstElementChild).toBeNull();
    expect(
      screen.getByTestId('miden-name-price').querySelector('[data-slot="value"]')?.firstElementChild
    ).not.toBeNull();

    mockNativeFeeFaucetId = NATIVE_BECH32;
    mockBalanceRows = [FUNDED_PAYMENT, FUNDED_NATIVE];
    rerender(<MidenNameClaim />);
    expect(
      screen.getByTestId('miden-name-tx-fee').querySelector('[data-slot="value"]')?.firstElementChild
    ).not.toBeNull();
    expect(
      screen.getByTestId('miden-name-network-fee').querySelector('[data-slot="value"]')?.firstElementChild
    ).not.toBeNull();
  });
});
