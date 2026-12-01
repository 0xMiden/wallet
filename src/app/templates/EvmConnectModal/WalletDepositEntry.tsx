import React, { useCallback, useId, useState } from 'react';

import { useDisconnect } from '@reown/appkit/react';
import { useTranslation } from 'react-i18next';

import type { ReportDeposit } from 'app/hooks/useFundTelemetry';
import { Icon, IconName } from 'app/icons/v2';
import { FeatureUnavailableNotice, isFeatureBlocked } from 'components/FeatureUnavailable';
import { FlowLayout } from 'components/flow/FlowLayout';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { Avatar } from 'components/ui/Avatar';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { IconCircle } from 'components/ui/FactRow';
import { Notice } from 'components/ui/Notice';
import { SectionHeader } from 'components/ui/SectionHeader';
import { getTestNetworkNameKey } from 'lib/miden-chain/effective-endpoints';
import { hapticMedium } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import type { NearIntentsConfig } from 'lib/one-click/types';
import type { WalletAccount } from 'lib/shared/types';
import { useBridgeInAvailability } from 'lib/usdcx/use-bridge-in-availability';
import { useEvmWalletConnection } from 'lib/walletconnect/useEvmWalletConnection';

import { DepositFlow } from './DepositFlow';
import { EvmBridgeDepositScreen } from './EvmBridgeDepositScreen';

/** The view of the connect-wallet entry: the external wallet (the walkthrough or the deposit form), or NEAR Intents. */
export type WalletDepositView = 'wallet' | 'near';

export interface WalletDepositEntryProps {
  /** The Miden account that receives the deposit. */
  midenAccount: WalletAccount;
  /** The NEAR Intents config, or null when NEAR Intents is off. When it is set, the walkthrough offers NEAR Intents. */
  nearConfig: NearIntentsConfig | null;
  /** Back: leaves the Deposit page. */
  onClose: () => void;
  /** Close (the X): leaves the Deposit page for Home. */
  onExit: () => void;
  /** Supplied by the hosting page, which owns the `fund` flow, to report the outcome of a deposit attempt. */
  reportDeposit?: ReportDeposit;
}

interface ConnectStepProps {
  number: number;
  title: string;
  body: string;
  /** The step the user is on: its number fills in the receive accent and its title takes the accent ink. */
  current?: boolean;
  /** The last step draws no rail below its number. */
  last?: boolean;
}

/** One numbered step of the bridge-in walkthrough, joined to the next by a rail under its number. */
const ConnectStep: React.FC<ConnectStepProps> = ({ number, title, body, current = false, last = false }) => (
  <li className="relative flex gap-3 pb-4 last:pb-0">
    {!last && <span aria-hidden="true" className="absolute bottom-0 left-4 top-8 w-0.5 -translate-x-1/2 bg-fill" />}
    <IconCircle className={current ? 'bg-accent-receive-tint text-accent-receive-ink' : 'text-muted'}>
      <span className="text-caption-heading font-black">{number}</span>
    </IconCircle>
    <span className="min-w-0 pt-1">
      <span className={`block text-row-title ${current ? 'text-accent-receive-ink' : 'text-ink'}`}>{title}</span>
      <span className="mt-0.5 block text-caption-heading text-muted">{body}</span>
    </span>
  </li>
);

/** Mobile back of the NEAR Intents view: it returns to the wallet entry. */
const NearViewBackHandler: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  useMobileBackHandler(() => {
    onBack();
    return true;
  }, [onBack]);
  return null;
};

export interface NearIntentsDepositViewProps {
  midenAccount: WalletAccount;
  nearConfig: NearIntentsConfig;
  /** Back: returns to the view that opened NEAR Intents. */
  onClose: () => void;
  /** Close (the X): leaves the Deposit page for Home. */
  onExit: () => void;
  reportDeposit?: ReportDeposit;
}

/**
 * The Deposit flow on NEAR Intents only: `DepositFlow` with no relay source. NEAR Intents needs no external wallet. The
 * back of each of its pages (and mobile back) returns to the view that opened it.
 */
export const NearIntentsDepositView: React.FC<NearIntentsDepositViewProps> = ({
  midenAccount,
  nearConfig,
  onClose,
  onExit,
  reportDeposit
}) => (
  <>
    {/* This handler registers before the handler of the NEAR Intents form, so the form gets the press first (its
        review step goes back to its amount step). The loading and "not available" pages register no handler. */}
    <NearViewBackHandler onBack={onClose} />
    <DepositFlow
      midenAccount={midenAccount}
      relaySource={null}
      nearConfig={nearConfig}
      onClose={onClose}
      onExit={onExit}
      reportDeposit={reportDeposit}
      relayOffCause="off"
    />
  </>
);

/**
 * The connect-wallet entry of the Deposit page: a walkthrough to connect an external EVM wallet, then the deposit form
 * of that wallet (`EvmBridgeDepositScreen` with no relay source). When NEAR Intents is on, the walkthrough also opens the
 * NEAR Intents deposit, which needs no wallet.
 */
export const WalletDepositEntry: React.FC<WalletDepositEntryProps> = ({
  midenAccount,
  nearConfig,
  onClose,
  onExit,
  reportDeposit
}) => {
  const { t } = useTranslation();
  const { disconnect } = useDisconnect();
  const { address, connected, status, nativeReown, useNativeReownWallet } = useEvmWalletConnection();
  // The test-wallet warning belongs to the test networks; on mainnet the funds are real and it is not shown.
  const testNetworkKey = getTestNetworkNameKey();
  const testNetwork = testNetworkKey !== null;
  const otherChainHintId = useId();
  const [view, setView] = useState<WalletDepositView>('wallet');
  const walletAddress = connected && address ? address : null;
  // Only the walkthrough draws the notice. The deposit form holds for the route cards it greys out.
  const bridgeIn = useBridgeInAvailability({ hold: walletAddress === null && view === 'wallet' });

  const openNearView = useCallback(() => setView('near'), []);
  const closeNearView = useCallback(() => setView('wallet'), []);

  // The web picker's own failure (chain preparation or the modal refusing to open), shown instead of a dead button.
  const [connectError, setConnectError] = useState<string | null>(null);

  const handleConnect = useCallback(async () => {
    hapticMedium();
    setConnectError(null);
    try {
      if (useNativeReownWallet) {
        await nativeReown.present();
        return;
      }
      const appkit = await import('lib/walletconnect/appkit');
      await appkit.prepareAppKitConnection();
      await appkit.openConnectModal();
    } catch (err) {
      console.error('[WalletDepositEntry] connect failed', err);
      setConnectError(err instanceof Error && err.message ? err.message : t('bridgeConnectPickerFailed'));
    }
  }, [nativeReown, t, useNativeReownWallet]);

  // AppKit won't open the Connect view while a wallet is already connected, so
  // "switch wallet" = disconnect the current one, then reopen the picker.
  const handleSwitchWallet = useCallback(async () => {
    hapticMedium();
    setConnectError(null);
    try {
      if (useNativeReownWallet) {
        await nativeReown.disconnect();
        await nativeReown.present();
        return;
      }
      await disconnect();
      const appkit = await import('lib/walletconnect/appkit');
      await appkit.prepareAppKitConnection();
      await appkit.openConnectModal();
    } catch (err) {
      console.error('[WalletDepositEntry] switch wallet failed', err);
      setConnectError(err instanceof Error && err.message ? err.message : t('bridgeConnectPickerFailed'));
    }
  }, [disconnect, nativeReown, t, useNativeReownWallet]);

  // The NEAR Intents view stays open while a wallet connects, so the user is not moved off the page they opened.
  if (view === 'near' && nearConfig !== null) {
    return (
      <NearIntentsDepositView
        midenAccount={midenAccount}
        nearConfig={nearConfig}
        onClose={closeNearView}
        onExit={onExit}
        reportDeposit={reportDeposit}
      />
    );
  }

  if (walletAddress !== null) {
    return (
      <EvmBridgeDepositScreen
        evmAddress={walletAddress}
        midenAccount={midenAccount}
        onConnectAnother={handleSwitchWallet}
        onOtherChain={nearConfig === null ? undefined : openNearView}
        onClose={onClose}
        reportDeposit={reportDeposit}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-app-bg text-ink">
      <NetworkModeBanner />
      <FlowLayout
        title={t('bridgeInTitle')}
        onBack={onClose}
        onClose={onExit}
        footer={
          <div className="flex w-full flex-col gap-2.5">
            <Button
              accent="receive"
              onClick={handleConnect}
              disabled={isFeatureBlocked(bridgeIn) || status === 'connecting'}
              className="w-full max-w-none"
              data-testid="bridge-connect-wallet"
            >
              {t(status === 'connecting' ? 'preparing' : 'bridgeConnectWalletAction')}
            </Button>
            {nearConfig !== null && (
              <>
                {/* `Button` gives the tap its light haptic. */}
                <Button
                  variant={ButtonVariant.Secondary}
                  title={t('bridgeConnectOtherChainAction')}
                  onClick={openNearView}
                  className="w-full max-w-none"
                  aria-describedby={otherChainHintId}
                  data-testid="bridge-connect-other-chain"
                />
                <p id={otherChainHintId} className="text-center text-caption text-muted">
                  {t('bridgeConnectOtherChainHint')}
                </p>
              </>
            )}
          </div>
        }
      >
        <div className="flex flex-col gap-5">
          <div>
            <SectionHeader size="2xl">{t('bridgeConnectWalletTitle')}</SectionHeader>
            <p className="text-explainer-heading font-bold text-muted">{t('bridgeConnectWalletBody')}</p>
          </div>

          {/* One row, read left to right: the wallet the tokens leave, then the account they arrive in. */}
          <Card
            surface="outline"
            padding="row"
            className="-my-2.5 flex items-center gap-3 py-4"
            data-testid="bridge-connect-route"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <IconCircle size="lg" className="text-muted">
                <Icon name={IconName.Wallet} />
              </IconCircle>
              <span className="min-w-0">
                <span className="block text-row-title text-ink">{t('bridgeConnectSource')}</span>
                <span className="block text-caption text-muted">{t('bridgeConnectSourceHint')}</span>
              </span>
            </span>
            <Icon
              name={IconName.ArrowRight}
              size="xs"
              fill="currentColor"
              aria-hidden="true"
              className="shrink-0 text-muted"
            />
            <span className="flex min-w-0 flex-1 items-center justify-end gap-2 text-right">
              <span className="min-w-0">
                <span className="block truncate text-row-title text-ink">{midenAccount.name}</span>
                <span className="block text-caption text-muted">
                  {testNetworkKey ? t('qrNetworkCaption', { network: t(testNetworkKey) }) : t('miden')}
                </span>
              </span>
              <Avatar
                size={40}
                color="var(--accent-primary)"
                icon={<Icon name={IconName.MidenLogoWhite} size="sm" />}
              />
            </span>
          </Card>

          {/* The connect step and the two after it, joined by a rail; this step is filled in the receive accent. */}
          <ol className="flex flex-col">
            <ConnectStep number={1} current title={t('bridgeConnectWalletTitle')} body={t('bridgeConnectStepBody')} />
            <ConnectStep number={2} title={t('bridgeConnectChooseTitle')} body={t('bridgeConnectChooseBody')} />
            <ConnectStep number={3} last title={t('bridgeConnectApproveTitle')} body={t('bridgeConnectApproveBody')} />
          </ol>

          {testNetwork && (
            <Notice
              tone="caution"
              icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
              title={t('evmConnectTestWalletTitle')}
              data-testid="evm-connect-test-wallet-warning"
            >
              {t('bridgeConnectTestWalletBody')}
            </Notice>
          )}
        </div>
        {status === 'connecting' && (
          <p role="status" className="mt-4 text-body-sm text-muted">
            {t('preparing')}
          </p>
        )}
        {(nativeReown.error ?? connectError) && (
          <Notice tone="negative" role="alert" className="mt-4" errorId="raw_bridge_connect_failed">
            {nativeReown.error ?? connectError}
          </Notice>
        )}
        <FeatureUnavailableNotice availability={bridgeIn} className="mt-4" />
      </FlowLayout>
    </div>
  );
};
