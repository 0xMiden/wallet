/**
 * The pure plan of the mainnet deposit-address job: which relay routes run tonight, on which chain, with which token
 * and amount; how the relay's answers read; how the 0.50 / 0.05 USD fee limit applies; and the money facts of one
 * relayed batch. Nothing here reads the network.
 */
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  parseAbi,
  zeroAddress,
  type Hex
} from 'viem';

import { tokenValueUsdMicro } from './mainnet-one-click-plan';
import { CALIBUR_ABI, type BatchCall } from '../../../src/lib/evm-relay/batch/calibur';
import { readFeeCall } from '../../../src/lib/evm-relay/batch/fee';
import {
  DEFAULT_RELAY_MAX_FEE,
  RELAY_L1_CHAIN_IDS,
  type BridgeConfig,
  type SupportedEvmChainConfig
} from '../../../src/lib/remote-config/schema';

/** The relay routes of the job, in the order the job runs them: the cheapest first. NEAR Intents is not a relay route. */
export type DepositAddressRoute = 'usdcx' | 'epoch' | 'agglayer';
export const DEPOSIT_ADDRESS_ROUTES: readonly DepositAddressRoute[] = ['usdcx', 'epoch', 'agglayer'];

/**
 * The chains of each route, the cheapest first. Circle: Arc (xReserve, gas in USDC), then the CCTP chains. Epoch:
 * the L2 chains, then Ethereum. AggLayer: only Ethereum has the bridge.
 */
export const DEPOSIT_ADDRESS_CHAINS: Readonly<Record<DepositAddressRoute, readonly number[]>> = {
  usdcx: [5042, 8453, 42161, 1],
  epoch: [8453, 42161, 137, 1],
  agglayer: [1]
};

const USDC_DECIMALS = 6;
const ETH_DECIMALS = 18;

/**
 * The amount that the job types and sends for each route. The wallet has no minimum for a relay route: the amount
 * must only be above the fees (`noFit`). Two USDC is above the Circle and Epoch fees of a deposit, and above the
 * L2 fee limit; 0.0005 ETH (about 0.80 USD) is above the 0.50 USD Ethereum limit.
 */
export const DEPOSIT_ADDRESS_AMOUNTS: Readonly<Record<DepositAddressRoute, { baseUnits: bigint; text: string }>> = {
  usdcx: { baseUnits: 2_000_000n, text: '2' },
  epoch: { baseUnits: 2_000_000n, text: '2' },
  agglayer: { baseUnits: 500_000_000_000_000n, text: '0.0005' }
};

export interface DepositAddressToken {
  /** In lower case. The zero address is the native coin. */
  address: string;
  symbol: string;
  decimals: number;
}

export interface DepositAddressLeg {
  route: DepositAddressRoute;
  chainId: number;
  /** The key of the token in the wallet's test ids: `deposit-token-<chainId>:<tokenKey>`. */
  tokenKey: string;
  token: DepositAddressToken;
  amountBaseUnits: bigint;
  /** The amount as the job types it. */
  amountText: string;
  /** The relay fee limit of the chain, micro-USD. */
  feeCapMicros: bigint;
}

export interface DepositAddressSkip {
  route: DepositAddressRoute;
  reason: string;
}

export interface DepositAddressPlan {
  legs: DepositAddressLeg[];
  skipped: DepositAddressSkip[];
}

export type RelayMode = 'sponsor' | 'deduct';

export interface RelayChains {
  mode: RelayMode;
  /** In lower case. */
  executor: string;
  chains: number[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** The `GET /healthz` answer, or an error. */
export function parseRelayHealth(body: unknown): { revision: string } {
  if (!isObject(body) || body.ok !== true || typeof body.revision !== 'string' || body.revision.length > 128) {
    throw new Error('The relay /healthz answer is not { ok: true, revision }');
  }
  return { revision: body.revision };
}

/** The `GET /v1/chains` answer, or an error. */
export function parseRelayChains(body: unknown): RelayChains {
  if (!isObject(body)) throw new Error('The relay /v1/chains answer is not an object');
  const { mode, executor, chains } = body;
  if (mode !== 'sponsor' && mode !== 'deduct') throw new Error('The relay /v1/chains mode is not sponsor or deduct');
  if (typeof executor !== 'string' || !ADDRESS.test(executor)) {
    throw new Error('The relay /v1/chains executor is not an address');
  }
  if (!Array.isArray(chains)) throw new Error('The relay /v1/chains chains is not a list');
  const ids: number[] = [];
  for (const chain of chains) {
    if (typeof chain !== 'number' || !Number.isSafeInteger(chain) || chain <= 0) {
      throw new Error('The relay /v1/chains chains has an id that is not a positive integer');
    }
    ids.push(chain);
  }
  return { mode, executor: executor.toLowerCase(), chains: ids };
}

/** The `needsAuthorization` field of a `GET /v1/account` answer, or an error. */
export function parseRelayAccountAuthorization(body: unknown): boolean {
  if (!isObject(body) || typeof body.needsAuthorization !== 'boolean') {
    throw new Error('The relay /v1/account answer has no needsAuthorization');
  }
  return body.needsAuthorization;
}

/** The fee (fee-token base units) and the quote gas of a `POST /v1/estimate` answer, or an error. */
export function parseRelayEstimate(body: unknown): { fee: bigint; gas: bigint } {
  if (!isObject(body) || typeof body.fee !== 'string' || typeof body.gas !== 'string') {
    throw new Error('The relay /v1/estimate answer has no fee and gas');
  }
  if (!/^[1-9]\d{0,77}$/.test(body.fee) || !/^[1-9]\d{0,19}$/.test(body.gas)) {
    throw new Error('The relay /v1/estimate fee or gas is not a positive integer');
  }
  return { fee: BigInt(body.fee), gas: BigInt(body.gas) };
}

const AGGLAYER_BRIDGE_ASSET_ABI = parseAbi([
  'function bridgeAsset(uint32 destinationNetwork,address destinationAddress,uint256 amount,address token,bool forceUpdateGlobalExitRoot,bytes permitData) payable'
]);

/**
 * The body of `POST /v1/estimate` for the AggLayer batch of a native-ETH deposit: one `bridgeAsset` call, as the
 * wallet builds it (`agglayerBridgeCalls`: the value is the amount, `forceUpdateGlobalExitRoot` is true), with the fee
 * in the native coin. The relay runs it as itself, so `amount` is a tiny amount.
 */
export function agglayerEstimateBody(args: {
  chainId: number;
  relayAddress: string;
  bridge: string;
  rollupId: number;
  destination: string;
  amount: bigint;
  authorization: boolean;
}): Record<string, unknown> {
  const data = encodeFunctionData({
    abi: AGGLAYER_BRIDGE_ASSET_ABI,
    functionName: 'bridgeAsset',
    args: [args.rollupId, getAddress(args.destination), args.amount, zeroAddress, true, '0x']
  });
  return {
    chainId: args.chainId,
    evmAddress: args.relayAddress,
    calls: [{ to: args.bridge, value: args.amount.toString(), data }],
    feeToken: zeroAddress,
    authorization: args.authorization
  };
}

/** The relay fee limit of a chain in micro-USD: `l1` on Ethereum, `l2` on every other chain. */
export function relayFeeCapMicros(chainId: number): bigint {
  return BigInt(RELAY_L1_CHAIN_IDS.has(chainId) ? DEFAULT_RELAY_MAX_FEE.l1 : DEFAULT_RELAY_MAX_FEE.l2);
}

function chainOf(config: BridgeConfig, chainId: number): SupportedEvmChainConfig | undefined {
  return Object.values(config.supportedEvmChains).find(chain => chain.chainId === chainId);
}

/** The token and its test-id key of `route` on `chain`, or the reason why the chain does not carry the route. */
function routeToken(
  route: DepositAddressRoute,
  chain: SupportedEvmChainConfig
): { tokenKey: string; token: DepositAddressToken } | string {
  const { usdcx, epoch, agglayer } = chain.bridges;
  const circleUsdc = usdcx?.depositEnabled && usdcx.deposit ? usdcx.tokens.USDC?.contractAddress : undefined;
  switch (route) {
    case 'usdcx':
      return circleUsdc === undefined
        ? 'no Circle USDC deposit'
        : {
            tokenKey: 'CIRCLE_USDC',
            token: { address: circleUsdc.toLowerCase(), symbol: 'USDC', decimals: USDC_DECIMALS }
          };
    case 'epoch': {
      const usdc = epoch?.depositEnabled ? epoch.tokens.USDC : undefined;
      if (usdc === undefined || usdc.midenSymbol !== 'USDCX') return 'no Epoch USDC deposit to USDCX';
      const address = usdc.contractAddress.toLowerCase();
      // The wallet shows one token for the Circle USDC and the Epoch USDC of a chain when the addresses are equal.
      const tokenKey = circleUsdc !== undefined && circleUsdc.toLowerCase() === address ? 'CIRCLE_USDC' : 'EPOCH_USDC';
      return { tokenKey, token: { address, symbol: 'USDC', decimals: USDC_DECIMALS } };
    }
    case 'agglayer':
      return agglayer?.depositEnabled
        ? { tokenKey: 'ETH', token: { address: zeroAddress, symbol: 'ETH', decimals: ETH_DECIMALS } }
        : 'no AggLayer deposit';
  }
}

/**
 * Tonight's legs: for each route, the first chain of `DEPOSIT_ADDRESS_CHAINS` that the document carries for the route
 * and that the relay serves. A route with no such chain is skipped with its reason. A relay whose executor is not
 * the one of the job variables gets no leg: the wallet signs for the configured executor only.
 */
export function planDepositAddressLegs(
  config: BridgeConfig,
  relay: RelayChains,
  gateExecutor: string
): DepositAddressPlan {
  if (relay.executor !== gateExecutor.toLowerCase()) {
    return {
      legs: [],
      skipped: DEPOSIT_ADDRESS_ROUTES.map(route => ({
        route,
        reason: 'the relay executor is not E2E_MAINNET_RELAY_EXECUTOR'
      }))
    };
  }
  const served = new Set(relay.chains);
  const legs: DepositAddressLeg[] = [];
  const skipped: DepositAddressSkip[] = [];
  for (const route of DEPOSIT_ADDRESS_ROUTES) {
    const reasons: string[] = [];
    const leg = DEPOSIT_ADDRESS_CHAINS[route].reduce<DepositAddressLeg | undefined>((found, chainId) => {
      if (found !== undefined) return found;
      const chain = chainOf(config, chainId);
      if (chain === undefined) {
        reasons.push(`${chainId}: not in the document`);
        return undefined;
      }
      const token = routeToken(route, chain);
      if (typeof token === 'string') {
        reasons.push(`${chainId}: ${token}`);
        return undefined;
      }
      if (!served.has(chainId)) {
        reasons.push(`${chainId}: the relay does not serve the chain`);
        return undefined;
      }
      const amount = DEPOSIT_ADDRESS_AMOUNTS[route];
      return {
        route,
        chainId,
        ...token,
        amountBaseUnits: amount.baseUnits,
        amountText: amount.text,
        feeCapMicros: relayFeeCapMicros(chainId)
      };
    }, undefined);
    if (leg === undefined) skipped.push({ route, reason: reasons.join('; ') });
    else legs.push(leg);
  }
  return { legs, skipped };
}

/** The buffer of the relay fee rule: the quoted fee is the expected gas cost × 1.15. */
export const RELAY_FEE_BUFFER_PER_MILLE = 1150n;
/** A leg spends only when the estimated fee is at most 80 % of the limit: the quote at arrival can be higher. */
export const RELAY_FEE_SPEND_MARGIN_PER_MILLE = 800n;

export type RelayFeeVerdict = 'within' | 'near-cap' | 'refused';

export interface RelayFeeAnalysis {
  feeUsdMicros: bigint;
  capMicros: bigint;
  verdict: RelayFeeVerdict;
}

/**
 * Whether the job analyses the relay fee limit of a leg: an AggLayer leg of a relay that charges a fee. A sponsor-mode
 * relay refuses `POST /v1/estimate` with `fee_not_needed`.
 */
export function relayFeeCheckApplies(route: DepositAddressRoute, mode: RelayMode): boolean {
  return route === 'agglayer' && mode === 'deduct';
}

/** The verdict on a relay fee in fee-token base units against the chain's limit. */
export function relayFeeVerdict(args: {
  fee: bigint;
  decimals: number;
  usdMicros: bigint;
  capMicros: bigint;
}): RelayFeeAnalysis {
  const feeUsdMicros = tokenValueUsdMicro(args.fee, args.decimals, args.usdMicros, true);
  const margin = (args.capMicros * RELAY_FEE_SPEND_MARGIN_PER_MILLE) / 1000n;
  const verdict: RelayFeeVerdict =
    feeUsdMicros > args.capMicros ? 'refused' : feeUsdMicros > margin ? 'near-cap' : 'within';
  return { feeUsdMicros, capMicros: args.capMicros, verdict };
}

export interface GasCapAnalysis {
  /** The fee that the relay rule gives at this gas price, in wei of an 18-decimal native coin. */
  feeWei: bigint;
  feeUsdMicros: bigint;
  /** The highest gas price (base fee + priority fee) in wei at which the limit still accepts this gas. */
  refusalGasPriceWei: bigint;
  refused: boolean;
}

/**
 * The fee-limit arithmetic of a native-coin fee: `gas × gasPrice × 1.15`, valued at `nativeUsdMicros` for one whole
 * coin (18 decimals), against `capMicros`. `refusalGasPriceWei` is the gas price above which the wallet refuses the
 * batch (`fee-not-accepted`).
 */
export function nativeFeeCapAnalysis(args: {
  gas: bigint;
  gasPriceWei: bigint;
  nativeUsdMicros: bigint;
  capMicros: bigint;
}): GasCapAnalysis {
  const { gas, gasPriceWei, nativeUsdMicros, capMicros } = args;
  if (gas <= 0n || gasPriceWei < 0n || nativeUsdMicros <= 0n || capMicros <= 0n) {
    throw new Error('Invalid relay fee-limit input');
  }
  const cost = gas * gasPriceWei * RELAY_FEE_BUFFER_PER_MILLE;
  const feeWei = cost / 1000n + (cost % 1000n > 0n ? 1n : 0n);
  const feeUsdMicros = tokenValueUsdMicro(feeWei, ETH_DECIMALS, nativeUsdMicros, true);
  const refusalGasPriceWei =
    (capMicros * 10n ** BigInt(ETH_DECIMALS) * 1000n) / (gas * RELAY_FEE_BUFFER_PER_MILLE * nativeUsdMicros);
  return { feeWei, feeUsdMicros, refusalGasPriceWei, refused: feeUsdMicros > capMicros };
}

export interface RelayLog {
  address: string;
  topics: readonly Hex[];
  data: Hex;
}

export interface RelayedBatchFacts {
  /** The calls of the batch, the fee call included. */
  calls: number;
  /** The fee that the last call paid in the deposit token, 0 when the batch has no fee call (`sponsor`). */
  fee: bigint;
  /** The amount of the deposit token that left the relay address for the bridge. */
  bridged: bigint;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function transferOut(log: RelayLog, token: string, from: string): { to: string; value: bigint } | undefined {
  if (!sameAddress(log.address, token) || log.topics.length !== 3) return undefined;
  const [signature, ...args] = log.topics;
  if (signature === undefined) return undefined;
  try {
    const event = decodeEventLog({ abi: erc20Abi, data: log.data, topics: [signature, ...args] });
    switch (event.eventName) {
      case 'Transfer':
        return sameAddress(event.args.from, from) ? { to: event.args.to, value: event.args.value } : undefined;
      case 'Approval':
        return undefined;
    }
  } catch {
    // A log that is not an ERC-20 event of the token.
    return undefined;
  }
}

/** Arc's native coin is its USDC: its ERC-20 balance already counts the gas. */
const ARC_CHAIN_ID = 5042;

/**
 * The identities of the portfolio samples of a leg: the token of the leg, then the gas of a token leg. The native
 * coin of a chain has one identity in both places, so the legs of a chain share one sample of its balance.
 */
export function legSampleIdentities(leg: {
  chainId: number;
  token: { address: string };
}): [token: string] | [token: string, gas: string] {
  const native = `evm:${leg.chainId}:native`;
  if (leg.token.address === zeroAddress) return [native];
  const token = `evm:${leg.chainId}:${leg.token.address}`;
  return leg.chainId === ARC_CHAIN_ID ? [token] : [token, native];
}

/**
 * The money facts of a mined relay transaction: `input` is its calldata (Calibur `execute` on the relay address),
 * `logs` its receipt logs. The fee is the last call when that call is a fee of the deposit token to
 * `feeRecipient`. The bridged amount is the value of the other calls for the native coin, or the ERC-20 transfers
 * out of the relay address for a token, less the fee transfer.
 */
export function relayedBatchFacts(args: {
  input: Hex;
  logs: readonly RelayLog[];
  relayAddress: string;
  token: string;
  feeRecipient: string;
}): RelayedBatchFacts {
  const decoded = decodeFunctionData({ abi: CALIBUR_ABI, data: args.input });
  if (decoded.functionName !== 'execute') throw new Error('The relay transaction is not a Calibur execute');
  const [signed] = decoded.args;
  const calls: readonly BatchCall[] = signed.batchedCall.calls;
  const last = calls.at(-1);
  const feeCall = last === undefined ? null : readFeeCall(last);
  const fee =
    feeCall !== null && sameAddress(feeCall.token, args.token) && sameAddress(feeCall.recipient, args.feeRecipient)
      ? feeCall.amount
      : 0n;
  const work = fee > 0n ? calls.slice(0, -1) : calls;
  if (sameAddress(args.token, zeroAddress)) {
    return { calls: calls.length, fee, bridged: work.reduce((sum, call) => sum + call.value, 0n) };
  }
  const transfers = args.logs.flatMap(log => transferOut(log, args.token, args.relayAddress) ?? []);
  const total = transfers.reduce((sum, transfer) => sum + transfer.value, 0n);
  const feeTransfer = fee > 0n && transfers.some(t => sameAddress(t.to, args.feeRecipient) && t.value === fee);
  if (fee > 0n && !feeTransfer) throw new Error('The relay transaction has no transfer of its fee to the recipient');
  return { calls: calls.length, fee, bridged: total - fee };
}

/**
 * Why the money of one leg is not right, or an empty list. `typed` is the amount that the job typed and sent to the
 * relay address; `residue` is the balance of the deposit token at the relay address after the batch.
 */
export function depositAddressMoneyProblems(args: {
  mode: RelayMode;
  typed: bigint;
  fee: bigint;
  bridged: bigint;
  residue: bigint;
}): string[] {
  const { mode, typed, fee, bridged, residue } = args;
  const problems: string[] = [];
  if (residue !== 0n) problems.push(`${residue} base units stay at the relay address`);
  switch (mode) {
    case 'sponsor':
      if (fee !== 0n) problems.push(`a sponsor-mode batch paid a fee of ${fee}`);
      break;
    case 'deduct':
      if (fee <= 0n) problems.push('a deduct-mode batch paid no fee');
      break;
  }
  if (bridged + fee !== typed) {
    problems.push(`the bridged amount ${bridged} is not the typed amount ${typed} less the relay fee ${fee}`);
  }
  return problems;
}

export type RelayedArrival = { status: 'arrived' } | { status: 'unobserved' } | { status: 'failed'; error?: string };

export interface RelayedArrivalEffects {
  now: () => number;
  sync: () => Promise<void>;
  claim: () => Promise<void>;
  readRow: (rowId: string) => Promise<{ phase?: string; error?: string }>;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Waits for the receive rows of all relayed legs together, until `deadline`. Each pass syncs, claims and reads every
 * row that is not settled; a claim that fails means there is no note yet. A `received` or `failed` row is settled and
 * is not read again. The pass that starts at or after the deadline is the last.
 */
export async function pollRelayedArrivals(
  rowIds: readonly string[],
  { deadline, pollMs }: { deadline: number; pollMs: number },
  effects: RelayedArrivalEffects
): Promise<Map<string, RelayedArrival>> {
  const arrivals = new Map<string, RelayedArrival>(rowIds.map(rowId => [rowId, { status: 'unobserved' }]));
  const open = new Set(rowIds);
  while (open.size > 0) {
    const last = effects.now() >= deadline;
    await effects.sync();
    try {
      await effects.claim();
    } catch {
      // No note yet: the next pass claims again.
    }
    for (const rowId of open) {
      const { phase, error } = await effects.readRow(rowId);
      if (phase !== 'received' && phase !== 'failed') continue;
      arrivals.set(rowId, phase === 'received' ? { status: 'arrived' } : { status: 'failed', error });
      open.delete(rowId);
    }
    if (last) break;
    if (open.size > 0) await effects.sleep(pollMs);
  }
  return arrivals;
}
