import { usePredictionsStore } from 'lib/predictions/store';
import { resolvePredictionsAvailability, type ResolvedPredictionsAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PredictionsConfig } from 'lib/remote-config/schema';
import { type BridgeConfigSnapshotOptions, useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPredictionsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';

export interface PredictionsAvailability extends ResolvedPredictionsAvailability {
  snapshot: BridgeConfigSnapshot;
  config: PredictionsConfig | null;
  termsVersion: string | null;
  acceptedTermsVersion?: string;
}

const LOADING_SNAPSHOT: BridgeConfigSnapshot = {
  status: 'loading',
  network: 'mainnet',
  config: null,
  derived: null,
  lastFetch: null,
  geo: undefined
};

export function usePredictionsAvailability(options?: BridgeConfigSnapshotOptions): PredictionsAvailability {
  const snapshot = useBridgeConfigSnapshot(options);
  const effectiveSnapshot = snapshot ?? LOADING_SNAPSHOT;
  const predictionsConfig = selectPredictionsConfig(effectiveSnapshot);
  const expectedApiUrl = predictionsConfig?.apiUrl ?? null;

  const hasAnyExposure = usePredictionsStore(s => s.hasAnyExposure);
  const exposureChecking = usePredictionsStore(s => s.exposureChecking);
  const hydratedAccountPublicKey = usePredictionsStore(s => s.hydratedAccountPublicKey);
  const hydratedApiUrl = usePredictionsStore(s => s.hydratedApiUrl);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);
  const currentAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);

  const accountMismatch =
    Boolean(currentAccountPublicKey) &&
    hydratedAccountPublicKey !== null &&
    hydratedAccountPublicKey !== currentAccountPublicKey;
  const apiUrlMismatch = Boolean(expectedApiUrl) && hydratedApiUrl !== null && hydratedApiUrl !== expectedApiUrl;

  const resolved = resolvePredictionsAvailability(effectiveSnapshot, {
    hasAnyExposure,
    exposureChecking,
    accountMismatch,
    apiUrlMismatch
  });

  return {
    ...resolved,
    snapshot: effectiveSnapshot,
    config: predictionsConfig,
    termsVersion: predictionsConfig?.termsVersion ?? null,
    acceptedTermsVersion
  };
}
