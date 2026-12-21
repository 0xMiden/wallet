import React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import { useRewardsStore } from 'lib/rewards/store';
import { navigate } from 'lib/woozie';

import Me from './Me';

// The root __mocks__ makes truncateAddress the identity; the address chip's shortening is what is tested here.
jest.unmock('utils/string');
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values
        ? `${key}(${Object.entries(values)
            .map(([name, value]) => `${name}=${value}`)
            .join(',')})`
        : key
  })
}));
let mockEarned: string[] = [];
let mockUnreadBadges = false;
let mockPublicKey = '0x1234567890123456789012345678901234567890';
let mockNetworkId = 'testnet';
let mockMeCustomOverride = false;
let mockMeRewardsEnabled: boolean | null = null;
let mockRewardsUiEnabled = false;
let mockBurnerShieldEnabled = false;

jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));

jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));

jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual('lib/miden-chain/effective-endpoints');
  return {
    ...actual,
    getActiveOverride: () =>
      mockMeCustomOverride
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
      mockMeRewardsEnabled === null ? actual.selectRewardsConfig(snapshot) : { enabled: mockMeRewardsEnabled }
  };
});
jest.mock('lib/badges/useWalletBadges', () => ({
  useWalletBadges: () => mockEarned,
  useHasUnreadBadges: () => mockUnreadBadges
}));
jest.mock('./Settings', () => ({
  __esModule: true,
  default: () => <div data-testid="original-settings" />
}));
jest.mock('lib/miden/front', () => ({
  useAccount: () => ({ publicKey: mockPublicKey, name: 'Account 1' }),
  useNetwork: () => ({ id: mockNetworkId, name: mockNetworkId === 'mainnet' ? 'Mainnet' : 'Testnet' })
}));
jest.mock('lib/platform', () => ({ isMobile: () => true }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  Link: ({ to, children, testID, ...props }: React.PropsWithChildren<{ to: string; testID?: string }>) => (
    <a href={to} {...props}>
      {children}
    </a>
  )
}));

afterEach(() => {
  mockEarned = [];
  mockUnreadBadges = false;
  mockNetworkId = 'testnet';
  mockMeCustomOverride = false;
  mockMeRewardsEnabled = null;
  mockPublicKey = '0x1234567890123456789012345678901234567890';
  mockRewardsUiEnabled = false;
  mockBurnerShieldEnabled = false;
  useRewardsStore.setState({ isHydrated: false, state: null, quests: [] });
  jest.clearAllMocks();
});

it('shows a standard Profile tab header and keeps the account identity without a close action', () => {
  render(<Me />);
  expect(screen.getByRole('heading', { level: 1, name: 'profile' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Account 1' })).toBeInTheDocument();
  expect(screen.getByText('Testnet')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'close' })).not.toBeInTheDocument();
});

it('hides Seasonal Rewards on Profile by default while keeping My badges visible', () => {
  mockNetworkId = 'mainnet';
  mockMeRewardsEnabled = true;
  useRewardsStore.setState({
    isHydrated: true,
    state: { totalPoints: 2500, tierId: 'silver' } as never,
    quests: [{ completed: true, claimed: false } as never]
  });
  render(<Me />);
  expect(screen.queryByTestId('me-rewards-preview')).toBeNull();
  expect(screen.getByTestId('my-badges-preview')).toBeInTheDocument();
});

it('hides Seasonal Rewards while unhydrated or ineligible, puts it before My badges when eligible', () => {
  mockRewardsUiEnabled = true;
  try {
    mockNetworkId = 'mainnet';
    const { rerender } = render(<Me />);
    expect(screen.queryByTestId('me-rewards-preview')).toBeNull();

    useRewardsStore.setState({
      isHydrated: true,
      state: { totalPoints: 750, tierId: 'bronze' } as any,
      quests: []
    });
    rerender(<Me />);
    const rewards = screen.getByTestId('me-rewards-preview');
    const badges = screen.getByTestId('my-badges-preview');
    const settings = screen.getByTestId('original-settings');
    expect(rewards).toHaveTextContent('rewardsTitle');
    expect(screen.getByTestId('me-rewards-points')).toHaveTextContent('rewardsReceiptPtsCount(pts=750)');
    expect(screen.getByRole('progressbar', { name: 'rewardsTitle' })).toHaveAttribute('aria-valuenow', '250');
    expect(screen.getByRole('progressbar', { name: 'rewardsTitle' })).toHaveAttribute('aria-valuemax', '2000');

    fireEvent.click(rewards);
    expect(navigate).toHaveBeenCalledWith('/rewards');
    expect(rewards.compareDocumentPosition(badges) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(badges.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    mockNetworkId = 'testnet';
    rerender(<Me />);
    expect(screen.queryByTestId('me-rewards-preview')).toBeNull();

    mockNetworkId = 'mainnet';
    rerender(<Me />);
    expect(screen.getByTestId('me-rewards-preview')).toBeInTheDocument();

    mockMeCustomOverride = true;
    rerender(<Me />);
    expect(screen.queryByTestId('me-rewards-preview')).toBeNull();
    mockMeCustomOverride = false;
    rerender(<Me />);
    expect(screen.getByTestId('me-rewards-preview')).toBeInTheDocument();

    mockMeRewardsEnabled = false;
    rerender(<Me />);
    expect(screen.queryByTestId('me-rewards-preview')).toBeNull();
    mockMeRewardsEnabled = null;
    rerender(<Me />);
    expect(screen.getByTestId('me-rewards-preview')).toBeInTheDocument();
  } finally {
    mockRewardsUiEnabled = false;
  }
});

it('puts My badges before the original embedded settings menu', () => {
  render(<Me />);
  const badges = screen.getByTestId('my-badges-preview');
  const settings = screen.getByTestId('original-settings');
  expect(badges).toHaveTextContent('myBadges');
  fireEvent.click(badges);
  expect(navigate).toHaveBeenCalledWith('/me/badges');
  expect(badges.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('releases the mobile tab frame when unmounted', () => {
  const { unmount } = render(<Me />);
  expect(document.body).toHaveAttribute('data-edge-to-edge');
  unmount();
  expect(document.body).not.toHaveAttribute('data-edge-to-edge');
});

it('shows badge progress as a count and a meter', () => {
  render(<Me />);
  expect(screen.getByText('badgesEarnedCount(earned=0,total=6)')).toBeInTheDocument();
  const meter = screen.getByRole('progressbar', { name: 'myBadges' });
  expect(meter).toHaveAttribute('aria-valuenow', '0');
  expect(meter).toHaveAttribute('aria-valuemax', '6');
});

it('counts an earned badge in the preview and its meter', () => {
  mockEarned = ['first-deposit'];
  render(<Me />);
  expect(screen.getByText('badgesEarnedCount(earned=1,total=6)')).toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: 'myBadges' })).toHaveAttribute('aria-valuenow', '1');
});

it('shows the address as one short copy chip and the network as its own tag', () => {
  render(<Me />);
  expect(screen.getByTestId('profile-address')).toHaveTextContent('0x123456…7890');
  expect(screen.getByTestId('profile-network')).toHaveTextContent('Testnet');
});

it('shortens a composite account key by its address, not its suffix', () => {
  mockPublicKey = 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5_qruqqypuyph';
  render(<Me />);
  const chip = screen.getByTestId('profile-address');
  expect(chip).toHaveTextContent('mtst1apl...5qv5');
  expect(chip).not.toHaveTextContent('uyph');
});

it('directs unread badges to My badges without clearing them on Profile', () => {
  mockUnreadBadges = true;
  render(<Me />);
  const entry = screen.getByTestId('my-badges-preview');
  expect(within(entry).getByTestId('my-badges-unread')).toHaveTextContent('activityUnread');
  expect(screen.getByTestId('my-badges-unread')).toHaveClass('bg-notification');
});

it('excludes miniapp-explorer from earned progress while burnerShield is disabled', () => {
  mockEarned = ['first-deposit', 'miniapp-explorer'];
  mockBurnerShieldEnabled = false;
  const { rerender } = render(<Me />);
  expect(screen.getByText('badgesEarnedCount(earned=1,total=6)')).toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: 'myBadges' })).toHaveAttribute('aria-valuenow', '1');

  mockBurnerShieldEnabled = true;
  rerender(<Me />);
  expect(screen.getByText('badgesEarnedCount(earned=2,total=6)')).toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: 'myBadges' })).toHaveAttribute('aria-valuenow', '2');
});
