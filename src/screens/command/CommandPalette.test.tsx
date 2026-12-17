import React from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { fireEvent, render, screen, within } from '@testing-library/react';

import { useMarketsCatalog, useEnsurePublicMarketQuotes } from 'lib/markets/hooks';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { navigate } from 'lib/woozie';

import { CommandPalette } from './CommandPalette';

let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn() }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/remote-config/use-feature-availability', () => ({ useBridgeConfigSnapshot: jest.fn() }));
jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: jest.fn(),
  useEnsurePublicMarketQuotes: jest.fn()
}));

describe('CommandPalette', () => {
  const bridgeSnapshot = {
    network: 'testnet',
    status: 'ready',
    config: null,
    derived: null,
    lastFetch: null
  } as const;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRewardsUiEnabled = false;
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue(bridgeSnapshot);
    (useMarketsCatalog as jest.Mock).mockReturnValue({
      spotRows: [
        {
          kind: 'spot',
          tokenId: 'faucet-eth',
          canonicalTokenId: 'faucet-eth',
          symbol: 'ETH',
          title: 'Ethereum',
          decimals: 8,
          priceSymbol: 'ETH',
          priceUsd: 3500,
          change24hPct: -2.5,
          balance: 0,
          balanceUsd: 0,
          verified: true,
          swappable: true
        }
      ],
      perpsMarkets: [
        {
          assetIndex: 0,
          coin: 'ETH',
          szDecimals: 3,
          maxLeverage: 40,
          onlyIsolated: false,
          markPx: '3500',
          oraclePx: '3500',
          midPx: '3500',
          prevDayPx: '3400',
          change24hPct: 2.94,
          dayNtlVlm: '1000',
          openInterest: '10',
          fundingRate: '0',
          nextFundingTime: 0
        }
      ],
      predictionMarkets: [
        {
          venue: 'hyperliquid-hip4',
          outcomeId: 101,
          title: 'Will ETH hit $5k?',
          shortLabel: 'ETH > $5k',
          description: '',
          category: 'crypto',
          sideSpecs: [],
          yesPx: '0.62',
          noPx: '0.38',
          prevYesPx: '0.60',
          change24hPct: 2.0,
          dayNtlVlm: '500',
          midPx: '0.62',
          markPx: '0.62',
          settled: false
        }
      ],
      perpsAvailable: true,
      predictionsAvailable: true
    });
  });

  it('finds Red Packets by query and navigates from the palette', () => {
    const onOpenChange = jest.fn();
    render(
      <Dialog.Root open onOpenChange={onOpenChange}>
        <CommandPalette open onOpenChange={onOpenChange} container={document.body} />
      </Dialog.Root>
    );

    expect(screen.getByRole('option', { name: 'redPacketsTitle' })).toBeInTheDocument();
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'Red' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(navigate).toHaveBeenCalledWith('/red-packets');
  });

  it('omits Red Packets while the feature is disabled', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue({
      ...bridgeSnapshot,
      config: { features: { redPackets: false } } as never
    });
    render(
      <Dialog.Root open>
        <CommandPalette open onOpenChange={jest.fn()} container={document.body} />
      </Dialog.Root>
    );

    expect(screen.queryByRole('option', { name: 'redPacketsTitle' })).not.toBeInTheDocument();
  });

  it('omits Rewards by default even when remote config rewards.enabled is true', () => {
    jest.mocked(useBridgeConfigSnapshot).mockReturnValue({
      ...bridgeSnapshot,
      network: 'mainnet',
      config: { features: { redPackets: false }, rewards: { enabled: true } } as never
    });
    render(
      <Dialog.Root open>
        <CommandPalette open onOpenChange={jest.fn()} container={document.body} />
      </Dialog.Root>
    );

    expect(screen.queryByRole('option', { name: 'rewardsTitle' })).not.toBeInTheDocument();
  });

  it('shows Rewards and navigates to /rewards when Rewards UI is enabled', () => {
    mockRewardsUiEnabled = true;
    try {
      jest.mocked(useBridgeConfigSnapshot).mockReturnValue({
        ...bridgeSnapshot,
        network: 'mainnet',
        config: { features: { redPackets: false }, rewards: { enabled: true } } as never
      });
      const onOpenChange = jest.fn();
      render(
        <Dialog.Root open onOpenChange={onOpenChange}>
          <CommandPalette open onOpenChange={onOpenChange} container={document.body} />
        </Dialog.Root>
      );

      fireEvent.click(screen.getByRole('option', { name: 'rewardsTitle' }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(navigate).toHaveBeenCalledWith('/rewards');
    } finally {
      mockRewardsUiEnabled = false;
    }
  });

  it('mounts nothing when closed and surfaces market hits with price and delta when querying', () => {
    const onOpenChange = jest.fn();
    const { container, rerender } = render(
      <Dialog.Root open={false}>
        <CommandPalette open={false} onOpenChange={onOpenChange} container={null} />
      </Dialog.Root>
    );
    expect(container.firstChild).toBeNull();
    expect(useMarketsCatalog).not.toHaveBeenCalled();
    expect(useEnsurePublicMarketQuotes).not.toHaveBeenCalled();

    rerender(
      <Dialog.Root open={true}>
        <CommandPalette open={true} onOpenChange={onOpenChange} container={null} />
      </Dialog.Root>
    );
    expect(useEnsurePublicMarketQuotes).toHaveBeenCalledWith({ needsPerps: true, needsPredictions: true });

    const input = screen.getByRole('combobox', { name: 'commandSearch' });
    fireEvent.change(input, { target: { value: 'eth' } });

    const spot = screen.getByRole('option', { name: /Ethereum/ });
    const perp = screen.getByRole('option', { name: /marketsPerpTicker/ });
    const prediction = screen.getByRole('option', { name: /ETH > \$5k/ });
    expect(spot).toHaveTextContent('$3,500.00');
    expect(prediction).toHaveTextContent('62¢');
    expect(within(spot).getByText('-2.50%')).toHaveClass('text-negative-ink');
    expect(within(perp).getByText('+2.94%')).toHaveClass('text-positive-ink');
    expect(within(prediction).getByText('+2.00%')).toHaveClass('text-positive-ink');

    fireEvent.click(perp);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(navigate).toHaveBeenCalledWith('/perps/market/ETH');
  });

  it('keeps the selected result when a live market moves it down', () => {
    const onOpenChange = jest.fn();
    const palette = () => (
      <Dialog.Root open={true}>
        <CommandPalette open={true} onOpenChange={onOpenChange} container={null} />
      </Dialog.Root>
    );
    const catalog = useMarketsCatalog();
    jest.mocked(useMarketsCatalog).mockReturnValue({ ...catalog, perpsAvailable: false });
    const { rerender } = render(palette());
    const input = screen.getByRole('combobox', { name: 'commandSearch' });
    fireEvent.change(input, { target: { value: 'eth' } });
    const option = screen.getByRole('option', { name: /Ethereum/ });
    const scrollIntoView = jest.fn();
    option.scrollIntoView = scrollIntoView;
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    jest.mocked(useMarketsCatalog).mockReturnValue(catalog);
    rerender(palette());

    expect(screen.getByRole('option', { name: /marketsPerpTicker/ })).toBeVisible();
    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', option.id);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/token-detail/faucet-eth?from=markets');
  });

  it('does not navigate when the selected result disappears', () => {
    const onOpenChange = jest.fn();
    const palette = () => (
      <Dialog.Root open={true}>
        <CommandPalette open={true} onOpenChange={onOpenChange} container={null} />
      </Dialog.Root>
    );
    const { rerender } = render(palette());
    const input = screen.getByRole('combobox', { name: 'commandSearch' });
    fireEvent.change(input, { target: { value: 'eth' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('marketsPerpTicker');

    const catalog = useMarketsCatalog();
    jest.mocked(useMarketsCatalog).mockReturnValue({ ...catalog, perpsAvailable: false });
    rerender(palette());

    expect(screen.getByRole('option', { name: /Ethereum/ })).toBeVisible();
    expect(screen.queryByRole('option', { selected: true })).not.toBeInTheDocument();
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('Enter with no arrow opens the first market hit', () => {
    const onOpenChange = jest.fn();
    render(
      <Dialog.Root open={true}>
        <CommandPalette open={true} onOpenChange={onOpenChange} container={null} />
      </Dialog.Root>
    );
    const input = screen.getByRole('combobox', { name: 'commandSearch' });
    fireEvent.change(input, { target: { value: 'eth' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/perps/market/ETH');
  });

  it('ArrowUp without a selection wraps to the last result', () => {
    const onOpenChange = jest.fn();
    render(
      <Dialog.Root open={true}>
        <CommandPalette open={true} onOpenChange={onOpenChange} container={null} />
      </Dialog.Root>
    );
    const input = screen.getByRole('combobox', { name: 'commandSearch' });
    fireEvent.change(input, { target: { value: 'eth' } });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('ETH > $5k');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/predictions/event/101');
  });

  it('ArrowUp wraps to the last result after the selected market disappears', () => {
    const palette = () => (
      <Dialog.Root open={true}>
        <CommandPalette open={true} onOpenChange={jest.fn()} container={null} />
      </Dialog.Root>
    );
    const { rerender } = render(palette());
    const input = screen.getByRole('combobox', { name: 'commandSearch' });
    fireEvent.change(input, { target: { value: 'eth' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('marketsPerpTicker');

    const catalog = useMarketsCatalog();
    jest.mocked(useMarketsCatalog).mockReturnValue({ ...catalog, perpsAvailable: false });
    rerender(palette());
    expect(input).not.toHaveAttribute('aria-activedescendant');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const option = screen.getByRole('option', { selected: true });
    expect(option).toHaveTextContent('ETH > $5k');
    expect(input).toHaveAttribute('aria-activedescendant', option.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).toHaveBeenCalledWith('/predictions/event/101');
  });
});
