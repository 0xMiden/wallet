// The overview read of the dashboard: one store for the whole page, and the hooks that read it.
// The rules:
// - The page reads the overview at load, then 30 s after the end of each read, while the tab is visible. A hidden tab
//   stops the timer; when the tab is visible again, the page reads at once.
// - A refresh during a read runs one more read after it (no parallel reads).
// - The registered refresh tasks (the transaction list) run with each read. On the first load they wait for the
//   overview, which names the chains.
// - A failed read keeps the last data on screen and gives a stale text. A 401 or 403 ends the session: the reads stop
//   for good and the page offers a new sign-in.
// - The answer of a control, gas mode, RPC endpoint or alerts write shows at once and stays over an older overview for
//   CONTROL_HOLD_MS. A removed chain stays hidden for that time.
// - Sign out (Google sign-in only) stops the reads and goes to the sign-in page.
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';

import { fetchOverview, postLogout } from './api';
import type { AlertsView, Chain, ChainControl, GasModeView, Overview, RpcView } from './api';
import {
  mergeAlerts,
  mergeControl,
  mergeGasMode,
  mergeRpc,
  type WrittenAlerts,
  type WrittenControl,
  type WrittenGasMode,
  type WrittenRpc
} from './control-merge';
import { errorText, isSessionError } from './errors';
import { absoluteTime, relativeTime } from './format';

/** The time between the end of one read and the start of the next one, while the tab is visible. */
export const REFRESH_MS = 30_000;
/** The page of the Google sign-in. The Worker serves it with no session. */
export const SIGN_IN_PAGE = '/admin/signin';
export const SIGN_OUT_FAILED_TEXT = 'Could not sign out. Try again.';

/**
 * `loading`: the first read is out. `ready`: data is on screen (the last read can have failed: see `failedSince`).
 * `failed`: the first read failed and no data is on screen. `session-ended`: the session ended; no more reads.
 */
export type OverviewPhase = 'loading' | 'ready' | 'failed' | 'session-ended';

export interface OverviewSnapshot {
  phase: OverviewPhase;
  /** The last overview, with the answers of recent control writes. Null until the first read succeeds. */
  overview: Overview | null;
  /** The local time (ms) of the last successful read. 0: no read succeeded. */
  receivedAt: number;
  /** The local time (ms) of the first failed read since the last success. 0: the last read succeeded. */
  failedSince: number;
  /** The operator text of the last failed read (errorText of errors.ts). Empty when the last read succeeded. */
  failureText: string;
  /** True while a read is out. */
  refreshing: boolean;
  sessionEnded: boolean;
  signingOut: boolean;
  /** SIGN_OUT_FAILED_TEXT after a failed sign-out, else null. */
  signOutError: string | null;
}

/** A task that runs with each overview read, such as the read of the transaction list. It must not throw. */
export type RefreshTask = () => Promise<unknown>;

/** What the store uses from the browser. The tests give their own. */
export interface OverviewDeps {
  fetchOverview: () => Promise<Overview>;
  postLogout: () => Promise<void>;
  now: () => number;
  isVisible: () => boolean;
  setTimer: (run: () => void, ms: number) => number;
  clearTimer: (id: number) => void;
  /** Go to another page (window.location.assign). */
  assign: (url: string) => void;
}

function browserDeps(): OverviewDeps {
  return {
    fetchOverview: () => fetchOverview(),
    postLogout,
    now: () => Date.now(),
    isVisible: () => document.visibilityState === 'visible',
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: id => window.clearTimeout(id),
    assign: url => window.location.assign(url)
  };
}

const INITIAL: OverviewSnapshot = {
  phase: 'loading',
  overview: null,
  receivedAt: 0,
  failedSince: 0,
  failureText: '',
  refreshing: false,
  sessionEnded: false,
  signingOut: false,
  signOutError: null
};

function phaseOf(state: Omit<OverviewSnapshot, 'phase'>): OverviewPhase {
  if (state.sessionEnded) return 'session-ended';
  if (state.overview !== null) return 'ready';
  return state.failedSince === 0 ? 'loading' : 'failed';
}

/** The store. One instance per page; OverviewProvider makes it. Exported for the tests. */
export class OverviewStore {
  private snapshot: OverviewSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();
  private readonly tasks = new Set<RefreshTask>();
  /** The answer of the latest control write of each chain. */
  private readonly written = new Map<number, WrittenControl>();
  /** The answer of the latest gas mode write. */
  private writtenGasMode: WrittenGasMode | null = null;
  /** The answer of the latest RPC endpoint write of each chain. */
  private readonly writtenRpc = new Map<number, WrittenRpc>();
  /** The answer of the latest alerts write. */
  private writtenAlerts: WrittenAlerts | null = null;
  private timer: number | null = null;
  private inflight: Promise<void> | null = null;
  private again = false;
  /** True after the session ended or a sign-out succeeded: no more reads. */
  private stopped = false;

  constructor(private readonly deps: OverviewDeps) {}

  getSnapshot = (): OverviewSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Add a task that runs with each read. It returns the function that removes the task. */
  addTask(task: RefreshTask): () => void {
    this.tasks.add(task);
    return () => {
      this.tasks.delete(task);
    };
  }

  /** Read the overview and run the tasks. A call during a read runs one more read after it. */
  refresh = (): Promise<void> => {
    if (this.stopped) return Promise.resolve();
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.cancelTimer();
    this.set({ refreshing: true });
    const read = this.read();
    this.inflight = read;
    return read;
  };

  /** The tab became visible: read at once. The tab became hidden: stop the timer. */
  onVisibility = (): void => {
    if (this.deps.isVisible()) {
      this.refresh().catch(() => {});
    } else {
      this.cancelTimer();
    }
  };

  /** A control write succeeded: show its answer on the chain now, then read the overview again. */
  applyControl = (chainId: number, control: ChainControl): void => {
    this.written.set(chainId, { control, receivedAt: this.deps.now() });
    const current = this.snapshot.overview;
    if (current !== null) {
      const chains = current.chains.map(chain => (chain.chainId === chainId ? { ...chain, control } : chain));
      this.set({ overview: { ...current, chains } });
    }
    this.refresh().catch(() => {});
  };

  /** A gas mode write succeeded: show its answer now (the gas mode and `mode`), then read the overview again. */
  applyGasMode = (view: GasModeView): void => {
    this.writtenGasMode = { view, receivedAt: this.deps.now() };
    const current = this.snapshot.overview;
    if (current !== null) this.set({ overview: { ...current, gasMode: view, mode: view.effective } });
    this.refresh().catch(() => {});
  };

  /**
   * An RPC endpoint write succeeded: show its answer on the chain now (`rpc: null` removes the chain), then read the
   * overview again. A new chain shows after that read, which gives its full row.
   */
  applyRpc = (chainId: number, rpc: RpcView | null): void => {
    this.writtenRpc.set(chainId, { rpc, receivedAt: this.deps.now() });
    const current = this.snapshot.overview;
    if (current !== null) {
      const chains =
        rpc === null
          ? current.chains.filter(chain => chain.chainId !== chainId)
          : current.chains.map(chain => (chain.chainId === chainId ? { ...chain, rpc } : chain));
      this.set({ overview: { ...current, chains } });
    }
    this.refresh().catch(() => {});
  };

  /** An alerts write succeeded: show its answer now. It is a setting of this operator only: no read after it. */
  applyAlerts = (view: AlertsView): void => {
    this.writtenAlerts = { view, receivedAt: this.deps.now() };
    const current = this.snapshot.overview;
    if (current !== null) this.set({ overview: { ...current, alerts: view } });
  };

  /** The session ended (a 401 or 403 of any request): stop the reads for good. */
  endSession = (): void => {
    if (this.snapshot.sessionEnded) return;
    this.stop();
    this.set({ sessionEnded: true });
  };

  /**
   * Sign out of the Google session, then go to the sign-in page. While the request runs, `signingOut` is true. If the
   * request fails, the page stays and `signOutError` says so.
   */
  signOut = async (): Promise<void> => {
    if (this.snapshot.signingOut) return;
    this.set({ signingOut: true, signOutError: null });
    try {
      await this.deps.postLogout();
    } catch {
      this.set({ signingOut: false, signOutError: SIGN_OUT_FAILED_TEXT });
      return;
    }
    // No read after this point: a read with no session would show the session notice before the next page loads.
    // `signingOut` stays true, so the menu shows progress until the sign-in page loads.
    this.stop();
    this.deps.assign(SIGN_IN_PAGE);
  };

  /** Stop the timer. The provider calls it when it unmounts. */
  dispose(): void {
    this.cancelTimer();
  }

  private async read(): Promise<void> {
    try {
      const first = this.snapshot.overview === null;
      const [result] = await Promise.allSettled([
        this.deps.fetchOverview(),
        // On the first load, the tasks wait for the overview, which names the chains.
        first ? Promise.resolve() : this.runTasks()
      ]);
      if (this.stopped) return;
      if (result.status === 'fulfilled') {
        this.applyOverview(result.value);
        if (first) await this.runTasks();
      } else {
        this.onReadFailed(result.reason);
      }
    } finally {
      this.inflight = null;
      this.set({ refreshing: false });
      if (this.again) {
        this.again = false;
        this.refresh().catch(() => {});
      } else {
        this.schedule();
      }
    }
  }

  private async runTasks(): Promise<void> {
    await Promise.allSettled([...this.tasks].map(task => task()));
  }

  private applyOverview(read: Overview): void {
    const now = this.deps.now();
    const chains: Chain[] = [];
    for (const chain of read.chains) {
      const rpc = mergeRpc(chain.rpc, this.writtenRpc.get(chain.chainId) ?? null, now);
      if (!rpc.keep) continue;
      const own = this.written.get(chain.chainId) ?? null;
      const control = own === null || chain.controlAbsent ? chain.control : mergeControl(chain.control, own, now);
      chains.push({ ...chain, control, rpc: rpc.rpc });
    }
    const gasMode = mergeGasMode(read.gasMode, this.writtenGasMode, now);
    const mode = gasMode === null ? read.mode : gasMode.effective;
    const alerts = mergeAlerts(read.alerts, this.writtenAlerts, now);
    this.set({
      overview: { ...read, gasMode, mode, alerts, chains },
      receivedAt: now,
      failedSince: 0,
      failureText: ''
    });
  }

  private onReadFailed(error: unknown): void {
    if (isSessionError(error)) {
      this.endSession();
      return;
    }
    const failedSince = this.snapshot.failedSince === 0 ? this.deps.now() : this.snapshot.failedSince;
    this.set({ failedSince, failureText: errorText(error) });
  }

  private schedule(): void {
    if (this.stopped || !this.deps.isVisible()) return;
    this.cancelTimer();
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      this.refresh().catch(() => {});
    }, REFRESH_MS);
  }

  /** Stop the reads of the page for good: the session ended, or the operator signed out. */
  private stop(): void {
    this.stopped = true;
    this.again = false;
    this.cancelTimer();
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  private set(patch: Partial<Omit<OverviewSnapshot, 'phase'>>): void {
    const next = { ...this.snapshot, ...patch };
    this.snapshot = { ...next, phase: phaseOf(next) };
    for (const listener of this.listeners) listener();
  }
}

const StoreContext = createContext<OverviewStore | null>(null);

export interface OverviewProviderProps {
  children: ReactNode;
  /** For tests and the primitives page: a store with its own dependencies. */
  deps?: OverviewDeps;
  /** False: no read at mount (the primitives page). Default true. */
  autoStart?: boolean;
}

/** Holds the overview store of the page and starts the reads. Mount it once, above every feature. */
export function OverviewProvider({ children, deps, autoStart = true }: OverviewProviderProps) {
  const [store] = useState(() => new OverviewStore(deps ?? browserDeps()));
  useEffect(() => {
    if (!autoStart) return undefined;
    document.addEventListener('visibilitychange', store.onVisibility);
    store.refresh().catch(() => {});
    return () => {
      document.removeEventListener('visibilitychange', store.onVisibility);
      store.dispose();
    };
  }, [store, autoStart]);
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

function useStore(): OverviewStore {
  const store = useContext(StoreContext);
  if (store === null) throw new Error('The overview hooks need an OverviewProvider above them.');
  return store;
}

/** The full state of the overview read. The component renders again on each change. */
export function useOverviewState(): OverviewSnapshot {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** The last overview, or null before the first successful read. */
export function useOverview(): Overview | null {
  return useOverviewState().overview;
}

/** One chain of the last overview, or null when the overview has no such chain (or no overview is there yet). */
export function useChain(chainId: number | null): Chain | null {
  const overview = useOverview();
  if (overview === null || chainId === null) return null;
  return overview.chains.find(chain => chain.chainId === chainId) ?? null;
}

export interface OverviewActions {
  /** Read now. A call during a read runs one more read after it. */
  refresh: () => Promise<void>;
  /** A control write (pause, targets) succeeded: show its answer now, then read again. */
  applyControl: (chainId: number, control: ChainControl) => void;
  /** A gas mode write succeeded: show its answer now, then read again. */
  applyGasMode: (view: GasModeView) => void;
  /** An RPC endpoint write succeeded: show its answer now (`rpc: null` removes the chain), then read again. */
  applyRpc: (chainId: number, rpc: RpcView | null) => void;
  /** An alerts write succeeded: show its answer now. */
  applyAlerts: (view: AlertsView) => void;
  /** Call this when any request of a feature fails with a session error (isSessionError of errors.ts). */
  endSession: () => void;
  /** Sign out (only for `auth.provider === 'google'`). */
  signOut: () => Promise<void>;
}

/** The actions of the store. The object does not change, so it is safe in effect dependencies. */
export function useOverviewActions(): OverviewActions {
  const store = useStore();
  return useMemo(
    () => ({
      refresh: store.refresh,
      applyControl: store.applyControl,
      applyGasMode: store.applyGasMode,
      applyRpc: store.applyRpc,
      applyAlerts: store.applyAlerts,
      endSession: store.endSession,
      signOut: store.signOut
    }),
    [store]
  );
}

/**
 * Run `task` with each overview read while the component is mounted (the transaction list uses it). The latest
 * `task` runs; it must catch its own errors and call `endSession` for a session error.
 */
export function useRefreshTask(task: RefreshTask): void {
  const store = useStore();
  const latest = useRef(task);
  latest.current = task;
  useEffect(() => store.addTask(() => latest.current()), [store]);
}

/** The current time (ms), new every `intervalMs`. 1000 for "N s ago" texts, 15_000 for "N min ago" texts. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** The "Updated" text of the header and its tooltip (the absolute time), new each second. */
export function useUpdatedText(): { text: string; title: string | null } {
  const state = useOverviewState();
  const now = useNow(1000);
  if (state.receivedAt === 0) {
    const loading = state.phase === 'loading';
    return { text: loading ? 'Loading' : 'Not updated', title: null };
  }
  return { text: `Updated ${relativeTime(state.receivedAt, now)}`, title: absoluteTime(state.receivedAt) };
}

/**
 * The stale notice: the reason of a failed read, new each second. Null when the last read succeeded or when the
 * session ended (the page then shows SESSION_TEXT).
 */
export function useStaleText(): string | null {
  const state = useOverviewState();
  const now = useNow(1000);
  if (state.sessionEnded || state.failedSince === 0) return null;
  if (state.overview === null) {
    return `Could not load the dashboard. ${state.failureText} The page tries again every 30 s.`;
  }
  return `Could not refresh. Last update: ${relativeTime(state.receivedAt, now)}. ${state.failureText}`;
}
