// A test user on Miden testnet, and the bridge-outs that this user makes.
import crypto from 'node:crypto';

import { artifact, sdk } from './chain.mjs';
import { makeBridgeOut } from '../../contracts/bridge-out.mjs';
import { committedInputNote, takeBackRequest } from '../../contracts/release-request.mjs';

export const BASE_SEPOLIA_DOMAIN = 6;
/** The largest cost of one bridge-out above its amount: the two network fees, and the price of the burn. */
export const COST_MARGIN = 1_000_000n;
const FUND_AMOUNT = 100_000_000n;
const COMMIT_TIMEOUT_MS = 90_000;

/**
 * Opens the store of a check and makes sure that its user has sufficient USDCx.
 * Each check has its own store, so two checks can run at the same time.
 * @param {string} storeName
 * @param {{ minBalance?: bigint, log?: (...parts: unknown[]) => void }} [options] `minBalance: 0n` never funds.
 */
export async function openTestUser(storeName, { minBalance = 0n, log = () => {} } = {}) {
  const client = await sdk.MidenClient.create({
    rpcUrl: artifact.rpcUrl,
    storeName,
    proverUrl: 'local',
    autoSync: false,
    exclusive: true
  });
  await client.sync();
  const faucetId = await client.feeFaucetId();
  if (faucetId.toString() !== artifact.usdcxFaucetId) throw new Error('The artifact names a different USDCx faucet.');
  const [header] = await client.accounts.list();
  const userId = header ? header.id() : (await client.accounts.create({ storage: sdk.StorageMode.Public })).id();

  const balance = () => client.accounts.getBalance(userId, faucetId);
  if ((await balance()) < minBalance) {
    log('ask the testnet faucet for USDCx');
    await client.accounts.fundAccount(userId, { amount: FUND_AMOUNT, network: 'testnet', timeout: COMMIT_TIMEOUT_MS });
    await client.sync();
  }

  return {
    client,
    userId,
    balance,
    /**
     * Makes a bridge-out to a new address on Base Sepolia. It sends nothing.
     * @param {{ amount: bigint, releaseAt: number }} options
     */
    async makeBridgeOut({ amount, releaseAt }) {
      const evmAddress = `0x${crypto.randomBytes(20).toString('hex')}`;
      const domain = BASE_SEPOLIA_DOMAIN;
      const made = await makeBridgeOut({ client, sdk, userId, amount, evmAddress, domain, releaseAt, artifact });
      return { ...made, evmAddress };
    },
    /**
     * Takes the money of the private note back to the user. It submits the transaction and waits for the commit.
     * @param {import('./release-client.mjs').ReleaseBody} body
     */
    async takeBack(body) {
      const inputNote = await committedInputNote({ sdk, rpcUrl: artifact.rpcUrl, body });
      if (!inputNote) throw new Error('The network does not have the private note.');
      await client.sync();
      const { txId } = await client.transactions.submit(userId, takeBackRequest({ sdk, inputNote }).build());
      await client.transactions.waitFor(txId.toHex(), { timeout: COMMIT_TIMEOUT_MS });
      await client.sync();
    },
    close: () => client.terminate?.()
  };
}
