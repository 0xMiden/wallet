import React, { FC, ReactNode, Ref } from 'react';

import { useTranslation } from 'react-i18next';

import { HeaderRule } from 'components/ui/HeaderRule';
import { PairAmounts } from 'components/ui/PairAmounts';
import { RECEIPT_CAPTION_CLASS, RECEIPT_EYEBROW_CLASS, RECEIPT_HEADLINE_CLASS } from 'components/ui/receipt-hero';
import { cn } from 'lib/ui/util';
import { SwapPairBadge, SwapPairHero } from 'screens/swap-flow/SwapPairHero';

interface SwapHeroProps {
  offerFaucetId: string | undefined;
  requestFaucetId: string | undefined;
  badge: SwapPairBadge;
  /** The grey line over the amounts: what this swap is ("Swap order created", "You swapped"). */
  eyebrow: string;
  /** What is paid, with its symbol. */
  paid: string;
  /** What comes back, with its symbol. Absent when it is not known. */
  received?: string;
  caption?: string;
  /** The Activity row this page can open from: its amount travels into the headline. */
  carryValue?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  /** Classes for the lines under the logos (an entrance). */
  textClassName?: string;
  'data-testid'?: string;
}

/** The hero of a swap, on its success page and its Activity page: the pair of logos over both amounts on one line. */
export const SwapHero: FC<SwapHeroProps> = ({
  offerFaucetId,
  requestFaucetId,
  badge,
  eyebrow,
  paid,
  received,
  caption,
  carryValue,
  headingRef,
  textClassName,
  'data-testid': testId
}) => (
  <section className="flex w-full flex-col items-center pt-6 text-center">
    {/* In a 72px band, the height of the send and receive receipts' single token, so the pair sits on the same line
        and the heading below starts where theirs does. */}
    <div className="flex h-18 items-center" data-carry-grow={carryValue && ''}>
      <SwapPairHero offerFaucetId={offerFaucetId} requestFaucetId={requestFaucetId} badge={badge} />
    </div>
    <div className={cn('flex w-full flex-col items-center', textClassName)}>
      <h2 ref={headingRef} tabIndex={-1} className="flex w-full flex-col items-center outline-none">
        <span data-carry-late={carryValue && ''} className={RECEIPT_EYEBROW_CLASS}>
          {eyebrow}
        </span>
        <span className={RECEIPT_HEADLINE_CLASS} data-testid={testId}>
          <PairAmounts from={paid} to={received} carryValue={carryValue} />
        </span>
      </h2>
      {caption && (
        <p data-carry-late={carryValue && ''} className={RECEIPT_CAPTION_CLASS}>
          {caption}
        </p>
      )}
    </div>
  </section>
);

/** The order's fills, under the rows of its receipt. */
export const SwapActivitySection: FC<{ labelId: string; children: ReactNode }> = ({ labelId, children }) => {
  const { t } = useTranslation();
  return (
    <section className="w-full pb-4" aria-labelledby={labelId}>
      <HeaderRule />
      <div
        id={labelId}
        className="mt-5 inline-flex rounded-full bg-fill px-2.5 py-1 font-heading text-sm font-bold leading-4 text-muted"
      >
        {t('swapActivityTitle')}
      </div>
      <div className="mt-1">{children}</div>
    </section>
  );
};
