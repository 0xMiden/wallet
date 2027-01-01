import React, { FC, ReactNode, useMemo } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { claimAccentColor, TRANSACTION_COLORS } from 'app/templates/history/transactionUtils';
import { TokenAmount } from 'components/ui/TokenAmount';
import { borrowLinkOf } from 'lib/borrow/link';
import { EARN_LENDER_FAMILY_NAMES, earnLenderFamily } from 'lib/epoch/pools';
import { AmountRounding, formatAmountDisplay } from 'lib/i18n/amount-display';
import { GC_DECIMALS } from 'lib/miden/arcade/gc-sale';
import { IRegisterNameExtraInputs, ITransaction } from 'lib/miden/db/types';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { AssetMetadata } from 'lib/miden/metadata/types';
import { MIDEN_NAME_PAYMENT_METADATA } from 'lib/miden/name/config';
import { formatMidenName } from 'lib/miden/name/encoding';
import { getSwapTokenByFaucetId, normalizedFaucetId } from 'lib/miden/swap/tokens';
import type { MidenUsdc } from 'lib/remote-config/e2e-overrides';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectEarnVault, selectMidenUsdc } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import { USDCX_DECIMALS } from 'lib/usdcx/protocol';
import { truncateAddress } from 'utils/string';

import {
  formatMarketDepositUsdcx,
  marketDepositOf,
  nearIntentsOutputText,
  nearIntentsSendTracking,
  nearIntentsSentText
} from './helper';

export interface TransactionSummaryBadgeProps {
  /** Rendered before the separator. */
  lhs?: ReactNode;
  /** Rendered after the separator. */
  rhs?: ReactNode;
  /** Applied to the pill root; lets the caller own outer spacing so the badge can render `null` without leaving a gap. */
  className?: string;
  /**
   * Glyph rendered between `lhs` and `rhs`. Defaults to the horizontal arrow
   * (tinted by `fillForArrow`); pass a node to override — e.g. the up-arrow used
   * when opening an earn position.
   */
  separator?: ReactNode;
  /**
   * Tints the default horizontal arrow with the transaction's own Activity colour (send by default, received green
   * or faucet rose, swap purple, bridge and earn slate), which can differ from the page's flow accent. Ignored when
   * `separator` is provided.
   */
  fillForArrow?: ArrowFill;
}

export interface TransactionSummaryBadgeContent {
  lhs: ReactNode;
  rhs: ReactNode;
  separator?: ReactNode;
  fillForArrow?: ArrowFill;
}

export const ARROW_INK = {
  'var(--action-send)': 'var(--accent-send-on)',
  'var(--tx-sent)': 'var(--accent-send-on)',
  'var(--accent-send)': 'var(--accent-send-on)',
  'var(--action-receive)': 'var(--accent-receive-on)',
  'var(--tx-received)': 'var(--accent-receive-on)',
  'var(--accent-receive)': 'var(--accent-receive-on)',
  'var(--action-swap)': 'var(--accent-swap-on)',
  'var(--tx-swap)': 'var(--accent-swap-on)',
  'var(--accent-swap)': 'var(--accent-swap-on)',
  'var(--action-perps)': 'var(--accent-perps-on)',
  'var(--tx-perps)': 'var(--accent-perps-on)',
  'var(--accent-perps)': 'var(--accent-perps-on)',
  'var(--action-predictions)': 'var(--accent-predictions-on)',
  'var(--tx-predictions)': 'var(--accent-predictions-on)',
  'var(--accent-predictions)': 'var(--accent-predictions-on)',
  'var(--tx-faucet)': '#191919',
  '#BA839F': '#191919',
  '#ba839f': '#191919',
  // Explicit, not merely the fallback: the bridge/guardian slate and the earn action colour all
  // hold white at 4.5:1 or better, but a spelling this table has not seen must not read as "safe"
  // by accident.
  'var(--tx-bridge)': '#ffffff',
  'var(--tx-earn)': '#ffffff',
  'var(--action-earn)': '#ffffff',
  'var(--accent-earn)': '#ffffff',
  'var(--tx-borrow)': '#ffffff'
} as const satisfies Record<string, string>;

/** A fill the badge has an arrow ink for; any other fill is a compile error, not an unreadable arrow. */
export type ArrowFill = keyof typeof ARROW_INK;

/**
 * The arrow's ink for a badge fill. Derived here rather than passed beside the fill so every caller,
 * present and future, gets a readable arrow: every alias of send, receive and swap maps to that
 * flow's on-colour, and the faucet rose and the slate fills map to their fixed ink. A fill this
 * table has not seen does not compile.
 */
export const arrowInkFor = (fill: ArrowFill = 'var(--tx-sent)'): string => ARROW_INK[fill];

/**
 * Default separator - the horizontal arrow, tinted by `fill` and stroked in `arrowInkFor(fill)`. It
 * defaults to the send activity token rather than a literal: this was a third copy of the send hue
 * and it was left behind when the activity tokens moved, so the detail hero showed one transaction
 * in two shades.
 */
const HorizontalArrowGlyph: FC<{ fill?: ArrowFill }> = ({ fill }) => {
  const ink = arrowInkFor(fill);
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect width="24" height="24" rx="12" style={{ fill: fill ?? 'var(--tx-sent)' }} />
      <path d="M6.22266 12.0889H16.5071" stroke={ink} stroke-width="2.20995" stroke-linecap="round" />
      <path
        d="M14.6582 9.77832L17.0849 12.0894L14.6582 14.4006"
        stroke={ink}
        stroke-width="2.20995"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
};

/** Separator used when opening an earn position: an up "↑" arrow in the Earn action colour, whose slate
 * holds white at 4.58:1 in both themes. */
export const EarnDepositArrowGlyph: FC = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect width="24" height="24" rx="12" style={{ fill: 'var(--tx-earn)' }} />
    <path d="M11.6523 17.5195L11.6523 7.23506" stroke="white" stroke-width="2.20995" stroke-linecap="round" />
    <path
      d="M9.3418 9.08398L11.6529 6.65731L13.964 9.08398"
      stroke="white"
      stroke-width="2.20995"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
);

/**
 * Dynamic one-line summary pill shown under the "Generating transaction"
 * title.
 */
export const TransactionSummaryBadge: FC<TransactionSummaryBadgeProps> = ({
  lhs,
  rhs,
  className,
  separator,
  fillForArrow
}) => {
  if (lhs === null || lhs === undefined || lhs === false || rhs === null || rhs === undefined || rhs === false) {
    return null;
  }

  return (
    // The OUTER row deliberately does not wrap. `lhs → rhs` is the pill's whole
    // grammar, and letting the three siblings wrap as units breaks every
    // one-line variant — a send at the 360px popup would put the amount and the
    // recipient on separate lines with the arrow stranded between them.
    //
    // Only `lhs` wraps internally, because only it is unbounded: a batch claim
    // lists every asset it swept up. Both of this pill's ancestors hide
    // overflow, so the old `shrink-0 whitespace-nowrap` simply dropped the tail
    // — and the activity row's "+N more" pointed here for a full list this could
    // not show. The arrow stays vertically centred, so on a wrapped claim it
    // reads as "this whole list → Consumed".
    <div
      className={classNames(
        'flex w-full items-center justify-center gap-2 rounded-2xl bg-fill px-4 py-4 text-base',
        className
      )}
    >
      <div className="flex min-w-0 flex-wrap justify-center font-heading items-center gap-1.5 font-extrabold text-ink text-xl dark:text-pure-white [overflow-wrap:anywhere]">
        {lhs}
      </div>
      <span className="shrink-0" aria-hidden="true">
        {separator ?? <HorizontalArrowGlyph fill={fillForArrow} />}
      </span>
      <div className="flex min-w-0 items-center gap-2 font-bold text-ink text-xl font-heading dark:text-pure-white [overflow-wrap:anywhere]">
        {rhs}
      </div>
    </div>
  );
};

interface ResolvedAsset {
  symbol: string;
  decimals?: number;
  /**
   * False when `decimals` is the unknown-token placeholder's guess rather than
   * a figure the faucet reported. `formatAmount` falls back to MIDEN's 6 for an
   * absent `decimals`, so a caller cannot tell "unknown" from "6" by that field
   * alone — it has to ask this one.
   */
  scaleIsKnown: boolean;
}

/**
 * Two-tone swap-side amount — dark amount immediately followed by the grey
 * symbol (".15ETH"), matching the mock's logo-less pill.
 */
// `amount` is absent when the faucet's scale is a guess: the side is named
// without a quantity rather than shown at an invented one.
const SwapAmountText: FC<{ amount?: bigint; decimals?: number; symbol: string; rounding: AmountRounding }> = ({
  amount,
  decimals,
  symbol,
  rounding
}) => (
  <span className="min-w-0 truncate whitespace-nowrap text-2xl font-extrabold">
    {amount !== undefined && decimals !== undefined ? (
      <TokenAmount
        amount={amount}
        decimals={decimals}
        symbol={symbol}
        rounding={rounding}
        className="text-ink"
        symbolClassName="text-muted"
      />
    ) : (
      <span className="text-muted">{symbol}</span>
    )}
  </span>
);

/**
 * Resolve a swap-side faucet to a display symbol/decimals. The DEX token
 * registry is the source of truth for the fixed swap tokens (whose faucets may
 * not be present in `assetsMetadata`); fall back to wallet metadata, then to
 * the native asset.
 */
export const resolveSwapAsset = (
  faucetId: string | undefined,
  assetsMetadata: Record<string, AssetMetadata> | undefined,
  nativeFaucetId: string | null
): ResolvedAsset => {
  const swapToken = getSwapTokenByFaucetId(faucetId);
  // Resolved rather than read straight from the store: an off-registry faucet
  // the store has never resolved must come back as the placeholder, so the
  // scale check below sees a record that admits its 6 is a guess.
  const metadata = resolveDisplayMetadata(faucetId, assetsMetadata, nativeFaucetId);
  return {
    symbol: swapToken?.symbol ?? metadata.symbol,
    // A registry token states its own decimals. Off the registry, only metadata
    // the wallet actually resolved may be scaled by — the unknown-token
    // placeholder's 6 is a guess, and `undefined` here withholds the quantity
    // rather than inventing one.
    decimals: swapToken?.decimals ?? (hasKnownScale(metadata) ? metadata.decimals : undefined),
    scaleIsKnown: swapToken !== undefined || hasKnownScale(metadata)
  };
};

/** One faucet of a claim, with the asset and quantity that faucet contributed. */
export interface ConsumeAssetPart {
  /** The faucet that minted this asset — an account id, linkable on the explorer. */
  faucetId: string;
  /** `"20 A"`, or the symbol alone when the faucet has no trustworthy scale. */
  label: string;
}

/**
 * A claim's assets, one entry per faucet swept up, each carrying the faucet that
 * minted it and its formatted `"20 A"` label.
 *
 * Shared by the in-progress badge, the success receipt and the transaction
 * detail page because all three render the SAME claim: the receipt replaces the
 * badge once the row completes, and the detail page is where the user opens it
 * afterwards. Deriving them separately is what let the receipt silently drop
 * every secondary asset and label an unresolved faucet MIDEN while the badge
 * called it Unknown.
 *
 * A batch claim sums per faucet (`assetTotals`); legacy rows without it fall
 * back to the first faucet's `amount`/`faucetId`. Empty when the row carries no
 * amount at all, which callers should render as no summary rather than a blank.
 *
 * `nativeFaucetId` is passed in rather than read here: the synchronous accessor
 * returns `null` until discovery lands and firing it from inside this function
 * gave no way to re-render afterwards, so a claim of the native asset kept the
 * `Unknown` label for the life of the screen while the activity row — which
 * awaits the id — called the same claim MIDEN. Callers pass `useMidenFaucetId()`,
 * which re-renders when the id arrives. `null` means "not yet known", so the
 * native branch simply does not match until it is.
 */
export const consumeAssetBreakdown = (
  bridgeConfig: BridgeConfigSnapshot,
  transaction: ITransaction,
  assetsMetadata: Record<string, AssetMetadata> | undefined,
  nativeFaucetId: string | null
): ConsumeAssetPart[] => {
  // An Arcade GC purchase knows its scale from the sale (6 decimals) and its quantity from the quote the row
  // carries, so it is never Unknown for want of metadata the wallet gets only once it holds the token.
  const gcPurchase = transaction.type === 'consume' ? transaction.extraInputs?.gcPurchase : undefined;
  if (gcPurchase) {
    return [
      {
        faucetId: gcPurchase.gcFaucetId,
        label: `${formatAmountDisplay(BigInt(gcPurchase.expectedAmount), { decimals: GC_DECIMALS, rounding: 'down' })} GC`
      }
    ];
  }
  const totals =
    transaction.assetTotals && transaction.assetTotals.length > 0
      ? transaction.assetTotals
      : transaction.amount !== undefined && transaction.faucetId
        ? [{ faucetId: transaction.faucetId, amount: transaction.amount }]
        : [];

  return totals.map(total => {
    // Mirrors `getTokenMetadata`, which the activity row for this same claim
    // goes through: an unresolved NON-native faucet is Unknown, not MIDEN.
    // Labelling it MIDEN would name a foreign token after the native one —
    // and a batch claim's secondary faucets are exactly the ones the wallet
    // has no metadata for, since it has never held them.
    const resolved = resolveDisplayMetadata(total.faucetId, assetsMetadata, nativeFaucetId);
    // No trustworthy scale means no honest way to convert this faucet's base
    // units — the unknown-token placeholder's 6 is a guess, not a fact, and
    // using it renders an 18-decimal token 10^12 too large. Name the asset and
    // withhold the quantity until real metadata resolves. Checked on the
    // resolved record rather than the placeholder's identity because the
    // placeholder is cached, and a stored copy is never `===` the constant.
    const symbol = midenTokenLabel(bridgeConfig, total.faucetId, resolved.symbol);
    const label = hasKnownScale(resolved)
      ? `${formatAmountDisplay(total.amount, {
          decimals: resolved.decimals,
          symbol: resolved.symbol,
          rounding: 'down'
        })} ${symbol}`
      : symbol;
    return { faucetId: total.faucetId, label };
  });
};

/** The same claim as `["20 A", "10 B"]`, for the one-line badge and receipt summaries. */
export const formatConsumeAssetParts = (
  bridgeConfig: BridgeConfigSnapshot,
  transaction: ITransaction,
  assetsMetadata: Record<string, AssetMetadata> | undefined,
  nativeFaucetId: string | null
): string[] => consumeAssetBreakdown(bridgeConfig, transaction, assetsMetadata, nativeFaucetId).map(part => part.label);

const MARKET_ID_HEX = /^[0-9a-f]{64}$/i;

/**
 * The label of an Epoch `marketUid` (`LENDER:chainId:token`): the name the bridge-config document lists the vault
 * under (`earn.vaults`), shown as written. A market the document does not list (a row of a vault it has since
 * dropped) is named from its lender key: the lender family's display name ("Morpho", "Compound V3"), followed by
 * what the key adds to the family. A Morpho Blue key carries the market id, a 32-byte hex, which shows shortened
 * ("Morpho d752…6e41d"); a Compound key its token ("Compound V3 USDC"). A key outside the known families shows
 * itself, hyphenated (`DUMMY_LENDING` → "DUMMY-LENDING").
 */
export const earnMarketLabel = (bridgeConfig: BridgeConfigSnapshot, marketUid: string): string | undefined => {
  const listed = selectEarnVault(bridgeConfig, marketUid);
  if (listed) return listed.name;
  const lenderKey = marketUid.split(':')[0];
  if (!lenderKey) return undefined;
  const family = earnLenderFamily(lenderKey);
  if (!family) return lenderKey.replaceAll('_', '-');
  const rest = lenderKey.slice(family.length).replace(/^_/, '');
  if (!rest) return EARN_LENDER_FAMILY_NAMES[family];
  const detail = MARKET_ID_HEX.test(rest)
    ? `${rest.slice(0, 4).toLowerCase()}…${rest.slice(-5).toLowerCase()}`
    : rest.replaceAll('_', ' ');
  return `${EARN_LENDER_FAMILY_NAMES[family]} ${detail}`;
};

/**
 * The symbol and decimals of the Earn collateral the config names, for a deposit row of that very faucet. A row of
 * a faucet the config has moved off gets none: it is never scaled by another token's decimals.
 */
export const useEarnCollateralFallback = (faucetId: string | undefined): MidenUsdc | undefined => {
  const collateral = selectMidenUsdc(useBridgeConfigSnapshot());
  if (!faucetId || !collateral) return undefined;
  return normalizedFaucetId(faucetId) === normalizedFaucetId(collateral.faucetId) ? collateral : undefined;
};

/**
 * Implemented variants:
 *
 *   send          →  {amount} {symbol}        ->  {recipient}
 *   NEAR Intents  →  {amount in} {Miden symbol} ->  {amount out} {destination symbol}   (from the row's quote;
 *                    bridge slate arrow; a `bridged-send` or an older `send` row)
 *   swap         →  (logo) {amount} {name}   ->  (logo) {amount} {name}
 *   earn-deposit  →  {amount} {symbol}        ↑   {market name}     (up-arrow separator)
 *   consume       →  {amount} {symbol}        ->  Accepted
 *   register-name →  {label}.miden            ·   {price} USDCX     (dot separator)
 *
 * A swap side's {name} is its display name (`midenTokenLabel`); its logo keeps the registry symbol.
 * Other transaction types (switch-guardian, bridged sends) render nothing for
 * now. See CLAUDE.md -> "Transaction summary badge" for how to add a variant
 * and where each type's data lives.
 */
export const useTransactionSummaryBadgeContent = (
  transaction?: ITransaction
): TransactionSummaryBadgeContent | undefined => {
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const nativeFaucetId = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const earnCollateral = useEarnCollateralFallback(
    transaction?.type === 'earn-deposit' ? transaction.faucetId : undefined
  );
  const { t } = useTranslation();

  return useMemo(() => {
    const marketDeposit = marketDepositOf(transaction);
    if (marketDeposit) {
      const venueLabel =
        marketDeposit.venue === 'predictions'
          ? t('predictions', { defaultValue: 'Predictions' })
          : t('perps', { defaultValue: 'Perps' });
      return {
        lhs: formatMarketDepositUsdcx(marketDeposit.amountUsd),
        rhs: <span className="min-w-0 truncate">{venueLabel}</span>,
        fillForArrow: marketDeposit.venue === 'predictions' ? 'var(--accent-predictions)' : 'var(--accent-perps)'
      };
    }

    // A trip to a loan: what leaves Miden, and that it goes to the loan. What arrives is the loan page's to say.
    if (transaction?.type === 'bridged-send' && borrowLinkOf(transaction)) {
      const metadata = resolveDisplayMetadata(transaction.faucetId, assetsMetadata, nativeFaucetId);
      const symbol = midenTokenLabel(bridgeConfig, transaction.faucetId, metadata.symbol);
      const { amount } = transaction;
      return {
        lhs:
          amount !== undefined && hasKnownScale(metadata) ? (
            <TokenAmount amount={amount} decimals={metadata.decimals} symbol={symbol} rounding="up" />
          ) : (
            symbol
          ),
        rhs: t('borrowLoan'),
        fillForArrow: TRANSACTION_COLORS.borrow
      };
    }

    // A NEAR Intents send (a `bridged-send`, or a `send` an older build stored) pays a 1Click deposit address. As for
    // a GC purchase, both sides come from the row's own quote, never from `assetsMetadata`: the wallet can have no
    // metadata for the faucet yet, and the pill read "Unknown". The right side is what the recipient gets on the
    // other chain, with the bridge slate arrow.
    const nearIntents = nearIntentsSendTracking(transaction);
    if (nearIntents) {
      const sent = nearIntentsSentText(nearIntents);
      const output = nearIntentsOutputText(nearIntents);
      if (!sent || !output) return undefined;
      return {
        lhs: sent,
        rhs: <span className="min-w-0 truncate">{output}</span>,
        fillForArrow: TRANSACTION_COLORS.bridge
      };
    }

    // An Arcade GC purchase carries both sides on the row, at scales the sale fixes (6 decimals each), so it never
    // waits on asset metadata: a wallet buying its first GC has none for the GC faucet and read "Unknown".
    const gcPurchase = transaction?.type === 'consume' ? transaction.extraInputs?.gcPurchase : undefined;
    if (gcPurchase) {
      return {
        lhs: t('arcadeGcPurchaseUsdcx', {
          amount: formatAmountDisplay(BigInt(gcPurchase.fillAmount), { decimals: USDCX_DECIMALS, rounding: 'up' })
        }),
        rhs: t('arcadeBalance', {
          balance: formatAmountDisplay(BigInt(gcPurchase.expectedAmount), { decimals: GC_DECIMALS, rounding: 'down' })
        }),
        fillForArrow: 'var(--action-swap)'
      };
    }

    if (transaction?.type === 'consume') {
      const parts = formatConsumeAssetParts(bridgeConfig, transaction, assetsMetadata, nativeFaucetId);

      // Consume amount is optional (batch claims may not carry one) — no pill then.
      if (parts.length === 0) return undefined;

      return {
        lhs: parts.join(', '),
        rhs: t('accepted', { defaultValue: 'Accepted' }),
        // The claim's own accent, not the Receive action's green: a faucet mint's icon is the
        // dusty rose on this very page (a bridge-in's the slate), and the arrow sat green under it.
        fillForArrow: claimAccentColor(transaction, nativeFaucetId)
      };
    }

    if (transaction?.type === 'register-name') {
      const inputs: IRegisterNameExtraInputs | undefined = transaction.extraInputs;
      const label = inputs?.label;
      if (!label || transaction.amount === undefined) return undefined;

      // Use the payment token metadata when the store has no faucet metadata.
      const tokenMetadata =
        (transaction.faucetId ? assetsMetadata?.[transaction.faucetId] : undefined) ?? MIDEN_NAME_PAYMENT_METADATA;

      return {
        lhs: formatMidenName(label),
        rhs: `${formatAmountDisplay(BigInt(transaction.amount), { decimals: tokenMetadata.decimals, rounding: 'down' })} ${tokenMetadata.symbol}`,
        separator: <span className="text-xl font-extrabold text-muted">·</span>
      };
    }

    if (transaction?.type === 'earn-deposit') {
      const tokenMetadata = transaction.faucetId ? assetsMetadata?.[transaction.faucetId] : undefined;
      // As the deposit receipt: the placeholder's guessed decimals are not this faucet's scale, so the
      // collateral the config names stands in, and without either the quantity is withheld.
      const known = hasKnownScale(tokenMetadata) ? tokenMetadata : undefined;
      const scale = known ?? earnCollateral;
      const symbol = scale?.symbol ?? tokenMetadata?.symbol;
      const marketUid: unknown = transaction.extraInputs?.marketUid;
      const rhs = typeof marketUid === 'string' ? earnMarketLabel(bridgeConfig, marketUid) : undefined;

      if (transaction.amount === undefined || !rhs || !symbol) return undefined;

      return {
        lhs: scale ? (
          <TokenAmount amount={transaction.amount} decimals={scale.decimals} symbol={symbol} rounding="up" />
        ) : (
          symbol
        ),
        // A market label is one line: a Morpho market id the label shortens still needs the pill to clip, never
        // to spill out of its rounded frame.
        rhs: (
          <span className="min-w-0 truncate" title={rhs}>
            {rhs}
          </span>
        ),
        separator: <EarnDepositArrowGlyph />
      };
    }

    if (transaction?.type === 'swap') {
      const offered = resolveSwapAsset(transaction.faucetId, assetsMetadata, nativeFaucetId);
      const requestedFaucetId = transaction.extraInputs?.requestedFaucetId;
      const requested = resolveSwapAsset(requestedFaucetId, assetsMetadata, nativeFaucetId);

      const requestedRaw = transaction.extraInputs?.requestedAmount;
      if (transaction.amount === undefined || requestedRaw === undefined) return undefined;

      // Present but unscalable: name the side, withhold the quantity.
      const offeredAmount = offered.scaleIsKnown ? transaction.amount : undefined;
      const requestedAmount = requested.scaleIsKnown ? requestedRaw : undefined;

      return {
        lhs: (
          <SwapAmountText
            amount={offeredAmount}
            decimals={offered.decimals}
            rounding="up"
            symbol={midenTokenLabel(bridgeConfig, transaction.faucetId, offered.symbol)}
          />
        ),
        rhs: (
          <SwapAmountText
            amount={requestedAmount}
            decimals={requested.decimals}
            rounding="down"
            symbol={midenTokenLabel(bridgeConfig, requestedFaucetId, requested.symbol)}
          />
        ),
        // The activity token, matching the swap row's icon above it, rather than the brand action
        // colour; `arrowInkFor` gives either spelling a stroke that clears 3:1 in both themes.
        fillForArrow: 'var(--tx-swap)'
      };
    }

    if (transaction?.type !== 'send') return undefined;

    const tokenMetadata = resolveDisplayMetadata(transaction.faucetId, assetsMetadata, nativeFaucetId);
    const symbol = midenTokenLabel(bridgeConfig, transaction.faucetId, tokenMetadata.symbol);
    // A faucet the wallet has never resolved carries the placeholder's guessed
    // 6 decimals. Naming the token alone is honest; converting by a guess is
    // not, and this badge IS the hero of the transaction detail screen.
    const recipient = transaction.secondaryAccountId
      ? truncateAddress(transaction.secondaryAccountId, false, 8, 8)
      : undefined;

    if (transaction.amount === undefined || !recipient) return undefined;

    return {
      lhs: hasKnownScale(tokenMetadata) ? (
        <TokenAmount amount={transaction.amount} decimals={tokenMetadata.decimals} symbol={symbol} rounding="up" />
      ) : (
        symbol
      ),
      rhs: (
        <>
          <span className="min-w-0 truncate">{recipient}</span>
        </>
      )
    };
  }, [assetsMetadata, bridgeConfig, earnCollateral, nativeFaucetId, t, transaction]);
};
