import React, { useCallback, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import { ContactAvatar } from 'components/contacts/ContactAvatar';
import { useContacts } from 'lib/miden/front';
import { normalizeMidenAddress } from 'lib/miden/transaction/recipient';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';
import { isContactAddressChain, useContactBridgeNetworks } from 'screens/contacts/contact-network';
import { detectAddressChain, isValidRecipientAddress } from 'utils/miden';

import { BridgeNetworkId, defaultBridgeNetwork } from './bridge-networks';
import { NetworkField } from './NetworkField';

const NAME_MAX_LENGTH = 50;

export interface AddContactDrawerProps {
  open: boolean;
  /** In Command the drawer opens as a dropdown under this control. */
  anchorRef?: React.RefObject<HTMLElement | null>;
  onOpenChange: (open: boolean) => void;
  /** The recipient address from the send step. It is already known, so the sheet only asks for a name. */
  address: string;
  /** Suggested label when the recipient was entered as a Miden Name. */
  initialName?: string;
  /** The destination network chosen for a `0x` recipient; preselected here. */
  network?: BridgeNetworkId;
  /**
   * Reported upward so EVERY writer of this sheet's open state can gate on the in-flight write,
   * not just the dismissals vaul routes through `onOpenChange`. The mobile back handler closes the
   * sheet by setting that state directly, which is the fourth dismissal path.
   */
  onBusyChange?: (busy: boolean) => void;
}

interface SheetBodyProps {
  open: boolean;
  address: string;
  initialName?: string;
  initialNetwork?: BridgeNetworkId;
  onSaved: () => void;
  /** Reported upward so the sheet cannot be dismissed out from under an in-flight write. */
  onBusyChange: (busy: boolean) => void;
}

const SheetBody: React.FC<SheetBodyProps> = ({ open, address, initialName, initialNetwork, onSaved, onBusyChange }) => {
  const { t } = useTranslation();
  const { addContact } = useContacts();
  const chain = detectAddressChain(address);
  const isEvm = chain === 'ethereum';
  const [name, setName] = useState(initialName ?? '');
  const [network, setNetwork] = useState<BridgeNetworkId>(() => initialNetwork ?? defaultBridgeNetwork().id);
  const networks = useContactBridgeNetworks();
  const selectedNetwork = networks.find(option => option.id === network)?.id ?? defaultBridgeNetwork().id;
  const [error, setError] = useState<string>();
  const [errorId, setErrorId] = useState<UserErrorId>();
  const [saving, setSaving] = useState(false);
  const trimmedName = name.trim();
  useUserVisibleError(open && error ? errorId : null, 'inline');

  const save = async () => {
    if (!trimmedName || saving) return;
    // A Solana, Bitcoin or NEAR address is a send recipient, but not a contact.
    if (!isValidRecipientAddress(address) || !isContactAddressChain(chain)) {
      setError(t('invalidAddress'));
      setErrorId('invalidAddress');
      return;
    }
    setSaving(true);
    onBusyChange(true);
    setError(undefined);
    setErrorId(undefined);
    try {
      await addContact({
        address: isEvm ? address : normalizeMidenAddress(address),
        name: trimmedName,
        addedAt: Date.now(),
        ...(isEvm ? { network: selectedNetwork } : {})
      });
      // Raise and lower in the same function. `onSaved` closes the sheet through the raw prop, and
      // the flag lives in the PARENT, which outlives this body and survives close/reopen - so a
      // success that does not lower it left the sheet permanently undismissable.
      onBusyChange(false);
      onSaved();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setErrorId('raw_contact_save_failed');
      setSaving(false);
      onBusyChange(false);
    }
  };

  return (
    <form
      className="flex flex-col gap-5 px-4 pb-4"
      onSubmit={event => {
        event.preventDefault();
        void save();
      }}
    >
      {/* The contact as it is being made: only the name is asked for, and the initials follow it. The
          address came from the send step, so it is shown in full to confirm, not to edit. */}
      <div className="flex flex-col items-center pt-2 text-center">
        <ContactAvatar address={address} name={trimmedName} size="lg" />
        <input
          type="text"
          aria-label={t('name')}
          value={name}
          onChange={event => {
            setName(event.target.value);
            setError(undefined);
            setErrorId(undefined);
          }}
          placeholder={t('contactNamePlaceholder')}
          maxLength={NAME_MAX_LENGTH}
          autoFocus
          autoCapitalize="words"
          autoCorrect="off"
          enterKeyHint="done"
          data-testid="address-book-name-input"
          className="mt-3 w-full bg-transparent text-center text-hero-name text-ink caret-accent-send outline-none placeholder:text-muted/70"
        />
        <p
          data-testid="add-contact-address"
          className="mt-1 mb-4 max-w-72 break-all font-heading text-body-sm font-semibold text-muted select-text"
        >
          {address}
        </p>
        <NetworkField
          appearance="pill"
          chain={isEvm ? 'ethereum' : 'miden'}
          network={selectedNetwork}
          networks={networks}
          onSelect={setNetwork}
          testIdPrefix="add-contact"
        />
      </div>

      {error && (
        <p role="alert" className="-mt-2 text-center text-body-sm text-negative-ink">
          {error}
        </p>
      )}

      <Button
        type="submit"
        title={t('addContact')}
        variant={ButtonVariant.Primary}
        accent="send"
        disabled={!trimmedName || saving}
        isLoading={saving}
        data-testid="address-book-add-contact"
        className="w-full max-w-none"
      />
    </form>
  );
};

/**
 * "Add to contacts?" bottom sheet over the recipient step. The address is already known, so it is
 * shown in full to confirm, and the sheet asks only for a name (plus, for a `0x`
 * address, which network the contact is for). Closes once saved, at which point the recipient
 * matches a contact and the pill reverts to "Address Book".
 */
export const AddContactDrawer: React.FC<AddContactDrawerProps> = ({
  open,
  onOpenChange,
  onBusyChange,
  address,
  initialName,
  network,
  anchorRef
}) => {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const setBusy = useCallback(
    (busy: boolean) => {
      setSaving(busy);
      onBusyChange?.(busy);
    },
    [onBusyChange]
  );

  return (
    // A dismiss - swipe, backdrop, Escape - all route through onOpenChange, and the sheet body
    // holds the only node that can show a failed save. Ignore a dismiss while the write is in
    // flight, the same rule as the header back on the contact pages.
    // SendManager's back handler closes this sheet, holding it while a save is in flight.
    <Drawer
      closeOnBack={false}
      anchorRef={anchorRef}
      open={open}
      onOpenChange={next => {
        if (!next && saving) return;
        onOpenChange(next);
      }}
    >
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('addContact')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex min-h-0 flex-col overflow-y-auto no-scrollbar">
          {/* Remount per address so a new recipient starts with an empty name. */}
          <SheetBody
            key={address}
            open={open}
            address={address}
            initialName={initialName}
            initialNetwork={network}
            onSaved={() => onOpenChange(false)}
            onBusyChange={setBusy}
          />
        </div>
      </DrawerContent>
    </Drawer>
  );
};
