import { useEffect, useState } from 'react';

import { fetchFromStorage, onStorageChanged } from 'lib/miden/front/storage';

const COMMAND_HIDE_BALANCES_KEY = 'command_hide_balances';

/**
 * Non-suspending reader for Command's `command_hide_balances` privacy setting.
 * Safe inside both suspended Command routes and non-suspended Extension/Mobile sub-pages.
 */
export function useRewardsPrivacyHidden(): boolean {
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    let active = true;
    try {
      void fetchFromStorage<boolean>(COMMAND_HIDE_BALANCES_KEY)
        .then(value => {
          if (active && typeof value === 'boolean') setHidden(value);
        })
        .catch(() => {});
    } catch {
      // Ignore storage access errors in restricted/mocked environments
    }

    let unsubscribe: (() => void) | undefined;
    try {
      if (typeof onStorageChanged === 'function') {
        unsubscribe = onStorageChanged<boolean>(COMMAND_HIDE_BALANCES_KEY, next => {
          if (active) setHidden(Boolean(next));
        });
      }
    } catch {
      // Ignore listener setup failures in mocked test suites
    }

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  return hidden;
}
