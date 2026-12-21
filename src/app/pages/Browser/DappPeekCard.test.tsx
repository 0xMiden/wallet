import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { PanInfo } from 'framer-motion';

import { MORPH_TIMING } from 'lib/animation';
import type { DappSession } from 'lib/dapp-browser';
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';

import { DappPeekCard } from './DappPeekCard';

type DragEnd = (event: unknown, info: PanInfo) => void;
const mockMotion: { onDrag?: DragEnd; onDragEnd?: DragEnd; exit?: unknown } = {};
let mockReducedMotion: boolean | null = false;

jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    ...jest.requireActual('framer-motion'),
    useReducedMotion: () => mockReducedMotion,
    motion: {
      div: ReactActual.forwardRef(
        (
          {
            children,
            layout,
            initial,
            animate,
            exit,
            transition,
            drag,
            dragDirectionLock,
            dragConstraints,
            dragElastic,
            dragMomentum,
            onDragStart,
            onDrag,
            onDragEnd,
            ...rest
          }: Record<string, unknown> & { children?: React.ReactNode; onDrag?: DragEnd; onDragEnd?: DragEnd },
          ref: React.Ref<HTMLDivElement>
        ) => {
          mockMotion.onDrag = onDrag;
          mockMotion.onDragEnd = onDragEnd;
          mockMotion.exit = exit;
          return (
            <div ref={ref} {...rest}>
              {children}
            </div>
          );
        }
      )
    }
  };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('app/icons/v2', () => ({ Icon: () => null, IconName: { Close: 'Close' } }));
let mockBurnerShieldEnabled = false;
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));
const mockPrepareMorph = jest.fn();
jest.mock('lib/dapp-browser/morph-boost', () => ({ prepareMorph: (...args: unknown[]) => mockPrepareMorph(...args) }));
jest.mock('lib/dapp-browser', () => ({
  getDappDisplayName: (session: { title: string }) => session.title,
  getFallbackColor: () => '#123456',
  getFallbackLetter: () => 'E'
}));

const SESSION: DappSession = {
  id: 's1',
  url: 'https://app.example/',
  origin: 'https://app.example',
  title: 'Example',
  favicon: null,
  status: 'parked',
  openedAt: 0
};

const pan = (offset: { x: number; y: number }, velocity: { x: number; y: number }): PanInfo => ({
  point: { x: 0, y: 0 },
  delta: { x: 0, y: 0 },
  offset,
  velocity
});

function renderCard(props: Partial<React.ComponentProps<typeof DappPeekCard>> = {}) {
  const callbacks = { onCommitRestore: jest.fn(), onClose: jest.fn(), onShowAll: jest.fn() };
  const view = render(<DappPeekCard session={SESSION} stackIndex={0} overflowCount={2} {...callbacks} {...props} />);
  return { ...callbacks, ...view };
}

function release(offset: { x: number; y: number }, velocity: { x: number; y: number }) {
  act(() => {
    mockMotion.onDrag?.({}, pan(offset, velocity));
    mockMotion.onDragEnd?.({}, pan(offset, velocity));
  });
}

afterEach(() => {
  jest.restoreAllMocks();
  mockReducedMotion = false;
  mockBurnerShieldEnabled = false;
});

const chrome = () => Array.from(document.querySelectorAll<HTMLElement>('[data-peek-chrome]'));

it('keeps the card, close and show-all test ids', () => {
  renderCard();

  expect(screen.getByTestId('dapp-peek-card')).toHaveAttribute('data-dapp-id', 's1');
  expect(screen.getByTestId('dapp-peek-card-close')).toBeInTheDocument();
  expect(screen.getByTestId('dapp-peek-show-all')).toBeInTheDocument();
});

it('restores on tap with zero velocity', () => {
  const rect = new DOMRect(282, 650, 104, 132);
  jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(rect);
  const { onCommitRestore } = renderCard();

  fireEvent.click(screen.getByTestId('dapp-peek-card'));

  expect(onCommitRestore).toHaveBeenCalledWith(rect, { x: 0, y: 0 });
});

it('starts the restore before its haptic, on a tap and on a swipe up', () => {
  const { onCommitRestore } = renderCard();
  const order = (fn: unknown) => (jest.isMockFunction(fn) ? fn.mock.invocationCallOrder.at(-1) : undefined) ?? 0;

  fireEvent.click(screen.getByTestId('dapp-peek-card'));
  expect(order(onCommitRestore)).toBeLessThan(order(hapticLight));
  release({ x: 0, y: -61 }, { x: 0, y: -200 });
  expect(order(onCommitRestore)).toBeLessThan(order(hapticMedium));
  expect(order(hapticMedium)).toBeGreaterThan(0);
});

it('raises the frame rate when a finger lands on the card and again when it lifts', () => {
  mockPrepareMorph.mockClear();
  const { onCommitRestore } = renderCard();

  fireEvent.pointerDown(screen.getByTestId('dapp-peek-card'));
  expect(mockPrepareMorph).toHaveBeenCalledTimes(1);
  expect(mockPrepareMorph).toHaveBeenLastCalledWith(SESSION.id);
  expect(onCommitRestore).not.toHaveBeenCalled();
  fireEvent.pointerUp(screen.getByTestId('dapp-peek-card'));
  expect(mockPrepareMorph).toHaveBeenCalledTimes(2);
  expect(mockPrepareMorph).toHaveBeenLastCalledWith(SESSION.id);
  fireEvent.pointerDown(screen.getByTestId('dapp-peek-card-close'));
  expect(mockPrepareMorph).toHaveBeenCalledTimes(2);
});

it('restores on swipe up past 60 pt or 450 pt/s with the release velocity', () => {
  const { onCommitRestore } = renderCard();

  release({ x: 0, y: -61 }, { x: 10, y: -200 });
  release({ x: 0, y: -10 }, { x: 0, y: -451 });
  release({ x: 0, y: -10 }, { x: 0, y: -300 });

  expect(onCommitRestore.mock.calls.map(call => call[1])).toEqual([
    { x: 10, y: -200 },
    { x: 0, y: -451 }
  ]);
});

it('closes on swipe down', async () => {
  const { onClose, onCommitRestore } = renderCard();

  release({ x: 0, y: 61 }, { x: 0, y: 0 });
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)));

  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onCommitRestore).not.toHaveBeenCalled();
});

it('fades the chrome in only when chromeVisible turns true', () => {
  const { rerender, onCommitRestore, onClose, onShowAll } = renderCard({ chromeVisible: false });
  expect(chrome()).toHaveLength(5);
  for (const element of chrome()) {
    expect(element.style.opacity).toBe('0');
    expect(element.style.transition).toBe('none');
  }
  expect(screen.getByTestId('dapp-peek-card').style.boxShadow).toBe('0 10px 28px rgba(15,23,42,0.2)');

  rerender(
    <DappPeekCard
      session={SESSION}
      stackIndex={0}
      overflowCount={2}
      chromeVisible
      onCommitRestore={onCommitRestore}
      onClose={onClose}
      onShowAll={onShowAll}
    />
  );

  for (const element of chrome()) {
    expect(element.style.opacity).toBe('1');
    expect(element.style.transition).toBe(`opacity ${MORPH_TIMING.chromeFadeMs}ms ease-out`);
  }
});

it('takes the hidden close and show-all buttons out of the tab order and the accessibility tree', () => {
  const { rerender, onCommitRestore, onClose, onShowAll } = renderCard({ chromeVisible: false });
  const controls = () => [screen.getByTestId('dapp-peek-card-close'), screen.getByTestId('dapp-peek-show-all')];
  for (const control of controls()) {
    expect(control).toHaveAttribute('inert');
    expect(control).toHaveAttribute('aria-hidden', 'true');
  }
  expect(screen.getByTestId('dapp-peek-card')).not.toHaveAttribute('inert');

  rerender(
    <DappPeekCard
      session={SESSION}
      stackIndex={0}
      overflowCount={2}
      chromeVisible
      onCommitRestore={onCommitRestore}
      onClose={onClose}
      onShowAll={onShowAll}
    />
  );

  for (const control of controls()) {
    expect(control).not.toHaveAttribute('inert');
    expect(control).not.toHaveAttribute('aria-hidden');
  }
});

it('takes the covered card out of the accessibility tree and ignores input until exitInstantly clears', async () => {
  jest.mocked(hapticLight).mockClear();
  jest.mocked(hapticMedium).mockClear();
  mockPrepareMorph.mockClear();
  const onNavigate = jest.fn();
  const { rerender, onCommitRestore, onClose, onShowAll } = renderCard({
    exitInstantly: true,
    chromeVisible: false,
    onNavigate
  });
  const card = screen.getByTestId('dapp-peek-card');
  expect(card.parentElement).toHaveAttribute('inert');
  expect(card.parentElement).toHaveAttribute('aria-hidden', 'true');

  fireEvent.pointerDown(card);
  fireEvent.pointerUp(card);
  fireEvent.click(card);
  release({ x: 0, y: -61 }, { x: 0, y: 0 });
  release({ x: 0, y: 61 }, { x: 0, y: 0 });
  release({ x: -61, y: 0 }, { x: 0, y: 0 });
  release({ x: 61, y: 0 }, { x: 0, y: 0 });
  fireEvent.click(screen.getByTestId('dapp-peek-card-close'));
  fireEvent.click(screen.getByTestId('dapp-peek-show-all'));
  await act(async () => new Promise(resolve => setTimeout(resolve, 150)));

  expect(onCommitRestore).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(onShowAll).not.toHaveBeenCalled();
  expect(onNavigate).not.toHaveBeenCalled();
  expect(mockPrepareMorph).not.toHaveBeenCalled();
  expect(hapticLight).not.toHaveBeenCalled();
  expect(hapticMedium).not.toHaveBeenCalled();

  rerender(
    <DappPeekCard
      session={SESSION}
      stackIndex={0}
      overflowCount={2}
      isShrinking
      chromeVisible={false}
      onCommitRestore={onCommitRestore}
      onClose={onClose}
      onShowAll={onShowAll}
      onNavigate={onNavigate}
    />
  );

  expect(card.parentElement).not.toHaveAttribute('inert');
  expect(card.parentElement).not.toHaveAttribute('aria-hidden');
  expect(card).not.toHaveAttribute('inert');
  fireEvent.pointerDown(card);
  expect(mockPrepareMorph).toHaveBeenCalledWith(SESSION.id);
  fireEvent.click(card);
  expect(onCommitRestore).toHaveBeenCalledTimes(1);
});

it('snaps the chrome fade in under reduced motion', () => {
  mockReducedMotion = true;
  const { rerender, onCommitRestore, onClose, onShowAll } = renderCard({ chromeVisible: false });
  const show = () =>
    rerender(
      <DappPeekCard
        session={SESSION}
        stackIndex={0}
        overflowCount={2}
        chromeVisible
        onCommitRestore={onCommitRestore}
        onClose={onClose}
        onShowAll={onShowAll}
      />
    );
  expect(chrome()).toHaveLength(5);
  for (const element of chrome()) expect(element.style.transition).toBe('none');

  show();
  for (const element of chrome()) {
    expect(element.style.opacity).toBe('1');
    expect(element.style.transition).toBe('none');
  }

  for (const preference of [false, null]) {
    mockReducedMotion = preference;
    show();
    for (const element of chrome()) {
      expect(element.style.transition).toBe(`opacity ${MORPH_TIMING.chromeFadeMs}ms ease-out`);
    }
  }
});

it('leaves instantly when exitInstantly is set', () => {
  renderCard();
  expect(mockMotion.exit).toEqual(expect.objectContaining({ y: 40 }));

  renderCard({ exitInstantly: true });

  expect(mockMotion.exit).toEqual({ opacity: 0, transition: { duration: 0 } });
});

it('hides the public zone badge when burnerShield is disabled even if isPublicZone is true', () => {
  mockBurnerShieldEnabled = false;
  const { rerender } = renderCard({ overflowCount: 0, isPublicZone: true });
  expect(screen.queryByTestId('dapp-peek-public-badge')).toBeNull();

  mockBurnerShieldEnabled = true;
  rerender(
    <DappPeekCard
      session={SESSION}
      stackIndex={0}
      overflowCount={0}
      isPublicZone
      onCommitRestore={jest.fn()}
      onClose={jest.fn()}
      onShowAll={jest.fn()}
    />
  );
  expect(screen.getByTestId('dapp-peek-public-badge')).toHaveTextContent('shieldExploreZonePublic');
});
