import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { PerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { usePerpsStore } from 'lib/perps/store';

import { PerpsDeposit } from '../PerpsDeposit';
import { PerpsWithdraw } from '../PerpsWithdraw';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/woozie', () => ({ goBack: jest.fn(), navigate: jest.fn() }));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));

const mockAdapter = {
  rail: 'near-intents' as const,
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
let mockHasHardwareProtector = false;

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
    snapshot: { network: 'mainnet', status: 'ready', config: null, derived: null, lastFetch: null },
    perpsConfig: {
      apiUrl: 'https://api.hyperliquid.xyz',
      wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40,
      termsVersion: 'v1'
    },
    accountPublicKey: 'mid1acct',
    infoClient: {},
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
    delete (mockAdapter as PerpsFundingAdapter).getMinWithdrawUsd;
    mockCloseOnly = false;
    mockHasHardwareProtector = false;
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
});
