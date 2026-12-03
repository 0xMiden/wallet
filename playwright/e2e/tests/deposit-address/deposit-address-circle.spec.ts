import { parseUnits } from 'viem';

import {
  CIRCLE_SOURCE,
  expect,
  MARKET_PRICES,
  RELAY_FEE_RECIPIENT,
  SEPOLIA_CHAIN_ID,
  test
} from '../../fixtures/hermetic-deposit-address';
import {
  ARRIVAL_TIMEOUT_MS,
  chooseDepositToken,
  expectDeductMoneyFacts,
  expectRelayOrigin,
  openDepositPage,
  readDeductLedger,
  readRelayJob,
  relayAddressOf,
  reviewAndShowAddress,
  routeFakeMarketPrices,
  waitForRelayedReceive
} from '../../helpers/deposit-address-ui';
import {
  delegationCodeOf,
  installMockXReserve,
  installStatefulErc20,
  mintErc20,
  readCode,
  readMinedTransaction,
  readXReserveDeposits
} from '../../helpers/relay-evm-doubles';

/**
 * Deposit-address form, Circle route (direct xReserve): Circle USDC paid into the account's relay deposit address on a
 * local Anvil, deposited to xReserve by the local evm-relay Worker in `deduct` gas mode.
 *
 * The relay sends the approval and `depositToRemote` as one batch with one fee. The money facts are read from Anvil.
 * Circle's attestation and the Miden mint of USDCx are not hermetic, so the row ends at `delivering`: the phase in
 * which the wallet waits for Circle (`lib/usdcx/deposit.ts`, `runUsdcxDeposit`).
 */

const GUARDIAN_URL = process.env.GUARDIAN_URL ?? 'http://localhost:3000';
const CIRCLE_USDC_DECIMALS = 6;
const AMOUNT = '10';

test.use({
  depositDocument: {
    relay: true,
    deposit: { defaultMode: 'deposit-address', userSelectable: false },
    circle: true
  }
});
test.describe.configure({ mode: 'serial', timeout: 900_000 });

test('Circle USDC through the deposit address: one relayed xReserve deposit, the exact fee deducted', async ({
  walletA,
  depositAddress
}) => {
  const { anvil, relay, origin } = depositAddress;

  await walletA.createGuardianWallet(GUARDIAN_URL);
  expectRelayOrigin(walletA, origin);
  await routeFakeMarketPrices(walletA.page.context(), MARKET_PRICES);
  await installStatefulErc20(anvil.rpcUrl, CIRCLE_SOURCE.usdc, CIRCLE_USDC_DECIMALS);
  await installMockXReserve(anvil.rpcUrl, CIRCLE_SOURCE.xReserve);

  const page = await openDepositPage(walletA);
  const depositAddressOfAccount = await relayAddressOf(page);
  await chooseDepositToken(page, `${SEPOLIA_CHAIN_ID}:CIRCLE_USDC`);
  await reviewAndShowAddress(page, AMOUNT);

  const holders = {
    depositAddress: depositAddressOfAccount,
    bridge: CIRCLE_SOURCE.xReserve,
    feeRecipient: RELAY_FEE_RECIPIENT
  };
  const before = await readDeductLedger(anvil.rpcUrl, CIRCLE_SOURCE.usdc, holders);
  const depositsBefore = await readXReserveDeposits(anvil.rpcUrl, CIRCLE_SOURCE.xReserve);
  const typed = parseUnits(AMOUNT, CIRCLE_USDC_DECIMALS);
  await mintErc20(anvil.rpcUrl, CIRCLE_SOURCE.usdc, depositAddressOfAccount, typed);

  await expect(page.getByTestId('deposit-processing')).toBeVisible({ timeout: ARRIVAL_TIMEOUT_MS });
  // `delivering`: the deposit receipt is mined and the row waits for Circle.
  const row = await waitForRelayedReceive(page, current => current.phase === 'delivering', ARRIVAL_TIMEOUT_MS);
  if (row.relayJobId === undefined) throw new Error('The row has no relay job');
  const job = await readRelayJob(relay.baseUrl, origin, SEPOLIA_CHAIN_ID, row.relayJobId);
  expect(job).toMatchObject({ id: row.relayJobId, state: 'succeeded' });
  expect(row.evmTxHash?.toLowerCase()).toBe(job.txHash.toLowerCase());

  // One batch: one EIP-7702 transaction that holds the approval and the one xReserve deposit.
  const mined = await readMinedTransaction(anvil.rpcUrl, job.txHash);
  expect(mined.status).toBe('success');
  expect(mined.type).toBe('eip7702');
  expect(mined.logAddresses).toEqual(
    expect.arrayContaining([CIRCLE_SOURCE.usdc.toLowerCase(), CIRCLE_SOURCE.xReserve.toLowerCase()])
  );
  expect(await readCode(anvil.rpcUrl, depositAddressOfAccount)).toBe(delegationCodeOf(relay.calibur.address));

  const after = await readDeductLedger(anvil.rpcUrl, CIRCLE_SOURCE.usdc, holders);
  const { bridged } = expectDeductMoneyFacts(before, after, typed);
  const depositsAfter = await readXReserveDeposits(anvil.rpcUrl, CIRCLE_SOURCE.xReserve);
  expect(depositsAfter.count - depositsBefore.count).toBe(1n);
  expect(depositsAfter.total - depositsBefore.total).toBe(bridged);
});
