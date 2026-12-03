// Reproduce issue #2522 on testnet: an execution that loads the USDCx faucet as a foreign account fails when the
// client's last sync is older than the account history the node keeps (approximately 49 blocks).
//
// The wallet's burn fee dry run executes at the client's sync height and does not sync first. The kernel loads the
// USDCx faucet at that block for the asset callback. This script causes the same load with a view call
// (`executeProgram`) that calls `get_decimals` on the faucet, so it needs no funds and submits nothing:
//   1. sync, then call the faucet: the call must pass (control),
//   2. do no sync until the chain tip is more than STALE_BLOCKS ahead of the sync height,
//   3. call the faucet again: the call must fail on the `before_foreign_load` event,
//   4. sync, then call the faucet again: the call must pass (the fix).
//
// Usage:
//   node scripts/dev/usdcx/stale-foreign-load.mjs
//   STALE_BLOCKS=10 node scripts/dev/usdcx/stale-foreign-load.mjs   # short wait target, classified by measured lag
//   RPC=https://rpc.mainnet.miden.io node scripts/dev/usdcx/stale-foreign-load.mjs
//
// The default run takes approximately 3 minutes (55 blocks of 3 s). The exit code is 0 only when each step gives the
// expected result. Nothing here touches the wallet's own stores: the store is ~/.miden/stores/<STORE>/. Each run
// uses a new store and deletes it at the end, unless STORE names one to keep.
import { Endpoint, MidenClient, RpcClient, StorageMode } from '@miden-sdk/miden-sdk';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RPC = process.env.RPC ?? 'https://rpc.testnet.miden.io';
const OWN_STORE = process.env.STORE === undefined;
const STORE = process.env.STORE ?? `stale-foreign-load-${Date.now()}-${randomUUID()}`;
// The node served a block 45 behind the tip and refused one 49 behind it (mainnet, node 0.18.3).
const NODE_HISTORY_BLOCKS = 45;
const PRUNED_LAG_BLOCKS = 49;
const FOREIGN_LOAD_EVENT = 'miden::protocol::account::before_foreign_load';

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The default aims past the measured pruning boundary with a margin.
const parseStaleBlocks = raw => {
  if (raw === undefined) return 55;
  const blocks = Number(raw);
  if (Number.isFinite(blocks)) return blocks;
  throw new Error('STALE_BLOCKS must be a finite number');
};

const rpcDiagnostic = endpoint => {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'unparsed RPC endpoint';
  }
};

const releaseScratchStore = (ownStore, directory) => {
  // Only a store that this run made is deleted.
  if (ownStore) rmSync(directory, { recursive: true, force: true });
};

try {
  const STALE_BLOCKS = parseStaleBlocks(process.env.STALE_BLOCKS);
  const client = await MidenClient.create({ rpcUrl: RPC, storeName: STORE, autoSync: false });
  const rpc = new RpcClient(new Endpoint(RPC));
  const chainTip = async () => (await rpc.getBlockHeaderByNumber(null, false)).blockNum();

  await client.sync();
  // The fee asset the chain names is the faucet the wallet's burn loads: USDCx.
  const faucetId = await client.feeFaucetId();
  const account = await client.accounts.create({ storage: StorageMode.Private });
  log('rpc', rpcDiagnostic(RPC));
  log('faucet (the chain fee asset)', faucetId.toString());
  log('local account, never submitted', account.id().toString());

  // A view call into the faucet. The script names no foreign account, so the kernel emits `before_foreign_load` and
  // the client fetches the faucet from the node at its sync height, as it does for the burn's asset callback.
  const script = await client.compile.txScript({
    code: `
    use miden::protocol::tx

    @transaction_script
    pub proc main
        procref.::miden::standards::faucets::fungible::get_decimals
        push.${faucetId.prefix().asInt()}
        push.${faucetId.suffix().asInt()}
        exec.tx::execute_foreign_procedure
        # The call leaves 17 elements with the decimals on top, and a script must return with 16.
        exec.::miden::core::sys::truncate_stack
    end
  `
  });

  /** Runs the view call and reports the sync height it ran at, the chain tip, and how it ended. */
  const callFaucet = async label => {
    const syncHeight = await client.getSyncHeight();
    const tip = await chainTip();
    const behind = tip - syncHeight;
    try {
      const stack = await client.transactions.executeProgram({ account: account.id(), script });
      const decimals = stack.get(0).asInt();
      log(`${label}: PASSED at sync height ${syncHeight}, ${behind} blocks behind tip ${tip}; decimals = ${decimals}`);
      return { passed: true, behind };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`${label}: FAILED at sync height ${syncHeight}, ${behind} blocks behind tip ${tip}`);
      console.log(message.replace(/^/gm, '    '));
      return { passed: false, behind, message };
    }
  };

  const results = [];
  const expect = (step, condition, text) => {
    results.push(condition);
    log(`${condition ? 'ok  ' : 'NOT OK'} step ${step}: ${text}`);
  };

  // 1. Control: a new sync, so the node has the faucet at the reference block.
  const fresh = await callFaucet('1. fresh sync');
  expect(1, fresh.passed, 'the call passes immediately after a sync');

  // 2. No sync, as in the wallet's Send flow, until the sync height is older than the node's account history.
  const syncedAt = await client.getSyncHeight();
  log(`2. no sync until the tip is ${STALE_BLOCKS} blocks ahead of sync height ${syncedAt}`);
  for (;;) {
    const behind = (await chainTip()) - syncedAt;
    if (behind >= STALE_BLOCKS) break;
    log(`   ${behind}/${STALE_BLOCKS} blocks`);
    await sleep(15_000);
  }

  // 3. Polling can overshoot the wait target, so judge the lag of this call.
  const stale = await callFaucet('3. stale sync');
  if (stale.behind <= NODE_HISTORY_BLOCKS) {
    expect(3, stale.passed, `the call passes ${stale.behind} blocks behind the tip, inside the node's history`);
  } else if (stale.behind >= PRUNED_LAG_BLOCKS) {
    expect(3, !stale.passed, 'the call fails when the sync height is older than the node keeps');
    expect(3, stale.message?.includes(FOREIGN_LOAD_EVENT) === true, `the failure is the '${FOREIGN_LOAD_EVENT}' event`);
    expect(3, /has been pruned/.test(stale.message ?? ''), 'the cause is a block that the node pruned');
  } else {
    expect(
      3,
      false,
      `inconclusive: measured lag ${stale.behind} is between the last served history of ${NODE_HISTORY_BLOCKS} blocks and the pruned refusal at ${PRUNED_LAG_BLOCKS}`
    );
  }

  // 4. The fix: sync before the call.
  await client.sync();
  const resynced = await callFaucet('4. after a sync');
  expect(4, resynced.passed, 'the call passes again after one sync');

  const reproduced = results.every(Boolean);
  log(reproduced ? 'RESULT: each step gave the expected result' : 'RESULT: a step did not give the expected result');
  process.exitCode = reproduced ? 0 : 1;
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  releaseScratchStore(OWN_STORE, join(homedir(), '.miden', 'stores', STORE));
}
