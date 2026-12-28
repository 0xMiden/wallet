/**
 * Runs src-tauri/scripts/dapp-injection.js, the desktop dApp window's bridge, in a fresh JSDOM.
 * A request is a hidden iframe navigated to https://miden-wallet-request/<base64>; the harness
 * records those as they are appended and answers through window.__midenWalletResponse, as the
 * wallet window does.
 */
import fs from 'fs';
import { JSDOM } from 'jsdom';
import path from 'path';
import vm from 'vm';

import {
  InvalidParamsMidenWalletError,
  MidenWalletError,
  NotFoundMidenWalletError,
  NotGrantedMidenWalletError
} from 'lib/adapter/client';

const SOURCE = fs.readFileSync(path.join(__dirname, '../../../src-tauri/scripts/dapp-injection.js'), 'utf8');
const PREFIX = 'https://miden-wallet-request/';

const REFUSALS: [string, { error?: unknown; payload?: unknown }, string, string][] = [
  ['NOT_GRANTED', { error: 'NOT_GRANTED' }, new NotGrantedMidenWalletError().name, 'NOT_GRANTED'],
  [
    'an INVALID_PARAMS message',
    { error: 'INVALID_PARAMS: Error: noteType is required' },
    new InvalidParamsMidenWalletError().name,
    'INVALID_PARAMS: Error: noteType is required'
  ],
  ['NOT_FOUND', { error: 'NOT_FOUND' }, new NotFoundMidenWalletError().name, 'NOT_FOUND'],
  [
    'NETWORK_NOT_GRANTED',
    { error: 'NETWORK_NOT_GRANTED' },
    new NotGrantedMidenWalletError().name,
    'NETWORK_NOT_GRANTED'
  ],
  ['another message', { error: 'boom' }, new MidenWalletError().name, 'boom'],
  [
    'an object payload',
    { payload: { message: 'INVALID_PARAMS: bad' } },
    new InvalidParamsMidenWalletError().name,
    'INVALID_PARAMS: bad'
  ],
  ['an array payload', { payload: ['NOT_GRANTED'] }, new NotGrantedMidenWalletError().name, 'NOT_GRANTED'],
  ['an object payload with no message', { payload: {} }, new MidenWalletError().name, new MidenWalletError().message],
  ['a non-string error', { error: 42 }, new MidenWalletError().name, new MidenWalletError().message],
  [
    'NOT_FOUND over INVALID_PARAMS',
    { error: 'INVALID_PARAMS: NOT_FOUND' },
    new NotFoundMidenWalletError().name,
    'INVALID_PARAMS: NOT_FOUND'
  ],
  [
    'NOT_GRANTED over the other codes',
    { error: 'INVALID_PARAMS: NOT_FOUND: NOT_GRANTED' },
    new NotGrantedMidenWalletError().name,
    'INVALID_PARAMS: NOT_FOUND: NOT_GRANTED'
  ],
  ['no error and no payload', {}, new MidenWalletError().name, 'Unknown error']
];

type Wallet = {
  address?: string;
  publicKey?: Uint8Array;
  permission?: unknown;
  connect: (...args: unknown[]) => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  requestAssets: () => Promise<unknown>;
  requestGuardianInfo: () => Promise<{ guardianInfo: unknown }>;
  createAccount: () => Promise<unknown>;
  requestLoginKey: () => Promise<{ loginKey: Uint8Array }>;
  signLoginBytes: (data: Uint8Array, kind: 'word') => Promise<{ signature: Uint8Array }>;
  signBytes: (data: Uint8Array, kind: string) => Promise<{ signature: Uint8Array; signedCommitment?: Uint8Array }>;
  requestGuardianAuth: (operation: Record<string, unknown>) => Promise<{
    signature: Uint8Array;
    scheme: string;
    publicKey?: Uint8Array;
    signedCommitment: Uint8Array;
  }>;
  requestMultisigProposalApproval: (request: Record<string, unknown>) => Promise<{
    signature: Uint8Array;
    scheme: string;
    publicKey?: Uint8Array;
    signedCommitment: Uint8Array;
  }>;
  on: (event: string, cb: (data: unknown) => void) => () => void;
  off: (event: string, cb: (data: unknown) => void) => void;
  emit: (event: string, data: unknown) => void;
};
type Sent = { payload: { type: string }; reqId: string };
type DappWindow = Window & {
  midenWallet: Wallet;
  bread?: object;
  __midenWalletResponse: (r: string) => void;
  __MIDEN_BRIDGE_TOKEN__?: string;
};

function run(win: DappWindow) {
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', 'setTimeout', 'clearTimeout', SOURCE)(
    win,
    win.document,
    win,
    setTimeout,
    clearTimeout
  );
}

function load() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://dapp.example/' });
  const win = dom.window as unknown as DappWindow;
  const sent: Sent[] = [];
  const body = win.document.body;
  const append = body.appendChild.bind(body);
  body.appendChild = <T extends Node>(node: T): T => {
    const src = (node as unknown as { src?: string }).src;
    if (typeof src === 'string' && src.startsWith(PREFIX)) {
      sent.push(JSON.parse(decodeURIComponent(escape(atob(src.slice(PREFIX.length))))) as Sent);
    }
    return append(node);
  };
  win.__MIDEN_BRIDGE_TOKEN__ = 'token';
  run(win);
  const answer = (reqId: string, payload: unknown) =>
    win.__midenWalletResponse(JSON.stringify({ type: 'MIDEN_PAGE_RESPONSE', payload, reqId }));
  const polls = () => sent.filter(m => m.payload?.type === 'GET_CURRENT_PERMISSION_REQUEST');
  const last = () => sent[sent.length - 1]!;
  return { win, sent, answer, polls, last };
}

// WebView2 runs the script in sub-frames too.
function loadFrame() {
  const dom = new JSDOM('<!doctype html><html><body><iframe></iframe></body></html>', {
    url: 'https://dapp.example/'
  });
  const frame = dom.window.document.querySelector('iframe')!.contentWindow as DappWindow;
  frame.__MIDEN_BRIDGE_TOKEN__ = 'token';
  run(frame);
  return frame;
}

// The connect response names the network by id and the poll by RPC URL, as the real host does.
const PERM = {
  rpc: 'https://rpc.testnet.miden.io',
  address: '0xabc',
  privateDataPermission: 'ALL',
  allowedPrivateData: ['balance']
};
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const CONNECT = {
  network: 'testnet',
  accountId: '0xabc',
  privateDataPermission: 'ALL',
  allowedPrivateData: ['balance'],
  publicKey: btoa('abc')
};

async function connected() {
  const h = load();
  const connecting = h.win.midenWallet.connect('ALL', 'testnet', ['balance']);
  h.answer(h.last().reqId, CONNECT);
  await connecting;
  return h;
}

async function answerPoll(h: ReturnType<typeof load>, permission: unknown) {
  jest.advanceTimersByTime(10000);
  const poll = h.polls()[h.polls().length - 1]!;
  h.answer(poll.reqId, { type: 'GET_CURRENT_PERMISSION_RESPONSE', permission });
  await flush();
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

it('loads the real script and installs the wallet', () => {
  expect(load().win.midenWallet.connect).toBeInstanceOf(Function);
});

it.each(REFUSALS)('rejects %s with the extension error class and message', async (_, body, name, message) => {
  const h = load();
  const promise = h.win.midenWallet.requestAssets();
  h.win.__midenWalletResponse(JSON.stringify({ type: 'MIDEN_PAGE_ERROR_RESPONSE', reqId: h.last().reqId, ...body }));
  await expect(promise).rejects.toMatchObject({ name, message });
});

// #1416: the wallet can answer after a same-origin reload, into a document whose own first request is pending.
it("numbers each document's requests under its own prefix, so a late answer for the previous one resolves nothing", async () => {
  const previous = load();
  void previous.win.midenWallet.requestAssets();
  const current = load();
  const settled = jest.fn();
  const pending = current.win.midenWallet.requestAssets();
  pending.then(settled, settled);
  const previousId = previous.last().reqId;
  const currentId = current.last().reqId;
  expect(previousId).toMatch(/^req_[0-9a-f]{16}_1$/);
  expect(currentId).toMatch(/^req_[0-9a-f]{16}_1$/);
  expect(currentId).not.toBe(previousId);

  expect(() => current.answer(previousId, { assets: ['previous'] })).not.toThrow();
  await flush();
  expect(settled).not.toHaveBeenCalled();

  current.answer(currentId, { assets: ['current'] });
  await expect(pending).resolves.toEqual({ assets: ['current'] });
});

it('marks the top document with an empty, frozen window.bread', () => {
  const bread = load().win.bread!;
  expect(Object.keys(bread)).toEqual([]);
  expect(Object.isFrozen(bread)).toBe(true);
  expect(['version', 'presentation', 'auth'].filter(key => key in bread)).toEqual([]);
});

it('defines window.bread synchronously even when the wallet API waits for DOMContentLoaded', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://dapp.example/' });
  const win = dom.window as unknown as DappWindow;
  // A document-start script runs before the parser has made a body.
  const body = win.document.body;
  body.remove();
  run(win);
  expect(win.bread).toEqual({});
  expect('midenWallet' in win).toBe(false);
  const loaded = new Promise(resolve => win.document.addEventListener('DOMContentLoaded', resolve));
  win.document.documentElement.append(body);
  await loaded;
  expect(win.midenWallet).toBeDefined();
});

it('keeps window.bread a non-enumerable, writable and configurable marker', () => {
  const { win } = load();
  expect(Object.getOwnPropertyDescriptor(win, 'bread')).toEqual({
    value: {},
    writable: true,
    enumerable: false,
    configurable: true
  });
});

it.each([
  ['let bread = "page";', 'bread'],
  ['const bread = "page";', 'bread'],
  ['class bread { static who = "page"; }', 'bread.who'],
  ['function bread() { return "page"; }', 'bread()'],
  ['var bread = "page";', 'bread'],
  ['bread = "page";', 'bread'],
  ['"use strict"; bread = "page";', 'bread'],
  ['window.bread = "page";', 'window.bread']
])("lets a page's own top-level bread win: %s", (declaration, read) => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://dapp.example/',
    runScripts: 'outside-only'
  });
  const win = dom.window as unknown as DappWindow;
  win.__MIDEN_BRIDGE_TOKEN__ = 'token';
  run(win);
  expect(win.bread).toEqual({});
  // A page's code runs as a classic Script, the only kind whose top-level let, const and class reach the global scope.
  const script = (code: string) => new vm.Script(code).runInContext(dom.getInternalVMContext());
  script(declaration);
  expect(script(read)).toBe('page');
});

it('defines nothing in a sub-frame', () => {
  const frame = loadFrame();
  expect(frame.__MIDEN_BRIDGE_TOKEN__).toBeUndefined();
  expect('bread' in frame).toBe(false);
  expect('midenWallet' in frame).toBe(false);
});

it('keeps the same marker when the script runs again', () => {
  const { win } = load();
  const marker = win.bread;
  expect(marker).toBeDefined();
  expect(() => run(win)).not.toThrow();
  expect(win.bread).toBe(marker);
});

it('leaves an earlier non-configurable window.bread in place and still installs the wallet API', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://dapp.example/' });
  const win = dom.window as unknown as DappWindow;
  Object.defineProperty(win, 'bread', { value: 'page' });
  run(win);
  expect(win.bread).toBe('page');
  expect(win.midenWallet).toBeDefined();
});

describe('account switch (#174)', () => {
  it('does not poll before 10 s, and an unchanged grant emits nothing', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    jest.advanceTimersByTime(9999);
    expect(h.polls()).toHaveLength(0);
    await answerPoll(h, PERM);
    expect(h.polls()).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('takes a switched account before emitting it', async () => {
    const h = await connected();
    const seen: unknown[][] = [];
    h.win.midenWallet.on('accountChange', p =>
      seen.push([p, h.win.midenWallet.address, Array.from(h.win.midenWallet.publicKey ?? [])])
    );
    const next = { ...PERM, address: '0xdef', publicKey: btoa('def') };
    await answerPoll(h, next);
    const taken = { ...next, publicKey: new Uint8Array([100, 101, 102]) };
    expect(seen).toEqual([[taken, '0xdef', [100, 101, 102]]]);
    expect(h.win.midenWallet.permission).toEqual(taken);
    expect(seen[0]![0]).toBe(h.win.midenWallet.permission);
  });

  it('clears on null and emits it, keeps polling, and emits the grant again on the switch back', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    await answerPoll(h, null);
    expect(spy).toHaveBeenLastCalledWith(null);
    const w = h.win.midenWallet;
    expect([w.address, w.publicKey, w.permission]).toEqual([undefined, undefined, undefined]);
    await answerPoll(h, { ...PERM, publicKey: btoa('abc') });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(h.win.midenWallet.address).toBe('0xabc');
  });

  it('ignores a same-address grant, and changes nothing on a malformed key', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    await answerPoll(h, { ...PERM, rpc: 'https://rpc.other.example' });
    expect(spy).not.toHaveBeenCalled();
    expect(Array.from(h.win.midenWallet.publicKey ?? [])).toEqual([97, 98, 99]);
    await answerPoll(h, { ...PERM, address: '0xdef', publicKey: '%%%' });
    expect(h.win.midenWallet.address).toBe('0xabc');
    expect(spy).not.toHaveBeenCalled();
    await answerPoll(h, { ...PERM, address: '0xdef', publicKey: btoa('def') });
    expect(h.win.midenWallet.address).toBe('0xdef');
  });

  // Desktop's _emit isolates each listener, so the one registered after a throwing listener hears every emission.
  it('a repeated poll for the same account emits once, and a switch back lands, to every listener', async () => {
    const h = await connected();
    const listener = jest.fn(() => {
      throw new Error('listener failed');
    });
    const after = jest.fn();
    h.win.midenWallet.on('accountChange', listener);
    h.win.midenWallet.on('accountChange', after);
    const next = { ...PERM, address: '0xdef', publicKey: btoa('def') };
    await answerPoll(h, next);
    await answerPoll(h, next);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    await answerPoll(h, { ...PERM, publicKey: btoa('abc') });
    expect(h.win.midenWallet.address).toBe('0xabc');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(after).toHaveBeenCalledTimes(2);
  });

  it('a repeated null poll emits once, to every listener', async () => {
    const h = await connected();
    const listener = jest.fn(() => {
      throw new Error('listener failed');
    });
    const after = jest.fn();
    h.win.midenWallet.on('accountChange', listener);
    h.win.midenWallet.on('accountChange', after);
    await answerPoll(h, null);
    await answerPoll(h, null);
    expect(listener.mock.calls).toEqual([[null]]);
    expect(after.mock.calls).toEqual([[null]]);
  });

  it('stops on disconnect, and a poll answered after disconnect changes nothing', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    jest.advanceTimersByTime(10000);
    const inFlight = h.polls()[0]!;
    const disconnecting = h.win.midenWallet.disconnect();
    h.answer(h.last().reqId, { type: 'DISCONNECT_RESPONSE' });
    await disconnecting;
    h.answer(inFlight.reqId, { type: 'GET_CURRENT_PERMISSION_RESPONSE', permission: { ...PERM, address: '0xdef' } });
    await flush();
    expect(h.win.midenWallet.address).toBeUndefined();
    // disconnect() itself emits accountChange(null); the late poll adds nothing.
    expect(spy.mock.calls).toEqual([[null]]);
    jest.advanceTimersByTime(60000);
    expect(h.polls()).toHaveLength(1);
  });

  it('a second connect keeps one poll', async () => {
    const h = await connected();
    const again = h.win.midenWallet.connect('ALL', 'testnet', ['balance']);
    h.answer(h.last().reqId, CONNECT);
    await again;
    jest.advanceTimersByTime(10000);
    expect(h.polls()).toHaveLength(1);
  });

  it('a connect whose key cannot be decoded changes nothing, and the first watch still drives', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    const again = h.win.midenWallet.connect('ALL', 'devnet', ['balance']);
    h.answer(h.last().reqId, { ...CONNECT, accountId: '0xdef', publicKey: '%%%' });
    await expect(again).rejects.toThrow('Invalid publicKey in wallet response');
    expect(h.win.midenWallet).toMatchObject({ address: '0xabc', network: 'testnet', permission: { address: '0xabc' } });
    expect(Array.from(h.win.midenWallet.publicKey ?? [])).toEqual([97, 98, 99]);
    expect(spy).not.toHaveBeenCalled();
    const polls = h.polls().length;
    await answerPoll(h, { ...PERM, address: '0xdef', publicKey: btoa('def') });
    expect(h.polls()).toHaveLength(polls + 1);
    expect(h.win.midenWallet.address).toBe('0xdef');
  });

  it('a listener that disconnects from the connect emission leaves no poll', async () => {
    const h = load();
    const w = h.win.midenWallet;
    let disconnecting: Promise<unknown> | undefined;
    w.on('accountChange', p => {
      if (p && !disconnecting) disconnecting = w.disconnect();
    });
    const connecting = w.connect('ALL', 'testnet', ['balance']);
    h.answer(h.last().reqId, CONNECT);
    await connecting;
    const reqId = h.last().reqId;
    jest.advanceTimersByTime(10000);
    expect(h.polls()).toHaveLength(0);
    h.answer(reqId, { type: 'DISCONNECT_RESPONSE' });
    await disconnecting;
    jest.advanceTimersByTime(10000);
    expect(h.polls()).toHaveLength(0);
  });

  it('a poll that times out is followed by the next one', async () => {
    const h = await connected();
    jest.advanceTimersByTime(10000);
    expect(h.polls()).toHaveLength(1);
    jest.advanceTimersByTime(300000);
    await flush();
    jest.advanceTimersByTime(10000);
    expect(h.polls()).toHaveLength(2);
  });
});

describe('a disconnect ends the connection (#1227)', () => {
  const disconnects = (h: ReturnType<typeof load>) => h.sent.filter(m => m.payload?.type === 'DISCONNECT_REQUEST');
  const refuse = (h: ReturnType<typeof load>, reqId: string) =>
    h.win.__midenWalletResponse(JSON.stringify({ type: 'MIDEN_PAGE_ERROR_RESPONSE', error: 'NOT_FOUND', reqId }));

  it.each([
    ['refuses', 'NOT_FOUND', (h: ReturnType<typeof load>) => refuse(h, h.last().reqId)],
    ['never answers', 'Request timeout', () => jest.advanceTimersByTime(300000)]
  ])(
    'a disconnect the wallet %s still clears the account, signals once and polls no more',
    async (_, error, settle) => {
      const h = await connected();
      const spy = jest.fn();
      h.win.midenWallet.on('accountChange', spy);
      const disconnecting = h.win.midenWallet.disconnect();
      settle(h);
      await expect(disconnecting).rejects.toMatchObject({ message: error });
      const w = h.win.midenWallet;
      expect([w.address, w.publicKey, w.permission]).toEqual([undefined, undefined, undefined]);
      expect(spy.mock.calls).toEqual([[null]]);
      jest.advanceTimersByTime(60000);
      expect(h.polls()).toHaveLength(0);
    }
  );

  it('a listener that disconnects on accountChange(null) is refused once and signals nothing more', async () => {
    const h = await connected();
    const w = h.win.midenWallet;
    const again: Promise<unknown>[] = [];
    const spy = jest.fn((p: unknown) => {
      if (p === null) again.push(w.disconnect());
    });
    w.on('accountChange', spy);
    const disconnecting = w.disconnect();
    h.answer(h.last().reqId, { type: 'DISCONNECT_RESPONSE' });
    await disconnecting;
    refuse(h, h.last().reqId);
    await expect(again[0]).rejects.toMatchObject({ message: 'NOT_FOUND' });
    await flush();
    expect(spy.mock.calls).toEqual([[null]]);
    expect(disconnects(h)).toHaveLength(2);
  });

  it('a listener that disconnects on a switch to an account that never connected here is refused once', async () => {
    const h = await connected();
    const w = h.win.midenWallet;
    const again: Promise<unknown>[] = [];
    const spy = jest.fn((p: unknown) => {
      if (p === null) again.push(w.disconnect());
    });
    w.on('accountChange', spy);
    await answerPoll(h, null);
    refuse(h, h.last().reqId);
    await expect(again[0]).rejects.toMatchObject({ message: 'NOT_FOUND' });
    await flush();
    expect(spy.mock.calls).toEqual([[null]]);
    expect(disconnects(h)).toHaveLength(1);
  });

  it('an accountChange listener that throws does not replace the error of a refused disconnect', async () => {
    const h = await connected();
    h.win.midenWallet.on('accountChange', () => {
      throw new Error('listener failed');
    });
    const disconnecting = h.win.midenWallet.disconnect();
    refuse(h, h.last().reqId);
    await expect(disconnecting).rejects.toMatchObject({ message: 'NOT_FOUND' });
    expect(h.win.midenWallet.address).toBeUndefined();
  });

  it('two overlapping disconnects signal once, and the refused one still rejects', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    const first = h.win.midenWallet.disconnect();
    const second = h.win.midenWallet.disconnect();
    const [firstReq, secondReq] = disconnects(h).map(m => m.reqId);
    h.answer(firstReq!, { type: 'DISCONNECT_RESPONSE' });
    await first;
    refuse(h, secondReq!);
    await expect(second).rejects.toMatchObject({ message: 'NOT_FOUND' });
    expect(spy.mock.calls).toEqual([[null]]);
  });

  // A fresh wallet whose connect() is still waiting for its answer when disconnect() runs.
  function connectingThenDisconnecting() {
    const h = load();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    const connecting = h.win.midenWallet.connect('ALL', 'testnet', ['balance']);
    const connectReq = h.last().reqId;
    const disconnecting = h.win.midenWallet.disconnect();
    const disconnectReq = h.last().reqId;
    return {
      connecting,
      disconnecting,
      answerConnect: () => h.answer(connectReq, CONNECT),
      answerDisconnect: () => h.answer(disconnectReq, { type: 'DISCONNECT_RESPONSE' }),
      expectNothingStarted: () => {
        jest.advanceTimersByTime(10000);
        expect(h.polls()).toHaveLength(0);
        const w = h.win.midenWallet;
        expect([w.address, w.publicKey, w.permission]).toEqual([undefined, undefined, undefined]);
        expect(spy).not.toHaveBeenCalled();
      }
    };
  }

  it('a connect answered after the disconnect it overlapped rejects and starts nothing', async () => {
    const race = connectingThenDisconnecting();
    race.answerDisconnect();
    await race.disconnecting;
    race.answerConnect();
    await expect(race.connecting).rejects.toThrow('The wallet was disconnected while connecting');
    race.expectNothingStarted();
  });

  it('a connect answered while the disconnect it overlapped is pending rejects and starts nothing', async () => {
    const race = connectingThenDisconnecting();
    race.answerConnect();
    await expect(race.connecting).rejects.toThrow('The wallet was disconnected while connecting');
    race.answerDisconnect();
    await race.disconnecting;
    race.expectNothingStarted();
  });

  it('a connect begun after a disconnect connects once the disconnect settles', async () => {
    const h = await connected();
    const disconnecting = h.win.midenWallet.disconnect();
    const disconnectReq = h.last().reqId;
    const connecting = h.win.midenWallet.connect('ALL', 'testnet', ['balance']);
    const connectReq = h.last().reqId;
    h.answer(disconnectReq, { type: 'DISCONNECT_RESPONSE' });
    await disconnecting;
    h.answer(connectReq, CONNECT);
    await expect(connecting).resolves.toBeUndefined();
    expect(h.win.midenWallet.address).toBe('0xabc');
    jest.advanceTimersByTime(10000);
    expect(h.polls()).toHaveLength(1);
  });

  // A disconnect the bridge drops never reaches the wallet's queue, so a later connect is answered first.
  it('a disconnect that times out after a later connect was answered ends that connection and its watch', async () => {
    const h = await connected();
    const spy = jest.fn();
    h.win.midenWallet.on('accountChange', spy);
    const disconnecting = h.win.midenWallet.disconnect();
    const connecting = h.win.midenWallet.connect('ALL', 'testnet', ['balance']);
    h.answer(h.last().reqId, CONNECT);
    await expect(connecting).resolves.toBeUndefined();
    jest.advanceTimersByTime(300000);
    await expect(disconnecting).rejects.toThrow('Request timeout');
    expect(h.win.midenWallet.address).toBeUndefined();
    expect(h.polls()).toHaveLength(1);
    h.answer(h.polls()[0]!.reqId, {
      type: 'GET_CURRENT_PERMISSION_RESPONSE',
      permission: { ...PERM, address: '0xdef' }
    });
    await flush();
    expect(h.win.midenWallet.address).toBeUndefined();
    expect(spy.mock.calls).toEqual([[expect.objectContaining({ address: '0xabc' })], [null]]);
    jest.advanceTimersByTime(60000);
    expect(h.polls()).toHaveLength(1);
  });
});

describe('an emission visits the listeners registered when it began (#1241)', () => {
  it('runs a listener that re-registers itself once per emission', () => {
    const wallet = load().win.midenWallet;
    let calls = 0;
    const listener = () => {
      calls += 1;
      // Bounded, so an emitter that visits the re-added listener fails here instead of never returning.
      if (calls > 5) return;
      wallet.off('accountChange', listener);
      wallet.on('accountChange', listener);
    };
    wallet.on('accountChange', listener);

    wallet.emit('accountChange', null);
    expect(calls).toBe(1);
    wallet.emit('accountChange', null);
    expect(calls).toBe(2);
  });

  it('runs a listener added during an emission from the next one', () => {
    const wallet = load().win.midenWallet;
    const late = jest.fn();
    wallet.on('accountChange', () => {
      wallet.on('accountChange', late);
    });

    wallet.emit('accountChange', 'first');
    expect(late).not.toHaveBeenCalled();
    wallet.emit('accountChange', 'second');
    expect(late.mock.calls).toEqual([['second']]);
  });

  it('still runs a listener an earlier one removed during the same emission, as on mobile', () => {
    const wallet = load().win.midenWallet;
    const second = jest.fn();
    wallet.on('accountChange', () => wallet.off('accountChange', second));
    wallet.on('accountChange', second);

    wallet.emit('accountChange', 'x');
    expect(second.mock.calls).toEqual([['x']]);
    wallet.emit('accountChange', 'y');
    expect(second.mock.calls).toEqual([['x']]);
  });

  it('logs a throwing listener like the other providers and runs the next one', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const wallet = load().win.midenWallet;
      const boom = new Error('boom');
      const after = jest.fn();
      wallet.on('accountChange', () => {
        throw boom;
      });
      wallet.on('accountChange', after);

      wallet.emit('accountChange', 'x');
      expect(error).toHaveBeenCalledWith('[MidenWallet] Error in accountChange listener:', boom);
      expect(after.mock.calls).toEqual([['x']]);
    } finally {
      error.mockRestore();
    }
  });
});

describe('login key', () => {
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

  it('gives the desktop provider the login key methods', async () => {
    const h = await connected();
    const loginKey = Uint8Array.from({ length: 32 }, (_, i) => i);
    const keyRequest = h.win.midenWallet.requestLoginKey();
    expect(h.last().payload).toEqual({ type: 'LOGIN_KEY_REQUEST', sourceAccountId: '0xabc' });
    h.answer(h.last().reqId, { type: 'LOGIN_KEY_RESPONSE', loginKey: b64(loginKey) });
    const key = (await keyRequest).loginKey;
    expect(key).toBeInstanceOf(Uint8Array);
    expect(key).toHaveLength(32);
    expect(Array.from(key)).toEqual(Array.from(loginKey));

    const data = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
    const signature = Uint8Array.from({ length: 66 }, (_, i) => i);
    const signRequest = h.win.midenWallet.signLoginBytes(data, 'word');
    expect(h.last().payload).toEqual({
      type: 'LOGIN_SIGN_REQUEST',
      sourceAccountId: '0xabc',
      payload: b64(data),
      kind: 'word'
    });
    h.answer(h.last().reqId, { type: 'LOGIN_SIGN_RESPONSE', signature: b64(signature) });
    const sig = (await signRequest).signature;
    expect(sig).toBeInstanceOf(Uint8Array);
    expect(sig).toHaveLength(66);
    expect(Array.from(sig)).toEqual(Array.from(signature));
  });

  it('returns the signed commitment beside the signature', async () => {
    const h = await connected();
    const signature = Uint8Array.from({ length: 66 }, (_, i) => i);
    const commitment = Uint8Array.from({ length: 32 }, (_, i) => 100 + i);
    const request = h.win.midenWallet.signBytes(new Uint8Array(32), 'word');
    h.answer(h.last().reqId, { type: 'SIGN_RESPONSE', signature: b64(signature), signedCommitment: b64(commitment) });
    const res = await request;
    expect(res.signedCommitment).toBeInstanceOf(Uint8Array);
    expect(Array.from(res.signature)).toEqual(Array.from(signature));
    expect(Array.from(res.signedCommitment ?? [])).toEqual(Array.from(commitment));
  });

  it('omits signedCommitment when the wallet sends none', async () => {
    const h = await connected();
    const signature = Uint8Array.from({ length: 66 }, (_, i) => i);
    const request = h.win.midenWallet.signBytes(new Uint8Array(32), 'word');
    h.answer(h.last().reqId, { type: 'SIGN_RESPONSE', signature: b64(signature) });
    const res = await request;
    expect(Object.keys(res)).toEqual(['signature']);
  });

  it('rejects a refusal with the extension error class and message', async () => {
    const h = await connected();
    const refusal = "LOGIN_KEY_UNAVAILABLE: this account's root key is not on this device";
    const refuse = () =>
      h.win.__midenWalletResponse(
        JSON.stringify({ type: 'MIDEN_PAGE_ERROR_RESPONSE', error: refusal, reqId: h.last().reqId })
      );

    const keyRequest = h.win.midenWallet.requestLoginKey();
    refuse();
    await expect(keyRequest).rejects.toMatchObject({ name: new MidenWalletError().name, message: refusal });

    const signRequest = h.win.midenWallet.signLoginBytes(new Uint8Array(32), 'word');
    refuse();
    await expect(signRequest).rejects.toMatchObject({ name: new MidenWalletError().name, message: refusal });
  });
});

// The extension and the mobile provider have both of these; the desktop provider had neither, so a dApp calling
// them got `TypeError: ... is not a function`.
describe('Guardian info and createAccount, as on the other providers', () => {
  const guardianInfo = {
    isGuardianAccount: true,
    guardianEndpoint: 'https://guardian.example',
    guardianProvider: 'open-zeppelin',
    guardianSyncStatus: 'in-sync'
  };

  it('asks for the connected account’s Guardian info and returns it', async () => {
    const h = await connected();
    const request = h.win.midenWallet.requestGuardianInfo();
    expect(h.last().payload).toEqual({ type: 'GUARDIAN_INFO_REQUEST', sourcePublicKey: '0xabc' });
    h.answer(h.last().reqId, { type: 'GUARDIAN_INFO_RESPONSE', guardianInfo });
    await expect(request).resolves.toEqual({ guardianInfo });
  });

  it('rejects a refused Guardian info request with the extension error class and message', async () => {
    const h = await connected();
    const request = h.win.midenWallet.requestGuardianInfo();
    h.win.__midenWalletResponse(
      JSON.stringify({ type: 'MIDEN_PAGE_ERROR_RESPONSE', error: 'NOT_GRANTED', reqId: h.last().reqId })
    );
    await expect(request).rejects.toMatchObject({
      name: new NotGrantedMidenWalletError().name,
      message: 'NOT_GRANTED'
    });
  });

  it('refuses createAccount with the other providers’ message, without a bridge request', async () => {
    const h = load();
    const sentBefore = h.sent.length;
    await expect(h.win.midenWallet.createAccount()).rejects.toMatchObject({
      name: 'Error',
      message:
        'createAccount is not supported by the Miden wallet. No provider implements it and there is no wire message for it.'
    });
    expect(h.sent).toHaveLength(sentBefore);
  });
});

describe('guardian cosign methods', () => {
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

  it('encodes requestPayload Uint8Array and decodes Guardian auth cosignature bytes', async () => {
    const h = await connected();
    const signature = Uint8Array.from({ length: 65 }, (_, i) => i);
    const pubkey = Uint8Array.from({ length: 33 }, (_, i) => 200 - i);
    const commitment = Uint8Array.from({ length: 32 }, (_, i) => 50 + i);
    const payloadBytes = new Uint8Array([1, 2, 3, 4]);

    const reqPromise = h.win.midenWallet.requestGuardianAuth({
      version: 1,
      kind: 'accountRequest',
      signerCommitment: '0x' + '11'.repeat(32),
      accountId: '0x' + '22'.repeat(15),
      timestamp: 1_700_000_000_000,
      requestPayload: payloadBytes
    });

    expect(h.last().payload).toMatchObject({
      type: 'GUARDIAN_AUTH_REQUEST',
      version: 1,
      sourceAccountId: '0xabc',
      operation: {
        kind: 'accountRequest',
        requestPayload: b64(payloadBytes)
      }
    });

    h.answer(h.last().reqId, {
      type: 'GUARDIAN_AUTH_RESPONSE',
      signature: b64(signature),
      scheme: 'ecdsa',
      publicKey: b64(pubkey),
      signedCommitment: b64(commitment)
    });

    const res = await reqPromise;
    expect(res.scheme).toBe('ecdsa');
    expect(Array.from(res.signature)).toEqual(Array.from(signature));
    expect(Array.from(res.publicKey ?? [])).toEqual(Array.from(pubkey));
    expect(Array.from(res.signedCommitment)).toEqual(Array.from(commitment));
  });

  it('encodes txSummary Uint8Array and decodes multisig proposal cosignature bytes', async () => {
    const h = await connected();
    const signature = Uint8Array.from({ length: 65 }, (_, i) => i + 1);
    const commitment = Uint8Array.from({ length: 32 }, (_, i) => i + 10);
    const summaryBytes = new Uint8Array([9, 8, 7]);

    const reqPromise = h.win.midenWallet.requestMultisigProposalApproval({
      version: 1,
      txSummary: summaryBytes,
      commitment: '0x' + '33'.repeat(32),
      multisigAccountId: '0x' + '44'.repeat(15),
      signerCommitment: '0x' + '11'.repeat(32)
    });

    expect(h.last().payload).toMatchObject({
      type: 'MULTISIG_PROPOSAL_APPROVAL_REQUEST',
      version: 1,
      sourceAccountId: '0xabc',
      txSummary: b64(summaryBytes),
      commitment: '0x' + '33'.repeat(32),
      multisigAccountId: '0x' + '44'.repeat(15),
      signerCommitment: '0x' + '11'.repeat(32)
    });

    h.answer(h.last().reqId, {
      type: 'MULTISIG_PROPOSAL_APPROVAL_RESPONSE',
      signature: b64(signature),
      scheme: 'falcon',
      signedCommitment: b64(commitment)
    });

    const res = await reqPromise;
    expect(res.scheme).toBe('falcon');
    expect(res.publicKey).toBeUndefined();
    expect(Array.from(res.signature)).toEqual(Array.from(signature));
    expect(Array.from(res.signedCommitment)).toEqual(Array.from(commitment));
  });

  it('rejects invalid binary field types, encodes non-zero byteOffset views/strings identically, and decodes optional publicKey symmetrically', async () => {
    const h = await connected();
    await expect(
      h.win.midenWallet.requestGuardianAuth({
        version: 1,
        kind: 'accountRequest',
        signerCommitment: '0x' + '11'.repeat(32),
        accountId: '0x' + '22'.repeat(15),
        timestamp: 1,
        requestPayload: 123
      })
    ).rejects.toThrow('requestPayload must be a Uint8Array or Base64 string');

    await expect(
      h.win.midenWallet.requestMultisigProposalApproval({
        version: 1,
        txSummary: 123
      })
    ).rejects.toThrow('txSummary must be a Uint8Array or Base64 string');

    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    const cases: [string, unknown, number[] | undefined, number[] | undefined][] = [
      ['subarray', backing.subarray(1, 4), undefined, [9, 10]],
      ['dataview', new DataView(backing.buffer, 1, 3), [3, 4], undefined],
      ['string', 'AQID', undefined, undefined]
    ];

    for (const [label, value, expectedAuthPubkey, expectedPropPubkey] of cases) {
      const authP = h.win.midenWallet.requestGuardianAuth({
        version: 1,
        kind: 'accountRequest',
        signerCommitment: '0x' + '11'.repeat(32),
        accountId: '0x' + '22'.repeat(15),
        timestamp: 1,
        requestPayload: value
      });
      expect(h.last().payload).toMatchObject({ operation: { requestPayload: 'AQID' } });
      h.answer(h.last().reqId, {
        type: 'GUARDIAN_AUTH_RESPONSE',
        signature: b64(new Uint8Array([1, 2])),
        scheme: label === 'dataview' ? 'ecdsa' : 'falcon',
        ...(expectedAuthPubkey ? { publicKey: b64(new Uint8Array(expectedAuthPubkey)) } : {}),
        signedCommitment: b64(new Uint8Array([5, 6]))
      });
      const authRes = await authP;
      expect('publicKey' in authRes).toBe(expectedAuthPubkey !== undefined);
      expect(authRes.publicKey !== undefined ? Array.from(authRes.publicKey) : undefined).toEqual(expectedAuthPubkey);

      const propP = h.win.midenWallet.requestMultisigProposalApproval({ txSummary: value });
      expect(h.last().payload).toMatchObject({ txSummary: 'AQID' });
      h.answer(h.last().reqId, {
        type: 'MULTISIG_PROPOSAL_APPROVAL_RESPONSE',
        signature: b64(new Uint8Array([7, 8])),
        scheme: label === 'subarray' ? 'ecdsa' : 'falcon',
        ...(expectedPropPubkey ? { publicKey: b64(new Uint8Array(expectedPropPubkey)) } : {}),
        signedCommitment: b64(new Uint8Array([11, 12]))
      });
      const propRes = await propP;
      expect('publicKey' in propRes).toBe(expectedPropPubkey !== undefined);
      expect(propRes.publicKey !== undefined ? Array.from(propRes.publicKey) : undefined).toEqual(expectedPropPubkey);
    }
  });

  it('shares encodeCosignBinary and decodeCosignResponse across cosign methods', () => {
    expect((SOURCE.match(/\bfunction encodeCosignBinary\(/g) ?? []).length).toBe(1);
    expect((SOURCE.match(/\bencodeCosignBinary\(/g) ?? []).length).toBe(3);
    expect((SOURCE.match(/\bfunction decodeCosignResponse\(/g) ?? []).length).toBe(1);
    expect((SOURCE.match(/\bdecodeCosignResponse\(/g) ?? []).length).toBe(3);
  });
});
