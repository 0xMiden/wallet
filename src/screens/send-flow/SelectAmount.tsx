import React from 'react';

import clsx from 'clsx';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { ACCENT_CLASSES, FlowAccent } from 'components/flow/accent';
import { FlowFooter } from 'components/flow/FlowFooter';
import { TokenAmountInput } from 'components/TokenAmountInput';
import { TokenLogo } from 'components/TokenLogo';
import { Avatar } from 'components/ui/Avatar';
import { TokenAmount, UsdAmount } from 'components/ui/TokenAmount';
import { balanceLowerBound } from 'lib/i18n/numbers';
import { tokenQuote } from 'lib/miden/swap/tokens';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { holdingValue, quoteExpiryMs, usdQuoteStatus } from 'lib/prices/amount';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { useWalletStore } from 'lib/store';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { isUserErrorId, UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { AmountShortcuts } from 'screens/send-flow/AmountShortcuts';
import { PRIMARY_HEX } from 'utils/brand-colors';

import { BridgeNetwork } from './bridge-networks';
import { UITokenWithPendingBalance } from './types';

// Placeholder-circle background before a token/network is chosen. Not a design-system token —
// carried over from the pre-Avatar literal as-is; a later token-cleanup pass maps it to one.
const PLACEHOLDER_BLUE = '#2F6BED';

export interface SelectAmountProps {
  token?: UITokenWithPendingBalance;
  amount: string;
  isValidAmount: boolean;
  error?: string;
  errorId?: UserErrorId | null;
  /**
   * Keep the field's invalid (red) state for `error` but leave its message to the caller, which
   * draws it elsewhere (the swap's fee notice sits under the token, with its own action).
   */
  hideErrorText?: boolean;
  /** See `AmountInput`: the message takes the first line's place under the amount. */
  errorInPlace?: boolean;
  /** Overrides the amount label (e.g. "Select Amount", "You Pay"). */
  label?: React.ReactNode;
  /** Overrides the Confirm button label in the page variant. */
  confirmTitle?: string;
  showNetworkPill?: boolean;
  showBalanceHelper?: boolean;
  /** False says "200 available" with no token name, where the selector under it already names the token. */
  showBalanceSymbol?: boolean;
  /** See `AmountInput`: the lines close under the amount, the selector apart. */
  groupLines?: boolean;
  /** See `AmountInput`: the compact arrangement while the keyboard is up. */
  tucked?: boolean;
  /** See `TokenAmountInput`: no USD line for a token with no price. */
  hideUnavailableUsd?: boolean;
  /** The USD value of the available balance, under the Available line. Defaults to true. */
  showBalanceFiat?: boolean;
  /** See `TokenAmountInput`: the amount's USD line in the helper's heading type, zero when empty. */
  prominentEstimate?: boolean;
  /** False drops the token/USD switch beside the amount, where the token picker already names the token. */
  showUnitToggle?: boolean;
  /** Show spendable-balance shortcuts on amount-entry fields that support them. */
  showAmountShortcuts?: boolean;
  children?: React.ReactNode;
  onAmountChange: (amount: string) => void;
  onSelectToken: () => void;
  tokenAnchorRef?: React.Ref<HTMLButtonElement>;
  /** Required in the default (page) variant, which renders its own Confirm CTA. */
  onConfirm?: () => void;
  /**
   * `embedded` strips the full-screen chrome (network pill, scroll container,
   * Confirm button) so the field can be stacked — the swap screen renders two of
   * these (You Pay / You Receive) under one shared Confirm. The available-balance
   * helper is NOT stripped by `embedded`; it's controlled by `showBalanceHelper`
   * (#461). Defaults to the standalone page layout used by the send flow.
   */
  embedded?: boolean;
  /**
   * The flow this field belongs to. Its action colour draws every affordance the field owns — the
   * token chevron, the network pill and the page variant's Confirm button — so a flow's screen
   * carries one colour throughout (design-system.md, "Action colours").
   */
  accent?: FlowAccent;
  /**
   * The token's name in the selector and the Available line, such as a testnet label. Defaults to `token.name`, which
   * still keys the logo.
   */
  tokenLabel?: string;
  /** Cross-chain deposit — swaps the Miden chip for a destination-network selector. */
  isBridge?: boolean;
  /** Chosen destination network (bridge only). */
  network?: BridgeNetwork;
  /** Token symbol every bridged transfer arrives as (USDC). */
  outputSymbol?: string;
  /** Optional custom header rendered above the amount (e.g. the bridge-deposit "wallet connected · Miden Bridge" title). */
  title?: React.ReactNode;
  /** Show a skeleton in place of the amount while it is being computed (e.g. the swap receive quote). */
  loading?: boolean;
  amountDisplayValue?: string;
  /** The name the token's logo carries to the flow's next step under (`data-carry`). */
  logoCarry?: string;
  /** What an empty field shows. Defaults to `AmountInput`'s own. */
  amountPlaceholder?: string;
  amountDecimalsLimit?: number;
  amountMaxLength?: number;
  /**
   * Inset the page variant at the 16px page margin instead of the send flow's own, and start it at
   * the height the earn pages start under their header. For a page whose header sits on that margin
   * (the earn deposit step), so the field lines up under the back button and its first line starts
   * where the vault page's does.
   */
  pageInset?: boolean;
  /** Draw the accent rule under a typed amount. The earn deposit step turns it off. */
  showAmountDivider?: boolean;
  onSelectNetwork?: () => void;
}

/**
 * Preserve the usual 4dp limit, expanding for tiny balances, then trim trailing zeros.
 *
 * Rounded DOWN, so the "Available" figure is never larger than the amount the
 * form will accept. The native token's cap is `balance - fee reserve`, which
 * makes a long fractional tail the normal case rather than the exception: a
 * 12.345678 balance caps at 12.045677999…, which rounds to "12.0457" — and a
 * user who reads that back into the field is over the cap and rejected, with no
 * Max button to fall back on.
 */
export const SelectAmount: React.FC<SelectAmountProps> = ({
  token,
  amount,
  isValidAmount,
  error,
  errorId,
  hideErrorText = false,
  errorInPlace = false,
  showBalanceSymbol = true,
  groupLines = false,
  tucked = false,
  hideUnavailableUsd = false,
  label,
  confirmTitle,
  showNetworkPill = true,
  showBalanceHelper = true,
  showBalanceFiat = true,
  prominentEstimate = false,
  showUnitToggle = true,
  showAmountShortcuts = false,
  children,
  onAmountChange,
  onSelectToken,
  tokenAnchorRef,
  onConfirm,
  embedded = false,
  accent = 'brand',
  tokenLabel,
  isBridge = false,
  network,
  outputSymbol,
  title,
  loading,
  amountDisplayValue,
  amountPlaceholder,
  logoCarry,
  amountDecimalsLimit,
  amountMaxLength,
  pageInset = false,
  showAmountDivider = true,
  onSelectNetwork
}) => {
  const { t } = useTranslation();
  const [shortcutSelection, setShortcutSelection] = React.useState(0);
  const accentClasses = ACCENT_CLASSES[accent];

  const prices = useWalletStore(state => state.tokenPrices);
  const quote = token ? tokenQuote(prices, token.id, token.name) : undefined;
  useQuoteClock(quoteExpiryMs(quote));
  const price = usdQuoteStatus(quote) === 'ready' ? quote?.price : undefined;
  // An amount typed here is converted to base units with `token.decimals`. When
  // those decimals are the unknown-token placeholder's guess, that conversion
  // does not mean what the user thinks: "1" becomes 10^6 base units for a faucet
  // that may actually count in 10^18, so the transfer that leaves the wallet is
  // a different quantity from the one on screen. There is no honest way to
  // denominate a transfer in a unit we cannot read, so the flow stops here
  // rather than at the confirmation.
  const scaleIsKnown = token === undefined || token.scaleIsKnown;
  const canProceed = !!token && scaleIsKnown && isValidAmount && (!isBridge || !!network);
  const amountErrorId = errorId === undefined && isUserErrorId(error) ? error : errorId;
  const amountError = !hideErrorText && error && (amount || error !== 'invalidAmount') ? t(error) : undefined;
  useUserVisibleError(
    !amountError && showBalanceHelper && token && token.balance !== null && !scaleIsKnown ? 'unknownTokenScale' : null,
    'inline',
    undefined,
    { kind: 'token_scale', tokenScaleProducer: 'select_amount' }
  );

  // Stacked on the swap page, the selector is the Deposit page's: 36px with a 24px logo and 15px text.
  const compactSelector = embedded && !tokenAnchorRef;
  const tokenSelector = (
    <button
      ref={tokenAnchorRef}
      type="button"
      aria-haspopup={tokenAnchorRef ? 'dialog' : undefined}
      data-testid="send-token-selector"
      onClick={() => {
        hapticLight();
        onSelectToken();
      }}
      className={clsx(
        'flex max-w-full items-center gap-1.5 cursor-pointer rounded-full bg-input-bg',
        tokenAnchorRef
          ? 'px-3 py-2 hover:bg-fill-pressed'
          : compactSelector
            ? 'h-9 pr-2.5 pl-1.5'
            : 'py-1.5 pr-2.5 pl-1.5'
      )}
    >
      {token ? (
        <span className="inline-flex shrink-0" data-carry={logoCarry}>
          <TokenLogo faucetId={token.id} size="sm" />
        </span>
      ) : embedded ? (
        <Avatar size={24} icon={<span className="text-sm font-bold">$</span>} color={PLACEHOLDER_BLUE} />
      ) : null}
      <span
        className={clsx(
          'min-w-0 truncate font-heading font-bold text-ink',
          compactSelector ? 'text-[15px]' : 'text-xl'
        )}
      >
        {token ? (tokenLabel ?? token.name) : t('selectAToken')}
      </span>
      <Icon
        name={IconName.ChevronDown}
        size="xs"
        className={clsx(accentClasses.text, compactSelector && 'size-3.5!')}
        fill="currentColor"
      />
    </button>
  );

  // Cross-chain: a token row connected to a destination-network row, so it
  // reads as "send <token> → arrives as <outputSymbol> on <network>".
  const bridgeSelector = (
    <div className="flex flex-col">
      <button
        type="button"
        data-testid="send-token-selector"
        onClick={() => {
          hapticLight();
          onSelectToken();
        }}
        className="flex items-center gap-3 text-left"
      >
        {token ? (
          <TokenLogo faucetId={token.id} size="md" />
        ) : (
          <Avatar size={36} icon={<span className="text-lg font-bold">$</span>} color={PRIMARY_HEX} />
        )}
        <span className="font-heading text-2xl font-bold text-ink">
          {token ? (tokenLabel ?? token.name) : t('selectAToken')}
        </span>
        <Icon name={IconName.ChevronRightLucide} size="sm" className={accentClasses.text} />
      </button>

      {/* Connector aligning the two circle icons */}
      <div className="my-1 ml-4.25 h-4 w-0.5 bg-grey-300" />

      <button
        type="button"
        onClick={() => {
          hapticLight();
          onSelectNetwork?.();
        }}
        className="flex items-start gap-3 text-left"
      >
        <Avatar
          size={36}
          icon={<Icon name={IconName.Globe} size="sm" className={ACCENT_CLASSES.brand.on} fill="currentColor" />}
          color={PRIMARY_HEX}
        />
        <div className="flex flex-col">
          <span className="font-heading text-2xl font-bold text-muted flex items-center gap-1">
            {network ? (
              <>
                <span className="text-muted">{t('network')}</span>
                <span>{network.name}</span>
              </>
            ) : (
              t('selectNetwork')
            )}
            <Icon name={IconName.ChevronRightLucide} size="sm" className={accentClasses.text} />
          </span>
          {network && (
            <span className="text-xs text-muted">
              {t('receiveOnArrivesAs', { network: network.name, symbol: outputSymbol })}
            </span>
          )}
        </div>
      </button>
    </div>
  );

  let helper: React.ReactNode = null;
  if (token && showBalanceHelper) {
    const availableBalance =
      scaleIsKnown && token.balance !== null ? balanceLowerBound(token.balance, token.decimals) : null;
    const availableFiat =
      availableBalance !== null && price !== undefined ? holdingValue(availableBalance, price) : null;
    // Built once per render, not per frame: `token` is only known here, inside the branch.
    helper = (
      <>
        <span className="font-heading text-muted text-base font-bold">
          {/* Same guessed scale as the amount above — quoting a spendable
              balance from it would be inviting the user to act on a number the
              wallet cannot stand behind. */}
          {/* Keyed by token, so a different token lands its own balance instead of counting from the
              last token's; a new balance for the same token still counts. A balance still pending
              quotes no number, so it reads as loading whatever its scale. */}
          {scaleIsKnown || token.balance === null ? (
            <TokenAmount
              key={token.id}
              amount={availableBalance}
              placeholder={t('loading')}
              {...(showBalanceSymbol
                ? { prefix: `${t('available')} `, symbol: tokenLabel ?? token.name }
                : { grouping: true, renderText: (amount: string) => t('balanceAvailable', { amount }) })}
              minimumFractionDigits={4}
              rounding="down"
              animated
            />
          ) : (
            t('unknownTokenScale')
          )}
        </span>
        {/* Only show the fiat approximation when we actually have a price — swap
            DEX tokens carry no fiatPrice, so a "$0.00" line would be misleading. */}
        {showBalanceFiat && scaleIsKnown && price !== undefined && (
          <UsdAmount
            key={token.id}
            className="font-heading text-muted text-base font-bold"
            amount={availableFiat}
            rounding="down"
            placeholder={null}
            grouping={false}
            renderText={value => t('approxFiatValue', { value })}
            animated
          />
        )}
      </>
    );
  }

  const amountField = (
    <TokenAmountInput
      assetId={token?.id ?? ''}
      symbol={token?.name ?? ''}
      decimals={token?.decimals ?? 0}
      scaleIsKnown={!!token?.scaleIsKnown}
      label={label ?? (title ? undefined : t('selectAmount'))}
      value={amount}
      tokenIntentKey={shortcutSelection}
      prominentEstimate={prominentEstimate}
      showUnitToggle={showUnitToggle}
      unfocusedDisplayValue={amountDisplayValue}
      placeholder={amountPlaceholder}
      decimalsLimit={amountDecimalsLimit ?? (token ? token.decimals : 6)}
      maxLength={amountMaxLength}
      invalid={!!error}
      errorId={hideErrorText ? null : amountErrorId}
      error={amountError}
      errorInPlace={errorInPlace}
      groupLines={groupLines}
      tucked={tucked}
      hideUnavailableUsd={hideUnavailableUsd}
      // The helper (available balance) is controlled by `showBalanceHelper`, not
      // by `embedded`: the swap "You Pay" field is embedded but must still show
      // how much is spendable (#461). Embedded callers that don't want it (e.g.
      // the swap "You Receive" field) pass showBalanceHelper={false}.
      helper={helper}
      tokenSelector={isBridge ? bridgeSelector : tokenSelector}
      accent={accent}
      showDivider={showAmountDivider && !!amount && !!token}
      data-testid="send-amount-input"
      loading={loading}
      aria-label={typeof label === 'string' ? label : undefined}
      onValueChange={value => onAmountChange(value || '')}
    />
  );

  const amountShortcuts = showAmountShortcuts && token && (
    <AmountShortcuts
      balance={token.balance}
      decimals={token.decimals}
      scaleIsKnown={token.scaleIsKnown}
      onAmountChange={value => {
        setShortcutSelection(selection => selection + 1);
        onAmountChange(value);
      }}
      disabled={loading}
      compact={embedded}
      className={accentClasses.ink}
    />
  );

  if (embedded) {
    return (
      <>
        {amountField}
        {amountShortcuts && <div className="mt-2">{amountShortcuts}</div>}
      </>
    );
  }

  return (
    <div className={clsx('flex flex-col h-full min-h-0 bg-app-bg', pageInset ? 'px-4' : isMobile() ? 'px-8' : 'px-6')}>
      <div className={clsx('flex flex-col flex-1 min-h-0 overflow-y-auto no-scrollbar', pageInset ? 'pt-7' : 'pt-10')}>
        {title}
        {showNetworkPill && !isBridge && (
          <span
            className={clsx(
              'self-start text-xs font-semibold px-3 py-1 rounded-full mb-3',
              accentClasses.tint,
              accentClasses.ink
            )}
          >
            {t('miden')}
          </span>
        )}
        {amountField}
        {amountShortcuts}
        {children}
      </div>

      <FlowFooter className="pt-4">
        <Button
          title={confirmTitle ?? t('confirm')}
          variant={ButtonVariant.Primary}
          accent={accent}
          onClick={onConfirm}
          // `onConfirm` is optional (the embedded variant omits it and returns
          // early above), so in this page variant a missing handler disables
          // the CTA rather than rendering a live-but-dead button.
          disabled={!canProceed || !onConfirm}
          data-testid="send-amount-confirm"
          className="w-full max-w-none"
        />
      </FlowFooter>
    </div>
  );
};
