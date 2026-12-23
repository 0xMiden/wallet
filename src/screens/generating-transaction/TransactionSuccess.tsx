import React, { FC } from 'react';

import { IBridgedSendExtraInputs, ITransactionStatus } from 'lib/miden/db/types';
import { isPrivateBridgeRow } from 'lib/private-bridge/row';
import { PrivateBridgeStatusPage } from 'screens/send-flow/private-bridge/PrivateBridgeStatusPage';

import { marketDepositOf, nearIntentsSendTracking } from './helper';
import { BridgeSuccess } from './success/BridgeSuccess';
import { EarnSuccess } from './success/EarnSuccess';
import { GuardianSwitchSuccess } from './success/GuardianSwitchSuccess';
import { MarketDepositSuccess } from './success/MarketDepositSuccess';
import { MidenNameSuccess } from './success/MidenNameSuccess';
import { NearIntentsSendSuccess } from './success/NearIntentsSendSuccess';
import { SendSuccess } from './success/SendSuccess';
import { SignatureSchemeSuccess } from './success/SignatureSchemeSuccess';
import { SwapSuccess } from './success/SwapSuccess';
import { TransactionSuccessProps } from './success/TransactionSuccessLayout';

export type { TransactionSuccessProps } from './success/TransactionSuccessLayout';

const isBridgedSendExtraInputs = (value: unknown): value is IBridgedSendExtraInputs => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<IBridgedSendExtraInputs>;
  return (
    typeof candidate.destinationAddress === 'string' &&
    typeof candidate.destinationNetwork === 'number' &&
    (candidate.provider === 'epoch' ||
      candidate.provider === 'agglayer' ||
      candidate.provider === 'usdcx' ||
      candidate.provider === 'private-usdcx' ||
      candidate.provider === 'near-intents')
  );
};

/**
 * Picks the success receipt for a completed transaction by type. Each variant
 * lives in `./success` and composes the shared `TransactionSuccessLayout`.
 *
 * `swap`, `switch-guardian`, `earn-deposit` and `register-name` route by the tx type; bridged
 * sends route by their extraInputs discriminator, and a NEAR Intents send by its
 * 1Click tracking (`nearIntentsSendTracking`). `SendSuccess` covers send
 * plus every other type.
 */
export const TransactionSuccess: FC<TransactionSuccessProps> = props => {
  const extraInputs = props.transaction?.extraInputs;

  switch (props.transaction?.type) {
    case 'swap':
      return <SwapSuccess {...props} />;
    case 'earn-deposit':
      return <EarnSuccess {...props} />;
    case 'switch-guardian':
      return <GuardianSwitchSuccess {...props} />;
    case 'switch-signature-scheme':
      return props.transaction.status === ITransactionStatus.Completed ? <SignatureSchemeSuccess {...props} /> : null;
    case 'register-name':
      return <MidenNameSuccess {...props} />;
    default:
      break;
  }

  const marketDeposit = marketDepositOf(props.transaction);
  if (marketDeposit) {
    return <MarketDepositSuccess {...props} marketDeposit={marketDeposit} />;
  }

  const nearIntents = nearIntentsSendTracking(props.transaction);
  if (nearIntents) {
    return <NearIntentsSendSuccess {...props} tracking={nearIntents} />;
  }

  // The send only starts a private bridge, so its receipt is the page that follows it.
  if (props.transaction && isPrivateBridgeRow(props.transaction)) {
    return <PrivateBridgeStatusPage txId={props.transaction.id} onClose={props.onDoneClick} />;
  }

  if (isBridgedSendExtraInputs(extraInputs)) {
    return <BridgeSuccess {...props} bridgedInputs={extraInputs} />;
  }

  return <SendSuccess {...props} />;
};
