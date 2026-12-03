/**
 * React binding for the guardian auto-detection probe (issue #418).
 *
 * Owns the run-token / AbortController bookkeeping so both onboarding hosts —
 * `app/pages/Welcome.tsx` (which shows the result on the recovery-method
 * screen) and `app/pages/ForgotPassword/ForgotPassword.tsx` (which has no such
 * screen and just rides the result into `register()`) — behave identically.
 *
 * `lib/miden/guardian/discover` and `lib/miden/sdk/derive-seed` are imported
 * DYNAMICALLY: they pull the guardian client and the WASM SDK, which must not
 * land in the onboarding chunk that renders the very first screen.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { GuardianDiscoveryResult } from 'lib/miden/guardian/discover';
import { getGuardianOptionsForNetwork } from 'lib/miden-chain/constants';
import type { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import type { GuardianProbeState } from 'screens/onboarding/types';

/**
 * How long a caller that must block on the probe (ForgotPassword) waits before
 * giving up and registering with the stored endpoint. Deliberately short: the
 * probe has been running since seed entry (usually resolved long before the
 * user finishes their passcode), the stored endpoint is used on timeout anyway,
 * and blocking the final confirmation button for the probe's full worst case
 * would be 20s of pure waiting for what is normally just a refinement.
 */
export const GUARDIAN_PROBE_WAIT_DEADLINE_MS = 5_000;

/** Normalize a seed-phrase word array into the mnemonic string BIP-39 expects. */
function toMnemonic(words: readonly string[]): string {
  return words.join(' ').replace(/\s+/g, ' ').trim();
}

export interface GuardianProbeController {
  /** Current probe progress, safe to hand straight to `ImportRecoveryMethodScreen`. */
  state: GuardianProbeState;
  /**
   * Start (or restart) a probe for `words`. Resolves with the discovery result,
   * or `undefined` when the probe failed or was superseded by a newer run.
   * Never rejects — detection failing is an expected, recoverable outcome.
   */
  start: (words: readonly string[]) => Promise<GuardianDiscoveryResult | undefined>;
  /**
   * Same contract as `start`, for the seed-less import flow: probe the
   * operators with the pasted HOT secret key's commitment instead of
   * seed-derived cold keys.
   */
  startWithKey: (hotKeyHex: string) => Promise<GuardianDiscoveryResult | undefined>;
  /** Abort any in-flight probe and return to `idle` (e.g. backing out to seed entry). */
  reset: () => void;
}

/**
 * @param network - The network the recovery restores into, whose operators are probed. Defaults to the effective
 *   network at each start; a host that switches network only when it registers (ForgotPassword) names it.
 */
export function useGuardianProbe(network?: MIDEN_NETWORK_NAME): GuardianProbeController {
  const [state, setState] = useState<GuardianProbeState>({ status: 'idle' });
  // Monotonic token: only the newest run may publish. A stale probe finishing
  // late must not clobber the result of the seed the user actually entered.
  const runToken = useRef(0);
  const abortController = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abortController.current?.abort();
    };
  }, []);

  const reset = useCallback(() => {
    runToken.current += 1;
    abortController.current?.abort();
    abortController.current = null;
    setState({ status: 'idle' });
  }, []);

  // Shared run-token / abort / publish scaffolding; `start`/`startWithKey`
  // differ only in the loader that produces the discovery result.
  const run = useCallback(
    async (
      loader: (signal: AbortSignal, network: MIDEN_NETWORK_NAME) => Promise<GuardianDiscoveryResult>
    ): Promise<GuardianDiscoveryResult | undefined> => {
      runToken.current += 1;
      const token = runToken.current;

      abortController.current?.abort();
      const probeNetwork = network ?? getEffectiveNetworkName();
      // The gate reads the list discovery probes (the network's operators and its own custom Guardian): with none,
      // there is nothing to detect.
      if (getGuardianOptionsForNetwork(probeNetwork).length === 0) {
        abortController.current = null;
        setState({ status: 'idle' });
        return undefined;
      }
      const controller = new AbortController();
      abortController.current = controller;

      setState({ status: 'probing' });

      try {
        const result = await loader(controller.signal, probeNetwork);

        if (token !== runToken.current) return undefined;
        if (mounted.current) setState({ status: 'done', result });
        return result;
      } catch (error) {
        console.warn('[guardian/probe] Auto-detection failed, falling back to the manual picker:', error);
        if (token !== runToken.current) return undefined;
        if (mounted.current) {
          setState({ status: 'error', message: error instanceof Error ? error.message : String(error) });
        }
        return undefined;
      }
    },
    [network]
  );

  const start = useCallback(
    (words: readonly string[]) =>
      run(async (signal, probeNetwork) => {
        const [{ discoverGuardianForSeed }, { makeColdSeedDeriver }] = await Promise.all([
          import('lib/miden/guardian/discover'),
          import('lib/miden/sdk/derive-seed')
        ]);
        const deriveColdSeed = makeColdSeedDeriver(toMnemonic(words));
        return discoverGuardianForSeed(deriveColdSeed, {
          signal,
          network: probeNetwork,
          deriveFalconColdSeed: hdIndex => deriveColdSeed(hdIndex, 'falcon')
        });
      }),
    [run]
  );

  const startWithKey = useCallback(
    (hotKeyHex: string) =>
      run(async (signal, probeNetwork) => {
        // No derive-seed import: a pasted key needs no PBKDF2.
        const { discoverGuardianForHotKey } = await import('lib/miden/guardian/discover');
        return discoverGuardianForHotKey(hotKeyHex, { signal, network: probeNetwork });
      }),
    [run]
  );

  return { state, start, startWithKey, reset };
}
