// The readers, the merges and the store actions of the RPC endpoint, the change log and the email alerts; the rule of
// `logged` and the write signal.
import { describe, expect, jest, test } from '@jest/globals';

import { alertsBody, overviewBody, rpcBody } from '../__fixtures__/overview';
import {
  readAlertsResponse,
  readAlertsView,
  readAuditPage,
  readControlResponse,
  readGasModeWrite,
  readOverview,
  readRpcResponse,
  readRpcView,
  readTestEmail,
  type Overview
} from '../api';
import { CONTROL_HOLD_MS, mergeAlerts, mergeRpc } from '../control-merge';
import { OverviewStore, type OverviewDeps } from '../overview-store';
import { NOT_LOGGED_TEXT, announceWrite, notLogged, subscribeWrites } from '../write-log';

const NOW = 1_800_000_000_000;

describe('the RPC endpoint readers', () => {
  test('an overview chain with and without an rpc field', () => {
    expect(readOverview(overviewBody()).chains.map(chain => chain.rpc)).toEqual([null, null]);
    const dashboard = rpcBody({ source: 'dashboard', hasDeploy: false, change: { by: 'ops@miden.team', at: NOW } });
    const overview = readOverview(overviewBody({ rpc: [rpcBody(), dashboard] }));
    expect(overview.chains[0]?.rpc).toEqual({
      host: 'base.example.org',
      source: 'deploy',
      hasDeploy: true,
      change: null
    });
    expect(overview.chains[1]?.rpc).toEqual({
      host: 'base.example.org',
      source: 'dashboard',
      hasDeploy: false,
      change: { by: 'ops@miden.team', at: NOW }
    });
  });

  test('refuses a view that cannot be', () => {
    expect(() => readRpcView(rpcBody({ host: '' }))).toThrow();
    // A deploy endpoint with no deploy config is not possible.
    expect(() => readRpcView(rpcBody({ source: 'deploy', hasDeploy: false }))).toThrow();
    expect(() => readRpcView(rpcBody({ source: 'other' }))).toThrow();
    expect(() => readRpcView(rpcBody({ change: { by: '', at: NOW } }))).toThrow();
  });

  test('the answer of a write', () => {
    expect(readRpcResponse({ chainId: 8453, rpc: rpcBody(), logged: true })).toEqual({
      chainId: 8453,
      rpc: readRpcView(rpcBody()),
      logged: true
    });
    expect(readRpcResponse({ chainId: 59144, rpc: null, logged: false })).toEqual({
      chainId: 59144,
      rpc: null,
      logged: false
    });
  });
});

describe('logged', () => {
  test('each write answer reads it; a missing field is null', () => {
    expect(readRpcResponse({ chainId: 1, rpc: null }).logged).toBeNull();
    expect(readGasModeWrite({ gasMode: overviewGasMode(), logged: false }).logged).toBe(false);
    expect(readGasModeWrite({ gasMode: overviewGasMode() }).logged).toBeNull();
  });

  test('only an exact false is a warning', () => {
    expect(notLogged(false)).toBe(true);
    expect(notLogged(true)).toBe(false);
    expect(notLogged(null)).toBe(false);
    expect(NOT_LOGGED_TEXT).toBe('The change is applied, but the change log did not record it.');
  });

  test('a control answer reads it', () => {
    const control = {
      paused: false,
      pausedChange: null,
      targets: { source: 'deploy', rules: false, list: [], deploy: [], change: null }
    };
    expect(readControlResponse({ chainId: 8453, control, logged: false }).logged).toBe(false);
  });
});

function overviewGasMode() {
  return {
    effective: 'deduct',
    deploy: 'deduct',
    source: 'deploy',
    change: null,
    deductAvailable: true,
    deductProblem: null
  };
}

describe('the change log reader', () => {
  const entry = {
    id: 'e1',
    at: NOW,
    by: 'ops@miden.team',
    chainId: 8453,
    chainName: 'Base',
    action: 'rpc_set',
    before: 'a.example.org',
    after: 'b.example.org',
    details: ['eth_chainId answered 8453']
  };

  test('reads a page and keeps an unknown action', () => {
    const page = readAuditPage({ entries: [entry, { ...entry, id: 'e2', action: 'fee_cap_set' }], nextCursor: 'c1' });
    expect(page.nextCursor).toBe('c1');
    expect(page.entries.map(item => item.action)).toEqual(['rpc_set', 'fee_cap_set']);
    expect(page.entries[0]).toEqual(entry);
    expect(readAuditPage({ entries: [], nextCursor: null })).toEqual({ entries: [], nextCursor: null });
  });

  test('a change of the gas mode has no chain', () => {
    const gas = { ...entry, chainId: null, chainName: null, action: 'gas_mode_set', before: null, details: [] };
    expect(readAuditPage({ entries: [gas], nextCursor: null }).entries[0]).toMatchObject({
      chainId: null,
      before: null
    });
  });

  test('refuses an empty cursor and a bad entry', () => {
    expect(() => readAuditPage({ entries: [], nextCursor: '' })).toThrow();
    expect(() => readAuditPage({ entries: [{ ...entry, details: 'x' }], nextCursor: null })).toThrow();
    expect(() => readAuditPage({ entries: [{ ...entry, at: 'now' }], nextCursor: null })).toThrow();
  });
});

describe('the alerts readers', () => {
  test('no field is an old Worker', () => {
    expect(readOverview(overviewBody()).alerts).toBeNull();
  });

  test('a connected sender and no sender', () => {
    expect(readOverview(overviewBody({ alerts: alertsBody() })).alerts).toEqual({
      available: true,
      enabled: true,
      thresholdRelays: 10,
      email: 'ops@miden.team',
      sender: { email: 'lead@miden.team', at: 1_799_000_000_000 },
      senderSupported: true
    });
    expect(readAlertsView(alertsBody({ available: false, sender: null })).sender).toBeNull();
  });

  test('available is true exactly when a sender is connected', () => {
    expect(() => readAlertsView(alertsBody({ available: false }))).toThrow();
    expect(() => readAlertsView(alertsBody({ sender: null }))).toThrow();
    expect(() => readAlertsView(alertsBody({ senderSupported: undefined }))).toThrow();
    expect(() => readAlertsView(alertsBody({ thresholdRelays: -1 }))).toThrow();
  });

  test('the answers of the writes', () => {
    expect(readAlertsResponse({ alerts: alertsBody({ enabled: false }) }).enabled).toBe(false);
    expect(readTestEmail({ sent: true })).toEqual({ sent: true });
    expect(() => readTestEmail({ sent: false })).toThrow();
  });
});

describe('mergeRpc', () => {
  const read = readRpcView(rpcBody());
  const set = readRpcView(rpcBody({ host: 'new.example.org', source: 'dashboard', change: { by: 'a', at: NOW } }));

  test('a read with no write, or past the hold, applies', () => {
    expect(mergeRpc(read, null, NOW)).toEqual({ keep: true, rpc: read });
    expect(mergeRpc(read, { rpc: set, receivedAt: NOW }, NOW + CONTROL_HOLD_MS + 1)).toEqual({ keep: true, rpc: read });
    expect(mergeRpc(null, { rpc: set, receivedAt: NOW }, NOW)).toEqual({ keep: true, rpc: null });
  });

  test('the answer of a write wins over an older read', () => {
    expect(mergeRpc(read, { rpc: set, receivedAt: NOW }, NOW + 1000)).toEqual({ keep: true, rpc: set });
  });

  test('a later change in the read wins', () => {
    const later = readRpcView(rpcBody({ source: 'dashboard', change: { by: 'b', at: NOW + 500 } }));
    expect(mergeRpc(later, { rpc: set, receivedAt: NOW }, NOW + 1000)).toEqual({ keep: true, rpc: later });
  });

  test('a removed chain stays hidden, unless the read shows a later change', () => {
    expect(mergeRpc(read, { rpc: null, receivedAt: NOW }, NOW + 1000)).toEqual({ keep: false, rpc: null });
    const later = readRpcView(rpcBody({ source: 'dashboard', change: { by: 'b', at: NOW + 500 } }));
    expect(mergeRpc(later, { rpc: null, receivedAt: NOW }, NOW + 1000)).toEqual({ keep: true, rpc: later });
  });
});

describe('mergeAlerts', () => {
  const read = readAlertsView(alertsBody());
  const off = readAlertsView(alertsBody({ enabled: false }));

  test('the answer wins for the hold, then the read', () => {
    expect(mergeAlerts(read, { view: off, receivedAt: NOW }, NOW + 1000)).toEqual(off);
    expect(mergeAlerts(read, { view: off, receivedAt: NOW }, NOW + CONTROL_HOLD_MS + 1)).toEqual(read);
    expect(mergeAlerts(null, { view: off, receivedAt: NOW }, NOW)).toBeNull();
    expect(mergeAlerts(read, null, NOW)).toEqual(read);
  });
});

describe('the store', () => {
  function harness() {
    const reads: ((value: Overview) => void)[] = [];
    let now = NOW;
    const deps: OverviewDeps = {
      fetchOverview: () =>
        new Promise<Overview>(resolve => {
          reads.push(resolve);
        }),
      postLogout: () => Promise.resolve(),
      now: () => now,
      isVisible: () => true,
      setTimer: () => 1,
      clearTimer: () => {},
      assign: () => {}
    };
    const store = new OverviewStore(deps);
    const flush = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    return {
      store,
      reads,
      advance: (ms: number) => {
        now += ms;
      },
      answer: async (value: Overview) => {
        const resolve = reads.shift();
        if (resolve === undefined) throw new Error('No read is open.');
        resolve(value);
        await flush();
      }
    };
  }

  const withRpc = (base: unknown) => readOverview(overviewBody({ rpc: [rpcBody({ host: 'op.example.org' }), base] }));

  test('applyRpc shows the new endpoint at once, reads again, and keeps it over an older read', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(withRpc(rpcBody()));
    const set = readRpcView(rpcBody({ host: 'new.example.org', source: 'dashboard', change: { by: 'a', at: NOW } }));
    h.store.applyRpc(8453, set);
    expect(h.store.getSnapshot().overview?.chains[1]?.rpc).toEqual(set);
    expect(h.reads).toHaveLength(1);
    await h.answer(withRpc(rpcBody()));
    expect(h.store.getSnapshot().overview?.chains[1]?.rpc).toEqual(set);
  });

  test('applyRpc with null removes the chain, and an older read does not bring it back', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(withRpc(rpcBody()));
    h.store.applyRpc(8453, null);
    expect(h.store.getSnapshot().overview?.chains.map(chain => chain.chainId)).toEqual([10]);
    await h.answer(withRpc(rpcBody()));
    expect(h.store.getSnapshot().overview?.chains.map(chain => chain.chainId)).toEqual([10]);
    h.advance(CONTROL_HOLD_MS + 1);
    h.store.refresh().catch(() => {});
    await h.answer(withRpc(rpcBody()));
    expect(h.store.getSnapshot().overview?.chains.map(chain => chain.chainId)).toEqual([10, 8453]);
  });

  test('applyAlerts shows the answer and does not read again', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(readOverview(overviewBody({ alerts: alertsBody() })));
    const off = readAlertsView(alertsBody({ enabled: false }));
    h.store.applyAlerts(off);
    expect(h.store.getSnapshot().overview?.alerts).toEqual(off);
    expect(h.reads).toHaveLength(0);
    // A read of an isolate that did not see the write yet: the answer stays.
    h.store.refresh().catch(() => {});
    await h.answer(readOverview(overviewBody({ alerts: alertsBody() })));
    expect(h.store.getSnapshot().overview?.alerts?.enabled).toBe(false);
  });
});

describe('the write signal', () => {
  test('a listener runs after each write until it is removed', () => {
    const listener = jest.fn();
    const stop = subscribeWrites(listener);
    announceWrite();
    announceWrite();
    stop();
    announceWrite();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
