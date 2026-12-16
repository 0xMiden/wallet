import React, { FC, ReactNode, useEffect, useRef } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { Button, ButtonVariant } from 'components/Button';
import { FlowAccent } from 'components/flow/accent';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { Hero } from 'components/ui/Hero';
import { TokenAmount } from 'components/ui/TokenAmount';
import { ITransaction } from 'lib/miden/db/types';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';

import { TransactionHeroIcon } from '../components';
import type { MarketDepositTransferLike } from '../helper';
import { ArrowFill, formatConsumeAssetParts, TransactionSummaryBadge } from '../TransactionSummaryBadge';

/**
 * Shared presentational kit for the post-transaction success screens.
 *
 * The visual chrome (header, hero check, title, footer buttons) is identical
 * across every transaction type — only the body (summary pill, amount block,
 * receipt rows) and the footer copy/actions vary. Each per-type view
 * (`SendSuccess`, `BridgeSuccess`, future `SwapSuccess`/`EarnSuccess`)
 * composes these primitives rather than duplicating the layout. Mirrors the
 * `TransactionSummaryBadge` + `useTransactionSummaryBadgeContent` split used by
 * the in-progress screen.
 */

/** Props shared by every per-type success view and the dispatcher. */
export interface TransactionSuccessProps {
  transaction?: ITransaction;
  txHash?: string | null;
  onDoneClick: () => void;
  onViewExplorer?: () => void;
  marketDepositTransfer?: MarketDepositTransferLike;
}

export interface SuccessAction {
  label: string;
  onClick: () => void;
  /** Defaults to `Primary`. */
  variant?: ButtonVariant;
  testId?: string;
}

export interface ReceiptRow {
  label: string;
  value: ReactNode;
  /** Optional secondary line under the value (e.g. "No fee", a fee breakdown). */
  subValue?: ReactNode;
  /** When set, the value renders as a button wired to this handler. */
  onClick?: () => void;
  /** Accessible label for the clickable value (e.g. "View on Midenscan"). */
  actionLabel?: string;
  /** Type override for the value, for one that must be set smaller than the row's `text-value`. */
  valueClassName?: string;
  /** The token an amount row is in: its logo is drawn before the value (`DetailRow`'s `token`). */
  token?: { faucetId: string | undefined };
}

/**
 * Resolves the token symbol + formatted amount for a transaction.
 *
 * A claim reports EVERY faucet it swept up ("20 A, 10 B"), via the same helper
 * the in-progress badge uses — this receipt replaces that badge on the same
 * screen, so deriving the two separately makes the total appear to drop the
 * moment the transaction succeeds.
 */
/**
 * The formatted network fee for a receipt row, or `undefined` when there is none to
 * show (a zero-fee chain, or a row written before fees were recorded).
 *
 * Its own hook because the fee is orthogonal to the amount: the earn and bridge
 * receipts derive their amount themselves — earn deposits are USDC-denominated, so
 * `useReceiptAmount`'s native-asset resolution is wrong for them — and so could not
 * reach the fee without also taking an amount they discard. That is why those two
 * receipts silently showed no fee while the send receipt did.
 */
export const useReceiptFeeText = (transaction?: ITransaction) => {
  const assetsMetadata = useWalletStore(state => state.assetsMetadata) ?? {};
  const nativeFaucetId = useMidenFaucetId();

  // The fee is always paid in the native asset, so it resolves against the native
  // faucet rather than the transaction's own token.
  const feeMetadata = resolveDisplayMetadata(transaction?.feeFaucetId, assetsMetadata, nativeFaucetId);
  return transaction?.feeAmount !== undefined && hasKnownScale(feeMetadata) ? (
    <TokenAmount
      amount={transaction.feeAmount}
      decimals={feeMetadata.decimals}
      symbol={feeMetadata.symbol}
      rounding="up"
    />
  ) : undefined;
};

export const useReceiptAmount = (transaction?: ITransaction) => {
  const assetsMetadata = useWalletStore(state => state.assetsMetadata) ?? {};
  const nativeFaucetId = useMidenFaucetId();

  const bridgeConfig = useBridgeConfigSnapshot({ load: false });

  const tokenMetadata = resolveDisplayMetadata(transaction?.faucetId, assetsMetadata, nativeFaucetId);
  const tokenSymbol = tokenMetadata.symbol;
  const tokenLabel = midenTokenLabel(bridgeConfig, transaction?.faucetId, tokenSymbol);
  const consumeParts =
    transaction?.type === 'consume'
      ? formatConsumeAssetParts(bridgeConfig, transaction, assetsMetadata, nativeFaucetId)
      : [];
  // Same rule as the in-progress badge this receipt replaces: a faucet whose
  // decimals were never resolved has no honest scale, so the asset is named
  // without a quantity instead of being shown at the placeholder's guess.
  const amountText =
    consumeParts.length > 0 ? (
      consumeParts.join(', ')
    ) : transaction?.amount !== undefined && hasKnownScale(tokenMetadata) ? (
      <TokenAmount amount={transaction.amount} decimals={tokenMetadata.decimals} symbol={tokenLabel} rounding="up" />
    ) : undefined;

  const feeText = useReceiptFeeText(transaction);

  return { tokenMetadata, tokenSymbol, amountText, feeText };
};

/** The success check, the same animated hero the Processing screen settles on. */
export const SuccessHero: FC = () => <TransactionHeroIcon state="success" />;

/** Emphasized amount block ("12 MDN") with an optional sub-line below it. */
export const SuccessAmountBlock: FC<{ amountText?: ReactNode; subline?: ReactNode }> = ({ amountText, subline }) => {
  if (!amountText) return null;

  return (
    <div className="mt-4 flex w-full flex-col items-center">
      <div className="font-heading text-center text-3xl font-bold leading-none text-pure-black">{amountText}</div>
      {subline}
    </div>
  );
};

/**
 * Hero summary pill under the title: "{amount} {symbol} → {recipient}" in a
 * rounded pill whose arrow wears the transaction's own Activity colour, which can differ from
 * the page's flow accent (or a caller-provided `separator` glyph, e.g. the earn up-arrow).
 * Reuses the in-progress screen's `TransactionSummaryBadge`, so it renders `null` when either
 * side is missing.
 */
export const SuccessSummaryPill: FC<{
  lhs?: ReactNode;
  rhs?: ReactNode;
  separator?: ReactNode;
  /**
   * The arrow's fill, as the badge content reports it: the transaction's own Activity colour (send by default,
   * received green or faucet rose, swap purple, bridge and earn slate), which can differ from the page's flow accent.
   */
  fillForArrow?: ArrowFill;
}> = ({ lhs, rhs, separator, fillForArrow }) => (
  // `fillForArrow` is forwarded because dropping it painted a swap's success receipt in the send
  // hue: the badge falls back to send, and the caller's content object already carries the right
  // one. That is the same "one transaction in two shades" the in-progress badge was fixed for.
  <TransactionSummaryBadge lhs={lhs} rhs={rhs} separator={separator} fillForArrow={fillForArrow} className="mt-1" />
);

/**
 * A receipt's rows, flat on the page with a hairline under each, every row stacked, its label above its value on the left
 * edge, so a full address and a short amount line up the same way. Labels are Nunito semibold and
 * values extrabold.
 */
export const ReceiptRows: FC<{
  rows: ReceiptRow[];
  /** `heading` sets the labels in Nunito semibold, as the review card before it does. */
  face?: 'sans' | 'heading';
  className?: string;
}> = ({ rows, face = 'heading', className }) => {
  if (rows.length === 0) return null;

  return (
    <DetailCard face={face} className={classNames('w-full face-heading', className)} listClassName="tx-stage-list">
      {rows.map(row => (
        <DetailRow key={row.label} label={row.label} sub={row.subValue} token={row.token} stacked>
          {row.onClick ? (
            <button
              type="button"
              aria-label={row.actionLabel}
              onClick={row.onClick}
              // `accent-tint-ink` — same as `DetailRow`'s own inline action — is the
              // accent pair that actually clears 4.5:1 on `fill`; the flow's own
              // accent (e.g. `accent-send`) sat at ~2:1 here.
              className="min-w-0 bg-transparent p-0 text-left font-heading font-extrabold text-accent-tint-ink underline-offset-2 hover:underline"
            >
              {row.value}
            </button>
          ) : (
            <span className={classNames('font-extrabold', row.valueClassName)}>{row.value}</span>
          )}
        </DetailRow>
      ))}
    </DetailCard>
  );
};

// Every call passed the same layout classes, so they live here.
const FooterAction: FC<{ action: SuccessAction; accent: FlowAccent }> = ({ action, accent }) => (
  <Button
    type="button"
    variant={action.variant ?? ButtonVariant.Primary}
    accent={accent}
    title={action.label}
    onClick={action.onClick}
    data-testid={action.testId}
    className="w-full max-w-none"
  />
);

export interface SuccessSummary {
  visual: ReactNode;
  eyebrow: string;
  amount: ReactNode;
  caption?: ReactNode;
}

// The Activity detail's receive hero type scale (HistoryDetails), so a receipt and its Activity page match.
const SUMMARY_EYEBROW_CLASS = 'mt-2 text-center font-heading text-[20px] font-extrabold leading-tight text-muted';
const SUMMARY_HEADLINE_CLASS =
  'max-w-full truncate text-center font-heading text-[32px] font-black leading-tight text-ink';

export interface TransactionSuccessLayoutProps {
  /** Optional `data-testid` on the outer layout container. */
  testId?: string;
  /** Header-bar title (e.g. "Success!"). */
  headerTitle: string;
  /** Large centered title (e.g. "Transaction Complete!"). */
  title: string;
  /** Custom hero artwork; defaults to the green check circle. */
  hero?: ReactNode;
  /**
   * The Activity detail's hero in place of the check and title: the token with its direction mark, a grey
   * line ("You received"), the amount and its USD line, then the same rule the detail page draws.
   */
  summary?: SuccessSummary;
  /**
   * The flow this receipt closes, so its CTA matches the pages that led here
   * (design-system.md, "Action colours"). Derive it with `accentForTransactionType`.
   */
  accent?: FlowAccent;
  /** Body content between the title and the footer (pill, amount block, rows). */
  children?: ReactNode;
  /** Paragraph shown above the footer buttons. */
  footerDescription?: ReactNode;
  /** Earn's Command receipt pins these same actions in the outer workbench footer. */
  commandFooter?: boolean;
  /** Primary call to action. */
  primaryAction: SuccessAction;
  /** Optional secondary call to action. */
  secondaryAction?: SuccessAction;
  /** Render the secondary action above the primary one. */
  secondaryFirst?: boolean;
  /** Invoked by the header close button. */
  onClose: () => void;
}

export const TransactionSuccessLayout: FC<TransactionSuccessLayoutProps> = ({
  testId,
  headerTitle,
  title,
  hero,
  summary,
  accent = 'brand',
  children,
  footerDescription,
  commandFooter,
  primaryAction,
  secondaryAction,
  secondaryFirst = false,
  onClose
}) => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const titleRef = useRef<HTMLHeadingElement>(null);

  // The success view owns the whole screen — keep the bottom tab navbar
  // hidden for as long as it's mounted (no-op on full-screen routes that
  // already render outside TabLayout).
  useHideNavbarWhileOpen();

  // The receipt replaces the in-progress view in place, after a delay, with no
  // navigation and no live region — so the outcome of the transaction the user
  // just authorized was never announced. The view they were on unmounts, which
  // drops focus to `<body>`; moving it to the title both names the new screen
  // and puts the user at the top of it. Same shape as PageHeader's
  // `focusTitleOnMount`, and this layout only ever mounts on that transition.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  // One ordered list rather than a branch per arrangement: the order is the only difference.
  const ordered = secondaryAction
    ? secondaryFirst
      ? [secondaryAction, primaryAction]
      : [primaryAction, secondaryAction]
    : [primaryAction];
  const actions = ordered.map(action => <FooterAction key={action.label} action={action} accent={accent} />);

  return (
    <div data-testid={testId} className="flex min-h-0 flex-1 flex-col overflow-hidden bg-app-bg text-ink">
      {/* The receipt replaces Processing in place, so it keeps the same frame: close top right, a
          title where Processing's was, the hero and heading below, the CTAs pinned to the bottom.
          Only the body scrolls on a short popup, so the CTAs stay reachable (#463). */}
      <FlowLayout
        title={headerTitle || t('success')}
        onClose={onClose}
        commandFooter={command || commandFooter}
        footer={
          <div className="flex w-full flex-col items-center gap-3">
            {footerDescription && (
              <p className="text-center font-heading text-sm font-semibold text-gray">{footerDescription}</p>
            )}
            {actions}
          </div>
        }
      >
        <section className="tx-stage-rise flex w-full flex-col items-center pt-6">
          {/* The moment's heading and the focus target on the view change, so the outcome is
              announced. `tabIndex={-1}` makes it focusable without joining the tab order. */}
          {summary ? (
            <div className="flex w-full flex-col items-center" data-testid="success-summary">
              {summary.visual}
              <h2 ref={titleRef} tabIndex={-1} className="flex max-w-full flex-col items-center outline-none">
                <span className={SUMMARY_EYEBROW_CLASS}>{summary.eyebrow}</span>
                <span className={SUMMARY_HEADLINE_CLASS}>{summary.amount}</span>
              </h2>
              {summary.caption && <div className="-mt-0.5">{summary.caption}</div>}
              <div className="mt-5 h-1 w-full shrink-0 rounded-full bg-fill" />
            </div>
          ) : (
            <Hero visual={hero ?? <SuccessHero />} name={title} nameRef={titleRef} nameProps={{ tabIndex: -1 }} />
          )}

          {children}
        </section>
      </FlowLayout>
    </div>
  );
};
