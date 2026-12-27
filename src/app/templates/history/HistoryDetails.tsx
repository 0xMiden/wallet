import React, { FC, useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';

import BigNumber from 'bignumber.js';
import classNames from 'clsx';
import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { guardianEndpointDisplayName } from 'app/hooks/useCurrentGuardianEndpoint';
import { useGuardianHoldUntil } from 'app/hooks/useGuardianHoldUntil';
import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { useNetworkFeeEstimate } from 'app/hooks/useNetworkFeeEstimate';
import guardianSwitchAvatarUrl from 'app/icons/guardian-switch-avatar.svg?url';
import { Icon, IconName } from 'app/icons/v2';
import PageLayout from 'app/layouts/PageLayout';
import { ACTIVITY_PENDING_PATH } from 'app/pages/activity-paths';
import { Button, ButtonVariant } from 'components/Button';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { GuardianChangeSummary } from 'components/GuardianChangeSummary';
import { GuardianHoldNotice } from 'components/GuardianHoldNotice';
import { PageHeader } from 'components/PageHeader';
import { swapOrderTypeOf } from 'components/SwapOrderTypeTag';
import { TokenLogo } from 'components/TokenLogo';
import { TokenValue } from 'components/TokenValue';
import { DetailRow } from 'components/ui/DetailCard';
import { SectionHeader } from 'components/ui/SectionHeader';
import { Spinner } from 'components/ui/Spinner';
import { StatusBadge } from 'components/ui/StatusBadge';
import { isAgglayerExitUnfindable } from 'lib/agglayer/status';
import { earnRowChain } from 'lib/epoch/market-uid';
import { isDisplayable } from 'lib/i18n/adaptive-precision';
import { type AmountFormatting, formatAmountDisplay, formatUsdDisplay } from 'lib/i18n/amount-display';
import { isUserCancelledTransaction, notConfirmedHintKey } from 'lib/miden/activity';
import { feeTextFromTransaction } from 'lib/miden/activity/fee';
import {
  IBridgedReceiveExtraInputs,
  IBridgedSendExtraInputs,
  IConsumeBridgeInExtraInputs,
  IEarnDepositExtraInputs,
  IEarnWithdrawExtraInputs,
  ISwapExtraInputs,
  ITransaction,
  ITransactionStatus,
  ISwitchGuardianExtraInputs,
  IOneClickPhase,
  IOneClickTrackingData
} from 'lib/miden/db/types';
import { useAllAccounts, useAccount } from 'lib/miden/front';
import { isUnconfirmedRotation, rotationRowTitleKey, rotationVerdict } from 'lib/miden/guardian/rotation-verdict';
import { getNativeDisplayMetadataSync } from 'lib/miden/metadata/native';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { getTokenMetadata } from 'lib/miden/metadata/utils';
import { formatMidenName } from 'lib/miden/name/encoding';
import { type MidenNameUiState, phaseOf, registerNameInputsOf, uiStateOf } from 'lib/miden/name/registrations';
import { requestSwapOrderRefresh, useSwapOrderTrackingStore } from 'lib/miden/swap/order-tracking-store';
import { paybackVerificationOf, stuckPaybackClaim } from 'lib/miden/swap/payback-claim';
import { isOpenRecoveredOrder, isRecoveredSwapOrder } from 'lib/miden/swap/recovered-order';
import { getSwapTokenByFaucetId, tokenQuote } from 'lib/miden/swap/tokens';
import { RETRY_WINDOW_SECONDS } from 'lib/miden/transaction/note-delivery-window';
import { readsAsNotConfirmed, shownSubmissionFeedback } from 'lib/miden/transaction/submission-feedback';
import { getExplorerAccountUrl, getExplorerTxUrl } from 'lib/miden-chain/constants';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { hapticLight } from 'lib/mobile/haptics';
import { useEdgeSwipePageBack } from 'lib/mobile/useEdgeSwipeBack';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
import { isNearIntentsDepositShownExpired, nearIntentsDepositHasKnownPayment } from 'lib/one-click/expiry';
import type { TokenPrices } from 'lib/prices';
import { quoteExpiryMs, usdQuoteStatus } from 'lib/prices/amount';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectMidenUsdc } from 'lib/remote-config/values';
import { formatAmount } from 'lib/shared/format';
import { WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { formatErrorReport } from 'lib/ui/error-report';
import { cn } from 'lib/ui/util';
import { isUsdcxExecutorSource } from 'lib/usdcx/constant';
import { useUsdcxDestinationTransaction } from 'lib/usdcx/use-destination-transaction';
import { DEFAULT_CHAIN_ID, evmExplorerUrl, getChain } from 'lib/walletconnect/config';
import { Link, navigate } from 'lib/woozie';
import {
  consumeAssetBreakdown,
  earnMarketLabel,
  TransactionSummaryBadge,
  useTransactionSummaryBadgeContent
} from 'screens/generating-transaction/TransactionSummaryBadge';
import { useTransactionRow } from 'screens/generating-transaction/useTransactionRow';
import { formatNearIntentsAmount } from 'screens/send-flow/near-intents-format';

import AddressChip from '../AddressChip';
import { DepositClaimFailure } from '../EvmConnectModal/DepositClaimFailure';
import { EpochLockedDepositAction } from '../EvmConnectModal/EpochLockedDepositAction';
import { UsdcxDepositSteps } from '../EvmConnectModal/UsdcxDepositSteps';
import { UsdcxExecuteAction } from '../EvmConnectModal/UsdcxExecuteAction';
import { useDepositClaimFailure } from '../EvmConnectModal/useDepositClaimFailure';
import HashChip from '../HashChip';
import { AmountProgress } from './AmountProgress';
import { BridgeClaimSection } from './BridgeClaimSection';
import { DetailSection } from './DetailSection';
import { guardianHistoryIcon, guardianRecoveredActionKey } from './guardianHistoryLabels';
import { HistoryEntryType, IHistoryEntry, midenNameActivityOf, midenNameLabelOf } from './IHistoryEntry';
import { receiptOpenedFromRow, skipReceiptReturn, useReceiptArrival } from './receipt-flight';
import { SwapDetail } from './SwapDetail';
import { deriveSwapReceipt } from './swapReceipt';
import { swapSolverRefusalReturnsFunds } from './swapSolverPost';
import { TransactionFailureCard } from './TransactionFailureCard';
import TransactionIcon, { isGuardianOp } from './TransactionIcon';
import { ExternalLinkValue, StatusPill } from './TransactionStatus';
import {
  bridgeInRowDisplay,
  bridgeRowDisplay,
  bridgeBadgeStatusOf,
  earnWithdrawAmountFields,
  earnWithdrawShowsSource,
  formatDate,
  formatMoneyAmount,
  historySecondaryAddressOf,
  isBridgeInEntry,
  isReceiveEntry,
  isUnconfirmedEpochReceive,
  labelHistoryEntry,
  loadedActivityOneClickTracking,
  lockedDepositStateOf,
  type NearIntentsDepositProgress,
  nearIntentsDepositProgressOf,
  swapSettlementOf
} from './transactionUtils';
import { useEpochReturnState } from './useEpochReturnState';
import { useNearIntentsExpiryRender } from './useNearIntentsExpiryRender';
import { usePaybackClaimState } from './usePaybackClaimState';
import { useSwapSettlementNotes } from './useSwapSettlementNotes';
import { useTransactionActions } from './useTransactionActions';

const NO_HISTORY_ENTRIES: readonly IHistoryEntry[] = [];

const ONE_CLICK_NETWORK_LABELS: Record<string, string> = {
  miden: 'oneClickNetworkMiden',
  eth: 'oneClickNetworkEthereum',
  base: 'oneClickNetworkBase',
  arb: 'oneClickNetworkArbitrum',
  op: 'oneClickNetworkOptimism',
  arc: 'oneClickNetworkArc'
};

/** The name of a 1Click chain: the translated name of a known chain, else the name the row's config gives it. */
const oneClickNetworkLabel = (t: TFunction, blockchain: string, tracking?: IOneClickTrackingData): string => {
  const key = ONE_CLICK_NETWORK_LABELS[blockchain];
  if (key) return t(key);
  return tracking?.config.chains?.find(chain => chain.id === blockchain)?.name ?? blockchain;
};

/** An explorer link that 1Click gives for a transaction. Only an https link is used; any other value gives none. */
const oneClickExplorerHref = (url: string): string | undefined => (/^https:\/\/[^\s]+$/.test(url) ? url : undefined);

const ETHEREUM_CHAIN_ID = 1;

/**
 * The explorer link of a transaction on the origin chain of a 1Click row: the link 1Click gives, else the
 * Ethereum explorer for an Ethereum origin. Another origin chain has no explorer in the wallet, so it has no link.
 */
const oneClickOriginTxHref = (blockchain: string | undefined, hash: string, url: string): string | undefined =>
  oneClickExplorerHref(url) ??
  (blockchain === 'eth' ? evmExplorerUrl(getChain(ETHEREUM_CHAIN_ID), 'tx', hash) : undefined);

/** The explorer link of a transaction on the destination chain: the link 1Click gives, else the Miden explorer. */
const oneClickDestinationTxHref = (blockchain: string | undefined, hash: string, url: string): string | undefined =>
  oneClickExplorerHref(url) ?? (blockchain === 'miden' ? getExplorerTxUrl(hash) : undefined);
function oneClickProviderStatus(t: TFunction, status: IOneClickTrackingData['providerStatus']): string {
  switch (status) {
    case 'KNOWN_DEPOSIT_TX':
      return t('oneClickStatusKnownDepositTx');
    case 'PENDING_DEPOSIT':
      return t('oneClickStatusPendingDeposit');
    case 'INCOMPLETE_DEPOSIT':
      return t('oneClickStatusIncompleteDeposit');
    case 'PROCESSING':
      return t('oneClickStatusProcessing');
    case 'SUCCESS':
      return t('oneClickStatusSuccess');
    case 'REFUNDED':
      return t('oneClickStatusRefunded');
    case 'FAILED':
      return t('oneClickStatusFailed');
    default:
      return t('pending');
  }
}

/**
 * Return true when an inbound 1Click row can still get a deposit or still waits for one.
 * The deposit page shows the address and the status of this row only. An outbound row, a row that
 * 1Click reports as delivered (`arriving`), a row in a terminal phase and a row that shows as expired (its deadline
 * is past, as on the deposit page) do not get the page.
 */
function isOpenNearIntentsDeposit(tracking: IOneClickTrackingData, now: number): boolean {
  if (tracking.direction !== 'evm-to-miden' || isNearIntentsDepositShownExpired(tracking, now)) return false;
  switch (tracking.phase) {
    case 'arriving':
    case 'delivered':
    case 'refunded':
    case 'failed':
    case 'expired':
      return false;
    default:
      return true;
  }
}

/**
 * The amount and token of a 1Click row, from its own tracking: what a deposit into Miden delivers, or what a NEAR
 * Intents send took from Miden (the row's quote and Miden asset, as the wallet can have no metadata for the faucet).
 * Undefined when the stored amount is not a base-unit amount, so the row's own amount stands.
 */
function oneClickEntryAmount(tracking: IOneClickTrackingData): { amount: string; token: string } | undefined {
  switch (tracking.direction) {
    case 'evm-to-miden':
      return /^[0-9]{1,78}$/.test(tracking.amount)
        ? {
            amount: formatAmount(BigInt(tracking.amount), tracking.destinationAsset.decimals),
            token: tracking.destinationAsset.symbol
          }
        : undefined;
    case 'miden-to-evm': {
      const amount = formatNearIntentsAmount(tracking.quote.quote.amountIn, tracking.originAsset.decimals);
      return amount === undefined ? undefined : { amount, token: tracking.originAsset.symbol };
    }
    default:
      return undefined;
  }
}

/** The live status line of a NEAR Intents send, by its 1Click phase. */
function nearIntentsSendStatus(t: TFunction, phase: IOneClickPhase): string {
  switch (phase) {
    case 'depositing':
      return t('nearIntentsSendStatusSending');
    case 'known-deposit-tx':
      return t('oneClickStatusKnownDepositTx');
    case 'pending-deposit':
      return t('oneClickStatusPendingDeposit');
    case 'incomplete-deposit':
      return t('oneClickStatusIncompleteDeposit');
    case 'processing':
      return t('oneClickStatusProcessing');
    case 'arriving':
    case 'delivered':
      return t('nearIntentsSendStatusDelivered');
    case 'refunded':
      return t('oneClickStatusRefunded');
    case 'failed':
      return t('oneClickStatusFailed');
    case 'expired':
      return t('nearIntentsSendStatusExpired');
  }
}

/** `formatting` is `exact` for an amount that the user must read in full, such as the amounts of a part deposit. */
function formatOneClickBaseUnit(
  value: string | undefined,
  decimals: number,
  formatting: AmountFormatting = 'adaptive'
): string | undefined {
  if (!value || !/^[0-9]{1,78}$/.test(value) || !Number.isInteger(decimals) || decimals < 0 || decimals > 38)
    return undefined;
  return formatAmountDisplay(BigInt(value), { decimals, rounding: 'down', formatting });
}

/**
 * The line under the deposit bar: "2 of 3 USDC deposited", in the origin token, exact. Undefined when there is no
 * bar or the origin decimals are not valid.
 */
function oneClickDepositProgressLabel(
  t: TFunction,
  tracking: IOneClickTrackingData | undefined,
  progress: NearIntentsDepositProgress | undefined
): string | undefined {
  if (tracking === undefined || progress === undefined) return undefined;
  const decimals = tracking.originAsset.decimals;
  const deposited = formatOneClickBaseUnit(progress.deposited.toString(), decimals, 'exact');
  const total = formatOneClickBaseUnit(progress.total.toString(), decimals, 'exact');
  if (deposited === undefined || total === undefined) return undefined;
  return t('oneClickDepositProgress', { deposited, total, symbol: tracking.originAsset.symbol });
}
interface HistoryDetailsProps {
  transactionId: string;
}

/** Requested-token display info for the swap order tracking card. */
interface RequestedTokenInfo {
  /** Undefined for rows persisted without a requested amount - unknown, not zero. */
  amount?: bigint;
  decimals?: number;
  symbol?: string;
  faucetId?: string;
  /**
   * Whether `decimals` is a fact rather than the unknown-token placeholder's
   * guess. Kept beside the amount instead of blanking it, because the receipt's
   * fill maths (`deriveSwapReceipt`) needs the real base-unit value even when
   * there is no honest way to display it.
   */
  scaleIsKnown: boolean;
}

export type HistoryAddressRole = 'account' | 'secondary' | 'none';

export interface HistoryDetailsSectionPolicy {
  bridgeClaim: boolean;
  inboundBridge: boolean;
  oneClick: boolean;
  from: HistoryAddressRole;
  to: HistoryAddressRole;
}

const legacyTransferFallbackPolicy = (entry: IHistoryEntry, _exhaustiveCheck: never): HistoryDetailsSectionPolicy => {
  // Persisted/imported rows created before `txType` existed (or from a newer schema) fall back
  // to standard transfer rows instead of crashing React render.
  const isOutbound = entry.message === 'Sent';
  return {
    bridgeClaim: false,
    inboundBridge: false,
    oneClick: false,
    from: isOutbound ? 'account' : 'secondary',
    to: isOutbound ? 'secondary' : 'account'
  };
};

const receiveSectionPolicy = (entry: IHistoryEntry): HistoryDetailsSectionPolicy => {
  const hasOneClick = entry.oneClickTracking !== undefined;
  const isNearIntents = entry.bridgeInProvider === 'near-intents';
  const isInboundBridge =
    !isNearIntents && (entry.txType === 'bridged-receive' || entry.bridgeInProvider !== undefined);

  return {
    bridgeClaim: false,
    inboundBridge: isInboundBridge,
    oneClick: hasOneClick,
    from: isInboundBridge || isNearIntents ? 'none' : 'secondary',
    // A receive always lands in the account the details are open on, so a To row only repeats it.
    to: 'none'
  };
};

const allowOutboundBridgeDetails = (entry: IHistoryEntry): boolean =>
  (!entry.isCancelled || entry.isUnconfirmed === true) && entry.guardianRecovered !== true;

/**
 * Explicit section and address-role policy for `HistoryDetails`, switched exhaustively over
 * `entry.txType` so new transaction types cannot silently inherit another type's sections.
 */
export const getHistoryDetailsSectionPolicy = (entry: IHistoryEntry): HistoryDetailsSectionPolicy => {
  switch (entry.txType) {
    case 'send':
    case 'register-name':
      return {
        bridgeClaim: false,
        inboundBridge: false,
        oneClick: entry.txType === 'send' && entry.oneClickTracking !== undefined && allowOutboundBridgeDetails(entry),
        from: 'account',
        // The 1Click section shows the recipient, so `To` appears once.
        to:
          entry.oneClickTracking?.direction === 'miden-to-evm' && allowOutboundBridgeDetails(entry)
            ? 'none'
            : 'secondary'
      };
    case 'earn-deposit':
      return {
        bridgeClaim: false,
        inboundBridge: false,
        oneClick: false,
        from: 'account',
        to: 'secondary'
      };
    case 'bridged-send': {
      const isNearIntents = entry.bridgeProvider === 'near-intents';
      const allowOutbound = allowOutboundBridgeDetails(entry);
      // An unstamped user cancel or a Guardian-recovered row keeps no bridge claim or 1Click UI
      // and falls back to a standard outbound transfer's From/To addresses.
      // NEAR Intents swaps are fulfilled automatically by 1Click and have no L1 claim UI.
      const bridgeClaim = !isNearIntents && allowOutbound;
      return {
        bridgeClaim,
        inboundBridge: false,
        oneClick: isNearIntents && entry.oneClickTracking !== undefined && allowOutbound,
        from: 'account',
        // The 1Click section shows the recipient, so `To` appears once.
        to:
          bridgeClaim || (isNearIntents && entry.oneClickTracking?.direction === 'miden-to-evm' && allowOutbound)
            ? 'none'
            : 'secondary'
      };
    }
    case 'consume':
    case 'bridged-receive':
      return receiveSectionPolicy(entry);
    case 'execute':
    case 'earn-withdraw':
    case 'swap':
      return {
        bridgeClaim: false,
        inboundBridge: false,
        oneClick: false,
        from: 'secondary',
        to: 'account'
      };
    case 'switch-guardian':
    case 'replace-hot-key':
    case 'switch-signature-scheme':
    case 'update-procedure-threshold':
      return {
        bridgeClaim: false,
        inboundBridge: false,
        oneClick: false,
        from: 'none',
        to: 'none'
      };
    default:
      return legacyTransferFallbackPolicy(entry, entry.txType);
  }
};

const resolvePolicyAddress = (role: HistoryAddressRole, entry: IHistoryEntry): string | undefined => {
  switch (role) {
    case 'account':
      return entry.address;
    case 'secondary':
      return entry.secondaryAddress;
    case 'none':
      return undefined;
  }
};

/** Translation key of the UI state of a Miden Name registration, for the Phase row. */
const midenNameStateKey = (state: MidenNameUiState): string => {
  switch (state) {
    case 'owned':
      return 'midenNameStateOwned';
    case 'failed':
      return 'midenNameStateFailed';
    default:
      return 'midenNameStateClaiming';
  }
};

const DISPLAY_DECIMAL_PLACES = 3;

const SectionDivider: FC<{ color: string }> = ({ color }) => (
  <div
    data-testid="history-section-divider"
    className="h-1 w-full shrink-0 rounded-full"
    style={{ backgroundColor: color }}
  />
);

/**
 * Bridge hero amounts: "IN → OUT" with the destination token greyed, matching the activity row. An expired NEAR
 * Intents deposit got no funds, so its out side reads "-".
 */
const BridgeHeroAmounts: FC<{ entry: IHistoryEntry; now: number }> = ({ entry, now }) => {
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const bridgeIn = isBridgeInEntry(entry);
  const { inSymbol, inLabel, outLabel, outAmount } = bridgeIn
    ? bridgeInRowDisplay(bridgeConfig, entry, now)
    : bridgeRowDisplay(bridgeConfig, entry);
  // A bridge-in's source side is what an Earn withdrawal redeemed (rounded down), what a Fast
  // deposit cost (rounded up) or what was typed on the Slow route. A bridge-out's is the typed
  // Miden-side amount, already exact. The row helpers above format the out side, as the list row
  // shows it, so it is not formatted again, and a missing one is never filled from the in side.
  // `break-all` + `min-w-0` keep an unexpectedly long value from widening the page (#752).
  const inKind = entry.bridgeInFromEarnWithdraw ? 'receives' : entry.bridgeInProvider === 'epoch' ? 'pays' : 'typed';
  const inAmount = (bridgeIn ? formatMoneyAmount(entry.bridgeInSourceAmount, inKind, inSymbol) : entry.amount) ?? '-';
  const displayedOutAmount = outAmount ?? '-';
  return (
    <div className="mt-1 flex w-full min-w-0 max-w-full flex-wrap items-baseline justify-center gap-2 text-center font-heading font-extrabold text-[2.5rem] leading-none break-all">
      <span className="min-w-0 text-ink">{inAmount}</span>
      <span className="min-w-0 text-muted">{inLabel}</span>
      {entry.bridgeProvider !== 'usdcx' && (
        <>
          <Icon
            name={IconName.ArrowRight}
            size="md"
            fill="currentColor"
            className="mx-0.5 shrink-0 self-center text-muted"
          />
          <span className="min-w-0 text-ink">{displayedOutAmount}</span>
          <span className="min-w-0 text-muted">{outLabel}</span>
        </>
      )}
    </div>
  );
};

function formatFiatDisplayAmount(
  t: TFunction,
  amount: string | number | bigint,
  faucetId: string | undefined,
  tokenSymbol: string,
  tokenPrices: TokenPrices
): string | undefined {
  const displayAmount = new BigNumber(amount.toString());
  // No estimate for a token the feed does not quote, rather than its amount at $1 a unit.
  const quote = tokenQuote(tokenPrices, faucetId, tokenSymbol);

  // Nor for an amount outside the display window, which the money helper passes through as written: expanding it
  // here writes out every digit.
  if (!isDisplayable(displayAmount) || !quote || usdQuoteStatus(quote) !== 'ready') {
    return undefined;
  }

  const fiatAmount = displayAmount.abs().times(quote.price);

  return t('historyDetailsFiatApprox', {
    amount: formatUsdDisplay(fiatAmount)
  });
}

// A "Claim All" consumes every claimable note at once, so this list is bounded
// only by how many notes the user had waiting -- unbounded in practice. Render a
// screenful and put the rest behind a tap.
const NOTE_ID_PREVIEW_COUNT = 5;

/** Right-aligned stack of trimmed, copyable note ids, collapsed past a preview. */
const NoteIdList: FC<{ noteIds: string[]; testId: string }> = ({ noteIds, testId }) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const overflowCount = noteIds.length - NOTE_ID_PREVIEW_COUNT;
  const isCollapsed = !expanded && overflowCount > 0;
  const visibleNoteIds = isCollapsed ? noteIds.slice(0, NOTE_ID_PREVIEW_COUNT) : noteIds;

  const handleExpand = useCallback(() => {
    hapticLight();
    setExpanded(true);
  }, []);

  return (
    <div data-testid={testId} className="flex min-w-0 flex-col items-end gap-1">
      {/* 4px apart, with "show all" below: a chip with a neighbour keeps its tap target to its own box;
          a lone chip has none to protect, so it keeps the taller one (#1046). */}
      {visibleNoteIds.map(noteId => (
        <HashChip key={noteId} hash={noteId} trimHash compactHitArea={noteIds.length > 1} />
      ))}
      {isCollapsed && (
        <button
          type="button"
          onClick={handleExpand}
          data-testid={`${testId}-show-all`}
          className="text-sm font-medium text-ink underline transition-opacity active:opacity-60"
        >
          {t('showAllNotes', { count: overflowCount })}
        </button>
      )}
    </div>
  );
};

const isOutboundBridgeHero = (
  entry: IHistoryEntry | null,
  sectionPolicy: HistoryDetailsSectionPolicy | undefined
): boolean =>
  (sectionPolicy?.bridgeClaim ?? false) ||
  (entry?.txType === 'bridged-send' && entry.bridgeProvider === 'near-intents' && allowOutboundBridgeDetails(entry));

const ToDetailValue: FC<{
  isExternalDestination: boolean;
  address: string;
  account: WalletAccount;
  allAccounts: WalletAccount[];
}> = memo(({ isExternalDestination, address, account, allAccounts }) =>
  isExternalDestination ? (
    <HashChip hash={address} trimHash className="ml-2" />
  ) : (
    <ExternalLinkValue
      displayValue={<AccountDisplay address={address} account={account} allAccounts={allAccounts} />}
      href={getExplorerAccountUrl(address)}
    />
  )
);

const AccountDisplay: FC<{
  address: string | undefined;
  account: WalletAccount;
  allAccounts: WalletAccount[];
}> = memo(({ address, account, allAccounts }) => {
  const { t } = useTranslation();
  if (!address) return null;

  const getDisplayName = (publicKey: string): string | undefined => {
    if (account?.publicKey === publicKey) {
      return `${t('you')} (${account.name})`;
    }
    const matchingAccount = allAccounts.find(acc => acc.publicKey === publicKey);
    if (matchingAccount) {
      return `${t('you')} (${matchingAccount.name})`;
    }
    return undefined;
  };

  return <AddressChip address={address} className="ml-2" displayName={getDisplayName(address)} />;
});

const HistoryError: FC<React.ComponentProps<'p'> & { errorId: UserErrorId | null; diagnostics?: UiEvidenceInput }> = ({
  errorId,
  diagnostics,
  ...props
}) => {
  useUserVisibleError(errorId, 'inline', undefined, diagnostics);
  return <p {...props} />;
};

// Swap lineage polling lives at the app root. This screen consumes the latest
// store value and asks a parked order to refresh when opened.
function useHistorySwapOrderTracking(
  readFailed: boolean | undefined,
  orderId: string | bigint | null,
  transaction: ITransaction | undefined
) {
  const orderKey = readFailed || orderId == null ? undefined : String(orderId);
  const trackingEntry = useSwapOrderTrackingStore(state =>
    orderKey === undefined ? undefined : state.entries[orderKey]
  );
  // A restored row is not tracked, except an open recovered order, which the manager reads from the node (#1487).
  const recoveredOrderOpen = transaction !== undefined && isOpenRecoveredOrder(transaction);
  const tracksOrder = transaction?.restoredFromBackup !== true || recoveredOrderOpen;
  useEffect(() => {
    if (orderKey === undefined || !tracksOrder) return;
    requestSwapOrderRefresh(orderKey);
  }, [orderKey, tracksOrder]);

  // Settlement consumes are Dexie-backed too, so liveQuery replaces the old
  // bounded interval and updates the receipt whenever a consume row changes.
  const settlementNotes = useSwapSettlementNotes(
    !readFailed && transaction?.type === 'swap' ? transaction.id : undefined
  );

  return { trackingEntry, orderKey, tracksOrder, recoveredOrderOpen, settlementNotes };
}

// The receive and Guardian-switch heroes share one type scale: a grey line, a headline, a caption.
const HERO_EYEBROW_CLASS = 'mt-2 text-center font-heading text-[20px] font-extrabold leading-tight text-muted';
const HERO_HEADLINE_CLASS = 'max-w-full truncate text-center text-hero-value leading-tight text-ink';
const HERO_CAPTION_CLASS = '-mt-0.5 text-body-sm font-bold text-muted';

export const HistoryDetails: FC<HistoryDetailsProps> = ({ transactionId }) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  // This page draws its own header instead of PageLayout's toolbar, so it opts out of the
  // toolbar's fallback too. `/history-details/:transactionId` is a real route, so a reload or a
  // deep link opens it cold, where a bare `goBack()` is inert and the header chevron is the only
  // exit left on extension and desktop.
  const handleBack = useBackWithFallback('/history');
  const receiptRef = useRef<HTMLDivElement>(null);
  // iOS edge swipe goes back the same way the header chevron does. A command-bar view has no page to leave.
  useEdgeSwipePageBack(handleBack, { enabled: !command });
  // So does a swipe down. Over the list it was opened from, the page fades out where the finger lets go, with no
  // flight back into the row: the finger has already made the move.
  const pageRef = useRef<HTMLDivElement>(null);
  const goBackOnSwipe = () => {
    skipReceiptReturn();
    handleBack();
    return true;
  };
  useSwipeDownToClose(pageRef, goBackOnSwipe, !command, () => receiptOpenedFromRow(transactionId) && goBackOnSwipe());
  const maxNetworkFee = useNetworkFeeEstimate();
  const allAccounts = useAllAccounts();
  const account = useAccount();
  const tokenPrices = useWalletStore(s => s.tokenPrices);
  const assetsMetadata = useWalletStore(s => s.assetsMetadata);
  const configuredNativeFaucet = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot();
  // An Earn withdrawal's redeemed USDC is priced through the collateral faucet the config names.
  const earnCollateral = selectMidenUsdc(bridgeConfig);
  // The transaction row is push-driven. Status changes and metadata patches
  // written by the app-root watchers re-render this view without page polling.
  const { row, loaded, readFailed } = useTransactionRow(transactionId);
  const guardianHoldUntil = useGuardianHoldUntil(row);
  const [derivedEntry, setDerivedEntry] = useState<IHistoryEntry | null>(null);
  // Live on its own: the payout claims are other rows, which the swap row's subscription never sees.
  const paybackState = usePaybackClaimState(readFailed ? undefined : row);
  // Live on its own for the same reason: the claim of a deposit's note is another row.
  const depositClaimFailure = useDepositClaimFailure(readFailed ? undefined : row);
  // Labelled at render, so the page follows a config publish without deriving the row again.
  const entry = useMemo(
    () =>
      derivedEntry
        ? labelHistoryEntry(bridgeConfig, {
            ...derivedEntry,
            paybackClaimStuck: stuckPaybackClaim(paybackState ?? undefined),
            depositClaimFailed: depositClaimFailure ?? undefined,
            paybackVerification: paybackVerificationOf(row)
          })
        : null,
    [bridgeConfig, derivedEntry, paybackState, depositClaimFailure, row]
  );
  // Opened from its Activity row, the hero takes the row's icon and amount.
  useReceiptArrival(receiptRef, transactionId, entry !== null);
  // The page draws again at the deadline of a NEAR Intents deposit, so it shows Expired at the same time as the
  // deposit page.
  useNearIntentsExpiryRender(entry ? [entry] : NO_HISTORY_ENTRIES);
  const [transaction, setTransaction] = useState<ITransaction | undefined>();
  const transactionSummaryBadgeContent = useTransactionSummaryBadgeContent(transaction);
  const usdcxDestinationTxHash = useUsdcxDestinationTransaction(readFailed ? undefined : transaction);
  const [deriveError, setDeriveError] = useState<string | null>(null);
  const [deriveErrorId, setDeriveErrorId] = useState<{ id: UserErrorId; transactionId: string } | null>(null);
  // The root tracker follows the orderId persisted by completeSwapTransaction.
  const [orderId, setOrderId] = useState<string | bigint | null>(null);
  const { trackingEntry, orderKey, tracksOrder, recoveredOrderOpen, settlementNotes } = useHistorySwapOrderTracking(
    readFailed,
    orderId,
    transaction
  );
  const [requestedToken, setRequestedToken] = useState<RequestedTokenInfo | null>(null);
  const [swapAutoConsume, setSwapAutoConsume] = useState(true);
  const [swapSlippageBps, setSwapSlippageBps] = useState<number | undefined>(undefined);
  const [swapExpiresAt, setSwapExpiresAt] = useState<number | null>(null);
  // The order type and the solver post of a swap row, read off the row on each render, so a solver answer that the
  // settlement loop writes shows at once.
  const swapRow = transaction?.type === 'swap' ? transaction : undefined;
  const swapRowExtra: Partial<ISwapExtraInputs> | undefined = swapRow?.extraInputs;
  const swapOrderType = swapRow === undefined ? undefined : swapOrderTypeOf(swapRow);
  // Smart Withdraw metadata (market, position owner, intent nonce, phase) for the details card.
  const [earnWithdraw, setEarnWithdraw] = useState<IEarnWithdrawExtraInputs | null>(null);
  // Smart Deposit (open-position) metadata for the details card.
  const [earnDeposit, setEarnDeposit] = useState<IEarnDepositExtraInputs | null>(null);
  const pricedQuoteExpiry = useMemo(() => {
    const faucetId =
      earnWithdraw !== null && transaction !== undefined && earnWithdrawShowsSource(earnWithdraw, transaction.amount)
        ? earnCollateral?.faucetId
        : entry?.faucetId;
    const quote =
      entry?.token && (transaction?.assetTotals?.length ?? 0) <= 1
        ? tokenQuote(tokenPrices, faucetId, entry.token)
        : undefined;
    return quoteExpiryMs(quote);
  }, [earnWithdraw, transaction, earnCollateral?.faucetId, entry?.faucetId, entry?.token, tokenPrices]);
  useQuoteClock(pricedQuoteExpiry);

  // Current store metadata supersedes storage reads; unknown scales remain retryable.
  const tokenMetadataCache = useRef(new Map<string, Awaited<ReturnType<typeof getTokenMetadata>>>());
  const getCachedTokenMetadata = useCallback(
    async (faucetId: string) => {
      if (faucetId === getNativeAssetIdSync()) return getNativeDisplayMetadataSync(assetsMetadata[faucetId], faucetId);
      const current = resolveDisplayMetadata(faucetId, assetsMetadata, configuredNativeFaucet);
      if (hasKnownScale(current)) return current;
      const cache = tokenMetadataCache.current;
      const cached = cache.get(faucetId);
      if (cached) return cached;
      const metadata = await getTokenMetadata(faucetId);
      if (hasKnownScale(metadata)) cache.set(faucetId, metadata);
      return metadata;
    },
    [assetsMetadata, configuredNativeFaucet]
  );

  useEffect(() => {
    if (!row) {
      if (loaded) {
        setDerivedEntry(null);
        setTransaction(undefined);
      }
      return;
    }

    if (readFailed) return;

    const tx = row;
    let cancelled = false;

    const derive = async () => {
      try {
        setDeriveError(null);
        setDeriveErrorId(null);
        const offeredSwapToken = tx.type === 'swap' ? getSwapTokenByFaucetId(tx.faucetId) : undefined;
        const tokenMetadata = !offeredSwapToken && tx.faucetId ? await getCachedTokenMetadata(tx.faucetId) : undefined;
        if (cancelled) return;

        // Resolve the recorded fee asset's own scale, independently of display overrides.
        const resolvedFeeMetadata =
          tx.feeAmount !== undefined && tx.feeFaucetId ? await getCachedTokenMetadata(tx.feeFaucetId) : undefined;
        if (cancelled) return;

        const feeIsNative = tx.feeFaucetId !== undefined && tx.feeFaucetId === getNativeAssetIdSync();
        const feeMetadata =
          resolvedFeeMetadata !== undefined && hasKnownScale(resolvedFeeMetadata)
            ? resolvedFeeMetadata
            : feeIsNative
              ? getNativeDisplayMetadataSync(undefined, tx.feeFaucetId)
              : undefined;
        // Bridge metadata (route/provider, EVM destination, per-route status) lives
        // on `extraInputs`; without it the detail view can't tell Fast (Epoch) from
        // Slow (Agglayer) and defaults every bridge to the Slow route.
        const bridge: IBridgedSendExtraInputs | undefined = tx.type === 'bridged-send' ? tx.extraInputs : undefined;
        const bridgeReceive: IBridgedReceiveExtraInputs | undefined =
          tx.type === 'bridged-receive' ? tx.extraInputs : undefined;
        const oneClickTracking: IOneClickTrackingData | undefined = loadedActivityOneClickTracking(tx);
        const oneClickAmount = oneClickTracking ? oneClickEntryAmount(oneClickTracking) : undefined;
        const consumeExtra: IConsumeBridgeInExtraInputs | undefined =
          tx.type === 'consume' ? tx.extraInputs : undefined;
        const consumedBridge = consumeExtra?.bridgeIn ?? tx.backupBridgeReceipt?.bridgeIn;
        const earnWithdrawExtra: IEarnWithdrawExtraInputs | undefined =
          tx.type === 'earn-withdraw' ? tx.extraInputs : undefined;
        const earnDepositExtra: IEarnDepositExtraInputs | undefined =
          tx.type === 'earn-deposit' ? tx.extraInputs : undefined;
        const guardianSwitchExtra: ISwitchGuardianExtraInputs | undefined =
          tx.type === 'switch-guardian' ? tx.extraInputs : undefined;
        const hotKeyExtra = tx.type === 'replace-hot-key' ? tx.extraInputs : undefined;
        const submission = shownSubmissionFeedback(tx);
        const walletReplyUnconfirmed = isUnconfirmedEpochReceive(bridgeReceive);
        const isUnconfirmed = walletReplyUnconfirmed || readsAsNotConfirmed(tx);
        const earnWithdrawFields = earnWithdrawExtra
          ? earnWithdrawAmountFields(earnWithdrawExtra, tx.amount, tokenMetadata)
          : undefined;
        const historyEntry: IHistoryEntry = {
          address: tx.accountId,
          restoredFromBackup: tx.restoredFromBackup === true,
          key: `completed-${tx.id}`,
          timestamp: tx.completedAt ?? tx.initiatedAt,
          message: tx.recovered
            ? t(
                guardianRecoveredActionKey(tx.type, {
                  reclaimed: tx.recovery?.reclaimed,
                  hotKeyAdded: hotKeyExtra?.mode === 'add',
                  revokedSignerCommitment: hotKeyExtra?.revokedSignerCommitment
                })
              )
            : (tx.backupBridgeReceipt?.displayMessage ?? tx.displayMessage ?? ''),
          type: HistoryEntryType.CompletedTransaction,
          status: tx.status,
          transactionIcon: tx.recovered ? guardianHistoryIcon(tx.type) : tx.displayIcon,
          amount: earnWithdrawFields
            ? earnWithdrawFields.amount
            : oneClickAmount
              ? oneClickAmount.amount
              : tx.amount !== undefined && (offeredSwapToken !== undefined || hasKnownScale(tokenMetadata))
                ? formatAmount(tx.amount, offeredSwapToken?.decimals ?? tokenMetadata?.decimals)
                : undefined,
          token: earnWithdrawFields
            ? earnWithdrawFields.token
            : oneClickAmount
              ? oneClickAmount.token
              : (offeredSwapToken?.symbol ?? tokenMetadata?.symbol),
          earnWithdrawPhase: earnWithdrawExtra?.phase,
          earnDepositStatus: earnDepositExtra?.epochStatus,
          secondaryAddress:
            bridge !== undefined && bridge.provider !== 'near-intents'
              ? tx.secondaryAccountId
              : historySecondaryAddressOf(tx),
          processingStartedAt: tx.processingStartedAt,
          txId: tx.id,
          noteType: tx.noteType,
          noteId: tx.outputNoteIds?.[0],
          consumedNoteIds:
            tx.type === 'consume' && tx.status === ITransactionStatus.Completed
              ? (tx.noteIds ?? (tx.noteId ? [tx.noteId] : undefined))
              : undefined,
          // Present only on rows recorded since fees were charged, and only on chains
          // that charge -- older rows simply render no fee line.
          fee:
            feeMetadata && hasKnownScale(feeMetadata)
              ? feeTextFromTransaction(tx, feeMetadata.decimals, feeMetadata.symbol)
              : undefined,
          externalTxId: tx.transactionId,
          swapSettlement: swapSettlementOf(tx),
          faucetId: tx.faucetId,
          outputNoteIds: tx.outputNoteIds,
          txType: tx.type,
          previousGuardianEndpoint: guardianSwitchExtra?.previousGuardianEndpoint,
          newGuardianEndpoint: guardianSwitchExtra?.newGuardianEndpoint,
          guardianSwitchVerdict: rotationVerdict(tx)?.kind,
          guardianRecovered: tx.recovered === true,
          newHotPublicKey: hotKeyExtra?.newHotPublicKey,
          rotationGuardianEndpoint: hotKeyExtra?.guardianEndpoint,
          hotKeyAdded: hotKeyExtra?.mode === 'add',
          revokedSignerCommitment: hotKeyExtra?.revokedSignerCommitment,
          errorMessage: walletReplyUnconfirmed
            ? t('bridgeWalletReplyUnconfirmed')
            : submission !== undefined && !isUnconfirmed
              ? (submission.rowCopy ?? t(submission.messageKey))
              : tx.error,
          rawErrorMessage: walletReplyUnconfirmed ? undefined : (submission?.details ?? tx.rawError),
          isCancelled: isUserCancelledTransaction(tx.error),
          isUnconfirmed,
          bridgeInWalletReplyUnconfirmed: walletReplyUnconfirmed,
          notConfirmedHint:
            submission !== undefined && submission.kind !== 'rejected'
              ? submission.messageKey
              : notConfirmedHintKey(tx),
          noteDelivery: tx.noteDelivery,
          oneClickTracking,
          // The sweep stamps the flag only on a pass that visits the row, which a send past
          // the receipt window may never get, and it never pushes a restored row: a send past
          // the retry window and a restored row count as stopped whatever the flag says.
          relayRetriesStopped:
            tx.relayRetriesStopped === true ||
            tx.restoredFromBackup === true ||
            Math.floor(Date.now() / 1000) - (tx.completedAt ?? tx.initiatedAt) > RETRY_WINDOW_SECONDS,
          bridgeProvider: bridge?.provider,
          bridgeDestinationAddress: bridge?.destinationAddress,
          bridgeDestinationNetwork: bridge?.destinationNetwork,
          bridgeDestinationChain: bridge?.destinationChain,
          bridgeAgglayerRoute: bridge?.agglayerRoute,
          bridgeEpochAllocatorUrl: bridge?.epochAllocatorUrl,
          bridgeClaimStatus: bridge?.claimStatus,
          bridgeOutputAmount: bridge?.outputAmount,
          bridgeOutputSymbol: bridge?.outputSymbol,
          bridgeIntentNonce: bridge?.intentNonce,
          bridgeFillTxHash: bridge?.fillTxHash,
          bridgeFillChainId: bridge?.fillChainId,
          bridgeEpochStatus: bridge?.epochStatus,
          usdcxBurn: bridge?.usdcxBurn,
          bridgeSettledAt: (tx.completedAt ?? tx.initiatedAt) * 1000,
          bridgeReclaimHeight: bridge?.reclaimHeight,
          bridgeReclaimNoteId: bridge?.reclaimNoteId,
          bridgeSubmitClaimed: bridge?.submitClaimed,
          bridgeAgglayerExitTxHash: bridge?.agglayerExitTxHash,
          bridgeAgglayerDepositCnt: bridge?.agglayerDepositCnt,
          bridgeAgglayerExitUnfindable: bridge !== undefined && isAgglayerExitUnfindable(bridge),
          bridgeInProvider: bridgeReceive?.provider ?? consumedBridge?.provider,
          bridgeInSourceAddress: bridgeReceive?.sourceAddress ?? consumedBridge?.intentOwner,
          bridgeInSourceChainId: bridgeReceive?.sourceChainId,
          bridgeInSourceConfig: bridgeReceive?.usdcxSource,
          bridgeInSourceAmount: bridgeReceive?.sourceAmount ?? consumedBridge?.sourceAmount,
          bridgeInSourceSymbol: bridgeReceive?.sourceSymbol ?? consumedBridge?.sourceSymbol,
          bridgeInSourceToken: bridgeReceive?.agglayerDelivery?.originToken ?? consumedBridge?.sourceToken,
          bridgeInEvmTxHash: bridgeReceive?.evmTxHash ?? consumedBridge?.evmTxHash,
          bridgeInPhase: bridgeReceive?.phase,
          bridgeInStoppedBeforeSource:
            !tx.restoredFromBackup &&
            !tx.recovered &&
            !bridgeReceive?.evmTxHash &&
            !bridgeReceive?.intentNonce &&
            !bridgeReceive?.bridgeOperation?.approvals?.length &&
            bridgeReceive?.bridgeOperation?.sourceAttempt?.phase === 'stopped-before-source',
          bridgeInLockedDeposit: bridgeReceive?.epochLockedDeposit,
          bridgeInCctp: bridgeReceive?.cctp,
          bridgeInOutputAmount: bridgeReceive?.outputAmount,
          bridgeInOutputSymbol: bridgeReceive?.outputSymbol,
          bridgeInMidenNoteId:
            bridgeReceive?.midenNoteId ??
            (consumedBridge ? (consumedBridge.midenNoteId ?? tx.noteId ?? tx.noteIds?.[0]) : undefined),
          bridgeInFromEarnWithdraw: consumedBridge?.earnWithdrawTxId !== undefined,
          midenNameLabel: midenNameLabelOf(tx)
        };

        if (tx.type === 'swap') {
          const extra: Partial<ISwapExtraInputs> = tx.extraInputs ?? {};
          const swapToken = getSwapTokenByFaucetId(extra.requestedFaucetId);
          const requestedMeta =
            !swapToken && extra.requestedFaucetId ? await getCachedTokenMetadata(extra.requestedFaucetId) : undefined;
          if (cancelled) return;
          setRequestedToken({
            amount: extra.requestedAmount,
            decimals: swapToken?.decimals ?? requestedMeta?.decimals,
            symbol: swapToken?.symbol ?? requestedMeta?.symbol,
            faucetId: extra.requestedFaucetId,
            scaleIsKnown: swapToken !== undefined || hasKnownScale(requestedMeta)
          });
          setSwapAutoConsume(extra.autoConsume ?? true);
          setSwapSlippageBps(extra.slippageBps);
          setSwapExpiresAt(extra.expiresAt ?? null);
          setOrderId(extra.orderId ?? null);
        } else {
          setRequestedToken(null);
          setSwapAutoConsume(true);
          setSwapSlippageBps(undefined);
          setSwapExpiresAt(null);
          setOrderId(null);
        }

        setEarnWithdraw(earnWithdrawExtra ?? null);
        setEarnDeposit(earnDepositExtra ?? null);
        setTransaction(tx);
        setDerivedEntry(historyEntry);
      } catch (error) {
        console.error('[HistoryDetails] Failed to derive transaction view:', { transactionId, error });
        if (!cancelled) {
          setDeriveError(error instanceof Error ? error.message : t('historyDetailsLoadError'));
          setDeriveErrorId({
            id: error instanceof Error ? 'raw_history_details_load_failed' : 'historyDetailsLoadError',
            transactionId
          });
        }
      }
    };

    derive();
    return () => {
      cancelled = true;
    };
    // The entry's copy names the hold, which ends with no write to the row.
  }, [getCachedTokenMetadata, guardianHoldUntil, loaded, readFailed, row, t, transactionId]);

  const loadError = readFailed
    ? t('historyDetailsLoadError')
    : (deriveError ?? (loaded && !row ? t('historyDetailsLoadError') : null));

  // Cancel, Retry and the swap-order cancel, with their in-flight flags and error
  // strings. Shared with `SwapDetail`, which renders the swap branch of this same
  // page - see `useTransactionActions`.
  const actions = useTransactionActions(
    transactionId,
    readFailed ? null : entry,
    readFailed ? undefined : transaction,
    guardianHoldUntil
  );
  const epochReturn = useEpochReturnState(
    readFailed ? null : entry,
    transaction?.accountId ?? account?.publicKey ?? '',
    transaction?.restoredFromBackup === true
  );
  const { canCancel, canRetry, earnRetryKind, acknowledgement } = actions;
  const heldByGuardian = guardianHoldUntil !== undefined;

  // A closed recovered order reads no entry: one closed outside the poll keeps its last open one (#1487). Every other
  // row, a file-restored order included, reads its entry.
  const recoveredOrderClosed = transaction !== undefined && isRecoveredSwapOrder(transaction) && !recoveredOrderOpen;
  const swapTracking = recoveredOrderClosed ? null : (trackingEntry?.tracking ?? null);
  const trackingLoading = orderKey !== undefined && tracksOrder && (trackingEntry?.loading ?? true);

  const receipt = deriveSwapReceipt({
    originalOutputNoteIds: transaction?.outputNoteIds,
    requestedAmount: requestedToken?.amount,
    requestedFaucetId: requestedToken?.faucetId,
    tracking: swapTracking,
    settlement: settlementNotes,
    autoConsume: swapAutoConsume,
    recovered: recoveredOrderOpen,
    slippageBps: swapSlippageBps,
    expiresAt: swapExpiresAt
  });

  const sectionState = entry
    ? (() => {
        const policy = getHistoryDetailsSectionPolicy(entry);
        return {
          policy,
          fromAddress: resolvePolicyAddress(policy.from, entry),
          toAddress: resolvePolicyAddress(policy.to, entry)
        };
      })()
    : undefined;
  const sectionPolicy = sectionState?.policy;
  // Every NEAR Intents rule of this draw reads the same `now`.
  const now = Date.now();
  const oneClickShownExpired =
    entry?.oneClickTracking !== undefined && isNearIntentsDepositShownExpired(entry.oneClickTracking, now);
  const oneClickKnownPayment =
    entry?.oneClickTracking !== undefined && nearIntentsDepositHasKnownPayment(entry.oneClickTracking);
  const oneClickDepositProgress =
    entry?.txType === 'bridged-receive' && entry.oneClickTracking !== undefined
      ? nearIntentsDepositProgressOf(entry.oneClickTracking, now)
      : undefined;
  const oneClickDepositLabel = oneClickDepositProgressLabel(t, entry?.oneClickTracking, oneClickDepositProgress);
  // For an outbound bridge the sender is the Miden account; the EVM destination is
  // shown in the BridgeClaimSection (with the right explorer link), so the Miden
  // "to" row is omitted here. A stamped user cancel keeps the bridge section too: it
  // may have landed, so it reads through the section's own unconfirmed rule like any
  // other unconfirmed bridge-out (#1250).
  const isBridgeOut = isOutboundBridgeHero(entry, sectionPolicy);
  const isBridgeIn = entry ? isBridgeInEntry(entry) : false;
  const isBridge = isBridgeOut || isBridgeIn;
  const isEarnWithdraw = entry?.txType === 'earn-withdraw' && earnWithdraw !== null;
  const isEarnDeposit = entry?.txType === 'earn-deposit' && earnDeposit !== null;
  // The EVM links of an Earn row go to the chain of its market (Base, Arbitrum, Ethereum, or a testnet).
  const earnWithdrawChain = earnWithdraw ? earnRowChain(earnWithdraw.marketUid) : undefined;
  const earnDepositChain = earnDeposit ? earnRowChain(earnDeposit.marketUid) : undefined;
  const isGuardianSwitch = entry?.txType === 'switch-guardian';
  // Miden Name registration record: the row is the state of record, so the
  // Phase row reads the effective phase of the live row (`phaseOf`).
  const registerName = transaction ? registerNameInputsOf(transaction) : undefined;
  const nameReceiptTxId = transaction ? midenNameActivityOf(transaction).midenNameReceiptTxId : undefined;
  const registerNamePhaseKey =
    transaction && registerName ? midenNameStateKey(uiStateOf(phaseOf(transaction))) : undefined;
  // A settled rotation's verdict names it; an in-flight one has no verdict title and keeps its own message.
  const guardianSwitchTitleKey = entry?.guardianSwitchVerdict
    ? rotationRowTitleKey(entry.guardianSwitchVerdict)
    : undefined;
  // The heading reads as the Activity row does (HistoryView's title, History's failed message): an unknown
  // outcome, a cancel and a failure first, then a recovered row's action, then the rotation's verdict.
  const guardianSwitchTitle = !isGuardianSwitch
    ? undefined
    : entry.isUnconfirmed
      ? t('notConfirmed')
      : entry.isCancelled
        ? t('cancelled')
        : entry.status === ITransactionStatus.Failed
          ? t('transactionFailedNotificationTitle')
          : !entry.guardianRecovered && guardianSwitchTitleKey
            ? t(guardianSwitchTitleKey)
            : entry.message;
  // A switch that went through reads "Guardian switched to"; any other outcome keeps its own title.
  const guardianSwitchEyebrow =
    guardianSwitchTitle === t('guardianSwitchedRowTitle') ? t('guardianSwitchedTo') : guardianSwitchTitle;
  const isUnconfirmedSwitch =
    isGuardianSwitch &&
    !entry?.isCancelled &&
    entry?.guardianSwitchVerdict !== undefined &&
    isUnconfirmedRotation(entry.guardianSwitchVerdict);
  // A device-key rotation changes the account's signer, not its co-signer, so it
  // draws the guardian once. Both are structural Guardian ops: neither moves
  // value, so neither gets the wallet From/To rows.
  const isHotKeyRotation = entry?.txType === 'replace-hot-key';
  const guardianOp = entry ? isGuardianOp(entry.txType) : false;
  // The guardian the rotation ran under, as its record stored it. A row recorded without one names
  // no guardian: the account's current endpoint may belong to a later switch.
  const rotationGuardianEndpoint = isHotKeyRotation ? entry?.rotationGuardianEndpoint : undefined;
  const fromAddress = sectionState?.fromAddress;
  const toAddress = sectionState?.toAddress;
  const settledTransactions = settlementNotes?.settledTransactions ?? [];
  const reclaimedTransactions = settlementNotes?.reclaimedTransactions ?? [];
  const consumedNoteIds = entry?.consumedNoteIds ?? [];
  // Private/Public storage mode of the note(s) sent or consumed (#732). Only
  // the two known modes are labelled; anything else is left off the card.
  const noteTypeLabel =
    entry?.noteType === 'private' ? t('private') : entry?.noteType === 'public' ? t('public') : undefined;
  // The note type alone does not open the card: a send carries one from the
  // moment it is queued, and it has no note ids until it completes, so keying on
  // it would put a "Created: 0" card on every pending and failed send.
  const hasNoteData = Boolean(entry?.noteId) || (entry?.outputNoteIds?.length ?? 0) > 0 || consumedNoteIds.length > 0;
  const createdCount = entry?.outputNoteIds?.length ?? (entry?.noteId ? 1 : 0);
  // Priced from the primary faucet alone, so it is only shown when that IS the
  // whole transaction. A batch claim's hero lists every asset it swept up, and a
  // single-faucet estimate under it reads as the total while understating it -
  // no figure is better than a confidently wrong one.
  //
  // Still suppressed now that the breakdown below prices nothing by itself, and
  // deliberately not replaced by a per-asset sum: a batch claim's secondary
  // faucets are exactly the ones the wallet has never resolved, and the assets an
  // unknown-scale faucet contributed have no honest quantity to multiply. Gating
  // the figure on every asset being both resolved and quoted would make it appear
  // and vanish between renders as metadata lands, which is worse than absent.
  // The breakdown says what was claimed; it does not guess what it was worth.
  const spansMultipleAssets = (transaction?.assetTotals?.length ?? 0) > 1;
  // One entry per faucet the claim swept up, each with the asset and quantity
  // that faucet contributed. Resolved through the SAME helper as the hero badge
  // over it, so the two cannot disagree about what a faucet is called - and
  // synchronously, so a faucet the store resolves later re-renders both.
  const assetBreakdown =
    spansMultipleAssets && transaction
      ? consumeAssetBreakdown(bridgeConfig, transaction, assetsMetadata, configuredNativeFaucet)
      : [];
  // The hero and the badge print one amount. An Earn withdrawal's is already formatted, and an
  // Earn deposit's and a (cancelled) bridge-out's are the amount typed, each as its Activity row shows it.
  const historyAmount =
    entry?.amount === undefined
      ? undefined
      : entry.txType === 'earn-withdraw'
        ? entry.amount
        : entry.txType === 'earn-deposit' || entry.txType === 'bridged-send'
          ? formatMoneyAmount(entry.amount, 'typed')
          : formatAmountDisplay(entry.amount.toString(), {
              minimumFractionDigits: DISPLAY_DECIMAL_PLACES,
              rounding: isReceiveEntry(entry) ? 'down' : 'up'
            });
  // The shared badge resolves its own amounts from the raw tx; for the types
  // whose hero already reads as "amount token → recipient" we override the left
  // side with the formatted history amount so both views agree.
  const badgeShowsHistoryAmount =
    entry?.txType === 'send' || entry?.txType === 'bridged-send' || entry?.txType === 'earn-deposit';
  const historySummaryBadgeContent =
    transactionSummaryBadgeContent && historyAmount !== undefined && entry?.token && badgeShowsHistoryAmount
      ? {
          ...transactionSummaryBadgeContent,
          lhs: `${historyAmount} ${entry.token}`
        }
      : transactionSummaryBadgeContent;
  // A plain receive leads with the token and "You received", and its status moves into the first detail row.
  // "Received" is a fact only once the claim completed: a queued, running, failed or unconfirmed one keeps
  // the generic hero with its status pill.
  const receiveHero =
    entry !== null &&
    isReceiveEntry(entry) &&
    !isBridge &&
    !spansMultipleAssets &&
    entry.status === ITransactionStatus.Completed &&
    !entry.isUnconfirmed &&
    !entry.isCancelled &&
    historyAmount !== undefined &&
    entry.token !== undefined;
  // A plain completed send takes the same token hero as a receive, as its success receipt does: "You sent".
  // Legacy NEAR Intents sends store txType === 'send' with oneClickTracking and keep the cross-chain badge.
  const sendHero =
    entry !== null &&
    entry.txType === 'send' &&
    !isBridge &&
    !sectionPolicy?.oneClick &&
    entry.status === ITransactionStatus.Completed &&
    !entry.isUnconfirmed &&
    !entry.isCancelled &&
    historyAmount !== undefined &&
    entry.token !== undefined;
  const tokenHero = receiveHero || sendHero;
  // The estimate prices a bridge-in's out side, the row's exact stored amount where SwapDetail or a claim's badge
  // shows it (both round it for display), and historyAmount otherwise. An expired NEAR Intents deposit has no out
  // side, so it gets no estimate.
  const heroPrintsRowAmount =
    (entry?.txType === 'swap' && requestedToken !== null) ||
    (transactionSummaryBadgeContent !== undefined && !badgeShowsHistoryAmount);
  const pricedAmount =
    entry && isBridgeIn
      ? bridgeInRowDisplay(bridgeConfig, entry, now).outAmount
      : heroPrintsRowAmount
        ? entry?.amount
        : historyAmount;
  // An Earn withdrawal's row names the native asset it credits, so while its hero prints the redeemed USDC that
  // side is priced through the Earn collateral faucet.
  const pricedFaucetId =
    earnWithdraw !== null && transaction !== undefined && earnWithdrawShowsSource(earnWithdraw, transaction.amount)
      ? earnCollateral?.faucetId
      : entry?.faucetId;
  const approximateUsdAmount =
    pricedAmount !== undefined && entry?.token && !spansMultipleAssets
      ? formatFiatDisplayAmount(t, pricedAmount, pricedFaucetId, entry.token, tokenPrices)
      : undefined;
  // Section rules are the neutral fill on every type; the hero carries the type's colour.
  const sectionDividerColor = 'var(--ds-fill)';
  const isPending =
    entry?.status === ITransactionStatus.Queued || entry?.status === ITransactionStatus.GeneratingTransaction;

  const statusPill = entry ? (
    isBridge ? (
      // Not-confirmed wins over the route's own lifecycle (#1250 F-024): the row's
      // outcome is unknown, not the confirmed failure `bridgeStatusOf` would report.
      // A USDCx deposit and a USDCx burn read their own phases (`bridgeBadgeStatusOf`).
      <StatusBadge
        size="md"
        live
        status={epochReturn.status ?? (entry.isUnconfirmed ? 'unconfirmed' : bridgeBadgeStatusOf(entry, now))}
        data-testid="history-status-pill"
      />
    ) : isEarnWithdraw && earnWithdraw ? (
      // Not-confirmed wins over the withdraw phase for the same reason (#1250 F-024).
      <StatusBadge
        size="md"
        live
        status={entry.isUnconfirmed ? 'unconfirmed' : earnWithdraw.phase}
        data-testid="history-status-pill"
      />
    ) : isEarnDeposit && earnDeposit && entry.status === ITransactionStatus.Completed ? (
      // Miden note landed - the pill tracks the solver-fulfilled
      // lending leg instead of the (long-settled) Miden tx status.
      <StatusBadge size="md" live status={earnDeposit.epochStatus ?? 'pending'} data-testid="history-status-pill" />
    ) : isUnconfirmedSwitch ? (
      // Amber "Submitted" for a switch-guardian row whose commit was never confirmed:
      // the generic pill reads its Completed status as a green "Confirmed", the exact
      // claim the row cannot make.
      <StatusBadge size="md" live status="guardianSwitchSubmitted" data-testid="history-status-pill" />
    ) : (
      <StatusPill
        status={entry.status}
        isCancelled={entry.isCancelled}
        isUnconfirmed={entry.isUnconfirmed}
        testId="history-status-pill"
      />
    )
  ) : null;

  return (
    <PageLayout embedded={command} hideToolbar>
      <div ref={pageRef} className={command ? 'contents' : 'flex min-h-0 flex-1 flex-col'}>
        {!command && <PageHeader className="px-4" title={t('transaction')} onBack={() => handleBack()} />}
        {/* Every line of the detail page is Nunito: the body styles that read `--font-sans` (row labels,
          section labels, the ID chips) resolve to the heading face here, and the text that sets no
          face of its own inherits it. */}
        <div
          ref={receiptRef}
          className={cn(
            'flex flex-1 flex-col min-h-0 px-4 pb-[var(--wallet-control-safe-bottom,0px)] face-heading',
            command && 'mx-auto w-full min-w-0 max-w-[38rem] px-0'
          )}
        >
          {loadError ? (
            <div className="flex-1 flex flex-col items-center justify-center p-4">
              <p className="text-negative-ink text-center mb-2">{t('smthWentWrong')}</p>
              <HistoryError
                errorId={
                  deriveError
                    ? deriveErrorId?.transactionId === transactionId
                      ? deriveErrorId.id
                      : null
                    : 'historyDetailsLoadError'
                }
                className="text-muted text-sm text-center select-text"
              >
                {loadError}
              </HistoryError>
              <p className="text-muted text-xs text-center mt-2 select-text">
                {t('historyDetailsIdLabel', { id: transactionId })}
              </p>
            </div>
          ) : entry === null ? (
            <div className="flex h-8 justify-center pt-5">
              <Spinner />
            </div>
          ) : entry.txType === 'swap' && requestedToken && (!transaction?.recovered || requestedToken.faucetId) ? (
            <SwapDetail
              entry={entry}
              rowId={transactionId}
              requestedAmount={requestedToken.amount}
              requestedDecimals={requestedToken.decimals}
              requestedScaleIsKnown={requestedToken.scaleIsKnown}
              requestedSymbol={
                requestedToken.symbol === undefined
                  ? undefined
                  : midenTokenLabel(bridgeConfig, requestedToken.faucetId, requestedToken.symbol)
              }
              requestedFaucetId={requestedToken.faucetId}
              filledAmount={receipt.filledAmount}
              slippageBps={swapSlippageBps}
              orderState={receipt.orderState}
              trackingLoading={trackingLoading}
              settledTransactions={settledTransactions}
              reclaimedTransactions={reclaimedTransactions}
              approximateUsdAmount={approximateUsdAmount}
              fromAccount={<AccountDisplay address={entry.address} account={account} allAccounts={allAccounts} />}
              showActions={!isPending && !canRetry}
              onOpenPendingNotes={
                receipt.offerClaimRoute && !transaction?.recovered ? () => navigate(ACTIVITY_PENDING_PATH) : undefined
              }
              offerCancelOrder={receipt.offerCancel}
              isCancellingOrder={actions.isCancellingOrder}
              cancelOrderError={actions.cancelOrderError}
              cancelOrderErrorId={actions.cancelOrderErrorId}
              onCancelOrder={actions.onCancelOrder}
              isRetryingPayback={actions.isRetryingPayback}
              paybackRetryError={actions.paybackRetryError}
              paybackRetryErrorId={actions.paybackRetryErrorId}
              paybackRetryErrorDiagnostics={actions.paybackRetryErrorDiagnostics}
              onRetryPayback={actions.onRetryPayback}
              isRetryingPaybackVerification={actions.isRetryingPaybackVerification}
              paybackVerificationRetryError={actions.paybackVerificationRetryError}
              paybackVerificationRetryErrorId={actions.paybackVerificationRetryErrorId}
              onRetryPaybackVerification={actions.onRetryPaybackVerification}
              orderType={swapOrderType}
              solverPost={swapRowExtra?.solverPost}
              solverRefusalReturnsFunds={swapRow !== undefined && swapSolverRefusalReturnsFunds(swapRow)}
            />
          ) : (
            <div className={cn('flex-1 flex min-w-0 flex-col', !command && 'overflow-y-auto overflow-x-hidden')}>
              {/* Top Section - bridges and Guardian switches use purpose-built transition heroes. */}
              <div
                className={cn(
                  'flex flex-col items-center justify-center pb-5',
                  tokenHero || isGuardianSwitch ? 'pt-2' : 'pt-6'
                )}
              >
                {isGuardianSwitch ? (
                  <>
                    {/* Laid out like a receive: the Guardian avatar with a switch badge, the outcome in grey,
                      the new operator as the headline and the old one under it. Its status is the first row. */}
                    <span className="relative size-18 shrink-0">
                      <span className="flex" data-carry="transaction-icon" data-carry-value={transactionId}>
                        <img src={guardianSwitchAvatarUrl} alt="" className="size-18 rounded-full" />
                      </span>
                      <span
                        data-carry-late=""
                        className="absolute -right-1 -bottom-1 grid size-7 place-items-center rounded-full border-2 border-page bg-accent-primary text-pure-white"
                      >
                        <Icon name={IconName.SwitchArrows} size="xs" fill="currentColor" aria-hidden="true" />
                      </span>
                    </span>
                    {/* One heading for both lines, so it reads "Guardian switched to LambdaClass". */}
                    <h2
                      data-carry-late=""
                      className="flex max-w-full flex-col items-center"
                      data-testid="guardian-switch-hero"
                    >
                      <span className={HERO_EYEBROW_CLASS}>{guardianSwitchEyebrow}</span>
                      <span className={HERO_HEADLINE_CLASS}>
                        {guardianEndpointDisplayName(entry.newGuardianEndpoint, t('unknown'))}
                      </span>
                    </h2>
                    {entry.previousGuardianEndpoint && (
                      <p data-carry-late="" className={HERO_CAPTION_CLASS} data-testid="guardian-switch-from">
                        {t('guardianSwitchFrom', {
                          from: guardianEndpointDisplayName(entry.previousGuardianEndpoint, t('unknown'))
                        })}
                      </p>
                    )}
                  </>
                ) : rotationGuardianEndpoint ? (
                  <GuardianChangeSummary kind="single" endpoint={rotationGuardianEndpoint} />
                ) : (
                  <>
                    {tokenHero ? (
                      <>
                        <span className="flex" data-carry-grow="">
                          <TokenLogo
                            faucetId={entry.faucetId}
                            size="2xl"
                            className="size-18!"
                            // The receive mark from the Activity row, on the token it brought in.
                            badge={
                              <span
                                className="grid size-full place-items-center [&>div]:size-full! [&_svg]:size-3.5!"
                                data-carry="transaction-icon"
                                data-carry-value={transactionId}
                              >
                                <TransactionIcon entry={entry} size="sm" />
                              </span>
                            }
                          />
                        </span>
                        <p data-carry-late="" className={HERO_EYEBROW_CLASS}>
                          {t(sendHero ? 'youSent' : 'youReceived')}
                        </p>
                        <p
                          className={HERO_HEADLINE_CLASS}
                          data-carry="transaction-amount"
                          data-carry-value={transactionId}
                        >
                          {(sendHero ? historySummaryBadgeContent?.lhs : transactionSummaryBadgeContent?.lhs) ??
                            `${historyAmount} ${entry.token}`}
                        </p>
                      </>
                    ) : (
                      <span className="flex" data-carry="transaction-icon" data-carry-value={transactionId}>
                        <TransactionIcon entry={entry} size="lg" />
                      </span>
                    )}
                    {tokenHero ? null : isBridge ? (
                      <BridgeHeroAmounts entry={entry} now={now} />
                    ) : historySummaryBadgeContent ? (
                      <TransactionSummaryBadge {...historySummaryBadgeContent} className="mt-2" />
                    ) : (
                      <div className="mt-1 flex max-w-full items-baseline justify-center gap-2 text-center font-heading font-extrabold text-[2.5rem] leading-none">
                        {historyAmount !== undefined && <span className="text-ink">{historyAmount}</span>}
                        {entry.token && <span className="text-muted">{entry.token}</span>}
                        {/* A name claim moves no fungible asset: show the name, not an empty amount. */}
                        {entry.amount === undefined && !entry.token && entry.midenNameLabel && (
                          <span className="min-w-0 truncate text-ink">{formatMidenName(entry.midenNameLabel)}</span>
                        )}
                      </div>
                    )}
                    {approximateUsdAmount && (
                      // Under the summary badge it sits the same 8px from the badge as the status pill sits from it.
                      <p
                        data-carry-late=""
                        className={cn(
                          // Under the receive amount it reads as that amount's own caption, tucked up to it.
                          tokenHero ? HERO_CAPTION_CLASS : 'text-sm font-medium text-muted',
                          !tokenHero && historySummaryBadgeContent && !isBridge && 'mt-2'
                        )}
                      >
                        {approximateUsdAmount}
                      </p>
                    )}
                  </>
                )}
                {!tokenHero && !isGuardianSwitch && <div className="mt-2">{statusPill}</div>}
              </div>

              {/* The deposited part of an incomplete NEAR Intents deposit, the bar of the swap receipt. The hero's own
                20px is the gap above it, the 20px of the swap receipt's `mt-5`; its `mb-5` keeps that gap above the
                rule below. */}
              {oneClickDepositProgress && oneClickDepositLabel !== undefined && (
                <AmountProgress
                  className="mb-5"
                  percentage={oneClickDepositProgress.progress.value}
                  aboveZero={oneClickDepositProgress.deposited > 0n}
                  label={oneClickDepositLabel}
                  percentageText={t('swapProgressPercent', { percentage: oneClickDepositProgress.progress.text })}
                  labelId="near-intents-deposit-progress-label"
                  fillClassName="bg-tx-bridge"
                  fillTestId="near-intents-deposit-progress-fill"
                  labelTestId="near-intents-deposit-progress"
                />
              )}

              {/* Transfer Details: flush under the hero, whose own 20px is the gap above the rule. */}
              <div>
                {/* A Guardian switch's change card already closes the hero, so it takes no colored rule. */}
                <SectionDivider color={sectionDividerColor} />
                <div>
                  <DetailSection title={t(guardianOp ? 'details' : 'transferDetails')}>
                    {(tokenHero || isGuardianSwitch) && <DetailRow label={t('status')}>{statusPill}</DetailRow>}
                    <DetailRow label={t('date')}>{formatDate(entry.timestamp)}</DetailRow>

                    {/* A NEAR Intents row stores the refund address in this field, not the sender: the wallet does
                      not know which address paid the deposit. Its section below shows it as the refund address. */}
                    {sectionPolicy?.inboundBridge && entry.bridgeInSourceAddress && (
                      <DetailRow label={t('from')}>
                        <ExternalLinkValue
                          displayValue={<HashChip hash={entry.bridgeInSourceAddress} trimHash className="ml-2" />}
                          href={evmExplorerUrl(
                            getChain(entry.bridgeInSourceChainId ?? DEFAULT_CHAIN_ID),
                            'address',
                            entry.bridgeInSourceAddress
                          )}
                        />
                      </DetailRow>
                    )}

                    {entry.fee && (
                      <DetailRow label={t('networkFee')}>
                        <TokenValue faucetId={transaction?.feeFaucetId ?? configuredNativeFaucet ?? undefined}>
                          {entry.fee}
                        </TokenValue>
                      </DetailRow>
                    )}

                    {entry.externalTxId && (
                      <DetailRow label={t('txIdLabel')} data-testid="history-detail-tx-id">
                        <ExternalLinkValue
                          displayValue={<HashChip hash={entry.externalTxId} trimHash className="ml-2" />}
                          href={getExplorerTxUrl(entry.externalTxId)}
                        />
                      </DetailRow>
                    )}

                    {guardianOp && !entry.externalTxId && entry.txId && (
                      <DetailRow label={t('txIdLabel')}>
                        <HashChip hash={entry.txId} trimHash className="ml-2" />
                      </DetailRow>
                    )}

                    {/* A rotation's whole subject: the guardian above is unchanged, the key is what moved. */}
                    {entry.revokedSignerCommitment && (
                      <DetailRow label={t('deviceSignerCommitment')}>
                        <HashChip hash={entry.revokedSignerCommitment} trimHash className="ml-2" />
                      </DetailRow>
                    )}
                    {isHotKeyRotation && entry.newHotPublicKey && (
                      <DetailRow label={t('newDeviceKey')} data-testid="history-detail-new-device-key">
                        <HashChip hash={entry.newHotPublicKey} trimHash className="ml-2" />
                      </DetailRow>
                    )}

                    {fromAddress && (
                      <DetailRow label={t('from')}>
                        <ExternalLinkValue
                          displayValue={
                            <AccountDisplay address={fromAddress} account={account} allAccounts={allAccounts} />
                          }
                          href={getExplorerAccountUrl(fromAddress)}
                        />
                      </DetailRow>
                    )}

                    {toAddress && (
                      <DetailRow label={t('to')} data-testid="history-detail-to">
                        <ToDetailValue
                          isExternalDestination={
                            entry?.bridgeProvider === 'near-intents' ||
                            entry?.oneClickTracking?.direction === 'miden-to-evm'
                          }
                          address={toAddress}
                          account={account}
                          allAccounts={allAccounts}
                        />
                      </DetailRow>
                    )}

                    {/*
                    The faucet that minted the asset this row moved - the token's
                    on-chain identity, which the FAQ documents and nothing in the app
                    showed. A faucet IS an account, so it gets the same treatment as
                    From/To: a trimmed, copyable chip over the account explorer.

                    Rows with no asset (a guardian switch, a key rotation, a dApp
                    `execute`) carry no `faucetId` and render no row rather than an
                    empty one. Swaps never reach here: they take the `SwapDetail`
                    branch, which labels both of their faucets.

                    `tx.faucetId` is only the FIRST faucet of the row, so a claim
                    spanning several hands off to the per-asset card below rather
                    than naming one of them here as though it were the whole
                    transaction.
                  */}
                    {!spansMultipleAssets && entry.faucetId && (
                      <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
                        <ExternalLinkValue
                          displayValue={<HashChip hash={entry.faucetId} trimHash className="ml-2" />}
                          href={getExplorerAccountUrl(entry.faucetId)}
                        />
                      </DetailRow>
                    )}
                  </DetailSection>
                </div>
              </div>

              {/*
              Per-asset faucets, for a claim that swept up several at once.

              Accept All consumes every waiting transfer in ONE `consume`, and
              those notes can come from different faucets. The row keeps a total
              per faucet in `assetTotals`, but `tx.faucetId` is just the first of
              them - so the single Faucet ID row above would name one faucet and
              say nothing about the rest. Each asset gets its own row instead:
              the quantity and symbol it contributed on the left, the faucet that
              minted it on the right, with the same trimmed copyable chip over
              the account explorer that From/To and the single-faucet row use.
            */}
              {assetBreakdown.length > 0 && (
                <div>
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('faucetIds')}>
                      {assetBreakdown.map(part => (
                        <DetailRow key={part.faucetId} label={part.label} data-testid="history-detail-faucet-id">
                          <ExternalLinkValue
                            displayValue={<HashChip hash={part.faucetId} trimHash className="ml-2" />}
                            href={getExplorerAccountUrl(part.faucetId)}
                          />
                        </DetailRow>
                      ))}
                    </DetailSection>
                  </div>
                </div>
              )}

              {/* Smart Withdraw details (market, position owner, intent, note) */}
              {isEarnWithdraw && earnWithdraw && (
                <div>
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('earnWithdrawDetailsTitle')}>
                      {typeof earnWithdraw.marketUid === 'string' && earnWithdraw.marketUid !== '' && (
                        <DetailRow label={t('earnMarketLabel')}>
                          <span className="min-w-0 select-text truncate" title={earnWithdraw.marketUid}>
                            {earnMarketLabel(bridgeConfig, earnWithdraw.marketUid) ?? earnWithdraw.marketUid}
                          </span>
                        </DetailRow>
                      )}
                      <DetailRow label={t('positionOwnerLabel')}>
                        <ExternalLinkValue
                          displayValue={<HashChip hash={earnWithdraw.evmOwner} trimHash className="ml-2" />}
                          href={evmExplorerUrl(earnWithdrawChain, 'address', earnWithdraw.evmOwner)}
                        />
                      </DetailRow>
                      {earnWithdraw.withdrawIntentNonce && (
                        <DetailRow label={t('redeemIntentLabel')}>
                          <HashChip hash={earnWithdraw.withdrawIntentNonce} trimHash className="ml-2" />
                        </DetailRow>
                      )}
                      {earnWithdraw.evmTxHash && (
                        <DetailRow label={t('txIdLabel')}>
                          <ExternalLinkValue
                            displayValue={<HashChip hash={earnWithdraw.evmTxHash} trimHash className="ml-2" />}
                            href={evmExplorerUrl(earnWithdrawChain, 'tx', earnWithdraw.evmTxHash)}
                          />
                        </DetailRow>
                      )}
                      <DetailRow label={t('note')}>
                        <span className="select-text">
                          {earnWithdraw.midenNoteId ? (
                            <HashChip hash={earnWithdraw.midenNoteId} trimHash className="ml-2" />
                          ) : (
                            t('pending')
                          )}
                        </span>
                      </DetailRow>
                      {earnWithdraw.phase === 'failed' && earnWithdraw.error && (
                        <DetailRow label={t('error')}>
                          <span className="text-negative-ink wrap-break-word select-text">{earnWithdraw.error}</span>
                        </DetailRow>
                      )}
                    </DetailSection>
                  </div>
                </div>
              )}

              {/* Smart Deposit details (market, position owner, intent, EVM tx on the market's chain) */}
              {isEarnDeposit && earnDeposit && (
                <div>
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('earnDepositDetailsTitle')}>
                      {typeof earnDeposit.marketUid === 'string' && earnDeposit.marketUid !== '' && (
                        <DetailRow label={t('earnMarketLabel')}>
                          <span className="min-w-0 select-text truncate" title={earnDeposit.marketUid}>
                            {earnMarketLabel(bridgeConfig, earnDeposit.marketUid) ?? earnDeposit.marketUid}
                          </span>
                        </DetailRow>
                      )}
                      <DetailRow label={t('positionOwnerLabel')}>
                        <ExternalLinkValue
                          displayValue={<HashChip hash={earnDeposit.evmRecipient} trimHash className="ml-2" />}
                          href={evmExplorerUrl(earnDepositChain, 'address', earnDeposit.evmRecipient)}
                        />
                      </DetailRow>
                      {earnDeposit.intentNonce && (
                        <DetailRow label={t('depositIntentLabel')}>
                          <HashChip hash={earnDeposit.intentNonce} trimHash className="ml-2" />
                        </DetailRow>
                      )}
                      {earnDeposit.evmTxHash && (
                        <DetailRow label={t('txIdLabel')}>
                          <ExternalLinkValue
                            displayValue={<HashChip hash={earnDeposit.evmTxHash} trimHash className="ml-2" />}
                            href={evmExplorerUrl(earnDepositChain, 'tx', earnDeposit.evmTxHash)}
                          />
                        </DetailRow>
                      )}
                    </DetailSection>
                  </div>
                </div>
              )}

              {nameReceiptTxId && (
                <div className="mt-6">
                  <DetailSection title={t('midenName')}>
                    <DetailRow label={t('midenNameReceiptTransaction')}>
                      <Link to={`/history-details/${nameReceiptTxId}`} className="text-accent-tint-ink">
                        {t('view')}
                      </Link>
                    </DetailRow>
                  </DetailSection>
                </div>
              )}

              {/* Miden Name registration details (name, registry, register note, phase) */}
              {registerName && (
                <div>
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('midenName')}>
                      <DetailRow label={t('midenNameReceiptName')}>
                        <span className="select-text" data-testid="history-miden-name">
                          {formatMidenName(registerName.label)}
                        </span>
                      </DetailRow>
                      {entry.secondaryAddress && (
                        <DetailRow label={t('midenNameReceiptRegistry')}>
                          <ExternalLinkValue
                            displayValue={<HashChip hash={entry.secondaryAddress} trimHash className="ml-2" />}
                            href={getExplorerAccountUrl(entry.secondaryAddress)}
                          />
                        </DetailRow>
                      )}
                      <DetailRow label={t('midenNameReceiptNoteId')}>
                        <HashChip hash={registerName.registrationNoteId} trimHash className="ml-2" />
                      </DetailRow>
                      {registerNamePhaseKey && (
                        <DetailRow label={t('midenNameReceiptPhase')}>
                          <span data-testid="history-miden-name-phase">{t(registerNamePhaseKey)}</span>
                        </DetailRow>
                      )}
                    </DetailSection>
                  </div>
                </div>
              )}

              {/*
              Private-note delivery warning.
              A send can be legitimately Completed - the assets have left the account -
              while its note never reached the transport layer, and a private note is
              unreachable without that relayed body. Nothing else on this page can say
              so: the status pill reads the TRANSACTION, which really did land. Without
              this card the only trace was a console line.

              Shown for 'pending' as well as 'undelivered'. A row still reading
              'pending' means the wallet recorded the debt and never recorded an
              outcome - the process died mid-relay - which is no more reassuring than
              an outright failure.

              The hint follows the delivery sweep: while it is still pushing, the
              warning can clear on its own; once it has stopped for this row (its flag,
              a restored row, or a send past the retry window), only the transaction ID
              can recover the transfer.
            */}
              {(entry.noteDelivery === 'undelivered' || entry.noteDelivery === 'pending') && (
                <div>
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection
                      title={
                        entry.noteDelivery === 'undelivered'
                          ? t('noteDeliveryUndeliveredTitle')
                          : t('noteDeliveryPendingTitle')
                      }
                    >
                      {/* One child, not two: `DetailCard` draws a hairline between every child it's
                        given (`divide-y`), and the warning + the recovery hint are one body. */}
                      <div className="px-4 py-3">
                        <p
                          data-testid="history-note-delivery-warning"
                          className="text-sm font-medium text-negative-ink wrap-break-word select-text"
                        >
                          {entry.noteDelivery === 'undelivered'
                            ? t('noteDeliveryUndeliveredBody')
                            : t('noteDeliveryPendingBody')}
                        </p>
                        <p className="text-xs font-medium text-muted wrap-break-word select-text">
                          {entry.relayRetriesStopped
                            ? t('noteDeliveryRetriesStoppedHint')
                            : t('noteDeliveryRecoveryHint')}
                        </p>
                      </div>
                    </DetailSection>
                  </div>
                </div>
              )}

              {/*
              The positive counterpart: the note was consumed on chain, which is the
              only proof the sender can have that a PRIVATE note was received (the
              recipient cannot consume a body they never got).

              Deliberately no equivalent for 'relayed'. That state means the
              transport accepted the note but nothing has proven it arrived, and an
              unclaimed note is the ordinary case - a recipient who simply has not
              got round to claiming looks identical to one who never received it. A
              warning there would fire on most healthy private sends, so silence is
              the honest reading and only the two states that indicate a real
              problem warn above.
            */}
              {entry.noteDelivery === 'confirmed' && (
                <div>
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('noteDeliveryConfirmedTitle')}>
                      <p
                        data-testid="history-note-delivery-confirmed"
                        className="px-4 py-3 text-sm font-medium text-status-positive wrap-break-word select-text"
                      >
                        {t('noteDeliveryConfirmedBody')}
                      </p>
                    </DetailSection>
                  </div>
                </div>
              )}

              {/* Failure reason (persisted on `tx.error` by cancelTransaction). A deposit whose note claim failed
                shows the claim's error in its bridge section in place of the deposit's own. */}
              {(entry.status === ITransactionStatus.Failed ||
                entry.status === ITransactionStatus.Unconfirmed ||
                (isBridgeIn && entry.bridgeInPhase === 'failed')) &&
                entry.errorMessage &&
                entry.depositClaimFailed === undefined && (
                  <div>
                    <SectionDivider color={sectionDividerColor} />
                    <div>
                      {entry.bridgeInWalletReplyUnconfirmed ? (
                        <DetailSection title={t('notConfirmed')}>
                          <p className="px-4 py-3 text-sm text-muted wrap-break-word">{entry.errorMessage}</p>
                        </DetailSection>
                      ) : (
                        <TransactionFailureCard
                          errorMessage={entry.errorMessage}
                          rawErrorMessage={entry.rawErrorMessage}
                          isCancelled={entry.isCancelled}
                          isUnconfirmed={entry.isUnconfirmed}
                          hintKey={entry.notConfirmedHint}
                          report={formatErrorReport({
                            context: entry.txType,
                            error: entry.errorMessage,
                            rawError: entry.rawErrorMessage,
                            rowId: transactionId,
                            transactionId: entry.externalTxId,
                            noteIds: entry.noteId ? [entry.noteId] : undefined,
                            failedAt: entry.timestamp
                          })}
                        />
                      )}
                    </div>
                  </div>
                )}

              {/* NEAR Intents (1Click) details and open-deposit action */}
              {sectionPolicy?.oneClick && entry.oneClickTracking && (
                <div className="mb-4" data-testid="one-click-history-details">
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('oneClickDepositInstructions')}>
                      {/* An expired deposit no longer waits: 1Click refunds a late deposit. */}
                      <DetailRow label={t('oneClickProviderStatus')}>
                        {oneClickShownExpired
                          ? t('statusExpired')
                          : oneClickProviderStatus(t, entry.oneClickTracking.providerStatus)}
                      </DetailRow>
                      {/* A NEAR Intents send: what 1Click reports now, kept current by the app-root watcher. */}
                      {entry.oneClickTracking.direction === 'miden-to-evm' && (
                        <>
                          <DetailRow label={t('nearIntentsSendDeliveryStatus')}>
                            <span data-testid="near-intents-send-status">
                              {nearIntentsSendStatus(t, entry.oneClickTracking.phase)}
                            </span>
                          </DetailRow>
                          <DetailRow label={t('to')}>
                            <span className="select-text break-all" data-testid="near-intents-send-recipient">
                              {entry.oneClickTracking.request.recipient}
                            </span>
                          </DetailRow>
                        </>
                      )}
                      {entry.oneClickTracking.direction === 'evm-to-miden' &&
                        (entry.oneClickTracking.phase === 'arriving' ||
                          entry.oneClickTracking.phase === 'delivered') && (
                          <DetailRow label={t('oneClickDeliveryStatus')}>
                            {entry.oneClickTracking.phase === 'delivered'
                              ? t('oneClickStatusDelivered')
                              : t('oneClickDeliveryArriving')}
                          </DetailRow>
                        )}
                      <DetailRow label={t('oneClickNetwork')}>{entry.oneClickTracking.network}</DetailRow>
                      <DetailRow label={t('oneClickOriginNetwork')}>
                        {oneClickNetworkLabel(t, entry.oneClickTracking.originAsset.blockchain, entry.oneClickTracking)}
                      </DetailRow>
                      <DetailRow label={t('oneClickDestinationNetwork')}>
                        {oneClickNetworkLabel(
                          t,
                          entry.oneClickTracking.destinationAsset.blockchain,
                          entry.oneClickTracking
                        )}
                      </DetailRow>
                      {!oneClickShownExpired && (
                        <>
                          <DetailRow label={t('oneClickAmount')}>
                            {entry.oneClickTracking.direction === 'evm-to-miden'
                              ? formatOneClickBaseUnit(
                                  entry.oneClickTracking.statusResponse?.swapDetails.amountOut ??
                                    entry.oneClickTracking.quote.quote.amountOut,
                                  entry.oneClickTracking.destinationAsset.decimals
                                )
                              : formatOneClickBaseUnit(
                                  entry.oneClickTracking.quote.quote.amountIn,
                                  entry.oneClickTracking.originAsset.decimals
                                )}{' '}
                            {entry.oneClickTracking.direction === 'evm-to-miden'
                              ? entry.oneClickTracking.destinationAsset.symbol
                              : entry.oneClickTracking.originAsset.symbol}
                          </DetailRow>
                          <DetailRow label={t('oneClickMinimumOutput')}>
                            {formatOneClickBaseUnit(
                              entry.oneClickTracking.quote.quote.minAmountOut,
                              entry.oneClickTracking.destinationAsset.decimals
                            )}{' '}
                            {entry.oneClickTracking.destinationAsset.symbol}
                          </DetailRow>
                        </>
                      )}
                      {/* Payment instructions could prompt a duplicate or late deposit. */}
                      {!oneClickShownExpired && !oneClickKnownPayment && (
                        <DetailRow label={t('oneClickDepositAddress')}>
                          <span className="select-text break-all">{entry.oneClickTracking.depositAddress}</span>
                        </DetailRow>
                      )}
                      {!oneClickShownExpired && !oneClickKnownPayment && entry.oneClickTracking.depositMemo && (
                        <DetailRow label={t('oneClickDepositMemo')}>
                          <span className="select-text break-all">{entry.oneClickTracking.depositMemo}</span>
                        </DetailRow>
                      )}
                      {entry.oneClickTracking.statusResponse?.swapDetails.depositedAmount && (
                        <DetailRow label={t('oneClickDepositAmount')}>
                          {formatOneClickBaseUnit(
                            entry.oneClickTracking.statusResponse.swapDetails.depositedAmount,
                            entry.oneClickTracking.originAsset.decimals
                          )}{' '}
                          {entry.oneClickTracking.originAsset.symbol}
                        </DetailRow>
                      )}
                      {entry.oneClickTracking.statusResponse?.swapDetails.amountOut && (
                        <DetailRow label={t('oneClickOutputAmount')}>
                          {formatOneClickBaseUnit(
                            entry.oneClickTracking.statusResponse.swapDetails.amountOut,
                            entry.oneClickTracking.destinationAsset.decimals
                          )}{' '}
                          {entry.oneClickTracking.destinationAsset.symbol}
                        </DetailRow>
                      )}
                      {entry.oneClickTracking.statusResponse?.swapDetails.refundedAmount && (
                        <DetailRow label={t('oneClickRefundAmount')}>
                          {formatOneClickBaseUnit(
                            entry.oneClickTracking.statusResponse.swapDetails.refundedAmount,
                            entry.oneClickTracking.originAsset.decimals
                          )}{' '}
                          {entry.oneClickTracking.originAsset.symbol}
                        </DetailRow>
                      )}
                      {(entry.oneClickTracking.error ||
                        entry.oneClickTracking.statusResponse?.swapDetails.refundReason) && (
                        <DetailRow label={t('oneClickFailureReason')}>
                          {/* An expired deposit got no funds, so nothing failed: muted, not the red of a failure. */}
                          <span
                            className={classNames(
                              'wrap-break-word select-text',
                              entry.oneClickTracking.phase === 'expired' ? 'text-muted' : 'text-negative-ink'
                            )}
                          >
                            {entry.oneClickTracking.error ??
                              entry.oneClickTracking.statusResponse?.swapDetails.refundReason}
                          </span>
                        </DetailRow>
                      )}
                      {entry.oneClickTracking.direction === 'evm-to-miden' && (
                        <DetailRow label={t('nearIntentsRefundTo')}>
                          <HashChip hash={entry.oneClickTracking.request.refundTo} trimHash className="ml-2" />
                        </DetailRow>
                      )}
                      {/* The two sides of the transfer, as 1Click reports them: the deposit on the origin chain
                        and the delivery on the destination chain. */}
                      {(entry.oneClickTracking.statusResponse?.swapDetails.originChainTxHashes ?? []).map(origin => (
                        <DetailRow key={`origin-${origin.hash}`} label={t('oneClickOriginTransaction')}>
                          <ExternalLinkValue
                            displayValue={<HashChip hash={origin.hash} trimHash className="ml-2" />}
                            href={oneClickOriginTxHref(
                              entry.oneClickTracking?.originAsset.blockchain,
                              origin.hash,
                              origin.explorerUrl
                            )}
                          />
                        </DetailRow>
                      ))}
                      {(entry.oneClickTracking.statusResponse?.swapDetails.destinationChainTxHashes ?? []).map(
                        destination => (
                          <DetailRow
                            key={`destination-${destination.hash}`}
                            label={t('nearIntentsDestinationTransaction')}
                          >
                            <ExternalLinkValue
                              displayValue={<HashChip hash={destination.hash} trimHash className="ml-2" />}
                              href={oneClickDestinationTxHref(
                                entry.oneClickTracking?.destinationAsset.blockchain,
                                destination.hash,
                                destination.explorerUrl
                              )}
                            />
                          </DetailRow>
                        )
                      )}
                    </DetailSection>
                    {transaction &&
                      !transaction.restoredFromBackup &&
                      isOpenNearIntentsDeposit(entry.oneClickTracking, now) && (
                        <Button
                          data-testid="history-near-intents-deposit-button"
                          variant={ButtonVariant.Secondary}
                          title={t('nearIntentsOpenDeposit')}
                          onClick={() => navigate(`/receive/near-intents/${encodeURIComponent(transaction.id)}`)}
                          className="mt-5 w-full max-w-none"
                        />
                      )}
                  </div>
                </div>
              )}

              {sectionPolicy?.bridgeClaim && (
                <>
                  <div>
                    <SectionDivider color={sectionDividerColor} />
                  </div>
                  <BridgeClaimSection
                    entry={entry}
                    restoredFromBackup={transaction?.restoredFromBackup === true}
                    destinationTxHash={entry.usdcxBurn?.payout?.transactionHash ?? usdcxDestinationTxHash}
                    sentAmount={transaction?.amount}
                    epochReturn={epochReturn}
                  />
                </>
              )}

              {/* Inbound bridge details. A NEAR Intents row has its own section above; this one would name the
                Agglayer route and a note id that the row never has. */}
              {sectionPolicy?.inboundBridge && (
                <div className="mb-4">
                  <SectionDivider color={sectionDividerColor} />
                  {/* The steps between Pending and Confirmed of a USDCx deposit, read off the row. */}
                  {entry.bridgeInProvider === 'usdcx' && entry.bridgeInPhase && (
                    <div className="mt-5">
                      <SectionHeader size="md">{t('usdcxProgress')}</SectionHeader>
                      <UsdcxDepositSteps
                        sourceChainId={entry.bridgeInSourceChainId}
                        sourceConfig={entry.bridgeInSourceConfig}
                        phase={entry.bridgeInPhase}
                        cctp={entry.bridgeInCctp}
                        claimFailed={entry.depositClaimFailed !== undefined}
                      />
                    </div>
                  )}
                  {entry.depositClaimFailed && row && (
                    <DepositClaimFailure
                      deposit={row}
                      failure={entry.depositClaimFailed}
                      symbol={bridgeInRowDisplay(bridgeConfig, entry, now).outLabel}
                      className="mt-5"
                    />
                  )}
                  <div>
                    <DetailSection title={t('bridgeDetails')}>
                      <DetailRow label={t('route')}>
                        {(() => {
                          switch (entry.bridgeInProvider) {
                            case 'epoch':
                              return t('fastRouteLabel');
                            case 'usdcx':
                              return t('usdcxRouteLabel');
                            case 'agglayer':
                            default:
                              return t('slowRouteLabel');
                          }
                        })()}
                      </DetailRow>
                      {entry.bridgeInEvmTxHash && (
                        <DetailRow label={t('txIdLabel')}>
                          <ExternalLinkValue
                            displayValue={<HashChip hash={entry.bridgeInEvmTxHash} trimHash className="ml-2" />}
                            href={evmExplorerUrl(
                              getChain(entry.bridgeInSourceChainId ?? DEFAULT_CHAIN_ID),
                              'tx',
                              entry.bridgeInEvmTxHash
                            )}
                          />
                        </DetailRow>
                      )}
                      <DetailRow label={t('noteId')}>
                        {entry.bridgeInMidenNoteId ? (
                          <HashChip hash={entry.bridgeInMidenNoteId} trimHash className="ml-2" />
                        ) : (
                          t('pending')
                        )}
                      </DetailRow>
                    </DetailSection>
                    {/* An executor-route USDCx deposit waits for the user to execute it on Arc; the row is the
                      only place that offers it once the deposit screen is gone. */}
                    {entry.txId &&
                      entry.bridgeInProvider === 'usdcx' &&
                      (entry.bridgeInCctp !== undefined ||
                        entry.bridgeInSourceConfig?.route === 'cctp-executor' ||
                        isUsdcxExecutorSource(entry.bridgeInSourceChainId)) &&
                      entry.bridgeInPhase &&
                      !entry.restoredFromBackup && (
                        <UsdcxExecuteAction
                          txId={entry.txId}
                          sourceChainId={entry.bridgeInSourceChainId}
                          sourceConfig={entry.bridgeInSourceConfig}
                          phase={entry.bridgeInPhase}
                          cctp={entry.bridgeInCctp}
                          className="mt-4"
                        />
                      )}

                    {(() => {
                      const lockedState = lockedDepositStateOf(entry);
                      if (!entry.txId || !entry.bridgeInLockedDeposit || lockedState === undefined) return null;
                      return (
                        <EpochLockedDepositAction
                          txId={entry.txId}
                          lock={entry.bridgeInLockedDeposit}
                          state={lockedState}
                          readOnly={entry.restoredFromBackup}
                          amountLabel={[entry.bridgeInSourceAmount, entry.bridgeInSourceSymbol]
                            .filter(Boolean)
                            .join(' ')}
                          className="mt-4"
                        />
                      );
                    })()}
                  </div>
                </div>
              )}

              {/* Notes */}
              {hasNoteData && (
                <div className="mb-4">
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('notesSection')}>
                      {noteTypeLabel && (
                        <DetailRow label={t('noteTypeLabel')} data-testid="history-note-type">
                          {noteTypeLabel}
                        </DetailRow>
                      )}

                      {/* Claims list the input notes they consumed; every other type counts its outputs. */}
                      {consumedNoteIds.length > 0 ? (
                        <DetailRow label={t('consumed')}>
                          <NoteIdList noteIds={consumedNoteIds} testId="history-consumed-notes" />
                        </DetailRow>
                      ) : (
                        <DetailRow label={t('created')}>{createdCount}</DetailRow>
                      )}
                    </DetailSection>
                  </div>
                </div>
              )}
            </div>
          )}

          {transaction?.awaitingRecoverySeed && transaction.status === ITransactionStatus.Queued && (
            <div className="shrink-0 py-4">
              <Button
                title={t('recoverySeedRequiredTitle')}
                onClick={() => navigate(`/generating-transaction/${encodeURIComponent(transaction.id)}`)}
              />
            </div>
          )}

          {canCancel && (
            <div className="shrink-0 pt-3 pb-4">
              {actions.cancelError && (
                <HistoryError errorId={actions.cancelErrorId} className="mb-2 text-center text-sm text-negative-ink">
                  {actions.cancelError}
                </HistoryError>
              )}
              <Button
                data-testid="history-cancel-button"
                variant={ButtonVariant.Destructive}
                title={t('cancel')}
                isLoading={actions.isCancelling}
                disabled={actions.isCancelling}
                onClick={actions.onCancel}
                className="max-w-none"
              />
            </div>
          )}

          {isEarnWithdraw && earnWithdraw?.phase === 'failed' && !canRetry && !transaction?.restoredFromBackup && (
            <p
              data-testid="withdrawal-recovery-unavailable"
              className="shrink-0 pt-3 pb-4 text-center text-sm text-ink"
            >
              {t('withdrawalRecoveryUnavailable')}
            </p>
          )}

          {canRetry && (
            <div className="shrink-0 pt-3 pb-4">
              {heldByGuardian && <GuardianHoldNotice clearsAtSec={guardianHoldUntil} className="mb-2" />}
              {actions.retryError && (
                <HistoryError
                  errorId={actions.retryErrorId}
                  diagnostics={actions.retryErrorDiagnostics}
                  data-testid="history-retry-error"
                  className="mb-2 text-center text-sm text-negative-ink"
                >
                  {actions.retryError}
                </HistoryError>
              )}
              {maxNetworkFee && !isEarnWithdraw && !heldByGuardian && (
                // Requeues as a NEW transaction paying a NEW fee, on one tap with no
                // review step. The recorded `networkFee` row above is what the failed
                // attempt already paid, not a bound on what this retry will cost.
                <div className="mb-2 text-center text-xs text-ink">
                  {t('networkFeeMax')} · {maxNetworkFee}
                </div>
              )}
              <Button
                data-testid="history-retry-button"
                variant={ButtonVariant.Primary}
                title={t(earnRetryKind === 'allocation' ? 'retryEarnDelivery' : 'retry')}
                isLoading={actions.isRetrying}
                disabled={actions.isRetrying || heldByGuardian}
                onClick={() => actions.onRetry()}
                className="max-w-none"
              />
              {/* Only after the refusal above has been shown, so the warning is
                always read first. */}
              {acknowledgement !== null && (
                <Button
                  data-testid="history-retry-anyway-button"
                  variant={ButtonVariant.Secondary}
                  title={t('retryAnyway')}
                  isLoading={actions.isRetrying}
                  disabled={actions.isRetrying || heldByGuardian}
                  onClick={() => actions.onRetry(acknowledgement)}
                  className="mt-2 max-w-none"
                />
              )}
            </div>
          )}
        </div>
      </div>
    </PageLayout>
  );
};
