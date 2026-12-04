import { type Address, formatEther, parseEther, zeroAddress } from 'viem';

import { getEnvironmentConfig } from '../../config/environments';
import { expect, SEPOLIA_CHAIN_ID, test } from '../../fixtures/testnet-deposit-address';
import { bridgeReceiveState } from '../../helpers/bridge';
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
  readRelayJob,
  relayAddressOf,
  reviewAndShowAddress,
  waitForRelayedReceive
} from '../../helpers/deposit-address-ui';
import { ensureFeeFunded } from '../../helpers/fee-funding';
import { depositAddressMoneyProblems, relayedBatchFacts } from '../../helpers/mainnet-deposit-address-plan';
import { shownDepositAddress } from '../../helpers/mainnet-deposit-address-ui';
import {
  aggLayerBridgeEvents,
  aggLayerDestinationOf,
  sepoliaAggLayerRoute,
  SUITE_KEY_VARIABLE,
  TESTNET_AGGLAYER_MIDEN_NETWORK_ID
} from '../../helpers/testnet-deposit-address-config';

/**
 * Deposit-address form, AggLayer route, on Miden testnet and Ethereum Sepolia: the suite key pays native Sepolia ETH
 * into the account's relay deposit address; the local relay Worker sends one EIP-7702 batch (Calibur `execute`) that
 * pays the relay fee to the executor (`deduct` mode) and calls `bridgeAsset` on the Sepolia AggLayer bridge for the
 * account on Miden. The spec checks the batch and the bridge event on Sepolia, and the wallet's processing view and
 * row.
 *
 * Then it waits for the deposit to arrive on Miden: AggLayer claims the deposit to the Miden bridge account, which
 * sends the note, and the wallet claims it. The spec ends only when the row is `received`. This part depends on
 * external AggLayer infrastructure; the wallet shows "About 30 minutes", and the spec allows 60.
 *
 * The amount is `E2E_DEPOSIT_ADDRESS_AMOUNT` in ETH (default 0.005). No retry: each run spends real Sepolia ETH.
 */

const AMOUNT = (process.env.E2E_DEPOSIT_ADDRESS_AMOUNT ?? '').trim() || '0.005';
const GUARDIAN_URL = getEnvironmentConfig().guardianUrl;

/** A typing error in the dispatch input must not spend much of the key's Sepolia ETH. */
const MAX_AMOUNT = parseEther('0.05');
/** The gas that the preflight keeps for the funding transfer and the relay batch, which the same key sends. */
const PREFLIGHT_GAS = 21_000n + 600_000n;
/** AggLayer needs Sepolia finality and its own claim before the note reaches Miden. */
const MIDEN_ARRIVAL_TIMEOUT_MS = 60 * 60_000;
const ARRIVAL_POLL_MS = 30_000;
const BASE_TIMEOUT_MS = 25 * 60_000;

test.describe.configure({ mode: 'serial', retries: 0 });
test.setTimeout(BASE_TIMEOUT_MS + MIDEN_ARRIVAL_TIMEOUT_MS);

test('ETH through the deposit address: a relayed EIP-7702 bridgeAsset to the account on Miden, less the exact fee', async ({
  walletA,
  midenCli,
  depositAddress,
  servedDepositDocument
}) => {
  const { relay, origin, sepolia: chain, funder } = depositAddress;
  if (funder === null) throw new Error(`${SUITE_KEY_VARIABLE} is not set: this spec funds a real Sepolia deposit`);
  const bridge = sepoliaAggLayerRoute(servedDepositDocument);
  if (!/^\d+(\.\d{1,18})?$/.test(AMOUNT)) throw new Error(`E2E_DEPOSIT_ADDRESS_AMOUNT is not an ETH amount: ${AMOUNT}`);
  const typed = parseEther(AMOUNT);
  if (typed <= 0n || typed > MAX_AMOUNT) {
    throw new Error(`E2E_DEPOSIT_ADDRESS_AMOUNT must be above 0 and at most ${formatEther(MAX_AMOUNT)} ETH`);
  }

  // Preflight, before the wallet spends time: the suite key pays the deposit and the gas of both transactions.
  const fees = await chain.estimateFeesPerGas();
  const need = typed + PREFLIGHT_GAS * fees.maxFeePerGas * 2n;
  const held = await chain.getBalance({ address: funder.address });
  // The run report: each address and transaction goes to the log with its explorer link, before the step that can fail.
  reportFact('Funder and relayer account', funder.address, sepoliaAddressUrl(funder.address));
  reportFact('Funder balance', `${formatEther(held)} Sepolia ETH`);
  reportFact('AggLayer bridge contract', bridge.contractAddress, sepoliaAddressUrl(bridge.contractAddress));
  if (held < need) {
    throw new Error(
      `The suite key's account ${funder.address} holds ${formatEther(held)} Sepolia ETH; ` +
        `a deposit of ${AMOUNT} ETH and its gas need about ${formatEther(need)}. Fund the account, then dispatch again.`
    );
  }

  const { address: midenAddress } = await walletA.createGuardianWallet(GUARDIAN_URL);
  expectRelayOrigin(walletA, origin);
  reportFact('Miden account', midenAddress, midenTestnetAccountUrl(midenAddress));

  // The UI: Sepolia ETH, the typed amount, the review, and the address step.
  const page = await openDepositPage(walletA);
  const relayAddress = await relayAddressOf(page);
  reportFact('Deposit address', relayAddress, sepoliaAddressUrl(relayAddress));
  reportFact('Deposit amount', `${AMOUNT} Sepolia ETH`);
  await chooseDepositToken(page, `${SEPOLIA_CHAIN_ID}:ETH`);
  await reviewAndShowAddress(page, AMOUNT);
  expect(await shownDepositAddress(page), 'the page shows another address than the account relay address').toBe(
    relayAddress
  );
  expect(await chain.getBalance({ address: relayAddress }), 'the new deposit address already holds ETH').toBe(0n);

  // Fund the address and wait for the receipt before the relay can act.
  const fundingHash = await funder.sendEth(relayAddress, typed);
  reportFact('Funding transaction', fundingHash, sepoliaTxUrl(fundingHash));
  const funding = await chain.waitForTransactionReceipt({ hash: fundingHash, timeout: 10 * 60_000 });
  expect(funding.status, `the funding transfer ${fundingHash} reverted`).toBe('success');

  // The wallet sees the funds, the relay sends the batch, and the row moves past the relay.
  await expect(page.getByTestId('deposit-processing')).toBeVisible({ timeout: ARRIVAL_TIMEOUT_MS });
  const row = await waitForRelayedReceive(
    page,
    current => current.phase === 'delivering' || current.phase === 'ready' || current.phase === 'received',
    ARRIVAL_TIMEOUT_MS
  );
  if (row.relayJobId === undefined) throw new Error('The relayed row has no relay job');
  const job = await readRelayJob(relay.baseUrl, origin, SEPOLIA_CHAIN_ID, row.relayJobId);
  reportFact('Relay job', `${job.id} (${job.state})`);
  reportFact('Relay transaction', job.txHash, sepoliaTxUrl(job.txHash));
  expect(job.state, `relay job ${job.id}`).toBe('succeeded');

  // The relay transaction on Sepolia: an EIP-7702 Calibur batch on the deposit address that succeeded.
  const transaction = await chain.getTransaction({ hash: job.txHash });
  const receipt = await chain.waitForTransactionReceipt({ hash: job.txHash, timeout: 5 * 60_000 });
  expect(receipt.status, `the relay transaction ${job.txHash} reverted`).toBe('success');
  expect(transaction.type, 'the relay transaction is not an EIP-7702 transaction').toBe('eip7702');
  expect(transaction.to?.toLowerCase()).toBe(relayAddress);
  expect(transaction.from.toLowerCase()).toBe(relay.executor);

  // The money: the typed amount less the signed fee went to the bridge, the fee to the executor, nothing stayed.
  const facts = relayedBatchFacts({
    input: transaction.input,
    logs: receipt.logs,
    relayAddress,
    token: zeroAddress,
    feeRecipient: relay.executor
  });
  const residue = await chain.getBalance({ address: relayAddress });
  reportFact('Relay fee', `${formatEther(facts.fee)} Sepolia ETH`);
  reportFact('Bridged amount', `${formatEther(facts.bridged)} Sepolia ETH`);
  reportFact('Left at the deposit address', `${formatEther(residue)} Sepolia ETH`);
  expect(
    depositAddressMoneyProblems({ mode: 'deduct', typed, fee: facts.fee, bridged: facts.bridged, residue })
  ).toEqual([]);

  // The bridge event: native ETH for the account on Miden testnet, of the bridged amount.
  const events = aggLayerBridgeEvents(receipt.logs, bridge.contractAddress);
  expect(events, 'the bridge contract emitted no single BridgeEvent in the relay transaction').toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('No BridgeEvent');
  reportFact(
    'AggLayer bridge event',
    `deposit count ${event.depositCount}, network ${event.destinationNetwork}, to ${event.destinationAddress}`
  );
  const expectedDestination: Address = aggLayerDestinationOf(midenAddress);
  expect({
    leafType: event.leafType,
    originNetwork: event.originNetwork,
    originAddress: event.originAddress.toLowerCase(),
    destinationNetwork: event.destinationNetwork,
    destinationAddress: event.destinationAddress.toLowerCase(),
    amount: event.amount
  }).toEqual({
    leafType: 0,
    originNetwork: 0,
    originAddress: zeroAddress,
    destinationNetwork: TESTNET_AGGLAYER_MIDEN_NETWORK_ID,
    destinationAddress: expectedDestination,
    amount: typed - facts.fee
  });

  // The page still shows the processing view, and the row is the relayed AggLayer receive.
  await expect(page.getByTestId('deposit-processing')).toBeVisible();
  const state = await bridgeReceiveState(walletA, row.id);
  expect(state.found, `the row ${row.id} is not a bridged receive`).toBe(true);
  expect(state.phase).not.toBe('failed');

  // The arrival: the note reaches the account on Miden, and the wallet claims it (the claim pays a Miden fee). The
  // spec does not end before the row is `received`.
  await ensureFeeFunded(midenCli, walletA, midenAddress);
  const waitStart = Date.now();
  const deadline = waitStart + MIDEN_ARRIVAL_TIMEOUT_MS;
  const minutesWaited = (): string => ((Date.now() - waitStart) / 60_000).toFixed(1);
  let phase = state.phase;
  reportFact('Row phase after the relay', phase ?? 'none');
  while (phase !== 'received' && Date.now() < deadline) {
    await walletA.triggerSync(true);
    await walletA.claimAllNotes().catch(() => {
      // No note yet; the row read below decides.
    });
    const current = await bridgeReceiveState(walletA, row.id);
    if (current.phase === 'failed') throw new Error(`The bridged receive failed: ${current.error ?? 'no reason'}`);
    if (current.phase !== phase) {
      reportFact('Row phase', `${current.phase ?? 'none'} after ${minutesWaited()} minutes`);
    }
    phase = current.phase;
    // A poll spacer for the external AggLayer delivery; the loop reads the row again.
    if (phase !== 'received') await page.waitForTimeout(ARRIVAL_POLL_MS);
  }
  expect(phase, `the deposit did not arrive on Miden in ${MIDEN_ARRIVAL_TIMEOUT_MS / 60_000} minutes`).toBe('received');
  reportFact('Arrived on Miden', `after ${minutesWaited()} minutes`, midenTestnetAccountUrl(midenAddress));
});
