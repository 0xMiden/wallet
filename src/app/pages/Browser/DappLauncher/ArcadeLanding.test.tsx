import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import { ARCADE_ACTIVITY_PATH, ARCADE_COINS_PATH } from 'lib/arcade';
import type { ExploreView } from 'lib/dapp-browser/explore-catalog';
import { navigate } from 'lib/woozie';

import { ArcadeLanding } from './ArcadeLanding';

let mockArcadeNetworkId = 'mainnet';
let mockArcadeCustomOverride = false;
let mockArcadeRewardsEnabled: boolean | null = null;
let mockRewardsUiEnabled = false;

jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));

jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    getActiveOverride: () =>
      mockArcadeCustomOverride
        ? {
            rpcUrl: 'https://custom.example',
            proverUrl: '',
            noteTransportUrl: '',
            faucetUrl: '',
            faucetApiUrl: '',
            explorerUrl: '',
            guardianUrl: '',
            allowNoGuardian: false,
            networkName: 'mainnet',
            presetName: 'custom'
          }
        : null
  };
});
jest.mock('lib/remote-config/values', () => {
  const actual = jest.requireActual('lib/remote-config/values');
  return {
    ...actual,
    selectRewardsConfig: (snapshot: unknown) =>
      mockArcadeRewardsEnabled === null ? actual.selectRewardsConfig(snapshot) : { enabled: mockArcadeRewardsEnabled }
  };
});

jest.mock('lib/miden/front', () => ({
  useNetwork: () => ({
    id: mockArcadeNetworkId,
    name: mockArcadeNetworkId === 'mainnet' ? 'Mainnet' : 'Testnet'
  })
}));

const originalResizeObserver = globalThis.ResizeObserver;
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
beforeEach(() => {
  mockArcadeNetworkId = 'mainnet';
  mockArcadeCustomOverride = false;
  mockArcadeRewardsEnabled = null;
  mockRewardsUiEnabled = false;
  jest.clearAllMocks();
});

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DrawerDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <footer>{children}</footer>
}));

const catalog: ExploreView = {
  items: [
    {
      id: 'game',
      name: 'A real game',
      tagline: 'An actual description',
      url: 'https://game.example/',
      category: 'games',
      isExchange: false
    }
  ],
  sections: [{ id: 'games', title: 'Games', kind: 'list', itemIds: ['game'] }]
};

it('keeps discovery focused on featured games, Coins/Activity shortcuts and suggested games', () => {
  render(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
  const children = screen.getByTestId('arcade-landing').children;
  expect(screen.queryByTestId('arcade-allowance')).toBeNull();
  expect(children[0]).toHaveAttribute('data-testid', 'arcade-featured');
  expect(children[1]).toHaveAttribute('data-testid', 'arcade-quick-actions');
  expect(children[2]).toHaveAttribute('data-testid', 'arcade-game-list');
  const actions = within(screen.getByTestId('arcade-quick-actions')).getAllByRole('button');
  expect(actions.map(button => button.textContent)).toEqual(['arcadeCoinsShort', 'arcadeActivityShort']);
  actions.forEach(button => fireEvent.click(button));
  expect(jest.mocked(navigate).mock.calls.map(call => call[0])).toEqual([ARCADE_COINS_PATH, ARCADE_ACTIVITY_PATH]);
  expect(screen.getAllByTestId('arcade-featured-game')).toHaveLength(1);
});

it('opens details without launching, and launches only on the explicit Open game action', () => {
  const onOpen = jest.fn();
  render(<ArcadeLanding catalog={catalog} pending={false} onOpen={onOpen} />);
  fireEvent.click(screen.getByRole('button', { name: 'arcadeDetails' }));
  expect(onOpen).not.toHaveBeenCalled();
  const details = screen.getByRole('dialog');
  expect(details).toHaveTextContent('An actual description');
  expect(details).toHaveTextContent('game.example');
  expect(details).toHaveTextContent('arcadeOpeningNotice');
  fireEvent.click(within(details).getByRole('button', { name: 'arcadeOpenGame' }));
  expect(onOpen).toHaveBeenCalledWith('https://game.example/');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('uses the shared paging carousel when the catalog publishes multiple featured games', () => {
  const second = { ...catalog.items[0]!, id: 'second', name: 'Second real game', url: 'https://second.example/' };
  render(
    <ArcadeLanding
      catalog={{
        items: [...catalog.items, second],
        sections: [{ id: 'featured', title: 'Featured', kind: 'featured', itemIds: ['game', 'second'] }]
      }}
      pending={false}
      onOpen={jest.fn()}
    />
  );
  expect(screen.getAllByTestId('arcade-featured-game')).toHaveLength(2);
  const dots = within(screen.getByTestId('arcade-featured')).getAllByRole('button', { name: /Show prompt/ });
  expect(dots).toHaveLength(2);
  fireEvent.click(dots[1]!);
});

it('launches the current configured URL, including after a catalog refresh with details open', () => {
  const onOpen = jest.fn();
  const { rerender } = render(<ArcadeLanding catalog={catalog} pending={false} onOpen={onOpen} />);
  fireEvent.click(screen.getByRole('button', { name: 'arcadeDetails' }));
  const updatedUrl = 'https://updated-game.example/play?source=bread#start';
  const refreshed = { ...catalog, items: catalog.items.map(item => ({ ...item, url: updatedUrl })) };
  rerender(<ArcadeLanding catalog={refreshed} pending={false} onOpen={onOpen} />);
  const details = screen.getByRole('dialog');
  expect(details).toHaveTextContent('updated-game.example');
  fireEvent.click(within(details).getByRole('button', { name: 'arcadeOpenGame' }));
  expect(onOpen).toHaveBeenCalledWith(updatedUrl);
  expect(onOpen).not.toHaveBeenCalledWith(catalog.items[0]?.url);
});

it('removes details when the catalog changes and shows loading before an empty state', () => {
  const onOpen = jest.fn();
  const { rerender } = render(<ArcadeLanding catalog={catalog} pending={false} onOpen={onOpen} />);
  fireEvent.click(screen.getByRole('button', { name: 'A real game' }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  rerender(<ArcadeLanding catalog={{ items: [], sections: [] }} pending onOpen={onOpen} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('loading');
  expect(screen.queryByText('arcadeNoGames')).toBeNull();
  rerender(<ArcadeLanding catalog={{ items: [], sections: [] }} pending={false} onOpen={onOpen} />);
  expect(screen.getByText('arcadeNoGames')).toBeInTheDocument();
  expect(onOpen).not.toHaveBeenCalled();
});

it('hides ArcadeQuestStrip by default when Rewards UI flag is disabled', () => {
  const { useRewardsStore } = jest.requireActual('lib/rewards/store');
  useRewardsStore.setState({
    isHydrated: true,
    quests: [
      {
        id: 'eco-arcade',
        category: 'ecosystem',
        periodKey: 'season-1',
        titleKey: 'rewardsQuestEcosystemArcadeTitle',
        descriptionKey: 'rewardsQuestEcosystemArcadeDesc',
        points: 50,
        current: 0,
        target: 1,
        completed: false,
        claimed: false,
        actionTarget: 'arcade',
        actionRoute: '/arcade'
      }
    ]
  });

  try {
    render(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
    expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
  } finally {
    useRewardsStore.setState({ isHydrated: false, quests: [] });
  }
});

it('appends ArcadeQuestStrip after arcade-game-list strictly when an active Arcade quest exists', () => {
  mockRewardsUiEnabled = true;
  const { useRewardsStore } = jest.requireActual('lib/rewards/store');
  useRewardsStore.setState({
    isHydrated: true,
    quests: [
      {
        id: 'eco-arcade',
        category: 'ecosystem',
        periodKey: 'season-1',
        titleKey: 'rewardsQuestEcosystemArcadeTitle',
        descriptionKey: 'rewardsQuestEcosystemArcadeDesc',
        points: 50,
        current: 0,
        target: 1,
        completed: false,
        claimed: false,
        actionTarget: 'arcade',
        actionRoute: '/arcade'
      }
    ]
  });

  try {
    const { rerender } = render(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
    const children = screen.getByTestId('arcade-landing').children;
    expect(children[0]).toHaveAttribute('data-testid', 'arcade-featured');
    expect(children[1]).toHaveAttribute('data-testid', 'arcade-quick-actions');
    expect(children[2]).toHaveAttribute('data-testid', 'arcade-game-list');
    expect(children[3]).toHaveAttribute('data-testid', 'arcade-quest-strip');
    fireEvent.click(screen.getByTestId('arcade-quest-strip'));
    expect(navigate).toHaveBeenCalledWith('/rewards/quests');

    mockArcadeNetworkId = 'testnet';
    rerender(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
    expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();

    mockArcadeNetworkId = 'mainnet';
    mockArcadeCustomOverride = true;
    rerender(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
    expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
    mockArcadeCustomOverride = false;

    mockArcadeRewardsEnabled = false;
    rerender(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
    expect(screen.queryByTestId('arcade-quest-strip')).toBeNull();
    mockArcadeRewardsEnabled = null;

    rerender(<ArcadeLanding catalog={catalog} pending={false} onOpen={jest.fn()} />);
    expect(screen.getByTestId('arcade-quest-strip')).toBeInTheDocument();
  } finally {
    mockRewardsUiEnabled = false;
    useRewardsStore.setState({ isHydrated: false, quests: [] });
  }
});

it('loads remote game icons via img with anonymous CORS and no-referrer instead of CSS backgroundImage', () => {
  const remoteCatalog: ExploreView = {
    ...catalog,
    items: [
      {
        ...catalog.items[0]!,
        icon: 'https://raw.githubusercontent.com/0xMiden/wallet-explore/main/icons/game.png'
      }
    ]
  };
  const { container } = render(<ArcadeLanding catalog={remoteCatalog} pending={false} onOpen={jest.fn()} />);
  expect(container.querySelector('[style*="background-image"]')).toBeNull();
  const imgs = Array.from(container.querySelectorAll('img')).filter(img =>
    img.getAttribute('src')?.startsWith('https://')
  );
  expect(imgs.length).toBeGreaterThanOrEqual(4);
  for (const img of imgs) {
    expect(img).toHaveAttribute('crossorigin', 'anonymous');
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
  }

  fireEvent.error(imgs[0]!);
  const remainingImgs = screen.getByTestId('arcade-open-game').querySelectorAll('img');
  expect(remainingImgs).toHaveLength(2);
  fireEvent.error(remainingImgs[1]!);
  expect(screen.getByTestId('arcade-open-game').querySelectorAll('img')).toHaveLength(0);
  expect(within(screen.getByTestId('arcade-open-game')).getAllByText('A').length).toBeGreaterThanOrEqual(2);

  const recoveredCatalog: ExploreView = {
    ...catalog,
    items: [
      {
        ...catalog.items[0]!,
        icon: 'https://raw.githubusercontent.com/0xMiden/wallet-explore/main/icons/game-v2.png'
      }
    ]
  };
  const { rerender, container: heroContainer } = render(
    <ArcadeLanding catalog={remoteCatalog} pending={false} onOpen={jest.fn()} />
  );
  const heroImgs = Array.from(heroContainer.querySelectorAll('img')).filter(img =>
    img.getAttribute('src')?.startsWith('https://')
  );
  fireEvent.error(heroImgs[1]!);
  expect(heroImgs[1]).not.toBeInTheDocument();
  rerender(<ArcadeLanding catalog={recoveredCatalog} pending={false} onOpen={jest.fn()} />);
  const v2Imgs = Array.from(heroContainer.querySelectorAll('img')).filter(img =>
    img.getAttribute('src')?.includes('game-v2.png')
  );
  expect(v2Imgs).toHaveLength(6);
  const recoveredHeroImgs = Array.from(within(heroContainer).getByTestId('arcade-open-game').querySelectorAll('img'));
  expect(recoveredHeroImgs).toHaveLength(4);
  for (const img of recoveredHeroImgs) {
    expect(img).toHaveAttribute(
      'src',
      'https://raw.githubusercontent.com/0xMiden/wallet-explore/main/icons/game-v2.png'
    );
  }
});
