import { useEffect, useState } from 'react';

import {
  currentStorageSequence,
  fetchFromStorage,
  onStorageChanged,
  storageSequenceCurrent,
  type StorageChangeSubscription
} from 'lib/miden/front/storage';

import { subscribeCommandPrivacyCommits } from '../command/useCommandPrivacy';

const COMMAND_HIDE_BALANCES_KEY = 'command_hide_balances';
const STORAGE_ATTACH_RETRY_MS = 100;

/** Keeps balances masked until the stored privacy setting can be read safely. */
export function useRewardsPrivacyHidden(): boolean {
  const [hidden, setHidden] = useState(true);

  useEffect(() => {
    let active = true;
    let ready = false;
    let readVersion = 0;
    let subscription: StorageChangeSubscription | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const apply = (value: boolean) => {
      if (!active || (!value && !ready)) return;
      readVersion += 1;
      setHidden(value);
    };

    const unsubscribeCommits = subscribeCommandPrivacyCommits(({ hidden, sequence }) => {
      if (storageSequenceCurrent(COMMAND_HIDE_BALANCES_KEY, sequence)) apply(hidden);
    });

    const readStored = async () => {
      const version = ++readVersion;
      const sequence = currentStorageSequence(COMMAND_HIDE_BALANCES_KEY);
      let value: boolean | null;
      try {
        value = await fetchFromStorage<boolean>(COMMAND_HIDE_BALANCES_KEY);
      } catch {
        value = true;
      }
      if (version === readVersion && storageSequenceCurrent(COMMAND_HIDE_BALANCES_KEY, sequence)) {
        apply(value === true);
      }
    };

    const attach = async () => {
      try {
        subscription = onStorageChanged<unknown>(COMMAND_HIDE_BALANCES_KEY, value => apply(Boolean(value)));
        if (subscription.attachedOk) {
          if (!(await subscription.attachedOk)) throw new Error('Privacy listener did not attach');
        } else if (subscription.attached) {
          await subscription.attached;
        }
      } catch {
        if (!active) return;
        subscription?.();
        subscription = undefined;
        retryTimer = setTimeout(() => void attach(), STORAGE_ATTACH_RETRY_MS);
        return;
      }

      if (!active) return;
      ready = true;
      await readStored();
    };

    void attach();
    return () => {
      active = false;
      clearTimeout(retryTimer);
      subscription?.();
      unsubscribeCommits();
    };
  }, []);

  return hidden;
}
