import BigNumber from 'bignumber.js';
import { format } from 'date-fns';

import type { Status } from 'components/ui/StatusBadge';
import { epochLockedDepositState, type EpochLockedDepositState } from 'lib/epoch/bridge-in-lock';
import { getDateFnsLocale } from 'lib/i18n';
import { isDisplayable } from 'lib/i18n/adaptive-precision';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import {
  IBridgedReceiveExtraInputs,
  IBridgedSendExtraInputs,
  IEarnDepositExtraInputs,
  IEarnWithdrawExtraInputs,
  IOneClickTrackingData,
  ITransaction,
  ITransactionStatus,
  ITransactionType,
  NEAR_INTENTS_NO_EVM_CHAIN_ID,
  nearIntentsSendTrackingOf
} from 'lib/miden/db/types';
import { DEFAULT_TOKEN_METADATA } from 'lib/miden/metadata';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import { getTokenMetadata } from 'lib/miden/metadata/utils';
import { isOpenRecoveredOrder } from 'lib/miden/swap/recovered-order';
import { getSwapTokenByFaucetId } from 'lib/miden/swap/tokens';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import {
  isNearIntentsDepositShownExpired,
  nearIntentsDepositHasKnownPayment,
  nearIntentsDepositShownExpiryAt
} from 'lib/one-click/expiry';
import { privateBridgeOf, type PrivateBridgeState, privateBridgeStateOf } from 'lib/private-bridge/row';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import {
  bridgeInSourceLabel,
  epochOutputIsBridgeUsdc,
  evmUsdcLabel,
  midenTokenLabel
} from 'lib/remote-config/token-labels';
import { formatAmount } from 'lib/shared/format';
import { isUsdcxPayoutConfirmed, isUsdcxPayoutDelayed, isUsdcxPayoutFailed } from 'lib/usdcx/destination-status';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';
import { DEFAULT_CHAIN_ID, getChain } from 'lib/walletconnect/config';

import { IHistoryEntry, IHistoryExtraAmount } from './IHistoryEntry';
import { swapFillProgress } from './swapFillProgress';

/**
 * Secondary asset totals of a batch consume (every faucet after the row's
 * primary `faucetId`), formatted with each faucet's own decimals/symbol. Empty
 * for single-asset claims and for legacy rows without `assetTotals`.
 */
export const resolveConsumeExtraAmounts = async (tx: ITransaction): Promise<IHistoryExtraAmount[]> => {
  if (tx.type !== 'consume' || !tx.assetTotals) return [];
  const secondary = tx.assetTotals.filter(total => total.faucetId !== tx.faucetId);
  return Promise.all(
    secondary.map(async total => {
      // Fall back rather than reject. Every entry on a history page is resolved
      // under one `Promise.all`, so letting a single unresolvable faucet throw
      // would blank the ENTIRE page — and a batch claim's secondary faucets are
      // precisely the ones the wallet has never held metadata for. Logged with
      // both ids because the fallback renders a plausible "Unknown" amount at
      // default decimals, which is indistinguishable from correct output.
      const metadata = await getTokenMetadata(total.faucetId).catch((error: unknown) => {
        console.warn(
          `Falling back to unknown-token metadata for faucet ${total.faucetId} on transaction ${tx.id}`,
          error
        );
        return DEFAULT_TOKEN_METADATA;
      });
      return {
        faucetId: total.faucetId,
        // No trustworthy scale means no honest number — name the asset only.
        // The type check covers the same ground for the value itself: these rows
        // can come from a restored file, and `formatAmount` calls `.toString()`
        // on the amount, so a null there would reject this `Promise.all` and
        // blank the whole page, while a string would render as arithmetic on
        // nonsense.
        amount:
          typeof total.amount === 'bigint' && hasKnownScale(metadata)
            ? formatAmount(total.amount, metadata.decimals)
            : undefined,
        token: metadata.symbol
      };
    })
  );
};

/**
 * The entry as shown: its token and each extra amount named by its own faucet (`midenTokenLabel`). A fetched entry keeps
 * the chain symbol, so a list labels it at render and follows the snapshot when it publishes. A swap row names each side
 * by that side's faucet; an Earn row keeps the chain symbol the Earn screens use.
 */
export const labelHistoryEntry = (snapshot: BridgeConfigSnapshot, entry: IHistoryEntry): IHistoryEntry => {
  if (entry.txType === 'swap') {
    return {
      ...entry,
      token: entry.token === undefined ? undefined : midenTokenLabel(snapshot, entry.faucetId, entry.token),
      requestedToken:
        entry.requestedToken === undefined
          ? undefined
          : midenTokenLabel(snapshot, entry.requestedFaucetId, entry.requestedToken)
    };
  }
  if (entry.txType === 'earn-withdraw' || entry.txType === 'earn-deposit') return entry;
  return {
    ...entry,
    token: entry.token === undefined ? undefined : midenTokenLabel(snapshot, entry.faucetId, entry.token),
    extraAmounts: entry.extraAmounts?.map(extra => ({
      ...extra,
      token: midenTokenLabel(snapshot, extra.faucetId, extra.token)
    }))
  };
};

/** Requested side of a swap transaction, persisted on `SwapTransaction.extraInputs`. */
interface SwapExtraInputs {
  requestedFaucetId?: string;
  requestedAmount?: bigint;
}

export interface SwapHistoryFields {
  /** Offered side, resolved against the DEX registry (correct symbol/decimals). */
  amount?: string;
  token?: string;
  /** Requested side — what the activity row shows on the right. */
  requestedAmount?: string;
  requestedToken?: string;
  /** Requested-side faucet, so a token-scoped view can tell which side it is. */
  requestedFaucetId?: string;
}

/**
 * Resolves both sides of a swap tx for history entries. The DEX token registry
 * is the source of truth for the fixed swap tokens — their faucets are usually
 * absent from wallet metadata, where `getTokenMetadata` would fall back to the
 * native asset — with wallet metadata as the fallback.
 */
export const resolveSwapHistoryFields = async (tx: ITransaction): Promise<SwapHistoryFields> => {
  const extra: SwapExtraInputs = tx.extraInputs ?? {};
  // Registry and metadata are kept in separate variables rather than collapsed
  // with `??`: the two shapes differ, and a union would force every read below
  // to re-discriminate them — which is how the scale check first went wrong,
  // testing a property (`name`) that a legitimate metadata record may omit.
  const offeredRegistry = getSwapTokenByFaucetId(tx.faucetId);
  const offeredMetadata =
    offeredRegistry === undefined && tx.faucetId ? await getTokenMetadata(tx.faucetId) : undefined;
  const requestedRegistry = getSwapTokenByFaucetId(extra.requestedFaucetId);
  const requestedMetadata =
    requestedRegistry === undefined && extra.requestedFaucetId
      ? await getTokenMetadata(extra.requestedFaucetId)
      : undefined;
  // A registry token declares its own decimals, so a registry hit is always
  // scalable. Off the registry, `getTokenMetadata` hands back the unknown-token
  // placeholder for a faucet it could not resolve, and its 6 decimals are a
  // guess — scaling by them misreports the size of the swap. Both sides are
  // still named by `token` / `requestedToken`.
  const offeredScaleIsKnown = offeredRegistry !== undefined || hasKnownScale(offeredMetadata);
  const requestedScaleIsKnown = requestedRegistry !== undefined || hasKnownScale(requestedMetadata);
  const offeredDecimals = offeredRegistry?.decimals ?? offeredMetadata?.decimals;
  const requestedDecimals = requestedRegistry?.decimals ?? requestedMetadata?.decimals;

  return {
    amount: tx.amount !== undefined && offeredScaleIsKnown ? formatAmount(tx.amount, offeredDecimals) : undefined,
    token: offeredRegistry?.symbol ?? offeredMetadata?.symbol,
    requestedAmount:
      extra.requestedAmount !== undefined && requestedScaleIsKnown
        ? formatAmount(extra.requestedAmount, requestedDecimals)
        : undefined,
    requestedToken: requestedRegistry?.symbol ?? requestedMetadata?.symbol,
    requestedFaucetId: extra.requestedFaucetId
  };
};

/**
 * Whether the wallet received this entry. A settled receive carries the `RECEIVE` icon; a claim
 * still queued or processing has none, because the pending entries History builds do not copy the
 * row's `displayIcon`, so it is recognised by its type.
 */
export const isReceiveEntry = (
  entry: Pick<IHistoryEntry, 'transactionIcon'> & { txType?: IHistoryEntry['txType'] }
): boolean =>
  entry.transactionIcon === 'RECEIVE' || (entry.transactionIcon === undefined && entry.txType === 'consume');

/**
 * Whether a note of the native asset that the native faucet sent is a faucet claim on this
 * network. Mainnet has no faucet to request funds from: its native faucet is the USDCx minter, so
 * such a note there is a bridge-in, shown as an ordinary receive. Every other network has a faucet
 * drip to show. The caller gives the network of each call, because a Developer Settings save can
 * change it without a reload.
 */
export const networkHasFaucetClaims = (network: MIDEN_NETWORK_NAME): boolean => network !== MIDEN_NETWORK_NAME.MAINNET;

export const isFaucetRequest = (
  entry: Pick<IHistoryEntry, 'transactionIcon' | 'faucetId' | 'secondaryAddress'> & {
    txType?: IHistoryEntry['txType'];
  }
): boolean => {
  if (!networkHasFaucetClaims(getEffectiveNetworkName())) return false;
  const midenFaucetId = getNativeAssetIdSync();
  if (!midenFaucetId) return false;
  return isReceiveEntry(entry) && entry.faucetId === midenFaucetId && entry.secondaryAddress === midenFaucetId;
};

export const isCompletedTransaction = (message: string): boolean => {
  return message === 'Sent' || message === 'Received' || message === 'Reclaimed' || message === 'Executed';
};

/**
 * Settlement state for a completed swap order, driving the swap row's status
 * chip and the receipt's hero pill; `undefined` renders Confirmed. Pending only
 * for an open Guardian-recovered order, and for auto-consumed orders that carry an explicit expiry (stamped since
 * settlement shipped) and have no settlement stamp yet — settled, legacy, and
 * manual-claim orders all fall through to Confirmed. A manual-claim order still
 * reads Returning funds once its expiry or Cancel is stamped, since the wallet
 * returns its unfilled offer by itself (#2635). A settledAt stamp wins over
 * reclaimedAt (a batch containing payback notes delivered funds even if the
 * order later expired).
 *
 * Shared by the list and the detail screen so one order cannot read "Pending"
 * in the list and "Confirmed" on its own receipt.
 */
export const swapSettlementOf = (tx: ITransaction): IHistoryEntry['swapSettlement'] => {
  if (tx.type !== 'swap' || tx.status !== ITransactionStatus.Completed) return undefined;
  const extra = tx.extraInputs ?? {};
  // Recovery writes Auto accept off and no expiry, so a recovered order reads open while its lineage has not closed
  // it, which is what the placing device shows (#1487), and Returning funds once this wallet's Cancel stamped it. Read
  // before the stamps: a settledAt or reclaimedAt no lineage read recorded is provisional.
  if (isOpenRecoveredOrder(tx)) return extra.expiryTriggeredAt != null ? 'reclaiming' : 'pending';
  if (extra.settledAt != null) return undefined;
  if (extra.reclaimedAt != null) return 'reclaimed';
  if (tx.recovered === true) return undefined;
  if (extra.expiryTriggeredAt != null && extra.orderId != null) return 'reclaiming';
  if (extra.autoConsume !== false && extra.orderId != null && extra.expiresAt != null) return 'pending';
  return undefined;
};

/** What a displayed Bridge or Earn amount means, which decides how it may be rounded. */
export type MoneyKind = 'receives' | 'pays' | 'typed';

/**
 * The decimal text of a stored amount. A restore keeps a row's `extraInputs` as the dump recorded
 * them, so a hand-edited backup can leave a number or a BigInt where a string is declared; any
 * other shape is not an amount.
 */
const amountText = (stored: unknown): string | undefined =>
  typeof stored === 'string' || typeof stored === 'number' || typeof stored === 'bigint' ? String(stored) : undefined;

/**
 * The one display rule for Bridge and Earn amounts. `receives` rounds down, so a screen never
 * promises more than arrives; `pays` rounds up, so it never shows less than leaves the account;
 * `typed` shows the exact decimal the user typed, without grouping, a trailing separator or
 * trailing zeros, and reads an empty or non-numeric value as 0. Rounded kinds keep at least the
 * asset's minimum decimals, expand for a small value and never pad. A non-numeric rounded value
 * (a legacy or restored string) and `undefined` pass through unchanged. A value outside the display
 * window (`DISPLAY_EXPONENT_LIMIT`) reads as non-numeric: 0 when typed, passed through when rounded.
 */
export function formatMoneyAmount(value: string, kind: MoneyKind, symbol?: string): string;
export function formatMoneyAmount(value: string | undefined, kind: MoneyKind, symbol?: string): string | undefined;
export function formatMoneyAmount(value: string | undefined, kind: MoneyKind, symbol?: string): string | undefined {
  if (value === undefined) return undefined;
  const text = amountText(value);
  if (text === undefined) return kind === 'typed' ? '0' : value;
  if (kind === 'typed') {
    const typed = new BigNumber(text.replace(/,/g, ''));
    return isDisplayable(typed) ? formatAmountDisplay(typed, { formatting: 'exact' }) : '0';
  }
  const amount = new BigNumber(text);
  if (!isDisplayable(amount)) return value;
  return formatAmountDisplay(text, { symbol, rounding: kind === 'pays' ? 'up' : 'down' });
}

/**
 * A received amount as the wallet credited it: the row's own base-unit `amount` scaled by the
 * delivered faucet, then rounded down at that asset's precision. Withheld when there is no amount or
 * the faucet's scale is a guess, since scaling by a guess misreports what arrived.
 */
export const creditedAmount = (amount: bigint | undefined, metadata: AssetMetadata | undefined): string | undefined =>
  amount !== undefined && hasKnownScale(metadata)
    ? formatMoneyAmount(formatAmount(amount, metadata?.decimals), 'receives', metadata?.symbol)
    : undefined;

/**
 * The 1Click tracking Activity reads off a stored row: a NEAR Intents receive's own, or a NEAR Intents send's
 * (`bridged-send`, or a `send` row that an older build stored) through `nearIntentsSendTrackingOf`.
 */
export const loadedActivityOneClickTracking = (tx: ITransaction): IOneClickTrackingData | undefined => {
  if (tx.type === 'bridged-receive') return (tx.extraInputs as IBridgedReceiveExtraInputs | undefined)?.oneClick;
  if (tx.type === 'bridged-send' || tx.type === 'send') return nearIntentsSendTrackingOf(tx);
  return undefined;
};

/**
 * The address Activity shows as `To` for a stored row. A bridge row has no Miden recipient, so it is the destination
 * address; a NEAR Intents send's `secondaryAccountId` is the deposit address, so it is the 1Click recipient.
 */
export const historySecondaryAddressOf = (tx: ITransaction): string | undefined => {
  const bridge = tx.type === 'bridged-send' ? (tx.extraInputs as IBridgedSendExtraInputs | undefined) : undefined;
  const tracking = nearIntentsSendTrackingOf(tx);
  return bridge?.destinationAddress ?? tracking?.request?.recipient ?? tx.secondaryAccountId;
};

/** `expired`: a NEAR Intents deposit that got no funds before its deadline. Nothing failed, so it is not `failed`. */
export type BridgeStatus = 'pending' | 'confirmed' | 'failed' | 'expired';

/**
 * A NEAR Intents deposit into Miden that got no deposit before its funding deadline. The reconciler records the
 * expiry only after its next status read, so the row also reads expired when the deadline is past now.
 */
const isNearIntentsEntryExpired = (entry: IHistoryEntry, now: number): boolean =>
  entry.txType === 'bridged-receive' &&
  entry.oneClickTracking !== undefined &&
  isNearIntentsDepositShownExpired(entry.oneClickTracking, now);

/**
 * The next time at which a row of `entries` starts to show as an expired NEAR Intents deposit, or undefined when no
 * row waits for that. A list sets one timer to this time, so it draws the Expired state at the deadline.
 */
export const nextNearIntentsEntryExpiryAt = (entries: readonly IHistoryEntry[], now: number): number | undefined => {
  let next: number | undefined;
  for (const entry of entries) {
    if (entry.txType !== 'bridged-receive' || entry.oneClickTracking === undefined) continue;
    const expiryAt = nearIntentsDepositShownExpiryAt(entry.oneClickTracking);
    if (expiryAt === undefined || expiryAt <= now) continue;
    if (next === undefined || expiryAt < next) next = expiryAt;
  }
  return next;
};

/**
 * Tell if a NEAR Intents deposit into Miden still waits for the user's deposit: 1Click saw no deposit, or saw only
 * part of it (the address still takes the rest). A recorded origin payment reads Pending. Expiry is a separate
 * rule (`isNearIntentsEntryExpired`).
 */
const awaitsNearIntentsDeposit = (entry: IHistoryEntry): boolean => {
  const tracking = entry.oneClickTracking;
  if (entry.txType !== 'bridged-receive' || tracking?.direction !== 'evm-to-miden') return false;
  if (nearIntentsDepositHasKnownPayment(tracking)) return false;
  switch (tracking.phase) {
    case 'depositing':
    case 'pending-deposit':
    case 'incomplete-deposit':
      return true;
    default:
      return false;
  }
};

const BASE_UNIT_AMOUNT = /^[0-9]{1,78}$/;

/** How much of an incomplete NEAR Intents deposit 1Click saw, in base units of the origin token. */
export interface NearIntentsDepositProgress {
  deposited: bigint;
  total: bigint;
  /** The deposited part in percent, rounded down (`swapFillProgress`). */
  progress: { value: number; text: string };
}

/**
 * The deposited part of an incomplete deposit into Miden: 1Click saw `depositedAmount` of the quote's `amountIn`.
 * Undefined for any other phase, for a row that shows as expired, and when either value is not a base-unit integer
 * or the total is zero.
 */
export const nearIntentsDepositProgressOf = (
  tracking: IOneClickTrackingData,
  now = Date.now()
): NearIntentsDepositProgress | undefined => {
  if (tracking.direction !== 'evm-to-miden' || tracking.phase !== 'incomplete-deposit') return undefined;
  if (isNearIntentsDepositShownExpired(tracking, now)) return undefined;
  const depositedText = tracking.statusResponse?.swapDetails.depositedAmount;
  const totalText = tracking.quote.quote.amountIn;
  if (depositedText === undefined || !BASE_UNIT_AMOUNT.test(depositedText) || !BASE_UNIT_AMOUNT.test(totalText))
    return undefined;
  const deposited = BigInt(depositedText);
  const total = BigInt(totalText);
  const progress = swapFillProgress(deposited, total);
  return progress === undefined ? undefined : { deposited, total, progress };
};

const outboundNearIntentsStatusOf = (entry: IHistoryEntry): BridgeStatus => {
  switch (entry.oneClickTracking?.phase) {
    case 'delivered':
      return 'confirmed';
    case 'refunded':
    case 'failed':
      return 'failed';
    case 'expired':
      return 'expired';
    default:
      return 'pending';
  }
};

export const isUnconfirmedEpochReceive = (inputs: IBridgedReceiveExtraInputs | undefined): boolean =>
  inputs?.provider === 'epoch' &&
  inputs.phase === 'failed' &&
  inputs.errorId === 'bridgeWalletReplyUnconfirmed' &&
  !inputs.evmTxHash &&
  !inputs.intentNonce &&
  !inputs.epochLockedDeposit;

/**
 * Normalize a `bridged-send` row to a single Pending/Confirmed/Failed status
 * across both routes: Agglayer derives it from the L1 claim lifecycle, Epoch from
 * the polled intent fill status.
 */
export const bridgeStatusOf = (entry: IHistoryEntry, now = Date.now()): BridgeStatus => {
  // A failed Miden transaction never created a bridge deposit. Its terminal
  // transaction status must win over the initial route metadata (Agglayer
  // rows are born with `claimStatus: pending`).
  // A private bridge has its own state, also while a failed row can still have its note on the network.
  if (entry.bridgeProvider === 'private-usdcx') return privateBridgeStatusOf(entry.privateBridge);
  if (entry.status === ITransactionStatus.Failed) return 'failed';

  if (entry.txType === 'bridged-receive') {
    // Before the phase check: the reconciler stores an expired deposit's row phase as `failed`.
    if (isNearIntentsEntryExpired(entry, now)) return 'expired';
    if (entry.bridgeInPhase === 'received' || (entry.bridgeInPhase === 'ready' && entry.bridgeInProvider !== 'usdcx'))
      return 'confirmed';
    if (entry.bridgeInPhase === 'failed') return 'failed';
    return 'pending';
  }
  if (entry.txType === 'consume' && entry.bridgeInProvider) return 'confirmed';
  if (entry.bridgeProvider === 'usdcx') {
    if (isUsdcxPayoutConfirmed(entry.usdcxBurn)) return 'confirmed';
    if (entry.usdcxBurn?.phase === 'discarded') return 'failed';
    return 'pending';
  }
  if (entry.bridgeProvider === 'agglayer') {
    if (entry.bridgeClaimStatus === 'claimed') return 'confirmed';
    if (entry.bridgeClaimStatus === 'failed') return 'failed';
    return 'pending';
  }
  if (entry.bridgeProvider === 'near-intents') return outboundNearIntentsStatusOf(entry);
  return entry.bridgeEpochStatus ?? 'pending';
};

const privateBridgeStatusOf = (state: PrivateBridgeState | undefined): BridgeStatus => {
  switch (state?.kind) {
    case 'paid':
      return 'confirmed';
    case 'not_sent':
      return 'failed';
    case 'released':
      return state.payout === 'failed' ? 'failed' : 'pending';
    default:
      return 'pending';
  }
};

/** The badge of a private bridge. `needsAttention` is the one that asks the user to do something: a take-back. */
const privateBridgeBadgeOf = (state: PrivateBridgeState | undefined): Status => {
  switch (state?.kind) {
    case 'sending':
    case 'waiting':
      return 'pending';
    case 'releasing':
      return state.stalled ? 'needsAttention' : 'inProgress';
    case 'released':
      switch (state.payout) {
        case 'delayed':
          return 'payoutDelayed';
        case 'failed':
          return 'payoutFailed';
        default:
          return 'inProgress';
      }
    case 'paid':
      return 'confirmed';
    case 'returning':
      return 'returningFunds';
    case 'taken_back':
      return 'fundsReturned';
    case 'needs_take_back':
      return 'needsAttention';
    case 'not_sent':
      return 'failed';
    default:
      return 'unconfirmed';
  }
};

/**
 * The fields of a private bridge row that differ from the generic ones. The row's own amount is all that left the
 * account; the entry shows what the user sends to the other chain. Empty for each other row.
 */
export const privateBridgeEntryFields = (
  tx: ITransaction
): Pick<IHistoryEntry, 'amount' | 'token' | 'privateBridge'> | undefined => {
  const record = privateBridgeOf(tx);
  if (record === undefined) return undefined;
  return {
    ...(record === null ? {} : { amount: formatAmount(BigInt(record.amount), USDCX_DECIMALS), token: 'USDCx' }),
    // The reconciler writes a completed take-back into the record, so the list reads no other row here.
    privateBridge: privateBridgeStateOf(tx, [])
  };
};

/** The title of a bridge row that does not read "Bridge A → B". */
export const bridgeRowTitleKey = (entry: Pick<IHistoryEntry, 'bridgeProvider'>): string | undefined => {
  switch (entry.bridgeProvider) {
    case 'usdcx':
      return 'usdcxBurnTitle';
    case 'private-usdcx':
      return 'privateBridgeTitle';
    default:
      return undefined;
  }
};

/** A USDCx row in either direction: a deposit through xReserve, or a burn. Its badge is `bridgeBadgeStatusOf`. */
export const isUsdcxBridgeEntry = (entry: Pick<IHistoryEntry, 'bridgeProvider' | 'bridgeInProvider'>): boolean =>
  entry.bridgeProvider === 'usdcx' || entry.bridgeInProvider === 'usdcx';

/** The state of an Epoch deposit in The Compact without an allocation, for a row that is not restored. */
export const lockedDepositStateOf = (
  entry: Pick<IHistoryEntry, 'bridgeInLockedDeposit' | 'bridgeInPhase'>
): EpochLockedDepositState | undefined =>
  epochLockedDepositState(entry.bridgeInLockedDeposit, entry.bridgeInPhase, false);

/** A bridge row whose badge is `bridgeBadgeStatusOf` and not the plain Pending/Confirmed/Failed status. */
export const hasOwnBridgeBadge = (entry: IHistoryEntry): boolean =>
  isUsdcxBridgeEntry(entry) ||
  entry.bridgeProvider === 'private-usdcx' ||
  entry.bridgeProvider === 'near-intents' ||
  entry.bridgeInProvider === 'near-intents' ||
  entry.bridgeInStoppedBeforeSource === true ||
  lockedDepositStateOf(entry) !== undefined;

/**
 * The badge of a bridge row. A NEAR Intents deposit whose address still waits for the deposit reads Waiting for
 * deposit. A recorded origin payment reads Pending, and an unpaid one past its deadline reads Expired. A USDCx
 * deposit stays Pending until its minted note is received. A faucet-confirmed burn must never be labeled as a
 * confirmed destination payout: it reads Confirmed once Circle confirms the withdrawal and Payout delayed after
 * 2 hours without confirmation. An Epoch deposit that is in The Compact without an allocation reads Deposit locked
 * until a retry or a withdrawal recovers it. A deposit whose note is on Miden and whose claim of it failed reads Not
 * added to balance, also after the reconciler timed it out.
 */
export function bridgeBadgeStatusOf(entry: IHistoryEntry, now = Date.now()): Status {
  if (entry.txType === 'bridged-receive' && entry.depositClaimFailed !== undefined) return 'depositClaimFailed';
  if (
    entry.txType === 'bridged-receive' &&
    (entry.bridgeInProvider === 'agglayer' || entry.bridgeInProvider === 'usdcx') &&
    entry.bridgeInPhase === 'submitting' &&
    entry.bridgeInStoppedBeforeSource &&
    !entry.restoredFromBackup &&
    entry.status !== ITransactionStatus.Failed
  )
    return 'stoppedBeforeSource';
  switch (lockedDepositStateOf(entry)) {
    case 'locked':
      return 'depositLocked';
    case 'withdrawn':
      return 'depositWithdrawn';
    default:
      break;
  }
  if (entry.bridgeProvider === 'private-usdcx') return privateBridgeBadgeOf(entry.privateBridge);
  if (entry.status === ITransactionStatus.Failed) return bridgeStatusOf(entry);
  // A NEAR Intents deposit reads Waiting for deposit, then Pending for a recorded origin payment or once 1Click
  // saw the whole deposit, then Confirmed. Expired wins, because `bridgeStatusOf` reads it first. A restored
  // row keeps the plain bridge status.
  if (!entry.restoredFromBackup && awaitsNearIntentsDeposit(entry) && bridgeStatusOf(entry, now) === 'pending')
    return 'awaitingDeposit';
  if (entry.bridgeInProvider === 'usdcx') {
    const received = entry.txType === 'consume' || entry.bridgeInPhase === 'received';
    return received ? 'completed' : bridgeStatusOf(entry, now);
  }
  if (entry.bridgeProvider !== 'usdcx' || entry.txType !== 'bridged-send') return bridgeStatusOf(entry, now);
  switch (entry.usdcxBurn?.phase) {
    case 'confirmed':
      if (isUsdcxPayoutFailed(entry.usdcxBurn)) return 'payoutFailed';
      if (isUsdcxPayoutConfirmed(entry.usdcxBurn)) return 'confirmed';
      return isUsdcxPayoutDelayed(entry.usdcxBurn, entry.bridgeSettledAt, now, entry.restoredFromBackup === true)
        ? 'payoutDelayed'
        : 'burnConfirmed';
    case 'discarded':
      return 'burnDiscarded';
    case 'consuming':
      return 'burnConsuming';
    default:
      return 'burnPending';
  }
}

export interface BridgeRowDisplay {
  inSymbol: string;
  outSymbol: string;
  /** The name each side is shown under (`midenTokenLabel`, `evmUsdcLabel`); the symbols above format the amounts. */
  inLabel: string;
  outLabel: string;
  /**
   * What the destination side receives, ready to show. Bridge-out: the stored quote rounded down,
   * or the typed send amount for a row without a quote (Slow). Bridge-in: the typed "you receive"
   * while in flight, then the credited amount rounded down once received.
   */
  outAmount?: string;
  providerLabel: string;
  network: string;
  status: BridgeStatus;
}

/**
 * Shared display fields for a `bridged-send` activity entry, so the summary row
 * (`HistoryItem`) and the full Activity row (`HistoryView` → `ActivityRow`) render
 * identically: "Bridge IN → OUT", "Via <provider> → <network>", output amount, status.
 */
export const bridgeRowDisplay = (snapshot: BridgeConfigSnapshot, entry: IHistoryEntry): BridgeRowDisplay => {
  const inSymbol = entry.token ?? '—';
  // Agglayer stores a bridge network ID separately from the EVM chain ID in its saved route.
  const destinationChainId =
    entry.bridgeProvider === 'agglayer'
      ? (entry.bridgeAgglayerRoute?.chainId ?? DEFAULT_CHAIN_ID)
      : (entry.bridgeDestinationNetwork ?? DEFAULT_CHAIN_ID);
  const network =
    entry.bridgeProvider === 'near-intents'
      ? (entry.bridgeDestinationChain?.name ??
        (entry.bridgeDestinationNetwork !== undefined && entry.bridgeDestinationNetwork !== NEAR_INTENTS_NO_EVM_CHAIN_ID
          ? (getChain(entry.bridgeDestinationNetwork)?.name ?? String(entry.bridgeDestinationNetwork))
          : '1Click'))
      : (getChain(destinationChainId)?.name ?? String(destinationChainId));
  if (entry.bridgeProvider === 'usdcx' || entry.bridgeProvider === 'private-usdcx') {
    return {
      inSymbol,
      outSymbol: inSymbol,
      inLabel: inSymbol,
      outLabel: inSymbol,
      outAmount: entry.amount?.toString(),
      providerLabel: 'Circle xReserve',
      network,
      status: bridgeStatusOf(entry)
    };
  }
  const outSymbol =
    entry.bridgeOutputSymbol ??
    entry.oneClickTracking?.destinationAsset.symbol ??
    (entry.bridgeProvider === 'agglayer' ? inSymbol : 'USDC');
  // The quote rounds down, so it never promises more than arrives; the fallback is the typed amount.
  // A NEAR Intents row's `amount` is the Miden side, so it falls back to the 1Click quote or shows none.
  const quotedOutAmount = formatMoneyAmount(entry.bridgeOutputAmount, 'receives', outSymbol);
  const nearIntentsQuote =
    entry.oneClickTracking?.direction === 'miden-to-evm' ? entry.oneClickTracking.quote.quote : undefined;
  const outAmount =
    entry.bridgeProvider === 'near-intents'
      ? (quotedOutAmount ?? formatMoneyAmount(nearIntentsQuote?.amountOutFormatted, 'receives', outSymbol))
      : (quotedOutAmount ?? entry.amount);
  const providerLabel =
    entry.bridgeProvider === 'agglayer'
      ? 'Agglayer'
      : entry.bridgeProvider === 'epoch'
        ? 'Epoch'
        : entry.bridgeProvider === 'near-intents'
          ? '1Click'
          : 'Bridge';
  // An Epoch row's EVM side takes the bridge USDC label only when the output is that token.
  const outLabel =
    entry.bridgeProvider === 'epoch' && epochOutputIsBridgeUsdc(snapshot, destinationChainId, outSymbol)
      ? evmUsdcLabel(snapshot, outSymbol)
      : outSymbol;
  return {
    inSymbol,
    outSymbol,
    inLabel: midenTokenLabel(snapshot, entry.faucetId, inSymbol),
    outLabel,
    outAmount,
    providerLabel,
    network,
    status: bridgeStatusOf(entry)
  };
};

/**
 * A stored bridge symbol that is really an EVM contract address is not shown.
 * Rows written before the fix carry the allocator's token `name`, which for
 * Sepolia USDC is the address, in place of a symbol.
 */
const symbolOrUndefined = (symbol: string | undefined): string | undefined =>
  symbol === undefined || /^0x[0-9a-fA-F]{40}$/.test(symbol) ? undefined : symbol;

/** Display name of the bridge-in route. A row with no provider predates the field and was Epoch. */
const bridgeInProviderLabel = (provider: IHistoryEntry['bridgeInProvider']): string => {
  switch (provider) {
    case 'agglayer':
      return 'Agglayer';
    case 'usdcx':
      return 'Circle xReserve';
    case 'near-intents':
      return '1Click';
    case 'epoch':
      return 'Epoch';
    case undefined:
      return 'Epoch';
    default:
      return 'Bridge';
  }
};

/** `consume` rows that claimed a bridged-in (EVM → Miden) note render as bridge rows. */
export const isBridgeInEntry = (entry: IHistoryEntry): boolean =>
  entry.txType === 'bridged-receive' || (entry.txType === 'consume' && entry.bridgeInProvider !== undefined);

/**
 * Display fields for a bridge-in `consume` entry, mirroring `bridgeRowDisplay`
 * with the direction flipped: EVM-side input token → Miden token received. The
 * row is only tagged once the consume is on-chain-final, so status is always
 * confirmed.
 */
export const bridgeInRowDisplay = (
  snapshot: BridgeConfigSnapshot,
  entry: IHistoryEntry,
  now = Date.now()
): BridgeRowDisplay => {
  const inSymbol = symbolOrUndefined(entry.bridgeInSourceSymbol) ?? 'USDC';
  const outSymbol = symbolOrUndefined(entry.bridgeInOutputSymbol) ?? entry.token ?? '—';
  const status = bridgeStatusOf(entry, now);
  // Once received (a consume row always is) the row's own amount is what was credited. In flight
  // the stored "you receive" amount is what was typed, on either route; a row without one shows its
  // own amount, which is the typed amount on Slow and the quote's tokenOut on any other route.
  const fallbackKind = entry.bridgeInProvider === 'agglayer' ? 'typed' : 'receives';
  const rowAmount =
    entry.bridgeInPhase === 'received' || entry.txType === 'consume'
      ? formatMoneyAmount(entry.amount, 'receives', outSymbol)
      : (formatMoneyAmount(entry.bridgeInOutputAmount, 'typed') ??
        formatMoneyAmount(entry.amount, fallbackKind, outSymbol));
  // An expired NEAR Intents deposit got no funds, so it shows no amount.
  const outAmount = status === 'expired' ? undefined : rowAmount;
  const providerLabel = bridgeInProviderLabel(entry.bridgeInProvider);
  const inLabel = bridgeInSourceLabel(snapshot, {
    provider: entry.bridgeInProvider,
    symbol: inSymbol,
    sourceToken: entry.bridgeInSourceToken
  });
  const outLabel = midenTokenLabel(snapshot, entry.faucetId, outSymbol);
  return {
    inSymbol,
    outSymbol,
    inLabel,
    outLabel,
    outAmount,
    providerLabel,
    network: 'Miden',
    status
  };
};

/** `earn-withdraw` rows carry a Smart Withdraw lifecycle phase. */
export const isEarnWithdrawEntry = (entry: IHistoryEntry): boolean => entry.txType === 'earn-withdraw';

/** The amount/symbol pair an `earn-withdraw` row (and its detail hero) displays. */
export interface EarnWithdrawAmountFields {
  amount?: string;
  token?: string;
}

/**
 * Whether a Smart Withdraw shows its redeemed source side rather than the credited amount: until the
 * credit lands, and on a received row that recorded no amount. The estimate prices the same side.
 */
export const earnWithdrawShowsSource = (extra: IEarnWithdrawExtraInputs, rowAmount: bigint | undefined): boolean =>
  !(extra.phase === 'received' && rowAmount !== undefined);

/**
 * Which side of a Smart Withdraw the activity shows.
 *
 * While the withdrawal is in flight (or dead) the only known figure is the
 * redeemed source side — human-decimal USDC on Sepolia, NOT the row's atomic
 * `amount`. Once the bridged note is consumed (`phase === 'received'`) the
 * consume path patches the row with the amount that actually arrived,
 * denominated in `faucetId`'s asset — so the row must switch to its own amount
 * scaled by that faucet's metadata. Both sides round down: each is what the
 * withdrawal delivers at most. The consume row is suppressed from Activity
 * (this row is the single trace), so keeping the source side would let the row
 * claim "+10 USDC" when a different amount of a different asset landed.
 */
export const earnWithdrawAmountFields = (
  extra: IEarnWithdrawExtraInputs,
  rowAmount: bigint | undefined,
  destinationMetadata: AssetMetadata | undefined
): EarnWithdrawAmountFields => {
  if (!earnWithdrawShowsSource(extra, rowAmount)) {
    return {
      // The whole point of this branch is that the received leg is denominated
      // in the DESTINATION faucet's asset, so its decimals are load-bearing. If
      // that faucet never resolved, scaling by the placeholder's guess reports a
      // withdrawal the user did not receive. The token is that faucet's own
      // symbol, a placeholder's included; the stored output symbol is the bridged
      // note's source token (the EVM side), so it never names what arrived.
      amount: creditedAmount(rowAmount, destinationMetadata),
      token: destinationMetadata?.symbol
    };
  }
  return { amount: formatMoneyAmount(extra.sourceAmount, 'receives', extra.sourceSymbol), token: extra.sourceSymbol };
};

/** Settlement state of a Smart Deposit's Sepolia lending leg (`extraInputs.epochStatus`). */
export type EarnDepositSettlement = NonNullable<IEarnDepositExtraInputs['epochStatus']>;

/**
 * An `earn-deposit` row goes database-Completed the moment the Miden collateral
 * note lands, but the leg that actually opens the lending position is
 * solver-fulfilled and tracked separately — so an unstamped/pending leg must not
 * render as Confirmed. The detail page reads the same leg through its own badge.
 */
export const earnDepositSettlementOf = (entry: IHistoryEntry): EarnDepositSettlement =>
  entry.earnDepositStatus ?? 'pending';

export const fontColorForType = (type: ITransactionType): string => {
  return type === 'send' ? 'text-send-blue' : type === 'consume' ? 'text-receive-green' : TRANSACTION_COLORS.faucet;
};

export const TRANSACTION_COLORS = {
  // The Send and Receive action colours, through the activity tokens in main.css.
  send: 'var(--tx-sent)',
  receive: 'var(--tx-received)',
  // A dusty rose distinct from Received's green and Swap's purple. The square carries a white glyph
  // (HistoryView paints `[&_path]:fill-pure-white`), so it owes WCAG 1.4.11's 3:1: the original
  // #CCA4B8 sat at 2.19:1, and this is the same hue taken down in lightness until it clears.
  // Mirrors --tx-faucet in main.css - keep both in sync; the test below is what enforces it.
  faucet: '#BA839F',
  // The slate every bridge row wears — and, since it moves no money on Miden, a
  // Guardian op too: the `--tx-bridge` token, which `HistoryView` paints as `bg-tx-bridge`.
  bridge: 'var(--tx-bridge)'
} as const;

/**
 * `isFaucetRequest` read off the transaction row instead of the history entry, for the two
 * screens that hold an `ITransaction` and never build an entry — the summary badge and the
 * receipt. The same three facts: a claim, of the native asset, whose sender is the faucet
 * itself (`secondaryAccountId` is what History copies into the entry's `secondaryAddress`).
 *
 * `nativeFaucetId` is a parameter rather than `getNativeAssetIdSync()` because those screens
 * take it from `useMidenFaucetId()`, which re-renders once discovery lands; `null` means "not
 * known yet", so the claim reads as an ordinary one until it is — the same contract the badge's
 * asset labels already follow. On Mainnet it is never a faucet mint (`networkHasFaucetClaims`).
 */
export const isFaucetMintTransaction = (
  transaction: Pick<ITransaction, 'type' | 'faucetId' | 'secondaryAccountId'> | undefined,
  nativeFaucetId: string | null
): boolean =>
  networkHasFaucetClaims(getEffectiveNetworkName()) &&
  transaction?.type === 'consume' &&
  nativeFaucetId !== null &&
  transaction.faucetId === nativeFaucetId &&
  transaction.secondaryAccountId === nativeFaucetId;

/**
 * The accent a claim wears: the colour `getTransactionIconBackgroundColor` paints that same
 * claim's glyph with, in Activity and on its detail page. A bridge-in claim takes the bridge
 * slate, a faucet mint the dusty rose; every other claim is money arriving from someone, in the
 * received green.
 *
 * The summary badge's arrow sits directly under that glyph, so it asks this instead of naming
 * the Receive action colour — which drew a green arrow beneath a rose icon on every faucet claim.
 */
export const claimAccentColor = (
  transaction: Pick<ITransaction, 'type' | 'faucetId' | 'secondaryAccountId' | 'extraInputs'> | undefined,
  nativeFaucetId: string | null
): typeof TRANSACTION_COLORS.bridge | typeof TRANSACTION_COLORS.faucet | typeof TRANSACTION_COLORS.receive => {
  if (transaction?.type === 'consume' && transaction.extraInputs?.bridgeIn) return TRANSACTION_COLORS.bridge;
  return isFaucetMintTransaction(transaction, nativeFaucetId) ? TRANSACTION_COLORS.faucet : TRANSACTION_COLORS.receive;
};

export const formatDate = (timestamp: number | string): string => {
  let date: Date;

  if (typeof timestamp === 'number') {
    date = new Date(timestamp * 1000);
  } else if (typeof timestamp === 'string') {
    const trimmed = timestamp.trim();
    const numericTimestamp = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) ? Number(trimmed) : NaN;
    if (Number.isFinite(numericTimestamp)) {
      date = new Date(numericTimestamp * 1000);
    } else {
      date = new Date(timestamp);
    }
  } else {
    return 'Invalid Date';
  }

  if (isNaN(date.getTime())) {
    return 'Invalid Date';
  }

  return format(date, 'dd MMM yyyy, HH:mm', { locale: getDateFnsLocale() });
};
