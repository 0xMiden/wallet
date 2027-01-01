/**
 * The relay EIP-1193 provider: a thin adapter over the relay submitter (`submit.ts`). A bridge flow that sends its own
 * transactions (the Epoch SDK, the Agglayer helpers) gets this provider in the place of the WalletConnect provider.
 * `eth_sendTransaction` becomes a batch of one call that the submitter relays; the read methods go to the chain RPC.
 * The provider knows no bridge, and it adds no rule of its own to a relay: the submitter applies every rule.
 *
 * The provider also answers EIP-5792 (`wallet_getCapabilities`, `wallet_sendCalls`, `wallet_getCallsStatus`), so a
 * flow that sends several calls for one user action (the Epoch SDK: `approve`, then the deposit) sends them as ONE
 * relay batch: one transaction, and one fee in `deduct` mode. A relay batch is atomic: every call runs, or none.
 *
 * One rule protects that path. After a `wallet_sendCalls` that failed, a flow can send the same calls again one by
 * one (the Epoch SDK does). The end of the failed batch is not always known, so a second send could run a call two
 * times. The provider thus keeps the calls of each batch that it took, and refuses an `eth_sendTransaction` of one of
 * them. If the batch failed, the refusal gives the original error to the caller. A `wallet_sendCalls` with one of
 * those calls is refused the same way while the end of that batch is not known (its job can still execute); a batch
 * that failed with no job, or that succeeded, can be sent again.
 */
import { createWalletClient, custom, type Address, type Chain, type Hash, type Hex, type WalletClient } from 'viem';

import { isRecord } from 'lib/update/guards';

import type { BatchCall } from './batch';
import {
  RELAY_PROVIDER_INVALID_PARAMS,
  RELAY_PROVIDER_UNAUTHORIZED,
  RELAY_PROVIDER_UNSUPPORTED_METHOD,
  RelayProviderRpcError,
  RelayStillPendingError,
  RelayUnknownOutcomeError
} from './errors';
import type { RelayReviewedFee } from './guards';
import { sameHex } from './parse';
import { RELAY_READ_METHODS, relayRpcRead } from './rpc';
import {
  createRelaySubmitter,
  type RelaySubmitOptions,
  type RelaySubmitter,
  type RelaySubmitterOptions
} from './submit';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const QUANTITY = /^0x[0-9a-fA-F]+$/;
const UINT256_LIMIT = 1n << 256n;
/** Transaction fields that a batch call cannot carry. */
const UNRELAYABLE_FIELDS = ['authorizationList', 'blobs', 'blobVersionedHashes', 'maxFeePerBlobGas'];
/** The most calls, and the most batch ids, of earlier `wallet_sendCalls` requests that one provider keeps. */
const MAX_REMEMBERED_BATCH_ENTRIES = 64;
/** The EIP-5792 version of the answers. */
const CALLS_VERSION = '2.0.0';
/** The EIP-5792 status codes of a batch: not in a block yet, in a block and succeeded, in a block and reverted. */
const CALLS_PENDING = 100;
const CALLS_CONFIRMED = 200;
const CALLS_REVERTED = 500;

/** The arguments of an EIP-1193 request. */
export interface RelayRequestArguments {
  method: string;
  params?: unknown;
}

/**
 * The EIP-1193 `request` function. The result type is the caller's: viem types the result of each method from its
 * own RPC schema, and an EIP-1193 provider cannot prove it at run time.
 */
export type RelayRequestFn = <T = unknown>(args: RelayRequestArguments) => Promise<T>;

/**
 * Gives the reviewed fee of ONE send (`deduct` mode): it is given the calls of that send, without the fee call. The
 * caller implements it with a quote (`quoteRelayFee`) and its own review limit, and throws to stop the send; nothing
 * is signed then. A flow that sends several transactions for one user action (`approve`, then `deposit`) makes one
 * relay for each, and each relay pays its own quoted fee.
 *
 * `replaces` is set when the submitter renews the fee of the same send before a retry (`RelaySubmitOptions.renewFee`):
 * it is the fee of a batch that the relay refused, so that fee is not paid and the new fee takes its place.
 */
export type RelaySendFee = (calls: BatchCall[], replaces?: RelayReviewedFee) => Promise<RelayReviewedFee>;

/** Checks the calls of a send before a fee quote or signature is requested. */
export type RelaySendCheck = (calls: BatchCall[]) => void | Promise<void>;

/**
 * The options that go to each send of the provider. With `recovery`, each send is a recovery of that lock: one call and
 * no fee, so do not give `fee` or `feeFor` with it.
 */
export interface RelaySendHooks extends RelaySubmitOptions {
  /** A flow-specific check of the calls that are about to be signed. */
  checkCalls?: RelaySendCheck;
  /**
   * `deduct` mode only: the reviewed fee of each send, in the place of one `fee` for every send. Do not give both.
   * Without it, each send uses `fee`.
   */
  feeFor?: RelaySendFee;
  /**
   * Runs when a send ended with an error, with the error that the caller of the send gets, before the caller gets it.
   * A library between the provider and the flow can drop the typed error (it keeps the text alone); this hook keeps it.
   * It does not run for a request that is refused before its send starts (bad parameters, a call of an earlier batch).
   */
  onSendError?: (error: unknown) => void;
}

export interface RelayProviderOptions extends RelaySubmitterOptions, RelaySendHooks {
  /** The chain's RPC endpoint. The read methods go there. */
  rpcUrl: string;
  /** Tests replace the RPC read. */
  readRpc?: (method: string, params: unknown) => Promise<unknown>;
}

export interface RelayProvider {
  readonly chainId: number;
  readonly address: Address;
  /** EIP-1193: accounts, chain id, `eth_sendTransaction` (one call per batch) and the read methods. */
  request: RelayRequestFn;
  /**
   * Relays the calls as one batch and gives the final transaction hash. A flow can put `approve` and the bridge call
   * in one batch, which pays one fee in `deduct` mode.
   */
  sendCalls(calls: BatchCall[]): Promise<Hash>;
  /** The submitter under the provider. Use its `resume` to follow a job that `onJob` recorded. */
  submitter: RelaySubmitter;
}

function invalidParams(message: string): RelayProviderRpcError {
  return new RelayProviderRpcError(RELAY_PROVIDER_INVALID_PARAMS, `relay provider: ${message}`);
}

function unsupported(method: string): RelayProviderRpcError {
  return new RelayProviderRpcError(RELAY_PROVIDER_UNSUPPORTED_METHOD, `relay provider: ${method} is not supported`);
}

function quantity(value: unknown, what: string): bigint {
  if (typeof value !== 'string' || !QUANTITY.test(value)) throw invalidParams(`${what} is not a hex quantity`);
  const parsed = BigInt(value);
  if (parsed >= UINT256_LIMIT) throw invalidParams(`${what} is too large`);
  return parsed;
}

/** A chain id as a hex quantity or a safe integer. */
function chainIdOf(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  return Number(quantity(value, 'the chain id'));
}

function calldata(value: unknown): Hex {
  if (typeof value !== 'string' || !EVEN_HEX.test(value)) throw invalidParams('the data is not hex bytes');
  return `0x${value.slice(2).toLowerCase()}`;
}

/**
 * A relay EIP-1193 provider for one relay address on one chain. The optional `beforeSign`, `onJob` and `recovery` go
 * to each `submit`, so a flow that uses the provider also gets the review check and the durable job reference. A
 * provider `fee` pays only the send that uses its quoted sequence; use `feeFor` when a flow sends more than once. With
 * `feeFor`, each send asks it for its own reviewed fee first. Throws a `TypeError` when more than one of `fee`,
 * `feeFor` and `recovery` is given. See the module comment.
 */
export function createRelayProvider(options: RelayProviderOptions): RelayProvider {
  const { rpcUrl, feeFor, checkCalls, recovery, onSendError } = options;
  if (feeFor !== undefined && options.fee !== undefined) {
    throw new TypeError('relay provider: give a fee or a fee function, not both');
  }
  if (recovery !== undefined && (feeFor !== undefined || options.fee !== undefined)) {
    throw new TypeError('relay provider: a recovery pays no fee');
  }
  const submitter = createRelaySubmitter(options);
  const { chainId, address } = submitter;
  const submitOptions: RelaySubmitOptions = {
    beforeSign: options.beforeSign,
    onJob: options.onJob,
    fee: options.fee,
    recovery
  };
  const readRpc = options.readRpc ?? ((method, params) => relayRpcRead(rpcUrl, method, params));
  let sendQueue: Promise<void> = Promise.resolve();

  const ownChain = `0x${chainId.toString(16)}`;
  /** The calls that `wallet_sendCalls` took and the attempts they belong to, newest first. */
  const batchedCalls: { key: string; attempt: { error?: Error } }[] = [];
  /** The ids of the batches that succeeded, in lower case. The id of a batch is its mined hash. */
  const batchIds: string[] = [];

  function remember<T>(list: T[], entries: T[]): void {
    list.unshift(...entries);
    list.splice(MAX_REMEMBERED_BATCH_ENTRIES);
  }

  const callText = (call: BatchCall): string => `${call.to.toLowerCase()}:${call.value}:${call.data}`;

  const notRelayAddress = (): RelayProviderRpcError =>
    new RelayProviderRpcError(RELAY_PROVIDER_UNAUTHORIZED, 'relay provider: the sender is not the relay address');

  /** The batch call of a transaction object or of a call of `wallet_sendCalls`. Gas fields are ignored. */
  function callOf(tx: Record<string, unknown>): BatchCall {
    if (UNRELAYABLE_FIELDS.some(field => tx[field] !== undefined)) {
      throw invalidParams('the transaction carries fields that a batch call cannot carry');
    }
    if (typeof tx.to !== 'string' || !ADDRESS.test(tx.to)) throw invalidParams('the transaction needs a target');
    const data = tx.data ?? tx.input ?? '0x';
    if (tx.data !== undefined && tx.input !== undefined && !sameHex(String(tx.data), String(tx.input))) {
      throw invalidParams('data and input differ');
    }
    return {
      to: `0x${tx.to.slice(2)}`,
      value: tx.value === undefined ? 0n : quantity(tx.value, 'the value'),
      data: calldata(data)
    };
  }

  /** The call of an `eth_sendTransaction`. Gas fields are ignored: the relayer sets the gas. */
  function transactionCall(params: unknown): BatchCall {
    const tx = Array.isArray(params) ? params[0] : undefined;
    if (!isRecord(tx)) throw invalidParams('eth_sendTransaction takes one transaction object');
    const from = tx.from;
    if (typeof from !== 'string' || !sameHex(from, address)) throw notRelayAddress();
    if (tx.chainId !== undefined && chainIdOf(tx.chainId) !== chainId) throw invalidParams('the chain id is not ours');
    return callOf(tx);
  }

  /** True when the request asks for a capability that it does not mark as optional: the provider has none. */
  function needsCapability(capabilities: unknown): boolean {
    if (!isRecord(capabilities)) return false;
    return Object.values(capabilities).some(capability => !isRecord(capability) || capability.optional !== true);
  }

  /** The calls of a `wallet_sendCalls` request, for the relay address on this chain. */
  function batchCallsOf(params: unknown): BatchCall[] {
    const request = Array.isArray(params) ? params[0] : undefined;
    if (!isRecord(request)) throw invalidParams('wallet_sendCalls takes one request object');
    const { from, calls } = request;
    if (from !== undefined && (typeof from !== 'string' || !sameHex(from, address))) throw notRelayAddress();
    if (request.chainId !== undefined && chainIdOf(request.chainId) !== chainId) {
      throw invalidParams('the chain id is not ours');
    }
    if (needsCapability(request.capabilities)) throw unsupported('wallet_sendCalls with a capability');
    if (!Array.isArray(calls) || calls.length === 0) throw invalidParams('wallet_sendCalls needs at least one call');
    return calls.map(call => {
      if (!isRecord(call)) throw invalidParams('a call of the batch is not an object');
      return callOf(call);
    });
  }

  /**
   * Refuses the single send of a call that an earlier `wallet_sendCalls` took. The end of that batch is not always
   * known (a lost answer, a job that is still pending), so the same call sent again alone could run two times.
   */
  function assertNotBatched(call: BatchCall): void {
    const key = callText(call);
    const stored = batchedCalls.find(entry => entry.key === key);
    if (stored === undefined) return;
    if (stored.attempt.error !== undefined) throw stored.attempt.error;
    throw new RelayProviderRpcError(
      RELAY_PROVIDER_UNAUTHORIZED,
      'relay provider: the call was sent in a batch, and it is not sent again alone'
    );
  }

  /**
   * Refuses a batch with a call that an earlier `wallet_sendCalls` took, when the end of that batch is not known: its
   * job can still execute, so the same calls relayed again could run two times. The caller gets the error of that
   * batch. A batch that failed with no job, or that succeeded, can be sent again (a user who tries again).
   */
  function assertNoOpenBatch(calls: BatchCall[]): void {
    const keys = new Set(calls.map(callText));
    for (const { key, attempt } of batchedCalls) {
      const { error } = attempt;
      if (!keys.has(key)) continue;
      if (error instanceof RelayUnknownOutcomeError || error instanceof RelayStillPendingError) throw error;
    }
  }

  /**
   * The submit options of one send: with `feeFor`, the reviewed fee of these calls, and the renewal of that fee for a
   * retry of the submitter. A renewal replaces the last fee of this send.
   */
  async function sendOptions(calls: BatchCall[]): Promise<RelaySubmitOptions> {
    if (feeFor === undefined) return submitOptions;
    let fee = await feeFor([...calls]);
    const renewFee = async (): Promise<RelayReviewedFee> => {
      fee = await feeFor([...calls], fee);
      return fee;
    };
    return { ...submitOptions, fee, renewFee };
  }

  /**
   * Relays the calls through the submitter and gives the final hash. The submitter (and the quote client of a
   * `feeFor`) throws a `TypeError` only for a call that it cannot take, before any signature: that is an EIP-1193
   * parameter error. Every relay error goes to the caller as it is (viem keeps it as the `cause` of its own error).
   */
  async function sendCalls(calls: BatchCall[]): Promise<Hash> {
    return queuedSend(calls, undefined);
  }

  /**
   * One send in the queue of the provider. A send of `wallet_sendCalls` gives its `attempt`: the open-batch check
   * (`assertNoOpenBatch`) then runs when the send starts, after every earlier send of the queue ended, and the error
   * of the send is on the attempt before the next send starts. So a batch that was queued behind a batch with the
   * same calls sees how that one ended.
   */
  async function queuedSend(calls: BatchCall[], attempt: { error?: Error } | undefined): Promise<Hash> {
    const send = async (): Promise<Hash> => {
      try {
        if (attempt !== undefined) assertNoOpenBatch(calls);
        await checkCalls?.([...calls]);
        return (await submitter.submit(calls, await sendOptions(calls))).hash;
      } catch (error) {
        const thrown = error instanceof TypeError ? invalidParams(error.message) : error;
        if (attempt !== undefined && thrown instanceof Error) attempt.error = thrown;
        onSendError?.(thrown);
        throw thrown;
      }
    };
    const result = sendQueue.then(send, send);
    sendQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  function switchChain(params: unknown): null {
    const target = Array.isArray(params) ? params[0] : undefined;
    if (!isRecord(target)) throw invalidParams('wallet_switchEthereumChain takes a chain');
    if (chainIdOf(target.chainId) !== chainId) throw unsupported('wallet_switchEthereumChain to another chain');
    return null;
  }

  /**
   * EIP-5792 `wallet_getCapabilities`: atomic batches on the provider's own chain. A request for another account is
   * refused, and a request for other chains only gets an empty answer.
   */
  function capabilities(params: unknown): Record<string, unknown> {
    const [account, chains]: unknown[] = Array.isArray(params) ? params : [];
    if (account !== undefined && (typeof account !== 'string' || !sameHex(account, address))) throw notRelayAddress();
    if (Array.isArray(chains) && !chains.some(chain => typeof chain === 'string' && sameHex(chain, ownChain))) {
      return {};
    }
    return { [ownChain]: { atomic: { status: 'supported' } } };
  }

  /**
   * EIP-5792 `wallet_sendCalls`: relays the calls as ONE batch, and resolves when the batch is mined, as
   * `eth_sendTransaction` does. The id of the batch is its mined transaction hash. The calls are remembered before
   * the relay starts, so they are not sent again alone after any end of the batch (`assertNotBatched`), nor in a
   * batch while the end of this one is not known (`assertNoOpenBatch`, which runs in the send queue: a batch that
   * was asked while this one was in flight is checked after this one ended).
   */
  async function sendBatch(params: unknown): Promise<{ id: Hash }> {
    const calls = batchCallsOf(params);
    const attempt: { error?: Error } = {};
    remember(
      batchedCalls,
      calls.map(call => ({ key: callText(call), attempt }))
    );
    const hash = await queuedSend(calls, attempt);
    remember(batchIds, [hash.toLowerCase()]);
    return { id: hash };
  }

  /** EIP-5792 `wallet_getCallsStatus` of a batch that this provider sent: its one receipt, from the chain RPC. */
  async function callsStatus(params: unknown): Promise<Record<string, unknown>> {
    const id: unknown = Array.isArray(params) ? params[0] : undefined;
    if (typeof id !== 'string' || !batchIds.includes(id.toLowerCase())) {
      throw invalidParams('the batch id is not a batch of this provider');
    }
    const receipt = await readRpc('eth_getTransactionReceipt', [id]);
    const answer = { version: CALLS_VERSION, id, chainId: ownChain, atomic: true };
    // The relay saw the batch mined. An RPC endpoint that does not have the receipt yet answers null.
    if (!isRecord(receipt)) return { ...answer, status: CALLS_PENDING, receipts: [] };
    return { ...answer, status: receipt.status === '0x1' ? CALLS_CONFIRMED : CALLS_REVERTED, receipts: [receipt] };
  }

  /** `eth_sendTransaction`: one call, which no earlier batch of this provider took. */
  function sendTransaction(params: unknown): Promise<Hash> {
    const call = transactionCall(params);
    assertNotBatched(call);
    return sendCalls([call]);
  }

  async function handle({ method, params }: RelayRequestArguments): Promise<unknown> {
    switch (method) {
      case 'eth_accounts':
      case 'eth_requestAccounts':
        return [address];
      case 'eth_chainId':
        return ownChain;
      case 'wallet_switchEthereumChain':
        return switchChain(params);
      case 'eth_sendTransaction':
        return sendTransaction(params);
      case 'wallet_getCapabilities':
        return capabilities(params);
      case 'wallet_sendCalls':
        return sendBatch(params);
      case 'wallet_getCallsStatus':
        return callsStatus(params);
      default:
        if (RELAY_READ_METHODS.has(method)) return readRpc(method, params ?? []);
        throw unsupported(method);
    }
  }

  // The overload gives the EIP-1193 result type of the caller; the implementation returns the JSON-RPC result.
  function request<T = unknown>(args: RelayRequestArguments): Promise<T>;
  function request(args: RelayRequestArguments): Promise<unknown> {
    return handle(args);
  }

  return { chainId, address, request, sendCalls, submitter };
}

/**
 * A viem `WalletClient` over the relay provider, for a flow that takes a wallet client (the Epoch SDK). Its account is
 * the relay address, a JSON-RPC account, so `sendTransaction` and `writeContract` reach `eth_sendTransaction`.
 */
export function createRelayWalletClient(provider: RelayProvider, chain: Chain): WalletClient {
  if (chain.id !== provider.chainId) throw new TypeError('relay provider: the chain is not the chain of the provider');
  return createWalletClient({ account: provider.address, chain, transport: custom(provider) });
}
