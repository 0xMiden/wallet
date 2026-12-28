import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { isMobile } from 'lib/platform';

import { PnLShareCard } from '../PnLShareCard';

const mockWriteFile = jest.fn();
const mockShare = jest.fn();

jest.mock('@capacitor/filesystem', () => ({
  Filesystem: { writeFile: (...args: unknown[]) => mockWriteFile(...args) },
  Directory: { Cache: 'CACHE' }
}));

jest.mock('@capacitor/share', () => ({
  Share: { share: (...args: unknown[]) => mockShare(...args) }
}));

jest.mock('lib/platform', () => {
  const actual = jest.requireActual('lib/platform');
  return {
    ...actual,
    isMobile: jest.fn(() => false)
  };
});

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open?: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

describe('PnLShareCard', () => {
  const filledTexts: string[] = [];
  const gradientStops: Array<[number, string]> = [];
  const usedFillStyles: unknown[] = [];
  const usedStrokeStyles: string[] = [];

  beforeEach(() => {
    jest.mocked(isMobile).mockReset().mockReturnValue(false);
    mockWriteFile.mockReset().mockResolvedValue({ uri: 'file:///cache/btc-perps-pnl.png' });
    mockShare.mockReset().mockResolvedValue({});
    filledTexts.length = 0;
    gradientStops.length = 0;
    usedFillStyles.length = 0;
    usedStrokeStyles.length = 0;
    jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,ZmFrZXBuZw==');
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: jest.fn(),
      fillRect: jest.fn(),
      beginPath: jest.fn(),
      roundRect: jest.fn(),
      fill: jest.fn(),
      stroke: jest.fn(),
      createLinearGradient: jest.fn(() => ({
        addColorStop: (offset: number, color: string) => {
          gradientStops.push([offset, color]);
        }
      })),
      fillText: jest.fn((text: string) => {
        filledTexts.push(text);
      }),
      set fillStyle(v: unknown) {
        usedFillStyles.push(v);
      },
      set strokeStyle(v: string) {
        usedStrokeStyles.push(v);
      },
      set font(_v: string) {},
      set textAlign(_v: string) {},
      set lineWidth(_v: number) {}
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
    for (const token of [
      '--perps-share-bg-start',
      '--perps-share-bg-end',
      '--perps-share-border',
      '--perps-share-accent',
      '--perps-share-text',
      '--perps-share-subtext',
      '--perps-share-muted',
      '--perps-share-positive',
      '--perps-share-negative'
    ]) {
      document.documentElement.style.removeProperty(token);
    }
    jest.restoreAllMocks();
  });

  it('draws via Canvas2D only and redacts dollar PnL by default until toggled on', () => {
    render(
      <PnLShareCard
        open
        onOpenChange={jest.fn()}
        coin="BTC"
        isLong
        leverage={10}
        entryPx="95000"
        markPx="99750"
        roePct={50}
        unrealizedPnlUsd="250.00"
      />
    );

    expect(screen.getByTestId('perps-pnl-canvas')).toBeInTheDocument();
    expect(document.querySelectorAll('img').length).toBe(0);
    expect(filledTexts.some(txt => txt.includes('+50.0%'))).toBe(true);
    expect(filledTexts.some(txt => txt.includes('$250'))).toBe(false);

    filledTexts.length = 0;
    fireEvent.click(screen.getByTestId('perps-pnl-show-dollar-toggle'));
    expect(filledTexts.some(txt => txt.includes('+$250.00'))).toBe(true);
  });

  it('uses Capacitor Filesystem and Share on mobile download/copy fallback, preserves desktop download, and resolves CSS tokens', async () => {
    jest.mocked(isMobile).mockReturnValue(true);
    document.documentElement.style.setProperty('--perps-share-bg-start', '#123456');
    document.documentElement.style.setProperty('--perps-share-bg-end', '#234567');
    document.documentElement.style.setProperty('--perps-share-border', '#345678');
    document.documentElement.style.setProperty('--perps-share-accent', '#456789');
    document.documentElement.style.setProperty('--perps-share-text', '#56789a');
    document.documentElement.style.setProperty('--perps-share-subtext', '#6789ab');
    document.documentElement.style.setProperty('--perps-share-muted', '#789abc');
    document.documentElement.style.setProperty('--perps-share-positive', '#00ff88');
    document.documentElement.style.setProperty('--perps-share-negative', '#ff0044');

    const { rerender } = render(
      <PnLShareCard
        open
        onOpenChange={jest.fn()}
        coin="BTC"
        isLong
        leverage={10}
        entryPx="95000"
        markPx="99750"
        roePct={50}
        unrealizedPnlUsd="250.00"
      />
    );
    fireEvent.click(screen.getByTestId('perps-pnl-show-dollar-toggle'));

    expect(gradientStops).toContainEqual([0, '#123456']);
    expect(gradientStops).toContainEqual([1, '#234567']);
    expect(usedStrokeStyles).toContain('#345678');
    expect(usedFillStyles).toEqual(expect.arrayContaining(['#456789', '#56789a', '#6789ab', '#789abc', '#00ff88']));

    usedFillStyles.length = 0;
    rerender(
      <PnLShareCard
        open
        onOpenChange={jest.fn()}
        coin="BTC"
        isLong
        leverage={10}
        entryPx="95000"
        markPx="85000"
        roePct={-12}
        unrealizedPnlUsd="-120.00"
      />
    );
    expect(usedFillStyles).toContain('#ff0044');

    const anchorClickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click');
    fireEvent.click(screen.getByTestId('perps-pnl-download'));

    await waitFor(() => {
      expect(mockWriteFile).toHaveBeenCalledWith({
        path: 'btc-perps-pnl.png',
        data: 'ZmFrZXBuZw==',
        directory: 'CACHE'
      });
      expect(mockShare).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'btc-perps-pnl.png',
          files: ['file:///cache/btc-perps-pnl.png']
        })
      );
    });
    expect(anchorClickSpy).not.toHaveBeenCalled();

    // Copy fallback when ClipboardItem is unavailable also invokes mobile Filesystem + Share path.
    const origClipboardItem = (globalThis as Record<string, unknown>).ClipboardItem;
    delete (globalThis as Record<string, unknown>).ClipboardItem;
    try {
      fireEvent.click(screen.getByTestId('perps-pnl-copy'));
      await waitFor(() => {
        expect(mockShare).toHaveBeenCalledTimes(2);
      });
    } finally {
      if (origClipboardItem !== undefined) {
        (globalThis as Record<string, unknown>).ClipboardItem = origClipboardItem;
      }
    }

    // Desktop retains <a download> click without Capacitor Filesystem/Share.
    jest.mocked(isMobile).mockReturnValue(false);
    fireEvent.click(screen.getByTestId('perps-pnl-download'));
    await waitFor(() => {
      expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    });
    expect(mockWriteFile).toHaveBeenCalledTimes(2);
  });
});
