// The shape of an Epoch order and its hash. The parse runs in the front Worker, so it computes no hash.
import { hashStruct } from 'viem/utils';

import type { EpochOrder, OrderTerms } from './epoch-types';
import { invalidRequest } from './errors';
import { isRecord } from './http';

const ADDRESS = /^0x[0-9a-f]{40}$/;
const MIDEN_ID = /^0x[0-9a-f]{30}$/;
/** A uint256 has at most 78 digits. */
const POSITIVE = /^[1-9][0-9]{0,77}$/;

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const MAX_U32 = 2n ** 32n - 1n;
const MAX_U64 = 2n ** 64n - 1n;
const MAX_U256 = 2n ** 256n - 1n;

type Check = (value: string) => boolean;

const exactly =
  (expected: string): Check =>
  value =>
    value === expected;
const matches =
  (pattern: RegExp): Check =>
  value =>
    pattern.test(value);
const upTo =
  (max: bigint): Check =>
  value =>
    POSITIVE.test(value) && BigInt(value) <= max;
/** Money to the zero address is lost. */
const isAccount: Check = value => ADDRESS.test(value) && value !== ZERO_ADDRESS;

interface Field {
  readonly type: string;
  readonly name: string;
  readonly valid: Check;
}

/** The mandate of a bridge-out from Miden, in the order of the type string that the Epoch SDK and the wallet make. */
const FIELDS: readonly Field[] = [
  // The money comes from Miden, so there is no EVM input token.
  { type: 'address', name: 'tokenIn', valid: exactly(ZERO_ADDRESS) },
  { type: 'uint256', name: 'tokenInAmount', valid: upTo(MAX_U64) },
  // The zero address is the native coin.
  { type: 'address', name: 'tokenOut', valid: matches(ADDRESS) },
  { type: 'uint256', name: 'minTokenOut', valid: upTo(MAX_U256) },
  { type: 'uint256', name: 'destinationChainId', valid: upTo(BigInt(Number.MAX_SAFE_INTEGER)) },
  // The first 4 bytes of keccak256('gettokenout').
  { type: 'bytes4', name: 'taskType', valid: exactly('0xb492b7f5') },
  { type: 'bytes32', name: 'protocolHashIdentifier', valid: exactly(`0x${'0'.repeat(64)}`) },
  { type: 'address', name: 'recipient', valid: isAccount },
  { type: 'uint256', name: 'midenReclaimHeight', valid: upTo(MAX_U32) },
  // Epoch compares these IDs as text with the lowercase IDs of the network.
  { type: 'string', name: 'midenSourceAccount', valid: matches(MIDEN_ID) },
  { type: 'string', name: 'midenFaucetId', valid: matches(MIDEN_ID) },
  { type: 'string', name: 'midenNoteType', valid: exactly('P2IDE') },
  { type: 'string', name: 'midenNoteId', valid: exactly('') }
];

const WITNESS_TYPE = FIELDS.map(({ type, name }) => `${type} ${name}`).join(',');

function hasSize(record: Record<string, unknown>, count: number): boolean {
  return Object.keys(record).length === count;
}

/** Addresses must be lowercase: a checksum needs a hash, and one text for each order keeps the result canonical. */
export function parseEpochOrder(value: unknown): EpochOrder {
  if (!isRecord(value) || !hasSize(value, 3)) throw invalidRequest('The order must have three fields.');
  const { sponsor, witnessType, mandate } = value;
  if (typeof sponsor !== 'string' || !isAccount(sponsor)) {
    throw invalidRequest('sponsor must be a lowercase EVM address.');
  }
  if (witnessType !== WITNESS_TYPE) throw invalidRequest('witnessType is not the type of a bridge-out from Miden.');
  if (!isRecord(mandate) || !hasSize(mandate, FIELDS.length)) {
    throw invalidRequest('mandate must have the fields of witnessType.');
  }
  const checked = FIELDS.map(({ name, valid }): [string, string] => {
    const field = mandate[name];
    if (typeof field !== 'string' || !valid(field)) throw invalidRequest(`${name} is not valid.`);
    return [name, field];
  });
  return { sponsor, witnessType: WITNESS_TYPE, mandate: Object.fromEntries(checked) };
}

/** The bytes of the hash in each felt. A felt cannot hold each value of 8 bytes. */
const FELT_BYTES = [7, 7, 7, 7, 4];

/**
 * The attachment of the collateral note: the EIP-712 hash of the mandate in 5 felts. Epoch computes it with an empty
 * note ID, because the ID of the note depends on this attachment.
 */
export function bindingFelts({ mandate }: EpochOrder): readonly bigint[] {
  const data = FIELDS.map(({ type, name }): [string, string | bigint] => {
    const value = String(mandate[name]);
    return [name, type === 'uint256' ? BigInt(value) : value];
  });
  const hash = hashStruct({
    types: { Mandate: FIELDS.map(({ type, name }) => ({ type, name })) },
    primaryType: 'Mandate',
    data: Object.fromEntries(data)
  });
  let end = 2;
  return FELT_BYTES.map(bytes => {
    const start = end;
    end += bytes * 2;
    return BigInt(`0x${hash.slice(start, end)}`);
  });
}

export function orderTerms({ mandate }: EpochOrder): OrderTerms {
  return {
    sourceAccountId: String(mandate.midenSourceAccount),
    faucetId: String(mandate.midenFaucetId),
    amount: BigInt(String(mandate.tokenInAmount)),
    reclaimHeight: Number(mandate.midenReclaimHeight)
  };
}
