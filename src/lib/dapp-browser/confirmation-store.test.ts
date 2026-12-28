/**
 * Tests for the dApp confirmation store.
 *
 * The store is the multi-session coordinator between the backend
 * (dapp.ts) and the React frontend (DappBrowserProvider modal). It's
 * keyed by sessionId so N dApps can have pending confirmations at the
 * same time.
 *
 * Each test uses a fresh store via `jest.isolateModules` so we're not
 * contaminated by the shared singleton across test cases.
 */

import type {
  DAppConfirmationRequest,
  DAppConfirmationResult,
  dappConfirmationStore as StoreInstance
} from './confirmation-store';

type Store = typeof StoreInstance;

async function freshStore(): Promise<Store> {
  jest.resetModules();
  const mod = await import('./confirmation-store');
  return mod.dappConfirmationStore;
}

// Any kind but a login, whose request also names a site and an account: the login test builds its own.
function makeRequest(
  overrides: Partial<Exclude<DAppConfirmationRequest, { type: 'loginSign' }>> = {}
): DAppConfirmationRequest {
  return {
    id: 'req-' + Math.random().toString(36).slice(2, 8),
    type: 'connect',
    origin: 'https://miden.xyz',
    appMeta: { name: 'Miden', url: 'https://miden.xyz' } as never,
    network: 'testnet',
    networkRpc: 'https://rpc.testnet.miden.io',
    privateDataPermission: 'None' as never,
    allowedPrivateData: {} as never,
    existingPermission: false,
    ...overrides
  };
}

describe('requestConfirmation / resolveConfirmation', () => {
  it('resolves the promise with the result supplied to resolveConfirmation', async () => {
    const store = await freshStore();
    const promise = store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    store.resolveConfirmation('s1', { confirmed: true, accountPublicKey: 'pk' });
    const result = await promise;
    expect(result).toEqual({ confirmed: true, accountPublicKey: 'pk' });
  });

  it('stores the pending request under the sessionId key', async () => {
    const store = await freshStore();
    const req = makeRequest({ sessionId: 's1', type: 'transaction' });
    const promise = store.requestConfirmation(req);
    expect(store.getPendingRequest('s1')?.type).toBe('transaction');
    store.resolveConfirmation('s1', { confirmed: false });
    await promise;
  });

  it('keeps breach details in the wallet and returns only the strict-authentication result', async () => {
    const store = await freshStore();
    const request = makeRequest({
      sessionId: 's1',
      type: 'transaction',
      spendingLimitAssessment: {
        accountId: 'account-a',
        usdAmount: 5_000_000n,
        revision: 'revision-1',
        assessedAt: 100,
        breach: { spent: 8_000_000n, proposedTotal: 13_000_000n, limit: 10_000_000n, overBy: 3_000_000n, resetAt: 200 }
      }
    });
    const promise = store.requestConfirmation(request);

    expect(store.getPendingRequest('s1')).toMatchObject({
      spendingLimitAssessment: { usdAmount: 5_000_000n, revision: 'revision-1' }
    });
    store.resolveConfirmation('s1', { confirmed: true, spendingLimitAuthenticated: true });

    await expect(promise).resolves.toEqual({ confirmed: true, spendingLimitAuthenticated: true });
  });

  it('routes callers without a sessionId through the legacy default slot', async () => {
    const store = await freshStore();
    const promise = store.requestConfirmation(makeRequest()); // no sessionId
    expect(store.getPendingRequest()).not.toBeNull();
    store.resolveConfirmation(undefined, { confirmed: true });
    await promise;
  });

  it('returns null from getPendingRequest when no entry exists', async () => {
    const store = await freshStore();
    expect(store.getPendingRequest('nonexistent')).toBeNull();
    expect(store.getPendingRequest()).toBeNull();
  });
});

describe('multi-session isolation', () => {
  it('maintains separate pending entries for distinct sessionIds', async () => {
    const store = await freshStore();
    const p1 = store.requestConfirmation(makeRequest({ sessionId: 's1', type: 'connect' }));
    const p2 = store.requestConfirmation(makeRequest({ sessionId: 's2', type: 'transaction' }));

    expect(store.getAllPendingRequests()).toHaveLength(2);
    expect(store.getPendingRequest('s1')?.type).toBe('connect');
    expect(store.getPendingRequest('s2')?.type).toBe('transaction');

    // Resolving one does not touch the other.
    store.resolveConfirmation('s1', { confirmed: true });
    const r1: DAppConfirmationResult = await p1;
    expect(r1.confirmed).toBe(true);
    expect(store.getPendingRequest('s2')?.type).toBe('transaction');

    store.resolveConfirmation('s2', { confirmed: false });
    const r2: DAppConfirmationResult = await p2;
    expect(r2.confirmed).toBe(false);
  });

  it('getAllPendingRequests returns every entry across every session', async () => {
    const store = await freshStore();
    const p1 = store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    const p2 = store.requestConfirmation(makeRequest({ sessionId: 's2' }));
    const p3 = store.requestConfirmation(makeRequest({ sessionId: 's3' }));
    expect(store.getAllPendingRequests()).toHaveLength(3);
    store.resolveConfirmation('s1', { confirmed: false });
    store.resolveConfirmation('s2', { confirmed: false });
    store.resolveConfirmation('s3', { confirmed: false });
    await Promise.all([p1, p2, p3]);
  });
});

describe('implicit-reject on replace (nit fix from round-1 review)', () => {
  it('resolves the previous promise with { confirmed: false } when a new request for the same sessionId arrives', async () => {
    const store = await freshStore();
    const firstPromise = store.requestConfirmation(makeRequest({ sessionId: 's1', id: 'first' }));

    // Second request for the same session: the first should be
    // implicit-rejected and its promise should resolve without any
    // external intervention.
    const secondPromise = store.requestConfirmation(makeRequest({ sessionId: 's1', id: 'second' }));

    const firstResult = await firstPromise;
    expect(firstResult).toEqual({ confirmed: false });

    // The second request is now the active one.
    expect(store.getPendingRequest('s1')?.id).toBe('second');

    store.resolveConfirmation('s1', { confirmed: true });
    const secondResult = await secondPromise;
    expect(secondResult).toEqual({ confirmed: true });
  });
});

describe('resolveConfirmation edge cases', () => {
  it('is a no-op when called for an unknown sessionId', async () => {
    const store = await freshStore();
    expect(() => store.resolveConfirmation('ghost', { confirmed: true })).not.toThrow();
  });

  it('deletes the pending entry after resolution', async () => {
    const store = await freshStore();
    const promise = store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    store.resolveConfirmation('s1', { confirmed: true });
    await promise;
    expect(store.getPendingRequest('s1')).toBeNull();
    expect(store.getAllPendingRequests()).toHaveLength(0);
  });
});

// The UI names the request it decided, so a decision on a request that was
// replaced (or already settled) never lands on whatever now sits at the slot.
describe('resolveConfirmation with a request id', () => {
  it('leaves a different pending request untouched and returns false', async () => {
    const store = await freshStore();
    let settled = false;
    void store.requestConfirmation(makeRequest({ sessionId: 's1', id: 'current' })).then(() => {
      settled = true;
    });
    const listener = jest.fn();
    store.subscribe(listener);

    const resolved = store.resolveConfirmation('s1', { confirmed: true }, 'replaced');
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(store.getPendingRequest('s1')?.id).toBe('current');
    expect(listener).not.toHaveBeenCalled();
    expect(resolved).toBe(false);
  });

  it('returns false when nothing is pending for the session', async () => {
    const store = await freshStore();
    expect(store.resolveConfirmation('s1', { confirmed: true }, 'gone')).toBe(false);
  });

  it('resolves the pending request and returns true when the id matches', async () => {
    const store = await freshStore();
    const promise = store.requestConfirmation(makeRequest({ sessionId: 's1', id: 'current' }));

    expect(store.resolveConfirmation('s1', { confirmed: true }, 'current')).toBe(true);
    await expect(promise).resolves.toEqual({ confirmed: true });
    expect(store.getPendingRequest('s1')).toBeNull();
  });

  it('resolves whatever is pending when no id is given', async () => {
    const store = await freshStore();
    const promise = store.requestConfirmation(makeRequest({ sessionId: 's1', id: 'current' }));

    expect(store.resolveConfirmation('s1', { confirmed: false })).toBe(true);
    await expect(promise).resolves.toEqual({ confirmed: false });
  });
});

describe('hasPendingRequest', () => {
  it('returns false for an empty store', async () => {
    const store = await freshStore();
    expect(store.hasPendingRequest()).toBe(false);
    expect(store.hasPendingRequest('s1')).toBe(false);
  });

  it('returns true when any session has a pending request (no arg)', async () => {
    const store = await freshStore();
    store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    expect(store.hasPendingRequest()).toBe(true);
    store.resolveConfirmation('s1', { confirmed: false });
    expect(store.hasPendingRequest()).toBe(false);
  });

  it('returns true only for the specific session when arg is provided', async () => {
    const store = await freshStore();
    store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    expect(store.hasPendingRequest('s1')).toBe(true);
    expect(store.hasPendingRequest('s2')).toBe(false);
    store.resolveConfirmation('s1', { confirmed: false });
  });
});

describe('subscribe / notify', () => {
  it('notifies listeners on every request + resolve', async () => {
    const store = await freshStore();
    const listener = jest.fn();
    const unsubscribe = store.subscribe(listener);

    store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    expect(listener).toHaveBeenCalledTimes(1);

    store.requestConfirmation(makeRequest({ sessionId: 's2' }));
    expect(listener).toHaveBeenCalledTimes(2);

    store.resolveConfirmation('s1', { confirmed: false });
    expect(listener).toHaveBeenCalledTimes(3);

    store.resolveConfirmation('s2', { confirmed: false });
    expect(listener).toHaveBeenCalledTimes(4);

    unsubscribe();
    store.requestConfirmation(makeRequest({ sessionId: 's3' }));
    expect(listener).toHaveBeenCalledTimes(4); // unchanged after unsubscribe
    store.resolveConfirmation('s3', { confirmed: false });
  });

  it('supports multiple listeners independently', async () => {
    const store = await freshStore();
    const a = jest.fn();
    const b = jest.fn();
    store.subscribe(a);
    store.subscribe(b);

    store.requestConfirmation(makeRequest({ sessionId: 's1' }));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    store.resolveConfirmation('s1', { confirmed: false });
  });
});

describe('instanceId', () => {
  it('exposes a stable per-instance id via getInstanceId', async () => {
    const store = await freshStore();
    const id1 = store.getInstanceId();
    const id2 = store.getInstanceId();
    expect(id1).toBe(id2);
    expect(typeof id1).toBe('string');
    expect(id1.length).toBeGreaterThan(0);
  });
});

// The prompt line above the detail list, and whether that list is shown at all.
// Both the mobile modal and the desktop overlay read these, so a kind that falls
// through to the wrong arm mislabels a request the user is about to approve —
// a note import or a private-data grant described as a transaction.
describe('confirmationPromptKey / confirmationPromptValues / isDetailsConfirmation', () => {
  it.each([
    ['connect', 'dappConnectionRequest'],
    ['sign', 'dappSignRequest'],
    ['loginSign', 'dappLoginSignRequest'],
    ['guardianAuth', 'dappGuardianAuthRequest'],
    ['multisigProposalApproval', 'dappMultisigProposalApprovalRequest'],
    ['importPrivateNote', 'dappImportNoteRequest'],
    ['privateData', 'dappPrivateDataRequest'],
    ['transaction', 'dappTransactionRequest'],
    ['consume', 'dappTransactionRequest']
  ] as const)('names a %s request with %s', async (type, expected) => {
    const { confirmationPromptKey } = await import('./confirmation-store');
    expect(confirmationPromptKey(type)).toBe(expected);
  });

  it('shows the detail list for every kind except connect and loginSign', async () => {
    const { isDetailsConfirmation } = await import('./confirmation-store');
    expect(isDetailsConfirmation('connect')).toBe(false);
    expect(isDetailsConfirmation('loginSign')).toBe(false);
    for (const type of [
      'sign',
      'guardianAuth',
      'multisigProposalApproval',
      'transaction',
      'consume',
      'importPrivateNote',
      'privateData'
    ] as const) {
      expect(isDetailsConfirmation(type)).toBe(true);
    }
  });

  it('titles an in-app login request with the domain', async () => {
    const { confirmationPromptKey, confirmationPromptValues } = await import('./confirmation-store');
    const login: DAppConfirmationRequest = {
      ...makeRequest({ origin: 'https://www.example.org' }),
      type: 'loginSign',
      domain: 'example.org',
      accountId: 'mtst1account_login'
    };

    expect(confirmationPromptKey(login.type)).toBe('dappLoginSignRequest');
    expect(confirmationPromptValues(login)).toEqual({ domain: 'example.org' });
    // Only a login's prompt names a site.
    expect(confirmationPromptValues(makeRequest({ type: 'sign' }))).toBeUndefined();
  });
});
