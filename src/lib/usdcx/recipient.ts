import { Hex, pad } from 'viem';

import { walletRaised } from 'lib/telemetry/bridge-receive-failure';

const MIDEN_ACCOUNT_HEX_ID = /^0x[0-9a-fA-F]{30}$/;
const MIDEN_ACCOUNT_REF_HEX_ID = /^0[xX][0-9a-fA-F]{30}$/;

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32M_CONST = 0x2bc830a3;
const MIDEN_ACCOUNT_ID_ADDRESS_TAG = 0xe8;
const MIDEN_ADDRESS_PAYLOAD_BYTES = 16;

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >> i) & 1) chk ^= BECH32_GENERATORS[i]!;
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const expanded: number[] = [];
  for (let i = 0; i < hrp.length; i++) expanded.push(hrp.charCodeAt(i) >> 5);
  expanded.push(0);
  for (let i = 0; i < hrp.length; i++) expanded.push(hrp.charCodeAt(i) & 31);
  return expanded;
}

function decodeMidenBech32mHexId(bech32: string, rawRef: string): string {
  const invalid = () => walletRaised(new Error(`Invalid Miden account id: ${rawRef}`));
  if (bech32.length > 90) throw invalid();

  const lower = bech32.toLowerCase();
  const upper = bech32.toUpperCase();
  if (bech32 !== lower && bech32 !== upper) throw invalid();

  const sepIndex = lower.lastIndexOf('1');
  if (sepIndex < 1 || sepIndex + 7 > lower.length) throw invalid();

  const hrp = lower.slice(0, sepIndex);
  for (let i = 0; i < hrp.length; i++) {
    const code = hrp.charCodeAt(i);
    if (code < 33 || code > 126) throw invalid();
  }

  const words: number[] = [];
  for (let i = sepIndex + 1; i < lower.length; i++) {
    const val = BECH32_CHARSET.indexOf(lower[i]!);
    if (val === -1) throw invalid();
    words.push(val);
  }

  if (bech32Polymod([...bech32HrpExpand(hrp), ...words]) !== BECH32M_CONST) throw invalid();

  const data = words.slice(0, -6);
  let acc = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const v of data) {
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  if (bits >= 5 || (acc & ((1 << bits) - 1)) !== 0) throw invalid();
  if (bytes.length !== MIDEN_ADDRESS_PAYLOAD_BYTES || bytes[0] !== MIDEN_ACCOUNT_ID_ADDRESS_TAG) throw invalid();

  let hex = '0x';
  for (let i = 1; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Pure-TS version of `usdcxRemoteRecipientFor`: resolves hex (`0x...`), bare
 * Miden Bech32m (`mm1...`, `mtst1...`, `mdev1...`, `mlcl1...`), and composite
 * `<bech32m>_<suffix>` `WalletAccount.publicKey` values without WASM.
 */
export function midenAccountRefToXReserveRecipient(accountRef: string): Hex {
  const sep = accountRef.indexOf('_');
  const baseRef = sep === -1 ? accountRef : accountRef.slice(0, sep);
  if (MIDEN_ACCOUNT_REF_HEX_ID.test(baseRef)) {
    return midenAccountHexToXReserveRecipient(`0x${baseRef.slice(2)}`);
  }
  return midenAccountHexToXReserveRecipient(decodeMidenBech32mHexId(baseRef, accountRef));
}

/**
 * Encode a Miden account id as the `remoteRecipient` bytes32 the USDCx faucet
 * expects (`EthEmbeddedAccountId::to_bytes32`).
 *
 * A Miden account id is 15 bytes: an 8-byte prefix and a 7-byte suffix. The
 * layout is: bytes 0 to 15 zero, bytes 16 to 23 the prefix, bytes 24 to 31 the
 * suffix followed by one zero byte. In practice: append `00` to the 30-hex-char
 * id and left-pad to 32 bytes.
 *
 * The input is the hex form from `AccountId.toString()`. The function is pure
 * so it can be tested without the SDK. It throws on any other shape, because
 * the faucet checks the id structure on chain and an invalid id can never be
 * minted to.
 */
export function midenAccountHexToXReserveRecipient(hexId: string): Hex {
  if (!MIDEN_ACCOUNT_HEX_ID.test(hexId)) {
    throw walletRaised(new Error(`Invalid Miden account id: ${hexId}`));
  }
  const suffixed: Hex = `0x${hexId.slice(2).toLowerCase()}00`;
  return pad(suffixed, { size: 32, dir: 'left' });
}
