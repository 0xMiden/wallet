// The writes of the page and the change log. Pure: no DOM access, no toast.
// - Each write that the change log records (pause, targets, gas mode, RPC endpoint, a rebalance transaction) calls
//   `announceWrite()` after it succeeds. The change log card listens with `subscribeWrites` and reads again, so the
//   operator sees the change at the top.
// - The answer of such a write can hold `logged`. Exactly `false`: the Worker applied the change, but the change log
//   did not record it. A missing field is not a warning.
// The alerts switch is a setting of one operator: the change log does not record it, so it announces nothing. The
// change log records a connect and a disconnect of the alert sender: they announce.

/** The warning after the success toast of a write that the change log did not record. */
export const NOT_LOGGED_TEXT = 'The change is applied, but the change log did not record it.';

/** True when the answer of a write says that the change log did not record the change. */
export function notLogged(logged: boolean | null): boolean {
  return logged === false;
}

const listeners = new Set<() => void>();

/** A write that the change log records succeeded. */
export function announceWrite(): void {
  for (const listener of listeners) listener();
}

/** Run `listener` after each write of the page. It returns the function that removes the listener. */
export function subscribeWrites(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
