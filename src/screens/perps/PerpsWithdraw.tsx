import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { Icon, IconName } from 'app/icons/v2';
import { AmountInput } from 'components/AmountInput';
import { Button, ButtonVariant, Card, ErrorLine, Notice, WaveDots } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { WalletUnlockAuthSheet, type WalletUnlockAuthResult } from 'components/WalletUnlockAuthSheet';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import { classifyHyperliquidError } from 'lib/perps/errors';
import { selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import { isMobile } from 'lib/platform';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { goBack } from 'lib/woozie';

import { formatNegativeUsd } from './formatters';
import { usePerpsFundingQuote } from './usePerpsFundingQuote';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

const FLOOR_USD_OPTIONS = { rounding: 'down' } as const;

/**
 * Map a Perps withdrawal rejection into a safe user-facing message key and error contract ID,
 * avoiding a generic failure banner when Hyperliquid reports insufficient balance or auth fails.
 */
function resolvePerpsWithdrawError(err: unknown): {
  messageKey: string;
  errorId: UserErrorId;
  closeAuthSheet: boolean;
  refreshBalance: boolean;
} {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (/invalid password/i.test(message)) {
    return isMobile()
      ? { messageKey: 'incorrectPasscode', errorId: 'incorrectPasscode', closeAuthSheet: false, refreshBalance: false }
      : { messageKey: 'incorrectPassword', errorId: 'incorrectPassword', closeAuthSheet: false, refreshBalance: false };
  }
  if (classifyHyperliquidError(err).code === 'INSUFFICIENT_MARGIN') {
    return { messageKey: 'notEnoughFunds', errorId: 'perpsWithdrawFailed', closeAuthSheet: true, refreshBalance: true };
  }
  return {
    messageKey: 'perpsWithdrawFailed',
    errorId: 'perpsWithdrawFailed',
    closeAuthSheet: false,
    refreshBalance: false
  };
}

type PerpsWithdrawErrorState = {
  key: string | null;
  message: string;
  errorId: UserErrorId;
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
  const withdrawReadyRef = useRef(false);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setAuthRequestKey(null);
    setPageError(null);
    setAuthError(null);
  }, [accountPublicKey]);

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
  withdrawReadyRef.current = withdrawReady;
  const authOpen = authRequestKey !== null && authRequestKey === requestKey && (withdrawReady || submitting);
  if (authRequestKey !== null && !authOpen) {
    setAuthRequestKey(null);
  }

  const activePageError = pageError && pageError.key === requestKey ? pageError : null;
  const activeAuthError = authError && authError.key === requestKey ? authError : null;

  const executeWithdrawWithAuth = async (auth: WalletUnlockAuthResult = {}) => {
    if (!withdrawReady || !adapter || !activeBurner || submitting || submittingRef.current) return;
    const capturedAccountKey = accountPublicKey;
    const capturedBurnerIndex = activeBurner.index;
    const hasInteractiveAuth = auth.credential !== undefined || auth.platformCredential !== undefined;
    submittingRef.current = true;
    setSubmitting(true);
    setPageError(null);
    setAuthError(null);
    try {
      await runTrackedPerpsTransfer(accountPublicKey, () =>
        adapter.executeWithdraw({
          snapshot,
          accountPublicKey,
          burnerIndex: activeBurner.index,
          burnerAddress: activeBurner.address,
          amountUsd: amountUsd.trim(),
          slippageBps,
          credential: auth.credential,
          ...(auth.platformCredential !== undefined ? { platformCredential: auth.platformCredential } : {})
        })
      );
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      setAuthRequestKey(null);
      await refreshSnapshot(capturedBurnerIndex);
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      goBack();
    } catch (err) {
      console.warn('[perps-withdraw] withdrawal failed:', err instanceof Error ? err.message : String(err));
      if (!mountedRef.current || accountPublicKeyRef.current !== capturedAccountKey) return;
      const resolved = resolvePerpsWithdrawError(err);
      const nextError = { key: requestKey, message: t(resolved.messageKey), errorId: resolved.errorId };
      if (resolved.closeAuthSheet) {
        setAuthRequestKey(null);
        setAuthError(null);
        setPageError(nextError);
      } else if (hasInteractiveAuth) {
        setAuthError(nextError);
        if (!withdrawReadyRef.current) {
          setPageError(nextError);
        }
      } else {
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
    if (!withdrawReady || submitting) return;
    if (hasHardwareProtector) {
      void executeWithdrawWithAuth();
      return;
    }
    setPageError(null);
    setAuthError(null);
    setAuthRequestKey(requestKey);
  };

  const handleSpotToPerp = async () => {
    if (!exchangeClient || !activeBurner || Number(spotUsdcStr) <= 0 || transferringSpot) return;
    setTransferringSpot(true);
    setPageError(null);
    const network = perpsConfig?.isTestnet ? 'testnet' : 'mainnet';
    try {
      await exchangeClient.usdClassTransfer(
        network,
        accountPublicKey,
        activeBurner.index,
        activeBurner.address,
        spotUsdcStr,
        true
      );
      await refreshSnapshot(activeBurner.index);
    } catch (err) {
      console.warn('[perps-withdraw] spot-to-perp transfer failed:', err instanceof Error ? err.message : String(err));
      setPageError({
        key: requestKey,
        message: t('perpsWithdrawFailed'),
        errorId: 'perpsWithdrawFailed'
      });
    } finally {
      setTransferringSpot(false);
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
          disabled={!withdrawReady || submitting}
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
          label={
            <div className="flex items-center justify-between text-caption text-muted">
              <span>{t('perpsWithdrawAmountLabel')}</span>
              <span className="tabular-nums">
                {t('perpsAvailableMargin', {
                  amount: formatUsdDisplay(availableForWithdraw, FLOOR_USD_OPTIONS)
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
              onClick={() => setAmountUsd(maxWithdrawAmount.toFixed(2))}
            />
          }
          onValueChange={value => setAmountUsd(value ?? '')}
        />
      </Card>

      {belowMin && (
        <ErrorLine errorId="perpsWithdrawFailed">{t('perpsWithdrawMinError', { min: minWithdrawUsd })}</ErrorLine>
      )}

      {!belowMin && !activePageError && fundingGate === 'short' && (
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
            <span className="text-ink">{formatUsdDisplay(quote.estimatedNetUsd, FLOOR_USD_OPTIONS)}</span>
          </div>
        </div>
      )}

      {Number(spotUsdcStr) > 0 && (
        <Card surface="fill" padding="tile" className="flex flex-col gap-2">
          <div className="text-label text-ink">{t('perpsTransferPerpSpotTitle')}</div>
          <div className="text-caption text-muted tabular-nums">
            {t('perpsSpotAvailableLabel', { amount: formatUsdDisplay(spotUsdcStr, FLOOR_USD_OPTIONS) })}
          </div>
          <Button
            size="sm"
            variant={ButtonVariant.Secondary}
            title={t('perpsTransferToPerpCta', { amount: spotUsdcStr })}
            isLoading={transferringSpot}
            data-testid="perps-transfer-spot-to-perp"
            onClick={() => void handleSpotToPerp()}
          />
        </Card>
      )}

      {!belowMin && (
        <ErrorLine errorId={activePageError ? activePageError.errorId : quoteError?.errorId}>
          {activePageError?.message ?? quoteError?.message}
        </ErrorLine>
      )}
      {quoteError && !activePageError && (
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
        error={activeAuthError?.message ?? null}
        errorId={activeAuthError?.errorId ?? 'perpsWithdrawFailed'}
        onConfirm={executeWithdrawWithAuth}
        passwordTestId="perps-withdraw-password"
        confirmTestId="perps-withdraw-auth-confirm"
        passkeyTestId="perps-withdraw-passkey-confirm"
        screenKey="perps-withdraw-auth"
      />
    </SubPageLayout>
  );
};
