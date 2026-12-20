import constate from 'constate';

import { USE_LOCATION_HASH_AS_URL } from 'lib/woozie/config';
import { HistoryAction, NavigationSource, PatchedHistory, useHistory } from 'lib/woozie/history';

export interface LocationState {
  pathname: string;
  search: string;
  hash: string;
  state: any;
  // History based props
  trigger: HistoryAction | null;
  navigationSource?: NavigationSource;
  historyLength: number;
  historyPosition: number;
  // Misc props
  host?: string;
  hostname?: string;
  href?: string;
  origin?: string;
  port?: string;
  protocol?: string;
}

export interface LocationUpdates {
  pathname?: string;
  search?: string;
  hash?: string;
  state?: any;
}

export type ModifyLocation = (location: LocationState) => LocationUpdates;
export type To = string | LocationUpdates | ModifyLocation;

export function createLocationState(): LocationState {
  /* c8 ignore start -- SSR/service-worker guard, untestable in jsdom */
  if (typeof window === 'undefined') {
    return {
      trigger: null,
      historyLength: 0,
      historyPosition: 0,
      state: null,
      hash: '',
      host: '',
      hostname: '',
      href: '',
      origin: '',
      pathname: '/',
      port: '',
      protocol: '',
      search: ''
    };
  }
  /* c8 ignore stop */

  const {
    length: historyLength,
    lastAction: trigger = null,
    navigationSource,
    position: historyPosition = 0,
    state
  } = window.history as PatchedHistory;

  let { hash, host, hostname, href, origin, pathname, port, protocol, search } = window.location;

  if (USE_LOCATION_HASH_AS_URL) {
    const url = new URL(hash.startsWith('#') ? hash.slice(1) : hash, origin);

    pathname = url.pathname;
    search = url.search;
    hash = url.hash;
  }
  return {
    trigger,
    navigationSource,
    historyLength,
    historyPosition,
    state,
    hash,
    host,
    hostname,
    href,
    origin,
    /* c8 ignore next -- pathname is always populated by window.location in jsdom */
    pathname: pathname || '/',
    port,
    protocol,
    search
  };
}

export function createLocationUpdates(to: To, lctn: LocationState): LocationUpdates {
  switch (typeof to) {
    case 'string':
      return { pathname: to };

    case 'function':
      return to(lctn);

    case 'object':
      return to;
  }
}

export const [LocationProvider, useLocation] = constate(({ snapshot }: { snapshot?: LocationState }) => {
  useHistory();
  // An outgoing page must keep its own URL until the slide ends.
  return snapshot ?? createLocationState();
});
