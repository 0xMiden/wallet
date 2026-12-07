import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, Card, ErrorLine, Notice } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_WITHDRAW3_FEE_USD, PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import { type PerpsFundingQuote, selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { goBack } from 'lib/woozie';

import { formatNegativeUsd } from './formatters';
import { usePerpsRuntime } from './usePerpsRuntime';

/**
 * Perpetuals withdrawal screen enforcing HyperCore $2 minimum / $1 Arbitrum fee and supporting
 * Spot <-> Perp transfers, accessible even when Close-Only Safe Mode is active.
 */
export const PerpsWithdraw: FC = () => {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { snapshot, perpsConfig, accountPublicKey, exchangeClient, infoClient, refreshSnapshot } = usePerpsRuntime();

  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnerSnapshots = usePerpsStore(state => state.burnerSnapshots);
  const slippageBps = usePerpsStore(state => state.slippageBps);

  const activeBurner = burners.find(b => b.index === activeBurnerIndex) ?? burners[0];
  const burnerSnap = activeBurner ? burnerSnapshots[activeBurner.index] : undefined;
  const withdrawableStr = burnerSnap?.withdrawableUsd ?? '0';
  const spotUsdcStr = burnerSnap?.spotUsdcUsd ?? '0';

  const [amountUsd, setAmountUsd] = useState('25');
  const [quote, setQuote] = useState<PerpsFundingQuote | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [transferringSpot, setTransferringSpot] = useState(false);

  const adapters = useMemo(
    () => (exchangeClient && infoClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );
  const adapter = useMemo(() => selectPerpsFundingAdapter(adapters, snapshot, 'withdraw'), [adapters, snapshot]);

  const amountNum = Number(amountUsd);
  const belowMin = amountUsd.trim() !== '' && (!Number.isFinite(amountNum) || amountNum < PERPS_WITHDRAW3_MIN_USD);

  useEffect(() => {
    if (!adapter || !activeBurner || !accountPublicKey || belowMin || amountUsd.trim() === '') {
      setQuote(null);
      return undefined;
    }

    let cancelled = false;
    setErrorMsg(null);

    void adapter
      .quoteWithdraw({
        snapshot,
        accountPublicKey,
        burnerIndex: activeBurner.index,
        burnerAddress: activeBurner.address,
        amountUsd: amountUsd.trim(),
        slippageBps
      })
      .then(result => {
        if (!cancelled) setQuote(result);
      })
      .catch(() => {
        if (!cancelled) {
          setQuote(null);
          setErrorMsg(tRef.current('perpsWithdrawFailed'));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, activeBurner, adapter, amountUsd, belowMin, slippageBps, snapshot]);

  const handleWithdraw = async () => {
    if (!adapter || !activeBurner || !quote || belowMin || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await adapter.executeWithdraw({
        snapshot,
        accountPublicKey,
        burnerIndex: activeBurner.index,
        burnerAddress: activeBurner.address,
        amountUsd: amountUsd.trim(),
        slippageBps
      });
      await refreshSnapshot(activeBurner.index);
      goBack();
    } catch {
      setErrorMsg(t('perpsWithdrawFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSpotToPerp = async () => {
    if (!exchangeClient || !activeBurner || Number(spotUsdcStr) <= 0 || transferringSpot) return;
    setTransferringSpot(true);
    setErrorMsg(null);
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
      setErrorMsg(t('perpsWithdrawFailed'));
    } finally {
      setTransferringSpot(false);
    }
  };

  return (
    <SubPageLayout
      data-testid="perps-withdraw"
      title={t('perpsWithdrawTitle')}
      onBack={goBack}
      footer={
        <Button
          accent="perps"
          title={t('perpsWithdrawConfirmCta', { amount: amountUsd || '0' })}
          isLoading={submitting}
          disabled={!adapter || !quote || belowMin || submitting}
          data-testid="perps-withdraw-submit"
          onClick={() => void handleWithdraw()}
        />
      }
    >
      <Notice tone="neutral" icon={<Icon name={IconName.Information} size="xs" />}>
        {t('perpsWithdrawFeeNotice')}
      </Notice>

      <label className="flex flex-col gap-1">
        <div className="flex items-center justify-between text-caption text-muted">
          <span>{t('perpsWithdrawAmountLabel')}</span>
          <span className="tabular-nums">
            {t('perpsAvailableMargin', { amount: formatUsdDisplay(withdrawableStr) })}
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
        <ErrorLine errorId="perpsWithdrawFailed">
          {t('perpsWithdrawMinError', { min: PERPS_WITHDRAW3_MIN_USD })}
        </ErrorLine>
      )}

      {quote && !belowMin && (
        <div className="flex flex-col gap-1.5 rounded-2xl border border-hairline bg-fill p-3 text-body-sm tabular-nums">
          <div className="flex items-center justify-between">
            <span className="text-muted">{t('perpsFundingFeeRow')}</span>
            <span className="text-ink">{formatNegativeUsd(PERPS_WITHDRAW3_FEE_USD)}</span>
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
            {t('perpsSpotAvailableLabel', { amount: formatUsdDisplay(spotUsdcStr) })}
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

      {!belowMin && <ErrorLine errorId="perpsWithdrawFailed">{errorMsg}</ErrorLine>}
    </SubPageLayout>
  );
};
