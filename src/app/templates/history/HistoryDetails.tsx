import React, { FC, useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';

import BigNumber from 'bignumber.js';
import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { guardianEndpointDisplayName } from 'app/hooks/useCurrentGuardianEndpoint';
import { useGuardianHoldUntil } from 'app/hooks/useGuardianHoldUntil';
import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { useNetworkFeeEstimate } from 'app/hooks/useNetworkFeeEstimate';
import { Icon, IconName } from 'app/icons/v2';
import PageLayout from 'app/layouts/PageLayout';
import { ACTIVITY_PENDING_PATH } from 'app/pages/activity-paths';
import { Button, ButtonVariant } from 'components/Button';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { GuardianHoldNotice } from 'components/GuardianHoldNotice';
import { PageHeader } from 'components/PageHeader';
import { swapOrderTypeOf } from 'components/SwapOrderTypeTag';
import { TokenLogo } from 'components/TokenLogo';
import { TokenValue } from 'components/TokenValue';
import { DetailRow } from 'components/ui/DetailCard';
import { PairAmounts } from 'components/ui/PairAmounts';
import { RECEIPT_CAPTION_CLASS, RECEIPT_EYEBROW_CLASS, RECEIPT_HEADLINE_CLASS } from 'components/ui/receipt-hero';
import { Spinner } from 'components/ui/Spinner';
import { StatusBadge } from 'components/ui/StatusBadge';
import { isAgglayerExitUnfindable } from 'lib/agglayer/status';
import { borrowLinkOf, borrowLoanPath } from 'lib/borrow/link';
import { earnRowChain } from 'lib/epoch/market-uid';
import { isDisplayable } from 'lib/i18n/adaptive-precision';
import { formatAmountDisplay, formatUsdDisplay } from 'lib/i18n/amount-display';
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
import { displayTransactionError, needsWithdrawalRecoveryNotice } from 'lib/miden/transaction/uncertain-burn';
import { getExplorerAccountUrl, getExplorerTxUrl } from 'lib/miden-chain/constants';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { hapticLight } from 'lib/mobile/haptics';
import { useEdgeSwipePageBack } from 'lib/mobile/useEdgeSwipeBack';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
import { isNearIntentsDepositShownExpired } from 'lib/one-click/expiry';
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
  marketDepositOf,
  nearIntentsDeliveryOutcome,
  nearIntentsOutputText
} from 'screens/generating-transaction/helper';
import {
  consumeAssetBreakdown,
  earnMarketLabel,
  TransactionSummaryBadge,
  useTransactionSummaryBadgeContent
} from 'screens/generating-transaction/TransactionSummaryBadge';
import { useTransactionRow } from 'screens/generating-transaction/useTransactionRow';
import { formatNearIntentsAmount } from 'screens/send-flow/near-intents-format';

import AddressChip from '../AddressChip';
import { BridgeClaimSection } from './BridgeClaimSection';
import { UsdcxDepositSteps } from '../EvmConnectModal/UsdcxDepositSteps';
import { UsdcxExecuteAction } from '../EvmConnectModal/UsdcxExecuteAction';
import { useDepositClaimFailure } from '../EvmConnectModal/useDepositClaimFailure';
import HashChip from '../HashChip';
import { AmountProgress } from './AmountProgress';
import { borrowEntryTitleKey } from './borrowRow';
import { BridgeTokenLogo } from './BridgeHero';
import {
  BridgeOutDetails,
  bridgeOutChain,
  bridgeOutHero,
  bridgeOutReceived,
  bridgeRoute,
  CLAIM_STATUS_LABEL
} from './BridgeOutDetails';
import { DetailSection } from './DetailSection';
import { earnDepositEyebrowKey, EarnDetails, earnWithdrawEyebrowKey, earnWithdrawRoute } from './EarnDetails';
import { guardianHistoryIcon, guardianRecoveredActionKey } from './guardianHistoryLabels';
import { GuardianSwitchMark } from './GuardianSwitchMark';
import { HashValue } from './HashValue';
import { HistoryEntryType, IHistoryEntry, midenNameActivityOf, midenNameLabelOf } from './IHistoryEntry';
import { NearIntentsDepositDetails, nearIntentsDepositHero } from './NearIntentsDepositDetails';
import { NearIntentsSendDetails, nearIntentsSendHero } from './NearIntentsSendDetails';
import { formatOneClickBaseUnit, oneClickNetworkLabel } from './one-click-details';
import { useReceiptArrival } from './receipt-flight';
import { SwapDetail } from './SwapDetail';
import { deriveSwapReceipt } from './swapReceipt';
import { swapSolverRefusalReturnsFunds } from './swapSolverPost';
import { TransactionFailureCard } from './TransactionFailureCard';
import TransactionIcon, { isGuardianOp } from './TransactionIcon';
import { TransactionRows } from './TransactionRows';
import { ExternalLinkValue, StatusPill } from './TransactionStatus';
import {
  bridgeInRowDisplay,
  bridgeRowDisplay,
  bridgeBadgeStatusOf,
  bridgeOutBadgeStatusOf,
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
import { UsdcxBurnErrorRow, UsdcxBurnRows } from './UsdcxBurnRows';
import { useEpochReturnState } from './useEpochReturnState';
import { useNearIntentsExpiryRender } from './useNearIntentsExpiryRender';
import { usePaybackClaimState } from './usePaybackClaimState';
import { useSwapSettlementNotes } from './useSwapSettlementNotes';
import { useTransactionActions } from './useTransactionActions';
import { WalletDepositDetails, walletDepositHero } from './WalletDepositDetails';
import { DepositClaimFailure } from '../EvmConnectModal/DepositClaimFailure';
import { EpochLockedDepositAction } from '../EvmConnectModal/EpochLockedDepositAction';

const NO_HISTORY_ENTRIES: readonly IHistoryEntry[] = [];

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
  // A bridge-in here is what an Earn withdrawal brought back (`walletDepositHero` has the deposits), so its source
  // side is what was redeemed, rounded down. A bridge-out's is the typed Miden-side amount, already exact. The row helpers above format the out side, as the list row
  // shows it, so it is not formatted again, and a missing one is never filled from the in side.
  // `break-all` + `min-w-0` keep an unexpectedly long value from widening the page (#752).
  const inKind = entry.bridgeInFromEarnWithdraw ? 'receives' : 'typed';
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

/** The market id of an Earn row; a restored row can lack it. */
const earnMarketUidOf = (value: unknown): string => (typeof value === 'string' ? value : '');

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
  // So does a swipe down.
  useSwipeDownToClose({ onClose: handleBack });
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
              : displayTransactionError(tx),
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
          borrow: borrowLinkOf(tx),
          bridgeProvider: bridge?.provider,
          bridgeDestinationAddress: bridge?.destinationAddress,
          bridgeDestinationNetwork: bridge?.destinationNetwork,
          bridgeDestinationChain: bridge?.destinationChain,
          bridgeAgglayerRoute: bridge?.agglayerRoute,
          bridgeEpochAllocatorUrl: bridge?.epochAllocatorUrl,
          bridgeClaimStatus: bridge?.claimStatus,
          bridgeClaimTxHash: bridge?.claimTxHash,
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
  // A plain send takes the same token hero as a receive, as its success receipt does. The line over the amount and
  // the mark on the token say how it ended.
  // Legacy NEAR Intents sends store txType === 'send' with oneClickTracking and keep the cross-chain badge.
  const sendHero =
    entry !== null &&
    entry.txType === 'send' &&
    !isBridge &&
    !sectionPolicy?.oneClick &&
    historyAmount !== undefined &&
    entry.token !== undefined;
  // Unknown and cancelled come first, as on the status pill: neither is a success or a failure.
  const outcome =
    entry === null
      ? undefined
      : entry.isUnconfirmed
        ? 'unconfirmed'
        : entry.isCancelled
          ? 'cancelled'
          : entry.status === ITransactionStatus.Completed
            ? 'completed'
            : entry.status === ITransactionStatus.Failed
              ? 'failed'
              : 'pending';
  const sendEyebrow =
    outcome === 'completed'
      ? t('youSent')
      : outcome === 'pending'
        ? t('sendInProgress')
        : outcome === 'failed'
          ? t('sendFailed')
          : outcome === 'cancelled'
            ? t('cancelled')
            : t('notConfirmed');
  // A completed send keeps every row in sight; any other folds what does not help while it waits or after it failed.
  const openSend = sendHero && outcome !== 'completed';
  // Failed is only ever a send the wallet knows did not land: any doubt reads Not confirmed (`readsAsNotConfirmed`).
  const fundsStayed = sendHero && outcome === 'failed';
  // These move no token of their own, so the headline names what changed.
  const actionHeadline =
    entry === null
      ? undefined
      : entry.txType === 'replace-hot-key'
        ? t('deviceKey')
        : entry.txType === 'update-procedure-threshold'
          ? t('securitySettings')
          : entry.txType === 'execute'
            ? // Recovery files any transaction it cannot name as this type, so it may not be an app's.
              t(entry.guardianRecovered ? 'guardianHistoryExecuted' : 'appTransaction')
            : undefined;
  const actionEyebrow =
    entry === null || actionHeadline === undefined
      ? undefined
      : outcome === 'pending'
        ? t('inProgress')
        : outcome === 'failed'
          ? t('transactionFailed')
          : outcome === 'cancelled'
            ? t('cancelled')
            : outcome === 'unconfirmed'
              ? t('notConfirmed')
              : entry.txType === 'replace-hot-key'
                ? t(entry.revokedSignerCommitment ? 'youRemovedA' : entry.hotKeyAdded ? 'youAddedA' : 'youReplacedYour')
                : entry.txType === 'update-procedure-threshold'
                  ? t('youUpdatedYour')
                  : t(entry.guardianRecovered ? 'transaction' : 'youApprovedAn');
  // An Earn deposit or withdrawal keeps one hero in every state: the line over the amount and the mark on the token say which.
  const earnMarketUid = earnMarketUidOf(earnDeposit?.marketUid ?? earnWithdraw?.marketUid);
  const earnMarket = earnMarketUid ? (earnMarketLabel(bridgeConfig, earnMarketUid) ?? earnMarketUid) : undefined;
  const isEarnRow = isEarnDeposit || isEarnWithdraw;
  const earnHero = isEarnRow && historyAmount !== undefined && entry?.token !== undefined;
  const tokenHero = receiveHero || sendHero || earnHero;
  // A send through NEAR Intents has its own rows (`NearIntentsSendDetails`), whatever its state.
  const nearIntentsSend =
    sectionPolicy?.oneClick && entry?.oneClickTracking?.direction === 'miden-to-evm'
      ? entry.oneClickTracking
      : undefined;
  // A Perps or Predictions deposit rides a bridge out too, and keeps both sides in its hero.
  const isMarketDeposit = marketDepositOf(transaction) !== undefined;
  const nearIntentsPair =
    isMarketDeposit &&
    nearIntentsSend !== undefined &&
    isBridgeOut &&
    historyAmount !== undefined &&
    entry?.token !== undefined
      ? {
          sent: `${historyAmount} ${midenTokenLabel(bridgeConfig, entry.faucetId, entry.token)}`,
          received: nearIntentsOutputText(nearIntentsSend),
          network: oneClickNetworkLabel(t, nearIntentsSend.destinationAsset.blockchain, nearIntentsSend)
        }
      : undefined;
  // A deposit through NEAR Intents has its own hero and rows too, the ones of its success page.
  const nearIntentsDeposit =
    sectionPolicy?.oneClick && entry?.oneClickTracking?.direction === 'evm-to-miden'
      ? entry.oneClickTracking
      : undefined;
  // So does a deposit from a connected wallet. What an Earn withdrawal brought back over the bridge is not one.
  const walletDeposit = entry && sectionPolicy?.inboundBridge && !entry.bridgeInFromEarnWithdraw ? entry : undefined;
  // A claim that recorded no chain names none and gets no explorer links, rather than the default one.
  const walletDepositChain =
    walletDeposit?.txType === 'bridged-receive' || walletDeposit?.bridgeInSourceChainId !== undefined
      ? getChain(walletDeposit?.bridgeInSourceChainId ?? DEFAULT_CHAIN_ID)
      : undefined;
  const walletDepositNetwork = walletDepositChain?.name;
  const walletDepositLock = walletDeposit && lockedDepositStateOf(walletDeposit);
  const walletDepositAmounts = walletDeposit && bridgeInRowDisplay(bridgeConfig, walletDeposit, now);
  // A trip of a loan rides a bridge in either direction. It keeps that hero and its rows, under its own name.
  const loanId = entry?.borrow?.loanId;
  const loanTitleKey = entry ? borrowEntryTitleKey(entry) : undefined;
  const loanTitle = loanTitleKey && t(loanTitleKey);
  const depositHero = nearIntentsDeposit
    ? nearIntentsDepositHero(t, nearIntentsDeposit, oneClickShownExpired)
    : walletDeposit &&
      walletDepositAmounts &&
      walletDepositHero(t, {
        status: walletDeposit.isUnconfirmed ? 'unconfirmed' : bridgeBadgeStatusOf(walletDeposit, now),
        arrived: walletDeposit.txType === 'consume' || walletDeposit.bridgeInPhase === 'received',
        faucetId: walletDeposit.faucetId,
        sent: { amount: walletDeposit.bridgeInSourceAmount, symbol: walletDepositAmounts.inSymbol },
        received: { amount: walletDepositAmounts.outAmount, symbol: walletDepositAmounts.outLabel },
        network: walletDepositNetwork,
        loanTitle
      });
  // Once it left Miden, and unless it came back, that hero says "You bridged". Any other state keeps its icon and pill.
  const bridgedHero =
    nearIntentsSend !== undefined &&
    entry?.status === ITransactionStatus.Completed &&
    !entry.isUnconfirmed &&
    !entry.isCancelled &&
    nearIntentsDeliveryOutcome(nearIntentsSend.phase) !== 'failed'
      ? nearIntentsPair
      : undefined;
  // Any other bridge out has the hero and the rows of its success page.
  const bridgeOut = entry && sectionPolicy?.bridgeClaim && !isMarketDeposit ? entry : undefined;
  const bridgeOutNetwork = bridgeOut && bridgeOutChain(bridgeOut);
  const bridgeOutStatus = bridgeOut
    ? (epochReturn.status ?? (bridgeOut.isUnconfirmed ? 'unconfirmed' : bridgeOutBadgeStatusOf(bridgeOut, now)))
    : nearIntentsSend && !isMarketDeposit && entry
      ? entry.isUnconfirmed
        ? 'unconfirmed'
        : // A row an older build stored as a plain send names no provider.
          bridgeOutBadgeStatusOf({ ...entry, bridgeProvider: 'near-intents' }, now)
      : undefined;
  const sentLabel = entry ? midenTokenLabel(bridgeConfig, entry.faucetId, entry.token ?? '—') : undefined;
  const outHero =
    bridgeOutStatus === undefined || sentLabel === undefined
      ? undefined
      : nearIntentsSend
        ? nearIntentsSendHero(t, nearIntentsSend, bridgeOutStatus)
        : bridgeOut &&
          bridgeOutHero(t, {
            status: bridgeOutStatus,
            faucetId: bridgeOut.faucetId,
            sent: { amount: bridgeOut.amount?.toString(), symbol: sentLabel },
            // The loan page says what arrived, so a trip to a loan shows what left Miden, as its Activity row does.
            received: loanTitle ? undefined : bridgeOutReceived(bridgeOut, bridgeOut.token ?? sentLabel),
            network: bridgeOutNetwork?.name,
            loanTitle
          });
  const bridgeHero = depositHero || outHero || undefined;
  // These heroes leave the status to the first row under them.
  const statusInRows =
    tokenHero ||
    isGuardianSwitch ||
    actionHeadline !== undefined ||
    bridgedHero !== undefined ||
    bridgeHero !== undefined;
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
    bridgeOutStatus ? (
      <StatusBadge size="md" live status={bridgeOutStatus} data-testid="history-status-pill" />
    ) : isBridge ? (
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

  const fromAccount = fromAddress && (
    <ExternalLinkValue
      displayValue={<AccountDisplay address={fromAddress} account={account} allAccounts={allAccounts} />}
      href={getExplorerAccountUrl(fromAddress)}
    />
  );
  const midenTransaction = entry?.externalTxId
    ? { hash: entry.externalTxId, href: getExplorerTxUrl(entry.externalTxId) }
    : undefined;
  // The transaction that paid out on the other chain: the solver's, the claim's or Circle's, once one is known.
  const payoutHash =
    bridgeOut?.bridgeProvider === 'usdcx'
      ? bridgeOutStatus !== 'payoutFailed'
        ? (bridgeOut.usdcxBurn?.payout?.transactionHash ?? usdcxDestinationTxHash)
        : undefined
      : (bridgeOut?.bridgeFillTxHash ?? bridgeOut?.bridgeClaimTxHash);
  const payoutChain = bridgeOut?.bridgeFillChainId ? getChain(bridgeOut.bridgeFillChainId) : bridgeOutNetwork;
  const bridgeOutTransactions = payoutHash
    ? [{ hash: payoutHash, href: evmExplorerUrl(payoutChain, 'tx', payoutHash) }]
    : undefined;
  // Under the status, what one step of the route says that the status does not.
  const bridgeOutStep = bridgeOut && (
    <>
      {bridgeOut.bridgeProvider === 'agglayer' &&
        bridgeOut.bridgeClaimStatus &&
        (bridgeOutStatus === 'inProgress' || bridgeOut.bridgeClaimStatus === 'failed') && (
          <DetailRow label={t('claimStatus')}>{t(CLAIM_STATUS_LABEL[bridgeOut.bridgeClaimStatus])}</DetailRow>
        )}
      {bridgeOut.usdcxBurn?.phase === 'confirmed' && bridgeOutStatus !== 'burnConfirmed' && (
        <DetailRow label={t('usdcxBurnTitle')}>{t('usdcxBurnConfirmed')}</DetailRow>
      )}
      {bridgeOut.usdcxBurn && <UsdcxBurnErrorRow burn={bridgeOut.usdcxBurn} />}
    </>
  );

  const noteRows = (
    <>
      {noteTypeLabel && (
        <DetailRow label={t('noteTypeLabel')} data-testid="history-note-type">
          {noteTypeLabel}
        </DetailRow>
      )}

      {/* Claims list the input notes they consumed; every other type counts its outputs. */}
      {consumedNoteIds.length > 0 ? (
        <DetailRow label={t(receiveHero ? 'notesConsumed' : 'consumed')}>
          <NoteIdList noteIds={consumedNoteIds} testId="history-consumed-notes" />
        </DetailRow>
      ) : (
        <DetailRow label={t('created')}>{createdCount}</DetailRow>
      )}
    </>
  );

  const earnFee = entry?.fee && (
    <TokenValue faucetId={transaction?.feeFaucetId ?? configuredNativeFaucet ?? undefined}>{entry.fee}</TokenValue>
  );
  // The accounts and the token behind an Earn row, first in its folded part.
  const earnAccountRows = isEarnRow && (
    <>
      {fromAddress && (
        <DetailRow label={t('from')}>
          <ExternalLinkValue
            displayValue={<AccountDisplay address={fromAddress} account={account} allAccounts={allAccounts} />}
            href={getExplorerAccountUrl(fromAddress)}
          />
        </DetailRow>
      )}
      {toAddress && (
        <DetailRow label={t('to')} data-testid="history-detail-to">
          <ToDetailValue
            isExternalDestination={false}
            address={toAddress}
            account={account}
            allAccounts={allAccounts}
          />
        </DetailRow>
      )}
      {entry.faucetId && (
        <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
          <ExternalLinkValue
            displayValue={<HashChip hash={entry.faucetId} trimHash className="ml-2" />}
            href={getExplorerAccountUrl(entry.faucetId)}
          />
        </DetailRow>
      )}
    </>
  );

  return (
    <PageLayout embedded={command} hideToolbar>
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
            feeFaucetId={transaction?.feeFaucetId}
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
            <div className="flex flex-col items-center justify-center pt-2 pb-5">
              {isGuardianSwitch ? (
                <>
                  {/* Laid out like a receive: the Guardian avatar with a switch badge, the outcome in grey,
                    the new operator as the headline and the old one under it. Its status is the first row. */}
                  <GuardianSwitchMark carryValue={transactionId} />
                  {/* One heading for both lines, so it reads "Guardian switched to LambdaClass". */}
                  <h2
                    data-carry-late=""
                    className="flex max-w-full flex-col items-center"
                    data-testid="guardian-switch-hero"
                  >
                    <span className={RECEIPT_EYEBROW_CLASS}>{guardianSwitchEyebrow}</span>
                    <span className={RECEIPT_HEADLINE_CLASS}>
                      {guardianEndpointDisplayName(entry.newGuardianEndpoint, t('unknown'))}
                    </span>
                  </h2>
                  {entry.previousGuardianEndpoint && (
                    <p data-carry-late="" className={RECEIPT_CAPTION_CLASS} data-testid="guardian-switch-from">
                      {t('guardianSwitchFrom', {
                        from: guardianEndpointDisplayName(entry.previousGuardianEndpoint, t('unknown'))
                      })}
                    </p>
                  )}
                </>
              ) : bridgedHero ? (
                <>
                  <span className="flex" data-carry-grow="">
                    <BridgeTokenLogo faucetId={entry.faucetId} />
                  </span>
                  {/* One heading for both lines, so it reads "You bridged 10 USDCX". */}
                  <h2 className="flex w-full flex-col items-center" data-testid="bridged-hero">
                    <span data-carry-late="" className={RECEIPT_EYEBROW_CLASS}>
                      {t('youBridged')}
                    </span>
                    <span className={RECEIPT_HEADLINE_CLASS}>
                      <PairAmounts from={bridgedHero.sent} to={bridgedHero.received} carryValue={transactionId} />
                    </span>
                  </h2>
                  <p data-carry-late="" className={cn(RECEIPT_CAPTION_CLASS, 'text-center')}>
                    {[t('bridgedToNetwork', { network: bridgedHero.network }), approximateUsdAmount]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </>
              ) : bridgeHero ? (
                <>
                  <span className="flex" data-carry-grow="">
                    {bridgeHero.visual}
                  </span>
                  <h2
                    className="flex w-full flex-col items-center"
                    data-testid={outHero ? 'bridged-hero' : 'deposit-hero'}
                  >
                    <span data-carry-late="" className={RECEIPT_EYEBROW_CLASS}>
                      {bridgeHero.eyebrow}
                    </span>
                    <span className={RECEIPT_HEADLINE_CLASS}>
                      <PairAmounts from={bridgeHero.amount} carryValue={transactionId} />
                    </span>
                  </h2>
                  <div data-carry-late="" className="-mt-0.5 text-center">
                    {bridgeHero.caption}
                  </div>
                </>
              ) : actionHeadline ? (
                <>
                  <span className="flex" data-carry="transaction-icon" data-carry-value={transactionId}>
                    <TransactionIcon entry={entry} size="lg" />
                  </span>
                  {/* One heading for both lines, so it reads "You replaced your Device key". */}
                  <h2 data-carry-late="" className="flex max-w-full flex-col items-center" data-testid="action-hero">
                    <span className={RECEIPT_EYEBROW_CLASS}>{actionEyebrow}</span>
                    <span className={RECEIPT_HEADLINE_CLASS}>{actionHeadline}</span>
                  </h2>
                  {historyAmount !== undefined && entry.token && (
                    <p data-carry-late="" className={RECEIPT_CAPTION_CLASS}>
                      {[`${historyAmount} ${entry.token}`, approximateUsdAmount].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </>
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
                      <p data-carry-late="" className={RECEIPT_EYEBROW_CLASS}>
                        {sendHero
                          ? sendEyebrow
                          : t(
                              earnWithdraw && earnHero
                                ? earnWithdrawEyebrowKey(earnWithdraw.phase, entry.isUnconfirmed)
                                : earnHero
                                  ? earnDepositEyebrowKey(entry.status, earnDeposit?.epochStatus)
                                  : 'youReceived'
                            )}
                      </p>
                      <p
                        className={RECEIPT_HEADLINE_CLASS}
                        data-carry="transaction-amount"
                        data-carry-value={transactionId}
                      >
                        {(sendHero || earnHero
                          ? historySummaryBadgeContent?.lhs
                          : transactionSummaryBadgeContent?.lhs) ?? `${historyAmount} ${entry.token}`}
                      </p>
                    </>
                  ) : (
                    <span className="flex" data-carry="transaction-icon" data-carry-value={transactionId}>
                      <TransactionIcon entry={entry} size="lg" />
                    </span>
                  )}
                  {tokenHero ? null : nearIntentsPair ? (
                    <p className={cn(RECEIPT_HEADLINE_CLASS, 'mt-2')}>
                      <PairAmounts from={nearIntentsPair.sent} to={nearIntentsPair.received} />
                    </p>
                  ) : isBridge ? (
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
                  {(approximateUsdAmount || (earnHero && earnMarket) || fundsStayed) && (
                    // Under the summary badge it sits the same 8px from the badge as the status pill sits from it.
                    <p
                      data-carry-late=""
                      className={cn(
                        // Under the receive amount it reads as that amount's own caption, tucked up to it.
                        tokenHero ? RECEIPT_CAPTION_CLASS : 'text-sm font-medium text-muted',
                        !tokenHero && historySummaryBadgeContent && !isBridge && 'mt-2',
                        earnHero && 'max-w-full truncate text-center'
                      )}
                    >
                      {fundsStayed
                        ? t('yourFundsHaveNotMoved')
                        : earnHero && earnMarket
                          ? [
                              t(isEarnWithdraw ? 'earnFromMarket' : 'earnInMarket', { market: earnMarket }),
                              approximateUsdAmount
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          : approximateUsdAmount}
                    </p>
                  )}
                </>
              )}
              {!statusInRows && <div className="mt-2">{statusPill}</div>}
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
                {bridgeOut ? (
                  <div className="mb-4">
                    <BridgeOutDetails
                      status={statusPill}
                      timestamp={entry.timestamp}
                      network={
                        bridgeOutNetwork
                          ? undefined
                          : (bridgeOut.bridgeDestinationNetwork ?? DEFAULT_CHAIN_ID).toString()
                      }
                      to={bridgeOut.bridgeDestinationAddress}
                      toHref={
                        bridgeOut.bridgeDestinationAddress
                          ? evmExplorerUrl(bridgeOutNetwork, 'address', bridgeOut.bridgeDestinationAddress)
                          : undefined
                      }
                      route={bridgeRoute(t, bridgeOut.bridgeProvider)}
                      fee={entry.fee}
                      feeFaucetId={transaction?.feeFaucetId ?? configuredNativeFaucet ?? undefined}
                      transaction={midenTransaction}
                      destinationTransactions={bridgeOutTransactions}
                      step={bridgeOutStep}
                      more={
                        <>
                          {approximateUsdAmount && (
                            <DetailRow label={t('tokenDetailValue')}>{approximateUsdAmount}</DetailRow>
                          )}
                          {/* In full here: the hero rounds it. */}
                          {bridgeOut.amount !== undefined && (
                            <DetailRow label={t('amountSent')} token={{ faucetId: bridgeOut.faucetId }}>
                              {`${formatMoneyAmount(bridgeOut.amount.toString(), 'typed')} ${sentLabel}`}
                            </DetailRow>
                          )}
                          {fromAccount && <DetailRow label={t('from')}>{fromAccount}</DetailRow>}
                          {bridgeOut.faucetId && (
                            <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
                              <HashValue hash={bridgeOut.faucetId} href={getExplorerAccountUrl(bridgeOut.faucetId)} />
                            </DetailRow>
                          )}
                          {bridgeOut.usdcxBurn && (
                            <UsdcxBurnRows
                              burn={bridgeOut.usdcxBurn}
                              faucetId={bridgeOut.faucetId}
                              sentAmount={transaction?.amount}
                            />
                          )}
                          {hasNoteData && noteRows}
                        </>
                      }
                    />
                  </div>
                ) : nearIntentsSend ? (
                  <div className="mb-4" data-testid="one-click-history-details">
                    <NearIntentsSendDetails
                      tracking={nearIntentsSend}
                      status={statusInRows ? statusPill : undefined}
                      timestamp={entry.timestamp}
                      fee={entry.fee}
                      feeFaucetId={transaction?.feeFaucetId ?? configuredNativeFaucet ?? undefined}
                      transaction={midenTransaction}
                      pairHero={isMarketDeposit}
                      activity={{
                        faucetId: entry.faucetId,
                        from: fromAccount,
                        value: approximateUsdAmount,
                        notes: hasNoteData && noteRows
                      }}
                    />
                    {!isMarketDeposit && nearIntentsSend.phase === 'refunded' && (
                      <p className="mt-3 text-caption text-muted">{t('nearIntentsSendRefundedDescription')}</p>
                    )}
                  </div>
                ) : nearIntentsDeposit ? (
                  <div className="mb-4" data-testid="one-click-history-details">
                    <NearIntentsDepositDetails
                      tracking={nearIntentsDeposit}
                      status={statusPill}
                      timestamp={entry.timestamp}
                      expired={oneClickShownExpired}
                      more={
                        <>
                          {approximateUsdAmount && (
                            <DetailRow label={t('tokenDetailValue')}>{approximateUsdAmount}</DetailRow>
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
                          {hasNoteData && noteRows}
                        </>
                      }
                    />
                  </div>
                ) : walletDeposit ? (
                  <div className="mb-4">
                    <WalletDepositDetails
                      status={statusPill}
                      timestamp={entry.timestamp}
                      network={walletDepositNetwork}
                      from={entry.bridgeInSourceAddress}
                      fromHref={
                        entry.bridgeInSourceAddress
                          ? evmExplorerUrl(walletDepositChain, 'address', entry.bridgeInSourceAddress)
                          : undefined
                      }
                      provider={entry.bridgeInProvider}
                      txHash={entry.bridgeInEvmTxHash}
                      txHref={
                        entry.bridgeInEvmTxHash
                          ? evmExplorerUrl(walletDepositChain, 'tx', entry.bridgeInEvmTxHash)
                          : undefined
                      }
                      more={
                        <>
                          {approximateUsdAmount && (
                            <DetailRow label={t('tokenDetailValue')}>{approximateUsdAmount}</DetailRow>
                          )}
                          {/* In full here: the hero rounds it. */}
                          {walletDepositAmounts && entry.bridgeInSourceAmount && (
                            <DetailRow label={t('oneClickDepositAmount')}>
                              <TokenValue faucetId={entry.faucetId}>
                                {`${formatMoneyAmount(entry.bridgeInSourceAmount, 'typed', walletDepositAmounts.inSymbol)} ${walletDepositAmounts.inLabel}`}
                              </TokenValue>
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
                            <DetailRow
                              label={t('nearIntentsDestinationTransaction')}
                              data-testid="history-detail-tx-id"
                            >
                              <HashValue hash={entry.externalTxId} href={getExplorerTxUrl(entry.externalTxId)} />
                            </DetailRow>
                          )}
                          {entry.faucetId && (
                            <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
                              <HashValue hash={entry.faucetId} href={getExplorerAccountUrl(entry.faucetId)} />
                            </DetailRow>
                          )}
                          <DetailRow label={t('noteId')}>
                            {entry.bridgeInMidenNoteId ? <HashValue hash={entry.bridgeInMidenNoteId} /> : t('pending')}
                          </DetailRow>
                          {hasNoteData && noteRows}
                        </>
                      }
                    />
                  </div>
                ) : isEarnDeposit && earnDeposit ? (
                  <EarnDetails
                    status={statusInRows ? statusPill : undefined}
                    timestamp={entry.timestamp}
                    market={earnMarket}
                    marketUid={earnMarketUid}
                    fee={earnFee}
                    transactionId={
                      entry.externalTxId && (
                        <ExternalLinkValue
                          displayValue={<HashChip hash={entry.externalTxId} trimHash className="ml-2" />}
                          href={getExplorerTxUrl(entry.externalTxId)}
                        />
                      )
                    }
                  >
                    {earnAccountRows}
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
                      <DetailRow label={t('earnDepositTransaction')}>
                        <ExternalLinkValue
                          displayValue={<HashChip hash={earnDeposit.evmTxHash} trimHash className="ml-2" />}
                          href={evmExplorerUrl(earnDepositChain, 'tx', earnDeposit.evmTxHash)}
                        />
                      </DetailRow>
                    )}
                    {hasNoteData && noteRows}
                  </EarnDetails>
                ) : isEarnWithdraw && earnWithdraw ? (
                  <EarnDetails
                    status={statusInRows ? statusPill : undefined}
                    error={earnWithdraw.phase === 'failed' ? earnWithdraw.error : undefined}
                    timestamp={entry.timestamp}
                    market={earnMarket}
                    marketUid={earnMarketUid}
                    withdrawn={
                      // Until the credit lands the hero already shows this side.
                      !earnWithdrawShowsSource(earnWithdraw, transaction?.amount) && (
                        <TokenValue faucetId={undefined}>
                          {`${formatMoneyAmount(earnWithdraw.sourceAmount, 'receives', earnWithdraw.sourceSymbol)} ${earnWithdraw.sourceSymbol}`}
                        </TokenValue>
                      )
                    }
                    route={earnWithdrawRoute(earnWithdraw.marketUid)}
                    fee={earnFee}
                    transactionId={
                      earnWithdraw.evmTxHash ? (
                        <ExternalLinkValue
                          displayValue={<HashChip hash={earnWithdraw.evmTxHash} trimHash className="ml-2" />}
                          href={evmExplorerUrl(earnWithdrawChain, 'tx', earnWithdraw.evmTxHash)}
                        />
                      ) : undefined
                    }
                  >
                    {earnAccountRows}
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
                    <DetailRow label={t('note')}>
                      <span className="select-text">
                        {earnWithdraw.midenNoteId ? (
                          <HashChip hash={earnWithdraw.midenNoteId} trimHash className="ml-2" />
                        ) : (
                          t('pending')
                        )}
                      </span>
                    </DetailRow>
                    {hasNoteData && noteRows}
                  </EarnDetails>
                ) : receiveHero ? (
                  <TransactionRows
                    status={statusPill}
                    timestamp={entry.timestamp}
                    from={
                      fromAddress && (
                        <ExternalLinkValue
                          displayValue={
                            <AccountDisplay address={fromAddress} account={account} allAccounts={allAccounts} />
                          }
                          href={getExplorerAccountUrl(fromAddress)}
                        />
                      )
                    }
                    fee={entry.fee}
                    feeFaucetId={transaction?.feeFaucetId ?? configuredNativeFaucet ?? undefined}
                    transactionId={
                      entry.externalTxId && (
                        <HashValue hash={entry.externalTxId} href={getExplorerTxUrl(entry.externalTxId)} />
                      )
                    }
                    more={
                      (entry.faucetId || hasNoteData) && (
                        <>
                          {entry.faucetId && (
                            <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
                              <HashValue hash={entry.faucetId} href={getExplorerAccountUrl(entry.faucetId)} />
                            </DetailRow>
                          )}
                          {hasNoteData && noteRows}
                        </>
                      )
                    }
                  />
                ) : openSend || actionHeadline ? (
                  <TransactionRows
                    title={guardianOp ? t('details') : undefined}
                    status={statusPill}
                    timestamp={entry.timestamp}
                    from={!openSend && fromAccount}
                    to={
                      toAddress && (
                        <ToDetailValue
                          isExternalDestination={
                            entry.bridgeProvider === 'near-intents' ||
                            entry.oneClickTracking?.direction === 'miden-to-evm'
                          }
                          address={toAddress}
                          account={account}
                          allAccounts={allAccounts}
                        />
                      )
                    }
                    fee={entry.fee}
                    feeFaucetId={transaction?.feeFaucetId ?? configuredNativeFaucet ?? undefined}
                    transactionId={
                      entry.externalTxId ? (
                        <HashValue hash={entry.externalTxId} href={getExplorerTxUrl(entry.externalTxId)} />
                      ) : (
                        guardianOp && entry.txId && <HashValue hash={entry.txId} />
                      )
                    }
                    more={
                      (openSend || entry.faucetId || hasNoteData) && (
                        <>
                          {openSend && approximateUsdAmount && (
                            <DetailRow label={t('tokenDetailValue')}>{approximateUsdAmount}</DetailRow>
                          )}
                          {openSend && fromAccount && <DetailRow label={t('from')}>{fromAccount}</DetailRow>}
                          {!spansMultipleAssets && entry.faucetId && (
                            <DetailRow label={t('faucetId')} data-testid="history-detail-faucet-id">
                              <HashValue hash={entry.faucetId} href={getExplorerAccountUrl(entry.faucetId)} />
                            </DetailRow>
                          )}
                          {hasNoteData && noteRows}
                        </>
                      )
                    }
                  >
                    {rotationGuardianEndpoint && (
                      <DetailRow label={t('guardianBadge')} data-testid="history-detail-guardian">
                        {guardianEndpointDisplayName(rotationGuardianEndpoint, t('unknown'))}
                      </DetailRow>
                    )}
                    {/* A rotation's whole subject: the Guardian is unchanged, the key is what moved. */}
                    {entry.revokedSignerCommitment && (
                      <DetailRow label={t('deviceSignerCommitment')}>
                        <HashValue hash={entry.revokedSignerCommitment} />
                      </DetailRow>
                    )}
                    {isHotKeyRotation && entry.newHotPublicKey && (
                      <DetailRow label={t('newDeviceKey')} data-testid="history-detail-new-device-key">
                        <HashValue hash={entry.newHotPublicKey} />
                      </DetailRow>
                    )}
                  </TransactionRows>
                ) : (
                  <DetailSection title={t(guardianOp ? 'details' : 'transferDetails')}>
                    {statusInRows && <DetailRow label={t('status')}>{statusPill}</DetailRow>}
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
                )}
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

            {/* Reopens the deposit page of an address that still takes money. */}
            {nearIntentsDeposit &&
              transaction &&
              !transaction.restoredFromBackup &&
              isOpenNearIntentsDeposit(nearIntentsDeposit, now) && (
                <Button
                  data-testid="history-near-intents-deposit-button"
                  variant={ButtonVariant.Secondary}
                  title={t('nearIntentsOpenDeposit')}
                  onClick={() => navigate(`/receive/near-intents/${encodeURIComponent(transaction.id)}`)}
                  className="mb-4 w-full max-w-none"
                />
              )}

            {loanId && (
              <Button
                data-testid="history-borrow-loan-button"
                variant={ButtonVariant.Secondary}
                title={t('borrowViewLoan')}
                onClick={() => navigate(borrowLoanPath(loanId))}
                className="mb-4 w-full max-w-none"
              />
            )}

            {sectionPolicy?.bridgeClaim && (
              <>
                {!bridgeOut && (
                  <div>
                    <SectionDivider color={sectionDividerColor} />
                  </div>
                )}
                <BridgeClaimSection
                  entry={entry}
                  actionsOnly={bridgeOut !== undefined}
                  restoredFromBackup={transaction?.restoredFromBackup === true}
                  destinationTxHash={entry.usdcxBurn?.payout?.transactionHash ?? usdcxDestinationTxHash}
                  sentAmount={transaction?.amount}
                  epochReturn={epochReturn}
                />
              </>
            )}

            {/* What a USDCx deposit needs from the user, then the steps between Pending and Completed, read off the row. */}
            {walletDeposit?.bridgeInProvider === 'usdcx' && (
              <div className="mb-4">
                {entry.depositClaimFailed && row && (
                  <DepositClaimFailure
                    deposit={row}
                    failure={entry.depositClaimFailed}
                    symbol={bridgeInRowDisplay(bridgeConfig, entry, now).outLabel}
                    className="mb-5"
                  />
                )}
                {/* An executor-route deposit can wait for the user to execute it on Arc; the row is the only place
                  that offers it once the deposit screen is gone. The loan page does the steps of a loan. */}
                {loanId === undefined &&
                  entry.txId &&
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
                      className="mb-5"
                    />
                  )}
                {loanId === undefined && entry.bridgeInPhase && (
                  <>
                    <SectionDivider color={sectionDividerColor} />
                    <UsdcxDepositSteps
                      sourceChainId={entry.bridgeInSourceChainId}
                      sourceConfig={entry.bridgeInSourceConfig}
                      phase={entry.bridgeInPhase}
                      cctp={entry.bridgeInCctp}
                      claimFailed={entry.depositClaimFailed !== undefined}
                      className="mt-5"
                    />
                  </>
                )}
              </div>
            )}

            {/* A Fast deposit that is still in The Compact: retry it or take it back. The sponsor of a loan's deposit is
              the loan address, which a connected wallet cannot sign for. */}
            {loanId === undefined &&
              walletDeposit?.txId &&
              walletDeposit.bridgeInLockedDeposit &&
              walletDepositLock !== undefined && (
                <EpochLockedDepositAction
                  txId={walletDeposit.txId}
                  lock={walletDeposit.bridgeInLockedDeposit}
                  state={walletDepositLock}
                  readOnly={walletDeposit.restoredFromBackup}
                  amountLabel={[walletDeposit.bridgeInSourceAmount, walletDeposit.bridgeInSourceSymbol]
                    .filter(Boolean)
                    .join(' ')}
                  className="mb-4"
                />
              )}

            {/* The bridge an Earn withdrawal came back over. A deposit has its own rows above. */}
            {sectionPolicy?.inboundBridge && !walletDeposit && (
              <div className="mb-4">
                <SectionDivider color={sectionDividerColor} />
                <div>
                  <DetailSection title={t('bridgeDetails')}>
                    <DetailRow label={t('route')}>
                      {(() => {
                        switch (entry.bridgeInProvider) {
                          case 'epoch':
                            return t('fastRouteLabel');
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
                </div>
              </div>
            )}

            {/* Notes */}
            {hasNoteData &&
              !bridgeOut &&
              !nearIntentsSend &&
              !nearIntentsDeposit &&
              !walletDeposit &&
              !isEarnRow &&
              !receiveHero &&
              !openSend &&
              !actionHeadline && (
                <div className="mb-4">
                  <SectionDivider color={sectionDividerColor} />
                  <div>
                    <DetailSection title={t('notesSection')}>{noteRows}</DetailSection>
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

        {((isEarnWithdraw && earnWithdraw?.phase === 'failed') || needsWithdrawalRecoveryNotice(transaction)) &&
          !canRetry &&
          !transaction?.restoredFromBackup && (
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
    </PageLayout>
  );
};
