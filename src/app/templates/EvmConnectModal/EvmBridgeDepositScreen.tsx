import React from 'react';

import { ReceiveStep } from 'app/pages/Receive/steps';
import { NavigatorProvider, Route } from 'components/Navigator';

import { AddressDepositScreen } from './AddressDepositScreen';
import type { EvmBridgeDepositScreenProps } from './deposit-screen-types';
import { WalletDepositScreen } from './WalletDepositScreen';

export type { EvmBridgeDepositScreenProps } from './deposit-screen-types';

// Bridge sub-flow steps. These run on a navigator nested inside this screen
// (not the outer Receive navigator) so the manager below stays mounted across
// the amount → route transition and keeps its state (amount, quote, route).
const BRIDGE_ROUTES: Route[] = [
  {
    name: ReceiveStep.ShowBridgePageTakeAmount,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: ReceiveStep.ShowBridgePageRoute,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: ReceiveStep.ShowBridgePageReview,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: ReceiveStep.ShowBridgePageStatus,
    animationIn: 'push',
    animationOut: 'pop'
  }
];

/**
 * The deposit screen. A relay source runs the deposit-address screen; an external wallet runs the connect-wallet
 * screen. The navigator holds both, as it did before the split.
 */
export const EvmBridgeDepositScreen: React.FC<EvmBridgeDepositScreenProps> = props => (
  <NavigatorProvider routes={BRIDGE_ROUTES} initialRouteName={ReceiveStep.ShowBridgePageTakeAmount}>
    {props.relaySource === undefined ? <WalletDepositScreen {...props} /> : <AddressDepositScreen {...props} />}
  </NavigatorProvider>
);
