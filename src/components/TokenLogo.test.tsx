import React from 'react';

import { act, fireEvent, render } from '@testing-library/react';

import { SidebarLogoWarmProvider, TokenLogo } from './TokenLogo';

let mockLogo: string | undefined;
let mockCachedLogo: string | undefined;
let mockSettledLogos: Map<string, string> | undefined;
const mockUseTokenLogoUri = jest.fn((_faucetId?: string) => mockLogo);
const mockPeekWarmTokenLogo = jest.fn(
  (_network: string, _faucetId: string | undefined, _listedLogo: string | undefined, _settled: boolean) =>
    mockCachedLogo
);
const mockWarmTokenLogoDataUrl = jest.fn();
const mockEvictCachedLogoDataUrl = jest.fn((_dataUrl: string) => {
  mockCachedLogo = undefined;
});
const mockOnTokenLogoCached = jest.fn((_cb: () => void) => () => undefined);
jest.mock('lib/token-list/useTokenLogoUri', () => ({
  useTokenLogoUri: (faucetId?: string) => mockUseTokenLogoUri(faucetId)
}));
jest.mock('lib/token-list/runtime', () => ({
  peekTokenLogos: () => mockSettledLogos
}));
jest.mock('lib/token-list/logo-data-cache', () => ({
  peekWarmTokenLogo: (
    network: string,
    faucetId: string | undefined,
    listedLogo: string | undefined,
    settled: boolean
  ) => mockPeekWarmTokenLogo(network, faucetId, listedLogo, settled),
  warmTokenLogoDataUrl: (network: string, faucetId: string, uri: string) =>
    mockWarmTokenLogoDataUrl(network, faucetId, uri),
  evictCachedLogoDataUrl: (dataUrl: string) => mockEvictCachedLogoDataUrl(dataUrl),
  onTokenLogoCached: (cb: () => void) => mockOnTokenLogoCached(cb)
}));

beforeEach(() => {
  mockLogo = undefined;
  mockCachedLogo = undefined;
  mockSettledLogos = undefined;
  mockUseTokenLogoUri.mockClear();
  mockPeekWarmTokenLogo.mockClear();
  mockWarmTokenLogoDataUrl.mockClear();
  mockEvictCachedLogoDataUrl.mockClear();
});

// TokenLogo has two branches, both through the canonical `Avatar` (components/ui/Avatar):
//   1. The verified list names a logo for the faucet → Avatar with that logo.
//   2. No faucet, a faucet the list does not name, or a listed logo that failed → the default image.
// A symbol never keys a logo: any faucet can take any symbol.

const getCircle = (container: HTMLElement) => container.querySelector('span > span');
const getImg = (container: HTMLElement) => container.querySelector('img');
const DEFAULT_LOGO = '/misc/token-logos/default.svg';

// size → avatar box class, per AVATAR_SIZES.
const SIZES: Array<['sm' | 'md' | 'lg' | 'xl' | '2xl', string]> = [
  ['sm', 'h-6 w-6'],
  ['md', 'h-9 w-9'],
  ['lg', 'h-10 w-10'],
  ['xl', 'h-22 w-22'],
  ['2xl', 'h-22 w-22']
];

describe('TokenLogo', () => {
  describe('default mark', () => {
    it('draws the default image, decoratively, for a faucet the list does not name', () => {
      const { container } = render(<TokenLogo faucetId="0xunlisted" />);

      const img = getImg(container);
      expect(img).toHaveAttribute('src', DEFAULT_LOGO);
      // Decorative: the token's name is always shown as text beside the logo elsewhere on screen.
      expect(img).toHaveAttribute('alt', '');
      expect(mockUseTokenLogoUri).toHaveBeenCalledWith('0xunlisted');
    });

    it('draws the default image without a faucet, and asks the list for nothing', () => {
      const { container } = render(<TokenLogo faucetId={undefined} />);

      expect(getImg(container)).toHaveAttribute('src', DEFAULT_LOGO);
      expect(mockUseTokenLogoUri).toHaveBeenCalledWith(undefined);
    });

    it('defaults to the md size when size is omitted', () => {
      const { container } = render(<TokenLogo faucetId={undefined} />);

      expect(getCircle(container)).toHaveClass('h-9', 'w-9');
    });

    it.each(SIZES)('threads the %s size through to Avatar', (size, circleCls) => {
      const { container } = render(<TokenLogo faucetId={undefined} size={size} />);

      expect(getCircle(container)).toHaveClass(...circleCls.split(' '));
    });

    it('draws the transparent default mark on a fill disc at hero size only', () => {
      const { container: hero } = render(<TokenLogo faucetId={undefined} size="2xl" />);
      expect(getCircle(hero)).toHaveClass('bg-fill');

      const { container: row } = render(<TokenLogo faucetId={undefined} size="md" />);
      expect(getCircle(row)).not.toHaveClass('bg-fill');
    });

    it('forwards a custom className onto the Avatar circle', () => {
      const { container } = render(<TokenLogo faucetId={undefined} className="fallback-extra" />);

      expect(getCircle(container)).toHaveClass('fallback-extra');
    });
  });

  describe('listed logo', () => {
    it('draws the listed logo of the faucet inside a bg-fill circle', () => {
      mockLogo = 'https://example.com/pol.png';
      const { container } = render(<TokenLogo faucetId="0xpol" />);

      expect(getImg(container)?.src).toBe('https://example.com/pol.png');
      expect(getCircle(container)).toHaveClass('bg-fill');
      expect(mockUseTokenLogoUri).toHaveBeenCalledWith('0xpol');
    });

    it('shows the default mark when the listed logo fails to load', () => {
      mockLogo = 'https://example.com/xyz.png';
      const { container } = render(<TokenLogo faucetId="0xfaucet" />);

      const img = getImg(container);
      if (img) fireEvent.error(img);

      expect(getImg(container)?.getAttribute('src')).toBe(DEFAULT_LOGO);
    });

    it('tries the next token logo after an earlier one failed', () => {
      mockLogo = 'https://example.com/a.png';
      const { container, rerender } = render(<TokenLogo faucetId="0xa" />);
      const img = getImg(container);
      if (img) fireEvent.error(img);

      mockLogo = 'https://example.com/b.png';
      rerender(<TokenLogo faucetId="0xb" />);

      expect(getImg(container)?.src).toBe('https://example.com/b.png');
    });

    it('retries the listed logo when the window comes online again', () => {
      mockLogo = 'https://example.com/xyz.png';
      const { container } = render(<TokenLogo faucetId="0xfaucet" />);
      const img = getImg(container);
      if (img) fireEvent.error(img);
      expect(getImg(container)?.getAttribute('src')).toBe(DEFAULT_LOGO);

      act(() => {
        window.dispatchEvent(new Event('online'));
      });

      expect(getImg(container)?.src).toBe('https://example.com/xyz.png');
    });

    it('retries the listed logo when the document becomes visible again', () => {
      mockLogo = 'https://example.com/xyz.png';
      const { container } = render(<TokenLogo faucetId="0xfaucet" />);
      const img = getImg(container);
      if (img) fireEvent.error(img);
      expect(getImg(container)?.getAttribute('src')).toBe(DEFAULT_LOGO);

      const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      visibility.mockRestore();

      expect(getImg(container)?.src).toBe('https://example.com/xyz.png');
    });

    it('stays on the default mark while the document is hidden', () => {
      mockLogo = 'https://example.com/xyz.png';
      const { container } = render(<TokenLogo faucetId="0xfaucet" />);
      const img = getImg(container);
      if (img) fireEvent.error(img);

      const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      visibility.mockRestore();

      expect(getImg(container)?.getAttribute('src')).toBe(DEFAULT_LOGO);
    });

    it('still renders the badge on the listed-logo branch', () => {
      mockLogo = 'https://example.com/xyz.png';
      const { getByTestId } = render(<TokenLogo faucetId="0xfaucet" badge={<i data-testid="badge" />} />);

      expect(getByTestId('badge')).toBeInTheDocument();
    });
  });

  describe('warm cached PNG logo', () => {
    const cachedPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

    it('prefers the warm cached PNG logo before the token list settles', () => {
      mockCachedLogo = cachedPng;
      const { container } = render(<TokenLogo faucetId="mtst1aaa" />);

      expect(getImg(container)?.getAttribute('src')).toBe(cachedPng);
      expect(mockPeekWarmTokenLogo).toHaveBeenCalledWith(expect.any(String), 'mtst1aaa', undefined, false);
      expect(mockWarmTokenLogoDataUrl).not.toHaveBeenCalled();
    });

    it('warms the listed logo only inside SidebarLogoWarmProvider', () => {
      mockLogo = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
      mockSettledLogos = new Map([['mtst1aaa', mockLogo]]);
      render(<TokenLogo faucetId="mtst1aaa" />);

      expect(mockPeekWarmTokenLogo).toHaveBeenCalledWith(expect.any(String), 'mtst1aaa', mockLogo, true);
      expect(mockWarmTokenLogoDataUrl).not.toHaveBeenCalled();

      render(
        <SidebarLogoWarmProvider value={true}>
          <TokenLogo faucetId="mtst1aaa" />
        </SidebarLogoWarmProvider>
      );
      expect(mockWarmTokenLogoDataUrl).toHaveBeenCalledWith(expect.any(String), 'mtst1aaa', mockLogo);
    });

    it('evicts a broken cached PNG logo and falls back to listedLogo, then default mark', () => {
      mockLogo = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
      mockCachedLogo = cachedPng;
      const { container } = render(<TokenLogo faucetId="mtst1aaa" />);

      const cachedImg = getImg(container)!;
      expect(cachedImg.getAttribute('src')).toBe(cachedPng);
      fireEvent.error(cachedImg);

      expect(mockEvictCachedLogoDataUrl).toHaveBeenCalledWith(cachedPng);
      expect(getImg(container)?.getAttribute('src')).toBe(mockLogo);

      fireEvent.error(getImg(container)!);
      expect(getImg(container)?.getAttribute('src')).toBe(DEFAULT_LOGO);
    });

    it('evicts a broken cached PNG logo and falls back to default mark when no listedLogo is ready', () => {
      mockCachedLogo = cachedPng;
      const { container } = render(<TokenLogo faucetId="mtst1aaa" />);

      fireEvent.error(getImg(container)!);
      expect(mockEvictCachedLogoDataUrl).toHaveBeenCalledWith(cachedPng);
      expect(getImg(container)?.getAttribute('src')).toBe(DEFAULT_LOGO);
    });

    it('attaches no per-component warm-retry listeners on online or visibilitychange', () => {
      mockLogo = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
      render(
        <SidebarLogoWarmProvider value={true}>
          <TokenLogo faucetId="mtst1aaa" />
        </SidebarLogoWarmProvider>
      );
      expect(mockWarmTokenLogoDataUrl).toHaveBeenCalledTimes(1);

      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      const visible = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      visible.mockRestore();
      expect(mockWarmTokenLogoDataUrl).toHaveBeenCalledTimes(1);
    });

    it('does not re-warm on online when cachedLogo is already present', () => {
      mockLogo = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
      mockCachedLogo = cachedPng;
      render(
        <SidebarLogoWarmProvider value={true}>
          <TokenLogo faucetId="mtst1aaa" />
        </SidebarLogoWarmProvider>
      );
      expect(mockWarmTokenLogoDataUrl).toHaveBeenCalledTimes(1);

      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      expect(mockWarmTokenLogoDataUrl).toHaveBeenCalledTimes(1);
    });

    it('promotes to the cached PNG logo when onTokenLogoCached fires', () => {
      let notifyCached: (() => void) | undefined;
      mockOnTokenLogoCached.mockImplementationOnce((cb: () => void) => {
        notifyCached = cb;
        return () => {
          notifyCached = undefined;
        };
      });
      mockLogo = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
      mockCachedLogo = undefined;
      const { container } = render(
        <SidebarLogoWarmProvider value={true}>
          <TokenLogo faucetId="mtst1aaa" />
        </SidebarLogoWarmProvider>
      );
      expect(getImg(container)?.getAttribute('src')).toBe(mockLogo);
      mockCachedLogo = cachedPng;
      act(() => {
        notifyCached?.();
      });
      expect(getImg(container)?.getAttribute('src')).toBe(cachedPng);
    });

    it('re-checks the cache right after subscribing if a logo was cached between render and effect', () => {
      mockOnTokenLogoCached.mockImplementationOnce((_cb: () => void) => {
        // Simulate a cache write completing between render and useEffect subscription.
        mockCachedLogo = cachedPng;
        return () => undefined;
      });
      mockLogo = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
      mockCachedLogo = undefined;
      const { container } = render(
        <SidebarLogoWarmProvider value={true}>
          <TokenLogo faucetId="mtst1aaa" />
        </SidebarLogoWarmProvider>
      );
      expect(getImg(container)?.getAttribute('src')).toBe(cachedPng);
    });
  });
});
