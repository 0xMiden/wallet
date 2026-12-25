import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAgglayerDepositClaimed, type AgglayerDeposit } from '../../../../src/lib/agglayer/status';
import { expect, test } from '../../fixtures/two-wallets';
import { vaultBalance } from '../../helpers/balance-truth';
import { bridgeOutSlow, readBridgedSendRows } from '../../helpers/bridge';
import { isOwnTransactionRow } from '../../helpers/history';
import {
  agglayerNightMarkdown,
  claimPaysExit,
  EXIT_WAIT_MS,
  exitCursor,
  exitStep,
  fetchIndexedDeposits,
  rejectUnreadableClaimHash,
  tonightsExit,
  type AgglayerNight
} from '../../helpers/mainnet-agglayer-exit';
import {
  AgglayerClaimNotSentError,
  AgglayerClaimPendingError,
  bridgeEthToMiden,
  claimAgglayerOnEthereum,
  isExitClaimedOnEthereum,
  isKeyIdleOnEthereum,
  readEthereumClaim,
  SELF_CLAIM_ATTEMPTS,
  shouldBroadcastClaim
} from '../../helpers/mainnet-bridge-evm';
import { agglayerShortfall, midenFeeReserve } from '../../helpers/mainnet-bridge-plan';
import { readAgglayerIndexerWithRetry } from '../../helpers/mainnet-bridge-read';
import {
  AGGLAYER_BRIDGE,
  AGGLAYER_INDEXER,
  isMainnetAgglayerConfigured,
  mainnetEvmKey,
  midenFeeProblem,
  openPlainAccount,
  readEthereumFunds
} from '../../helpers/mainnet-bridge-run';
import { AGGLAYER_LOOP_WEI, CEDAR_ROLLUP_ID, mainnetChain, mainnetRpc } from '../../helpers/mainnet-bridge-sources';
import { nightlyAmount, nightlyDuration, observeNightly, observedStage } from '../../reporting/nightly-observation';

// One night: ETH from Ethereum to the plain Miden account over AggLayer, then back. The exit takes 40 to 45 minutes to
// become claimable, so this runs in its own job after the main one, which shares the account and the Ethereum key.
test.use({ injectFeeFaucet: false });
test.skip(process.env.E2E_NETWORK !== 'mainnet', 'mainnet bridge loops');
test.skip(!process.env.E2E_MAINNET_EVM_KEY, 'E2E_MAINNET_EVM_KEY is unset');

/** The deposit lands on Miden after the L1 bridge's finality: about 18 minutes on 2026-10-24. */
const LANDING_MS = 1_500_000;
const BRIDGE_OUT_MS = 3 * 60_000;
const POLL_MS = 30_000;
/** The claim on Miden and the bridge-out. */
const MIDEN_TXS = 2n;
/** AGGLAYER_LOOP_WEI as the Send flow takes it: the same amount goes out as came in. */
const BRIDGE_OUT_ETH = '0.000001';
/**
 * Funding checks and note claims (12), the landing (25), the bridge-out (3), the full exit wait (120) and the claim
 * checks (5).
 * The job allows 185 minutes, which leaves 20 for setup on ubuntu-latest, a cold CLI build included.
 */
const TEST_MS = 165 * 60_000;
/** Time kept after the exit wait to verify a claim and write the summary before the test is cut off. */
const VERIFY_MS = 5 * 60_000;
const OUTPUT_DIR = process.env.E2E_PLAYWRIGHT_OUTPUT_DIR ?? 'test-results';

const night: AgglayerNight = {};

type AgglayerDepositOutcome =
  | { kind: 'history-before-wallet' | 'deadline-before-submit' }
  | { kind: 'finalized-revert'; hash: Hex; feeWei: string };

function writeAgglayerDepositOutcome(outcome: AgglayerDepositOutcome): void {
  const receipt = process.env.MAINNET_AGGLAYER_DEPOSIT_RECEIPT;
  if (!receipt) return;
  writeFileSync(
    receipt,
    JSON.stringify({
      run: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      source: process.env.GITHUB_SHA,
      ...outcome
    }),
    { flag: 'wx', mode: 0o600 }
  );
}

/** Each step is written as it happens, so a run that times out still says how far it got. */
function record(patch: Partial<AgglayerNight>): void {
  Object.assign(night, patch);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(OUTPUT_DIR, 'agglayer-night.json'), `${JSON.stringify(night, null, 2)}\n`);
  writeFileSync(join(OUTPUT_DIR, 'agglayer-night.md'), agglayerNightMarkdown(night));
}

type ClaimRead = Awaited<ReturnType<typeof readEthereumClaim>>;

const iso = (ms: number = Date.now()): string => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Three tries, ten seconds apart; the last failure is thrown. */
async function retried<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(10_000);
    }
  }
}

test('loops ETH from Ethereum to Miden and back over AggLayer', async ({ walletA }) => {
  const started = Date.now();
  test.setTimeout(TEST_MS);
  test.skip(!(await isMainnetAgglayerConfigured()), 'the mainnet config lists no AggLayer bridge on Ethereum');
  const signer = mainnetEvmKey();
  const evm = privateKeyToAccount(signer);
  const chain = mainnetChain(1);
  // The setup probe checks one page. Read the full history before opening the wallet.
  await fetchIndexedDeposits(AGGLAYER_INDEXER, evm.address, readAgglayerIndexerWithRetry).catch((error: unknown) => {
    writeAgglayerDepositOutcome({ kind: 'history-before-wallet' });
    throw error;
  });
  const { address } = await openPlainAccount(walletA);

  const problems: string[] = [];
  const fee = await midenFeeProblem(walletA, address, baseFee => midenFeeReserve(baseFee, 0n, MIDEN_TXS));
  if (fee) problems.push(fee);
  const funds = await readEthereumFunds(evm.address);
  const gas = agglayerShortfall({ address: evm.address, wei: funds.wei, maxFeePerGas: funds.maxFeePerGas });
  if (gas) problems.push(gas);
  if (problems.length > 0) {
    record({ outcome: 'refused to bridge: the accounts cannot cover two nights' });
    throw new Error(`refusing to bridge:\n${problems.join('\n')}`);
  }

  const provider = 'AggLayer';
  const deposit = observeNightly(test.info(), {
    key: 'agglayer-deposit',
    kind: 'bridge',
    surface: 'wallet_ui_and_helper',
    provider,
    sourceNetwork: 'Ethereum',
    destinationNetwork: 'Miden'
  });
  const withdrawal = observeNightly(test.info(), {
    key: 'agglayer-withdrawal',
    kind: 'bridge',
    surface: 'wallet_ui_and_helper',
    provider,
    sourceNetwork: 'Miden',
    destinationNetwork: 'Ethereum'
  });
  const target = { rollupId: CEDAR_ROLLUP_ID, address: evm.address };
  const ethBefore = await vaultBalance(walletA.page, 'ETH');
  await observedStage(
    deposit,
    { key: 'submission', origin: 'sdk_read', errorCode: 'submission_failed' },
    () =>
      bridgeEthToMiden({
        key: signer,
        chain,
        rpcUrl: mainnetRpc(1),
        bridge: AGGLAYER_BRIDGE,
        rollupId: CEDAR_ROLLUP_ID,
        midenAddress: address,
        wei: AGGLAYER_LOOP_WEI,
        latestDepositAtMs: started + TEST_MS - LANDING_MS - BRIDGE_OUT_MS - EXIT_WAIT_MS - VERIFY_MS,
        onDepositDeadlineExpired: () => writeAgglayerDepositOutcome({ kind: 'deadline-before-submit' }),
        onMined: depositTx => record({ depositTx, depositAt: iso() }),
        verifiedRevertDeadlineAtMs: Math.min(started + TEST_MS - VERIFY_MS, Date.now() + 20 * 60_000),
        onVerifiedRevert: ({ hash, feeWei }) =>
          writeAgglayerDepositOutcome({ kind: 'finalized-revert', hash, feeWei: feeWei.toString() })
      })
  );
  // Sync and claim until the balance rises above what the account held before this night's deposit.
  await observedStage(
    deposit,
    { key: 'usable_receipt', origin: 'wallet_assertion', timeoutMs: LANDING_MS, errorCode: 'receipt_unconfirmed' },
    () =>
      expect
        .poll(
          async () => {
            await walletA.triggerSync(true);
            await walletA.claimAllNotes();
            return vaultBalance(walletA.page, 'ETH');
          },
          { timeout: LANDING_MS, intervals: [POLL_MS] }
        )
        .toBeGreaterThan(ethBefore)
  );
  deposit({ outcome: 'usable_receipt', offered: nightlyAmount({ symbol: 'ETH', decimals: 18 }, AGGLAYER_LOOP_WEI) });
  record({ landedAt: iso() });

  // Read again just before the bridge-out, so an exit filed during the landing is not mistaken for tonight's.
  // Three failed reads throw and skip the bridge-out, so a cursor from before the deposit is never reused.
  const cursor = await retried(async () =>
    exitCursor(await fetchIndexedDeposits(AGGLAYER_INDEXER, evm.address), target)
  );
  record({ bridgedText: BRIDGE_OUT_ETH, bridgedWei: AGGLAYER_LOOP_WEI.toString(), exitCursor: cursor });
  let beforeRows: Set<string> | undefined;
  try {
    beforeRows = new Set((await readBridgedSendRows(walletA.page)).filter(isOwnTransactionRow).map(row => row.id));
  } catch {
    beforeRows = undefined;
  }
  await bridgeOutSlow(walletA, {
    destAddress: evm.address,
    tokenSymbol: 'ETH',
    amount: BRIDGE_OUT_ETH,
    network: { id: 'ethereum', name: chain.name }
  });
  record({ bridgeOutAt: iso() });
  // One read of the row this bridge-out wrote. The hash only narrows: a throw, or no unique fresh row, leaves it unset.
  let exitTxHash: string | undefined;
  if (beforeRows) {
    const baseline = beforeRows;
    try {
      const rows = await readBridgedSendRows(walletA.page);
      const fresh = rows.filter(
        row => row.extraInputs?.provider === 'agglayer' && isOwnTransactionRow(row) && !baseline.has(row.id)
      );
      exitTxHash = fresh.length === 1 ? fresh[0]?.extraInputs?.agglayerExitTxHash : undefined;
    } catch {
      exitTxHash = undefined;
    }
  }

  const readClaim = (hash: Hex) => retried(() => readEthereumClaim({ chain, rpcUrl: mainnetRpc(1), hash }));

  const finalityTiming = nightlyDuration();
  const recordFinalityFailure = (reason: string): void => {
    withdrawal(undefined, {
      key: 'bridge_finality',
      origin: 'wallet_assertion',
      status: 'failed',
      errorCode: 'bridge_failed',
      ...finalityTiming()
    });
    record({ outcome: reason });
  };
  const settle = async (claimTxHash: string, exit: AgglayerDeposit, read?: ClaimRead): Promise<void> => {
    rejectUnreadableClaimHash(claimTxHash, exit.deposit_cnt, recordFinalityFailure);
    const claim = read ?? (await readClaim(claimTxHash));
    record({
      claimTx: claimTxHash,
      claimBlock: claim.blockNumber.toString(),
      claimAt: claim.at.toISOString(),
      claimer: claim.from,
      claimedBy: claim.from.toLowerCase() === evm.address.toLowerCase() ? 'this job' : 'another party'
    });
    const problem = claimPaysExit(claim.receipt, exit, { bridge: AGGLAYER_BRIDGE, destination: evm.address });
    if (problem) {
      withdrawal(undefined, {
        key: 'bridge_finality',
        origin: 'wallet_assertion',
        status: 'failed',
        errorCode: 'bridge_failed',
        ...finalityTiming()
      });
      record({ outcome: `claim did not pay the exit: ${problem}` });
      throw new Error(`claim ${claimTxHash}: ${problem}`);
    }
    record({ outcome: 'settled' });
    withdrawal(
      { outcome: 'bridge_completion_asserted' },
      {
        key: 'bridge_finality',
        origin: 'wallet_assertion',
        status: 'passed',
        ...finalityTiming()
      }
    );
  };

  // The exit wait ends before the test does, so a slow night fails with its own message and summary.
  const deadline = Math.min(Date.now() + EXIT_WAIT_MS, started + TEST_MS - VERIFY_MS);
  const waitStarted = Date.now();
  let readySince: number | undefined;
  let attempts = 0;
  let pendingClaim: Hex | undefined;
  let claimedUnhashed = false;
  let lastError = '';
  while (Date.now() < deadline) {
    let exit: AgglayerDeposit | undefined;
    try {
      exit = tonightsExit(await fetchIndexedDeposits(AGGLAYER_INDEXER, evm.address), {
        ...target,
        afterDepositCnt: cursor,
        wei: AGGLAYER_LOOP_WEI,
        exitTxHash
      });
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (exit && night.exitDepositCnt !== exit.deposit_cnt) {
      record({ exitDepositCnt: exit.deposit_cnt, exitMidenBlock: exit.block_num, exitSeenAt: iso() });
    }
    const step = exitStep(exit, readySince, Date.now());
    if (exit) claimedUnhashed = isAgglayerDepositClaimed(exit) && step.kind === 'wait';
    if (step.kind !== 'settled' && step.readySince !== undefined && readySince === undefined) {
      record({ readyAt: iso(step.readySince) });
    }
    if (step.kind !== 'settled') readySince = step.readySince;
    if (exit && step.kind === 'settled') {
      rejectUnreadableClaimHash(step.claimTxHash, exit.deposit_cnt, recordFinalityFailure);
      // The RPC can trail the indexer: a claim receipt it cannot serve yet is read again next lap.
      const read = await readClaim(step.claimTxHash).catch((error: unknown) => {
        lastError = error instanceof Error ? error.message : String(error);
        return undefined;
      });
      if (read) return settle(step.claimTxHash, exit, read);
    } else if (pendingClaim !== undefined) {
      // The broadcast is already on chain. Read that receipt and do not send another claimAsset.
      const hash = pendingClaim;
      try {
        const own = await readClaim(hash);
        if (own.receipt.status === 'success') {
          if (exit) return settle(hash, exit, own);
        } else {
          // A reverted claim frees the remaining attempt. The bridge did not record it.
          lastError = `this job's claim ${hash} reverted`;
          pendingClaim = undefined;
        }
      } catch (error) {
        // Not mined yet, or the receipt could not be read. The hash stays, so the next lap does not send again.
        lastError = error instanceof Error ? error.message : String(error);
      }
    } else if (exit && step.kind === 'claim' && attempts < SELF_CLAIM_ATTEMPTS) {
      // The indexer can trail the chain: a claim it has not filed yet is still a claim, and is never sent twice.
      const claimed = await isExitClaimedOnEthereum({
        chain,
        rpcUrl: mainnetRpc(1),
        bridge: AGGLAYER_BRIDGE,
        deposit: exit
      }).catch((error: unknown) => {
        lastError = error instanceof Error ? error.message : String(error);
        return undefined;
      });
      const readKeyIdle = () => isKeyIdleOnEthereum({ chain, rpcUrl: mainnetRpc(1), address: evm.address });
      const keyIdle =
        claimed === false
          ? await readKeyIdle().catch((error: unknown) => {
              lastError = error instanceof Error ? error.message : String(error);
              return undefined;
            })
          : undefined;
      if (keyIdle === false) lastError = `${evm.address} has a transaction pending, so no claim is sent this lap`;
      if (shouldBroadcastClaim({ pendingClaim, step: step.kind, attempts, claimed, keyIdle })) {
        attempts += 1;
        let hash: Hex | undefined;
        try {
          hash = await claimAgglayerOnEthereum({
            key: signer,
            chain,
            rpcUrl: mainnetRpc(1),
            bridge: AGGLAYER_BRIDGE,
            indexerUrl: AGGLAYER_INDEXER,
            deposit: exit
          });
        } catch (error) {
          if (error instanceof AgglayerClaimNotSentError) {
            // Nothing was built or sent, so a proof outage does not spend one of the attempts.
            attempts -= 1;
            lastError = error.message;
          } else if (error instanceof AgglayerClaimPendingError) {
            pendingClaim = error.hash;
            record({ claimTx: error.hash });
            lastError = error.message;
          } else {
            // Most likely the auto-claimer got there first; the next poll reads its claim.
            lastError = error instanceof Error ? error.message : String(error);
          }
        }
        if (hash !== undefined) {
          const own = await readClaim(hash).catch((error: unknown) => {
            // Mined but unread: keep the hash so the pending branch reads it next lap and nothing is sent again.
            pendingClaim = hash;
            record({ claimTx: hash });
            lastError = error instanceof Error ? error.message : String(error);
            return undefined;
          });
          if (own?.receipt.status === 'success') return settle(hash, exit, own);
          // A claim that lost the race to the auto-claimer reverts; the next poll reads the winner.
          if (own) lastError = `this job's claim ${hash} reverted`;
        }
      }
    }
    await sleep(POLL_MS);
  }
  const exitState = claimedUnhashed
    ? 'was claimed but the indexer never gave the claim hash'
    : readySince === undefined
      ? 'was never ready to claim'
      : 'was never claimed';
  const where =
    night.exitDepositCnt === undefined
      ? `no exit above ${cursor} carrying ${AGGLAYER_LOOP_WEI} wei was indexed`
      : `exit ${night.exitDepositCnt} ${exitState}`;
  withdrawal(undefined, {
    key: 'bridge_finality',
    origin: 'wallet_assertion',
    status: 'failed',
    errorCode: 'bridge_failed',
    deadlineAt: new Date(deadline).toISOString(),
    ...finalityTiming()
  });
  record({ outcome: `timed out: ${where}` });
  throw new Error(
    `AggLayer exit to ${evm.address} not settled within ${Math.round((Date.now() - waitStarted) / 60_000)} minutes: ${where}` +
      (lastError ? ` (last error: ${lastError})` : '')
  );
});
