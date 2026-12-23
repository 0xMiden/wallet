import React, { ChangeEvent, useEffect, useId, useLayoutEffect, useRef } from 'react';

import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { ReactComponent as QrCodeIcon } from 'app/icons/qr-new.svg';
import { ReactComponent as SendAddressBookIcon } from 'app/icons/send-address-book.svg';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { ContactAvatar } from 'components/contacts/ContactAvatar';
import { ClearFieldButton, Pill } from 'components/ui';
import { cancelSpring, durations, easings, playSpring, resolveTransition, springs } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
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
  // Picking or clearing a recipient changes the field, the pills and the recents at once, so every
  // height moves on one spring and the pill sets cross-fade inside it.
  const move = resolveTransition(reduceMotion, springs.standard);
  const reveal = {
    initial: { opacity: 0, height: 0 },
    animate: { opacity: 1, height: 'auto' },
    exit: { opacity: 0, height: 0 },
    transition: move
  };
  const pillSwap = {
    initial: { opacity: 0 },
    animate: { opacity: 1 },
    exit: { opacity: 0 },
    transition: resolveTransition(reduceMotion, { duration: durations.fast, ease: easings.standard })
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

  // Auto-grow the borderless address field as it wraps across lines, from the height it is DRAWN at, so
  // a keystroke that lands mid-grow carries on from there. Before paint, so the new text never shows at
  // the old height first.
  const shownAddress = useRef(address);
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const drawn = ta.style.height ? parseFloat(getComputedStyle(ta).height) : NaN;
    cancelSpring(ta);
    ta.style.height = 'auto';
    const next = ta.scrollHeight;
    if (next === 0) {
      ta.style.height = '';
      return;
    }
    playSpring(ta, move, Number.isNaN(drawn) ? next : drawn, next, height => ({ height: `${height}px` }), 'px');
    // A whole address arriving (picked, pasted, scanned) or going fades; typing does not.
    const previous = shownAddress.current;
    shownAddress.current = address;
    if (!reduceMotion && Math.abs(address.length - previous.length) > 1 && (!address || !previous)) {
      ta.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: durations.fast * 1000, easing: 'ease-out' });
    }
    // Only a new address moves the field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
            <span data-testid="send-recipient-name" data-carry="recipient" className="text-hero-name text-ink">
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
            // The amount step's header shows the name when there is one, else this address shortened.
            data-carry={showRecipientIdentity ? undefined : 'recipient'}
            rows={1}
            placeholder={addressPlaceholder}
            className={clsx(
              'font-heading min-w-0 flex-1 resize-none overflow-hidden bg-transparent outline-none',
              // Below the tab title, never above it: 21px holds a pasted Miden address to two lines.
              // The Send page keeps its prompt while focused, the caret blinking before it.
              'wrap-break-word',
              embedded && 'focus:placeholder:text-transparent',
              embedded
                ? 'text-body placeholder:text-muted'
                : showRecipientIdentity
                  ? 'text-body-sm'
                  : 'text-entry-address placeholder:text-muted/70',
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
              // Clearing brings the recents back; on a phone the keyboard would come up over them.
              onClear={() => {
                clearFieldValue(textareaRef.current, { focus: !isMobile() });
                // iOS can leave the field active after clearing and re-raise the keyboard over recents.
                if (isMobile()) textareaRef.current?.blur();
              }}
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

      <div className={clsx('relative mt-4', recentRecipients.length > 0 ? 'pb-7' : 'pb-4')}>
        {/* The pills swap as one set, the old one fading out in place under the new, never one by one:
            removing Paste/Scan while Address Book slid over and relabelled itself raced three animations. */}
        <AnimatePresence initial={false} mode="popLayout">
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
            <ul className="mt-2 flex flex-col">
              {recentRecipients.map(recipient => {
                const primaryLabel = recipient.name ?? truncateAddress(recipient.address);
                const secondaryLabel = recipient.name
                  ? truncateAddress(recipient.address)
                  : recentNetworkLabel(recipient);
                const sendCountText = recipient.sendCount > 0 ? sendCountLabel(recipient.sendCount) : undefined;

                return (
                  <li key={recipient.address}>
                    <button
                      type="button"
                      data-testid="send-recent-recipient"
                      aria-label={recentRecipientAriaLabel([primaryLabel, secondaryLabel, sendCountText])}
                      onClick={() => {
                        hapticLight();
                        onSelectRecent?.(recipient);
                      }}
                      className="flex w-full items-center gap-3.5 rounded-2xl py-2.5 text-left transition-opacity active:opacity-70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-send focus-visible:ring-inset"
                    >
                      <ContactAvatar
                        address={recipient.address}
                        name={recipient.name}
                        network={recentAvatarNetwork(recipient.chain)}
                        size="lg"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-row-title font-extrabold text-ink">{primaryLabel}</span>
                        <span className="truncate text-body-sm font-semibold text-muted">
                          <span>{secondaryLabel}</span>
                          {sendCountText && (
                            <>
                              {' · '}
                              <span data-testid="send-recent-send-count">{sendCountText}</span>
                            </>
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
