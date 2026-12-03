import { type Address, parseUnits } from 'viem';

import {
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
  installStatefulErc20,
  mintErc20,
  readCode,
  readErc20Allowance,
  readMinedTransaction
} from '../../helpers/relay-evm-doubles';
import { MOCK_COMPACT_ADDRESS, MOCK_USDC_ADDRESS } from '../../ios/helpers/evm-doubles';

/**
 * Deposit-address form, Epoch route: an ERC-20 (the Epoch USDC of Sepolia) paid into the account's relay deposit
 * address on a local Anvil, bridged by the local evm-relay Worker in `deduct` gas mode.
 *
 * The relay must send the approval of The Compact and the deposit as ONE batch with ONE fee: the token is a stateful
 * double (no MAX allowance), so the Epoch SDK must approve. The money facts are read from Anvil. The fake allocator
 * then reports the Miden leg with a note that the local faucet mints, and the row must end `received`.
 */

const GUARDIAN_URL = process.env.GUARDIAN_URL ?? 'http://localhost:3000';
const TOKEN_DECIMALS = 18;
const AMOUNT = '5';
const MIDEN_SYMBOL = 'RUSDC';
const MIDEN_DECIMALS = 6;
/** What the fake allocator quotes as `tokenOut`; the delivered note carries it. */
const DELIVERED_UNITS = 1_000_000n;

test.use({
  depositDocument: {
    relay: true,
    deposit: { defaultMode: 'deposit-address', userSelectable: false },
    epochOutput: { symbol: MIDEN_SYMBOL, decimals: MIDEN_DECIMALS }
  }
});
test.describe.configure({ mode: 'serial', timeout: 900_000 });

test('Epoch USDC through the deposit address: one relayed batch, the exact fee deducted, delivered on Miden', async ({
  walletA,
  midenCli,
  depositAddress,
  servedDepositDocument
}) => {
  const { anvil, relay, allocator, origin } = depositAddress;
  const faucetHex = servedDepositDocument.epochFaucetHex;
  if (faucetHex === undefined) throw new Error('The Epoch output faucet was not created');

  await walletA.createGuardianWallet(GUARDIAN_URL);
  expectRelayOrigin(walletA, origin);
  await routeFakeMarketPrices(walletA.page.context(), MARKET_PRICES);
  await installStatefulErc20(anvil.rpcUrl, MOCK_USDC_ADDRESS, TOKEN_DECIMALS);

  const page = await openDepositPage(walletA);
  const depositAddressOfAccount = await relayAddressOf(page);
  await chooseDepositToken(page, `${SEPOLIA_CHAIN_ID}:EPOCH_USDC`);
  await reviewAndShowAddress(page, AMOUNT);

  const holders: { depositAddress: Address; bridge: Address; feeRecipient: Address } = {
    depositAddress: depositAddressOfAccount,
    bridge: MOCK_COMPACT_ADDRESS,
    feeRecipient: RELAY_FEE_RECIPIENT
  };
  const before = await readDeductLedger(anvil.rpcUrl, MOCK_USDC_ADDRESS, holders);
  const typed = parseUnits(AMOUNT, TOKEN_DECIMALS);
  // The user's payment: exactly the typed amount, at the address the page shows.
  await mintErc20(anvil.rpcUrl, MOCK_USDC_ADDRESS, depositAddressOfAccount, typed);

  // The address step sees the funds (GET /v1/account), prices the exact fee and starts.
  await expect(page.getByTestId('deposit-processing')).toBeVisible({ timeout: ARRIVAL_TIMEOUT_MS });
  // The Epoch SDK asks for the allocation only after the deposit transaction is mined.
  await expect
    .poll(() => allocator.requests.filter(request => request.method === 'POST' && request.path === '/compact').length, {
      timeout: ARRIVAL_TIMEOUT_MS
    })
    .toBe(1);

  const row = await waitForRelayedReceive(page, () => true, 60_000);
  if (row.relayJobId === undefined) throw new Error('The row has no relay job');
  const job = await readRelayJob(relay.baseUrl, origin, SEPOLIA_CHAIN_ID, row.relayJobId);
  expect(job).toMatchObject({ id: row.relayJobId, state: 'succeeded' });

  // One batch: one EIP-7702 transaction whose receipt holds the token's Approval and The Compact's deposit.
  const mined = await readMinedTransaction(anvil.rpcUrl, job.txHash);
  expect(mined.status).toBe('success');
  expect(mined.type).toBe('eip7702');
  expect(mined.logAddresses).toEqual(
    expect.arrayContaining([MOCK_USDC_ADDRESS.toLowerCase(), MOCK_COMPACT_ADDRESS.toLowerCase()])
  );
  // The approval was exactly the deposit, so the deposit used all of it.
  expect(await readErc20Allowance(anvil.rpcUrl, MOCK_USDC_ADDRESS, depositAddressOfAccount, MOCK_COMPACT_ADDRESS)).toBe(
    0n
  );
  expect(await readCode(anvil.rpcUrl, depositAddressOfAccount)).toBe(delegationCodeOf(relay.calibur.address));

  const after = await readDeductLedger(anvil.rpcUrl, MOCK_USDC_ADDRESS, holders);
  const { bridged } = expectDeductMoneyFacts(before, after, typed);
  // The allocation that the wallet asked for spends what The Compact holds, not the typed amount.
  const compact = allocator.requests.find(request => request.method === 'POST' && request.path === '/compact');
  expect(JSON.stringify(compact?.body)).toContain(`"tokenInAmount":"${bridged.toString()}"`);

  // The Miden leg: the allocator reports the note that the local faucet mints for the account.
  const accountAddress = await walletA.getAccountAddress();
  const delivered = await midenCli.mint(faucetHex, accountAddress, DELIVERED_UNITS, 'public');
  allocator.setMidenNoteId(delivered.noteId);
  await midenCli.sync();
  await walletA.claimAllNotes(180_000);
  await waitForRelayedReceive(page, current => current.phase === 'received', 300_000);
});
