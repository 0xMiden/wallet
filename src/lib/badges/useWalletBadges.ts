import { useEffect, useMemo } from 'react';

import { useStorage } from 'lib/miden/front/storage';
import { useBurnerShieldEnabled } from 'lib/remote-config/use-feature-availability';
import { onStorageCleared } from 'lib/storage-cleared';

import { hasUnreadBadges, markBadgesViewed } from './progress';
import { BADGE_SEEN_STORAGE_KEY, BADGE_STORAGE_KEY, readEarnedBadges, type BadgeId } from './types';

const EMPTY_BADGES: readonly BadgeId[] = [];

/** Wallet-wide, device-local progress, cleared by the existing wallet reset. No cloud/backup promise. */
export function useWalletBadges() {
  const [stored] = useStorage<unknown>(BADGE_STORAGE_KEY, EMPTY_BADGES);
  return useMemo(() => readEarnedBadges(stored), [stored]);
}

export function useHasUnreadBadges(): boolean {
  const earned = useWalletBadges();
  const [seen] = useStorage<unknown>(BADGE_SEEN_STORAGE_KEY, null);
  const burnerShieldEnabled = useBurnerShieldEnabled();
  return hasUnreadBadges(earned, seen, burnerShieldEnabled);
}

/** Only the collection calls this: opening Profile alone must leave the notification intact. */
export function useMarkWalletBadgesViewed(earned: readonly BadgeId[]): void {
  const burnerShieldEnabled = useBurnerShieldEnabled();
  useEffect(() => {
    let current = true;
    const stopReset = onStorageCleared(() => {
      current = false;
    });
    void markBadgesViewed(earned, () => current, burnerShieldEnabled).catch(error =>
      console.warn('[badges] could not mark badges viewed', error)
    );
    return () => {
      current = false;
      stopReset();
    };
  }, [earned, burnerShieldEnabled]);
}
