import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

import {
  registerSidebarHomeCache,
  SIDEBAR_HOME_PORT,
  SIDEBAR_HOME_REFRESH,
  sidebarVaultKey
} from './sidebar-home-cache';
import { canonicalLogoFaucetKey } from './sidebar-home-logos';

const origin = 'chrome-extension://wallet';
const vaultKey = '["faucet","1234"]';
const model = {
  accountId: 'account-one',
  visual: { tag: 'main', attributes: {}, children: ['Savings', '12.34 USD'] }
};

function setup() {
  const canRead = jest.fn().mockResolvedValue(true);
  let invalidate!: (revokePublishers?: boolean) => void;
  let scope: { accountId: string; session: object; network: string } | null = {
    accountId: model.accountId,
    session: {},
    network: 'testnet'
  };
  const runtime = {
    id: 'wallet',
    getURL: (path: string) => `${origin}/${path}`
  };

  const originalChrome = globalThis.chrome;
  globalThis.chrome = { runtime } as unknown as typeof chrome;
  const connect = registerSidebarHomeCache(
    () => scope,
    listener => (invalidate = listener),
    canRead
  );

  return {
    canRead,
    port(url: string, id = runtime.id, name = SIDEBAR_HOME_PORT) {
      let onMessage: ((message: unknown) => Promise<void>) | undefined;
      const postMessage = jest.fn();
      const disconnect = jest.fn();
      const ready = connect({
        name,
        sender: { id, url },
        postMessage,
        disconnect,
        onDisconnect: { addListener: jest.fn() },
        onMessage: { addListener: (listener: typeof onMessage) => (onMessage = listener) }
      } as unknown as chrome.runtime.Port);
      return {
        ready,
        send: (message: object) => onMessage?.({ vaultKey, visibilityKey: '[]', ...message }),
        postMessage,
        disconnect
      };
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
const read = (url = `${origin}/sidepanel.html`) => fixture.port(url, undefined, 'sidebar-home-read');
beforeEach(() => {
  fixture = setup();
});
afterEach(() => fixture.restore());

it('serves only validated display fields to the extension sidebar', async () => {
  const sender = fixture.port(`${origin}/sidepanel.html`);
  sender.send({ ...model, ignored: 'extra data' });
  const reader = read();
  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(model);
  const outside = read('https://example.test/sidepanel.html');
  await outside.ready;
  expect(outside.postMessage).not.toHaveBeenCalled();
});

it('authorizes a dedicated Home reader as soon as its port connects', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);

  const reader = read();

  expect(fixture.canRead).toHaveBeenCalledTimes(1);
  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(model);
});

it('keeps the complete Home when a hidden live view cannot produce a snapshot', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  const visual = { tag: 'main', attributes: {}, children: ['Settled Home'] };
  await publisher.send({ ...model, visual });
  await publisher.send({ ...model, visual: null });

  const reader = read();
  await reader.ready;

  expect(reader.postMessage).toHaveBeenCalledWith({ ...model, visual });
});

it.each([{ accountId: 'another-account' }, { session: {} }, { network: 'mainnet' }, null])(
  'refuses a previously cached balance after scope changes to %p',
  async scope => {
    await fixture.port(`${origin}/sidepanel.html`).send(model);
    fixture.replaceScope(scope);

    const reader = read();
    await reader.ready;
    expect(reader.postMessage).toHaveBeenCalledWith(null);
  }
);

it('invalidates the cached model and notifies the connected sidebar', async () => {
  await fixture.port(`${origin}/sidepanel.html`).send(model);
  const reader = read();
  await reader.ready;
  reader.postMessage.mockClear();

  fixture.invalidate();

  expect(reader.postMessage).toHaveBeenCalledWith(null);
  const nextReader = read();
  await nextReader.ready;
  expect(nextReader.postMessage).toHaveBeenCalledWith(null);
});

it('refuses an expired sidebar read while the worker still has an unlocked model', async () => {
  await fixture.port(`${origin}/sidepanel.html`).send(model);
  fixture.canRead.mockResolvedValue(false);

  const reader = read();
  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('will not publish a waiting response after the wallet changes accounts', async () => {
  await fixture.port(`${origin}/sidepanel.html`).send(model);
  let finishRead!: (value: boolean) => void;
  fixture.canRead.mockReturnValueOnce(new Promise<boolean>(resolve => (finishRead = resolve)));
  const reader = read();
  fixture.replaceScope({ accountId: 'another-account' });
  finishRead(true);

  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('does not deliver a newer wallet snapshot to a reader that started before invalidation', async () => {
  await fixture.port(`${origin}/sidepanel.html`).send(model);
  let finishRead!: (value: boolean) => void;
  fixture.canRead.mockReturnValueOnce(new Promise<boolean>(resolve => (finishRead = resolve)));
  const reader = read();

  fixture.invalidate();
  fixture.replaceScope({ accountId: 'another-account' });
  const newPublisher = fixture.port(`${origin}/sidepanel.html`);
  await newPublisher.send({
    ...model,
    accountId: 'another-account',
    visual: { ...model.visual, children: ['22.00 USD'] }
  });
  reader.postMessage.mockClear();
  finishRead(true);
  await reader.ready;

  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('refuses a stale publisher after the same account opens in a new unlock session', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);
  fixture.invalidate();
  fixture.replaceScope({ session: {} });
  await publisher.send(model);

  const reader = read();
  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('accepts a new Home snapshot from the same scope after a wallet update', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);
  const reader = read();
  await reader.ready;

  fixture.invalidate(false);
  expect(reader.postMessage).toHaveBeenLastCalledWith(null);
  expect(publisher.postMessage).toHaveBeenLastCalledWith(SIDEBAR_HOME_REFRESH);

  const refreshed = { ...model, visual: { ...model.visual, children: ['22.00 USD'] } };
  await publisher.send(refreshed);
  const reopened = read();
  await reopened.ready;
  expect(reopened.postMessage).toHaveBeenCalledWith(refreshed);
});

it('retires a publisher when an ordinary wallet update changes the unlock session', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);

  fixture.replaceScope({ session: {} });
  fixture.invalidate(false);
  await publisher.send(model);

  const reopened = read();
  await reopened.ready;
  expect(publisher.postMessage).not.toHaveBeenCalled();
  expect(reopened.postMessage).toHaveBeenCalledWith(null);
});

it('checks the published holdings before showing cached Home and keeps those holdings in the worker', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);
  fixture.canRead.mockImplementation(async (_account, publishedVault) => publishedVault === '["faucet","1500"]');

  const stale = read();
  await stale.ready;
  expect(fixture.canRead).toHaveBeenCalledWith(model.accountId, vaultKey, '[]');
  expect(stale.postMessage).toHaveBeenCalledWith(null);

  await publisher.send({ ...model, vaultKey: '["faucet","1500"]' });
  const current = read();
  await current.ready;
  expect(current.postMessage).toHaveBeenCalledWith(model);
});

it('does not return a different vault model after the read has begun', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);
  let finishRead!: (value: boolean) => void;
  fixture.canRead.mockReturnValueOnce(new Promise<boolean>(resolve => (finishRead = resolve)));

  const reader = read();
  await publisher.send({ ...model, vaultKey: '["faucet","1500"]' });
  finishRead(true);

  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('normalizes vault ordering and omits zero display rows without changing nonzero amounts', () => {
  expect(
    sidebarVaultKey([
      ['a', '0'],
      ['c', '200'],
      ['b', '01']
    ])
  ).toBe(
    sidebarVaultKey([
      ['b', '1'],
      ['c', '200']
    ])
  );
  expect(sidebarVaultKey([['b', undefined]])).toBeNull();
});

it('waits for a Home reply when an unrelated intercom message arrives first', async () => {
  const startup = readFileSync(resolve(__dirname, '../../../public/sidebar-cache-start.js'), 'utf8');
  let deliver!: (message: unknown) => void;
  const port = {
    disconnect: jest.fn(),
    onDisconnect: { addListener: jest.fn() },
    onMessage: { addListener: (listener: typeof deliver) => (deliver = listener) }
  };
  const browserWindow: { chrome: { runtime: object }; sidebarHomeRequest?: Promise<{ model: unknown }> } = {
    chrome: { runtime: { id: 'wallet', connect: () => port } }
  };

  runInNewContext(startup, {
    window: Object.assign(browserWindow, { setTimeout: () => 1 }),
    chrome: browserWindow.chrome,
    document: { documentElement: { hasAttribute: () => false } },
    location: { pathname: '/sidepanel.html', hash: '' },
    clearTimeout: jest.fn()
  });
  const request = browserWindow.sidebarHomeRequest!;
  const replies: unknown[] = [];
  void request.then(reply => replies.push(reply.model));

  deliver({ type: 'INTERCOM_SUBSCRIPTION', data: { type: 'SYNC_COMPLETED' } });
  await Promise.resolve();
  expect(replies).toEqual([]);

  deliver(model);
  await expect(request).resolves.toMatchObject({ model });
  deliver(null);
  expect((await request).model).toBeNull();
  expect(port.disconnect).not.toHaveBeenCalled();
});

it('answers a cold sidebar cache reader before the worker installs the cache service', () => {
  const wrapper = readFileSync(resolve(__dirname, '../../../public/sw.js'), 'utf8');
  const prefix = wrapper.slice(0, wrapper.indexOf('// Load the Vite-built background bundle'));
  let connect!: (port: chrome.runtime.Port) => void;
  const self = { addEventListener: jest.fn() };
  runInNewContext(prefix, {
    self,
    chrome: {
      runtime: {
        id: 'wallet',
        getURL: (path: string) => `${origin}/${path}`,
        onConnect: { addListener: (listener: typeof connect) => (connect = listener) },
        onInstalled: { addListener: jest.fn() },
        onMessage: { addListener: jest.fn() }
      }
    }
  });

  const postMessage = jest.fn();
  connect({
    name: 'sidebar-home-read',
    sender: { id: 'wallet', url: `${origin}/sidepanel.html` },
    postMessage
  } as unknown as chrome.runtime.Port);

  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledWith(null);
  postMessage.mockClear();
  connect({
    name: 'sidebar-home-read',
    sender: { id: 'another-extension', url: `${origin}/sidepanel.html` },
    postMessage
  } as unknown as chrome.runtime.Port);
  expect(postMessage).not.toHaveBeenCalled();
});

it('disconnects a cold sidebar cache publisher before the worker installs the cache service', () => {
  const wrapper = readFileSync(resolve(__dirname, '../../../public/sw.js'), 'utf8');
  const prefix = wrapper.slice(0, wrapper.indexOf('// Load the Vite-built background bundle'));
  let connect!: (port: chrome.runtime.Port) => void;
  runInNewContext(prefix, {
    self: { addEventListener: jest.fn() },
    chrome: {
      runtime: {
        id: 'wallet',
        getURL: (path: string) => `${origin}/${path}`,
        onConnect: { addListener: (listener: typeof connect) => (connect = listener) },
        onInstalled: { addListener: jest.fn() },
        onMessage: { addListener: jest.fn() }
      }
    }
  });

  const trustedDisconnect = jest.fn();
  connect({
    name: SIDEBAR_HOME_PORT,
    sender: { id: 'wallet', url: `${origin}/sidepanel.html` },
    disconnect: trustedDisconnect
  } as unknown as chrome.runtime.Port);
  expect(trustedDisconnect).toHaveBeenCalledTimes(1);

  const untrustedDisconnect = jest.fn();
  connect({
    name: SIDEBAR_HOME_PORT,
    sender: { id: 'another-extension', url: `${origin}/sidepanel.html` },
    disconnect: untrustedDisconnect
  } as unknown as chrome.runtime.Port);
  expect(untrustedDisconnect).not.toHaveBeenCalled();
});

it('refuses the cached visual when the hidden selection changes with the same holdings', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  let savedSelection = '[]';
  fixture.canRead.mockImplementation(
    async (_accountId: string, _vaultKey: string, visibilityKey?: string) =>
      visibilityKey === undefined || visibilityKey === savedSelection
  );
  await publisher.send(model);

  const initial = read();
  await initial.ready;
  expect(initial.postMessage).toHaveBeenCalledWith(model);

  savedSelection = '["faucet"]';
  const stale = read();
  await stale.ready;
  expect(stale.postMessage).toHaveBeenCalledWith(null);

  const fresh = { ...model, visual: { ...model.visual, children: ['Hidden token excluded'] } };
  await publisher.send({ ...fresh, visibilityKey: savedSelection });
  const reopened = read();
  await reopened.ready;
  expect(reopened.postMessage).toHaveBeenCalledWith(fresh);
});

it('does not reuse a pending cache approval after the publisher changes visibility', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  await publisher.send(model);
  let approve!: (allowed: boolean) => void;
  fixture.canRead.mockReturnValueOnce(
    new Promise<boolean>(resolve => {
      approve = resolve;
    })
  );

  const reader = read();
  await publisher.send({
    ...model,
    visual: { ...model.visual, children: ['Hidden token excluded'] },
    visibilityKey: '["faucet"]'
  });
  approve(true);
  await reader.ready;
  expect(reader.postMessage).toHaveBeenCalledWith(null);
});

it('preserves valid warm Perps/Predictions strip snapshots and drops malformed ones or clears on invalidation', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  const validStrips = {
    perps: { totalExposureUsd: 4.65, positionCount: 0, totalUnrealizedPnl: 0 },
    predictions: {
      totalExposureUsd: 142.5,
      positionCount: 2,
      totalUnrealizedPnl: -12.25,
      hasCostBasis: true,
      closeOnly: false
    }
  };
  await publisher.send({ ...model, strips: validStrips });

  const initial = read();
  await initial.ready;
  expect(initial.postMessage).toHaveBeenCalledWith({ ...model, strips: validStrips });

  await publisher.send({
    ...model,
    strips: {
      perps: { totalExposureUsd: -5, positionCount: 1, totalUnrealizedPnl: 0 },
      predictions: { totalExposureUsd: 'bad' }
    }
  });
  const sanitized = read();
  await sanitized.ready;
  expect(sanitized.postMessage).toHaveBeenCalledWith(model);

  fixture.invalidate(true);
  const invalidated = read();
  await invalidated.ready;
  expect(invalidated.postMessage).toHaveBeenCalledWith(null);
});

it('preserves valid cached logos and drops malformed, unverified, or over-budget entries', async () => {
  const publisher = fixture.port(`${origin}/sidepanel.html`);
  const uri = (id: string) => `https://raw.githubusercontent.com/0xMiden/token-list/main/logos/${id}/logo.png`;
  const validDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

  await publisher.send({
    ...model,
    logos: {
      mtst1aaa: { uri: uri('mtst1aaa'), dataUrl: validDataUrl },
      mtst1spoof: { uri: uri('mtst1aaa'), dataUrl: validDataUrl },
      'bad/key': { uri: uri('bad'), dataUrl: validDataUrl },
      mtst1evil: { uri: 'https://evil.example/logo.png', dataUrl: validDataUrl },
      mtst1svg: { uri: uri('mtst1svg'), dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
      mtst1big: { uri: uri('mtst1big'), dataUrl: `data:image/png;base64,${'A'.repeat(90_000)}` },
      mtst1arr: ['not', 'an', 'object']
    }
  });
  const sanitized = read();
  await sanitized.ready;
  expect(sanitized.postMessage).toHaveBeenCalledWith({
    ...model,
    logos: { mtst1aaa: { uri: uri('mtst1aaa'), dataUrl: validDataUrl } }
  });

  await publisher.send({
    ...model,
    logos: {
      mtst1svg: { uri: uri('mtst1svg'), dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }
    }
  });
  const empty = read();
  await empty.ready;
  expect(empty.postMessage).toHaveBeenCalledWith(model);

  // Enforce count cap (32) and total char cap (512_000).
  const manyLogos: Record<string, { uri: string; dataUrl: string }> = {};
  for (let i = 0; i < 40; i += 1) {
    manyLogos[`mtst1f${i}`] = { uri: uri(`mtst1f${i}`), dataUrl: validDataUrl };
  }
  await publisher.send({ ...model, logos: manyLogos });
  const cappedCount = read();
  await cappedCount.ready;
  const countPayload = cappedCount.postMessage.mock.calls[0][0] as { logos?: Record<string, unknown> };
  expect(Object.keys(countPayload.logos ?? {})).toHaveLength(32);

  const bigDataUrl = `data:image/png;base64,${'A'.repeat(80_000)}`;
  const heavyLogos: Record<string, { uri: string; dataUrl: string }> = {};
  for (let i = 0; i < 8; i += 1) {
    heavyLogos[`mtst1h${i}`] = { uri: uri(`mtst1h${i}`), dataUrl: bigDataUrl };
  }
  await publisher.send({ ...model, logos: heavyLogos });
  const cappedBytes = read();
  await cappedBytes.ready;
  const bytePayload = cappedBytes.postMessage.mock.calls[0][0] as { logos?: Record<string, { dataUrl: string }> };
  const totalChars = Object.values(bytePayload.logos ?? {}).reduce((sum, entry) => sum + entry.dataUrl.length, 0);
  expect(totalChars).toBeLessThanOrEqual(512_000);
  expect(Object.keys(bytePayload.logos ?? {})).toHaveLength(6);
});

it('disconnects publisher ports on revocation, scope mismatch, null scope, message mismatch, and refresh failure', async () => {
  const revoked = fixture.port(`${origin}/sidepanel.html`);
  const reader = read();
  await reader.ready;
  fixture.invalidate(true);
  expect(revoked.disconnect).toHaveBeenCalledTimes(1);
  expect(reader.disconnect).not.toHaveBeenCalled();

  const mismatched = fixture.port(`${origin}/sidepanel.html`);
  fixture.replaceScope({ session: {} });
  fixture.invalidate(false);
  expect(mismatched.disconnect).toHaveBeenCalledTimes(1);

  const failingRefresh = fixture.port(`${origin}/sidepanel.html`);
  failingRefresh.postMessage.mockImplementationOnce(() => {
    throw new Error('port closed');
  });
  fixture.invalidate(false);
  expect(failingRefresh.disconnect).toHaveBeenCalledTimes(1);

  const outOfBandMismatch = fixture.port(`${origin}/sidepanel.html`);
  fixture.replaceScope({ network: 'mainnet' });
  await outOfBandMismatch.send(model);
  expect(outOfBandMismatch.disconnect).toHaveBeenCalledTimes(1);

  fixture.replaceScope(null);
  const noScope = fixture.port(`${origin}/sidepanel.html`);
  await noScope.ready;
  expect(noScope.disconnect).toHaveBeenCalledTimes(1);
});

it('evicts dead readers on postMessage throw and isolates sw.js and sidebar-cache-start.js port failures', async () => {
  const setupDirect = setup();
  await setupDirect.port(`${origin}/sidepanel.html`).send(model);
  let resolveDirect!: (allowed: boolean) => void;
  setupDirect.canRead.mockReturnValueOnce(new Promise<boolean>(resolve => (resolveDirect = resolve)));
  const readerConnect = setupDirect.port(`${origin}/sidepanel.html`, undefined, 'sidebar-home-read');
  readerConnect.postMessage.mockImplementationOnce(() => {
    throw new Error('port closed');
  });
  resolveDirect(true);
  await expect(readerConnect.ready).resolves.toBeUndefined();
  expect(readerConnect.disconnect).toHaveBeenCalledTimes(1);
  readerConnect.postMessage.mockClear();
  setupDirect.invalidate(false);
  expect(readerConnect.postMessage).not.toHaveBeenCalled();

  const invalidationReader = setupDirect.port(`${origin}/sidepanel.html`, undefined, 'sidebar-home-read');
  await invalidationReader.ready;
  invalidationReader.postMessage.mockClear();
  invalidationReader.postMessage.mockImplementationOnce(() => {
    throw new Error('reader closed');
  });
  setupDirect.invalidate(false);
  expect(invalidationReader.disconnect).toHaveBeenCalledTimes(1);
  invalidationReader.postMessage.mockClear();
  setupDirect.invalidate(false);
  expect(invalidationReader.postMessage).not.toHaveBeenCalled();
  setupDirect.restore();

  const wrapper = readFileSync(resolve(__dirname, '../../../public/sw.js'), 'utf8');
  const prefix = wrapper.slice(0, wrapper.indexOf('// Load the Vite-built background bundle'));
  let connect!: (port: chrome.runtime.Port) => void;
  const selfObj: { addEventListener: jest.Mock; __midenSidebarHomeConnect?: (port: chrome.runtime.Port) => unknown } = {
    addEventListener: jest.fn()
  };
  runInNewContext(prefix, {
    self: selfObj,
    chrome: {
      runtime: {
        id: 'wallet',
        getURL: (path: string) => `${origin}/${path}`,
        onConnect: { addListener: (listener: typeof connect) => (connect = listener) },
        onInstalled: { addListener: jest.fn() },
        onMessage: { addListener: jest.fn() }
      }
    }
  });

  const coldReaderDisconnect = jest.fn();
  expect(() =>
    connect({
      name: 'sidebar-home-read',
      sender: { id: 'wallet', url: `${origin}/sidepanel.html` },
      postMessage: () => {
        throw new Error('cold reader closed');
      },
      disconnect: coldReaderDisconnect
    } as unknown as chrome.runtime.Port)
  ).not.toThrow();
  expect(coldReaderDisconnect).toHaveBeenCalledTimes(1);

  selfObj.__midenSidebarHomeConnect = () => {
    throw new Error('sync connect error');
  };
  expect(() =>
    connect({
      name: 'sidebar-home-read',
      sender: { id: 'wallet', url: `${origin}/sidepanel.html` }
    } as unknown as chrome.runtime.Port)
  ).not.toThrow();

  selfObj.__midenSidebarHomeConnect = () => Promise.reject(new Error('async connect error'));
  const rejected = jest.fn();
  process.once('unhandledRejection', rejected);
  try {
    connect({
      name: 'sidebar-home-read',
      sender: { id: 'wallet', url: `${origin}/sidepanel.html` }
    } as unknown as chrome.runtime.Port);
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(rejected).not.toHaveBeenCalled();
  } finally {
    process.removeListener('unhandledRejection', rejected);
  }

  const startup = readFileSync(resolve(__dirname, '../../../public/sidebar-cache-start.js'), 'utf8');
  let scheduledTimeout!: () => void;
  const startPort = {
    disconnect: jest.fn(() => {
      throw new Error('already closed');
    }),
    onDisconnect: { addListener: jest.fn() },
    onMessage: { addListener: jest.fn() }
  };
  const browserWindow: {
    chrome: { runtime: object };
    setTimeout: (fn: () => void) => number;
    sidebarHomeRequest?: Promise<{ model: unknown }>;
  } = {
    chrome: { runtime: { id: 'wallet', connect: () => startPort } },
    setTimeout: fn => {
      scheduledTimeout = fn;
      return 1;
    }
  };
  runInNewContext(startup, {
    window: browserWindow,
    chrome: browserWindow.chrome,
    document: { documentElement: { hasAttribute: () => false } },
    location: { pathname: '/sidepanel.html', hash: '' },
    clearTimeout: jest.fn()
  });
  expect(() => scheduledTimeout()).not.toThrow();
  await expect(browserWindow.sidebarHomeRequest).resolves.toMatchObject({ model: null });
});

it('rejects uppercase, mixed-case, and suffixed reserved prototype keys in canonicalLogoFaucetKey', () => {
  for (const key of [
    '__proto__',
    '__PROTO__',
    '__Proto__',
    '__PROTO___suffix',
    'constructor',
    'CONSTRUCTOR',
    'Constructor',
    'CONSTRUCTOR_abc',
    'prototype',
    'PROTOTYPE',
    'Prototype',
    'Prototype_abc'
  ]) {
    expect(canonicalLogoFaucetKey(key)).toBe('');
  }
  expect(canonicalLogoFaucetKey('mtst1Valid_suffix')).toBe('mtst1valid');
});

it('matches suffixed token-list logo path segments against bare and suffixed faucet IDs', () => {
  const { isVerifiedTokenLogoUrlForFaucet } = require('./sidebar-home-logos') as typeof import('./sidebar-home-logos');
  const suffixedUrl = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mm1arnfum9_qr7qqq9wr6w/logo.png';
  expect(isVerifiedTokenLogoUrlForFaucet('mm1arnfum9', suffixedUrl)).toBe(true);
  expect(isVerifiedTokenLogoUrlForFaucet('mm1arnfum9_qruqqypuyph', suffixedUrl)).toBe(true);
  expect(isVerifiedTokenLogoUrlForFaucet('mm1other', suffixedUrl)).toBe(false);
});
