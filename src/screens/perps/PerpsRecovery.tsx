import React, { FC, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Button, ButtonVariant, Card, ErrorLine } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { REDACTED_AMOUNT_TEXT, useHideBalances } from 'lib/markets/hooks';
import { PERPS_RECOVERY_BATCH_SIZE } from 'lib/perps/config';
import {
  type DiscoveredBurnerDetail,
  type ScanBurnersResult,
  scanNextPerpsBurnerBatch,
  scanPerpsBurners
} from 'lib/perps/recovery/scanner';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { usePerpsStore } from 'lib/perps/store';
import { truncateAddress } from 'utils/string';

import { formatBurnerIndexBadge } from './formatters';
import { usePerpsRuntime } from './usePerpsRuntime';

const PREVIEW_BATCH_SIZE = 20;

export const PerpsRecovery: FC = () => {
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
  const handleBack = useBackWithFallback('/settings/advanced');
  const { accountPublicKey, infoClient, refreshSnapshot } = usePerpsRuntime();
  const hydrateBurners = usePerpsStore(state => state.hydrateBurners);
  const setHasRestoredBurners = usePerpsStore(state => state.setHasRestoredBurners);

  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredBurnerDetail[]>([]);
  const [highestScanned, setHighestScanned] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanGenerationRef = useRef(0);
  const addressCacheRef = useRef<Map<number, Address>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanGenerationRef.current += 1;
      scanAbortRef.current?.abort('unmount');
      scanAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    scanGenerationRef.current += 1;
    scanAbortRef.current?.abort('account switched');
    scanAbortRef.current = null;
    addressCacheRef.current.clear();
    setScanning(false);
    setDiscovered([]);
    setHighestScanned(null);
    setErrorMsg(null);
  }, [accountPublicKey]);

  const isActiveScan = (generation: number, signal: AbortSignal): boolean =>
    mountedRef.current && !signal.aborted && scanGenerationRef.current === generation;

  const hydrateRecoveredBurners = async (
    targetAccountPublicKey: string,
    signer: ReturnType<typeof buildWalletPerpsSigner>,
    recovered: DiscoveredBurnerDetail[],
    generation: number,
    signal: AbortSignal
  ) => {
    if (recovered.length === 0) return;
    setHasRestoredBurners(true);
    if (typeof signer.perpsListBurners === 'function') {
      const latest = await signer.perpsListBurners(targetAccountPublicKey).catch(() => null);
      if (!isActiveScan(generation, signal)) return;
      if (latest) hydrateBurners(latest);
    }
    await Promise.allSettled(recovered.map(item => refreshSnapshot(item.index)));
  };

  const createDeriveAddress =
    (targetAccountPublicKey: string, generation: number, signal: AbortSignal) =>
    async (index: number): Promise<Address> => {
      if (!isActiveScan(generation, signal)) {
        throw new Error('Perps recovery scan cancelled');
      }
      const cached = addressCacheRef.current.get(index);
      if (cached) return cached;
      const signer = buildWalletPerpsSigner();
      const batchStart = Math.floor(index / PREVIEW_BATCH_SIZE) * PREVIEW_BATCH_SIZE;
      const list = await signer.perpsPreviewBurnerAddresses(targetAccountPublicKey, batchStart, PREVIEW_BATCH_SIZE);
      if (!isActiveScan(generation, signal)) {
        throw new Error('Perps recovery scan cancelled');
      }
      for (const item of list) {
        addressCacheRef.current.set(item.index, item.address);
      }
      const resolved = addressCacheRef.current.get(index);
      if (!resolved) {
        throw new Error(`Missing derived burner address for index ${index}`);
      }
      return resolved;
    };

  const executeScan = async (
    run: (ctx: {
      targetAccountPublicKey: string;
      infoClient: NonNullable<typeof infoClient>;
      signer: ReturnType<typeof buildWalletPerpsSigner>;
      deriveAddress: (index: number) => Promise<Address>;
      signal: AbortSignal;
    }) => Promise<ScanBurnersResult>,
    onResult: (result: ScanBurnersResult) => void
  ) => {
    const client = infoClient;
    if (!client || !accountPublicKey || scanning) return;
    scanAbortRef.current?.abort('superseded');
    const controller = new AbortController();
    scanAbortRef.current = controller;
    const generation = ++scanGenerationRef.current;
    const targetAccountPublicKey = accountPublicKey;

    setScanning(true);
    setErrorMsg(null);
    const signer = buildWalletPerpsSigner();
    try {
      const result = await run({
        targetAccountPublicKey,
        infoClient: client,
        signer,
        deriveAddress: createDeriveAddress(targetAccountPublicKey, generation, controller.signal),
        signal: controller.signal
      });
      if (!isActiveScan(generation, controller.signal)) return;
      onResult(result);
      setHighestScanned(result.highestScannedIndex);
      await hydrateRecoveredBurners(targetAccountPublicKey, signer, result.discovered, generation, controller.signal);
    } catch {
      if (isActiveScan(generation, controller.signal)) {
        setErrorMsg(t('perpsRecoveryFailed'));
      }
    } finally {
      if (scanAbortRef.current === controller) {
        scanAbortRef.current = null;
      }
      if (isActiveScan(generation, controller.signal)) {
        setScanning(false);
      }
    }
  };

  const runGapScan = () =>
    executeScan(
      ({ targetAccountPublicKey, infoClient: client, signer, deriveAddress, signal }) =>
        scanPerpsBurners({
          accountPublicKey: targetAccountPublicKey,
          deriveAddress,
          infoClient: client,
          signer,
          signal
        }),
      result => setDiscovered(result.discovered)
    );

  const scanNextBatch = () => {
    const startIndex = (highestScanned ?? -1) + 1;
    return executeScan(
      ({ targetAccountPublicKey, infoClient: client, signer, deriveAddress, signal }) =>
        scanNextPerpsBurnerBatch({
          accountPublicKey: targetAccountPublicKey,
          startIndex,
          batchSize: PERPS_RECOVERY_BATCH_SIZE,
          deriveAddress,
          infoClient: client,
          signer,
          signal
        }),
      result =>
        setDiscovered(prev => {
          const byIndex = new Map(prev.map(item => [item.index, item]));
          for (const item of result.discovered) byIndex.set(item.index, item);
          return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
        })
    );
  };

  return (
    <SubPageLayout data-testid="perps-recovery" title={t('perpsRecoveryTitle')} onBack={handleBack}>
      <p className="text-body-sm text-muted">{t('perpsRecoveryDescription')}</p>

      <div className="flex flex-col gap-2">
        <Button
          accent="perps"
          title={scanning ? t('perpsRecoveryScanning') : t('perpsRecoveryRunScan')}
          isLoading={scanning}
          disabled={!infoClient || !accountPublicKey || scanning}
          data-testid="perps-recovery-run-scan"
          onClick={() => void runGapScan()}
        />

        {highestScanned !== null && (
          <Button
            variant={ButtonVariant.Secondary}
            title={t('perpsRecoveryScanNext')}
            disabled={!infoClient || !accountPublicKey || scanning}
            data-testid="perps-recovery-scan-next"
            onClick={() => void scanNextBatch()}
          />
        )}
      </div>

      <ErrorLine errorId="perpsRecoveryFailed">{errorMsg}</ErrorLine>

      {highestScanned !== null && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between text-caption text-muted">
            <span>{t('perpsRecoveryFoundCount', { count: discovered.length })}</span>
            <span className="tabular-nums">{t('perpsRecoveryScannedRange', { highest: highestScanned })}</span>
          </div>

          {discovered.length === 0 ? (
            <div className="rounded-2xl bg-fill p-4 text-center text-body-sm text-muted">
              {t('perpsRecoveryNoneFound')}
            </div>
          ) : (
            discovered.map(item => (
              <Card key={item.index} surface="fill" padding="tile" className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-row-title font-semibold text-ink">{formatBurnerIndexBadge(item.index)}</div>
                  <div className="text-caption text-muted tabular-nums">{truncateAddress(item.address, false, 6)}</div>
                </div>
                <span className="text-value text-ink tabular-nums">
                  {hideBalances ? REDACTED_AMOUNT_TEXT : formatUsdDisplay(item.accountValueUsd)}
                </span>
              </Card>
            ))
          )}
        </div>
      )}
    </SubPageLayout>
  );
};
