import type { IShieldBurner } from 'lib/miden/db/types';

export const SHIELD_IDLE_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const DISMISS_STORAGE_PREFIX = 'shield_idle_dismissed:';

export interface IdleShieldBurnerAlert {
  burner: IShieldBurner;
  balanceUsd: number;
  idleMs: number;
}

function dismissKey(accountPublicKey: string, origin: string, epoch: number): string {
  return `${DISMISS_STORAGE_PREFIX}${accountPublicKey.toLowerCase()}:${origin}:${epoch}`;
}

export function isIdleAlertDismissed(accountPublicKey: string, origin: string, epoch: number): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(dismissKey(accountPublicKey, origin, epoch)) === '1';
  } catch {
    return false;
  }
}

export function dismissIdleAlert(accountPublicKey: string, origin: string, epoch: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(dismissKey(accountPublicKey, origin, epoch), '1');
  } catch {
    // Non-fatal in private browsing / restricted storage
  }
}

export function findIdleShieldBurners(
  burners: IShieldBurner[],
  balancesUsd: Record<string, number>,
  nowMs = Date.now(),
  thresholdMs = SHIELD_IDLE_THRESHOLD_MS
): IdleShieldBurnerAlert[] {
  const alerts: IdleShieldBurnerAlert[] = [];
  for (const burner of burners) {
    if (burner.retiredAt) continue;
    const balanceUsd = balancesUsd[burner.address.toLowerCase()] ?? balancesUsd[burner.address] ?? 0;
    if (balanceUsd <= 0.01) continue;
    const idleMs = Math.max(0, nowMs - burner.lastActiveAt);
    if (idleMs < thresholdMs) continue;
    if (isIdleAlertDismissed(burner.accountPublicKey, burner.origin, burner.epoch)) continue;
    alerts.push({ burner, balanceUsd, idleMs });
  }
  return alerts.sort((a, b) => b.balanceUsd - a.balanceUsd);
}
