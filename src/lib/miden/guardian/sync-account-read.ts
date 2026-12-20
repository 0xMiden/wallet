import type { Account, MidenClient } from '@miden-sdk/miden-sdk/lazy';

import { cacheScope } from 'lib/miden-chain/native-asset';

import { getGuardianCommitmentFromAccount } from './account';
import { isGuardianKeyCommitment } from './key-commitment';
import { accountRefToSdk } from '../sdk/helpers';
import { isWasmTrap, pipelineKillIn, readWasmHandle, rethrowTrapOrKill } from '../sdk/sdk-error-code';
import { wasmClientGeneration } from '../sdk/wasm-client-poison';

type CheckRead = (step: string) => void;
type AccountStore = Pick<MidenClient['accounts'], 'get' | 'list'>;
type AccountIdentity = Pick<Account, 'id' | 'to_commitment'> & { free?: () => void };
type DriftSnapshot = {
  id: string;
  accountCommitment: string;
  guardianCommitment: string;
};
type DriftStoreCache = {
  scope: string;
  generation: number;
  snapshots: Map<string, DriftSnapshot>;
};

// Latest header comparisons can reuse reduced snapshots per (client, accountRef) for one (scope, generation).
// Full Account handles stay in the owning realm.
const driftSnapshots = new WeakMap<AccountStore, DriftStoreCache>();

function freeOnError(handle: { free?: () => void }, error: unknown): void {
  if (isWasmTrap(error)) return;
  try {
    handle.free?.();
  } catch {
    // Preserve the original failure when unwinding after an invalid or poisoned read.
  }
}

function freeHeaders(headers: { free?: () => void }[], unwinding: boolean): void {
  let firstError: unknown;
  let hasError = false;
  for (const header of headers) {
    try {
      header.free?.();
    } catch (error) {
      if (isWasmTrap(error)) throw error;
      if (!unwinding) {
        if (!hasError || (pipelineKillIn(firstError) === undefined && pipelineKillIn(error) !== undefined)) {
          firstError = error;
          hasError = true;
        }
      }
    }
  }
  if (hasError) throw firstError;
}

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
  try {
    check('after the account header read');
  } catch (error) {
    if (!isWasmTrap(error)) freeHeaders(headers, true);
    throw error;
  }
  let trapped = false;
  let rethrown = false;
  try {
    const header = headers.find(candidate => accountIdHex(candidate) === id);
    return header && accountCommitment(header);
  } catch (error) {
    trapped = isWasmTrap(error);
    rethrown = true;
    rethrowTrapOrKill(error);
    rethrown = false;
    return undefined;
  } finally {
    if (!trapped) freeHeaders(headers, rethrown);
  }
}

export async function readGuardianDriftCommitment(
  accounts: AccountStore,
  accountRef: string,
  assertLive: CheckRead
): Promise<string | null> {
  const { check, scope, generation } = guardAccountRead(assertLive);
  check('before reading the Guardian drift commitment');
  let cache = driftSnapshots.get(accounts);
  if (!cache || cache.scope !== scope || cache.generation !== generation) {
    cache = { scope, generation, snapshots: new Map() };
    driftSnapshots.set(accounts, cache);
  }
  const cached = cache.snapshots.get(accountRef);
  if (cached) {
    const fresh = await readStoredCommitment(accounts, cached.id, check);
    check('before reusing the Guardian drift commitment');
    if (fresh === cached.accountCommitment) return cached.guardianCommitment;
  }

  cache.snapshots.delete(accountRef);
  const account = await accounts.get(accountRef);
  try {
    check('after the full Guardian drift account read');
  } catch (error) {
    if (account) freeOnError(account, error);
    throw error;
  }
  if (!account) return null;
  const snapshot = readWasmHandle(account, current => {
    const guardianCommitment = getGuardianCommitmentFromAccount(current);
    if (!isGuardianKeyCommitment(guardianCommitment)) return;
    // Bind the key to the commitment of this same coherent full account read.
    return {
      id: accountIdHex(current),
      accountCommitment: accountCommitment(current),
      guardianCommitment
    };
  });
  if (snapshot) cache.snapshots.set(accountRef, snapshot);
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
  try {
    check('after the full Guardian sync account read');
  } catch (error) {
    if (account && account !== cachedAccount) freeOnError(account, error);
    throw error;
  }
  return account;
}
