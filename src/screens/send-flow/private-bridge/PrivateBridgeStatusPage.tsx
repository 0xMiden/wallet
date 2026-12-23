import React, { useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useNowSec } from 'app/hooks/useNowSec';
import { usePageActive } from 'app/layouts/page-active';
import { Notice } from 'components/ui/Notice';
import { TokenAmount } from 'components/ui/TokenAmount';
import { requestSWTransactionProcessing } from 'lib/miden/activity';
import { useAllAccounts, useMidenContext } from 'lib/miden/front';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { startBackgroundTransactionProcessing } from 'lib/miden/transaction';
import { isExtension } from 'lib/platform';
import { cancelAndTakeBack } from 'lib/private-bridge/cancel';
import {
  type PrivateBridgeView,
  useOpenPrivateBridges,
  usePrivateBridge
} from 'lib/private-bridge/use-private-bridges';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPrivateBridgeConfig } from 'lib/remote-config/values';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';
import { getChain } from 'lib/walletconnect/config';
import { navigate, Redirect } from 'lib/woozie';

import { privateBridgePath } from './path';
import { PrivateBridgeHomeRow, type PrivateBridgeRowState } from './PrivateBridgeHomeRow';
import {
  PrivateBridgeArrived,
  PrivateBridgeFailed,
  PrivateBridgeReturned,
  PrivateBridgeWaiting
} from './PrivateBridgeStatus';

/** While the document has the feature off, the wallet has no crowd numbers. Then it claims no crowd. */
const NO_CROWD: readonly PrivateBridgeCrowdPoint[] = [];

const networkNameOf = ({ destinationChainId }: PrivateBridgeView): string =>
  (destinationChainId === undefined ? undefined : getChain(destinationChainId)?.name) ?? '';

export interface PrivateBridgeStatusPageProps {
  txId: string;
  /** The default opens Home. */
  onClose?: () => void;
}

/** `/private-bridge/:txId`, and the receipt of a private bridge that was just sent. */
export const PrivateBridgeStatusPage: React.FC<PrivateBridgeStatusPageProps> = ({
  txId,
  onClose = () => navigate('/')
}) => {
  const { t } = useTranslation();
  const { signTransaction } = useMidenContext();
  const accounts = useAllAccounts();
  const crowd = selectPrivateBridgeConfig(useBridgeConfigSnapshot())?.crowd ?? NO_CROWD;
  const view = usePrivateBridge(txId);
  const now = useNowSec(usePageActive()) * 1000;
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<'privateBridgeReleaseWon' | 'privateBridgeTakeBackFailed'>();

  if (view === undefined) return <div className="h-full bg-app-bg" />;
  if (view === null) return <Redirect to="/" />;
  const { state, amount, total, destinationAddress, releaseAt, createdAt } = view;
  const details = <Redirect to={`/history-details/${encodeURIComponent(txId)}`} />;
  // A record that this build cannot read has no amounts. The Activity page of the row shows what there is.
  if (amount === undefined || total === undefined || destinationAddress === undefined || releaseAt === undefined) {
    return details;
  }

  const takeBack = async () => {
    if (asking) return;
    setAsking(true);
    setProblem(undefined);
    try {
      const outcome = await cancelAndTakeBack(txId);
      switch (outcome.kind) {
        case 'taking_back':
          if (isExtension()) requestSWTransactionProcessing();
          else startBackgroundTransactionProcessing(signTransaction, false, zustandProvider);
          break;
        case 'release_won':
          setProblem('privateBridgeReleaseWon');
          break;
        default:
          break;
      }
    } catch (error) {
      console.error(error);
      setProblem('privateBridgeTakeBackFailed');
    } finally {
      setAsking(false);
    }
  };

  const networkName = networkNameOf(view);
  const waitedMs = Math.max(0, Math.min(now, releaseAt) - createdAt);
  const shared = { crowd, networkName, onClose };
  const noticeOf = (key: typeof problem) =>
    key && (
      <Notice tone={key === 'privateBridgeReleaseWon' ? 'neutral' : 'negative'} role="status" className="mb-2">
        {t(key)}
      </Notice>
    );
  const waiting = (canCancel: boolean) => (
    <PrivateBridgeWaiting
      {...shared}
      amount={amount}
      recipient={destinationAddress}
      startedAt={createdAt}
      releaseAt={canCancel ? releaseAt : Math.min(releaseAt, now)}
      now={now}
      onCancel={canCancel ? takeBack : undefined}
      cancelling={asking}
      notice={noticeOf(problem)}
    />
  );
  const failed = (takingBack: boolean, notice?: React.ReactNode) => (
    <PrivateBridgeFailed
      {...shared}
      amount={total}
      waitedMs={waitedMs}
      onTakeBack={takeBack}
      takingBack={takingBack || asking}
      notice={notice}
    />
  );

  switch (state.kind) {
    case 'sending':
    case 'not_sent':
      // The transaction page shows the steps of a send, and why one failed.
      return <Redirect to={`/generating-transaction/${encodeURIComponent(txId)}`} />;
    case 'waiting':
      return waiting(true);
    case 'releasing':
      return state.stalled ? failed(false, noticeOf(problem)) : waiting(false);
    case 'released':
      // The Activity page explains a payout that is late or refused.
      return state.payout === 'pending' ? waiting(false) : details;
    case 'paid':
      return (
        <PrivateBridgeArrived
          {...shared}
          sent={
            <TokenAmount
              amount={amount}
              decimals={USDCX_DECIMALS}
              symbol="USDCx"
              formatting="exact"
              trimTrailingZeros
            />
          }
          recipient={destinationAddress}
          waitedMs={waitedMs}
        />
      );
    case 'returning':
      return failed(true);
    case 'taken_back':
      return (
        <PrivateBridgeReturned
          {...shared}
          amount={total}
          accountName={accounts.find(({ publicKey }) => publicKey === view.accountId)?.name ?? ''}
          waitedMs={waitedMs}
        />
      );
    case 'needs_take_back':
      return failed(false, noticeOf(problem ?? (state.failedTakeBackTxId ? 'privateBridgeTakeBackFailed' : undefined)));
    case 'unreadable':
      return details;
  }
};

function rowStateOf({ state }: PrivateBridgeView): PrivateBridgeRowState {
  switch (state.kind) {
    case 'waiting':
      return 'waiting';
    case 'returning':
      return 'returning';
    case 'needs_take_back':
      return 'failed';
    case 'releasing':
      return state.stalled ? 'failed' : 'sending';
    default:
      return 'sending';
  }
}

/** The Home row: the open private bridge that needs the user, else the newest one. Activity shows all of them. */
export const PrivateBridgeHome: React.FC<{ accountId: string; className?: string }> = ({ accountId, className }) => {
  const views = useOpenPrivateBridges(accountId)?.filter(view => view.releaseAt !== undefined);
  const now = useNowSec(usePageActive() && views !== undefined && views.length > 0) * 1000;
  const view = views?.find(entry => rowStateOf(entry) === 'failed') ?? views?.[0];
  if (view?.releaseAt === undefined) return null;
  return (
    <PrivateBridgeHomeRow
      state={rowStateOf(view)}
      networkName={networkNameOf(view)}
      startedAt={view.createdAt}
      releaseAt={view.releaseAt}
      now={now}
      onClick={() => navigate(privateBridgePath(view.txId))}
      className={className}
    />
  );
};
