import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { formatUnits, parseUnits } from 'viem';

import { useAppEnv } from 'app/env';
import { useNetworkFeeEstimateDetails } from 'app/hooks/useNetworkFeeEstimate';
import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { NetworkLogo } from 'components/NetworkChip';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge, type SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import { TokenLogo } from 'components/TokenLogo';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { Hero } from 'components/ui/Hero';
import { Skeleton } from 'components/ui/Skeleton';
import { SwipeToConfirm } from 'components/ui/SwipeToConfirm';
import { TokenAmount } from 'components/ui/TokenAmount';
import { confirmSensitiveAction } from 'lib/biometric';
import { typedAmountExceedsBalance } from 'lib/i18n/numbers';
import { requestSWTransactionProcessing } from 'lib/miden/activity';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import {
  isSpendingLimitPriceUnavailable,
  type SpendingLimitAuthorization,
  spendingLimitAssessmentFromError
} from 'lib/miden/spending-limits/types';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isExtension, isMobile } from 'lib/platform';
import { PrivateBridgeError } from 'lib/private-bridge/errors';
import {
  initiatePrivateBridge,
  type PrivateBridgeCosts,
  readPrivateBridgeCosts,
  releaseTimeFor
} from 'lib/private-bridge/initiate';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { useWalletStore } from 'lib/store';
import { classifyError } from 'lib/telemetry';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { isUserErrorId } from 'lib/telemetry/user-visible-error';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';
import { useBurnMinimum } from 'lib/usdcx/use-burn-minimum';
import { usdcxBurnAmountIssue, UsdcxBurnError } from 'lib/usdcx/withdrawal';
import { HistoryAction, navigate } from 'lib/woozie';
import { useOptionalCommandDrafts } from 'screens/command/command-drafts';
import { truncateAddress } from 'utils/string';

import type { SendNetworkId } from '../bridge-networks';
import { clearSendDraft } from '../send-draft';
import {
  beginSendSubmitting,
  getSendSessionToken,
  reportSendStep,
  settleSendFlow,
  settleSendFlowForSession,
  transitionSendStep
} from '../send-telemetry';
import { UsdcxPayoutRows } from '../UsdcxPayoutRows';
import { CancelNote, PrivateBridgeReviewRows, RoundAmountNotice } from './PrivateBridgeReview';

/** From the release to the money on the other chain: the burn, then Circle. */
const PAYOUT_MS = 15 * 60_000;

export interface PrivateBridgeDestination {
  recipient: string;
  tokenId: string;
  networkId: SendNetworkId;
  networkName: string;
  chainId: number;
}

type CostsRead = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; costs: PrivateBridgeCosts };

/** The costs of `amount`, read again when the amount changes or when `attempt` goes up. */
function useCosts(amount: bigint | undefined, attempt: number): CostsRead {
  const [read, setRead] = useState<CostsRead>({ status: 'loading' });
  useEffect(() => {
    setRead({ status: 'loading' });
    if (amount === undefined) return undefined;
    let current = true;
    readPrivateBridgeCosts(amount)
      .then(costs => current && setRead({ status: 'ready', costs }))
      .catch(error => {
        console.warn('[private-bridge] the costs could not be read', error);
        if (current) setRead({ status: 'failed' });
      });
    return () => {
      current = false;
    };
  }, [amount, attempt]);
  // The costs of the previous amount must not show for one render.
  return read.status === 'ready' && read.costs.amount !== amount ? { status: 'loading' } : read;
}

const amountOf = (typed: string): bigint | undefined => {
  try {
    return parseUnits(typed, USDCX_DECIMALS);
  } catch {
    return undefined;
  }
};

interface Failure {
  key: string;
  values?: Record<string, string>;
}

function failureOf(error: unknown): Failure {
  if (error instanceof UsdcxBurnError) return { key: error.translationKey, values: error.values };
  if (error instanceof PrivateBridgeError && error.reason === 'cost_changed')
    return { key: 'privateBridgeCostChanged' };
  return { key: 'privateBridgeNotStarted' };
}

export interface PrivateBridgeSubmitProps {
  destination: PrivateBridgeDestination;
  /** The amount from the amount step, as the user typed it. */
  initialAmount: string;
  crowd: readonly PrivateBridgeCrowdPoint[];
  hours: number;
  now: number;
  onBack: () => void;
}

/** The review of a private bridge, and the action that queues it. */
export const PrivateBridgeSubmit: React.FC<PrivateBridgeSubmitProps> = ({
  destination,
  initialAmount,
  crowd,
  hours,
  now,
  onBack
}) => {
  const { t } = useTranslation();
  const { fullPage } = useAppEnv();
  const { publicKey } = useAccount();
  const { recipient, tokenId, networkId, networkName, chainId } = destination;
  const commandDrafts = useOptionalCommandDrafts();
  const assessSpendingLimit = useWalletStore(state => state.assessSpendingLimit);
  const readSpendingLimit = useWalletStore(state => state.readSpendingLimit);

  const [amount, setAmount] = useState(() => amountOf(initialAmount));
  const [attempt, setAttempt] = useState(0);
  const read = useCosts(amount, attempt);
  const costs = read.status === 'ready' ? read.costs : undefined;
  const networkFee = useNetworkFeeEstimateDetails();
  const minimum = useBurnMinimum(true);
  const { data: balances } = useAllBalances(publicKey, useAllTokensBaseMetadata());
  const balance = balances?.find(entry => entry.tokenId === tokenId)?.balance;

  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [challenge, setChallenge] = useState<Pick<SpendingLimitChallengeProps, 'assessment' | 'spends' | 'unpriced'>>();
  const submittingRef = useRef(false);
  const failedBefore = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    reportSendStep('review');
    return () => {
      mounted.current = false;
    };
  }, []);

  const issue = useMemo((): Failure | undefined => {
    const amountIssue = usdcxBurnAmountIssue(amount, minimum, chainId);
    if (amountIssue) return amountIssue;
    if (!costs || balance === undefined) return undefined;
    // On a network where the fee has a different token, the amount step already kept that fee back.
    const needed = costs.total + (networkFee?.faucetId === tokenId ? networkFee.amount : 0n);
    return typedAmountExceedsBalance(formatUnits(needed, USDCX_DECIMALS), balance, USDCX_DECIMALS)
      ? { key: 'privateBridgeNotEnough' }
      : undefined;
  }, [amount, balance, chainId, costs, minimum, networkFee?.amount, networkFee?.faucetId, tokenId]);

  const shown = failure ?? issue;
  useUserVisibleError(shown ? (isUserErrorId(shown.key) ? shown.key : 'raw_send_submit_failed') : null, 'review');
  const blocked = submitting || issue !== undefined || costs === undefined || balance === undefined;

  // The earliest and the latest random wait, with the time that the bridge itself takes after the release.
  const arrival = { from: releaseTimeFor(hours, now, 0), to: releaseTimeFor(hours, now, 1) + PAYOUT_MS };

  /** True when a sheet asks for the password. The send starts again with its answer. */
  const askForSpendingLimit = async (error: unknown, total: bigint): Promise<boolean> => {
    const spends = [{ faucetId: tokenId, amount: total }];
    const assessment = spendingLimitAssessmentFromError(error);
    if (assessment !== undefined) {
      setChallenge({ assessment, spends });
      return true;
    }
    if (!isSpendingLimitPriceUnavailable(error)) return false;
    const configuration = await readSpendingLimit(publicKey).catch(() => undefined);
    if (configuration === undefined || !mounted.current) return false;
    setChallenge({ unpriced: { accountId: publicKey, spends, revision: configuration.revision } });
    return true;
  };

  const send = async (authorization?: SpendingLimitAuthorization) => {
    if (submittingRef.current || blocked || !costs) return;
    submittingRef.current = true;
    setSubmitting(true);
    setFailure(undefined);
    let session = 0;
    try {
      if (authorization === undefined) {
        const spends = [{ faucetId: tokenId, amount: costs.total }];
        const assessment = await assessSpendingLimit(publicKey, spends);
        if (assessment?.breach !== undefined) {
          setChallenge({ assessment, spends });
          return;
        }
        if (!(await confirmSensitiveAction(t('confirmSendReason'), probeHardwareProtector))) return;
      }
      if (!mounted.current) return;
      beginSendSubmitting(failedBefore.current);
      session = getSendSessionToken();
      failedBefore.current = false;
      useWalletStore.getState().setLastCompletedTxHash(null);
      const txId = await initiatePrivateBridge({
        senderPublicKey: publicKey,
        amount: costs.amount,
        destinationAddress: recipient,
        destinationChainId: chainId,
        hours,
        reviewed: costs,
        spendingLimitAuthorization: authorization
      });
      settleSendFlowForSession(session, flow => flow.complete());
      clearSendDraft();
      commandDrafts?.clearDraft('send');
      // On mobile and desktop, the transaction page runs the queue.
      if (isExtension()) requestSWTransactionProcessing();
      if (!mounted.current) return;
      const page = fullPage ? '/generating-transaction-full' : '/generating-transaction';
      navigate(`${page}/${encodeURIComponent(txId)}`, HistoryAction.Replace);
    } catch (error) {
      if (await askForSpendingLimit(error, costs.total)) {
        if (session !== 0) transitionSendStep('back', 'review');
        return;
      }
      console.error(error);
      failedBefore.current = true;
      settleSendFlowForSession(session, flow => flow.fail(classifyError(error)));
      if (!mounted.current) return;
      setFailure(failureOf(error));
      // The price can have changed, so the page shows the costs of now before the next try.
      setAttempt(count => count + 1);
    } finally {
      submittingRef.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };

  // While the wallet queues the send, the page stays: to leave now would hide a send that still starts.
  const back = useCallback(() => {
    if (!submittingRef.current) onBack();
  }, [onBack]);
  useMobileBackHandler(() => {
    if (challenge !== undefined) return false;
    back();
    return true;
  }, [back, challenge]);
  const close = () => {
    if (submittingRef.current) return;
    settleSendFlow(flow => flow.cancel());
    clearSendDraft();
    commandDrafts?.clearDraft('send');
    navigate('/');
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-app-bg">
      <NetworkModeBanner />
      <FlowLayout
        title={t('reviewDetails')}
        headerAlign="center"
        onBack={back}
        onClose={close}
        focusTitleOnMount
        footer={
          <div className="flex flex-col gap-2">
            {read.status === 'failed' && (
              <div className="flex items-center justify-center gap-3">
                <p role="alert" className="text-body-sm text-negative-ink">
                  {t('privateBridgeCostsUnavailable')}
                </p>
                <Button
                  size="sm"
                  title={t('retry')}
                  variant={ButtonVariant.Secondary}
                  onClick={() => setAttempt(count => count + 1)}
                  data-testid="private-bridge-costs-retry"
                />
              </div>
            )}
            {shown ? (
              <p role="alert" data-testid="review-error" className="text-center text-body-sm text-negative-ink">
                {t(shown.key, shown.values)}
              </p>
            ) : (
              <CancelNote />
            )}
            {isMobile() ? (
              <SwipeToConfirm
                label={t('privateBridgeSwipe')}
                onConfirm={() => send()}
                disabled={blocked}
                loading={submitting}
                accent="send"
                data-testid="private-bridge-submit"
              />
            ) : (
              <Button
                title={t('privateBridgeSubmit')}
                variant={ButtonVariant.Primary}
                accent="send"
                onClick={() => send()}
                isLoading={submitting}
                disabled={blocked}
                className="w-full max-w-none"
                data-testid="private-bridge-submit"
              />
            )}
          </div>
        }
      >
        <Hero
          className="mt-3"
          visual={<TokenLogo faucetId={tokenId} size="2xl" />}
          value={<Usdcx amount={amount ?? 0n} />}
          data-testid="review-amount"
        />
        {amount !== undefined && !submitting && (
          <RoundAmountNotice
            amount={amount}
            networkName={networkName}
            onUse={next => {
              setFailure(undefined);
              setAmount(next);
            }}
            className="mt-4"
          />
        )}
        <DetailCard face="heading" className="mt-4">
          <DetailRow label={t('to')} data-testid="review-row-to">
            <span className="select-text">{truncateAddress(recipient, true, 6, 4, 4)}</span>
          </DetailRow>
          <DetailRow label={t('network')}>
            <span className="flex items-center gap-1.5">
              <NetworkLogo kind="ethereum" network={networkId} />
              {networkName}
            </span>
          </DetailRow>
          <PrivateBridgeReviewRows
            crowd={crowd}
            hours={hours}
            arrival={arrival}
            now={now}
            networkName={networkName}
            onChangeWait={back}
          >
            <DetailRow label={t('privateBridgeFee')} data-testid="private-bridge-review-fee">
              {costs ? <Usdcx amount={costs.total - costs.amount} /> : <Skeleton className="h-4 w-20" />}
            </DetailRow>
            {networkFee && (
              <DetailRow label={t('networkFeeMax')} token={{ faucetId: networkFee.faucetId ?? undefined }}>
                <TokenAmount
                  amount={networkFee.amount}
                  decimals={networkFee.decimals}
                  symbol={networkFee.symbol}
                  rounding="up"
                />
              </DetailRow>
            )}
            <UsdcxPayoutRows chainId={chainId} />
          </PrivateBridgeReviewRows>
        </DetailCard>
      </FlowLayout>
      {challenge !== undefined && (
        <SpendingLimitChallenge
          {...challenge}
          onResult={authorization => {
            setChallenge(undefined);
            if (authorization !== undefined) send(authorization);
          }}
        />
      )}
    </div>
  );
};

const Usdcx: React.FC<{ amount: bigint }> = ({ amount }) => (
  <TokenAmount amount={amount} decimals={USDCX_DECIMALS} symbol="USDCx" formatting="exact" trimTrailingZeros />
);
