import React, { useRef, useState } from 'react';

import clsx from 'clsx';
import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { usePageActive } from 'app/layouts/page-active';
import { Button, ButtonVariant } from 'components/Button';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { useKeyboardTuck } from 'components/flow/useKeyboardTuck';
import { WaveDots } from 'components/ui';
import { ErrorLine } from 'components/ui/ErrorLine';
import { resolveTransition, tabBarMotion, useTabBarMotion } from 'lib/animation';
import { amountExceedsTokenDecimals, typedAmountExceedsBalance } from 'lib/i18n/numbers';
import { SwapToken, tokenQuote } from 'lib/miden/swap/tokens';
import { useAmountKeyboardBar } from 'lib/mobile/amount-keyboard-bar';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

import { swapPayEstimate } from './amount-display';
import { swapAmountErrors } from './amount-errors';
import { CommandSwap } from './CommandSwap';
import { AmountShortcuts, keyboardShortcutItems } from '../send-flow/AmountShortcuts';
import { SelectAmount } from '../send-flow/SelectAmount';
import { UIToken } from '../send-flow/types';

export interface SwapAmountsProps {
  /** True when the account holds none of the native asset the fee is paid in. */
  feeAssetMissing?: boolean;
  offerToken: SwapToken;
  offerBalance: number;
  /** Base-unit comparison from the manager, including amounts beyond JS float precision. */
  offerExceedsBalance?: boolean;
  offerAmount: string;
  onOfferAmountChange: (amount: string) => void;
  onSelectOfferToken: () => void;
  offerTokenAnchorRef?: React.Ref<HTMLButtonElement>;
  requestToken: SwapToken;
  requestAmount: string;
  onRequestAmountChange: (amount: string) => void;
  onSelectRequestToken: () => void;
  requestTokenAnchorRef?: React.Ref<HTMLButtonElement>;
  /** Show a skeleton on the receive field while its quote is being computed. */
  requestLoading?: boolean;
  offerLoading?: boolean;
  quoteLoading?: boolean;
  requestEdited?: boolean;
  onSwapDirection: () => void;
  onConfirm: () => void;
  canProceed: boolean;
  /** Helper line under the fields (fetching price / pick two tokens / unavailable). */
  statusMessage?: string;
  statusIsError?: boolean;
  statusErrorId?: UserErrorId | null;
}

/** SwapToken → the UIToken shape SelectAmount expects. `balance` feeds the
 * "Available X" helper on the You Pay field (#461); fiat is unused (0). */
const swapTokenToUIToken = (token: SwapToken, balance = 0): UIToken => ({
  id: token.faucetId,
  name: token.symbol,
  decimals: token.decimals,
  balance,
  fiatPrice: 0,
  // A registry token carries its own decimals — that is the point of the
  // registry, and why swap sides never fall back to the placeholder.
  scaleIsKnown: true
});

/**
 * First swap screen: two stacked SelectAmount fields (You Pay / You Receive)
 * with a swap-direction toggle between them and a single shared Confirm CTA.
 */
export const SwapAmounts: React.FC<SwapAmountsProps> = props => {
  return useFlowPresentation() === 'command' ? <CommandSwap {...props} /> : <CompactSwapAmounts {...props} />;
};

const CompactSwapAmounts: React.FC<SwapAmountsProps> = ({
  offerToken,
  offerBalance,
  offerExceedsBalance,
  offerAmount,
  onOfferAmountChange,
  onSelectOfferToken,
  requestToken,
  requestAmount,
  onRequestAmountChange,
  onSelectRequestToken,
  requestLoading,
  offerLoading,
  quoteLoading,
  requestEdited,
  onSwapDirection,
  onConfirm,
  canProceed,
  statusMessage,
  statusIsError,
  statusErrorId,
  feeAssetMissing = false
}) => {
  const { t, i18n } = useTranslation();
  const prices = useWalletStore(state => state.tokenPrices);
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const reduceMotion = useReducedMotion();
  const motionTokens = useTabBarMotion();
  // Each press turns the arrow another half turn and lifts the two sides past each other, so the
  // switch reads as the two fields trading places. Same springs as the tab bars, so a press here
  // feels like a press there.
  const [flips, setFlips] = useState(0);
  const flipTransition = resolveTransition(reduceMotion, tabBarMotion.highlight);
  // Each side's key names the side (0 pay, 1 receive) as well as the flip: the two are siblings,
  // and a key they shared left every earlier pair mounted on a flip, stacking the forms down the page.
  const sideMotion = (side: 0 | 1, from: number) => ({
    key: `${side}-${flips}`,
    initial: flips === 0 ? false : { y: from, opacity: 0 },
    animate: { y: 0, opacity: 1 },
    transition: flipTransition
  });
  // The CTA carries the state of the quote: ask for an amount, wait for the number, then review.
  const offerAmountValue = Number(offerAmount);
  const awaitingAmount = !(Number(requestEdited ? requestAmount : offerAmount) > 0);
  const offerExceedsPrecision = amountExceedsTokenDecimals(offerAmount, offerToken.decimals);
  const requestExceedsPrecision = amountExceedsTokenDecimals(requestAmount, requestToken.decimals);
  const offerAmountExceedsBalance =
    offerExceedsBalance ?? typedAmountExceedsBalance(offerAmount, offerBalance, offerToken.decimals);
  const errors = swapAmountErrors({
    feeAssetMissing,
    offerExceedsPrecision,
    offerExceedsBalance: offerAmountExceedsBalance,
    requestExceedsPrecision,
    requestEdited,
    statusMessage,
    statusIsError,
    statusErrorId
  });
  useUserVisibleError(errors.status && statusIsError ? (statusErrorId ?? null) : null, 'inline');

  // On iPhone the percentages of the balance are the You Pay keyboard's own row, as on Send; on Android they
  // sit under the button, on top of the keyboard.
  const payRef = useRef<HTMLDivElement>(null);
  // While either amount is typed, both sides close up to stay above the keyboard.
  const sidesRef = useRef<HTMLDivElement>(null);
  const tucked = useKeyboardTuck(sidesRef);
  const pageActive = usePageActive();
  const shortcutItems = pageActive
    ? keyboardShortcutItems(
        offerBalance,
        offerToken.decimals,
        true,
        () => i18n.resolvedLanguage ?? i18n.language,
        t('max')
      )
    : null;
  const onKeyboard = useAmountKeyboardBar(
    payRef,
    shortcutItems?.map(item => ({
      id: item.id,
      label: item.label,
      emphasis: item.id === 'max',
      disabled: offerLoading || item.disabled
    })) ?? null,
    id => {
      const item = shortcutItems?.find(candidate => candidate.id === id);
      if (item && !item.disabled && !offerLoading) onOfferAmountChange(item.value);
    }
  );

  return (
    // The shared home-group pane body: the page margin, the offset to the first line ("You Pay",
    // which SelectAmount draws as its label), the scroll and gesture contract, and the pinned CTA
    // - the same frame Send's recipient step, Receive and Earn are drawn in.
    <HomeGroupPaneBody
      footer={
        <div className="flex flex-col gap-3">
          <Button
            title={awaitingAmount ? t('enterAmount') : t('reviewSwap')}
            // The dots below replace the label while the quote loads, so the button is named by its action.
            aria-label={awaitingAmount ? t('enterAmount') : t('reviewSwap')}
            variant={ButtonVariant.Primary}
            // The whole flow is the swap colour, CTA included (design-system.md, "Action colours").
            accent="swap"
            onClick={onConfirm}
            disabled={!canProceed}
            data-testid="swap-review-submit"
            className="w-full max-w-none"
          >
            {(quoteLoading ?? requestLoading) ? <WaveDots label={t('calculatingQuote')} /> : undefined}
          </Button>
          {isMobile() && !onKeyboard && (
            <AmountShortcuts
              balance={offerBalance}
              decimals={offerToken.decimals}
              scaleIsKnown
              onAmountChange={onOfferAmountChange}
              disabled={offerLoading}
              keepWhenEmpty
              compact
              maxClassName="text-accent-tint-ink"
              testIdPrefix="swap-amount"
            />
          )}
        </div>
      }
    >
      <div ref={sidesRef} className={clsx('flex flex-col', tucked ? '-mt-4.5 gap-2' : 'gap-7')}>
        <motion.div {...sideMotion(0, -24)} data-testid="swap-pay-side">
          <div ref={payRef}>
            <SelectAmount
              embedded
              showUnitToggle={false}
              amountPlaceholder="0"
              // Under the field on the extension and desktop; on mobile they belong to the keyboard (above).
              showAmountShortcuts={!isMobile()}
              // The USD value of the amount is the one fiat line on this field; the balance shows its
              // token amount only.
              showBalanceFiat={false}
              showBalanceSymbol={false}
              prominentEstimate
              // The amount field's own caption, as on Earn's "Deposit Amount", and no rule under a typed
              // amount.
              label={t('youPay')}
              showAmountDivider={false}
              accent="swap"
              logoCarry="pay-logo"
              token={{
                ...swapTokenToUIToken(offerToken, offerBalance),
                fiatPrice: tokenQuote(prices, offerToken.faucetId, offerToken.symbol)?.price ?? 0
              }}
              tokenLabel={midenTokenLabel(bridgeConfig, offerToken.faucetId, offerToken.symbol)}
              amount={offerAmount}
              amountDisplayValue={
                requestEdited && offerAmount
                  ? t('swapApproxAmount', { amount: swapPayEstimate(offerAmount) })
                  : offerAmount
              }
              isValidAmount={offerAmountValue > 0 && !offerExceedsPrecision && !offerAmountExceedsBalance}
              error={errors.pay}
              errorId={feeAssetMissing ? null : errors.pay}
              errorInPlace
              groupLines
              tucked={tucked}
              hideUnavailableUsd
              // The fee shortfall keeps the amount red but says so under the token.
              hideErrorText={feeAssetMissing}
              loading={offerLoading}
              amountDecimalsLimit={offerToken.decimals}
              amountMaxLength={80}
              onAmountChange={onOfferAmountChange}
              onSelectToken={onSelectOfferToken}
            />
          </div>
          {feeAssetMissing && (
            <ErrorLine errorId="insufficientFeeAssetShort" role="note" data-testid="swap-fee-notice" className="mt-3">
              {t('insufficientFeeAssetShort')}
            </ErrorLine>
          )}
        </motion.div>

        <div data-tuck="line" className="flex items-center gap-3">
          <div className="h-0.75 flex-1 bg-[#ECEBE8]" />
          <motion.button
            type="button"
            onClick={() => {
              hapticLight();
              setFlips(count => count + 1);
              onSwapDirection();
            }}
            {...motionTokens.press}
            animate={{ rotate: reduceMotion ? 0 : flips * 180 }}
            transition={flipTransition}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent-swap text-accent-swap-on"
            aria-label={t('swapDirection')}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path
                d="M8 3v10M8 13l-4-4M8 13l4-4"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </motion.button>
          <div className="h-0.75 flex-1 bg-[#ECEBE8]" />
        </div>

        <motion.div {...sideMotion(1, 24)} data-testid="swap-receive-side">
          <SelectAmount
            embedded
            showUnitToggle={false}
            amountPlaceholder="0"
            // "You Receive" is the swap output — the user's balance of that token
            // isn't the spendable amount here, so no available-balance helper.
            showBalanceHelper={false}
            prominentEstimate
            label={t('youReceive')}
            showAmountDivider={false}
            accent="swap"
            logoCarry="receive-logo"
            token={{
              ...swapTokenToUIToken(requestToken),
              fiatPrice: tokenQuote(prices, requestToken.faucetId, requestToken.symbol)?.price ?? 0
            }}
            tokenLabel={midenTokenLabel(bridgeConfig, requestToken.faucetId, requestToken.symbol)}
            amount={requestAmount}
            isValidAmount={Number(requestAmount) > 0 && !requestExceedsPrecision}
            error={errors.receive}
            errorInPlace
            groupLines
            tucked={tucked}
            hideUnavailableUsd
            loading={requestLoading}
            amountDecimalsLimit={requestToken.decimals}
            amountMaxLength={80}
            onAmountChange={onRequestAmountChange}
            onSelectToken={onSelectRequestToken}
          />
        </motion.div>

        {/* Flipping an empty form leaves the receive side in charge with nothing to explain yet. */}
        {requestEdited && !awaitingAmount && (
          <span data-tuck="line" className="text-body-sm text-muted" data-testid="swap-receive-target-note">
            {t('swapReceiveTargetNote')}
          </span>
        )}

        {errors.status && (
          <span
            data-tuck="line"
            className={clsx('text-body-sm', statusIsError ? 'text-negative-tint-ink' : 'text-muted')}
            data-testid="swap-status-message"
          >
            {errors.status}
          </span>
        )}
      </div>
    </HomeGroupPaneBody>
  );
};
