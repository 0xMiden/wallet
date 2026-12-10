import type { Account, MidenClient } from '@miden-sdk/miden-sdk/lazy';

import { cacheScope } from 'lib/miden-chain/native-asset';

import { getGuardianCommitmentFromAccount } from './account';
import { isGuardianKeyCommitment } from './key-commitment';
import { accountRefToSdk } from '../sdk/helpers';
import { isWasmTrap, readWasmHandle, rethrowTrapOrKill } from '../sdk/sdk-error-code';
import { wasmClientGeneration } from '../sdk/wasm-client-poison';

type CheckRead = (step: string) => void;
type AccountStore = Pick<MidenClient['accounts'], 'get' | 'list'>;
type AccountIdentity = Pick<Account, 'id' | 'to_commitment'>;
type DriftSnapshot = {
  ref: string;
  id: string;
  scope: string;
  generation: number;
  accountCommitment: string;
  guardianCommitment: string;
};

// Latest header comparisons can reuse one reduced snapshot per client. Full Account handles stay in the owning realm.
const driftSnapshots = new WeakMap<AccountStore, DriftSnapshot>();

function guardAccountRead(assertLive: CheckRead) {
  const scope = cacheScope();
  const generation = wasmClientGeneration();
  const check = (step: string) => {
    assertLive(step);
    if (cacheScope() !== scope || wasmClientGeneration() !== generation) {
      throw new Error('Guardian account read client changed');
    }
  };
  return { check, scope, generation };
}

function accountIdHex(account: AccountIdentity): string {
  return readWasmHandle(account.id(), id => id.toString().toLowerCase());
}

function accountCommitment(account: AccountIdentity): string {
  return readWasmHandle(account.to_commitment(), commitment => commitment.toHex().toLowerCase());
}

/** An absent or unavailable header requires a full read. A lost hold or trapped client requires stopping. */
async function readStoredCommitment(accounts: Pick<AccountStore, 'list'>, id: string, check: CheckRead) {
  let headers: Awaited<ReturnType<AccountStore['list']>>;
  try {
    headers = await accounts.list();
  } catch (error) {
    rethrowTrapOrKill(error);
    check('after the account header read failed');
    return undefined;
  }
  check('after the account header read');
  let trapped = false;
  try {
    const header = headers.find(candidate => accountIdHex(candidate) === id);
    return header && accountCommitment(header);
  } catch (error) {
    trapped = isWasmTrap(error);
    rethrowTrapOrKill(error);
    return undefined;
  } finally {
    if (!trapped) for (const header of headers) header.free();
  }
}

export async function readGuardianDriftCommitment(
  accounts: AccountStore,
  accountRef: string,
  assertLive: CheckRead
): Promise<string | null> {
  const { check, scope, generation } = guardAccountRead(assertLive);
  check('before reading the Guardian drift commitment');
  const cached = driftSnapshots.get(accounts);
  if (cached?.ref === accountRef && cached.scope === scope && cached.generation === generation) {
    const fresh = await readStoredCommitment(accounts, cached.id, check);
    check('before reusing the Guardian drift commitment');
    if (fresh === cached.accountCommitment) return cached.guardianCommitment;
  }

  driftSnapshots.delete(accounts);
  const account = await accounts.get(accountRef);
  check('after the full Guardian drift account read');
  if (!account) return null;
  const snapshot = readWasmHandle(account, current => {
    const guardianCommitment = getGuardianCommitmentFromAccount(current, { rethrowClientFault: true });
    if (!isGuardianKeyCommitment(guardianCommitment)) return;
    // Bind the key to the commitment of this same coherent full account read.
    return {
      ref: accountRef,
      id: accountIdHex(current),
      scope,
      generation,
      accountCommitment: accountCommitment(current),
      guardianCommitment
    };
  });
  if (snapshot) driftSnapshots.set(accounts, snapshot);
  return snapshot?.guardianCommitment ?? null;
}

export async function readGuardianSyncAccount<T extends AccountIdentity>(
  accounts: Pick<AccountStore, 'list'>,
  cachedAccount: T,
  accountRef: string,
  currentAccount: () => T,
  readFullAccount: () => Promise<T | null>,
  assertLive: CheckRead
): Promise<T | null> {
  const { check } = guardAccountRead(assertLive);
  check('before reading the Guardian sync account');
  try {
    const id = readWasmHandle(accountRefToSdk(accountRef), value => value.toString().toLowerCase());
    if (accountIdHex(cachedAccount) === id) {
      const cachedCommitment = accountCommitment(cachedAccount);
      const fresh = await readStoredCommitment(accounts, id, check);
      check('before reusing the Guardian sync account');
      if (fresh === cachedCommitment && cachedAccount === currentAccount()) return cachedAccount;
    }
  } catch (error) {
    rethrowTrapOrKill(error);
    check('before falling back to the full Guardian sync account read');
  }

  const account = await readFullAccount();
  check('after the full Guardian sync account read');
  return account;
}
