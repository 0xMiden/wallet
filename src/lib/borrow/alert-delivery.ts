/**
 * Shows the notices of `alerts.ts` through the wallet's own alerts: the alerts inbox, and a system notification where
 * the user lets the wallet show one. It makes no request to a server. The extension's service worker uses it too, so it
 * imports no React and no platform plugin: each platform registers its own notification sink at the start.
 */
import { tAlert } from 'lib/alerts/copy';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import type { AlertDispatchInput } from 'lib/alerts/types';
import { fetchFromStorage, inStorageTurn, putToStorage } from 'lib/miden/front/storage';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';

import { type BorrowNotice, borrowNotices, clearSafeLoans, toldRecordOf, withTold } from './alerts';
import type { BorrowLoanView } from './types';

export const BORROW_TOLD_KEY = 'borrow_alerts_told_v1';

/** The text has no amount, no percentage and no address, because a lock screen can show it. */
function noticeText(kind: BorrowNotice['kind']): { title: string; body: string } {
  switch (kind) {
    case 'low':
      return {
        title: tAlert('borrowAlertLowTitle', 'Your loan needs attention'),
        body: tAlert('borrowAlertLowBody', 'ETH is close to your sale price.')
      };
    case 'urgent':
      return {
        title: tAlert('borrowAlertUrgentTitle', 'Act now to keep your ETH'),
        body: tAlert('borrowAlertUrgentBody', 'ETH is very close to your sale price.')
      };
    case 'sale':
      return {
        title: tAlert('borrowAlertSaleTitle', 'Some of your ETH was sold'),
        body: tAlert('borrowAlertSaleBody', 'The sale paid a part of your loan. Open it to see what is left.')
      };
  }
}

function alertOf(notice: BorrowNotice): AlertDispatchInput {
  const { title, body } = noticeText(notice.kind);
  const severe = notice.kind !== 'low';
  // The alert routes permit no percent sign, so the id of the loan is not encoded here.
  const route = `/earn/borrow/${notice.loanId}`;
  return {
    entityKey: notice.key,
    dedupKey: notice.key,
    kind: severe ? 'liquidation_urgent' : 'liquidation_caution',
    category: 'wallet',
    severity: severe ? 'urgent' : 'caution',
    accountPublicKey: notice.accountId,
    network: getEffectiveNetworkName(),
    redactedTitle: title,
    redactedBody: body,
    detailedTitle: title,
    detailedBody: body,
    route,
    primaryAction: { id: 'review', labelKey: 'borrowViewLoan', fallbackLabel: 'View loan', route },
    // The stored record is what makes a notice show once, so a loan that gets in danger again tells at once.
    cooldownMs: 0
  };
}

/** True when the notice is in the alerts inbox. */
async function deliver(notice: BorrowNotice): Promise<boolean> {
  const { status } = await dispatchAlertEvent(alertOf(notice));
  switch (status) {
    case 'dispatched':
    case 'inbox_only_quiet':
    case 'suppressed_cooldown':
      return true;
    case 'suppressed_disabled':
    case 'suppressed_unavailable':
      return false;
  }
}

/**
 * Tells the user about the loans that need it now. Call it after each read of the loans. The open pages and the
 * extension's service worker take turns, so they show a notice once. A notice that did not get through is tried again at
 * the next call.
 */
export async function tellBorrowNotices(views: readonly BorrowLoanView[]): Promise<void> {
  await inStorageTurn(BORROW_TOLD_KEY, async () => {
    const stored = toldRecordOf(await fetchFromStorage(BORROW_TOLD_KEY));
    let told = clearSafeLoans(views, stored);
    for (const notice of borrowNotices(views, told)) {
      if (await deliver(notice)) told = withTold(told, notice);
    }
    if (told !== stored) await putToStorage(BORROW_TOLD_KEY, told);
  });
}
