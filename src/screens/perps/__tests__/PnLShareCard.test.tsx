import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { PnLShareCard } from '../PnLShareCard';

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

  beforeEach(() => {
    filledTexts.length = 0;
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: jest.fn(),
      fillRect: jest.fn(),
      beginPath: jest.fn(),
      roundRect: jest.fn(),
      fill: jest.fn(),
      stroke: jest.fn(),
      createLinearGradient: jest.fn(() => ({ addColorStop: jest.fn() })),
      fillText: jest.fn((text: string) => {
        filledTexts.push(text);
      }),
      set fillStyle(_v: string) {},
      set strokeStyle(_v: string) {},
      set font(_v: string) {},
      set textAlign(_v: string) {},
      set lineWidth(_v: number) {}
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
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
});
