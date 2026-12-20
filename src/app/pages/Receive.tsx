import React, { useCallback, useEffect, useRef } from 'react';

import { HomeGroupPaneRoot } from 'app/layouts/HomeGroupPane';
import { AddressTab } from 'app/pages/Receive/AddressTab';
import { CommandReceive } from 'app/pages/Receive/CommandReceive';
import { useFlowPresentation, type FlowPresentation } from 'components/flow/FlowPresentation';
import { useAccount } from 'lib/miden/front';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { beginFlow, FlowHandle } from 'lib/telemetry';
import { useRouteDwell } from 'lib/telemetry/use-route-dwell';
import { isBridgeInOfferedOnNetwork, useBridgeInAvailability } from 'lib/usdcx/use-bridge-in-availability';
import { navigate, useLocation } from 'lib/woozie';

export interface ReceiveProps {
  presentation?: FlowPresentation;
}

/**
 * Receive surface: compact shares the current address; Command also reviews
 * pending notes with the same Activity claim controller. The "Cross-chain"
 * tile opens the Deposit flow (`/bridge/deposit`), which also holds the NEAR
 * Intents route.
 */
const ReceiveManager: React.FC<ReceiveProps> = ({ presentation }) => {
  const account = useAccount();
  const flowPresentation = useFlowPresentation();
  const command = (presentation ?? flowPresentation) === 'command';
  const { pathname } = useLocation();
  const address = account.publicKey;
  const hasBridgeDocument = useBridgeConfigSnapshot().config !== null;
  // The same network-offer rule keeps unavailable Bridge visible and controls its polling hold.
  const bridgeAvailability = useBridgeInAvailability({
    hold: availability => isBridgeInOfferedOnNetwork(hasBridgeDocument, availability)
  });
  const bridgeOffered = isBridgeInOfferedOnNetwork(hasBridgeDocument, bridgeAvailability);

  /**
   * `receive_share` is a view flow, and this surface's purpose is to put a
   * usable address in front of the user — so it completes once the address is
   * there to show, and is cancelled if the user leaves before it ever arrives.
   *
   * Deliberately NOT gated on a copy or share tap: holding the QR up to be
   * scanned is an ordinary, successful receive that fires no such event, so
   * gating on one would report the most common success as abandonment.
   *
   * Held in a ref rather than state because settling must never re-render.
   */
  const flowRef = useRef<FlowHandle | null>(null);
  // Gated on the route, not on mount. TabLayout's Home pages mount this page
  // on every app open, so a mount-triggered flow reported a completed
  // receive-address share every time the wallet was launched — the address
  // renders unconditionally, so it completed immediately too. Those were the
  // most numerous events the wallet emitted and none of them meant anything.
  //
  // Dwelled on rather than merely current. This pane sits between Send and Earn,
  // so it is the one taps and back pops pass through most, and its flow completes on
  // sight of the address, so passing through it produced a `completed` share that
  // no duration filter on `result` could tell from a real one.
  const onReceiveRoute = useRouteDwell(pathname === '/receive' || pathname.startsWith('/receive/'));
  useEffect(() => {
    if (!onReceiveRoute) return;
    flowRef.current = beginFlow('receive_share');
    return () => {
      flowRef.current?.cancel();
      flowRef.current = null;
    };
  }, [onReceiveRoute]);

  // Clearing the ref makes this fire once and keeps the unmount above from
  // re-reporting a surface that already did its job.
  //
  // Depends on the route gate as well as the address. The address is resolved
  // before this page is ever reachable and then never changes, so keyed on
  // `address` alone this would run once at mount — while the gate was still
  // false and there was no flow — and never again. Every share would then be
  // reported cancelled, the previous bug exactly inverted.
  useEffect(() => {
    if (!onReceiveRoute || !address) return;
    const flow = flowRef.current;
    if (!flow) return;
    flowRef.current = null;
    flow.complete();
  }, [address, onReceiveRoute]);

  const openBridgeDeposit = useCallback(() => {
    navigate('/bridge/deposit');
  }, []);

  if (command)
    return (
      <CommandReceive
        address={address}
        onBridgeDeposit={openBridgeDeposit}
        bridgeAvailability={bridgeAvailability}
        bridgeOffered={bridgeOffered}
      />
    );
  return (
    <HomeGroupPaneRoot testId="receive-flow">
      <AddressTab
        address={address}
        onBridgeDeposit={openBridgeDeposit}
        bridgeAvailability={bridgeAvailability}
        bridgeOffered={bridgeOffered}
      />
    </HomeGroupPaneRoot>
  );
};

export { ReceiveManager as Receive };
