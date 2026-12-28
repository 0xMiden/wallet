import type { IShieldBurner } from 'lib/miden/db/types';

import { dismissIdleAlert, findIdleShieldBurners, isIdleAlertDismissed } from './idle-alert';

function burner(overrides: Partial<IShieldBurner> = {}): IShieldBurner {
  return {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'pk-1',
    siteIndex: 0,
    epoch: 0,
    retry: 0,
    address: '0x1111111111111111111111111111111111111111',
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: 1_000_000,
    lastActiveAt: 1_000_000,
    ...overrides
  };
}

describe('shield idle-alert', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('flags active burners idle over 24h with positive USD balance and sorts highest balance first', () => {
    const now = 1_000_000 + 25 * 3600_000;
    const alerts = findIdleShieldBurners(
      [
        burner({ origin: 'https://a.org', address: '0x000000000000000000000000000000000000000a' }),
        burner({
          origin: 'https://b.org',
          address: '0x000000000000000000000000000000000000000b',
          lastActiveAt: now - 2 * 3600_000
        }),
        burner({
          origin: 'https://c.org',
          address: '0x000000000000000000000000000000000000000c',
          retiredAt: now - 100
        }),
        burner({ origin: 'https://d.org', address: '0x000000000000000000000000000000000000000d' })
      ],
      {
        '0x000000000000000000000000000000000000000a': 12.5,
        '0x000000000000000000000000000000000000000b': 100,
        '0x000000000000000000000000000000000000000c': 50,
        '0x000000000000000000000000000000000000000d': 42
      },
      now
    );

    expect(alerts.map(a => a.burner.origin)).toEqual(['https://d.org', 'https://a.org']);
  });

  it('respects dismissal per accountPublicKey, origin, and epoch', () => {
    const now = 1_000_000 + 30 * 3600_000;
    const addr = '0x000000000000000000000000000000000000000a' as const;
    dismissIdleAlert('pk-1', 'https://a.org', 0);
    expect(isIdleAlertDismissed('pk-1', 'https://a.org', 0)).toBe(true);
    expect(isIdleAlertDismissed('pk-2', 'https://a.org', 0)).toBe(false);

    expect(
      findIdleShieldBurners([burner({ origin: 'https://a.org', address: addr, epoch: 0 })], { [addr]: 10 }, now)
    ).toEqual([]);
    // Distinct Miden accounts on the same origin and epoch remain alertable.
    expect(
      findIdleShieldBurners(
        [burner({ accountPublicKey: 'pk-2', origin: 'https://a.org', address: addr, epoch: 0 })],
        { [addr]: 10 },
        now
      )
    ).toHaveLength(1);
    // Next epoch resurfaces alerts cleanly.
    expect(
      findIdleShieldBurners([burner({ origin: 'https://a.org', address: addr, epoch: 1 })], { [addr]: 10 }, now)
    ).toHaveLength(1);
  });
});
