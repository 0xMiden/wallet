import { parseEther } from 'viem';

import { expect, MARKET_PRICES, SEPOLIA_CHAIN_ID, test } from '../../fixtures/hermetic-deposit-address';
import {
  ARRIVAL_TIMEOUT_MS,
  chooseDepositToken,
  expectRelayOrigin,
  openDepositPage,
  readRelayJob,
  relayAddressOf,
  reviewAndShowAddress,
  routeFakeMarketPrices,
  waitForRelayedReceive
} from '../../helpers/deposit-address-ui';
import { readEthBalance, setEthBalance } from '../../helpers/relay-evm-doubles';
import { installAggLayerBridge, readBridgeDepositCount } from '../../ios/helpers/evm-doubles';

/**
 * Deposit-address form, AggLayer route: native ETH paid into the account's relay deposit address on a local Anvil,
 * relayed as `bridgeAsset` to the MockAggLayerBridge in `deduct` gas mode, then the Miden note that the
 * miden-client CLI mints as the "solver", and the row ends as bridged (`received`).
 *
 * BLOCKED on the local stack, so declared `fixme`: the wallet offers the ETH choice, and values its relay fee, only
 * through the AggLayer registry that the config derivation reads from the Miden bridge account's storage
 * (`agglayer::bridge::faucet_registry_map`, `lib/remote-config/derive.ts`). The local node has no bridge account, so
 * no native-ETH faucet is derived: the choice is missing and `evmPriceSymbolFor(11155111, ETH)` has no symbol
 * (`fee-price-unavailable`). The iOS bridge-in suite takes the Miden leg from live testnet for the same reason. To
 * enable this spec, deploy an AggLayer bridge account with a registered native-ETH faucet on the local node and name
 * it in the served document's `agglayer.midenBridgeId`.
 */

const GUARDIAN_URL = process.env.GUARDIAN_URL ?? 'http://localhost:3000';
const AMOUNT = '0.01';

test.use({
  depositDocument: { relay: true, deposit: { defaultMode: 'deposit-address', userSelectable: false } }
});
test.describe.configure({ mode: 'serial', timeout: 900_000 });

test.fixme('ETH through the deposit address: a relayed bridgeAsset, the exact fee deducted, bridged on Miden', async ({
  walletA,
  depositAddress
}) => {
  const { anvil, relay, origin } = depositAddress;
  await walletA.createGuardianWallet(GUARDIAN_URL);
  expectRelayOrigin(walletA, origin);
  await routeFakeMarketPrices(walletA.page.context(), MARKET_PRICES);
  await installAggLayerBridge(anvil.rpcUrl);

  const page = await openDepositPage(walletA);
  const depositAddressOfAccount = await relayAddressOf(page);
  await chooseDepositToken(page, `${SEPOLIA_CHAIN_ID}:ETH`);
  await reviewAndShowAddress(page, AMOUNT);

  const typed = parseEther(AMOUNT);
  const feeBefore = relay.feeRecipient === null ? 0n : await readEthBalance(anvil.rpcUrl, relay.feeRecipient);
  const depositsBefore = await readBridgeDepositCount(anvil.rpcUrl);
  await setEthBalance(anvil.rpcUrl, depositAddressOfAccount, typed);

  await expect(page.getByTestId('deposit-processing')).toBeVisible({ timeout: ARRIVAL_TIMEOUT_MS });
  const row = await waitForRelayedReceive(page, current => current.phase === 'delivering', ARRIVAL_TIMEOUT_MS);
  if (row.relayJobId === undefined) throw new Error('The row has no relay job');
  expect(await readRelayJob(relay.baseUrl, origin, SEPOLIA_CHAIN_ID, row.relayJobId)).toMatchObject({
    state: 'succeeded'
  });
  expect(await readBridgeDepositCount(anvil.rpcUrl)).toBe(depositsBefore + 1);
  const fee = relay.feeRecipient === null ? 0n : (await readEthBalance(anvil.rpcUrl, relay.feeRecipient)) - feeBefore;
  expect(fee).toBeGreaterThan(0n);
  expect(await readEthBalance(anvil.rpcUrl, depositAddressOfAccount)).toBe(0n);
  // The Miden leg (the CLI mints the bridged ETH note as the solver, then the row reads `received`) needs the local
  // bridge account named above, so it is not written yet.
});
