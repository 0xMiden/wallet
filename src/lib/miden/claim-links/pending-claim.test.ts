/* eslint-disable import/first */
const mockAddListener = jest.fn();
const mockGetLaunchUrl = jest.fn();
jest.mock('@capacitor/app', () => ({
  App: {
    addListener: (...args: unknown[]) => mockAddListener(...args),
    getLaunchUrl: () => mockGetLaunchUrl()
  }
}));

import { encodeClaimLinkUrl } from './payload';
import {
  __resetPendingClaimLinksForTest,
  acceptClaimLink,
  CLAIM_LINK_HOST,
  clearPendingClaimLink,
  clearPendingCreateRedPacketRoute,
  discardPendingClaimLinksForWalletReplacement,
  getPendingClaimLink,
  getPendingCreateRedPacketRoute,
  isRedPacketsCreateDeepLink,
  parseIncomingClaimUrl,
  PENDING_CLAIM_LINK_KEY,
  PENDING_CLAIM_TAKEN_KEY,
  startClaimLinkCapture,
  subscribePendingClaimLink,
  takePendingClaimLink
} from './pending-claim';

const SENDER = '0x112233445566778899001122334455';
const FAUCET = '0x998877665544332211009988776655';

const LINK = encodeClaimLinkUrl({
  mode: 'group',
  network: 'testnet',
  slotCount: 3,
  slotIndex: 0,
  createdAtBlock: 100,
  reclaimHeight: 500,
  senderAccountIdHex: SENDER,
  faucetIdHex: FAUCET,
  amounts: [100n, 100n, 100n],
  keyBytes: new Uint8Array(16).fill(0xaa),
  previewSymbol: 'USDCx',
  previewDecimals: 6,
  memo: 'Coffee'
});

const LINK_2 = encodeClaimLinkUrl({
  mode: 'individual',
  network: 'testnet',
  slotCount: 1,
  slotIndex: 0,
  createdAtBlock: 101,
  reclaimHeight: 501,
  senderAccountIdHex: SENDER,
  faucetIdHex: FAUCET,
  amounts: [500n],
  keyBytes: new Uint8Array(16).fill(0xbb)
});

const SCHEME_LINK = LINK.replace(`https://${CLAIM_LINK_HOST}/claim`, 'com.miden.wallet://claim');

const flushPromises = () => new Promise(resolve => setTimeout(resolve, 0));

describe('pending-claim link store & capture', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    sessionStorage.clear();
    __resetPendingClaimLinksForTest();
    mockAddListener.mockReset().mockResolvedValue({ remove: jest.fn(async () => undefined) });
    mockGetLaunchUrl.mockReset().mockResolvedValue(undefined);
  });

  it('parses https://bread.miden.xyz/claim and com.miden.wallet://claim and canonicalizes fragments', () => {
    const universal = parseIncomingClaimUrl(LINK);
    expect(universal?.url).toBe(LINK);
    expect(universal?.payload.memo).toBe('Coffee');

    const scheme = parseIncomingClaimUrl(SCHEME_LINK.replace('com.miden.wallet://claim', 'COM.MIDEN.WALLET://claim/'));
    expect(scheme?.url).toBe(LINK);

    const noisyFragment = parseIncomingClaimUrl(`${LINK.replace('#', '#foo=1&')}&bar=2`);
    expect(noisyFragment?.url).toBe(LINK);

    // Strictly reject query parameters on incoming URLs so secrets/spoofs never ride in ?query=
    expect(parseIncomingClaimUrl(`${LINK.replace('#', '?ref=x#foo=1&')}&bar=2`)).toBeNull();
    expect(parseIncomingClaimUrl(SCHEME_LINK.replace('#', '?ref=x#'))).toBeNull();
  });

  it.each([
    ['empty string', ''],
    ['invalid url', 'not-a-url'],
    ['foreign host', LINK.replace(CLAIM_LINK_HOST, 'evil.example')],
    ['userinfo spoofed host', LINK.replace(`https://${CLAIM_LINK_HOST}`, `https://attacker@${CLAIM_LINK_HOST}`)],
    ['non-default port on https', LINK.replace(`https://${CLAIM_LINK_HOST}`, `https://${CLAIM_LINK_HOST}:8443`)],
    ['scheme userinfo spoof', SCHEME_LINK.replace('com.miden.wallet://claim', 'com.miden.wallet://attacker@claim')],
    ['wrong https path', LINK.replace('/claim', '/open')],
    ['plain http', LINK.replace('https://', 'http://')],
    ['wrong scheme host', LINK.replace(`https://${CLAIM_LINK_HOST}/claim`, 'com.miden.wallet://open')],
    ['scheme sub-path', SCHEME_LINK.replace('//claim', '//claim/extra')],
    ['unsupported scheme', LINK.replace('https://', `${'java'}${'script'}://`)],
    ['payload in query instead of fragment', LINK.replace('#', '?')],
    ['missing version in fragment', LINK.replace('#v=1&', '#')],
    ['missing p in fragment', `https://${CLAIM_LINK_HOST}/claim#v=1`],
    ['corrupt payload bytes', `https://${CLAIM_LINK_HOST}/claim#v=1&p=AQID`]
  ])('rejects %s', (_label, candidate) => {
    expect(parseIncomingClaimUrl(candidate)).toBeNull();
  });

  it('captures com.miden.wallet://red-packets/new create deep links from iMessage extension', () => {
    expect(isRedPacketsCreateDeepLink('com.miden.wallet://red-packets/new?source=imessage')).toBe(true);
    expect(isRedPacketsCreateDeepLink('com.miden.wallet://claim#v=1&p=abc')).toBe(false);
    expect(getPendingCreateRedPacketRoute()).toBe(false);
    expect(acceptClaimLink('com.miden.wallet://red-packets/new?source=imessage')).toBe(true);
    expect(getPendingCreateRedPacketRoute()).toBe(true);
    clearPendingCreateRedPacketRoute();
    expect(getPendingCreateRedPacketRoute()).toBe(false);
  });

  it('stores, dedupes within 2s, clears, and hands over pending link once', () => {
    const listener = jest.fn();
    const unsub = subscribePendingClaimLink(listener);

    expect(acceptClaimLink('https://evil.example/claim#v=1&p=AQID')).toBe(false);
    expect(acceptClaimLink(LINK, 1_000)).toBe(true);
    const firstSnap = getPendingClaimLink();
    expect(firstSnap?.url).toBe(LINK);
    expect(getPendingClaimLink()).toBe(firstSnap);

    // Dedupe within 2s window
    expect(acceptClaimLink(LINK, 2_000)).toBe(false);
    expect(takePendingClaimLink()?.url).toBe(LINK);
    expect(getPendingClaimLink()).toBeNull();

    // After 2s window, same URL accepted again
    expect(acceptClaimLink(LINK, 3_500)).toBe(true);
    clearPendingClaimLink();
    expect(getPendingClaimLink()).toBeNull();
    unsub();
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it('captures Capacitor launch + live links, prioritizes live over delayed launch, and suppresses replay on reload', async () => {
    let settleLaunch: (res: { url: string }) => void = () => {};
    mockGetLaunchUrl.mockReturnValue(
      new Promise(resolve => {
        settleLaunch = resolve;
      })
    );

    const stop = startClaimLinkCapture();
    const stopDup = startClaimLinkCapture();
    const onUrlOpen = mockAddListener.mock.calls[0][1] as (e: { url: string }) => void;

    onUrlOpen({ url: LINK_2 });
    settleLaunch({ url: LINK });
    await flushPromises();

    expect(getPendingClaimLink()?.url).toBe(LINK_2);
    expect(takePendingClaimLink()?.url).toBe(LINK_2);

    // Simulating reload where getLaunchUrl still returns skipped LINK or taken LINK_2
    __resetPendingClaimLinksForTest();
    mockGetLaunchUrl.mockResolvedValue({ url: LINK });
    startClaimLinkCapture();
    await flushPromises();
    expect(getPendingClaimLink()).toBeNull();

    mockGetLaunchUrl.mockResolvedValue({ url: LINK_2 });
    acceptClaimLink(LINK_2, Date.now(), { fromLaunch: true });
    expect(getPendingClaimLink()).toBeNull();

    stopDup();
    stop();
  });

  it('discards a delayed launch URL when the wallet has changed before it arrives', async () => {
    let settleLaunch: (result: { url: string }) => void = () => {};
    mockGetLaunchUrl.mockReturnValueOnce(
      new Promise(resolve => {
        settleLaunch = resolve;
      })
    );
    const stop = startClaimLinkCapture();
    try {
      discardPendingClaimLinksForWalletReplacement();
      settleLaunch({ url: LINK });
      await flushPromises();
      expect(getPendingClaimLink()).toBeNull();
      expect(acceptClaimLink(LINK, 1_000, { fromLaunch: true })).toBe(false);
      expect(sessionStorage.getItem(PENDING_CLAIM_TAKEN_KEY)).not.toContain(LINK);
    } finally {
      stop();
    }
  });

  it('accepts and clears an in-memory link without browser storage', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage')!;
    Object.defineProperty(window, 'sessionStorage', { configurable: true, value: undefined });
    try {
      expect(acceptClaimLink(LINK, 1_000)).toBe(true);
      expect(takePendingClaimLink()?.url).toBe(LINK);
      expect(getPendingClaimLink()).toBeNull();
    } finally {
      Object.defineProperty(window, 'sessionStorage', descriptor);
    }
  });

  it('keeps replaced, taken, and dismissed bearer URLs out of stored dedupe history', () => {
    expect(acceptClaimLink(LINK, 1_000)).toBe(true);
    expect(acceptClaimLink(LINK_2, 2_000)).toBe(true);
    expect(takePendingClaimLink()?.url).toBe(LINK_2);
    expect(acceptClaimLink(LINK_2, 5_000)).toBe(true);
    clearPendingClaimLink();

    const history = JSON.parse(sessionStorage.getItem(PENDING_CLAIM_TAKEN_KEY) ?? '[]');
    expect(history).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(sessionStorage.getItem(PENDING_CLAIM_LINK_KEY)).toBeNull();
    expect(acceptClaimLink(LINK, 8_000, { fromLaunch: true })).toBe(false);
    expect(acceptClaimLink(LINK_2, 8_001, { fromLaunch: true })).toBe(false);
  });

  it('migrates legacy bearer URLs while suppressing the corresponding launch replay', () => {
    sessionStorage.setItem(PENDING_CLAIM_TAKEN_KEY, JSON.stringify([LINK]));

    expect(acceptClaimLink(SCHEME_LINK, 1_000, { fromLaunch: true })).toBe(false);
    expect(JSON.parse(sessionStorage.getItem(PENDING_CLAIM_TAKEN_KEY) ?? '[]')).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/)
    ]);
    expect(getPendingClaimLink()).toBeNull();
  });

  it('captures web hash fragment on load and hashchange, and survives corrupted/unavailable storage & plugin failure', async () => {
    window.history.replaceState(null, '', `/claim${new URL(LINK).hash}`);
    sessionStorage.setItem(PENDING_CLAIM_LINK_KEY, 'not-valid');
    sessionStorage.setItem(PENDING_CLAIM_TAKEN_KEY, '{bad-json');
    mockGetLaunchUrl.mockResolvedValue({ url: LINK_2 });

    const stop = startClaimLinkCapture();
    await flushPromises();
    expect(getPendingClaimLink()?.url).toBe(LINK);
    clearPendingClaimLink();
    stop();

    // Storage throws & plugin rejects
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const spyGet = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const spySet = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const spyRemove = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('denied');
    });
    try {
      __resetPendingClaimLinksForTest();
      mockAddListener.mockRejectedValue(new Error('nope'));
      mockGetLaunchUrl.mockRejectedValue(new Error('nope'));
      const stopErr = startClaimLinkCapture();
      window.history.replaceState(null, '', `/#${'v=1&p='}${new URL(LINK_2).hash.split('p=')[1]}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await flushPromises();
      expect(getPendingClaimLink()?.url).toBe(LINK_2);
      stopErr();
    } finally {
      warn.mockRestore();
      spyGet.mockRestore();
      spySet.mockRestore();
      spyRemove.mockRestore();
    }
  });

  it('caps taken history at 16 entries, handles non-claim pathname, empty create clear, and async unmount cleanup', async () => {
    // Clearing create route when already false is a safe no-op
    clearPendingCreateRedPacketRoute();
    expect(getPendingCreateRedPacketRoute()).toBe(false);

    // Replacing active current link records previous in taken list, up to 16 entries
    acceptClaimLink(LINK, 1_000);
    acceptClaimLink(LINK_2, 1_100);
    expect(parseIncomingClaimUrl('   ')).toBeNull();
    expect(parseIncomingClaimUrl('not a valid url')).toBeNull();
    expect(parseIncomingClaimUrl('https://user:pass@bread.miden.xyz/claim#v=1&p=AQID')).toBeNull();
    expect(parseIncomingClaimUrl('https://bread.miden.xyz:8443/claim#v=1&p=AQID')).toBeNull();
    expect(parseIncomingClaimUrl('https://bread.miden.xyz/claim#v=1&p=bad')).toBeNull();
    expect(parseIncomingClaimUrl('com.miden.wallet://claim/bad#v=1&p=AQID')).toBeNull();
    expect(parseIncomingClaimUrl('com.miden.wallet://claim')).toBeNull();
    takePendingClaimLink();

    for (let i = 0; i < 18; i++) {
      const link = encodeClaimLinkUrl({
        mode: 'individual',
        network: 'testnet',
        slotCount: 1,
        slotIndex: 0,
        createdAtBlock: 200 + i,
        reclaimHeight: 500 + i,
        senderAccountIdHex: SENDER,
        faucetIdHex: FAUCET,
        amounts: [BigInt(100 + i)],
        keyBytes: new Uint8Array(16).fill((i + 1) & 0xff)
      });
      acceptClaimLink(link, 2_000 + i * 3_000);
      takePendingClaimLink();
    }
    const storedTaken = JSON.parse(sessionStorage.getItem(PENDING_CLAIM_TAKEN_KEY) || '[]') as string[];
    expect(storedTaken).toHaveLength(16);

    // Non-claim web pathname hash is ignored; stopping capture before addListener resolves removes handle on settle
    let resolveListener: (h: { remove: jest.Mock }) => void = () => {};
    const lateRemove = jest.fn(async () => undefined);
    mockAddListener.mockReturnValueOnce(
      new Promise(r => {
        resolveListener = r;
      })
    );
    window.history.replaceState(null, '', '/send#v=1&p=abc');
    const stopEarly = startClaimLinkCapture();
    stopEarly();
    resolveListener({ remove: lateRemove });
    await flushPromises();
    expect(lateRemove).toHaveBeenCalledTimes(1);
    expect(getPendingClaimLink()).toBeNull();
  });

  it('captures claim fragments on browser extension entry pathnames and handles helper edge cases', async () => {
    for (const entryPath of ['/fullpage.html', '/popup.html', '/sidepanel.html']) {
      __resetPendingClaimLinksForTest();
      sessionStorage.clear();
      mockGetLaunchUrl.mockResolvedValue(undefined);
      window.history.replaceState(null, '', `${entryPath}${new URL(LINK).hash}`);
      const stop = startClaimLinkCapture();
      await flushPromises();
      expect(getPendingClaimLink()?.url).toBe(LINK);
      stop();
    }

    __resetPendingClaimLinksForTest();
    sessionStorage.clear();
    expect(takePendingClaimLink()).toBeNull();
    clearPendingClaimLink();
    window.history.replaceState(null, '', '/fullpage.html');
    const stopEmptyHash = startClaimLinkCapture();
    await flushPromises();
    expect(getPendingClaimLink()).toBeNull();
    stopEmptyHash();

    window.history.replaceState(null, '', '/fullpage.html#not-a-claim');
    const stopNonClaimHash = startClaimLinkCapture();
    await flushPromises();
    expect(getPendingClaimLink()).toBeNull();
    stopNonClaimHash();

    // Rejects spoofed userinfo/host on custom scheme
    expect(parseIncomingClaimUrl('com.miden.wallet://user@claim#v=1&p=AQID')).toBeNull();
    expect(parseIncomingClaimUrl('com.miden.wallet://notclaim#v=1&p=AQID')).toBeNull();

    // Non-array or corrupt entries in taken history storage fall back safely
    sessionStorage.setItem(PENDING_CLAIM_TAKEN_KEY, JSON.stringify({ unexpected: true }));
    expect(acceptClaimLink(LINK, 10_000)).toBe(true);
    sessionStorage.setItem(PENDING_CLAIM_TAKEN_KEY, JSON.stringify(['non-claim-url', 42, LINK_2]));
    expect(acceptClaimLink(LINK_2, 11_000, { fromLaunch: true })).toBe(false);

    // isRedPacketsCreateDeepLink edge cases
    expect(isRedPacketsCreateDeepLink('')).toBe(false);
    expect(isRedPacketsCreateDeepLink('not a url')).toBe(false);
    expect(isRedPacketsCreateDeepLink('https://bread.miden.xyz/red-packets/new')).toBe(false);
    expect(isRedPacketsCreateDeepLink('https://bread.miden.xyz/claim#v=1&p=AQID')).toBe(false);
    expect(isRedPacketsCreateDeepLink('com.miden.wallet://other/route')).toBe(false);
    expect(isRedPacketsCreateDeepLink('com.miden.wallet://red-packets/new')).toBe(true);
    expect(isRedPacketsCreateDeepLink('com.miden.wallet://red-packets/new/')).toBe(true);
    clearPendingCreateRedPacketRoute();
    expect(getPendingCreateRedPacketRoute()).toBe(false);
  });

  it('captures #v=1&p= on popstate in capture phase even before a bubble-phase listener resets the hash', async () => {
    __resetPendingClaimLinksForTest();
    sessionStorage.clear();
    const stop = startClaimLinkCapture();

    const bubbleReset = () => {
      window.history.replaceState(null, '', '/fullpage.html#/');
    };
    window.addEventListener('popstate', bubbleReset);
    try {
      window.history.replaceState(null, '', `/fullpage.html${new URL(LINK).hash}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
      await flushPromises();
      expect(getPendingClaimLink()?.url).toBe(LINK);
    } finally {
      window.removeEventListener('popstate', bubbleReset);
      stop();
    }
  });
});
