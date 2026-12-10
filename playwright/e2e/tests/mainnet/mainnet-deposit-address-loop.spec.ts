import type { Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatUnits, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { parseRelayAccount, parseRelayEstimate, parseRelayService } from '../../../../src/lib/evm-relay/parse';
import type { RelayService } from '../../../../src/lib/evm-relay/types';
import { parseBridgeConfig } from '../../../../src/lib/remote-config/schema';
import { expect, test } from '../../fixtures/two-wallets';
import { bridgeReceiveState } from '../../helpers/bridge';
import { AGGLAYER_BRIDGE, mainnetEvmKey, openPlainAccount } from '../../helpers/mainnet-bridge-run';
import { CEDAR_ROLLUP_ID } from '../../helpers/mainnet-bridge-sources';
import { chargeLeg, depositAddressAllowance, worstCaseLegLoss } from '../../helpers/mainnet-deposit-address-budget';
import {
  authorizeDepositLeg,
  blocksSpending,
  carryDepositAddressCheckpoint,
  DEPOSIT_ADDRESS_CHECKPOINT_PATH,
  fundedDisposition,
  fundingDisposition,
  fundingGate,
  loadDepositAddressCheckpoint,
  saveDepositAddressCheckpoint,
  unsettledLegs,
  updateDepositLeg,
  type DepositAddressCheckpoint,
  type DepositLegState
} from '../../helpers/mainnet-deposit-address-checkpoint';
import { readMainnetRelayGate } from '../../helpers/mainnet-deposit-address-config';
import {
  broadcastFunding,
  chainAccess,
  readExpectedGasPrice,
  readNonces,
  readReceiptStatus,
  readRelayTransaction,
  readTokenBalance,
  relayGet,
  relayPost,
  signFunding,
  type ChainAccess
} from '../../helpers/mainnet-deposit-address-evm';
import {
  agglayerEstimateBody,
  depositAddressMoneyProblems,
  legSampleIdentities,
  nativeFeeCapAnalysis,
  parseRelayHealth,
  planDepositAddressLegs,
  pollRelayedArrivals,
  relayedBatchFacts,
  relayFeeCapMicros,
  relayFeeCheckApplies,
  relayFeeVerdict,
  type DepositAddressLeg,
  type RelayFeeVerdict
} from '../../helpers/mainnet-deposit-address-plan';
import {
  depositAddressNightMarkdown,
  type DepositAddressFeeCapReport,
  type DepositAddressNight,
  type DepositAddressNightLeg
} from '../../helpers/mainnet-deposit-address-summary';
import {
  currentAccountPublicKey,
  currentRelayAddress,
  openDepositAddressForm,
  relayReceiveRows,
  reviewDepositAddressLeg,
  shownDepositAddress,
  storedPendingDeposits,
  vaultHolding,
  waitForDepositStart
} from '../../helpers/mainnet-deposit-address-ui';
import { awaitMainnetLoopAuthorization } from '../../helpers/mainnet-loop-authorization';
import type { PortfolioSample } from '../../helpers/mainnet-loop-budget';
import { fetchMainnetOneClickUsdPrices } from '../../helpers/mainnet-one-click-prices';

// One night: one inbound leg (EVM to Miden) of each relay route through the wallet's deposit-address form. The job's
// EVM key sends the typed amount to the account's relay address, the wallet sees it arrive and the relay runs the
// bridge. A leg that an earlier night left is finished first: the wallet cannot return funds without the bridge.
test.use({ injectFeeFaucet: false });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet deposit-address loop');
test.skip(!process.env.E2E_MAINNET_EVM_KEY, 'E2E_MAINNET_EVM_KEY is unset');
test.skip(!process.env.E2E_MAINNET_RELAY_BASE_URL, 'E2E_MAINNET_RELAY_BASE_URL is unset: the job is gated off');

/**
 * Account import and note claims (12), recovery (30), three legs (3 × 12), the arrivals (35) and margin (17). The job
 * allows 150 minutes, which leaves 20 for setup on ubuntu-latest, a cold CLI build included.
 */
const TEST_MS = 130 * 60_000;
/**
 * The wallet reads the relay address every 10 seconds; the batch then needs a quote, a signature and a block. With
 * the batch wait it stays below the 1100 seconds that the workflow waits for the next funding record.
 */
const START_MS = 6 * 60_000;
/** The wallet writes the relayed batch on its receive row once the relay reports it mined. */
const BATCH_MS = 6 * 60_000;
/** The arrival on Miden of every relayed leg, shared: AggLayer takes about 20 minutes after L1 finality. */
const ARRIVAL_MS = 35 * 60_000;
const POLL_MS = 30_000;
const OUTPUT_DIR = process.env.E2E_PLAYWRIGHT_OUTPUT_DIR ?? 'test-results';
const CHECKPOINT = DEPOSIT_ADDRESS_CHECKPOINT_PATH;
const RUN_ID = process.env.GITHUB_RUN_ID ?? '0';
const PRICE_IDS = { USDC: 'usd-coin', ETH: 'ethereum' };
/** The Miden symbol of each route's arrival. */
const MIDEN_SYMBOL = { usdcx: 'USDCx', epoch: 'USDCx', agglayer: 'ETH' };
/** The outcomes that fail the night. A refused relay fee is its own outcome and does not. */
const FAILURES = new Set(['wallet-failure', 'relay-reverted', 'arrival-unobserved', 'funding transfer still pending']);

const night: DepositAddressNight = { legs: [] };

/** Each step is written as it happens, so a run that times out still says how far it got. */
function record(patch: Partial<DepositAddressNight> = {}): void {
  Object.assign(night, patch);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(OUTPUT_DIR, 'deposit-address-night.json'), `${JSON.stringify(night, null, 2)}\n`);
  writeFileSync(join(OUTPUT_DIR, 'deposit-address-night.md'), depositAddressNightMarkdown(night));
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

async function relayBody(baseUrl: string, path: string): Promise<unknown> {
  const answer = await relayGet(baseUrl, path);
  if (answer.status !== 200) throw new Error(`The relay ${path} answered ${answer.status}`);
  return answer.body;
}

/** The USD price of one whole USDC and one whole ETH, micro-USD. */
async function readPrices(): Promise<{ USDC: bigint; ETH: bigint }> {
  const read = await fetchMainnetOneClickUsdPrices([PRICE_IDS.USDC, PRICE_IDS.ETH]);
  const usdc = read.usdMicrosById[PRICE_IDS.USDC];
  const eth = read.usdMicrosById[PRICE_IDS.ETH];
  if (usdc === undefined || eth === undefined) throw new Error('No USD price of USDC or ETH');
  return { USDC: usdc, ETH: eth };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** The night's verdict, from the earliest reason that applies. */
function nightOutcome(blocked: number, legs: readonly DepositAddressNightLeg[]): string {
  if (blocked > 0) return 'recovery only: an earlier leg still holds funds';
  if (legs.some(leg => FAILURES.has(leg.outcome) || (leg.problems ?? []).length > 0)) return 'failed';
  const forward = legs.filter(leg => leg.kind === 'forward');
  if (forward.every(leg => leg.outcome === 'skipped')) return 'skipped';
  if (legs.some(leg => leg.outcome === 'relay-fee-refused')) return 'passed with a refused relay fee';
  return 'passed';
}

test('bridges one inbound leg of each relay route through the deposit address', async ({ walletA }) => {
  test.setTimeout(TEST_MS);
  const signal = AbortSignal.timeout(TEST_MS - 120_000);
  const gate = readMainnetRelayGate(process.env);
  const allowance = depositAddressAllowance(process.env.MAINNET_DEPOSIT_ADDRESS_LOSS_BUDGET_USD_MICROS);
  record({ allowanceUsdMicros: allowance.toString() });

  // The relay and the served document, before any spend.
  const health = parseRelayHealth(await relayBody(gate.baseUrl, '/healthz'));
  const relay: RelayService = parseRelayService(await relayBody(gate.baseUrl, '/v1/chains'));
  record({ relay: { revision: health.revision, mode: relay.mode, chains: relay.chains } });
  const served = await fetch(`${process.env.MIDEN_REMOTE_CONFIG_URL ?? ''}/mainnet.json`, {
    signal: AbortSignal.timeout(15_000)
  });
  const config = parseBridgeConfig(await served.json(), 'mainnet');
  if (config === null) throw new Error('The wallet refuses the served mainnet document');
  if (config.relay?.baseUrl !== gate.baseUrl || config.deposit?.defaultMode !== 'deposit-address') {
    throw new Error('The served document does not carry the deposit-address overlay');
  }
  const plan = planDepositAddressLegs(config, relay, gate.executor);
  record({ skipped: [...plan.skipped] });
  const feeRecipient = gate.feeRecipient ?? relay.executor;

  // The wallet and the record of the earlier nights.
  const { address: account } = await openPlainAccount(walletA);
  const page = walletA.page;
  const relayAddress = await currentRelayAddress(page);
  const publicKey = await currentAccountPublicKey(page);
  const key = mainnetEvmKey();
  const funder = privateKeyToAccount(key).address.toLowerCase();
  let checkpoint: DepositAddressCheckpoint = carryDepositAddressCheckpoint(loadDepositAddressCheckpoint(CHECKPOINT), {
    runId: RUN_ID,
    account,
    relayAddress,
    funder
  });
  const save = (next: DepositAddressCheckpoint) => {
    checkpoint = next;
    saveDepositAddressCheckpoint(CHECKPOINT, next);
  };
  const legOf = (hash: string): DepositLegState => {
    const found = checkpoint.legs.find(leg => leg.funding.hash === hash);
    if (found === undefined) throw new Error('The leg is not in the record');
    return found;
  };
  save(checkpoint);
  /** The receive row of each leg that reached the relay tonight, by funding hash. */
  const receiveRows = new Map<string, string>();

  /**
   * The fee-limit analysis of an AggLayer batch on Ethereum: the relay's estimate of the batch (its quote gas and
   * fee), the expected gas price and the price of ETH, against the 0.50 USD limit, and the gas price above which the
   * limit refuses this gas.
   */
  const agglayerFeeCheck = async (
    chainId: number
  ): Promise<{ verdict: RelayFeeVerdict; report: DepositAddressFeeCapReport }> => {
    const capMicros = relayFeeCapMicros(chainId);
    const { needsAuthorization: authorization } = parseRelayAccount(
      await relayBody(gate.baseUrl, `/v1/account?chainId=${chainId}&address=${relayAddress}`)
    );
    const estimate = await relayPost(
      gate.baseUrl,
      '/v1/estimate',
      agglayerEstimateBody({
        chainId,
        relayAddress,
        bridge: AGGLAYER_BRIDGE,
        rollupId: CEDAR_ROLLUP_ID,
        destination: relayAddress,
        amount: 1n,
        authorization
      })
    );
    if (estimate.status !== 200) throw new Error(`The relay /v1/estimate answered ${estimate.status}`);
    const { fee, gas } = parseRelayEstimate(estimate.body);
    const [gasPriceWei, prices] = await Promise.all([readExpectedGasPrice(chainAccess(chainId)), readPrices()]);
    const limit = nativeFeeCapAnalysis({ gas, gasPriceWei, nativeUsdMicros: prices.ETH, capMicros });
    const quoted = relayFeeVerdict({ fee, decimals: 18, usdMicros: prices.ETH, capMicros });
    return {
      verdict: quoted.verdict,
      report: {
        gas: gas.toString(),
        gasPriceWei: gasPriceWei.toString(),
        refusalGasPriceWei: limit.refusalGasPriceWei.toString(),
        feeUsdMicros: quoted.feeUsdMicros.toString(),
        capMicros: capMicros.toString(),
        verdict: `${quoted.verdict}, ${authorization ? 'first batch with the 7702 authorization' : 'delegated'}`
      }
    };
  };

  /** The newest receive row of the relay address on the chain that no earlier leg of tonight took. */
  const waitForBatchRow = async (chainId: number) => {
    const until = Date.now() + BATCH_MS;
    const taken = new Set(receiveRows.values());
    for (;;) {
      const row = (await relayReceiveRows(page, relayAddress, chainId)).find(
        item => item.evmTxHash !== undefined && !taken.has(item.id)
      );
      if (row !== undefined || Date.now() >= until) return row;
      await sleep(5_000);
    }
  };

  /**
   * Drives the wallet from the address step to the relayed batch, and checks the money facts of the batch. `typed` is
   * what the form asked for. The leg stays `funded`, with its outcome, when no batch comes.
   */
  const finishOnWallet = async (
    form: Page,
    hash: string,
    access: ChainAccess,
    typed: bigint,
    entry: DepositAddressNightLeg
  ): Promise<void> => {
    const state = legOf(hash);
    const shown = await waitForDepositStart(form, START_MS);
    const row = shown === 'processing' || shown === 'success' ? await waitForBatchRow(state.chainId) : undefined;
    if (row?.evmTxHash === undefined) {
      const left = await readTokenBalance(access, state.token.address, relayAddress);
      // A refused fee leaves the funds at the address with no batch. On Ethereum the job asks for the fee again;
      // elsewhere the screen cannot tell a refused fee from another failure.
      let refused = false;
      if (shown === 'failed' && left >= typed && relayFeeCheckApplies(state.route, relay.mode)) {
        refused = await agglayerFeeCheck(state.chainId).then(
          check => check.verdict !== 'within',
          () => false
        );
      }
      const outcome = refused ? 'relay-fee-refused' : 'wallet-failure';
      save(updateDepositLeg(checkpoint, hash, { outcome }));
      entry.outcome = outcome;
      entry.residueBaseUnits = left.toString();
      if (!refused) entry.problems = [`the address step shows ${shown} and no relayed batch`];
      record();
      return;
    }
    const batch = await readRelayTransaction(access, row.evmTxHash);
    const residue = await readTokenBalance(access, state.token.address, relayAddress);
    entry.relayTxHash = row.evmTxHash;
    entry.residueBaseUnits = residue.toString();
    if (batch.status !== 'success') {
      save(updateDepositLeg(checkpoint, hash, { outcome: 'relay-reverted' }));
      entry.outcome = 'relay-reverted';
      record();
      return;
    }
    const problems: string[] = [];
    if (batch.to.toLowerCase() !== relayAddress) problems.push('the batch is not a call of the relay address');
    let fee = 0n;
    let bridged = 0n;
    try {
      const facts = relayedBatchFacts({
        input: batch.input,
        logs: batch.logs,
        relayAddress,
        token: state.token.address,
        feeRecipient
      });
      fee = facts.fee;
      bridged = facts.bridged;
      problems.push(...depositAddressMoneyProblems({ mode: relay.mode, typed, fee, bridged, residue }));
    } catch (error) {
      problems.push(`the batch does not read as a relay batch: ${message(error)}`);
    }
    save(
      updateDepositLeg(checkpoint, hash, {
        phase: 'relayed',
        relayTxHash: row.evmTxHash,
        feeBaseUnits: fee.toString(),
        bridgedBaseUnits: bridged.toString(),
        outcome: 'arrival-unobserved'
      })
    );
    receiveRows.set(hash, row.id);
    Object.assign(entry, {
      outcome: 'relayed',
      feeBaseUnits: fee.toString(),
      bridgedBaseUnits: bridged.toString(),
      problems
    });
    record();
  };

  // 1. Finish what earlier nights left. No new funding goes out while a leg can still hold funds.
  for (const open of unsettledLegs(checkpoint)) {
    const hash = open.funding.hash;
    const access = chainAccess(open.chainId);
    const entry: DepositAddressNightLeg = {
      route: open.route,
      chainId: open.chainId,
      symbol: open.token.symbol,
      amountText: open.amountText,
      kind: 'recover',
      outcome: open.outcome ?? open.phase,
      fundingHash: hash
    };
    night.legs.push(entry);
    record();
    if (legOf(hash).phase === 'funding-authorized') {
      // In this order: a transfer mined between the reads then has a receipt, and is not taken for a replaced one.
      const nonces = await readNonces(access, funder);
      const receipt = await readReceiptStatus(access, hash);
      const relayBalance = await readTokenBalance(access, open.token.address, relayAddress);
      // A second read: a lagging node of the public RPC can miss a mined receipt that another node has.
      const confirmReceipt = await readReceiptStatus(access, hash);
      const disposition = fundingDisposition({
        receipt,
        confirmReceipt,
        nonce: open.funding.nonce,
        latestNonce: nonces.latest,
        relayBalance,
        amount: BigInt(open.amountBaseUnits)
      });
      switch (disposition) {
        case 'pending':
          // The signed transfer can still be included until its nonce is used. Nothing settles it here: the night
          // names the nonce, and any transaction of the key at that nonce on that chain releases the leg.
          entry.outcome = 'funding transfer still pending';
          entry.problems = [
            `the funding transfer at nonce ${open.funding.nonce} on chain ${open.chainId} is not mined and its nonce is unused`
          ];
          record();
          continue;
        case 'unspent':
          save(updateDepositLeg(checkpoint, hash, { phase: 'unspent', outcome: 'unspent' }));
          entry.outcome = 'unspent';
          record();
          continue;
        case 'funded':
          save(updateDepositLeg(checkpoint, hash, { phase: 'funded' }));
          break;
      }
    }
    if (legOf(hash).phase === 'funded') {
      const balance = await readTokenBalance(access, open.token.address, relayAddress);
      switch (fundedDisposition(balance, BigInt(open.amountBaseUnits))) {
        case 'closed':
          // The funds left the address in an earlier run. A new browser profile has no row of that batch.
          save(updateDepositLeg(checkpoint, hash, { phase: 'complete', outcome: 'arrival-unobserved' }));
          entry.outcome = 'closed by an earlier run';
          record();
          continue;
        case 'finish':
        case 'finish-partial': {
          // Finish the bridge: the wallet has no other way to give the funds back. The form takes all that is there.
          const leg: DepositAddressLeg = {
            route: open.route,
            chainId: open.chainId,
            tokenKey: open.tokenKey,
            token: open.token,
            amountBaseUnits: balance,
            amountText: formatUnits(balance, open.token.decimals)
          };
          const form = await openDepositAddressForm(walletA);
          try {
            await reviewDepositAddressLeg(form, leg, leg.amountText);
            // A guard of the recovery, not a check of the run: the recovery stops before it signs for another address.
            const shown = await shownDepositAddress(form);
            if (shown !== relayAddress) {
              throw new Error(`The wallet shows the deposit address ${shown}, not the relay address ${relayAddress}`);
            }
            await finishOnWallet(form, hash, access, balance, entry);
          } finally {
            await form.close();
          }
          break;
        }
      }
    }
    if (legOf(hash).phase === 'relayed' && !receiveRows.has(hash)) {
      // An earlier night saw the batch; its arrival on Miden is in the balance and cannot be told apart now.
      const residue = await readTokenBalance(access, open.token.address, relayAddress);
      if (residue === 0n) {
        save(updateDepositLeg(checkpoint, hash, { phase: 'complete' }));
        entry.outcome = 'closed: relayed by an earlier run';
      } else {
        entry.problems = [`${residue} base units stay at the relay address after the batch`];
      }
      record();
    }
  }
  const blocked = checkpoint.legs.filter(blocksSpending);

  // 2. Tonight's legs, cheapest route first, one at a time.
  const prices = await readPrices();
  const priceOf = (symbol: string) => (symbol === 'ETH' ? prices.ETH : prices.USDC);
  const samples: Array<{
    sample: Omit<PortfolioSample, 'after'>;
    read: () => Promise<{ baseUnits: bigint; decimals: number }>;
  }> = [];
  const addSample = async (
    identity: string,
    usdMicros: bigint,
    read: () => Promise<{ baseUnits: bigint; decimals: number }>
  ) => {
    if (samples.some(item => item.sample.identity === identity)) return;
    const before = await read();
    samples.push({ sample: { identity, decimals: before.decimals, usdMicros, before: before.baseUnits }, read });
  };
  let reserved = 0n;
  for (const leg of blocked.length > 0 ? [] : plan.legs) {
    const access = chainAccess(leg.chainId);
    const entry: DepositAddressNightLeg = {
      route: leg.route,
      chainId: leg.chainId,
      symbol: leg.token.symbol,
      amountText: leg.amountText,
      kind: 'forward',
      outcome: 'planned'
    };
    night.legs.push(entry);
    record();
    const skip = (reason: string) => {
      entry.outcome = 'skipped';
      night.skipped = [...(night.skipped ?? []), { route: leg.route, reason }];
      record();
    };
    // First, before any other reason to skip: no unsettled leg is left, so a balance at the relay address is one that
    // no leg tracks, and the night fails on it.
    const residueBefore = await readTokenBalance(access, leg.token.address, relayAddress);
    if (residueBefore !== 0n) {
      entry.problems = [`${residueBefore} base units that no leg tracks are at the relay address`];
      skip('the relay address already holds the token');
      continue;
    }
    const worst = worstCaseLegLoss(leg.route, leg.chainId, relay.mode);
    if (worst > allowance - reserved) {
      skip('the loss allowance left does not cover the worst case of the leg');
      continue;
    }
    if (relayFeeCheckApplies(leg.route, relay.mode)) {
      try {
        const check = await agglayerFeeCheck(leg.chainId);
        entry.feeCap = check.report;
        if (check.verdict !== 'within') {
          // Named, not failed: the relay fee of tonight's batch is at or near the limit, so nothing is sent.
          entry.outcome = 'relay-fee-refused';
          record();
          continue;
        }
      } catch (error) {
        skip(`no fee-limit analysis: ${message(error)}`);
        continue;
      }
    }
    const nonces = await readNonces(access, funder);
    if (nonces.latest !== nonces.pending) {
      skip('the EVM key has a pending transaction on the chain');
      continue;
    }
    const funds = await readTokenBalance(access, leg.token.address, funder);
    if (funds < leg.amountBaseUnits) {
      skip('the EVM key holds less than the amount');
      continue;
    }

    // The wallet's review, then the address it shows and the pending deposit it stored.
    const form = await openDepositAddressForm(walletA);
    // The tab closes on every way out of the leg, the skips included: a tab left on the address step could take a
    // later leg's funds as its own.
    try {
      await reviewDepositAddressLeg(form, leg, leg.amountText);
      expect(await shownDepositAddress(form)).toBe(relayAddress);
      const pending = (await storedPendingDeposits(page, publicKey)).filter(
        item =>
          item.address === relayAddress &&
          item.chainId === leg.chainId &&
          item.route === leg.route &&
          item.tokenAddress === leg.token.address &&
          item.amountBaseUnits === leg.amountBaseUnits.toString()
      );
      expect(pending).toHaveLength(1);
      entry.feeReserveBaseUnits = pending[0]?.feeReserveBaseUnits;

      // The portfolio before the leg: the key's token and gas on the chain, and the account's holding on Miden.
      const native = leg.token.address === zeroAddress;
      const [tokenSample, gasSample] = legSampleIdentities(leg);
      await addSample(tokenSample, priceOf(leg.token.symbol), async () => ({
        baseUnits: await readTokenBalance(access, leg.token.address, funder),
        decimals: leg.token.decimals
      }));
      if (gasSample !== undefined) {
        await addSample(gasSample, prices.ETH, async () => ({
          baseUnits: await readTokenBalance(access, zeroAddress, funder),
          decimals: 18
        }));
      }
      const midenSymbol = MIDEN_SYMBOL[leg.route];
      await addSample(`miden:${midenSymbol.toLowerCase()}`, priceOf(leg.token.symbol), () =>
        vaultHolding(page, midenSymbol)
      );

      // Sign, record, upload the record, then send.
      const signed = await signFunding({
        access,
        key,
        token: leg.token.address,
        to: relayAddress,
        amount: leg.amountBaseUnits
      });
      const gas = await readTokenBalance(access, zeroAddress, funder);
      if (gas < signed.maxGasCost + (native ? leg.amountBaseUnits : 0n)) {
        skip('the EVM key holds too little native coin for the gas');
        continue;
      }
      save(
        authorizeDepositLeg(checkpoint, {
          route: leg.route,
          runId: RUN_ID,
          chainId: leg.chainId,
          tokenKey: leg.tokenKey,
          token: leg.token,
          amountBaseUnits: leg.amountBaseUnits.toString(),
          amountText: leg.amountText,
          funding: { nonce: signed.nonce, hash: signed.hash }
        })
      );
      reserved += worst;
      entry.fundingHash = signed.hash;
      record();
      await awaitMainnetLoopAuthorization(CHECKPOINT, fundingGate(CHECKPOINT, leg.route), signal);
      const status = await broadcastFunding(access, signed);
      if (status !== 'success') {
        save(updateDepositLeg(checkpoint, signed.hash, { phase: 'unspent', outcome: 'unspent' }));
        entry.outcome = 'skipped';
        entry.problems = ['the funding transfer reverted'];
        record();
        continue;
      }
      save(updateDepositLeg(checkpoint, signed.hash, { phase: 'funded' }));
      entry.outcome = 'funded';
      record();
      await finishOnWallet(form, signed.hash, access, leg.amountBaseUnits, entry);
    } finally {
      await form.close();
    }
    // A later leg can share this leg's token and relay address: it waits for this leg's batch.
    if (checkpoint.legs.some(blocksSpending)) break;
  }

  // No funding transfer follows: the workflow stops waiting for the funding records of the legs that did not run.
  writeFileSync(`${CHECKPOINT}.done.ready`, '', { mode: 0o600 });

  // 3. The arrival on Miden of every leg that reached the relay tonight.
  const arrivals = await pollRelayedArrivals(
    [...receiveRows.values()],
    { deadline: Date.now() + ARRIVAL_MS, pollMs: POLL_MS },
    {
      now: Date.now,
      sync: () => walletA.triggerSync(true),
      claim: () => walletA.claimAllNotes(),
      readRow: async rowId => {
        const { phase, error, displayMessage } = await bridgeReceiveState(walletA, rowId);
        return { phase, error: error ?? displayMessage };
      },
      sleep
    }
  );
  for (const [hash, rowId] of receiveRows) {
    const entry = night.legs.find(item => item.fundingHash === hash);
    const arrival = arrivals.get(rowId);
    if (arrival?.status === 'arrived') {
      save(updateDepositLeg(checkpoint, hash, { phase: 'complete', outcome: 'arrived' }));
      if (entry) entry.outcome = 'arrived';
    } else if (arrival?.status === 'failed') {
      // A failed receive row is the wallet's failure, which fails the night. The leg stays `relayed`: the batch moved
      // the funds, and the next night's recovery checks the relay address.
      save(updateDepositLeg(checkpoint, hash, { outcome: 'wallet-failure' }));
      if (entry) {
        entry.outcome = 'wallet-failure';
        entry.problems = [...(entry.problems ?? []), `the receive row failed: ${arrival.error ?? 'no message'}`];
      }
    } else if (entry) {
      entry.outcome = 'arrival-unobserved';
    }
    record();
  }

  // 4. The loss of the night, charged against the job's own allowance once every funded leg of tonight arrived. A
  //    recovered arrival would count as a gain, so a night that finished an earlier leg is not charged.
  const funded = night.legs.filter(item => item.fundingHash !== undefined && item.kind === 'forward');
  const recovered = night.legs.some(item => item.kind === 'recover' && receiveRows.has(item.fundingHash ?? ''));
  if (samples.length > 0 && !recovered && funded.every(item => item.outcome === 'arrived')) {
    const complete: PortfolioSample[] = [];
    for (const { sample, read } of samples) {
      const after = await read();
      const decimals = sample.decimals >= 0 ? sample.decimals : after.decimals;
      if (decimals >= 0) complete.push({ ...sample, decimals, after: after.baseUnits });
    }
    record({ spentUsdMicros: chargeLeg(allowance, complete).toString() });
  }

  const outcome = nightOutcome(blocked.length, night.legs);
  record({ outcome });
  expect(blocked.map(leg => `${leg.route} on ${leg.chainId}: ${leg.phase}`)).toEqual([]);
  expect(
    night.legs
      .filter(leg => FAILURES.has(leg.outcome) || (leg.problems ?? []).length > 0)
      .map(leg => `${leg.route}: ${leg.outcome} ${(leg.problems ?? []).join('; ')}`)
  ).toEqual([]);
  test.skip(outcome === 'skipped', 'no relay route was served or affordable tonight: nothing was spent');
});
