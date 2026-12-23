import { getEnvironmentConfig } from '../config/environments';
import { expect, test } from '../fixtures/two-wallets';
import { toBaseUnits, waitForPendingNoteTotal, waitForVaultBalance } from '../helpers/balance-truth';
import { ensureFeeFunded } from '../helpers/fee-funding';
import { armRecallBlocks, waitForCompletedRow } from '../helpers/recall';

const GUARDIAN_URL = process.env.GUARDIAN_URL ?? getEnvironmentConfig().guardianUrl;
const TOKEN = 'TST';
const TOKEN_DECIMALS = 8;
const MINT_BASE_UNITS = 100_000_000_000n; // 1000 TST
const PUBLIC_SEND_AMOUNT = '250';
const PRIVATE_SEND_AMOUNT = '150';
const PUBLIC_SEND_BASE_UNITS = toBaseUnits(PUBLIC_SEND_AMOUNT, TOKEN_DECIMALS);
const PRIVATE_SEND_BASE_UNITS = toBaseUnits(PRIVATE_SEND_AMOUNT, TOKEN_DECIMALS);
const RECEIVED_TOTAL_BASE_UNITS = PUBLIC_SEND_BASE_UNITS + PRIVATE_SEND_BASE_UNITS;
const AFTER_PUBLIC_VAULT_BASE_UNITS = MINT_BASE_UNITS - PUBLIC_SEND_BASE_UNITS;
const AFTER_PRIVATE_VAULT_BASE_UNITS = AFTER_PUBLIC_VAULT_BASE_UNITS - PRIVATE_SEND_BASE_UNITS;

/**
 * Verifies Guardian v0.22.0 delegated proving end-to-end on the local stack
 * and testnet (against a Guardian reporting `execution.enabled === true`, such
 * as `https://guardian-testnet.openzeppelin.com`) across all four delegated
 * paths: consume (A), plain non-recallable public P2ID send (A -> B), plain
 * non-recallable private P2ID send relayed from authenticated NoteFile bytes
 * over note-transport (A -> B), and recipient consume (B). Every step asserts
 * wire-level `POST /delta/proposal/execution` commits with zero `POST /delta`
 * pushes and zero failed executions.
 */
test.describe('Guardian v0.22.0 delegated proving', () => {
  test.describe.configure({ mode: 'serial' });

  test('proves consume, public P2ID send, private P2ID send, and recipient consume via Guardian v0.22.0', async ({
    walletA,
    walletB,
    midenCli,
    steps
  }) => {
    test.setTimeout(900_000);
    test.skip(process.env.GUARDIAN_EXPECT_EXECUTION === 'false', 'Guardian image does not enable delegated proving');

    let addressA: string;
    let addressB: string;

    await steps.step('verify_guardian_execution_enabled', async () => {
      const res = await fetch(`${GUARDIAN_URL}/status`);
      expect(res.ok, `guardian /status returned ${res.status}`).toBe(true);
      const body = (await res.json()) as { execution?: { enabled?: boolean } };
      expect(body.execution?.enabled, `guardian /status execution field: ${JSON.stringify(body.execution)}`).toBe(true);
    });

    await steps.step('create_guardian_wallets', async () => {
      walletA.trackGuardianCommitments();
      walletB.trackGuardianCommitments();
      const a = await walletA.createGuardianWallet(GUARDIAN_URL);
      const b = await walletB.createGuardianWallet(GUARDIAN_URL);
      addressA = a.address;
      addressB = b.address;
    });

    await steps.step('deploy_and_fund', async () => {
      await midenCli.init();
      const faucetId = await midenCli.createFaucet();
      await midenCli.mint(faucetId, addressA!, MINT_BASE_UNITS, 'public');
      if ((await ensureFeeFunded(midenCli, walletB, addressB!)) > 0n) {
        await walletB.waitForGuardianSettled();
      }
      await midenCli.sync();
    });

    await steps.step('delegated_consume_wallet_a', async () => {
      await waitForPendingNoteTotal(walletA.page, TOKEN, MINT_BASE_UNITS, {
        timeoutMs: 180_000,
        decimals: TOKEN_DECIMALS
      });
      const beforeConsume = walletA.guardianExecutionCounts();
      await walletA.claimAllNotes(180_000);
      await waitForVaultBalance(walletA.page, TOKEN, MINT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
      await walletA.waitForGuardianSettled();
      const afterConsume = walletA.guardianExecutionCounts();
      expect(afterConsume.committedExecutions).toBeGreaterThan(beforeConsume.committedExecutions);
      expect(afterConsume.failedExecutions).toBe(0);
      expect(afterConsume.deltaPushes).toBe(beforeConsume.deltaPushes);
    });

    await steps.step('delegated_public_p2id_send_a_to_b', async () => {
      const beforePublic = walletA.guardianExecutionCounts();
      await armRecallBlocks(walletA.page, null);
      await walletA.sendTokens({
        recipientAddress: addressB!,
        amount: PUBLIC_SEND_AMOUNT,
        tokenSymbol: TOKEN,
        isPrivate: false
      });
      const row = await waitForCompletedRow(walletA.page, {
        type: 'send',
        match: r => r.amount === PUBLIC_SEND_BASE_UNITS.toString(),
        timeoutMs: 180_000,
        what: 'completed plain public P2ID send of 250 TST'
      });
      expect(row.recallBlocks).toBeUndefined();
      expect(row.outputNoteIds).toHaveLength(1);
      await walletA.waitForGuardianSettled();
      const afterPublic = walletA.guardianExecutionCounts();
      expect(afterPublic.committedExecutions).toBe(beforePublic.committedExecutions + 1);
      expect(afterPublic.failedExecutions).toBe(0);
      expect(afterPublic.deltaPushes).toBe(beforePublic.deltaPushes);

      await waitForPendingNoteTotal(walletB.page, TOKEN, PUBLIC_SEND_BASE_UNITS, {
        timeoutMs: 180_000,
        decimals: TOKEN_DECIMALS,
        diagnoseFrom: walletA.page
      });
      await waitForVaultBalance(walletA.page, TOKEN, AFTER_PUBLIC_VAULT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
    });

    await steps.step('delegated_private_p2id_send_a_to_b', async () => {
      const beforePrivate = walletA.guardianExecutionCounts();
      await armRecallBlocks(walletA.page, null);
      await walletA.sendTokens({
        recipientAddress: addressB!,
        amount: PRIVATE_SEND_AMOUNT,
        tokenSymbol: TOKEN,
        isPrivate: true
      });
      const row = await waitForCompletedRow(walletA.page, {
        type: 'send',
        match: r => r.amount === PRIVATE_SEND_BASE_UNITS.toString(),
        timeoutMs: 180_000,
        what: 'completed plain private P2ID send of 150 TST'
      });
      expect(row.recallBlocks).toBeUndefined();
      expect(row.outputNoteIds).toHaveLength(1);
      await walletA.waitForGuardianSettled();
      const afterPrivate = walletA.guardianExecutionCounts();
      expect(afterPrivate.committedExecutions).toBe(beforePrivate.committedExecutions + 1);
      expect(afterPrivate.failedExecutions).toBe(0);
      expect(afterPrivate.deltaPushes).toBe(beforePrivate.deltaPushes);

      await waitForPendingNoteTotal(walletB.page, TOKEN, RECEIVED_TOTAL_BASE_UNITS, {
        timeoutMs: 180_000,
        decimals: TOKEN_DECIMALS,
        diagnoseFrom: walletA.page
      });
      await waitForVaultBalance(walletA.page, TOKEN, AFTER_PRIVATE_VAULT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
    });

    await steps.step('delegated_consume_wallet_b', async () => {
      await walletB.waitForQueueDrained();
      const beforeB = walletB.guardianExecutionCounts();
      await walletB.claimAllNotes(180_000);
      await waitForVaultBalance(walletB.page, TOKEN, RECEIVED_TOTAL_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
      await waitForPendingNoteTotal(walletB.page, TOKEN, 0n, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
      await walletB.waitForGuardianSettled();
      const afterB = walletB.guardianExecutionCounts();
      expect(afterB.committedExecutions).toBeGreaterThan(beforeB.committedExecutions);
      expect(afterB.failedExecutions).toBe(0);
      expect(afterB.deltaPushes).toBe(beforeB.deltaPushes);
    });
  });
});
