import React, { FC, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { Icon, IconName } from 'app/icons/v2';
import { AmountInput } from 'components/AmountInput';
import { Button, ButtonVariant, Card, ErrorLine, Notice, UsdAmount, WaveDots } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { WalletUnlockAuthSheet, type WalletUnlockAuthResult } from 'components/WalletUnlockAuthSheet';
import { PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import { classifyHyperliquidError } from 'lib/perps/errors';
import { selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import { isMobile } from 'lib/platform';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { goBack } from 'lib/woozie';

import { formatFlooredUsd, formatNegativeUsd } from './formatters';
import { usePerpsFundingQuote } from './usePerpsFundingQuote';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

/**
 * Map a Perps withdrawal rejection into a safe user-facing message key and error contract ID,
 * avoiding a generic failure banner when Hyperliquid reports insufficient balance or auth fails.
 */
function resolvePerpsWithdrawError(err: unknown): {
  messageKey: string;
  errorId: UserErrorId;
  closeAuthSheet: boolean;
  refreshBalance: boolean;
  isAuthError: boolean;
  kind: 'auth' | 'shortfall' | 'generic';
} {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (/invalid password/i.test(message)) {
    return isMobile()
      ? {
          messageKey: 'incorrectPasscode',
          errorId: 'incorrectPasscode',
          closeAuthSheet: false,
          refreshBalance: false,
          isAuthError: true,
          kind: 'auth'
        }
      : {
          messageKey: 'incorrectPassword',
          errorId: 'incorrectPassword',
          closeAuthSheet: false,
          refreshBalance: false,
          isAuthError: true,
          kind: 'auth'
        };
  }
  if (classifyHyperliquidError(err).code === 'INSUFFICIENT_MARGIN') {
    return {
      messageKey: 'notEnoughFunds',
      errorId: 'perpsWithdrawFailed',
      closeAuthSheet: true,
      refreshBalance: true,
      isAuthError: false,
      kind: 'shortfall'
    };
  }
  return {
    messageKey: 'perpsWithdrawFailed',
    errorId: 'perpsWithdrawFailed',
    closeAuthSheet: false,
    refreshBalance: false,
    isAuthError: false,
    kind: 'generic'
  };
}

type PerpsWithdrawErrorState = {
  message: string;
  errorId: UserErrorId;
  isAuthError: boolean;
  kind: 'auth' | 'shortfall' | 'generic';
  failedAvailable?: string;
} | null;

/**
 * Perpetuals withdrawal screen enforcing HyperCore $2 minimum / $1 Arbitrum fee and supporting
 * Spot <-> Perp transfers, accessible even when Close-Only Safe Mode is active.
 */
export const PerpsWithdraw: FC = () => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const { snapshot, perpsConfig, accountPublicKey, exchangeClient, infoClient, refreshSnapshot } = usePerpsRuntime();
  const { hasHardwareProtector } = useHardwareProtector();

  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const slippageBps = usePerpsStore(state => state.slippageBps);

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const burnerSnap = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const withdrawableStr = burnerSnap?.withdrawableUsd ?? '0';
  const spotUsdcStr = burnerSnap?.spotUsdcUsd ?? '0';

  useRefreshBurnerSnapshot(activeBurner?.index, refreshSnapshot);

  const [amountUsd, setAmountUsd] = useState('');
  const [pageError, setPageError] = useState<PerpsWithdrawErrorState>(null);
  const [authError, setAuthError] = useState<PerpsWithdrawErrorState>(null);
  const [submitting, setSubmitting] = useState(false);
  const [transferringSpot, setTransferringSpot] = useState(false);
  const [authRequestKey, setAuthRequestKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const transferringSpotRef = useRef(false);
  const withdrawReadyRef = useRef(false);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;
  const availableForWithdrawRef = useRef(new BigNumber(0));
  const requestKeyRef = useRef<string | null>(null);
  const authRequestKeyRef = useRef<string | null>(null);
  const attemptGenRef = useRef(0);
  const spotGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const adapters = useMemo(
    () => (exchangeClient && infoClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );
  const adapter = useMemo(() => selectPerpsFundingAdapter(adapters, snapshot, 'withdraw'), [adapters, snapshot]);

  const minWithdrawUsd = adapter?.getMinWithdrawUsd?.(snapshot) ?? PERPS_WITHDRAW3_MIN_USD;
  const amountNum = Number(amountUsd);
  const belowMin = amountUsd.trim() !== '' && (!Number.isFinite(amountNum) || amountNum < minWithdrawUsd);

  const {
    requestKey,
    quote,
    error: quoteError,
    quotePending,
    retryQuote
  } = usePerpsFundingQuote({
    enabled: !belowMin && amountUsd.trim() !== '',
    adapter,
    accountPublicKey,
    burner: activeBurner
      ? {
          index: activeBurner.index,
          address: activeBurner.address
        }
      : null,
    amountUsd,
    slippageBps,
    snapshot,
    fetchQuote: trimmedAmount => {
      if (!adapter || !activeBurner) {
        return Promise.reject(new Error('Missing withdraw quote parameters'));
      }
      return adapter.quoteWithdraw({
        snapshot,
        accountPublicKey,
        burnerIndex: activeBurner.index,
        burnerAddress: activeBurner.address,
        amountUsd: trimmedAmount,
        slippageBps
      });
    },
    quoteErrorMessage: t('perpsFundingQuoteFailed')
  });

  const withdrawableBn = new BigNumber(withdrawableStr);
  const spotBn = new BigNumber(spotUsdcStr);
  const safeWithdrawable = withdrawableBn.isFinite() ? BigNumber.max(0, withdrawableBn) : new BigNumber(0);
  const safeSpot = spotBn.isFinite() ? BigNumber.max(0, spotBn) : new BigNumber(0);
  const availableForWithdraw = adapter?.rail === 'near-intents' ? safeWithdrawable.plus(safeSpot) : safeWithdrawable;
  const maxWithdrawAmount = availableForWithdraw.decimalPlaces(2, BigNumber.ROUND_DOWN);

  let fundingGate: 'wait' | 'short' | 'ready' = 'wait';
  if (
    activeBurner &&
    burnerSnap?.burnerIndex === activeBurner.index &&
    burnerSnap.address.toLowerCase() === activeBurner.address.toLowerCase() &&
    (adapter?.rail === 'near-intents' || adapter?.rail === 'usdcx-cctp')
  ) {
    const gross = new BigNumber(amountUsd.trim());
    if (gross.isFinite() && withdrawableBn.isFinite() && spotBn.isFinite()) {
      fundingGate = gross.gt(availableForWithdraw) ? 'short' : 'ready';
    }
  }

  const withdrawReady =
    adapter !== null &&
    activeBurner !== undefined &&
    quote !== null &&
    !belowMin &&
    hasHardwareProtector !== null &&
    fundingGate === 'ready';

  availableForWithdrawRef.current = availableForWithdraw;

  const network = perpsConfig?.isTestnet ? 'testnet' : 'mainnet';
  const spotScopeKey = JSON.stringify([
    accountPublicKey,
    activeBurner?.index ?? null,
    activeBurner?.address ?? '',
    network
  ]);
  useLayoutEffect(() => {
    spotGenRef.current += 1;
  }, [spotScopeKey]);

  const contextKey = JSON.stringify([
    accountPublicKey,
    activeBurner?.index ?? null,
    activeBurner?.address ?? '',
    adapter?.rail ?? null,
    amountUsd
  ]);
  const balanceKey = JSON.stringify([availableForWithdraw.toFixed(), fundingGate]);
  const [prevContextKey, setPrevContextKey] = useState(contextKey);
  const [prevBalanceKey, setPrevBalanceKey] = useState(balanceKey);
  const contextChanged = contextKey !== prevContextKey;
  const authOpen =
    authRequestKey !== null && !contextChanged && (submitting || (authRequestKey === requestKey && withdrawReady));

  const shortfallResolved = (err: PerpsWithdrawErrorState) =>
    err !== null &&
    err.kind === 'shortfall' &&
    fundingGate === 'ready' &&
    (err.failedAvailable === undefined || availableForWithdraw.gt(err.failedAvailable));

  if (contextChanged) {
    attemptGenRef.current += 1;
    setPrevContextKey(contextKey);
    setPrevBalanceKey(balanceKey);
    if (authRequestKey !== null) setAuthRequestKey(null);
    if (authError !== null) setAuthError(null);
    if (pageError !== null) setPageError(null);
  } else if (authRequestKey !== null && !authOpen) {
    setAuthRequestKey(null);
    if (authError !== null) {
      setAuthError(null);
      if (!authError.isAuthError) {
        setPageError(authError);
      }
    }
    if (balanceKey !== prevBalanceKey) {
      setPrevBalanceKey(balanceKey);
    }
  } else if (balanceKey !== prevBalanceKey) {
    setPrevBalanceKey(balanceKey);
    if (pageError !== null && pageError.kind === 'shortfall') {
      if (shortfallResolved(pageError)) {
        setPageError(null);
      } else if (fundingGate === 'short') {
        const lowered = BigNumber.min(
          pageError.failedAvailable ?? availableForWithdraw,
          availableForWithdraw
        ).toFixed();
        if (lowered !== pageError.failedAvailable) {
          setPageError({ ...pageError, failedAvailable: lowered });
        }
      }
    }
    if (!authOpen && shortfallResolved(authError)) {
      setAuthError(null);
    }
  }

  withdrawReadyRef.current = withdrawReady;
  requestKeyRef.current = requestKey;
  authRequestKeyRef.current = authRequestKey;

  const visibleError = pageError ?? (!belowMin ? quoteError : null);

  const handleAmountChange = (nextAmount: string) => {
    if (submitting || submittingRef.current) return;
    setAmountUsd(nextAmount);
    if (pageError !== null) setPageError(null);
    if (authError !== null) setAuthError(null);
  };

  const executeWithdrawWithAuth = async (auth: WalletUnlockAuthResult = {}) => {
    if (
      !withdrawReady ||
      !adapter ||
      !activeBurner ||
      submitting ||
      submittingRef.current ||
      transferringSpot ||
      transferringSpotRef.current
    ) {
      return;
    }
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerIndex = activeBurner.index;
    const capturedAttemptGen = attemptGenRef.current;
    const hasInteractiveAuth = auth.credential !== undefined || auth.platformCredential !== undefined;
    submittingRef.current = true;
    setSubmitting(true);
    setPageError(null);
    setAuthError(null);
    try {
      await runTrackedPerpsTransfer(capturedAccountKey, () =>
        adapter.executeWithdraw({
          snapshot,
          accountPublicKey: capturedAccountKey,
          burnerIndex: capturedBurnerIndex,
          burnerAddress: activeBurner.address,
          amountUsd: amountUsd.trim(),
          slippageBps,
          credential: auth.credential,
          ...(auth.platformCredential !== undefined ? { platformCredential: auth.platformCredential } : {})
        })
      );
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      if (attemptGenRef.current === capturedAttemptGen) {
        setAuthRequestKey(null);
      }
      await refreshSnapshot(capturedBurnerIndex);
      if (!mountedRef.current || attemptGenRef.current !== capturedAttemptGen) return;
      goBack();
    } catch (err) {
      console.warn('[perps-withdraw] withdrawal failed:', err instanceof Error ? err.message : String(err));
      if (!mountedRef.current || attemptGenRef.current !== capturedAttemptGen) return;
      const resolved = resolvePerpsWithdrawError(err);
      const nextError: PerpsWithdrawErrorState = {
        message: t(resolved.messageKey),
        errorId: resolved.errorId,
        isAuthError: resolved.isAuthError,
        kind: resolved.kind,
        ...(resolved.kind === 'shortfall' ? { failedAvailable: availableForWithdrawRef.current.toFixed() } : {})
      };
      const sheetStaysOpen =
        hasInteractiveAuth &&
        !resolved.closeAuthSheet &&
        withdrawReadyRef.current &&
        authRequestKeyRef.current !== null &&
        authRequestKeyRef.current === requestKeyRef.current;

      if (resolved.closeAuthSheet) {
        setAuthRequestKey(null);
        setAuthError(null);
        setPageError(nextError);
      } else if (resolved.isAuthError) {
        if (sheetStaysOpen) {
          setAuthError(nextError);
        } else {
          setAuthRequestKey(null);
          setAuthError(null);
        }
      } else if (sheetStaysOpen) {
        setAuthError(nextError);
      } else {
        setAuthRequestKey(null);
        setAuthError(null);
        setPageError(nextError);
      }
      if (resolved.refreshBalance) {
        void refreshSnapshot(capturedBurnerIndex).catch(() => undefined);
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handlePrimaryWithdrawClick = () => {
    if (!withdrawReady || submitting || submittingRef.current || transferringSpot || transferringSpotRef.current) {
      return;
    }
    if (hasHardwareProtector) {
      void executeWithdrawWithAuth();
      return;
    }
    setPageError(null);
    setAuthError(null);
    setAuthRequestKey(requestKey);
  };

  const handleSpotToPerp = async () => {
    if (
      !exchangeClient ||
      !activeBurner ||
      Number(spotUsdcStr) <= 0 ||
      transferringSpot ||
      transferringSpotRef.current ||
      submitting ||
      submittingRef.current
    ) {
      return;
    }
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerIndex = activeBurner.index;
    const capturedSpotGen = spotGenRef.current;
    transferringSpotRef.current = true;
    setTransferringSpot(true);
    setPageError(null);
    try {
      await exchangeClient.usdClassTransfer(
        network,
        capturedAccountKey,
        capturedBurnerIndex,
        activeBurner.address,
        spotUsdcStr,
        true
      );
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      await refreshSnapshot(capturedBurnerIndex);
    } catch (err) {
      console.warn('[perps-withdraw] spot-to-perp transfer failed:', err instanceof Error ? err.message : String(err));
      if (!mountedRef.current || spotGenRef.current !== capturedSpotGen) return;
      setPageError({
        message: t('perpsWithdrawFailed'),
        errorId: 'perpsWithdrawFailed',
        isAuthError: false,
        kind: 'generic'
      });
    } finally {
      transferringSpotRef.current = false;
      if (mountedRef.current) {
        setTransferringSpot(false);
      }
    }
  };

  return (
    <SubPageLayout
      data-testid="perps-withdraw"
      title={t('perpsWithdrawTitle')}
      onBack={handleBack}
      footer={
        <Button
          accent="perps"
          title={t('perpsWithdrawConfirmCta', { amount: amountUsd || '0' })}
          isLoading={submitting}
          aria-busy={submitting || quotePending || undefined}
          disabled={!withdrawReady || submitting || transferringSpot}
          data-testid="perps-withdraw-submit"
          onClick={handlePrimaryWithdrawClick}
        />
      }
    >
      <Notice tone="neutral" icon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}>
        {t('perpsWithdrawFeeNotice')}
      </Notice>

      <Card surface="fill" padding="tile" className="border border-hairline">
        <AmountInput
          value={amountUsd}
          preservePrecision
          decimalsLimit={6}
          prefix="$"
          accent="perps"
          disabled={submitting}
          label={
            <div className="flex items-center justify-between text-caption text-muted">
              <span>{t('perpsWithdrawAmountLabel')}</span>
              <span className="tabular-nums">
                {t('perpsAvailableMargin', {
                  amount: formatFlooredUsd(availableForWithdraw)
                })}
              </span>
            </div>
          }
          aria-label={t('perpsWithdrawAmountLabel')}
          data-testid="perps-withdraw-amount"
          unitControl={
            <Button
              size="sm"
              variant={ButtonVariant.Secondary}
              className="border border-hairline bg-page text-ink hover:bg-fill-pressed"
              data-testid="perps-withdraw-max"
              title={t('max')}
              disabled={submitting || maxWithdrawAmount.lte(0)}
              onClick={() => handleAmountChange(maxWithdrawAmount.toFixed(2))}
            />
          }
          onValueChange={value => handleAmountChange(value ?? '')}
        />
      </Card>

      {belowMin && (
        <ErrorLine errorId="perpsWithdrawFailed">{t('perpsWithdrawMinError', { min: minWithdrawUsd })}</ErrorLine>
      )}

      {!belowMin && !pageError && fundingGate === 'short' && (
        <ErrorLine errorId={null} role="note">
          {t('notEnoughFunds')}
        </ErrorLine>
      )}

      {quotePending && <WaveDots label={t('calculatingQuote')} className="px-1 text-muted" />}
      {quote && !belowMin && (
        <div
          data-testid="perps-withdraw-quote"
          className="flex flex-col gap-1.5 rounded-2xl border border-hairline bg-fill p-3 text-body-sm tabular-nums"
        >
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('perpsFundingFeeRow')}</span>
            <span className="text-ink">{formatNegativeUsd(quote.feeUsd)}</span>
          </div>
          <div className="flex items-center justify-between border-t border-hairline pt-1.5 font-semibold">
            <span className="text-ink">{t('perpsWithdrawNetRow')}</span>
            <UsdAmount className="text-ink" amount={quote.estimatedNetUsd} rounding="down" />
          </div>
        </div>
      )}

      {Number(spotUsdcStr) > 0 && (
        <Card surface="fill" padding="tile" className="flex flex-col gap-2">
          <div className="text-label text-ink">{t('perpsTransferPerpSpotTitle')}</div>
          <div className="text-caption text-muted tabular-nums">
            {t('perpsSpotAvailableLabel', { amount: formatFlooredUsd(spotUsdcStr) })}
          </div>
          <Button
            size="sm"
            variant={ButtonVariant.Secondary}
            title={t('perpsTransferToPerpCta', { amount: formatFlooredUsd(spotUsdcStr) })}
            isLoading={transferringSpot}
            disabled={submitting || transferringSpot}
            data-testid="perps-transfer-spot-to-perp"
            onClick={() => void handleSpotToPerp()}
          />
        </Card>
      )}

      <ErrorLine errorId={visibleError?.errorId}>{visibleError?.message}</ErrorLine>
      {!belowMin && quoteError && !pageError && (
        <Button
          size="sm"
          variant={ButtonVariant.Secondary}
          title={t('retry')}
          className="self-start"
          onClick={retryQuote}
        />
      )}

      <WalletUnlockAuthSheet
        open={authOpen}
        onOpenChange={next => {
          if (!next) {
            setAuthRequestKey(null);
            setAuthError(null);
          }
        }}
        title={t('perpsWithdrawTitle')}
        subtitle={t('authReasonPerpsWithdraw')}
        accent="perps"
        submitting={submitting}
        error={authError?.message ?? null}
        errorId={authError?.errorId ?? 'perpsWithdrawFailed'}
        onConfirm={executeWithdrawWithAuth}
        passwordTestId="perps-withdraw-password"
        confirmTestId="perps-withdraw-auth-confirm"
        passkeyTestId="perps-withdraw-passkey-confirm"
        screenKey="perps-withdraw-auth"
      />
    </SubPageLayout>
  );
};
