import React, { FC, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { Icon, IconName } from 'app/icons/v2';
import { AmountInput } from 'components/AmountInput';
import { Button, ButtonVariant, Card, ErrorLine, Notice, Pill, WaveDots } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import { selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { navigate, useLocation } from 'lib/woozie';

import { formatNegativeUsd } from './formatters';
import { usePerpsFundingQuote } from './usePerpsFundingQuote';

export interface FundingSourceDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountPublicKey: string;
  burnerIndex: number;
  burnerAddress: Address;
  burnerActivated: boolean;
  slippageBps: number;
  snapshot: BridgeConfigSnapshot;
  exchangeClient: PerpsExchangeClient | null;
  infoClient: PerpsInfoClient | null;
  initialAmountUsd?: string;
  onFunded?: () => void;
}

/**
 * In-context Miden shielded USDCx funding sheet opened from Order Entry when margin is short.
 */
export const FundingSourceDrawer: FC<FundingSourceDrawerProps> = ({
  open,
  onOpenChange,
  accountPublicKey,
  burnerIndex,
  burnerAddress,
  burnerActivated,
  slippageBps,
  snapshot,
  exchangeClient,
  infoClient,
  initialAmountUsd = '25',
  onFunded
}) => {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const returnPath = pathname.startsWith('/perps/') && pathname !== '/perps/deposit' ? pathname : undefined;
  const [amountUsd, setAmountUsd] = useState(initialAmountUsd);
  const [prevOpen, setPrevOpen] = useState(open);
  const [prevInitialAmountUsd, setPrevInitialAmountUsd] = useState(initialAmountUsd);
  const [submitError, setSubmitError] = useState<{
    key: string | null;
    errorId: 'perpsFundingSubmitFailed';
    message: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (open !== prevOpen || initialAmountUsd !== prevInitialAmountUsd) {
    setPrevOpen(open);
    setPrevInitialAmountUsd(initialAmountUsd);
    if (open) {
      setAmountUsd(initialAmountUsd);
      setSubmitError(null);
    }
  }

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
    enabled: open,
    adapter,
    accountPublicKey,
    burner: {
      index: burnerIndex,
      address: burnerAddress,
      activated: burnerActivated
    },
    amountUsd,
    slippageBps,
    snapshot,
    fetchQuote: trimmedAmount => {
      if (!adapter) {
        return Promise.reject(new Error('Missing funding adapter'));
      }
      return adapter.quoteDeposit({
        snapshot,
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        burnerActivated,
        amountUsd: trimmedAmount,
        slippageBps
      });
    },
    quoteErrorMessage: t('perpsFundingQuoteFailed'),
    producer: 'quick_fund_drawer'
  });

  const activeSubmitError = submitError && submitError.key === requestKey ? submitError : null;
  const errorId = activeSubmitError?.errorId ?? quoteError?.errorId ?? null;
  const errorMsg = activeSubmitError?.message ?? quoteError?.message ?? null;

  const handleDeposit = async () => {
    if (!adapter || !quote || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await runTrackedPerpsTransfer(accountPublicKey, () =>
        adapter.executeDeposit({
          snapshot,
          accountPublicKey,
          burnerIndex,
          burnerAddress,
          burnerActivated,
          amountUsd: amountUsd.trim(),
          slippageBps,
          returnPath
        })
      );
      onFunded?.();
      onOpenChange(false);
      if (result?.transfer?.midenTxId) {
        navigate(`/generating-transaction/${encodeURIComponent(result.transfer.midenTxId)}`);
      }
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

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-quick-fund">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsQuickFundTitle')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-3 px-4 pb-6">
          <div className="flex items-center justify-between">
            <Pill size="sm" tone="neutral" icon={<Icon name={IconName.ShieldCheck} size="xs" fill="currentColor" />}>
              {railLabel}
            </Pill>
          </div>

          {!burnerActivated && (
            <Notice tone="warning" icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}>
              {t('perpsUnactivatedFeeNotice')}
            </Notice>
          )}

          <Card surface="fill" padding="tile" className="border border-hairline">
            <AmountInput
              value={amountUsd}
              preservePrecision
              decimalsLimit={6}
              size="compact"
              prefix="$"
              accent="perps"
              label={t('perpsFundingAmountLabel')}
              aria-label={t('perpsFundingAmountLabel')}
              data-testid="perps-quick-fund-amount"
              onValueChange={value => setAmountUsd(value ?? '')}
            />
          </Card>

          {quotePending && <WaveDots label={t('calculatingQuote')} className="px-1 text-muted" />}
          {quote && (
            <div className="flex flex-col gap-1.5 rounded-2xl border border-hairline bg-fill p-3 text-body-sm tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-muted">{t('perpsFundingFeeRow')}</span>
                <span className="text-ink">{formatNegativeUsd(quote.feeUsd)}</span>
              </div>
              {!burnerActivated && (
                <div className="flex items-center justify-between">
                  <span className="text-muted">{t('perpsFundingInitFeeRow')}</span>
                  <span className="text-pending-ink">{formatNegativeUsd(PERPS_HYPERCORE_ACTIVATION_FEE_USD)}</span>
                </div>
              )}
              <div className="flex items-center justify-between border-t border-hairline pt-1.5 font-semibold">
                <span className="text-ink">{t('perpsFundingNetRow')}</span>
                <span className="text-ink">{formatUsdDisplay(quote.estimatedNetUsd)}</span>
              </div>
              <div className="flex items-center justify-between text-caption text-muted">
                <span>{t('perpsFundingEtaRow')}</span>
                <span>{t('perpsFundingEtaSeconds', { seconds: quote.estimatedSeconds })}</span>
              </div>
            </div>
          )}

          <ErrorLine errorId={errorId} errorDiagnostics={activeSubmitError ? undefined : quoteError?.diagnostics}>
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

          <Button
            accent="perps"
            title={t('perpsFundingConfirmCta', { amount: amountUsd || '0' })}
            isLoading={submitting}
            aria-busy={submitting || quotePending || undefined}
            disabled={!adapter || !quote || submitting}
            data-testid="perps-quick-fund-submit"
            onClick={() => void handleDeposit()}
          />

          <Button
            size="sm"
            variant={ButtonVariant.Ghost}
            title={t('perpsFundingGoFullDeposit')}
            onClick={() => {
              onOpenChange(false);
              navigate('/perps/deposit');
            }}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
