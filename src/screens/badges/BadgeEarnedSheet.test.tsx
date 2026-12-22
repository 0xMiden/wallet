import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { storageCleared } from 'lib/storage-cleared';

import { BadgeEarnedSheet } from './BadgeEarnedSheet';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
let mockReducedMotion = true;
const capturedMotionProps: Array<{ animate?: Record<string, unknown>; transition?: Record<string, unknown> }> = [];
jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  const motion = new Proxy(
    {},
    {
      get: (_t, tag: string) => (props: Record<string, unknown>) => {
        const { initial: _i, animate, transition, exit: _e, ...rest } = props;
        if (animate || transition) {
          capturedMotionProps.push({
            animate: animate as Record<string, unknown> | undefined,
            transition: transition as Record<string, unknown> | undefined
          });
        }
        return ReactActual.createElement(tag, rest);
      }
    }
  );
  return { motion, useReducedMotion: () => mockReducedMotion };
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
let mockBurnerShieldEnabled = false;
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));
jest.mock('lib/badges/useWalletBadges', () => ({ useWalletBadges: () => mockEarned }));
let mockSeen: unknown = [];
let mockPendingStorage = false;
jest.mock('lib/miden/front/storage', () => ({
  useStorage: () => {
    if (mockPendingStorage) throw new Promise(() => undefined);
    return [mockSeen, jest.fn()];
  }
}));
const mockMarkBadgesViewed = jest.fn<Promise<void>, [readonly string[], (() => boolean)?]>(() => Promise.resolve());
jest.mock('lib/badges/progress', () => ({
  markBadgesViewed: (ids: readonly string[], isCurrent?: () => boolean) => mockMarkBadgesViewed(ids, isCurrent)
}));
let mockOnOpenChange: ((open: boolean) => void) | undefined;
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({
    open,
    onOpenChange,
    children
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) => {
    mockOnOpenChange = onOpenChange;
    return open ? <div data-testid="drawer-open">{children}</div> : null;
  },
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
    mockBurnerShieldEnabled = false;
    mockSeen = [];
    mockPendingStorage = false;
    mockOnOpenChange = undefined;
    mockReducedMotion = true;
    capturedMotionProps.length = 0;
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

  it('keeps working for subsequent badges after an in-session storageCleared while mounted', () => {
    const view = render(<BadgeEarnedSheet />);
    fireEvent.click(screen.getByTestId('badge-earned-view'));
    const firstIsCurrent = mockMarkBadgesViewed.mock.calls[0]![1] as () => boolean;
    expect(firstIsCurrent()).toBe(true);

    act(() => {
      mockEarned = [];
      mockSeen = null;
      storageCleared();
      view.rerender(<BadgeEarnedSheet />);
    });
    expect(firstIsCurrent()).toBe(false);
    expect(screen.queryByTestId('drawer-open')).toBeNull();
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(mockNavigate).not.toHaveBeenCalled();

    mockEarned = ['first-swap'];
    mockSeen = [];
    view.rerender(<BadgeEarnedSheet />);
    expect(screen.getByTestId('drawer-open')).toBeInTheDocument();
    expect(screen.getByText('badgeFirstSwap')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('badge-earned-view'));
    expect(mockMarkBadgesViewed.mock.calls[1]![0]).toEqual(['first-swap']);
    const secondIsCurrent = mockMarkBadgesViewed.mock.calls[1]![1] as () => boolean;
    expect(secondIsCurrent()).toBe(true);
    act(() => {
      jest.advanceTimersByTime(120);
    });
    expect(mockNavigate).toHaveBeenCalledWith('/me/badges');
  });

  it('cancels deferred /me/badges navigation when walletOpen flips false before 120ms', () => {
    const view = render(<BadgeEarnedSheet />);
    fireEvent.click(screen.getByTestId('badge-earned-view'));
    expect(mockNavigate).not.toHaveBeenCalled();

    mockLocked = true;
    view.rerender(<BadgeEarnedSheet />);
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('clears navPendingRef when close runs without a callback during the 120ms delay', () => {
    const view = render(<BadgeEarnedSheet />);
    fireEvent.click(screen.getByTestId('badge-earned-view'));
    act(() => {
      mockOnOpenChange?.(false);
    });
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(mockNavigate).not.toHaveBeenCalled();

    mockEarned = ['first-send', 'first-swap'];
    view.rerender(<BadgeEarnedSheet />);
    expect(screen.getByTestId('drawer-open')).toBeInTheDocument();
    expect(screen.getByText('badgeFirstSwap')).toBeInTheDocument();
  });

  it('does not reopen for a second unseen badge during the 120ms delay before /me/badges navigation', () => {
    mockEarned = ['first-send', 'first-swap'];
    render(<BadgeEarnedSheet />);
    expect(screen.getByTestId('drawer-open')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('badge-earned-view'));
    expect(screen.queryByTestId('drawer-open')).toBeNull();

    act(() => {
      jest.advanceTimersByTime(60);
    });
    expect(screen.queryByTestId('drawer-open')).toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(60);
    });
    expect(mockNavigate).toHaveBeenCalledWith('/me/badges');
  });

  it('never pairs a multi-keyframe animation array with a spring transition when motion is enabled', () => {
    mockReducedMotion = false;
    render(<BadgeEarnedSheet />);
    expect(capturedMotionProps.length).toBeGreaterThan(0);
    const multiKeyframeEntries = capturedMotionProps.filter(entry =>
      Object.values(entry.animate ?? {}).some(v => Array.isArray(v) && v.length > 2)
    );
    expect(multiKeyframeEntries.length).toBeGreaterThan(0);
    expect(multiKeyframeEntries.map(entry => entry.transition?.type)).not.toContain('spring');
    const scalePop = capturedMotionProps.find(
      entry => Array.isArray(entry.animate?.scale) && entry.animate.scale.length === 3
    );
    expect(scalePop?.transition?.times).toHaveLength(3);
  });

  it('suppresses miniapp-explorer celebration while burnerShield is disabled and shows it when enabled', () => {
    mockEarned = ['miniapp-explorer'];
    mockBurnerShieldEnabled = false;
    const { rerender } = render(<BadgeEarnedSheet />);
    expect(screen.queryByTestId('drawer-open')).toBeNull();

    mockBurnerShieldEnabled = true;
    rerender(<BadgeEarnedSheet />);
    expect(screen.getByTestId('drawer-open')).toBeInTheDocument();
  });
});
