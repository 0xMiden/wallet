import { getEnvironmentConfig } from '../config/environments';
import { expect, test } from '../fixtures/two-wallets';
import { snapshotTransfer, type TransferSnapshot } from '../helpers/assertions';
import {
  fromBaseUnits,
  toBaseUnits,
  waitForPendingNoteTotal,
  waitForVaultBalance,
  waitForVaultDebit
} from '../helpers/balance-truth';
import { TxStatus, waitForSendRow } from '../helpers/history';
import {
  DEFAULT_JOURNAL_MAX_BYTES,
  EXTENSION_JOURNAL_MAX_BYTES,
  readRecoveryJournal,
  readRecoveryJournalHead,
  snapshotWithPaddedRow,
  writeRecoveryJournal,
  type StoredJournalReadResult
} from '../helpers/storage-journal';
import { PASSWORD } from '../helpers/wallet-page';

const TOKEN = 'TST';
const TOKEN_DECIMALS = 8;
const MINT_BASE_UNITS = 100_000_000_000n;
const SEND_AMOUNT = '500';
const SEND_BASE_UNITS = toBaseUnits(SEND_AMOUNT, TOKEN_DECIMALS);
const rawNetworkFlag = getEnvironmentConfig().networkFlag;
const NETWORK = rawNetworkFlag === 'localhost' ? 'localnet' : rawNetworkFlag;

test.describe('Storage Journal Capacity', () => {
  test.describe.configure({ mode: 'serial' });

  test('completes a real-node send after near-4-MiB mixed journal injection with compaction, eviction, and spend preservation', async ({
    walletA,
    walletB,
    midenCli,
    steps,
    timeline
  }) => {
    test.setTimeout(900_000);
    let addressA: string;
    let addressB: string;
    let beforeSend: TransferSnapshot;
    let injectedHead = 0;
    const orderBytes = Array.from({ length: 64 }, (_, i) => (i * 29 + 3) % 256);
    const orderBytesB64 = Buffer.from(orderBytes).toString('base64');
    const crossingErrors: string[] = [];
    const recordCrossingConsole = (msg: { text(): string }) => {
      const text = msg.text();
      if (text.includes('SubmitCrossingUnrecordedError')) crossingErrors.push(text);
    };
    const recordCrossingPageError = (error: unknown) => {
      if (String(error).includes('SubmitCrossingUnrecordedError')) crossingErrors.push(String(error));
    };
    const walletAContext = walletA.page.context();
    const walletASwPrefix = `chrome-extension://${walletA.extensionId}/`;
    type ConsoleWorker = {
      url(): string;
      on(event: 'console', cb: typeof recordCrossingConsole): void;
      off(event: 'console', cb: typeof recordCrossingConsole): void;
    };
    const attachedWorkers = new Set<ConsoleWorker>();
    const attachWorkerListener = (worker: ConsoleWorker) => {
      if (!worker.url().startsWith(walletASwPrefix) || attachedWorkers.has(worker)) return;
      attachedWorkers.add(worker);
      worker.on('console', recordCrossingConsole);
    };
    for (const worker of walletAContext.serviceWorkers()) attachWorkerListener(worker);
    walletAContext.on('serviceworker', attachWorkerListener);

    walletA.page.on('console', recordCrossingConsole);
    walletA.page.on('pageerror', recordCrossingPageError);

    try {
      await steps.step('create_wallets', async () => {
        const a = await walletA.createNewWallet();
        const b = await walletB.createNewWallet();
        addressA = a.address;
        addressB = b.address;
      });

      await steps.step('deploy_and_fund', async () => {
        await midenCli.init();
        const faucetId = await midenCli.createFaucet();
        await midenCli.mint(faucetId, addressA!, 100_000_000_000, 'public');
        await midenCli.sync();
      });

      await steps.step('sync_and_claim_wallet_a', async () => {
        await waitForPendingNoteTotal(walletA.page, TOKEN, MINT_BASE_UNITS, {
          timeoutMs: 120_000,
          decimals: TOKEN_DECIMALS
        });
        await walletA.claimAllNotes(120_000);
        await waitForVaultBalance(walletA.page, TOKEN, MINT_BASE_UNITS, {
          timeoutMs: 120_000,
          decimals: TOKEN_DECIMALS
        });
      });

      const setBackgroundSyncPaused = async (paused: boolean) => {
        await walletA.page.evaluate(async shouldPause => {
          (globalThis as unknown as { __TEST_SYNC_PAUSED__?: boolean }).__TEST_SYNC_PAUSED__ = shouldPause;
          if (typeof chrome !== 'undefined' && chrome.alarms) {
            if (shouldPause) {
              await chrome.alarms.clear('miden-sync');
            } else {
              await chrome.alarms.create('miden-sync', { periodInMinutes: 0.5 });
            }
          }
        }, paused);
      };

      let syncPaused = false;
      try {
        await steps.step('inject_mixed_near_cap_journal', async () => {
          await expect.poll(() => readRecoveryJournalHead(walletA.page, NETWORK)).toBeGreaterThanOrEqual(1);

          await setBackgroundSyncPaused(true);
          syncPaused = true;

          // Single PBKDF2(10,310,000) key derivation for the test; cached on globalThis.
          const current = await readRecoveryJournal(walletA.page, NETWORK, PASSWORD);
          const accountId = current.snapshot.accounts[0]?.id;
          expect(accountId).toEqual(expect.any(String));

          const now = Math.floor(Date.now() / 1000);
          const legacySend = {
            id: 'legacy-bloated-send',
            type: 'send',
            accountId,
            status: 2,
            initiatedAt: now - 300_000,
            completedAt: now - 299_900,
            displayIcon: 'SEND',
            requestBytes: new Array<number>(50).fill(7)
          };
          const legacyOrderSwap = {
            id: 'legacy-order-swap',
            type: 'swap',
            accountId,
            status: 2,
            initiatedAt: now - 200_000,
            completedAt: now - 199_900,
            displayIcon: 'SWAP',
            extraInputs: {
              orderId: 'ord-real-node',
              orderNoteBytes: orderBytes,
              expiresAt: now + 3600
            }
          };
          const protectedSpend = {
            id: 'protected-24h-spend',
            type: 'send',
            accountId,
            status: 2,
            initiatedAt: now - 300,
            completedAt: now - 240,
            spentUsd: { $bigint: '42000000' },
            displayIcon: 'SEND',
            displayMessage: 'p'.repeat(2_000_000)
          };
          const droppableExecute = {
            id: 'droppable-execute-old',
            type: 'execute',
            accountId,
            status: 2,
            initiatedAt: now - 400_000,
            completedAt: now - 399_900,
            displayIcon: 'DEFAULT',
            displayMessage: 'e'.repeat(1_000_000)
          };

          // Strictly below the 4 MiB extension cap so StorageJournal.current() accepts the read,
          // yet close enough that appending the real send row crosses 4 MiB even after Step 1 compaction.
          const targetBytes = EXTENSION_JOURNAL_MAX_BYTES - 64;
          const built = snapshotWithPaddedRow(
            {
              ...current.snapshot,
              generation: current.head + 1,
              transfers: {
                [legacySend.id]: JSON.stringify(legacySend),
                [legacyOrderSwap.id]: JSON.stringify(legacyOrderSwap),
                [protectedSpend.id]: JSON.stringify(protectedSpend),
                [droppableExecute.id]: JSON.stringify(droppableExecute)
              }
            },
            'droppable-send-newer',
            pad => ({
              id: 'droppable-send-newer',
              type: 'send',
              accountId,
              status: 2,
              initiatedAt: now - 250_000,
              completedAt: now - 249_900,
              displayIcon: 'SEND',
              displayMessage: 's'.repeat(pad)
            }),
            targetBytes
          );
          expect(built.byteLength).toBe(targetBytes);
          expect(built.byteLength).toBeLessThanOrEqual(EXTENSION_JOURNAL_MAX_BYTES);

          const written = await writeRecoveryJournal(walletA.page, NETWORK, PASSWORD, built.snapshot, {
            expectedHead: current.head
          });
          injectedHead = written.head;
        });

        let sentRowId: string | undefined;
        await steps.step('send_public_note_a_to_b', async () => {
          beforeSend = await snapshotTransfer(
            { page: walletA.page, label: 'A' },
            { page: walletB.page, label: 'B' },
            TOKEN,
            TOKEN_DECIMALS
          );
          await walletA.sendTokens(
            {
              recipientAddress: addressB!,
              amount: SEND_AMOUNT,
              tokenSymbol: TOKEN,
              isPrivate: false
            },
            rowId => {
              sentRowId = rowId;
            }
          );
          expect(sentRowId).toEqual(expect.any(String));
        });

        await steps.step('verify_post_send_journal_fit', async () => {
          // Poll only the integer head key and decrypt the ~4 MiB journal at most once per head advance.
          let lastHead = injectedHead;
          let matched: StoredJournalReadResult | undefined;
          await expect
            .poll(
              async () => {
                const head = await readRecoveryJournalHead(walletA.page, NETWORK);
                if (head <= lastHead) return false;
                const sample = await readRecoveryJournal(walletA.page, NETWORK, PASSWORD);
                lastHead = sample.head;
                const raw = sample.snapshot.transfers[sentRowId!];
                if (!raw) return false;
                const parsed = JSON.parse(raw) as { mayHaveSubmitted?: unknown };
                if (parsed.mayHaveSubmitted === true) {
                  matched = sample;
                  return true;
                }
                return false;
              },
              { timeout: 300_000, intervals: [1_000] }
            )
            .toBe(true);

          if (!matched) throw new Error('Expected matched post-send recovery journal snapshot');
          const after = matched;
          expect(after.head).toBeGreaterThan(injectedHead);
          const sentRaw = after.snapshot.transfers[sentRowId!];
          expect(sentRaw).toBeDefined();
          expect((JSON.parse(sentRaw!) as { mayHaveSubmitted?: unknown }).mayHaveSubmitted).toBe(true);
          expect(after.byteLength).toBeGreaterThan(DEFAULT_JOURNAL_MAX_BYTES);
          expect(after.byteLength).toBeLessThanOrEqual(EXTENSION_JOURNAL_MAX_BYTES);

          const legacySendRaw = after.snapshot.transfers['legacy-bloated-send'];
          expect(legacySendRaw).toBeDefined();
          const legacySend = JSON.parse(legacySendRaw!) as Record<string, unknown>;
          expect(legacySend.requestBytes).toBeUndefined();

          const legacySwapRaw = after.snapshot.transfers['legacy-order-swap'];
          expect(legacySwapRaw).toBeDefined();
          const legacySwap = JSON.parse(legacySwapRaw!) as { extraInputs?: { orderNoteBytes?: unknown } };
          expect(legacySwap.extraInputs?.orderNoteBytes).toEqual({ $bytes: orderBytesB64 });

          expect(after.snapshot.transfers['droppable-execute-old']).toBeUndefined();
          expect(after.snapshot.transfers['droppable-send-newer']).toBeDefined();

          const protectedRaw = after.snapshot.transfers['protected-24h-spend'];
          expect(protectedRaw).toBeDefined();
          const protectedSpend = JSON.parse(protectedRaw!) as { spentUsd?: unknown };
          expect(protectedSpend.spentUsd).toEqual({ $bigint: '42000000' });

          await setBackgroundSyncPaused(false);
          syncPaused = false;
        });
      } finally {
        if (syncPaused) {
          await setBackgroundSyncPaused(false).catch(() => {});
        }
      }

      await steps.step('verify_onchain_completion_and_debit', async () => {
        await waitForPendingNoteTotal(walletB.page, TOKEN, beforeSend.toPending + SEND_BASE_UNITS, {
          timeoutMs: 180_000,
          decimals: TOKEN_DECIMALS
        });
        const debited = await waitForVaultDebit(walletA.page, TOKEN, beforeSend.fromVault, SEND_BASE_UNITS, {
          timeoutMs: 120_000,
          decimals: TOKEN_DECIMALS
        });
        expect(debited, 'the transfer debit must be exactly the amount sent').toBe(SEND_BASE_UNITS);

        await waitForSendRow(walletA.page, {
          recipient: addressB!,
          amountBaseUnits: SEND_BASE_UNITS,
          status: TxStatus.Completed,
          requireTransactionId: true,
          timeoutMs: 60_000
        });

        expect(crossingErrors, 'no SubmitCrossingUnrecordedError should be raised').toEqual([]);

        const finalJournal = await readRecoveryJournal(walletA.page, NETWORK, PASSWORD);
        timeline.emit({
          category: 'blockchain_state',
          severity: 'info',
          message:
            `Storage journal capacity verified after ${SEND_AMOUNT} ${TOKEN} send ` +
            `(debited ${fromBaseUnits(debited, TOKEN_DECIMALS)} ${TOKEN}, head ${injectedHead} -> ${finalJournal.head}, ${finalJournal.byteLength} bytes)`,
          data: {
            injectedHead,
            finalHead: finalJournal.head,
            finalByteLength: finalJournal.byteLength
          }
        });
      });
    } finally {
      walletAContext.off('serviceworker', attachWorkerListener);
      for (const worker of attachedWorkers) {
        worker.off('console', recordCrossingConsole);
      }
      attachedWorkers.clear();
      walletA.page.off('console', recordCrossingConsole);
      walletA.page.off('pageerror', recordCrossingPageError);
    }
  });
});
