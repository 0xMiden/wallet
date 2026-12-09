import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useHardwareProtector } from 'app/hooks/useHardwareProtector';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant, Card, ErrorLine, Notice } from 'components/ui';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { PERPS_WITHDRAW3_MIN_USD } from 'lib/perps/config';
import { type PerpsFundingQuote, selectPerpsFundingAdapter } from 'lib/perps/funding/adapter';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { usePerpsStore } from 'lib/perps/store';
import { runTrackedPerpsTransfer } from 'lib/perps/use-perps-exposure-bootstrap';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { goBack } from 'lib/woozie';

import { formatNegativeUsd } from './formatters';
import { usePerpsRuntime } from './usePerpsRuntime';
import { useRefreshBurnerSnapshot } from './useRefreshBurnerSnapshot';

/**
 * Perpetuals withdrawal screen enforcing HyperCore $2 minimum / $1 Arbitrum fee and supporting
 * Spot <-> Perp transfers, accessible even when Close-Only Safe Mode is active.
 */
export const PerpsWithdraw: FC = () => {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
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

  const [amountUsd, setAmountUsd] = useState('25');
  const [quote, setQuote] = useState<PerpsFundingQuote | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [transferringSpot, setTransferringSpot] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [password, setPassword] = useState('');

  const adapters = useMemo(
    () => (exchangeClient && infoClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );
  const adapter = useMemo(() => selectPerpsFundingAdapter(adapters, snapshot, 'withdraw'), [adapters, snapshot]);

  const minWithdrawUsd = adapter?.getMinWithdrawUsd?.(snapshot) ?? PERPS_WITHDRAW3_MIN_USD;
  const amountNum = Number(amountUsd);
  const belowMin = amountUsd.trim() !== '' && (!Number.isFinite(amountNum) || amountNum < minWithdrawUsd);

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

  const executeWithdrawWithCredential = async (credential?: string) => {
    if (!adapter || !activeBurner || !quote || belowMin || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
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
      setAuthOpen(false);
      await refreshSnapshot(activeBurner.index);
      goBack();
    } catch {
      setPassword('');
      setErrorMsg(t('perpsWithdrawFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrimaryWithdrawClick = () => {
    if (!adapter || !activeBurner || !quote || belowMin || submitting || hasHardwareProtector === null) return;
    if (hasHardwareProtector) {
      void executeWithdrawWithCredential(undefined);
      return;
    }
    setErrorMsg(null);
    setAuthOpen(true);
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
          disabled={!adapter || !quote || belowMin || submitting || hasHardwareProtector === null}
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
        <ErrorLine errorId="perpsWithdrawFailed">{t('perpsWithdrawMinError', { min: minWithdrawUsd })}</ErrorLine>
      )}

      {quote && !belowMin && (
        <div className="flex flex-col gap-1.5 rounded-2xl border border-hairline bg-fill p-3 text-body-sm tabular-nums">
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

      <Drawer
        open={authOpen}
        onOpenChange={next => {
          setAuthOpen(next);
          if (!next) setPassword('');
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
              if (password.length > 0 && !submitting) {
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
            <ErrorLine errorId="perpsWithdrawFailed">{errorMsg}</ErrorLine>
            <Button
              type="submit"
              accent="perps"
              title={t('continue')}
              isLoading={submitting}
              disabled={password.length === 0 || submitting}
              data-testid="perps-withdraw-auth-confirm"
            />
          </form>
        </DrawerContent>
      </Drawer>
    </SubPageLayout>
  );
};
