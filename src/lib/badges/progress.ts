import { signalBadgesChanged } from 'lib/backup/adopt-signal';
import { isStored } from 'lib/miden/back/safe-storage';
import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';

import { getIssuableBadges } from './evidence';
import {
  BADGE_SEEN_STORAGE_KEY,
  BADGE_STORAGE_KEY,
  hasAnyBadgeWitness,
  readEarnedBadges,
  type BadgeId,
  type BadgeWitness
} from './types';

/** The same wallet-wide Mainnet scope as awards; an absent baseline means legacy progress, not unread. */
export function hasUnreadBadges(
  awards: unknown,
  seen: unknown,
  burnerShieldEnabled: boolean = isBurnerShieldEnabled()
): boolean {
  if (!Array.isArray(seen)) return false;
  const viewed = readEarnedBadges(seen);
  const issuable = getIssuableBadges(burnerShieldEnabled);
  return readEarnedBadges(awards).some(id => issuable.includes(id) && !viewed.includes(id));
}

// An extension reset wipes storage in the service worker under this same turn and the page hears of it only
// later, so a writer granted the turn after a wipe must see the wallet gone here. 'vault_check' is the vault's
// presence entry; isStored applies the vault's own key hashing.
const walletStillStored = () => isStored('vault_check');

function filterEnabledBadgeAwards(
  additions: readonly BadgeId[],
  witnesses?: Partial<Record<BadgeId, BadgeWitness>>
): { additions: BadgeId[]; witnesses?: Partial<Record<BadgeId, BadgeWitness>> } {
  if (isBurnerShieldEnabled() || !additions.includes('miniapp-explorer')) {
    return { additions: [...additions], witnesses };
  }
  const filteredAdditions = additions.filter(id => id !== 'miniapp-explorer');
  if (!witnesses || !('miniapp-explorer' in witnesses)) {
    return { additions: filteredAdditions, witnesses };
  }
  const filteredWitnesses = { ...witnesses };
  delete filteredWitnesses['miniapp-explorer'];
  return { additions: filteredAdditions, witnesses: filteredWitnesses };
}

/** Share the award lock with acknowledgements so another page cannot overwrite a newer seen set. */
export async function mergeBadgeAwards(
  additions: readonly BadgeId[],
  current: () => boolean,
  witnesses?: Partial<Record<BadgeId, BadgeWitness>>
): Promise<boolean> {
  const initial = filterEnabledBadgeAwards(additions, witnesses);
  if (!initial.additions.length) return false;
  const hasWitness = hasAnyBadgeWitness(initial.witnesses);
  if (hasWitness) {
    if (!current()) return false;
    // Persist Vault witnesses before acquiring BADGE_STORAGE_KEY because refreshBackup takes that turn too.
    const outcome = await signalBadgesChanged(initial.witnesses);
    if (outcome === null || outcome === 'locked' || outcome === 'failed' || !current()) {
      return false;
    }
  }
  let awardChanged = false;
  const committed = await inStorageTurn(BADGE_STORAGE_KEY, async () => {
    const allowed = filterEnabledBadgeAwards(initial.additions, initial.witnesses);
    if (!allowed.additions.length) return false;
    const stored = readEarnedBadges(await fetchFromStorage(BADGE_STORAGE_KEY));
    if (!current()) return false;
    const merged = readEarnedBadges([...stored, ...allowed.additions]);
    if (merged.length === stored.length && !hasAnyBadgeWitness(allowed.witnesses)) return true;
    const seen = merged.length !== stored.length ? await fetchFromStorage(BADGE_SEEN_STORAGE_KEY) : undefined;
    if (!(await walletStillStored()) || !current()) return false;
    if (merged.length !== stored.length) {
      // Seed only the pre-existing awards: this first new award, and later ones, remain unread.
      if (!Array.isArray(seen)) await putToStorage(BADGE_SEEN_STORAGE_KEY, stored);
      if (!current()) return false;
      await putToStorage(BADGE_STORAGE_KEY, merged);
      awardChanged = true;
    }
    return true;
  });
  if (committed && (awardChanged || hasWitness)) {
    signalBadgesChanged();
  }
  return committed;
}

/** Acknowledge the rendered snapshot only; an award arriving while this queues must still be viewed. */
export async function markBadgesViewed(
  visible: readonly BadgeId[],
  current: () => boolean = () => true,
  burnerShieldEnabled: boolean = isBurnerShieldEnabled()
): Promise<void> {
  let wroteSeen = false;
  await inStorageTurn(BADGE_STORAGE_KEY, async () => {
    const stored = readEarnedBadges(await fetchFromStorage(BADGE_STORAGE_KEY));
    const rawSeen = await fetchFromStorage(BADGE_SEEN_STORAGE_KEY);
    if (!current()) return;
    const seen = readEarnedBadges(rawSeen);
    const issuable = getIssuableBadges(burnerShieldEnabled);
    const additions = visible.filter(id => issuable.includes(id) && stored.includes(id));
    const merged = readEarnedBadges([...seen, ...additions]);
    if (Array.isArray(rawSeen) && merged.length === seen.length) return;
    if (!(await walletStillStored()) || !current()) return;
    await putToStorage(BADGE_SEEN_STORAGE_KEY, merged);
    wroteSeen = true;
  });
  if (wroteSeen) {
    signalBadgesChanged();
  }
}
