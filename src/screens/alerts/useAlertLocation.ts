import { useLocation } from 'lib/woozie';

const EMPTY_LOCATION = { pathname: '', search: '' };
const resolveLocationHook = typeof useLocation === 'function' ? useLocation : () => EMPTY_LOCATION;

/**
 * Unconditional Woozie location reader that falls back safely when unit tests mock `lib/woozie` without `useLocation`.
 */
export function useAlertLocation(): { pathname: string; search: string } {
  return resolveLocationHook();
}
