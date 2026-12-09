import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import type { Address } from 'viem';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, ErrorLine, Notice, Pill } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD } from 'lib/perps/config';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import { type PerpsFundingQuote, selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { navigate } from 'lib/woozie';

import { formatNegativeUsd } from './formatters';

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
  const tRef = useRef(t);
  tRef.current = t;
  const [amountUsd, setAmountUsd] = useState(initialAmountUsd);
  const [quote, setQuote] = useState<PerpsFundingQuote | null>(null);
  const [errorId, setErrorId] = useState<'perpsFundingQuoteFailed' | 'perpsFundingSubmitFailed' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setAmountUsd(initialAmountUsd);
      setErrorId(null);
      setErrorMsg(null);
    }
  }, [initialAmountUsd, open]);

  const adapters = useMemo(
    () => (exchangeClient && infoClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );

  const adapter = useMemo(() => selectPerpsFundingAdapter(adapters, snapshot, 'deposit'), [adapters, snapshot]);

  useEffect(() => {
    if (!open || !adapter || !accountPublicKey) return undefined;
    const numeric = Number(amountUsd);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      setQuote(null);
      return undefined;
    }

    let cancelled = false;
    setErrorId(null);
    setErrorMsg(null);

    void adapter
      .quoteDeposit({
        snapshot,
        accountPublicKey,
        burnerIndex,
        burnerAddress,
        burnerActivated,
        amountUsd: amountUsd.trim(),
        slippageBps
      })
      .then(result => {
        if (!cancelled) setQuote(result);
      })
      .catch(() => {
        if (!cancelled) {
          setQuote(null);
          setErrorId('perpsFundingQuoteFailed');
          setErrorMsg(tRef.current('perpsFundingQuoteFailed'));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, adapter, amountUsd, burnerActivated, burnerAddress, burnerIndex, open, slippageBps, snapshot]);

  const handleDeposit = async () => {
    if (!adapter || !quote || submitting) return;
    setSubmitting(true);
    setErrorId(null);
    setErrorMsg(null);
    try {
      await runTrackedPerpsTransfer(accountPublicKey, () =>
        adapter.executeDeposit({
          snapshot,
          accountPublicKey,
          burnerIndex,
          burnerAddress,
          burnerActivated,
          amountUsd: amountUsd.trim(),
          slippageBps
        })
      );
      onFunded?.();
      onOpenChange(false);
    } catch {
      setErrorId('perpsFundingSubmitFailed');
      setErrorMsg(t('perpsFundingSubmitFailed'));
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

          <label className="flex flex-col gap-1">
            <span className="text-label text-muted">{t('perpsFundingAmountLabel')}</span>
            <input
              type="text"
              inputMode="decimal"
              value={amountUsd}
              data-testid="perps-quick-fund-amount"
              onChange={e => setAmountUsd(e.target.value)}
              className="h-11 rounded-xl border border-hairline bg-fill px-3 text-value text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-accent-perps"
            />
          </label>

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

          <ErrorLine errorId={errorId}>{errorMsg}</ErrorLine>

          <Button
            accent="perps"
            title={t('perpsFundingConfirmCta', { amount: amountUsd || '0' })}
            isLoading={submitting}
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
