import { isRewardsUiEnabled } from 'lib/feature-flags';

export type CommandAction = 'send' | 'receive' | 'swap' | 'earn' | 'markets' | 'bridge' | 'perps' | 'predictions';

export type CommandRoute =
  | { kind: 'dashboard' }
  | { kind: 'flow'; action: CommandAction }
  | { kind: 'activity' }
  | { kind: 'rewards' }
  | { kind: 'alerts' }
  | { kind: 'operation'; id: string };

const actionRoutes: Record<string, CommandAction> = {
  '/send': 'send',
  '/send/review': 'send',
  '/red-packets': 'send',
  '/red-packets/create': 'send',
  '/red-packets/claim': 'send',
  '/receive': 'receive',
  '/swap': 'swap',
  '/earn': 'earn',
  '/earn/positions': 'earn',
  '/bridge/deposit': 'bridge'
};

const earnRoutes = [
  /^\/earn\/vaults\/[^/]+(?:\/deposit(?:\/review)?)?$/,
  /^\/earn\/positions\/[^/]+(?:\/withdraw(?:\/review)?)?$/
];

const marketsRoutes = [/^\/markets(?:\/(?:spot|perps|predictions))?$/, /^\/token-detail\/[^/]+$/];

const perpsRoutes = [
  /^\/perps$/,
  /^\/perps\/(?:deposit|withdraw|history|recovery)$/,
  /^\/perps\/(?:market|trade|position)\/[^/]+$/
];

const predictionsRoutes = [
  /^\/predictions$/,
  /^\/predictions\/(?:deposit|withdraw|history|recovery)$/,
  /^\/predictions\/(?:event|trade|position)\/[^/]+$/
];

const operationRoutes = [
  /^\/history-details\/([^/]+)$/,
  /^\/generating-transaction(?:-full)?\/([^/]+)$/,
  /^\/earn\/withdraw-status\/([^/]+)$/
];

const activityRoute = /^\/history(?:\/[^/]+)?$/;
const rewardsRoute = /^\/rewards(?:\/[^/]+)?$/;

export function resolveCommandRoute(pathname: string): CommandRoute | null {
  if (pathname === '/') return { kind: 'dashboard' };
  const action = actionRoutes[pathname];
  if (action) return { kind: 'flow', action };
  if (earnRoutes.some(route => route.test(pathname))) return { kind: 'flow', action: 'earn' };
  if (marketsRoutes.some(route => route.test(pathname))) return { kind: 'flow', action: 'markets' };
  if (perpsRoutes.some(route => route.test(pathname))) return { kind: 'flow', action: 'perps' };
  if (predictionsRoutes.some(route => route.test(pathname))) return { kind: 'flow', action: 'predictions' };
  if (activityRoute.test(pathname)) return { kind: 'activity' };
  if (isRewardsUiEnabled() && rewardsRoute.test(pathname)) return { kind: 'rewards' };
  if (pathname === '/alerts' || pathname === '/settings/notifications') return { kind: 'alerts' };
  for (const route of operationRoutes) {
    const match = route.exec(pathname);
    if (match?.[1]) return { kind: 'operation', id: match[1] };
  }
  return null;
}
