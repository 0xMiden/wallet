import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Button, ButtonVariant, Card, ErrorLine, Pill } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PREDICTIONS_RECOVERY_BATCH_SIZE } from 'lib/predictions/config';
import {
  type DiscoveredPredictionBurnerDetail,
  scanNextPredictionsBurnerBatch,
  scanPredictionsBurners
} from 'lib/predictions/recovery/scanner';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { usePredictionsRuntime } from './usePredictionsRuntime';

const PREVIEW_BATCH_SIZE = 20;

/**
 * Scanner discovering derived Predictions burner addresses (`0..19`) holding Spot USDC,
 * Perp USDC, or HIP-4 outcome shares so users can recover & withdraw funds in any state.
 */
export const PredictionsRecovery: FC = () => {
  const { t } = useTranslation();
  const handleBack = useBackWithFallback('/settings/advanced');

  const { accountPublicKey, venueClient, canOpenPredictions, refreshSnapshot } = usePredictionsRuntime();
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const hydrateBurners = usePredictionsStore(s => s.hydrateBurners);
  const setActiveBurner = usePredictionsStore(s => s.setActiveBurner);
  const setHasRestoredBurners = usePredictionsStore(s => s.setHasRestoredBurners);

  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredPredictionBurnerDetail[]>([]);
  const [highestScanned, setHighestScanned] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const addressCacheRef = useRef<Map<number, Address>>(new Map());
  const scanAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    scanAbortRef.current?.abort();
    addressCacheRef.current.clear();
    setDiscovered([]);
    setHighestScanned(null);
    setErrorMsg(null);
    return () => {
      scanAbortRef.current?.abort();
    };
  }, [accountPublicKey]);

  const appendDiscovered = useCallback((items: DiscoveredPredictionBurnerDetail[]) => {
    if (items.length === 0) return;
    setDiscovered(prev => {
      const byIndex = new Map(prev.map(item => [item.index, item]));
      for (const item of items) byIndex.set(item.index, item);
      return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
    });
  }, []);

  const deriveAddress = useCallback(
    async (index: number): Promise<Address> => {
      const cached = addressCacheRef.current.get(index);
      if (cached) return cached;
      const signer = buildWalletPredictionsSigner();
      const batchStart = Math.floor(index / PREVIEW_BATCH_SIZE) * PREVIEW_BATCH_SIZE;
      const list = await signer.predictionsPreviewBurnerAddresses(accountPublicKey, batchStart, PREVIEW_BATCH_SIZE);
      for (const item of list) {
        addressCacheRef.current.set(item.index, item.address);
      }
      const resolved = addressCacheRef.current.get(index);
      if (!resolved) {
        throw new Error(`Missing derived predictions burner address for index ${index}`);
      }
      return resolved;
    },
    [accountPublicKey]
  );

  const hydrateRecovered = async (
    signer: ReturnType<typeof buildWalletPredictionsSigner>,
    items: DiscoveredPredictionBurnerDetail[],
    signal: AbortSignal
  ) => {
    if (items.length === 0 || signal.aborted) return;
    setHasRestoredBurners(true);
    const latest = await signer.predictionsListBurners(accountPublicKey).catch(() => null);
    if (signal.aborted) return;
    if (latest) hydrateBurners(latest);
    await Promise.allSettled(items.map(item => refreshSnapshot(item.index)));
  };

  const runGapScan = async () => {
    if (!venueClient || !accountPublicKey || scanning) return;
    scanAbortRef.current?.abort();
    const controller = new AbortController();
    scanAbortRef.current = controller;
    setScanning(true);
    setErrorMsg(null);
    const signer = buildWalletPredictionsSigner();
    try {
      const result = await scanPredictionsBurners({
        accountPublicKey,
        deriveAddress,
        venueClient,
        signer,
        signal: controller.signal,
        onDiscovered: detail => {
          if (controller.signal.aborted) return;
          appendDiscovered([detail]);
          void signer
            .predictionsRestoreBurners(accountPublicKey, [
              { index: detail.index, activatedOnHyperCore: detail.activatedOnHyperCore }
            ])
            .then(() => hydrateRecovered(signer, [detail], controller.signal))
            .catch(() => undefined);
        }
      });
      if (!controller.signal.aborted) {
        appendDiscovered(result.discovered);
        setHighestScanned(result.highestScannedIndex);
        await hydrateRecovered(signer, result.discovered, controller.signal);
      }
    } catch {
      if (!controller.signal.aborted) {
        setErrorMsg(t('predictionsRecoveryFailed'));
      }
    } finally {
      if (scanAbortRef.current === controller) {
        setScanning(false);
      }
    }
  };

  const scanNextBatch = async () => {
    if (!venueClient || !accountPublicKey || scanning) return;
    scanAbortRef.current?.abort();
    const controller = new AbortController();
    scanAbortRef.current = controller;
    setScanning(true);
    setErrorMsg(null);
    const signer = buildWalletPredictionsSigner();
    const startIndex = (highestScanned ?? -1) + 1;
    try {
      const result = await scanNextPredictionsBurnerBatch({
        accountPublicKey,
        startIndex,
        batchSize: PREDICTIONS_RECOVERY_BATCH_SIZE,
        deriveAddress,
        venueClient,
        signer,
        signal: controller.signal,
        onDiscovered: detail => {
          if (controller.signal.aborted) return;
          appendDiscovered([detail]);
          void signer
            .predictionsRestoreBurners(accountPublicKey, [
              { index: detail.index, activatedOnHyperCore: detail.activatedOnHyperCore }
            ])
            .then(() => hydrateRecovered(signer, [detail], controller.signal))
            .catch(() => undefined);
        }
      });
      if (!controller.signal.aborted) {
        appendDiscovered(result.discovered);
        setHighestScanned(result.highestScannedIndex);
        await hydrateRecovered(signer, result.discovered, controller.signal);
      }
    } catch {
      if (!controller.signal.aborted) {
        setErrorMsg(t('predictionsRecoveryFailed'));
      }
    } finally {
      if (scanAbortRef.current === controller) {
        setScanning(false);
      }
    }
  };

  return (
    <SubPageLayout
      data-testid="predictions-recovery"
      title={t('predictionsRecoveryTitle')}
      commandTitle={t('predictionsRecoveryTitle')}
      onBack={handleBack}
    >
      <p className="text-body-sm text-muted">{t('predictionsRecoveryDescription')}</p>

      <div className="flex flex-wrap gap-2">
        <Button
          accent="predictions"
          size="lg"
          isLoading={scanning}
          disabled={!venueClient || !accountPublicKey || scanning}
          data-testid="predictions-recovery-scan"
          title={t('predictionsRecoveryScanButton')}
          onClick={() => void runGapScan()}
        />
        {highestScanned !== null && highestScanned < 19 && (
          <Button
            variant={ButtonVariant.Secondary}
            size="lg"
            disabled={scanning}
            data-testid="predictions-recovery-scan-more"
            title={t('predictionsRecoveryScanMore')}
            onClick={() => void scanNextBatch()}
          />
        )}
      </div>

      <ErrorLine errorId="predictionsRecoveryFailed">{errorMsg}</ErrorLine>

      {highestScanned !== null && (
        <div className="text-caption text-muted tabular-nums">
          {t('predictionsRecoveryScannedRange', { count: highestScanned + 1 })}
        </div>
      )}

      {highestScanned !== null && discovered.length === 0 && !scanning && (
        <Card surface="fill" className="p-5 text-center text-body-sm text-muted">
          {t('predictionsRecoveryNoneFound')}
        </Card>
      )}

      {discovered.length > 0 && (
        <div className="flex flex-col gap-2">
          {discovered.map(item => (
            <Card
              key={item.index}
              surface="fill"
              padding="tile"
              data-testid={`predictions-recovered-burner-${item.index}`}
              className="flex items-center justify-between gap-3 border border-hairline"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-row-title font-semibold text-ink">
                    {t('predictionsDefaultAddressName', { num: item.index + 1 })}
                  </span>
                  {item.index === activeBurnerIndex && (
                    <Pill size="tag" tone="selected" accent="predictions">
                      {t('predictionsActiveAddressBadge')}
                    </Pill>
                  )}
                </div>
                <div className="text-caption text-muted tabular-nums">{truncateAddress(item.address, false, 6)}</div>
                <div className="mt-0.5 text-caption text-muted tabular-nums">
                  {`Spot ${formatUsdDisplay(item.spotUsdcUsd)} · Shares ${item.outcomeSharesCount}`}
                </div>
              </div>
              {canOpenPredictions && (
                <Button
                  size="sm"
                  variant={ButtonVariant.Secondary}
                  className="border border-hairline bg-page text-ink hover:bg-fill-pressed"
                  title={t('predictionsOpenBurnerCta')}
                  onClick={() => {
                    setActiveBurner(item.index);
                    navigate('/predictions');
                  }}
                />
              )}
            </Card>
          ))}
        </div>
      )}
    </SubPageLayout>
  );
};
