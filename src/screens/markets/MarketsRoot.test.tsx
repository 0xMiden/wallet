import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { PageActiveContext, TabActiveContext } from 'app/layouts/page-active';
import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { useMarketsWatchlistStore } from 'lib/markets/watchlist-store';
import { initMobileBackHandler } from 'lib/mobile/back-handler';
import { isMobile } from 'lib/platform';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { MarketsRoot } from './MarketsRoot';

const mockRegisterAppListener = jest.fn();
jest.mock('@capacitor/app', () => ({
  App: {
    addListener: (...args: unknown[]) => mockRegisterAppListener(...args),
    minimizeApp: jest.fn()
  }
}));

jest.mock('lib/platform', () => {
  const actual = jest.requireActual('lib/platform');
  return { ...actual, isMobile: jest.fn(actual.isMobile) };
});

class StubDOMMatrixReadOnly {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e = 0;
  f = 0;
  m41 = 0;
  m42 = 0;
}

const mockCatalog = {
  account: { publicKey: 'acct-1' },
  balancesLoading: false,
  spotRows: [
    {
      kind: 'spot' as const,
      tokenId: 'faucet-eth',
      canonicalTokenId: 'faucet-eth',
      symbol: 'ETH',
      title: 'Ethereum',
      decimals: 8,
      priceSymbol: 'ETH',
      priceUsd: 3500,
      change24hPct: 4.5,
      balance: 0,
      balanceUsd: 0,
      verified: true,
      swappable: true
    }
  ],
  tokenPrices: {},
  cachedQuotes: {},
  perpsMarkets: [
    {
      assetIndex: 0,
      coin: 'BTC',
      szDecimals: 4,
      maxLeverage: 50,
      onlyIsolated: false,
      markPx: '95000',
      oraclePx: '95000',
      midPx: '95000',
      prevDayPx: '94000',
      change24hPct: 1.06,
      dayNtlVlm: '1000000',
      openInterest: '10',
      fundingRate: '0.0001',
      nextFundingTime: 0
    }
  ],
  predictionMarkets: [],
  perpsAvailable: true,
  predictionsAvailable: true,
  hideBalances: false
};

jest.mock('lib/markets/hooks', () => ({
  useMarketsCatalog: () => mockCatalog,
  useMarketsPublicFeeds: jest.fn(),
  formatPrivateAmount: (v: string, hidden: boolean) => (hidden ? '••••••' : v)
}));

jest.mock('lib/markets/kline-cache-read', () => ({
  useCachedSpotSparklines: jest.fn(() => undefined)
}));

const mockSearchCalls = jest.fn();
jest.mock('lib/markets/selectors', () => {
  const actual = jest.requireActual<typeof import('lib/markets/selectors')>('lib/markets/selectors');
  return {
    ...actual,
    selectUnifiedSearchResults: (...args: Parameters<typeof actual.selectUnifiedSearchResults>) => {
      mockSearchCalls(...args);
      return actual.selectUnifiedSearchResults(...args);
    }
  };
});

let mockPerpsRootRenderCount = 0;
let mockPerpsRootMountCount = 0;
let mockPerpsRootUnmountCount = 0;
let mockPredictionsRootRenderCount = 0;
let mockOnPerpsRootRender: ((pageActive: boolean) => void) | null = null;

jest.mock('screens/perps/PerpsRoot', () => ({
  PerpsRoot: () => {
    const { useEffect } = jest.requireActual<typeof import('react')>('react');
    const { usePageActive } = jest.requireActual<typeof import('app/layouts/page-active')>('app/layouts/page-active');
    const active = usePageActive();
    mockPerpsRootRenderCount += 1;
    mockOnPerpsRootRender?.(active);
    useEffect(() => {
      mockPerpsRootMountCount += 1;
      return () => {
        mockPerpsRootUnmountCount += 1;
      };
    }, []);
    return <div data-testid="mock-perps-root" />;
  }
}));

jest.mock('screens/predictions/PredictionsRoot', () => ({
  PredictionsRoot: () => {
    mockPredictionsRootRenderCount += 1;
    return <div data-testid="mock-predictions-root" />;
  }
}));

describe('MarketsRoot', () => {
  it('closes active Markets search before mobile Back can leave the page', async () => {
    let pressBack: (() => void) | undefined;
    mockRegisterAppListener.mockImplementation((event: string, callback: () => void) => {
      if (event === 'backButton') pressBack = callback;
      return Promise.resolve({ remove: jest.fn() });
    });
    jest.mocked(isMobile).mockReturnValue(true);
    try {
      await initMobileBackHandler();
      expect(pressBack).toBeDefined();

      render(<MarketsRoot routePath="/markets" />);
      fireEvent.click(screen.getByTestId('markets-search-toggle'));
      expect(screen.getByTestId('markets-root')).toHaveAttribute('data-markets-search-active', 'true');
      act(() => pressBack?.());

      expect(screen.getByTestId('markets-root')).not.toHaveAttribute('data-markets-search-active');
      expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();
    } finally {
      jest.mocked(isMobile).mockImplementation(jest.requireActual('lib/platform').isMobile);
    }
  });

  const prevDOMMatrix = (globalThis as Record<string, unknown>).DOMMatrixReadOnly;

  beforeAll(() => {
    if (!prevDOMMatrix) {
      Object.defineProperty(globalThis, 'DOMMatrixReadOnly', {
        configurable: true,
        value: StubDOMMatrixReadOnly
      });
    }
  });

  afterAll(() => {
    if (!prevDOMMatrix) {
      Reflect.deleteProperty(globalThis, 'DOMMatrixReadOnly');
    }
  });

  beforeEach(() => {
    mockSearchCalls.mockClear();
    mockPerpsRootRenderCount = 0;
    mockPerpsRootMountCount = 0;
    mockPerpsRootUnmountCount = 0;
    mockPredictionsRootRenderCount = 0;
    mockOnPerpsRootRender = null;
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
    useMarketsWatchlistStore.setState({
      hydrated: true,
      items: [],
      recentSearches: [],
      activeLens: 'pulse',
      routeLensOverride: null
    });
  });

  it('switches lenses via MarketsLensRail and collapses rail when Spot-only', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;

    const { rerender } = render(<MarketsRoot />);
    expect(screen.getByTestId('markets-lens-rail')).toBeInTheDocument();
    expect(screen.getByTestId('markets-pulse-view')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('markets-lens-perps'));
    expect(screen.getByTestId('mock-perps-root')).toBeInTheDocument();

    // Spot-only geo collapse omits the lens rail cleanly
    mockCatalog.perpsAvailable = false;
    mockCatalog.predictionsAvailable = false;
    rerender(<MarketsRoot />);
    expect(screen.queryByTestId('markets-lens-rail')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-spot-view')).toBeInTheDocument();
  });

  it('activates unified cross-venue search and displays counts', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    render(<MarketsRoot />);

    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    const input = screen.getByTestId('markets-search-input');
    fireEvent.change(input, { target: { value: 'btc' } });

    expect(screen.getByTestId('markets-search-overlay')).toBeInTheDocument();
    expect(screen.getByTestId('search-result-perps-BTC')).toBeInTheDocument();
  });

  it('allows switching away from initialLens via MarketsLensRail', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    render(<MarketsRoot initialLens="perps" />);

    expect(screen.getByTestId('mock-perps-root')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('markets-lens-spot'));
    expect(screen.getByTestId('markets-spot-view')).toBeInTheDocument();
  });

  it('re-applies initialLens on TabLayout revisit while preserving rail selection across detail slide pop', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    const { rerender } = render(
      <TabActiveContext.Provider value={true}>
        <PageActiveContext.Provider value={true}>
          <MarketsRoot initialLens="perps" />
        </PageActiveContext.Provider>
      </TabActiveContext.Provider>
    );

    expect(screen.getByTestId('mock-perps-root')).toBeVisible();
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('perps');
    fireEvent.click(screen.getByTestId('markets-lens-spot'));
    expect(screen.getByTestId('markets-spot-view')).toBeVisible();
    expect(screen.getByTestId('mock-perps-root')).not.toBeVisible();
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('spot');

    // Detail slide covers the tab (pageActive false) then pops back (pageActive true) while tab stays active
    rerender(
      <TabActiveContext.Provider value={true}>
        <PageActiveContext.Provider value={false}>
          <MarketsRoot initialLens="perps" />
        </PageActiveContext.Provider>
      </TabActiveContext.Provider>
    );
    rerender(
      <TabActiveContext.Provider value={true}>
        <PageActiveContext.Provider value={true}>
          <MarketsRoot initialLens="perps" />
        </PageActiveContext.Provider>
      </TabActiveContext.Provider>
    );
    expect(screen.getByTestId('markets-spot-view')).toBeVisible();
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('spot');

    // Switching to another bottom tab and revisiting /perps resets back to initialLens="perps"
    rerender(
      <TabActiveContext.Provider value={false}>
        <PageActiveContext.Provider value={false}>
          <MarketsRoot initialLens="perps" />
        </PageActiveContext.Provider>
      </TabActiveContext.Provider>
    );
    rerender(
      <TabActiveContext.Provider value={true}>
        <PageActiveContext.Provider value={true}>
          <MarketsRoot initialLens="perps" />
        </PageActiveContext.Provider>
      </TabActiveContext.Provider>
    );
    expect(screen.getByTestId('mock-perps-root')).toBeVisible();
    expect(screen.getByTestId('markets-spot-view')).not.toBeVisible();
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('perps');
  });

  it('keeps MarketLensPanes mounted during search and supports desktop /, 1-4 (ignoring modifiers), and 2-step Esc', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    render(
      <FlowPresentationProvider value="command">
        <MarketsRoot />
      </FlowPresentationProvider>
    );

    const pulseView = screen.getByTestId('markets-pulse-view');
    expect(pulseView).toBeInTheDocument();

    // Modified number keys must be ignored so Cmd+2 / Ctrl+3 browser shortcuts still work
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    fireEvent.keyDown(window, { key: '2', altKey: true });
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('pulse');

    // Unmodified '2' switches to Spot
    fireEvent.keyDown(window, { key: '2' });
    expect(screen.getByTestId('markets-spot-view')).toBeInTheDocument();

    // '/' focuses Search while keeping panes mounted (hidden, not unmounted)
    fireEvent.keyDown(window, { key: '/' });
    const searchInput = screen.getByTestId('markets-search-input') as HTMLInputElement;
    expect(searchInput).toHaveFocus();
    expect(screen.getByTestId('markets-spot-view')).toBeInTheDocument();

    // 2-step Escape: first clears query, second closes search
    fireEvent.change(searchInput, { target: { value: 'btc' } });
    expect(screen.getByTestId('markets-search-overlay')).toBeInTheDocument();

    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(searchInput.value).toBe('');
    expect(screen.getByTestId('markets-search-overlay')).toBeInTheDocument();

    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();
  });

  it.each(['perps', 'predictions'] as const)(
    'resets an already active Pulse scroller when re-tapping Markets from /%s',
    initialLens => {
      const { container } = render(<MarketsRoot initialLens={initialLens} routePath={`/${initialLens}`} />);
      expect(screen.getByTestId('markets-lens-rail')).toHaveAttribute('data-active-lens', initialLens);
      fireEvent.click(screen.getByTestId('markets-lens-pulse'));
      expect(screen.getByTestId('markets-lens-rail')).toHaveAttribute('data-active-lens', 'pulse');

      const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
      Object.defineProperty(pulsePane, 'scrollHeight', { value: 1200, configurable: true });
      Object.defineProperty(pulsePane, 'clientHeight', { value: 600, configurable: true });
      pulsePane.scrollTop = 260;

      act(() => window.dispatchEvent(new CustomEvent('markets-tab-reset')));

      expect(screen.getByTestId('markets-lens-rail')).toHaveAttribute('data-active-lens', 'pulse');
      expect(pulsePane.scrollTop).toBe(0);
    }
  );

  it('preserves active lens scrollTop across MarketsRoot search toggle without applying pre-layout hidden class', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    const { container } = render(<MarketsRoot />);
    const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
    const panesContainer = pulsePane.parentElement as HTMLElement;
    Object.defineProperty(pulsePane, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(pulsePane, 'clientHeight', { value: 600, configurable: true });

    let backingScrollTop = 260;
    const hasHiddenAncestor = (node: HTMLElement | null): boolean => {
      let cur: HTMLElement | null = node;
      while (cur) {
        if (cur.style.display === 'none' || cur.classList.contains('hidden')) return true;
        cur = cur.parentElement;
      }
      return false;
    };
    Object.defineProperty(pulsePane, 'scrollTop', {
      configurable: true,
      get: () => (hasHiddenAncestor(pulsePane) ? 0 : backingScrollTop),
      set: (value: number) => {
        if (!hasHiddenAncestor(pulsePane)) {
          backingScrollTop = value;
        }
      }
    });

    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    expect(panesContainer).not.toHaveClass('hidden');
    expect(panesContainer.style.display).toBe('none');

    backingScrollTop = 0;

    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    expect(panesContainer.style.display).toBe('');
    expect(backingScrollTop).toBe(260);
  });

  it('syncs routeLensOverride for PageRouter across lens switches and clears it when tab goes inactive', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;

    const { rerender } = render(
      <TabActiveContext.Provider value={true}>
        <MarketsRoot routePath="/markets" />
      </TabActiveContext.Provider>
    );
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'pulse' });

    fireEvent.click(screen.getByTestId('markets-lens-perps'));
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });

    rerender(
      <TabActiveContext.Provider value={false}>
        <MarketsRoot routePath="/markets" />
      </TabActiveContext.Provider>
    );
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toBeNull();

    rerender(
      <TabActiveContext.Provider value={true}>
        <MarketsRoot initialLens="perps" routePath="/markets/perps" />
      </TabActiveContext.Provider>
    );
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({
      pathname: '/markets/perps',
      lens: 'perps'
    });

    fireEvent.click(screen.getByTestId('markets-lens-spot'));
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({
      pathname: '/markets/perps',
      lens: 'spot'
    });
  });

  it('clears routeLensOverride on MarketsRoot unmount', () => {
    mockCatalog.perpsAvailable = true;
    const { unmount } = render(<MarketsRoot initialLens="perps" routePath="/markets/perps" />);
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({
      pathname: '/markets/perps',
      lens: 'perps'
    });
    unmount();
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toBeNull();
  });

  it('skips unified search calculation while search is closed and preserves PerpsRoot/PredictionsRoot identity across catalog ticks', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    const origSpotRows = mockCatalog.spotRows;
    const origTokenPrices = mockCatalog.tokenPrices;

    try {
      const { rerender } = render(<MarketsRoot />);
      expect(mockSearchCalls).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('markets-lens-perps'));
      expect(mockPerpsRootRenderCount).toBe(1);

      mockCatalog.spotRows = [...origSpotRows];
      mockCatalog.tokenPrices = { ETH: { usd: 3600 } };
      rerender(<MarketsRoot />);
      expect(mockSearchCalls).not.toHaveBeenCalled();
      expect(mockPerpsRootRenderCount).toBe(1);

      fireEvent.click(screen.getByTestId('markets-lens-predictions'));
      expect(mockPredictionsRootRenderCount).toBe(1);

      mockCatalog.spotRows = [...origSpotRows];
      mockCatalog.tokenPrices = { ETH: { usd: 3700 } };
      rerender(<MarketsRoot />);
      expect(mockSearchCalls).not.toHaveBeenCalled();
      expect(mockPredictionsRootRenderCount).toBe(1);

      fireEvent.click(screen.getByTestId('markets-search-toggle'));
      expect(mockSearchCalls).toHaveBeenCalledTimes(1);
    } finally {
      mockCatalog.spotRows = origSpotRows;
      mockCatalog.tokenPrices = origTokenPrices;
    }
  });

  it('syncs routeLensOverride synchronously before PerpsRoot renders and pauses Perps route override during Search', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;
    const renderOverrides: Array<ReturnType<typeof useMarketsWatchlistStore.getState>['routeLensOverride']> = [];
    mockOnPerpsRootRender = () => {
      renderOverrides.push(useMarketsWatchlistStore.getState().routeLensOverride);
    };

    const view1 = render(<MarketsRoot routePath="/markets" />);
    expect(renderOverrides).toEqual([]);

    fireEvent.click(screen.getByTestId('markets-lens-perps'));
    expect(renderOverrides.length).toBeGreaterThanOrEqual(1);
    expect(renderOverrides[0]).toEqual({ pathname: '/markets', lens: 'perps' });

    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'pulse' });

    renderOverrides.length = 0;
    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });
    expect(renderOverrides).not.toHaveLength(0);
    expect(renderOverrides.every(ov => ov?.pathname === '/markets' && ov.lens === 'perps')).toBe(true);
    view1.unmount();

    // Mounting /markets directly with stored activeLens=perps must not render PerpsRoot with a stale null override.
    renderOverrides.length = 0;
    useMarketsWatchlistStore.setState({ activeLens: 'perps', routeLensOverride: null });
    const view2 = render(<MarketsRoot routePath="/markets" />);
    expect(renderOverrides.length).toBeGreaterThanOrEqual(1);
    expect(renderOverrides[0]).toEqual({ pathname: '/markets', lens: 'perps' });

    // Re-tapping active Markets tab resets lens & routeLensOverride synchronously back to pulse.
    act(() => {
      window.dispatchEvent(new CustomEvent('markets-tab-reset'));
    });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'pulse' });
    view2.unmount();

    // Command presentation search via '/' + typing + 2-step Escape also pauses/restores routeLensOverride.
    renderOverrides.length = 0;
    const cmdView = render(
      <FlowPresentationProvider value="command">
        <MarketsRoot routePath="/markets" />
      </FlowPresentationProvider>
    );
    fireEvent.keyDown(window, { key: '3' });
    expect(renderOverrides.at(-1)).toEqual({ pathname: '/markets', lens: 'perps' });
    fireEvent.keyDown(window, { key: '/' });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'pulse' });
    const cmdSearch = screen.getByTestId('markets-search-input') as HTMLInputElement;
    fireEvent.change(cmdSearch, { target: { value: 'btc' } });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'pulse' });
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });
    cmdView.unmount();
  });

  it('preserves the active Command Markets search during composing Escape', () => {
    render(
      <FlowPresentationProvider value="command">
        <MarketsRoot routePath="/markets" />
      </FlowPresentationProvider>
    );
    fireEvent.keyDown(window, { key: '/' });
    const input = screen.getByTestId('markets-search-input');
    fireEvent.change(input, { target: { value: 'btc' } });
    expect(input).toHaveValue('btc');

    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(input).toHaveValue('btc');

    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229 });
    expect(input).toHaveValue('btc');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(screen.getByTestId('markets-search-overlay')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();
  });

  it('re-syncs routeLensOverride after store resetOnLock/resetPrefs and avoids unmounting PerpsRoot on TabLayout revisits', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;

    const { rerender, unmount } = render(
      <TabActiveContext.Provider value={true}>
        <MarketsRoot routePath="/markets" />
      </TabActiveContext.Provider>
    );

    fireEvent.click(screen.getByTestId('markets-lens-perps'));
    expect(mockPerpsRootMountCount).toBe(1);
    expect(mockPerpsRootUnmountCount).toBe(0);
    expect(screen.getByTestId('mock-perps-root')).toBeInTheDocument();
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });

    act(() => {
      useMarketsWatchlistStore.getState().resetOnLock();
    });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });
    expect(screen.getByTestId('mock-perps-root')).toBeInTheDocument();
    expect(mockPerpsRootUnmountCount).toBe(0);

    act(() => {
      useMarketsWatchlistStore.getState().resetPrefs();
    });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });
    expect(mockPerpsRootUnmountCount).toBe(0);

    rerender(
      <TabActiveContext.Provider value={false}>
        <MarketsRoot routePath="/markets" />
      </TabActiveContext.Provider>
    );
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toBeNull();
    expect(mockPerpsRootUnmountCount).toBe(0);

    const seenActiveFrames: Array<{
      active: boolean;
      override: ReturnType<typeof useMarketsWatchlistStore.getState>['routeLensOverride'];
    }> = [];
    mockOnPerpsRootRender = active => {
      seenActiveFrames.push({
        active,
        override: useMarketsWatchlistStore.getState().routeLensOverride
      });
    };
    rerender(
      <TabActiveContext.Provider value={true}>
        <MarketsRoot routePath="/markets" />
      </TabActiveContext.Provider>
    );
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });
    expect(seenActiveFrames.at(-1)?.active).toBe(true);
    expect(seenActiveFrames.filter(f => f.active).every(f => f.override?.lens === 'perps')).toBe(true);
    expect(mockPerpsRootMountCount).toBe(1);
    expect(mockPerpsRootUnmountCount).toBe(0);
    mockOnPerpsRootRender = null;
    unmount();

    // Non-Perps lens on /markets/perps also recovers its routeLensOverride after external resetOnLock.
    const perpsRouteView = render(
      <TabActiveContext.Provider value={true}>
        <MarketsRoot initialLens="perps" routePath="/markets/perps" />
      </TabActiveContext.Provider>
    );
    fireEvent.click(screen.getByTestId('markets-lens-spot'));
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets/perps', lens: 'spot' });
    act(() => {
      useMarketsWatchlistStore.getState().resetOnLock();
    });
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets/perps', lens: 'spot' });
    perpsRouteView.unmount();
  });

  it('does not mount unvisited Perps or Predictions panes when clicking filter pills during Search, mounting once Search closes', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;

    const { unmount } = render(
      <TabActiveContext.Provider value={true}>
        <MarketsRoot routePath="/markets" />
      </TabActiveContext.Provider>
    );

    expect(screen.getByTestId('markets-pulse-view')).toBeInTheDocument();
    expect(mockPerpsRootMountCount).toBe(0);
    expect(mockPredictionsRootRenderCount).toBe(0);

    fireEvent.click(screen.getByTestId('markets-search-toggle'));
    fireEvent.click(screen.getByTestId('markets-lens-predictions'));
    fireEvent.click(screen.getByTestId('markets-lens-perps'));

    expect(mockPredictionsRootRenderCount).toBe(0);
    expect(mockPerpsRootMountCount).toBe(0);
    expect(screen.queryByTestId('mock-predictions-root')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-perps-root')).not.toBeInTheDocument();
    expect(screen.getByTestId('markets-pulse-view')).toBeInTheDocument();

    const seenFrames: Array<{
      active: boolean;
      override: ReturnType<typeof useMarketsWatchlistStore.getState>['routeLensOverride'];
    }> = [];
    mockOnPerpsRootRender = active => {
      seenFrames.push({
        active,
        override: useMarketsWatchlistStore.getState().routeLensOverride
      });
    };

    fireEvent.click(screen.getByTestId('markets-search-toggle'));

    expect(screen.getByTestId('mock-perps-root')).toBeInTheDocument();
    expect(mockPerpsRootMountCount).toBe(1);
    expect(mockPerpsRootUnmountCount).toBe(0);
    expect(useMarketsWatchlistStore.getState().routeLensOverride).toEqual({ pathname: '/markets', lens: 'perps' });
    expect(seenFrames.at(-1)?.active).toBe(true);
    expect(seenFrames.filter(f => f.active).every(f => f.override?.lens === 'perps')).toBe(true);
    mockOnPerpsRootRender = null;
    unmount();
  });

  it('closes Command search overlay when clearing SearchInput and ignores Command shortcuts when inactive or behind a foreground dialog', () => {
    mockCatalog.perpsAvailable = true;
    mockCatalog.predictionsAvailable = true;

    // 1. Clearing SearchInput exits Search without trapping Command users.
    const { rerender, unmount } = render(
      <div role="dialog">
        <TabActiveContext.Provider value={true}>
          <PageActiveContext.Provider value={true}>
            <FlowPresentationProvider value="command">
              <MarketsRoot />
            </FlowPresentationProvider>
          </PageActiveContext.Provider>
        </TabActiveContext.Provider>
      </div>
    );
    const searchInput = screen.getByTestId('markets-search-input') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'btc' } });
    expect(screen.getByTestId('markets-search-overlay')).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();

    // 2. Ancestor role="dialog" (CommandWorkbench) still lets shortcuts work, while sibling foreground dialog/drawer blocks them.
    fireEvent.keyDown(window, { key: '2' });
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('spot');

    const foregroundDrawer = document.createElement('div');
    foregroundDrawer.setAttribute('role', 'dialog');
    document.body.appendChild(foregroundDrawer);
    fireEvent.keyDown(window, { key: '3' });
    fireEvent.keyDown(window, { key: '/' });
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('spot');
    expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();
    foregroundDrawer.remove();

    const alertDialog = document.createElement('div');
    alertDialog.setAttribute('role', 'alertdialog');
    document.body.appendChild(alertDialog);
    fireEvent.keyDown(window, { key: '3' });
    fireEvent.keyDown(window, { key: '/' });
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('spot');
    expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();
    alertDialog.remove();

    // 3. Inactive tab/page ignores Command shortcuts.
    rerender(
      <div role="dialog">
        <TabActiveContext.Provider value={false}>
          <PageActiveContext.Provider value={false}>
            <FlowPresentationProvider value="command">
              <MarketsRoot />
            </FlowPresentationProvider>
          </PageActiveContext.Provider>
        </TabActiveContext.Provider>
      </div>
    );
    fireEvent.keyDown(window, { key: '3' });
    fireEvent.keyDown(window, { key: '/' });
    expect(useMarketsWatchlistStore.getState().activeLens).toBe('spot');
    expect(screen.queryByTestId('markets-search-overlay')).not.toBeInTheDocument();
    unmount();
  });
});
