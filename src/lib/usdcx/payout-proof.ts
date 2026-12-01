import {
  bytesToHex,
  createPublicClient,
  getAddress,
  hexToBytes,
  http,
  pad,
  parseAbi,
  parseAbiItem,
  parseEventLogs,
  type Hash,
  type PublicClient
} from 'viem';

import { getChain } from 'lib/walletconnect/config';

import { getUsdcxRemoteDomain, usdcxSourceChains } from './constant';

const XRESERVE_ABI = parseAbi([
  'function gatewayMinter() view returns (address)',
  'function getRemoteDomainDepositor(uint32 remoteDomain) view returns (address)'
]);
const ATTESTATION_USED = parseAbiItem(
  'event AttestationUsed(address indexed token, address indexed recipient, bytes32 indexed transferSpecHash, uint32 sourceDomain, bytes32 sourceDepositor, bytes32 sourceSigner, uint256 value)'
);

const PAYOUT_READ_TIMEOUT_MS = 15_000;
export type PayoutReadClient = Pick<PublicClient, 'getTransactionReceipt' | 'getTransaction' | 'readContract'>;

/** The mint that paid one burn: Circle's GatewayMinter transaction, the block it landed in, and the USDC it minted. */
export interface UsdcxPayout {
  transactionHash: `0x${string}`;
  blockNumber: string;
  value: string;
}

/** What identifies Circle's payout mints for USDCx: the minter, the depositor it credits, and the source domain. */
export interface GatewayPayoutSource {
  gatewayMinter: `0x${string}`;
  /** The xReserve's depositor for Miden as the 32-byte lowercase word `AttestationUsed` logs. */
  depositor: `0x${string}`;
  sourceDomain: number;
}

function readClient(chainId: number): PayoutReadClient {
  const chain = getChain(chainId);
  if (!chain) throw new Error(`USDCx payout proof is not configured for chain ${chainId}`);
  return createPublicClient({ transport: http(chain.rpcUrl, { timeout: PAYOUT_READ_TIMEOUT_MS, retryCount: 0 }) });
}

const sources = new Map<string, Promise<GatewayPayoutSource>>();

/**
 * The minter and depositor come from the Arc xReserve itself, so a Circle redeploy needs no wallet release. They are
 * cached for the session; a failed read is dropped so the next poll asks again.
 */
export function readGatewayPayoutSource({ client }: { client?: PayoutReadClient } = {}): Promise<GatewayPayoutSource> {
  const origin = [...usdcxSourceChains().values()].find(entry => entry.route === 'xreserve');
  if (origin?.route !== 'xreserve')
    return Promise.reject(new Error('USDCx has no xReserve source to read a payout from'));
  const midenDomain = origin.midenDomain ?? getUsdcxRemoteDomain();
  const key = `${origin.chain.id}:${origin.xReserve}:${midenDomain}`;
  const cached = sources.get(key);
  if (cached) return cached;
  const read = (async (): Promise<GatewayPayoutSource> => {
    const rpc = client ?? readClient(origin.chain.id);
    const gatewayMinter = await rpc.readContract({
      address: origin.xReserve,
      abi: XRESERVE_ABI,
      functionName: 'gatewayMinter'
    });
    const depositor = await rpc.readContract({
      address: origin.xReserve,
      abi: XRESERVE_ABI,
      functionName: 'getRemoteDomainDepositor',
      args: [midenDomain]
    });
    return {
      gatewayMinter: getAddress(gatewayMinter),
      depositor: bytesToHex(hexToBytes(pad(depositor))),
      sourceDomain: origin.domain
    };
  })();
  sources.set(key, read);
  read.catch(() => sources.delete(key));
  return read;
}

interface PayoutReceiptArgs {
  chainId: number;
  recipient: string;
  usdc: `0x${string}`;
  burnNoteId: string;
  amount: bigint;
  transactionHash: Hash;
  transferSpecHashes: readonly Hash[];
  afterBlock?: bigint;
  source: GatewayPayoutSource;
  client?: PayoutReadClient;
}

/** Check the Circle transaction on the destination chain and read the exact mint value. */
export async function verifyUsdcxPayout({
  chainId,
  recipient,
  usdc,
  burnNoteId,
  amount,
  transactionHash,
  transferSpecHashes,
  afterBlock,
  source,
  client = readClient(chainId)
}: PayoutReceiptArgs): Promise<UsdcxPayout | undefined> {
  const noteId = burnNoteId.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(noteId)) return;
  const receipt = await client.getTransactionReceipt({ hash: transactionHash });
  if (
    receipt.status !== 'success' ||
    receipt.transactionHash.toLowerCase() !== transactionHash.toLowerCase() ||
    (afterBlock !== undefined && receipt.blockNumber <= afterBlock)
  ) {
    return;
  }

  const logs = parseEventLogs({ abi: [ATTESTATION_USED], logs: receipt.logs });
  const matches = logs.filter(
    log =>
      !log.removed &&
      log.address.toLowerCase() === source.gatewayMinter.toLowerCase() &&
      log.args.token.toLowerCase() === usdc.toLowerCase() &&
      log.args.recipient.toLowerCase() === recipient.toLowerCase() &&
      log.args.sourceDomain === source.sourceDomain &&
      log.args.sourceDepositor.toLowerCase() === source.depositor &&
      transferSpecHashes.some(hash => hash.toLowerCase() === log.args.transferSpecHash.toLowerCase())
  );
  const [mint] = matches;
  if (!mint || matches.length !== 1 || mint.args.value <= 0n || mint.args.value > amount) return;

  const transaction = await client.getTransaction({ hash: transactionHash });
  if (transaction.blockHash !== receipt.blockHash || !transaction.input.toLowerCase().includes(noteId.slice(2))) return;
  return { transactionHash, blockNumber: receipt.blockNumber.toString(), value: mint.args.value.toString() };
}
