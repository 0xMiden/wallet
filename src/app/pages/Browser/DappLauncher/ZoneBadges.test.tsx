import React from 'react';

import { render, screen } from '@testing-library/react';

import type { ExploreItem } from 'lib/dapp-browser';
import { BADGE_CATALOG, getBadgeCatalog } from 'screens/badges/catalog';

import { AppBanner } from './AppBanner';
import { AppRow } from './AppRow';
import { FeaturedCard } from './FeaturedCard';

let mockBurnerShieldEnabled = false;
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('lib/woozie', () => ({
  Link: ({ children, to }: { children?: React.ReactNode; to?: string }) => <a href={to ?? '#'}>{children}</a>,
  navigate: jest.fn()
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/animation', () => ({
  ...jest.requireActual<typeof import('lib/animation')>('lib/animation'),
  useExploreMotion: () => ({ press: {} })
}));
jest.mock('framer-motion', () => ({
  useReducedMotion: () => false,
  motion: {
    button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button type="button" {...rest}>
        {children}
      </button>
    )
  }
}));
jest.mock('./AppIcon', () => ({
  AppIcon: () => <span data-testid="app-icon" />,
  AppName: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
  appTint: () => '#4F46E5',
  isRemoteIconUrl: () => false
}));

const PUBLIC_ITEM: ExploreItem = {
  id: 'aegis',
  name: 'Aegis Swap',
  url: 'https://aegis.example',
  tagline: 'Swap tokens',
  category: 'defi',
  isExchange: false,
  zone: 'public'
};

afterEach(() => {
  mockBurnerShieldEnabled = false;
});

describe('Burner Shield Explore zone badges and badge catalog', () => {
  it('hides the Public EVM pill in AppRow when burnerShield is disabled and shows it when enabled', () => {
    const { rerender } = render(
      <AppRow
        url={PUBLIC_ITEM.url}
        name={PUBLIC_ITEM.name}
        subtitle={PUBLIC_ITEM.tagline}
        zone={PUBLIC_ITEM.zone}
        onOpen={jest.fn()}
        testId="dapp-grid-card"
      />
    );
    expect(screen.queryByText('shieldExploreZonePublic')).toBeNull();

    mockBurnerShieldEnabled = true;
    rerender(
      <AppRow
        url={PUBLIC_ITEM.url}
        name={PUBLIC_ITEM.name}
        subtitle={PUBLIC_ITEM.tagline}
        zone={PUBLIC_ITEM.zone}
        onOpen={jest.fn()}
        testId="dapp-grid-card"
      />
    );
    expect(screen.getByText('shieldExploreZonePublic')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Aegis Swap, shieldExploreZonePublic' })).toBeInTheDocument();
  });

  it.each(['spotlight', 'store'] as const)(
    'hides the Public EVM pill in FeaturedCard (%s) when burnerShield is disabled and shows it when enabled',
    look => {
      const { rerender } = render(<FeaturedCard item={PUBLIC_ITEM} onOpen={jest.fn()} look={look} />);
      expect(screen.queryByText('shieldExploreZonePublic')).toBeNull();
      expect(screen.getByRole('button', { name: 'Aegis Swap' })).toBeInTheDocument();

      mockBurnerShieldEnabled = true;
      rerender(<FeaturedCard item={PUBLIC_ITEM} onOpen={jest.fn()} look={look} />);
      const pill = screen.getByText('shieldExploreZonePublic');
      expect(pill).toBeInTheDocument();
      expect(pill.className).toContain('bg-[#4F46E5]/90');
      expect(pill.closest('[aria-hidden="true"]')).toBeNull();
      expect(screen.getByRole('button', { name: 'Aegis Swap, shieldExploreZonePublic' })).toBeInTheDocument();
    }
  );

  it('keeps miniapp-explorer unavailable by default and enables it only when burnerShield is true', () => {
    expect(BADGE_CATALOG.find(b => b.id === 'miniapp-explorer')?.available).toBe(false);
    expect(getBadgeCatalog(false).find(b => b.id === 'miniapp-explorer')?.available).toBe(false);
    expect(getBadgeCatalog(true).find(b => b.id === 'miniapp-explorer')?.available).toBe(true);
  });

  it('hides the Public EVM pill in AppBanner when burnerShield is disabled and shows it when enabled', () => {
    const { rerender } = render(<AppBanner item={PUBLIC_ITEM} onOpen={jest.fn()} />);
    expect(screen.queryByText('shieldExploreZonePublic')).toBeNull();
    expect(screen.getByRole('button', { name: 'Aegis Swap' })).toBeInTheDocument();

    mockBurnerShieldEnabled = true;
    rerender(<AppBanner item={PUBLIC_ITEM} onOpen={jest.fn()} />);
    const pill = screen.getByText('shieldExploreZonePublic');
    expect(pill).toBeInTheDocument();
    expect(pill.className).toContain('bg-[#4F46E5]/90');
    expect(pill.closest('[aria-hidden="true"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Aegis Swap, shieldExploreZonePublic' })).toBeInTheDocument();
  });
});
