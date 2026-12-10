/**
 * The public checkpoint of the mainnet deposit-address job. The job records each leg before it sends the funding
 * transfer (`funding-authorized`, with the hash of the signed transfer), and the workflow uploads that record before
 * the spec broadcasts it. The next run restores the newest record and first finishes what it holds:
 *
 * - `funding-authorized`: the transfer may or may not be on chain. The chain decides: mined, or the nonce used and the
 *   leg amount at the relay address → `funded`; the nonce used, too little at the relay address and still no receipt
 *   on a second read → `unspent`; the nonce still free → it stays blocking, because the signed transfer can still be
 *   included. Any transaction of the key at that nonce on that chain releases it.
 * - `funded`: the funds are at the relay address, and no batch moved them. The wallet cannot send them back from the
 *   relay address: the only way out is the bridge. Recovery opens the deposit-address form again and finishes the
 *   bridge.
 * - `relayed`: a batch moved the funds. Recovery checks that nothing is left at the relay address → `complete`.
 *
 * The file holds no secret: addresses, amounts, hashes and outcomes only.
 */
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { DEPOSIT_ADDRESS_ROUTES, type DepositAddressRoute } from './mainnet-deposit-address-plan';
import { isRecord } from '../../../src/lib/update/guards';

export const DEPOSIT_ADDRESS_CHECKPOINT_PATH = 'test-results/mainnet-deposit-address-state/roundtrip.json';

export type DepositLegPhase = 'funding-authorized' | 'funded' | 'relayed' | 'complete' | 'unspent';
export const DEPOSIT_LEG_PHASES: readonly DepositLegPhase[] = [
  'funding-authorized',
  'funded',
  'relayed',
  'complete',
  'unspent'
];

/** What the last attempt on a leg saw. A refused fee is its own outcome, never a wallet failure. */
export type DepositLegOutcome =
  | 'arrived'
  | 'arrival-unobserved'
  | 'relay-fee-refused'
  | 'wallet-failure'
  | 'relay-reverted'
  | 'unspent';
export const DEPOSIT_LEG_OUTCOMES: readonly DepositLegOutcome[] = [
  'arrived',
  'arrival-unobserved',
  'relay-fee-refused',
  'wallet-failure',
  'relay-reverted',
  'unspent'
];

export interface DepositLegState {
  route: DepositAddressRoute;
  /** The run that sent the funding transfer. */
  runId: string;
  chainId: number;
  tokenKey: string;
  token: { address: string; symbol: string; decimals: number };
  amountBaseUnits: string;
  amountText: string;
  phase: DepositLegPhase;
  /** The funding transfer from the job's EVM key, signed before the record was uploaded. */
  funding: { nonce: number; hash: string };
  relayTxHash?: string;
  feeBaseUnits?: string;
  bridgedBaseUnits?: string;
  outcome?: DepositLegOutcome;
}

export interface DepositAddressCheckpoint {
  version: 1;
  /** The run that wrote this record. */
  sourceRunId: string;
  /** The Miden address of the plain account. */
  account: string;
  /** The relay address of the plain account, in lower case. */
  relayAddress: string;
  /** The address of the job's EVM key, in lower case. */
  funder: string;
  /** `complete` when no leg is left to finish. */
  phase: 'open' | 'complete';
  legs: DepositLegState[];
}

const ROOT_KEYS = ['version', 'sourceRunId', 'account', 'relayAddress', 'funder', 'phase', 'legs'];
const LEG_KEYS = [
  'route',
  'runId',
  'chainId',
  'tokenKey',
  'token',
  'amountBaseUnits',
  'amountText',
  'phase',
  'funding',
  'relayTxHash',
  'feeBaseUnits',
  'bridgedBaseUnits',
  'outcome'
];
const ADDRESS = /^0x[0-9a-f]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const RUN_ID = /^\d{1,20}$/;
const BASE_UNITS = /^[1-9]\d{0,77}$/;
const BASE_UNITS_OR_ZERO = /^(0|[1-9]\d{0,77})$/;
const DECIMAL_TEXT = /^\d{1,20}(\.\d{1,18})?$/;
const TOKEN_KEY = /^[A-Za-z0-9_]{1,64}$/;
const MAX_FILE_BYTES = 65_536;

function onlyKeys(value: Record<string, unknown>, keys: readonly string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Unknown ${name} field ${key}`);
  }
}

function text(value: unknown, pattern: RegExp, name: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Invalid ${name}`);
  return value;
}

function optionalText(value: unknown, pattern: RegExp, name: string): string | undefined {
  return value === undefined ? undefined : text(value, pattern, name);
}

function route(value: unknown): DepositAddressRoute {
  const found = DEPOSIT_ADDRESS_ROUTES.find(entry => entry === value);
  if (found === undefined) throw new Error('Invalid deposit-address route');
  return found;
}

function legPhase(value: unknown): DepositLegPhase {
  const found = DEPOSIT_LEG_PHASES.find(entry => entry === value);
  if (found === undefined) throw new Error('Invalid deposit-address leg phase');
  return found;
}

function outcome(value: unknown): DepositLegOutcome | undefined {
  if (value === undefined) return undefined;
  const found = DEPOSIT_LEG_OUTCOMES.find(entry => entry === value);
  if (found === undefined) throw new Error('Invalid deposit-address leg outcome');
  return found;
}

function parseLeg(value: unknown): DepositLegState {
  if (!isRecord(value)) throw new Error('A deposit-address leg is not an object');
  onlyKeys(value, LEG_KEYS, 'leg');
  const { chainId, token, funding } = value;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error('Invalid deposit-address chain');
  }
  if (!isRecord(token)) throw new Error('Invalid deposit-address token');
  onlyKeys(token, ['address', 'symbol', 'decimals'], 'token');
  const { decimals } = token;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('Invalid deposit-address token decimals');
  }
  if (!isRecord(funding)) throw new Error('Invalid deposit-address funding');
  onlyKeys(funding, ['nonce', 'hash'], 'funding');
  const { nonce } = funding;
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new Error('Invalid deposit-address funding nonce');
  }
  const leg: DepositLegState = {
    route: route(value.route),
    runId: text(value.runId, RUN_ID, 'leg run id'),
    chainId,
    tokenKey: text(value.tokenKey, TOKEN_KEY, 'token key'),
    token: {
      address: text(token.address, ADDRESS, 'token address'),
      symbol: text(token.symbol, /^[A-Za-z0-9.]{1,16}$/, 'token symbol'),
      decimals
    },
    amountBaseUnits: text(value.amountBaseUnits, BASE_UNITS, 'amount'),
    amountText: text(value.amountText, DECIMAL_TEXT, 'amount text'),
    phase: legPhase(value.phase),
    funding: { nonce, hash: text(funding.hash, HASH, 'funding hash') }
  };
  const relayTxHash = optionalText(value.relayTxHash, HASH, 'relay transaction hash');
  const feeBaseUnits = optionalText(value.feeBaseUnits, BASE_UNITS_OR_ZERO, 'fee');
  const bridgedBaseUnits = optionalText(value.bridgedBaseUnits, BASE_UNITS_OR_ZERO, 'bridged amount');
  const last = outcome(value.outcome);
  if (relayTxHash !== undefined) leg.relayTxHash = relayTxHash;
  if (feeBaseUnits !== undefined) leg.feeBaseUnits = feeBaseUnits;
  if (bridgedBaseUnits !== undefined) leg.bridgedBaseUnits = bridgedBaseUnits;
  if (last !== undefined) leg.outcome = last;
  switch (leg.phase) {
    case 'relayed':
    case 'complete':
      // A leg that moved its funds has the batch that moved them, except a `complete` leg with no relay hash, which a
      // recovery closed by the empty relay address.
      if (leg.phase === 'relayed' && relayTxHash === undefined) throw new Error('A relayed leg has no batch hash');
      break;
    case 'funding-authorized':
    case 'funded':
    case 'unspent':
      if (relayTxHash !== undefined) throw new Error(`A ${leg.phase} leg cannot have a batch hash`);
      break;
  }
  return leg;
}

/** The checkpoint in `value`, checked field by field, or an error. Unknown fields are refused. */
export function parseDepositAddressCheckpoint(value: unknown): DepositAddressCheckpoint {
  if (!isRecord(value) || value.version !== 1) throw new Error('Invalid deposit-address checkpoint version');
  onlyKeys(value, ROOT_KEYS, 'checkpoint');
  if (!Array.isArray(value.legs) || value.legs.length > 32) throw new Error('Invalid deposit-address legs');
  const legs = value.legs.map(parseLeg);
  const hashes = new Set(legs.map(leg => leg.funding.hash));
  if (hashes.size !== legs.length) throw new Error('Two deposit-address legs have one funding transfer');
  const account = value.account;
  if (typeof account !== 'string' || account.length === 0 || account.length > 128 || account.trim() !== account) {
    throw new Error('Invalid deposit-address account');
  }
  const checkpoint: DepositAddressCheckpoint = {
    version: 1,
    sourceRunId: text(value.sourceRunId, RUN_ID, 'source run id'),
    account,
    relayAddress: text(value.relayAddress, ADDRESS, 'relay address'),
    funder: text(value.funder, ADDRESS, 'funder'),
    phase: rootPhase(value.phase),
    legs
  };
  if (checkpoint.phase !== checkpointPhase(legs)) throw new Error('The checkpoint phase does not match its legs');
  return checkpoint;
}

function rootPhase(value: unknown): 'open' | 'complete' {
  switch (value) {
    case 'open':
      return 'open';
    case 'complete':
      return 'complete';
    default:
      throw new Error('Invalid deposit-address checkpoint phase');
  }
}

/** True when a leg needs no more work: its funds reached the bridge or never left the job's key. */
export function isSettledLeg(leg: DepositLegState): boolean {
  switch (leg.phase) {
    case 'complete':
    case 'unspent':
      return true;
    case 'funding-authorized':
    case 'funded':
    case 'relayed':
      return false;
  }
}

/** `complete` when every leg is settled. */
export function checkpointPhase(legs: readonly DepositLegState[]): 'open' | 'complete' {
  return legs.every(isSettledLeg) ? 'complete' : 'open';
}

/** The legs that are not settled: recovery reads each of them again. */
export function unsettledLegs(checkpoint: DepositAddressCheckpoint): DepositLegState[] {
  return checkpoint.legs.filter(leg => !isSettledLeg(leg));
}

/**
 * True for a leg whose funds may be on their way to the relay address or are at it. A run sends no new funding
 * transfer while such a leg exists. A `relayed` leg does not block: a batch moved its funds, and only the arrival on
 * Miden is not seen yet.
 */
export function blocksSpending(leg: DepositLegState): boolean {
  switch (leg.phase) {
    case 'funding-authorized':
    case 'funded':
      return true;
    case 'relayed':
    case 'complete':
    case 'unspent':
      return false;
  }
}

const NEXT: Readonly<Record<DepositLegPhase, readonly DepositLegPhase[]>> = {
  'funding-authorized': ['funding-authorized', 'funded', 'unspent'],
  funded: ['funded', 'relayed', 'complete'],
  relayed: ['relayed', 'complete'],
  complete: ['complete'],
  unspent: ['unspent']
};

/**
 * A copy of `checkpoint` where the leg with `fundingHash` takes `patch`. An error for an unknown leg or for a phase
 * that the leg cannot reach (for example a settled leg that moves back).
 */
export function updateDepositLeg(
  checkpoint: DepositAddressCheckpoint,
  fundingHash: string,
  patch: Partial<Pick<DepositLegState, 'phase' | 'relayTxHash' | 'feeBaseUnits' | 'bridgedBaseUnits' | 'outcome'>>
): DepositAddressCheckpoint {
  const index = checkpoint.legs.findIndex(leg => leg.funding.hash === fundingHash);
  const current = checkpoint.legs[index];
  if (current === undefined) throw new Error('No deposit-address leg has that funding transfer');
  const phase = patch.phase ?? current.phase;
  if (!NEXT[current.phase].includes(phase)) throw new Error(`A ${current.phase} leg cannot become ${phase}`);
  const legs = checkpoint.legs.map((leg, at) => (at === index ? parseLeg({ ...leg, ...patch, phase }) : leg));
  return { ...checkpoint, legs, phase: checkpointPhase(legs) };
}

/**
 * A copy of `checkpoint` with a new leg in `funding-authorized`. An error while an older leg can still hold funds
 * (`blocksSpending`): a run finishes what earlier runs left before it sends anything new.
 */
export function authorizeDepositLeg(
  checkpoint: DepositAddressCheckpoint,
  leg: Omit<DepositLegState, 'phase' | 'relayTxHash' | 'feeBaseUnits' | 'bridgedBaseUnits' | 'outcome'>
): DepositAddressCheckpoint {
  if (checkpoint.legs.some(blocksSpending)) throw new Error('An earlier deposit-address leg can still hold funds');
  const legs = [...checkpoint.legs, parseLeg({ ...leg, phase: 'funding-authorized' })];
  return parseDepositAddressCheckpoint({ ...checkpoint, legs, phase: checkpointPhase(legs) });
}

/**
 * The checkpoint of this run from a restored one (or none): the same account, relay address and funder, the legs of
 * the restored record, and this run's id. An error when the restored record names another account, relay address or
 * funder: the job then spends nothing.
 */
export function carryDepositAddressCheckpoint(
  restored: DepositAddressCheckpoint | undefined,
  current: { runId: string; account: string; relayAddress: string; funder: string }
): DepositAddressCheckpoint {
  if (
    restored !== undefined &&
    (restored.account !== current.account ||
      restored.relayAddress !== current.relayAddress.toLowerCase() ||
      restored.funder !== current.funder.toLowerCase())
  ) {
    throw new Error('The restored deposit-address checkpoint names another account, relay address or funder');
  }
  // A settled leg needs nothing more. The new run keeps only the open legs, so the record does not grow each night.
  const legs = (restored?.legs ?? []).filter(leg => !isSettledLeg(leg));
  return parseDepositAddressCheckpoint({
    version: 1,
    sourceRunId: current.runId,
    account: current.account,
    relayAddress: current.relayAddress.toLowerCase(),
    funder: current.funder.toLowerCase(),
    phase: checkpointPhase(legs),
    legs
  });
}

/**
 * The state of a `funding-authorized` leg on chain. `receipt` is the receipt status of the recorded hash (`missing`
 * when the chain has none), `confirmReceipt` a second read of it taken after the balance; `latestNonce` is the latest
 * transaction count of the funder; `relayBalance` is the balance of the leg's token at the relay address and `amount`
 * is the amount of the leg. A public RPC answers from several nodes, and a lagging one can miss a mined receipt.
 * - a successful receipt on either read: `funded`;
 * - a reverted receipt: `unspent`;
 * - no receipt while the nonce is used: `funded` when the relay address holds at least the amount, else `unspent`
 *   (another mined transaction used the nonce);
 * - no receipt while the nonce is not used: `pending` (the signed transfer can still be included, even when no node
 *   holds it as pending; read again later, send nothing new).
 * Read the nonces, then the receipt, then the balance, then the receipt again.
 */
export function fundingDisposition(args: {
  receipt: 'success' | 'reverted' | 'missing';
  confirmReceipt: 'success' | 'reverted' | 'missing';
  nonce: number;
  latestNonce: number;
  relayBalance: bigint;
  amount: bigint;
}): 'funded' | 'unspent' | 'pending' {
  if (args.receipt === 'success' || args.confirmReceipt === 'success') return 'funded';
  if (args.receipt === 'reverted' || args.confirmReceipt === 'reverted') return 'unspent';
  if (args.latestNonce <= args.nonce) return 'pending';
  return args.relayBalance >= args.amount ? 'funded' : 'unspent';
}

/**
 * What recovery does with a `funded` leg, from the balance of the deposit token at the relay address: `finish` the
 * bridge of the typed amount, `finish-partial` with the balance (the wallet's "Deposit what arrived"), or `closed`
 * when nothing is left (a batch moved the funds and this record did not see it).
 */
export function fundedDisposition(balance: bigint, typed: bigint): 'finish' | 'finish-partial' | 'closed' {
  if (balance <= 0n) return 'closed';
  return balance >= typed ? 'finish' : 'finish-partial';
}

/** The checkpoint at `path`, or undefined when there is none. An error for a link, an empty or a large file. */
export function loadDepositAddressCheckpoint(path: string): DepositAddressCheckpoint | undefined {
  let size: number;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The deposit-address checkpoint is not a file');
    size = stat.size;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (size < 1 || size > MAX_FILE_BYTES) throw new Error('Invalid deposit-address checkpoint size');
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  return parseDepositAddressCheckpoint(parsed);
}

/** Writes `checkpoint` to `path` in one rename, owner-only. */
export function saveDepositAddressCheckpoint(path: string, checkpoint: DepositAddressCheckpoint): void {
  const body = `${JSON.stringify(parseDepositAddressCheckpoint(checkpoint), null, 2)}\n`;
  if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new Error('The deposit-address checkpoint is too large');
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, body, { mode: 0o600 });
  renameSync(temporary, path);
}

/** The authorization gate of the funding transfer of `route`: the workflow uploads the record, then releases it. */
export function fundingGate(path: string, route: DepositAddressRoute): string {
  return `${path}.fund-${route}`;
}
