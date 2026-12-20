import React, { ChangeEvent, useEffect, useId, useRef } from 'react';

import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { ReactComponent as QrCodeIcon } from 'app/icons/qr-new.svg';
import { ReactComponent as SendAddressBookIcon } from 'app/icons/send-address-book.svg';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { ContactAvatar } from 'components/contacts/ContactAvatar';
import { ClearFieldButton, Pill } from 'components/ui';
import { hapticLight } from 'lib/mobile/haptics';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { isUserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { clearFieldValue } from 'lib/ui/clear-field';
import { AddressChain } from 'utils/miden';
import { truncateAddress } from 'utils/string';

import { BRIDGE_NETWORKS, SendNetworkId } from './bridge-networks';
import { NetworkField, NetworkOption } from './NetworkField';
import { sendNetworkKind } from './send-network-kind';
import { SendStepLayout } from './SendStepLayout';
import { RecentRecipient } from './types';

/** The network badge of a recent recipient's avatar. Only Miden and EVM have a badge. */
function recentAvatarNetwork(chain: AddressChain): 'miden' | 'ethereum' | undefined {
  switch (chain) {
    case 'miden':
      return 'miden';
    case 'ethereum':
      return 'ethereum';
    case 'solana':
    case 'bitcoin':
    case 'near':
      return undefined;
  }
}

/** Accessible label summarizing a recent recipient row without repeating avatar initials. */
function recentRecipientAriaLabel(parts: Array<string | undefined>): string {
  return parts.filter(Boolean).join(', ');
}

// One easing for everything that reacts to the address changing, so the field
// growing, the pills swapping and the chips arriving read as one movement.
const EASE = [0.32, 0.72, 0, 1] as const;
const DURATION = 0.28;

export interface SelectRecipientProps {
  embedded?: boolean;
  /** The destination networks the wallet can send to. The field shows the ones that match the address chain. */
  networks?: readonly NetworkOption[];
  address: string;
  /** Actual destination when the editable input is a Miden Name. */
  resolvedAddress?: string;
  isValidAddress: boolean;
  error?: string;
  errorDiagnostics?: UiEvidenceInput;
  /**
   * Chain detected from the typed address. `ethereum` offers the EVM destination
   * networks; `solana`, `bitcoin` and `near` have one NEAR Intents network each;
   * `miden` is same-chain, so Miden is its only network.
   */
  chain: AddressChain;
  /** Selected network. Miden is available before an address is entered; other sends use a `SendNetwork` id. */
  network?: SendNetworkId;
  /** Name of a saved contact matching the entered address. */
  recipientName?: string;
  /** Most recent distinct send recipients. Shown only while the address field is empty. */
  recents?: RecentRecipient[];
  /**
   * True when the entered address is valid but isn't saved yet — the Address
   * Book pill becomes "Add to contacts?" and opens the add-contact sheet.
   */
  canAddContact?: boolean;
  onAddressChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  onAddressBook: () => void;
  /** Opens the add-contact sheet pre-filled with the entered address. */
  onAddContact?: () => void;
  /** Fills the recipient from a "Recent" row. */
  onSelectRecent?: (recipient: RecentRecipient) => void;
  onSelectNetwork: (network: SendNetworkId) => void;
  /** Scan a recipient address from a QR code. Omitted where scanning is unavailable (desktop/extension). */
  onScan?: () => void;
  /** Fills the recipient from the clipboard. Shown only while the address field is empty. */
  onPaste?: () => void;
  /** The address-book pill the accounts dropdown hangs from in Command, so Escape returns focus to it. */
  addressBookAnchorRef?: React.RefObject<HTMLElement>;
  /** The "Add to contacts?" pill the add-contact dropdown hangs from in Command. */
  addContactAnchorRef?: React.RefObject<HTMLElement>;
  /** The scan pill the scan dropdown hangs from in Command. */
  scanAnchorRef?: React.RefObject<HTMLElement>;
  onConfirm: () => void;
}

export const SelectRecipient: React.FC<SelectRecipientProps> = ({
  embedded,
  address,
  resolvedAddress,
  isValidAddress,
  error,
  errorDiagnostics,
  chain,
  network,
  networks,
  recipientName,
  recents,
  canAddContact = false,
  onAddressChange,
  onAddressBook,
  onAddContact,
  onSelectRecent,
  onSelectNetwork,
  onScan,
  onPaste,
  addressBookAnchorRef,
  addContactAnchorRef,
  scanAnchorRef,
  onConfirm
}) => {
  const { t } = useTranslation();
  useUserVisibleError(
    isUserErrorId(error) ? error : null,
    'inline',
    undefined,
    error === 'invalidMidenAccountId' ? errorDiagnostics : undefined
  );
  const reduceMotion = useReducedMotion();
  // An empty address shows a blinking caret at the start of its prompt, focused or not, so the page
  // reads as ready to type. iOS draws no caret of its own over a placeholder, so this one stands in
  // until the first character, when the field's own caret takes over.
  const idleCaret = !embedded && address === '';
  // A text caret's blink: on, then off, in steps, on the compositor. Held on under reduced motion.
  // One animation for as long as the caret is shown, cancelled when it goes or motion is reduced.
  const caretRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = caretRef.current;
    if (!idleCaret || !el || reduceMotion || typeof el.animate !== 'function') return undefined;
    const blink = el.animate(
      [
        { opacity: 1, offset: 0 },
        { opacity: 1, offset: 0.5 },
        { opacity: 0, offset: 0.5 },
        { opacity: 0, offset: 1 }
      ],
      { duration: 1060, iterations: Infinity }
    );
    return () => blink.cancel();
  }, [idleCaret, reduceMotion]);
  const transition = reduceMotion ? { duration: 0 } : { duration: DURATION, ease: EASE };
  // Collapses/expands a block's height so the content under it slides instead of jumping.
  const reveal = {
    initial: { opacity: 0, height: 0 },
    animate: { opacity: 1, height: 'auto' },
    exit: { opacity: 0, height: 0 },
    transition
  };
  // Pill set swap: a quick fade out, then the next set fades in.
  const pillSwap = {
    initial: { opacity: 0, y: 4 },
    animate: { opacity: 1, y: 0, transition: reduceMotion ? { duration: 0 } : { duration: 0.2, ease: EASE } },
    exit: { opacity: 0, y: -4, transition: reduceMotion ? { duration: 0 } : { duration: 0.14, ease: EASE } }
  };
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const addressId = useId();
  // Undefined for a Miden address: a same-chain send needs no destination network.
  const networkKind = sendNetworkKind(chain);
  const offeredNetworks: readonly NetworkOption[] = networks ?? BRIDGE_NETWORKS;
  const selectedNetwork =
    networkKind === undefined
      ? undefined
      : offeredNetworks.find(option => option.id === network && (option.kind ?? 'evm') === networkKind);
  const hasAddress = address.trim().length > 0;
  const showRecipientIdentity = !!recipientName && recipientName !== address.trim();
  const canConfirm = isValidAddress && (networkKind === undefined || !!selectedNetwork);
  const showAddContact = canAddContact && !!onAddContact;
  const recentRecipients = hasAddress ? [] : (recents ?? []);
  const pillSet = !hasAddress ? 'empty' : showAddContact ? 'add' : 'book';
  const addressPlaceholder = t('sendRecipientPlaceholder');
  // The scanner's own key, already localised everywhere, rather than a second English literal:
  // sentence case, as the design system asks of a label.
  const scanQrCodeLabel = t('scanQrTitle');
  // The badge of a recent recipient: how many sends went to the address before.
  const sendCountLabel = (count: number): string =>
    count === 1 ? t('recentRecipientSendCountOne') : t('recentRecipientSendCountPlural', { sends: String(count) });
  // Only a recipient with at least one non-failed send can be marked "Last sent".
  const lastSentIndex = recentRecipients.findIndex(recipient => recipient.sendCount > 0);
  // The second line of a recent recipient with no saved name: the network of the address.
  const recentNetworkLabel = (recipient: RecentRecipient): string => {
    switch (recipient.chain) {
      case 'miden':
        return t('miden');
      case 'ethereum':
        return recipient.networkName ?? t('ethereum');
      case 'solana':
        return recipient.networkName ?? t('networkSolana');
      case 'bitcoin':
        return recipient.networkName ?? t('networkBitcoin');
      case 'near':
        return recipient.networkName ?? t('networkNear');
    }
  };

  // Done label on the mobile keyboard. Set via the ref because this repo's
  // @types/react version types enterKeyHint on inputs but not textareas.
  useEffect(() => {
    textareaRef.current?.setAttribute('enterkeyhint', 'done');
  }, []);

  // Auto-grow the borderless address field as it wraps across lines. Measuring needs height:auto,
  // which would snap; so measure, put back the height the field is DRAWN at, force a reflow, then
  // set the new height and let the CSS transition run. Restoring the last inline target instead
  // snapped a keystroke that arrived while the previous grow was still animating.
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const drawn = ta.style.height ? getComputedStyle(ta).height : '';
    ta.style.height = 'auto';
    const next = `${ta.scrollHeight}px`;
    if (!drawn || drawn === next) {
      ta.style.height = next;
      return;
    }
    ta.style.height = drawn;
    void ta.offsetHeight;
    ta.style.height = next;
  }, [address]);

  return (
    <SendStepLayout
      embedded={embedded}
      tabRoot
      title={t('sendTo')}
      footer={
        <Button
          title={t('continue')}
          variant={ButtonVariant.Primary}
          accent="send"
          onClick={onConfirm}
          disabled={!canConfirm}
          data-testid="send-recipient-confirm"
          className="w-full max-w-none"
        />
      }
    >
      <div className={clsx('relative', !embedded && 'mt-3')}>
        {embedded && (
          <label htmlFor={addressId} className="mb-2 block text-body-sm text-muted">
            {t('sendTo')}
          </label>
        )}
        {showRecipientIdentity && (
          <div className="mb-2 flex items-center gap-3">
            <span data-testid="send-recipient-avatar" className="flex shrink-0">
              <ContactAvatar address={resolvedAddress ?? address} name={recipientName} />
            </span>
            <span data-testid="send-recipient-name" className="text-hero-name text-ink">
              {recipientName}
            </span>
          </div>
        )}
        <div
          className={clsx(
            'relative flex items-start',
            embedded && 'rounded-xl border border-hairline bg-page px-3 py-3 focus-within:border-accent-tint-ink'
          )}
        >
          <textarea
            ref={textareaRef}
            id={embedded ? addressId : undefined}
            data-testid="send-recipient-input"
            rows={1}
            placeholder={addressPlaceholder}
            className={clsx(
              'font-heading min-w-0 flex-1 resize-none overflow-hidden bg-transparent outline-none',
              'transition-[height] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none',
              // Below the tab title, never above it: 24px holds the placeholder to two lines on a
              // 375pt phone, and a pasted address wraps to three.
              // The Send page keeps its prompt while focused, the caret blinking before it.
              'wrap-break-word',
              embedded && 'focus:placeholder:text-transparent',
              embedded
                ? 'text-body placeholder:text-muted'
                : showRecipientIdentity
                  ? 'text-body-sm'
                  : 'text-hero-name font-bold placeholder:text-muted/70',
              'caret-accent-send',
              // While empty, the drawn caret leads the prompt: the prompt steps right of it and the
              // field's own caret hides under it.
              !embedded && 'placeholder-shown:indent-2 placeholder-shown:caret-transparent',
              error ? 'text-negative-tint-ink' : showRecipientIdentity ? 'text-muted' : 'text-ink'
            )}
            value={address}
            onChange={onAddressChange}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            onKeyDown={event => {
              // Addresses are single-line: Done/Enter dismisses the keyboard
              // instead of inserting a newline.
              if (event.key === 'Enter') {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
          />
          {idleCaret && (
            <span
              ref={caretRef}
              aria-hidden="true"
              className="pointer-events-none absolute top-0.5 left-0 h-6 w-0.5 rounded-full bg-accent-send"
            />
          )}
          {address !== '' && (
            <ClearFieldButton
              onClear={() => clearFieldValue(textareaRef.current)}
              // -my-2 keeps the 44px target inside the 28px line; a negative right margin would bleed past the pane gutter.
              className="-my-2 ml-1"
            />
          )}
        </div>
        {resolvedAddress && resolvedAddress !== address.trim() && (
          <p className="mt-2 break-all text-body-sm text-muted" data-testid="send-resolved-address">
            {resolvedAddress}
          </p>
        )}
      </div>

      <AnimatePresence initial={false}>
        {error && (
          <motion.p key="error" className="overflow-hidden text-body-sm text-negative-tint-ink" {...reveal}>
            <span className="block pt-2">{t(`${error}`)}</span>
          </motion.p>
        )}
      </AnimatePresence>

      <div className="pt-3">
        <NetworkField
          networks={networks}
          chain={isValidAddress ? chain : undefined}
          includeMiden
          network={network ?? (!isValidAddress && !error ? 'miden' : undefined)}
          requireSelection
          onSelect={onSelectNetwork}
          testIdPrefix="send"
          appearance="pill"
        />
      </div>

      <div className={clsx('mt-4', recentRecipients.length > 0 ? 'pb-7' : 'pb-4')}>
        {/* The pills swap as one set, never one by one: the current set fades
            out, then the next fades in. Removing Paste/Scan while Address Book
            slid over and relabelled itself raced three animations against
            each other. */}
        <AnimatePresence initial={false} mode="wait">
          <motion.div
            key={pillSet}
            // The pills wrap onto a second line rather than scrolling sideways. A sideways
            // scroller here was the horizontal gesture's handler, so it — not the home carousel —
            // won the swipe, and the pane could no longer be swiped to the next tab.
            className="flex flex-wrap items-start gap-2"
            {...pillSwap}
          >
            {pillSet === 'add' ? (
              <Pill
                ref={addContactAnchorRef}
                tone="outline"
                icon={<SendAddressBookIcon data-testid="send-address-book-icon" />}
                onClick={() => onAddContact?.()}
                data-testid="send-address-book"
              >
                {t('addToContactsPrompt')}
              </Pill>
            ) : (
              <>
                {onPaste && pillSet === 'empty' && (
                  <Pill
                    tone="outline"
                    icon={<Icon name={IconName.FileCopy} size="xs" />}
                    onClick={onPaste}
                    data-testid="send-paste"
                  >
                    {t('paste')}
                  </Pill>
                )}
                <Pill
                  ref={addressBookAnchorRef}
                  tone="outline"
                  icon={<SendAddressBookIcon data-testid="send-address-book-icon" />}
                  onClick={onAddressBook}
                  data-testid="send-address-book"
                >
                  {t('addressBook')}
                </Pill>
                {onScan && pillSet === 'empty' && (
                  <Pill
                    ref={scanAnchorRef}
                    tone="outline"
                    icon={<QrCodeIcon aria-hidden="true" />}
                    onClick={onScan}
                    aria-label={scanQrCodeLabel}
                    data-testid="send-scan"
                  >
                    {null}
                  </Pill>
                )}
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      <AnimatePresence initial={false}>
        {recentRecipients.length > 0 && (
          <motion.section
            key="recents"
            className="flex flex-col overflow-hidden pb-10"
            data-testid="send-recent-recipients"
            {...reveal}
          >
            <h2 className="text-title-section text-ink">{t('recent')}</h2>
            <ul className="mt-2 flex flex-col overflow-hidden rounded-2xl bg-fill">
              {recentRecipients.map((recipient, index) => {
                const isLastSent = index === lastSentIndex;
                const primaryLabel = recipient.name ?? truncateAddress(recipient.address);
                const secondaryLabel = recipient.name
                  ? truncateAddress(recipient.address)
                  : recentNetworkLabel(recipient);
                const sendCountText = recipient.sendCount > 0 ? sendCountLabel(recipient.sendCount) : undefined;
                const accessibleLabel = recentRecipientAriaLabel([
                  primaryLabel,
                  isLastSent ? t('recentRecipientLastSent') : undefined,
                  secondaryLabel,
                  sendCountText
                ]);

                return (
                  <li key={recipient.address}>
                    <button
                      type="button"
                      data-testid="send-recent-recipient"
                      aria-label={accessibleLabel}
                      onClick={() => {
                        hapticLight();
                        onSelectRecent?.(recipient);
                      }}
                      className={clsx(
                        'flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-send focus-visible:ring-inset',
                        index > 0 && 'border-t border-hairline'
                      )}
                    >
                      <ContactAvatar
                        address={recipient.address}
                        name={recipient.name}
                        network={recentAvatarNetwork(recipient.chain)}
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate text-row-title text-ink">{primaryLabel}</span>
                          {/* Only the newest recipient with a counted send gets the "Last sent" tag. */}
                          {isLastSent && (
                            <Pill size="tag" tone="selected" className="shrink-0" data-testid="send-recent-last-sent">
                              {t('recentRecipientLastSent')}
                            </Pill>
                          )}
                        </span>
                        {/* The address once: with no saved name the line above already shows it, so
                            this line names the network instead. */}
                        <span className="flex min-w-0 items-center justify-between gap-2">
                          <span className="truncate text-caption text-muted">{secondaryLabel}</span>
                          {sendCountText && (
                            <Pill
                              size="xs"
                              tone="page"
                              className="ml-auto shrink-0 border-hairline text-muted"
                              data-testid="send-recent-send-count"
                            >
                              {sendCountText}
                            </Pill>
                          )}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </motion.section>
        )}
      </AnimatePresence>
    </SendStepLayout>
  );
};
