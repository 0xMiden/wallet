import { useEffect, useRef, useState } from 'react';

import useSWR, { mutate } from 'swr';

import { fetchFromStorage, onStorageChanged } from 'lib/miden/front/storage';

const COMMAND_HIDE_BALANCES_KEY = 'command_hide_balances';

/**
 * Non-suspending reader for Command's `command_hide_balances` privacy setting.
 * Safe inside both suspended Command routes and non-suspended Extension/Mobile sub-pages.
 */
export function useRewardsPrivacyHidden(): boolean {
  const { data } = useSWR<boolean | null>(COMMAND_HIDE_BALANCES_KEY, null, { suspense: false });
  const [privacy, setPrivacy] = useState({ resolved: false, hidden: true });
  const cacheValueRef = useRef(data);
  const swrUpdatedRef = useRef(false);

  useEffect(() => {
    if (data === undefined) {
      cacheValueRef.current = undefined;
      return;
    }
    if (data === cacheValueRef.current && privacy.resolved) return;
    cacheValueRef.current = data;
    swrUpdatedRef.current = true;
    setPrivacy({ resolved: true, hidden: Boolean(data) });
  }, [data, privacy.resolved]);

  useEffect(() => {
    let active = true;
    let changedSinceReadStarted = false;
    let unsubscribe: ReturnType<typeof onStorageChanged> | undefined;
    try {
      unsubscribe = onStorageChanged<unknown>(COMMAND_HIDE_BALANCES_KEY, value => {
        if (!active) return;
        changedSinceReadStarted = true;
        const hidden = Boolean(value);
        cacheValueRef.current = value === undefined ? null : hidden;
        setPrivacy({ resolved: true, hidden });
        void mutate(COMMAND_HIDE_BALANCES_KEY, value === undefined ? null : hidden, { revalidate: false });
      });
    } catch {
      setPrivacy({ resolved: true, hidden: true });
      return () => {
        active = false;
      };
    }

    const readInitialValue = async () => {
      try {
        if (unsubscribe?.attached) await unsubscribe.attached;
        if (!active) return;
        const value = await fetchFromStorage<boolean>(COMMAND_HIDE_BALANCES_KEY);
        if (!active || changedSinceReadStarted || swrUpdatedRef.current) return;
        const normalized = typeof value === 'boolean' ? value : null;
        const hidden = normalized === true;
        cacheValueRef.current = normalized;
        void mutate(COMMAND_HIDE_BALANCES_KEY, normalized, { revalidate: false });
        setPrivacy({ resolved: true, hidden });
      } catch {
        if (active && !changedSinceReadStarted && !swrUpdatedRef.current) {
          setPrivacy({ resolved: true, hidden: true });
        }
      }
    };

    void readInitialValue();
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  return privacy.resolved ? privacy.hidden : true;
}
