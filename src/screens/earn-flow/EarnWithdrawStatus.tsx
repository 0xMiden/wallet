import React, { useRef } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { IconName } from 'app/icons/v2';
import { usePageMountedByReturn, usePageRevealedByLayer } from 'app/layouts/page-active';
import HashChip from 'app/templates/HashChip';
import {
  EarnDetails,
  EarnTokenLogo,
  earnWithdrawEyebrowKey,
  earnWithdrawRoute
} from 'app/templates/history/EarnDetails';
import { ExternalLinkValue } from 'app/templates/history/TransactionStatus';
import { earnWithdrawAmountFields, formatMoneyAmount } from 'app/templates/history/transactionUtils';
import { Button, ButtonVariant } from 'components/Button';
import { accentForTransactionType } from 'components/flow/accent';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { TokenValue } from 'components/TokenValue';
import { EmptyState } from 'components/ui/EmptyState';
import { Hero } from 'components/ui/Hero';
import { Spinner } from 'components/ui/Spinner';
import { StatusBadge } from 'components/ui/StatusBadge';
import { earnRowChain } from 'lib/epoch/market-uid';
import { IEarnWithdrawExtraInputs } from 'lib/miden/db/types';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { cn } from 'lib/ui/util';
import { evmExplorerUrl } from 'lib/walletconnect/config';
import { HistoryAction, navigate, useLocation } from 'lib/woozie';
import { TransactionHeroIcon } from 'screens/generating-transaction/components';
import { TransactionSuccessLayout } from 'screens/generating-transaction/success/TransactionSuccessLayout';
import { earnMarketLabel, TransactionSummaryBadge } from 'screens/generating-transaction/TransactionSummaryBadge';
import { useTransactionRow } from 'screens/generating-transaction/useTransactionRow';

import { EarnPageLayout } from './EarnPageLayout';

/**
 * An earn row's icon is the earn slate wherever it is drawn, so the arrow beside it is too; the
 * badge's default is the Send blue, another flow's colour.
 */
const EARN_ARROW_FILL = 'var(--tx-earn)';

interface EarnWithdrawStatusProps {
  txId: string;
}

/**
 * Smart Withdraw post-review status screen - mirrors `EvmBridgeDepositStatus`
 * (there is NO Miden-side transaction: the withdraw is a gasless EVM intent
 * sign, so the prove/submit step screen would be theatre). Observes the
 * tracking row: spinner while the intent is being signed/submitted, a failure
 * state on phase `failed`, and the success layout of its Activity page once the
 * Epoch intent is accepted (nonce recorded). It keeps following the row
 * (Redeeming → Delivering → Received) and says "You withdrew" only once the
 * money reached Miden.
 */
export const EarnWithdrawStatus: React.FC<EarnWithdrawStatusProps> = ({ txId }) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const { row, loaded, readFailed } = useTransactionRow(txId);
  const { trigger, state } = useLocation();
  const mountedByReturn = usePageMountedByReturn();
  const revealedByLayer = usePageRevealedByLayer();
  const newSubmission =
    trigger === HistoryAction.Push && state?.newSubmissionTxId === txId && !mountedByReturn && !revealedByLayer;
  // The spinner is not a nonfailed row: the first database result may already be a persisted failure.
  const firstLoadedFailed = useRef<boolean>();
  if (loaded && row && firstLoadedFailed.current === undefined) {
    firstLoadedFailed.current = row.extraInputs.phase === 'failed';
  }
  useUserVisibleError(
    loaded &&
      !readFailed &&
      row?.extraInputs.phase === 'failed' &&
      (firstLoadedFailed.current === false || newSubmission)
      ? 'raw_earn_withdraw_failed'
      : null,
    'status_screen'
  );
  // This screen does not refresh the positions: `useEarnPositions` watches the account's Earn rows while an Earn page
  // is mounted and reads again when this row is received or fails, and a page that mounts later reads at once.
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const nativeFaucetId = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const onDone = () => navigate('/');

  if (!readFailed && (!loaded || (!row && !command)))
    return (
      <div className="flex h-8 justify-center pt-5">
        <Spinner />
      </div>
    );

  if (readFailed || !row)
    return (
      <EmptyState
        icon={IconName.Earn}
        title={t('historyDetailsLoadError')}
        secondaryAction={{ label: t('viewInActivities'), onClick: () => navigate('/history') }}
      />
    );

  const inputs: IEarnWithdrawExtraInputs = row.extraInputs;
  const failed = inputs.phase === 'failed';
  const prepared = inputs.submissionState === 'prepared';
  const submitted =
    inputs.submissionState === 'accepted' ||
    (inputs.submissionState === undefined && Boolean(inputs.withdrawIntentNonce)) ||
    inputs.phase === 'delivering' ||
    inputs.phase === 'received';
  const amountLabel = `${formatMoneyAmount(inputs.sourceAmount, 'receives', inputs.sourceSymbol)} ${inputs.sourceSymbol}`;
  // Once received, the hero shows what was credited, as the Activity row does. Until the delivered
  // faucet's scale is known it keeps the withdrawn side: the row's output symbol is the bridged
  // source token, so it cannot name what arrived.
  const delivered = resolveDisplayMetadata(row.faucetId, assetsMetadata, nativeFaucetId);
  const credited =
    inputs.phase === 'received' && row.amount !== undefined && hasKnownScale(delivered)
      ? earnWithdrawAmountFields(inputs, row.amount, delivered)
      : undefined;
  const creditedLabel = credited
    ? [credited.amount, credited.token].filter(part => part !== undefined).join(' ')
    : undefined;

  if (submitted && !failed) {
    const received = inputs.phase === 'received';
    const eyebrow = t(earnWithdrawEyebrowKey(inputs.phase));
    const market = inputs.marketUid ? (earnMarketLabel(bridgeConfig, inputs.marketUid) ?? inputs.marketUid) : undefined;
    return (
      <TransactionSuccessLayout
        headerTitle={t('success')}
        title={eyebrow}
        summary={{
          visual: <EarnTokenLogo faucetId={row.faucetId} />,
          eyebrow,
          amount: creditedLabel ?? amountLabel,
          caption: market && (
            <p className="max-w-full truncate text-body-sm font-bold text-muted">{t('earnFromMarket', { market })}</p>
          )
        }}
        footerDescription={received ? undefined : t('withdrawalStartedDescription')}
        commandFooter
        accent={accentForTransactionType('earn-withdraw')}
        primaryAction={{ label: t('done'), onClick: onDone }}
        secondaryAction={{
          label: t('viewInActivities'),
          onClick: () => navigate('/history'),
          variant: ButtonVariant.Secondary
        }}
        onClose={onDone}
      >
        <div className="w-full">
          <EarnDetails
            status={<StatusBadge status={inputs.phase} size="md" live data-testid="earn-withdraw-status-badge" />}
            timestamp={row.completedAt ?? row.initiatedAt}
            market={market}
            marketUid={inputs.marketUid}
            withdrawn={creditedLabel && <TokenValue faucetId={row.faucetId}>{amountLabel}</TokenValue>}
            // The source chain is the market's own, read from the row's market uid, never a fixed network.
            route={earnWithdrawRoute(inputs.marketUid)}
            transactionId={
              inputs.evmTxHash && (
                <ExternalLinkValue
                  displayValue={<HashChip hash={inputs.evmTxHash} trimHash className="ml-2" />}
                  href={evmExplorerUrl(earnRowChain(inputs.marketUid), 'tx', inputs.evmTxHash)}
                />
              )
            }
          />
        </div>
      </TransactionSuccessLayout>
    );
  }

  return (
    // The shared pushed-page frame, like every other earn page: header, body, pinned action.
    <EarnPageLayout
      data-testid="earn-withdraw-status-page"
      title={t('transactionProcessingHeader')}
      onClose={onDone}
      footer={
        <Button
          type="button"
          variant={ButtonVariant.Primary}
          accent="earn"
          onClick={onDone}
          className="w-full max-w-none"
        >
          {failed ? t('done') : t('hide')}
        </Button>
      }
    >
      <section className="flex flex-1 flex-col items-center pt-5">
        <Hero
          visual={<TransactionHeroIcon state={failed ? 'failed' : 'processing'} accent="earn" />}
          name={failed ? t('withdrawalFailed') : t('withdrawalProcessing')}
        />
        <TransactionSummaryBadge lhs={amountLabel} rhs="Miden" fillForArrow={EARN_ARROW_FILL} className="mt-4" />
        {/* The `Hero`'s own secondary line; an error takes the negative ink, as on every other
            screen that reports one, and wraps a raw error's unbreakable token inside the margin. */}
        <p
          className={cn(
            'mt-4 w-full text-center text-body-sm wrap-anywhere select-text',
            failed ? 'text-negative-ink' : 'text-muted'
          )}
        >
          {failed
            ? (inputs.error ?? t('transactionErrorDescription'))
            : t(prepared ? 'withdrawalCheckingDescription' : 'withdrawalProcessingDescription')}
        </p>
      </section>
    </EarnPageLayout>
  );
};

export default EarnWithdrawStatus;
