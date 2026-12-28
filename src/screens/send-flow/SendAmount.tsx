import React, { useEffect, useRef, useState } from 'react';

import clsx from 'clsx';
import { AnimatePresence, motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { Button, ButtonVariant } from 'components/Button';
import { ContactAvatar } from 'components/contacts/ContactAvatar';
import { NetworkChip } from 'components/NetworkChip';
import { TokenAmountInput } from 'components/TokenAmountInput';
import { TokenLogo } from 'components/TokenLogo';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { TokenAmount } from 'components/ui/TokenAmount';
import { useMotion } from 'lib/animation';
import { durations } from 'lib/animation/durations';
import { easings } from 'lib/animation/easings';
import { balanceLowerBound } from 'lib/i18n/numbers';
import { useAmountKeyboardBar } from 'lib/mobile/amount-keyboard-bar';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { isUserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { truncateAddress } from 'utils/string';

import { AmountShortcuts, keyboardShortcutItems } from './AmountShortcuts';
import { getSendNetwork, SendNetworkId } from './bridge-networks';
import { SendStepLayout } from './SendStepLayout';
import { UIToken } from './types';

export interface SendAmountProps {
  embedded?: boolean;
  /** The token with its spendable balance (the native token's fee reserve already taken off). */
  token?: UIToken;
  amount: string;
  isValidAmount: boolean;
  /** Untranslated error key from the send form. */
  error?: string;
  errorDiagnostics?: UiEvidenceInput;
  /** The values of the error copy's placeholders. */
  errorValues?: Record<string, string>;
  recipientAddress: string;
  /** Keeps Max on screen but inert, while the token has no cap to fill it with. */
  maxDisabled?: boolean;
  /** Says Send is still checking a token it holds back from new sends until the Testnet document arrives. */
  tokenHeld?: boolean;
  /** Saved contact name for the recipient, shown instead of the address. */
  recipientName?: string;
  network?: SendNetworkId;
  onAmountChange: (amount: string) => void;
  onSelectToken: () => void;
  tokenAnchorRef?: React.Ref<HTMLButtonElement>;
  /** Opens Receive, offered when the account has no MIDEN for the fee. */
  onReceive: () => void;
  onBack: () => void;
  onConfirm: () => void;
}

/**
 * The send flow's amount step. The header names the recipient in a pill ("To Maya", with the
 * destination network); the amount is centred under it with the token pill and the available balance
 * beneath. The percentage shortcuts sit under Continue, on top of the keyboard, whose own accessory
 * bar the step hides on iOS.
 */
export const SendAmount: React.FC<SendAmountProps> = ({
  embedded,
  token,
  amount,
  isValidAmount,
  error,
  errorValues,
  errorDiagnostics,
  recipientAddress,
  maxDisabled,
  tokenHeld,
  recipientName,
  network,
  onAmountChange,
  onSelectToken,
  tokenAnchorRef,
  onReceive,
  onBack,
  onConfirm
}) => {
  const { t, i18n } = useTranslation();
  const [shortcutSelection, setShortcutSelection] = useState(0);
  // The field shows the keystroke at once. A later `amount` from the form replaces it,
  // including Max and a restored draft.
  const [draft, setDraft] = useState(amount);
  useEffect(() => {
    setDraft(amount);
  }, [amount]);
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const transition = useMotion({ duration: durations.normal, ease: easings.easeOutCubic });

  // A decimals guess converts the typed amount into the wrong base units, so
  // an unknown-scale token can't be sent (see SelectAmount).
  const scaleIsKnown = token === undefined || token.scaleIsKnown;
  const canProceed = !!token && scaleIsKnown && isValidAmount;
  const availableBalance = token && scaleIsKnown ? balanceLowerBound(token.balance, token.decimals) : 0;
  // The missing-fee shortfall is about the account, not the typed number, so it
  // gets a notice with a way out instead of turning the amount red. An empty
  // field isn't an invalid amount yet.
  const feeShortfall = error === 'insufficientFeeAsset';
  const amountError =
    error && !feeShortfall && (amount || error !== 'invalidAmount') ? t(error, errorValues) : undefined;
  const amountErrorDiagnostics: UiEvidenceInput | undefined =
    error === 'invalidAmount'
      ? { kind: 'invalid_amount', invalidAmountProducer: embedded ? 'command_send' : 'send_step' }
      : errorDiagnostics;
  useUserVisibleError(feeShortfall ? 'insufficientFeeAsset' : null, 'notice');
  useUserVisibleError(token && !scaleIsKnown ? 'unknownTokenScale' : null, 'inline', undefined, {
    kind: 'token_scale',
    tokenScaleProducer: 'send_amount'
  });

  // An EVM network or a NEAR Intents chain (Solana, Bitcoin, NEAR). `NetworkLogo` finds each mark by its id.
  const bridgeNetwork = network && network !== 'miden' ? getSendNetwork(network) : undefined;
  const pageActive = usePageActive();
  // On iPhone the shortcuts are the keyboard's own accessory row (native), there only while it is up.
  const shortcutItems =
    token && !embedded && pageActive
      ? keyboardShortcutItems(
          token.balance,
          token.decimals,
          scaleIsKnown,
          () => i18n.resolvedLanguage ?? i18n.language,
          t('max')
        )
      : null;
  const fieldRef = useRef<HTMLDivElement>(null);
  const onKeyboard = useAmountKeyboardBar(
    fieldRef,
    shortcutItems?.map(item => ({
      id: item.id,
      label: item.label,
      emphasis: item.id === 'max',
      disabled: maxDisabled || item.disabled
    })) ?? null,
    id => {
      const item = shortcutItems?.find(candidate => candidate.id === id);
      if (!item || item.disabled || maxDisabled) return;
      setShortcutSelection(selection => selection + 1);
      onAmountChange(item.value);
    }
  );

  const shortcuts = () =>
    token && (
      <AmountShortcuts
        balance={token.balance}
        decimals={token.decimals}
        scaleIsKnown={scaleIsKnown}
        onAmountChange={value => {
          setShortcutSelection(selection => selection + 1);
          onAmountChange(value);
        }}
        disabled={maxDisabled}
        keepWhenEmpty={isMobile() && !embedded}
        testIdPrefix="send-amount"
        maxClassName="text-accent-tint-ink"
      />
    );

  const recipientPill = (
    <span
      className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-hairline py-1.5 pl-1.5 align-middle"
      data-testid="send-amount-recipient-pill"
    >
      <span className="sr-only">{t('enterAmount')}</span>
      <ContactAvatar address={recipientAddress} name={recipientName} size="sm" className="shrink-0" />
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 font-heading text-base text-muted">{t('to')}</span>
        <span
          data-testid="send-amount-recipient"
          data-carry="recipient"
          className={clsx('min-w-0 truncate font-heading font-bold text-ink', recipientName ? 'text-lg' : 'text-base')}
        >
          {/* The front and the account-id end: the full truncated form does not fit beside the network. */}
          {recipientName ?? truncateAddress(recipientAddress, false)}
        </span>
      </span>
      <span aria-hidden="true" className="ml-1.5 h-5 w-px shrink-0 bg-hairline" />
      {/* The outline is the pill; the chip's own fill would show as a second shape inside it. */}
      {bridgeNetwork ? (
        <NetworkChip
          kind="ethereum"
          network={bridgeNetwork.id}
          label={bridgeNetwork.name}
          className="shrink-0 bg-transparent pl-1"
        />
      ) : (
        <NetworkChip kind="miden" label={t('miden')} className="shrink-0 bg-transparent pl-1" />
      )}
    </span>
  );

  return (
    <SendStepLayout
      embedded={embedded}
      title={embedded ? t('enterAmount') : recipientPill}
      headerAlign="center"
      headerRule={false}
      onBack={onBack}
      footer={
        <div className="flex flex-col gap-3">
          <Button
            title={t('continue')}
            variant={ButtonVariant.Primary}
            accent="send"
            onClick={onConfirm}
            disabled={!canProceed}
            data-testid="send-amount-confirm"
            className="w-full max-w-none"
          />
          {!embedded && !onKeyboard && shortcuts()}
        </div>
      }
    >
      <div ref={fieldRef} className="contents">
        <TokenAmountInput
          assetId={token?.id ?? ''}
          symbol={token?.name ?? ''}
          decimals={token?.decimals ?? 0}
          decimalsLimit={token ? token.decimals : 6}
          scaleIsKnown={!!token?.scaleIsKnown}
          value={draft}
          tokenIntentKey={shortcutSelection}
          invalid={!!amountError}
          error={amountError}
          errorId={isUserErrorId(error) ? error : null}
          errorDiagnostics={amountErrorDiagnostics}
          showDivider={false}
          align="center"
          size="hero"
          showUnitToggle={false}
          prominentEstimate
          placeholder="0"
          className="mt-10"
          data-testid="send-amount-input"
          onValueChange={value => {
            const next = value || '';
            setDraft(next);
            onAmountChange(next);
          }}
        />
      </div>

      <div className="mt-6 flex flex-col items-center gap-3">
        <button
          ref={tokenAnchorRef}
          type="button"
          aria-haspopup={tokenAnchorRef ? 'dialog' : undefined}
          data-testid="send-token-selector"
          onClick={() => {
            hapticLight();
            onSelectToken();
          }}
          // An outline while there is a token to pick, filled once one is picked.
          className={clsx(
            'flex items-center gap-2 rounded-full border py-2 pr-4 pl-2',
            token ? 'border-transparent bg-fill hover:bg-fill-pressed' : 'border-hairline hover:bg-fill'
          )}
        >
          {token ? (
            <TokenLogo faucetId={token.id} size="md" />
          ) : (
            <span className="h-9 w-9 shrink-0 rounded-full bg-fill" aria-hidden="true" />
          )}
          <span className="font-heading text-xl font-bold text-ink">
            {token ? midenTokenLabel(bridgeConfig, token.id, token.name) : t('selectAToken')}
          </span>
          <Icon name={IconName.ChevronDown} size="xs" className="text-muted" fill="currentColor" />
        </button>
        {token && (
          <span className="font-heading text-base font-bold text-muted" data-testid="send-amount-available">
            {/* Keyed by token: a different token lands its balance, not a count from the last one. */}
            {scaleIsKnown ? (
              <TokenAmount
                key={token.id}
                amount={availableBalance}
                minimumFractionDigits={4}
                rounding="down"
                renderText={text =>
                  t('sendAmountAvailable', { amount: `${text} ${midenTokenLabel(bridgeConfig, token.id, token.name)}` })
                }
                animated
              />
            ) : (
              t('unknownTokenScale')
            )}
          </span>
        )}
        {embedded && <div className="w-full">{shortcuts()}</div>}
      </div>

      {tokenHeld && (
        <Notice
          tone="warning"
          icon={<Icon name={IconName.Information} size="xs" fill="currentColor" />}
          className="mt-4"
          data-testid="send-amount-held-notice"
        >
          {t('sendTokenAvailabilityChecking')}
        </Notice>
      )}

      <AnimatePresence initial={false}>
        {feeShortfall && (
          <motion.div
            key="fee-notice"
            className="overflow-hidden"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={transition}
          >
            <div className="pt-4">
              <Card padding="row" data-testid="send-fee-notice" className="flex items-start gap-3">
                <Icon
                  name={IconName.InformationFill}
                  size="xs"
                  fill="currentColor"
                  className="mt-0.5 shrink-0 text-ink"
                />
                <div className="flex flex-col items-start gap-1">
                  <span className="text-sm text-ink">{t('insufficientFeeAsset')}</span>
                  <button
                    type="button"
                    data-testid="send-fee-notice-receive"
                    onClick={() => {
                      hapticLight();
                      onReceive();
                    }}
                    className="flex items-center gap-0.5 font-heading text-sm font-bold text-accent-send-ink"
                  >
                    {t('receive')}
                    <Icon name={IconName.ChevronRightLucide} size="xs" className="text-accent-send-ink" />
                  </button>
                </div>
              </Card>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </SendStepLayout>
  );
};
