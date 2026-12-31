// The call rules of a chain (`allowedCalls` of RELAY_CONFIG): the calls that a batch can have. A rule names the
// targets, the function selector and the fixed bytes of the calldata. The Worker compares bytes only: it knows no
// bridge and decodes no argument. The config holds the knowledge of each bridge, for example "the destination network
// of `bridgeAsset` is Miden".
import { address, fail, hexBytes, hexData, safeInteger, shape, type Hex } from './parse';

/** The bytes of the function selector, at the start of the calldata. */
const SELECTOR_BYTES = 4;
/** The most bytes of one value of a byte rule. */
const MAX_VALUE_BYTES = 1024;

/** The calldata must have one of the values `oneOf` at the byte offset `at`. All values have the same length. */
export interface ByteRule {
  /** The byte offset in the calldata. The selector is at 0, so the first argument word is at 4. */
  at: number;
  /** The number of bytes of each value. */
  length: number;
  /** The allowed values, in lower case. */
  oneOf: readonly Hex[];
}

/** A call matches the rule when its target, its selector and each byte rule match. */
export interface CallRule {
  /** The addresses that the call can go to, in lower case. */
  targets: readonly Hex[];
  /** The function selector, in lower case. */
  selector: Hex;
  bytes: readonly ByteRule[];
}

/** The parts of a call that a rule reads. */
export interface RuledCall {
  to: string;
  data: string;
}

function parseByteRule(value: unknown, path: string): ByteRule {
  const fields = shape(value, path, ['at', 'oneOf']);
  const at = safeInteger(fields.at, `${path}.at`, SELECTOR_BYTES);
  const { oneOf } = fields;
  if (!Array.isArray(oneOf) || oneOf.length === 0) fail(`${path}.oneOf`, 'must be a non-empty array');
  const values: Hex[] = [];
  oneOf.forEach((entry: unknown, index) => {
    const entryPath = `${path}.oneOf.${index}`;
    const hex = hexData(entry, entryPath);
    const first = values[0] ?? hex;
    if (hex.length === 2 || hex.length > 2 + 2 * MAX_VALUE_BYTES) {
      fail(entryPath, `must be 1 to ${MAX_VALUE_BYTES} bytes of hex`);
    }
    if (hex.length !== first.length) fail(entryPath, 'must have the length of the first value');
    if (values.includes(hex)) fail(entryPath, 'repeats a value');
    values.push(hex);
  });
  return { at, length: ((values[0] ?? '0x').length - 2) / 2, oneOf: values };
}

/** The `bytes` list of a rule: absent means no byte rule, else a non-empty list. */
function parseByteRules(value: unknown, path: string): ByteRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array');
  return value.map((rule: unknown, index) => parseByteRule(rule, `${path}.${index}`));
}

function parseTargets(value: unknown, path: string): Hex[] {
  if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array');
  const targets: Hex[] = [];
  value.forEach((entry: unknown, index) => {
    const target = address(entry, `${path}.${index}`);
    if (targets.includes(target)) fail(`${path}.${index}`, 'repeats a target address');
    targets.push(target);
  });
  return targets;
}

function parseCallRule(value: unknown, path: string): CallRule {
  const fields = shape(value, path, ['targets', 'selector'], ['bytes']);
  return {
    targets: parseTargets(fields.targets, `${path}.targets`),
    selector: hexBytes(fields.selector, `${path}.selector`, SELECTOR_BYTES),
    bytes: parseByteRules(fields.bytes, `${path}.bytes`)
  };
}

/** The `allowedCalls` list: absent means no call rule, else a non-empty list of rules. */
export function parseCallRules(value: unknown, path: string): CallRule[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array');
  return value.map((rule: unknown, index) => parseCallRule(rule, `${path}.${index}`));
}

/** The hex of `bytes` bytes of the calldata from the byte offset `at`, or null when the calldata is too short. */
function bytesAt(data: string, at: number, bytes: number): string | null {
  const start = 2 + 2 * at;
  const end = start + 2 * bytes;
  return end <= data.length ? data.slice(start, end) : null;
}

function matchesRule(rule: CallRule, call: RuledCall): boolean {
  const data = call.data.toLowerCase();
  if (!rule.targets.includes(`0x${call.to.slice(2).toLowerCase()}`)) return false;
  if (bytesAt(data, 0, SELECTOR_BYTES) !== rule.selector.slice(2)) return false;
  return rule.bytes.every(({ at, length, oneOf }) => {
    const found = bytesAt(data, at, length);
    return found !== null && oneOf.some(value => value.slice(2) === found);
  });
}

/** True when the call matches one rule or more. A call with less than a selector of calldata matches no rule. */
export function isAllowedCall(rules: readonly CallRule[], call: RuledCall): boolean {
  return rules.some(rule => matchesRule(rule, call));
}

/** The distinct targets of the rules, in rule order. */
export function targetsOf(rules: readonly CallRule[]): Hex[] {
  return [...new Set(rules.flatMap(rule => rule.targets))];
}
