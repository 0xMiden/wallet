import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Button, ButtonVariant, ErrorLine, Notice, Pill, StatusBadge, SwipeToConfirm } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import type { IPredictionsTransfer } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { type PredictionsFundingAdapter, type PredictionsFundingQuote } from 'lib/predictions/funding/adapter';
import { usePredictionsStore } from 'lib/predictions/store';
import { syncActivePredictionsTransfers } from 'lib/predictions/use-predictions-exposure-bootstrap';
import { selectPredictionsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { PredictionsOnboarding } from './PredictionsOnboarding';
import { usePredictionsRuntime } from './usePredictionsRuntime';

const DEPOSIT_PRESETS = ['10', '25', '50', '100'] as const;

/**
 * Spot-first Predictions USDC deposit screen supporting direct NEAR Intents deposits
 * and Arbitrum CCTP bridge deposits with live transfer & sweep tracking.
 */
export const PredictionsDeposit: FC = () => {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const handleBack = useBackWithFallback('/predictions');

  const { closeOnly, snapshot, predictionsConfig, accountPublicKey, fundingAdapters, refreshSnapshot } =
    usePredictionsRuntime();

  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const slippageBps = usePredictionsStore(s => s.slippageBps);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);
  const walletBalances = useWalletStore(s => (accountPublicKey ? s.balances?.[accountPublicKey] : undefined));

  const walletUsdcBalance = useMemo(() => {
    if (!walletBalances) return null;
    if (walletBalances.length === 0) return 0;
    const remoteCfg = selectPredictionsConfig(snapshot);
    const configuredFaucets = new Set(
      (remoteCfg?.funding?.nearIntents?.midenAssets ?? []).map(a => a.faucetId.toLowerCase())
    );
    const match =
      walletBalances.find(item => configuredFaucets.has(item.tokenId.toLowerCase())) ??
      walletBalances.find(item => {
        const sym = item.metadata?.symbol?.toUpperCase() ?? '';
        return sym === 'USDCX' || sym === 'USDC';
      });
    if (!match) return 0;
    if (!Number.isFinite(match.balance)) return null;
    return Math.max(0, match.balance);
  }, [snapshot, walletBalances]);

  const availableAdapters = useMemo<PredictionsFundingAdapter[]>(
    () => fundingAdapters.filter(a => a.isAvailable(snapshot, 'deposit')),
    [fundingAdapters, snapshot]
  );

  const [selectedRail, setSelectedRail] = useState<'near-intents' | 'usdcx-cctp'>('near-intents');
  const [selectedBurnerIdx, setSelectedBurnerIdx] = useState(activeBurnerIndex);
  const [amountUsd, setAmountUsd] = useState('50');
  const [quote, setQuote] = useState<PredictionsFundingQuote | null>(null);
  const [activeTransfers, setActiveTransfers] = useState<IPredictionsTransfer[]>([]);
  const [errorId, setErrorId] = useState<'predictionsFundingQuoteFailed' | 'predictionsFundingSubmitFailed' | null>(
    null
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const adapter = useMemo(
    () => availableAdapters.find(a => a.rail === selectedRail) ?? availableAdapters[0],
    [availableAdapters, selectedRail]
  );
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const adapterRail = adapter?.rail ?? null;
  const snapshotKey = `${snapshot.status}:${snapshot.network}:${Boolean(snapshot.config)}`;

  const selectedBurner = useMemo(
    () => burners.find(b => b.index === selectedBurnerIdx) ?? burners[0],
    [burners, selectedBurnerIdx]
  );
  const selectedBurnerIndex = selectedBurner?.index ?? null;
  const selectedBurnerAddress = selectedBurner?.address;
  const selectedSnap = selectedBurner ? burnerSnapshots[selectedBurner.index] : undefined;
  const activated = selectedSnap?.activated ?? false;

  const termsVersion = predictionsConfig?.termsVersion ?? null;
  const needsOnboarding = !closeOnly && Boolean(termsVersion) && acceptedTermsVersion !== termsVersion;
  const [onboardingOpen, setOnboardingOpen] = useState(needsOnboarding);

  useEffect(() => {
    setSelectedBurnerIdx(activeBurnerIndex);
  }, [activeBurnerIndex]);

  useEffect(() => {
    setQuote(null);
    setErrorId(null);
    setErrorMsg(null);
  }, [selectedBurnerIdx, selectedRail]);

  useEffect(() => {
    if (needsOnboarding) setOnboardingOpen(true);
  }, [needsOnboarding]);

  useEffect(() => {
    if (!accountPublicKey) return undefined;
    let cancelled = false;
    void Repo.predictionsTransfers
      .where('accountId')
      .equals(accountPublicKey)
      .reverse()
      .sortBy('createdAt')
      .then(rows => {
        if (!cancelled) {
          setActiveTransfers(
            rows.filter(
              r =>
                r.direction === 'deposit' &&
                !r.restoredFromBackup &&
                (r.status === 'pending' || r.status === 'submitted' || r.status === 'settling')
            )
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  useEffect(() => {
    setQuote(null);
    const activeAdapter = adapterRef.current;
    if (!activeAdapter || selectedBurnerIndex === null || !selectedBurnerAddress || !accountPublicKey) return undefined;
    const numeric = Number(amountUsd);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return undefined;
    }

    let cancelled = false;
    setErrorId(null);
    setErrorMsg(null);
    void activeAdapter
      .quoteDeposit({
        snapshot: snapshotRef.current,
        accountPublicKey,
        burnerIndex: selectedBurnerIndex,
        burnerAddress: selectedBurnerAddress,
        burnerActivated: activated,
        amountUsd: amountUsd.trim(),
        slippageBps
      })
      .then(res => {
        if (!cancelled) setQuote(res);
      })
      .catch(() => {
        if (!cancelled) {
          setQuote(null);
          setErrorId('predictionsFundingQuoteFailed');
          setErrorMsg(tRef.current('predictionsFundingQuoteFailed'));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    accountPublicKey,
    activated,
    adapterRail,
    amountUsd,
    selectedBurnerAddress,
    selectedBurnerIndex,
    slippageBps,
    snapshotKey
  ]);

  const handleSubmit = async () => {
    if (needsOnboarding && termsVersion) {
      setOnboardingOpen(true);
      return;
    }
    if (!adapter || !selectedBurner || !quote || submitting || closeOnly) return;
    setSubmitting(true);
    setErrorId(null);
    setErrorMsg(null);
    try {
      await adapter.executeDeposit({
        snapshot,
        accountPublicKey,
        burnerIndex: selectedBurner.index,
        burnerAddress: selectedBurner.address,
        burnerActivated: activated,
        amountUsd: amountUsd.trim(),
        slippageBps
      });
      await syncActivePredictionsTransfers(accountPublicKey);
      await refreshSnapshot(selectedBurner.index);
      navigate('/predictions');
    } catch {
      setErrorId('predictionsFundingSubmitFailed');
      setErrorMsg(t('predictionsFundingSubmitFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const railLabelFor = (rail: 'near-intents' | 'usdcx-cctp') =>
    rail === 'near-intents' ? t('predictionsFundingRailNear') : t('predictionsFundingRailCctp');

  const numericAmount = Number(amountUsd);
  const exceedsWalletUsdc =
    walletUsdcBalance !== null &&
    amountUsd.trim() !== '' &&
    Number.isFinite(numericAmount) &&
    new BigNumber(amountUsd).gt(walletUsdcBalance);
  const canSubmit = Boolean(adapter && selectedBurner && quote && !exceedsWalletUsdc && !submitting && !closeOnly);

  return (
    <SubPageLayout
      data-testid="predictions-deposit"
      title={t('predictionsDepositTitle')}
      commandTitle={t('predictionsDepositTitle')}
      onBack={handleBack}
      footer={
        <SwipeToConfirm
          accent="predictions"
          label={t('predictionsSwipeToDeposit')}
          disabled={!canSubmit}
          loading={submitting}
          onConfirm={() => void handleSubmit()}
          data-testid="predictions-deposit-submit"
        />
      }
    >
      <Notice tone="neutral">{t('predictionsDepositSpotFirstHint')}</Notice>

      {availableAdapters.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-caption text-muted">{t('predictionsFundingRailLabel')}</span>
          <div className="flex flex-wrap gap-2">
            {availableAdapters.map(item => (
              <Pill
                key={item.rail}
                size="sm"
                tone={adapter?.rail === item.rail ? 'selected' : 'neutral'}
                accent="predictions"
                onClick={() => setSelectedRail(item.rail)}
              >
                {railLabelFor(item.rail)}
              </Pill>
            ))}
          </div>
        </div>
      )}

      {burners.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-caption text-muted">{t('predictionsDestinationAddress')}</span>
          <div className="flex flex-wrap gap-1.5">
            {burners.map(burner => (
              <Pill
                key={burner.index}
                size="sm"
                tone={selectedBurner?.index === burner.index ? 'selected' : 'neutral'}
                accent="predictions"
                onClick={() => setSelectedBurnerIdx(burner.index)}
              >
                {truncateAddress(burner.address, false, 4)}
              </Pill>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between text-caption text-muted">
          <span>{t('predictionsDepositAmountLabel')}</span>
          {walletUsdcBalance !== null && (
            <span data-testid="predictions-deposit-available" className="tabular-nums">
              {t('predictionsCashAvailableWithAmount', { amount: formatUsdDisplay(walletUsdcBalance.toFixed(2)) })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            inputMode="decimal"
            value={amountUsd}
            data-testid="predictions-deposit-amount"
            onChange={e => setAmountUsd(e.target.value)}
            className="h-12 w-full min-w-0 flex-1 rounded-2xl border border-hairline bg-fill px-4 text-hero-value font-bold text-ink tabular-nums outline-none focus:border-accent-predictions"
          />
          {walletUsdcBalance !== null && walletUsdcBalance > 0 && (
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              className="border border-hairline bg-page text-ink hover:bg-fill-pressed"
              data-testid="predictions-deposit-max"
              title={t('max')}
              onClick={() =>
                setAmountUsd(new BigNumber(walletUsdcBalance).decimalPlaces(2, BigNumber.ROUND_DOWN).toFixed(2))
              }
            />
          )}
        </div>
      </div>

      {exceedsWalletUsdc && (
        <ErrorLine errorId="predictionsFundingSubmitFailed">{t('predictionsInsufficientWalletUsdc')}</ErrorLine>
      )}

      <div className="flex flex-wrap gap-1.5">
        {DEPOSIT_PRESETS.map(preset => (
          <Pill
            key={preset}
            size="sm"
            tone={amountUsd === preset ? 'selected' : 'neutral'}
            accent="predictions"
            onClick={() => setAmountUsd(preset)}
          >
            {`$${preset}`}
          </Pill>
        ))}
      </div>

      {quote && (
        <div className="flex flex-col gap-2 rounded-2xl border border-hairline bg-fill p-4 text-body-sm tabular-nums">
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('predictionsFundingRailLabel')}</span>
            <span className="font-semibold text-ink">{railLabelFor(quote.rail)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('predictionsFundingFeeRow')}</span>
            <span className="text-ink">{`-${formatUsdDisplay(quote.feeUsd)}`}</span>
          </div>
          {Number(quote.activationFeeUsd) > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-muted">{t('predictionsActivationFeeRow')}</span>
              <span className="text-ink">{`-${formatUsdDisplay(quote.activationFeeUsd)}`}</span>
            </div>
          )}
          <div className="flex items-center justify-between border-t border-hairline pt-2 font-bold">
            <span className="text-ink">{t('predictionsEstimatedSpotCredit')}</span>
            <span className="text-ink">{formatUsdDisplay(quote.estimatedNetUsd)}</span>
          </div>
        </div>
      )}

      {activeTransfers.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-caption font-semibold text-muted">{t('predictionsPendingTransfers')}</div>
          {activeTransfers.map(row => (
            <div
              key={row.id}
              className="flex items-center justify-between gap-2 rounded-2xl border border-hairline bg-fill p-3"
            >
              <div className="min-w-0">
                <div className="text-row-title font-semibold text-ink tabular-nums">
                  {`${formatUsdDisplay(row.amountUsd)} · ${railLabelFor(row.rail)}`}
                </div>
                {row.substage === 'awaiting-hypercore-sweep' && (
                  <div className="text-caption text-pending-ink">{t('predictionsAwaitingSweep')}</div>
                )}
              </div>
              <StatusBadge status="pending" size="sm" />
            </div>
          ))}
        </div>
      )}

      <ErrorLine errorId={errorId ?? 'predictionsFundingSubmitFailed'}>{errorMsg}</ErrorLine>

      {termsVersion && (
        <PredictionsOnboarding open={onboardingOpen} onOpenChange={setOnboardingOpen} termsVersion={termsVersion} />
      )}
    </SubPageLayout>
  );
};
