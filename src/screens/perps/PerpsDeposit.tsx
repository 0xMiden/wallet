import React, { FC, useMemo, useState, useSyncExternalStore } from 'react';

import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { Icon, IconName } from 'app/icons/v2';
import { AmountInput } from 'components/AmountInput';
import { Button, ButtonVariant, Card, ErrorLine, Notice, Pill, Skeleton, WaveDots } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD } from 'lib/perps/config';
import { selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { isPerpsAccountScopeActive, runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import { selectPerpsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { cn } from 'lib/ui/util';
import { isRecord } from 'lib/update/guards';
import { goBack, HistoryAction, navigate, useLocation } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { resolveCrossMarginAlertBurner } from './alert-margin-proof';
import { formatNegativeUsd } from './formatters';
import { PerpsOnboarding } from './PerpsOnboarding';
import { usePerpsFundingQuote } from './usePerpsFundingQuote';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

export const PerpsDeposit: FC = () => {
  const handleBack = useBackWithFallback('/markets/perps');
  const { t } = useTranslation();
  const { closeOnly, snapshot, accountPublicKey, exchangeClient, infoClient, refreshSnapshot } = usePerpsRuntime();

  const prefsHydrated = usePerpsStore(state => state.prefsHydrated);
  const acceptedTermsVersion = usePerpsStore(state => state.acceptedTermsVersion);
  const perpsConfig = selectPerpsConfig(snapshot);
  const requiredTerms = perpsConfig?.termsVersion || 'v1';
  const termsAccepted = closeOnly || acceptedTermsVersion === requiredTerms;

  const burners = usePerpsStore(state => state.burners);
  const markets = usePerpsStore(state => state.markets);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const slippageBps = usePerpsStore(state => state.slippageBps);
  const walletAccount = useWalletStore(state => state.currentAccount?.publicKey);
  const network = useSyncExternalStore(subscribeEffectiveEndpoints, getEffectiveNetworkName);
  const navigationState: unknown = useLocation().state;
  const alertId =
    isRecord(navigationState) && typeof navigationState.alertId === 'string' ? navigationState.alertId : null;
  const [rescueScope] = useState(() => ({
    alertId: alertId ?? '',
    accountPublicKey: walletAccount ?? '',
    network
  }));
  const inboxScope = buildAlertScopeKey(rescueScope.accountPublicKey, rescueScope.network);
  const alertItem = useAlertsStore(state =>
    state.hydrated && alertId !== null ? state.inboxByScope[inboxScope]?.find(item => item.id === alertId) : undefined
  );

  const [selectedIndex, setSelectedIndex] = useState(activeBurnerIndex);
  const [amountUsd, setAmountUsd] = useState(alertId === null ? '' : '50');
  const [submitError, setSubmitError] = useState<{
    key: string | null;
    errorId: 'perpsFundingSubmitFailed';
    message: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const matchesRescueScope = (liveWalletAccount: string | undefined, liveNetwork: string) =>
    alertId === rescueScope.alertId &&
    liveWalletAccount === rescueScope.accountPublicKey &&
    accountPublicKey === rescueScope.accountPublicKey &&
    liveNetwork === rescueScope.network &&
    snapshot.network === rescueScope.network;
  const selectedBurner =
    alertId === null
      ? (burners.find(burner => burner.index === selectedIndex) ?? burners[0])
      : matchesRescueScope(walletAccount, network)
        ? resolveCrossMarginAlertBurner(alertItem, rescueScope, { markets, burners, burnerSnapshots })
        : undefined;
  const selectedSnap = selectedBurner ? burnerSnapshots[selectedBurner.index] : undefined;
  const activated = selectedSnap?.activated ?? false;
  const visibleBurners = alertId === null ? burners : selectedBurner ? [selectedBurner] : [];

  const hasCurrentRescueBurner = () => {
    if (alertId === null) return true;
    if (
      !matchesRescueScope(useWalletStore.getState().currentAccount?.publicKey, getEffectiveNetworkName()) ||
      !isPerpsAccountScopeActive(accountPublicKey)
    ) {
      return false;
    }
    const alerts = useAlertsStore.getState();
    const currentItem = alerts.hydrated
      ? alerts.inboxByScope[inboxScope]?.find(item => item.id === alertId)
      : undefined;
    const currentBurner = resolveCrossMarginAlertBurner(currentItem, rescueScope, usePerpsStore.getState());
    return (
      currentBurner !== undefined &&
      currentBurner.index === selectedBurner?.index &&
      currentBurner.address === selectedBurner.address
    );
  };

  useRefreshBurnerSnapshot(termsAccepted ? selectedBurner?.index : undefined, refreshSnapshot);

  const adapters = useMemo(
    () => (exchangeClient && infoClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );
  const adapter = useMemo(() => selectPerpsFundingAdapter(adapters, snapshot, 'deposit'), [adapters, snapshot]);

  const {
    requestKey,
    quote,
    error: quoteError,
    quotePending,
    retryQuote
  } = usePerpsFundingQuote({
    adapter: termsAccepted ? adapter : null,
    accountPublicKey,
    burner: selectedBurner
      ? {
          index: selectedBurner.index,
          address: selectedBurner.address,
          activated
        }
      : null,
    amountUsd,
    slippageBps,
    snapshot,
    fetchQuote: trimmedAmount => {
      if (!adapter || !selectedBurner || !hasCurrentRescueBurner()) {
        return Promise.reject(new Error('Missing deposit quote parameters'));
      }
      return adapter.quoteDeposit({
        snapshot,
        accountPublicKey,
        burnerIndex: selectedBurner.index,
        burnerAddress: selectedBurner.address,
        burnerActivated: activated,
        amountUsd: trimmedAmount,
        slippageBps
      });
    },
    quoteErrorMessage: t('perpsFundingQuoteFailed'),
    producer: alertId === null ? 'deposit' : 'deposit_rescue'
  });

  const activeSubmitError = submitError && submitError.key === requestKey ? submitError : null;
  const rescueUnavailable = alertId !== null && !selectedBurner;
  const errorId =
    activeSubmitError?.errorId ?? quoteError?.errorId ?? (rescueUnavailable ? 'perpsFundingQuoteFailed' : null);
  const errorMsg =
    activeSubmitError?.message ?? quoteError?.message ?? (rescueUnavailable ? t('perpsFundingQuoteFailed') : null);
  const errorDiagnostics: UiEvidenceInput | undefined = activeSubmitError
    ? undefined
    : quoteError
      ? quoteError.diagnostics
      : rescueUnavailable
        ? {
            kind: 'perps_funding_quote',
            perpsFundingQuoteProducer: 'deposit_rescue',
            perpsFundingQuoteFailure: 'rescue_unavailable'
          }
        : undefined;

  const handleSubmit = async () => {
    if (
      !termsAccepted ||
      !adapter ||
      !selectedBurner ||
      !quote ||
      submitting ||
      closeOnly ||
      !hasCurrentRescueBurner()
    ) {
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await runTrackedPerpsTransfer(accountPublicKey, () =>
        adapter.executeDeposit({
          snapshot,
          accountPublicKey,
          burnerIndex: selectedBurner.index,
          burnerAddress: selectedBurner.address,
          burnerActivated: activated,
          amountUsd: amountUsd.trim(),
          slippageBps
        })
      );
      if (result?.transfer?.midenTxId) {
        navigate(`/generating-transaction/${encodeURIComponent(result.transfer.midenTxId)}`, HistoryAction.Replace);
        return;
      }
      await refreshSnapshot(selectedBurner.index);
      goBack();
    } catch {
      setSubmitError({
        key: requestKey,
        errorId: 'perpsFundingSubmitFailed',
        message: t('perpsFundingSubmitFailed')
      });
    } finally {
      setSubmitting(false);
    }
  };

  const railLabel =
    adapter?.rail === 'near-intents'
      ? t('perpsFundingRailNear')
      : adapter?.rail === 'usdcx-cctp'
        ? t('perpsFundingRailCctp')
        : t('perpsFundingRailUnavailable');

  if (!termsAccepted) {
    return (
      <SubPageLayout data-testid="perps-deposit" title={t('perpsDepositTitle')} onBack={handleBack}>
        {!prefsHydrated ? (
          <Skeleton className="h-32 w-full rounded-2xl" />
        ) : (
          <PerpsOnboarding termsVersion={requiredTerms} maxLeverage={perpsConfig?.maxLeverage ?? 40} />
        )}
      </SubPageLayout>
    );
  }

  return (
    <SubPageLayout
      data-testid="perps-deposit"
      title={t('perpsDepositTitle')}
      onBack={handleBack}
      footer={
        <Button
          accent="perps"
          title={t('perpsDepositConfirmCta')}
          isLoading={submitting}
          aria-busy={submitting || quotePending || undefined}
          disabled={closeOnly || !adapter || !quote || submitting}
          data-testid="perps-deposit-submit"
          onClick={() => void handleSubmit()}
        />
      }
    >
      <Pill size="sm" tone="neutral" icon={<Icon name={IconName.ShieldCheck} size="xs" fill="currentColor" />}>
        {railLabel}
      </Pill>

      <div className="flex flex-col gap-2">
        <span className="text-label text-muted">{t('perpsDepositSelectAddress')}</span>
        {visibleBurners.map(burner => {
          const bSnap = burnerSnapshots[burner.index];
          const bActivated = bSnap?.activated ?? false;
          const displayName = burner.alias || t('perpsDefaultAddressName', { num: burner.index + 1 });
          const isSelected = selectedBurner?.index === burner.index;
          return (
            <button
              key={burner.index}
              type="button"
              data-testid={`perps-deposit-burner-${burner.index}`}
              disabled={alertId !== null}
              onClick={() => setSelectedIndex(burner.index)}
              className={cn(
                'flex items-center justify-between gap-2 rounded-2xl border p-3 text-left transition-colors',
                isSelected ? 'border-accent-perps bg-accent-perps-tint' : 'border-hairline bg-fill'
              )}
            >
              <div className="min-w-0">
                <div className="truncate text-row-title font-semibold text-ink">{displayName}</div>
                <div className="text-caption text-muted tabular-nums">{truncateAddress(burner.address, false, 6)}</div>
              </div>
              <Pill size="xs" tone={bActivated ? 'positive' : 'warning'}>
                {bActivated ? t('perpsActivatedBadge') : t('perpsUnactivatedBadge')}
              </Pill>
            </button>
          );
        })}
      </div>

      {!activated && !rescueUnavailable && (
        <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
          {t('perpsUnactivatedFeeNotice')}
        </Notice>
      )}

      <Card surface="fill" padding="tile" className="border border-hairline">
        <AmountInput
          value={amountUsd}
          preservePrecision
          decimalsLimit={6}
          prefix="$"
          accent="perps"
          label={t('perpsFundingAmountLabel')}
          aria-label={t('perpsFundingAmountLabel')}
          data-testid="perps-deposit-amount"
          onValueChange={value => setAmountUsd(value ?? '')}
        />
      </Card>

      {quotePending && <WaveDots label={t('calculatingQuote')} className="px-1 text-muted" />}
      {quote && (
        <div
          data-testid="perps-deposit-quote"
          className="flex flex-col gap-1.5 rounded-2xl border border-hairline bg-fill p-3 text-body-sm tabular-nums"
        >
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('perpsFundingFeeRow')}</span>
            <span className="text-ink">{formatNegativeUsd(quote.feeUsd)}</span>
          </div>
          {!activated && (
            <div className="flex items-center justify-between">
              <span className="text-muted">{t('perpsFundingInitFeeRow')}</span>
              <span className="text-pending-ink">{formatNegativeUsd(PERPS_HYPERCORE_ACTIVATION_FEE_USD)}</span>
            </div>
          )}
          <div className="flex items-center justify-between border-t border-hairline pt-1.5 font-semibold">
            <span className="text-ink">{t('perpsFundingNetRow')}</span>
            <span className="text-ink">{formatUsdDisplay(quote.estimatedNetUsd)}</span>
          </div>
        </div>
      )}

      <ErrorLine errorId={errorId} errorDiagnostics={errorDiagnostics}>
        {errorMsg}
      </ErrorLine>
      {quoteError && !activeSubmitError && (
        <Button
          size="sm"
          variant={ButtonVariant.Secondary}
          title={t('retry')}
          className="self-start"
          onClick={retryQuote}
        />
      )}
    </SubPageLayout>
  );
};
