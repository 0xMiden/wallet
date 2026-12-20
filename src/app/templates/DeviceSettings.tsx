import React, { useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { StrictActionAuthentication } from 'components/StrictActionAuthentication';
import { CARD_COLOR_SURFACE } from 'components/ui/BalanceCard';
import { IconButton } from 'components/ui/IconButton';
import { Notice } from 'components/ui/Notice';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { TextAction } from 'components/ui/TextAction';
import type { StrictAuthenticationResult } from 'lib/auth/strict-action-authentication';
import {
  initiateRevokeDeviceTransaction,
  requestSWTransactionProcessing,
  startBackgroundTransactionProcessing
} from 'lib/miden/activity';
import { useMidenContext } from 'lib/miden/front';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { useDeviceSigners } from 'lib/miden/front/useDeviceSigners';
import { usePauseParentEdgeSwipe } from 'lib/mobile/useEdgeSwipeBack';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isExtension } from 'lib/platform';
import { useCardColor } from 'lib/settings/card-color';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import { useConfirm } from 'lib/ui/dialog';
import { cn } from 'lib/ui/util';
import { navigate } from 'lib/woozie';

/** A signer commitment with its middle left out, so two keys can be told apart beside an action. */
const shortCommitment = (commitment: string) =>
  commitment.length > 20 ? `${commitment.slice(0, 10)}…${commitment.slice(-6)}` : commitment;

/**
 * The lower part of a device pass: a perforated line with a notch bitten out of each edge, then the
 * signer's key. The notches are page-coloured circles centred on the card's edges; the card clips them.
 */
const PassStrip: React.FC<{ className?: string; children: React.ReactNode }> = ({ className, children }) => (
  <div className={cn('relative border-t border-dashed px-5 py-2.5', className)}>
    <span aria-hidden="true" className="absolute -left-2 -top-2 size-4 rounded-full bg-app-bg" />
    <span aria-hidden="true" className="absolute -right-2 -top-2 size-4 rounded-full bg-app-bg" />
    {children}
  </div>
);

const DeviceSettings: React.FC = () => {
  const { t } = useTranslation();
  const cardColor = useCardColor();
  const account = useWalletStore(state => state.currentAccount);
  const seedStatus = useWalletStore(state => state.seedPhraseStatus);
  const { signTransaction } = useMidenContext();
  const confirm = useConfirm();
  const [refresh, setRefresh] = useState(0);
  const { devices, failed } = useDeviceSigners(account, refresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [authTarget, setAuthTarget] = useState<{ accountId: string; commitment: string } | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    setAuthTarget(null);
  }, [account?.publicKey]);
  usePauseParentEdgeSwipe(Boolean(authTarget) || busy);
  useMobileBackHandler(() => {
    if (pending.current || busy) return true;
    if (!authTarget) return false;
    setAuthTarget(null);
    return true;
  }, [authTarget, busy]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const currentAccountId = useRef(account?.publicKey);
  currentAccountId.current = account?.publicKey;

  const revoke = async (commitment: string) => {
    if (!account || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      const accepted = await confirm({
        title: t('revokeDevice'),
        children: (
          <>
            <p>{t('revokeDeviceDescription')}</p>
            <p className="break-all">{commitment}</p>
          </>
        ),
        confirmLabel: t('revokeDevice'),
        destructive: true
      });
      if (!accepted || !mounted.current || currentAccountId.current !== account.publicKey) return;
      setAuthTarget({ accountId: account.publicKey, commitment });
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const authenticateAndRevoke = async (result: StrictAuthenticationResult) => {
    const target = authTarget;
    setAuthTarget(null);
    if (
      result !== 'authenticated' ||
      !target ||
      pending.current ||
      !mounted.current ||
      currentAccountId.current !== target.accountId
    )
      return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      const id = await initiateRevokeDeviceTransaction(
        target.accountId,
        target.commitment,
        isDelegateProofEnabled(),
        zustandProvider
      );
      if (isExtension()) requestSWTransactionProcessing();
      else startBackgroundTransactionProcessing(signTransaction, false, zustandProvider);
      if (mounted.current && currentAccountId.current === target.accountId)
        navigate(`/generating-transaction-full/${encodeURIComponent(id)}`);
    } catch {
      setError(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (authTarget)
    return (
      <SubPageLayout data-testid="device-revoke-auth" onBack={() => setAuthTarget(null)}>
        <p className="text-caption text-muted break-all">{authTarget.commitment}</p>
        <StrictActionAuthentication
          reason={t('deviceRevokeAuthentication')}
          purpose="remove-device"
          onResult={authenticateAndRevoke}
        />
      </SubPageLayout>
    );

  return (
    <SubPageLayout
      data-testid="device-settings"
      backDisabled={busy}
      headerActions={
        <IconButton
          icon={IconName.Refresh}
          label={t('refresh')}
          appearance="filled"
          disabled={busy}
          onClick={() => setRefresh(value => value + 1)}
          data-testid="device-signers-refresh"
        />
      }
    >
      {/* Every line of this page is set in the heading face. */}
      <div className="contents face-heading">
        <p className="text-explainer text-muted">{t('deviceSignersDescription')}</p>
        {error && (
          <Notice tone="negative" role="alert" errorId="smthWentWrong">
            {t('smthWentWrong')}
          </Notice>
        )}
        {failed && (
          <Notice tone="negative" role="alert" errorId="smthWentWrong">
            {t('deviceSignersUnavailable')}
          </Notice>
        )}
        {!devices && !failed && (
          <p role="status" className="text-body-sm text-muted">
            {t('loading')}
          </p>
        )}
        {devices && (
          // Each signer is a pass: this device's in the balance card's colour with its whole key, the
          // others outlined, with Revoke on the tear-off strip.
          <div className="flex flex-col gap-3">
            {devices.map((device, index) =>
              device.current ? (
                <div
                  key={device.commitment}
                  data-testid="device-signer-row"
                  className={cn(
                    'relative overflow-hidden rounded-lg-token text-surface-balance-fg',
                    CARD_COLOR_SURFACE[cardColor]
                  )}
                >
                  <div className="px-5 pt-4 pb-3.5">
                    <div data-testid="device-signer-current" className="text-caption-heading font-bold">
                      {t('currentDevice')}
                    </div>
                    <div className="mt-1 text-hero-name">{t('deviceSignerNumber', { number: index + 1 })}</div>
                  </div>
                  <PassStrip className="border-surface-balance-fg/35 bg-surface-balance-footer">
                    <span
                      data-testid="device-signer-commitment"
                      className="text-caption-heading tabular-nums break-all select-text"
                    >
                      {device.commitment}
                    </span>
                  </PassStrip>
                </div>
              ) : (
                <div
                  key={device.commitment}
                  data-testid="device-signer-row"
                  className="relative overflow-hidden rounded-lg-token border border-hairline bg-page"
                >
                  <div className="px-5 pt-4 pb-3 text-title-page text-ink">
                    {t('deviceSignerNumber', { number: index + 1 })}
                  </div>
                  <PassStrip className="flex items-center justify-between gap-3 border-hairline py-0">
                    <span className="min-w-0 truncate text-caption-heading text-muted tabular-nums">
                      <span aria-hidden="true">{shortCommitment(device.commitment)}</span>
                      {/* The full key for screen readers, and the one the E2E drivers read by this test id. */}
                      <span data-testid="device-signer-commitment" className="sr-only">
                        {device.commitment}
                      </span>
                    </span>
                    <TextAction
                      data-testid="device-signer-revoke"
                      className="shrink-0 text-negative-ink"
                      disabled={busy || !devices.some(item => item.current)}
                      onClick={() => {
                        revoke(device.commitment);
                      }}
                    >
                      {t('revokeDevice')}
                    </TextAction>
                  </PassStrip>
                </div>
              )
            )}
          </div>
        )}
        <p className="text-body-sm text-muted">
          {t(seedStatus === 'stored' ? 'deviceRecoveryStored' : 'deviceRecoveryRequired')}
        </p>
      </div>
    </SubPageLayout>
  );
};

export default DeviceSettings;
