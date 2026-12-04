import { ITransaction } from 'lib/miden/db/types';
import { isGuardianKeyCommitment } from 'lib/miden/guardian/key-commitment';
import type { GuardianRecoveryAction } from 'lib/shared/types';

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Ceiling for an authorization a pipeline has started. It is RELAXED, never
 * removed: a run can legitimately park for a long time (a local prove, a
 * user-facing sign), but a pipeline that never settles, a release that fails on
 * the intercom path, and a cancelled row all leave the key resident otherwise,
 * because none of them reaches `clearRecoveryAuthorization`. Same rule the WASM
 * lock watchdog learned in #775: stopping the clock makes the backstop optional
 * through the escape hatch the fix itself added.
 *
 * It is deliberately LONGER than every other bound that governs a live recovery
 * transaction, so it can only ever fire on a pipeline nothing else reclaimed:
 * MAX_QUEUED_AGE caps a queued row at 30 min, the WASM paused watchdog caps a
 * single hold at 30 min, and same-account Guardian ops serialize behind a lock a
 * sibling can hold through an unbounded local prove. A ceiling equal to any of
 * those could zero a key between `beginRecoveryAuthorization` and the first
 * signature, which is a worse failure than the one this exists to prevent: the
 * user would have to re-enter a seed phrase mid-recovery.
 */
const ACTIVE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

interface Authorization {
  binding: string;
  publicKey: string;
  secret: Uint8Array;
  active: boolean;
  timer: ReturnType<typeof setTimeout>;
}

const authorizations = new Map<string, Authorization>();

export function isRecoveryTransaction(transaction: ITransaction): boolean {
  switch (transaction.type) {
    case 'switch-guardian':
    case 'replace-hot-key':
    case 'switch-signature-scheme':
    case 'update-procedure-threshold':
      return true;
    default:
      return false;
  }
}

export function getRecoveryAction(transaction: ITransaction): GuardianRecoveryAction {
  const accountId = transaction.accountId;
  switch (transaction.type) {
    case 'replace-hot-key': {
      const target = transaction.extraInputs?.revokedSignerCommitment;
      if (target !== undefined) {
        if (typeof target !== 'string' || !/^0x[0-9a-f]{64}$/i.test(target)) {
          throw new Error('Invalid signer commitment');
        }
        return { type: transaction.type, accountId, revokedSignerCommitment: target };
      }
      return { type: transaction.type, accountId };
    }
    case 'switch-guardian': {
      const endpoint = transaction.extraInputs?.newGuardianEndpoint;
      if (typeof endpoint !== 'string' || !endpoint) throw new Error('Invalid Guardian target');
      return { type: transaction.type, accountId, newGuardianEndpoint: endpoint };
    }
    case 'switch-signature-scheme': {
      const {
        guardianEndpoint,
        initialCommitment,
        guardianCommitment,
        oldSignerCommitments,
        maxFee,
        targetScheme = 'falcon',
        newHotCommitment,
        newColdCommitment
      } = transaction.extraInputs ?? {};
      if (
        typeof guardianEndpoint !== 'string' ||
        guardianEndpoint.length === 0 ||
        !isGuardianKeyCommitment(initialCommitment) ||
        !isGuardianKeyCommitment(guardianCommitment) ||
        !Array.isArray(oldSignerCommitments) ||
        oldSignerCommitments.length !== 2 ||
        !isGuardianKeyCommitment(oldSignerCommitments[0]) ||
        !isGuardianKeyCommitment(oldSignerCommitments[1]) ||
        typeof maxFee !== 'string' ||
        !/^[1-9][0-9]{0,19}$/.test(maxFee) ||
        (targetScheme !== 'ecdsa' && targetScheme !== 'falcon') ||
        ((newHotCommitment !== undefined || newColdCommitment !== undefined) &&
          (!isGuardianKeyCommitment(newHotCommitment) || !isGuardianKeyCommitment(newColdCommitment)))
      ) {
        throw new Error('Invalid signature switch terms');
      }
      return {
        type: transaction.type,
        accountId,
        guardianEndpoint,
        initialCommitment,
        guardianCommitment,
        oldSignerCommitments: [oldSignerCommitments[0], oldSignerCommitments[1]],
        maxFee,
        targetScheme,
        newHotCommitment,
        newColdCommitment
      };
    }
    case 'update-procedure-threshold': {
      const procedure = transaction.extraInputs?.procedure;
      const threshold = transaction.extraInputs?.threshold;
      if (typeof procedure !== 'string' || typeof threshold !== 'number')
        throw new Error('Invalid procedure threshold');
      return { type: transaction.type, accountId, procedure, threshold };
    }
    default:
      throw new Error('This action does not use a recovery key');
  }
}

function binding(transaction: ITransaction): string {
  return JSON.stringify(getRecoveryAction(transaction));
}

export function clearRecoveryAuthorization(transactionId: string): void {
  const authorization = authorizations.get(transactionId);
  if (!authorization) return;
  clearTimeout(authorization.timer);
  authorization.secret.fill(0);
  authorizations.delete(transactionId);
}

export function clearRecoveryAuthorizations(): void {
  for (const transactionId of authorizations.keys()) clearRecoveryAuthorization(transactionId);
}

export function authorizeRecovery(transaction: ITransaction, publicKey: string, secret: Uint8Array): void {
  clearRecoveryAuthorization(transaction.id);
  const timer = setTimeout(() => {
    const authorization = authorizations.get(transaction.id);
    if (!authorization?.active) clearRecoveryAuthorization(transaction.id);
  }, IDLE_TIMEOUT_MS);
  authorizations.set(transaction.id, { binding: binding(transaction), publicKey, secret, active: false, timer });
}

export function getRecoveryAuthorization(transaction: ITransaction, publicKey: string): Uint8Array | undefined {
  // A non-recovery transaction (send, claim, swap) never has an authorization,
  // and `binding` throws for it. Answer before it is computed.
  if (!isRecoveryTransaction(transaction)) return undefined;
  const authorization = authorizations.get(transaction.id);
  if (authorization?.binding !== binding(transaction) || authorization.publicKey !== publicKey) return undefined;
  // A pipeline that is still signing is making progress. Bound the time since the
  // LAST use rather than the total, so a legitimately long run is never cut off
  // mid-transaction while a stalled one still expires: a hold can legitimately
  // spend its whole paused WASM budget plus unpaused time, and sequential holds
  // share it, so a total-time ceiling would have a false-positive window.
  if (authorization.active) {
    clearTimeout(authorization.timer);
    authorization.timer = setTimeout(() => clearRecoveryAuthorization(transaction.id), ACTIVE_TIMEOUT_MS);
  }
  return authorization.secret;
}

/**
 * The cold public key the seed prompt derived for this transaction. An account
 * imported from a hot key only stores no cold public key, so this is the only
 * place the pipeline can read it from.
 */
export function getAuthorizedRecoveryPublicKey(transaction: ITransaction): string | undefined {
  if (!isRecoveryTransaction(transaction)) return undefined;
  const authorization = authorizations.get(transaction.id);
  if (authorization?.binding !== binding(transaction)) return undefined;
  return authorization.publicKey;
}

export function beginRecoveryAuthorization(transaction: ITransaction, publicKey: string): boolean {
  if (!getRecoveryAuthorization(transaction, publicKey)) return false;
  const authorization = authorizations.get(transaction.id);
  if (!authorization) return false;
  // Keep the key until the current pipeline stops. It can need several signatures,
  // so the idle timeout is replaced by the relaxed active ceiling rather than
  // dropped: nothing else guarantees the key is ever zeroed.
  authorization.active = true;
  clearTimeout(authorization.timer);
  authorization.timer = setTimeout(() => clearRecoveryAuthorization(transaction.id), ACTIVE_TIMEOUT_MS);
  return true;
}
