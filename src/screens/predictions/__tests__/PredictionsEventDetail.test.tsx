import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsEventDetail } from '../PredictionsEventDetail';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { resolvedLanguage: 'en' } })
}));
jest.mock('lib/woozie', () => ({ navigate: jest.fn(), goBack: jest.fn() }));
jest.mock('app/hooks/useBackWithFallback', () => ({ useBackWithFallback: () => jest.fn() }));
jest.mock('components/flow/FlowPresentation', () => ({
  useFlowPresentation: () => 'mobile',
  useRegisterCommandFlowBack: jest.fn(),
  useRegisterCommandFlowTitle: jest.fn(),
  useCommandWorkbenchSlots: (footer: React.ReactNode) => footer
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
jest.mock(
  'lightweight-charts',
  () => ({
    CandlestickSeries: 'CandlestickSeries',
    createChart: jest.fn(() => ({
      addSeries: jest.fn(() => ({
        setData: jest.fn(),
        applyOptions: jest.fn(),
        createPriceLine: jest.fn(),
        removePriceLine: jest.fn()
      })),
      applyOptions: jest.fn(),
      timeScale: () => ({ fitContent: jest.fn() }),
      remove: jest.fn()
    }))
  }),
  { virtual: true }
);
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const mockVenueClient = {
  fetchOutcomeCandles: jest.fn().mockResolvedValue([]),
  fetchMergedOrderBook: jest.fn().mockResolvedValue({
    outcomeId: 103,
    yesCoin: '#1030',
    time: 1,
    yesBids: [{ px: '0.45', sz: '20', n: 1 }],
    yesAsks: [{ px: '0.47', sz: '25', n: 1 }],
    noBids: [{ px: '0.53', sz: '25', n: 1 }],
    noAsks: [{ px: '0.55', sz: '20', n: 1 }]
  }),
  getWsConnection: () => ({
    subscribeOutcomeCandles: () => () => {},
    subscribeOutcomeBook: () => () => {},
    reset: jest.fn()
  })
};

let mockCloseOnly = false;
jest.mock('../usePredictionsRuntime', () => ({
  usePredictionsRuntime: () => ({
    closeOnly: mockCloseOnly,
    predictionsConfig: { termsVersion: '1' },
    venueClient: mockVenueClient
  })
}));

describe('PredictionsEventDetail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCloseOnly = false;
    act(() => {
      usePredictionsStore.setState({
        acceptedTermsVersion: '1',
        markets: [
          {
            venue: 'hyperliquid-hip4',
            outcomeId: 103,
            title: 'BTC Scalar Event',
            shortLabel: 'Scalar',
            description: 'Resolves linearly between 80k and 120k.',
            category: 'macro',
            sideSpecs: [
              {
                side: 0,
                label: 'Yes',
                shortLabel: 'Yes',
                encoding: 1030,
                coin: '#1030',
                balanceCoin: '+1030',
                assetId: 100_001_030
              },
              {
                side: 1,
                label: 'No',
                shortLabel: 'No',
                encoding: 1031,
                coin: '#1031',
                balanceCoin: '+1031',
                assetId: 100_001_031
              }
            ],
            scalarBounds: { isScalar: true, low: 80000, high: 120000, unit: 'USD' },
            yesPx: '0.46',
            noPx: '0.54',
            prevYesPx: '0.40',
            change24hPct: 6,
            dayNtlVlm: '500000',
            midPx: '0.46',
            markPx: '0.46',
            settled: false
          }
        ],
        questionGroups: [],
        orderBooks: {},
        candles: {},
        watchlist: [],
        burnerSnapshots: {}
      });
    });
  });

  it('displays scalar implied value, chart empty message for <2 candles, order book, and Buy Yes CTA', async () => {
    render(<PredictionsEventDetail eventId={103} />);
    await screen.findByText('45¢');
    expect(screen.getByTestId('predictions-detail-probability')).toHaveTextContent('$98,400');
    expect(screen.getByTestId('predictions-scalar-implied-card')).toHaveTextContent('$80,000');
    expect(screen.getByTestId('predictions-scalar-implied-card')).toHaveTextContent('$120,000');
    const chart = await screen.findByTestId('predictions-candlestick-chart');
    expect(chart).toHaveTextContent('predictionsChartInsufficientHistory');

    const buyYes = screen.getByTestId('predictions-detail-buy-yes');
    fireEvent.click(buyYes);
    expect(navigate).toHaveBeenCalledWith('/predictions/trade/103?side=0&action=buy');
  });
});
