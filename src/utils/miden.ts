import { Address } from '@miden-sdk/miden-sdk/lazy';
import { isAddress } from 'viem';

import { MIDEN_NAME_SUFFIX } from 'lib/miden/name/encoding';
import { normalizeMidenAddress } from 'lib/miden/sdk/normalize-miden-address';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { detectNearIntentsAddressKind } from 'lib/one-click/address';
import { annotateRecipientValidation } from 'lib/telemetry/ui-producer-diagnostics';

export const isHexAddress = (address: string) => {
  return address.startsWith('0x');
};

const MIDEN_MAINNET_PREFIX = 'mm1';
const MIDEN_TESTNET_PREFIX = 'mtst1';
const MIDEN_DEVNET_PREFIX = 'mdev1';
// The SDK's NetworkId::Localnet uses the 'mlcl' HRP, so a real localnet node —
// and this wallet on a localnet/localhost network (see getNetworkId's LOCALNET
// branch) — produces 'mlcl1…' addresses. It must be a recognized prefix or a
// genuine localnet address is wrongly rejected as "invalid" at the gate below,
// before the bech32 decode even runs (#599), and the send flow's Confirm button
// never enables.
const MIDEN_LOCALNET_PREFIX = 'mlcl1';
const MIDEN_BECH32_PREFIXES = [MIDEN_MAINNET_PREFIX, MIDEN_TESTNET_PREFIX, MIDEN_DEVNET_PREFIX, MIDEN_LOCALNET_PREFIX];

// NOTE: this maps a network to its OWN-account "correct-network" prefix, read
// through the EFFECTIVE network so it always agrees with what getNetworkId()
// encodes with — including under a dev-settings override pointing at a localhost
// network. Localnet encodes with the 'mlcl' HRP (getNetworkId -> NetworkId.custom
// with the 'mlcl' prefix), so an 'mlcl1…' address is the correct-network form
// there and reads as wrong-network only while the wallet targets another Miden
// network — which the QR wrapper still accepts, surfacing a network message
// instead of the old hard rejection.
// Evaluated lazily instead of at module load so partial test mocks of
// `lib/miden-chain/constants` that omit `MIDEN_NETWORK_NAME` do not throw
// whenever `utils/miden` is transitively imported.
function networkAddressPrefix(network: MIDEN_NETWORK_NAME): string {
  switch (network) {
    case MIDEN_NETWORK_NAME.MAINNET:
      return MIDEN_MAINNET_PREFIX;
    case MIDEN_NETWORK_NAME.TESTNET:
      return MIDEN_TESTNET_PREFIX;
    case MIDEN_NETWORK_NAME.DEVNET:
      return MIDEN_DEVNET_PREFIX;
    case MIDEN_NETWORK_NAME.LOCALNET:
      return MIDEN_LOCALNET_PREFIX;
  }
}

export class MidenAddressError extends Error {
  readonly reason: 'invalid' | 'wrong-network';

  constructor(reason: 'invalid' | 'wrong-network') {
    super(reason === 'wrong-network' ? 'Miden address belongs to a different network' : 'Invalid Miden address');
    this.name = 'MidenAddressError';
    this.reason = reason;
  }
}

/**
 * Strict Miden address validation: returns `true` for a valid address of the
 * current network, throws `MidenAddressError` otherwise. A prefix check alone
 * lets a typo'd address through to the transaction pipeline, where it only
 * fails after guardian approval — so run the SDK's full bech32 decode
 * (charset + checksum + payload) up front. Decode success is sufficient: both
 * address forms — with the `_…` routing-parameters suffix (BasicWallet
 * interface) and the bare account-id form (unspecified interface) — decode to
 * the same note tag, so no separate routing check is needed. A well-formed
 * address for a different Miden network (e.g. an `mm1…` mainnet address while
 * the wallet targets testnet) throws with reason `wrong-network` so the UI
 * can show a specific message.
 */
export const isValidMidenAddress = (address: string): true => {
  const normalized = normalizeMidenAddress(address);
  if (!MIDEN_BECH32_PREFIXES.some(prefix => normalized.startsWith(prefix))) {
    const error = new MidenAddressError('invalid');
    annotateRecipientValidation(error, 'prefix_rejected');
    throw error;
  }
  try {
    Address.fromBech32(normalized);
  } catch {
    const error = new MidenAddressError('invalid');
    annotateRecipientValidation(error, 'decoder_throw');
    throw error;
  }
  if (!normalized.startsWith(networkAddressPrefix(getEffectiveNetworkName()))) {
    throw new MidenAddressError('wrong-network');
  }
  return true;
};

const ETH_ADDRESS_RGX = /^0x[a-fA-F0-9]{40}$/;

/**
 * A full Ethereum hex address. Uniform-case addresses remain valid, while
 * mixed-case addresses must have a valid EIP-55 checksum.
 */
export const isValidEthereumAddress = (address: string) => {
  const trimmed = (address ?? '').trim();
  if (!ETH_ADDRESS_RGX.test(trimmed)) return false;

  const addressBody = trimmed.slice(2);
  if (addressBody === addressBody.toLowerCase() || addressBody === addressBody.toUpperCase()) return true;

  return isAddress(trimmed);
};

export type AddressChain = 'miden' | 'ethereum' | 'solana' | 'bitcoin' | 'near';

/**
 * Detect which chain a recipient address targets, for UI affordances like the
 * send-flow "To" badge. A hex (`0x…`) address reads as Ethereum (cross-chain),
 * also while it is partial. A full Solana, Bitcoin or NEAR address reads as that
 * chain (a NEAR Intents send). A Miden bech32 address, and any other, partial or
 * empty input, reads as Miden (same-chain).
 */
export const detectAddressChain = (address: string): AddressChain => {
  const trimmed = address.trim();
  if (isHexAddress(trimmed)) return 'ethereum';
  // A `.miden` name is a Miden Name, never a NEAR named account.
  if (trimmed.toLowerCase().endsWith(MIDEN_NAME_SUFFIX)) return 'miden';
  const kind = detectNearIntentsAddressKind(trimmed);
  switch (kind) {
    case 'solana':
    case 'bitcoin':
    case 'near':
      return kind;
    default:
      // The `0x` rule above owns an EVM address.
      return 'miden';
  }
};

/**
 * Chain-aware recipient validity: `0x…` checks as Ethereum, a Solana, Bitcoin
 * or NEAR address by its format, anything else as Miden. This does not check
 * that the wallet can send to the chain: the send flow does that.
 */
export const isValidRecipientAddress = (address: string) => {
  const chain = detectAddressChain(address);
  switch (chain) {
    case 'ethereum':
      return isValidEthereumAddress(address);
    case 'solana':
    case 'bitcoin':
    case 'near':
      return true;
    case 'miden':
      try {
        return isValidMidenAddress(address);
      } catch {
        return false;
      }
  }
};
