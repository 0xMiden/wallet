import { useEffect, useMemo, useState } from 'react';

import type { ITransaction } from 'lib/miden/db/types';
import { useFilteredContacts } from 'lib/miden/front/use-filtered-contacts.hook';
import { hasSentToRecipient } from 'lib/miden/repo';
import { canonicalWalletAccountId } from 'lib/miden/sdk/helpers';
import { recipientEvidenceInput, recipientKey } from 'lib/miden/transaction/recipient';
import type { WalletContact } from 'lib/shared/types';

export { recipientKey } from 'lib/miden/transaction/recipient';

const isContact = (key: string, contacts: readonly WalletContact[]): boolean =>
  contacts.some(contact => recipientKey(contact.address) === key);

export function isNewRecipient({
  to,
  accountId,
  rows,
  contacts
}: {
  to: string;
  accountId: string;
  rows: readonly ITransaction[];
  contacts: readonly WalletContact[];
}): boolean {
  if (!to.trim()) return false;
  const sender = canonicalWalletAccountId(accountId);
  const key = recipientKey(to);
  if (!key) return false;
  return (
    !isContact(key, contacts) &&
    (!sender ||
      !rows.some(row => {
        const input = recipientEvidenceInput(row);
        return input !== undefined && canonicalWalletAccountId(input[0]) === sender && recipientKey(input[1]) === key;
      }))
  );
}

interface HistoryRead {
  accountId: string;
  key: string;
  known: boolean;
}

/**
 * Whether this account has never sent to `to`: the cue for the "New recipient" tag on the send review.
 * `undefined` while the history is unread (or when it cannot be read), so the tag never flashes and Send
 * is never held up.
 *
 * The history is read once per recipient, not live: submitting writes a Queued row for this very
 * recipient while the review is still mounted, and a live query would drop the tag as the user taps Send.
 */
export function useIsNewRecipient(accountId: string | null | undefined, to: string): boolean | undefined {
  const { allContacts } = useFilteredContacts();
  const [read, setRead] = useState<HistoryRead>();
  const key = to.trim() ? recipientKey(to) : '';
  const sender = accountId ? canonicalWalletAccountId(accountId) : '';

  useEffect(() => {
    if (!accountId || !sender || !key) return;
    let cancelled = false;
    hasSentToRecipient(sender, key)
      .then(known => {
        if (!cancelled) setRead({ accountId, key, known });
      })
      .catch(err => console.warn('[useIsNewRecipient] history read failed', err));
    return () => {
      cancelled = true;
    };
  }, [accountId, sender, key]);

  const current = accountId && key && read?.accountId === accountId && read.key === key ? read : undefined;
  return useMemo(
    () => (current ? !current.known && !isContact(current.key, allContacts) : undefined),
    [current, allContacts]
  );
}
