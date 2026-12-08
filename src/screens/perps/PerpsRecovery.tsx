import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { Button, ButtonVariant, Card, ErrorLine } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_RECOVERY_BATCH_SIZE } from 'lib/perps/config';
import { type DiscoveredBurnerDetail, scanNextPerpsBurnerBatch, scanPerpsBurners } from 'lib/perps/recovery/scanner';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { usePerpsStore } from 'lib/perps/store';
import { goBack } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { formatBurnerIndexBadge } from './formatters';
import { usePerpsRuntime } from './usePerpsRuntime';

const PREVIEW_BATCH_SIZE = 20;

export const PerpsRecovery: FC = () => {
  const { t } = useTranslation();
  const { accountPublicKey, infoClient, refreshSnapshot } = usePerpsRuntime();
  const hydrateBurners = usePerpsStore(state => state.hydrateBurners);
  const setHasRestoredBurners = usePerpsStore(state => state.setHasRestoredBurners);

  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredBurnerDetail[]>([]);
  const [highestScanned, setHighestScanned] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const addressCacheRef = useRef<Map<number, Address>>(new Map());

  useEffect(() => {
    addressCacheRef.current.clear();
    setDiscovered([]);
    setHighestScanned(null);
    setErrorMsg(null);
  }, [accountPublicKey]);

  const hydrateRecoveredBurners = async (
    signer: ReturnType<typeof buildWalletPerpsSigner>,
    recovered: DiscoveredBurnerDetail[]
  ) => {
    if (recovered.length === 0) return;
    setHasRestoredBurners(true);
    if (typeof signer.perpsListBurners === 'function') {
      const latest = await signer.perpsListBurners(accountPublicKey).catch(() => null);
      if (latest) hydrateBurners(latest);
    }
    await Promise.allSettled(recovered.map(item => refreshSnapshot(item.index)));
  };

  const deriveAddress = useCallback(
    async (index: number): Promise<Address> => {
      const cached = addressCacheRef.current.get(index);
      if (cached) return cached;
      const signer = buildWalletPerpsSigner();
      const batchStart = Math.floor(index / PREVIEW_BATCH_SIZE) * PREVIEW_BATCH_SIZE;
      const list = await signer.perpsPreviewBurnerAddresses(accountPublicKey, batchStart, PREVIEW_BATCH_SIZE);
      for (const item of list) {
        addressCacheRef.current.set(item.index, item.address);
      }
      const resolved = addressCacheRef.current.get(index);
      if (!resolved) {
        throw new Error(`Missing derived burner address for index ${index}`);
      }
      return resolved;
    },
    [accountPublicKey]
  );

  const runGapScan = async () => {
    if (!infoClient || !accountPublicKey || scanning) return;
    setScanning(true);
    setErrorMsg(null);
    const signer = buildWalletPerpsSigner();
    try {
      const result = await scanPerpsBurners({
        accountPublicKey,
        deriveAddress,
        infoClient,
        signer
      });
      setDiscovered(result.discovered);
      setHighestScanned(result.highestScannedIndex);
      await hydrateRecoveredBurners(signer, result.discovered);
    } catch {
      setErrorMsg(t('perpsRecoveryFailed'));
    } finally {
      setScanning(false);
    }
  };

  const scanNextBatch = async () => {
    if (!infoClient || !accountPublicKey || scanning) return;
    setScanning(true);
    setErrorMsg(null);
    const signer = buildWalletPerpsSigner();
    const startIndex = (highestScanned ?? -1) + 1;
    try {
      const result = await scanNextPerpsBurnerBatch({
        accountPublicKey,
        startIndex,
        batchSize: PERPS_RECOVERY_BATCH_SIZE,
        deriveAddress,
        infoClient,
        signer
      });
      setDiscovered(prev => {
        const byIndex = new Map(prev.map(item => [item.index, item]));
        for (const item of result.discovered) byIndex.set(item.index, item);
        return Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
      });
      setHighestScanned(result.highestScannedIndex);
      await hydrateRecoveredBurners(signer, result.discovered);
    } catch {
      setErrorMsg(t('perpsRecoveryFailed'));
    } finally {
      setScanning(false);
    }
  };

  return (
    <SubPageLayout data-testid="perps-recovery" title={t('perpsRecoveryTitle')} onBack={goBack}>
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
                <span className="text-value text-ink tabular-nums">{formatUsdDisplay(item.accountValueUsd)}</span>
              </Card>
            ))
          )}
        </div>
      )}
    </SubPageLayout>
  );
};
