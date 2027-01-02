import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { useFundFlow } from 'app/hooks/useFundTelemetry';
import { DepositFlow } from 'app/templates/EvmConnectModal/DepositFlow';
import { type DepositUnavailableCause, DepositUnavailable } from 'app/templates/EvmConnectModal/DepositUnavailable';
import { decodeRelayDepositForm } from 'app/templates/EvmConnectModal/relay-deposit-record';
import { WalletDepositEntry } from 'app/templates/EvmConnectModal/WalletDepositEntry';
import { getRelayBaseUrl } from 'lib/evm-relay/base-url';
import { relaySourceOf } from 'lib/evm-relay/source';
import { useNearIntentsConfig } from 'lib/one-click/config';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { getRelayConfig } from 'lib/remote-config/values';
import { useDepositMode } from 'lib/settings/deposit-mode';
import { useWalletStore } from 'lib/store';
import { HistoryAction, navigate, useLocation } from 'lib/woozie';
import {
  DEPOSIT_SCREEN_PATH,
  NEW_DEPOSIT_PARAM,
  PENDING_DEPOSIT_PARAM,
  retryDepositFieldsOf
} from 'screens/deposit-flow/pending-deposit-route';

interface BridgeDepositProps {
  onClose?: () => void;
}

/**
 * Why the relay is not the source of the current account: it is off for this network (no relay config or no base URL),
 * or it is on and the account has no deposit address (`relayEvmAddress`).
 */
function relayOffCauseOf(): DepositUnavailableCause {
  return getRelayConfig() !== null && getRelayBaseUrl() !== null ? 'no-address' : 'off';
}

/**
 * `/bridge/deposit`: the Deposit page. The deposit mode selects its UI:
 * - `deposit-address`: the Deposit flow (`DepositFlow`), from the relay address of the current account and through NEAR
 *   Intents, with no connect step.
 * - `connect-wallet`: the connect-wallet entry (`WalletDepositEntry`), which deposits from an external EVM wallet and
 *   also opens NEAR Intents.
 * A pending relay deposit (`?pending=<id>`) always opens the Deposit flow, whatever the mode, so a change of mode never
 * hides it. The retry of a failed relay deposit (`?retry=1` with the form to open on) opens that flow too, for the same
 * reason: its funds are at the relay address. With no account, one "not available" page says why.
 */
export const BridgeDeposit: React.FC<BridgeDepositProps> = ({ onClose }) => {
  const goBack = useBackWithFallback();
  const { search } = useLocation();
  const currentMidenAccount = useWalletStore(s => s.currentAccount);
  // `relaySourceOf` reads the config snapshot as it is, so a new snapshot reads the relay source again.
  const bridgeConfig = useBridgeConfigSnapshot();
  const nearConfig = useNearIntentsConfig();
  // `?pending=<id>`: the relay flow opens on that pending deposit (the Home row, the arrival notice).
  // `?new=1`: reset a retained DepositFlow back to a fresh deposit form and clear the query parameter.
  const searchParams = new URLSearchParams(search);
  const pendingDepositId = searchParams.get(PENDING_DEPOSIT_PARAM) ?? undefined;
  // `?retry=1`: the relay flow opens on the form that the query has. A form that does not read back opens a new deposit.
  const retryForm = useMemo(() => decodeRelayDepositForm(retryDepositFieldsOf(search)) ?? undefined, [search]);
  const newDeposit = searchParams.has(NEW_DEPOSIT_PARAM);
  const [resetCount, setResetCount] = useState(0);
  useLayoutEffect(() => {
    if (!newDeposit) return;
    setResetCount(count => count + 1);
    navigate(DEPOSIT_SCREEN_PATH, HistoryAction.Replace);
  }, [newDeposit]);
  const relaySource = useMemo(
    () => relaySourceOf(currentMidenAccount),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the snapshot is what `relaySourceOf` reads
    [bridgeConfig, currentMidenAccount]
  );
  // Without the relay the hook gives `connect-wallet`.
  const depositMode = useDepositMode(relaySource !== null);
  // This surface owns the `fund` flow, in both modes. The flow starts at the amount.
  const fundFlow = useFundFlow();

  useEffect(() => {
    if (fundFlow.depositRetained) return;
    fundFlow.enterStep('select_amount');
  }, [fundFlow]);

  const handleClose = useCallback(() => {
    fundFlow.transitionStep('close');
    if (onClose) {
      onClose();
      return;
    }
    goBack();
  }, [fundFlow, goBack, onClose]);

  // The X leaves the flow altogether: back returns to the previous screen, close returns Home.
  const handleExit = useCallback(() => {
    fundFlow.transitionStep('close');
    if (onClose) {
      onClose();
      return;
    }
    navigate('/');
  }, [fundFlow, onClose]);

  if (!currentMidenAccount) {
    return <DepositUnavailable cause={relayOffCauseOf()} onBack={handleClose} onClose={handleExit} />;
  }

  const depositFlow = (
    <DepositFlow
      // The flow reads its opening form at mount, so a retry gets a new one.
      key={retryForm === undefined ? resetCount : search}
      midenAccount={currentMidenAccount}
      relaySource={relaySource}
      nearConfig={nearConfig}
      pendingDepositId={pendingDepositId}
      initialForm={retryForm}
      onClose={handleClose}
      onExit={handleExit}
      reportDeposit={fundFlow.reportDeposit}
      relayOffCause={relayOffCauseOf()}
    />
  );

  // A pending relay deposit and the retry of a failed one open the Deposit flow in both modes.
  if ((pendingDepositId !== undefined || retryForm !== undefined) && relaySource !== null) return depositFlow;

  switch (depositMode) {
    case 'deposit-address':
      return depositFlow;
    case 'connect-wallet':
      return (
        <WalletDepositEntry
          midenAccount={currentMidenAccount}
          nearConfig={nearConfig}
          onClose={handleClose}
          onExit={handleExit}
          reportDeposit={fundFlow.reportDeposit}
        />
      );
  }
};

export default BridgeDeposit;
