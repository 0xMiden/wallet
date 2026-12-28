import { resolveCommandRoute } from './command-routes';

let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));

beforeEach(() => {
  mockRewardsUiEnabled = false;
});

it.each([
  ['/', { kind: 'dashboard' }],
  ['/send', { kind: 'flow', action: 'send' }],
  ['/send/review', { kind: 'flow', action: 'send' }],
  ['/red-packets', { kind: 'flow', action: 'send' }],
  ['/red-packets/create', { kind: 'flow', action: 'send' }],
  ['/red-packets/claim', { kind: 'flow', action: 'send' }],
  ['/receive', { kind: 'flow', action: 'receive' }],
  ['/swap', { kind: 'flow', action: 'swap' }],
  ['/earn/positions', { kind: 'flow', action: 'earn' }],
  ['/earn/vaults/v1/deposit/review', { kind: 'flow', action: 'earn' }],
  ['/earn/positions/p1/withdraw/review', { kind: 'flow', action: 'earn' }],
  ['/bridge/deposit', { kind: 'flow', action: 'bridge' }],
  ['/markets', { kind: 'flow', action: 'markets' }],
  ['/markets/spot', { kind: 'flow', action: 'markets' }],
  ['/markets/perps', { kind: 'flow', action: 'markets' }],
  ['/markets/predictions', { kind: 'flow', action: 'markets' }],
  ['/token-detail/mid1', { kind: 'flow', action: 'markets' }],
  ['/generating-transaction/tx1', { kind: 'operation', id: 'tx1' }],
  ['/generating-transaction-full/tx2', { kind: 'operation', id: 'tx2' }],
  ['/earn/withdraw-status/tx3', { kind: 'operation', id: 'tx3' }],
  ['/history-details/tx4', { kind: 'operation', id: 'tx4' }],
  ['/perps', { kind: 'flow', action: 'perps' }],
  ['/perps/market/BTC', { kind: 'flow', action: 'perps' }],
  ['/perps/trade/ETH', { kind: 'flow', action: 'perps' }],
  ['/perps/position/SOL', { kind: 'flow', action: 'perps' }],
  ['/perps/deposit', { kind: 'flow', action: 'perps' }],
  ['/perps/withdraw', { kind: 'flow', action: 'perps' }],
  ['/perps/history', { kind: 'flow', action: 'perps' }],
  ['/perps/recovery', { kind: 'flow', action: 'perps' }],
  ['/predictions', { kind: 'flow', action: 'predictions' }],
  ['/predictions/event/101', { kind: 'flow', action: 'predictions' }],
  ['/predictions/trade/101', { kind: 'flow', action: 'predictions' }],
  ['/predictions/position/1010', { kind: 'flow', action: 'predictions' }],
  ['/predictions/deposit', { kind: 'flow', action: 'predictions' }],
  ['/predictions/withdraw', { kind: 'flow', action: 'predictions' }],
  ['/predictions/history', { kind: 'flow', action: 'predictions' }],
  ['/predictions/recovery', { kind: 'flow', action: 'predictions' }],
  ['/history', { kind: 'activity' }],
  ['/history/prog-1', { kind: 'activity' }],
  ['/alerts', { kind: 'alerts' }],
  ['/settings/notifications', { kind: 'alerts' }]
])('resolves registered Command route %s', (path, expected) => {
  expect(resolveCommandRoute(path)).toEqual(expected);
});

it.each([
  '/settings/general',
  '/me',
  '/browser',
  '/activity/group/swap',
  '/send/unknown',
  '/earn/vaults',
  '/history-details/',
  '/receive/near-intents/row-1',
  '/reset-wallet',
  '/explore',
  '/rewards',
  '/rewards/quests',
  '/rewards/badges'
])('leaves %s in the legacy router', path => {
  expect(resolveCommandRoute(path)).toBeNull();
});

it.each(['/rewards', '/rewards/quests'])('resolves %s to rewards when Rewards UI is enabled', path => {
  mockRewardsUiEnabled = true;
  try {
    expect(resolveCommandRoute(path)).toEqual({ kind: 'rewards' });
  } finally {
    mockRewardsUiEnabled = false;
  }
});
