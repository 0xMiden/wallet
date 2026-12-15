// The overview store with fake dependencies: first load, auto refresh, a hidden tab, failed reads, the session end,
// a control write and sign-out. Run: yarn admin:test (in services/evm-relay).
import { describe, expect, test } from '@jest/globals';

import { controlBody, gasModeBody, overviewBody } from '../__fixtures__/overview';
import { readControl, readGasModeView, readOverview, type Overview } from '../api';
import { CONTROL_HOLD_MS } from '../control-merge';
import { ApiError } from '../errors';
import { REFRESH_MS, SIGN_IN_PAGE, SIGN_OUT_FAILED_TEXT, OverviewStore, type OverviewDeps } from '../overview-store';

interface Pending {
  resolve: (value: Overview) => void;
  reject: (error: Error) => void;
}

/** Fake browser: reads wait until the test settles them, timers run only when the test says so. */
function harness() {
  const reads: Pending[] = [];
  const timers = new Map<number, { run: () => void; ms: number }>();
  const visited: string[] = [];
  let nextTimer = 1;
  let visible = true;
  let now = 1_800_000_000_000;
  let logout: () => Promise<void> = () => Promise.resolve();

  const deps: OverviewDeps = {
    fetchOverview: () =>
      new Promise<Overview>((resolve, reject) => {
        reads.push({ resolve, reject });
      }),
    postLogout: () => logout(),
    now: () => now,
    isVisible: () => visible,
    setTimer: (run, ms) => {
      const id = nextTimer;
      nextTimer += 1;
      timers.set(id, { run, ms });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    assign: url => {
      visited.push(url);
    }
  };

  const store = new OverviewStore(deps);
  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  return {
    store,
    reads,
    timers,
    visited,
    flush,
    setVisible: (value: boolean) => {
      visible = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    setLogout: (run: () => Promise<void>) => {
      logout = run;
    },
    /** Settle the oldest open read. */
    answer: async (value: Overview | Error) => {
      const read = reads.shift();
      if (read === undefined) throw new Error('No read is open.');
      if (value instanceof Error) read.reject(value);
      else read.resolve(value);
      await flush();
    },
    /** Run the one armed timer. */
    fire: async () => {
      const entries = [...timers.entries()];
      expect(entries).toHaveLength(1);
      const [id, timer] = entries[0] ?? [0, { run: () => {}, ms: 0 }];
      timers.delete(id);
      timer.run();
      await flush();
    }
  };
}

const overview = () => readOverview(overviewBody());

describe('OverviewStore', () => {
  test('first load: loading, then ready, then a read every REFRESH_MS', async () => {
    const h = harness();
    expect(h.store.getSnapshot().phase).toBe('loading');
    h.store.refresh().catch(() => {});
    expect(h.store.getSnapshot().refreshing).toBe(true);
    await h.answer(overview());
    const ready = h.store.getSnapshot();
    expect(ready.phase).toBe('ready');
    expect(ready.overview?.chains).toHaveLength(2);
    expect(ready.refreshing).toBe(false);
    expect([...h.timers.values()].map(timer => timer.ms)).toEqual([REFRESH_MS]);
    await h.fire();
    expect(h.reads).toHaveLength(1);
  });

  test('a refresh during a read runs one more read after it, never two at once', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    h.store.refresh().catch(() => {});
    h.store.refresh().catch(() => {});
    expect(h.reads).toHaveLength(1);
    await h.answer(overview());
    expect(h.reads).toHaveLength(1);
    await h.answer(overview());
    expect(h.reads).toHaveLength(0);
  });

  test('a hidden tab stops the timer; a visible tab reads at once', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(overview());
    h.setVisible(false);
    h.store.onVisibility();
    expect(h.timers.size).toBe(0);
    h.setVisible(true);
    h.store.onVisibility();
    expect(h.reads).toHaveLength(1);
  });

  test('a failed first read gives the failed phase; a later success clears it', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(new ApiError({ kind: 'network' }));
    const failed = h.store.getSnapshot();
    expect(failed.phase).toBe('failed');
    expect(failed.failureText).toMatch(/did not answer/);
    expect(failed.failedSince).toBeGreaterThan(0);
    await h.fire();
    await h.answer(overview());
    expect(h.store.getSnapshot().phase).toBe('ready');
    expect(h.store.getSnapshot().failedSince).toBe(0);
  });

  test('a failed refresh keeps the data and keeps the time of the first failure', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(overview());
    h.advance(1000);
    await h.fire();
    await h.answer(new ApiError({ kind: 'network' }));
    const first = h.store.getSnapshot().failedSince;
    h.advance(1000);
    await h.fire();
    await h.answer(new ApiError({ kind: 'shape' }));
    const state = h.store.getSnapshot();
    expect(state.phase).toBe('ready');
    expect(state.overview).not.toBeNull();
    expect(state.failedSince).toBe(first);
    expect(state.failureText).toMatch(/Reload the page/);
  });

  test('a session error ends the session and stops the reads for good', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(overview());
    await h.fire();
    await h.answer(new ApiError({ kind: 'session', status: 401 }));
    const state = h.store.getSnapshot();
    expect(state.phase).toBe('session-ended');
    expect(state.overview).not.toBeNull();
    expect(h.timers.size).toBe(0);
    await h.store.refresh();
    h.store.onVisibility();
    expect(h.reads).toHaveLength(0);
  });

  test('applyControl shows the answer at once and keeps it over an older overview', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(
      readOverview(overviewBody({ controls: [undefined, { ...controlBody(), paused: false, pausedChange: null }] }))
    );
    const written = readControl(controlBody());
    h.store.applyControl(8453, written);
    expect(h.store.getSnapshot().overview?.chains[1]?.control?.paused).toBe(true);
    // The overview of an isolate that did not read the change yet: the answer of the write stays.
    await h.answer(
      readOverview(overviewBody({ controls: [undefined, { ...controlBody(), paused: false, pausedChange: null }] }))
    );
    expect(h.store.getSnapshot().overview?.chains[1]?.control?.paused).toBe(true);
  });

  test('applyGasMode shows the answer at once (the mode too) and keeps it over an older overview', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(readOverview(overviewBody({ gasMode: gasModeBody() })));
    const written = readGasModeView(
      gasModeBody({
        effective: 'sponsor',
        source: 'dashboard',
        change: { by: 'ops@miden.team', at: 1_800_000_000_000 }
      })
    );
    h.store.applyGasMode(written);
    expect(h.store.getSnapshot().overview?.gasMode).toEqual(written);
    expect(h.store.getSnapshot().overview?.mode).toBe('sponsor');
    // The write starts a read. An isolate that did not read the change yet: the answer of the write stays.
    await h.answer(readOverview(overviewBody({ gasMode: gasModeBody() })));
    expect(h.store.getSnapshot().overview?.mode).toBe('sponsor');
    // A later change of another operator (a reset) is newer: the read wins.
    h.advance(1000);
    h.store.refresh().catch(() => {});
    const reset = gasModeBody({ change: { by: 'other@miden.team', at: 1_800_000_000_500 } });
    await h.answer(readOverview(overviewBody({ gasMode: reset })));
    expect(h.store.getSnapshot().overview?.mode).toBe('deduct');
    expect(h.store.getSnapshot().overview?.gasMode?.change?.by).toBe('other@miden.team');
  });

  test('the answer of a gas mode write stays for CONTROL_HOLD_MS only', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(readOverview(overviewBody({ gasMode: gasModeBody() })));
    h.store.applyGasMode(readGasModeView(gasModeBody({ effective: 'sponsor', source: 'dashboard' })));
    await h.answer(readOverview(overviewBody({ gasMode: gasModeBody() })));
    expect(h.store.getSnapshot().overview?.mode).toBe('sponsor');
    h.advance(CONTROL_HOLD_MS + 1);
    h.store.refresh().catch(() => {});
    await h.answer(readOverview(overviewBody({ gasMode: gasModeBody() })));
    expect(h.store.getSnapshot().overview?.mode).toBe('deduct');
  });

  test('sign out: progress, then the sign-in page; no read after it', async () => {
    const h = harness();
    h.store.refresh().catch(() => {});
    await h.answer(overview());
    const signOut = h.store.signOut();
    expect(h.store.getSnapshot().signingOut).toBe(true);
    await signOut;
    expect(h.visited).toEqual([SIGN_IN_PAGE]);
    expect(h.timers.size).toBe(0);
    await h.store.refresh();
    expect(h.reads).toHaveLength(0);
    // The page does not show the session notice while the sign-in page loads.
    expect(h.store.getSnapshot().sessionEnded).toBe(false);
  });

  test('a failed sign-out keeps the page and gives the failure text', async () => {
    const h = harness();
    h.setLogout(() => Promise.reject(new Error('offline')));
    await h.store.signOut();
    const state = h.store.getSnapshot();
    expect(state.signingOut).toBe(false);
    expect(state.signOutError).toBe(SIGN_OUT_FAILED_TEXT);
    expect(h.visited).toEqual([]);
  });

  test('the refresh tasks wait for the first overview, then run with each read', async () => {
    const h = harness();
    let runs = 0;
    h.store.addTask(async () => {
      runs += 1;
    });
    h.store.refresh().catch(() => {});
    expect(runs).toBe(0);
    await h.answer(overview());
    expect(runs).toBe(1);
    await h.fire();
    expect(runs).toBe(2);
  });
});
