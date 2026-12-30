import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { ReactComponent as ReceiveIcon } from 'app/icons/v2/receive-new.svg';
import { ReactComponent as SendIcon } from 'app/icons/v2/send-new.svg';
import AddressChip from 'app/templates/AddressChip';
import HashChip from 'app/templates/HashChip';
import { DetailSection } from 'app/templates/history/DetailSection';
import { TransactionRows } from 'app/templates/history/TransactionRows';
import { ExternalLinkValue, StatusPill } from 'app/templates/history/TransactionStatus';
import { claimAccentColor, formatDate, TRANSACTION_COLORS } from 'app/templates/history/transactionUtils';
import { ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { TokenLogo } from 'components/TokenLogo';
import { TokenUsdValue } from 'components/TokenUsdValue';
import { DetailRow } from 'components/ui/DetailCard';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { getExplorerAccountUrl, getExplorerTxUrl } from 'lib/miden-chain/constants';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { EXPLORER_TITLE } from '../constants';
import { buildReceiptRows } from './receipt';
import {
  ReceiptRows,
  SuccessSummaryPill,
  TransactionSuccessLayout,
  TransactionSuccessProps,
  useReceiptAmount
} from './TransactionSuccessLayout';

/**
 * "Payment Sent!" send receipt — and the fallback for every other transaction
 * type that doesn't have a bespoke success view (plain in-network send,
 * consume/claim, execute, guardian ops, …). Shows a summary pill
 * ("amount → recipient") plus the recipient, total paid and transaction-id rows
 * where that data is available. Consume/claim rows relabel the receipt: the
 * address is the note sender ("From"), the amount is "Total Accepted", and the
 * accepted note ids get their own "Transfer IDs" row.
 */
export const SendSuccess: FC<TransactionSuccessProps> = ({ transaction, txHash, onDoneClick, onViewExplorer }) => {
  const { t } = useTranslation();
  const { amountText, feeText, tokenMetadata, tokenSymbol } = useReceiptAmount(transaction);
  const nativeFaucetId = useMidenFaucetId();
  const isConsume = transaction?.type === 'consume';
  const destinationAddress = transaction?.secondaryAccountId;
  const recipient = destinationAddress ? truncateAddress(destinationAddress, false, 8, 8) : undefined;
  const noteIds = useMemo(() => {
    if (!isConsume) return undefined;
    if (transaction?.noteIds?.length) return transaction.noteIds;
    return transaction?.noteId ? [transaction.noteId] : undefined;
  }, [isConsume, transaction?.noteId, transaction?.noteIds]);

  const spansMultipleAssets = (transaction?.assetTotals?.length ?? 0) > 1;
  const activityLayout =
    (transaction?.type === 'send' || isConsume) && amountText !== undefined && !spansMultipleAssets;
  const rows = useMemo(
    () =>
      activityLayout
        ? []
        : buildReceiptRows(t, {
            destinationAddress,
            destinationLabel: isConsume ? t('from') : undefined,
            amountText,
            amountLabel: isConsume ? t('totalConsumed', { defaultValue: 'Total accepted' }) : undefined,
            noteIds,
            feeText,
            txHash,
            onViewExplorer,
            amountFaucetId: spansMultipleAssets ? undefined : transaction?.faucetId,
            feeFaucetId: transaction?.feeFaucetId ?? nativeFaucetId ?? undefined
          }),
    [
      activityLayout,
      amountText,
      destinationAddress,
      feeText,
      isConsume,
      nativeFaucetId,
      noteIds,
      onViewExplorer,
      spansMultipleAssets,
      t,
      transaction,
      txHash
    ]
  );

  // A plain send or receive takes the Activity detail's layout: the token with its direction mark, "You sent" /
  // "You received", the amount and its USD line, then Status, Date, Transaction ID and the other party side by
  // side. Every other type that falls through here keeps the check, the pill and the stacked receipt.
  const isAccountDestination = Boolean(destinationAddress && !/^bridge$/i.test(destinationAddress));
  const accountExplorerUrl =
    destinationAddress && isAccountDestination ? getExplorerAccountUrl(destinationAddress) : undefined;
  const directionMark = (
    <span
      className="grid size-full place-items-center rounded-full"
      style={{
        backgroundColor: isConsume ? claimAccentColor(transaction, nativeFaucetId) : TRANSACTION_COLORS.send
      }}
    >
      {isConsume ? (
        <ReceiveIcon className="size-3.5 [&_path]:fill-pure-white" />
      ) : (
        <SendIcon className="size-3 [&_path]:fill-pure-white" />
      )}
    </span>
  );
  const usdCaption =
    !spansMultipleAssets && transaction?.amount !== undefined && hasKnownScale(tokenMetadata) ? (
      <TokenUsdValue
        amount={transaction.amount}
        decimals={tokenMetadata.decimals}
        faucetId={transaction.faucetId}
        symbol={tokenSymbol}
        className="text-body-sm font-bold text-muted"
      />
    ) : undefined;
  const timestamp = transaction?.completedAt ?? transaction?.initiatedAt;

  const openAccount = accountExplorerUrl
    ? () => openExternalUrl({ url: accountExplorerUrl, title: EXPLORER_TITLE })
    : undefined;
  const transactionId = txHash ? (
    <ExternalLinkValue
      displayValue={<HashChip hash={txHash} trimHash className="ml-2" />}
      href={onViewExplorer ? undefined : getExplorerTxUrl(txHash)}
      onClick={onViewExplorer}
      ariaLabel={t('viewOnMidenscan')}
    />
  ) : undefined;

  if (activityLayout) {
    return (
      <TransactionSuccessLayout
        headerTitle=""
        accent={accentForTransactionType(transaction?.type)}
        title={isConsume ? t('youReceived') : t('youSent')}
        summary={{
          visual: <TokenLogo faucetId={transaction?.faucetId} size="2xl" className="size-18!" badge={directionMark} />,
          eyebrow: isConsume ? t('youReceived') : t('youSent'),
          amount: amountText,
          caption: usdCaption
        }}
        primaryAction={{ label: t('done'), onClick: onDoneClick, variant: ButtonVariant.Primary }}
        secondaryAction={{
          label: t('viewInActivities'),
          onClick: () => navigate('/history'),
          variant: ButtonVariant.Secondary
        }}
        onClose={onDoneClick}
      >
        <div className="w-full">
          {isConsume ? (
            <TransactionRows
              status={<StatusPill status={transaction?.status} />}
              timestamp={timestamp}
              from={
                destinationAddress &&
                (isAccountDestination ? (
                  <ExternalLinkValue
                    displayValue={<AddressChip address={destinationAddress} className="ml-2" />}
                    href={undefined}
                    onClick={openAccount}
                    ariaLabel={t('viewOnMidenscan')}
                  />
                ) : (
                  <span className="font-extrabold">{destinationAddress}</span>
                ))
              }
              fee={feeText}
              feeFaucetId={transaction?.feeFaucetId ?? nativeFaucetId ?? undefined}
              transactionId={transactionId}
            />
          ) : (
            <DetailSection title={t('transferDetails')}>
              <DetailRow label={t('status')}>
                <StatusPill status={transaction?.status} />
              </DetailRow>
              {timestamp !== undefined && <DetailRow label={t('date')}>{formatDate(timestamp)}</DetailRow>}
              {transactionId && <DetailRow label={t('txIdLabel')}>{transactionId}</DetailRow>}
              {destinationAddress && (
                <DetailRow label={t('to')}>
                  {isAccountDestination ? (
                    <ExternalLinkValue
                      displayValue={
                        <span className="font-extrabold">{truncateAddress(destinationAddress, false)}</span>
                      }
                      href={undefined}
                      onClick={openAccount}
                      ariaLabel={t('viewOnMidenscan')}
                    />
                  ) : (
                    <span className="font-extrabold">{destinationAddress}</span>
                  )}
                </DetailRow>
              )}
              {feeText && (
                <DetailRow
                  label={t('networkFee')}
                  token={{ faucetId: transaction?.feeFaucetId ?? nativeFaucetId ?? undefined }}
                >
                  {feeText}
                </DetailRow>
              )}
            </DetailSection>
          )}
        </div>
      </TransactionSuccessLayout>
    );
  }

  // "Payment Sent!" reads wrong for claim/guardian ops that fall through here.
  const title =
    transaction?.type === 'send'
      ? t('paymentSent', { defaultValue: 'Payment sent!' })
      : t('transactionComplete', { defaultValue: 'Transaction complete!' });

  return (
    <TransactionSuccessLayout
      headerTitle=""
      accent={accentForTransactionType(transaction?.type)}
      title={title}
      primaryAction={{ label: t('done'), onClick: onDoneClick, variant: ButtonVariant.Primary }}
      secondaryAction={{
        label: t('viewInActivities'),
        onClick: () => navigate('/history'),
        variant: ButtonVariant.Secondary
      }}
      onClose={onDoneClick}
    >
      <SuccessSummaryPill
        lhs={amountText}
        rhs={isConsume ? t('accepted', { defaultValue: 'Accepted' }) : recipient}
        // A claim carries the accent its own icon carries in Activity and on its detail page,
        // not the Send blue: the received green, the bridge slate for a bridge-in claim, or the
        // faucet's dusty rose when the note was minted by the faucet.
        fillForArrow={isConsume ? claimAccentColor(transaction, nativeFaucetId) : undefined}
      />
      <ReceiptRows rows={rows} className="mt-6" />
    </TransactionSuccessLayout>
  );
};
