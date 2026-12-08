import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import type { RecentDapp } from 'lib/dapp-browser';
import { buildFaviconUrl } from 'lib/dapp-browser/favicon-cache';
import type { ExploreCatalog } from 'lib/explore-config/schema';
import { hapticLight, hapticSelection } from 'lib/mobile/haptics';

import { BrowserScreen } from '../BrowserScreen';
import { DappLauncher } from './index';
import { markRevealed, resetRevealed } from './reveal-once';

const originalResizeObserver = globalThis.ResizeObserver;
it('reveals the Arcade landing on explicit Home entry while retaining ordinary tab searches', async () => {
  const onOpen = jest.fn();
  const { rerender } = render(<DappLauncher onOpen={onOpen} requestedFilter="arcade" />);
  fireEvent.click(screen.getByTestId('explore-search-toggle'));
  fireEvent.change(screen.getByTestId('dapp-hero-search'), { target: { value: 'Quest' } });
  rerender(<DappLauncher onOpen={onOpen} requestedFilter="arcade" />);
  expect(screen.getByTestId('dapp-hero-search')).toHaveValue('Quest');
  rerender(<DappLauncher onOpen={onOpen} requestedFilter="arcade" entryIntent={3} />);
  await waitFor(() => expect(screen.queryByTestId('dapp-hero-search')).toBeNull());
  expect(screen.getByTestId('arcade-landing')).toBeInTheDocument();
});
beforeAll(() => {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  });
});
afterAll(() =>
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: originalResizeObserver })
);

let mockBrowserMode = 'launcher';
jest.mock('app/providers/DappBrowserProvider', () => ({
  useDappBrowser: () => ({ mode: mockBrowserMode, open: jest.fn(), motion: null, session: null })
}));
jest.mock('../DappActive', () => ({ DappActive: () => null }));
jest.mock('app/env', () => ({ openUrlInNewTab: jest.fn() }));
jest.mock('lib/platform', () => ({
  isMobile: () => true,
  isDesktop: () => false,
  isExtension: () => false,
  isIOS: () => false
}));

let mockLanguage: string | undefined = 'en';
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: mockLanguage } })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
let mockSwapEnabled = true;
jest.mock('lib/feature-flags', () => ({ isSwapEnabled: () => mockSwapEnabled }));

const mockNavigate = jest.fn();
jest.mock('lib/woozie', () => ({
  ...jest.requireActual('lib/woozie'),
  navigate: (...args: unknown[]) => mockNavigate(...args)
}));

let mockCanOpenPredictions = false;
let mockPredictionsCloseOnly = false;
jest.mock('lib/predictions/use-predictions-availability', () => ({
  usePredictionsAvailability: () => ({
    canOpenPredictions: mockCanOpenPredictions,
    closeOnly: mockPredictionsCloseOnly
  })
}));
jest.mock('screens/predictions/PredictionsExploreCard', () => ({
  PredictionsExploreCard: ({ closeOnly }: { closeOnly?: boolean }) => (
    <button
      type="button"
      data-testid="predictions-explore-card"
      data-close-only={String(!!closeOnly)}
      onClick={() => mockNavigate('/predictions')}
    >
      predictions
    </button>
  )
}));

let mockRecents: RecentDapp[] = [];
jest.mock('lib/dapp-browser', () => ({
  ...jest.requireActual('lib/dapp-browser/explore-catalog'),
  getFaviconUrl: jest.requireActual('lib/dapp-browser/favicon-cache').getFaviconUrl,
  getRecentDapps: () => Promise.resolve(mockRecents)
}));

// The runtime as the launcher sees it: a store holding the effective network's catalog.
let mockCatalog: ExploreCatalog | null | undefined = null;
const mockCatalogListeners = new Set<() => void>();
const mockInit = jest.fn((_network: string) => Promise.resolve());
jest.mock('lib/explore-config/runtime', () => ({
  getExploreCatalogSnapshot: () => mockCatalog,
  subscribeExploreCatalog: (listener: () => void) => {
    mockCatalogListeners.add(listener);
    return () => {
      mockCatalogListeners.delete(listener);
    };
  },
  initExploreConfig: (network: string) => mockInit(network)
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => 'testnet' }));

let mockBackHandler: (() => boolean | void) | null = null;
jest.mock('lib/mobile/back-handler', () => ({
  registerMobileBackHandler: (handler: () => boolean | void) => {
    mockBackHandler = handler;
    return () => {
      mockBackHandler = null;
    };
  }
}));

let mockReduce: boolean | null = false;
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduce
}));

const catalog: ExploreCatalog = {
  network: 'testnet',
  version: 1,
  items: [
    {
      id: 'faucet',
      category: 'tools',
      name: { en: 'Faucet' },
      tagline: { en: 'Get testnet MIDEN tokens' },
      url: 'https://faucet.example/',
      icon: 'https://cdn.example/icons/faucet.png',
      brandColor: '#0EA5E9',
      isExchange: false
    },
    {
      id: 'forkchoice',
      category: 'tools',
      name: { en: 'Forkchoice Faucet' },
      tagline: { en: 'Get testnet tokens for swap', de: 'Testnet-Token für Swaps erhalten' },
      url: 'https://forkchoice.example/',
      isExchange: false
    },
    {
      id: 'quest',
      category: 'games',
      name: { en: 'Quest' },
      tagline: { en: 'Play' },
      url: 'https://quest.example/',
      isExchange: false
    }
  ],
  sections: [
    { id: 'featured', kind: 'featured', title: { en: 'Featured', de: 'Empfohlen' }, itemIds: ['faucet'] },
    { id: 'helper-tools', kind: 'list', title: { en: 'Helper tools' }, itemIds: ['faucet', 'forkchoice'] },
    { id: 'games', kind: 'list', title: { en: 'Games' }, itemIds: ['quest'] }
  ]
};

const publishCatalog = (next: ExploreCatalog | null) =>
  act(() => {
    mockCatalog = next;
    mockCatalogListeners.forEach(listener => listener());
  });

const recent: RecentDapp = {
  url: 'https://recent.example/',
  name: 'Recent',
  origin: 'https://recent.example',
  lastOpenedAt: 1
};

async function renderLauncher(onOpen = jest.fn()) {
  const view = render(<DappLauncher onOpen={onOpen} />);
  // Let the recents load settle.
  await act(async () => {});
  return { ...view, onOpen };
}

const sectionIds = () =>
  screen
    .queryAllByTestId(/^explore-section-/)
    .map(el => el.getAttribute('data-testid')?.replace('explore-section-', ''));

beforeEach(() => {
  jest.clearAllMocks();
  mockCatalog = catalog;
  mockLanguage = 'en';
  mockSwapEnabled = true;
  mockRecents = [recent];
  mockReduce = false;
  mockBackHandler = null;
  resetRevealed();
});

// jsdom does not implement scrollIntoView; the shared segmented control keeps its selection in
// view, so give it a no-op to call.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: jest.fn(), configurable: true });
});

describe('DappLauncher', () => {
  it('renders the sections from config, in order, each in its own layout', async () => {
    await renderLauncher();

    expect(
      within(screen.getByTestId('explore-category-chips'))
        .getAllByRole('radio')
        .map(chip => chip.textContent)
    ).toEqual(['all', 'categoryFinance', 'categoryArcade', 'categoryOthers']);
    expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games', 'recents']);
    expect(screen.getByTestId('explore-section-featured')).toHaveAttribute('data-kind', 'featured');
    expect(screen.getByRole('heading', { level: 2, name: 'Featured' })).toHaveClass('text-title-page');
    expect(screen.getByTestId('explore-featured-card')).toHaveAttribute('data-dapp-url', 'https://faucet.example/');
    expect(within(screen.getByTestId('explore-section-helper-tools')).getAllByTestId('dapp-grid-card')).toHaveLength(2);
    expect(within(screen.getByTestId('explore-section-games')).getByTestId('dapp-grid-card')).toHaveAttribute(
      'data-dapp-url',
      'https://quest.example/'
    );
    expect(within(screen.getByTestId('explore-recents')).getByTestId('recent-dapp-row')).toHaveAttribute(
      'data-dapp-url',
      'https://recent.example/'
    );
    // Search lives in the header now, closed until its button opens it.
    expect(screen.getByTestId('explore-search-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('dapp-hero-search')).not.toBeInTheDocument();
  });

  it('draws a Recents row like the catalog rows: the name alone, and the chevron', async () => {
    await renderLauncher();

    const recent = within(screen.getByTestId('explore-recents')).getByTestId('recent-dapp-row');
    expect(within(recent).getByText('Recent')).toBeInTheDocument();
    // The recorded name is usually the host itself, so a host line would repeat it.
    expect(within(recent).queryByText(/recent\.example/)).not.toBeInTheDocument();
    // No second line of any kind: ListRow draws a subtitle as the title's next sibling.
    expect(recent.querySelector('[data-slot="title"]')?.nextElementSibling).toBeNull();
    expect(recent.querySelector('[data-slot="chevron"]')).not.toBeNull();
    const catalogRow = within(screen.getByTestId('explore-section-games')).getByTestId('dapp-grid-card');
    expect(catalogRow.querySelector('[data-slot="chevron"]')).not.toBeNull();
    // A vertical plain group, like a catalog list: not a sideways scroller, not a fill card.
    expect(screen.getByTestId('explore-recents')).toHaveClass('px-4');
    const group = recent.parentElement!;
    expect(group).toHaveClass('[&>*]:px-0', '[&>*]:before:left-0');
    expect(group).not.toHaveClass('bg-fill');
    expect(group).not.toHaveClass('overflow-x-auto');
  });

  it("draws a Recents row's logo from the dApp's favicon", async () => {
    mockRecents = [{ ...recent, favicon: 'https://recent.example/favicon.ico' }];
    await renderLauncher();

    const recentRow = within(screen.getByTestId('explore-recents')).getByTestId('recent-dapp-row');
    const logo = recentRow.querySelector('[data-slot="app-icon"]');
    expect(logo).not.toHaveAttribute('data-letter');
    expect(logo?.querySelector('img')).toHaveAttribute('src', 'https://recent.example/favicon.ico');
  });

  it("falls back to the site's logo by origin when a recent has no favicon, as the capsule bar does", async () => {
    await renderLauncher();

    const recentRow = within(screen.getByTestId('explore-recents')).getByTestId('recent-dapp-row');
    const logo = recentRow.querySelector('[data-slot="app-icon"]');
    expect(logo).not.toHaveAttribute('data-letter');
    expect(logo?.querySelector('img')).toHaveAttribute('src', buildFaviconUrl('https://recent.example'));
  });

  it('lays several featured apps side by side in one scrolling row, each opening its own app', async () => {
    const onOpen = jest.fn();
    mockCatalog = {
      ...catalog,
      sections: [{ id: 'featured', kind: 'featured', title: { en: 'Featured' }, itemIds: ['faucet', 'quest'] }]
    };
    render(<DappLauncher onOpen={onOpen} />);
    await act(async () => {});

    const cards = screen.getAllByTestId('explore-featured-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]!.parentElement).toBe(cards[1]!.parentElement);
    expect(cards[0]!.parentElement).toHaveClass('overflow-x-auto');
    expect(within(cards[0]!).getByText('Get testnet MIDEN tokens')).toBeInTheDocument();
    expect(within(cards[1]!).getByText('Play')).toBeInTheDocument();
    fireEvent.click(cards[0]!);
    fireEvent.click(cards[1]!);
    expect(onOpen.mock.calls.map(call => call[0])).toEqual(['https://faucet.example/', 'https://quest.example/']);
  });

  it('hides recents when there are none', async () => {
    mockRecents = [];
    await renderLauncher();
    expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games']);
  });

  it('shows the featured app on its brand color with its name, its tagline as the headline, and Open', async () => {
    await renderLauncher();

    const card = screen.getByTestId('explore-featured-card');
    expect(card.tagName).toBe('BUTTON');
    expect(card).toHaveAccessibleName('Faucet');
    expect(card).toHaveStyle({ backgroundColor: '#0EA5E9' });
    expect(within(card).getByText('Faucet')).toBeInTheDocument();
    expect(within(card).getByText('Get testnet MIDEN tokens')).toBeInTheDocument();
    expect(within(card).getByText('exploreOpen')).toBeInTheDocument();
  });

  it('opens All on its own Featured row, with each headline, when the catalog publishes none', async () => {
    mockCatalog = {
      ...catalog,
      items: [
        ...catalog.items,
        {
          id: 'geoquizz',
          category: 'games',
          name: { en: 'GeoQuizz' },
          tagline: { en: 'Find ten cities on the map' },
          url: 'https://geoquizz.example/',
          isExchange: false
        }
      ],
      sections: catalog.sections.filter(section => section.kind !== 'featured')
    };
    const { onOpen } = await renderLauncher();

    expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games', 'recents']);
    expect(screen.getByRole('heading', { level: 2, name: 'exploreFeatured' })).toBeInTheDocument();
    const card = screen.getByTestId('explore-featured-card');
    expect(card).toHaveAttribute('data-dapp-url', 'https://geoquizz.example/');
    expect(within(card).getByText('exploreFeaturedGeoquizzHeadline')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('explore-search-toggle'));
    fireEvent.change(await screen.findByTestId('dapp-hero-search'), { target: { value: 'GeoQuizz' } });
    const results = await screen.findByTestId('explore-section-search-results');
    const match = within(results).getByTestId('dapp-grid-card');
    expect(match).toHaveAttribute('data-dapp-url', 'https://geoquizz.example/');
    fireEvent.click(match);
    expect(onOpen).toHaveBeenLastCalledWith('https://geoquizz.example/');
  });

  it('adds no Featured row when the catalog has none of the featured apps', async () => {
    mockCatalog = { ...catalog, sections: catalog.sections.filter(section => section.kind !== 'featured') };
    await renderLauncher();

    expect(sectionIds()).toEqual(['helper-tools', 'games', 'recents']);
  });

  it('opens an app from the featured card, a catalog row and a Recents row, with one tap haptic each', async () => {
    const { onOpen } = await renderLauncher();

    fireEvent.click(screen.getByTestId('explore-featured-card'));
    fireEvent.click(within(screen.getByTestId('explore-section-helper-tools')).getByRole('button', { name: 'Faucet' }));
    fireEvent.click(screen.getByRole('button', { name: 'Quest' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recent' }));

    expect(onOpen.mock.calls).toEqual([
      ['https://faucet.example/'],
      ['https://faucet.example/'],
      ['https://quest.example/'],
      ['https://recent.example/']
    ]);
    expect(hapticLight).toHaveBeenCalledTimes(4);
  });

  it('draws a list section on the Settings list components: a plain group of ListRows', async () => {
    await renderLauncher();
    const section = screen.getByTestId('explore-section-helper-tools');

    const row = within(section).getAllByTestId('dapp-grid-card')[0]!;
    // `plain`: no surface of its own, rows flush on the page margin, hairlines full width.
    const group = row.parentElement!;
    expect(group).toHaveClass('[&>*]:px-0', '[&>*]:before:left-0');
    expect(group).not.toHaveClass('bg-fill');
    // Still a ListRow, with the app's url for the E2E driver.
    expect(row).toHaveAttribute('data-dapp-url', 'https://faucet.example/');
    expect(row.querySelector('[data-slot="title"]')).toHaveTextContent('Faucet');
    expect(row.querySelector('[data-slot="title"]')?.nextElementSibling).toHaveTextContent('Get testnet MIDEN tokens');
    // The row opens the app the way every navigating row says so: a chevron, no tinted pill.
    expect(within(row).queryByText('exploreOpen')).toBeNull();
    expect(row.querySelector('[data-slot="chevron"]')).not.toBeNull();
  });

  it('filters the sections by category chip, with a selection haptic only when the choice changes', async () => {
    await renderLauncher();

    expect(screen.getByTestId('explore-chip-all')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('explore-chip-all'));
    expect(hapticSelection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('explore-chip-arcade'));
    expect(hapticSelection).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('explore-chip-arcade')).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(screen.getByTestId('arcade-landing')).toBeInTheDocument());
    expect(screen.getByTestId('arcade-quick-actions')).toBeInTheDocument();
    expect(sectionIds()).toEqual([]);

    fireEvent.click(screen.getByTestId('explore-chip-finance'));
    // Finance's featured cards sit under its hero, above the list.
    await waitFor(() => expect(sectionIds()).toEqual(['featured', 'helper-tools']));
  });

  it('shows "Coming soon to Bread" for a category with nothing in it yet', async () => {
    await renderLauncher();

    fireEvent.click(screen.getByTestId('explore-chip-others'));
    const empty = await screen.findByTestId('explore-empty');
    expect(empty).toHaveTextContent('exploreComingSoonTitle');
    expect(empty).toHaveTextContent('exploreComingSoonDescription');
    await waitFor(() => expect(sectionIds()).toEqual([]));

    fireEvent.click(screen.getByTestId('explore-chip-all'));
    await waitFor(() => expect(screen.queryByTestId('explore-empty')).not.toBeInTheDocument());
    expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games', 'recents']);
  });

  // Recents arrive from a promise that resolves after mount. If the first reveal ends on the first
  // commit, the last section on the page rises at index 0 - ahead of every section above it.
  it('gives a late-arriving section its place in the first reveal, not the front', async () => {
    render(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});

    const indexOf = (id: string) =>
      Number(screen.getByTestId(`explore-section-${id}`).getAttribute('data-reveal-index'));

    expect(indexOf('recents')).toBeGreaterThan(indexOf('featured'));
    expect(indexOf('recents')).toBeGreaterThan(indexOf('helper-tools'));
  });

  // The launcher unmounts while a dApp is in the foreground and mounts again on the way back, so the
  // reveal has already played this session. A section arriving late on that return is not part of a
  // reveal that is not happening: it must not wait its turn behind sections that never animated.
  it('gives a late-arriving section no stagger once the reveal has already played', async () => {
    markRevealed();
    render(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});

    expect(screen.getByTestId('explore-section-recents')).toHaveAttribute('data-reveal-index', '0');
    expect(screen.getByTestId('explore-section-featured')).toHaveAttribute('data-reveal-index', '0');
  });

  // Finance draws a different page, so the chip swaps the whole page in, top to bottom: the hero
  // first (0), then its sections in order.
  it('reveals the Finance page section by section, after its hero, when the chip swaps it in', async () => {
    render(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});

    await act(async () => {
      fireEvent.click(screen.getByTestId('explore-chip-finance'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('explore-finance-hero')).toBeInTheDocument();
      expect(screen.getAllByTestId('explore-section-featured')).toHaveLength(1);
    });
    expect(screen.getByTestId('explore-section-featured')).toHaveAttribute('data-reveal-index', '1');
    expect(screen.getByTestId('explore-section-helper-tools')).toHaveAttribute('data-reveal-index', '2');
  });

  // The hero's two lines scale with the wallet pane, not the window: on desktop and the full-page
  // extension the pane stops at 600px while the window keeps growing.
  it('sizes the Finance hero text from its container, not the viewport', async () => {
    render(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByTestId('explore-chip-finance'));
    });

    const hero = await screen.findByTestId('explore-finance-hero');
    expect(hero).toHaveClass('@container');
    const title = hero.querySelector('h2')!;
    const description = title.nextElementSibling!;
    for (const line of [title, description]) {
      expect(line.className).toMatch(/text-\[length:calc\([\d.]+cqw/);
      expect(line.className).not.toMatch(/\d+vw/);
    }
  });

  // A swap is judged against the page shown just before it: Explore opened on Finance still rises when
  // the user comes back to Finance from the list page.
  it('reveals Finance again when it returns to it from the list page it opened away from', async () => {
    const { rerender } = render(<DappLauncher onOpen={jest.fn()} requestedFilter="finance" />);
    await act(async () => {});
    rerender(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});

    for (const chip of ['all', 'others', 'finance']) {
      await act(async () => {
        fireEvent.click(screen.getByTestId(`explore-chip-${chip}`));
      });
    }

    await waitFor(() => {
      expect(screen.getAllByTestId('explore-finance-hero')).toHaveLength(1);
      expect(screen.getAllByTestId('explore-section-featured')).toHaveLength(1);
    });
    expect(screen.getByTestId('explore-section-featured')).toHaveAttribute('data-reveal-index', '1');
    expect(screen.getByTestId('explore-section-helper-tools')).toHaveAttribute('data-reveal-index', '2');
  });

  // A section entering because the user changed a chip on the same page is answering them, not being
  // introduced, even after an earlier chip swapped the page.
  it('drops the stagger for a chip that keeps the same page', async () => {
    render(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});

    for (const chip of ['finance', 'all', 'others', 'all']) {
      await act(async () => {
        fireEvent.click(screen.getByTestId(`explore-chip-${chip}`));
      });
    }

    await waitFor(() => expect(screen.getAllByTestId('explore-section-helper-tools')).toHaveLength(1));
    expect(screen.getByTestId('explore-section-helper-tools')).toHaveAttribute('data-reveal-index', '0');
  });

  // The store decides how many recents exist (it keeps 12); Explore's Recents list renders what it is
  // given. A second cap here silently dropped two of them, under the same name as the store's.
  it('renders every recent the store keeps', async () => {
    mockRecents = Array.from({ length: 12 }, (_, i) => ({
      url: `https://recent-${i}.example/`,
      name: `Recent ${i}`,
      origin: `https://recent-${i}.example`,
      lastOpenedAt: i
    }));

    render(<DappLauncher onOpen={jest.fn()} />);
    await act(async () => {});

    expect(within(screen.getByTestId('explore-recents')).getAllByTestId('recent-dapp-row')).toHaveLength(12);
  });

  it('reveals the page on its first mount only', async () => {
    const first = render(<DappLauncher onOpen={jest.fn()} />);
    // Starts below its place, transparent.
    expect(screen.getByTestId('explore-section-featured').style.opacity).toBe('0');
    expect(screen.getByTestId('explore-section-featured').style.transform).toContain('translateY(12px)');
    await act(async () => {});
    first.unmount();

    // Back from a dApp: the launcher mounts again, without a reveal.
    render(<DappLauncher onOpen={jest.fn()} />);
    expect(screen.getByTestId('explore-section-featured').style.opacity).not.toBe('0');
    expect(screen.getByTestId('explore-section-featured').style.transform).not.toContain('translateY');
    await act(async () => {});
  });

  it('does not reveal under reduced motion', async () => {
    mockReduce = true;
    render(<DappLauncher onOpen={jest.fn()} />);

    expect(screen.getByTestId('explore-section-featured').style.opacity).not.toBe('0');
    expect(screen.getByTestId('explore-section-featured').style.transform).not.toContain('translateY');
    await act(async () => {});
  });

  it('draws the text in the language the page renders in, else in English', async () => {
    mockLanguage = 'de';
    await renderLauncher();
    expect(screen.getByRole('heading', { level: 2, name: 'Empfohlen' })).toBeInTheDocument();
    const section = screen.getByTestId('explore-section-helper-tools');
    expect(within(section).getByRole('button', { name: 'Forkchoice Faucet' })).toHaveTextContent(
      'Testnet-Token für Swaps erhalten'
    );
    expect(within(section).getByRole('button', { name: 'Faucet' })).toHaveTextContent('Get testnet MIDEN tokens');
  });

  it('reads English when i18next has resolved no language yet', async () => {
    mockLanguage = undefined;
    await renderLauncher();
    expect(screen.getByRole('heading', { level: 2, name: 'Featured' })).toBeInTheDocument();
  });
});

describe('DappLauncher catalog', () => {
  it("loads the effective network's catalog and draws Recents after every section of it", async () => {
    await renderLauncher();
    expect(mockInit).toHaveBeenCalledWith('testnet');
    expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games', 'recents']);
  });

  it('draws a catalog that lands while it is on screen', async () => {
    await renderLauncher();
    publishCatalog({
      ...catalog,
      version: 2,
      sections: [{ id: 'games', kind: 'list', title: { en: 'Games' }, itemIds: ['quest'] }]
    });
    await waitFor(() => expect(sectionIds()).toEqual(['games', 'recents']));
  });

  it('shows Recents alone on a network with no catalog, and the empty state with no recents either', async () => {
    mockCatalog = null;
    const first = await renderLauncher();
    expect(sectionIds()).toEqual(['recents']);
    first.unmount();
    mockRecents = [];
    await renderLauncher();
    expect(screen.getByTestId('explore-empty')).toHaveTextContent('exploreComingSoonTitle');
  });

  it("draws neither sections nor the empty state while the network's catalog is pending", async () => {
    mockCatalog = undefined;
    mockRecents = [];
    await renderLauncher();
    expect(screen.queryByTestId('explore-empty')).toBeNull();
    expect(sectionIds()).toEqual([]);
  });

  it('hides exchange items where the build ships without swap', async () => {
    mockSwapEnabled = false;
    mockCatalog = {
      ...catalog,
      items: catalog.items.map(item => (item.id === 'quest' ? { ...item, isExchange: true } : item))
    };
    await renderLauncher();
    expect(sectionIds()).toEqual(['featured', 'helper-tools', 'recents']);
  });

  it('searches the text as drawn', async () => {
    mockLanguage = 'de';
    await renderLauncher();
    fireEvent.click(screen.getByTestId('explore-search-toggle'));
    const input = await screen.findByTestId('dapp-hero-search');
    fireEvent.change(input, { target: { value: 'erhalten' } });
    await waitFor(() => expect(sectionIds()).toEqual(['search-results']));
    // Words of the English tagline the German one replaces.
    fireEvent.change(input, { target: { value: 'tokens for' } });
    expect(await screen.findByTestId('explore-empty')).toHaveTextContent('exploreNoResultsTitle');
  });
});

describe('DappLauncher header search', () => {
  const field = () => screen.queryByTestId('dapp-hero-search');

  async function openSearch() {
    fireEvent.click(screen.getByTestId('explore-search-toggle'));
    return screen.findByTestId('dapp-hero-search');
  }

  it('opens from the header icon into a focused URL field, and closes and clears on a second tap', async () => {
    await renderLauncher();
    const toggle = screen.getByTestId('explore-search-toggle');
    expect(toggle).toHaveAccessibleName('exploreSearch');

    const input = await openSearch();
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('inputmode', 'url');
    expect(input).toHaveAttribute('enterkeyhint', 'go');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('tab-header-search')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'quest' } });
    fireEvent.click(toggle);
    await waitFor(() => expect(field()).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { level: 1, name: 'explore' })).toBeInTheDocument();

    // Reopened, the query is gone.
    expect(await openSearch()).toHaveValue('');
  });

  it('closes on Escape and on back', async () => {
    await renderLauncher();

    fireEvent.keyDown(await openSearch(), { key: 'Escape' });
    await waitFor(() => expect(field()).not.toBeInTheDocument());

    const input = await openSearch();
    fireEvent.change(input, { target: { value: 'quest' } });
    let handled: boolean | void = false;
    act(() => {
      handled = mockBackHandler?.();
    });
    expect(handled).toBe(true);
    await waitFor(() => expect(field()).not.toBeInTheDocument());
    await waitFor(() => expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games', 'recents']));

    // Closed, back is not the search's to take.
    expect(mockBackHandler?.()).toBe(false);
  });

  it('collapses the sections into one results list as you type, and says so when nothing matches', async () => {
    await renderLauncher();
    const input = await openSearch();

    fireEvent.change(input, { target: { value: 'faucet' } });
    await waitFor(() => expect(sectionIds()).toEqual(['search-results']));
    const results = screen.getByTestId('explore-section-search-results');
    expect(within(results).getByRole('heading', { level: 2, name: 'exploreResults' })).toBeInTheDocument();
    expect(
      within(results)
        .getAllByTestId('dapp-grid-card')
        .map(el => el.getAttribute('data-dapp-url'))
    ).toEqual(['https://faucet.example/', 'https://forkchoice.example/']);

    fireEvent.change(input, { target: { value: 'zzz' } });
    const empty = await screen.findByTestId('explore-empty');
    expect(empty).toHaveTextContent('exploreNoResultsTitle');
    expect(empty).toHaveTextContent('exploreNoResultsDescription');

    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(sectionIds()).toEqual(['featured', 'helper-tools', 'games', 'recents']));
  });

  it('opens a typed or pasted URL in the browser on Enter, with a tap haptic', async () => {
    const { onOpen } = await renderLauncher();
    const input = await openSearch();

    jest.mocked(hapticLight).mockClear();
    fireEvent.change(input, { target: { value: 'app.zoroswap.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith('https://app.zoroswap.com');
    expect(hapticLight).toHaveBeenCalledTimes(1);

    const pastedInput = await openSearch();
    jest.mocked(hapticLight).mockClear();
    fireEvent.change(pastedInput, { target: { value: 'http://localhost:4173/alpha' } });
    fireEvent.keyDown(pastedInput, { key: 'Enter' });
    expect(onOpen).toHaveBeenLastCalledWith('http://localhost:4173/alpha');
    expect(hapticLight).toHaveBeenCalledTimes(1);
  });

  it('shows Recents after opening a submitted URL without replacing the launcher', async () => {
    await renderLauncher();
    const launcher = screen.getByTestId('explore-launcher');
    launcher.scrollTop = 124;
    const input = await openSearch();

    fireEvent.change(input, { target: { value: 'https://recent.example/' } });
    await waitFor(() => expect(screen.queryByTestId('explore-recents')).not.toBeInTheDocument());
    fireEvent.keyDown(input, { key: 'Enter' });

    const recents = await screen.findByTestId('explore-recents');
    await waitFor(() => expect(within(recents).getByRole('button', { name: 'Recent' })).toBeVisible());
    await waitFor(() => expect(screen.queryByTestId('dapp-hero-search')).not.toBeInTheDocument());
    expect(screen.getByTestId('explore-launcher')).toBe(launcher);
    expect(launcher.scrollTop).toBe(124);
  });

  it('opens the first match for a name on Enter, and does nothing for an empty query', async () => {
    const { onOpen } = await renderLauncher();
    const input = await openSearch();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: 'quest' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith('https://quest.example/');
  });
});

it('retains the actual launcher and its query, category and scroll through active play', async () => {
  mockBrowserMode = 'launcher';
  const view = render(<BrowserScreen />);
  await act(async () => {});
  fireEvent.click(screen.getByTestId('explore-chip-arcade'));
  fireEvent.click(screen.getByTestId('explore-search-toggle'));
  const search = screen.getByTestId('dapp-hero-search');
  fireEvent.change(search, { target: { value: 'Quest' } });
  const launcher = screen.getByTestId('explore-launcher');
  launcher.scrollTop = 124;
  search.focus();
  mockBrowserMode = 'active';
  view.rerender(<BrowserScreen />);
  expect(screen.queryByTestId('explore-launcher')).toBe(launcher);
  expect(launcher).not.toBeVisible();
  expect(mockBackHandler).toBeNull();
  expect(document.activeElement).not.toBe(search);
  mockBrowserMode = 'launcher';
  view.rerender(<BrowserScreen />);
  expect(screen.getByTestId('explore-launcher')).toBe(launcher);
  expect(search).toHaveValue('Quest');
  expect(screen.getByTestId('explore-chip-arcade')).toHaveAttribute('aria-checked', 'true');
  expect(launcher.scrollTop).toBe(124);
  await act(async () => {});
});

it('refreshes recents when the retained launcher becomes active again', async () => {
  mockBrowserMode = 'launcher';
  const view = render(<BrowserScreen />);
  await act(async () => {});
  const launcher = screen.getByTestId('explore-launcher');
  mockBrowserMode = 'active';
  view.rerender(<BrowserScreen />);
  mockRecents = [{ ...recent, name: 'New recent', url: 'https://new.example/' }];
  mockBrowserMode = 'launcher';
  view.rerender(<BrowserScreen />);
  await act(async () => {});
  expect(screen.getByTestId('explore-launcher')).toBe(launcher);
  await waitFor(() =>
    expect(within(screen.getByTestId('explore-recents')).getByRole('button', { name: 'New recent' })).toBeVisible()
  );
});

describe('DappLauncher — Predictions Explore integration', () => {
  beforeEach(() => {
    mockCanOpenPredictions = false;
    mockPredictionsCloseOnly = false;
    mockNavigate.mockClear();
  });

  it('shows PredictionsExploreCard on All/Finance, suppresses empty state on search, and navigates on Enter', async () => {
    mockCanOpenPredictions = true;
    mockCatalog = {
      ...catalog,
      items: [],
      sections: []
    };

    render(<DappLauncher onOpen={jest.fn()} />);
    await waitFor(() => expect(screen.getByTestId('predictions-explore-card')).toBeInTheDocument());
    expect(screen.queryByTestId('explore-empty')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('explore-search-toggle'));
    const input = screen.getByTestId('dapp-hero-search');
    fireEvent.change(input, { target: { value: 'predictions' } });
    await waitFor(() => expect(screen.getByTestId('predictions-explore-card')).toBeInTheDocument());
    expect(screen.queryByTestId('explore-empty')).not.toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mockNavigate).toHaveBeenCalledWith('/predictions');
  });
});
