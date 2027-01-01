import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { Icon, IconName } from 'app/icons/v2';
import { AmountInput } from 'components/AmountInput';
import {
  Button,
  ButtonVariant,
  Card,
  ErrorLine,
  Notice,
  Pill,
  SwipeToConfirm,
  UsdAmount,
  WaveDots
} from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { WalletUnlockAuthSheet, type WalletUnlockAuthResult } from 'components/WalletUnlockAuthSheet';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import type { IPredictionsTransfer } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { isMobile } from 'lib/platform';
import { PREDICTIONS_WITHDRAW3_MIN_USD } from 'lib/predictions/config';
import { classifyPredictionsError, PredictionsError } from 'lib/predictions/errors';
import { type PredictionsFundingAdapter, type PredictionsFundingQuote } from 'lib/predictions/funding/adapter';
import { usePredictionsStore } from 'lib/predictions/store';
import { syncActivePredictionsTransfers } from 'lib/predictions/use-predictions-exposure-bootstrap';
import { type PredictionsErrorCode, toPredictionsErrorCode } from 'lib/telemetry/ui-producer-diagnostics';
import { navigate } from 'lib/woozie';

import { usePredictionsRuntime } from './usePredictionsRuntime';
import { buildPerpsSnapshotQuoteKey } from '../perps/usePerpsFundingQuote';

const isActiveWithdrawTransfer = (r: IPredictionsTransfer): boolean =>
  r.direction === 'withdraw' &&
  !r.restoredFromBackup &&
  (r.status === 'pending' || r.status === 'submitted' || r.status === 'settling');

/**
 * Spot-first Predictions USDC withdrawal screen accessible in BOTH normal and Close-Only Safe Mode,
 * showing combined Spot USDC + Perp withdrawable funds and hardware-protector password confirmation.
 */
export const PredictionsWithdraw: FC = () => {
  const { t } = useTranslation();
  const handleBack = useBackWithFallback('/markets/predictions');

  const { snapshot, predictionsConfig, accountPublicKey, venueClient, fundingAdapters, refreshSnapshot } =
    usePredictionsRuntime();
  const { hasHardwareProtector } = useHardwareProtector();

  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const burnerSnapshots = usePredictionsStore(s => s.burnerSnapshots);
  const slippageBps = usePredictionsStore(s => s.slippageBps);

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const burnerSnap = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const spotUsdcStr = burnerSnap?.spotUsdcAvailableUsd ?? burnerSnap?.spotUsdcUsd ?? '0';
  const perpWithdrawableStr = burnerSnap?.perpWithdrawableUsd ?? '0';
  const combinedUsd = useMemo(() => {
    const spotBn = new BigNumber(spotUsdcStr);
    const perpBn = new BigNumber(perpWithdrawableStr);
    const safeSpot = spotBn.isFinite() ? BigNumber.max(0, spotBn) : new BigNumber(0);
    const safePerp = perpBn.isFinite() ? BigNumber.max(0, perpBn) : new BigNumber(0);
    return safeSpot.plus(safePerp);
  }, [perpWithdrawableStr, spotUsdcStr]);

  const availableAdapters = useMemo<PredictionsFundingAdapter[]>(
    () => fundingAdapters.filter(a => a.isAvailable(snapshot, 'withdraw')),
    [fundingAdapters, snapshot]
  );

  const [selectedRail, setSelectedRail] = useState<'near-intents' | 'usdcx-cctp'>('near-intents');
  const [amountUsd, setAmountUsd] = useState('');
  const [quoteState, setQuoteState] = useState<{ key: string; quote: PredictionsFundingQuote } | null>(null);
  const [quoteFailed, setQuoteFailed] = useState(false);
  const [quotePending, setQuotePending] = useState(false);
  const [quoteAttempt, setQuoteAttempt] = useState(0);
  const [errorState, setErrorState] = useState<{
    message: string;
    producer: 'execute_withdraw' | 'sweep_perp_to_spot';
    errorCode: PredictionsErrorCode;
  } | null>(null);
  const [authErrorState, setAuthErrorState] = useState<{
    message: string;
    errorCode: PredictionsErrorCode;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sweepingPerp, setSweepingPerp] = useState(false);
  const [authRequestKey, setAuthRequestKey] = useState<string | null>(null);
  const [activeWithdraws, setActiveWithdraws] = useState<IPredictionsTransfer[]>([]);
  const [transfersLoaded, setTransfersLoaded] = useState(false);
  const activeAuthRequestRef = useRef<string | null>(null);
  const submittingRef = useRef(false);
  const sweepingPerpRef = useRef(false);
  const mountedRef = useRef(true);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setTransfersLoaded(false);
    setActiveWithdraws([]);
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
          setActiveWithdraws(rows.filter(isActiveWithdrawTransfer));
          setTransfersLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setActiveWithdraws([]);
          setTransfersLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  useEffect(() => {
    setAuthRequestKey(null);
    setAuthErrorState(null);
    setErrorState(null);
  }, [accountPublicKey]);

  useEffect(() => {
    setQuoteState(null);
    setErrorState(null);
    setAuthErrorState(null);
  }, [accountPublicKey, activeBurnerIndex, selectedRail]);

  const adapter = useMemo(
    () => availableAdapters.find(a => a.rail === selectedRail) ?? availableAdapters[0],
    [availableAdapters, selectedRail]
  );
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const adapterRail = adapter?.rail ?? null;
  const snapshotKey = useMemo(() => buildPerpsSnapshotQuoteKey(snapshot), [snapshot]);
  const activeBurnerIndexVal = activeBurner?.index ?? null;
  const activeBurnerAddress = activeBurner?.address;

  const minWithdrawUsd = adapter?.getMinWithdrawUsd?.(snapshot) ?? PREDICTIONS_WITHDRAW3_MIN_USD;
  const amountNum = Number(amountUsd);
  const belowMin = amountUsd.trim() !== '' && (!Number.isFinite(amountNum) || amountNum < minWithdrawUsd);
  const exceedsAvailable =
    amountUsd.trim() !== '' && Number.isFinite(amountNum) && new BigNumber(amountUsd).gt(combinedUsd);

  const requestKey = JSON.stringify([
    snapshotKey,
    accountPublicKey,
    activeBurnerIndexVal,
    activeBurnerAddress,
    adapterRail,
    amountUsd,
    slippageBps,
    quoteAttempt,
    belowMin,
    exceedsAvailable
  ]);
  const quote = quoteState?.key === requestKey ? quoteState.quote : null;

  useEffect(() => {
    setQuoteState(null);
    setQuoteFailed(false);
    setQuotePending(false);
    setErrorState(null);
    const activeAdapter = adapterRef.current;
    if (
      !activeAdapter ||
      activeBurnerIndexVal === null ||
      !activeBurnerAddress ||
      !accountPublicKey ||
      belowMin ||
      exceedsAvailable ||
      amountUsd.trim() === ''
    ) {
      return undefined;
    }

    let cancelled = false;
    setQuotePending(true);
    void activeAdapter
      .quoteWithdraw({
        snapshot: snapshotRef.current,
        accountPublicKey,
        burnerIndex: activeBurnerIndexVal,
        burnerAddress: activeBurnerAddress,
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
    activeBurnerAddress,
    activeBurnerIndexVal,
    amountUsd,
    belowMin,
    exceedsAvailable,
    requestKey,
    slippageBps
  ]);

  const hasActiveBurnerWithdraw = activeBurner
    ? activeWithdraws.some(r => r.burnerIndex === activeBurner.index)
    : false;

  const executeWithdrawWithAuth = async (auth: WalletUnlockAuthResult = {}) => {
    const hasInteractiveAuth = auth.credential !== undefined || auth.platformCredential !== undefined;
    if (
      !accountPublicKey ||
      !adapter ||
      !activeBurner ||
      !quote ||
      (hasInteractiveAuth && authRequestKey !== requestKey) ||
      !transfersLoaded ||
      hasActiveBurnerWithdraw ||
      belowMin ||
      exceedsAvailable ||
      submitting ||
      submittingRef.current ||
      sweepingPerp ||
      sweepingPerpRef.current
    ) {
      return;
    }
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerIndex = activeBurner.index;
    const capturedEpoch = usePredictionsStore.getState().sessionEpoch;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorState(null);
    setAuthErrorState(null);
    try {
      await adapter.executeWithdraw({
        snapshot,
        accountPublicKey: capturedAccountKey,
        burnerIndex: capturedBurnerIndex,
        burnerAddress: activeBurner.address,
        amountUsd: amountUsd.trim(),
        slippageBps,
        credential: auth.credential,
        ...(auth.platformCredential !== undefined ? { platformCredential: auth.platformCredential } : {})
      });
      if (accountPublicKeyRef.current !== capturedAccountKey) return;
      if (mountedRef.current) {
        setAuthRequestKey(null);
        setErrorState(null);
        setAuthErrorState(null);
      }
      await syncActivePredictionsTransfers(capturedAccountKey, capturedEpoch).catch(() => undefined);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      await refreshSnapshot(capturedBurnerIndex, undefined, { force: true }).catch(() => undefined);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      navigate('/predictions');
    } catch (err) {
      const classified =
        err instanceof PredictionsError ? err : classifyPredictionsError(err, 'predictionsWithdrawFailed');
      if (classified.code === 'NETWORK' || classified.code === 'RATE_LIMITED') {
        if (accountPublicKeyRef.current !== capturedAccountKey) return;
        await syncActivePredictionsTransfers(capturedAccountKey, capturedEpoch).catch(() => undefined);
        if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
        const rows = await Repo.predictionsTransfers
          .where('accountId')
          .equals(capturedAccountKey)
          .reverse()
          .sortBy('createdAt')
          .catch(() => [] as IPredictionsTransfer[]);
        const activeRows = rows.filter(isActiveWithdrawTransfer);
        if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
        setActiveWithdraws(activeRows);
        if (activeRows.some(r => r.burnerIndex === capturedBurnerIndex)) {
          setAuthRequestKey(null);
          setAuthErrorState(null);
          setErrorState(null);
          return;
        }
      }
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      const errorCode = toPredictionsErrorCode(classified.code);
      if (hasInteractiveAuth && activeAuthRequestRef.current === requestKey) {
        setAuthErrorState({ message: t(classified.userErrorId), errorCode });
      } else {
        setErrorState({ message: t(classified.userErrorId), producer: 'execute_withdraw', errorCode });
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleConfirmWithdraw = () => {
    if (
      !accountPublicKey ||
      !adapter ||
      !activeBurner ||
      !quote ||
      !transfersLoaded ||
      hasActiveBurnerWithdraw ||
      belowMin ||
      exceedsAvailable ||
      submitting ||
      submittingRef.current ||
      sweepingPerp ||
      sweepingPerpRef.current ||
      hasHardwareProtector === null
    ) {
      return;
    }
    if (hasHardwareProtector) {
      void executeWithdrawWithAuth();
      return;
    }
    setErrorState(null);
    setAuthRequestKey(requestKey);
  };

  const handleSweepPerpToSpot = async () => {
    if (
      !accountPublicKey ||
      !venueClient ||
      !activeBurner ||
      Number(perpWithdrawableStr) <= 0 ||
      sweepingPerp ||
      sweepingPerpRef.current ||
      submitting ||
      submittingRef.current
    ) {
      return;
    }
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerIndex = activeBurner.index;
    sweepingPerpRef.current = true;
    setSweepingPerp(true);
    setErrorState(null);
    const isTestnet = predictionsConfig?.isTestnet ?? snapshot.network !== 'mainnet';
    const network = isTestnet ? 'testnet' : 'mainnet';
    try {
      await venueClient.usdClassTransfer(
        network,
        capturedAccountKey,
        capturedBurnerIndex,
        activeBurner.address,
        perpWithdrawableStr,
        false
      );
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      await refreshSnapshot(capturedBurnerIndex, undefined, { force: true }).catch(() => undefined);
    } catch (err) {
      if (mountedRef.current && accountPublicKeyRef.current === capturedAccountKey) {
        const classified =
          err instanceof PredictionsError ? err : classifyPredictionsError(err, 'predictionsWithdrawFailed');
        setErrorState({
          message: t(classified.userErrorId),
          producer: 'sweep_perp_to_spot',
          errorCode: toPredictionsErrorCode(classified.code)
        });
      }
    } finally {
      sweepingPerpRef.current = false;
      if (mountedRef.current) {
        setSweepingPerp(false);
      }
    }
  };

  const canSubmit =
    Boolean(accountPublicKey && adapter && activeBurner && quote) &&
    transfersLoaded &&
    !belowMin &&
    !exceedsAvailable &&
    !hasActiveBurnerWithdraw &&
    !sweepingPerp &&
    !submitting &&
    hasHardwareProtector !== null;
  const authOpen = authRequestKey === requestKey && quote !== null && (canSubmit || submitting);
  activeAuthRequestRef.current = authOpen ? authRequestKey : null;
  if (authRequestKey !== null && !authOpen) {
    setAuthRequestKey(null);
    setAuthErrorState(null);
  }

  return (
    <SubPageLayout
      data-testid="predictions-withdraw"
      title={t('predictionsWithdrawTitle')}
      commandTitle={t('predictionsWithdrawTitle')}
      onBack={handleBack}
      footer={
        isMobile() ? (
          <SwipeToConfirm
            accent="predictions"
            label={t('predictionsSwipeToWithdraw')}
            disabled={!canSubmit}
            loading={submitting}
            onConfirm={handleConfirmWithdraw}
            data-testid="predictions-withdraw-submit"
          />
        ) : (
          <Button
            accent="predictions"
            title={t('predictionsWithdraw')}
            isLoading={submitting}
            disabled={!canSubmit}
            className="w-full max-w-none"
            data-testid="predictions-withdraw-submit"
            onClick={handleConfirmWithdraw}
          />
        )
      }
    >
      <Notice tone="neutral" icon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}>
        {t('predictionsWithdrawFeeNotice', { min: minWithdrawUsd })}
      </Notice>

      {hasActiveBurnerWithdraw && (
        <Notice tone="warning" title={t('predictionsWithdrawInFlightTitle')}>
          {t('predictionsWithdrawInFlightBody')}
        </Notice>
      )}

      {availableAdapters.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {availableAdapters.map(item => (
            <Pill
              key={item.rail}
              size="sm"
              tone={adapter?.rail === item.rail ? 'selected' : 'neutral'}
              accent="predictions"
              onClick={() => setSelectedRail(item.rail)}
            >
              {item.rail === 'near-intents' ? t('predictionsFundingRailNear') : t('predictionsFundingRailCctp')}
            </Pill>
          ))}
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
              <span>{t('predictionsWithdrawAmountLabel')}</span>
              <span className="tabular-nums">
                {t('predictionsCashAvailableWithAmount', {
                  amount: formatUsdDisplay(combinedUsd, { rounding: 'down' })
                })}
              </span>
            </div>
          }
          aria-label={t('predictionsWithdrawAmountLabel')}
          data-testid="predictions-withdraw-amount"
          unitControl={
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              className="border border-hairline bg-page text-ink hover:bg-fill-pressed"
              data-testid="predictions-withdraw-max"
              title={t('max')}
              onClick={() => setAmountUsd(combinedUsd.decimalPlaces(2, BigNumber.ROUND_DOWN).toFixed(2))}
            />
          }
          onValueChange={value => setAmountUsd(value ?? '')}
        />
      </Card>

      {belowMin && (
        <ErrorLine
          errorId="predictionsWithdrawFailed"
          errorDiagnostics={{
            kind: 'predictions_withdraw',
            predictionsWithdrawProducer: 'below_min',
            predictionsErrorCode: 'min_notional'
          }}
        >
          {t('predictionsWithdrawMinError', { min: minWithdrawUsd })}
        </ErrorLine>
      )}
      {!belowMin && exceedsAvailable && (
        <ErrorLine
          errorId="predictionsWithdrawFailed"
          errorDiagnostics={{
            kind: 'predictions_withdraw',
            predictionsWithdrawProducer: 'exceeds_available',
            predictionsErrorCode: 'insufficient_balance'
          }}
        >
          {t('predictionsInsufficientSpotTitle')}
        </ErrorLine>
      )}

      {quotePending && <WaveDots label={t('calculatingQuote')} className="px-1 py-2 text-muted" />}
      {quote && !belowMin && !exceedsAvailable && (
        <div
          data-testid="predictions-withdraw-quote"
          className="flex flex-col gap-2 rounded-2xl border border-hairline bg-fill p-4 text-body-sm tabular-nums"
        >
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('predictionsFundingFeeRow')}</span>
            <UsdAmount amount={quote.feeUsd} rounding="up" renderText={text => `-${text}`} className="text-ink" />
          </div>
          <div className="flex items-center justify-between border-t border-hairline pt-2 font-bold">
            <span className="text-ink">{t('predictionsWithdrawNetRow')}</span>
            <UsdAmount amount={quote.estimatedNetUsd} rounding="down" className="text-ink" />
          </div>
        </div>
      )}

      {Number(perpWithdrawableStr) > 0 && (
        <Card surface="fill" padding="tile" className="flex flex-col gap-2 border border-hairline">
          <div className="text-row-title font-semibold text-ink">{t('predictionsSweepPerpTitle')}</div>
          <div className="text-caption text-muted tabular-nums">
            {t('predictionsSweepPerpBody', {
              amount: formatUsdDisplay(perpWithdrawableStr, { rounding: 'down' })
            })}
          </div>
          <Button
            size="sm"
            variant={ButtonVariant.Secondary}
            title={t('predictionsSweepPerpCta')}
            isLoading={sweepingPerp}
            disabled={submitting || sweepingPerp}
            onClick={() => void handleSweepPerpToSpot()}
          />
        </Card>
      )}

      {!belowMin && !exceedsAvailable && (
        <>
          {quoteFailed && (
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
          <ErrorLine
            errorId="predictionsWithdrawFailed"
            errorDiagnostics={
              errorState
                ? {
                    kind: 'predictions_withdraw',
                    predictionsWithdrawProducer: errorState.producer,
                    predictionsErrorCode: errorState.errorCode
                  }
                : undefined
            }
          >
            {errorState?.message}
          </ErrorLine>
        </>
      )}

      <WalletUnlockAuthSheet
        open={authOpen}
        onOpenChange={next => {
          if (!next) {
            setAuthRequestKey(null);
            setAuthErrorState(null);
            setErrorState(null);
          }
        }}
        title={t('predictionsWithdrawTitle')}
        subtitle={t('authReasonPredictionsWithdraw')}
        accent="predictions"
        submitting={submitting}
        error={authErrorState?.message}
        errorId="predictionsWithdrawFailed"
        errorDiagnostics={
          authErrorState
            ? {
                kind: 'predictions_withdraw',
                predictionsWithdrawProducer: 'execute_withdraw_sheet',
                predictionsErrorCode: authErrorState.errorCode
              }
            : undefined
        }
        onConfirm={executeWithdrawWithAuth}
        passwordTestId="predictions-withdraw-password"
        confirmTestId="predictions-withdraw-auth-confirm"
        passkeyTestId="predictions-withdraw-passkey-confirm"
        screenKey="predictions-withdraw-auth"
      />
    </SubPageLayout>
  );
};
