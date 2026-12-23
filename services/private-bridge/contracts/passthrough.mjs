// Puts the passthrough account in the store of a client.

/**
 * Imports the account from the network. It uses the bytes of the artifact only when the network does not have the
 * account: they hold the account before its first transaction, and the network refuses a later transaction from there.
 * Call it after `client.sync()`.
 *
 * @param {{ client: object, sdk: object, artifact: ReturnType<typeof import('./bridge-out.mjs').loadArtifact> }} args
 * @returns {Promise<{ passthroughId: object, deployed: boolean }>} `passthroughId` is an AccountId
 */
export async function loadPassthrough({ client, sdk, artifact }) {
  const passthroughId = sdk.AccountId.fromHex(artifact.passthroughId);
  try {
    await client.accounts.import(passthroughId);
    return { passthroughId, deployed: true };
  } catch (error) {
    if (!/not found/i.test(String(error.message))) throw error;
  }
  const bytes = new Uint8Array(Buffer.from(artifact.passthroughAccount, 'hex'));
  await client.accounts.insert({ account: sdk.Account.deserialize(bytes) });
  return { passthroughId, deployed: false };
}
