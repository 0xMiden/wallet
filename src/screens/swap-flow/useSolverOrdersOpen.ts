import { useEffect, useState } from 'react';

import { usePageActive } from 'app/layouts/page-active';
import { fetchOrdersOpen } from 'lib/miden/swap/solver-orders';

/** The time between two reads of the solver's order gate while the review stays on screen. */
export const SOLVER_ORDERS_POLL_MS = 20_000;

/**
 * The solver's order gate as the swap review knows it: `open`, `closed`, or `unknown` (no answer yet, or the
 * last read failed). Only a private order needs `open` before the user can confirm it.
 */
export type SolverOrdersGate = 'open' | 'closed' | 'unknown';

/**
 * Reads the solver's order gate (`fetchOrdersOpen`) when the review opens, then again every
 * `SOLVER_ORDERS_POLL_MS` while the page is active. The caller sets `enabled` only for a private order. When
 * `enabled` is false, the hook reads nothing and gives `open`, so a public order never waits for the gate. Each
 * new start of the reads sets the gate to `unknown`, so an answer of an earlier read does not stay.
 */
export function useSolverOrdersOpen(enabled: boolean): SolverOrdersGate {
  const active = usePageActive();
  const [gate, setGate] = useState<SolverOrdersGate>('unknown');

  useEffect(() => {
    if (!enabled || !active) return undefined;
    setGate('unknown');
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let next: SolverOrdersGate;
      try {
        const answer = await fetchOrdersOpen();
        next = answer.open ? 'open' : 'closed';
      } catch {
        next = 'unknown';
      }
      if (stopped) return;
      setGate(next);
      timer = setTimeout(read, SOLVER_ORDERS_POLL_MS);
    };
    read();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, active]);

  return enabled ? gate : 'open';
}
