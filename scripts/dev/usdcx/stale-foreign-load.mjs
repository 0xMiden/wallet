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
import * as sdk from '@miden-sdk/miden-sdk';

import { runStaleForeignLoad } from './stale-foreign-load-core.mjs';

await runStaleForeignLoad(sdk);
