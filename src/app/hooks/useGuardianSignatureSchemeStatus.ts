import { useEffect, useState, useSyncExternalStore } from 'react';

import { getGuardianSignatureSchemeStatus } from 'lib/miden/front/client';
import {
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  subscribeEffectiveEndpoints
} from 'lib/miden-chain/effective-endpoints';
import type { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

type Status = Awaited<ReturnType<typeof getGuardianSignatureSchemeStatus>>;

export function useGuardianSignatureSchemeStatus(account: WalletAccount | null, active = true, refresh = 0) {
  const network = useSyncExternalStore(subscribeEffectiveEndpoints, getEffectiveNetworkName);
  const rpcUrl = useSyncExternalStore(subscribeEffectiveEndpoints, getEffectiveRpcUrl);
  const [visibilityRefresh, setVisibilityRefresh] = useState(0);
  const [read, setRead] = useState<{
    account: WalletAccount;
    network: string;
    rpcUrl: string;
    refresh: number;
    visibilityRefresh: number;
    status?: Status;
  }>();
  const wallet = active && account?.type === WalletType.Guardian ? account : null;

  useEffect(() => {
    if (!wallet) return;
    const recheck = () => {
      if (document.visibilityState === 'visible') setVisibilityRefresh(value => value + 1);
    };
    document.addEventListener('visibilitychange', recheck);
    return () => document.removeEventListener('visibilitychange', recheck);
  }, [wallet]);

  useEffect(() => {
    setRead(undefined);
    if (!wallet) return;
    const scope = { account: wallet, network, rpcUrl, refresh, visibilityRefresh };
    let stale = false;
    void getGuardianSignatureSchemeStatus(wallet.publicKey)
      .then(status => {
        if (!stale) setRead({ ...scope, status });
      })
      .catch(() => {
        if (!stale) setRead(scope);
      });
    return () => {
      stale = true;
    };
  }, [wallet, network, rpcUrl, refresh, visibilityRefresh]);

  const current =
    read &&
    read.account === wallet &&
    read.network === network &&
    read.rpcUrl === rpcUrl &&
    read.refresh === refresh &&
    read.visibilityRefresh === visibilityRefresh
      ? read
      : undefined;
  return { status: current?.status, loading: !!wallet && !current, failed: !!current && !current.status };
}
