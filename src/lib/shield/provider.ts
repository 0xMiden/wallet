import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  isAddress,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';

import {
  STANDARD_NONCE_KEY,
  batchDigest,
  batchNonceOf,
  buildFeeCall,
  type BatchCall,
  type BatchEnvelope
} from 'lib/evm-relay/batch';
import {
  MAX_RELAY_QUOTE_CALLS,
  fetchRelayAccount,
  fetchRelayJob,
  fetchRelayQuote,
  relayCallBody,
  simulateRelayBatch,
  submitRelay
} from 'lib/evm-relay/client';
import { RelayApiError, RelayRefusedError, RelayUnavailableError } from 'lib/evm-relay/errors';
import {
  SHIELD_MAX_FEE_MICRO_USD,
  assertRelayAccountMatches,
  assertRelayJobMatches,
  assertRelayQuoteMatches,
  deductFeeRecipient,
  type RelayReviewedFee
} from 'lib/evm-relay/guards';
import { lowerAddress, sameHex } from 'lib/evm-relay/parse';
import { RELAY_READ_METHODS, relayRpcRead } from 'lib/evm-relay/rpc';
import {
  MAX_RELAY_BATCH_CALLS,
  RELAY_DEADLINE_SECONDS,
  RELAY_FEE_RENEW_MARGIN_SECONDS,
  RELAY_RESUME_GRACE_SECONDS,
  SHIELD_POLL_SCHEDULE_MS
} from 'lib/evm-relay/submit';
import type { RelayAccount, RelayJob, RelaySimulationResult, RelaySubmission } from 'lib/evm-relay/types';
import type { IShieldBurner, IShieldRelayJob, ShieldApprovalRecord, ShieldBurnerMode } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import {
  MAX_SHIELD_CALLS,
  ShieldSignRuleError,
  planShieldEvmSignature,
  validateShieldPersonalMessage,
  validateShieldTypedData
} from 'lib/miden/shield-key/sign-rules';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { getRelayChain } from 'lib/remote-config/values';
import type { RelaySignResult, ShieldBurnerPatch, ShieldSignedMessageResult } from 'lib/shared/types';
import { isRecord } from 'lib/update/guards';

import {
  ERC721_APPROVAL_ALL_ABI,
  PERMIT2_APPROVE_ABI,
  SHIELD_CHAIN_METADATA,
  SHIELD_DEFAULT_CHAIN_ID,
  resolveShieldUsdcAddress,
  shieldChainById
} from './constants';

const ERC20_APPROVE_SELECTOR = '0x095ea7b3';
const PERMIT2_APPROVE_SELECTOR = '0x87517c45';
const NFT_APPROVE_ALL_SELECTOR = '0xa22cb465';
const WETH_ABI = parseAbi(['function withdraw(uint256 wad)']);
const UINT256_UNLIMITED_THRESHOLD = 1n << 255n;
const UINT160_UNLIMITED_THRESHOLD = 1n << 159n;
const ETH_QUANTITY_HEX = /^0x[0-9a-fA-F]+$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;

export const SHIELD_READ_ONLY_RPC_METHODS = new Set<string>([
  ...RELAY_READ_METHODS,
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getLogs',
  'eth_getTransactionByHash',
  'eth_getBlockByHash'
]);

export class ShieldProviderRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown
  ) {
    super(message);
    this.name = 'ShieldProviderRpcError';
  }
}

export interface DetectedCallApproval {
  callIndex: number;
  standard: 'erc20' | 'permit2' | 'nft-all';
  token: Address;
  spender: Address;
  amount: bigint;
  isUnlimited: boolean;
  expiration?: number;
}

export interface JitUnwrapPlan {
  prependedCalls: BatchCall[];
  nativeShortfallWei: bigint;
}

export interface ShieldConfirmContext {
  kind: 'tx' | 'personal_sign' | 'typed_data';
  origin: string;
  chainId: number;
  burner: IShieldBurner;
  calls?: BatchCall[];
  simulation?: RelaySimulationResult;
  detectedApprovals?: DetectedCallApproval[];
  feeQuoteMicroUsd?: bigint;
  feeDisplayAmount?: string;
  feeTokenSymbol?: string;
  feeEstimateUsd?: string;
  message?: string;
  typedData?: unknown;
}

export interface ShieldConfirmDecision {
  approved: boolean;
  clampedCalls?: BatchCall[];
}

export interface ShieldRelayStore {
  putJob(job: IShieldRelayJob): Promise<void>;
  getJob(jobId: Hex, origin?: string): Promise<IShieldRelayJob | undefined>;
  getJobByBatchId(batchId: Hex, origin?: string): Promise<IShieldRelayJob | undefined>;
  deleteJob?(jobId: Hex, origin?: string): Promise<void>;
}

export const dexieShieldRelayStore: ShieldRelayStore = {
  async putJob(job) {
    await Repo.shieldRelayJobs.put({
      ...job,
      jobId: job.jobId.toLowerCase() as Hex,
      ...(job.batchId !== undefined ? { batchId: job.batchId.toLowerCase() as Hex } : {})
    });
  },
  async getJob(jobId, origin) {
    const row = await Repo.shieldRelayJobs.get(jobId.toLowerCase());
    if (!row) return undefined;
    if (origin !== undefined && row.origin.toLowerCase() !== origin.toLowerCase()) {
      return undefined;
    }
    return row;
  },
  async getJobByBatchId(batchId, origin) {
    const normalizedBatchId = batchId.toLowerCase();
    if (origin === undefined) {
      return Repo.shieldRelayJobs.where('batchId').equals(normalizedBatchId).first();
    }
    const normalizedOrigin = origin.toLowerCase();
    return Repo.shieldRelayJobs
      .where('batchId')
      .equals(normalizedBatchId)
      .filter(row => row.origin.toLowerCase() === normalizedOrigin)
      .first();
  },
  async deleteJob(jobId, origin) {
    const normalizedId = jobId.toLowerCase();
    if (origin !== undefined) {
      const existing = await Repo.shieldRelayJobs.get(normalizedId);
      if (!existing || existing.origin.toLowerCase() !== origin.toLowerCase()) {
        return;
      }
    }
    await Repo.shieldRelayJobs.delete(normalizedId);
  }
};

export interface ShieldProviderDeps {
  origin: string;
  accountPublicKey: string;
  initialChainId?: number;
  getBurner: (accountPublicKey: string, origin: string) => Promise<IShieldBurner | undefined>;
  getOrCreateBurner: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    mode?: ShieldBurnerMode
  ) => Promise<IShieldBurner>;
  updateBurner: (accountPublicKey: string, origin: string, patch: ShieldBurnerPatch) => Promise<IShieldBurner>;
  signEvmOp: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    request: unknown,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ) => Promise<RelaySignResult>;
  signPersonalMessage: (
    accountPublicKey: string,
    origin: string,
    message: string,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ) => Promise<ShieldSignedMessageResult>;
  signTypedData: (
    accountPublicKey: string,
    origin: string,
    chainId: number,
    typedData: unknown,
    expected?: { expectedEpoch?: number; expectedAddress?: Address }
  ) => Promise<ShieldSignedMessageResult>;
  confirmAction: (context: ShieldConfirmContext) => Promise<ShieldConfirmDecision>;
  readRpc: (chainId: number, method: string, params: unknown) => Promise<unknown>;
  getRelayChainConfig?: (chainId: number) => RelayChainConfig | null;
  fetchRelayAccount?: typeof fetchRelayAccount;
  fetchRelayQuote?: typeof fetchRelayQuote;
  simulateBatch?: typeof simulateRelayBatch;
  submitRelay?: typeof submitRelay;
  fetchRelayJob?: typeof fetchRelayJob;
  getFeeTokenPriceMicroUsd?: (chainId: number, token: Address) => Promise<bigint | undefined>;
  quoteJitUsdcToWeth?: (params: {
    chainId: number;
    burnerAddress: Address;
    shortfallWei: bigint;
  }) => Promise<BatchCall[]>;
  relayStore?: ShieldRelayStore;
  pollScheduleMs?: readonly number[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onJobUpdated?: (job: IShieldRelayJob) => void;
  onJobSettled?: (burner: IShieldBurner, job: IShieldRelayJob) => void | Promise<void>;
}

function defaultReadRpc(rpcUrlForChain: (chainId: number) => string) {
  return (chainId: number, method: string, params: unknown) => relayRpcRead(rpcUrlForChain(chainId), method, params);
}

export { defaultReadRpc };

function parseQuantity(value: unknown, what: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new ShieldProviderRpcError(-32602, `Invalid ${what}`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new ShieldProviderRpcError(-32602, `Invalid ${what}`);
    return BigInt(value);
  }
  if (typeof value === 'string' && ETH_QUANTITY_HEX.test(value)) return BigInt(value);
  throw new ShieldProviderRpcError(-32602, `Invalid ${what}`);
}

function assertOptionalFromMatches(raw: unknown, getExpectedAddress: () => Address): void {
  if (!isRecord(raw) || raw.from === undefined) return;
  const expected = getExpectedAddress();
  const fromAddr = lowerAddress(raw.from);
  if (fromAddr === null || !sameHex(fromAddr, expected)) {
    throw new ShieldProviderRpcError(4100, 'Requested sender does not match active Shield burner');
  }
}

function throwMappedSignRuleError(err: unknown): never {
  if (err instanceof ShieldSignRuleError || (err instanceof Error && /^shield-sign\[[^\]]+\]:/.test(err.message))) {
    throw new ShieldProviderRpcError(-32602, err.message);
  }
  throw err;
}

function runWithSignRuleMapping<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    return throwMappedSignRuleError(err);
  }
}

async function runAsyncWithSignRuleMapping<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return throwMappedSignRuleError(err);
  }
}

export function normalizeTxParamsToBatchCall(raw: unknown): BatchCall {
  if (!isRecord(raw) || typeof raw.to !== 'string' || !isAddress(raw.to)) {
    throw new ShieldProviderRpcError(-32602, 'Transaction requires a valid target address');
  }
  const to = raw.to.toLowerCase() as Address;
  if (to === zeroAddress) {
    throw new ShieldProviderRpcError(-32602, 'Contract deployment via zero address is not supported in Shield batch');
  }
  const value = raw.value !== undefined ? parseQuantity(raw.value, 'value') : 0n;
  if (raw.data !== undefined && raw.input !== undefined) {
    if (
      typeof raw.data !== 'string' ||
      typeof raw.input !== 'string' ||
      raw.data.toLowerCase() !== raw.input.toLowerCase()
    ) {
      throw new ShieldProviderRpcError(-32602, 'Conflicting transaction data and input fields');
    }
  }
  const dataRaw = raw.data ?? raw.input ?? '0x';
  if (typeof dataRaw !== 'string' || !EVEN_HEX.test(dataRaw)) {
    throw new ShieldProviderRpcError(-32602, 'Transaction data must be even-length hex bytes');
  }
  return { to, value, data: dataRaw.toLowerCase() as Hex };
}

function formatMicroUsdFee(
  feeUnits: bigint,
  decimals: number,
  priceMicroUsd: bigint
): { microUsd: bigint; label: string } {
  const scale = 10n ** BigInt(decimals);
  const microUsd = (feeUnits * priceMicroUsd + scale / 2n) / scale;
  if (microUsd <= 0n) return { microUsd: 0n, label: '$0.00' };
  const cents = Number((microUsd + 5_000n) / 10_000n);
  return { microUsd, label: `$${(Math.max(1, cents) / 100).toFixed(2)}` };
}

/** Detects off-chain Permit2 PermitSingle / PermitBatch approvals inside EIP-712 typed data. */
export function extractPermit2TypedDataApprovals(typedData: unknown): DetectedCallApproval[] {
  if (!isRecord(typedData) || !isRecord(typedData.message) || typeof typedData.primaryType !== 'string') {
    return [];
  }
  const msg = typedData.message;
  const spenderRaw = msg.spender;
  if (typeof spenderRaw !== 'string' || !isAddress(spenderRaw)) return [];
  const spender = spenderRaw.toLowerCase() as Address;

  const parseEntry = (entry: unknown, callIndex: number): DetectedCallApproval | null => {
    if (!isRecord(entry) || typeof entry.token !== 'string' || !isAddress(entry.token)) return null;
    let amount: bigint;
    try {
      amount = BigInt(String(entry.amount ?? '0'));
    } catch {
      return null;
    }
    if (amount < 0n) {
      throw new ShieldProviderRpcError(-32602, 'Permit2 approval amount must be non-negative');
    }
    const expiration = entry.expiration !== undefined ? Number(entry.expiration) : undefined;
    return {
      callIndex,
      standard: 'permit2',
      token: entry.token.toLowerCase() as Address,
      spender,
      amount,
      isUnlimited: amount >= UINT160_UNLIMITED_THRESHOLD,
      ...(expiration !== undefined && Number.isSafeInteger(expiration) ? { expiration } : {})
    };
  };

  if (typedData.primaryType === 'PermitSingle' && isRecord(msg.details)) {
    const item = parseEntry(msg.details, 0);
    return item ? [item] : [];
  }
  if (typedData.primaryType === 'PermitBatch' && Array.isArray(msg.details)) {
    return msg.details
      .map((entry, idx) => parseEntry(entry, idx))
      .filter((item): item is DetectedCallApproval => item !== null);
  }
  return [];
}

/** Extracts ERC-20 approve, Permit2 approve, and ERC-721/1155 setApprovalForAll intents from batch calls. */
export function extractApprovalIntents(calls: readonly BatchCall[]): DetectedCallApproval[] {
  const detected: DetectedCallApproval[] = [];
  calls.forEach((call, callIndex) => {
    const selector = call.data.slice(0, 10).toLowerCase();
    try {
      if (selector === ERC20_APPROVE_SELECTOR) {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        if (decoded.functionName === 'approve') {
          const [spender, amount] = decoded.args;
          detected.push({
            callIndex,
            standard: 'erc20',
            token: call.to.toLowerCase() as Address,
            spender: spender.toLowerCase() as Address,
            amount,
            isUnlimited: amount >= UINT256_UNLIMITED_THRESHOLD
          });
        }
      } else if (selector === PERMIT2_APPROVE_SELECTOR) {
        const decoded = decodeFunctionData({ abi: PERMIT2_APPROVE_ABI, data: call.data });
        if (decoded.functionName === 'approve') {
          const [token, spender, amount, expiration] = decoded.args;
          detected.push({
            callIndex,
            standard: 'permit2',
            token: token.toLowerCase() as Address,
            spender: spender.toLowerCase() as Address,
            amount,
            isUnlimited: amount >= UINT160_UNLIMITED_THRESHOLD,
            expiration: Number(expiration)
          });
        }
      } else if (selector === NFT_APPROVE_ALL_SELECTOR) {
        const decoded = decodeFunctionData({ abi: ERC721_APPROVAL_ALL_ABI, data: call.data });
        if (decoded.functionName === 'setApprovalForAll') {
          const [operator, approved] = decoded.args;
          detected.push({
            callIndex,
            standard: 'nft-all',
            token: call.to.toLowerCase() as Address,
            spender: operator.toLowerCase() as Address,
            amount: approved ? 1n : 0n,
            isUnlimited: approved
          });
        }
      }
    } catch {
      // Ignore malformed calldata matching a known selector.
    }
  });
  return detected;
}

/** Rewrites an unlimited ERC-20 or Permit2 approval call at `callIndex` to an exact finite allowance cap. */
export function clampCallApproval(calls: readonly BatchCall[], callIndex: number, exactAmount: bigint): BatchCall[] {
  if (exactAmount < 0n) throw new RangeError('Clamp amount must be non-negative');
  const target = calls[callIndex];
  if (!target) throw new RangeError(`Missing call at index ${callIndex}`);
  const intents = extractApprovalIntents([target]);
  const intent = intents[0];
  if (!intent || intent.standard === 'nft-all') {
    throw new Error('Only ERC-20 and Permit2 approvals can be clamped to an exact token amount');
  }
  const data =
    intent.standard === 'erc20'
      ? encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [intent.spender, exactAmount] })
      : encodeFunctionData({
          abi: PERMIT2_APPROVE_ABI,
          functionName: 'approve',
          args: [
            intent.token,
            intent.spender,
            exactAmount > (1n << 160n) - 1n ? (1n << 160n) - 1n : exactAmount,
            intent.expiration ?? Math.floor(Date.now() / 1000) + 86_400
          ]
        });
  return calls.map((c, idx) => (idx === callIndex ? { ...c, data: data.toLowerCase() as Hex } : c));
}

/** Builds atomic JIT USDC -> WETH -> ETH unwrap calls prepended inside the Calibur batch when ETH balance is short. */
export async function buildJitEthUnwrapCalls(params: {
  chainId: number;
  burnerAddress: Address;
  burnerNativeWei: bigint;
  calls: readonly BatchCall[];
  quoteJitUsdcToWeth?: ShieldProviderDeps['quoteJitUsdcToWeth'];
}): Promise<JitUnwrapPlan> {
  const requiredWei = params.calls.reduce((sum, call) => sum + call.value, 0n);
  if (requiredWei <= params.burnerNativeWei) {
    return { prependedCalls: [], nativeShortfallWei: 0n };
  }
  const shortfallWei = requiredWei - params.burnerNativeWei;
  const chainMeta = shieldChainById(params.chainId);
  if (!chainMeta || !params.quoteJitUsdcToWeth) {
    throw new ShieldProviderRpcError(
      4902,
      `Insufficient ${chainMeta?.nativeSymbol ?? 'ETH'} for value call and JIT unwrap quote is unavailable`
    );
  }
  const swapCalls = await params.quoteJitUsdcToWeth({
    chainId: params.chainId,
    burnerAddress: params.burnerAddress,
    shortfallWei
  });
  const unwrapCall: BatchCall = {
    to: chainMeta.wrappedNative,
    value: 0n,
    data: encodeFunctionData({ abi: WETH_ABI, functionName: 'withdraw', args: [shortfallWei] }).toLowerCase() as Hex
  };
  return {
    prependedCalls: [...swapCalls, unwrapCall],
    nativeShortfallWei: shortfallWei
  };
}

interface ApprovalRollbackEntry {
  priorRecord: ShieldApprovalRecord | undefined;
  priorToken: number | undefined;
  writtenRecord: ShieldApprovalRecord | undefined;
  writtenToken: number;
}

interface ApprovalRollbackSnapshot {
  entries: Map<string, ApprovalRollbackEntry>;
}

function approvalRecordKey(
  chainId: number,
  standard: ShieldApprovalRecord['standard'] | undefined,
  token: string,
  spender: string
): string {
  return `${chainId}:${standard ?? 'erc20'}:${token.toLowerCase()}:${spender.toLowerCase()}`;
}

function approvalRecordsMatch(a: ShieldApprovalRecord | undefined, b: ShieldApprovalRecord | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return (
    a.chainId === b.chainId &&
    (a.standard ?? 'erc20') === (b.standard ?? 'erc20') &&
    sameHex(a.tokenAddress, b.tokenAddress) &&
    sameHex(a.spender, b.spender) &&
    a.amount === b.amount &&
    a.isUnlimited === b.isUnlimited &&
    a.updatedAt === b.updatedAt
  );
}

function mergeApprovalRecords(
  existing: readonly ShieldApprovalRecord[],
  intents: readonly DetectedCallApproval[],
  chainId: number,
  nowMs: number,
  priorTokens: ReadonlyMap<string, number>,
  allocateToken: () => number,
  options?: { allowZeroRevoke?: boolean }
): { dirtyApprovals: boolean; activeApprovals: ShieldApprovalRecord[]; rollback: ApprovalRollbackSnapshot } {
  const allowZeroRevoke = options?.allowZeroRevoke ?? true;
  const map = new Map<string, ShieldApprovalRecord>();
  const entries = new Map<string, ApprovalRollbackEntry>();
  for (const rec of existing) {
    map.set(approvalRecordKey(rec.chainId, rec.standard, rec.tokenAddress, rec.spender), rec);
  }
  for (const intent of intents) {
    if (intent.amount === 0n && !allowZeroRevoke) {
      continue;
    }
    const tokenAddress = intent.token.toLowerCase() as Address;
    const spender = intent.spender.toLowerCase() as Address;
    const standard = intent.standard ?? 'erc20';
    const key = approvalRecordKey(chainId, standard, tokenAddress, spender);
    const existingEntry = entries.get(key);
    const priorRecord = existingEntry ? existingEntry.priorRecord : map.get(key);
    const priorToken = existingEntry ? existingEntry.priorToken : priorTokens.get(key);
    const writtenToken = existingEntry ? existingEntry.writtenToken : allocateToken();

    let writtenRecord: ShieldApprovalRecord | undefined;
    if (intent.amount === 0n) {
      map.delete(key);
      writtenRecord = undefined;
    } else {
      writtenRecord = {
        chainId,
        tokenAddress,
        spender,
        amount: intent.amount.toString(),
        isUnlimited: intent.isUnlimited,
        standard,
        updatedAt: nowMs
      };
      map.set(key, writtenRecord);
    }
    entries.set(key, { priorRecord, priorToken, writtenRecord, writtenToken });
  }
  const activeApprovals = [...map.values()];
  return {
    dirtyApprovals: activeApprovals.length > 0,
    activeApprovals,
    rollback: { entries }
  };
}

function eip5792StatusCode(status: IShieldRelayJob['status']): number {
  switch (status) {
    case 'pending':
      return 100;
    case 'succeeded':
      return 200;
    case 'reverted':
    case 'expired':
      return 500;
  }
}

function createAsyncQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = tail;
    const isIdle = pending === 0;
    pending += 1;
    let run: Promise<T>;
    if (isIdle) {
      try {
        run = fn();
      } catch (err) {
        run = Promise.reject(err);
      }
    } else {
      run = prev.then(fn);
    }
    tail = run.then(
      () => {
        pending -= 1;
      },
      () => {
        pending -= 1;
      }
    );
    return run;
  };
}

export interface ShieldEip1193Provider {
  readonly isBreadShield: true;
  readonly origin: string;
  getChainId(): number;
  getConnectedBurner(): IShieldBurner | null;
  hydrateConnectedBurner(burner: IShieldBurner): void;
  revoke(): void;
  submitInternalBatch(calls: readonly BatchCall[]): Promise<{ jobId: Hex; txHash: Hex }>;
  request<T = unknown>(args: { method: string; params?: unknown }): Promise<T>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  removeListener(event: string, listener: (...args: unknown[]) => void): void;
  waitForJob(jobId: Hex): Promise<IShieldRelayJob | undefined>;
  waitForJobForTests(jobId: Hex): Promise<IShieldRelayJob | undefined>;
}

export function createShieldEip1193Provider(deps: ShieldProviderDeps): ShieldEip1193Provider {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  const getChainCfg = deps.getRelayChainConfig ?? getRelayChain;
  const doFetchAccount = deps.fetchRelayAccount ?? fetchRelayAccount;
  const doFetchQuote = deps.fetchRelayQuote ?? fetchRelayQuote;
  const doSimulate = deps.simulateBatch ?? simulateRelayBatch;
  const doSubmit = deps.submitRelay ?? submitRelay;
  const doFetchJob = deps.fetchRelayJob ?? fetchRelayJob;
  const relayStore = deps.relayStore ?? dexieShieldRelayStore;
  const pollSchedule =
    deps.pollScheduleMs && deps.pollScheduleMs.length > 0 ? deps.pollScheduleMs : SHIELD_POLL_SCHEDULE_MS;

  interface JobApprovalRollback extends ApprovalRollbackSnapshot {
    burnerEpoch: number;
    burnerAddress: Address;
  }

  let currentChainId = deps.initialChainId ?? SHIELD_DEFAULT_CHAIN_ID;
  let connectedBurner: IShieldBurner | null = null;
  let nextApprovalToken = 0;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const activePollers = new Map<string, Promise<IShieldRelayJob | undefined>>();
  const jobQueueTails = new Map<string, Promise<void>>();
  const settledJobs = new Set<string>();
  const inFlightSubmitJobs = new Set<string>();
  const jobRollbacks = new Map<string, JobApprovalRollback>();
  const jobBurners = new Map<string, IShieldBurner>();
  const latestApprovalTokens = new Map<string, number>();
  const opQueue = createAsyncQueue();
  const stateQueue = createAsyncQueue();
  const burnerQueue = createAsyncQueue();

  async function withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const key = jobId.toLowerCase();
    const prev = jobQueueTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    jobQueueTails.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (jobQueueTails.get(key) === chained) {
        jobQueueTails.delete(key);
      }
    }
  }

  function allocateApprovalToken(): number {
    nextApprovalToken += 1;
    return nextApprovalToken;
  }

  function emit(event: string, ...args: unknown[]): void {
    const set = listeners.get(event);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(...args);
      } catch {
        // Isolate dApp listener errors from provider state updates.
      }
    }
  }

  async function ensureConnected(mode?: ShieldBurnerMode): Promise<IShieldBurner> {
    const burner = await deps.getOrCreateBurner(deps.accountPublicKey, deps.origin, currentChainId, mode);
    const chainChanged = burner.chainId !== currentChainId;
    if (chainChanged) {
      currentChainId = burner.chainId;
    }
    const changed = connectedBurner === null || !sameHex(connectedBurner.address, burner.address);
    connectedBurner = burner;
    if (changed) {
      emit('connect', { chainId: toHex(currentChainId) });
      emit('accountsChanged', [burner.address]);
    } else if (chainChanged) {
      emit('chainChanged', toHex(currentChainId));
    }
    return burner;
  }

  function requireConnectedBurner(): IShieldBurner {
    if (!connectedBurner) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield is not connected for this site');
    }
    return connectedBurner;
  }

  function matchesConnectedBurner(burner: Pick<IShieldBurner, 'address' | 'epoch'>): boolean {
    return (
      connectedBurner !== null &&
      sameHex(connectedBurner.address, burner.address) &&
      connectedBurner.epoch === burner.epoch
    );
  }

  function assertActiveContext(burnerSnapshot: IShieldBurner, opChainId: number): void {
    if (!matchesConnectedBurner(burnerSnapshot)) {
      throw new ShieldProviderRpcError(4100, 'Burner Shield session disconnected or rotated during confirmation');
    }
    if (currentChainId !== opChainId) {
      throw new ShieldProviderRpcError(4902, 'Active chain switched during confirmation');
    }
  }

  function nextPollInterval(step: number): number {
    return pollSchedule[Math.min(step, pollSchedule.length - 1)] ?? 5_000;
  }

  async function readFreshestBurner(expected: Pick<IShieldBurner, 'address' | 'epoch'>): Promise<IShieldBurner | null> {
    if (connectedBurner !== null && !matchesConnectedBurner(expected)) {
      return null;
    }
    try {
      const fresh = await deps.getBurner(deps.accountPublicKey, deps.origin);
      if (
        !fresh ||
        fresh.retiredAt !== undefined ||
        fresh.epoch !== expected.epoch ||
        !sameHex(fresh.address, expected.address)
      ) {
        return null;
      }
      if (matchesConnectedBurner(expected)) {
        connectedBurner = fresh;
      }
      return fresh;
    } catch {
      return null;
    }
  }

  async function commitBurnerUpdate(
    expected: Pick<IShieldBurner, 'epoch' | 'address'>,
    patch: Omit<ShieldBurnerPatch, 'expectedEpoch' | 'expectedAddress'>,
    tokenUpdates?: Iterable<readonly [string, number | undefined]>
  ): Promise<IShieldBurner | undefined> {
    try {
      const updated = await deps.updateBurner(deps.accountPublicKey, deps.origin, {
        ...patch,
        expectedEpoch: expected.epoch,
        expectedAddress: expected.address
      });
      if (
        updated.retiredAt !== undefined ||
        updated.epoch !== expected.epoch ||
        !sameHex(updated.address, expected.address)
      ) {
        return undefined;
      }
      if (tokenUpdates) {
        for (const [entryKey, token] of tokenUpdates) {
          if (token !== undefined) {
            latestApprovalTokens.set(entryKey, token);
          } else {
            latestApprovalTokens.delete(entryKey);
          }
        }
      }
      if (matchesConnectedBurner(expected)) {
        connectedBurner = updated;
      }
      return updated;
    } catch {
      // Ignore stale-epoch or retired-burner rejections during concurrent rotation/retirement.
      return undefined;
    }
  }

  async function rollbackJobApprovals(job: IShieldRelayJob): Promise<void> {
    const key = job.jobId.toLowerCase();
    const rollback = jobRollbacks.get(key);
    jobRollbacks.delete(key);
    if (!rollback || rollback.entries.size === 0) {
      return;
    }

    await burnerQueue(async () => {
      const expected = { epoch: rollback.burnerEpoch, address: rollback.burnerAddress };
      const liveBurner = await readFreshestBurner(expected);
      if (!liveBurner) {
        return;
      }

      const map = new Map<string, ShieldApprovalRecord>();
      for (const rec of liveBurner.activeApprovals) {
        map.set(approvalRecordKey(rec.chainId, rec.standard, rec.tokenAddress, rec.spender), rec);
      }

      let changed = false;
      const nextTokens = new Map<string, number | undefined>();

      for (const [entryKey, entry] of rollback.entries) {
        const stored = map.get(entryKey);
        const currentToken = latestApprovalTokens.get(entryKey);
        const isOwnedByThisJob =
          (currentToken === undefined || currentToken === entry.writtenToken) &&
          approvalRecordsMatch(stored, entry.writtenRecord);

        if (!isOwnedByThisJob) {
          for (const otherRollback of jobRollbacks.values()) {
            if (
              otherRollback.burnerEpoch !== expected.epoch ||
              !sameHex(otherRollback.burnerAddress, expected.address)
            ) {
              continue;
            }
            const otherEntry = otherRollback.entries.get(entryKey);
            if (
              otherEntry &&
              otherEntry.priorToken === entry.writtenToken &&
              approvalRecordsMatch(otherEntry.priorRecord, entry.writtenRecord)
            ) {
              otherEntry.priorRecord = entry.priorRecord;
              otherEntry.priorToken = entry.priorToken;
            }
          }
          continue;
        }

        changed = true;
        if (entry.priorRecord) {
          map.set(entryKey, entry.priorRecord);
        } else {
          map.delete(entryKey);
        }
        nextTokens.set(entryKey, entry.priorToken);
      }

      if (!changed) {
        return;
      }

      const activeApprovals = [...map.values()];
      await commitBurnerUpdate(expected, { dirtyApprovals: activeApprovals.length > 0, activeApprovals }, nextTokens);
    });
  }

  async function resolveSettledBurner(
    job: IShieldRelayJob,
    effectiveHint: IShieldBurner | undefined
  ): Promise<IShieldBurner | undefined> {
    if (deps.getBurner) {
      try {
        const fresh = await deps.getBurner(deps.accountPublicKey, deps.origin);
        if (
          fresh &&
          fresh.retiredAt === undefined &&
          sameHex(fresh.address, job.burnerAddress) &&
          (effectiveHint === undefined || fresh.epoch === effectiveHint.epoch)
        ) {
          return fresh;
        }
      } catch {
        // Fall back to cached burner hint when getter lookup fails.
      }
    }
    if (effectiveHint) {
      return matchesConnectedBurner(effectiveHint) ? connectedBurner! : effectiveHint;
    }
    return connectedBurner !== null && sameHex(connectedBurner.address, job.burnerAddress)
      ? connectedBurner
      : undefined;
  }

  async function handleJobTransition(job: IShieldRelayJob, burnerHint?: IShieldBurner): Promise<void> {
    const key = job.jobId.toLowerCase();
    if (job.status === 'pending') {
      if (!settledJobs.has(key)) {
        deps.onJobUpdated?.(job);
      }
      return;
    }

    if (inFlightSubmitJobs.has(key)) {
      return;
    }

    if (settledJobs.has(key)) {
      return;
    }
    settledJobs.add(key);

    const rememberedBurner = jobBurners.get(key);
    jobBurners.delete(key);
    const effectiveHint = burnerHint ?? rememberedBurner;

    if (job.status === 'reverted' || job.status === 'expired') {
      await rollbackJobApprovals(job);
    } else {
      jobRollbacks.delete(key);
    }

    deps.onJobUpdated?.(job);

    if (job.status === 'succeeded') {
      const settledBurner = await resolveSettledBurner(job, effectiveHint);
      if (settledBurner) {
        await deps.onJobSettled?.(settledBurner, job);
      }
    }
  }

  function resolveBurnerHintForJob(job: IShieldRelayJob, explicitHint?: IShieldBurner): IShieldBurner | undefined {
    const key = job.jobId.toLowerCase();
    return (
      explicitHint ??
      jobBurners.get(key) ??
      (connectedBurner !== null && sameHex(connectedBurner.address, job.burnerAddress) ? connectedBurner : undefined)
    );
  }

  function isOwnedJob(job: IShieldRelayJob | undefined): job is IShieldRelayJob {
    return job !== undefined && job.origin.toLowerCase() === deps.origin.toLowerCase();
  }

  async function getOwnedJob(jobId: Hex): Promise<IShieldRelayJob | undefined> {
    const job = await relayStore.getJob(jobId.toLowerCase() as Hex, deps.origin);
    return isOwnedJob(job) ? job : undefined;
  }

  async function pollAndUpdateJob(
    jobId: Hex,
    burnerHint?: IShieldBurner,
    options?: { allowNotFoundExpiry?: boolean }
  ): Promise<IShieldRelayJob | undefined> {
    const normalizedId = jobId.toLowerCase() as Hex;
    return withJobLock(normalizedId, async () => {
      const current = await getOwnedJob(normalizedId);
      if (!current || current.status !== 'pending') {
        return current;
      }
      const effectiveHint = resolveBurnerHintForJob(current, burnerHint);
      try {
        const remote = await doFetchJob({ id: current.jobId, chainId: current.chainId });
        assertRelayJobMatches(remote, current.jobId);
        const latestAfterPoll = (await getOwnedJob(current.jobId)) ?? current;
        if (latestAfterPoll.status !== 'pending') {
          return latestAfterPoll;
        }
        const hashes = new Set(latestAfterPoll.sentHashes.map(h => h.toLowerCase() as Hex));
        const remoteTxHash = remote.txHash ? (remote.txHash.toLowerCase() as Hex) : undefined;
        const hasNewHash = remoteTxHash !== undefined && !hashes.has(remoteTxHash);
        if (remote.state !== latestAfterPoll.status || hasNewHash) {
          if (remoteTxHash) {
            hashes.add(remoteTxHash);
          }
          const updated: IShieldRelayJob = {
            ...latestAfterPoll,
            sentHashes: [...hashes],
            ...(remote.state === 'pending' ? {} : remoteTxHash ? { finalTxHash: remoteTxHash } : {}),
            status: remote.state,
            updatedAt: now()
          };
          await relayStore.putJob(updated);
          await handleJobTransition(updated, effectiveHint);
          return updated;
        }
        return latestAfterPoll;
      } catch (err) {
        if (
          options?.allowNotFoundExpiry &&
          err instanceof RelayApiError &&
          err.code === 'not_found' &&
          now() / 1000 > current.deadline + RELAY_RESUME_GRACE_SECONDS
        ) {
          const latestOn404 = (await getOwnedJob(current.jobId)) ?? current;
          if (latestOn404.status !== 'pending') {
            return latestOn404;
          }
          const expired: IShieldRelayJob = { ...latestOn404, status: 'expired', updatedAt: now() };
          await relayStore.putJob(expired);
          await handleJobTransition(expired, effectiveHint);
          return expired;
        }
        return await getOwnedJob(current.jobId);
      }
    });
  }

  function startBackgroundPoller(initialJob: IShieldRelayJob, burnerSnapshot: IShieldBurner): void {
    const jobKey = initialJob.jobId.toLowerCase() as Hex;
    if (initialJob.status !== 'pending' || activePollers.has(jobKey)) return;
    const poller = (async () => {
      let current = initialJob;
      let step = 0;
      const maxChecks = 420;
      let postGracePollDone = false;
      while (current.status === 'pending' && step < maxChecks) {
        const pastGrace = now() / 1000 > current.deadline + RELAY_RESUME_GRACE_SECONDS;
        if (pastGrace && postGracePollDone) {
          break;
        }
        await sleep(nextPollInterval(step));
        step += 1;
        const polledPastGrace = now() / 1000 > current.deadline + RELAY_RESUME_GRACE_SECONDS;
        const next = await pollAndUpdateJob(jobKey, burnerSnapshot, { allowNotFoundExpiry: true });
        if (polledPastGrace) {
          postGracePollDone = true;
        }
        if (!next) {
          return undefined;
        }
        current = next;
      }
      return current;
    })().finally(() => {
      activePollers.delete(jobKey);
    });
    activePollers.set(jobKey, poller);
  }

  async function fetchCheckedAccount(
    burner: IShieldBurner,
    chain: RelayChainConfig,
    opChainId: number
  ): Promise<RelayAccount> {
    const account: RelayAccount = await doFetchAccount({
      chainId: opChainId,
      address: burner.address,
      nonceKey: STANDARD_NONCE_KEY
    });
    assertRelayAccountMatches(account, chain, burner.address);
    return account;
  }

  async function prepareAccountAndFee(
    burner: IShieldBurner,
    chain: RelayChainConfig,
    opChainId: number,
    calls: readonly BatchCall[],
    prefetchedAccount?: RelayAccount
  ): Promise<{
    account: RelayAccount;
    reviewedFee?: RelayReviewedFee;
    feeEstimateUsd?: string;
    feeQuoteMicroUsd?: bigint;
  }> {
    const account = prefetchedAccount ?? (await fetchCheckedAccount(burner, chain, opChainId));
    if (account.mode !== 'deduct') {
      return { account, feeEstimateUsd: '$0.00 (Sponsored)', feeQuoteMicroUsd: 0n };
    }
    if (calls.length === 0 || calls.length > MAX_RELAY_QUOTE_CALLS) {
      throw new ShieldProviderRpcError(-32602, `Batch exceeds maximum ${MAX_RELAY_QUOTE_CALLS} calls`);
    }

    const usdcAddr = resolveShieldUsdcAddress(opChainId);
    const feeToken =
      (usdcAddr && account.feeTokens.some(t => sameHex(t, usdcAddr)) ? usdcAddr : undefined) ?? account.feeTokens[0];
    if (!feeToken) throw new ShieldProviderRpcError(4900, 'No Shield fee token configured');
    const nowSec = Math.floor(now() / 1000);
    const quote = await doFetchQuote({
      chainId: opChainId,
      evmAddress: burner.address,
      calls,
      feeToken,
      nonceKey: STANDARD_NONCE_KEY
    });
    const priceMicroUsd =
      usdcAddr && sameHex(feeToken, usdcAddr) ? 1_000_000n : await deps.getFeeTokenPriceMicroUsd?.(opChainId, feeToken);
    if (priceMicroUsd === undefined) {
      throw new ShieldProviderRpcError(4900, 'Fee token price unavailable');
    }
    let feeTokenDecimals: number;
    if (usdcAddr && sameHex(feeToken, usdcAddr)) {
      feeTokenDecimals = 6;
    } else if (sameHex(feeToken, zeroAddress)) {
      feeTokenDecimals = 18;
    } else {
      try {
        const rawDecimals = await deps.readRpc(opChainId, 'eth_call', [
          { to: feeToken, data: encodeFunctionData({ abi: erc20Abi, functionName: 'decimals' }) },
          'latest'
        ]);
        const dec = Number(decodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', data: rawDecimals as Hex }));
        if (!Number.isSafeInteger(dec) || dec < 0 || dec > 36) {
          throw new ShieldProviderRpcError(4900, 'Fee token decimals unavailable');
        }
        feeTokenDecimals = dec;
      } catch (err) {
        if (err instanceof ShieldProviderRpcError) throw err;
        throw new ShieldProviderRpcError(4900, 'Fee token decimals unavailable');
      }
    }
    const tokenValue = { decimals: feeTokenDecimals, priceMicroUsd };
    assertRelayQuoteMatches(quote, chain, feeToken, tokenValue, nowSec, SHIELD_MAX_FEE_MICRO_USD);
    const feeFmt = formatMicroUsdFee(quote.fee, tokenValue.decimals, priceMicroUsd);
    return {
      account,
      feeEstimateUsd: feeFmt.label,
      feeQuoteMicroUsd: feeFmt.microUsd,
      reviewedFee: {
        token: feeToken,
        amount: quote.fee,
        tokenValue,
        quote: {
          gas: quote.gas,
          sequence: quote.sequence,
          validUntil: quote.validUntil,
          ...(quote.l1Fee !== undefined && quote.l1Fee > 0n ? { l1Fee: quote.l1Fee } : {}),
          signature: quote.signature
        }
      }
    };
  }

  async function executeAtomicBatch(
    rawCalls: readonly BatchCall[],
    batchId?: Hex,
    options?: { skipConfirm?: boolean }
  ): Promise<IShieldRelayJob> {
    const burnerSnapshot = requireConnectedBurner();
    const opChainId = currentChainId;
    const chain = getChainCfg(opChainId);
    if (!chain) {
      throw new ShieldProviderRpcError(4902, `Relay is not configured for chain ${opChainId}`);
    }
    if (rawCalls.length === 0 || rawCalls.length > MAX_RELAY_BATCH_CALLS) {
      throw new ShieldProviderRpcError(-32602, `Batch must have 1 to ${MAX_RELAY_BATCH_CALLS} calls`);
    }

    const totalValue = rawCalls.reduce((sum, call) => sum + call.value, 0n);
    let workingCalls = [...rawCalls];
    if (totalValue > 0n) {
      let rawBal: unknown;
      try {
        rawBal = await deps.readRpc(opChainId, 'eth_getBalance', [burnerSnapshot.address, 'latest']);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new ShieldProviderRpcError(4900, `Failed to read burner native balance: ${message}`);
      }
      if (typeof rawBal !== 'string' || !ETH_QUANTITY_HEX.test(rawBal)) {
        throw new ShieldProviderRpcError(4900, 'Invalid native balance response from eth_getBalance');
      }
      const nativeBalance = BigInt(rawBal);
      const jit = await buildJitEthUnwrapCalls({
        chainId: opChainId,
        burnerAddress: burnerSnapshot.address,
        burnerNativeWei: nativeBalance,
        calls: workingCalls,
        quoteJitUsdcToWeth: deps.quoteJitUsdcToWeth
      });
      workingCalls = [...jit.prependedCalls, ...workingCalls];
    }

    const initialAccount = await fetchCheckedAccount(burnerSnapshot, chain, opChainId);
    const maxUserCalls = initialAccount.mode === 'deduct' ? MAX_RELAY_QUOTE_CALLS : MAX_SHIELD_CALLS;
    if (workingCalls.length > maxUserCalls) {
      throw new ShieldProviderRpcError(-32602, `Batch exceeds maximum ${maxUserCalls} calls`);
    }

    const preConfirmNowSec = Math.floor(now() / 1000);
    runWithSignRuleMapping(() =>
      planShieldEvmSignature(
        {
          op: 'batch' as const,
          chainId: opChainId,
          calls: workingCalls.map(relayCallBody),
          batchNonce: batchNonceOf(initialAccount.sequence, STANDARD_NONCE_KEY).toString(),
          salt: initialAccount.salt,
          deadline: preConfirmNowSec + RELAY_DEADLINE_SECONDS
        },
        {
          burnerAddress: burnerSnapshot.address,
          chain,
          nowSeconds: preConfirmNowSec
        }
      )
    );

    let confirmedCalls = workingCalls;
    let preReviewed: Awaited<ReturnType<typeof prepareAccountAndFee>> | undefined;
    let simulation: RelaySimulationResult | undefined;
    let preConfirmApprovals: DetectedCallApproval[] = [];

    if (!options?.skipConfirm) {
      // Simulating before asking user to confirm produces the asset/approval diff shown in ShieldConfirmSheet.
      try {
        simulation = await doSimulate({ chainId: opChainId, evmAddress: burnerSnapshot.address, calls: workingCalls });
      } catch {
        simulation = {
          ok: false,
          gasEstimate: null,
          limitedSimulation: true,
          assetChanges: [],
          approvalChanges: []
        };
      }

      try {
        preReviewed = await prepareAccountAndFee(burnerSnapshot, chain, opChainId, workingCalls, initialAccount);
      } catch (err) {
        // Allow Fund-First confirmation UI only when a deduct quote fails simulation on an unfunded burner.
        if (!(err instanceof RelayApiError && err.code === 'simulation_failed')) {
          throw err;
        }
      }

      const detectedApprovals = extractApprovalIntents(workingCalls);
      preConfirmApprovals = detectedApprovals;
      const decision = await deps.confirmAction({
        kind: 'tx',
        origin: deps.origin,
        chainId: opChainId,
        burner: burnerSnapshot,
        calls: workingCalls,
        simulation,
        detectedApprovals,
        feeEstimateUsd: preReviewed?.feeEstimateUsd,
        feeQuoteMicroUsd: preReviewed?.feeQuoteMicroUsd
      });
      if (!decision.approved) {
        throw new ShieldProviderRpcError(4001, 'User rejected the transaction request');
      }
      assertActiveContext(burnerSnapshot, opChainId);
      confirmedCalls = decision.clampedCalls ? [...decision.clampedCalls] : workingCalls;
      if (confirmedCalls.length === 0 || confirmedCalls.length > maxUserCalls) {
        throw new ShieldProviderRpcError(-32602, `Batch must have 1 to ${maxUserCalls} calls`);
      }
    }

    let finalFee!: Awaited<ReturnType<typeof prepareAccountAndFee>>;
    let priorFee = preReviewed;
    let priorMode = preReviewed?.account.mode;
    let priorMicroUsd = preReviewed?.feeQuoteMicroUsd ?? 0n;
    let callsChangedSincePrepare = confirmedCalls !== workingCalls;
    let prefetchedAccount = options?.skipConfirm ? initialAccount : undefined;

    for (let confirmPass = 0; confirmPass < 2; confirmPass += 1) {
      const checkSec = Math.floor(now() / 1000);
      const quoteValid =
        !priorFee?.reviewedFee || priorFee.reviewedFee.quote.validUntil > checkSec + RELAY_FEE_RENEW_MARGIN_SECONDS;
      if (priorFee && !options?.skipConfirm && !callsChangedSincePrepare && quoteValid) {
        const freshAccount = await fetchCheckedAccount(burnerSnapshot, chain, opChainId);
        const priorToken = priorFee.reviewedFee?.token;
        if (
          freshAccount.sequence === priorFee.account.sequence &&
          freshAccount.needsAuthorization === priorFee.account.needsAuthorization &&
          freshAccount.mode === priorFee.account.mode &&
          (!priorToken || freshAccount.feeTokens.some(t => sameHex(t, priorToken)))
        ) {
          finalFee = { ...priorFee, account: freshAccount };
        } else {
          finalFee = await prepareAccountAndFee(burnerSnapshot, chain, opChainId, confirmedCalls, freshAccount);
        }
      } else {
        finalFee = await prepareAccountAndFee(burnerSnapshot, chain, opChainId, confirmedCalls, prefetchedAccount);
      }

      const postMicroUsd = finalFee.feeQuoteMicroUsd ?? 0n;
      if (confirmPass > 0) {
        const refreshedFlippedToDeduct = priorMode !== 'deduct' && finalFee.account.mode === 'deduct';
        if (refreshedFlippedToDeduct || postMicroUsd > priorMicroUsd) {
          throw new ShieldProviderRpcError(4900, 'Transaction fee increased after re-confirmation');
        }
        break;
      }

      if (options?.skipConfirm) {
        break;
      }

      const missingPreReviewedDeductFee = !priorFee && finalFee.account.mode === 'deduct' && postMicroUsd > 0n;
      const flippedToDeduct = priorFee !== undefined && priorMode !== 'deduct' && finalFee.account.mode === 'deduct';
      if (!missingPreReviewedDeductFee && !flippedToDeduct && postMicroUsd <= priorMicroUsd) {
        break;
      }

      const reDecision = await deps.confirmAction({
        kind: 'tx',
        origin: deps.origin,
        chainId: opChainId,
        burner: burnerSnapshot,
        calls: confirmedCalls,
        simulation,
        detectedApprovals: extractApprovalIntents(confirmedCalls),
        feeEstimateUsd: finalFee.feeEstimateUsd,
        feeQuoteMicroUsd: finalFee.feeQuoteMicroUsd
      });
      if (!reDecision.approved) {
        throw new ShieldProviderRpcError(4001, 'User rejected updated transaction fee');
      }
      assertActiveContext(burnerSnapshot, opChainId);
      const maxCallsAfterReconfirm = finalFee.account.mode === 'deduct' ? MAX_RELAY_QUOTE_CALLS : MAX_SHIELD_CALLS;
      if (reDecision.clampedCalls) {
        confirmedCalls = [...reDecision.clampedCalls];
      }
      if (confirmedCalls.length === 0 || confirmedCalls.length > maxCallsAfterReconfirm) {
        throw new ShieldProviderRpcError(-32602, `Batch must have 1 to ${maxCallsAfterReconfirm} calls`);
      }

      priorFee = finalFee;
      priorMode = finalFee.account.mode;
      priorMicroUsd = postMicroUsd;
      callsChangedSincePrepare = reDecision.clampedCalls !== undefined;
      prefetchedAccount = undefined;
    }

    const excludePreConfirmSimKeys =
      confirmedCalls !== workingCalls
        ? new Set(
            preConfirmApprovals.map(intent =>
              approvalRecordKey(opChainId, intent.standard, intent.token, intent.spender)
            )
          )
        : undefined;
    const simApprovals: DetectedCallApproval[] = (simulation?.approvalChanges ?? [])
      .map((c, idx) => ({
        callIndex: idx,
        standard: c.standard,
        token: c.token.toLowerCase() as Address,
        spender: c.spender.toLowerCase() as Address,
        amount: c.amount,
        isUnlimited: c.unlimited
      }))
      .filter(
        c =>
          !excludePreConfirmSimKeys ||
          !excludePreConfirmSimKeys.has(approvalRecordKey(opChainId, c.standard, c.token, c.spender))
      );
    const finalApprovals: DetectedCallApproval[] = [
      ...simApprovals,
      ...extractApprovalIntents(confirmedCalls).map((intent, idx) => ({
        ...intent,
        callIndex: simApprovals.length + idx
      }))
    ];

    const { account, reviewedFee } = finalFee;
    const finalMaxUserCalls = account.mode === 'deduct' ? MAX_RELAY_QUOTE_CALLS : MAX_SHIELD_CALLS;
    if (confirmedCalls.length === 0 || confirmedCalls.length > finalMaxUserCalls) {
      throw new ShieldProviderRpcError(-32602, `Batch must have 1 to ${finalMaxUserCalls} calls`);
    }

    let batchCalls = [...confirmedCalls];
    if (reviewedFee) {
      batchCalls = [
        ...confirmedCalls,
        buildFeeCall({
          token: reviewedFee.token,
          recipient: deductFeeRecipient(account, chain),
          amount: reviewedFee.amount
        })
      ];
    }

    assertActiveContext(burnerSnapshot, opChainId);

    const deadline = Math.floor(now() / 1000) + RELAY_DEADLINE_SECONDS;
    const batchNonce = batchNonceOf(account.sequence, STANDARD_NONCE_KEY);
    const envelope: BatchEnvelope = {
      chainId: opChainId,
      evmAddress: burnerSnapshot.address,
      executor: chain.executor,
      batchNonce,
      salt: account.salt,
      deadline: BigInt(deadline)
    };

    const signReq = {
      op: 'batch' as const,
      chainId: opChainId,
      calls: batchCalls.map(relayCallBody),
      batchNonce: batchNonce.toString(),
      salt: account.salt,
      deadline
    };

    runWithSignRuleMapping(() =>
      planShieldEvmSignature(signReq, {
        burnerAddress: burnerSnapshot.address,
        chain,
        nowSeconds: Math.floor(now() / 1000)
      })
    );

    let authorization;
    if (account.needsAuthorization) {
      const authReq = {
        op: 'authorization' as const,
        chainId: opChainId,
        nonce: account.authorizationNonce
      };
      const authSig = await runAsyncWithSignRuleMapping(() =>
        deps.signEvmOp(deps.accountPublicKey, deps.origin, opChainId, authReq, {
          expectedEpoch: burnerSnapshot.epoch,
          expectedAddress: burnerSnapshot.address
        })
      );
      if (authSig.op !== 'authorization') {
        throw new ShieldProviderRpcError(-32603, 'Unexpected authorization sign result');
      }
      assertActiveContext(burnerSnapshot, opChainId);
      authorization = authSig.authorization;
    }

    const expectedDigest = batchDigest(chain.calibur, envelope, batchCalls);
    const signedBatch = await runAsyncWithSignRuleMapping(() =>
      deps.signEvmOp(deps.accountPublicKey, deps.origin, opChainId, signReq, {
        expectedEpoch: burnerSnapshot.epoch,
        expectedAddress: burnerSnapshot.address
      })
    );
    assertActiveContext(burnerSnapshot, opChainId);
    if (signedBatch.op !== 'batch' || !sameHex(signedBatch.digest, expectedDigest)) {
      throw new ShieldProviderRpcError(-32603, 'Signed digest mismatch');
    }

    const submission: RelaySubmission = {
      chainId: opChainId,
      evmAddress: burnerSnapshot.address,
      calls: batchCalls,
      batchNonce,
      salt: account.salt,
      deadline: BigInt(deadline),
      signature: signedBatch.signature,
      ...(authorization !== undefined ? { authorization } : {}),
      ...(reviewedFee !== undefined ? { quote: reviewedFee.quote } : {})
    };

    async function reconcileSubmittedJob(
      record: IShieldRelayJob,
      mode: 'persist' | 'preserve' | 'delete_if_pending'
    ): Promise<IShieldRelayJob> {
      const key = record.jobId.toLowerCase();
      return withJobLock(record.jobId, async () => {
        const existing = await getOwnedJob(record.jobId);
        if (mode === 'delete_if_pending' && (!existing || existing.status === 'pending')) {
          await relayStore.deleteJob?.(record.jobId, deps.origin);
          return record;
        }
        const existingTerminal = existing && existing.status !== 'pending' ? existing : undefined;
        const mergedHashes = new Set<Hex>([
          ...(existing?.sentHashes ?? []).map(h => h.toLowerCase() as Hex),
          ...record.sentHashes.map(h => h.toLowerCase() as Hex)
        ]);
        const effectiveRecord: IShieldRelayJob = existingTerminal
          ? {
              ...existingTerminal,
              sentHashes: [...mergedHashes],
              ...(existingTerminal.finalTxHash ? {} : record.finalTxHash ? { finalTxHash: record.finalTxHash } : {})
            }
          : {
              ...record,
              sentHashes: [...mergedHashes]
            };

        if (mode === 'persist') {
          await relayStore.putJob(effectiveRecord);
        }

        const isTerminalFailure = effectiveRecord.status === 'reverted' || effectiveRecord.status === 'expired';
        let liveBurnerForJob: IShieldBurner = matchesConnectedBurner(burnerSnapshot)
          ? connectedBurner!
          : burnerSnapshot;
        let pendingRollback: JobApprovalRollback | undefined;

        await burnerQueue(async () => {
          if (connectedBurner !== null && !matchesConnectedBurner(burnerSnapshot)) {
            return;
          }
          if (!isTerminalFailure && finalApprovals.length > 0) {
            const freshBurner = await readFreshestBurner(burnerSnapshot);
            if (!freshBurner) {
              return;
            }
            const merged = mergeApprovalRecords(
              freshBurner.activeApprovals,
              finalApprovals,
              opChainId,
              now(),
              latestApprovalTokens,
              allocateApprovalToken
            );
            const updated = await commitBurnerUpdate(
              burnerSnapshot,
              {
                dirtyApprovals: merged.dirtyApprovals,
                activeApprovals: merged.activeApprovals,
                lastActiveAt: now()
              },
              Array.from(merged.rollback.entries, ([entryKey, entry]) => [entryKey, entry.writtenToken] as const)
            );
            if (!updated) {
              return;
            }
            liveBurnerForJob = updated;
            if (effectiveRecord.status === 'pending' && merged.rollback.entries.size > 0) {
              pendingRollback = {
                burnerEpoch: burnerSnapshot.epoch,
                burnerAddress: burnerSnapshot.address,
                ...merged.rollback
              };
            }
          } else {
            const updated = await commitBurnerUpdate(burnerSnapshot, { lastActiveAt: now() });
            if (updated) {
              liveBurnerForJob = updated;
            }
          }
        });

        inFlightSubmitJobs.delete(key);
        if (effectiveRecord.status === 'pending') {
          if (pendingRollback) {
            jobRollbacks.set(record.jobId, pendingRollback);
          }
          jobBurners.set(record.jobId, liveBurnerForJob);
          startBackgroundPoller(effectiveRecord, liveBurnerForJob);
        } else {
          await handleJobTransition(effectiveRecord, liveBurnerForJob);
        }
        return effectiveRecord;
      });
    }

    const pendingRecord: IShieldRelayJob = {
      jobId: expectedDigest.toLowerCase() as Hex,
      chainId: opChainId,
      burnerAddress: burnerSnapshot.address,
      origin: deps.origin,
      sentHashes: [],
      ...(batchId !== undefined ? { batchId } : {}),
      deadline,
      status: 'pending',
      updatedAt: now()
    };
    await withJobLock(pendingRecord.jobId, async () => {
      const existing = await getOwnedJob(pendingRecord.jobId);
      if (existing || activePollers.has(pendingRecord.jobId)) {
        throw new ShieldProviderRpcError(
          4900,
          'Relay submission already tracked for this batch digest; retry after sequence or deadline advances'
        );
      }
      await relayStore.putJob(pendingRecord);
      inFlightSubmitJobs.add(pendingRecord.jobId);
    });
    try {
      let relayJob: RelayJob;
      try {
        relayJob = await doSubmit(submission);
        assertRelayJobMatches(relayJob, expectedDigest);
      } catch (err) {
        if (err instanceof RelayRefusedError || err instanceof RelayApiError) {
          await reconcileSubmittedJob(pendingRecord, 'delete_if_pending');
          throw new ShieldProviderRpcError(4900, err.message);
        }
        if (err instanceof RelayUnavailableError) {
          let reconciledJob: RelayJob | undefined;
          try {
            const fetched = await doFetchJob({ id: pendingRecord.jobId, chainId: opChainId });
            assertRelayJobMatches(fetched, expectedDigest);
            reconciledJob = fetched;
          } catch {
            // Reconciliation failed or remained ambiguous; preserve pending tracking, approvals, and poller.
          }
          if (!reconciledJob) {
            await reconcileSubmittedJob(pendingRecord, 'preserve');
            throw new ShieldProviderRpcError(4900, err.message);
          }
          relayJob = reconciledJob;
        } else {
          await reconcileSubmittedJob(pendingRecord, 'delete_if_pending');
          throw err;
        }
      }

      const initialTxHash = relayJob.txHash ? (relayJob.txHash.toLowerCase() as Hex) : undefined;
      const record: IShieldRelayJob = {
        ...pendingRecord,
        jobId: relayJob.id.toLowerCase() as Hex,
        sentHashes: initialTxHash ? [initialTxHash] : [],
        ...(relayJob.state !== 'pending' && initialTxHash ? { finalTxHash: initialTxHash } : {}),
        status: relayJob.state,
        updatedAt: now()
      };
      return await reconcileSubmittedJob(record, 'persist');
    } finally {
      inFlightSubmitJobs.delete(pendingRecord.jobId);
    }
  }

  function request<T = unknown>(args: { method: string; params?: unknown }): Promise<T> {
    try {
      const { method, params } = args;
      switch (method) {
        case 'eth_requestAccounts': {
          return stateQueue(async () => {
            const burner = await ensureConnected('sticky');
            return [burner.address] as T;
          });
        }
        case 'eth_accounts': {
          return Promise.resolve((connectedBurner ? [connectedBurner.address] : []) as T);
        }
        case 'eth_chainId':
          return Promise.resolve(toHex(currentChainId) as T);
        case 'net_version':
          return Promise.resolve(String(currentChainId) as T);
        case 'wallet_getPermissions':
          return Promise.resolve((connectedBurner ? [{ parentCapability: 'eth_accounts' }] : []) as T);
        case 'wallet_requestPermissions': {
          return stateQueue(async () => {
            const burner = await ensureConnected('sticky');
            return [
              {
                parentCapability: 'eth_accounts',
                caveats: [{ type: 'restrictReturnedAccounts', value: [burner.address] }]
              }
            ] as T;
          });
        }
        case 'wallet_revokePermissions': {
          return stateQueue(async () => {
            if (connectedBurner) {
              connectedBurner = null;
              emit('accountsChanged', []);
            }
            return null as T;
          });
        }
        case 'wallet_switchEthereumChain':
        case 'wallet_addEthereumChain': {
          return stateQueue(async () => {
            const first = Array.isArray(params) ? params[0] : undefined;
            if (!isRecord(first) || typeof first.chainId !== 'string') {
              throw new ShieldProviderRpcError(-32602, 'Invalid chainId parameter');
            }
            const nextChainId = Number(parseQuantity(first.chainId, 'chainId'));
            if (!shieldChainById(nextChainId)) {
              throw new ShieldProviderRpcError(4902, `Unsupported Shield chain ${nextChainId}`);
            }
            if (nextChainId !== currentChainId) {
              if (connectedBurner) {
                const switchingBurner = connectedBurner;
                const updated = await burnerQueue(() =>
                  deps.updateBurner(deps.accountPublicKey, deps.origin, {
                    chainId: nextChainId,
                    expectedEpoch: switchingBurner.epoch,
                    expectedAddress: switchingBurner.address
                  })
                );
                if (!matchesConnectedBurner(switchingBurner) || connectedBurner?.chainId !== switchingBurner.chainId) {
                  return null as T;
                }
                connectedBurner = updated;
              }
              currentChainId = nextChainId;
              emit('chainChanged', toHex(nextChainId));
            }
            return null as T;
          });
        }
        case 'wallet_getCapabilities': {
          const atomicCap = { atomic: { status: 'supported' }, paymasterService: { supported: true } };
          const caps: Record<string, typeof atomicCap> = {};
          for (const idText of Object.keys(SHIELD_CHAIN_METADATA)) {
            const chainId = Number(idText);
            if (getChainCfg(chainId)) {
              caps[toHex(chainId)] = atomicCap;
            }
          }
          return Promise.resolve(caps as T);
        }
        case 'eth_sendTransaction': {
          return opQueue(() => {
            const first = Array.isArray(params) ? params[0] : undefined;
            const call = normalizeTxParamsToBatchCall(first);
            assertOptionalFromMatches(first, () => requireConnectedBurner().address);
            return executeAtomicBatch([call]).then(job => (job.finalTxHash ?? job.sentHashes[0] ?? job.jobId) as T);
          });
        }
        case 'wallet_sendCalls': {
          return opQueue(async () => {
            const first = Array.isArray(params) ? params[0] : undefined;
            if (!isRecord(first) || !Array.isArray(first.calls) || first.calls.length === 0) {
              throw new ShieldProviderRpcError(-32602, 'wallet_sendCalls requires a non-empty calls array');
            }
            if (typeof first.chainId === 'string') {
              const requestedChain = Number(parseQuantity(first.chainId, 'chainId'));
              if (requestedChain !== currentChainId) {
                throw new ShieldProviderRpcError(4902, `Chain mismatch: active chain is ${toHex(currentChainId)}`);
              }
            }
            const calls = first.calls.map(normalizeTxParamsToBatchCall);
            assertOptionalFromMatches(first, () => requireConnectedBurner().address);
            for (const rawCall of first.calls) {
              assertOptionalFromMatches(rawCall, () => requireConnectedBurner().address);
            }
            let batchId: Hex;
            if (typeof first.id === 'string' && EVEN_HEX.test(first.id)) {
              batchId = first.id.toLowerCase() as Hex;
              const existing =
                (await relayStore.getJobByBatchId(batchId, deps.origin)) ??
                (await relayStore.getJob(batchId, deps.origin));
              if (isOwnedJob(existing)) {
                throw new ShieldProviderRpcError(-32602, 'Duplicate EIP-5792 batch id');
              }
            } else {
              batchId = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('')}` as Hex;
            }
            const job = await executeAtomicBatch(calls, batchId);
            return { id: job.batchId ?? batchId } as T;
          });
        }
        case 'wallet_getCallsStatus': {
          return (async () => {
            const first = Array.isArray(params) ? params[0] : undefined;
            const idRaw = typeof first === 'string' ? first : undefined;
            if (!idRaw || !EVEN_HEX.test(idRaw)) {
              throw new ShieldProviderRpcError(-32602, 'wallet_getCallsStatus requires a hex batch id');
            }
            const id = idRaw.toLowerCase() as Hex;
            let stored =
              (await relayStore.getJobByBatchId(id, deps.origin)) ?? (await relayStore.getJob(id, deps.origin));
            if (!isOwnedJob(stored)) {
              throw new ShieldProviderRpcError(-32602, 'Unknown EIP-5792 batch id');
            }
            if (stored.status === 'pending') {
              const burnerHint = resolveBurnerHintForJob(stored);
              stored = (await pollAndUpdateJob(stored.jobId, burnerHint, { allowNotFoundExpiry: true })) ?? stored;
            }
            const txHash = stored.finalTxHash ?? stored.sentHashes.at(-1);
            return {
              version: '2.0.0',
              id,
              chainId: toHex(stored.chainId),
              atomic: true,
              status: eip5792StatusCode(stored.status),
              ...(txHash && stored.status !== 'pending'
                ? {
                    receipts: [
                      {
                        status: stored.status === 'succeeded' ? '0x1' : '0x0',
                        transactionHash: txHash
                      }
                    ]
                  }
                : {})
            } as T;
          })();
        }
        case 'wallet_showCallsStatus':
          return Promise.resolve(null as T);
        case 'personal_sign': {
          return opQueue(async () => {
            const burnerSnapshot = requireConnectedBurner();
            const opChainId = currentChainId;
            if (!Array.isArray(params) || typeof params[0] !== 'string') {
              throw new ShieldProviderRpcError(-32602, 'personal_sign requires message hex or string');
            }
            const rawMsg = params[0];
            if (params[1] !== undefined) {
              const msgParam = lowerAddress(params[1]);
              if (msgParam === null || !sameHex(msgParam, burnerSnapshot.address)) {
                throw new ShieldProviderRpcError(4100, 'Requested signer does not match active Shield burner');
              }
            }
            runWithSignRuleMapping(() => validateShieldPersonalMessage(rawMsg, deps.origin));
            const decision = await deps.confirmAction({
              kind: 'personal_sign',
              origin: deps.origin,
              chainId: opChainId,
              burner: burnerSnapshot,
              message: rawMsg
            });
            if (!decision.approved) throw new ShieldProviderRpcError(4001, 'User rejected signature request');
            assertActiveContext(burnerSnapshot, opChainId);
            const res = await runAsyncWithSignRuleMapping(() =>
              deps.signPersonalMessage(deps.accountPublicKey, deps.origin, rawMsg, {
                expectedEpoch: burnerSnapshot.epoch,
                expectedAddress: burnerSnapshot.address
              })
            );
            return res.signature as T;
          });
        }
        case 'eth_signTypedData_v4':
        case 'eth_signTypedData': {
          return opQueue(async () => {
            const burnerSnapshot = requireConnectedBurner();
            const opChainId = currentChainId;
            if (!Array.isArray(params) || params.length < 2) {
              throw new ShieldProviderRpcError(-32602, 'eth_signTypedData_v4 requires [address, typedData]');
            }
            const reqAddr = lowerAddress(params[0]);
            if (reqAddr === null || !sameHex(reqAddr, burnerSnapshot.address)) {
              throw new ShieldProviderRpcError(4100, 'Requested signer does not match active Shield burner');
            }
            let parsedTypedData: unknown;
            if (typeof params[1] === 'string') {
              try {
                parsedTypedData = JSON.parse(params[1]);
              } catch {
                throw new ShieldProviderRpcError(-32602, 'Invalid typed data JSON');
              }
            } else {
              parsedTypedData = params[1];
            }
            runWithSignRuleMapping(() => validateShieldTypedData(parsedTypedData, burnerSnapshot.address, opChainId));
            const detectedApprovals = extractPermit2TypedDataApprovals(parsedTypedData);
            const decision = await deps.confirmAction({
              kind: 'typed_data',
              origin: deps.origin,
              chainId: opChainId,
              burner: burnerSnapshot,
              typedData: parsedTypedData,
              ...(detectedApprovals.length > 0 ? { detectedApprovals } : {})
            });
            if (!decision.approved) throw new ShieldProviderRpcError(4001, 'User rejected typed data signature');
            assertActiveContext(burnerSnapshot, opChainId);
            const res = await runAsyncWithSignRuleMapping(() =>
              deps.signTypedData(deps.accountPublicKey, deps.origin, opChainId, parsedTypedData, {
                expectedEpoch: burnerSnapshot.epoch,
                expectedAddress: burnerSnapshot.address
              })
            );
            if (detectedApprovals.length > 0) {
              await burnerQueue(async () => {
                if (connectedBurner !== null && !matchesConnectedBurner(burnerSnapshot)) {
                  return;
                }
                const liveBurner = await readFreshestBurner(burnerSnapshot);
                if (!liveBurner) {
                  return;
                }
                const merged = mergeApprovalRecords(
                  liveBurner.activeApprovals,
                  detectedApprovals,
                  opChainId,
                  now(),
                  latestApprovalTokens,
                  allocateApprovalToken,
                  { allowZeroRevoke: false }
                );
                if (merged.rollback.entries.size === 0) {
                  return;
                }
                await commitBurnerUpdate(
                  burnerSnapshot,
                  {
                    dirtyApprovals: merged.dirtyApprovals,
                    activeApprovals: merged.activeApprovals,
                    lastActiveAt: now()
                  },
                  Array.from(merged.rollback.entries, ([entryKey, entry]) => [entryKey, entry.writtenToken] as const)
                );
              });
            }
            return res.signature as T;
          });
        }
        default: {
          if (SHIELD_READ_ONLY_RPC_METHODS.has(method)) {
            return deps.readRpc(currentChainId, method, params ?? []) as Promise<T>;
          }
          throw new ShieldProviderRpcError(4200, `Unsupported EIP-1193 method: ${method}`);
        }
      }
    } catch (err) {
      return Promise.reject(err);
    }
  }

  async function waitForJob(jobId: Hex): Promise<IShieldRelayJob | undefined> {
    const normalized = jobId.toLowerCase() as Hex;
    const active = activePollers.get(normalized);
    if (active) {
      const result = await active;
      return isOwnedJob(result) ? result : undefined;
    }
    return getOwnedJob(normalized);
  }

  return {
    isBreadShield: true,
    origin: deps.origin,
    getChainId: () => currentChainId,
    getConnectedBurner: () => connectedBurner,
    hydrateConnectedBurner(burner) {
      connectedBurner = burner;
      currentChainId = burner.chainId;
    },
    revoke() {
      const hadBurner = connectedBurner !== null;
      connectedBurner = null;
      if (hadBurner) {
        emit('accountsChanged', []);
      }
    },
    async submitInternalBatch(calls) {
      return opQueue(async () => {
        const job = await executeAtomicBatch(calls, undefined, { skipConfirm: true });
        return {
          jobId: job.jobId,
          txHash: (job.finalTxHash ?? job.sentHashes[0] ?? job.jobId) as Hex
        };
      });
    },
    request,
    on(event, listener) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener);
    },
    waitForJob,
    waitForJobForTests: waitForJob
  };
}
