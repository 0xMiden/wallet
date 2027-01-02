import { AccountStorageRequirements, NoteScript, SlotAndKeys } from '@miden-sdk/miden-sdk/lazy';

import { accountRefToSdk } from 'lib/miden/sdk/helpers';
import { withRpcTimeout } from 'lib/miden-chain/rpc-timeout';

import { readWithOwnRpcClient } from './rpc-client';
import { requireUsdcxFaucetId } from './withdrawal';

const FEE_SCHEDULE_SLOT = 'miden::standards::fees::policies::basic_constant_fee::fee_schedule';

/**
 * The price that the USDCx faucet takes now for one burn note, in base units. It throws when the faucet gives no price.
 * It reads on an RpcClient of its own, so it needs no WASM client lock. Call `ensureSdkWasmReady` first.
 */
export async function readUsdcxBurnPrice(): Promise<bigint> {
  const root = NoteScript.burn().root().toHex();
  // The SDK takes these arguments by value, so each try builds its own.
  const proof = await withRpcTimeout(
    () =>
      readWithOwnRpcClient(rpc =>
        rpc.getAccountProof(
          accountRefToSdk(requireUsdcxFaucetId()),
          AccountStorageRequirements.fromSlotAndKeysArray([
            new SlotAndKeys(FEE_SCHEDULE_SLOT, [NoteScript.burn().root()])
          ])
        )
      ),
    'usdcx burn price'
  );
  const entry = proof.getStorageMapEntries(FEE_SCHEDULE_SLOT)?.find(item => item.key().toHex() === root);
  const price = entry?.value().toU64s()[0];
  if (price === undefined || price === 0n) throw new Error('The USDCx faucet gives no price for a burn note');
  return price;
}
