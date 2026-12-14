import { canonicalWalletAccountId } from 'lib/miden/sdk/helpers';
import { normalizeNearIntentsAddress } from 'lib/one-click/address';
import { detectAddressChain } from 'utils/miden';

import { canSupplyRecipientEvidence, type ITransaction, storedSendRecipientAddress } from '../db/types';

/**
 * Bech32 Miden addresses (and optional note-routing suffixes after '_') are single-case, so
 * uniform-uppercase segments are lowercased while mixed-case inputs and hex account IDs stay intact.
 */
export function normalizeMidenAddress(address: string): string {
  const trimmed = address.trim();
  if (/^0x/i.test(trimmed)) return trimmed;
  const tagIndex = trimmed.indexOf('_');
  const base = tagIndex === -1 ? trimmed : trimmed.slice(0, tagIndex);
  if (base !== base.toUpperCase() || base === base.toLowerCase()) return trimmed;
  const normalizedBase = base.toLowerCase();
  if (tagIndex === -1) return normalizedBase;
  const suffix = trimmed.slice(tagIndex + 1);
  const normalizedSuffix = suffix === suffix.toUpperCase() ? suffix.toLowerCase() : suffix;
  return `${normalizedBase}_${normalizedSuffix}`;
}

export function recipientKey(address: string): string {
  const trimmed = address.trim();
  switch (detectAddressChain(trimmed)) {
    case 'ethereum':
      return trimmed.toLowerCase();
    case 'bitcoin':
      return normalizeNearIntentsAddress('bitcoin', trimmed);
    case 'solana':
    case 'near':
      return trimmed;
    case 'miden':
      return canonicalWalletAccountId(normalizeMidenAddress(trimmed));
  }
}

export function recipientEvidenceInput(row: ITransaction | undefined): [sender: string, address: string] | undefined {
  if (!row || typeof row.accountId !== 'string' || !canSupplyRecipientEvidence(row)) return undefined;
  const address = storedSendRecipientAddress(row);
  return address ? [row.accountId, address] : undefined;
}
