import { useEffect, useMemo, useRef } from 'react';

import { createSharedTransferReconciler } from 'lib/perps/transfer-reconciler-core';
import { predictionsTradeAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPredictionsConfig } from 'lib/remote-config/values';

import type { PredictionsFundingAdapter } from './funding/adapter';
import { buildDefaultPredictionsFundingAdapters } from './funding/default-adapters';
import { reconcilePredictionsTransfers } from './funding/reconciler';
import { buildWalletPredictionsSigner } from './signing';
import { usePredictionsStore } from './store';
import { syncActivePredictionsTransfers } from './use-predictions-exposure-bootstrap';
import { createPredictionVenueClient } from './venues/hyperliquid-hip4/venue-client';

const PREDICTIONS_RECONCILE_INTERVAL_MS = 15_000;

export interface SharedPredictionsTransferReconcileInput {
  accountId: string;
  closeOnly: boolean;
  adapters: readonly PredictionsFundingAdapter[];
  snapshot?: BridgeConfigSnapshot;
}

/**
 * Serializes per-account Predictions transfer reconciliation across router root and `/predictions*`
 * screens and refreshes `hasActiveTransfers` after each pass.
 */
export const runSharedPredictionsTransferReconcile =
  createSharedTransferReconciler<SharedPredictionsTransferReconcileInput>({
    featureSection: 'predictions',
    isCloseOnlyFromSnapshot: snapshot => {
      const availability = predictionsTradeAvailability(snapshot);
      return availability.state === 'unavailable' && availability.reason !== 'pending';
    },
    reconcile: reconcilePredictionsTransfers,
    syncActiveTransfers: syncActivePredictionsTransfers
  });

/**
 * Runs background transfer reconciliation at router root while unlocked so active
 * deposits/withdrawals and CCTP Hop 2/3 Spot sweeps complete off `/predictions*`.
 */
export function usePredictionsTransferReconciler(
  enabled: boolean,
  accountPublicKey: string | undefined,
  snapshot: BridgeConfigSnapshot,
  closeOnly: boolean
): void {
  const predictionsConfig = selectPredictionsConfig(snapshot);
  const apiUrl = predictionsConfig?.apiUrl;
  const venueId = predictionsConfig?.venue ?? 'hyperliquid-hip4';
  const wsBaseUrl = predictionsConfig?.wsBaseUrl;
  const activeApiUrl = enabled && accountPublicKey && snapshot.status === 'ready' ? apiUrl : undefined;

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const venueClient = useMemo(
    () =>
      activeApiUrl
        ? createPredictionVenueClient(venueId, {
            apiUrl: activeApiUrl,
            wsUrl: wsBaseUrl,
            signer: buildWalletPredictionsSigner()
          })
        : null,
    [activeApiUrl, venueId, wsBaseUrl]
  );
  const adapters = useMemo(
    () => (venueClient ? buildDefaultPredictionsFundingAdapters({ venueClient }) : []),
    [venueClient]
  );
  const hasActiveTransfers = usePredictionsStore(s => s.hasActiveTransfers);

  useEffect(() => {
    if (!activeApiUrl || !accountPublicKey || adapters.length === 0 || !hasActiveTransfers) return undefined;

    let cancelled = false;
    let running = false;

    const tick = async () => {
      if (cancelled || running) return;
      running = true;
      try {
        await runSharedPredictionsTransferReconcile({
          accountId: accountPublicKey,
          closeOnly,
          adapters,
          snapshot: snapshotRef.current
        });
      } catch {
        // Reconcile is best-effort
      } finally {
        running = false;
      }
    };

    void tick();
    const timer = setInterval(() => void tick(), PREDICTIONS_RECONCILE_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeApiUrl, accountPublicKey, adapters, closeOnly, hasActiveTransfers]);
}
