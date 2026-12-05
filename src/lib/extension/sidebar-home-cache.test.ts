import { registerSidebarHomeCache, SIDEBAR_HOME_PORT } from './sidebar-home-cache';

const origin = 'chrome-extension://wallet';
const model = {
  accountId: 'account-one',
  accountName: 'Savings',
  accountLabel: 'mtst1...abc',
  balance: '12.34',
  currency: 'USD'
};

function setup() {
  let connect!: (port: chrome.runtime.Port) => void;
  let invalidate!: () => void;
  let scope: { accountId: string; session: object; network: string } | null = {
    accountId: model.accountId,
    session: {},
    network: 'testnet'
  };
  const runtime = {
    id: 'wallet',
    getURL: (path: string) => `${origin}/${path}`,
    onConnect: { addListener: (listener: typeof connect) => (connect = listener) }
  };

  const originalChrome = globalThis.chrome;
  globalThis.chrome = { runtime } as unknown as typeof chrome;
  registerSidebarHomeCache(
    () => scope,
    listener => (invalidate = listener)
  );

  return {
    port(url: string, id = runtime.id) {
      let onMessage: ((message: unknown) => void) | undefined;
      const postMessage = jest.fn();
      connect({
        name: SIDEBAR_HOME_PORT,
        sender: { id, url },
        postMessage,
        onDisconnect: { addListener: jest.fn() },
        onMessage: { addListener: (listener: typeof onMessage) => (onMessage = listener) }
      } as unknown as chrome.runtime.Port);
      return { send: (message: unknown) => onMessage?.(message), postMessage };
    },
    replaceScope(next: Partial<NonNullable<typeof scope>> | null) {
      scope = next && scope ? { ...scope, ...next } : null;
    },
    invalidate,
    restore: () => {
      globalThis.chrome = originalChrome;
    }
  };
}

let fixture: ReturnType<typeof setup>;
beforeEach(() => {
  fixture = setup();
});
afterEach(() => fixture.restore());

it('serves only validated display fields to the extension sidebar', () => {
  const sender = fixture.port(`${origin}/sidepanel.html`);
  sender.send({ ...model, ignored: 'extra data' });
  const reader = fixture.port(`${origin}/sidepanel.html`);
  reader.send('read');
  expect(reader.postMessage).toHaveBeenCalledWith(model);
  const outside = fixture.port('https://example.test/sidepanel.html');
  outside.send('read');
  expect(outside.postMessage).not.toHaveBeenCalled();
});

it.each([
  { accountId: 'another-account' },
  { session: {} },
  { network: 'mainnet' },
  null
])('refuses a previously cached balance after scope changes to %p', scope => {
  const { send, postMessage } = fixture.port(`${origin}/sidepanel.html`);
  send(model);
  fixture.replaceScope(scope);
  send('read');
  expect(postMessage).toHaveBeenCalledWith(null);
});

it('invalidates the cached model and notifies the connected sidebar', () => {
  const { send, postMessage } = fixture.port(`${origin}/sidepanel.html`);
  send(model);
  fixture.invalidate();
  expect(postMessage).toHaveBeenCalledWith(null);
  postMessage.mockClear();
  send('read');
  expect(postMessage).toHaveBeenCalledWith(null);
});
