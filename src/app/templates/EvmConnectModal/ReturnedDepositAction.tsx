import React, { useCallback, useEffect, useMemo } from 'react';

import clsx from 'clsx';
import { useTranslation } from 'react-i18next';
import { formatUnits } from 'viem';

import { Button, ButtonVariant } from 'components/Button';
import { Notice } from 'components/ui/Notice';
import { type FailedEpochDeposit, failedDepositTokenOf, returnedUnitsOf } from 'lib/epoch/returned-deposit';
import { recordFundsAtSource } from 'lib/epoch/returned-deposit-watch';
import { relaySourceOf } from 'lib/evm-relay/source';
import { useRelayAccount } from 'lib/evm-relay/use-relay-account';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { hapticMedium } from 'lib/mobile/haptics';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';
import { depositNetworkName, retryDepositPath } from 'screens/deposit-flow/pending-deposit-route';

import { encodeRelayDepositForm } from './relay-deposit-record';
import { depositSourceNetworks, relayTokenChoices } from './relay-token-choices';

export interface ReturnedDepositActionProps {
  txId: string;
  deposit: FailedEpochDeposit;
  className?: string;
}

/**
 * "Retry bridge" on the Activity row of a failed Fast deposit whose funds are at the deposit address of the current
 * account. It shows only after a read of the balance finds them there, and it goes away when they leave. The button
 * opens the deposit form on that amount, so the user sees the new quote and its fees before anything moves.
 */
export const ReturnedDepositAction: React.FC<ReturnedDepositActionProps> = ({ txId, deposit, className }) => {
  const { t } = useTranslation();
  const snapshot = useBridgeConfigSnapshot();
  const currentAccount = useWalletStore(state => state.currentAccount);
  const source = useMemo(
    () => relaySourceOf(currentAccount),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the snapshot is what `relaySourceOf` reads
    [snapshot, currentAccount]
  );
  const token = failedDepositTokenOf(snapshot, deposit);
  const own = source !== null && source.address === deposit.sourceAddress.toLowerCase();
  const { account } = useRelayAccount({
    chainId: deposit.sourceChainId,
    address: own && token !== null ? source.address : null,
    tokens: token === null ? [] : [token.address],
    scope: `retry:${txId}`
  });
  const balance = account?.balances.find(entry => entry.token.toLowerCase() === token?.address)?.balance;
  const units = token === null || balance === undefined ? null : returnedUnitsOf(balance, deposit, token.decimals);
  const found = units !== null;
  // The token as the deposit form names it. Undefined: the form has no Fast route for it now.
  const formToken = relayTokenChoices(snapshot, depositSourceNetworks(snapshot, [deposit.sourceChainId])).find(
    choice => choice.address === token?.address && choice.routes.includes('epoch')
  )?.token;

  // The background check can be late or can have stopped, so the page records what it reads too.
  useEffect(() => {
    if (!found) return;
    recordFundsAtSource(txId).catch((error: unknown) => {
      console.warn('[ReturnedDepositAction] the returned deposit could not be recorded', error);
    });
  }, [found, txId]);

  const handleRetry = useCallback(() => {
    if (token === null || units === null || formToken === undefined) return;
    hapticMedium();
    const form = encodeRelayDepositForm({
      token: formToken,
      chainId: deposit.sourceChainId,
      route: 'epoch',
      amount: formatUnits(units, token.decimals)
    });
    navigate(retryDepositPath(form));
  }, [deposit.sourceChainId, formToken, token, units]);

  if (token === null || units === null || formToken === undefined) return null;

  const { decimals, symbol } = token;
  const amount = `${formatAmountDisplay(units, { decimals, symbol, formatting: 'exact' })} ${symbol}`;
  return (
    <div className={clsx('flex flex-col gap-3', className)} data-testid="epoch-deposit-returned">
      <Notice title={t('epochDepositLockedTitle')}>
        {t('epochDepositReturnedBody', { amount, network: depositNetworkName(deposit.sourceChainId) })}
      </Notice>
      <Button
        accent="receive"
        title={t('epochDepositRetry')}
        variant={ButtonVariant.Primary}
        onClick={handleRetry}
        data-testid="epoch-deposit-returned-retry"
        className="w-full max-w-none"
      />
    </div>
  );
};
