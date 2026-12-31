import React, { useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { EmptyState } from 'components/ui/EmptyState';
import { UsdAmount } from 'components/ui/TokenAmount';
import { useActivityContacts } from 'lib/miden/front/use-filtered-contacts.hook';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { markActivitiesRead } from 'lib/settings/activity-read';
import { useWalletStore } from 'lib/store';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { getPendingNotesUsdTotal, useGuardianNoteRecoveryProgress } from 'lib/wallet-prompts';

import { ClaimsLoadingBar } from './ActivityClaimsStatus';
import { activityCounterpartyNames } from './activityGroups';
import { pendingNoteUnreadKey } from './activityUnread';
import History, { ActivityFilter } from './History';
import type { IHistoryEntry } from './IHistoryEntry';
import { useActivityClaimList } from './useActivityClaimList';

/** What a filter with nothing in it says. All keeps the list's own "no transactions": there it is true. */
const EMPTY_FILTER_TITLES: Partial<Record<ActivityFilter, string>> = {
  pending: 'activityEmptyPending',
  transfer: 'activityEmptyTransfer',
  swap: 'activityEmptySwap',
  earn: 'activityEmptyEarn',
  others: 'activityEmptyOthers'
};

interface ActivityPendingHistoryProps {
  search: string;
  filter: ActivityFilter;
  predicate?: (entry: IHistoryEntry) => boolean;
  catalogPending?: boolean;
  /** The filter's own empty state, in place of the generic one. */
  emptyState?: React.ReactNode;
  programId?: string | null;
  /** Forwarded to the list below, which owns the loading state the caller reports on. */
  onInitialLoad?: () => void;
}

export const ActivityPendingHistory = ({
  search,
  filter,
  programId,
  onInitialLoad,
  predicate,
  catalogPending,
  emptyState
}: ActivityPendingHistoryProps) => {
  const { t } = useTranslation();
  const activityContacts = useActivityContacts();
  const nameOf = useMemo(() => activityCounterpartyNames(activityContacts), [activityContacts]);
  const {
    representedItems,
    listItems,
    renderPendingItem,
    acceptMany,
    cannotPayFee,
    account,
    isLoadingNotes,
    hidden,
    declinedIds,
    hiddenCount
  } = useActivityClaimList(search, filter, undefined, nameOf);
  useUserVisibleError(hidden.failed ? 'activityHiddenNotesError' : null, 'inline');
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  useBridgeConfigSnapshot({ load: false });
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const recovery = useGuardianNoteRecoveryProgress(account.guardianNoteRecoveryPending ? account.publicKey : null);
  const isRecovering = recovery !== null && recovery.step !== 'history-partial' && recovery.step !== 'history-failed';
  const isFetching = isLoadingNotes || isLoadingHistory || isRecovering || catalogPending === true;
  const scrollRef = useRef<HTMLDivElement>(null);

  // Accept All takes every listed transfer that can be accepted - whatever the asset, whoever
  // sent it. It is the ONE bulk action on this tab; there is no per-asset or per-sender variant.
  // A claim the Guardian still holds is not one: its own Retry is off until the hold ends.
  const claimableNotes = listItems
    .filter(
      item =>
        (item.status === 'pending' || item.status === 'failed') &&
        item.note.fromCache !== true &&
        item.holdUntil === undefined &&
        item.peerPaybackHoldUntil === undefined
    )
    .map(item => item.note);
  const claimingCount = listItems.filter(item => item.status === 'claiming').length;
  // Every acceptable transfer is already in flight: the action stays, in its loading state, so it
  // does not vanish from under the tap that started it.
  const acceptingAll = claimingCount > 0 && claimableNotes.length === 0;
  // Every transaction Accept All would queue is certain to fail on the fee; each card says why.
  const acceptAllBlocked = claimableNotes.length > 0 && cannotPayFee(claimableNotes);
  const showAcceptAll = filter === 'pending' && (claimableNotes.length > 0 || acceptingAll);
  // Restore is offered only while a declined transfer could still be accepted.
  const showRestore = filter === 'pending' && hiddenCount > 0;
  // What the row's left side says. The money is the whole point of the row - it is what Accept
  // All is about to accept - so it is read off the SAME list the cards below come from, which is
  // `isShown`'s, and a declined transfer is not on it. `HomePrompts` reads the same set through
  // the same store, which is what makes the banner and this row agree.
  // Read the current verified price assets on each render.
  const waitingItems = listItems.filter(item => item.peerPaybackHoldUntil === undefined);
  const waitingTotalUsd = getPendingNotesUsdTotal(
    waitingItems.map(item => item.note),
    tokenPrices
  );
  // Pinned to the total's own precision, so a figure travelling towards a dust total does not
  // change width on the way (`AnimatedNumber`).
  // One line, one lockup, the same one the home banner uses for this money: the count in the
  // caption style, the total as a value on `ink`. When transfers are also hidden that fact joins
  // the SAME sentence as a clause rather than becoming a second line - and it is the clause the
  // truncation eats first, so the figure survives a 360px row. With nothing waiting at all there
  // is no money to report and the hidden count takes the slot on its own.
  const waitingCount = waitingItems.length;
  const summary =
    waitingCount === 0
      ? t('activityHiddenTransfers', { count: hiddenCount })
      : hiddenCount > 0
        ? t('activityPendingWaitingHidden', { count: waitingCount, hidden: hiddenCount })
        : t('activityPendingWaiting', { count: waitingCount });

  // Accepting everything listed: reading them all in one write, then the one batch-claim path.
  // The Accept All button in the row beside Restore is its only caller.
  const acceptAll = () => {
    markActivitiesRead(
      claimableNotes.map(note => ({ id: pendingNoteUnreadKey(note.id), timestamp: note.receivedAt ?? Number.NaN }))
    );
    acceptMany(claimableNotes);
  };

  // The user may well have transactions: a search or a filter that leaves none says what it looked for. Keyed, so
  // one filter's card gives way to the next.
  const query = search.trim();
  const emptyTitle = EMPTY_FILTER_TITLES[filter];
  let emptyCard = emptyState;
  if (query) {
    emptyCard = (
      <EmptyState
        key="search"
        surface="dashed"
        icon={IconName.Search}
        title={t('activityEmptySearch', { query })}
        className="w-full wrap-anywhere"
      />
    );
  } else if (!emptyState && emptyTitle) {
    emptyCard = (
      <EmptyState key={filter} surface="dashed" icon={IconName.ArrowUpDown} title={t(emptyTitle)} className="w-full" />
    );
  }

  return (
    <>
      <ClaimsLoadingBar loading={isFetching} label={t('activityFetchingHistoryAndNotes')} />
      <div role="status" aria-live="polite" className="shrink-0 px-4 text-xs text-muted">
        {isFetching && <p className="pt-2 pb-1">{t('activityFetchingHistoryAndNotes')}</p>}
      </div>

      <div
        ref={scrollRef}
        className="flex-1 min-h-0 overflow-y-auto pb-[calc(1rem+var(--wallet-control-safe-bottom,0px))]"
      >
        {hidden.failed && (
          <p role="alert" className="px-4 py-2 text-xs text-negative-ink">
            {t('activityHiddenNotesError')}
          </p>
        )}
        {(showRestore || showAcceptAll) && (
          // One actions row above the list: what is waiting on the left, the actions on the
          // right. The left side is never empty - Accept All only appears while something is
          // listed - so the button is never an orphan floating against a band of empty space.
          <div className="flex items-center gap-2 px-4 pt-3">
            {/* The summary gives up its width first, so two buttons beside it cannot wrap the
                row on a 360px phone; the figure and the labels themselves never break. */}
            <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
              <span className="min-w-0 truncate text-caption text-muted">{summary}</span>
              {waitingCount > 0 && (
                <UsdAmount
                  animated
                  placeholder={null}
                  data-testid="pending-row-total"
                  className="shrink-0 text-value text-ink"
                  // An asset with no price leaves no total (null), and neither is a total of zero:
                  // say nothing rather than put a false figure next to the button that accepts them.
                  amount={waitingTotalUsd !== null && waitingTotalUsd > 0 ? waitingTotalUsd : null}
                />
              )}
            </div>
            {showRestore && (
              <Button
                variant={ButtonVariant.Secondary}
                size="sm"
                className="w-auto shrink-0"
                title={t('activityRestoreTransfers')}
                onClick={() => hidden.restore(declinedIds)}
              />
            )}
            {showAcceptAll && (
              <Button
                size="sm"
                className="w-auto shrink-0"
                data-testid="pending-row-accept-all"
                title={acceptingAll ? t('claiming') : t('acceptAll')}
                disabled={(claimableNotes.length === 0 && !acceptingAll) || acceptAllBlocked}
                isLoading={acceptingAll}
                onClick={() => acceptAll()}
              />
            )}
          </div>
        )}
        <div className="px-4">
          <History
            address={account.publicKey}
            programId={programId}
            fullHistory
            centerEmptyState
            emptyState={emptyCard}
            scrollParentRef={scrollRef}
            searchQuery={search}
            counterpartyNameOf={nameOf}
            filter={filter}
            predicate={predicate}
            pendingItems={representedItems}
            drawnPendingItems={listItems}
            renderPendingItem={renderPendingItem}
            onInitialLoad={onInitialLoad}
            onLoadingChange={setIsLoadingHistory}
            externalLoading={isLoadingNotes || isRecovering || catalogPending}
            deferInitialLoad={catalogPending === true}
            hideLoadingSpinner
          />
        </div>
      </div>
    </>
  );
};
