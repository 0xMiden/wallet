import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BridgeTimeoutCutoffBasis } from 'lib/telemetry/bridge-receive-failure';
import { isUsdcxExecutorSource } from 'lib/usdcx/constant';

import { IBridgedReceiveExtraInputs, ITransaction } from '../db/types';

/**
 * An executor deposit whose attested message is on the row and not yet executed: it can be executed at any age. The
 * route the row saved decides, so the deposit stays open after the document drops its chain. A row that saved none is
 * classified by the document, so while this realm has none it may be one: a timeout is terminal.
 */
function holdsExecutableMessage(inputs: IBridgedReceiveExtraInputs): boolean {
  const executor = inputs.usdcxSource
    ? inputs.usdcxSource.route === 'cctp-executor'
    : getBridgeConfigSnapshot().config === null || isUsdcxExecutorSource(inputs.sourceChainId);
  return (
    inputs.provider === 'usdcx' &&
    inputs.phase === 'delivering' &&
    executor &&
    inputs.cctp?.message !== undefined &&
    inputs.cctp.attestation !== undefined &&
    inputs.cctp.executeTxHash === undefined
  );
}

export interface CutoffStartInfo {
  startSec: number;
  basis: BridgeTimeoutCutoffBasis;
}

/**
 * When a row's week starts and which timestamp field drove it: a ready row's at its attestation, a retried locked Epoch
 * deposit's at its retry, a saved Arc execute's when it was saved and a reverted one's when the revert reopened the leg,
 * so a deposit attested, executed or reverted late in its first week gets a week of its own.
 */
export function resolveCutoffStart(
  row: Pick<ITransaction, 'initiatedAt'>,
  inputs: IBridgedReceiveExtraInputs
): CutoffStartInfo {
  if (inputs.phase === 'ready') {
    return inputs.readyAt !== undefined
      ? { startSec: inputs.readyAt, basis: 'ready_at' }
      : { startSec: row.initiatedAt, basis: 'initiated_at' };
  }
  // A locked Epoch deposit that a retry registered again gets a week from the retry.
  const reallocatedAt = inputs.epochLockedDeposit?.reallocatedAt;
  if (reallocatedAt !== undefined) return { startSec: reallocatedAt, basis: 'reallocated_at' };
  const leg = inputs.cctp;
  if (leg?.executeTxHash !== undefined) {
    return leg.executeSavedAt !== undefined
      ? { startSec: leg.executeSavedAt, basis: 'execute_saved_at' }
      : { startSec: row.initiatedAt, basis: 'initiated_at' };
  }
  return leg?.revertedAt !== undefined
    ? { startSec: leg.revertedAt, basis: 'reverted_at' }
    : { startSec: row.initiatedAt, basis: 'initiated_at' };
}

/**
 * A tracker that waits for its mint with the time of Circle's attestation on record. The reconciler keeps it open past
 * its delivery window while the claim of its note fails, and the mint pairing (`takeUsdcxBridgeInInfo`) takes it at any
 * age, so a claim that succeeds later still finds the row. A `ready` row from before `readyAt` has no such record and
 * keeps the window.
 */
export function isAttestedReady(inputs: IBridgedReceiveExtraInputs): boolean {
  return inputs.phase === 'ready' && inputs.readyAt !== undefined;
}

/**
 * Whether the reconciler still tracks an unsettled bridged-receive row, for `cutoffSec` the earliest start an open week
 * can have. It times out a row outside the window, so a delivery may adopt only a row inside it as a live tracker.
 */
export function withinDeliveryWindow(
  row: Pick<ITransaction, 'initiatedAt'>,
  inputs: IBridgedReceiveExtraInputs,
  cutoffSec: number
): boolean {
  return resolveCutoffStart(row, inputs).startSec >= cutoffSec || holdsExecutableMessage(inputs);
}
