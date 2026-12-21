import { MidenMessageType } from 'lib/miden/types';
import { isExtension } from 'lib/platform';

// Lazy-loaded IntercomServer (only in extension context)
let _intercom: import('lib/intercom/server').IntercomServer | null = null;

export function getIntercom() {
  if (!isExtension()) {
    throw new Error('IntercomServer is only available in extension context');
  }
  if (!_intercom) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { IntercomServer } = require('lib/intercom/server');
    _intercom = new IntercomServer({
      contentScriptRequestTypes: new Set([MidenMessageType.PageRequest, MidenMessageType.ShieldEnabledRequest])
    });
  }
  return _intercom;
}

// For backward compatibility - lazy getter
export const intercom = {
  get instance() {
    return getIntercom();
  },
  onRequest: (...args: Parameters<import('lib/intercom/server').IntercomServer['onRequest']>) => {
    return getIntercom()!.onRequest(...args);
  },
  onNotFound: (...args: Parameters<import('lib/intercom/server').IntercomServer['onNotFound']>) => {
    return getIntercom()!.onNotFound(...args);
  },
  onDisconnect: (...args: Parameters<import('lib/intercom/server').IntercomServer['onDisconnect']>) => {
    return getIntercom()!.onDisconnect(...args);
  },
  broadcast: (...args: Parameters<import('lib/intercom/server').IntercomServer['broadcast']>) => {
    return getIntercom()!.broadcast(...args);
  },
  hasClients: () => {
    return getIntercom()!.hasClients();
  },
  isConnected: (...args: Parameters<import('lib/intercom/server').IntercomServer['isConnected']>) => {
    return getIntercom()!.isConnected(...args);
  }
};

export { PublicError } from './public-error';

/** The code on `swapHotKey`'s refusal of a key this wallet does not hold; the port carries codes, not classes. */
export const HOT_KEY_NOT_STORED = 'HOT_KEY_NOT_STORED';
/** The code on `swapHotKey`'s refusal when the account's hot key is no longer the one its caller expected. */
export const HOT_KEY_CHANGED = 'HOT_KEY_CHANGED';
/** The code on a wallet setup whose access code the mainnet node refused; the setup is already undone. */
export const MAINNET_ACCESS_CODE_REJECTED = 'MAINNET_ACCESS_CODE_REJECTED';
