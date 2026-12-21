import React from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { hapticLight } from 'lib/mobile/haptics';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { goBack, navigate } from 'lib/woozie';

import { EARN_PLACEHOLDER } from './earn-mapping';
import EarnPositionDetail from './EarnPositionDetail';

// `EarnPositionDetail` renders a recharts `<AreaChart>` inside `ChartContainer`.
// Under jsdom the real `ResponsiveContainer` measures a zero-size box and
// renders nothing, and the chart's render-prop callbacks (the `<Tooltip>`
// `content` and the `<Area>` `dot`) never fire — so they'd read as uncovered.
// We replace the recharts module boundary with light stand-ins that:
//   - `ResponsiveContainer` / `AreaChart` render their children directly, so
//     the source's `<defs>` / `<YAxis>` / `<Tooltip>` / `<Area>` JSX executes.
//   - `Area` invokes the `dot` render-prop across a range of indices so BOTH
//     branches of `props.index === lastIndex ? <circle/> : null` are exercised.
//   - `Tooltip` invokes the `content` render-prop with three payload shapes so
//     every branch of `if (!active || !payload?.[0]) return null` runs.
// The factory references no out-of-scope bindings (only `require('react')`) so
// swc's jest-hoist is happy (mirrors the sibling `lib/ui/charts.test.tsx`).
// A load that did not fully succeed is driven per test; the default is a clean load.
let mockLoadState: { isLoading: boolean; error?: string } = { isLoading: false };
const mockRefetch = jest.fn();
// Whether pos-normal is a position the latest read did not load.
let mockStale = false;

jest.mock('app/hooks/useVerificationBaseFee', () => ({ __esModule: true, default: () => 0 }));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => 'MIDEN-ID' }));
jest.mock('recharts', () => {
  const R = require('react');
  return {
    __esModule: true,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => children,
    AreaChart: ({ children }: { children: React.ReactNode }) =>
      R.createElement('div', { 'data-testid': 'area-chart' }, children),
    YAxis: () => null,
    Area: ({ dot }: { dot?: (props: any) => React.ReactNode }) => {
      const nodes: React.ReactNode[] = [];
      if (typeof dot === 'function') {
        // Cover both `dot` branches regardless of the chart length: the source
        // returns a <circle> only when `index === lastIndex`, null otherwise.
        for (let index = 0; index < 20; index++) {
          const el = dot({ index, cx: index, cy: index });
          if (el) nodes.push(R.cloneElement(el as React.ReactElement, { key: `dot-${index}` }));
        }
      }
      return R.createElement('g', { 'data-testid': 'area' }, nodes);
    },
    Tooltip: ({ content }: { content?: (props: any) => React.ReactNode }) => {
      if (typeof content !== 'function') return null;
      const variants = [
        // active === false -> early return null (left operand true).
        content({ active: false, payload: [{ payload: { value: 1, label: 'ignored' } }] }),
        // active but payload undefined -> `!payload?.[0]` true -> null.
        content({ active: true, payload: undefined }),
        // active with a real payload -> renders the tooltip body.
        content({ active: true, payload: [{ payload: { value: 1234.5, label: 'MockTooltipLabel' } }] })
      ];
      return R.createElement(
        'div',
        { 'data-testid': 'tooltip' },
        variants.map((v, i) => (v ? R.cloneElement(v as React.ReactElement, { key: `tt-${i}` }) : null))
      );
    },
    Legend: () => null
  };
});

// i18n: assert on keys, not English. The mock echoes the key and appends any
// interpolation values so data-bearing assertions (protocol/asset/network/
// estimate) still hold, e.g. `t('earnAssetOnNetwork', { asset, network })`
// renders "earnAssetOnNetwork FUSD Flatnet".
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${Object.values(opts).join(' ')}` : key)
  })
}));

// Stubs the accent through to a `data-accent` attribute (the SendAmount.test.tsx pattern) so the
// Withdraw CTA's flow colour is assertable without the real Button's cva class computation.
jest.mock('components/Button', () => ({
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary' },
  Button: ({ title, variant: _variant, accent, ...rest }: any) => (
    <button type="button" data-accent={accent} {...rest}>
      {title}
    </button>
  )
}));

// `lib/woozie`'s real barrel reaches for browser history/analytics on import.
// Stub `goBack`/`navigate` so we can assert the back-button and the action
// buttons without the router.
jest.mock('lib/woozie', () => ({
  goBack: jest.fn(),
  navigate: jest.fn()
}));

// Stub the shared earn widgets to prop probes. This keeps the test focused on
// `EarnPositionDetail`'s own JSX/branches and sidesteps `TokenLogo` chrome
// (mirrors how the sibling `EarnDepositAmount.test.tsx` stubs `./components`).
jest.mock('./components', () => {
  const R = require('react');
  return {
    __esModule: true,
    useEarnAssetFaucetId: () => undefined,
    EarnSummaryPanel: ({
      summary,
      titleId,
      showMetrics
    }: {
      summary: { totalRewardsUsd: number };
      titleId: string;
      showMetrics?: boolean;
    }) =>
      R.createElement(
        'div',
        { 'data-testid': 'earn-summary', id: titleId, 'data-showmetrics': String(showMetrics) },
        summary.totalRewardsUsd
      ),
    MetricCard: ({ label, value, valueClassName }: { label: string; value: string; valueClassName?: string }) =>
      R.createElement(
        'div',
        { 'data-testid': 'metric-card', 'data-label': label, 'data-valueclass': valueClassName ?? '' },
        value
      ),
    earnSubjectTitle: ({ protocol }: { protocol: string }) => protocol,
    EarnSubjectSubtitle: ({ subject }: { subject: { asset: string; network: string } }) =>
      `${subject.asset} on ${subject.network}`,
    // The token mark, which names the pair for assistive tech unless it is decorative, as the real one does.
    EarnAssetMark: ({ asset, network, decorative }: { asset: string; network: string; decorative?: boolean }) =>
      R.createElement(
        'div',
        {
          'data-testid': 'earn-asset-mark',
          'data-asset': asset,
          'data-network': network,
          'data-decorative': String(Boolean(decorative))
        },
        decorative ? null : 'earnAssetOnNetwork'
      )
  };
});

// Native haptics wrap the Capacitor plugin - stub the entry point the action
// buttons use so they never reach native code.
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn()
}));

// Feed the component a deterministic dataset through `useEarnPositions` (the
// real hook pulls `useAccount` + SWR + the Epoch positions API). Two positions
// let us cover the `find(...)` hit path, and the flat-value chart covers the
// `(max - min) * 0.18 || 1` fallback branch (the live data never has an
// all-equal series, so this is the only way to reach the `|| 1` arm without
// touching the source). Unknown ids fall through to `placeholderPosition()`.
jest.mock('./useEarnPositions', () => ({
  ...jest.requireActual<typeof import('./useEarnPositions')>('./useEarnPositions'),
  useEarnPositions: () => ({
    summary: {
      totalRewardsUsd: 218.32,
      blendedApyPercent: 5.2,
      totalDepositedUsd: 4218.32,
      estimatedRewardsUsd: 24.5
    },
    positions: [
      {
        id: 'pos-normal',
        vaultId: 'vault-normal',
        owner: '0xowner',
        marketUid: 'DUMMY_LENDING',
        chainId: '11155111',
        underlyingAddress: '0xusdc',
        withdrawable: '1024.5',
        decimals: 6,
        protocol: 'Aave',
        asset: 'USDC',
        network: 'Ethereum',
        amount: '$1,024.50',
        depositedAmount: '$1,000.00',
        rewards: '+$24.50',
        age: '42d',
        activeDuration: '42 days active',
        apy: '5.24%',
        dailyAverage: '+$0.58',
        started: 'Mar 18',
        yearlyEstimate: '+$53.68 / yr',
        withdrawTime: '~30 sec no lockup',
        route: 'Miden -> Aave (Ethereum)',
        stale: mockStale,
        // varying values -> (max - min) * 0.18 is truthy.
        chartData: [
          { label: 'A', value: 10 },
          { label: 'B', value: 20 },
          { label: 'C', value: 30 }
        ]
      },
      {
        id: 'pos-flat',
        vaultId: 'vault-flat',
        owner: '0xowner',
        marketUid: 'DUMMY_LENDING',
        chainId: '11155111',
        underlyingAddress: '0xusdc',
        withdrawable: '2024.5',
        decimals: 6,
        protocol: 'FlatProto',
        asset: 'FUSD',
        network: 'Flatnet',
        amount: '$2,024.50',
        depositedAmount: '$2,000.00',
        rewards: '+$99.00',
        age: '7d',
        activeDuration: '7 days active',
        apy: '9.99%',
        dailyAverage: '+$1.11',
        started: 'Jan 01',
        yearlyEstimate: '+$120.00 / yr',
        withdrawTime: '~10 sec instant',
        route: 'Miden -> Flat (Flatnet)',
        // all-equal values -> max - min === 0 -> padding falls back to `|| 1`.
        chartData: [
          { label: 'A', value: 50 },
          { label: 'B', value: 50 },
          { label: 'C', value: 50 }
        ]
      },
      // A position in one of several Morpho USDC markets on one chain: its vault is its own market's.
      {
        id: 'pos-morpho',
        vaultId: 'morpho-blue-0x3b37-8453-0x8335',
        owner: '0xowner',
        marketUid: 'MORPHO_BLUE_0X3B37:8453:0x8335',
        chainId: '8453',
        underlyingAddress: '0x8335',
        withdrawable: '10',
        decimals: 6,
        protocol: 'Morpho',
        marketName: 'Morpho uniBTC-USDC 77',
        asset: 'USDC',
        network: 'Base',
        amount: '$10.00',
        depositedAmount: '$10.00',
        rewards: '—',
        age: '—',
        activeDuration: '—',
        apy: '6.10%',
        dailyAverage: '—',
        started: '—',
        yearlyEstimate: '+$0.61 / yr',
        withdrawTime: '—',
        route: 'Miden -> Morpho (Base)',
        stale: false,
        chartData: [
          { label: '—', value: 10 },
          { label: '—', value: 10 }
        ]
      },
      // A `depositsUsd` pair for the animated-USD-figure test below: switching `positionId`
      // between them changes the SAME AnimatedNumber's value (no remount), so the count travels.
      {
        id: 'pos-usd-a',
        vaultId: 'vault-usd-a',
        owner: '0xowner',
        marketUid: 'DUMMY_LENDING',
        chainId: '11155111',
        underlyingAddress: '0xusdc',
        withdrawable: '1234.5',
        decimals: 6,
        protocol: 'UsdProto',
        asset: 'USDC',
        network: 'Ethereum',
        amount: '$1,234.50',
        depositsUsd: 1234.5,
        depositedAmount: '$1,234.50',
        rewards: '+$1.00',
        age: '1d',
        activeDuration: '1 day active',
        apy: '5.00%',
        dailyAverage: '+$0.10',
        started: 'Jan 01',
        yearlyEstimate: '+$61.73 / yr',
        withdrawTime: '~10 sec instant',
        route: 'Miden -> Usd (Ethereum)',
        chartData: [
          { label: 'A', value: 10 },
          { label: 'B', value: 20 }
        ]
      },
      {
        id: 'pos-usd-b',
        vaultId: 'vault-usd-b',
        owner: '0xowner',
        marketUid: 'DUMMY_LENDING',
        chainId: '11155111',
        underlyingAddress: '0xusdc',
        withdrawable: '0.001234',
        decimals: 6,
        protocol: 'UsdProto',
        asset: 'USDC',
        network: 'Ethereum',
        amount: '$0.0012',
        depositsUsd: 0.001234,
        depositedAmount: '$0.0012',
        rewards: '+$0.00',
        age: '1d',
        activeDuration: '1 day active',
        apy: '5.00%',
        dailyAverage: '+$0.00',
        started: 'Jan 01',
        yearlyEstimate: '+$0.00 / yr',
        withdrawTime: '~10 sec instant',
        route: 'Miden -> Usd (Ethereum)',
        chartData: [
          { label: 'A', value: 10 },
          { label: 'B', value: 20 }
        ]
      }
    ],
    vaults: [],
    ...mockLoadState,
    refetch: mockRefetch
  })
}));

const mockGoBack = goBack as jest.Mock;
const mockNavigate = navigate as jest.Mock;

const renderDetail = (positionId: string) => render(<EarnPositionDetail positionId={positionId} />);

beforeEach(() => {
  mockGoBack.mockClear();
  mockNavigate.mockClear();
});

describe('EarnPositionDetail', () => {
  it('renders the matched position (find hit path) with header, summary and metrics', () => {
    const { container } = renderDetail('pos-flat');

    // Page shell.
    expect(screen.getByTestId('earn-position-detail-page')).toBeInTheDocument();

    // Header title: the protocol, as on every earn page.
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^FlatProto$/);

    // EarnSummaryPanel is rendered with metrics hidden and the correct titleId.
    const summary = screen.getByTestId('earn-summary');
    expect(summary).toHaveAttribute('id', 'earn-position-summary-title');
    expect(summary).toHaveAttribute('data-showmetrics', 'false');
    expect(summary).toHaveTextContent('218.32');

    // Six MetricCards with the flat position's values.
    const cards = screen.getAllByTestId('metric-card');
    expect(cards).toHaveLength(6);
    const byLabel = (label: string) => cards.find(c => c.getAttribute('data-label') === label)!;
    expect(byLabel('earnMetricDeposited')).toHaveTextContent('$2,000.00');
    expect(byLabel('earnMetricTotalEarned')).toHaveTextContent('+$99.00');
    expect(byLabel('earnMetricTotalEarned')).toHaveAttribute('data-valueclass', 'text-positive-tint-ink');
    // The APY label goes through t() like its neighbours, so it is translated with them.
    expect(byLabel('earnApyLabel')).toHaveTextContent('9.99%');
    expect(byLabel('earnMetricDailyAvg')).toHaveTextContent('+$1.11');
    expect(byLabel('earnMetricTimeActive')).toHaveTextContent('7d');
    expect(byLabel('earnMetricStarted')).toHaveTextContent('Jan 01');

    // PositionHeading: the shared asset mark beside the protocol.
    const mark = screen.getByTestId('earn-asset-mark');
    expect(mark).toHaveAttribute('data-asset', 'FUSD');
    expect(mark).toHaveAttribute('data-network', 'Flatnet');
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(/^FlatProto$/);
    // The details rows name the pair in text too.
    expect(container.textContent).toContain('earnAssetOnNetwork');
    expect(container.textContent).toContain('Flatnet');

    // ProjectedEarnings summary line.
    expect(container.textContent).toContain('earnProjectedEarnings');
    expect(container.textContent).toContain('+$120.00 / yr');

    // PositionDetails rows (labels are t() keys; values are data).
    expect(container.textContent).toContain('protocol');
    expect(container.textContent).toContain('network');
    expect(container.textContent).toContain('route');
    expect(container.textContent).toContain('Miden -> Flat (Flatnet)');
    expect(container.textContent).toContain('~10 sec instant');

    // Action buttons (note: the "withdraw" key also appears as a PositionDetails
    // row label, so target the buttons by role to disambiguate).
    expect(screen.getByRole('button', { name: 'earnDepositMore' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'withdraw' })).toBeInTheDocument();
  });

  // One naming for the position in the header and above its figures: the protocol over its asset on its
  // network, with the mark beside them decorative, never the old "{protocol} • {asset}" join.
  it('names the position as every earn page does, in the header and in the heading over its figures', () => {
    renderDetail('pos-flat');

    expect(within(screen.getByRole('banner')).getByText('FUSD on Flatnet')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^FlatProto$/);

    const heading = screen.getByRole('heading', { level: 2 });
    expect(heading).not.toHaveTextContent('•');
    expect(heading).toHaveTextContent(/^FlatProto$/);
    expect(screen.getAllByText('FUSD on Flatnet')).toHaveLength(2);
    expect(screen.getByTestId('earn-asset-mark')).toHaveAttribute('data-decorative', 'true');
  });

  it('draws the position details as one outline card in the heading face', () => {
    renderDetail('pos-flat');

    const details = screen.getByText('route').closest('.divide-y');
    expect(details).toHaveClass('divide-y', 'divide-hairline');
    expect(details).not.toHaveClass('rounded-2xl', 'bg-fill');
    expect(details?.parentElement).toHaveClass('face-heading');
    expect(details).toContainElement(screen.getByText('Miden -> Flat (Flatnet)'));
  });

  it('gives the Withdraw CTA the earn flow colour', () => {
    renderDetail('pos-flat');

    expect(screen.getByTestId('earn-withdraw-btn')).toHaveAttribute('data-accent', 'earn');
  });

  it('carries only grid-placement layout on the action buttons, no restyled variant colors', () => {
    renderDetail('pos-flat');

    // Was `h-14 ... border-rule-strong bg-white text-base font-bold text-accent-primary
    // hover:bg-white focus:bg-white` (a fixed white fill that never flips in dark mode) /
    // `h-14 ... text-base font-bold` — both now carry only the grid-placement class
    // (`rounded-full` and `font-extrabold` below are the canonical Button's own base
    // classes, not a caller override, so they're expected and not asserted against here).
    const depositMore = screen.getByTestId('earn-deposit-more-btn');
    const withdraw = screen.getByTestId('earn-withdraw-btn');
    expect(depositMore).toHaveClass('max-w-none');
    expect(depositMore.className).not.toMatch(/bg-white|h-14|border-rule-strong|\btext-base\b|\bfont-bold\b/);
    expect(withdraw).toHaveClass('max-w-none');
    expect(withdraw.className).not.toMatch(/h-14|\btext-base\b|\bfont-bold\b/);

    // The spec's 10px gap between the two side-by-side 48px CTAs.
    expect(depositMore.parentElement).toBe(withdraw.parentElement);
    expect(depositMore.parentElement).toHaveClass('gap-2.5');
    expect(depositMore.parentElement).not.toHaveClass('gap-3');
  });

  it('falls back to the placeholder position when the id does not match any position', () => {
    renderDetail('does-not-exist');

    // `?? placeholderPosition()` — every display field renders "—" and both
    // actions are disabled (no vaultId, nothing withdrawable).
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^earnPositionsTitle$/);
    expect(within(screen.getByRole('banner')).queryByText(/ on /)).toBeNull();
    expect(screen.getByTestId('earn-asset-mark')).toHaveAttribute('data-asset', EARN_PLACEHOLDER);

    const cards = screen.getAllByTestId('metric-card');
    const byLabel = (label: string) => cards.find(c => c.getAttribute('data-label') === label)!;
    expect(byLabel('earnMetricDeposited')).toHaveTextContent('—');
    expect(byLabel('earnApyLabel')).toHaveTextContent('—');

    expect(screen.getByRole('button', { name: 'earnDepositMore' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'withdraw' })).toBeDisabled();
  });

  it('names the market of a Morpho position, and deposits more into that same market', () => {
    const { container } = renderDetail('pos-morpho');

    expect(container.textContent).toContain('earnMarketLabel');
    expect(container.textContent).toContain('Morpho uniBTC-USDC 77');
    fireEvent.click(screen.getByRole('button', { name: 'earnDepositMore' }));
    expect(mockNavigate).toHaveBeenLastCalledWith('/earn/vaults/morpho-blue-0x3b37-8453-0x8335/deposit');
  });

  it('draws no market row for a position its protocol identifies', () => {
    const { container } = renderDetail('pos-flat');

    expect(container.textContent).not.toContain('earnMarketLabel');
  });

  it('navigates to the deposit and withdraw routes from the action buttons', () => {
    renderDetail('pos-flat');

    fireEvent.click(screen.getByRole('button', { name: 'earnDepositMore' }));
    expect(mockNavigate).toHaveBeenLastCalledWith('/earn/vaults/vault-flat/deposit');
    // `Button` fires the tap haptic itself (pinned in Button.test.tsx; this suite stubs Button for
    // its accent), so the page adds none: a direct call here would buzz twice.
    expect(hapticLight).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'withdraw' }));
    expect(mockNavigate).toHaveBeenLastCalledWith('/earn/positions/pos-flat/withdraw');
    expect(hapticLight).not.toHaveBeenCalled();
  });

  // No timeframe row: the chart draws one fixed series, so the control changed nothing.
  it('draws the chart with no timeframe row', () => {
    renderDetail('pos-flat');

    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByTestId('area-chart')).toBeInTheDocument();
  });

  it('invokes goBack when the back button is pressed', () => {
    renderDetail('pos-flat');

    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('renders the area chart, its last-point dot and the tooltip content branch', () => {
    const { container } = renderDetail('pos-flat');

    // AreaChart + Area stand-ins mounted (proves the chart JSX executed).
    expect(screen.getByTestId('area-chart')).toBeInTheDocument();
    expect(screen.getByTestId('area')).toBeInTheDocument();

    // The `dot` render-prop returned exactly one <circle> for the last index.
    const circles = container.querySelectorAll('circle');
    expect(circles.length).toBeGreaterThanOrEqual(1);
    // The token, not the literal: the chart's green follows the theme.
    expect(circles[0]).toHaveAttribute('fill', 'var(--status-positive)');

    // The `content` render-prop rendered the active-payload branch: formatted
    // value (toFixed(2)) + label.
    const tooltip = screen.getByTestId('tooltip');
    expect(within(tooltip).getByText('$1234.50')).toBeInTheDocument();
    expect(within(tooltip).getByText('MockTooltipLabel')).toBeInTheDocument();
  });

  it('covers the flat-chart padding fallback and a varying-chart series without error', () => {
    // pos-flat -> all-equal values -> padding `|| 1` branch.
    const flat = renderDetail('pos-flat');
    expect(flat.getByTestId('area-chart')).toBeInTheDocument();
    flat.unmount();

    // pos-normal -> varying values -> padding truthy branch.
    const normal = renderDetail('pos-normal');
    expect(normal.getByTestId('area-chart')).toBeInTheDocument();
    expect(normal.getByRole('heading', { level: 1, name: 'Aave' })).toBeInTheDocument();
  });

  describe('the deposited-USD figure across a count', () => {
    // jsdom has no `matchMedia`; without it AnimatedNumber never travels (see AnimatedNumber.test.tsx).
    function installMatchMedia() {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
      });
    }
    function removeMatchMedia() {
      Reflect.deleteProperty(window, 'matchMedia');
    }

    afterEach(() => removeMatchMedia());

    it('keeps the destination decimal count through every frame (usdFormatterFor, not formatUsd)', async () => {
      installMatchMedia();
      const { rerender } = renderDetail('pos-usd-a');
      const metricValue = () =>
        screen.getAllByTestId('metric-card').find(card => card.getAttribute('data-label') === 'earnMetricDeposited')!;
      expect(metricValue()).toHaveTextContent('$1,234.50');

      // Switching `positionId` (not remounting `EarnPositionDetail`) changes the SAME
      // AnimatedNumber's `value`, so it travels rather than mounting fresh. The destination,
      // 0.001234, needs 4dp; a per-frame formatter (formatUsd) would read each frame's OWN
      // magnitude and show 2dp while the count is still above $1 - only a formatter bound to
      // the destination (usdFormatterFor) keeps 4dp for the whole trip.
      rerender(<EarnPositionDetail positionId="pos-usd-b" />);

      const node = metricValue();
      const frames: string[] = [];
      const observer = new MutationObserver(() => frames.push(node.textContent ?? ''));
      observer.observe(node, { characterData: true, childList: true, subtree: true });
      await act(() => new Promise(resolve => setTimeout(resolve, 700)));
      observer.disconnect();

      const midFrames = frames.filter(text => Number(text.replace(/[$,]/g, '')) > 1);
      expect(midFrames.length).toBeGreaterThan(0);
      midFrames.forEach(text => expect(text).toMatch(/\.\d{4}$/));

      expect(metricValue()).toHaveTextContent('$0.0012');
    });
  });
});

describe('EarnPositionDetail after a failed load', () => {
  afterEach(() => {
    mockLoadState = { isLoading: false };
    mockStale = false;
  });

  it('forwards the selected failure evidence from position detail to the real Notice', () => {
    jest.useFakeTimers();
    try {
      jest.mocked(reportUserVisibleError).mockClear();
      const evidence = {
        kind: 'earn_positions_load',
        earnPositionsLoadStage: 'position_decode',
        earnPositionsLoadOutcome: 'complete_failure'
      };
      mockLoadState = Object.assign({ isLoading: false, error: 'private failure' }, { errorDiagnostics: evidence });
      renderDetail('no-such-position');
      act(() => jest.advanceTimersByTime(1000));
      expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([['earnPositionsLoadError', 'notice', evidence]]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('says a per-owner positions failure too, which is not a request failure', () => {
    mockLoadState = { isLoading: false, error: 'owner unavailable' };
    renderDetail('no-such-position');

    expect(screen.getByRole('alert')).toHaveTextContent('earnPositionsLoadError');
  });

  it('says the load failed, with Retry, instead of drawing a placeholder position', () => {
    mockLoadState = { isLoading: false, error: 'boom' };
    renderDetail('no-such-position');

    expect(screen.getByRole('alert')).toHaveTextContent('earnPositionsLoadError');
    expect(screen.queryByRole('button', { name: 'withdraw' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'earnDepositMore' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the failure said while a retry is out, and names only the route in the header', () => {
    mockLoadState = { isLoading: false, error: 'boom' };
    renderDetail('no-such-position');

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^earnPositionsTitle$/);
  });

  it('draws nothing it has not loaded during a first load with no error', () => {
    mockLoadState = { isLoading: true };
    renderDetail('no-such-position');

    expect(screen.getByRole('status', { name: 'loading' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'withdraw' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'earnDepositMore' })).toBeNull();
    expect(screen.queryByText(EARN_PLACEHOLDER)).toBeNull();
  });

  it('keeps a position it already has, under the notice', () => {
    mockLoadState = { isLoading: false, error: 'boom' };
    renderDetail('pos-normal');

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'withdraw' })).toBeEnabled();
  });

  it('disables Withdraw for a position the latest read did not load, under the notice with Retry', () => {
    mockLoadState = { isLoading: false, error: 'boom' };
    mockStale = true;
    renderDetail('pos-normal');

    expect(screen.getByRole('alert')).toHaveTextContent('earnPositionsLoadError');
    expect(screen.getByRole('button', { name: 'retry' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Aave' })).toBeInTheDocument();
    expect(screen.getByTestId('area-chart')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'earnDepositMore' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'withdraw' })).toBeDisabled();
  });
});

const MISSING_LOAD_STATES: Array<[string, { isLoading: boolean; error?: string }]> = [
  ['a failed load', { isLoading: false, error: 'boom' }],
  ['a load in flight', { isLoading: true }],
  ['a settled load without it', { isLoading: false }]
];

describe('EarnPositionDetail with no position to name', () => {
  afterEach(() => {
    mockLoadState = { isLoading: false };
  });

  it.each(MISSING_LOAD_STATES)('keeps a route heading and no placeholder name after %s', (_state, loadState) => {
    mockLoadState = loadState;
    renderDetail('no-such-position');

    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent(/^earnPositionsTitle$/);
    // No subtitle names a placeholder subject: the header's line reads "<asset> on <network>".
    expect(within(screen.getByRole('banner')).queryByText(/ on /)).toBeNull();
  });
});

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
