import { useEffect, useState } from 'react';

import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';

import { readUsdcxMinimumBurn } from './burn';
import { USDCX_MIN_BURN } from './constant';

/**
 * Review shows the wallet minimum until the faucet returns its minimum for the active RPC and faucet.
 * Submission reads the faucet minimum again.
 */
export function useBurnMinimum(enabled: boolean): bigint {
  const scope = enabled ? `${getEffectiveRpcUrl()}:${getNativeAssetIdSync() ?? ''}` : '';
  const [answer, setAnswer] = useState<{ scope: string; value: bigint }>();
  useEffect(() => {
    if (!enabled) {
      setAnswer(undefined);
      return;
    }
    let disposed = false;
    const controller = new AbortController();
    readUsdcxMinimumBurn({ signal: controller.signal }).then(
      value => {
        if (!disposed) setAnswer({ scope, value });
      },
      () => {
        // Cleanup aborts the signal; leave the default minimum on failed reads.
      }
    );
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [enabled, scope]);
  return enabled && answer?.scope === scope ? answer.value : USDCX_MIN_BURN;
}
