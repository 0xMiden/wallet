import React, { FC, useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { hasSidebarCachedHome } from 'lib/extension/sidebar-home-strips';
import * as Repo from 'lib/miden/repo';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRedPacketsEnabled } from 'lib/remote-config/values';
import { navigate } from 'lib/woozie';

export interface RedPacketsHomeStripProps {
  reveal?: boolean;
}

/**
 * Compact Home entrypoint to Bread Links / Red Packets (/red-packets), showing active
 * unclaimed packet counts once Dexie resolves without blocking initial render.
 */
export const RedPacketsHomeStrip: FC<RedPacketsHomeStripProps> = ({ reveal }) => {
  const { t } = useTranslation();
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const redPacketsEnabled = selectRedPacketsEnabled(bridgeSnapshot);
  const configReady = bridgeSnapshot.hydrated === true || bridgeSnapshot.status === 'ready';
  const [activeCount, setActiveCount] = useState(0);
  const [countLoaded, setCountLoaded] = useState(false);

  useEffect(() => {
    if (!redPacketsEnabled) {
      setCountLoaded(false);
      return;
    }
    setCountLoaded(false);
    return subscribeToLiveQuery(
      async () =>
        (await Repo.claimPackets.toArray()).filter(
          p => p.role === 'sent' && p.slots.some(s => s.status === 'pending' || s.status === 'unclaimed')
        ).length,
      {
        next: count => {
          setActiveCount(count);
          setCountLoaded(true);
        },
        error: () => {
          setCountLoaded(true);
        }
      }
    );
  }, [redPacketsEnabled]);

  const sidebarPending = hasSidebarCachedHome() && (!configReady || (redPacketsEnabled && !countLoaded));

  if (!redPacketsEnabled) {
    return sidebarPending ? <span hidden data-sidebar-home-card-pending="red-packets" /> : null;
  }

  return (
    <div data-home-reveal={reveal ? '' : undefined}>
      {sidebarPending && <span hidden data-sidebar-home-card-pending="red-packets" />}
      <button
        type="button"
        data-testid="red-packets-home-strip"
        onClick={() => navigate('/red-packets')}
        className="flex w-full items-center justify-between gap-3 rounded-2xl border border-hairline bg-accent-packet-tint px-4 py-3 text-left transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-packet"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-page text-accent-packet">
            <Icon name={IconName.Send} size="sm" />
          </span>
          <div className="min-w-0">
            <div className="text-row-title font-semibold text-accent-packet-ink">{t('redPacketsTitle')}</div>
            <div className="truncate text-caption text-muted">{t('redPacketsHomeHint')}</div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {activeCount > 0 && (
            <span
              data-testid="red-packets-active-badge"
              className="rounded-full bg-page px-2 py-0.5 text-badge font-semibold text-accent-packet-ink tabular-nums"
            >
              {t('redPacketsActiveCount', { count: activeCount })}
            </span>
          )}
          <Icon name={IconName.ChevronRightLucide} size="xs" className="text-muted" aria-hidden="true" />
        </div>
      </button>
    </div>
  );
};
