import { type Address, decodeEventLog, type Hex } from 'viem';

import { AGGLAYER_BRIDGE_ABI } from '../../../src/lib/agglayer/constant';
import { type BridgeConfig, type DepositModeConfig, parseBridgeConfig } from '../../../src/lib/remote-config/schema';

/**
 * The config document of the testnet deposit-address suite: the published `testnet.json` with a `relay` section (the
 * local relay Worker) and a `deposit` section added. The published testnet document has neither section. The rules
 * are the rules of `readRelay` and `readDeposit` in `src/lib/remote-config/schema.ts`; `checkedTestnetDocument`
 * applies the wallet parser itself before a wallet reads the document.
 */

/**
 * The `https:` base URL that the document gives. The parser accepts only `https:`; the build define
 * `MIDEN_EVM_RELAY_URL=http://127.0.0.1:8788` goes first, so the wallet never sends a request here.
 */
export const RELAY_DOCUMENT_BASE_URL = 'https://relay.e2e.invalid';

/**
 * The fee limits of the document, as USD decimal strings. Sepolia is an L1 chain for the wallet (`RELAY_L1_CHAIN_IDS`).
 * The limit is 1 USD, twice the default 0.50 USD, so a Sepolia gas spike has room: at the usual Sepolia gas price one
 * batch costs much less than 0.01 USD.
 *
 * Keep the limit below the deposit amount. On the amount step the wallet holds the full limit as the fee
 * (`relayMaxFeeUnits`), in units of the token at the wallet's price, and refuses an amount that is not above it. A
 * limit of 25 USD made the wallet refuse the default 0.005 ETH.
 */
export const RELAY_MAX_FEE = Object.freeze({ l1: '1', l2: '0.05' });

/** The relay values that the running Worker gives. */
export interface TestnetRelayValues {
  executor: Address;
  calibur: { address: Address; runtimeHash: `0x${string}`; domainName: string; domainVersion: string };
}

/** What the served document of one test holds. */
export interface DepositDocumentPlan {
  /** The relay section and `features.relayDeposit`. False: the switch is off and the section is absent. */
  relay: boolean;
  /** The `deposit` section. Absent: the wallet's default (`connect-wallet`, not selectable). */
  deposit?: DepositModeConfig;
}

/** The variable of the key that runs the relay and funds each deposit. */
export const SUITE_KEY_VARIABLE = 'E2E_TESTNET_RELAY_EVM_KEY';

/** The length of a private key in hex digits, and the length of an address, which a person can paste by mistake. */
const KEY_HEX_DIGITS = 64;
const ADDRESS_HEX_DIGITS = 40;

/** Why `hex` is not a key, from its length and its kind of characters only. The text never holds a part of the value. */
function suiteKeyProblem(hex: string): string {
  if (!/^[0-9a-fA-F]*$/.test(hex)) {
    return 'it has characters that are not hex digits (look for quotes, spaces or a placeholder text)';
  }
  if (hex.length === ADDRESS_HEX_DIGITS) {
    return `it has ${ADDRESS_HEX_DIGITS} hex digits, which is the length of an address; a private key has ${KEY_HEX_DIGITS}`;
  }
  return `it has ${hex.length} hex digits; a private key has ${KEY_HEX_DIGITS}`;
}

/**
 * The suite key from the environment, or null when the variable is empty. An error says what is wrong with the value
 * (its length, or its kind of characters) and never shows the value.
 */
export function suiteKeyOf(value: string | undefined): Hex | null {
  const text = (value ?? '').trim();
  if (text === '') return null;
  const hex = text.startsWith('0x') ? text.slice(2) : text;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(`${SUITE_KEY_VARIABLE} is not a 32-byte hex key: ${suiteKeyProblem(hex)}`);
  }
  return `0x${hex.toLowerCase()}`;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The version of the published testnet document. Throws for another document. */
export function publishedTestnetVersion(published: unknown): number {
  if (
    !isObject(published) ||
    published.network !== 'testnet' ||
    typeof published.version !== 'number' ||
    !Number.isSafeInteger(published.version) ||
    published.version < 1 ||
    !isObject(published.features)
  ) {
    throw new Error('The published testnet document is not a versioned testnet document with features');
  }
  return published.version;
}

/**
 * A copy of the published testnet document with the sections of `plan`, at `version`. A `relay` or `deposit` section
 * of the published document is replaced or removed: the suite tests the relay that it runs. The input is not changed.
 */
export function overlayTestnetDepositAddressConfig(
  published: unknown,
  plan: DepositDocumentPlan,
  relay: TestnetRelayValues,
  version: number
): Record<string, unknown> {
  publishedTestnetVersion(published);
  if (!isObject(published) || !isObject(published.features)) throw new Error('The published document has no features');
  const document: Record<string, unknown> = {
    ...published,
    version,
    features: { ...published.features, relayDeposit: plan.relay }
  };
  delete document.relay;
  delete document.deposit;
  // The other testnet suites serve the document through the eligibility fixture's prelaunch mode, which turns the
  // mainnet countdown off for a stable onboarding. That mode refuses a loopback document source, so this overlay
  // does the same itself.
  if (isObject(published.mainnetCountdown)) {
    document.mainnetCountdown = { ...published.mainnetCountdown, enabled: false };
  }
  if (plan.relay) {
    document.relay = {
      baseUrl: RELAY_DOCUMENT_BASE_URL,
      executor: relay.executor.toLowerCase(),
      calibur: { ...relay.calibur },
      maxFee: { ...RELAY_MAX_FEE }
    };
  }
  if (plan.deposit !== undefined) document.deposit = { ...plan.deposit };
  return document;
}

/**
 * The wallet parser's reading of `document`, as an E2E build reads it (local HTTP allowed). Throws when the parser
 * refuses the document, or when the relay and deposit sections are not what `plan` asks for.
 */
export function checkedTestnetDocument(document: Record<string, unknown>, plan: DepositDocumentPlan): BridgeConfig {
  const config = parseBridgeConfig(document, 'testnet', { allowLocalHttp: true });
  if (config === null) throw new Error('The wallet parser refuses the served testnet document');
  if ((config.relay !== undefined) !== plan.relay) {
    throw new Error(`The served document has ${config.relay === undefined ? 'no' : 'a'} relay section`);
  }
  if (JSON.stringify(config.deposit) !== JSON.stringify(plan.deposit)) {
    throw new Error('The served document has another deposit section than the plan');
  }
  return config;
}

/** The Sepolia AggLayer route of the document: the bridge contract and the Miden bridge account. */
export function sepoliaAggLayerRoute(config: BridgeConfig): { contractAddress: Address; midenBridgeId: string } {
  const route = config.supportedEvmChains.sepolia?.bridges.agglayer;
  if (route === undefined) throw new Error('The testnet document has no Sepolia AggLayer route');
  if (!route.depositEnabled) throw new Error('The testnet document has the Sepolia AggLayer deposit off');
  return { contractAddress: route.contractAddress, midenBridgeId: route.midenBridgeId };
}

/** The key of the Epoch USDC in the Sepolia Epoch route of the document. */
export const EPOCH_USDC_KEY = 'USDC';

/**
 * The Sepolia Epoch route of the document: the contract of its USDC. On testnet this is Epoch's test token, which any
 * account can mint (`mint(address,uint256)`), not Circle's USDC.
 */
export function sepoliaEpochRoute(config: BridgeConfig): { tokenAddress: Address } {
  const route = config.supportedEvmChains.sepolia?.bridges.epoch;
  if (route === undefined) throw new Error('The testnet document has no Sepolia Epoch route');
  if (!route.depositEnabled) throw new Error('The testnet document has the Sepolia Epoch deposit off');
  const token = route.tokens[EPOCH_USDC_KEY];
  if (token === undefined) throw new Error(`The Sepolia Epoch route has no ${EPOCH_USDC_KEY} token`);
  return { tokenAddress: token.contractAddress };
}

// ── The AggLayer destination of a Miden account ─────────────────────────────

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32M_CONSTANT = 0x2bc830a3;
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
/** An account id has 15 bytes. The address has one type byte before it. */
const ACCOUNT_ID_BYTES = 15;

function polymod(values: readonly number[]): number {
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = (((check & 0x1ffffff) << 5) ^ value) >>> 0;
    for (const [index, generator] of BECH32_GENERATORS.entries()) {
      if ((top >>> index) & 1) check = (check ^ generator) >>> 0;
    }
  }
  return check;
}

/**
 * The hex account id (`0x` and 30 hex digits) of a bech32m Miden address (`mtst1…`, with an optional `_` routing
 * suffix). Throws for a text that is not a valid bech32m address of an account id.
 */
export function midenAccountIdHex(address: string): `0x${string}` {
  const bech32 = (address.split('_')[0] ?? '').toLowerCase();
  const separator = bech32.lastIndexOf('1');
  if (separator < 1) throw new Error(`${address} is not a bech32 address`);
  const hrp = bech32.slice(0, separator);
  const data = [...bech32.slice(separator + 1)].map(char => BECH32_CHARSET.indexOf(char));
  if (data.length < 7 || data.some(value => value < 0)) throw new Error(`${address} is not a bech32 address`);
  const expanded = [...[...hrp].map(c => c.charCodeAt(0) >> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)];
  if (polymod([...expanded, ...data]) !== BECH32M_CONSTANT) throw new Error(`${address} has a bad bech32m checksum`);
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const value of data.slice(0, -6)) {
    accumulator = ((accumulator << 5) | value) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  if (bytes.length !== ACCOUNT_ID_BYTES + 1) throw new Error(`${address} does not hold one account id`);
  const id = bytes
    .slice(1)
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
  return `0x${id}`;
}

/**
 * The AggLayer `destinationAddress` of a Miden account, as `midenAddrToEvmAddr` (`src/lib/agglayer/contract.ts`) makes
 * it: 4 zero bytes, the 15-byte account id, 1 zero byte. Lower case.
 */
export function aggLayerDestinationOf(address: string): Address {
  return `0x00000000${midenAccountIdHex(address).slice(2)}00`;
}

// ── The bridge event on Sepolia ─────────────────────────────────────────────

/**
 * The AggLayer network id of Miden testnet (rollup 73 since wallet-config testnet.json version 2). The same value is
 * `AGGLAYER_MIDEN_NETWORK_ID` in scripts/e2e-real.mjs.
 */
export const TESTNET_AGGLAYER_MIDEN_NETWORK_ID = 73;

/** The fields of one `BridgeEvent` of the AggLayer bridge contract. */
export interface AggLayerBridgeEvent {
  leafType: number;
  originNetwork: number;
  originAddress: Address;
  destinationNetwork: number;
  destinationAddress: Address;
  amount: bigint;
  depositCount: number;
}

/** A receipt log, as viem gives it. */
export interface ReceiptLog {
  address: string;
  topics: readonly Hex[];
  data: Hex;
}

/** One log decoded with the bridge ABI, or null for a log of no event of that ABI. */
function decodeBridgeLog(log: ReceiptLog) {
  const [signature, ...rest] = log.topics;
  if (signature === undefined) return null;
  try {
    return decodeEventLog({ abi: AGGLAYER_BRIDGE_ABI, data: log.data, topics: [signature, ...rest] });
  } catch {
    return null;
  }
}

/** The `BridgeEvent` logs that the bridge contract `bridge` emitted in `logs`, in order. Other logs are ignored. */
export function aggLayerBridgeEvents(logs: readonly ReceiptLog[], bridge: string): AggLayerBridgeEvent[] {
  const events: AggLayerBridgeEvent[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== bridge.toLowerCase()) continue;
    const event = decodeBridgeLog(log);
    if (event === null) continue;
    switch (event.eventName) {
      case 'BridgeEvent':
        events.push({
          leafType: event.args.leafType,
          originNetwork: event.args.originNetwork,
          originAddress: event.args.originAddress,
          destinationNetwork: event.args.destinationNetwork,
          destinationAddress: event.args.destinationAddress,
          amount: event.args.amount,
          depositCount: event.args.depositCount
        });
        break;
      default:
        break;
    }
  }
  return events;
}
