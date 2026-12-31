import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import HashChip from 'app/templates/HashChip';
import { EarnDetails, earnDepositEyebrowKey, EarnTokenLogo } from 'app/templates/history/EarnDetails';
import { ExternalLinkValue } from 'app/templates/history/TransactionStatus';
import { ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { TokenValue } from 'components/TokenValue';
import { StatusBadge } from 'components/ui/StatusBadge';
import { TokenAmount } from 'components/ui/TokenAmount';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { getExplorerTxUrl } from 'lib/miden-chain/constants';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { navigate } from 'lib/woozie';

import { earnMarketLabel, useEarnCollateralFallback } from '../TransactionSummaryBadge';
import { TransactionSuccessLayout, TransactionSuccessProps, useReceiptFeeText } from './TransactionSuccessLayout';

/** What the row says of the lending leg; one with no report yet is still pending. */
const earnDepositStatusOf = (value: unknown): 'pending' | 'confirmed' | 'failed' =>
  value === 'confirmed' || value === 'failed' ? value : 'pending';

/**
 * Receipt of a completed `earn-deposit`, routed from the `TransactionSuccess` dispatcher on the tx type, in the layout
 * of its Activity page: the token with the Earn leaf, the amount, the market, then the same rows. Everything comes off
 * the tracking row (`IEarnDepositExtraInputs`). The Miden transaction completes before the market takes the deposit,
 * so the status and the line over the amount follow that leg. No APY or earnings projections: the row has none.
 *
 * "View Details" goes to the positions list (`/earn/positions`): the freshly opened position's id isn't known until
 * the positions service indexes it, so there is no per-position route to target from here.
 */
export const EarnSuccess: FC<TransactionSuccessProps> = ({ transaction, txHash, onDoneClick, onViewExplorer }) => {
  const { t } = useTranslation();

  // Mirrors the in-progress badge: the CLI/testnet faucet may be absent from
  // `assetsMetadata`, so fall back to the collateral the config names, and only
  // for a row of that very faucet, rather than the native-asset defaults
  // `useReceiptAmount` would pick.
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const stored = transaction?.faucetId ? assetsMetadata?.[transaction.faucetId] : undefined;
  const collateral = useEarnCollateralFallback(transaction?.faucetId);
  // A stored record only outranks the collateral's stated scale when it actually
  // resolved: the unknown-token placeholder is not evidence about this faucet.
  const tokenMetadata = hasKnownScale(stored) ? stored : undefined;
  const scale = tokenMetadata ?? collateral;
  const amountText = useMemo(
    () =>
      transaction?.amount !== undefined && scale ? (
        <TokenAmount amount={transaction.amount} decimals={scale.decimals} symbol={scale.symbol} formatting="exact" />
      ) : undefined,
    [transaction?.amount, scale]
  );

  const marketUid: unknown = transaction?.extraInputs?.marketUid;
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const market = typeof marketUid === 'string' ? earnMarketLabel(bridgeConfig, marketUid) : undefined;

  // A deposit pays a network fee like any other transaction, and the row records it.
  // Resolved on its own rather than through `useReceiptAmount`, whose amount is
  // native-denominated and wrong for a USDC deposit.
  const feeText = useReceiptFeeText(transaction);
  const nativeFaucetId = useMidenFaucetId();

  const epochStatus = earnDepositStatusOf(transaction?.extraInputs?.epochStatus);
  const failed = epochStatus === 'failed';
  const eyebrow = t(earnDepositEyebrowKey(transaction?.status, epochStatus));

  return (
    <TransactionSuccessLayout
      // The Miden transaction completed, but a deposit the market refused is no success.
      headerTitle={failed ? t('transaction') : ''}
      accent={accentForTransactionType(transaction?.type)}
      title={eyebrow}
      hero={failed ? <EarnTokenLogo faucetId={transaction?.faucetId} failed /> : undefined}
      summary={
        amountText
          ? {
              visual: <EarnTokenLogo faucetId={transaction?.faucetId} failed={failed} />,
              eyebrow,
              amount: amountText,
              caption: market && (
                <p className="max-w-full truncate text-body-sm font-bold text-muted">{t('earnInMarket', { market })}</p>
              )
            }
          : undefined
      }
      primaryAction={{ label: t('done'), onClick: onDoneClick, variant: ButtonVariant.Primary }}
      secondaryAction={{
        label: t('viewDetails', { defaultValue: 'View details' }),
        onClick: () => navigate('/earn/positions'),
        variant: ButtonVariant.Secondary
      }}
      onClose={onDoneClick}
    >
      <div className="w-full">
        <EarnDetails
          status={transaction && <StatusBadge size="md" live status={epochStatus} />}
          timestamp={transaction?.completedAt ?? transaction?.initiatedAt}
          market={market}
          marketUid={typeof marketUid === 'string' ? marketUid : undefined}
          fee={
            transaction &&
            feeText && (
              <TokenValue faucetId={transaction?.feeFaucetId ?? nativeFaucetId ?? undefined}>{feeText}</TokenValue>
            )
          }
          transactionId={
            txHash && (
              <ExternalLinkValue
                displayValue={<HashChip hash={txHash} trimHash className="ml-2" />}
                href={onViewExplorer ? undefined : getExplorerTxUrl(txHash)}
                onClick={onViewExplorer}
                ariaLabel={t('viewOnMidenscan')}
              />
            )
          }
        />
      </div>
    </TransactionSuccessLayout>
  );
};
