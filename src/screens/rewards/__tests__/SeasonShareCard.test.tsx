import React, { useEffect, useState } from 'react';

import { Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { SEASON_1_START_MS, SEASON_DURATION_MS } from 'lib/rewards/seasons';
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

let mockMobilePlatform = false;
jest.mock('lib/platform', () => ({
  isMobile: () => mockMobilePlatform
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
    jest.setSystemTime(SEASON_1_START_MS);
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
      legacyBadgesCredited: [],
      pendingCount: 0,
      updatedAt: Date.UTC(2026, 11, 9, 12, 0, 0)
    };

    render(<SeasonShareDrawer open onOpenChange={jest.fn()} privacyHidden={false} state={stateFixture} />);

    expect(fillRect).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(0);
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
      jest.advanceTimersByTime(0);
    });

    expect(screen.getByTestId('rewards-share-privacy-notice')).toBeTruthy();
    const renderedTexts = fillText.mock.calls.map(c => String(c[0]));
    expect(renderedTexts).toContain('••••');
  });

  it('masks populated share exports without exposing wallet, USD, or fee data', async () => {
    const fillText = jest.fn();
    const mockCtx = createMockCanvasContext(jest.fn(), fillText);
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);

    const privateAddress = '0xabcdef0123456789abcdef0123456789abcdef01';
    const privateUsd = '9876.54';
    const privateFee = '4321.09';
    const seasonEnd = SEASON_1_START_MS + SEASON_DURATION_MS;
    jest.setSystemTime(seasonEnd - 3_600_000);
    const populatedState = {
      version: 1,
      seasonId: 'season-1',
      totalPoints: 123456,
      receiptPoints: 123456,
      questPoints: 0,
      tierId: 'obsidian',
      feeTierId: 'obsidian',
      carryoverTierId: null,
      estimatedFeesSavedUsd: Number(privateFee),
      highWaterNowMs: seasonEnd - 3_600_000,
      streak: {
        currentWeeks: 7,
        longestWeeks: 7,
        lastActiveWeek: '2026-W50',
        shieldsHeld: 2,
        shieldsGrantedTiers: ['bronze', 'silver'],
        activeDaysThisWeek: ['2026-12-08'],
        multiplierBps: 17_000,
        atRisk: false,
        weekEndsInMs: 2 * 86_400_000
      },
      claimedQuestKeys: {},
      shieldGrantedKeys: {},
      notifiedKeys: {},
      seasonEarnPeakUsd: Number(privateUsd),
      legacyBadgesCredited: [],
      pendingCount: 0,
      updatedAt: Date.UTC(2026, 11, 9, 12, 0, 0),
      accountId: privateAddress
    } as unknown as RewardsPersistedState;
    const writeText = jest.fn<Promise<void>, [string]>(async () => {});
    const previousClipboard = navigator.clipboard;
    Object.assign(navigator, { clipboard: { writeText } });

    try {
      const { rerender } = render(
        <SeasonShareDrawer open onOpenChange={jest.fn()} state={populatedState} privacyHidden={false} />
      );
      act(() => {
        jest.advanceTimersByTime(0);
      });

      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      const visibleSummary = writeText.mock.calls[0]?.[0] ?? '';
      const visibleCanvasText = fillText.mock.calls.map(([text]) => String(text)).join(' ');
      expect(visibleSummary).toContain('season=1');
      expect(visibleSummary).toContain('points=123,456');
      expect(visibleSummary).toContain('weeks=7');
      expect(visibleCanvasText).toContain('123,456');
      expect(visibleCanvasText).toContain('rewardsWeeksShort(count=7)');
      expect(visibleCanvasText).toContain('1.70x');
      for (const sensitiveValue of [privateAddress, privateUsd, privateFee]) {
        expect(visibleSummary).not.toContain(sensitiveValue);
        expect(visibleCanvasText).not.toContain(sensitiveValue);
      }

      writeText.mockClear();
      fillText.mockClear();
      act(() => {
        jest.advanceTimersByTime(2 * 3_600_000);
      });

      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
      });
      expect(writeText).toHaveBeenCalledWith('rewardsShareSummaryText(season=2,tier=Starter,points=0,weeks=0)');
      const rolloverCanvasText = fillText.mock.calls.map(([text]) => String(text));
      expect(rolloverCanvasText).toContain('rewardsShareSeasonSubtitle(number=2,days=89)');
      expect(rolloverCanvasText).toContain('Starter');
      expect(rolloverCanvasText).toContain('0');
      expect(rolloverCanvasText).toContain('rewardsWeeksShort(count=0)');
      expect(rolloverCanvasText).not.toContain('123,456');
      expect(rolloverCanvasText).not.toContain('1.70x');

      writeText.mockClear();
      fillText.mockClear();
      rerender(<SeasonShareDrawer open onOpenChange={jest.fn()} state={populatedState} privacyHidden />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      const maskedSummary = writeText.mock.calls[0]?.[0] ?? '';
      const maskedCanvasText = fillText.mock.calls.map(([text]) => String(text)).join(' ');
      expect(maskedSummary).toContain('season=2');
      expect(maskedSummary).toContain('mask=••••');
      expect(maskedSummary).not.toContain('123,456');
      expect(maskedSummary).not.toContain('weeks=7');
      expect(maskedCanvasText).toContain('••••');
      expect(maskedCanvasText).not.toContain('123,456');
      expect(maskedCanvasText).not.toContain('rewardsWeeksShort');
      expect(maskedCanvasText).not.toMatch(/\d+\.\d{2}x/);
      for (const sensitiveValue of [privateAddress, privateUsd, privateFee]) {
        expect(maskedSummary).not.toContain(sensitiveValue);
        expect(maskedCanvasText).not.toContain(sensitiveValue);
      }

      fillText.mockClear();
      const clickSpy = jest.fn();
      const anchorClick = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement
      ) {
        clickSpy(this.download);
      });
      const toDataUrlSpy = jest
        .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
        .mockReturnValue('data:image/png;base64,QUJD');
      try {
        await act(async () => {
          fireEvent.click(screen.getByTestId('rewards-share-download-btn'));
        });
      } finally {
        anchorClick.mockRestore();
        toDataUrlSpy.mockRestore();
      }
      expect(clickSpy).toHaveBeenCalledWith('bread-season-2-rewards.png');
      const downloadCanvasText = fillText.mock.calls.map(([text]) => String(text)).join(' ');
      expect(downloadCanvasText).toContain('rewardsShareSeasonSubtitle(number=2,days=89)');
      expect(downloadCanvasText).toContain('••••');
      expect(downloadCanvasText).not.toContain('123,456');
      expect(downloadCanvasText).not.toContain('rewardsWeeksShort');
      for (const sensitiveValue of [privateAddress, privateUsd, privateFee]) {
        expect(downloadCanvasText).not.toContain(sensitiveValue);
      }
    } finally {
      Object.assign(navigator, { clipboard: previousClipboard });
    }
  });

  it('copies and downloads the current season when the clock changes before the drawer refreshes', async () => {
    const fillText = jest.fn();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(createMockCanvasContext(jest.fn(), fillText));
    jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,QUJD');
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const previousClipboard = navigator.clipboard;
    const writeText = jest.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const seasonEnd = SEASON_1_START_MS + SEASON_DURATION_MS;
    jest.setSystemTime(seasonEnd - 1);

    try {
      render(<SeasonShareDrawer open onOpenChange={jest.fn()} state={null} privacyHidden={false} />);
      act(() => {
        jest.advanceTimersByTime(0);
      });
      jest.setSystemTime(seasonEnd);
      fillText.mockClear();

      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
        fireEvent.click(screen.getByTestId('rewards-share-download-btn'));
      });

      expect(writeText).toHaveBeenCalledWith('rewardsShareSummaryText(season=2,tier=Starter,points=0,weeks=0)');
      expect(click.mock.contexts[0]).toHaveProperty('download', 'bread-season-2-rewards.png');
      expect(fillText.mock.calls.map(([value]) => value)).toContain('rewardsShareSeasonSubtitle(number=2,days=90)');
    } finally {
      Object.assign(navigator, { clipboard: previousClipboard });
    }
  });

  it('copies text summary and downloads PNG on web with graceful error handling', async () => {
    const mockCtx = createMockCanvasContext();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx);
    const toDataUrlSpy = jest
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/png;base64,AAAA');
    const writeText = jest.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(<SeasonShareDrawer open onOpenChange={jest.fn()} privacyHidden={false} state={null} />);
    act(() => {
      jest.advanceTimersByTime(0);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareCopySummaryDone');

    await act(async () => {
      fireEvent.click(screen.getByTestId('rewards-share-download-btn'));
    });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareDownloaded');

    toDataUrlSpy.mockImplementationOnce(() => {
      throw new Error('canvas tainted');
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('rewards-share-download-btn'));
    });
    expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareActionFailed');

    clickSpy.mockRestore();
    toDataUrlSpy.mockRestore();
  });

  it('replaces the unmasked canvas element immediately when privacyHidden becomes true', () => {
    const fillText = jest.fn();
    const ctx = createMockCanvasContext(jest.fn(), fillText);
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const populatedState = {
      seasonId: 'season-1',
      totalPoints: 4250,
      tierId: 'gold',
      feeTierId: 'gold',
      carryoverTierId: null,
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
      legacyBadgesCredited: [],
      pendingCount: 0,
      updatedAt: Date.UTC(2026, 11, 9, 12, 0, 0)
    } as any;

    const { rerender } = render(
      <SeasonShareDrawer open onOpenChange={jest.fn()} state={populatedState} privacyHidden={false} />
    );
    act(() => {
      jest.advanceTimersByTime(0);
    });
    const canvasBefore = screen.getByTestId('rewards-share-canvas');
    expect(fillText).toHaveBeenCalledWith(
      expect.stringContaining('4,250'),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number)
    );

    rerender(<SeasonShareDrawer open onOpenChange={jest.fn()} state={populatedState} privacyHidden={true} />);
    const canvasAfter = screen.getByTestId('rewards-share-canvas');
    expect(canvasAfter).not.toBe(canvasBefore);
  });

  it('handles missing roundRect, fonts.ready redraw, clipboard write failure, and mobile empty-base64 failure', async () => {
    const rect = jest.fn();
    const fallbackCtx = {
      ...createMockCanvasContext(jest.fn(), jest.fn()),
      roundRect: undefined,
      rect
    } as unknown as CanvasRenderingContext2D;
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fallbackCtx);
    const toDataUrlSpy = jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,');
    (Filesystem.writeFile as jest.Mock).mockClear();
    (Share.share as jest.Mock).mockClear();

    let resolveFonts!: () => void;
    const fontsReady = new Promise<void>(resolve => {
      resolveFonts = resolve;
    });
    const prevFonts = (document as any).fonts;
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: fontsReady }
    });
    const prevClipboard = navigator.clipboard;
    Object.assign(navigator, {
      clipboard: { writeText: jest.fn(async () => Promise.reject(new Error('denied'))) }
    });

    mockMobilePlatform = true;
    try {
      const { rerender } = render(
        <SeasonShareDrawer open onOpenChange={jest.fn()} privacyHidden={false} state={null} />
      );
      act(() => {
        jest.advanceTimersByTime(0);
      });
      const initialRectCalls = rect.mock.calls.length;
      expect(initialRectCalls).toBeGreaterThan(0);

      await act(async () => {
        resolveFonts();
        await fontsReady;
      });
      expect(rect.mock.calls.length).toBeGreaterThan(initialRectCalls);

      // Isolate empty-base64 mobile download failure before clipboard failure sets error status
      expect(screen.queryByTestId('rewards-share-status')).not.toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-download-btn'));
      });
      expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareActionFailed');
      expect(Filesystem.writeFile).not.toHaveBeenCalled();
      expect(Share.share).not.toHaveBeenCalled();

      // Reopen drawer so status clears before asserting clipboard failure independently
      rerender(<SeasonShareDrawer open={false} onOpenChange={jest.fn()} privacyHidden={false} state={null} />);
      rerender(<SeasonShareDrawer open onOpenChange={jest.fn()} privacyHidden={false} state={null} />);
      act(() => {
        jest.advanceTimersByTime(0);
      });
      expect(screen.queryByTestId('rewards-share-status')).not.toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByTestId('rewards-share-copy-btn'));
      });
      expect(screen.getByTestId('rewards-share-status')).toHaveTextContent('rewardsShareActionFailed');
    } finally {
      mockMobilePlatform = false;
      toDataUrlSpy.mockRestore();
      Object.assign(navigator, { clipboard: prevClipboard });
      Object.defineProperty(document, 'fonts', { configurable: true, value: prevFonts });
    }
  });
});
