export type ExtensionZone = 'private' | 'public';

interface BadgeApi {
  setBadgeText?: (details: { text: string; tabId?: number }) => Promise<void> | void;
  setBadgeBackgroundColor?: (details: { color: string; tabId?: number }) => Promise<void> | void;
  setBadgeTextColor?: (details: { color: string; tabId?: number }) => Promise<void> | void;
}

const ALERT_URGENT_COLOR = '#DC2626';
const ALERT_UNREAD_COLOR = '#F59E0B';
const SHIELD_PUBLIC_ZONE_COLOR = '#4F46E5';
const BADGE_TEXT_COLOR = '#FFFFFF';
const SHIELD_PUBLIC_BADGE_TEXT = '●';

function resolveBadgeApis(): { primary?: BadgeApi; supportsTextColor: boolean } {
  const chromeObj = (
    globalThis as {
      chrome?: {
        action?: BadgeApi;
        browserAction?: BadgeApi;
      };
    }
  ).chrome;
  if (chromeObj?.action?.setBadgeText) {
    return { primary: chromeObj.action, supportsTextColor: Boolean(chromeObj.action.setBadgeTextColor) };
  }
  if (chromeObj?.browserAction?.setBadgeText) {
    return { primary: chromeObj.browserAction, supportsTextColor: false };
  }
  return { supportsTextColor: false };
}

/**
 * Single arbiter coordinating Chrome extension toolbar badges between global urgent/unread alerts
 * (highest priority) and per-tab Burner Shield Public Zone state.
 */
export class BadgeArbiter {
  private unreadCount = 0;
  private hasUrgent = false;
  private activeTabId: number | null = null;
  private tabZones = new Map<number, ExtensionZone>();

  updateAlerts(unreadCount: number, hasUrgent: boolean): void {
    this.unreadCount = Math.max(0, Math.floor(unreadCount));
    this.hasUrgent = Boolean(hasUrgent);
    this.render();
  }

  setTabZone(tabId: number | null, zone: ExtensionZone, makeActive = true): void {
    if (tabId === null || !Number.isSafeInteger(tabId) || tabId < 0) return;
    this.tabZones.set(tabId, zone);
    if (makeActive) this.activeTabId = tabId;
    this.render(tabId);
  }

  setActiveTab(tabId: number | null): void {
    this.activeTabId = tabId;
    this.render();
  }

  removeTab(tabId: number): void {
    this.tabZones.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = null;
      this.render();
    }
  }

  getActiveZone(): ExtensionZone {
    if (this.activeTabId === null) return 'private';
    return this.tabZones.get(this.activeTabId) ?? 'private';
  }

  resetForTests(): void {
    this.unreadCount = 0;
    this.hasUrgent = false;
    this.activeTabId = null;
    this.tabZones.clear();
  }

  private render(explicitTabId?: number): void {
    const { primary, supportsTextColor } = resolveBadgeApis();
    if (!primary?.setBadgeText) return;

    try {
      if (this.unreadCount > 0) {
        const text = this.unreadCount > 99 ? '99+' : String(this.unreadCount);
        void primary.setBadgeText({ text });
        void primary.setBadgeBackgroundColor?.({ color: this.hasUrgent ? ALERT_URGENT_COLOR : ALERT_UNREAD_COLOR });
        if (supportsTextColor) void primary.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR });
        return;
      }

      const activeIsPublic = this.activeTabId !== null && this.tabZones.get(this.activeTabId) === 'public';
      if (activeIsPublic) {
        void primary.setBadgeText({ text: SHIELD_PUBLIC_BADGE_TEXT });
        void primary.setBadgeBackgroundColor?.({ color: SHIELD_PUBLIC_ZONE_COLOR });
        if (supportsTextColor) void primary.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR });
      } else {
        void primary.setBadgeText({ text: '' });
        void primary.setBadgeBackgroundColor?.({ color: ALERT_UNREAD_COLOR });
        if (supportsTextColor) void primary.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR });
      }

      if (explicitTabId !== undefined) {
        const tabIsPublic = this.tabZones.get(explicitTabId) === 'public';
        void primary.setBadgeText({ tabId: explicitTabId, text: tabIsPublic ? SHIELD_PUBLIC_BADGE_TEXT : '' });
        void primary.setBadgeBackgroundColor?.({
          tabId: explicitTabId,
          color: tabIsPublic ? SHIELD_PUBLIC_ZONE_COLOR : ALERT_UNREAD_COLOR
        });
      }
    } catch {
      // Ignore unsupported badge calls in tests/older runtimes
    }
  }
}

export const extensionBadgeArbiter = new BadgeArbiter();
