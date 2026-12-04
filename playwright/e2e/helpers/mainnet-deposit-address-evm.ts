/**
 * The network reads and the one write of the mainnet deposit-address job: relay reads, chain reads, and the funding
 * transfer from the job's EVM key to the relay address. The transfer is signed first and sent only after the
 * workflow uploaded the record that names its hash.
 */
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  zeroAddress,
  type Address,
  type Chain,
  type Hex,
  type PublicClient
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { MAINNET_RPCS, mainnetChain } from './mainnet-bridge-sources';
import type { RelayLog } from './mainnet-deposit-address-plan';

const RELAY_TIMEOUT_MS = 15_000;

/** The public RPC of each chain the job can use: the bridge loops' list, and Polygon for the Epoch fallback. */
const RPCS: Readonly<Record<number, string>> = { ...MAINNET_RPCS, 137: 'https://polygon-bor-rpc.publicnode.com' };

export interface ChainAccess {
  chain: Chain;
  rpcUrl: string;
}

/** The chain and RPC of `chainId`, or an error when the job has no RPC or the wallet does not know the chain. */
export function chainAccess(chainId: number): ChainAccess {
  const rpcUrl = RPCS[chainId];
  if (rpcUrl === undefined) throw new Error(`chain ${chainId} has no public RPC in the job`);
  return { chain: mainnetChain(chainId), rpcUrl };
}

function client(access: ChainAccess): PublicClient {
  return createPublicClient({ chain: access.chain, transport: http(access.rpcUrl) });
}

function toAddress(value: string): Address {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error('Not an EVM address');
  return `0x${value.slice(2)}`;
}

function toHash(value: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error('Not a transaction hash');
  return `0x${value.slice(2)}`;
}

/** A JSON read of the relay. `origin`, when given, is sent as the `Origin` header. */
export async function relayGet(
  baseUrl: string,
  path: string,
  origin?: string
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (origin !== undefined) headers.Origin = origin;
  const response = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
  const body: unknown = await response.json().catch(() => null);
  return { status: response.status, body };
}

/** A JSON POST to the relay (`/v1/estimate`). */
export async function relayPost(
  baseUrl: string,
  path: string,
  body: unknown
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(RELAY_TIMEOUT_MS)
  });
  const answer: unknown = await response.json().catch(() => null);
  return { status: response.status, body: answer };
}

/** The balance of `token` (the zero address is the native coin) at `address`. */
export async function readTokenBalance(access: ChainAccess, token: string, address: string): Promise<bigint> {
  const reader = client(access);
  if (token.toLowerCase() === zeroAddress) return reader.getBalance({ address: toAddress(address) });
  return reader.readContract({
    address: toAddress(token),
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [toAddress(address)]
  });
}

/** The latest and pending transaction counts of `address`. */
export async function readNonces(access: ChainAccess, address: string): Promise<{ latest: number; pending: number }> {
  const reader = client(access);
  const [latest, pending] = await Promise.all([
    reader.getTransactionCount({ address: toAddress(address), blockTag: 'latest' }),
    reader.getTransactionCount({ address: toAddress(address), blockTag: 'pending' })
  ]);
  return { latest, pending };
}

/** The receipt status of `hash`, `missing` when the chain has no receipt. */
export async function readReceiptStatus(
  access: ChainAccess,
  hash: string
): Promise<'success' | 'reverted' | 'missing'> {
  try {
    const receipt = await client(access).getTransactionReceipt({ hash: toHash(hash) });
    return receipt.status;
  } catch (error) {
    if (error instanceof Error && error.name === 'TransactionReceiptNotFoundError') return 'missing';
    throw error;
  }
}

/** The calldata, target, status and logs of a mined relay transaction. */
export async function readRelayTransaction(
  access: ChainAccess,
  hash: string
): Promise<{ input: Hex; to: string; status: 'success' | 'reverted'; logs: RelayLog[] }> {
  const reader = client(access);
  const [transaction, receipt] = await Promise.all([
    reader.getTransaction({ hash: toHash(hash) }),
    reader.getTransactionReceipt({ hash: toHash(hash) })
  ]);
  return {
    input: transaction.input,
    to: transaction.to ?? '',
    status: receipt.status,
    logs: receipt.logs.map(log => ({ address: log.address, topics: log.topics, data: log.data }))
  };
}

/** The expected gas price of the next block in wei: the base fee and the node's priority fee, as the relay prices it. */
export async function readExpectedGasPrice(access: ChainAccess): Promise<bigint> {
  const reader = client(access);
  const [block, priority] = await Promise.all([reader.getBlock(), reader.estimateMaxPriorityFeePerGas()]);
  return (block.baseFeePerGas ?? 0n) + priority;
}

/** The highest fee per gas that the funding transfer can pay, in wei: for the gas reserve of the job's EVM key. */
export async function readMaxFeePerGas(access: ChainAccess): Promise<bigint> {
  const fees = await client(access).estimateFeesPerGas();
  return fees.maxFeePerGas;
}

export interface SignedFunding {
  serialized: Hex;
  hash: string;
  nonce: number;
  /** The gas limit times the highest fee per gas: the most the transfer can cost in the native coin. */
  maxGasCost: bigint;
}

/**
 * The funding transfer of `amount` of `token` from the key to `to`, signed and not sent. The hash is the keccak256 of
 * the signed bytes, so the record can name it before anything reaches the chain.
 */
export async function signFunding(args: {
  access: ChainAccess;
  key: Hex;
  token: string;
  to: string;
  amount: bigint;
}): Promise<SignedFunding> {
  const account = privateKeyToAccount(args.key);
  const wallet = createWalletClient({ account, chain: args.access.chain, transport: http(args.access.rpcUrl) });
  const native = args.token.toLowerCase() === zeroAddress;
  const request = await wallet.prepareTransactionRequest({
    account,
    chain: args.access.chain,
    to: native ? toAddress(args.to) : toAddress(args.token),
    value: native ? args.amount : 0n,
    data: native
      ? undefined
      : encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [toAddress(args.to), args.amount] })
  });
  const serialized = await wallet.signTransaction(request);
  const maxFee = request.maxFeePerGas ?? request.gasPrice ?? 0n;
  return { serialized, hash: keccak256(serialized), nonce: request.nonce, maxGasCost: request.gas * maxFee };
}

/** Sends the signed funding transfer and waits for its receipt. An error when the chain gives another hash. */
export async function broadcastFunding(access: ChainAccess, funding: SignedFunding): Promise<'success' | 'reverted'> {
  const reader = client(access);
  const hash = await reader.sendRawTransaction({ serializedTransaction: funding.serialized });
  if (hash.toLowerCase() !== funding.hash.toLowerCase()) throw new Error('The chain names another funding hash');
  const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 600_000 });
  return receipt.status;
}
