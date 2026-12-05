import { Account } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';

import { getMessage } from 'lib/i18n';
import * as Repo from 'lib/miden/repo';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { isDelegateProofEnabledAsync } from 'lib/settings/helpers';
import { b64ToU8, u8ToB64 } from 'lib/shared/helpers';
import type { GuardianSignatureSchemeStatus, WalletAccount } from 'lib/shared/types';

import { getAllUncompletedTransactions, getUncompletedTransactions, getUnconfirmedTransactions } from './get';
import { settleUncommittedSignatureSwitch } from './reconcile-unconfirmed';
import { writeCommittedCompleted } from './terminal-write';
import { PublicError } from '../back/defaults';
import { midenClientProxy } from '../back/miden-client-proxy';
import { getRecoveryAction } from '../back/recovery-authorization';
import { ITransactionStatus, SwitchSignatureSchemeTransaction, type ITransaction } from '../db/types';
import { clearGuardianServiceFor, type GuardianAccountProvider } from '../front/guardian-manager';
import { insertGuardianAccountMonotonically } from '../guardian/account';
import { configureGuardianAccount } from '../guardian/configure';
import { didDirectSwitchLand, readChainAccountCommitment } from '../guardian/direct-switch';
import { withTimeout } from '../guardian/discover';
import { withGuardianProbe } from '../guardian/native-http';
import { withGuardianAccountLock } from '../guardian/serialize';
import {
  inspectSignaturePolicy,
  isQualifiedFalconGuardian,
  quoteGuardianSignatureSwitch
} from '../guardian/signature-switch';
import { WalletSigner } from '../guardian/signer';
import { accountRefToSdk, canonicalWalletAccountId, sameWalletAccountId } from '../sdk/helpers';
import { assertWasmHoldCurrent, getMidenClient, withWasmClientLock } from '../sdk/miden-client';
import { readWasmHandle, rethrowTrapOrKill } from '../sdk/sdk-error-code';

async function pendingAccountWrites(accountId: string) {
  const [queued, uncertain] = await Promise.all([getUncompletedTransactions(accountId), getUnconfirmedTransactions()]);
  return [...queued, ...uncertain.filter(row => sameWalletAccountId(row.accountId, accountId))].filter(
    row => !row.restoredFromBackup
  );
}

export async function readSignatureSwitchStatus(
  account: WalletAccount | undefined
): Promise<GuardianSignatureSchemeStatus> {
  const writes = account ? await pendingAccountWrites(account.publicKey) : [];
  const pendingSwitch = writes.find(row => row.type === 'switch-signature-scheme');
  if (pendingSwitch) {
    return {
      scheme: null,
      pending: true,
      pendingTransactionId: pendingSwitch.id,
      eligibility: { canSwitch: false }
    };
  }
  const { status } = await quoteGuardianSignatureSwitch(account);
  if (writes.length > 0 && status.eligibility.canSwitch) {
    return {
      scheme: status.scheme,
      pending: false,
      eligibility: { canSwitch: false, reason: 'account-not-ready' }
    };
  }
  return status;
}

export async function queueSignatureSwitch(account: WalletAccount | undefined, reviewToken: string): Promise<string> {
  const unavailable = () => new PublicError(getMessage('recoveryActionUnavailable'));
  if (!account || !reviewToken) throw unavailable();
  const { terms, status } = await quoteGuardianSignatureSwitch(account);
  if (!terms || !status.eligibility.canSwitch || status.reviewToken !== reviewToken) throw unavailable();
  const delegateTransaction = await isDelegateProofEnabledAsync();
  return Repo.db.transaction('rw', Repo.transactions, async () => {
    if ((await pendingAccountWrites(account.publicKey)).length > 0) throw unavailable();
    const transaction = new SwitchSignatureSchemeTransaction(account.publicKey, terms, delegateTransaction);
    await Repo.transactions.add(transaction);
    return transaction.id;
  });
}

export async function parkSignatureSwitch(transaction: ITransaction, transactionId?: string): Promise<void> {
  await Repo.transactions.where({ id: transaction.id }).modify(row => {
    if (row.restoredFromBackup || row.status === ITransactionStatus.Completed) return false;
    row.status = ITransactionStatus.Unconfirmed;
    row.stage = 'confirming';
    const kept = [...(row.submitEvidence ?? [])].reverse().find(entry => entry.preSubmitEnd !== true);
    const knownId = transactionId ?? kept?.transactionId;
    if (knownId) row.transactionId = knownId;
    return true;
  });
}

export async function completeSignatureSwitch(
  transaction: ITransaction,
  provider: GuardianAccountProvider,
  transactionId?: string
): Promise<void> {
  const action = getRecoveryAction(transaction);
  const { newHotPublicKey, newColdPublicKey } = transaction.extraInputs ?? {};
  if (
    action.type !== 'switch-signature-scheme' ||
    !action.newHotCommitment ||
    !action.newColdCommitment ||
    typeof newHotPublicKey !== 'string' ||
    typeof newColdPublicKey !== 'string' ||
    !provider.finalizeSignatureSwitch
  ) {
    throw new Error('Replacement Wallet keys are unavailable');
  }
  const { targetScheme } = action;
  const newCommitments = [action.newHotCommitment, action.newColdCommitment];
  const chainCommitment = await readChainAccountCommitment(transaction.accountId, 8_000);
  if (!chainCommitment) throw new Error('Could not confirm the signature change on chain');
  const matchesTarget = (account: Account) => {
    const state = inspectSignaturePolicy(account);
    return (
      sameCommitment(state.commitment, chainCommitment) &&
      sameCommitment(state.guardianCommitment, action.guardianCommitment) &&
      state.signers.length === newCommitments.length &&
      state.signers.every(
        (signer, index) => signer.scheme === targetScheme && sameCommitment(signer.commitment, newCommitments[index]!)
      )
    );
  };

  const snapshot = await withWasmClientLock(async hold => {
    const accountIdHex = readWasmHandle(accountRefToSdk(transaction.accountId), id => id.toString());
    for (const [index, key] of [newHotPublicKey, newColdPublicKey].entries()) {
      const commitment = await commitmentFromPublicKeyHex(key, targetScheme);
      assertWasmHoldCurrent(hold, 'signature switch: verify the replacement commitments');
      if (!sameCommitment(commitment, newCommitments[index]!)) throw new Error('Replacement key mismatch');
    }
    const local = await midenClientProxy.getAccount(transaction.accountId);
    assertWasmHoldCurrent(hold, 'signature switch: read the updated account');
    if (!local || !matchesTarget(local)) return { accountIdHex };
    return { accountIdHex, stateBase64: u8ToB64(local.serialize()), signers: inspectSignaturePolicy(local).signers };
  });

  await withGuardianProbe(action.guardianEndpoint, async () => {
    const guardian = new GuardianHttpClient(action.guardianEndpoint);
    guardian.setSigner(new WalletSigner(newHotPublicKey, newCommitments[0]!, provider.signWord));
    const readState = () =>
      withTimeout(guardian.getState(snapshot.accountIdHex), 8_000, 'Guardian signature switch state read');
    let state;
    try {
      state = await readState();
    } catch (error) {
      rethrowTrapOrKill(error);
      if (
        !snapshot.stateBase64 ||
        !snapshot.signers ||
        !isQualifiedFalconGuardian(action.guardianEndpoint, action.guardianCommitment)
      ) {
        throw error;
      }
      await withTimeout(
        configureGuardianAccount(guardian, {
          accountIdHex: snapshot.accountIdHex,
          stateBase64: snapshot.stateBase64,
          signers: snapshot.signers
        }),
        8_000,
        'Guardian signature switch registration repair'
      );
      state = await readState();
    }
    await withWasmClientLock(async hold => {
      const guarded = Account.deserialize(b64ToU8(state.stateJson.data));
      const guardedId = readWasmHandle(guarded.id(), id => id.toString());
      if (snapshot.accountIdHex !== guardedId || !matchesTarget(guarded)) {
        throw new Error('Guardian has not confirmed the replacement keys');
      }
      if (!snapshot.stateBase64) {
        const client = await getMidenClient();
        assertWasmHoldCurrent(hold, 'signature switch: load the account store');
        await insertGuardianAccountMonotonically(client.client, guarded);
      }
    });
  });

  await provider.finalizeSignatureSwitch(transaction);
  clearGuardianServiceFor(transaction.accountId);
  const completion = {
    ...(transactionId && { transactionId }),
    stage: 'complete' as const,
    displayMessage: 'Signature scheme switched',
    completedAt: Math.floor(Date.now() / 1000)
  };
  await writeCommittedCompleted(transaction.id, completion, 'signature scheme switch');
  await Repo.transactions.where({ id: transaction.id }).modify(row => {
    if (row.status !== ITransactionStatus.Unconfirmed || row.restoredFromBackup) return false;
    Object.assign(row, completion, { status: ITransactionStatus.Completed });
    return true;
  });
  if ((await Repo.transactions.get(transaction.id))?.status !== ITransactionStatus.Completed) {
    throw new Error('The signature change receipt could not be saved');
  }
}

export async function reconcileSignatureSwitches(provider: GuardianAccountProvider): Promise<boolean> {
  const [unconfirmed, active] = await Promise.all([getUnconfirmedTransactions(), getAllUncompletedTransactions()]);
  const pending = [...unconfirmed, ...active].filter(
    row =>
      row.type === 'switch-signature-scheme' &&
      !row.restoredFromBackup &&
      (row.status === ITransactionStatus.Unconfirmed || row.mayHaveSubmitted === true)
  );
  let stillPending = false;
  for (const transaction of pending) {
    const pendingForAccount = await withGuardianAccountLock(
      canonicalWalletAccountId(transaction.accountId),
      async () => {
        const current = await Repo.transactions.get(transaction.id);
        if (!current || current.status === ITransactionStatus.Completed) return false;
        if (current.status !== ITransactionStatus.Unconfirmed) await parkSignatureSwitch(current);
        const kept = [...(current.submitEvidence ?? [])].reverse().find(entry => entry.preSubmitEnd !== true);
        const transactionId = current.transactionId ?? kept?.transactionId;
        const landed = transactionId ? await didDirectSwitchLand(transactionId) : undefined;
        if (landed === false) {
          await Repo.transactions.where({ id: transaction.id }).modify(row => {
            if (row.status !== ITransactionStatus.Unconfirmed) return false;
            row.status = ITransactionStatus.Failed;
            row.displayIcon = 'FAILED';
            row.displayMessage = 'The signature scheme did not change';
            row.completedAt = Math.floor(Date.now() / 1000);
            return true;
          });
          return false;
        }
        try {
          await completeSignatureSwitch(current, provider, transactionId);
        } catch (error) {
          rethrowTrapOrKill(error);
          return landed === true || !(await settleUncommittedSignatureSwitch(current.id));
        }
        return false;
      }
    );
    stillPending ||= pendingForAccount;
  }
  return stillPending;
}

export async function hasPendingSignatureSwitch(): Promise<boolean> {
  return (await getUnconfirmedTransactions()).some(
    row => row.type === 'switch-signature-scheme' && !row.restoredFromBackup
  );
}
