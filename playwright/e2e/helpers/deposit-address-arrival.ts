import { expect } from '@playwright/test';

import { bridgeReceiveState } from './bridge';
import { midenTestnetAccountUrl, reportFact } from './deposit-address-report';
import { ensureFeeFunded } from './fee-funding';
import type { MidenCli } from './miden-cli';
import type { ChromeWalletPageApi } from './wallet-page';

/**
 * The last part of a relayed deposit on testnet: the deposit arrives on Miden and the wallet claims it. The bridge
 * (AggLayer or the Epoch solver) sends a note to the account; the wallet syncs, claims the note, and sets the row to
 * `received`. A spec that calls this function ends only when the row is `received`.
 */

/** The time between two reads of the row. */
const ARRIVAL_POLL_MS = 30_000;

export interface MidenArrivalWait {
  wallet: ChromeWalletPageApi;
  midenCli: MidenCli;
  /** The bech32 address of the account that receives the deposit. */
  midenAddress: string;
  /** The id of the `bridged-receive` row of the deposit. */
  rowId: string;
  /** The longest time that the bridge can take to deliver. */
  timeoutMs: number;
}

/**
 * Wait until the row `rowId` is `received`. Throws when the row fails, and fails the test when the time ends first.
 * The claim pays a Miden fee, so the account gets fee funds from the faucet before the wait starts.
 */
export async function waitForArrivalOnMiden(wait: MidenArrivalWait): Promise<void> {
  const { wallet, midenCli, midenAddress, rowId, timeoutMs } = wait;
  await ensureFeeFunded(midenCli, wallet, midenAddress);
  const start = Date.now();
  const minutesWaited = (): string => ((Date.now() - start) / 60_000).toFixed(1);
  let phase = (await bridgeReceiveState(wallet, rowId)).phase;
  reportFact('Row phase after the relay', phase ?? 'none');
  while (phase !== 'received' && Date.now() < start + timeoutMs) {
    await wallet.triggerSync(true);
    await wallet.claimAllNotes().catch(() => {
      // No note yet; the row read below decides.
    });
    const current = await bridgeReceiveState(wallet, rowId);
    if (current.phase === 'failed') throw new Error(`The bridged receive failed: ${current.error ?? 'no reason'}`);
    if (current.phase !== phase) {
      reportFact('Row phase', `${current.phase ?? 'none'} after ${minutesWaited()} minutes`);
    }
    phase = current.phase;
    // A poll spacer for the external delivery; the loop reads the row again.
    if (phase !== 'received') await wallet.page.waitForTimeout(ARRIVAL_POLL_MS);
  }
  expect(phase, `the deposit did not arrive on Miden in ${timeoutMs / 60_000} minutes`).toBe('received');
  reportFact('Arrived on Miden', `after ${minutesWaited()} minutes`, midenTestnetAccountUrl(midenAddress));
}
