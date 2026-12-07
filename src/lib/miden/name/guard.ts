/**
 * Checks that must pass before the wallet submits a Miden Name register note.
 *
 * These checks use RPC only. They do not take the WASM client lock.
 */

import type { IRegisterNameExtraInputs, ITransaction } from 'lib/miden/db/types';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { initBridgeConfig } from 'lib/remote-config/runtime';

import { getMidenNameConfig } from './config';
import { validateMidenLabel } from './encoding';
import {
  MidenNameInvalidLabelError,
  MidenNamePriceChangedError,
  MidenNameRegistrationExpiredError,
  MidenNameRegistrationInputError,
  MidenNameRegistryMismatchError,
  MidenNameScriptNotAllowedError,
  MidenNameTakenError,
  MidenNameUnsupportedNetworkError
} from './errors';
import { fetchMidenNameQuote, getChainTip, type MidenNameQuote } from './reads';
import { getMidenNameScope } from './scope';
import { loadRegisterDomainScript } from './script';

/**
 * The wallet does not submit a register note when the chain tip is this near
 * the reclaim height. The registry must have time to consume the note before
 * the payer can reclaim it.
 */
export const MIDEN_NAME_RECLAIM_SAFETY_BLOCKS = 20;

/**
 * Read a fresh quote and make sure that a register note for `label` can
 * succeed: the name is free, the registry allows the register script, and
 * (when given) the price is `expectedPrice`. Also make sure that the bundled
 * script has the expected root. Returns the fresh quote.
 */
export async function assertRegistrationPreconditions(label: string, expectedPrice?: bigint): Promise<MidenNameQuote> {
  const labelError = validateMidenLabel(label);
  if (labelError) throw new MidenNameInvalidLabelError(label, labelError);

  const quote = await fetchMidenNameQuote(label, { fresh: true });
  if (!quote.available) throw new MidenNameTakenError(label);
  if (!quote.scriptAllowed) throw new MidenNameScriptNotAllowedError();
  if (expectedPrice !== undefined && quote.priceBaseUnits !== expectedPrice) {
    throw new MidenNamePriceChangedError(expectedPrice, quote.priceBaseUnits);
  }
  // The quote loaded the SDK WASM. The script is a plain SDK object, not a
  // client call, so no lock is necessary. Free it: this is a check only.
  (await loadRegisterDomainScript()).free();
  return quote;
}

interface LiveRegistrationInputs {
  label: string;
  network: string;
  priceBaseUnits: bigint;
  reclaimHeight: number;
}

function readRegistrationInputs(tx: ITransaction): LiveRegistrationInputs {
  const inputs: Partial<IRegisterNameExtraInputs> | undefined = tx.extraInputs;
  if (!inputs) throw new MidenNameRegistrationInputError('no extraInputs');
  const { label, network, priceBaseUnits, reclaimHeight } = inputs;
  if (typeof label !== 'string') throw new MidenNameRegistrationInputError('no label');
  if (typeof network !== 'string') throw new MidenNameRegistrationInputError('no network');
  if (typeof priceBaseUnits !== 'string' || !/^\d+$/.test(priceBaseUnits)) {
    throw new MidenNameRegistrationInputError('no price');
  }
  if (typeof reclaimHeight !== 'number' || !Number.isSafeInteger(reclaimHeight)) {
    throw new MidenNameRegistrationInputError('no reclaim height');
  }
  return { label, network, priceBaseUnits: BigInt(priceBaseUnits), reclaimHeight };
}

/**
 * The pipeline calls this immediately before it submits a `register-name` row
 * (standard leaf and guardian proposal). A throw is terminal: the pipeline
 * marks the row Failed and does not requeue it.
 *
 * Refuses when the row is for an other network, the name is taken, the
 * registry does not allow the script, the price changed, or the chain tip is
 * at or after `reclaimHeight - MIDEN_NAME_RECLAIM_SAFETY_BLOCKS`.
 */
export async function assertMidenNameRegistrationLive(tx: ITransaction): Promise<void> {
  const inputs = readRegistrationInputs(tx);
  await initBridgeConfig();
  const config = getMidenNameConfig();
  if (!config || config.network !== inputs.network) {
    throw new MidenNameUnsupportedNetworkError(getEffectiveNetworkName());
  }
  if (!tx.secondaryAccountId || !tx.faucetId) {
    throw new MidenNameRegistryMismatchError('the request uses a different registry or payment faucet');
  }
  const scope = getMidenNameScope();
  await ensureSdkWasmReady();
  if (getMidenNameScope() !== scope) {
    throw new MidenNameRegistryMismatchError('the deployment changed during the preflight check');
  }
  if (
    !sameWalletAccountId(tx.secondaryAccountId, config.registryAccountIdHex) ||
    !sameWalletAccountId(tx.faucetId, config.paymentFaucetIdHex)
  ) {
    throw new MidenNameRegistryMismatchError('the request uses a different registry or payment faucet');
  }
  await assertRegistrationPreconditions(inputs.label, inputs.priceBaseUnits);
  const tip = await getChainTip();
  if (getMidenNameScope() !== scope) {
    throw new MidenNameRegistryMismatchError('the deployment changed during the preflight check');
  }
  if (tip >= inputs.reclaimHeight - MIDEN_NAME_RECLAIM_SAFETY_BLOCKS) {
    throw new MidenNameRegistrationExpiredError(tip, inputs.reclaimHeight);
  }
}
