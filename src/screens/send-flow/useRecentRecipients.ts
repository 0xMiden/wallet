import { useEffect, useState } from 'react';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { compareAccountIds } from 'lib/miden/activity/utils';
import { hasTransactionIndex } from 'lib/miden/db/index-query';
import {
  type IBridgedSendExtraInputs,
  type ITransaction,
  ITransactionStatus,
  nearIntentsSendTrackingOf,
  storedSendRecipientAddress
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { normalizeMidenAddress, recipientKey } from 'lib/miden/transaction/recipient';
import { type AddressChain, detectAddressChain } from 'utils/miden';

import { BRIDGE_NETWORKS, getSendNetwork } from './bridge-networks';
import { RecentRecipient } from './types';

/** How many distinct recipients the "Recent" list shows. */
const MAX_RECENT_RECIPIENTS = 5;

const EMPTY_RECENTS: RecentRecipient[] = [];

/**
 * The recipient of a stored send row. Same-chain sends keep it in
 * `secondaryAccountId`; a cross-chain send is a separate `bridged-send` row
 * whose `secondaryAccountId` is the bridge allocator, so the user-facing
 * recipient comes from `extraInputs.destinationAddress` instead.
 */
export const recipientOf = (row: ITransaction): { address: string; networkName?: string } | undefined => {
  const address = storedSendRecipientAddress(row);
  if (!address) return undefined;

  const extraInputs: IBridgedSendExtraInputs | undefined = row.type === 'bridged-send' ? row.extraInputs : undefined;
  const oneClick = nearIntentsSendTrackingOf(row);
  if (oneClick) {
    const chainId = oneClick.destinationAsset?.blockchain;
    const chains = Array.isArray(oneClick.config?.chains) ? oneClick.config.chains : [];
    return {
      address,
      networkName: chains.find(chain => chain.id === chainId)?.name ?? extraInputs?.destinationChain?.name
    };
  }

  if (row.type === 'bridged-send') {
    const network = BRIDGE_NETWORKS.find(n => n.chainId === extraInputs?.destinationNetwork);
    return { address, networkName: network?.name ?? extraInputs?.destinationChain?.name };
  }

  return { address };
};

/**
 * The network name of a recent recipient. A Solana, Bitcoin or NEAR address takes the NEAR Intents chain name from
 * the config (the send network id of these chains is the chain name), never the name of an EVM chain id on the row.
 * A Miden or EVM address keeps the name from the row.
 */
const recentNetworkName = (chain: AddressChain, rowNetworkName: string | undefined): string | undefined => {
  switch (chain) {
    case 'solana':
    case 'bitcoin':
    case 'near':
      return getSendNetwork(chain)?.name;
    case 'miden':
    case 'ethereum':
      return rowNetworkName;
  }
};

/** Newest first; a queued or un-stamped row (`completedAt` absent or 0) falls back to `initiatedAt`. */
const orderingTime = (row: ITransaction): number => {
  if (typeof row.completedAt === 'number' && Number.isFinite(row.completedAt) && row.completedAt > 0) {
    return row.completedAt;
  }
  return typeof row.initiatedAt === 'number' && Number.isFinite(row.initiatedAt) ? row.initiatedAt : 0;
};

const orderingSeq = (row: ITransaction): number =>
  typeof row.queuedSeq === 'number' && Number.isFinite(row.queuedSeq) ? row.queuedSeq : 0;

const isNewerOrder = (time: number, seq: number, prevTime: number, prevSeq: number): boolean =>
  time > prevTime || (time === prevTime && seq > prevSeq);

interface RecipientSnapshot {
  time: number;
  seq: number;
  address: string;
  chain: AddressChain;
  networkName?: string;
}

interface RecipientAggregate {
  sendCount: number;
  latestSent?: RecipientSnapshot;
  latestAttempt: RecipientSnapshot;
}

const sameRecentRecipients = (a: RecentRecipient[], b: RecentRecipient[]): boolean =>
  a.length === b.length &&
  a.every((item, i) => {
    const other = b[i];
    return (
      other !== undefined &&
      item.address === other.address &&
      item.chain === other.chain &&
      item.networkName === other.networkName &&
      item.sendCount === other.sendCount
    );
  });

const normalizeMidenAccountId = (id: string): string =>
  detectAddressChain(id.trim()) === 'miden' ? normalizeMidenAddress(id) : id;

export const selectRecentRecipients = (rows: ITransaction[], accountId: string): RecentRecipient[] => {
  const accountIdLower = accountId.trim().toLowerCase();
  const normalizedAccountId = normalizeMidenAccountId(accountId);
  const senderMatches = new Map<string, boolean>();
  const resolvedAddresses = new Map<string, { chain: AddressChain; key: string; isSelf: boolean }>();
  const grouped = new Map<string, RecipientAggregate>();

  for (const row of rows) {
    // Guarded here as well as in the query: "addresses you have sent to before"
    // is a trust signal, and a restored row is not evidence of that - it is
    // whatever the backup's author wrote. Five rows in a dump would otherwise
    // own the whole list, and the wallet would vouch for the attacker's address
    // at the exact moment the user is choosing where to send.
    if (row.restoredFromBackup) continue;

    let isOwnSender = senderMatches.get(row.accountId);
    if (isOwnSender === undefined) {
      isOwnSender = compareAccountIds(normalizeMidenAccountId(row.accountId), normalizedAccountId);
      senderMatches.set(row.accountId, isOwnSender);
    }
    if (!isOwnSender) continue;

    const recipient = recipientOf(row);
    if (!recipient) continue;

    let resolved = resolvedAddresses.get(recipient.address);
    if (!resolved) {
      const chain = detectAddressChain(recipient.address);
      const key = recipientKey(recipient.address);
      // Sending to yourself is blocked at entry, but a legacy row shouldn't
      // resurface the account's own address as a suggestion.
      const normalizedRecipient = chain === 'miden' ? normalizeMidenAddress(recipient.address) : recipient.address;
      const isSelf =
        compareAccountIds(normalizedRecipient, normalizedAccountId) ||
        recipient.address.trim().toLowerCase() === accountIdLower;
      resolved = { chain, key, isSelf };
      resolvedAddresses.set(recipient.address, resolved);
    }

    const isCrossChain = row.type === 'bridged-send' || nearIntentsSendTrackingOf(row) !== undefined;
    // A cross-chain recipient must never be mislabelled as Miden if its address fails external-chain detection.
    if (isCrossChain && resolved.chain === 'miden') continue;
    if (resolved.isSelf) continue;

    const snapshot: RecipientSnapshot = {
      time: orderingTime(row),
      seq: orderingSeq(row),
      address: recipient.address,
      chain: resolved.chain,
      networkName: recipient.networkName
    };
    const failed = row.status === ITransactionStatus.Failed;

    const existing = grouped.get(resolved.key);
    if (!existing) {
      grouped.set(resolved.key, {
        sendCount: failed ? 0 : 1,
        latestSent: failed ? undefined : snapshot,
        latestAttempt: snapshot
      });
      continue;
    }

    if (isNewerOrder(snapshot.time, snapshot.seq, existing.latestAttempt.time, existing.latestAttempt.seq)) {
      existing.latestAttempt = snapshot;
    }
    if (!failed) {
      existing.sendCount += 1;
      if (
        !existing.latestSent ||
        isNewerOrder(snapshot.time, snapshot.seq, existing.latestSent.time, existing.latestSent.seq)
      ) {
        existing.latestSent = snapshot;
      }
    }
  }

  const primarySnapshot = (entry: RecipientAggregate): RecipientSnapshot => entry.latestSent ?? entry.latestAttempt;

  return Array.from(grouped.values())
    .sort((a, b) => {
      const aHasSent = a.sendCount > 0 ? 1 : 0;
      const bHasSent = b.sendCount > 0 ? 1 : 0;
      if (bHasSent !== aHasSent) return bHasSent - aHasSent;
      const aSnap = primarySnapshot(a);
      const bSnap = primarySnapshot(b);
      return bSnap.time - aSnap.time || bSnap.seq - aSnap.seq;
    })
    .slice(0, MAX_RECENT_RECIPIENTS)
    .map(entry => {
      const winner = primarySnapshot(entry);
      const address = winner.chain === 'miden' ? normalizeMidenAddress(winner.address) : winner.address;
      return {
        address,
        chain: winner.chain,
        networkName: recentNetworkName(winner.chain, winner.networkName),
        sendCount: entry.sendCount
      };
    });
};

/**
 * The current account's most recent distinct send recipients, newest first.
 *
 * Backed by a Dexie `liveQuery` (push, like `useTransactionRow`) so the list
 * refreshes as soon as a send is queued, without polling. Account scoping goes
 * through `compareAccountIds` rather than the `accountId` index because stored
 * ids may carry a note-tag suffix.
 */
export const useRecentRecipients = (accountId: string | null | undefined): RecentRecipient[] => {
  const [state, setState] = useState<{ accountId: string; recents: RecentRecipient[] } | undefined>(undefined);

  useEffect(() => {
    if (!accountId) {
      setState(undefined);
      return;
    }
    setState(current => (current?.accountId === accountId ? current : undefined));

    return subscribeToLiveQuery(
      async () => {
        // "Addresses you have sent to before" is a trust signal, and a
        // restored row is not evidence of that - it is whatever the backup's
        // author wrote. Without this, five rows in a dump own the entire
        // Recent list, and the wallet itself vouches for the attacker's
        // address at the exact moment the user is choosing where to send.
        const normalizedAccountId = normalizeMidenAccountId(accountId);
        const matchesAccountSend = (row: ITransaction): boolean =>
          !row.restoredFromBackup && compareAccountIds(normalizeMidenAccountId(row.accountId), normalizedAccountId);

        if (!hasTransactionIndex('type', Repo.transactions)) {
          return Repo.transactions
            .filter(row => (row.type === 'send' || row.type === 'bridged-send') && matchesAccountSend(row))
            .toArray();
        }

        const [bridgedSends, sends] = await Promise.all([
          Repo.transactions.where('type').equals('bridged-send').filter(matchesAccountSend).toArray(),
          Repo.transactions.where('type').equals('send').filter(matchesAccountSend).toArray()
        ]);
        return [...bridgedSends, ...sends];
      },
      {
        next: rows => {
          const next = selectRecentRecipients(rows, accountId);
          setState(current =>
            current?.accountId === accountId && sameRecentRecipients(current.recents, next)
              ? current
              : { accountId, recents: next.length === 0 ? EMPTY_RECENTS : next }
          );
        },
        error: err => {
          // Losing the suggestions is cosmetic, but a silently-empty "Recent"
          // list is indistinguishable from "you've never sent to anyone".
          console.warn('[useRecentRecipients] recent-recipient query failed', err);
          // Retain loaded same-account recents across transient retry backoff.
          setState(current => (current?.accountId === accountId ? current : undefined));
        }
      }
    );
  }, [accountId]);

  return accountId && state?.accountId === accountId ? state.recents : EMPTY_RECENTS;
};
