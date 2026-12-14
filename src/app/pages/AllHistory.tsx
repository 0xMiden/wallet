import React, { FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { ActivityGroupedHistory } from 'app/templates/history/ActivityGroupedHistory';
import { ActivityPendingHistory } from 'app/templates/history/ActivityPendingHistory';
import { ActivityViewMenu } from 'app/templates/history/ActivityViewMenu';
import { ArcadeActivityHistory } from 'app/templates/history/ArcadeActivityHistory';
import type { ActivityFilter } from 'app/templates/history/History';
import { DeadletteredNotesNotice } from 'components/DeadletteredNotesNotice';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TabHeaderAction, TabRootHeader } from 'components/ui';
import { SearchInput } from 'components/ui/SearchInput';
import { SegmentedControl, SegmentedControlItem } from 'components/ui/SegmentedControl';
import { useAccount } from 'lib/miden/front';
import { useMidenContext } from 'lib/miden/front/client';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { edgeSwipeOwnsGesture, useEdgeSwipeBack } from 'lib/mobile/useEdgeSwipeBack';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { setActivityView, useActivityView } from 'lib/settings/activity-view';
import type { ActivityView } from 'lib/settings/constants';
import { selectIsLocked, useWalletStore } from 'lib/store';
import { beginFlow, FlowHandle } from 'lib/telemetry';
import { HistoryAction, navigate, useLocation } from 'lib/woozie';

import { SHOW_VIEW_SWITCHER } from './activity-view-switcher';

type AllHistoryProps = {
  programId?: string | null;
};

/**
 * The filter the location names: the page's own record of a pick, or a link's, e.g.
 * `/history?filter=pending&view=list` - which is where every received-transfer notification and the
 * home prompt now land (`ACTIVITY_PENDING_PATH`). Arcade adds a contextual chip for its scoped feed;
 * otherwise only an id the segmented control offers is accepted,
 * so a link to a removed chip (`sent`, `received`, `faucet`) names no filter and the page shows All.
 */
function filterFromSearch(
  search: string,
  filters: readonly SegmentedControlItem<ActivityFilter>[]
): ActivityFilter | undefined {
  const asked = new URLSearchParams(search).get('filter');
  return asked === 'arcade' ? 'arcade' : filters.find(candidate => candidate.id === asked)?.id;
}

const AllHistory: FC<AllHistoryProps> = ({ programId }) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const handleBack = useBackWithFallback('/');
  const [searchOpen, setSearchOpen] = useState(false);
  useEdgeSwipeBack(() => handleBack('edge_swipe'), !searchOpen && !command);
  const account = useAccount();
  const [search, setSearch] = useState('');
  const { search: locationSearch } = useLocation();

  /**
   * `activity_view` is a view flow, so its terminal state is the user actually
   * seeing their activity: it completes when the list's first load settles and
   * is cancelled when they leave before that (unmount or a route pushed over it).
   * Held in a ref rather than state because settling must never re-render. Begun
   * in a layout effect so it exists before the list's first report, which a warm
   * cache sends on commit.
   */
  const flowRef = useRef<FlowHandle | null>(null);
  useLayoutEffect(() => {
    flowRef.current = beginFlow('activity_view');
    return () => {
      flowRef.current?.cancel();
      flowRef.current = null;
    };
  }, []);
  const pageActive = usePageActive();
  useEffect(() => {
    if (pageActive) return;
    flowRef.current?.cancel();
    flowRef.current = null;
  }, [pageActive]);
  // Activity coming active reads the peers' history from the encrypted backup (architecture doc
  // 7.3, with `since`). Only active foreground transitions trigger a backup refresh.
  const { refreshBackup } = useMidenContext();
  useEffect(() => {
    if (!pageActive) return;
    refreshBackup('activity-open').catch(error =>
      console.warn('[AllHistory] the backup history refresh failed:', error)
    );
  }, [pageActive, refreshBackup]);

  // Clearing the ref keeps this to one terminal call per visit, and keeps the
  // unmount above from re-reporting a view that already completed.
  const handleHistoryLoaded = useCallback(() => {
    const flow = flowRef.current;
    if (!flow) return;
    flowRef.current = null;
    flow.complete();
  }, []);

  const filters = useMemo<SegmentedControlItem<ActivityFilter>[]>(
    () => [
      { id: 'all', label: t('all') },
      { id: 'pending', label: t('pending') },
      { id: 'transfer', label: t('transfer') },
      { id: 'swap', label: t('swap') },
      { id: 'earn', label: t('earn') },
      { id: 'others', label: t('others') }
    ],
    [t]
  );
  // Hold the last search while off-screen (for example when a nested page covers this route),
  // updating during render so returning avoids an extra commit.
  const [heldSearch, setHeldSearch] = useState(locationSearch);
  if (pageActive && heldSearch !== locationSearch) setHeldSearch(locationSearch);
  const routeSearch = pageActive ? locationSearch : heldSearch;
  // The filter the location names, read once per render.
  const linkedFilter = filterFromSearch(routeSearch, filters);
  // A link asks for the feed, the only view with filters and Accept All, with `view=list` beside its
  // filter; the page's own record of a pick carries `view=list` only on a List a link opened, so Back
  // or a reload onto any other record keeps the saved view.
  const listAsked = linkedFilter !== undefined && new URLSearchParams(routeSearch).get('view') === 'list';
  const [filter, setFilter] = useState<ActivityFilter>('all');
  // The location's filter also becomes the kept choice, so a link's filter survives returning to
  // `/history` later without query params, and a remount restores the recorded one.
  // Putting it on screen from the first frame is `shownFilter`'s job, below.
  useEffect(() => {
    if (linkedFilter) setFilter(linkedFilter);
  }, [linkedFilter]);
  // A pick is written back to the URL, so a later link to a filter the URL no longer names is a
  // change of location the effect above sees. A pick on a List a link asked for keeps that request.
  const pickFilter = (next: ActivityFilter) => {
    setFilter(next);
    navigate(
      ({ pathname, hash, state }) => ({
        pathname,
        search: listAsked ? `?filter=${next}&view=list` : `?filter=${next}`,
        hash,
        state
      }),
      HistoryAction.Replace
    );
  };
  const [menuOpen, setMenuOpen] = useState(false);
  // Remembered per device in the app's settings module, so reopening Activity restores the last
  // view. With no saved preference, Activity opens in Groups.
  const savedView = useActivityView();
  // A link's request shows the List for that visit without changing the saved view. Opening
  // `/history` from the Home topbar passes no search params.
  // While the view switcher is hidden, the feed is the only view: a saved Groups view would have no way out.
  const view: ActivityView = !SHOW_VIEW_SWITCHER || listAsked ? 'list' : savedView;
  // The filter on screen: the one the location names, read directly so a link's first frame already
  // shows it (the effect above lands a render later); the kept choice otherwise.
  const shownFilter = linkedFilter ?? filter;
  // Leaving a link's List for Groups drops its request, or the override above would hold the List
  // against the user's own choice, and keeps its filter as the page's own record.
  const changeView = (next: ActivityView) => {
    setActivityView(next);
    if (next === 'groups' && listAsked) {
      navigate(
        ({ pathname, hash, state }) => ({ pathname, search: `?filter=${linkedFilter}`, hash, state }),
        HistoryAction.Replace
      );
    }
  };
  const menuAnchorRef = useRef<HTMLButtonElement>(null);

  // The search button in the header shows and hides the search field. A
  // closed field also clears the query, so the list goes back to the full set.
  const toggleSearch = () => {
    setMenuOpen(false);
    setSearchOpen(open => {
      if (open) setSearch('');
      return !open;
    });
  };

  useMobileBackHandler(
    source => {
      if (searchOpen) {
        setSearch('');
        setSearchOpen(false);
        return true;
      }
      if (source === 'edge_swipe' && !command && !selectIsLocked(useWalletStore.getState())) {
        if (edgeSwipeOwnsGesture()) return true;
        handleBack(source);
        return true;
      }
      return false;
    },
    [searchOpen, command, handleBack]
  );

  const closeSearch = () => {
    setSearch('');
    setSearchOpen(false);
  };

  const actionButtons = (
    <>
      <TabHeaderAction label={t('activitySearch')} icon={IconName.Search} active={searchOpen} onClick={toggleSearch} />
      {SHOW_VIEW_SWITCHER && (
        <TabHeaderAction
          ref={menuAnchorRef}
          label={t('activityViewOptions')}
          icon={IconName.List}
          active={menuOpen}
          onClick={() => setMenuOpen(open => !open)}
          data-testid="activity-view-button"
        />
      )}
    </>
  );

  const filterControl =
    view === 'list'
      ? {
          items:
            shownFilter === 'arcade' ? [...filters, { id: 'arcade' as const, label: t('categoryArcade') }] : filters,
          value: shownFilter,
          onChange: pickFilter,
          'aria-label': t('activityFilters')
        }
      : undefined;

  return (
    <div data-testid="activity-page" className="flex-1 flex flex-col min-h-0 bg-app-bg">
      {command ? (
        <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
          <div className="min-w-0 flex-1">
            {searchOpen ? (
              <SearchInput
                value={search}
                onChange={setSearch}
                onEscape={closeSearch}
                placeholder={t('searchByNameOrSymbol')}
                size="sm"
                focusRing={false}
                autoFocus
              />
            ) : filterControl ? (
              <SegmentedControl
                items={filterControl.items}
                value={filterControl.value}
                onChange={filterControl.onChange}
                aria-label={filterControl['aria-label']}
              />
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">{actionButtons}</div>
        </div>
      ) : (
        <TabRootHeader
          title={t('activity')}
          onBack={handleBack}
          focusTitleOnMount
          search={{
            open: searchOpen,
            value: search,
            onChange: setSearch,
            onEscape: closeSearch,
            placeholder: t('searchByNameOrSymbol')
          }}
          actions={actionButtons}
          // The filter row belongs to the feed. The Groups view rolls the history up by counterparty,
          // which is its own filtering, so it carries no row — and no filter anywhere else either:
          // a narrowing with no visible control saying so is worse than none. The feed's choice is
          // kept while the user is away in Groups, and the row shows it again on the way back.
          filter={filterControl}
        />
      )}

      <ActivityViewMenu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchorRef={menuAnchorRef}
        view={view}
        onViewChange={changeView}
      />

      {/* Notes the wallet gave up importing automatically (#788 follow-up) —
          possibly the only copy of the funds, so surfaced where the user looks
          for their incoming activity, with the manual drain the dead-letter
          store's contract assumes. Renders nothing while the store is empty.
          Under the filter row, so an empty store costs the page nothing. */}
      <DeadletteredNotesNotice className="shrink-0 mx-4 mt-2" />

      {/* Keyed by account and endpoint: its claim receipts belong to one account on one chain. */}
      {view === 'groups' ? (
        <ActivityGroupedHistory
          key={`${account.publicKey}|${getEffectiveRpcUrl()}|${getEffectiveNetworkName()}`}
          search={search}
          onReturnToList={() => changeView('list')}
          programId={programId}
          onInitialLoad={handleHistoryLoaded}
        />
      ) : shownFilter === 'arcade' ? (
        <ArcadeActivityHistory
          key={`${account.publicKey}|${getEffectiveRpcUrl()}|${getEffectiveNetworkName()}`}
          search={search}
          programId={programId}
          onInitialLoad={handleHistoryLoaded}
        />
      ) : (
        <ActivityPendingHistory
          key={`${account.publicKey}|${getEffectiveRpcUrl()}|${getEffectiveNetworkName()}`}
          search={search}
          filter={shownFilter}
          programId={programId}
          onInitialLoad={handleHistoryLoaded}
        />
      )}
    </div>
  );
};

export default AllHistory;
