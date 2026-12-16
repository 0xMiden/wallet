import React, { FC, useLayoutEffect, useRef } from 'react';

import { motion, useReducedMotion } from 'framer-motion';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { FlowSpinner } from 'components/flow/FlowSpinner';
import { TokenLogo } from 'components/TokenLogo';
import { durations, easings, springs, useMotion } from 'lib/animation';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { ITransaction } from 'lib/miden/db/types';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';

import { resolveSwapAsset } from '../generating-transaction/TransactionSummaryBadge';

/*
 * The swap's two logos are the one thread through review, Generating and the receipt. The review
 * records where its logos sit when Swap is confirmed; the Generating page's pair, on its first frame,
 * starts from there and travels into place. The receipt draws the pair at the Generating page's
 * position, so between those two nothing moves but the badge.
 */
let handoff: { pay: DOMRect; receive: DOMRect; at: number } | null = null;
/** How long a recorded position stays usable: the confirmation prompt sits between the two. */
const HANDOFF_TTL_MS = 30_000;

/** Called by the review as Swap is confirmed, with its two logo elements. */
export function recordSwapLogoHandoff(pay: Element | null, receive: Element | null): void {
  handoff =
    pay && receive
      ? { pay: pay.getBoundingClientRect(), receive: receive.getBoundingClientRect(), at: Date.now() }
      : null;
}

function takeSwapLogoHandoff() {
  const taken = handoff && Date.now() - handoff.at < HANDOFF_TTL_MS ? handoff : null;
  handoff = null;
  return taken;
}

/** A logo's travel from `from` to where it is drawn, on the compositor. */
function flyFrom(el: HTMLElement, from: DOMRect) {
  const to = el.getBoundingClientRect();
  if (typeof el.animate !== 'function' || to.width === 0) return;
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  el.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${from.width / to.width})` }, { transform: 'none' }], {
    duration: durations.extraSlow * 1000,
    easing: `cubic-bezier(${easings.sheet.join(', ')})`
  });
}

export type SwapPairBadge = 'pending' | 'success' | 'failed' | 'unconfirmed';

const BADGE_CLASS: Record<Exclude<SwapPairBadge, 'pending'>, string> = {
  success: 'bg-status-positive',
  failed: 'bg-status-negative',
  unconfirmed: 'bg-status-pending'
};

const BadgeGlyph: FC<{ badge: SwapPairBadge }> = ({ badge }) =>
  badge === 'pending' ? (
    <FlowSpinner accent="swap" size={20} thickness={0.14} />
  ) : (
    <svg width="12" height="12" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <path
        d={
          badge === 'success'
            ? 'M2.25 5.1L4.1 6.9L7.75 3.1'
            : badge === 'failed'
              ? 'M3 3l4 4M7 3L3 7'
              : 'M5 2.6v3M5 7.3v.1'
        }
        stroke="white"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );

/**
 * The pair: what is paid → what comes back, with a status badge on the token received. A badge that
 * changes while the hero is on screen pops in; one present on the first frame does not.
 */
export const SwapPairHero: FC<{
  offerFaucetId: string | undefined;
  requestFaucetId: string | undefined;
  badge: SwapPairBadge;
  /** Start the logos from where the review drew them. */
  fromReview?: boolean;
}> = ({ offerFaucetId, requestFaucetId, badge, fromReview = false }) => {
  const payRef = useRef<HTMLSpanElement>(null);
  const receiveRef = useRef<HTMLSpanElement>(null);
  const reduceMotion = useReducedMotion();
  const firstBadge = useRef(badge);
  const pop = useMotion(springs.standard);
  const arrowIn = useMotion({ duration: durations.normal, ease: easings.easeOutCubic, delay: durations.normal });

  useLayoutEffect(() => {
    if (!fromReview) return;
    const from = takeSwapLogoHandoff();
    if (!from || reduceMotion) return;
    if (payRef.current) flyFrom(payRef.current, from.pay);
    if (receiveRef.current) flyFrom(receiveRef.current, from.receive);
    // Once, on the page's first frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex items-center justify-center gap-2.5" aria-hidden="true">
      <span ref={payRef} className="inline-flex">
        <TokenLogo faucetId={offerFaucetId} size="xl" className="size-14!" />
      </span>
      <motion.svg
        width="22"
        height="22"
        viewBox="0 0 24 24"
        fill="none"
        className="text-muted"
        initial={fromReview ? { opacity: 0, scale: 0.6 } : false}
        animate={{ opacity: 1, scale: 1 }}
        transition={arrowIn}
      >
        <path
          d="M5 12h13M13.5 7l5 5-5 5"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </motion.svg>
      <span ref={receiveRef} className="relative inline-flex">
        <TokenLogo faucetId={requestFaucetId} size="xl" className="size-14!" />
        <motion.span
          key={badge}
          className={`absolute -right-1 -bottom-1 flex size-6 items-center justify-center rounded-full ring-[3px] ring-page ${
            badge === 'pending' ? 'bg-page' : BADGE_CLASS[badge]
          }`}
          initial={badge === firstBadge.current ? false : { opacity: 0, scale: 0.4 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={pop}
        >
          <BadgeGlyph badge={badge} />
        </motion.span>
      </span>
    </div>
  );
};

/** What a row that is not a swap has for a side: nothing to scale or name. */
const NO_SIDE = { symbol: '', decimals: undefined, scaleIsKnown: false } as const;

/** A swap row's two sides, labelled and formatted as the review and receipt show them. */
export function useSwapSides(transaction: ITransaction | undefined) {
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const nativeFaucetId = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  // Only a swap row has two sides; anything else reads as having none.
  const swap = transaction?.type === 'swap' ? transaction : undefined;
  const offered = swap ? resolveSwapAsset(swap.faucetId, assetsMetadata, nativeFaucetId) : NO_SIDE;
  const offeredLabel = midenTokenLabel(bridgeConfig, swap?.faucetId, offered.symbol);
  const requestedFaucetId = swap?.extraInputs?.requestedFaucetId;
  const requested = swap ? resolveSwapAsset(requestedFaucetId, assetsMetadata, nativeFaucetId) : NO_SIDE;
  const requestedLabel = midenTokenLabel(bridgeConfig, requestedFaucetId, requested.symbol);
  const offeredAmount = offered.scaleIsKnown ? swap?.amount : undefined;
  const requestedAmount = requested.scaleIsKnown ? swap?.extraInputs?.requestedAmount : undefined;
  // Payments round up and receipts down (CLAUDE.md, "Amount displays").
  const offeredText =
    offeredAmount !== undefined && offered.decimals !== undefined
      ? `${formatAmountDisplay(offeredAmount, { decimals: offered.decimals, rounding: 'up' })} ${offeredLabel}`
      : undefined;
  // The same amount as funds that may come back, so it rounds down.
  const offeredReturnText =
    offeredAmount !== undefined && offered.decimals !== undefined
      ? `${formatAmountDisplay(offeredAmount, { decimals: offered.decimals, rounding: 'down' })} ${offeredLabel}`
      : undefined;
  const requestedText =
    requestedAmount !== undefined && requested.decimals !== undefined
      ? `${formatAmountDisplay(requestedAmount, { decimals: requested.decimals, rounding: 'down' })} ${requestedLabel}`
      : undefined;
  return {
    nativeFaucetId,
    offerFaucetId: swap?.faucetId,
    offered,
    offeredLabel,
    offeredAmount,
    offeredText,
    offeredReturnText,
    requestedFaucetId,
    requestedText,
    // The requested total alone and its symbol, for the receipt's fill bar ("0 of 0.04 ETH filled").
    requestedTotalText:
      requestedAmount !== undefined && requested.decimals !== undefined
        ? formatAmountDisplay(requestedAmount, { decimals: requested.decimals, rounding: 'down' })
        : undefined,
    requestedLabel
  };
}
