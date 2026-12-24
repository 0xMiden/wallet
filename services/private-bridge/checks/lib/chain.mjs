// Reads of the public networks. The checks use these reads to verify a release without the Worker.
import * as sdk from '@miden-sdk/miden-sdk';

import { loadArtifact } from '../../contracts/bridge-out.mjs';

export { sdk };

/** The artifact that the Worker also uses. */
export const artifact = loadArtifact();

const BASE_SEPOLIA_RPC = 'https://sepolia.base.org';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const BALANCE_OF = '0x70a08231';

export const rpc = new sdk.RpcClient(new sdk.Endpoint(artifact.rpcUrl));

/**
 * Reads a field that is a method on Node and a property on the other entries of the SDK.
 * @param {object} object
 * @param {string} key
 */
const field = (object, key) => (typeof object[key] === 'function' ? object[key]() : object[key]);

/** The tag that a public note for the passthrough has. A private bridge-out note must not have it. */
export const passthroughTag = () =>
  sdk.NoteTag.withAccountTarget(sdk.AccountId.fromHex(artifact.passthroughId)).asU32();

export const chainTip = async () => (await rpc.getBlockHeaderByNumber(null, false)).blockNum();

/**
 * Gives the time of a block in milliseconds.
 * @param {number} blockNum
 */
export const blockTimeMs = async blockNum => (await rpc.getBlockHeaderByNumber(blockNum, false)).timestamp() * 1_000;

/**
 * Reads what the network shows about one note. Gives null when the network does not have the note.
 * @param {object} noteId
 */
export async function publicNote(noteId) {
  // The node answers with an empty list for a note that it does not have.
  const [fetched] = await rpc.getNotesById([noteId]);
  if (!fetched) return null;
  const metadata = field(fetched, 'metadata');
  return {
    detailsArePublic: Boolean(field(fetched, 'note')),
    sender: metadata.sender().toString(),
    tag: metadata.tag().asU32(),
    attachmentCount: (field(fetched, 'attachments') ?? []).length,
    blockNum: field(fetched, 'inclusionProof').location().blockNum()
  };
}

/**
 * Gives the block that spent the note, or null.
 * @param {object} note
 * @param {number} fromBlock
 */
export async function spentAtBlock(note, fromBlock) {
  const [update] = await rpc.getNullifierCommitHeights([note.nullifier()], fromBlock);
  return update ? update.blockNum() : null;
}

/**
 * Reads what the USDCx faucet did with a burn note.
 * @param {object} burnId
 */
export async function faucetStatus(burnId) {
  const info = await rpc.getNetworkNoteStatus(burnId);
  return { status: field(info, 'status'), lastError: field(info, 'lastError') ?? null };
}

/**
 * Reads the USDC balance of an address on Base Sepolia, in base units.
 * @param {string} address
 * @returns {Promise<bigint>}
 */
export async function usdcOnBaseSepolia(address) {
  const data = BALANCE_OF + address.slice(2).padStart(64, '0');
  const response = await fetch(BASE_SEPOLIA_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: BASE_SEPOLIA_USDC, data }, 'latest']
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const { result, error } = await response.json();
  if (typeof result !== 'string') throw new Error(`Base Sepolia gave no balance: ${JSON.stringify(error)}`);
  return BigInt(result);
}
