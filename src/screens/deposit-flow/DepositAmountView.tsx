import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { AmountInput } from 'components/AmountInput';
import { AnimatedAmountText } from 'components/AnimatedAmountText';
import { NetworkLogo } from 'components/NetworkChip';
import { TokenLogo } from 'components/TokenLogo';
import { Button } from 'components/ui/Button';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { hapticLight } from 'lib/mobile/haptics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { cn } from 'lib/ui/util';

import { type DepositRouteOption, DepositRoutePicker } from './DepositRoutePicker';
import {
  DepositAmount,
  depositAmountText,
  DepositFactCard,
  DepositFactRow,
  DepositFeeValue,
  DepositNotice,
  useUsdEstimateText
} from './parts';
import * as s from './styles';
import type {
  DepositAmountValue,
  DepositFee,
  DepositLayout,
  DepositNetworkDisplay,
  DepositTokenDisplay
} from './types';

/** A total longer than this many characters drops from 26px to 20px, as the mock-up's `quote()` does. */
const LONG_TOTAL_CHARS = 8;
/** Room for an 18-decimal amount; a paste past it is cut. */
const MAX_AMOUNT_CHARS = 40;

/** The id that reports the cap notice on screen, or null when no cap notice shows. */
function capErrorIdOf(capUsd: number | undefined, unpriced: string | undefined): UserErrorId | null {
  if (capUsd !== undefined) return 'bridgeDepositBalanceCapExceeded';
  if (unpriced !== undefined) return 'bridgeDepositBalanceCapUnpriced';
  return null;
}

export interface DepositAmountViewProps {
  /** `extension` takes the popup's tighter sizes (`.phone.ext`). Defaults to `mobile`. */
  layout?: DepositLayout;
  /** The typed amount: exact decimal text in source-token units, or '' when empty. */
  amount: string;
  onAmountChange: (value: string) => void;
  /** The source token's decimals: the field takes no more fraction digits than these. */
  decimals: number;
  /** The typed amount in USD. Omit while there is no price: the line under the amount stays empty. */
  amountUsd?: number;
  /** The token the user sends, on `network`. */
  sourceToken: DepositTokenDisplay;
  /** The token that arrives in the wallet. */
  receivedToken: DepositTokenDisplay;
  network: DepositNetworkDisplay;
  /** Opens the caller's token-and-network sheet. */
  onSelectToken: () => void;
  bridgeFee: DepositFee;
  /**
   * True (the default) when the route takes its fee out of the amount: the fee reads "− 0.21 USDC". False when the
   * fee comes on top of the amount (a quote for an exact received amount): the fee has no minus sign.
   */
  bridgeFeeDeducted?: boolean;
  /** The chosen route's name (Agglayer, Epoch). */
  routeName: string;
  /** The routes that can take this pair, the chosen one included: the Route row opens them when there is more than one. */
  routes: readonly DepositRouteOption[];
  onSelectRoute: (id: string) => void;
  /** The page takes over from the one where this route was picked: the list of routes shows once and closes. */
  routePicked?: boolean;
  /** The route's arrival time, already translated. Omit to leave it out. */
  arrivesIn?: string;
  /**
   * Who pays the network gas, already translated (the mock-up's `fees().gas`). Defaults to "Paid by Bread", the relay
   * routes' value.
   */
  networkGas?: string;
  /**
   * The relay fee, when the relayer takes its gas out of the deposit. The gas row then reads "Relay fee" with this
   * value, in the source token, in the place of `networkGas`.
   */
  relayFee?: DepositFee;
  relayFeeLabel?: string;
  relayFeeEstimate?: DepositFee;
  /** What arrives, in `receivedToken` units. Omit while there is no quote: the total reads 0.00. */
  received?: DepositAmountValue;
  /** `received` in USD. */
  receivedUsd?: number;
  /**
   * The lowest amount that arrives, in `receivedToken` units. When it is set, `received` is an estimate: the total
   * reads "≈" and this amount has its own row.
   */
  receivedMinimum?: DepositAmountValue;
  /** The deposit would take the wallet over its cap: the cap notice shows with the cap in USD. */
  depositCapUsd?: number;
  /**
   * The cap cannot be checked because the token has no price: this text shows in a negative notice. Ignored while
   * `depositCapUsd` is set.
   */
  depositCapUnpriced?: string;
  /** A field under the receipt card, above the notices: the refund address of a NEAR Intents deposit. */
  field?: React.ReactNode;
  /** Another notice under the cap notice, such as a test-funds warning. */
  notice?: React.ReactNode;
  /** The amount can be reviewed. "Review" stays disabled while false. */
  isValidAmount: boolean;
  onReview: () => void;
}

/** A total that the rolling figure can draw: plain digits, not "<0.000001" or a dash. */
const PLAIN_AMOUNT = /^\d+(?:\.\d+)?$/;

const APPROX_PREFIX = '≈ ';

/** The "You receive" figure. Memoized: its digits are measured on each render, so it draws only when its value changes. */
const ReceivedTotal = React.memo<{
  text: string;
  symbol: string;
  logoFaucetId: string | undefined;
  estimated?: boolean;
}>(({ text, symbol, logoFaucetId, estimated = false }) => {
  const displayText = estimated ? `${APPROX_PREFIX}${text}` : text;
  return (
    <span className={cn('inline-flex items-center gap-2', text.length > LONG_TOTAL_CHARS && s.TOT_VALUE_LONG)}>
      <TokenLogo faucetId={logoFaucetId} size="sm" className="shrink-0" />
      {PLAIN_AMOUNT.test(text) && (
        <span aria-hidden="true" className="inline-flex items-center gap-[0.25em]">
          {estimated && APPROX_PREFIX}
          <AnimatedAmountText value={text} group={null} caret={null} />
          {symbol}
        </span>
      )}
      <span className={cn(PLAIN_AMOUNT.test(text) && 'sr-only')} data-testid="deposit-receipt-total-amount">
        {`${displayText} ${symbol}`}
      </span>
    </span>
  );
});

/**
 * The deposit amount screen: the amount centered with the token-and-network button under it, as Send's amount step,
 * then the receipt (the Route row, its fees and the "You receive" total), the deposit cap notice and the pinned
 * "Review" button. The caller draws the page header above it.
 */
export const DepositAmountView: React.FC<DepositAmountViewProps> = ({
  layout = 'mobile',
  amount,
  onAmountChange,
  decimals,
  amountUsd,
  sourceToken,
  receivedToken,
  network,
  onSelectToken,
  bridgeFee,
  bridgeFeeDeducted = true,
  routeName,
  routes,
  onSelectRoute,
  routePicked,
  arrivesIn,
  networkGas,
  relayFee,
  relayFeeLabel,
  relayFeeEstimate,
  received,
  receivedUsd,
  receivedMinimum,
  depositCapUsd,
  depositCapUnpriced,
  field,
  notice,
  isValidAmount,
  onReview
}) => {
  const { t } = useTranslation();
  // The cap notices are the deposit screen's cap errors: they have the same ids there.
  useUserVisibleError(capErrorIdOf(depositCapUsd, depositCapUnpriced), 'notice');
  const ext = layout === 'extension';
  // Nothing typed is worth nothing: the line holds its place, so the amount and the token button stay one group.
  const amountUsdText = useUsdEstimateText(Number(amount) > 0 ? amountUsd : 0);
  const receivedUsdText = useUsdEstimateText(received ? receivedUsd : undefined);
  const totalText = received ? depositAmountText(received, 'down', receivedToken.symbol) : '0.00';

  const onValueChange = (value: string | undefined) => {
    const next = value ?? '';
    if ((next.split('.')[1] ?? '').length > decimals) return;
    onAmountChange(next);
  };

  return (
    <HomeGroupPaneBody
      top="header"
      footer={
        <Button
          title={t('review')}
          accent="send"
          onClick={onReview}
          disabled={!isValidAmount}
          className="w-full max-w-none disabled:bg-accent-send disabled:opacity-40"
          data-testid="deposit-amount-review"
        />
      }
    >
      <div className={cn(s.BASE, 'flex flex-col', s.TOP_AFTER_HEADER.amount[layout])}>
        <AmountInput
          preservePrecision
          value={amount}
          onValueChange={onValueChange}
          decimalsLimit={decimals}
          maxLength={MAX_AMOUNT_CHARS}
          placeholder="0"
          align="center"
          size={ext ? 'default' : 'hero'}
          showDivider={false}
          aria-label={t('amount')}
          secondary={
            <span
              className={cn('block min-h-6 font-heading text-base font-bold break-all text-muted', !ext && '-mt-2')}
              aria-live="polite"
              data-testid="deposit-amount-usd"
            >
              {amountUsdText}
            </span>
          }
          data-testid="deposit-amount-input"
        />
        <button
          type="button"
          onClick={() => {
            hapticLight();
            onSelectToken();
          }}
          aria-haspopup="dialog"
          aria-label={t('depositFlowTokenOnNetworkChange', { token: sourceToken.symbol, network: network.name })}
          className={cn(s.TK4, ext ? 'mt-2.5' : 'mt-3')}
          data-testid="deposit-token-selector"
        >
          <span className={s.TK4_SEG}>
            <TokenLogo faucetId={sourceToken.logoFaucetId} size="md" className={s.LOGO_24} />
            {sourceToken.symbol}
          </span>
          <span className={s.TK4_SEG_NEXT}>
            <span className="flex size-6 items-center justify-center [&>*]:!size-6" data-testid="deposit-network-logo">
              <NetworkLogo kind="ethereum" network={network.id} size="md" />
            </span>
            <Icon name={IconName.ChevronDown} fill="currentColor" aria-hidden="true" className={s.ICON_14} />
          </span>
        </button>

        <DepositFactCard layout={layout} className={ext ? 'mt-3.5' : 'mt-4'} data-testid="deposit-receipt">
          <DepositRoutePicker
            routes={routes}
            routeName={routeName}
            arrivesIn={arrivesIn}
            receivedToken={receivedToken}
            onSelect={onSelectRoute}
            closeOnMount={routePicked}
            fees={
              <>
                <DepositFactRow
                  label={t('depositFlowBridgeFee')}
                  token={bridgeFee.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
                  data-testid="deposit-receipt-fee"
                >
                  <DepositFeeValue fee={bridgeFee} symbol={sourceToken.symbol} minusSign={bridgeFeeDeducted} />
                </DepositFactRow>
                {relayFeeEstimate !== undefined && (
                  <DepositFactRow
                    label={t('depositFlowRelayFeeEstimate')}
                    token={relayFeeEstimate.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
                    data-testid="deposit-receipt-relay-fee-estimate"
                  >
                    <DepositFeeValue fee={relayFeeEstimate} symbol={sourceToken.symbol} />
                  </DepositFactRow>
                )}
                {relayFee === undefined ? (
                  <DepositFactRow label={t('depositFlowNetworkGas')} data-testid="deposit-receipt-gas">
                    {networkGas ?? t('depositFlowPaidByBread')}
                  </DepositFactRow>
                ) : (
                  <DepositFactRow
                    label={relayFeeLabel ?? t('depositFlowRelayFee')}
                    token={relayFee.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
                    data-testid="deposit-receipt-relay-fee"
                  >
                    <DepositFeeValue fee={relayFee} symbol={sourceToken.symbol} minusSign={bridgeFeeDeducted} />
                  </DepositFactRow>
                )}
                {receivedMinimum !== undefined && (
                  <DepositFactRow
                    label={t('oneClickMinimumReceived')}
                    token={{ faucetId: receivedToken.logoFaucetId }}
                    data-testid="deposit-receipt-received-minimum"
                  >
                    <DepositAmount value={receivedMinimum} symbol={receivedToken.symbol} rounding="down" />
                  </DepositFactRow>
                )}
              </>
            }
            total={
              <div className={cn(s.TOT, ext && s.TOT_EXT)} data-testid="deposit-receipt-total">
                <span className={s.TOT_LABEL}>{t('depositFlowYouReceive')}</span>
                <b className={s.TOT_VALUE}>
                  <ReceivedTotal
                    text={totalText}
                    symbol={receivedToken.symbol}
                    logoFaucetId={receivedToken.logoFaucetId}
                    estimated={received !== undefined && receivedMinimum !== undefined}
                  />
                  <small className={s.TOT_SMALL}>{receivedUsdText}</small>
                </b>
              </div>
            }
          >
            <div className={cn(s.BODY_STACK, 'pt-2')}>
              {field}
              {depositCapUsd !== undefined && (
                <DepositNotice
                  kind="negative"
                  role="alert"
                  title={t('depositFlowOverCapTitle')}
                  data-testid="deposit-cap-notice"
                >
                  {t('depositFlowOverCapBody', { cap: formatUsdDisplay(depositCapUsd, { minimumFractionDigits: 0 }) })}
                </DepositNotice>
              )}
              {depositCapUsd === undefined && depositCapUnpriced !== undefined && (
                <DepositNotice kind="negative" role="alert" data-testid="deposit-cap-unpriced">
                  {depositCapUnpriced}
                </DepositNotice>
              )}
              {notice}
            </div>
          </DepositRoutePicker>
        </DepositFactCard>
      </div>
    </HomeGroupPaneBody>
  );
};
