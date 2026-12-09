import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ErrorLine, Notice, Pill } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_HYPERCORE_ACTIVATION_FEE_USD } from 'lib/perps/config';
import { type PerpsFundingQuote, selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import { cn } from 'lib/ui/util';
import { goBack } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { formatNegativeUsd } from './formatters';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

export const PerpsDeposit: FC = () => {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { closeOnly, snapshot, accountPublicKey, exchangeClient, infoClient, refreshSnapshot } = usePerpsRuntime();

  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const slippageBps = usePerpsStore(state => state.slippageBps);

  const [selectedIndex, setSelectedIndex] = useState(activeBurnerIndex);
  const [amountUsd, setAmountUsd] = useState('50');
  const [quote, setQuote] = useState<PerpsFundingQuote | null>(null);
  const [errorId, setErrorId] = useState<'perpsFundingQuoteFailed' | 'perpsFundingSubmitFailed' | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const selectedBurner = useMemo(
    () => burners.find(b => b.index === selectedIndex) ?? burners[0],
    [burners, selectedIndex]
  );
  const selectedSnap = selectedBurner ? burnerSnapshots[selectedBurner.index] : undefined;
  const activated = selectedSnap?.activated ?? false;

  useRefreshBurnerSnapshot(selectedBurner?.index, refreshSnapshot);

  const adapters = useMemo(
    () => (exchangeClient && infoClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );
  const adapter = useMemo(() => selectPerpsFundingAdapter(adapters, snapshot, 'deposit'), [adapters, snapshot]);

  useEffect(() => {
    if (!adapter || !selectedBurner || !accountPublicKey) return undefined;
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
        burnerIndex: selectedBurner.index,
        burnerAddress: selectedBurner.address,
        burnerActivated: activated,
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
  }, [accountPublicKey, activated, adapter, amountUsd, selectedBurner, slippageBps, snapshot]);

  const handleSubmit = async () => {
    if (!adapter || !selectedBurner || !quote || submitting || closeOnly) return;
    setSubmitting(true);
    setErrorId(null);
    setErrorMsg(null);
    try {
      await runTrackedPerpsTransfer(accountPublicKey, () =>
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
      await refreshSnapshot(selectedBurner.index);
      goBack();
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
    <SubPageLayout
      data-testid="perps-deposit"
      title={t('perpsDepositTitle')}
      onBack={goBack}
      footer={
        <Button
          accent="perps"
          title={t('perpsDepositConfirmCta')}
          isLoading={submitting}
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
        {burners.map(burner => {
          const bSnap = burnerSnapshots[burner.index];
          const bActivated = bSnap?.activated ?? false;
          const displayName = burner.alias || t('perpsDefaultAddressName', { num: burner.index + 1 });
          const isSelected = selectedBurner?.index === burner.index;
          return (
            <button
              key={burner.index}
              type="button"
              data-testid={`perps-deposit-burner-${burner.index}`}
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

      {!activated && (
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
          data-testid="perps-deposit-amount"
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

      <ErrorLine errorId={errorId}>{errorMsg}</ErrorLine>
    </SubPageLayout>
  );
};
