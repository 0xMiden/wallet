import React from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { fireEvent, act, render, screen, within } from '@testing-library/react';

import type { AccountScope } from 'lib/miden-chain/account-scope';
import { useRewardsStore } from 'lib/rewards/store';
import { WalletStatus, type WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import { CommandHeader } from './CommandHeader';

const personal: WalletAccount = {
  publicKey: 'wallet-account-a-private-identity',
  name: 'Personal savings',
  isPublic: false,
  type: WalletType.OnChain,
  hdIndex: 0,
  authScheme: 'ecdsa'
};
const work: WalletAccount = { ...personal, publicKey: 'wallet-account-b-private-identity', name: 'Work wallet' };
const personalScope: AccountScope = {
  accountId: personal.publicKey,
  network: 'testnet',
  rpcUrl: 'https://test.rpc.private'
};
const workScope: AccountScope = { accountId: work.publicKey, network: 'devnet', rpcUrl: 'https://dev.rpc.private' };
const networks = [
  { id: 'testnet', name: 'Testnet', rpcBaseURL: 'https://test.rpc.private', autoSync: true },
  { id: 'devnet', name: 'Devnet', rpcBaseURL: 'https://dev.rpc.private', autoSync: true }
];
let effectiveNetwork = 'testnet';
let effectiveRpc = 'https://test.rpc.private';
let mockCustomEndpointOverride = false;
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => effectiveNetwork,
  getEffectiveRpcUrl: () => effectiveRpc,
  getActiveOverride: () => (mockCustomEndpointOverride ? { rpcUrl: 'https://custom.rpc' } : null),
  hasCustomEndpointOverride: (override: unknown) => Boolean(override)
}));
jest.mock('lib/miden/front/storage', () => ({
  usePassiveStorage: (_key: string, defaultValue: string) => [defaultValue, jest.fn()]
}));
let mockRewardsEnabled = true;
let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));
jest.mock('lib/remote-config/runtime', () => ({
  subscribeBridgeConfig: (listener: () => void) => {
    const set = mockBridgeConfigListeners;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }
}));
const mockBridgeConfigListeners = new Set<() => void>();
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => ({
    status: 'ready',
    network: effectiveNetwork,
    config: { rewards: { enabled: mockRewardsEnabled } }
  })
}));
let mockHasUnreadActivity = false;
jest.mock('app/hooks/useHasUnreadActivity', () => ({
  useHasUnreadActivity: () => mockHasUnreadActivity
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  mockHasUnreadActivity = false;
  effectiveNetwork = 'testnet';
  effectiveRpc = 'https://test.rpc.private';
  mockCustomEndpointOverride = false;
  mockRewardsEnabled = true;
  mockBridgeConfigListeners.clear();
  useWalletStore.setState({
    status: WalletStatus.Ready,
    currentAccount: personal,
    networks,
    selectedNetworkId: 'testnet'
  });
});

afterEach(() => {
  mockRewardsUiEnabled = false;
  useWalletStore.setState({ currentAccount: null, networks: [], selectedNetworkId: null });
  useRewardsStore.getState().resetMemory();
});

it('names the current wallet account and effective network in the pinned header without exposing addresses or endpoints', () => {
  render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );
  const header = screen.getByRole('banner');
  expect(within(header).getByText('Personal savings')).toBeVisible();
  expect(within(header).getByText('Testnet')).toBeVisible();
  expect(header.outerHTML).not.toContain(personal.publicKey);
  expect(header.outerHTML).not.toContain(effectiveRpc);
});

it('replaces the old account and stale stored network when the effective scope changes', () => {
  const view = render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );
  expect(within(screen.getByRole('banner')).getByText('Personal savings')).toBeVisible();
  act(() => {
    effectiveNetwork = 'devnet';
    effectiveRpc = 'https://dev.rpc.private';
    useWalletStore.setState({ currentAccount: work });
  });
  const header = screen.getByRole('banner');
  expect(header.outerHTML).not.toContain(personal.name);
  expect(header.outerHTML).not.toContain('Testnet');
  expect(within(header).queryByText('Work wallet')).not.toBeInTheDocument();
  view.rerender(
    <Dialog.Root>
      <CommandHeader scope={workScope} />
    </Dialog.Root>
  );
  expect(within(header).getByText('Work wallet')).toBeVisible();
  expect(within(header).getByText('Devnet')).toBeVisible();
  expect(header.outerHTML).not.toContain(personal.name);
  expect(header.outerHTML).not.toContain('Testnet');
  expect(header.outerHTML).not.toContain(work.publicKey);
  expect(header.outerHTML).not.toContain(effectiveRpc);
});

it('withholds account and network labels when the effective RPC changes within the same network', () => {
  render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );
  expect(within(screen.getByRole('banner')).getByText('Personal savings')).toBeVisible();
  act(() => {
    effectiveRpc = 'https://other.rpc.private';
    mockBridgeConfigListeners.forEach(listener => listener());
  });
  const header = screen.getByRole('banner');
  expect(header.outerHTML).not.toContain(personal.name);
  expect(header.outerHTML).not.toContain('Testnet');
  expect(header.outerHTML).not.toContain(effectiveRpc);
});

it('withholds the previous identity while the wallet is no longer ready', () => {
  render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );
  expect(within(screen.getByRole('banner')).getByText('Personal savings')).toBeVisible();
  act(() => useWalletStore.setState({ status: WalletStatus.Locked }));
  const header = screen.getByRole('banner');
  expect(header.outerHTML).not.toContain(personal.name);
  expect(header.outerHTML).not.toContain('Testnet');
});

it('keeps the Home target large enough and returns to Home', () => {
  render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );

  const home = screen.getByRole('button', { name: 'appName' });
  expect(home).toHaveClass('min-h-11');
  fireEvent.click(home);
  expect(navigate).toHaveBeenCalledWith('/');
});

it('renders the top-right Activity button with unread badge and navigates to /history', () => {
  mockHasUnreadActivity = true;
  render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );

  const btn = screen.getByTestId('command-activity-button');
  expect(btn).toHaveAttribute('aria-label', 'activity, activityUnread');
  expect(btn).toHaveClass('h-11', 'w-11', 'bg-fill');
  expect(btn).not.toHaveClass('-mx-2.5');
  expect(screen.getByRole('button', { name: 'commandSearch' })).toHaveClass('h-11', 'w-11', 'bg-fill');
  expect(screen.getByTestId('command-activity-unread')).toBeInTheDocument();

  fireEvent.click(btn);
  expect(navigate).toHaveBeenCalledWith('/history');
});

it('hides command-rewards-pill by default even on hydrated Mainnet when Rewards UI flag is disabled', () => {
  effectiveNetwork = 'mainnet';
  effectiveRpc = 'https://rpc.mainnet.miden.io';
  const mainnetScope: AccountScope = {
    accountId: personal.publicKey,
    network: 'mainnet',
    rpcUrl: 'https://rpc.mainnet.miden.io'
  };
  useWalletStore.setState({
    status: WalletStatus.Ready,
    currentAccount: personal,
    networks: [{ id: 'mainnet', name: 'Mainnet', rpcBaseURL: 'https://rpc.mainnet.miden.io', autoSync: true }],
    selectedNetworkId: 'mainnet'
  });
  useRewardsStore.setState({
    isHydrated: true,
    state: { tierId: 'silver', totalPoints: 2500 } as any,
    quests: []
  });

  render(
    <Dialog.Root>
      <CommandHeader scope={mainnetScope} />
    </Dialog.Root>
  );

  expect(screen.queryByTestId('command-rewards-pill')).toBeNull();
});

it('gates command-rewards-pill on Mainnet + rewards store hydration without flashing Starter early', () => {
  mockRewardsUiEnabled = true;
  try {
    effectiveNetwork = 'mainnet';
    effectiveRpc = 'https://rpc.mainnet.miden.io';
    const mainnetScope: AccountScope = {
      accountId: personal.publicKey,
      network: 'mainnet',
      rpcUrl: 'https://rpc.mainnet.miden.io'
    };
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: personal,
      networks: [{ id: 'mainnet', name: 'Mainnet', rpcBaseURL: 'https://rpc.mainnet.miden.io', autoSync: true }],
      selectedNetworkId: 'mainnet'
    });
    useRewardsStore.setState({ isHydrated: false, state: null, quests: [] });

    const { rerender } = render(
      <Dialog.Root>
        <CommandHeader scope={mainnetScope} />
      </Dialog.Root>
    );

    expect(screen.queryByTestId('command-rewards-pill')).toBeNull();

    act(() => {
      useRewardsStore.setState({
        isHydrated: true,
        state: { tierId: 'silver', totalPoints: 2500 } as any,
        quests: []
      });
    });

    const pill = screen.getByTestId('command-rewards-pill');
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveTextContent('rewardsTitleSilver');

    // Hydrated + ready config + matching identity on non-Mainnet still keeps the pill absent.
    effectiveNetwork = 'testnet';
    effectiveRpc = 'https://test.rpc.private';
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: personal,
      networks,
      selectedNetworkId: 'testnet'
    });
    rerender(
      <Dialog.Root>
        <CommandHeader scope={personalScope} />
      </Dialog.Root>
    );
    expect(screen.queryByTestId('command-rewards-pill')).toBeNull();
  } finally {
    mockRewardsUiEnabled = false;
  }
});

it('hides command-rewards-pill after hydration when rewards are disabled or a custom endpoint override is active', () => {
  mockRewardsUiEnabled = true;
  try {
    effectiveNetwork = 'mainnet';
    effectiveRpc = 'https://rpc.mainnet.miden.io';
    const mainnetScope: AccountScope = {
      accountId: personal.publicKey,
      network: 'mainnet',
      rpcUrl: 'https://rpc.mainnet.miden.io'
    };
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: personal,
      networks: [{ id: 'mainnet', name: 'Mainnet', rpcBaseURL: 'https://rpc.mainnet.miden.io', autoSync: true }],
      selectedNetworkId: 'mainnet'
    });
    useRewardsStore.setState({
      isHydrated: true,
      state: { tierId: 'silver', totalPoints: 2500 } as any,
      quests: []
    });

    const { rerender } = render(
      <Dialog.Root>
        <CommandHeader scope={mainnetScope} />
      </Dialog.Root>
    );
    expect(screen.getByTestId('command-rewards-pill')).toBeInTheDocument();

    mockRewardsEnabled = false;
    rerender(
      <Dialog.Root>
        <CommandHeader scope={mainnetScope} />
      </Dialog.Root>
    );
    expect(screen.queryByTestId('command-rewards-pill')).toBeNull();

    mockRewardsEnabled = true;
    mockCustomEndpointOverride = true;
    rerender(
      <Dialog.Root>
        <CommandHeader scope={mainnetScope} />
      </Dialog.Root>
    );
    expect(screen.queryByTestId('command-rewards-pill')).toBeNull();
  } finally {
    mockRewardsUiEnabled = false;
  }
});

it('renders the top-right Alerts bell and navigates to /alerts', () => {
  render(
    <Dialog.Root>
      <CommandHeader scope={personalScope} />
    </Dialog.Root>
  );

  const bellBtn = screen.getByTestId('home-alerts-bell');
  expect(bellBtn).toBeInTheDocument();

  fireEvent.click(bellBtn);
  expect(navigate).toHaveBeenCalledWith('/alerts', undefined, undefined);
});
