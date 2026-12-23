import React, { useCallback, useId, useRef, useState } from 'react';

import { useDisconnect } from '@reown/appkit/react';
import { useTranslation } from 'react-i18next';

import type { ReportDeposit } from 'app/hooks/useFundTelemetry';
import { Icon, IconName } from 'app/icons/v2';
import bridgeInArt from 'app/illustrations/bridge-in.webp';
import { FeatureUnavailableNotice, isFeatureBlocked } from 'components/FeatureUnavailable';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation, useRegisterCommandFlowBack } from 'components/flow/FlowPresentation';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Notice } from 'components/ui/Notice';
import { getTestNetworkNameKey } from 'lib/miden-chain/effective-endpoints';
import { hapticMedium } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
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
  const testNetwork = getTestNetworkNameKey() !== null;
  const otherChainHintId = useId();
  const [view, setView] = useState<WalletDepositView>('wallet');
  const walletAddress = connected && address ? address : null;
  // Only the walkthrough draws the notice. The deposit form holds for the route cards it greys out.
  const bridgeIn = useBridgeInAvailability({ hold: walletAddress === null && view === 'wallet' });
  // The walkthrough's header draws only the X, but the Command workbench's own back still leaves the Deposit page.
  // Only the walkthrough registers it: the NEAR Intents view and the deposit form register their own back.
  const walkthroughShown = walletAddress === null && !(view === 'near' && nearConfig !== null);
  useRegisterCommandFlowBack(walkthroughShown ? onClose : undefined);
  const command = useFlowPresentation() === 'command';
  const walkthroughRef = useRef<HTMLDivElement>(null);
  // A swipe down does what the walkthrough's X does.
  useSwipeDownToClose(walkthroughRef, onExit, walkthroughShown && !command);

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
    <div ref={walkthroughRef} className="flex h-full min-h-0 flex-col bg-app-bg text-ink">
      <NetworkModeBanner />
      <FlowLayout
        title={t('homeDeposit')}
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
          {/* The banner and one line on what bridging does; the two ways in are the footer's buttons. */}
          <div className="text-center" data-testid="bridge-connect-intro">
            <img src={bridgeInArt} alt="" className="block aspect-[1200/685] w-full rounded-2xl object-cover" />
            <h2 className="mt-2.5 text-title-tab text-ink">{t('bridgeInBannerTitle')}</h2>
            <p className="mt-1 text-explainer-heading font-bold text-muted">{t('bridgeInBannerBody')}</p>
          </div>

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
