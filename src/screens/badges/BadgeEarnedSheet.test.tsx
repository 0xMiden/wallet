import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { storageCleared } from 'lib/storage-cleared';

import { BadgeEarnedSheet } from './BadgeEarnedSheet';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  const motion = new Proxy(
    {},
    {
      get: (_t, tag: string) => (props: Record<string, unknown>) => {
        const { initial: _i, animate: _a, transition: _tr, exit: _e, ...rest } = props;
        return ReactActual.createElement(tag, rest);
      }
    }
  );
  return { motion, useReducedMotion: () => true };
});
let mockPathname = '/';
const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  useLocation: () => ({ pathname: mockPathname }),
  navigate: (path: string) => mockNavigate(path)
}));
let mockLocked = false;
jest.mock('lib/miden/front', () => ({
  useMidenContext: () => ({ locked: mockLocked, ready: true, hydrated: true })
}));
jest.mock('app/onboarding-finish', () => ({ useOnboardingFinishing: () => false }));
jest.mock('app/providers/DappBrowserProvider', () => ({ useHideForegroundDappWhileOpen: jest.fn() }));
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: { currentAccount: { requiresHotKeyRotation: boolean } | null }) => unknown) =>
    selector({ currentAccount: null })
}));
let mockEarned = ['first-send'];
jest.mock('lib/badges/useWalletBadges', () => ({ useWalletBadges: () => mockEarned }));
let mockSeen: unknown = [];
let mockPendingStorage = false;
jest.mock('lib/miden/front/storage', () => ({
  useStorage: () => {
    if (mockPendingStorage) throw new Promise(() => undefined);
    return [mockSeen, jest.fn()];
  }
}));
const mockMarkBadgesViewed = jest.fn(() => Promise.resolve());
jest.mock('lib/badges/progress', () => ({
  markBadgesViewed: (ids: readonly string[], isCurrent?: () => boolean) =>
    (mockMarkBadgesViewed as (a: readonly string[], b?: () => boolean) => Promise<void>)(ids, isCurrent)
}));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div data-testid="drawer-open">{children}</div> : null,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DrawerDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>
}));

describe('BadgeEarnedSheet', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockPathname = '/';
    mockLocked = false;
    mockEarned = ['first-send'];
    mockSeen = [];
    mockPendingStorage = false;
    jest.clearAllMocks();
    storageCleared();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('closes when walletOpen turns false (lock or /me/badges)', () => {
    const { rerender } = render(<BadgeEarnedSheet />);
    expect(screen.getByTestId('drawer-open')).toBeInTheDocument();

    mockLocked = true;
    rerender(<BadgeEarnedSheet />);
    expect(screen.queryByTestId('drawer-open')).toBeNull();

    mockLocked = false;
    mockPathname = '/me/badges';
    rerender(<BadgeEarnedSheet />);
    expect(screen.queryByTestId('drawer-open')).toBeNull();
  });

  it('clears deferred navigation timer on unmount and guards markBadgesViewed on reset', () => {
    const { unmount } = render(<BadgeEarnedSheet />);
    fireEvent.click(screen.getByTestId('badge-earned-view'));
    expect(mockMarkBadgesViewed).toHaveBeenCalledTimes(1);
    const isCurrent = mockMarkBadgesViewed.mock.calls[0]![1] as (() => boolean) | undefined;
    expect(typeof isCurrent).toBe('function');
    expect(isCurrent?.()).toBe(true);

    unmount();
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(isCurrent?.()).toBe(false);
  });

  it('clears closedThisSession when storage is cleared so a badge can celebrate again', () => {
    const view1 = render(<BadgeEarnedSheet />);
    fireEvent.click(screen.getByTestId('badge-earned-done'));
    expect(screen.queryByTestId('drawer-open')).toBeNull();
    view1.unmount();

    const view2 = render(<BadgeEarnedSheet />);
    expect(screen.queryByTestId('drawer-open')).toBeNull();
    view2.unmount();

    storageCleared();
    render(<BadgeEarnedSheet />);
    expect(screen.getByTestId('drawer-open')).toBeInTheDocument();
  });
});
