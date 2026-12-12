import React, { FC, useMemo, useState } from 'react';

import BigNumber from 'bignumber.js';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, Card, ErrorLine, Notice, WaveDots } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { formatPrivateAmount, useHideBalances } from 'lib/markets/hooks';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD, PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import { selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { goBack } from 'lib/woozie';

import { formatNegativeUsd } from './formatters';
import { usePerpsFundingQuote } from './usePerpsFundingQuote';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

/**
 * Perpetuals withdrawal screen enforcing HyperCore $2 minimum / $1 Arbitrum fee and supporting
 * Spot <-> Perp transfers, accessible even when Close-Only Safe Mode is active.
 */
export const PerpsWithdraw: FC = () => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const hideBalances = useHideBalances();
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
  const [submitError, setSubmitError] = useState<{ key: string | null; message: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [transferringSpot, setTransferringSpot] = useState(false);
  const [authRequestKey, setAuthRequestKey] = useState<string | null>(null);
  const [password, setPassword] = useState('');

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

  let fundingGate: 'wait' | 'short' | 'ready' = 'wait';
  if (
    activeBurner &&
    burnerSnap?.burnerIndex === activeBurner.index &&
    burnerSnap.address.toLowerCase() === activeBurner.address.toLowerCase() &&
    (adapter?.rail === 'near-intents' || adapter?.rail === 'usdcx-cctp')
  ) {
    const gross = new BigNumber(amountUsd.trim());
    const withdrawable = new BigNumber(burnerSnap.withdrawableUsd);
    const spot = new BigNumber(burnerSnap.spotUsdcUsd);
    if (gross.isFinite() && withdrawable.isFinite() && spot.isFinite()) {
      const short =
        adapter.rail === 'near-intents'
          ? gross.minus(PERPS_HYPERCORE_ACTIVATION_FEE_USD).gt(withdrawable.plus(BigNumber.max(spot, 0)))
          : gross.gt(withdrawable);
      fundingGate = short ? 'short' : 'ready';
    }
  }

  const withdrawReady =
    adapter !== null &&
    activeBurner !== undefined &&
    quote !== null &&
    !belowMin &&
    hasHardwareProtector !== null &&
    fundingGate === 'ready';
  const authOpen = authRequestKey !== null && authRequestKey === requestKey && withdrawReady;
  if (authRequestKey !== null && !authOpen) {
    setAuthRequestKey(null);
    setPassword('');
  }

  const activeSubmitError = submitError && submitError.key === requestKey ? submitError.message : null;

  const executeWithdrawWithCredential = async (credential?: string) => {
    if (!withdrawReady || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await runTrackedPerpsTransfer(accountPublicKey, () =>
        adapter.executeWithdraw({
          snapshot,
          accountPublicKey,
          burnerIndex: activeBurner.index,
          burnerAddress: activeBurner.address,
          amountUsd: amountUsd.trim(),
          slippageBps,
          credential
        })
      );
      setPassword('');
      setAuthRequestKey(null);
      await refreshSnapshot(activeBurner.index);
      goBack();
    } catch {
      setPassword('');
      setSubmitError({ key: requestKey, message: t('perpsWithdrawFailed') });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrimaryWithdrawClick = () => {
    if (!withdrawReady || submitting) return;
    if (hasHardwareProtector) {
      void executeWithdrawWithCredential(undefined);
      return;
    }
    setSubmitError(null);
    setAuthRequestKey(requestKey);
  };

  const handleSpotToPerp = async () => {
    if (!exchangeClient || !activeBurner || Number(spotUsdcStr) <= 0 || transferringSpot) return;
    setTransferringSpot(true);
    setSubmitError(null);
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
    } catch {
      setSubmitError({ key: requestKey, message: t('perpsWithdrawFailed') });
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

      <label className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-caption text-muted">
          <span>{t('perpsWithdrawAmountLabel')}</span>
          <span className="tabular-nums">
            {t('perpsAvailableMargin', {
              amount: formatPrivateAmount(formatUsdDisplay(withdrawableStr), hideBalances)
            })}
          </span>
        </div>
        <input
          type="text"
          inputMode="decimal"
          value={amountUsd}
          data-testid="perps-withdraw-amount"
          onChange={e => setAmountUsd(e.target.value)}
          className="h-11 rounded-xl border border-hairline bg-fill px-3 text-value text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
        />
      </label>

      {belowMin && (
        <ErrorLine errorId="perpsWithdrawFailed">{t('perpsWithdrawMinError', { min: minWithdrawUsd })}</ErrorLine>
      )}

      {!belowMin && !activeSubmitError && fundingGate === 'short' && (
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
            <span className="text-ink">{formatUsdDisplay(quote.estimatedNetUsd)}</span>
          </div>
        </div>
      )}

      {Number(spotUsdcStr) > 0 && (
        <Card surface="fill" padding="tile" className="flex flex-col gap-2">
          <div className="text-label text-ink">{t('perpsTransferPerpSpotTitle')}</div>
          <div className="text-caption text-muted tabular-nums">
            {t('perpsSpotAvailableLabel', { amount: formatPrivateAmount(formatUsdDisplay(spotUsdcStr), hideBalances) })}
          </div>
          <Button
            size="sm"
            variant={ButtonVariant.Secondary}
            title={t('perpsTransferToPerpCta', { amount: formatPrivateAmount(spotUsdcStr, hideBalances) })}
            isLoading={transferringSpot}
            data-testid="perps-transfer-spot-to-perp"
            onClick={() => void handleSpotToPerp()}
          />
        </Card>
      )}

      {!belowMin && (
        <ErrorLine errorId={activeSubmitError ? 'perpsWithdrawFailed' : quoteError?.errorId}>
          {activeSubmitError ?? quoteError?.message}
        </ErrorLine>
      )}
      {quoteError && !activeSubmitError && (
        <Button
          size="sm"
          variant={ButtonVariant.Secondary}
          title={t('retry')}
          className="self-start"
          onClick={retryQuote}
        />
      )}

      <Drawer
        open={authOpen}
        onOpenChange={next => {
          if (!next) {
            setAuthRequestKey(null);
            setPassword('');
          }
        }}
        screenKey="perps-withdraw-auth"
      >
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{t('perpsWithdrawTitle')}</DrawerTitle>
          </DrawerHeader>
          <form
            className="flex flex-col gap-3 px-4 pb-6"
            onSubmit={e => {
              e.preventDefault();
              if (authOpen && password.length > 0 && !submitting) {
                void executeWithdrawWithCredential(password);
              }
            }}
          >
            <p className="text-body-sm text-muted">{t('authReasonPerpsWithdraw')}</p>
            <input
              type="password"
              autoComplete="current-password"
              aria-label={t('password')}
              placeholder={t('password')}
              value={password}
              disabled={submitting}
              onChange={e => setPassword(e.target.value)}
              data-testid="perps-withdraw-password"
              className="h-11 rounded-xl border border-hairline bg-fill px-3 text-body text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
            />
            <ErrorLine errorId="perpsWithdrawFailed">{activeSubmitError}</ErrorLine>
            <Button
              type="submit"
              accent="perps"
              title={t('continue')}
              isLoading={submitting}
              disabled={!authOpen || password.length === 0 || submitting}
              data-testid="perps-withdraw-auth-confirm"
            />
          </form>
        </DrawerContent>
      </Drawer>
    </SubPageLayout>
  );
};
