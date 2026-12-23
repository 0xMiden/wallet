import React, { useCallback, useEffect, useRef, useState } from 'react';

import classNames from 'clsx';
import { AnimatePresence, motion } from 'framer-motion';
import { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { formatNetworkFeeEstimate, useNetworkFeeEstimateDetails } from 'app/hooks/useNetworkFeeEstimate';
import { ReactComponent as ChevronRightIcon } from 'app/icons/v2/chevron-right-lucide.svg';
import { useHideHomeActionsWhileOpen } from 'app/layouts/useHideHomeActionsWhileOpen';
import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { ReviewLayout } from 'components/review';
import { SwapOrderTypeTag } from 'components/SwapOrderTypeTag';
import { SwapTokenInfoButton } from 'components/SwapTokenInfoSheet';
import { TokenLogo } from 'components/TokenLogo';
import { TokenUsdValue } from 'components/TokenUsdValue';
import { AnimatedNumber } from 'components/ui/AnimatedNumber';
import { DetailCard, DetailDisclosure, DetailRow } from 'components/ui/DetailCard';
import { Hero } from 'components/ui/Hero';
import { InfoHint } from 'components/ui/InfoHint';
import { Notice } from 'components/ui/Notice';
import { SegmentedControl } from 'components/ui/SegmentedControl';
import { SwipeToConfirm } from 'components/ui/SwipeToConfirm';
import { TextField } from 'components/ui/TextField';
import { Toggle } from 'components/ui/Toggle';
import { TokenAmount } from 'components/ui/TokenAmount';
import { usePreset } from 'lib/animation';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { SWAP_VERDICT_LABEL_KEYS, swapEtaBlocksSubmit, SwapQuote, swapVerdict } from 'lib/miden/swap/quote';
import { SwapToken } from 'lib/miden/swap/tokens';
import { hapticLight } from 'lib/mobile/haptics';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { isMobile } from 'lib/platform';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPrivateSwapOrdersEnabled } from 'lib/remote-config/values';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { TransferType, TransferTypeDrawer } from 'screens/send-flow/TransferTypeDrawer';

import { swapPayEstimate } from './amount-display';
import { EXPIRY_PRESETS, ExpiryPresetId, presetForSeconds } from './expiry';
import { SLIPPAGE_PERCENT_BOUNDS, slippageBpsToPercent, slippagePercentToBps } from './slippage';
import { recordSwapLogoHandoff } from './SwapPairHero';
import { useSolverOrdersOpen } from './useSolverOrdersOpen';

export interface ReviewSwapProps {
  offerToken: SwapToken;
  offerAmount: string;
  requestToken: SwapToken;
  requestAmount: string;
  /** The user took the receive field over: the slippage no longer sets it, so its row says so. */
  requestEdited: boolean;
  /** Latest quote for the pair; drives the Rate, Fill and "Usually fills in" rows. */
  quote?: SwapQuote;
  expirySeconds: string;
  slippageBps: number;
  autoConsume: boolean;
  /**
   * The type of the order note the user chose. The review shows the choice only while private swap orders are on
   * (`selectPrivateSwapOrdersEnabled`); while they are off, the flow places a public order and ignores this value.
   */
  orderType: TransferType;
  onOrderTypeChange: (orderType: TransferType) => void;
  onExpirySecondsChange: (seconds: string) => void;
  onSlippageBpsChange: (bps: number) => void;
  onAutoConsumeChange: (enabled: boolean) => void;
  submitError?: string | null;
  submitErrorId?: UserErrorId | null;
  submitErrorDiagnostics?: Extract<UiEvidenceInput, { kind: 'swap_submit_failure' }>;
  onGoBack: () => void;
  /** Leaves the swap for Home, from the header's close button. */
  onClose: () => void;
  onSubmit: () => void;
  /** A submission is in flight: the expiry holds still until it settles. */
  submitting?: boolean;
}

/** The fill price as a number, or `undefined` when there isn't one to show. */
function parseRate(fillPrice?: string): number | undefined {
  const rate = Number(fillPrice);
  if (!rate || !Number.isFinite(rate)) return undefined;
  return rate;
}

/** `50` ppm → `"0.005"`: the fee as a percent with no trailing zeros. */
function feePpmToPercent(feePpm: number): string {
  return (feePpm / 10_000).toFixed(4).replace(/\.?0+$/, '');
}

/**
 * What a full fill pays over the ask, as a display amount, or undefined when the solver names no
 * expected amount or it is not above the ask. Shown only beside a `full` verdict, where it is the
 * amount the user actually receives.
 */
function expectedOverAsk(quote: SwapQuote, decimals: number): string | undefined {
  const expected = quote.eta.expectedRequestedAmount;
  if (expected === null || !/^\d+$/.test(expected)) return undefined;
  const amount = BigInt(expected);
  return amount > quote.requestedAmount ? formatAmountDisplay(amount, { decimals, rounding: 'down' }) : undefined;
}

function fillWarningKey(quote?: SwapQuote): string | undefined {
  if (!quote || swapEtaBlocksSubmit(quote.eta)) return undefined;
  switch (quote.eta.fillStatus) {
    case 'none':
      return 'swapNoFillWarning';
    case 'partial':
      return 'swapPartialFillWarning';
    case 'full':
      return undefined;
  }
}

/**
 * The rate figure's formatter for one destination. The destination prints at four significant
 * figures, plain or exponential as `Number#toString` picks; every frame of a count keeps that
 * string's shape (its decimals, or its mantissa digits), so the row does not jitter and the last
 * frame is the settled string. The exponential frame stays a string: a `Number` round-trip would
 * strip a trailing zero.
 */
function rateFormatterFor(rate: number): (value: number) => string {
  const settled = Number(rate.toPrecision(4)).toString();
  const exponent = settled.indexOf('e');
  const point = settled.indexOf('.');
  if (exponent !== -1) {
    const digits = point === -1 ? 0 : exponent - point - 1;
    return value => value.toExponential(digits);
  }
  const decimals = point === -1 ? 0 : settled.length - point - 1;
  // Rounded to four figures first, or a rate past 9999 would settle on 12346 where the quote says 12350.
  return value => Number(value.toPrecision(4)).toFixed(decimals);
}

/**
 * Human "usually fills in" estimate. Prefers the live next-batch ETA, which the solver names only
 * when the order is at market and fills fully or partly, then the pair's 24h median, then a static
 * fallback (both live signals are often null on the current testnet book).
 */
function formatFillsIn(t: TFunction, quote?: SwapQuote): string {
  const seconds = quote?.eta.estimatedSeconds ?? quote?.eta.median24hSeconds;
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) {
    return t('swapEtaFallback');
  }
  return seconds < 90
    ? t('swapEtaSeconds', { seconds: Math.round(seconds) })
    : t('swapEtaMinutes', { minutes: Math.round(seconds / 60) });
}

/** Compare only solver terms the review actually displays, at its precision and locale. */
export function swapReviewTermsChanged(t: TFunction, reviewed: SwapQuote, fresh: SwapQuote, decimals: number): boolean {
  const reviewedVerdict = swapVerdict(reviewed.eta);
  const freshVerdict = swapVerdict(fresh.eta);
  return (
    reviewedVerdict !== freshVerdict ||
    fillWarningKey(reviewed) !== fillWarningKey(fresh) ||
    (freshVerdict === 'full' && expectedOverAsk(reviewed, decimals) !== expectedOverAsk(fresh, decimals)) ||
    formatFillsIn(t, reviewed) !== formatFillsIn(t, fresh)
  );
}

const ArrowGlyph: React.FC<{ className: string }> = ({ className }) => (
  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
    <path
      d="M5 12h13M13.5 7l5 5-5 5"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * An order setting shown as its value: the row is one button that opens its editor in place,
 * except the info hint, which sits above it and stays its own control.
 */
const SettingRow: React.FC<{
  label: string;
  value: string;
  open: boolean;
  onToggle: () => void;
  info?: React.ReactNode;
  children: React.ReactNode;
  'data-testid'?: string;
}> = ({ label, value, open, onToggle, info, children, 'data-testid': dataTestId }) => (
  <div data-testid={dataTestId}>
    <div className="relative flex items-center justify-between gap-4 py-4">
      <span data-slot="label" className="relative z-10 flex items-center gap-0.5 text-body-sm font-semibold text-muted">
        <span className="pointer-events-none">{label}</span>
        {info}
      </span>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${label}: ${value}`}
        onClick={onToggle}
        className="flex min-w-0 items-center gap-1.5 text-value text-ink outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-accent-primary"
      >
        <span className="truncate">{value}</span>
        <ChevronRightIcon
          aria-hidden="true"
          className={classNames('h-5 w-5 shrink-0 stroke-muted transition-transform duration-200', open && 'rotate-90')}
        />
      </button>
    </div>
    {children}
  </div>
);

/**
 * Swap review screen, in the frame of Send's review: the two token logos over the two amounts and the
 * USD value of each side, then the quote's rows (rate, fill status, fill time, network fee) and the
 * order settings folded under "Advanced options", each a row showing its value that opens its editor
 * in place. When a rate is available the receive amount is quote-derived and already has the solver
 * margin in it, so the rate's (i) discloses that fee. On a phone the swap is confirmed with a swipe.
 */
export const ReviewSwap: React.FC<ReviewSwapProps> = ({
  offerToken,
  offerAmount,
  requestToken,
  requestAmount,
  requestEdited,
  quote,
  expirySeconds,
  slippageBps,
  autoConsume,
  orderType,
  onOrderTypeChange,
  onExpirySecondsChange,
  onSlippageBpsChange,
  onAutoConsumeChange,
  submitError,
  submitErrorId,
  submitErrorDiagnostics,
  onGoBack,
  onClose,
  onSubmit,
  submitting = false
}) => {
  const { t } = useTranslation();
  const networkFeeDetails = useNetworkFeeEstimateDetails();
  const networkFee = formatNetworkFeeEstimate(networkFeeDetails);
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const offerLabel = midenTokenLabel(bridgeConfig, offerToken.faucetId, offerToken.symbol);
  const requestLabel = midenTokenLabel(bridgeConfig, requestToken.faucetId, requestToken.symbol);
  // Private orders go to the solver's Wallet Orders API. While that feature is on, the review offers the order
  // type, and the solver's gate must be open before the user can confirm a private order. A public order does not
  // use the gate.
  const privateOrdersEnabled = selectPrivateSwapOrdersEnabled(bridgeConfig);
  const solverOrdersGate = useSolverOrdersOpen(privateOrdersEnabled && orderType === 'private');
  const swapsPaused = solverOrdersGate !== 'open';
  const command = useFlowPresentation() === 'command';
  useHideNavbarWhileOpen(!command);
  useHideHomeActionsWhileOpen(!command);
  const [showOrderType, setShowOrderType] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const orderTypeRowRef = useRef<HTMLElement>(null);
  // The quote is re-fetched while this screen is open, so the rate counts to each new one. It is
  // the FILL price, the most the ask can name and still fill, with the solver's fee already in it.
  const rate = parseRate(quote?.price.fillPrice);
  const formatRateValue = rateFormatterFor(rate ?? 0);
  const verdict = quote === undefined ? undefined : swapVerdict(quote.eta);
  const blocksSubmit = quote !== undefined && swapEtaBlocksSubmit(quote.eta);
  const warningKey = fillWarningKey(quote);
  const expected =
    quote !== undefined && verdict === 'full' ? expectedOverAsk(quote, requestToken.decimals) : undefined;

  useUserVisibleError(
    submitError ? (submitErrorId ?? null) : null,
    'review',
    submitErrorDiagnostics,
    submitErrorDiagnostics
  );

  // The slippage draft: the typed percent is this screen's own until it reads
  // as a whole number of basis points inside the range, which is when it is pushed up.
  const [slippageDraft, setSlippageDraft] = useState(() => slippageBpsToPercent(slippageBps));
  const slippageOutOfRange = slippagePercentToBps(slippageDraft) === undefined;
  const onSlippageChange = useCallback(
    (next: string) => {
      setSlippageDraft(next);
      const bps = slippagePercentToBps(next);
      if (bps !== undefined) onSlippageBpsChange(bps);
    },
    [onSlippageBpsChange]
  );

  // Seconds stay the value the flow owns (`expirySeconds` in, seconds out). A value that is not
  // one of the presets (none today: the flow starts at 2 minutes) snaps to the closest, so the
  // choice on screen is always the one that is submitted.
  const preset = presetForSeconds(Number(expirySeconds));
  useEffect(() => {
    if (String(preset.seconds) !== expirySeconds) onExpirySecondsChange(String(preset.seconds));
  }, [preset.seconds, expirySeconds, onExpirySecondsChange]);

  const presetItems = EXPIRY_PRESETS.map(candidate => ({
    id: candidate.id,
    label: t(candidate.labelKey),
    disabled: submitting,
    'data-testid': `swap-expiry-preset-${candidate.id}`
  }));
  const onPresetChange = (id: ExpiryPresetId) => {
    const next = EXPIRY_PRESETS.find(candidate => candidate.id === id);
    if (next) onExpirySecondsChange(String(next.seconds));
  };

  // The headline's amounts: the pay side as typed (an estimate when the receive side drove the
  // quote), the receive side exactly as the order asks for it (CLAUDE.md, "Amount displays").
  const payShown = requestEdited ? t('swapApproxAmount', { amount: swapPayEstimate(offerAmount) }) : offerAmount;
  const receiveShown = formatAmountDisplay(requestAmount, { formatting: 'exact' });
  const payLogoRef = useRef<HTMLSpanElement>(null);
  const receiveLogoRef = useRef<HTMLSpanElement>(null);
  // The order settings open in place, one at a time: their rows show what they are set to.
  const [openSetting, setOpenSetting] = useState<'slippage' | 'expiry' | null>(null);
  const reveal = usePreset('reveal');
  const toggleSetting = (setting: 'slippage' | 'expiry') => {
    void hapticLight();
    setOpenSetting(open => (open === setting ? null : setting));
  };
  // The logos carry over to the Generating page, which starts them from where they are drawn here.
  const submit = () => {
    recordSwapLogoHandoff(payLogoRef.current, receiveLogoRef.current);
    onSubmit();
  };

  const hero = (
    <Hero
      className="face-heading mt-3"
      visual={
        <span className="flex items-center -space-x-3" aria-hidden="true">
          <span ref={payLogoRef} data-carry="pay-logo" className="inline-flex">
            <TokenLogo faucetId={offerToken.faucetId} size="xl" className="size-12!" />
          </span>
          <span
            ref={receiveLogoRef}
            data-carry="receive-logo"
            className="inline-flex rounded-full ring-[3px] ring-page"
          >
            <TokenLogo faucetId={requestToken.faucetId} size="xl" className="size-12!" />
          </span>
        </span>
      }
      value={
        <>
          {/* The page's title says "Review Swap", so the eye gets the two amounts and a screen reader the sentence. */}
          <h2 className="text-hero-name">
            <span className="sr-only">
              {t(privateOrdersEnabled && orderType === 'private' ? 'swapReviewHeadlinePrivate' : 'swapReviewHeadline', {
                offer: `${payShown} ${offerLabel}`,
                request: `${receiveShown} ${requestLabel}`
              })}
            </span>
            {/* Each side stays whole, so a long pair breaks before the arrow. */}
            <span aria-hidden="true">
              <span className="inline-block max-w-full [overflow-wrap:anywhere]">{`${payShown} ${offerLabel}`}</span>{' '}
              <span className="inline-block max-w-full [overflow-wrap:anywhere]">
                <ArrowGlyph className="mr-1.5 inline size-5 align-[-2px]" />
                {`${receiveShown} ${requestLabel}`}
              </span>
            </span>
          </h2>
          <SwapTokenInfoButton faucetId={offerToken.faucetId} label={offerLabel} />
          <SwapTokenInfoButton faucetId={requestToken.faucetId} label={requestLabel} />
        </>
      }
      subtitle={
        <span className="text-body-sm font-bold text-muted">
          <TokenUsdValue
            amount={offerAmount}
            decimals={offerToken.decimals}
            faucetId={offerToken.faucetId}
            symbol={offerToken.symbol}
          />
          {/* Between two values only: a token with no price leaves no lone arrow. */}
          <ArrowGlyph className="mx-1 inline size-3.5 align-[-2px] first:hidden last:hidden" />
          <TokenUsdValue
            amount={requestAmount}
            decimals={requestToken.decimals}
            faucetId={requestToken.faucetId}
            symbol={requestToken.symbol}
          />
        </span>
      }
    />
  );

  const blocked = slippageOutOfRange || swapsPaused;
  // On a phone the swap is confirmed with a swipe, so a stray tap cannot place an order.
  const swipe = isMobile() && !command && (
    <SwipeToConfirm
      label={t('swipeToSwap')}
      onConfirm={submit}
      disabled={blocked}
      loading={submitting}
      accent="swap"
      data-testid="swap-submit"
    />
  );
  const notices = (submitError || swapsPaused || warningKey) && (
    <>
      {submitError && <p className="select-text text-center text-sm font-medium text-negative-ink">{submitError}</p>}
      {swapsPaused && (
        <Notice tone="warning" role="status" data-testid="swap-orders-paused">
          {t('swapsPaused')}
        </Notice>
      )}
      {warningKey && (
        <Notice tone="warning" role="status" data-testid="swap-fill-warning">
          {t(warningKey)}
        </Notice>
      )}
    </>
  );
  const settingsSummary = `${slippageOutOfRange ? '—' : `${slippageDraft}${t('percentSign')}`} · ${t(preset.labelKey)}`;

  const details = (
    <>
      {requestEdited && (
        <p className="face-heading mt-4 text-center text-body-sm text-muted">{t('swapReceiveTargetNote')}</p>
      )}
      <DetailCard face="heading" className="mt-6" listClassName="tx-stage-list">
        <DetailRow
          label={t('rate')}
          info={
            rate !== undefined && quote !== undefined ? (
              <InfoHint label={t('moreInfoAbout', { label: t('rate') })} data-testid="swap-rate-info">
                {t('swapRateNote', {
                  slippage: `${slippageBpsToPercent(slippageBps)}%`,
                  fee: `${feePpmToPercent(quote.price.feePpm)}%`
                })}
              </InfoHint>
            ) : undefined
          }
          data-testid="swap-rate-row"
        >
          {rate !== undefined && (
            <AnimatedNumber
              value={rate}
              format={value => `1 ${offerLabel} ≈ ${formatRateValue(value)} ${requestLabel}`}
            />
          )}
        </DetailRow>
        {requestEdited && (
          <DetailRow label={t('swapExactPayAmount')} stacked data-testid="swap-exact-pay-row">
            <span className="break-all">
              <TokenAmount amount={offerAmount} symbol={offerLabel} formatting="exact" />
            </span>
          </DetailRow>
        )}
        {verdict !== undefined && (
          <DetailRow
            label={t('swapFillStatus')}
            sub={
              expected !== undefined ? (
                <>
                  {t('swapVerdictExpected', { amount: expected, symbol: requestLabel })}
                  <TokenUsdValue
                    amount={expected}
                    decimals={requestToken.decimals}
                    faucetId={requestToken.faucetId}
                    symbol={requestToken.symbol}
                    className="block"
                  />
                </>
              ) : undefined
            }
            className={blocksSubmit ? 'text-negative-ink' : undefined}
            data-testid="swap-verdict-row"
          >
            <span data-verdict={verdict}>{t(SWAP_VERDICT_LABEL_KEYS[verdict])}</span>
          </DetailRow>
        )}
        <DetailRow label={t('usuallyFillsIn')} data-testid="swap-fills-in-row">
          {formatFillsIn(t, quote)}
        </DetailRow>
        {networkFee && (
          <DetailRow
            label={t('networkFeeMax')}
            token={networkFeeDetails?.faucetId ? { faucetId: networkFeeDetails.faucetId } : undefined}
            sub={
              networkFeeDetails && (
                <TokenUsdValue {...networkFeeDetails} faucetId={networkFeeDetails.faucetId ?? undefined} />
              )
            }
            info={
              <InfoHint label={t('moreInfoAbout', { label: t('networkFeeMax') })} data-testid="swap-network-fee-info">
                {t('networkFeeEstimateNote')}
              </InfoHint>
            }
          >
            {networkFee}
          </DetailRow>
        )}
        <DetailDisclosure
          title={t('advancedOptions')}
          summary={privateOrdersEnabled ? t(orderType) : settingsSummary}
          summarySub={privateOrdersEnabled ? settingsSummary : undefined}
          summaryPlacement="end"
          // A slippage that blocks the swap stays in sight with its error.
          open={advancedOpen || slippageOutOfRange}
          onOpenChange={setAdvancedOpen}
          data-testid="swap-advanced-options"
        >
          {privateOrdersEnabled && (
            <DetailRow
              ref={orderTypeRowRef}
              label={t('swapOrderType')}
              onClick={() => setShowOrderType(true)}
              aria-haspopup="dialog"
              disabled={submitting}
              data-testid="swap-order-type-row"
            >
              <SwapOrderTypeTag orderType={orderType} size="sm" />
            </DetailRow>
          )}
          <SettingRow
            label={t('swapSlippage')}
            value={slippageOutOfRange ? '—' : `${slippageDraft}${t('percentSign')}`}
            open={openSetting === 'slippage'}
            onToggle={() => toggleSetting('slippage')}
            info={
              <InfoHint label={t('moreInfoAbout', { label: t('swapSlippage') })} data-testid="swap-slippage-info">
                {t(requestEdited ? 'swapReceiveSlippageNote' : 'swapSlippageNote')}
              </InfoHint>
            }
            data-testid="swap-slippage-row"
          >
            <AnimatePresence initial={false}>
              {(openSetting === 'slippage' || slippageOutOfRange) && (
                <motion.div
                  key="slippage"
                  className="overflow-hidden"
                  initial={reveal.initial}
                  animate={reveal.animate}
                  exit={reveal.exit}
                  transition={reveal.transition}
                >
                  <div className="pb-3">
                    <TextField
                      size="sm"
                      containerClassName="w-32"
                      inputMode="decimal"
                      enterKeyHint="done"
                      aria-label={t('swapSlippage')}
                      value={slippageDraft}
                      disabled={submitting}
                      clearable={false}
                      onChange={event => onSlippageChange(event.target.value)}
                      trailing={<span className="text-body text-muted">{t('percentSign')}</span>}
                      errorId="swapSlippageRange"
                      error={slippageOutOfRange ? t('swapSlippageRange', SLIPPAGE_PERCENT_BOUNDS) : undefined}
                      errorTestId="swap-slippage-range"
                      data-testid="swap-slippage-percent"
                    />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </SettingRow>
          <SettingRow
            label={t('swapExpiryLabel')}
            value={t(preset.labelKey)}
            open={openSetting === 'expiry'}
            onToggle={() => toggleSetting('expiry')}
            info={
              <InfoHint label={t('moreInfoAbout', { label: t('swapExpiryLabel') })} data-testid="swap-expiry-info">
                {t('swapExpiryNote', { amount: `${offerAmount} ${offerLabel}` })}
              </InfoHint>
            }
            data-testid="swap-expiry-row"
          >
            <AnimatePresence initial={false}>
              {openSetting === 'expiry' && (
                <motion.div
                  key="expiry"
                  className="overflow-hidden"
                  initial={reveal.initial}
                  animate={reveal.animate}
                  exit={reveal.exit}
                  transition={reveal.transition}
                >
                  <div className="pb-3">
                    <SegmentedControl
                      items={presetItems}
                      value={preset.id}
                      onChange={onPresetChange}
                      size="sm"
                      layout="fill"
                      aria-label={t('swapExpiryLabel')}
                      data-testid="swap-expiry-preset"
                      className="w-full"
                    />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </SettingRow>
          <DetailRow label={t('swapAutoConsume')} className="items-center">
            <Toggle
              data-testid="swap-auto-consume"
              accent="swap"
              checked={autoConsume}
              onCheckedChange={onAutoConsumeChange}
              disabled={submitting}
              aria-label={t('swapAutoConsume')}
            />
          </DetailRow>
        </DetailDisclosure>
      </DetailCard>
    </>
  );

  return (
    <>
      {command ? (
        <ReviewLayout
          hero={hero}
          accent="swap"
          dividers={false}
          primary={{
            label: t('swap'),
            onPress: submit,
            disabled: blocked,
            loading: submitting,
            'data-testid': 'swap-submit'
          }}
          secondary={{ label: t('back'), onPress: onGoBack, disabled: submitting }}
          beforeActions={notices}
        >
          {details}
        </ReviewLayout>
      ) : (
        <div className="flex h-full min-h-0 flex-col bg-app-bg">
          <NetworkModeBanner />
          <FlowLayout
            title={t('reviewSwap')}
            headerAlign="center"
            // A submission in flight holds the whole intent still.
            onBack={() => !submitting && onGoBack()}
            onClose={() => !submitting && onClose()}
            footer={
              <div className="flex flex-col gap-2">
                {notices}
                {swipe || (
                  <Button
                    type="button"
                    title={t('swap')}
                    variant={ButtonVariant.Primary}
                    accent="swap"
                    onClick={submit}
                    isLoading={submitting}
                    disabled={blocked || submitting}
                    data-testid="swap-submit"
                    className="w-full max-w-none"
                  />
                )}
              </div>
            }
          >
            {hero}
            {details}
          </FlowLayout>
        </div>
      )}
      {/* The shared Drawer closes itself on a mobile back, in the overlay tier, before the flow's own handler. */}
      {privateOrdersEnabled && (
        <TransferTypeDrawer
          variant="swap"
          open={showOrderType && !submitting}
          anchorRef={orderTypeRowRef}
          onOpenChange={setShowOrderType}
          value={orderType}
          onChange={next => {
            if (submitting) return;
            onOrderTypeChange(next);
          }}
        />
      )}
    </>
  );
};
