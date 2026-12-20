import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  isHash,
  isHex,
  type Address,
  type Chain,
  type Hex,
  type TransactionReceipt
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { ERC20_ABI } from './arc-usdcx';
import type { ClaimReceipt, ExitStep } from './mainnet-agglayer-exit';
import { AGGLAYER_TX_GAS } from './mainnet-bridge-plan';
import { AGGLAYER_BRIDGE_ABI } from '../../../src/lib/agglayer/constant';
import { midenAddrToEvmAddr } from '../../../src/lib/agglayer/contract';
import type { AgglayerDeposit, AgglayerMerkleProof } from '../../../src/lib/agglayer/status';
import { XRESERVE_ABI } from '../../../src/lib/usdcx/protocol';
import { midenAccountHexToXReserveRecipient } from '../../../src/lib/usdcx/recipient';

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const MAX_FINALIZED_REVERT_PROOF_DEPTH = 128n;

type SmtProof = readonly [
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex,
  Hex
];

function hexValue(value: string, label: string): Hex {
  if (!isHex(value)) throw new Error(`${label} is not hex`);
  return value;
}

function zeroBytes32(): Hex {
  const word = `0x${'00'.repeat(32)}`;
  if (!isHex(word)) throw new Error('zero word is not hex');
  return word;
}

function isSmtProof(words: readonly Hex[]): words is SmtProof {
  return words.length === 32;
}

function padSmtProof(leaves: string[]): SmtProof {
  const empty = zeroBytes32();
  const words: Hex[] = [];
  for (let index = 0; index < 32; index += 1) {
    const leaf = leaves[index];
    words.push(leaf === undefined ? empty : hexValue(leaf, `smt proof leaf ${index}`));
  }
  if (!isSmtProof(words)) throw new Error('smt proof is not 32 words');
  return words;
}

function clientFor(chain: Chain, rpcUrl: string, key: Hex) {
  const account = privateKeyToAccount(key);
  const transport = http(rpcUrl);
  return {
    account,
    publicClient: createPublicClient({ chain, transport }),
    wallet: createWalletClient({ account, chain, transport })
  };
}

/** Approve if needed, then `depositToRemote` of `units` with a zero Circle fee. */
export async function depositXReserve(args: {
  key: Hex;
  chain: Chain;
  rpcUrl: string;
  usdc: Address;
  xReserve: Address;
  units: bigint;
  remoteDomain: number;
  accountHex: string;
}): Promise<Hex> {
  const { publicClient, wallet, account } = clientFor(args.chain, args.rpcUrl, args.key);
  const allowance = await publicClient.readContract({
    address: args.usdc,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [account.address, args.xReserve]
  });
  if (allowance < args.units) {
    const approve = await wallet.writeContract({
      address: args.usdc,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [args.xReserve, args.units]
    });
    await publicClient.waitForTransactionReceipt({ hash: approve });
  }
  const recipient = midenAccountHexToXReserveRecipient(args.accountHex);
  const hash = await wallet.writeContract({
    address: args.xReserve,
    abi: XRESERVE_ABI,
    functionName: 'depositToRemote',
    args: [args.units, args.remoteDomain, recipient, args.usdc, 0n, '0x']
  });
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/** Bridge `wei` of native ETH from Ethereum to the Miden account on Cedar (rollup 30). */
export async function bridgeEthToMiden(args: {
  key: Hex;
  chain: Chain;
  rpcUrl: string;
  bridge: Address;
  rollupId: number;
  midenAddress: string;
  wei: bigint;
  latestDepositAtMs: number;
  onDepositDeadlineExpired?: () => void;
  onMined: (hash: Hex) => void;
  onVerifiedRevert?: (proof: { hash: Hex; feeWei: bigint }) => void;
  verifiedRevertDeadlineAtMs?: number;
}): Promise<Hex> {
  const { publicClient, wallet, account } = clientFor(args.chain, args.rpcUrl, args.key);
  const request = {
    account,
    address: args.bridge,
    abi: AGGLAYER_BRIDGE_ABI,
    functionName: 'bridgeAsset',
    args: [args.rollupId, midenAddrToEvmAddr(args.midenAddress), args.wei, ZERO, true, '0x'],
    value: args.wei
  } as const;
  const estimate = await publicClient.estimateContractGas(request).catch(() => {
    throw new Error('Could not estimate gas for the AggLayer deposit');
  });
  if (estimate <= 0n) throw new Error('AggLayer deposit gas estimate is invalid');

  // The exit-root update can require more gas when Ethereum state changes after estimation.
  const gas = estimate + (estimate + 3n) / 4n;
  if (gas > AGGLAYER_TX_GAS) throw new Error('AggLayer deposit gas exceeds the nightly reserve');
  if (!Number.isSafeInteger(args.latestDepositAtMs)) throw new Error('Invalid AggLayer deposit deadline');
  if (Date.now() >= args.latestDepositAtMs) {
    args.onDepositDeadlineExpired?.();
    throw new Error('Insufficient time to settle the AggLayer round trip before the nightly deadline');
  }

  const hash = await wallet.writeContract({ ...request, gas }).catch(() => {
    throw new Error('Could not submit the AggLayer deposit');
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash }).catch(() => {
    throw new Error('Could not confirm the AggLayer deposit on Ethereum');
  });
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
    throw new Error('Could not confirm the AggLayer deposit on Ethereum');
  }
  args.onMined(hash);
  if (receipt.status !== 'success') {
    if (receipt.status === 'reverted' && args.onVerifiedRevert) {
      try {
        const feeWei = await readVerifiedAgglayerRevertFee({
          chain: args.chain,
          rpcUrl: args.rpcUrl,
          deadlineAtMs: args.verifiedRevertDeadlineAtMs,
          hash,
          mined: receipt,
          sender: account.address,
          bridge: args.bridge,
          calldata: encodeFunctionData(request),
          value: args.wei,
          gas
        });
        if (feeWei !== undefined) args.onVerifiedRevert({ hash, feeWei });
      } catch {
        // Failed evidence leaves recovery blocked and preserves the original deposit error.
      }
    }
    throw new Error('AggLayer deposit reverted on Ethereum');
  }
  return hash;
}

async function readVerifiedAgglayerRevertFee(args: {
  chain: Chain;
  rpcUrl: string;
  deadlineAtMs?: number;
  hash: Hex;
  mined: TransactionReceipt;
  sender: Address;
  bridge: Address;
  calldata: Hex;
  value: bigint;
  gas: bigint;
}): Promise<bigint | undefined> {
  const { chain, rpcUrl, deadlineAtMs, hash, mined } = args;
  const available = deadlineAtMs === undefined ? 10_000 : deadlineAtMs - Date.now();
  if (chain.id !== 1 || !Number.isSafeInteger(available) || available <= 0) return;
  if (typeof mined.blockNumber !== 'bigint' || mined.blockNumber < 0n || !isHash(mined.blockHash)) return;
  const signal = AbortSignal.timeout(available);
  const client = createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 0, fetchOptions: { signal } }) });
  const sameHex = (a?: Hex | null, b?: Hex | null) => a != null && b != null && a.toLowerCase() === b.toLowerCase();
  const waitForNextRead = async () => {
    const remaining = (deadlineAtMs ?? 0) - Date.now();
    if (remaining <= 0 || signal.aborted) return false;
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(10_000, remaining)));
    return true;
  };

  proof: while (!signal.aborted) {
    const finalized = await client.getBlock({ blockTag: 'finalized' }).catch(() => undefined);
    if (typeof finalized?.number === 'bigint' && finalized.number >= mined.blockNumber) {
      if (
        !finalized.hash ||
        !isHash(finalized.hash) ||
        finalized.number - mined.blockNumber > MAX_FINALIZED_REVERT_PROOF_DEPTH
      )
        return;

      // Reads by height can come from a different RPC backend than the finalized head.
      let block = finalized;
      for (let height = finalized.number; height > mined.blockNumber; height -= 1n) {
        if (signal.aborted || !isHash(block.parentHash)) return;
        const parent = await client.getBlock({ blockHash: block.parentHash }).catch(() => undefined);
        if (!parent) {
          if (await waitForNextRead()) continue proof;
          return;
        }
        if (parent.number !== height - 1n || !sameHex(parent.hash, block.parentHash)) return;
        block = parent;
      }
      if (signal.aborted || !sameHex(block.hash, mined.blockHash)) return;

      const evidence = await Promise.all([
        client.getChainId(),
        client.getTransaction({ hash }),
        client.getTransactionReceipt({ hash })
      ]).catch(() => undefined);
      if (evidence && !signal.aborted) {
        const [chainId, tx, receipt] = evidence;
        if (
          chainId !== chain.id ||
          tx.chainId !== chain.id ||
          !sameHex(tx.hash, hash) ||
          !sameHex(receipt.transactionHash, hash) ||
          receipt.status !== 'reverted' ||
          !sameHex(tx.blockHash, mined.blockHash) ||
          !sameHex(receipt.blockHash, mined.blockHash) ||
          tx.blockNumber !== mined.blockNumber ||
          receipt.blockNumber !== mined.blockNumber ||
          tx.transactionIndex !== receipt.transactionIndex ||
          receipt.transactionIndex !== mined.transactionIndex ||
          !sameHex(block.transactions[receipt.transactionIndex], hash)
        )
          return;
        if (
          !sameHex(tx.from, args.sender) ||
          !sameHex(receipt.from, args.sender) ||
          !sameHex(tx.to, args.bridge) ||
          !sameHex(receipt.to, args.bridge) ||
          !sameHex(tx.input, args.calldata) ||
          tx.value !== args.value ||
          receipt.logs.length !== 0
        )
          return;
        if (
          tx.type !== 'eip1559' ||
          tx.maxFeePerGas == null ||
          tx.gas !== args.gas ||
          receipt.gasUsed !== mined.gasUsed ||
          receipt.gasUsed <= 0n ||
          receipt.gasUsed > tx.gas ||
          receipt.effectiveGasPrice !== mined.effectiveGasPrice ||
          receipt.effectiveGasPrice <= 0n ||
          receipt.effectiveGasPrice > tx.maxFeePerGas
        )
          return;
        if (deadlineAtMs === undefined || Date.now() < deadlineAtMs) {
          return receipt.gasUsed * receipt.effectiveGasPrice;
        }
        return;
      }
    }
    if (!(await waitForNextRead())) return;
  }
  return undefined;
}

function isFetchTimeout(error: unknown): error is Error {
  return error instanceof Error && error.name === 'TimeoutError';
}

/** A `claimAsset` was broadcast and the receipt wait rejected. `hash` is the transaction that was paid for. */
export class AgglayerClaimPendingError extends Error {
  readonly hash: Hex;

  constructor(hash: Hex, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgglayerClaimPendingError';
    this.hash = hash;
  }
}

/** The claim failed before any transaction was built, so it spent nothing and costs no attempt. */
export class AgglayerClaimNotSentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgglayerClaimNotSentError';
  }
}

/** How many `claimAsset` broadcasts one night may send. */
export const SELF_CLAIM_ATTEMPTS = 2;

/**
 * Whether this lap may send `claimAsset`. False while a broadcast hash is still pending. Otherwise true only when
 * the step is `claim`, fewer than `SELF_CLAIM_ATTEMPTS` have been tried, and the on-chain `isClaimed` read is false
 * and the key has nothing pending, so a claim whose write response was lost is never sent twice.
 */
export function shouldBroadcastClaim(args: {
  pendingClaim: Hex | undefined;
  step: ExitStep['kind'];
  attempts: number;
  claimed: boolean | undefined;
  /** The key has no transaction waiting to be mined; a write whose response was lost may still be one. */
  keyIdle: boolean | undefined;
}): boolean {
  if (args.pendingClaim !== undefined) return false;
  return (
    args.step === 'claim' && args.attempts < SELF_CLAIM_ATTEMPTS && args.claimed === false && args.keyIdle === true
  );
}

export async function claimAgglayerOnEthereum(args: {
  key: Hex;
  chain: Chain;
  rpcUrl: string;
  bridge: Address;
  indexerUrl: string;
  deposit: AgglayerDeposit & { global_index?: string | number };
}): Promise<Hex> {
  const proof = await fetch(
    `${args.indexerUrl}/merkle-proof?deposit_cnt=${args.deposit.deposit_cnt}&net_id=${args.deposit.network_id}`,
    { signal: AbortSignal.timeout(15_000) }
  )
    .then(async response => {
      if (!response.ok) throw new AgglayerClaimNotSentError(`AggLayer merkle proof answered ${response.status}`);
      const body = (await response.json()) as { proof: AgglayerMerkleProof };
      return body.proof;
    })
    .catch((error: unknown) => {
      if (error instanceof AgglayerClaimNotSentError) throw error;
      const reason = isFetchTimeout(error) ? 'was not read within 15s' : 'could not be read';
      throw new AgglayerClaimNotSentError(`the AggLayer merkle proof ${reason}`, { cause: error });
    });
  const { deposit } = args;
  if (deposit.global_index === undefined) {
    throw new AgglayerClaimNotSentError('AggLayer deposit has no global index, so the claim was not sent');
  }
  const globalIndex = deposit.global_index;
  // Everything the claim is built from is read before the write, so a malformed proof or deposit sends nothing.
  const inputs = (() => {
    try {
      return {
        smtLocal: padSmtProof(proof.merkle_proof),
        smtRollup: padSmtProof(proof.rollup_merkle_proof),
        globalIndex: BigInt(globalIndex),
        mainExitRoot: hexValue(proof.main_exit_root, 'main exit root'),
        rollupExitRoot: hexValue(proof.rollup_exit_root, 'rollup exit root'),
        origAddr: hexValue(deposit.orig_addr, 'origin address'),
        destAddr: hexValue(deposit.dest_addr, 'destination address'),
        amount: BigInt(deposit.amount),
        metadata: deposit.metadata && deposit.metadata !== '0x' ? hexValue(deposit.metadata, 'metadata') : '0x'
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AgglayerClaimNotSentError(`the AggLayer claim could not be built (${reason}), so it was not sent`, {
        cause: error
      });
    }
  })();
  const { publicClient, wallet } = clientFor(args.chain, args.rpcUrl, args.key);
  let broadcast: Hex | undefined;
  try {
    const hash = await wallet.writeContract({
      address: args.bridge,
      abi: AGGLAYER_BRIDGE_ABI,
      functionName: 'claimAsset',
      args: [
        inputs.smtLocal,
        inputs.smtRollup,
        inputs.globalIndex,
        inputs.mainExitRoot,
        inputs.rollupExitRoot,
        deposit.orig_net,
        inputs.origAddr,
        deposit.dest_net,
        inputs.destAddr,
        inputs.amount,
        inputs.metadata
      ]
    });
    broadcast = hash;
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  } catch (error) {
    // The claim was already broadcast. A rejected receipt wait keeps that hash; a write that never
    // returned one stays the original error.
    if (broadcast === undefined) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new AgglayerClaimPendingError(broadcast, message, { cause: error });
  }
}

/** Whether `address` has no transaction waiting to be mined: its pending and latest nonces agree. */
export async function isKeyIdleOnEthereum(args: { chain: Chain; rpcUrl: string; address: Address }): Promise<boolean> {
  const client = createPublicClient({ chain: args.chain, transport: http(args.rpcUrl) });
  const [pending, latest] = await Promise.all([
    client.getTransactionCount({ address: args.address, blockTag: 'pending' }),
    client.getTransactionCount({ address: args.address, blockTag: 'latest' })
  ]);
  return pending === latest;
}

/** Whether the L1 bridge has recorded a claim of `deposit`, whoever sent it and whatever the indexer says. */
export async function isExitClaimedOnEthereum(args: {
  chain: Chain;
  rpcUrl: string;
  bridge: Address;
  deposit: AgglayerDeposit;
}): Promise<boolean> {
  const client = createPublicClient({ chain: args.chain, transport: http(args.rpcUrl) });
  return client.readContract({
    address: args.bridge,
    abi: AGGLAYER_BRIDGE_ABI,
    functionName: 'isClaimed',
    args: [args.deposit.deposit_cnt, args.deposit.network_id]
  });
}

/** A claim transaction on Ethereum: its receipt, who sent it, and the block it landed in. */
export async function readEthereumClaim(args: {
  chain: Chain;
  rpcUrl: string;
  hash: Hex;
}): Promise<{ receipt: ClaimReceipt; from: Address; blockNumber: bigint; at: Date }> {
  const client = createPublicClient({ chain: args.chain, transport: http(args.rpcUrl) });
  const receipt = await client.getTransactionReceipt({ hash: args.hash });
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  return {
    receipt: { status: receipt.status, logs: receipt.logs },
    from: receipt.from,
    blockNumber: receipt.blockNumber,
    at: new Date(Number(block.timestamp) * 1000)
  };
}
