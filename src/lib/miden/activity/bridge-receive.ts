import { isHash } from 'viem';

import { midenAddrToEvmAddr } from 'lib/agglayer/contract';
import { fetchDeposits, isAgglayerDepositClaimed, isAgglayerDepositReady } from 'lib/agglayer/status';
import { walletBridgeProvider } from 'lib/bridge/core/provider';
import { configKey } from 'lib/bridge/core/routes';
import {
  assertBridgeOperationCurrent,
  bridgeOperationOf,
  claimBridgeSourceAttempt,
  findAdmittedBridgeOperation,
  hasBridgeOperation,
  type BridgeOperationSnapshot
} from 'lib/bridge/operation';
import { matchesAgglayerReceiveDeposit } from 'lib/bridge/providers/agglayer/agglayer-status';
import {
  assertOwnedCctpArcReceipt,
  cctpSourceStillCurrent,
  fetchOwnedAttestedCctpMessage,
  ownedCctpSourceProof,
  recoverOwnedCctpSourceProof
} from 'lib/bridge/providers/xreserve/cctp-status';
import { MIDEN_DESTINATION_CHAIN_ID } from 'lib/epoch/config';
import { readEpochIntentStatus } from 'lib/epoch/intent-status';
import { RelayExpiredError, RelayNotSubmittedError, RelayRevertedError } from 'lib/evm-relay/errors';
import { RELAY_FINAL_JOB_RETENTION_SECONDS, type RelayJobCheck } from 'lib/evm-relay/submit';
import type { RelayJobRef } from 'lib/evm-relay/types';
import { getMessage } from 'lib/i18n/core';
import * as Repo from 'lib/miden/repo';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import {
  readRecordedBridgeSourceRoute,
  type BridgeOrphanCheck,
  type BridgeReceiveFailureStep,
  type BridgeTimeoutCctpForwardState,
  type BridgeTimeoutCctpProof,
  type BridgeTimeoutCctpReopened,
  type BridgeTimeoutDiagnostics,
  type BridgeTimeoutMintClaim,
  type BridgeTimeoutPhase
} from 'lib/telemetry/bridge-receive-failure';
import {
  fetchXReserveAttestations,
  matchUsdcxDepositAttestation,
  UsdcxAttestationMatch,
  UsdcxAttestationMismatchField,
  UsdcxDepositExpectation
} from 'lib/usdcx/attestation';
import {
  fetchAttestedCctpMessage,
  cctpAllowsManualExecution,
  isCctpForwardFailed,
  revertedExecuteLeg,
  stalledExecuteLeg,
  USDCX_EXECUTE_STALL_SEC
} from 'lib/usdcx/cctp';
import { usdcxSourceChains, UsdcxExecutorSource } from 'lib/usdcx/constant';
import { usdcxExpectedRemoteTokenFor, usdcxRemoteRecipientFor } from 'lib/usdcx/deposit-target';
import { DEFAULT_CHAIN_ID, EVM_CHAIN_DEFINITIONS } from 'lib/walletconnect/config';
import { EvmTransactionRevertedError, readEvmReceiptOutcome } from 'lib/walletconnect/receipt';

import {
  BRIDGE_DELIVERY_TIMED_OUT,
  BRIDGE_RECEIVE_MAX_AGE_MS,
  registerPendingBridgeIn,
  resolveBridgeInNoteId
} from './bridge-in';
import { getDepositMintClaim } from './bridge-in-claim';
import { isAttestedReady, resolveCutoffStart, withinDeliveryWindow } from './bridge-receive-window';
import { IBridgedReceiveExtraInputs, ITransaction, IUsdcxCctpLeg } from '../db/types';
import { updateBridgedReceivePhase } from '../transaction/complete';

const SUBMISSION_LOCK = 'bridge-receive-submission';
const INTERRUPTED_BEFORE_HASH = 'Bridge submission was interrupted before a transaction hash was recorded.';
const EPOCH_INTERRUPTED_BEFORE_INTENT = 'Bridge submission was interrupted before an intent was recorded.';

/**
 * A restored bridge row's delivery cannot be confirmed: the tracking state that
 * would resume it lives outside the dump, and the row's own contents are only as
 * trustworthy as the file they came from. If the bridged note really did land,
 * normal sync surfaces it on its own — this row is just the tracker.
 */
const RESTORED_BRIDGE_UNVERIFIABLE = 'Restored from a backup — delivery could not be verified.';

export interface BridgeReceiveLockManager {
  request(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: object | null) => Promise<void>
  ): Promise<void>;
}

const getNavigatorLocks = (): BridgeReceiveLockManager | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.locks;

function sameHash(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function firstString(source: unknown, key: string): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const value: unknown = Reflect.get(source, key);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * One read of the relay job of a row (`check`, a GET that signs nothing), or undefined when this wallet does not read
 * it: the source is not the relay address of an account of this wallet, the job is for another chain than the row,
 * the relay does not serve the chain, or the reference is not valid.
 */
async function checkRowRelayJob(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  job: RelayJobRef,
  rowChainId: number | undefined
): Promise<RelayJobCheck | undefined> {
  // Loaded on use: the relay source reads the wallet store, which the service worker does not load with this module.
  const { buildRelaySubmitter, findRelaySource } = await import('lib/evm-relay/source');
  const source = findRelaySource(inputs.sourceAddress);
  if (source === null) return undefined;
  if (rowChainId !== undefined && rowChainId !== job.chainId) {
    console.warn('[bridge-receive] relay job is for another chain', row.id);
    return undefined;
  }
  try {
    return await buildRelaySubmitter(source, job.chainId).check(job);
  } catch (error) {
    console.warn('[bridge-receive] relay job not readable', row.id, error);
    return undefined;
  }
}

type RelayJobFailure = NonNullable<Parameters<typeof updateBridgedReceivePhase>[2]>;

function relayFailure(messageKey: string, cause: Error): RelayJobFailure {
  return {
    error: getMessage(messageKey),
    errorId: 'raw_bridge_deposit_failed',
    failure: { step: 'wallet_deposit', cause, requestClient: 'relay', origin: 'reconciler' }
  };
}

/**
 * The failure of a row whose relay job ended with no executed batch, in the words of the deposit screen: the funds
 * are still at the relay address. Undefined for every other state. The relay deletes a final job
 * `RELAY_FINAL_JOB_RETENTION_SECONDS` after it became final, and the job was posted after the row was created, so a
 * `not-submitted` read from then on is not trusted: the job can have executed.
 */
function relayJobFailure(
  row: ITransaction,
  job: RelayJobRef,
  checked: RelayJobCheck,
  nowSec: number
): RelayJobFailure | undefined {
  switch (checked.state) {
    case 'reverted':
      return relayFailure('depositFlowRelayReverted', new RelayRevertedError(job.id, checked.hash));
    case 'expired':
      return relayFailure('depositFlowRelayExpired', new RelayExpiredError(job.id, checked.hash));
    case 'not-submitted':
      if (nowSec >= row.initiatedAt + RELAY_FINAL_JOB_RETENTION_SECONDS) return undefined;
      return relayFailure('depositFlowRelayExpired', new RelayNotSubmittedError(job));
    case 'succeeded':
    case 'pending':
    case 'unknown':
    default:
      return undefined;
  }
}

/** A write lands only while the row still holds `job` and no source hash: no other writer moved it on. */
function holdsRelayJob(job: RelayJobRef): (current: ITransaction) => boolean {
  return current => {
    const inputs: IBridgedReceiveExtraInputs | undefined = current.extraInputs;
    return inputs?.phase === 'submitting' && !inputs.evmTxHash && inputs.relayJob?.id === job.id;
  };
}

/**
 * agglayer and usdcx: the row's relay job on `rowChainId`, read once for this pass. `succeeded`: the screen's own
 * write after a mined deposit, the hash on the row; the next pass follows it on the hash path. `reverted`, `expired`,
 * `not-submitted`: the row fails. `pending`, `unknown`: the row stays as it is, and the delivery window ends it.
 */
async function reconcileDepositRelayJob(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  job: RelayJobRef,
  rowChainId: number | undefined
): Promise<void> {
  const checked = await checkRowRelayJob(row, inputs, job, rowChainId);
  if (checked === undefined) return;
  const canUpdate = holdsRelayJob(job);
  if (checked.state === 'succeeded') {
    await updateBridgedReceivePhase(row.id, 'submitting', { evmTxHash: checked.hash }, undefined, { canUpdate });
    return;
  }
  const failure = relayJobFailure(row, job, checked, Math.floor(Date.now() / 1000));
  if (failure !== undefined) await updateBridgedReceivePhase(row.id, 'failed', failure, undefined, { canUpdate });
}

/**
 * epoch: the row's relay job, read once for this pass. The Epoch SDK stops before it asks for an allocation when a
 * send fails, so the row cannot deliver: it fails when the job is final. `reverted`, `expired`, `not-submitted`: in
 * the words of the deposit screen (the funds are still at the relay address). `succeeded`: as interrupted before an
 * intent was recorded; a deposit that executed is in a lock of The Compact, which the locked-funds scan of Settings
 * finds. `pending`, `unknown`: the row stays as it is, and the delivery window ends it.
 */
async function reconcileEpochRelayJob(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  job: RelayJobRef,
  orphanCheck: BridgeOrphanCheck
): Promise<void> {
  const checked = await checkRowRelayJob(row, inputs, job, inputs.sourceChainId);
  if (checked === undefined) return;
  const canUpdate = holdsRelayJob(job);
  if (checked.state === 'succeeded') {
    await updateBridgedReceivePhase(
      row.id,
      'failed',
      {
        error: EPOCH_INTERRUPTED_BEFORE_INTENT,
        failure: { step: 'submission_interrupted', orphanCheck, origin: 'reconciler' }
      },
      undefined,
      { canUpdate }
    );
    return;
  }
  const failure = relayJobFailure(row, job, checked, Math.floor(Date.now() / 1000));
  if (failure !== undefined) await updateBridgedReceivePhase(row.id, 'failed', failure, undefined, { canUpdate });
}

async function reconcileAgglayerRow(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  orphanCheck: BridgeOrphanCheck
): Promise<void> {
  const operation = bridgeOperationOf(row);
  const originalStillBound = async () => {
    if (!hasBridgeOperation(row)) return true;
    if (
      !operation ||
      operation.sourceAttempt?.phase !== 'known' ||
      typeof operation.sourceAttempt.hash !== 'string' ||
      !isHash(operation.sourceAttempt.hash) ||
      operation.sourceAttempt.hash !== inputs.evmTxHash
    )
      return false;
    const original = await findAdmittedBridgeOperation(operation).catch(() => undefined);
    const recorded = original && bridgeOperationOf(original);
    return (
      original?.id === row.id &&
      recorded?.revision === operation.revision &&
      configKey(recorded.walletScope) === configKey(operation.walletScope)
    );
  };
  if (!(await originalStillBound())) return;
  if (!inputs.evmTxHash) {
    if (inputs.phase !== 'submitting') return;
    // A relay job that the deposit screen stored can still execute after its page closed. Do not fail such a row as
    // interrupted: read the job.
    if (inputs.relayJob !== undefined) {
      const rowChainId = inputs.agglayerRoute?.chainId ?? inputs.sourceChainId ?? DEFAULT_CHAIN_ID;
      await reconcileDepositRelayJob(row, inputs, inputs.relayJob, rowChainId);
      return;
    }
    await updateBridgedReceivePhase(row.id, 'failed', {
      error: INTERRUPTED_BEFORE_HASH,
      failure: { step: 'submission_interrupted', orphanCheck, origin: 'reconciler' }
    });
    return;
  }

  if (inputs.phase === 'submitting') {
    // A row saved before its route was is from DEFAULT_CHAIN_ID.
    const chainId = inputs.agglayerRoute?.chainId ?? inputs.sourceChainId ?? DEFAULT_CHAIN_ID;
    const chain = EVM_CHAIN_DEFINITIONS.find(candidate => candidate.id === chainId);
    if (!chain || !isHash(inputs.evmTxHash)) {
      console.warn('[bridge-receive] AggLayer receipt not readable', row.id);
      return;
    }
    // Only a confirmed revert fails the row: a failed row leaves reconciliation for good, so a deposit that
    // lands after an unreadable receipt would stay Failed. The delivery window bounds a dropped transaction.
    let outcome: Awaited<ReturnType<typeof readEvmReceiptOutcome>> = 'pending';
    try {
      outcome = await readEvmReceiptOutcome(inputs.evmTxHash, chain);
    } catch (error) {
      console.warn('[bridge-receive] AggLayer receipt read failed', row.id, error);
    }
    if (!(await originalStillBound())) return;
    if (outcome === 'reverted') {
      const revert = new EvmTransactionRevertedError(chain.name);
      await updateBridgedReceivePhase(row.id, 'failed', {
        error: revert.message,
        failure: { step: 'reconciler_receipt', cause: revert, origin: 'reconciler' }
      });
      return;
    }
    if (outcome === 'success') await updateBridgedReceivePhase(row.id, 'delivering');
  }

  try {
    const deposits = await fetchDeposits(midenAddrToEvmAddr(row.accountId), undefined, inputs.agglayerRoute);
    const deposit = deposits.find(
      candidate =>
        sameHash(candidate.tx_hash, inputs.evmTxHash!) &&
        (!hasBridgeOperation(row) ||
          (operation &&
            inputs.agglayerRoute &&
            matchesAgglayerReceiveDeposit(candidate, operation, inputs.agglayerRoute)))
    );
    if (
      deposit &&
      (isAgglayerDepositReady(deposit) || isAgglayerDepositClaimed(deposit)) &&
      (await originalStillBound())
    ) {
      await updateBridgedReceivePhase(row.id, 'ready');
    }
  } catch (error) {
    // Indexer outages are transient. Leave the row pending so the next tick can
    // retry instead of incorrectly failing delivery.
    console.warn('[bridge-receive] AggLayer status poll failed', row.id, error);
  }
}

async function reconcileEpochRow(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  orphanCheck: BridgeOrphanCheck
): Promise<void> {
  if (!inputs.intentNonce) {
    if (inputs.phase !== 'submitting') return;
    // A relay send whose outcome the Epoch store did not know: its job can still execute.
    if (inputs.relayJob !== undefined) {
      await reconcileEpochRelayJob(row, inputs, inputs.relayJob, orphanCheck);
      return;
    }
    await updateBridgedReceivePhase(row.id, 'failed', {
      error: EPOCH_INTERRUPTED_BEFORE_INTENT,
      failure: { step: 'submission_interrupted', orphanCheck, origin: 'reconciler' }
    });
    return;
  }

  await registerPendingBridgeIn(inputs.sourceAddress, inputs.intentNonce, {
    provider: 'epoch',
    sourceAmount: inputs.sourceAmount,
    sourceSymbol: inputs.sourceSymbol,
    intentNonce: inputs.intentNonce,
    evmTxHash: inputs.evmTxHash,
    bridgeReceiveTxId: row.id,
    epochAllocatorUrl: inputs.epochAllocatorUrl
  });

  try {
    const { getEpochReadOnlySdk } = await import('lib/epoch/sdk');
    const sdk = await getEpochReadOnlySdk(inputs.sourceAddress as `0x${string}`, inputs.epochAllocatorUrl);
    const results = await readEpochIntentStatus(sdk, inputs.sourceAddress, inputs.intentNonce);
    const noteId = results.map(result => firstString(result, 'midenNoteId')).find(Boolean);
    if (noteId) await resolveBridgeInNoteId(inputs.sourceAddress, inputs.intentNonce, noteId);
    const midenLeg = results.find(result => result.chainId === MIDEN_DESTINATION_CHAIN_ID);
    if (midenLeg && midenLeg.status.toLowerCase() === 'failed') {
      await updateBridgedReceivePhase(row.id, 'failed', {
        error: 'The Epoch bridge intent failed.',
        failure: { step: 'epoch_intent_failed', origin: 'reconciler' }
      });
    }
  } catch (error) {
    console.warn('[bridge-receive] Epoch reconcile poll failed', row.id, error);
  }
}

const USDCX_MISMATCH_ERRORS: Record<UsdcxAttestationMismatchField, string> = {
  remoteDomain: 'Circle attested this deposit to a different network.',
  remoteToken: 'Circle attested this deposit to a different token.',
  recipient: 'Circle attested this deposit to a different Miden account.',
  amount: 'Circle attested this deposit to a different amount.'
};

const USDCX_MISMATCH_STEPS: Record<UsdcxAttestationMismatchField, BridgeReceiveFailureStep> = {
  remoteDomain: 'usdcx_mismatch_domain',
  remoteToken: 'usdcx_mismatch_token',
  recipient: 'usdcx_mismatch_recipient',
  amount: 'usdcx_mismatch_amount'
};

const warnedUsdcxRows = new Set<string>();

// Once per row and reason: the watcher polls every 8 s and the verdict it reports does not change.
function warnUsdcxRowOnce(rowId: string, reason: string, detail?: unknown): void {
  const key = `${rowId}:${reason}`;
  if (warnedUsdcxRows.has(key)) return;
  warnedUsdcxRows.add(key);
  console.warn(`[bridge-receive] USDCx ${reason}`, rowId, detail);
}

/**
 * What the deposit signed: the recipient its writer persisted, else the one its account derives, as the deposit screen
 * derived it, so a row written before the recipient was kept still settles. Undefined when the row names no faucet or
 * amount, or its account is no account id.
 */
function usdcxExpectationOf(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs
): UsdcxDepositExpectation | undefined {
  if (row.faucetId === undefined || row.amount === undefined) return undefined;
  try {
    const signed = inputs.usdcxRemoteRecipient;
    return {
      remoteRecipient: signed !== undefined && isHash(signed) ? signed : usdcxRemoteRecipientFor(row.accountId),
      remoteToken: usdcxExpectedRemoteTokenFor(row.faucetId),
      amount: row.amount
    };
  } catch (error) {
    warnUsdcxRowOnce(row.id, 'deposit has no readable recipient or token', error);
    return undefined;
  }
}

/** Circle's verdict on the xReserve deposit `txHash` against what the row signed; undefined with nothing to ask. */
async function matchUsdcxDeposit(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  txHash: string | undefined,
  attestationApi: string | undefined
): Promise<UsdcxAttestationMatch | undefined> {
  if (txHash === undefined || !isHash(txHash)) return undefined;
  const expected = usdcxExpectationOf(row, inputs);
  if (expected === undefined) return undefined;
  return matchUsdcxDepositAttestation(await fetchXReserveAttestations(txHash, { baseUrl: attestationApi }), {
    ...expected,
    remoteDomain: inputs.usdcxMidenDomain
  });
}

/**
 * Circle's attestation of what the wallet signed proves the deposit, so the row becomes `ready`: Activity shows it as
 * Confirmed. An attestation of anything else fails the row, naming what differs. A row that has its hash but lost its
 * screen before the source-chain receipt settles the same way. The consume of the minted note then moves the row to
 * `received` (`takeUsdcxBridgeInInfo`).
 */
async function reconcileUsdcxRow(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  orphanCheck: BridgeOrphanCheck
): Promise<void> {
  // Reached only once no flow holds the submission: with no hash, nothing can ever move the row on, unless the deposit
  // screen stored a relay job, which can still execute after its page closed.
  if (inputs.phase === 'submitting' && !inputs.evmTxHash) {
    if (inputs.relayJob !== undefined) {
      await reconcileDepositRelayJob(
        row,
        inputs,
        inputs.relayJob,
        inputs.usdcxSource?.chain.id ?? inputs.sourceChainId
      );
      return;
    }
    await updateBridgedReceivePhase(row.id, 'failed', {
      error: INTERRUPTED_BEFORE_HASH,
      failure: {
        step: 'submission_interrupted',
        orphanCheck,
        sourceRoute: readRecordedBridgeSourceRoute(inputs.usdcxSource?.route) ?? 'unrecorded',
        origin: 'reconciler'
      }
    });
    return;
  }
  const source =
    inputs.usdcxSource ??
    (inputs.sourceChainId === undefined ? undefined : usdcxSourceChains().get(inputs.sourceChainId));
  try {
    if (source?.route === 'cctp-executor') {
      await reconcileUsdcxExecutorRow(row, inputs, source);
      return;
    }
    // A legacy Sepolia row has no source chain and reads the testnet service, the attestation default.
    const verdict = await matchUsdcxDeposit(row, inputs, inputs.evmTxHash, source?.attestationApi);
    switch (verdict?.kind) {
      case 'attested':
        await updateBridgedReceivePhase(row.id, 'ready');
        return;
      case 'mismatch':
        await updateBridgedReceivePhase(row.id, 'failed', {
          error: USDCX_MISMATCH_ERRORS[verdict.field],
          failure: { step: USDCX_MISMATCH_STEPS[verdict.field], origin: 'reconciler' }
        });
        return;
      case 'unreadable':
        warnUsdcxRowOnce(row.id, 'attestation unreadable', inputs.evmTxHash);
        return;
      default:
        return;
    }
  } catch (error) {
    if (hasBridgeOperation(row)) console.warn('[bridge-receive] owned USDCx status unavailable');
    else console.warn('[bridge-receive] USDCx attestation poll failed', row.id, error);
  }
}

/** A leg that holds the message to execute again, whose hash has been unmined for the whole stall window. */
function executeStalled(row: ITransaction, leg: IUsdcxCctpLeg): boolean {
  if (leg.message === undefined || leg.attestation === undefined) return false;
  // A hash saved before the stamp existed is timed from the deposit, which only ever reopens it sooner.
  const savedAt = leg.executeSavedAt ?? row.initiatedAt;
  return Math.floor(Date.now() / 1000) - savedAt >= USDCX_EXECUTE_STALL_SEC;
}

/**
 * An executor-route deposit has two Circle attestations. First Iris attests the CCTP burn. A forwarded burn
 * is then executed on Arc by Circle, and the reconciler waits for the forward transaction hash; a forward
 * Circle gave up on, or a burn made before every burn was forwarded, keeps the attested message on the row,
 * where the status screen and Activity offer the execute. Once an Arc transaction hash is on the row, from either side, the reconciler
 * asks xReserve's attestation service for it, which is the deposit, and the row becomes `ready` as a direct
 * deposit would. An Arc execute that reverted, seen here or by the foreground hook, or that stayed unmined past
 * the stall window, reopens the leg for the wallet to execute, and its hash is never adopted again.
 */
async function reconcileUsdcxExecutorRow(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  source: UsdcxExecutorSource
): Promise<void> {
  const leg = inputs.cctp;
  if (!leg) return;
  const { target } = source;
  const owned = hasBridgeOperation(row);
  const original = owned ? ownedCctpSourceProof(row, source) : undefined;
  if (owned && !original) return;
  if (leg.executeTxHash) {
    let verifiedOutcome: 'success' | 'pending' | 'reverted' | undefined;
    if (original) {
      if (!isHash(leg.executeTxHash)) return;
      const hash = leg.executeTxHash;
      verifiedOutcome = await readEvmReceiptOutcome(hash, target.chain, receipt =>
        assertOwnedCctpArcReceipt(row, source, original, hash, receipt)
      );
      if (verifiedOutcome !== 'success') {
        if (verifiedOutcome === 'reverted')
          await updateBridgedReceivePhase(row.id, 'delivering', {
            cctp: revertedExecuteLeg(leg.sourceDomain, hash)
          });
        else if (executeStalled(row, leg))
          await updateBridgedReceivePhase(row.id, 'delivering', {
            cctp: stalledExecuteLeg(leg.sourceDomain, hash)
          });
        return;
      }
    }
    const verdict = await matchUsdcxDeposit(row, inputs, leg.executeTxHash, target.attestationApi);
    if (verdict?.kind === 'attested') {
      await updateBridgedReceivePhase(row.id, 'ready');
      return;
    }
    // The hash can be a forward Iris reported rather than a transaction this wallet signed: a mismatch only warns.
    if (verdict?.kind === 'mismatch' || verdict?.kind === 'unreadable') {
      warnUsdcxRowOnce(row.id, `execute attestation ${verdict.kind}`, leg.executeTxHash);
      return;
    }
    if (!isHash(leg.executeTxHash)) return;
    // The foreground hook sees a revert only while its screen is open.
    const outcome = verifiedOutcome ?? (await readEvmReceiptOutcome(leg.executeTxHash, target.chain));
    if (outcome === 'reverted') {
      await updateBridgedReceivePhase(row.id, 'delivering', {
        cctp: revertedExecuteLeg(leg.sourceDomain, leg.executeTxHash)
      });
    } else if (outcome === 'pending' && executeStalled(row, leg)) {
      await updateBridgedReceivePhase(row.id, 'delivering', {
        cctp: stalledExecuteLeg(leg.sourceDomain, leg.executeTxHash)
      });
    }
    return;
  }
  // A stalled execute can still mine, and its deposit then lands the row.
  if (leg.stalledExecuteTxHash) {
    const hash = leg.stalledExecuteTxHash;
    const verified =
      !original ||
      (isHash(hash) &&
        (await readEvmReceiptOutcome(hash, target.chain, receipt =>
          assertOwnedCctpArcReceipt(row, source, original, hash, receipt)
        )) === 'success');
    const verdict = verified ? await matchUsdcxDeposit(row, inputs, hash, target.attestationApi) : undefined;
    if (verdict?.kind === 'attested') {
      await updateBridgedReceivePhase(row.id, 'ready');
      return;
    }
  }
  const manual = leg.executeAttempt;
  const job = leg.executeRelayJob;
  if (job) {
    const checked = await checkRowRelayJob(row, inputs, job, target.chain.id);
    const succeeded = checked?.state === 'succeeded';
    if (!succeeded && checked?.state !== 'reverted' && checked?.state !== 'expired') return;
    await updateBridgedReceivePhase(
      row.id,
      'delivering',
      {
        cctp: {
          sourceDomain: leg.sourceDomain,
          executeRelayJob: undefined,
          executeAttempt: succeeded && manual ? { ...manual, phase: 'known', hash: checked.hash } : undefined,
          ...(succeeded && { executeTxHash: checked.hash })
        }
      },
      undefined,
      {
        onlyIfNoExecuteHash: true,
        canUpdate: current => {
          const latest = current.extraInputs;
          return (
            !current.recovered &&
            latest?.provider === 'usdcx' &&
            latest.phase === 'delivering' &&
            latest.sourceAddress === inputs.sourceAddress &&
            latest.evmTxHash === inputs.evmTxHash &&
            latest.cctp?.executeRelayJob?.id === job.id &&
            (!owned || cctpSourceStillCurrent(row, current))
          );
        }
      }
    );
    return;
  }
  if (
    original &&
    leg.message &&
    leg.attestation &&
    manual?.phase === 'known' &&
    typeof manual.hash === 'string' &&
    isHash(manual.hash) &&
    ![leg.revertedExecuteTxHash, leg.stalledExecuteTxHash].some(
      hash => hash?.toLowerCase() === manual.hash?.toLowerCase()
    )
  ) {
    await updateBridgedReceivePhase(
      row.id,
      'delivering',
      { cctp: { sourceDomain: leg.sourceDomain, executeTxHash: manual.hash } },
      undefined,
      { onlyIfNoExecuteHash: true }
    );
    return;
  }
  const canUpdate = original ? (current: ITransaction) => cctpSourceStillCurrent(row, current) : undefined;
  // Keep a historical pair as delivery evidence: clearing it can time out the row before Iris next answers.
  // The CTA and wallet reservation both veto a pair that still belongs to Circle's forward.
  const manualAllowed = cctpAllowsManualExecution(leg);
  if (leg.attestation && !leg.forwarded && (!original || manualAllowed)) return;
  const attested = original
    ? await fetchOwnedAttestedCctpMessage(row, source, original)
    : await fetchAttestedCctpMessage(leg.sourceDomain, inputs.evmTxHash, { baseUrl: source.irisApi });
  if (!attested) return;
  const forwardTxHash = attested.forwardTxHash;
  const forwardRefused =
    forwardTxHash !== undefined &&
    [leg.revertedExecuteTxHash, leg.stalledExecuteTxHash].some(
      hash => hash !== undefined && sameHash(forwardTxHash, hash)
    );
  if (attested.forwardTxHash && !forwardRefused) {
    await updateBridgedReceivePhase(
      row.id,
      'delivering',
      {
        cctp: {
          sourceDomain: leg.sourceDomain,
          executeTxHash: attested.forwardTxHash,
          forwardState: attested.forwardState,
          ...(original && { message: attested.message, attestation: attested.attestation })
        }
      },
      undefined,
      { onlyIfNoExecuteHash: true, ...(canUpdate && { canUpdate }) }
    );
    return;
  }
  const keepStagedProof = forwardRefused && leg.attestation !== undefined;
  if (keepStagedProof || !cctpAllowsManualExecution({ ...leg, forwardState: attested.forwardState })) {
    if (attested.forwardState !== leg.forwardState) {
      const progress = { cctp: { sourceDomain: leg.sourceDomain, forwardState: attested.forwardState } };
      if (canUpdate) await updateBridgedReceivePhase(row.id, 'delivering', progress, undefined, { canUpdate });
      else await updateBridgedReceivePhase(row.id, 'delivering', progress);
    }
    return;
  }
  if (leg.attestation && manualAllowed) return;
  const execution = {
    cctp: {
      sourceDomain: leg.sourceDomain,
      message: attested.message,
      attestation: attested.attestation,
      forwardState: attested.forwardState
    }
  };
  if (canUpdate) await updateBridgedReceivePhase(row.id, 'delivering', execution, undefined, { canUpdate });
  else await updateBridgedReceivePhase(row.id, 'delivering', execution);
}

function classifyTimeoutPhase(phase: unknown): BridgeTimeoutPhase {
  return phase === 'submitting' || phase === 'delivering' || phase === 'ready' ? phase : 'other';
}

function classifyCctpForwardState(raw: unknown): BridgeTimeoutCctpForwardState {
  if (raw === undefined) return 'absent';
  if (typeof raw !== 'string') return 'other';
  const trimmed = raw.trim();
  if (!trimmed) return 'absent';
  if (isCctpForwardFailed(trimmed)) return 'failed';
  const upper = trimmed.toUpperCase();
  if (upper === 'PENDING') return 'pending';
  if (upper === 'COMPLETE') return 'complete';
  return 'other';
}

function classifyCctpProof(leg: IUsdcxCctpLeg): BridgeTimeoutCctpProof {
  const hasMessage = leg.message !== undefined;
  const hasAttestation = leg.attestation !== undefined;
  if (hasMessage && hasAttestation) return 'both';
  if (hasMessage) return 'message_only';
  if (hasAttestation) return 'attestation_only';
  return 'none';
}

function classifyCctpReopened(leg: IUsdcxCctpLeg): BridgeTimeoutCctpReopened {
  const hasReverted = leg.revertedExecuteTxHash !== undefined;
  const hasStalled = leg.stalledExecuteTxHash !== undefined;
  if (hasReverted && hasStalled) return 'both';
  if (hasReverted) return 'reverted';
  if (hasStalled) return 'stalled';
  return 'none';
}

function buildDeliveryTimeoutDiagnostics(
  row: ITransaction,
  inputs: IBridgedReceiveExtraInputs,
  mintClaim: BridgeTimeoutMintClaim
): BridgeTimeoutDiagnostics {
  const base: BridgeTimeoutDiagnostics = {
    bridgeTimeoutPhase: classifyTimeoutPhase(inputs.phase),
    bridgeTimeoutCutoffBasis: resolveCutoffStart(row, inputs).basis,
    bridgeTimeoutMintClaim: mintClaim,
    bridgeTimeoutSourceHash: inputs.evmTxHash ? 'present' : 'absent',
    bridgeTimeoutOwned: hasBridgeOperation(row) ? 'yes' : 'no'
  };
  if (inputs.provider !== 'usdcx') return base;
  const leg = inputs.cctp;
  if (!leg) return { ...base, bridgeTimeoutCctpLeg: 'absent' };
  return {
    ...base,
    bridgeTimeoutCctpLeg: 'present',
    bridgeTimeoutCctpForwarded: leg.forwarded === true ? 'yes' : leg.forwarded === false ? 'no' : 'unrecorded',
    bridgeTimeoutCctpForwardState: classifyCctpForwardState(leg.forwardState),
    bridgeTimeoutCctpProof: classifyCctpProof(leg),
    bridgeTimeoutCctpExecuteHash: leg.executeTxHash !== undefined ? 'present' : 'absent',
    bridgeTimeoutCctpReopened: classifyCctpReopened(leg)
  };
}

function sameTimeoutDiagnostics(left: BridgeTimeoutDiagnostics, right: BridgeTimeoutDiagnostics): boolean {
  const leftKeys = Object.keys(left) as (keyof BridgeTimeoutDiagnostics)[];
  const rightKeys = Object.keys(right) as (keyof BridgeTimeoutDiagnostics)[];
  return leftKeys.length === rightKeys.length && leftKeys.every(key => left[key] === right[key]);
}

function canCommitDeliveryTimeout(
  snapshot: IBridgedReceiveExtraInputs,
  expectedTimeout: BridgeTimeoutDiagnostics,
  mintClaim: BridgeTimeoutMintClaim,
  cutoffSec: number
): (current: ITransaction) => boolean {
  return current => {
    const latest: IBridgedReceiveExtraInputs | undefined = current.extraInputs;
    if (latest === undefined || latest.provider !== snapshot.provider || latest.readyAt !== snapshot.readyAt) {
      return false;
    }
    if (
      readRecordedBridgeSourceRoute(latest.usdcxSource?.route) !==
      readRecordedBridgeSourceRoute(snapshot.usdcxSource?.route)
    ) {
      return false;
    }
    if (withinDeliveryWindow(current, latest, cutoffSec)) return false;
    return sameTimeoutDiagnostics(buildDeliveryTimeoutDiagnostics(current, latest, mintClaim), expectedTimeout);
  };
}

/**
 * Whether the minted note of an attested deposit is assigned to it (`getDepositMintClaim`). A read that fails gives
 * `read_failed`, so the row times out as before: a timed-out attested deposit still takes its note.
 */
async function readMintClaimStatus(row: ITransaction): Promise<'present' | 'none' | 'read_failed'> {
  try {
    return (await getDepositMintClaim(row)) !== undefined ? 'present' : 'none';
  } catch (error) {
    console.warn('[bridge-receive] could not read the claim of a deposit note', row.id, error);
    return 'read_failed';
  }
}

async function reconcileRow(
  row: ITransaction,
  cutoffSec: number,
  resumeOrphans: boolean,
  orphanCheck: BridgeOrphanCheck
): Promise<void> {
  const inputs: IBridgedReceiveExtraInputs | undefined = row.extraInputs;
  if (inputs === undefined || inputs.provider === 'near-intents') return;
  // Terminalize rather than skip. Resuming would register a pending bridge-in
  // for the dump's `sourceAddress` and drive the incoming-funds UI off it with
  // no user action - but merely skipping strands the row: these rows are born
  // `Completed` with their lifecycle in `extraInputs.phase`, and the only other
  // writers of that phase are driven by the pending-bridge-in registry, which
  // lives in platform storage and does NOT travel in the dump. The row would
  // read "Delivering" forever and keep suppressing its linked consume row.
  if (row.restoredFromBackup) {
    await updateBridgedReceivePhase(row.id, 'failed', { error: RESTORED_BRIDGE_UNVERIFIABLE });
    return;
  }
  if (hasBridgeOperation(row) && inputs.phase === 'submitting' && !inputs.evmTxHash && !inputs.intentNonce) {
    const operation = bridgeOperationOf(row);
    if (inputs.provider === 'agglayer' && operation?.approvals?.length && inputs.agglayerRoute) {
      const { recoverAgglayerApprovals } = await import('lib/bridge/providers/agglayer/approval');
      const { agglayerReadClient } = await import('lib/bridge/providers/agglayer/provider');
      await recoverAgglayerApprovals(operation, agglayerReadClient(inputs.agglayerRoute.chainId));
    } else if (inputs.provider === 'usdcx' && operation?.approvals?.length && inputs.sourceChainId !== undefined) {
      const { recoverTokenApprovals } = await import('lib/bridge/evm/token-approval');
      const { xreserveReadClient } = await import('lib/bridge/providers/xreserve/provider');
      await recoverTokenApprovals(operation, xreserveReadClient(inputs.sourceChainId));
    }
    return;
  }
  const operation = bridgeOperationOf(row);
  const originalSourceRoute =
    operation?.review.route.recovery.config.supportedEvmChains[operation.review.route.source.network]?.bridges.usdcx
      ?.deposit;
  if (
    hasBridgeOperation(row) &&
    inputs.provider === 'usdcx' &&
    inputs.evmTxHash &&
    (inputs.usdcxSource?.route === 'cctp-executor' || originalSourceRoute?.route === 'executor') &&
    (inputs.usdcxSource?.route !== 'cctp-executor' || !ownedCctpSourceProof(row, inputs.usdcxSource))
  ) {
    if (inputs.usdcxSource?.route === 'cctp-executor') await recoverOwnedCctpSourceProof(row, inputs.usdcxSource);
    return;
  }
  if (!withinDeliveryWindow(row, inputs, cutoffSec)) {
    // The note of an attested deposit is on Miden and remains assigned while its claim is live or failed, so the
    // delivery did not time out. Only a row that `takeUsdcxBridgeInInfo` pairs at any age stays open, so a later claim
    // always finds it.
    let mintClaim: BridgeTimeoutMintClaim = 'not_checked';
    if (isAttestedReady(inputs)) {
      const claimStatus = await readMintClaimStatus(row);
      if (claimStatus === 'present') return;
      mintClaim = claimStatus;
    }
    const timeout = buildDeliveryTimeoutDiagnostics(row, inputs, mintClaim);
    await updateBridgedReceivePhase(
      row.id,
      'failed',
      {
        error: BRIDGE_DELIVERY_TIMED_OUT,
        failure: {
          step: 'delivery_timed_out',
          origin: 'reconciler',
          timeout
        }
      },
      undefined,
      { canUpdate: canCommitDeliveryTimeout(inputs, timeout, mintClaim, cutoffSec) }
    );
    return;
  }
  // Circle already attested a ready row; only its mint's consume moves it on.
  if (inputs.phase === 'ready') return;
  if (inputs.phase === 'submitting' && !resumeOrphans) return;

  switch (inputs.provider) {
    case 'agglayer':
      await reconcileAgglayerRow(row, inputs, orphanCheck);
      return;
    case 'usdcx':
      await reconcileUsdcxRow(row, inputs, orphanCheck);
      return;
    case 'epoch':
      await reconcileEpochRow(row, inputs, orphanCheck);
      return;
    default:
      return;
  }
}

async function readUnsettledRows(): Promise<ITransaction[]> {
  return Repo.transactions
    .where('type')
    .equals('bridged-receive')
    .filter(tx => {
      // Optional-chained: a throw in here rejects the whole `toArray()`, which
      // this function's only caller swallows - so one legacy or partially
      // written row without `extraInputs` would silently disable reconciliation
      // for every genuine row, on every tick.
      const inputs: IBridgedReceiveExtraInputs | undefined = tx.extraInputs;
      if (
        inputs === undefined ||
        inputs.provider === 'near-intents' ||
        inputs.phase === 'received' ||
        inputs.phase === 'failed'
      )
        return false;
      // A ready USDCx row stays for the cutoff alone: no consume tagged it, so it could otherwise read Confirmed
      // forever. A restored one is left out, since reading it would fail it.
      if (inputs.phase === 'ready') return inputs.provider === 'usdcx' && tx.restoredFromBackup !== true;
      return true;
    })
    .toArray();
}

/**
 * A deposit screen creates its `bridged-receive` row in phase `submitting` before
 * the EVM wallet signs, and writes the hash (AggLayer) or intent nonce (Epoch)
 * only afterwards. Such a row is an orphan only when the flow that created it is
 * gone, so the flow holds `bridge-receive-submission` in shared mode while it
 * drives the row, and a reconcile pass reads its rows under the same lock taken
 * exclusively with `ifAvailable`: rows read while no flow holds it cannot have a
 * live owner. Web Locks span every page of the origin and are released when a
 * page dies. Without them an in-realm counter stands in for the same rule.
 */
export function createBridgeReceiveReconciler({
  getLocks = getNavigatorLocks
}: {
  getLocks?: () => BridgeReceiveLockManager | undefined;
} = {}) {
  let liveSubmissions = 0;
  let startedSubmissions = 0;

  /** Resolves with the new row's id as soon as `create` returns it; the lock is held until `drive` settles. */
  function startSubmission(
    create: () => Promise<string>,
    drive: (txId: string, claimed?: BridgeOperationSnapshot) => Promise<void>
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const run = async () => {
        let txId: string;
        try {
          txId = await create();
        } catch (error) {
          reject(error);
          return;
        }
        resolve(txId);
        try {
          const row = await Repo.transactions.get(txId);
          if (!row) return;
          if (hasBridgeOperation(row)) {
            const operation = bridgeOperationOf(row);
            const inputs: IBridgedReceiveExtraInputs | undefined = row.extraInputs;
            if (
              !operation ||
              row.type !== 'bridged-receive' ||
              row.restoredFromBackup ||
              row.recovered ||
              !inputs ||
              operation.review.route.mode !== 'receive' ||
              inputs.provider !== walletBridgeProvider(operation.review.route.provider)
            )
              return;
            // Epoch's existing store is its irreversible source owner; claiming here as well would suppress its first solve.
            if (inputs.provider !== 'epoch') {
              if ((await claimBridgeSourceAttempt(operation.operationId, operation.revision)) !== 'claimed') return;
              const claimedRow = await Repo.transactions.get(txId);
              const claimed = claimedRow && bridgeOperationOf(claimedRow);
              const claimedInputs: IBridgedReceiveExtraInputs | undefined = claimedRow?.extraInputs;
              if (
                !claimedRow ||
                !claimed ||
                claimed.operationId !== operation.operationId ||
                claimed.revision === operation.revision ||
                claimed.sourceAttempt?.phase !== 'running' ||
                claimedInputs?.phase !== 'submitting' ||
                claimedInputs.evmTxHash ||
                claimedInputs.intentNonce
              )
                return;
              assertBridgeOperationCurrent(claimedRow, operation);
              await drive(txId, claimed);
              return;
            }
          }
          await drive(txId);
        } catch {
          console.error('[bridge-receive] deposit submission failed');
        }
      };

      const locks = getLocks();
      if (locks) {
        locks.request(SUBMISSION_LOCK, { mode: 'shared' }, run).catch(reject);
        return;
      }
      liveSubmissions += 1;
      startedSubmissions += 1;
      void run().finally(() => {
        liveSubmissions -= 1;
      });
    });
  }

  interface RowsRead {
    rows: ITransaction[];
    resumeOrphans: boolean;
    orphanCheck: BridgeOrphanCheck;
  }

  async function readRows(): Promise<RowsRead> {
    const locks = getLocks();
    if (locks) {
      let read: RowsRead = { rows: [], resumeOrphans: false, orphanCheck: 'origin_lock' };
      await locks.request(SUBMISSION_LOCK, { ifAvailable: true }, async lock => {
        read = { rows: await readUnsettledRows(), resumeOrphans: lock !== null, orphanCheck: 'origin_lock' };
      });
      return read;
    }
    // A flow that was live at the start, or started during the read, may have
    // written after its row was read, so only a quiet read resumes orphans.
    const idle = liveSubmissions === 0;
    const started = startedSubmissions;
    const rows = await readUnsettledRows();
    return {
      rows,
      resumeOrphans: idle && liveSubmissions === 0 && startedSubmissions === started,
      orphanCheck: 'realm_idle'
    };
  }

  /**
   * Poll every unsettled EVM→Miden row once, for both providers, without ever
   * queueing a Miden transaction. The app-root `BridgeIntentWatcher` runs this on
   * an interval; keeping the operation one-shot prevents hidden background
   * timers, and one read per pass keeps the tick to a single query of the `type`
   * index.
   */
  async function reconcile(): Promise<void> {
    // The watcher's first pass can run before this realm read its stored copy, and a row with no saved route is
    // classified (and timed out) by the document; from storage, never the network.
    await initBridgeConfig();
    const { rows, resumeOrphans, orphanCheck } = await readRows();
    const cutoffSec = Math.floor((Date.now() - BRIDGE_RECEIVE_MAX_AGE_MS) / 1000);

    // All at once: each row waits only on its own provider, so a slow receipt or a timed-out status read never delays
    // another row. Each row writes only itself, and registry writes take the registry lock.
    await Promise.all(
      rows.map(row =>
        reconcileRow(row, cutoffSec, resumeOrphans, orphanCheck).catch((error: unknown) => {
          // One row's failing write or registry call must not end the pass for the other rows.
          console.warn('[bridge-receive] reconcile failed', row.id, row.extraInputs?.provider, error);
        })
      )
    );
  }

  return { startSubmission, reconcile };
}

const reconciler = createBridgeReceiveReconciler();
export const startBridgeReceiveSubmission = reconciler.startSubmission;
export const reconcileBridgedReceives = reconciler.reconcile;
