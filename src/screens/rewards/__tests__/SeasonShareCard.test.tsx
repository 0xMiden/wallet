import React, { useEffect, useState } from 'react';

import { act, render, screen } from '@testing-library/react';

import type { RewardsPersistedState } from 'lib/rewards/types';

import { SeasonShareDrawer } from '../SeasonShareCard';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values
        ? `${key}(${Object.entries(values)
            .map(([k, v]) => `${k}=${v}`)
            .join(',')})`
        : key
  })
}));

jest.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE' },
  Filesystem: { writeFile: jest.fn() }
}));

jest.mock('@capacitor/share', () => ({
  Share: { share: jest.fn() }
}));

jest.mock('lib/platform', () => ({
  isMobile: () => false
}));

// Simulate Radix/Vaul Portal attaching DrawerContent on a deferred tick after open=true.
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <>{children}</> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => {
    const [portalReady, setPortalReady] = useState(false);
    useEffect(() => {
      const id = setTimeout(() => setPortalReady(true), 0);
      return () => clearTimeout(id);
    }, []);
    if (!portalReady) return null;
    return <div data-testid={testId}>{children}</div>;
  },
  DrawerDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

function createMockCanvasContext(fillRect = jest.fn(), fillText = jest.fn()): CanvasRenderingContext2D {
  return {
    createLinearGradient: () => ({ addColorStop: jest.fn() }),
    fillRect,
    save: jest.fn(),
    restore: jest.fn(),
    beginPath: jest.fn(),
    arc: jest.fn(),
    rect: jest.fn(),
    roundRect: jest.fn(),
    stroke: jest.fn(),
    fill: jest.fn(),
    fillText,
    measureText: () => ({ width: 60 }),
    fillStyle: '',
    strokeStyle: '',
    globalAlpha: 1,
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic'
  } as unknown as CanvasRenderingContext2D;
}

describe('SeasonShareDrawer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('draws the canvas after a deferred Vaul Portal mount when opened', () => {
    const fillRect = jest.fn();
    const fillText = jest.fn();
    const mockCtx = createMockCanvasContext(fillRect, fillText);

    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);

    const stateFixture: RewardsPersistedState = {
      version: 1,
      seasonId: 'season-1',
      totalPoints: 2450,
      receiptPoints: 2100,
      questPoints: 350,
      tierId: 'silver',
      feeTierId: 'silver',
      carryoverTierId: 'silver',
      estimatedFeesSavedUsd: 0,
      highWaterNowMs: Date.UTC(2026, 11, 9, 12, 0, 0),
      streak: {
        currentWeeks: 3,
        longestWeeks: 3,
        lastActiveWeek: '2026-W50',
        shieldsHeld: 2,
        shieldsGrantedTiers: ['bronze', 'silver'],
        activeDaysThisWeek: ['2026-12-08'],
        multiplierBps: 11_000,
        atRisk: false,
        weekEndsInMs: 2 * 86_400_000
      },
      claimedQuestKeys: {},
      shieldGrantedKeys: {},
      notifiedKeys: {},
      seasonEarnPeakUsd: 0,
      dailyUsage: {},
      legacyCreditGranted: false,
      legacyBadgesCredited: [],
      pendingCount: 0,
      updatedAt: Date.UTC(2026, 11, 9, 12, 0, 0)
    };

    render(<SeasonShareDrawer open onOpenChange={jest.fn()} privacyHidden={false} state={stateFixture} />);

    expect(fillRect).not.toHaveBeenCalled();

    act(() => {
      jest.runAllTimers();
    });

    const canvas = screen.getByTestId('rewards-share-canvas') as HTMLCanvasElement;
    expect(canvas.width).toBe(720);
    expect(canvas.height).toBe(420);
    expect(fillRect).toHaveBeenCalled();
    expect(fillText).toHaveBeenCalled();
    expect(screen.queryByTestId('rewards-share-privacy-notice')).toBeNull();
  });

  it('masks card text and renders privacy notice when privacyHidden is enabled', () => {
    const fillText = jest.fn();
    const mockCtx = createMockCanvasContext(jest.fn(), fillText);

    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);

    render(<SeasonShareDrawer open onOpenChange={jest.fn()} privacyHidden state={null} />);

    act(() => {
      jest.runAllTimers();
    });

    expect(screen.getByTestId('rewards-share-privacy-notice')).toBeTruthy();
    const renderedTexts = fillText.mock.calls.map(c => String(c[0]));
    expect(renderedTexts).toContain('••••');
  });
});
