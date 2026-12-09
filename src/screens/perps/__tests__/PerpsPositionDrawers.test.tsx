import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { AssetPosition, PerpsMarket } from 'lib/perps/types';

import { AddRemoveMarginDrawer } from '../AddRemoveMarginDrawer';
import { ClosePositionDrawer } from '../ClosePositionDrawer';
import { EditTpSlDrawer } from '../EditTpSlDrawer';
import { ReversePositionDrawer } from '../ReversePositionDrawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key)
  })
}));
jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn(),
  hapticMedium: jest.fn()
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

const BTC_MARKET: PerpsMarket = {
  assetIndex: 0,
  coin: 'BTC',
  szDecimals: 4,
  maxLeverage: 40,
  onlyIsolated: false,
  markPx: '100000',
  oraclePx: '100000',
  midPx: '100000',
  prevDayPx: '98000',
  change24hPct: 2.04,
  dayNtlVlm: '1000000000',
  openInterest: '500000000',
  fundingRate: '0.0001',
  nextFundingTime: 1_700_003_600_000
};

const POS: AssetPosition['position'] = {
  coin: 'BTC',
  szi: '0.04',
  leverage: { type: 'isolated', value: 10 },
  entryPx: '95000',
  positionValue: '4000',
  unrealizedPnl: '200',
  returnOnEquity: '0.50',
  liquidationPx: '86000',
  marginUsed: '400',
  maxLeverage: 40
};

const commonProps = {
  accountPublicKey: 'mid1acct',
  burnerIndex: 0,
  burnerAddress: '0x1111111111111111111111111111111111111111' as const,
  market: BTC_MARKET,
  position: POS,
  markPrice: '100000',
  slippageBps: 50,
  onSuccess: jest.fn()
};

describe('Perps position management drawers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Element.prototype.scrollIntoView = jest.fn();
  });

  it('ClosePositionDrawer submits reduceOnly=true at selected percentage', async () => {
    const placeOrder = jest.fn().mockResolvedValue({ ok: true, reconciled: false, statuses: [] });
    render(
      <ClosePositionDrawer {...commonProps} open onOpenChange={jest.fn()} exchangeClient={{ placeOrder } as never} />
    );

    fireEvent.click(screen.getByText('50%'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-close-drawer-submit'));
    });

    await waitFor(() => {
      expect(placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [
            expect.objectContaining({
              isBuy: false,
              size: '0.02',
              reduceOnly: true
            })
          ]
        })
      );
    });
  });

  it('AddRemoveMarginDrawer calls updateIsolatedMargin with signed micro-USD amount', async () => {
    const updateIsolatedMargin = jest.fn().mockResolvedValue({});
    render(
      <AddRemoveMarginDrawer
        {...commonProps}
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ updateIsolatedMargin } as never}
      />
    );

    fireEvent.change(screen.getByTestId('perps-margin-amount-input'), { target: { value: '25.5' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-margin-drawer-submit'));
    });

    await waitFor(() => {
      expect(updateIsolatedMargin).toHaveBeenCalledWith('mid1acct', 0, commonProps.burnerAddress, 0, true, 25_500_000);
    });
  });

  it('ReversePositionDrawer disables submission in closeOnly mode and submits 2x reverse order when allowed', async () => {
    const placeOrder = jest.fn().mockResolvedValue({ ok: true, reconciled: false, statuses: [] });
    const { rerender } = render(
      <ReversePositionDrawer
        {...commonProps}
        open
        closeOnly
        feedStale={false}
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );

    expect(screen.getByTestId('perps-reverse-drawer-submit')).toBeDisabled();

    rerender(
      <ReversePositionDrawer
        {...commonProps}
        open
        closeOnly={false}
        feedStale={false}
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-reverse-drawer-submit'));
    });

    await waitFor(() => {
      expect(placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [
            expect.objectContaining({
              isBuy: false,
              size: '0.08',
              reduceOnly: false
            })
          ]
        })
      );
    });
  });

  it('EditTpSlDrawer validates SL vs Liquidation warning and submits grouping=positionTpsl triggers', async () => {
    const placeOrder = jest.fn().mockResolvedValue({ ok: true, reconciled: false, statuses: [] });
    render(<EditTpSlDrawer {...commonProps} open onOpenChange={jest.fn()} exchangeClient={{ placeOrder } as never} />);

    fireEvent.change(screen.getByTestId('perps-edit-tp-input'), { target: { value: '110000' } });
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '80000' } });
    expect(screen.getByText('perpsErrorSlPastLiquidation')).toBeInTheDocument();
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).toBeDisabled();

    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '90000' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-tpsl-drawer-submit'));
    });

    await waitFor(() => {
      expect(placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          grouping: 'positionTpsl',
          orders: expect.arrayContaining([expect.objectContaining({ reduceOnly: true, isBuy: false })])
        })
      );
    });
  });

  it('EditTpSlDrawer validates profit-locking and underwater TP/SL triggers against live markPrice with entryPx fallback', async () => {
    const placeOrder = jest.fn().mockResolvedValue({ ok: true, reconciled: false, statuses: [] });
    const { rerender } = render(
      <EditTpSlDrawer {...commonProps} open onOpenChange={jest.fn()} exchangeClient={{ placeOrder } as never} />
    );

    // Profit-locking SL between entryPx (95000) and markPrice (100000) is valid.
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '97000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).not.toBeDisabled();

    // SL above markPrice (101000) is invalid.
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '101000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).toBeDisabled();

    // Rerendering underwater markPrice (88000) without touching inputs must recompute validation via useMemo deps:
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '92000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).not.toBeDisabled();
    rerender(
      <EditTpSlDrawer
        {...commonProps}
        markPrice="88000"
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).toBeDisabled();

    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('perps-edit-tp-input'), { target: { value: '93000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).not.toBeDisabled();

    // Non-positive/non-finite markPrice falls back to entryPx (95000): SL 97000 is disabled, 92000 enabled.
    rerender(
      <EditTpSlDrawer
        {...commonProps}
        markPrice="0"
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );
    fireEvent.change(screen.getByTestId('perps-edit-tp-input'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '97000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '92000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).not.toBeDisabled();

    // Restore live markPrice=100000 and submit profit-locking SL 97000.
    rerender(
      <EditTpSlDrawer {...commonProps} open onOpenChange={jest.fn()} exchangeClient={{ placeOrder } as never} />
    );
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '97000' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-tpsl-drawer-submit'));
    });

    await waitFor(() => {
      expect(placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          grouping: 'positionTpsl',
          orders: [
            expect.objectContaining({
              reduceOnly: true,
              isBuy: false,
              orderType: { trigger: { isMarket: true, triggerPx: '97000', tpsl: 'sl' } }
            })
          ]
        })
      );
    });
  });

  it('EditTpSlDrawer refreshes snapshot via onSuccess and keeps drawer open on partialErrors', async () => {
    const onSuccess = jest.fn().mockResolvedValue(undefined);
    const onOpenChange = jest.fn();
    const placeOrder = jest.fn().mockResolvedValue({
      ok: true,
      reconciled: false,
      statuses: [{ resting: { oid: 91 } }, { error: 'Invalid SL trigger' }],
      partialErrors: [{ index: 1, error: 'Invalid SL trigger' }]
    });

    render(
      <EditTpSlDrawer
        {...commonProps}
        onSuccess={onSuccess}
        open
        onOpenChange={onOpenChange}
        exchangeClient={{ placeOrder } as never}
      />
    );

    fireEvent.change(screen.getByTestId('perps-edit-tp-input'), { target: { value: '110000' } });
    fireEvent.change(screen.getByTestId('perps-edit-sl-input'), { target: { value: '90000' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-tpsl-drawer-submit'));
    });

    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('alert')).toHaveTextContent('perpsPositionActionFailed');
    });
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('uses exact decimal BigNumber sizing before ROUND_DOWN and handles non-finite position.szi safely across drawers (C-66 / F-71)', async () => {
    const placeOrder = jest.fn().mockResolvedValue({ ok: true, reconciled: false, statuses: [] });
    const decimalMarket: PerpsMarket = { ...BTC_MARKET, szDecimals: 1 };
    const decimalPos: AssetPosition['position'] = { ...POS, szi: '1.2' };

    // 1. 1.2 * 0.75 is 0.9 exactly (binary float 0.8999999999999999 would floor to 0.8 with szDecimals=1).
    const { rerender } = render(
      <ClosePositionDrawer
        {...commonProps}
        market={decimalMarket}
        position={decimalPos}
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );
    fireEvent.click(screen.getByText('75%'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('perps-close-drawer-submit'));
    });
    await waitFor(() => {
      expect(placeOrder).toHaveBeenCalledWith(
        expect.objectContaining({
          orders: [expect.objectContaining({ size: '0.9' })]
        })
      );
    });

    // 2. Non-finite position.szi renders disabled cleanly without throwing RangeError in any drawer.
    const badPos: AssetPosition['position'] = { ...POS, szi: 'NaN' };
    rerender(
      <ClosePositionDrawer
        {...commonProps}
        market={decimalMarket}
        position={badPos}
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );
    expect(screen.getByTestId('perps-close-drawer-submit')).toBeDisabled();

    rerender(
      <ReversePositionDrawer
        {...commonProps}
        market={decimalMarket}
        position={badPos}
        closeOnly={false}
        feedStale={false}
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );
    expect(screen.getByTestId('perps-reverse-drawer-submit')).toBeDisabled();

    rerender(
      <EditTpSlDrawer
        {...commonProps}
        market={decimalMarket}
        position={badPos}
        open
        onOpenChange={jest.fn()}
        exchangeClient={{ placeOrder } as never}
      />
    );
    fireEvent.change(screen.getByTestId('perps-edit-tp-input'), { target: { value: '90000' } });
    expect(screen.getByTestId('perps-tpsl-drawer-submit')).toBeDisabled();
    fireEvent.click(screen.getByTestId('perps-tpsl-drawer-submit'));
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });
});
