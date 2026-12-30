import { useEffect, useState } from 'react';

import { readUsdcxMinimumBurn } from './burn';
import { USDCX_MIN_BURN } from './constant';

/**
 * Review shows the wallet minimum until the faucet returns its minimum.
 * Submission reads the faucet minimum again.
 */
export function useBurnMinimum(enabled: boolean): bigint {
  const [minimum, setMinimum] = useState(USDCX_MIN_BURN);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const controller = new AbortController();
    readUsdcxMinimumBurn({ signal: controller.signal }).then(
      value => {
        if (!disposed) setMinimum(value);
      },
      () => {
        // Cleanup aborts the signal; ignore only once aborted or disposed.
      }
    );
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [enabled]);
  return minimum;
}
