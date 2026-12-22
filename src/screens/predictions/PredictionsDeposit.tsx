import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { AmountInput } from 'components/AmountInput';
import {
  Button,
  ButtonVariant,
  Card,
  ErrorLine,
  Notice,
  Pill,
  Skeleton,
  StatusBadge,
  SwipeToConfirm,
  UsdAmount,
  WaveDots
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import type { IPredictionsTransfer } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { isMobile } from 'lib/platform';
import { classifyPredictionsError, PredictionsError } from 'lib/predictions/errors';
import { type PredictionsFundingAdapter, type PredictionsFundingQuote } from 'lib/predictions/funding/adapter';
import { usePredictionsStore } from 'lib/predictions/store';
import { syncActivePredictionsTransfers } from 'lib/predictions/use-predictions-exposure-bootstrap';
import { selectPredictionsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import { isUsdcxFaucet } from 'lib/usdcx/withdrawal';
import { HistoryAction, navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { PredictionsOnboarding } from './PredictionsOnboarding';
import { usePredictionsRuntime } from './usePredictionsRuntime';
import { buildPerpsSnapshotQuoteKey } from '../perps/usePerpsFundingQuote';

const DEPOSIT_PRESETS = ['10', '25', '50', '100'] as const;

/**
 * Spot-first Predictions USDC deposit screen supporting direct NEAR Intents deposits
 * and Arbitrum CCTP bridge deposits with live transfer & sweep tracking.
 */
export const PredictionsDeposit: FC = () => {
  const { t } = useTranslation();
  const handleBack = useBackWithFallback('/markets/predictions');

  const { closeOnly, snapshot, predictionsConfig, accountPublicKey, fundingAdapters, refreshSnapshot } =
    usePredictionsRuntime();

  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const slippageBps = usePredictionsStore(s => s.slippageBps);
  const acceptedTermsVersion = usePredictionsStore(s => s.acceptedTermsVersion);
  const prefsScopeKey = usePredictionsStore(s => s.prefsScopeKey);
  const prefsHydratedScopeKey = usePredictionsStore(s => s.prefsHydratedScopeKey);
  const walletBalances = useWalletStore(s => (accountPublicKey ? s.balances?.[accountPublicKey] : undefined));

  const availableAdapters = useMemo<PredictionsFundingAdapter[]>(
    () => fundingAdapters.filter(a => a.isAvailable(snapshot, 'deposit')),
    [fundingAdapters, snapshot]
  );

  const [selectedRail, setSelectedRail] = useState<'near-intents' | 'usdcx-cctp'>('near-intents');
  const [selectedBurnerIdx, setSelectedBurnerIdx] = useState(activeBurnerIndex);
  const [amountUsd, setAmountUsd] = useState('');
  const [quoteState, setQuoteState] = useState<{ key: string; quote: PredictionsFundingQuote } | null>(null);
  const [quoteFailed, setQuoteFailed] = useState(false);
  const [quotePending, setQuotePending] = useState(false);
  const [quoteAttempt, setQuoteAttempt] = useState(0);
  const [activeTransfers, setActiveTransfers] = useState<IPredictionsTransfer[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const adapter = useMemo(
    () => availableAdapters.find(a => a.rail === selectedRail) ?? availableAdapters[0],
    [availableAdapters, selectedRail]
  );
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const adapterRail = adapter?.rail ?? null;
  const effectiveRail = adapterRail ?? selectedRail;
  const snapshotKey = useMemo(() => buildPerpsSnapshotQuoteKey(snapshot), [snapshot]);

  const walletUsdcBalance = useMemo(() => {
    if (!walletBalances) return null;
    let match: (typeof walletBalances)[number] | undefined;
    if (effectiveRail === 'usdcx-cctp') {
      const nativeAssetId = getNativeAssetIdSync();
      if (!nativeAssetId) return null;
      match = walletBalances.find(item => isUsdcxFaucet(item.tokenId));
    } else {
      const remoteCfg = selectPredictionsConfig(snapshot);
      const configuredFaucets = (remoteCfg?.funding?.nearIntents?.midenAssets ?? [])
        .map(a => a.faucetId)
        .filter((id): id is string => Boolean(id));
      if (configuredFaucets.length === 0) return null;
      match = walletBalances.find(item =>
        configuredFaucets.some(faucetId => sameWalletAccountId(item.tokenId, faucetId))
      );
    }
    if (!match) return 0;
    if (!Number.isFinite(match.balance)) return null;
    return Math.max(0, match.balance);
  }, [effectiveRail, snapshot, walletBalances]);

  const selectedBurner = useMemo(
    () => burners.find(b => b.index === selectedBurnerIdx) ?? burners[0],
    [burners, selectedBurnerIdx]
  );
  const selectedBurnerIndex = selectedBurner?.index ?? null;
  const selectedBurnerAddress = selectedBurner?.address;
  const selectedSnap = selectedBurner ? burnerSnapshots[selectedBurner.index] : undefined;
  const activated = selectedSnap?.activated ?? false;

  const termsVersion = predictionsConfig?.termsVersion || 'v1';
  const prefsHydrating = !closeOnly && (prefsScopeKey === null || prefsHydratedScopeKey !== prefsScopeKey);
  const needsOnboarding = !closeOnly && acceptedTermsVersion !== termsVersion;

  useEffect(() => {
    setSelectedBurnerIdx(activeBurnerIndex);
  }, [accountPublicKey, activeBurnerIndex]);

  useEffect(() => {
    setActiveTransfers([]);
    if (!accountPublicKey) {
      return undefined;
    }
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
      .catch(() => {
        if (!cancelled) {
          setActiveTransfers([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  const numericAmount = Number(amountUsd);
  const validPositiveAmount = amountUsd.trim() !== '' && Number.isFinite(numericAmount) && numericAmount > 0;
  const exceedsWalletUsdc =
    walletUsdcBalance !== null && validPositiveAmount && new BigNumber(amountUsd).gt(walletUsdcBalance);

  const requestKey = JSON.stringify([
    snapshotKey,
    accountPublicKey,
    selectedBurnerIndex,
    selectedBurnerAddress,
    adapterRail,
    amountUsd,
    slippageBps,
    quoteAttempt,
    activated,
    closeOnly,
    needsOnboarding,
    prefsHydrating,
    validPositiveAmount,
    exceedsWalletUsdc
  ]);
  const quote = quoteState?.key === requestKey ? quoteState.quote : null;

  useEffect(() => {
    setQuoteState(null);
    setQuoteFailed(false);
    setQuotePending(false);
    setErrorMsg(null);
    if (closeOnly || prefsHydrating || needsOnboarding || !validPositiveAmount || exceedsWalletUsdc) return undefined;
    const activeAdapter = adapterRef.current;
    if (!activeAdapter || selectedBurnerIndex === null || !selectedBurnerAddress || !accountPublicKey) return undefined;

    let cancelled = false;
    setQuotePending(true);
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
        if (!cancelled) setQuoteState({ key: requestKey, quote: res });
      })
      .catch(() => {
        if (!cancelled) setQuoteFailed(true);
      })
      .finally(() => {
        if (!cancelled) setQuotePending(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    accountPublicKey,
    activated,
    amountUsd,
    closeOnly,
    exceedsWalletUsdc,
    requestKey,
    selectedBurnerAddress,
    selectedBurnerIndex,
    slippageBps,
    needsOnboarding,
    prefsHydrating,
    validPositiveAmount
  ]);

  const canSubmit = Boolean(
    accountPublicKey &&
    adapter &&
    selectedBurner &&
    quote &&
    validPositiveAmount &&
    !exceedsWalletUsdc &&
    !submitting &&
    !closeOnly &&
    !prefsHydrating &&
    !needsOnboarding
  );

  const handleSubmit = async () => {
    if (needsOnboarding) {
      return;
    }
    if (
      !accountPublicKey ||
      !adapter ||
      !selectedBurner ||
      !quote ||
      !validPositiveAmount ||
      exceedsWalletUsdc ||
      submitting ||
      submittingRef.current ||
      closeOnly
    ) {
      return;
    }
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerIndex = selectedBurner.index;
    const capturedEpoch = usePredictionsStore.getState().sessionEpoch;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const result = await adapter.executeDeposit({
        snapshot,
        accountPublicKey: capturedAccountKey,
        burnerIndex: capturedBurnerIndex,
        burnerAddress: selectedBurner.address,
        burnerActivated: activated,
        amountUsd: amountUsd.trim(),
        slippageBps
      });
      if (accountPublicKeyRef.current !== capturedAccountKey) return;
      await syncActivePredictionsTransfers(capturedAccountKey, capturedEpoch).catch(() => undefined);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      if (result?.transfer?.midenTxId) {
        navigate(`/generating-transaction/${encodeURIComponent(result.transfer.midenTxId)}`, HistoryAction.Replace);
        return;
      }
      await refreshSnapshot(capturedBurnerIndex, undefined, { force: true }).catch(() => undefined);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      navigate('/predictions');
    } catch (err) {
      const classified =
        err instanceof PredictionsError ? err : classifyPredictionsError(err, 'predictionsFundingSubmitFailed');
      if (classified.code === 'NETWORK' || classified.code === 'RATE_LIMITED') {
        if (accountPublicKeyRef.current === capturedAccountKey) {
          await syncActivePredictionsTransfers(capturedAccountKey, capturedEpoch).catch(() => undefined);
        }
      }
      if (mountedRef.current && accountPublicKeyRef.current === capturedAccountKey) {
        setErrorMsg(t(classified.userErrorId));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const railLabelFor = (rail: 'near-intents' | 'usdcx-cctp') =>
    rail === 'near-intents' ? t('predictionsFundingRailNear') : t('predictionsFundingRailCctp');

  if (!closeOnly && (prefsHydrating || needsOnboarding)) {
    return (
      <SubPageLayout
        data-testid="predictions-deposit"
        title={t('predictionsDepositTitle')}
        commandTitle={t('predictionsDepositTitle')}
        onBack={handleBack}
      >
        {prefsHydrating ? (
          <Skeleton data-testid="predictions-deposit-loading" className="h-32 w-full rounded-2xl" />
        ) : (
          <PredictionsOnboarding inline open onOpenChange={() => undefined} termsVersion={termsVersion} />
        )}
      </SubPageLayout>
    );
  }

  return (
    <SubPageLayout
      data-testid="predictions-deposit"
      title={t('predictionsDepositTitle')}
      commandTitle={t('predictionsDepositTitle')}
      onBack={handleBack}
      footer={
        isMobile() ? (
          <SwipeToConfirm
            accent="predictions"
            label={t('predictionsSwipeToDeposit')}
            disabled={!canSubmit}
            loading={submitting}
            onConfirm={() => void handleSubmit()}
            data-testid="predictions-deposit-submit"
          />
        ) : (
          <Button
            accent="predictions"
            title={t('predictionsDeposit')}
            isLoading={submitting}
            disabled={!canSubmit}
            className="w-full max-w-none"
            data-testid="predictions-deposit-submit"
            onClick={() => void handleSubmit()}
          />
        )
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

      <Card surface="fill" padding="tile" className="border border-hairline">
        <AmountInput
          value={amountUsd}
          preservePrecision
          decimalsLimit={6}
          prefix="$"
          accent="predictions"
          label={
            <div className="flex items-center justify-between text-caption text-muted">
              <span>{t('predictionsDepositAmountLabel')}</span>
              {walletUsdcBalance !== null && (
                <span data-testid="predictions-deposit-available" className="tabular-nums">
                  {t('predictionsCashAvailableWithAmount', {
                    amount: formatUsdDisplay(walletUsdcBalance, { rounding: 'down' })
                  })}
                </span>
              )}
            </div>
          }
          aria-label={t('predictionsDepositAmountLabel')}
          data-testid="predictions-deposit-amount"
          unitControl={
            walletUsdcBalance !== null && walletUsdcBalance > 0 ? (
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
            ) : undefined
          }
          onValueChange={value => setAmountUsd(value ?? '')}
        />
      </Card>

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

      {quotePending && <WaveDots label={t('calculatingQuote')} className="px-1 py-2 text-muted" />}
      {quote && !exceedsWalletUsdc && (
        <div
          data-testid="predictions-deposit-quote"
          className="flex flex-col gap-2 rounded-2xl border border-hairline bg-fill p-4 text-body-sm tabular-nums"
        >
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('predictionsFundingRailLabel')}</span>
            <span className="font-semibold text-ink">{railLabelFor(quote.rail)}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('predictionsFundingFeeRow')}</span>
            <UsdAmount amount={quote.feeUsd} rounding="up" renderText={text => `-${text}`} className="text-ink" />
          </div>
          {Number(quote.activationFeeUsd) > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-muted">{t('predictionsActivationFeeRow')}</span>
              <UsdAmount
                amount={quote.activationFeeUsd}
                rounding="up"
                renderText={text => `-${text}`}
                className="text-ink"
              />
            </div>
          )}
          <div className="flex items-center justify-between border-t border-hairline pt-2 font-bold">
            <span className="text-ink">{t('predictionsEstimatedSpotCredit')}</span>
            <UsdAmount amount={quote.estimatedNetUsd} rounding="down" className="text-ink" />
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

      {quoteFailed && !exceedsWalletUsdc && (
        <div className="flex items-center justify-between gap-2">
          <ErrorLine errorId="predictionsFundingQuoteFailed">{t('predictionsFundingQuoteFailed')}</ErrorLine>
          <Button
            size="sm"
            variant={ButtonVariant.Secondary}
            title={t('retry')}
            onClick={() => setQuoteAttempt(n => n + 1)}
          />
        </div>
      )}
      <ErrorLine errorId="predictionsFundingSubmitFailed">{errorMsg}</ErrorLine>
    </SubPageLayout>
  );
};
