import { registerSidebarHomeCache, SIDEBAR_HOME_PORT } from './sidebar-home-cache';

const origin = 'chrome-extension://wallet';
const model = {
  accountId: 'account-one',
  visual: { tag: 'main', attributes: {}, children: ['Savings', '12.34 USD'] }
};

function setup() {
  const canRead = jest.fn().mockResolvedValue(true);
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
    listener => (invalidate = listener),
    canRead
  );

  return {
    canRead,
    port(url: string, id = runtime.id, name = SIDEBAR_HOME_PORT) {
      let onMessage: ((message: unknown) => Promise<void>) | undefined;
      const postMessage = jest.fn();
      connect({
        name,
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

it('serves only validated display fields to the extension sidebar', async () => {
  const sender = fixture.port(`${origin}/sidepanel.html`);
  sender.send({ ...model, ignored: 'extra data' });
  const reader = fixture.port(`${origin}/sidepanel.html`);
  await reader.send('read');
  expect(reader.postMessage).toHaveBeenCalledWith(model);
  const outside = fixture.port('https://example.test/sidepanel.html');
  await outside.send('read');
  expect(outside.postMessage).not.toHaveBeenCalled();
});

it('authorizes a dedicated Home reader as soon as its port connects', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);

  const reader = fixture.port(`${origin}/sidepanel.html`, 'wallet', 'sidebar-home-read');

  expect(fixture.canRead).toHaveBeenCalledTimes(1);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(reader.postMessage).toHaveBeenCalledWith(model);
});

it('keeps the complete Home when a hidden live view cannot produce a snapshot', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  const visual = { tag: 'main', attributes: {}, children: ['Settled Home'] };
  await publisher.send({ ...model, visual });
  await publisher.send({ ...model, visual: null });

  const reader = fixture.port(`${origin}/sidepanel.html`);
  await reader.send('read');

  expect(reader.postMessage).toHaveBeenCalledWith({ ...model, visual });
});

it.each([
  { accountId: 'another-account' },
  { session: {} },
  { network: 'mainnet' },
  null
])('refuses a previously cached balance after scope changes to %p', async scope => {
  const { send, postMessage } = fixture.port(`${origin}/sidepanel.html`);
  send(model);
  fixture.replaceScope(scope);
  await send('read');
  expect(postMessage).toHaveBeenCalledWith(null);
});

it('invalidates the cached model and notifies the connected sidebar', async () => {
  const { send, postMessage } = fixture.port(`${origin}/sidepanel.html`);
  send(model);
  fixture.invalidate();
  expect(postMessage).toHaveBeenCalledWith(null);
  postMessage.mockClear();
  await send('read');
  expect(postMessage).toHaveBeenCalledWith(null);
});

it('refuses an expired sidebar read while the worker still has an unlocked model', async () => {
  const { send, postMessage } = fixture.port(`${origin}/sidepanel.html`);
  send(model);
  fixture.canRead.mockResolvedValue(false);
  await send('read');
  expect(postMessage).toHaveBeenCalledWith(null);
});

it('will not publish a waiting response after the wallet changes accounts', async () => {
  const { send, postMessage } = fixture.port(`${origin}/sidepanel.html`);
  send(model);
  let finishRead!: (value: boolean) => void;
  fixture.canRead.mockReturnValueOnce(new Promise<boolean>(resolve => (finishRead = resolve)));
  const pending = send('read');
  fixture.replaceScope({ accountId: 'another-account' });
  finishRead(true);
  await pending;
  expect(postMessage).toHaveBeenCalledWith(null);
});

it('does not deliver a newer wallet snapshot to a reader that started before invalidation', async () => {
  const reader = fixture.port(`${origin}/sidepanel.html`);
  reader.send(model);
  let finishRead!: (value: boolean) => void;
  fixture.canRead.mockReturnValueOnce(new Promise<boolean>(resolve => (finishRead = resolve)));
  const pending = reader.send('read');

  fixture.invalidate();
  fixture.replaceScope({ accountId: 'another-account' });
  const newPublisher = fixture.port(`${origin}/sidepanel.html`);
  await newPublisher.send({ ...model, accountId: 'another-account', visual: { ...model.visual, children: ['22.00 USD'] } });
  reader.postMessage.mockClear();
  finishRead(true);
  await pending;

  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('refuses a stale publisher after the same account opens in a new unlock session', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);
  fixture.invalidate();
  fixture.replaceScope({ session: {} });
  await publisher.send(model);

  const reader = fixture.port(`${origin}/sidepanel.html`);
  await reader.send('read');
  expect(reader.postMessage).toHaveBeenCalledWith(null);
});
