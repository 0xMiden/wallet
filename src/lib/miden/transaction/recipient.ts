import { canonicalWalletAccountId } from 'lib/miden/sdk/helpers';
import { normalizeMidenAddress } from 'lib/miden/sdk/normalize-miden-address';
import { normalizeNearIntentsAddress } from 'lib/one-click/address';
import { detectAddressChain } from 'utils/miden';

import { canSupplyRecipientEvidence, type ITransaction, storedSendRecipientAddress } from '../db/types';

export { normalizeMidenAddress };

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
