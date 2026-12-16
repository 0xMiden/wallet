import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { AppEnvProvider, WindowType } from 'app/env';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import type { PerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { usePerpsStore } from 'lib/perps/store';
import { isExtension } from 'lib/platform';
import { getPlatformUnlockSupport } from 'lib/platform-auth/capabilities';
import { getPlatformCredential } from 'lib/platform-auth/webauthn';
import { useWalletStore } from 'lib/store';
import { goBack, HistoryAction, navigate } from 'lib/woozie';

import { PerpsDeposit } from '../PerpsDeposit';
import { PerpsWithdraw } from '../PerpsWithdraw';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  createLocationState: () => ({ href: '/', historyPosition: 0 }),
  goBack: jest.fn(),
  navigate: jest.fn(),
  useLocation: () => ({ state: mockDepositLocationState })
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/platform', () => {
  const actual = jest.requireActual<typeof import('lib/platform')>('lib/platform');
  return {
    ...actual,
    isExtension: jest.fn(() => actual.isExtension())
  };
});
jest.mock('lib/platform-auth/capabilities', () => ({
  getPlatformUnlockSupport: jest.fn(async () => false)
}));
jest.mock('lib/platform-auth/webauthn', () => ({
  getPlatformCredential: jest.fn()
}));

const mockAdapter = {
  rail: 'near-intents' as PerpsFundingAdapter['rail'],
  isAvailable: jest.fn(() => true),
  quoteDeposit: jest.fn(),
  executeDeposit: jest.fn(),
  quoteWithdraw: jest.fn(),
  executeWithdraw: jest.fn(),
  pollTransferStatus: jest.fn()
} satisfies PerpsFundingAdapter;

jest.mock('lib/perps/funding/default-adapters', () => ({
  buildDefaultPerpsFundingAdapters: () => [mockAdapter]
}));

const mockUsdClassTransfer = jest.fn().mockResolvedValue({});
const mockRefreshSnapshot = jest.fn().mockResolvedValue(undefined);
let mockCloseOnly = false;
let mockHasHardwareProtector: boolean | null = false;
let mockInfoAvailable = true;
let mockIsTestnet = false;
let mockFundingHydrated = false;
let mockAccountPublicKey = 'mid1acct';
let mockNetwork: 'mainnet' | 'testnet' = 'mainnet';
let mockDepositLocationState: { alertId: string } | null = null;

const rescueBurnerAddress = '0x2222222222222222222222222222222222222222';
const rescueAlertId = 'evt_verified_rescue';

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => mockNetwork
}));

function setAccount(publicKey: string) {
  mockAccountPublicKey = publicKey;
  useWalletStore.setState({ currentAccount: { publicKey } as never });
}

function seedRescueAlert() {
  const current = usePerpsStore.getState().burnerSnapshots[1]!;
  const marginSummary = { accountValue: '600', totalNtlPos: '980', totalRawUsd: '600', totalMarginUsed: '100' };
  usePerpsStore.setState({
    markets: [
      {
        assetIndex: 0,
        coin: 'BTC',
        szDecimals: 4,
        maxLeverage: 40,
        onlyIsolated: false,
        markPx: '98000',
        oraclePx: '98000',
        midPx: '98000',
        prevDayPx: '95000',
        change24hPct: 3.15,
        dayNtlVlm: '1000000',
        openInterest: '500000',
        fundingRate: '0.0001',
        nextFundingTime: 1
      }
    ],
    burnerSnapshots: {
      ...usePerpsStore.getState().burnerSnapshots,
      1: {
        ...current,
        activated: true,
        userRole: 'user',
        clearinghouse: {
          time: Date.now(),
          marginSummary,
          crossMarginSummary: marginSummary,
          crossMaintenanceMarginUsed: '10',
          withdrawable: '400',
          assetPositions: [
            {
              type: 'oneWay',
              position: {
                coin: 'BTC',
                szi: '0.01',
                entryPx: '95000',
                positionValue: '980',
                unrealizedPnl: '30',
                returnOnEquity: '0.3',
                liquidationPx: '86000',
                marginUsed: '100',
                maxLeverage: 40,
                leverage: { type: 'cross', value: 10 },
                cumFunding: { allTime: '0', sinceOpen: '0', sinceChange: '0' }
              }
            }
          ]
        }
      }
    }
  });
  useAlertsStore.getState().recordInboxItem(buildAlertScopeKey('mid1acct', 'mainnet'), {
    id: rescueAlertId,
    notificationId: 500,
    dedupKey: rescueAlertId,
    accountPublicKey: 'mid1acct',
    network: 'mainnet',
    category: 'perps',
    kind: 'liquidation_urgent',
    severity: 'urgent',
    burnerAddress: rescueBurnerAddress,
    route: '/perps/position/BTC?action=add-margin',
    redactedTitle: 'Urgent',
    redactedBody: 'Open',
    detailedTitle: 'Margin warning',
    detailedBody: 'BTC margin low',
    createdAt: Date.now()
  });
  mockDepositLocationState = { alertId: rescueAlertId };
}

jest.mock('app/hooks/useHardwareProtector', () => ({
  useHardwareProtector: () => ({
    hasHardwareProtector: mockHasHardwareProtector,
    probeFailed: false,
    retrying: false,
    retry: jest.fn()
  })
}));

jest.mock('../usePerpsRuntime', () => ({
  usePerpsRuntime: () => ({
    closeOnly: mockCloseOnly,
    snapshot: {
      network: mockNetwork,
      status: 'ready',
      hydrated: mockFundingHydrated,
      config: null,
      derived: null,
      lastFetch: null
    },
    perpsConfig: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: mockIsTestnet,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: 'v1'
    },
    accountPublicKey: mockAccountPublicKey,
    infoClient: mockInfoAvailable ? {} : null,
    exchangeClient: { usdClassTransfer: mockUsdClassTransfer },
    refreshSnapshot: mockRefreshSnapshot
  })
}));

describe('PerpsDeposit & PerpsWithdraw', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    const actualPlatform = jest.requireActual<typeof import('lib/platform')>('lib/platform');
    jest.mocked(isExtension).mockImplementation(() => actualPlatform.isExtension());
    jest.mocked(getPlatformUnlockSupport).mockResolvedValue(false);
    jest.mocked(getPlatformCredential).mockReset();
    mockRefreshSnapshot.mockReset();
    mockRefreshSnapshot.mockResolvedValue(undefined);
    mockUsdClassTransfer.mockReset();
    mockUsdClassTransfer.mockResolvedValue({});
    delete (mockAdapter as PerpsFundingAdapter).getMinWithdrawUsd;
    mockAdapter.rail = 'near-intents';
    mockCloseOnly = false;
    mockHasHardwareProtector = false;
    mockInfoAvailable = true;
    mockIsTestnet = false;
    mockFundingHydrated = false;
    mockNetwork = 'mainnet';
    mockDepositLocationState = null;
    setAccount('mid1acct');
    useAlertsStore.getState().reset();
    useAlertsStore.setState({ hydrated: true });
    mockAdapter.isAvailable.mockReturnValue(true);
    mockAdapter.quoteDeposit.mockResolvedValue({
      rail: 'near-intents',
      direction: 'deposit',
      inputAmountUsd: '50',
      feeUsd: '0.25',
      activationFeeUsd: '1',
      estimatedNetUsd: '48.75',
      estimatedSeconds: 20
    });
    mockAdapter.executeDeposit.mockResolvedValue({
      transfer: {
        id: 'dep-1',
        accountId: 'mid1acct',
        burnerIndex: 1,
        burnerAddress: '0x2222222222222222222222222222222222222222',
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '50',
        feeUsd: '0.25',
        expectedNetUsd: '48.75',
        createdAt: 1,
        updatedAt: 1
      }
    });
    mockAdapter.quoteWithdraw.mockResolvedValue({
      rail: 'near-intents',
      direction: 'withdraw',
      inputAmountUsd: '25',
      feeUsd: '1',
      activationFeeUsd: '0',
      estimatedNetUsd: '24',
      estimatedSeconds: 30
    });
    mockAdapter.executeWithdraw.mockResolvedValue({
      transfer: {
        id: 'wd-1',
        accountId: 'mid1acct',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'withdraw',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '25',
        feeUsd: '1',
        expectedNetUsd: '24',
        createdAt: 1,
        updatedAt: 1
      }
    });

    usePerpsStore.setState({
      prefsHydrated: true,
      acceptedTermsVersion: 'v1',
      slippageBps: 50,
      activeBurnerIndex: 0,
      burners: [
        { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 },
        { index: 1, address: '0x2222222222222222222222222222222222222222', alias: 'Fresh', createdAt: 2 }
      ],
      burnerSnapshots: {
        0: {
          burnerIndex: 0,
          address: '0x1111111111111111111111111111111111111111',
          userRole: 'user',
          activated: true,
          accountValueUsd: '100',
          withdrawableUsd: '100',
          spotUsdcUsd: '15',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 1
        },
        1: {
          burnerIndex: 1,
          address: '0x2222222222222222222222222222222222222222',
          userRole: 'missing',
          activated: false,
          accountValueUsd: '0',
          withdrawableUsd: '0',
          spotUsdcUsd: '0',
          clearinghouse: null,
          openOrders: [],
          updatedAt: 1
        }
      }
    });
  });

  it('blocks deposit quoting and renders onboarding when terms are not accepted', async () => {
    render(<PerpsDeposit />);
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(1));

    act(() => {
      usePerpsStore.setState({ prefsHydrated: true, acceptedTermsVersion: undefined });
    });
    expect(screen.getByTestId('perps-onboarding')).toBeInTheDocument();
    act(() => {
      usePerpsStore.setState({ slippageBps: 150 });
    });
    expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(1);
  });

  it('waits on skeleton without onboarding flash or quoting while prefsHydrated is false', async () => {
    render(<PerpsDeposit />);
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(1));

    act(() => {
      usePerpsStore.setState({ prefsHydrated: false, acceptedTermsVersion: undefined });
    });
    expect(screen.getByTestId('perps-deposit').querySelector('[data-slot="skeleton"]')).toBeInTheDocument();
    expect(screen.queryByTestId('perps-onboarding')).not.toBeInTheDocument();
    expect(screen.queryByTestId('perps-deposit-submit')).not.toBeInTheDocument();
    act(() => {
      usePerpsStore.setState({ slippageBps: 150 });
    });
    expect(mockAdapter.quoteDeposit).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['deposit', PerpsDeposit, mockAdapter.quoteDeposit, mockAdapter.executeDeposit, '50'],
    ['withdraw', PerpsWithdraw, mockAdapter.quoteWithdraw, mockAdapter.executeWithdraw, '25']
  ] as const)('Perps %s quote preview', (direction, Screen, quote, execute, amount) => {
    it('opens without requesting a quote for an amount the user has not entered', () => {
      render(<Screen />);

      expect(screen.getByTestId(`perps-${direction}-amount`)).toHaveValue('');
      expect(screen.getByTestId(`perps-${direction}-submit`)).toBeDisabled();
      expect(quote).not.toHaveBeenCalled();
    });

    it('shows loading only while the funding quote is pending', async () => {
      const fetchQuote = quote.getMockImplementation()!;
      let finishQuote!: () => void;
      quote.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => {
          finishQuote = resolve;
        });
        return fetchQuote();
      });
      render(<Screen />);

      const submit = screen.getByTestId(`perps-${direction}-submit`);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      fireEvent.change(screen.getByTestId(`perps-${direction}-amount`), { target: { value: amount } });

      expect(screen.getByRole('status', { name: 'calculatingQuote' })).toBeVisible();
      expect(submit).toHaveAttribute('aria-busy', 'true');
      expect(submit).toBeDisabled();
      await act(async () => finishQuote());

      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.getByTestId(`perps-${direction}-quote`)).toBeVisible();
      expect(submit).not.toHaveAttribute('aria-busy');
      expect(submit).toBeEnabled();
    });

    it('retries a failed quote with the same amount without submitting a transfer', async () => {
      quote.mockRejectedValueOnce(new Error('Quote unavailable'));
      render(<Screen />);
      const input = screen.getByTestId(`perps-${direction}-amount`);
      const submit = screen.getByTestId(`perps-${direction}-submit`);
      fireEvent.change(input, { target: { value: amount } });

      expect(await screen.findByRole('alert')).toHaveTextContent('perpsFundingQuoteFailed');
      expect(submit).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'retry' }));

      expect(input).toHaveValue(amount);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await waitFor(() => expect(submit).toBeEnabled());
      expect(screen.getByTestId(`perps-${direction}-quote`)).toBeVisible();
      expect(quote).toHaveBeenCalledTimes(2);
      expect(quote).toHaveBeenLastCalledWith(expect.objectContaining({ amountUsd: amount }));
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it('PerpsDeposit shows burner activation badges, -$1.00 warning on unactivated burner, and submits deposit', async () => {
    render(<PerpsDeposit />);

    expect(screen.getByText('perpsActivatedBadge')).toBeInTheDocument();
    expect(screen.getByText('perpsUnactivatedBadge')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-deposit-burner-1'));
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });

    await waitFor(() => {
      expect(mockAdapter.quoteDeposit).toHaveBeenCalledWith(
        expect.objectContaining({ burnerIndex: 1, burnerActivated: false })
      );
    });
    expect(screen.getByText('perpsUnactivatedFeeNotice')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    });

    await waitFor(() => {
      expect(mockAdapter.executeDeposit).toHaveBeenCalled();
    });
  });

  it('quotes and submits rescue collateral only for the verified alert burner', async () => {
    seedRescueAlert();
    render(<PerpsDeposit />);
    const target = expect.objectContaining({ burnerIndex: 1, burnerAddress: rescueBurnerAddress });
    const submit = screen.getByTestId('perps-deposit-submit');

    await waitFor(() => expect(submit).toBeEnabled());
    await act(async () => {
      fireEvent.click(submit);
    });

    expect(mockAdapter.quoteDeposit.mock.calls).toEqual([[target]]);
    expect(mockAdapter.executeDeposit.mock.calls).toEqual([[target]]);
    expect(usePerpsStore.getState().activeBurnerIndex).toBe(0);
  });

  it('does not quote or submit a rescue without its verified inbox item', async () => {
    mockDepositLocationState = { alertId: rescueAlertId };
    render(<PerpsDeposit />);
    const submit = screen.getByTestId('perps-deposit-submit');

    await act(async () => {
      fireEvent.click(submit);
    });

    expect(mockAdapter.quoteDeposit).not.toHaveBeenCalled();
    expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();
    expect(submit).toBeDisabled();
  });

  it.each(['account', 'network', 'position', 'burner'] as const)(
    'cannot quote or submit rescue collateral after the %s changes',
    async changed => {
      seedRescueAlert();
      const { rerender } = render(<PerpsDeposit />);
      const submit = screen.getByTestId('perps-deposit-submit');
      await waitFor(() => expect(submit).toBeEnabled());
      mockAdapter.quoteDeposit.mockClear();

      const { activeBurnerIndex, burners, burnerSnapshots, markets } = usePerpsStore.getState();
      act(() => {
        switch (changed) {
          case 'account':
            setAccount('mid1replacement');
            usePerpsStore.setState({
              activeBurnerIndex,
              burners,
              burnerSnapshots,
              markets,
              prefsHydrated: true,
              acceptedTermsVersion: 'v1'
            });
            break;
          case 'network':
            mockNetwork = 'testnet';
            break;
          case 'position':
            usePerpsStore.setState({
              burnerSnapshots: { ...burnerSnapshots, 1: { ...burnerSnapshots[1]!, clearinghouse: null } }
            });
            break;
          case 'burner':
            usePerpsStore.setState({ burners: burners.filter(burner => burner.index !== 1) });
            break;
        }
        rerender(<PerpsDeposit />);
      });
      await act(async () => {
        fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '51' } });
      });
      await act(async () => {
        fireEvent.click(submit);
      });

      expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();
      expect(mockAdapter.quoteDeposit).not.toHaveBeenCalled();
      expect(submit).toBeDisabled();
    }
  );

  it('PerpsWithdraw enforces $2 min, surfaces $1 fee notice, transfers Spot <-> Perp, and runs in Close-Only mode', async () => {
    mockCloseOnly = true;
    render(<PerpsWithdraw />);

    expect(screen.getByText('perpsWithdrawFeeNotice')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '1.5' } });
    expect(screen.getByText(/perpsWithdrawMinError/)).toBeInTheDocument();
    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();

    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => {
      expect(mockAdapter.quoteWithdraw).toHaveBeenCalled();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    });
    expect(screen.getByTestId('perps-withdraw-password')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
    });
    await waitFor(() => {
      expect(mockAdapter.executeWithdraw).toHaveBeenCalledWith(expect.objectContaining({ credential: 'Secret123!' }));
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
    });
    await waitFor(() => {
      expect(mockUsdClassTransfer).toHaveBeenCalledWith(
        'mainnet',
        'mid1acct',
        0,
        '0x1111111111111111111111111111111111111111',
        '15',
        true
      );
    });
  });

  it('PerpsWithdraw submits directly when hardware protector is active', async () => {
    mockHasHardwareProtector = true;
    render(<PerpsWithdraw />);

    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => {
      expect(mockAdapter.quoteWithdraw).toHaveBeenCalled();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    });
    await waitFor(() => {
      expect(mockAdapter.executeWithdraw).toHaveBeenCalledWith(expect.objectContaining({ credential: undefined }));
    });
  });

  it('does not quote withdrawal or offer spot transfer without a trading address', () => {
    usePerpsStore.setState({ burners: [], burnerSnapshots: {} });
    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });

    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();
    expect(screen.queryByTestId('perps-transfer-spot-to-perp')).not.toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).not.toHaveBeenCalled();
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
  });

  it('does not quote a withdrawal while the funding client is unavailable', () => {
    mockInfoAvailable = false;
    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });

    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();
    expect(screen.queryByText('perpsWithdrawNetRow')).not.toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).not.toHaveBeenCalled();
  });

  it('keeps a quoted withdrawal disabled during the protector probe and clears the quote with the amount', async () => {
    mockHasHardwareProtector = null;
    usePerpsStore.setState({ activeBurnerIndex: 99 });
    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });

    expect(await screen.findByText('perpsWithdrawNetRow')).toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).toHaveBeenCalledWith(expect.objectContaining({ burnerIndex: 0 }));
    const submit = screen.getByTestId('perps-withdraw-submit');
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(screen.queryByTestId('perps-withdraw-password')).not.toBeInTheDocument();
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

    mockAdapter.quoteWithdraw.mockClear();
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '' } });
    expect(submit).toHaveAccessibleName('perpsWithdrawConfirmCta:{"amount":"0"}');
    expect(screen.queryByText('perpsWithdrawNetRow')).not.toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).not.toHaveBeenCalled();
  });

  it('keeps deposits disabled in Close-Only mode even when a quote is available', async () => {
    mockCloseOnly = true;
    render(<PerpsDeposit />);

    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    expect(await screen.findByText('$48.75')).toBeInTheDocument();
    const confirm = screen.getByTestId('perps-deposit-submit');
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();
  });

  it('shows an unavailable deposit rail when no adapter supports the account', () => {
    mockAdapter.isAvailable.mockReturnValue(false);
    usePerpsStore.setState({
      burners: [{ ...usePerpsStore.getState().burners[0]!, alias: '' }],
      burnerSnapshots: {},
      activeBurnerIndex: 99
    });
    render(<PerpsDeposit />);

    expect(screen.getByText('perpsFundingRailUnavailable')).toBeInTheDocument();
    expect(screen.getByTestId('perps-deposit-burner-0')).toHaveTextContent('perpsDefaultAddressName');
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    expect(screen.getByTestId('perps-deposit-submit')).toBeDisabled();
    expect(mockAdapter.quoteDeposit).not.toHaveBeenCalled();
  });

  it('surfaces a rejected deposit and clears the error when the quoted amount changes', async () => {
    mockAdapter.executeDeposit.mockRejectedValueOnce(new Error('Deposit submission failed'));
    render(<PerpsDeposit />);

    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(screen.getByTestId('perps-deposit-submit')).toBeEnabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    });

    expect(screen.getByRole('alert')).toHaveTextContent('perpsFundingSubmitFailed');
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '55' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('perps-deposit-submit')).toBeEnabled());
  });

  it('requires fresh authorization after the funding snapshot invalidates a withdrawal quote', async () => {
    const { rerender } = render(<PerpsWithdraw />);
    const amount = screen.getByTestId('perps-withdraw-amount');
    const submit = screen.getByTestId('perps-withdraw-submit');
    fireEvent.change(amount, { target: { value: '25' } });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    const password = await screen.findByTestId('perps-withdraw-password');
    const confirm = screen.getByTestId('perps-withdraw-auth-confirm');
    const drawer = screen.getByRole('dialog');
    fireEvent.change(password, {
      target: { value: 'test withdrawal password' }
    });
    expect(confirm).toBeEnabled();

    let rejectReplacement!: (error: Error) => void;
    mockAdapter.quoteWithdraw.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectReplacement = reject;
        })
    );
    mockFundingHydrated = true;
    rerender(<PerpsWithdraw />);

    expect(submit).toBeDisabled();
    expect(drawer).toHaveAttribute('data-state', 'closed');
    expect(confirm).toBeDisabled();
    expect(password).toHaveValue('');
    await act(async () => {
      rejectReplacement(new Error('Replacement quote unavailable'));
    });

    expect(amount).toHaveValue('25');
    const page = within(screen.getByTestId('perps-withdraw'));
    expect(page.getByText('perpsFundingQuoteFailed')).toBeInTheDocument();
    fireEvent.click(page.getByText('retry'));
    await waitFor(() => expect(submit).toBeEnabled());
    expect(mockAdapter.quoteWithdraw).toHaveBeenLastCalledWith(expect.objectContaining({ amountUsd: '25' }));
    expect(drawer).toHaveAttribute('data-state', 'closed');
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

    fireEvent.click(submit);
    expect(await screen.findByTestId('perps-withdraw-password')).toHaveValue('');
    expect(screen.getByTestId('perps-withdraw-auth-confirm')).toBeDisabled();
  });

  it("keeps a withdrawal quote visible while gating authorization on the selected burner's available balance", async () => {
    const snapshot = usePerpsStore.getState().burnerSnapshots[0]!;
    const setBalance = (withdrawableUsd: string, spotUsdcUsd: string, address = snapshot.address) => {
      act(() => {
        usePerpsStore.setState(state => ({
          burnerSnapshots: {
            ...state.burnerSnapshots,
            0: { ...snapshot, address, withdrawableUsd, spotUsdcUsd }
          }
        }));
      });
    };

    setBalance('20', '0');
    const { rerender } = render(<PerpsWithdraw />);
    const submit = screen.getByTestId('perps-withdraw-submit');
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });

    expect(await screen.findByTestId('perps-withdraw-quote')).toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).toHaveBeenCalledWith(
      expect.objectContaining({ amountUsd: '25', burnerIndex: 0 })
    );
    expect(screen.getByText('notEnoughFunds')).toBeInTheDocument();
    expect(screen.getByText('notEnoughFunds')).toHaveAttribute('role', 'note');
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(screen.queryByTestId('perps-withdraw-password')).not.toBeInTheDocument();
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

    mockHasHardwareProtector = true;
    rerender(<PerpsWithdraw />);
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();
    mockHasHardwareProtector = false;
    rerender(<PerpsWithdraw />);

    setBalance('20', '4');
    expect(screen.getByText('notEnoughFunds')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    setBalance('20', '4.99');
    expect(screen.getByText('notEnoughFunds')).toBeInTheDocument();
    expect(submit).toBeDisabled();

    setBalance('20', '5');
    expect(screen.queryByText('notEnoughFunds')).not.toBeInTheDocument();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    const password = await screen.findByTestId('perps-withdraw-password');
    const drawer = screen.getByRole('dialog');
    fireEvent.change(password, { target: { value: 'test withdrawal password' } });

    setBalance('20', '0');
    expect(drawer).toHaveAttribute('data-state', 'closed');
    expect(password).toHaveValue('');
    expect(screen.getByTestId('perps-withdraw-quote')).toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).toHaveBeenCalledTimes(1);
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

    setBalance('24.99', '-8');
    expect(submit).toBeDisabled();

    setBalance('25', '-8');
    expect(submit).toBeEnabled();

    act(() => usePerpsStore.setState({ burnerSnapshots: {} }));
    expect(screen.getByTestId('perps-withdraw-quote')).toBeInTheDocument();
    expect(screen.queryByText('notEnoughFunds')).not.toBeInTheDocument();
    expect(submit).toBeDisabled();
    expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);

    setBalance('0', '0', '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(screen.getByTestId('perps-withdraw-quote')).toBeInTheDocument();
    expect(screen.queryByText('notEnoughFunds')).not.toBeInTheDocument();
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(drawer).toHaveAttribute('data-state', 'closed');

    mockAdapter.rail = 'usdcx-cctp';
    mockAdapter.quoteWithdraw.mockResolvedValueOnce({
      rail: 'usdcx-cctp',
      direction: 'withdraw',
      inputAmountUsd: '25',
      feeUsd: '0.50',
      activationFeeUsd: '0',
      estimatedNetUsd: '24.50',
      estimatedSeconds: 240
    });
    setBalance('24.99', '1000');
    expect(await screen.findByTestId('perps-withdraw-quote')).toHaveTextContent('$24.50');
    expect(mockAdapter.quoteWithdraw).toHaveBeenCalledTimes(2);
    expect(screen.getByText('notEnoughFunds')).toBeInTheDocument();
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

    setBalance('25', '0');
    expect(screen.queryByText('notEnoughFunds')).not.toBeInTheDocument();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    fireEvent.change(await screen.findByTestId('perps-withdraw-password'), {
      target: { value: 'test withdrawal password' }
    });
    const confirm = screen.getByTestId('perps-withdraw-auth-confirm');
    mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Withdrawal authorization failed'));
    await act(async () => fireEvent.click(confirm));

    expect(within(confirm.closest('form')!).getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
    expect(screen.queryByText('notEnoughFunds')).not.toBeInTheDocument();
  });

  it('clears a rejected withdrawal credential so retry cannot reuse it', async () => {
    mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Withdrawal authorization failed'));
    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    const submit = screen.getByTestId('perps-withdraw-submit');
    await waitFor(() => expect(submit).toBeEnabled());

    fireEvent.click(submit);
    const password = await screen.findByTestId('perps-withdraw-password');
    fireEvent.change(password, { target: { value: 'invalid test password' } });
    const confirm = screen.getByTestId('perps-withdraw-auth-confirm');
    await act(async () => {
      fireEvent.click(confirm);
    });

    expect(within(confirm.closest('form')!).getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
    expect(password).toHaveValue('');
    expect(confirm).toBeDisabled();
    expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1);
  });

  it('submits PerpsWithdraw with passkey platformCredential in extension sidePanel', async () => {
    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'B'.repeat(43) };
    const prevPlatformUnlock = useWalletStore.getState().platformUnlock;
    jest.mocked(isExtension).mockReturnValue(true);
    jest.mocked(getPlatformUnlockSupport).mockResolvedValue(true);
    jest.mocked(getPlatformCredential).mockResolvedValue(platformCredential);
    useWalletStore.setState({
      platformUnlock: jest.fn(async () => ({
        action: 'state',
        state: {
          available: true,
          hasPassword: true,
          credential: { credentialId: 'AQIDBA', prfSalt: 'A'.repeat(43), backupEligible: true }
        }
      }))
    } as never);
    try {
      render(
        <AppEnvProvider windowType={WindowType.SidePanel}>
          <PerpsWithdraw />
        </AppEnvProvider>
      );
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      const submit = screen.getByTestId('perps-withdraw-submit');
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);

      const passkeyBtn = await screen.findByTestId('perps-withdraw-passkey-confirm');
      await act(async () => {
        fireEvent.click(passkeyBtn);
      });
      expect(getPlatformCredential).toHaveBeenCalledWith('AQIDBA', 'A'.repeat(43), expect.any(AbortSignal));
      await waitFor(() =>
        expect(mockAdapter.executeWithdraw).toHaveBeenCalledWith(
          expect.objectContaining({
            amountUsd: '25',
            platformCredential
          })
        )
      );
    } finally {
      useWalletStore.setState({ platformUnlock: prevPlatformUnlock } as never);
    }
  });

  it('uses the testnet exchange for Spot transfers and surfaces a transfer failure', async () => {
    mockIsTestnet = true;
    mockUsdClassTransfer.mockRejectedValueOnce(new Error('Spot transfer failed'));
    render(<PerpsWithdraw />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
    });

    expect(mockUsdClassTransfer).toHaveBeenCalledWith(
      'testnet',
      'mid1acct',
      0,
      '0x1111111111111111111111111111111111111111',
      '15',
      true
    );
    expect(screen.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
    expect(screen.getByTestId('perps-transfer-spot-to-perp')).toBeEnabled();
  });

  it('PerpsWithdraw uses adapter.getMinWithdrawUsd and renders quote.feeUsd instead of hardcoded withdraw3 constants', async () => {
    (mockAdapter as PerpsFundingAdapter).getMinWithdrawUsd = jest.fn(() => 2.5);
    mockAdapter.quoteWithdraw.mockResolvedValue({
      rail: 'usdcx-cctp',
      direction: 'withdraw',
      inputAmountUsd: '11',
      feeUsd: '1.50',
      activationFeeUsd: '0',
      estimatedNetUsd: '9.50',
      estimatedSeconds: 240
    });
    render(<PerpsWithdraw />);

    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '2.25' } });
    expect(screen.getByText('perpsWithdrawMinError:{"min":2.5}')).toBeInTheDocument();
    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();

    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '11' } });
    await waitFor(() => {
      expect(screen.getByText('-$1.50')).toBeInTheDocument();
    });
    expect(screen.getByText('$9.50')).toBeInTheDocument();
  });

  it('refreshes target burner snapshot on PerpsWithdraw and PerpsDeposit mount so external Spot/activation changes appear under shared PerpsRuntimeProvider', async () => {
    render(<PerpsWithdraw />);
    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
    });

    mockRefreshSnapshot.mockClear();
    render(<PerpsDeposit />);
    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
    });
    fireEvent.click(screen.getByTestId('perps-deposit-burner-1'));
    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(1);
    });
  });

  it('marks hasActiveTransfers before refreshSnapshot so full Close-Only withdrawals and deposits preserve hasAnyExposure across $0 snapshots', async () => {
    mockCloseOnly = true;
    mockHasHardwareProtector = true;
    usePerpsStore.setState({ hydratedAccountPublicKey: 'mid1acct', hasActiveTransfers: false });

    const observedDuringWithdrawRefresh: Array<{ active: boolean; exposure: boolean }> = [];

    const { unmount } = render(<PerpsWithdraw />);
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0));
    mockRefreshSnapshot.mockClear();
    mockRefreshSnapshot.mockImplementation(async (idx: number) => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: idx,
        address: '0x1111111111111111111111111111111111111111',
        userRole: 'user',
        activated: true,
        accountValueUsd: '0',
        withdrawableUsd: '0',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 99
      });
      const state = usePerpsStore.getState();
      observedDuringWithdrawRefresh.push({ active: state.hasActiveTransfers, exposure: state.hasAnyExposure });
    });

    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(mockAdapter.quoteWithdraw).toHaveBeenCalled());

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    });

    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
    });
    expect(observedDuringWithdrawRefresh).toEqual([{ active: true, exposure: true }]);
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
    unmount();

    // Deposit from $0 balance also marks hasActiveTransfers before refreshing snapshot.
    mockCloseOnly = false;
    usePerpsStore.setState({ hydratedAccountPublicKey: 'mid1acct', hasActiveTransfers: false });
    const observedDuringDepositRefresh: Array<{ active: boolean; exposure: boolean }> = [];
    mockRefreshSnapshot.mockReset();
    mockRefreshSnapshot.mockResolvedValue(undefined);

    render(<PerpsDeposit />);
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0));
    mockRefreshSnapshot.mockClear();
    mockRefreshSnapshot.mockImplementation(async (idx: number) => {
      usePerpsStore.getState().applyBurnerSnapshot({
        burnerIndex: idx,
        address: '0x2222222222222222222222222222222222222222',
        userRole: 'missing',
        activated: false,
        accountValueUsd: '0',
        withdrawableUsd: '0',
        spotUsdcUsd: '0',
        clearinghouse: null,
        openOrders: [],
        updatedAt: 100
      });
      const state = usePerpsStore.getState();
      observedDuringDepositRefresh.push({ active: state.hasActiveTransfers, exposure: state.hasAnyExposure });
    });

    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(mockAdapter.quoteDeposit).toHaveBeenCalled());

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    });

    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
    });
    expect(observedDuringDepositRefresh).toEqual([{ active: true, exposure: true }]);
    expect(usePerpsStore.getState().hasActiveTransfers).toBe(true);
    expect(usePerpsStore.getState().hasAnyExposure).toBe(true);
  });

  it('synchronously disables Submit and clears stale quote while PerpsDeposit and PerpsWithdraw re-quotes are pending (C-69)', async () => {
    mockHasHardwareProtector = true;

    // Enter a deposit amount, then change the amount and burner while requests are pending.
    let resolveDepQuote2!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    let resolveDepQuote3!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit
      .mockResolvedValueOnce({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '50',
        feeUsd: '0.25',
        activationFeeUsd: '0',
        estimatedNetUsd: '49.75',
        estimatedSeconds: 20
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveDepQuote2 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveDepQuote3 = resolve;
          })
      );

    const depositView = render(<PerpsDeposit />);
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => {
      expect(screen.getByTestId('perps-deposit-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$49.75')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '75' } });
    expect(screen.getByTestId('perps-deposit-submit')).toBeDisabled();
    expect(screen.queryByText('$49.75')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();

    await waitFor(() => expect(typeof resolveDepQuote2).toBe('function'));
    await act(async () => {
      resolveDepQuote2({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '75',
        feeUsd: '0.40',
        activationFeeUsd: '0',
        estimatedNetUsd: '74.60',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-deposit-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$74.60')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-deposit-burner-1'));
    expect(screen.getByTestId('perps-deposit-submit')).toBeDisabled();
    expect(screen.queryByText('$74.60')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    expect(mockAdapter.executeDeposit).not.toHaveBeenCalled();

    await waitFor(() => expect(typeof resolveDepQuote3).toBe('function'));
    await act(async () => {
      resolveDepQuote3({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '75',
        feeUsd: '0.40',
        activationFeeUsd: '1',
        estimatedNetUsd: '73.60',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-deposit-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$73.60')).toBeInTheDocument();

    // Changing slippageBps immediately disables Submit and clears stale quote; out-of-order stale rejection/resolution is ignored.
    let rejectDepQuote4!: (err: Error) => void;
    let resolveDepQuote5!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectDepQuote4 = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveDepQuote5 = resolve;
          })
      );
    act(() => {
      usePerpsStore.setState({ slippageBps: 100 });
    });
    expect(screen.getByTestId('perps-deposit-submit')).toBeDisabled();
    expect(screen.queryByText('$73.60')).not.toBeInTheDocument();

    await waitFor(() => expect(typeof rejectDepQuote4).toBe('function'));
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '80' } });
    await waitFor(() => expect(typeof resolveDepQuote5).toBe('function'));
    // Late rejection from previous key must NOT render an error for the active '80' quote.
    await act(async () => {
      rejectDepQuote4(new Error('stale quote error'));
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => {
      resolveDepQuote5({
        rail: 'near-intents',
        direction: 'deposit',
        inputAmountUsd: '80',
        feeUsd: '0.45',
        activationFeeUsd: '1',
        estimatedNetUsd: '78.55',
        estimatedSeconds: 20
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-deposit-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$78.55')).toBeInTheDocument();

    // Invalid amount clears quote synchronously, and rejection -> edit clears error synchronously while pending.
    mockAdapter.quoteDeposit.mockRejectedValueOnce(new Error('quote fail'));
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '0' } });
    expect(screen.getByTestId('perps-deposit-submit')).toBeDisabled();
    expect(screen.queryByText('$78.55')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '85' } });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('perpsFundingQuoteFailed');
    });
    let resolveDepQuote6!: (q: Awaited<ReturnType<typeof mockAdapter.quoteDeposit>>) => void;
    mockAdapter.quoteDeposit.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDepQuote6 = resolve;
        })
    );
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '90' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(typeof resolveDepQuote6).toBe('function'));
    depositView.unmount();

    // Enter a withdrawal amount, then check that editing it disables submit while the new quote is pending.
    let resolveWdQuote2!: (q: Awaited<ReturnType<typeof mockAdapter.quoteWithdraw>>) => void;
    mockAdapter.quoteWithdraw
      .mockResolvedValueOnce({
        rail: 'near-intents',
        direction: 'withdraw',
        inputAmountUsd: '25',
        feeUsd: '1',
        activationFeeUsd: '0',
        estimatedNetUsd: '24',
        estimatedSeconds: 30
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveWdQuote2 = resolve;
          })
      );

    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => {
      expect(screen.getByTestId('perps-withdraw-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$24.00')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '50' } });
    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();
    expect(screen.queryByText('$24.00')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

    await waitFor(() => expect(typeof resolveWdQuote2).toBe('function'));
    await act(async () => {
      resolveWdQuote2({
        rail: 'near-intents',
        direction: 'withdraw',
        inputAmountUsd: '50',
        feeUsd: '1',
        activationFeeUsd: '0',
        estimatedNetUsd: '49',
        estimatedSeconds: 30
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-withdraw-submit')).not.toBeDisabled();
    });
    expect(screen.getByText('$49.00')).toBeInTheDocument();

    // Changing slippageBps invalidates withdraw quote immediately; below-min clears quote without quoting.
    let resolveWdQuote3!: (q: Awaited<ReturnType<typeof mockAdapter.quoteWithdraw>>) => void;
    mockAdapter.quoteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveWdQuote3 = resolve;
        })
    );
    act(() => {
      usePerpsStore.setState({ slippageBps: 150 });
    });
    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();
    expect(screen.queryByText('$49.00')).not.toBeInTheDocument();
    await waitFor(() => expect(typeof resolveWdQuote3).toBe('function'));
    await act(async () => {
      resolveWdQuote3({
        rail: 'near-intents',
        direction: 'withdraw',
        inputAmountUsd: '50',
        feeUsd: '1',
        activationFeeUsd: '0',
        estimatedNetUsd: '49',
        estimatedSeconds: 30
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('perps-withdraw-submit')).not.toBeDisabled();
    });

    const withdrawCallsBeforeInvalid = mockAdapter.quoteWithdraw.mock.calls.length;
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '1.5' } });
    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();
    expect(screen.queryByText('$49.00')).not.toBeInTheDocument();
    expect(mockAdapter.quoteWithdraw).toHaveBeenCalledTimes(withdrawCallsBeforeInvalid);

    mockAdapter.quoteWithdraw.mockRejectedValueOnce(new Error('wd quote err'));
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '30' } });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('perpsFundingQuoteFailed');
    });
    let resolveWdQuote4!: (q: Awaited<ReturnType<typeof mockAdapter.quoteWithdraw>>) => void;
    mockAdapter.quoteWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveWdQuote4 = resolve;
        })
    );
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '35' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => expect(typeof resolveWdQuote4).toBe('function'));
  });

  it('falls back to /markets/perps on cold-open back for PerpsDeposit and PerpsWithdraw', () => {
    usePerpsStore.setState({ prefsHydrated: true, acceptedTermsVersion: undefined });
    const firstDeposit = render(<PerpsDeposit />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
    firstDeposit.unmount();

    jest.clearAllMocks();
    act(() => usePerpsStore.setState({ acceptedTermsVersion: 'v1' }));
    const secondDeposit = render(<PerpsDeposit />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
    secondDeposit.unmount();

    jest.clearAllMocks();
    render(<PerpsWithdraw />);
    fireEvent.click(screen.getByTestId('page-back'));
    expect(navigate).toHaveBeenLastCalledWith('/markets/perps', HistoryAction.Replace);
    expect(goBack).not.toHaveBeenCalled();
  });

  it('navigates to /generating-transaction/:txId with Replace when PerpsDeposit returns midenTxId and falls back otherwise', async () => {
    mockAdapter.executeDeposit.mockResolvedValueOnce({
      transfer: {
        id: 'dep-miden',
        accountId: 'mid1acct',
        burnerIndex: 0,
        burnerAddress: '0x1111111111111111111111111111111111111111',
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '50',
        feeUsd: '0.25',
        expectedNetUsd: '49.75',
        midenTxId: 'perps-tx/42',
        createdAt: 1,
        updatedAt: 1
      }
    });

    const view = render(<PerpsDeposit />);
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(screen.getByTestId('perps-deposit-submit')).toBeEnabled());
    mockRefreshSnapshot.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    });

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith('/generating-transaction/perps-tx%2F42', HistoryAction.Replace);
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
    view.unmount();

    jest.clearAllMocks();
    render(<PerpsDeposit />);
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '50' } });
    await waitFor(() => expect(screen.getByTestId('perps-deposit-submit')).toBeEnabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-deposit-submit'));
    });
    await waitFor(() => {
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
      expect(goBack).toHaveBeenCalled();
    });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('prevents PerpsWithdraw double-submit and skips post-unmount goBack across transfer and refresh', async () => {
    mockHasHardwareProtector = true;
    let resolveFirst!: (res: unknown) => void;
    mockAdapter.executeWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveFirst = resolve;
        })
    );
    const firstView = render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    const submitBtn = screen.getByTestId('perps-withdraw-submit');
    await waitFor(() => expect(submitBtn).toBeEnabled());
    mockRefreshSnapshot.mockClear();

    await act(async () => {
      submitBtn.click();
      submitBtn.click();
    });
    expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1);

    firstView.unmount();
    await act(async () => {
      resolveFirst({ transfer: { id: 'wd-1' } });
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();

    let resolveRefresh!: () => void;
    const refreshView = render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
    mockRefreshSnapshot.mockClear();
    mockAdapter.executeWithdraw.mockResolvedValueOnce({ transfer: { id: 'wd-refresh' } });
    mockRefreshSnapshot.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveRefresh = resolve;
        })
    );
    fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledTimes(1));
    refreshView.unmount();
    await act(async () => {
      resolveRefresh();
    });
    expect(goBack).not.toHaveBeenCalled();
  });

  it('ignores PerpsWithdraw success after account switch', async () => {
    mockHasHardwareProtector = true;
    let resolveSwitch!: (res: unknown) => void;
    mockAdapter.executeWithdraw.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSwitch = resolve;
        })
    );
    const switchView = render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
    mockRefreshSnapshot.mockClear();
    fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1);

    act(() => {
      setAccount('mid1acct_other');
      switchView.rerender(<PerpsWithdraw />);
    });
    await act(async () => {
      resolveSwitch({ transfer: { id: 'wd-switched' } });
    });
    expect(mockRefreshSnapshot).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
  });

  it('ignores PerpsWithdraw failure after account switch and resets auth sheet on account switch', async () => {
    mockHasHardwareProtector = true;
    let rejectSwitch!: (err: Error) => void;
    mockAdapter.executeWithdraw.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSwitch = reject;
        })
    );
    const switchView = render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1);

    act(() => {
      setAccount('mid1acct_other');
      switchView.rerender(<PerpsWithdraw />);
    });
    await act(async () => {
      rejectSwitch(new Error('old account withdraw failed'));
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Switching back to the original account must not transiently flash an error before effects flush.
    const alertElements: Element[] = [];
    const observer = new MutationObserver(() => {});
    observer.observe(switchView.container, { childList: true, subtree: true });
    act(() => {
      setAccount('mid1acct');
      switchView.rerender(<PerpsWithdraw />);
    });
    for (const record of observer.takeRecords()) {
      for (const node of Array.from(record.addedNodes)) {
        if (node instanceof Element) {
          if (node.getAttribute('role') === 'alert') alertElements.push(node);
          alertElements.push(...Array.from(node.querySelectorAll('[role="alert"]')));
        }
      }
    }
    observer.disconnect();
    expect(alertElements).toHaveLength(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('resets submittingRef in finally so a subsequent withdraw succeeds after failure', async () => {
    mockHasHardwareProtector = true;
    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    const submitBtn = screen.getByTestId('perps-withdraw-submit');
    await waitFor(() => expect(submitBtn).toBeEnabled());

    mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('transient'));
    fireEvent.click(submitBtn);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed'));

    mockAdapter.executeWithdraw.mockResolvedValueOnce({ transfer: { id: 'wd-retry' } });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(2));
  });

  it('keeps PerpsWithdraw auth sheet open while submitting and closes when account switches', async () => {
    mockHasHardwareProtector = false;
    let rejectSheetWd!: (err: Error) => void;
    mockAdapter.executeWithdraw.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSheetWd = reject;
        })
    );
    const sheetView = render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
    await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
    fireEvent.click(screen.getByTestId('perps-withdraw-submit'));

    const passwordInput = await screen.findByTestId('perps-withdraw-password');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('data-state', 'open');
    fireEvent.change(passwordInput, { target: { value: 'secret-pw' } });
    fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
    await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1));

    act(() => {
      const snap0 = usePerpsStore.getState().burnerSnapshots[0]!;
      usePerpsStore.setState({
        burnerSnapshots: {
          ...usePerpsStore.getState().burnerSnapshots,
          0: { ...snap0, withdrawableUsd: '1' }
        }
      });
    });
    expect(dialog).toHaveAttribute('data-state', 'open');

    await act(async () => {
      rejectSheetWd(new Error('late reject'));
    });
    await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('perps-withdraw')).getByRole('alert', { hidden: true })).toHaveTextContent(
      'perpsWithdrawFailed'
    );

    act(() => {
      const snap0 = usePerpsStore.getState().burnerSnapshots[0]!;
      usePerpsStore.setState({
        burnerSnapshots: {
          ...usePerpsStore.getState().burnerSnapshots,
          0: { ...snap0, withdrawableUsd: '100' }
        }
      });
    });
    fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
    await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'open'));
    act(() => {
      setAccount('mid1acct_third');
      sheetView.rerender(<PerpsWithdraw />);
    });
    await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));

    // Switching back to the original account does not reopen the stale sheet or stale error.
    act(() => {
      setAccount('mid1acct');
      usePerpsStore.setState({
        burnerSnapshots: {
          ...usePerpsStore.getState().burnerSnapshots,
          0: {
            burnerIndex: 0,
            address: '0x1111111111111111111111111111111111111111',
            userRole: 'user',
            activated: true,
            accountValueUsd: '100',
            withdrawableUsd: '100',
            spotUsdcUsd: '15',
            clearinghouse: null,
            openOrders: [],
            updatedAt: 1
          }
        }
      });
      sheetView.rerender(<PerpsWithdraw />);
    });
    expect(dialog).toHaveAttribute('data-state', 'closed');
    expect(within(screen.getByTestId('perps-withdraw')).queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();
  });

  it('floors withdrawable USD instead of rounding up, gates $4.65 when withdrawable is $4.646032, and fills Max', async () => {
    const baseSnap = usePerpsStore.getState().burnerSnapshots[0]!;
    usePerpsStore.setState({
      burnerSnapshots: {
        0: { ...baseSnap, withdrawableUsd: '4.646032', spotUsdcUsd: '0' }
      }
    });

    render(<PerpsWithdraw />);

    expect(screen.getByText('perpsAvailableMargin:{"amount":"$4.64"}')).toBeInTheDocument();
    const amountInput = screen.getByTestId('perps-withdraw-amount');
    fireEvent.change(amountInput, { target: { value: '4.65' } });

    expect(await screen.findByTestId('perps-withdraw-quote')).toBeInTheDocument();
    expect(screen.getByText('notEnoughFunds')).toBeInTheDocument();
    expect(screen.getByTestId('perps-withdraw-submit')).toBeDisabled();

    fireEvent.click(screen.getByTestId('perps-withdraw-max'));
    expect(amountInput).toHaveValue('4.64');
    expect(screen.queryByText('notEnoughFunds')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
  });

  it('combines Perp withdrawable and Spot USDC floored down on near-intents for display and Max', async () => {
    const baseSnap = usePerpsStore.getState().burnerSnapshots[0]!;
    usePerpsStore.setState({
      burnerSnapshots: {
        0: { ...baseSnap, withdrawableUsd: '3.10', spotUsdcUsd: '1.546032' }
      }
    });

    render(<PerpsWithdraw />);

    expect(screen.getByText('perpsAvailableMargin:{"amount":"$4.64"}')).toBeInTheDocument();
    expect(screen.getByText('perpsSpotAvailableLabel:{"amount":"$1.54"}')).toBeInTheDocument();
    expect(screen.getByTestId('perps-transfer-spot-to-perp')).toHaveTextContent(
      'perpsTransferToPerpCta:{"amount":"$1.54"}'
    );
    fireEvent.click(screen.getByTestId('perps-withdraw-max'));
    expect(screen.getByTestId('perps-withdraw-amount')).toHaveValue('4.64');

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
    });
    expect(mockUsdClassTransfer).toHaveBeenCalledWith(
      'mainnet',
      'mid1acct',
      0,
      '0x1111111111111111111111111111111111111111',
      '1.546032',
      true
    );
  });

  it('floors fractional estimatedNetUsd receipts with exact title tooltips on PerpsDeposit and PerpsWithdraw', async () => {
    mockAdapter.quoteDeposit.mockResolvedValueOnce({
      rail: 'near-intents',
      direction: 'deposit',
      inputAmountUsd: '5.5',
      feeUsd: '0.853968',
      activationFeeUsd: '0',
      estimatedNetUsd: '4.646032',
      estimatedSeconds: 20
    });
    const depositView = render(<PerpsDeposit />);
    fireEvent.change(screen.getByTestId('perps-deposit-amount'), { target: { value: '5.5' } });
    const depositNet = await screen.findByText('$4.64');
    expect(depositNet).toHaveAttribute('title', '$4.646032');
    expect(screen.queryByText('$4.65')).not.toBeInTheDocument();
    depositView.unmount();

    mockAdapter.quoteWithdraw.mockResolvedValueOnce({
      rail: 'near-intents',
      direction: 'withdraw',
      inputAmountUsd: '5.5',
      feeUsd: '0.853968',
      activationFeeUsd: '0',
      estimatedNetUsd: '4.646032',
      estimatedSeconds: 30
    });
    render(<PerpsWithdraw />);
    fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '5.5' } });
    const withdrawNet = await screen.findByText('$4.64');
    expect(withdrawNet).toHaveAttribute('title', '$4.646032');
    expect(screen.queryByText('$4.65')).not.toBeInTheDocument();
  });

  it('isolates wrong-password errors to the sheet, closes the sheet on non-password failures, and matches real shortfall messages', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      render(<PerpsWithdraw />);
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      const submit = screen.getByTestId('perps-withdraw-submit');
      await waitFor(() => expect(submit).toBeEnabled());

      const page = within(screen.getByTestId('perps-withdraw'));

      // Wrong password stays in the open dialog, does not leak onto the main page, and clears when closed.
      fireEvent.click(submit);
      const password = await screen.findByTestId('perps-withdraw-password');
      const confirm = screen.getByTestId('perps-withdraw-auth-confirm');
      const dialog = screen.getByRole('dialog');

      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Invalid password'));
      fireEvent.change(password, { target: { value: 'Wrong123!' } });
      await act(async () => {
        fireEvent.click(confirm);
      });
      expect(dialog).toHaveAttribute('data-state', 'open');
      expect(within(dialog).getByRole('alert')).toHaveTextContent('incorrectPassword');
      expect(page.queryByText('incorrectPassword')).not.toBeInTheDocument();

      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(screen.queryByText('incorrectPassword')).not.toBeInTheDocument();

      // Real Hyperliquid / NEAR Intents shortfall errors close the dialog, show on the page, and refresh balances.
      for (const message of [
        'Insufficient withdrawable balance',
        'Insufficient HyperCore USDC balance for Perps withdrawal'
      ]) {
        mockRefreshSnapshot.mockClear();
        fireEvent.click(submit);
        fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
        mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error(message));
        await act(async () => {
          fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
        });
        await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
        const pageAlert = page.getByText('notEnoughFunds');
        expect(pageAlert).toBeInTheDocument();
        expect(pageAlert).toHaveAttribute('role', 'alert');
        expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
      }

      // Generic upstream errors stay inside the interactive auth sheet without leaking to the main page, and clear on close.
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Unexpected upstream error'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      expect(dialog).toHaveAttribute('data-state', 'open');
      expect(within(dialog).getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
      expect(page.queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();

      fireEvent.keyDown(dialog, { key: 'Escape' });
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(screen.queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();
      expect(warnSpy).toHaveBeenCalledTimes(4);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('disables Max when floored withdrawable balance is zero ($0.004 dust)', () => {
    const baseSnap = usePerpsStore.getState().burnerSnapshots[0]!;
    usePerpsStore.setState({
      burnerSnapshots: {
        0: { ...baseSnap, withdrawableUsd: '0.004', spotUsdcUsd: '0' }
      }
    });

    render(<PerpsWithdraw />);

    expect(screen.getByText('perpsAvailableMargin:{"amount":"$0.0040"}')).toBeInTheDocument();
    expect(screen.getByTestId('perps-withdraw-max')).toBeDisabled();
  });

  it('closes without leaking incorrectPassword when withdrawReady drops mid-flight, and migrates only non-auth errors when closing post-catch', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const baseSnap = usePerpsStore.getState().burnerSnapshots[0]!;
      usePerpsStore.setState({
        burnerSnapshots: {
          0: { ...baseSnap, withdrawableUsd: '100', spotUsdcUsd: '0' }
        }
      });

      let rejectFirst!: (err: Error) => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          })
      );

      render(<PerpsWithdraw />);
      const page = within(screen.getByTestId('perps-withdraw'));
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());

      // (1) Mid-flight balance drop + Invalid password closes sheet without leaking incorrectPassword to main page.
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Wrong123!' } });
      fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1));

      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...baseSnap, withdrawableUsd: '10', spotUsdcUsd: '0' }
          }
        });
      });

      await act(async () => {
        rejectFirst(new Error('Invalid password'));
      });

      const dialog = screen.getByRole('dialog');
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(screen.queryByText('incorrectPassword')).not.toBeInTheDocument();
      expect(page.getByText('notEnoughFunds')).toBeInTheDocument();

      // (2a) Post-catch withdrawReady drop closes sheet and migrates perpsWithdrawFailed onto the page.
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...baseSnap, withdrawableUsd: '100', spotUsdcUsd: '0' }
          }
        });
      });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Upstream hiccup'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      expect(dialog).toHaveAttribute('data-state', 'open');
      expect(within(dialog).getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');

      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...baseSnap, withdrawableUsd: '10', spotUsdcUsd: '0' }
          }
        });
      });
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      expect(page.getByRole('alert', { hidden: true })).toHaveTextContent('perpsWithdrawFailed');

      // (2b) Post-catch withdrawReady drop closes sheet and discards incorrectPassword.
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...baseSnap, withdrawableUsd: '100', spotUsdcUsd: '0' }
          }
        });
      });
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '24' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Wrong123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Invalid password'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      expect(dialog).toHaveAttribute('data-state', 'open');
      expect(within(dialog).getByRole('alert')).toHaveTextContent('incorrectPassword');

      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...baseSnap, withdrawableUsd: '10', spotUsdcUsd: '0' }
          }
        });
      });
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(screen.queryByText('incorrectPassword')).not.toBeInTheDocument();
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      expect(page.getByText('notEnoughFunds')).toBeInTheDocument();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('clears stale pageError on balance refresh, amount edit-away-and-back, Max re-click, and burner switch', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const snap0 = usePerpsStore.getState().burnerSnapshots[0]!;
      const snap1 = usePerpsStore.getState().burnerSnapshots[1]!;
      usePerpsStore.setState({
        burnerSnapshots: {
          0: { ...snap0, withdrawableUsd: '100', spotUsdcUsd: '0' },
          1: { ...snap1, activated: true, userRole: 'user', withdrawableUsd: '100', spotUsdcUsd: '0' }
        }
      });

      render(<PerpsWithdraw />);
      const page = within(screen.getByTestId('perps-withdraw'));
      const amountInput = screen.getByTestId('perps-withdraw-amount');
      const submit = screen.getByTestId('perps-withdraw-submit');
      fireEvent.change(amountInput, { target: { value: '25' } });
      await waitFor(() => expect(submit).toBeEnabled());

      // (3) Balance refresh to a higher sufficient balance clears notEnoughFunds alert.
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Insufficient withdrawable balance'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      await waitFor(() => expect(page.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert'));

      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            ...usePerpsStore.getState().burnerSnapshots,
            0: { ...snap0, withdrawableUsd: '120', spotUsdcUsd: '0' }
          }
        });
      });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();

      // (4a) Editing '25' -> '20' -> '25' does not resurrect cleared pageError.
      fireEvent.change(amountInput, { target: { value: '25' } });
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Insufficient withdrawable balance'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      await waitFor(() => expect(page.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert'));

      fireEvent.change(amountInput, { target: { value: '20' } });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      fireEvent.change(amountInput, { target: { value: '25' } });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();

      // (4b) Clicking Max even when amount already equals Max clears pageError.
      fireEvent.click(screen.getByTestId('perps-withdraw-max'));
      expect(amountInput).toHaveValue('120.00');
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Insufficient withdrawable balance'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      await waitFor(() => expect(page.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert'));

      fireEvent.click(screen.getByTestId('perps-withdraw-max'));
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();

      // (4c) Switching burner clears pageError without resurrecting when switching back.
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Insufficient withdrawable balance'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      await waitFor(() => expect(page.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert'));

      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 1 });
      });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 0 });
      });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('handles mid-flight BridgeConfigSnapshot drift on executeWithdraw without losing generic errors or leaking auth errors', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { rerender } = render(<PerpsWithdraw />);
      const page = within(screen.getByTestId('perps-withdraw'));
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      const submit = screen.getByTestId('perps-withdraw-submit');
      await waitFor(() => expect(submit).toBeEnabled());

      // (5a) Generic upstream failure surfaces perpsWithdrawFailed on page when snapshot drifts mid-flight.
      let rejectGeneric!: (err: Error) => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectGeneric = reject;
          })
      );
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1));

      mockFundingHydrated = true;
      rerender(<PerpsWithdraw />);
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('data-state', 'open');

      await act(async () => {
        rejectGeneric(new Error('Late network timeout'));
      });
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      expect(page.getByRole('alert', { hidden: true })).toHaveTextContent('perpsWithdrawFailed');

      // (5b) Invalid password during mid-flight snapshot drift closes sheet without leaking incorrectPassword.
      await waitFor(() => expect(submit).toBeEnabled());
      let rejectBadPw!: (err: Error) => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectBadPw = reject;
          })
      );
      fireEvent.click(submit);
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Wrong123!' } });
      fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(2));

      mockFundingHydrated = false;
      rerender(<PerpsWithdraw />);
      expect(dialog).toHaveAttribute('data-state', 'open');

      await act(async () => {
        rejectBadPw(new Error('Invalid password'));
      });
      await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'));
      expect(screen.queryByText('incorrectPassword')).not.toBeInTheDocument();
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('guards handleSpotToPerp errors against context changes and unmount while retaining refreshSnapshot on Max clicks', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const snap1 = usePerpsStore.getState().burnerSnapshots[1]!;
      usePerpsStore.setState({
        burnerSnapshots: {
          ...usePerpsStore.getState().burnerSnapshots,
          1: { ...snap1, activated: true, userRole: 'user', withdrawableUsd: '100', spotUsdcUsd: '0' }
        }
      });

      // (6a) Context switch during pending handleSpotToPerp drops stale rejection error.
      let rejectTransfer!: (err: Error) => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectTransfer = reject;
          })
      );

      const firstView = render(<PerpsWithdraw />);
      const page = within(screen.getByTestId('perps-withdraw'));
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(1));

      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 1 });
      });
      await act(async () => {
        rejectTransfer(new Error('Stale spot failure'));
      });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      expect(page.queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();
      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 0 });
      });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      expect(page.queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();

      // (7) Clicking Max while handleSpotToPerp is pending still refreshes snapshot for the captured burner once resolved.
      let resolveTransfer!: () => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveTransfer = resolve;
          })
      );
      mockRefreshSnapshot.mockClear();
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2));

      fireEvent.click(screen.getByTestId('perps-withdraw-max'));
      expect(screen.getByTestId('perps-withdraw-amount')).toHaveValue('115.00');

      await act(async () => {
        resolveTransfer();
      });
      await waitFor(() => expect(mockRefreshSnapshot).toHaveBeenCalledWith(0));

      // (6b) Unmounting while handleSpotToPerp is pending avoids state updates and refreshSnapshot after unmount.
      let rejectOnUnmount!: (err: Error) => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOnUnmount = reject;
          })
      );
      mockRefreshSnapshot.mockClear();
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(3));
      firstView.unmount();

      await act(async () => {
        rejectOnUnmount(new Error('Unmounted failure'));
      });
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();

      // (6c) Resolving handleSpotToPerp after unmount or account switch skips refreshSnapshot.
      let resolveOnUnmount!: () => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveOnUnmount = resolve;
          })
      );
      const secondView = render(<PerpsWithdraw />);
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(4));
      mockRefreshSnapshot.mockClear();
      secondView.unmount();
      await act(async () => {
        resolveOnUnmount();
      });
      expect(mockRefreshSnapshot).not.toHaveBeenCalled();

      // (6d) Switching burner while executeWithdraw is pending blocks late goBack() and stale pageError.
      let resolveStaleWd!: () => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveStaleWd = () =>
              resolve({
                transfer: {
                  id: 'wd-stale',
                  accountId: 'mid1acct',
                  burnerIndex: 0,
                  burnerAddress: '0x1111111111111111111111111111111111111111',
                  direction: 'withdraw',
                  rail: 'near-intents',
                  status: 'submitted',
                  amountUsd: '25',
                  feeUsd: '1',
                  expectedNetUsd: '24',
                  createdAt: 1,
                  updatedAt: 1
                }
              });
          })
      );
      const thirdView = render(<PerpsWithdraw />);
      const wdInput = screen.getByTestId('perps-withdraw-amount');
      fireEvent.change(wdInput, { target: { value: '25' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1));

      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 1 });
      });
      jest.mocked(goBack).mockClear();
      await act(async () => {
        resolveStaleWd();
      });
      expect(goBack).not.toHaveBeenCalled();

      let rejectStaleWd!: (err: Error) => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectStaleWd = reject;
          })
      );
      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 0 });
      });
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(2));

      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 1 });
      });
      await act(async () => {
        rejectStaleWd(new Error('Stale burner withdraw error'));
      });
      expect(
        within(screen.getByTestId('perps-withdraw')).queryByRole('alert', { hidden: true })
      ).not.toBeInTheDocument();
      expect(within(screen.getByTestId('perps-withdraw')).queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();
      thirdView.unmount();

      const nonScrollErrors = errorSpy.mock.calls.filter(
        ([arg]) => typeof arg !== 'string' || !arg.includes('window.scrollTo')
      );
      expect(nonScrollErrors).toEqual([]);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('retains shortfall and generic errors across non-resolving balance ticks and short-ratchets stale balance ceilings', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const snap0 = usePerpsStore.getState().burnerSnapshots[0]!;

      // (1a) On usdcx-cctp, changing spotUsdcUsd does not clear INSUFFICIENT_MARGIN notEnoughFunds.
      mockAdapter.rail = 'usdcx-cctp';
      usePerpsStore.setState({
        burnerSnapshots: {
          0: { ...snap0, withdrawableUsd: '100', spotUsdcUsd: '0' }
        }
      });
      const cctpView = render(<PerpsWithdraw />);
      const cctpPage = within(screen.getByTestId('perps-withdraw'));
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Insufficient withdrawable balance'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      await waitFor(() => expect(cctpPage.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert'));

      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '100', spotUsdcUsd: '50' }
          }
        });
      });
      expect(cctpPage.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert');
      cctpView.unmount();

      // (1b) Ready dips (100 -> 90 -> 95) keep notEnoughFunds, while stale drop into short (100 -> 10) ratchets down so recovery (30) clears it.
      mockAdapter.rail = 'near-intents';
      usePerpsStore.setState({
        burnerSnapshots: {
          0: { ...snap0, withdrawableUsd: '100', spotUsdcUsd: '0' }
        }
      });
      const nearView = render(<PerpsWithdraw />);
      const nearPage = within(screen.getByTestId('perps-withdraw'));
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());

      fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      fireEvent.change(await screen.findByTestId('perps-withdraw-password'), { target: { value: 'Secret123!' } });
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Insufficient withdrawable balance'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-auth-confirm'));
      });
      await waitFor(() => expect(nearPage.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert'));

      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '90', spotUsdcUsd: '0' }
          }
        });
      });
      expect(nearPage.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert');
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '95', spotUsdcUsd: '0' }
          }
        });
      });
      expect(nearPage.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert');

      // Now drop into fundingGate === 'short' ('10') and recover to '30' (still < initial '100').
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '10', spotUsdcUsd: '0' }
          }
        });
      });
      expect(nearPage.getByText('notEnoughFunds')).toHaveAttribute('role', 'alert');
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '30', spotUsdcUsd: '0' }
          }
        });
      });
      expect(nearPage.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      nearView.unmount();

      // (2) Generic errors from Spot-to-Perp and hardware-protector withdrawal stay visible across background balance ticks.
      usePerpsStore.setState({
        burnerSnapshots: {
          0: { ...snap0, withdrawableUsd: '100', spotUsdcUsd: '15' }
        }
      });
      mockUsdClassTransfer.mockRejectedValueOnce(new Error('Spot transfer failed'));
      const genericView = render(<PerpsWithdraw />);
      const genericPage = within(screen.getByTestId('perps-withdraw'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      });
      expect(genericPage.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '101', spotUsdcUsd: '15' }
          }
        });
      });
      expect(genericPage.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');

      mockHasHardwareProtector = true;
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      await waitFor(() => expect(screen.getByTestId('perps-withdraw-submit')).toBeEnabled());
      mockAdapter.executeWithdraw.mockRejectedValueOnce(new Error('Hardware sign timeout'));
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-withdraw-submit'));
      });
      expect(genericPage.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
      act(() => {
        usePerpsStore.setState({
          burnerSnapshots: {
            0: { ...snap0, withdrawableUsd: '102', spotUsdcUsd: '15' }
          }
        });
      });
      expect(genericPage.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
      genericView.unmount();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('surfaces Spot-to-Perp failures below minimum withdraw and serializes Spot transfers against withdraw submissions', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // (3) Sub-minimum withdrawal amount does not hide Spot-to-Perp pageError.
      mockUsdClassTransfer.mockRejectedValueOnce(new Error('Sub-min spot fail'));
      const firstView = render(<PerpsWithdraw />);
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '1' } });
      expect(screen.getByText('perpsWithdrawMinError:{"min":2}')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      });
      expect(screen.getByText('perpsWithdrawFailed')).toHaveAttribute('role', 'alert');
      firstView.unmount();

      // (4a) Pending usdClassTransfer disables Withdraw submit (keeping Max enabled) and blocks double-tap usdClassTransfer.
      let resolveSpot!: () => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveSpot = resolve;
          })
      );
      mockHasHardwareProtector = true;
      render(<PerpsWithdraw />);
      fireEvent.change(screen.getByTestId('perps-withdraw-amount'), { target: { value: '25' } });
      const withdrawSubmit = screen.getByTestId('perps-withdraw-submit');
      const spotBtn = screen.getByTestId('perps-transfer-spot-to-perp');
      await waitFor(() => expect(withdrawSubmit).toBeEnabled());

      fireEvent.click(spotBtn);
      fireEvent.click(spotBtn);
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2));
      expect(spotBtn).toBeDisabled();
      expect(withdrawSubmit).toBeDisabled();
      expect(screen.getByTestId('perps-withdraw-max')).toBeEnabled();
      fireEvent.click(spotBtn);
      expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2);
      expect(mockAdapter.executeWithdraw).not.toHaveBeenCalled();

      await act(async () => {
        resolveSpot();
      });
      await waitFor(() => expect(withdrawSubmit).toBeEnabled());
      expect(spotBtn).toBeEnabled();

      // (4b) Pending hardware-protector executeWithdraw disables Spot-to-Perp button and blocks concurrent transfer.
      let resolveWd!: () => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveWd = () =>
              resolve({
                transfer: {
                  id: 'wd-mutex',
                  accountId: 'mid1acct',
                  burnerIndex: 0,
                  burnerAddress: '0x1111111111111111111111111111111111111111',
                  direction: 'withdraw',
                  rail: 'near-intents',
                  status: 'submitted',
                  amountUsd: '25',
                  feeUsd: '1',
                  expectedNetUsd: '24',
                  createdAt: 1,
                  updatedAt: 1
                }
              });
          })
      );
      fireEvent.click(withdrawSubmit);
      fireEvent.click(spotBtn);
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1));
      expect(withdrawSubmit).toBeDisabled();
      expect(spotBtn).toBeDisabled();
      fireEvent.click(spotBtn);
      expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolveWd();
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('surfaces Spot-to-Perp failures across amount/rail changes while dropping 0 -> 1 -> 0 round-trips', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const snap1 = usePerpsStore.getState().burnerSnapshots[1]!;
      usePerpsStore.setState({
        burnerSnapshots: {
          ...usePerpsStore.getState().burnerSnapshots,
          1: { ...snap1, activated: true, userRole: 'user', withdrawableUsd: '100', spotUsdcUsd: '0' }
        }
      });

      const { rerender } = render(<PerpsWithdraw />);
      const page = within(screen.getByTestId('perps-withdraw'));
      const amountInput = screen.getByTestId('perps-withdraw-amount');

      // (1) Clicking Max and editing amount (including belowMin '1') during pending Spot-to-Perp preserves perpsWithdrawFailed.
      let rejectAfterAmountEdit!: (err: Error) => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectAfterAmountEdit = reject;
          })
      );
      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(1));
      expect(amountInput).toBeEnabled();
      expect(screen.getByTestId('perps-withdraw-max')).toBeEnabled();

      fireEvent.click(screen.getByTestId('perps-withdraw-max'));
      expect(amountInput).toHaveValue('115.00');
      fireEvent.change(amountInput, { target: { value: '1' } });
      expect(amountInput).toHaveValue('1');

      await act(async () => {
        rejectAfterAmountEdit(new Error('Spot transfer failed after amount edit'));
      });
      expect(page.getByText('perpsWithdrawFailed')).toHaveAttribute('role', 'alert');

      // (2) Bridge rail change during pending Spot-to-Perp preserves perpsWithdrawFailed.
      let rejectAfterRailFlip!: (err: Error) => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectAfterRailFlip = reject;
          })
      );
      fireEvent.change(amountInput, { target: { value: '25' } });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2));

      mockAdapter.rail = 'usdcx-cctp';
      rerender(<PerpsWithdraw />);

      await act(async () => {
        rejectAfterRailFlip(new Error('Spot transfer failed after rail change'));
      });
      expect(page.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');

      // (3) Switching burner 0 -> 1 -> 0 while Spot-to-Perp is pending drops stale failure on return to burner 0.
      let rejectAfterRoundTrip!: (err: Error) => void;
      mockUsdClassTransfer.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectAfterRoundTrip = reject;
          })
      );
      fireEvent.change(amountInput, { target: { value: '30' } });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('perps-transfer-spot-to-perp'));
      await waitFor(() => expect(mockUsdClassTransfer).toHaveBeenCalledTimes(3));

      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 1 });
      });
      act(() => {
        usePerpsStore.setState({ activeBurnerIndex: 0 });
      });
      await act(async () => {
        rejectAfterRoundTrip(new Error('Stale round-trip spot error'));
      });
      expect(page.queryByRole('alert', { hidden: true })).not.toBeInTheDocument();
      expect(page.queryByText('perpsWithdrawFailed')).not.toBeInTheDocument();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('disables AmountInput and ignores mid-flight edits during hardware-protector withdrawal submission', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockHasHardwareProtector = true;
      const firstView = render(<PerpsWithdraw />);
      const amountInput = screen.getByTestId('perps-withdraw-amount');
      const submitBtn = screen.getByTestId('perps-withdraw-submit');

      fireEvent.change(amountInput, { target: { value: '25' } });
      await waitFor(() => expect(submitBtn).toBeEnabled());
      expect(screen.getByRole('button', { name: 'clear' })).toBeInTheDocument();

      let resolveWd!: () => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveWd = () =>
              resolve({
                transfer: {
                  id: 'wd-hw-lock-ok',
                  accountId: 'mid1acct',
                  burnerIndex: 0,
                  burnerAddress: '0x1111111111111111111111111111111111111111',
                  direction: 'withdraw',
                  rail: 'near-intents',
                  status: 'submitted',
                  amountUsd: '25',
                  feeUsd: '1',
                  expectedNetUsd: '24',
                  createdAt: 1,
                  updatedAt: 1
                }
              });
          })
      );

      jest.mocked(goBack).mockClear();
      mockRefreshSnapshot.mockClear();
      fireEvent.click(submitBtn);
      // Pre-render synthetic edit while submittingRef.current === true must be ignored.
      fireEvent.change(amountInput, { target: { value: '30' } });
      expect(amountInput).toHaveValue('25');

      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(1));
      expect(amountInput).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'clear' })).not.toBeInTheDocument();
      fireEvent.change(amountInput, { target: { value: '40' } });
      expect(amountInput).toHaveValue('25');

      await act(async () => {
        resolveWd();
      });
      await waitFor(() => expect(goBack).toHaveBeenCalledTimes(1));
      expect(mockRefreshSnapshot).toHaveBeenCalledWith(0);
      await waitFor(() => expect(amountInput).toBeEnabled());
      firstView.unmount();

      let rejectWd!: (err: Error) => void;
      mockAdapter.executeWithdraw.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectWd = reject;
          })
      );
      render(<PerpsWithdraw />);
      const secondPage = within(screen.getByTestId('perps-withdraw'));
      const secondInput = screen.getByTestId('perps-withdraw-amount');
      const secondSubmit = screen.getByTestId('perps-withdraw-submit');

      fireEvent.change(secondInput, { target: { value: '25' } });
      await waitFor(() => expect(secondSubmit).toBeEnabled());

      fireEvent.click(secondSubmit);
      await waitFor(() => expect(mockAdapter.executeWithdraw).toHaveBeenCalledTimes(2));
      expect(secondInput).toBeDisabled();
      fireEvent.change(secondInput, { target: { value: '35' } });
      expect(secondInput).toHaveValue('25');

      await act(async () => {
        rejectWd(new Error('Hardware approval failed'));
      });
      expect(secondPage.getByRole('alert')).toHaveTextContent('perpsWithdrawFailed');
      await waitFor(() => expect(secondInput).toBeEnabled());
    } finally {
      warnSpy.mockRestore();
    }
  });
});
