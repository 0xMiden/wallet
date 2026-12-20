import { canonicalWalletAccountId, sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { normalizeNearIntentsAddress } from 'lib/one-click/address';
import type { WalletAccount, WalletContact } from 'lib/shared/types';
import { detectAddressChain } from 'utils/miden';

import { canSupplyRecipientEvidence, type ITransaction, storedSendRecipientAddress } from '../db/types';

export { normalizeMidenAddress } from 'lib/miden/sdk/normalize-miden-address';

export function accountContactsFrom(accounts: readonly WalletAccount[]): WalletContact[] {
  return accounts.map(acc => ({
    address: acc.publicKey,
    name: acc.name,
    accountInWallet: true,
    isPublic: acc.isPublic
  }));
}

export function filterWalletContacts(
  settingContacts: readonly WalletContact[],
  accounts: readonly WalletAccount[]
): { filteredSettingContacts: WalletContact[]; allContacts: WalletContact[] } {
  const accountContacts = accountContactsFrom(accounts);
  const filteredSettingContacts = settingContacts.filter(
    contact => !accountContacts.some(intersection => sameWalletAccountId(contact.address, intersection.address))
  );
  return {
    filteredSettingContacts,
    allContacts: [...filteredSettingContacts, ...accountContacts]
  };
}

const MIDEN_HEX_ACCOUNT = /^0x[0-9a-f]{30}(?:_|$)/i;

export function recipientKey(address: string): string {
  const trimmed = address.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('0x') || trimmed.startsWith('0X')) {
    return MIDEN_HEX_ACCOUNT.test(trimmed) ? canonicalWalletAccountId(trimmed).toLowerCase() : trimmed.toLowerCase();
  }
  switch (detectAddressChain(trimmed)) {
    case 'ethereum':
      return trimmed.toLowerCase();
    case 'bitcoin':
      return normalizeNearIntentsAddress('bitcoin', trimmed);
    case 'solana':
    case 'near':
      return trimmed;
    case 'miden':
      return canonicalWalletAccountId(trimmed);
  }
}

export function buildContactKeyMap<T>(contacts: readonly T[], getAddress: (contact: T) => string): Map<string, T> {
  const map = new Map<string, T>();
  for (const contact of contacts) {
    const key = recipientKey(getAddress(contact));
    if (key && !map.has(key)) map.set(key, contact);
  }
  return map;
}

export function lookupContactByAddress<T>(
  contactsByKey: ReadonlyMap<string, T>,
  address: string | undefined | null
): T | undefined {
  if (!address) return undefined;
  const key = recipientKey(address);
  return key ? contactsByKey.get(key) : undefined;
}

export function findContactByAddress<T>(
  contacts: readonly T[],
  address: string,
  getAddress: (contact: T) => string
): T | undefined {
  const key = recipientKey(address);
  if (!key) return undefined;
  return contacts.find(contact => recipientKey(getAddress(contact)) === key);
}

/** Match a contact by canonical recipient key, falling back to trimmed exact comparison when no key exists. */
export function matchContactAddress<T>(address: string, getAddress: (contact: T) => string): (contact: T) => boolean {
  const key = recipientKey(address);
  if (key) {
    return contact => recipientKey(getAddress(contact)) === key;
  }
  const trimmed = address.trim();
  return contact => getAddress(contact).trim() === trimmed;
}

export function recipientEvidenceInput(row: ITransaction | undefined): [sender: string, address: string] | undefined {
  if (!row || typeof row.accountId !== 'string' || !canSupplyRecipientEvidence(row)) return undefined;
  const address = storedSendRecipientAddress(row);
  return address ? [row.accountId, address] : undefined;
}
