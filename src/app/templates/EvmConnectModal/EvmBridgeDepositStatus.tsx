import React, { useRef } from 'react';

import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { ReactComponent as InfoIcon } from 'app/icons/information.svg';
import { IconName } from 'app/icons/v2';
import { CircleDepositDetails, circleDepositHero, type DepositSide } from 'app/templates/history/CircleDepositDetails';
import { creditedAmount, formatMoneyAmount, TRANSACTION_COLORS } from 'app/templates/history/transactionUtils';
import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { EmptyState } from 'components/ui/EmptyState';
import { Hero } from 'components/ui/Hero';
import { PairAmounts } from 'components/ui/PairAmounts';
import { Spinner } from 'components/ui/Spinner';
import { StatusBadge } from 'components/ui/StatusBadge';
import { epochLockedDepositState } from 'lib/epoch/bridge-in-lock';
import { IBridgedReceiveExtraInputs, ITransaction } from 'lib/miden/db/types';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { AssetMetadata } from 'lib/miden/metadata/types';
import { openExternalUrl } from 'lib/mobile/external-browser';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { bridgeInSourceLabel, midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { isUserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { isUsdcxExecutorSource } from 'lib/usdcx/constant';
import { DEFAULT_CHAIN_ID, evmExplorerUrl, getChain } from 'lib/walletconnect/config';
import { navigate } from 'lib/woozie';
import { TransactionHeroIcon } from 'screens/generating-transaction/components';
import { ReceiptRows, TransactionSuccessLayout } from 'screens/generating-transaction/success/TransactionSuccessLayout';
import { TransactionSummaryBadge } from 'screens/generating-transaction/TransactionSummaryBadge';
import { useTransactionRow } from 'screens/generating-transaction/useTransactionRow';

import { DepositClaimFailure } from './DepositClaimFailure';
import { UsdcxDepositSteps } from './UsdcxDepositSteps';
import { UsdcxExecuteAction } from './UsdcxExecuteAction';
import { useDepositClaimFailure } from './useDepositClaimFailure';

interface EvmBridgeDepositStatusProps {
  txId: string;
  /** The new row returned by this mounted deposit flow, absent when viewing history. */
  newSubmissionTxId?: string;
  onDone: () => void;
  /** The mounted flow is still creating/signing/confirming the source deposit; absent in history views. */
  submissionPending?: boolean;
  /**
   * The deposit has taken one wallet confirmation and is about to ask for the next. The Slow (AggLayer)
   * and USDCx routes can say this: the screen raises their approve and their bridge, deposit or burn
   * prompts itself, so it knows when an approval was signed. Only the Fast (Epoch) route cannot: it
   * hands the whole sequence to the Epoch SDK, which reports nothing back on the deposit path, so there
   * it stays false and the processing copy, which warns that the wallet may ask more than once, covers
   * the gap.
   */
  awaitingNextConfirmation?: boolean;
}

/** The symbol of the token that the deposit mints on Miden, as the badge names it once it is received. */
const mintedSymbol = (
  bridgeConfig: BridgeConfigSnapshot,
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  assetsMetadata: Record<string, AssetMetadata>,
  nativeFaucetId: string | null
): string => {
  const metadata = resolveDisplayMetadata(row.faucetId, assetsMetadata, nativeFaucetId);
  return midenTokenLabel(
    bridgeConfig,
    row.faucetId,
    hasKnownScale(metadata) ? metadata.symbol : (inputs.outputSymbol ?? metadata.symbol)
  );
};

/**
 * What arrives on Miden: the stored "you receive" amount in flight, and what was credited once the
 * note is received, so the quote never shows beside Received. An unscalable faucet withholds the
 * number; its record is the placeholder's, so the row's own output symbol names the asset.
 */
const outputSide = (
  bridgeConfig: BridgeConfigSnapshot,
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  assetsMetadata: Record<string, AssetMetadata>,
  nativeFaucetId: string | null
): DepositSide | undefined => {
  if (inputs.phase === 'received') {
    const metadata = resolveDisplayMetadata(row.faucetId, assetsMetadata, nativeFaucetId);
    return {
      amount: creditedAmount(row.amount, metadata),
      symbol: mintedSymbol(bridgeConfig, row, inputs, assetsMetadata, nativeFaucetId)
    };
  }
  if (!inputs.outputAmount) return undefined;
  return {
    amount: formatMoneyAmount(inputs.outputAmount, 'typed'),
    symbol: midenTokenLabel(bridgeConfig, row.faucetId, inputs.outputSymbol ?? '')
  };
};

/** The badge's output side. A deposit with no recorded amount names the network it goes to. */
const outputLabel = (side: DepositSide | undefined): string =>
  side === undefined ? 'Miden' : [side.amount, side.symbol].filter(Boolean).join(' ');

/** The status word of a submitted Fast or Slow deposit. */
const submittedStatusKey = (phase: IBridgedReceiveExtraInputs['phase']): string =>
  phase === 'received' ? 'received' : phase === 'ready' ? 'confirmed' : 'delivering';

/**
 * The status and the note of a submitted USDCx deposit, in the words of its Activity page. It stays Pending until the
 * minted note is received. One whose claim failed has no note: `DepositClaimFailure` explains it. An executor-route
 * deposit in flight has none either: `UsdcxExecuteAction` explains it step by step.
 */
const circleStateOf = (
  phase: IBridgedReceiveExtraInputs['phase'],
  claimFailed: boolean,
  executor: boolean
): { status: 'completed' | 'pending' | 'depositClaimFailed'; noteKey?: string } => {
  if (claimFailed) return { status: 'depositClaimFailed' };
  if (phase === 'received') return { status: 'completed', noteKey: 'usdcxReceived' };
  if (phase === 'ready') return { status: 'pending', noteKey: 'usdcxAttested' };
  return { status: 'pending', noteKey: executor ? undefined : 'usdcxAwaitingAttestation' };
};

/** Bridge-specific post-review progress/failure/success screen. */
export const EvmBridgeDepositStatus: React.FC<EvmBridgeDepositStatusProps> = ({
  txId,
  newSubmissionTxId,
  onDone,
  submissionPending = false,
  awaitingNextConfirmation = false
}) => {
  const { t } = useTranslation();
  const { row, loaded, readFailed } = useTransactionRow(txId);
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const nativeFaucetId = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });

  const inputs: IBridgedReceiveExtraInputs | undefined = row?.extraInputs;
  // The deposit's note is on Miden and its claim failed: the deposit reads submitted, with the claim's error. A row
  // the reconciler timed out after attestation can hold one too, so it is not a failed deposit then.
  const claimFailure = useDepositClaimFailure(row?.id === txId ? row : undefined);
  const firstLoadedRow = useRef<{ txId: string; failed?: boolean }>({ txId });
  if (firstLoadedRow.current.txId !== txId) firstLoadedRow.current = { txId };
  const matchingRow = loaded && row?.id === txId && inputs !== undefined;
  if (matchingRow && firstLoadedRow.current.failed === undefined) {
    firstLoadedRow.current.failed = inputs.phase === 'failed';
  }
  const failureIsFresh = newSubmissionTxId === txId || firstLoadedRow.current.failed === false;
  const walletReplyUnconfirmed = inputs?.phase === 'failed' && inputs.errorId === 'bridgeWalletReplyUnconfirmed';
  const depositLocked =
    walletReplyUnconfirmed &&
    epochLockedDepositState(inputs.epochLockedDeposit, inputs.phase, row?.restoredFromBackup === true) === 'locked';
  const failureId = walletReplyUnconfirmed
    ? 'bridgeWalletReplyUnconfirmed'
    : !inputs?.error
      ? 'transactionErrorDescription'
      : isUserErrorId(inputs.errorId)
        ? inputs.errorId
        : 'raw_bridge_deposit_failed';
  useUserVisibleError(
    matchingRow && !readFailed && inputs.phase === 'failed' && claimFailure === null && failureIsFresh && !depositLocked
      ? failureId
      : null,
    'status_screen'
  );

  if (readFailed) return <EmptyState icon={IconName.Warning} title={t('historyDetailsLoadError')} role="status" />;

  // A timed-out deposit waits for its claim read, so it never shows as failed before the read lands.
  const claimPending = inputs?.phase === 'failed' && claimFailure === undefined;
  if (!loaded || !row || row.id !== txId || inputs === undefined || claimPending)
    return (
      <div className="flex h-8 justify-center pt-5">
        <Spinner />
      </div>
    );

  // A Fast deposit is what the wallet signed for, so it rounds up; a Slow amount is what was typed.
  const sourceAmount = formatMoneyAmount(
    inputs.sourceAmount,
    inputs.provider === 'epoch' ? 'pays' : 'typed',
    inputs.sourceSymbol
  );
  const sourceSymbol = bridgeInSourceLabel(bridgeConfig, {
    provider: inputs.provider,
    symbol: inputs.sourceSymbol,
    sourceToken: inputs.agglayerDelivery?.originToken
  });
  const sourceLabel = `${sourceAmount} ${sourceSymbol}`;
  const claimFailed = claimFailure !== null && claimFailure !== undefined;
  const failed = inputs.phase === 'failed' && !claimFailed;
  const submitted =
    claimFailed || inputs.phase === 'delivering' || inputs.phase === 'ready' || inputs.phase === 'received';
  const dismissalBlocked = inputs.provider === 'usdcx' && submissionPending && !failed;
  // A failure has its own message, and a submitted deposit has left this screen, so the wait only
  // speaks while the deposit is still in flight.
  const waiting = awaitingNextConfirmation && !failed && !submitted;
  const sourceChain = getChain(inputs.sourceChainId ?? DEFAULT_CHAIN_ID);

  if (submitted) {
    const sourceTxUrl = inputs.evmTxHash ? evmExplorerUrl(sourceChain, 'tx', inputs.evmTxHash) : undefined;
    const viewExplorer =
      sourceTxUrl && sourceChain ? () => openExternalUrl({ url: sourceTxUrl, title: sourceChain.name }) : undefined;
    const received = outputSide(bridgeConfig, row, inputs, assetsMetadata, nativeFaucetId);

    if (inputs.provider === 'usdcx') {
      const executor =
        inputs.cctp !== undefined ||
        inputs.usdcxSource?.route === 'cctp-executor' ||
        isUsdcxExecutorSource(inputs.sourceChainId);
      const { status, noteKey } = circleStateOf(inputs.phase, claimFailed, executor);
      const hero = circleDepositHero(t, {
        status,
        faucetId: row.faucetId,
        sent: { amount: inputs.sourceAmount, symbol: inputs.sourceSymbol, label: sourceSymbol },
        received,
        network: sourceChain?.name
      });
      return (
        <TransactionSuccessLayout
          accent="receive"
          headerTitle={t('success')}
          title={hero.eyebrow}
          summary={{ ...hero, amount: <PairAmounts from={hero.amount} /> }}
          primaryAction={{ label: t('done'), onClick: onDone }}
          // The row's own page: Activity follows the deposit while Circle attests and mints it.
          secondaryAction={{
            label: t('viewInActivities'),
            onClick: () => navigate(`/history-details/${row.id}`),
            variant: ButtonVariant.Secondary
          }}
          onClose={onDone}
        >
          <div className="w-full" data-testid="deposit-success-facts">
            <CircleDepositDetails
              status={<StatusBadge status={status} size="md" live />}
              timestamp={row.completedAt ?? row.initiatedAt}
              network={sourceChain?.name}
              from={inputs.sourceAddress}
              fromHref={evmExplorerUrl(sourceChain, 'address', inputs.sourceAddress)}
              txHash={inputs.evmTxHash}
              txHref={sourceTxUrl}
            />
          </div>
          {noteKey && (
            <p
              className="mt-2 flex w-full items-start gap-1.5 text-left text-caption text-muted"
              data-testid="deposit-success-note"
            >
              <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
              <span>{t(noteKey)}</span>
            </p>
          )}
          {/* What the deposit needs from the user stands over its steps. */}
          {claimFailed && (
            <DepositClaimFailure
              deposit={row}
              failure={claimFailure}
              symbol={mintedSymbol(bridgeConfig, row, inputs, assetsMetadata, nativeFaucetId)}
              className="mt-4"
            />
          )}
          {executor && (
            <UsdcxExecuteAction
              txId={row.id}
              sourceChainId={inputs.sourceChainId}
              sourceConfig={inputs.usdcxSource}
              phase={inputs.phase}
              cctp={inputs.cctp}
              className="mt-4"
            />
          )}
          <div className="my-5 h-1 w-full shrink-0 rounded-full bg-fill" />
          <UsdcxDepositSteps
            sourceChainId={inputs.sourceChainId}
            sourceConfig={inputs.usdcxSource}
            phase={inputs.phase}
            cctp={inputs.cctp}
            claimFailed={claimFailed}
          />
        </TransactionSuccessLayout>
      );
    }

    return (
      <TransactionSuccessLayout
        accent="receive"
        headerTitle={t('success')}
        title={t('bridgeDepositSubmitted')}
        footerDescription={t('bridgeDepositDeliveryDescription')}
        primaryAction={{ label: t('done'), onClick: onDone }}
        secondaryAction={
          viewExplorer
            ? { label: t('viewOnBlockExplorer'), onClick: viewExplorer, variant: ButtonVariant.Secondary }
            : undefined
        }
        onClose={onDone}
      >
        {/* A bridge-in row wears the bridge slate in Activity and on its detail page, so its
            arrow does too — the badge's default is the Send blue, which is another flow's colour
            on a screen about money arriving. */}
        <TransactionSummaryBadge
          lhs={sourceLabel}
          rhs={outputLabel(received)}
          fillForArrow={TRANSACTION_COLORS.bridge}
          className="mt-4"
        />
        <ReceiptRows
          className="mt-4"
          rows={[
            {
              label: t('route'),
              value: `${t(inputs.provider === 'epoch' ? 'fast' : 'slow')} · ${sourceChain?.name ?? ''} → Miden`
            },
            { label: t('status'), value: t(submittedStatusKey(inputs.phase)) }
          ]}
        />
      </TransactionSuccessLayout>
    );
  }

  // The receipt's frame, which this view turns into in place: the header, the scroller and the pinned
  // CTA stay put across the swap, and the CTA spans the margin on a wide screen (#1469).
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-app-bg text-ink">
      <FlowLayout
        title={t('transactionProcessingHeader')}
        onClose={dismissalBlocked ? undefined : onDone}
        footer={
          !dismissalBlocked && (
            <Button
              type="button"
              accent="receive"
              variant={ButtonVariant.Primary}
              onClick={onDone}
              className="w-full max-w-none"
            >
              {failed ? t('done') : t('hide')}
            </Button>
          )
        }
      >
        <section className="flex w-full flex-col items-center pt-5">
          <Hero
            visual={
              <TransactionHeroIcon
                accent="receive"
                state={walletReplyUnconfirmed && !depositLocked ? 'unconfirmed' : failed ? 'failed' : 'processing'}
              />
            }
            name={
              depositLocked
                ? t('epochDepositLocked')
                : walletReplyUnconfirmed
                  ? t('notConfirmed')
                  : failed
                    ? t('bridgeDepositFailed')
                    : waiting
                      ? t('bridgeDepositAwaitingNextConfirmation')
                      : t('bridgeDepositProcessing')
            }
          />
          <TransactionSummaryBadge
            lhs={sourceLabel}
            rhs="Miden"
            fillForArrow={TRANSACTION_COLORS.bridge}
            className="mt-4"
          />
          {/* The wait is announced: it appears while the user is looking at their wallet, not at
              this screen, and it is the cue that the flow is not finished. A raw wallet or RPC error
              can carry an unbreakable token (calldata, a URL), and only `wrap-anywhere` keeps it from
              widening this centred line past the margin. */}
          <p
            className="mt-4 w-full text-center text-sm font-medium text-ink wrap-anywhere select-text"
            role={failed ? undefined : 'status'}
            data-testid="bridge-deposit-processing-description"
          >
            {depositLocked
              ? t('epochDepositLockedTitle')
              : walletReplyUnconfirmed
                ? t('bridgeWalletReplyUnconfirmed')
                : failed
                  ? inputs.error || t('transactionErrorDescription')
                  : waiting
                    ? t('bridgeDepositAwaitingNextConfirmationDescription')
                    : t('bridgeDepositProcessingDescription')}
          </p>
        </section>
      </FlowLayout>
    </div>
  );
};
