import React, { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { getAddress } from 'viem';

import { IconName } from 'app/icons/v2';
import { CopyButton } from 'components/ui/CopyButton';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { EmptyState } from 'components/ui/EmptyState';
import { Pill } from 'components/ui/Pill';
import { SubPageLayout, SubPageSection } from 'components/ui/SubPageLayout';
import type { IShieldBurner } from 'lib/miden/db/types';
import { createShieldEthCall, formatShieldUsdcBalance, useShieldTabState } from 'lib/miden/front/use-shield';
import {
  SHIELD_CHAIN_METADATA,
  SHIELD_DEFAULT_CHAIN_ID,
  SHIELD_SUPPORTED_CHAIN_IDS,
  shieldChainById
} from 'lib/shield/constants';
import {
  DEFAULT_SCAN_EPOCHS_PER_SITE,
  DEFAULT_SCAN_SITE_BATCH,
  scanShieldRecoveryBatch,
  type DiscoveredShieldBurner
} from 'lib/shield/recovery/scanner';
import { cn } from 'lib/ui/util';

import { ShieldBurnSweepModal } from './ShieldBurnSweepModal';
import { SHIELD_ZONE_THEME, shieldHostnameOf, truncateEvmAddress } from './ShieldZoneStyles';

export const RetiredShieldsSection: React.FC = () => {
  const { t } = useTranslation();
  const { accountPublicKey, actions } = useShieldTabState({ isSidePanel: false });
  const [burners, setBurners] = useState<IShieldBurner[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanChainId, setScanChainId] = useState(SHIELD_DEFAULT_CHAIN_ID);
  const [scannedCount, setScannedCount] = useState(0);
  const [nextSiteIndex, setNextSiteIndex] = useState(0);
  const [scanError, setScanError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredShieldBurner[]>([]);
  const [sweepTarget, setSweepTarget] = useState<{ burner: IShieldBurner; sweepOnly: boolean } | null>(null);
  const loadSeqRef = useRef(0);
  const scanSeqRef = useRef(0);

  const loadBurners = useCallback(async () => {
    const reqSeq = (loadSeqRef.current += 1);
    if (!accountPublicKey) {
      setBurners([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const list = await actions.listBurners(true);
      if (loadSeqRef.current === reqSeq) {
        setBurners(list);
      }
    } catch {
      if (loadSeqRef.current === reqSeq) {
        setBurners([]);
      }
    } finally {
      if (loadSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  }, [accountPublicKey, actions]);

  useEffect(() => {
    void loadBurners();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadBurners]);

  useEffect(() => {
    scanSeqRef.current += 1;
    setDiscovered([]);
    setScannedCount(0);
    setNextSiteIndex(0);
    setScanError(null);
    setScanning(false);
    setSweepTarget(null);
    return () => {
      scanSeqRef.current += 1;
    };
  }, [accountPublicKey]);

  const runRecoveryBatch = async (startSiteIndex: number, append: boolean) => {
    if (!accountPublicKey) return;
    const reqSeq = (scanSeqRef.current += 1);
    setScanning(true);
    setScanError(null);
    try {
      const res = await scanShieldRecoveryBatch({
        chainId: scanChainId,
        startSiteIndex,
        siteBatchSize: DEFAULT_SCAN_SITE_BATCH,
        epochsPerSite: DEFAULT_SCAN_EPOCHS_PER_SITE,
        previewAddresses: actions.previewAddresses,
        ethCall: createShieldEthCall(scanChainId)
      });
      if (scanSeqRef.current !== reqSeq) return;
      setScannedCount(prev => (append ? prev + res.scannedCount : res.scannedCount));
      setNextSiteIndex(startSiteIndex + DEFAULT_SCAN_SITE_BATCH);
      setDiscovered(prev => {
        if (!append) return res.discovered;
        const seen = new Set(prev.map(h => `${h.siteIndex}-${h.epoch}`));
        return [...prev, ...res.discovered.filter(h => !seen.has(`${h.siteIndex}-${h.epoch}`))];
      });
    } catch (err) {
      if (scanSeqRef.current !== reqSeq) return;
      setScanError(err instanceof Error && err.message ? err.message : t('shieldRecoveryScanFailed'));
    } finally {
      if (scanSeqRef.current === reqSeq) {
        setScanning(false);
      }
    }
  };

  const handleScanRecovery = () => runRecoveryBatch(0, false);
  const handleScanMore = () => runRecoveryBatch(nextSiteIndex, true);

  return (
    <SubPageLayout data-testid="retired-shields-page">
      <SubPageSection title={t('shieldRecoveryTitle')} description={t('shieldRecoveryDescription')}>
        <div className={cn(SHIELD_ZONE_THEME.public.cardSurfaceClass, 'flex flex-col gap-2.5 p-3')}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium">
              {t('shieldRecoveryBatchHint', {
                sites: DEFAULT_SCAN_SITE_BATCH,
                epochs: DEFAULT_SCAN_EPOCHS_PER_SITE,
                chain: shieldChainById(scanChainId)?.shortName ?? String(scanChainId)
              })}
            </span>
            <div className="flex items-center gap-1.5">
              <select
                aria-label={t('shieldChainSelectAria')}
                data-testid="shield-recovery-chain-select"
                value={scanChainId}
                disabled={scanning}
                onChange={e => {
                  scanSeqRef.current += 1;
                  setScanChainId(Number(e.target.value));
                  setScannedCount(0);
                  setNextSiteIndex(0);
                  setDiscovered([]);
                  setScanError(null);
                  setScanning(false);
                }}
                className="rounded-lg border border-[#C7D2FE] bg-pure-white px-2 py-1 text-[11px] font-semibold text-[#1E1B4B] outline-none dark:border-[#6366F1]/45 dark:bg-[#262362] dark:text-[#EEF2FF]"
              >
                {SHIELD_SUPPORTED_CHAIN_IDS.map(cid => (
                  <option key={cid} value={cid}>
                    {SHIELD_CHAIN_METADATA[cid]?.shortName ?? String(cid)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                data-testid="shield-recovery-scan-btn"
                disabled={scanning || !accountPublicKey}
                onClick={() => void handleScanRecovery()}
                className={SHIELD_ZONE_THEME.public.primaryBtnClass}
              >
                {scanning ? t('shieldRecoveryScanning') : t('shieldRecoveryScanButton')}
              </button>
            </div>
          </div>
          {scanError && (
            <div
              data-testid="shield-recovery-error"
              className="rounded-lg border border-[#F43F5E]/50 bg-[#FFF1F2] px-2.5 py-1.5 text-[11px] text-[#9F1239] dark:border-[#F43F5E]/40 dark:bg-[#4C0519]/75 dark:text-[#FECDD3]"
            >
              {scanError}
            </div>
          )}
          {scannedCount > 0 && !scanError && (
            <div
              data-testid="shield-recovery-results"
              className="flex items-center justify-between gap-2 text-xs text-muted"
            >
              <span>{t('shieldRecoveryScannedSummary', { scanned: scannedCount, found: discovered.length })}</span>
              {nextSiteIndex > 0 && (
                <button
                  type="button"
                  data-testid="shield-recovery-scan-more-btn"
                  disabled={scanning || !accountPublicKey}
                  onClick={() => void handleScanMore()}
                  className={SHIELD_ZONE_THEME.public.subtleBtnClass}
                >
                  {t('shieldRecoveryScanMore', { count: DEFAULT_SCAN_SITE_BATCH })}
                </button>
              )}
            </div>
          )}
          {discovered.map(hit => {
            const checksummedAddress = getAddress(hit.address);
            const matchedBurner = burners.find(b => b.address.toLowerCase() === checksummedAddress.toLowerCase());
            return (
              <div
                key={`${hit.siteIndex}-${hit.epoch}`}
                data-testid={`shield-recovery-hit-${hit.siteIndex}-${hit.epoch}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-[#C7D2FE]/90 px-2.5 py-1.5 text-xs dark:border-[#6366F1]/35"
              >
                <div className="min-w-0">
                  <div className="font-mono font-semibold select-text">{truncateEvmAddress(checksummedAddress)}</div>
                  <div className="text-[11px] text-muted">
                    {t('shieldSiteEpochLabel', { site: hit.siteIndex, epoch: hit.epoch })}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-semibold tabular-nums">${formatShieldUsdcBalance(hit.usdcBalance)} USDC</span>
                  <button
                    type="button"
                    data-testid={`shield-recovery-sweep-${hit.siteIndex}-${hit.epoch}`}
                    onClick={() =>
                      setSweepTarget(
                        matchedBurner
                          ? {
                              burner: { ...matchedBurner, chainId: scanChainId },
                              sweepOnly: !matchedBurner.retiredAt && matchedBurner.chainId !== scanChainId
                            }
                          : {
                              burner: {
                                origin: `recovered://site-${hit.siteIndex}`,
                                accountPublicKey: accountPublicKey ?? '',
                                siteIndex: hit.siteIndex,
                                epoch: hit.epoch,
                                retry: 0,
                                address: checksummedAddress,
                                mode: 'sticky',
                                chainId: scanChainId,
                                dirtyApprovals: false,
                                activeApprovals: [],
                                createdAt: Date.now(),
                                lastActiveAt: Date.now()
                              },
                              sweepOnly: true
                            }
                      )
                    }
                    className={SHIELD_ZONE_THEME.public.subtleBtnClass}
                  >
                    {t('shieldSweepAction')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </SubPageSection>

      {sweepTarget && accountPublicKey && (
        <ShieldBurnSweepModal
          key={`${accountPublicKey}-${sweepTarget.burner.origin}-${sweepTarget.burner.epoch}-${sweepTarget.burner.chainId}`}
          accountPublicKey={accountPublicKey}
          burner={sweepTarget.burner}
          chainId={sweepTarget.burner.chainId}
          actions={actions}
          sweepOnly={sweepTarget.sweepOnly}
          onClose={() => setSweepTarget(null)}
          onCompleted={() => {
            setSweepTarget(null);
            void loadBurners();
          }}
        />
      )}

      <SubPageSection title={t('shieldAllBurnersTitle')}>
        {loading ? (
          <div className="py-4 text-xs text-muted">{t('loading')}</div>
        ) : burners.length === 0 ? (
          <EmptyState
            icon={IconName.ShieldCheck}
            title={t('shieldNoBurnersTitle')}
            description={t('shieldNoBurnersDescription')}
            data-testid="retired-shields-empty"
          />
        ) : (
          <div className="flex flex-col gap-3">
            {burners.map(burner => {
              const isRetired = Boolean(burner.retiredAt);
              return (
                <div key={`${burner.origin}-${burner.epoch}`} data-testid="shield-burner-card">
                  <DetailCard>
                    <DetailRow label={shieldHostnameOf(burner.origin)}>
                      <div className="flex items-center gap-1.5">
                        <Pill size="sm" tone={isRetired ? 'muted' : 'positive'}>
                          {isRetired ? t('shieldBurnerRetired') : t('shieldBurnerActive')}
                        </Pill>
                        <Pill size="sm">{shieldChainById(burner.chainId)?.shortName ?? String(burner.chainId)}</Pill>
                      </div>
                    </DetailRow>
                    <DetailRow label={t('shieldBurnerAddressLabel')}>
                      <span className="font-mono text-xs select-text">{truncateEvmAddress(burner.address)}</span>
                      <CopyButton text={burner.address} />
                    </DetailRow>
                    <DetailRow label={t('shieldBurnerEpochLabel')}>
                      <span className="text-xs">
                        {t('shieldSiteEpochLabel', { site: burner.siteIndex, epoch: burner.epoch })}
                      </span>
                      <button
                        type="button"
                        data-testid={`shield-sweep-item-${burner.epoch}`}
                        onClick={() => setSweepTarget({ burner, sweepOnly: false })}
                        className={SHIELD_ZONE_THEME.public.subtleBtnClass}
                      >
                        {t('shieldSweepAction')}
                      </button>
                    </DetailRow>
                  </DetailCard>
                </div>
              );
            })}
          </div>
        )}
      </SubPageSection>
    </SubPageLayout>
  );
};
