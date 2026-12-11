import { type Address, erc20Abi, formatEther, formatUnits, type Hash, isHash, parseEventLogs, parseUnits } from 'viem';

import { getEnvironmentConfig } from '../../config/environments';
import { expect, SEPOLIA_CHAIN_ID, test } from '../../fixtures/testnet-deposit-address';
import { bridgeReceiveState } from '../../helpers/bridge';
import { waitForArrivalOnMiden } from '../../helpers/deposit-address-arrival';
import {
  midenTestnetAccountUrl,
  reportFact,
  sepoliaAddressUrl,
  sepoliaTxUrl
} from '../../helpers/deposit-address-report';
import {
  ARRIVAL_TIMEOUT_MS,
  chooseDepositToken,
  expectRelayOrigin,
  openDepositPage,
  relayAddressOf,
  reviewAndShowAddress
} from '../../helpers/deposit-address-ui';
import { depositAddressMoneyProblems, relayedBatchFacts } from '../../helpers/mainnet-deposit-address-plan';
import { relayReceiveRows, shownDepositAddress } from '../../helpers/mainnet-deposit-address-ui';
import { EPOCH_USDC_KEY, sepoliaEpochRoute, SUITE_KEY_VARIABLE } from '../../helpers/testnet-deposit-address-config';

/**
 * Deposit-address form, Epoch ("Fast") route, on Miden testnet and Ethereum Sepolia: the suite key mints Epoch's test
 * USDC into the account's relay deposit address; the wallet takes a new quote from the Epoch testnet allocator, and
 * the local relay Worker sends one EIP-7702 batch (Calibur `execute`) that approves The Compact, deposits the token
 * there, and pays the relay fee in the token to the executor (`deduct` mode). The spec checks the batch on Sepolia.
 *
 * Then it waits for the deposit to arrive on Miden: the Epoch solver sends the note, and the wallet claims it. The
 * spec ends only when the row is `received`. This part depends on the Epoch testnet service.
 *
 * The token is Epoch's test USDC of the document, which any account can mint, so the suite key pays only gas. On Miden
 * it arrives as "Test Epoch USDC", not as USDCx. The amount is `E2E_DEPOSIT_ADDRESS_EPOCH_AMOUNT` in USDC (default
 * 5). No retry: each run spends real Sepolia ETH for gas.
 */

const AMOUNT = (process.env.E2E_DEPOSIT_ADDRESS_EPOCH_AMOUNT ?? '').trim() || '5';
const GUARDIAN_URL = getEnvironmentConfig().guardianUrl;

/**
 * The limits of the amount, in USDC. The fee limit of the test document is 1 USD, and the wallet refuses an amount
 * that is not above it. The upper limit stops a typing error that asks the test solver for a large delivery.
 */
const MIN_AMOUNT = '2';
const MAX_AMOUNT = '50';
/**
 * How many times the spec types the amount before a missing quote fails it. After an idle time the Epoch testnet
 * allocator failed its first one to three quote requests and then answered normally (seen on 2026-12-05), and the
 * wallet asks again only when the amount changes.
 */
const QUOTE_ATTEMPTS = 5;
/** The gas that the preflight keeps for the mint and the relay batch, which the same key sends. */
const PREFLIGHT_GAS = 200_000n + 800_000n;
/** The Epoch solver delivers in minutes. The limit gives room for a slow solver. */
const MIDEN_ARRIVAL_TIMEOUT_MS = 20 * 60_000;
const BASE_TIMEOUT_MS = 25 * 60_000;

test.describe.configure({ mode: 'serial', retries: 0 });
test.setTimeout(BASE_TIMEOUT_MS + MIDEN_ARRIVAL_TIMEOUT_MS);

test('Epoch USDC through the deposit address: a relayed EIP-7702 deposit to The Compact, delivered on Miden', async ({
  walletA,
  midenCli,
  depositAddress,
  servedDepositDocument
}) => {
  const { relay, origin, sepolia: chain, funder } = depositAddress;
  if (funder === null) throw new Error(`${SUITE_KEY_VARIABLE} is not set: this spec funds a real Sepolia deposit`);
  const token = sepoliaEpochRoute(servedDepositDocument).tokenAddress;
  if (!/^\d+(\.\d{1,18})?$/.test(AMOUNT)) {
    throw new Error(`E2E_DEPOSIT_ADDRESS_EPOCH_AMOUNT is not a USDC amount: ${AMOUNT}`);
  }
  const decimals = await chain.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' });
  const typed = parseUnits(AMOUNT, decimals);
  if (typed < parseUnits(MIN_AMOUNT, decimals) || typed > parseUnits(MAX_AMOUNT, decimals)) {
    throw new Error(`E2E_DEPOSIT_ADDRESS_EPOCH_AMOUNT must be from ${MIN_AMOUNT} to ${MAX_AMOUNT} USDC`);
  }
  const balanceOf = (owner: Address): Promise<bigint> =>
    chain.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] });

  // Preflight, before the wallet spends time: the suite key pays the gas of the mint and of the relay batch.
  const fees = await chain.estimateFeesPerGas();
  const need = PREFLIGHT_GAS * fees.maxFeePerGas * 2n;
  const held = await chain.getBalance({ address: funder.address });
  // The run report: each address and transaction goes to the log with its explorer link, before the step that can fail.
  reportFact('Funder and relayer account', funder.address, sepoliaAddressUrl(funder.address));
  reportFact('Funder balance', `${formatEther(held)} Sepolia ETH`);
  reportFact('Epoch test USDC contract', token, sepoliaAddressUrl(token));
  if (held < need) {
    throw new Error(
      `The suite key's account ${funder.address} holds ${formatEther(held)} Sepolia ETH; ` +
        `the gas of the mint and the relay batch needs about ${formatEther(need)}. Fund the account, then dispatch again.`
    );
  }

  const { address: midenAddress } = await walletA.createGuardianWallet(GUARDIAN_URL);
  expectRelayOrigin(walletA, origin);
  reportFact('Miden account', midenAddress, midenTestnetAccountUrl(midenAddress));

  // The UI: the Epoch USDC of Sepolia, the typed amount, the review, and the address step.
  const page = await openDepositPage(walletA);
  const relayAddress = await relayAddressOf(page);
  reportFact('Deposit address', relayAddress, sepoliaAddressUrl(relayAddress));
  reportFact('Deposit amount', `${AMOUNT} test USDC`);
  await chooseDepositToken(page, `${SEPOLIA_CHAIN_ID}:EPOCH_${EPOCH_USDC_KEY}`);
  await reviewAndShowAddress(page, AMOUNT, QUOTE_ATTEMPTS);
  expect(await shownDepositAddress(page), 'the page shows another address than the account relay address').toBe(
    relayAddress
  );
  expect(await balanceOf(relayAddress), 'the new deposit address already holds the token').toBe(0n);

  // Fund the address: mint exactly the typed amount into it, and wait for the receipt before the relay can act.
  const fundingHash = await funder.mintTestToken(token, relayAddress, typed);
  reportFact('Funding transaction (mint)', fundingHash, sepoliaTxUrl(fundingHash));
  const funding = await chain.waitForTransactionReceipt({ hash: fundingHash, timeout: 10 * 60_000 });
  expect(funding.status, `the mint ${fundingHash} reverted`).toBe('success');

  // The wallet sees the funds, quotes again, and the relay sends the batch. The row gets the hash of the batch only
  // after the batch is mined and the allocator accepted the deposit.
  await expect(page.getByTestId('deposit-processing')).toBeVisible({ timeout: ARRIVAL_TIMEOUT_MS });
  const relayed: { rowId?: string; txHash?: Hash } = {};
  await expect
    .poll(
      async () => {
        const [row] = await relayReceiveRows(page, relayAddress, SEPOLIA_CHAIN_ID);
        if (row === undefined) return false;
        const current = await bridgeReceiveState(walletA, row.id);
        if (current.phase === 'failed') throw new Error(`The Epoch deposit failed: ${current.error ?? 'no reason'}`);
        if (row.evmTxHash === undefined || !isHash(row.evmTxHash)) return false;
        relayed.rowId = row.id;
        relayed.txHash = row.evmTxHash;
        return true;
      },
      { timeout: ARRIVAL_TIMEOUT_MS, intervals: [2_000] }
    )
    .toBe(true);
  const { rowId, txHash: relayTxHash } = relayed;
  if (rowId === undefined || relayTxHash === undefined) throw new Error('The Epoch row has no relay transaction');
  reportFact('Relay transaction', relayTxHash, sepoliaTxUrl(relayTxHash));

  // The relay transaction on Sepolia: an EIP-7702 Calibur batch on the deposit address that succeeded.
  const transaction = await chain.getTransaction({ hash: relayTxHash });
  const receipt = await chain.waitForTransactionReceipt({ hash: relayTxHash, timeout: 5 * 60_000 });
  expect(receipt.status, `the relay transaction ${relayTxHash} reverted`).toBe('success');
  expect(transaction.type, 'the relay transaction is not an EIP-7702 transaction').toBe('eip7702');
  expect(transaction.to?.toLowerCase()).toBe(relayAddress);
  expect(transaction.from.toLowerCase()).toBe(relay.executor);

  // The money. The wallet asks the Epoch allocator for a forward quote of the amount at the address less the relay
  // fee, so the deposit is exactly that amount. All of the typed amount is the deposit and the fee, and nothing stays
  // at the deposit address.
  const facts = relayedBatchFacts({
    input: transaction.input,
    logs: receipt.logs,
    relayAddress,
    token,
    feeRecipient: relay.executor
  });
  const residue = await balanceOf(relayAddress);
  reportFact('Relay fee', `${formatUnits(facts.fee, decimals)} test USDC`);
  reportFact('Deposited amount', `${formatUnits(facts.bridged, decimals)} test USDC`);
  reportFact('Left at the deposit address', `${formatUnits(residue, decimals)} test USDC`);
  // The same check as the AggLayer spec: a fee was paid, nothing stays at the address, and the deposit is the typed
  // amount less the fee. A fee below the typed amount then means that the batch deposited an amount.
  expect(
    depositAddressMoneyProblems({ mode: 'deduct', typed, fee: facts.fee, bridged: facts.bridged, residue })
  ).toEqual([]);
  expect(facts.fee, 'the relay fee took all of the typed amount').toBeLessThan(typed);

  // The deposit is one transfer of the token out of the deposit address that is not the fee. Its target is The
  // Compact, which holds the deposit for the allocator.
  const deposits = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs }).filter(
    log =>
      log.address.toLowerCase() === token.toLowerCase() &&
      log.args.from.toLowerCase() === relayAddress &&
      log.args.to.toLowerCase() !== relay.executor
  );
  expect(deposits, 'the batch has no single deposit transfer').toHaveLength(1);
  const [deposit] = deposits;
  if (deposit === undefined) throw new Error('No deposit transfer');
  expect(deposit.args.value).toBe(facts.bridged);
  reportFact('The Compact (deposit target)', deposit.args.to, sepoliaAddressUrl(deposit.args.to));

  // The page still shows the processing view, and the row is the relayed Epoch receive.
  await expect(page.getByTestId('deposit-processing')).toBeVisible();
  const state = await bridgeReceiveState(walletA, rowId);
  expect(state.found, `the row ${rowId} is not a bridged receive`).toBe(true);
  expect(state.phase).not.toBe('failed');

  // The arrival: the Epoch solver sends the note to the account on Miden, and the wallet claims it (the claim pays a
  // Miden fee). The spec does not end before the row is `received`.
  await waitForArrivalOnMiden({
    wallet: walletA,
    midenCli,
    midenAddress,
    rowId,
    timeoutMs: MIDEN_ARRIVAL_TIMEOUT_MS
  });
});
