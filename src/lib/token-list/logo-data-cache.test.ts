/** @jest-environment jsdom */

import {
  MAX_CACHED_SIDEBAR_LOGOS,
  MAX_LOGO_PNG_BYTES,
  MAX_TOTAL_LOGO_DATA_URL_CHARS
} from 'lib/extension/sidebar-home-logos';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { adoptEndpointState, buildNetworkChoiceOverride, getEndpointState } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { WalletStatus } from 'lib/shared/types';
import { storageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import {
  clearWarmSidebarLogos,
  evictCachedLogoDataUrl,
  hydratePersistedTokenLogos,
  onTokenLogoCached,
  peekWarmTokenLogo,
  resetTokenLogoDataCache,
  resolveCachedLogoDataUrl,
  snapshotSidebarLogos,
  warmTokenLogoDataUrl
} from './logo-data-cache';

const mockStorageMap: Record<string, unknown> = {};
const mockStorageProvider = {
  get: jest.fn(async (keys: string[]) =>
    Object.fromEntries(keys.filter(k => k in mockStorageMap).map(k => [k, mockStorageMap[k]]))
  ),
  set: jest.fn(async (items: Record<string, unknown>) => {
    Object.assign(mockStorageMap, items);
  }),
  remove: jest.fn(async (keys: string[]) => {
    for (const k of keys) delete mockStorageMap[k];
  })
};
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => mockStorageProvider
}));
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: jest.fn(() => true)
}));
jest.mock('lib/miden/swap/tokens', () => ({
  normalizedFaucetId: (id: string) => id.toLowerCase()
}));

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const logoUri = (id: string) => `https://raw.githubusercontent.com/0xMiden/token-list/main/logos/${id}/logo.png`;

function makePngBytes(length = 32): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set(PNG_HEADER.subarray(0, Math.min(length, PNG_HEADER.length)));
  for (let i = PNG_HEADER.length; i < length; i += 1) bytes[i] = i & 0xff;
  return bytes;
}

function pngResponse(
  bytes: Uint8Array,
  contentType = 'image/png',
  extraHeaders: Record<string, string> = {}
): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': contentType, ...extraHeaders }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  } as unknown as Response;
}

describe('logo-data-cache', () => {
  const prevWallet = useWalletStore.getState();
  const prevEndpointState = getEndpointState();
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  const mockIsExtension = isExtension as jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    for (const key of Object.keys(mockStorageMap)) delete mockStorageMap[key];
    mockStorageProvider.get.mockClear();
    mockStorageProvider.set.mockClear();
    mockStorageProvider.remove.mockClear();
    window.history.replaceState(null, '', '/sidepanel.html');
    mockIsExtension.mockReturnValue(true);
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
    useWalletStore.setState({
      status: WalletStatus.Ready,
      currentAccount: { publicKey: 'acct-1' } as never
    });
    resetTokenLogoDataCache();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState(null, '', '/');
    global.fetch = originalFetch;
    adoptEndpointState(prevEndpointState);
    useWalletStore.setState({
      status: prevWallet.status,
      currentAccount: prevWallet.currentAccount
    });
    resetTokenLogoDataCache();
  });

  it('fetches, validates, encodes (including >32KB chunked PNGs), caches, and notifies listeners once', async () => {
    const uri = logoUri('mtst1abc');
    const listener = jest.fn();
    const unsub = onTokenLogoCached(listener);
    const bytes = makePngBytes(40_000);
    fetchMock.mockResolvedValueOnce(pngResponse(bytes, 'image/png; charset=binary'));

    const result = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'MTST1ABC', uri);

    expect(fetchMock).toHaveBeenCalledWith(uri, {
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      signal: expect.any(AbortSignal)
    });
    expect(result).toBe(`data:image/png;base64,${Buffer.from(bytes).toString('base64')}`);
    expect(resolveCachedLogoDataUrl(uri)).toBe(result);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1abc', undefined, false)).toBe(result);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1abc', uri, true)).toBe(result);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1abc', undefined, true)).toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1abc', logoUri('mtst1other'), true)).toBeUndefined();
    expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET)).toEqual({
      mtst1abc: { uri, dataUrl: result }
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // Repeating for a cached URI does not refetch or notify again.
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'MTST1ABC', uri)).resolves.toBe(result);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();
  });

  it('deduplicates concurrent in-flight fetches for the same URI', async () => {
    const uri = logoUri('mtst1dup');
    let resolveFetch!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolveFetch = r)));
    const listener = jest.fn();
    onTokenLogoCached(listener);

    const p1 = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1dup', uri);
    const p2 = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1dup', uri);
    resolveFetch(pngResponse(makePngBytes(24)));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('rejects non-extension calls, unverified URIs, and invalid responses', async () => {
    mockIsExtension.mockReturnValue(false);
    await expect(
      warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1a', logoUri('mtst1a'))
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    mockIsExtension.mockReturnValue(true);
    await expect(
      warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1a', 'https://evil.example/logo.png')
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    const cases: Array<[string, Response]> = [
      ['bad-status', { ok: false, status: 404, headers: new Headers() } as unknown as Response],
      ['svg-type', pngResponse(makePngBytes(24), 'image/svg+xml')],
      ['prefix-spoof-type', pngResponse(makePngBytes(24), 'image/pngx')],
      [
        'oversized-header',
        pngResponse(makePngBytes(24), 'image/png', { 'content-length': String(MAX_LOGO_PNG_BYTES + 1) })
      ],
      ['oversized-body', pngResponse(makePngBytes(MAX_LOGO_PNG_BYTES + 1))],
      ['too-short', pngResponse(PNG_HEADER.subarray(0, 8))],
      ['bad-magic', pngResponse(new Uint8Array(24))]
    ];
    for (const [id, response] of cases) {
      fetchMock.mockResolvedValueOnce(response);
      const uri = logoUri(id);
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, id, uri)).resolves.toBeUndefined();
      expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();
    }
  });

  it('applies a 30s failure cooldown cleared by online event', async () => {
    const uri = logoUri('mtst1cool');
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1cool', uri)).resolves.toBeUndefined();

    // Cooldown suppresses immediate retry.
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1cool', uri)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Online event clears cooldown and retries failed target.
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    window.dispatchEvent(new Event('online'));
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1cool', uri)).resolves.toMatch(
      /^data:image\/png;base64,/
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After eviction, cooldown holds until 30s elapses.
    const cached = resolveCachedLogoDataUrl(uri)!;
    evictCachedLogoDataUrl(cached);
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1cool', uri)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(30_000);
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1cool', uri)).resolves.toMatch(
      /^data:image\/png;base64,/
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('discards an in-flight response if cache was cleared before resolution', async () => {
    const uri = logoUri('mtst1race');
    let resolveFetch!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolveFetch = r)));
    const listener = jest.fn();
    onTokenLogoCached(listener);

    const pending = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1race', uri);
    clearWarmSidebarLogos();
    resolveFetch(pngResponse(makePngBytes(24)));

    await expect(pending).resolves.toBeUndefined();
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  });

  it('enforces FIFO eviction for both max logo count and max total data URL chars', async () => {
    const smallBytes = makePngBytes(24);
    for (let i = 0; i < MAX_CACHED_SIDEBAR_LOGOS + 2; i += 1) {
      fetchMock.mockResolvedValueOnce(pngResponse(smallBytes));
      await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, `f${i}`, logoUri(`f${i}`));
    }
    expect(resolveCachedLogoDataUrl(logoUri('f0'))).toBeUndefined();
    expect(resolveCachedLogoDataUrl(logoUri('f1'))).toBeUndefined();
    expect(resolveCachedLogoDataUrl(logoUri('f2'))).toBeDefined();
    expect(Object.keys(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET) ?? {})).toHaveLength(MAX_CACHED_SIDEBAR_LOGOS);

    resetTokenLogoDataCache();
    // Each 60KB PNG base64-encodes to ~80,022 chars; 7 entries exceed 512,000 total chars.
    const bigBytes = makePngBytes(60 * 1024);
    for (let i = 0; i < 7; i += 1) {
      fetchMock.mockResolvedValueOnce(pngResponse(bigBytes));
      await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, `b${i}`, logoUri(`b${i}`));
    }
    expect(resolveCachedLogoDataUrl(logoUri('b0'))).toBeUndefined();
    expect(resolveCachedLogoDataUrl(logoUri('b6'))).toBeDefined();
    const totalChars = Object.values(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET) ?? {}).reduce(
      (sum, entry) => sum + entry.dataUrl.length,
      0
    );
    expect(totalChars).toBeLessThanOrEqual(MAX_TOTAL_LOGO_DATA_URL_CHARS);
  });

  it('hydrates window.sidebarWarmLogos only when network, WalletStatus.Ready, and account match', () => {
    const uri = logoUri('mtst1warm');
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const svgUri = logoUri('mtst1svg');
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: {
        mtst1warm: { uri, dataUrl },
        mtst1svg: { uri: svgUri, dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
        mtst1bad: { uri: 'https://evil.example/logo.png', dataUrl }
      }
    };

    // Wrong network does not hydrate.
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mtst1warm', undefined, false)).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeDefined();

    // Not Ready does not hydrate (re-seed after transition to test readWarmWindowLogos directly).
    useWalletStore.setState({ status: WalletStatus.Locked });
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mtst1warm: { uri, dataUrl } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeDefined();

    // Ready without currentAccount fails closed.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: null });
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mtst1warm: { uri, dataUrl } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeDefined();

    // Wrong account does not hydrate.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-2' } as never });
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mtst1warm: { uri, dataUrl } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeDefined();

    // Restore matching scope: valid entry hydrates, invalid or mismatched entries skipped.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: {
        mtst1warm: { uri, dataUrl },
        mtst1svg: { uri: svgUri, dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
        mtst1bad: { uri: 'https://evil.example/logo.png', dataUrl },
        mtst1spoof: { uri, dataUrl }
      }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBe(dataUrl);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1svg', undefined, false)).toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1bad', undefined, false)).toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1spoof', undefined, false)).toBeUndefined();

    // Evicting removes it from both RAM cache and window.sidebarWarmLogos.
    evictCachedLogoDataUrl(dataUrl);
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeUndefined();
  });

  it('clears warm logos on lock, account change, network change, and storage clear while keeping matching transitions', () => {
    const uri = logoUri('mtst1scope');
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const seed = (accountId: string, networkName: string = MIDEN_NETWORK_NAME.TESTNET) => {
      window.sidebarWarmLogos = {
        accountId,
        networkName,
        logos: { mtst1scope: { uri, dataUrl } }
      };
    };

    // Idle -> Ready for same account preserves warm logos.
    useWalletStore.setState({ status: WalletStatus.Idle, currentAccount: null });
    seed('acct-warm');
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-warm' } as never });
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1scope', undefined, false)).toBe(dataUrl);

    // Same-network endpoint update keeps warm logos.
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.TESTNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(window.sidebarWarmLogos).toBeDefined();

    // Network switch clears warm logos when cache is populated.
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(window.sidebarWarmLogos).toBeUndefined();
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();

    // Cold-start override load switching from DEFAULT_NETWORK preserves matching warm logos when RAM/in-flight state is empty.
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
    resetTokenLogoDataCache();
    seed('acct-warm', MIDEN_NETWORK_NAME.MAINNET);
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(window.sidebarWarmLogos).toBeDefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mtst1scope', undefined, false)).toBe(dataUrl);

    // Cold-start override load still clears warm logos whose networkName mismatches the loaded override.
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
    resetTokenLogoDataCache();
    seed('acct-warm', MIDEN_NETWORK_NAME.TESTNET);
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(window.sidebarWarmLogos).toBeUndefined();

    // Idle(null) -> Ready('acct-other') clears warm logos belonging to 'acct-warm'.
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
    resetTokenLogoDataCache();
    useWalletStore.setState({ status: WalletStatus.Idle, currentAccount: null });
    seed('acct-warm');
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-other' } as never });
    expect(window.sidebarWarmLogos).toBeUndefined();

    // Account switch clears warm logos.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-warm' } as never });
    seed('acct-warm');
    useWalletStore.setState({ currentAccount: { publicKey: 'acct-other' } as never });
    expect(window.sidebarWarmLogos).toBeUndefined();

    // Lock clears warm logos.
    seed('acct-other');
    useWalletStore.setState({ status: WalletStatus.Locked });
    expect(window.sidebarWarmLogos).toBeUndefined();

    // Leaving Ready clears warm logos.
    useWalletStore.setState({ status: WalletStatus.Ready });
    seed('acct-other');
    useWalletStore.setState({ status: WalletStatus.Idle });
    expect(window.sidebarWarmLogos).toBeUndefined();

    // Storage clear clears warm logos.
    useWalletStore.setState({ status: WalletStatus.Ready });
    seed('acct-other');
    storageCleared();
    expect(window.sidebarWarmLogos).toBeUndefined();
  });

  it('starts a fresh fetch after clearWarmSidebarLogos, detects empty-cache network switches, and notifies joiners', async () => {
    const uri = logoUri('mtst1inflight');
    const listener = jest.fn();
    onTokenLogoCached(listener);

    let resolveFirst!: (res: Response) => void;
    let firstSignal: AbortSignal | undefined;
    let resolveSecond!: (res: Response) => void;
    fetchMock
      .mockImplementationOnce((_u: string, init?: RequestInit) => {
        firstSignal = init?.signal as AbortSignal | undefined;
        return new Promise<Response>(r => (resolveFirst = r));
      })
      .mockImplementationOnce(() => new Promise<Response>(r => (resolveSecond = r)));

    const first = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1inflight', uri);
    clearWarmSidebarLogos();
    expect(firstSignal?.aborted).toBe(true);

    const second = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1inflight', uri);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveFirst(pngResponse(makePngBytes(20)));
    await expect(first).resolves.toBeUndefined();
    expect(listener).not.toHaveBeenCalled();

    const secondBytes = makePngBytes(28);
    resolveSecond(pngResponse(secondBytes));
    const secondUrl = `data:image/png;base64,${Buffer.from(secondBytes).toString('base64')}`;
    await expect(second).resolves.toBe(secondUrl);
    expect(resolveCachedLogoDataUrl(uri)).toBe(secondUrl);
    expect(listener).toHaveBeenCalledTimes(1);

    // Network switch while cache is empty and a fetch is pending discards the old-network fetch.
    resetTokenLogoDataCache();
    onTokenLogoCached(listener);
    listener.mockClear();
    fetchMock.mockReset();
    let resolveNet!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolveNet = r)));
    const netPending = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1inflight', uri);
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    resolveNet(pngResponse(makePngBytes(24)));
    await expect(netPending).resolves.toBeUndefined();
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();

    // Same-epoch in-flight joiner and cached-hit for a second network notify once when mapping changes.
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
    resetTokenLogoDataCache();
    onTokenLogoCached(listener);
    listener.mockClear();
    fetchMock.mockReset();
    let resolveShared!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolveShared = r)));
    const p1 = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1inflight', uri);
    const p2 = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mtst1inflight', uri);
    resolveShared(pngResponse(makePngBytes(24)));
    await Promise.all([p1, p2]);
    expect(listener).toHaveBeenCalledTimes(2);
    // Repeating an identical cached mapping does not notify again.
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mtst1inflight', uri);
    expect(listener).toHaveBeenCalledTimes(2);

    // Stale in-flight joiner resolves to undefined if cache is cleared between leader store and joiner continuation.
    resetTokenLogoDataCache();
    fetchMock.mockReset();
    const unsubClear = onTokenLogoCached(() => {
      unsubClear();
      clearWarmSidebarLogos();
    });
    let resolveStaleJoin!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolveStaleJoin = r)));
    const leader = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1inflight', uri);
    const joiner = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mtst1inflight', uri);
    resolveStaleJoin(pngResponse(makePngBytes(24)));
    await leader;
    await expect(joiner).resolves.toBeUndefined();
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();
  });

  it('notifies listeners once on eviction (RAM and warm-window) and sets cooldown for warm-only entries', () => {
    const uri = logoUri('mtst1evict');
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const listener = jest.fn();
    onTokenLogoCached(listener);

    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mtst1evict: { uri, dataUrl } }
    };
    evictCachedLogoDataUrl(dataUrl);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(window.sidebarWarmLogos).toBeUndefined();

    // Duplicate eviction is a no-op and does not notify again.
    evictCachedLogoDataUrl(dataUrl);
    expect(listener).toHaveBeenCalledTimes(1);

    // Warm-only eviction also enters the 30s cooldown.
    void warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1evict', uri);
    expect(fetchMock).not.toHaveBeenCalled();

    // Evicting a spoofed warm-window entry deletes it silently without cooldown or listener notification.
    listener.mockClear();
    const victimUri = logoUri('mtst1victim');
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mtst1spoof: { uri: victimUri, dataUrl } }
    };
    evictCachedLogoDataUrl(dataUrl);
    expect(window.sidebarWarmLogos).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    void warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1victim', victimUri);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('clears hydrated RAM logos on acct-1->null transition even after window.sidebarWarmLogos is deleted', () => {
    const uri = logoUri('mtst1hyd');
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mtst1hyd: { uri, dataUrl } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1hyd', undefined, false)).toBe(dataUrl);
    delete window.sidebarWarmLogos;
    expect(resolveCachedLogoDataUrl(uri)).toBe(dataUrl);
    useWalletStore.setState({ currentAccount: null });
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();
  });

  it('enforces faucet-to-URI binding in peekWarmTokenLogo and prunes delisted/replaced mappings on snapshot', async () => {
    const keepUri = logoUri('mtst1keep');
    const goneUri = logoUri('mtst1gone');
    const oldUri = logoUri('mtst1replaced');
    const sharedUri = logoUri('mtst1shared');
    const bytes = makePngBytes(24);
    fetchMock
      .mockResolvedValueOnce(pngResponse(bytes))
      .mockResolvedValueOnce(pngResponse(bytes))
      .mockResolvedValueOnce(pngResponse(bytes))
      .mockResolvedValueOnce(pngResponse(bytes));

    const keepUrl = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1keep', keepUri);
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1gone', goneUri);
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1replaced', oldUri);
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mtst1shared', sharedUri);
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1shared', sharedUri);

    // Mismatched faucetId and listedLogo returns undefined even when listedLogo is cached.
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1other', keepUri, true)).toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, undefined, keepUri, true)).toBeUndefined();

    // Unsettled list (undefined) preserves all entries.
    expect(Object.keys(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET, undefined) ?? {}).sort()).toEqual([
      'mtst1gone',
      'mtst1keep',
      'mtst1replaced',
      'mtst1shared'
    ]);

    // Settled list prunes delisted/replaced entries and deletes orphaned URIs while keeping URIs still referenced on another network.
    const settled = new Map<string, string>([
      ['MTST1KEEP', keepUri],
      ['mtst1replaced', logoUri('mtst1new')]
    ]);
    expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET, settled)).toEqual({
      mtst1keep: { uri: keepUri, dataUrl: keepUrl }
    });
    expect(resolveCachedLogoDataUrl(keepUri)).toBe(keepUrl);
    expect(resolveCachedLogoDataUrl(goneUri)).toBeUndefined();
    expect(resolveCachedLogoDataUrl(oldUri)).toBeUndefined();
    expect(resolveCachedLogoDataUrl(sharedUri)).toBeDefined();
    expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET, null)).toBeUndefined();
    expect(resolveCachedLogoDataUrl(keepUri)).toBeUndefined();
  });

  it('skips non-sidepanel pages, rejects mismatched faucet/URI, cancels oversized streams, times out, and bounds warnings', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Non-sidepanel pathname is a no-op.
      window.history.replaceState(null, '', '/fullpage.html');
      await expect(
        warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1page', logoUri('mtst1page'))
      ).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();

      window.history.replaceState(null, '', '/sidepanel.html');
      // Mismatched faucetId vs URI segment is rejected.
      await expect(
        warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1spoof', logoUri('mtst1real'))
      ).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();

      // Early body.cancel() on bad status / content-type / oversized content-length.
      for (const [id, headers, ok] of [
        ['mtst1s1', { 'content-type': 'image/png' }, false],
        ['mtst1s2', { 'content-type': 'image/svg+xml' }, true],
        ['mtst1s3', { 'content-type': 'image/png', 'content-length': String(MAX_LOGO_PNG_BYTES + 1) }, true]
      ] as const) {
        const cancel = jest.fn().mockResolvedValue(undefined);
        fetchMock.mockResolvedValueOnce({
          ok,
          status: ok ? 200 : 500,
          headers: new Headers(headers),
          body: { cancel }
        } as unknown as Response);
        await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, id, logoUri(id))).resolves.toBeUndefined();
        expect(cancel).toHaveBeenCalledTimes(1);
      }

      // Oversized chunked stream cancels immediately without buffering past cap.
      const streamCancel = jest.fn().mockResolvedValue(undefined);
      const read = jest
        .fn()
        .mockResolvedValueOnce({ done: false, value: makePngBytes(40_000) })
        .mockResolvedValueOnce({ done: false, value: new Uint8Array(30_000) });
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        body: { getReader: () => ({ read, cancel: streamCancel }), cancel: streamCancel }
      } as unknown as Response);
      await expect(
        warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1stream', logoUri('mtst1stream'))
      ).resolves.toBeUndefined();
      expect(streamCancel).toHaveBeenCalled();

      // Hung fetch times out after 10s and releases inFlight.
      fetchMock.mockImplementationOnce(
        (_u: string, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('timeout', 'TimeoutError')));
          })
      );
      const hungPromise = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1hung', logoUri('mtst1hung'));
      jest.advanceTimersByTime(10_000);
      await expect(hungPromise).resolves.toBeUndefined();
      jest.advanceTimersByTime(30_000);
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      await expect(
        warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1hung', logoUri('mtst1hung'))
      ).resolves.toMatch(/^data:image\/png;base64,/);

      // Repeated failures cap console.warn output.
      warnSpy.mockClear();
      for (let i = 0; i < 30; i += 1) {
        fetchMock.mockRejectedValueOnce(new Error('boom'));
        await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, `w${i}`, logoUri(`w${i}`));
      }
      expect(warnSpy.mock.calls.length).toBeLessThanOrEqual(20);
      expect(warnSpy.mock.calls.length).toBeGreaterThan(0);

      // resetTokenLogoDataCache clears listeners.
      const listener = jest.fn();
      onTokenLogoCached(listener);
      resetTokenLogoDataCache();
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1afterreset', logoUri('mtst1afterreset'));
      expect(listener).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('prunes window.sidebarWarmLogos on settled list removal and skips out-of-scope evictions', async () => {
    const uri = logoUri('mtst1prune');
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
    const listener = jest.fn();
    onTokenLogoCached(listener);

    // Hydrated warm entry is pruned from window.sidebarWarmLogos when settled list drops it.
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { MTST1PRUNE: { uri, dataUrl } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1prune', undefined, false)).toBe(dataUrl);
    expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET, new Map())).toBeUndefined();
    expect(window.sidebarWarmLogos).toBeUndefined();
    // Subsequent eviction of the already-pruned data URL does not notify or enter cooldown.
    listener.mockClear();
    evictCachedLogoDataUrl(dataUrl);
    expect(listener).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1prune', uri);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Out-of-scope window.sidebarWarmLogos entries are untouched by evictCachedLogoDataUrl.
    const foreignUri = logoUri('mtst1foreign');
    const cases: Array<() => void> = [
      () => {
        window.sidebarWarmLogos = {
          accountId: 'acct-1',
          networkName: MIDEN_NETWORK_NAME.MAINNET,
          logos: { mtst1foreign: { uri: foreignUri, dataUrl } }
        };
      },
      () => {
        window.sidebarWarmLogos = {
          accountId: 'acct-other',
          networkName: MIDEN_NETWORK_NAME.TESTNET,
          logos: { mtst1foreign: { uri: foreignUri, dataUrl } }
        };
      },
      () => {
        useWalletStore.setState({ status: WalletStatus.Locked });
        window.sidebarWarmLogos = {
          accountId: 'acct-1',
          networkName: MIDEN_NETWORK_NAME.TESTNET,
          logos: { mtst1foreign: { uri: foreignUri, dataUrl } }
        };
      }
    ];
    for (const setup of cases) {
      resetTokenLogoDataCache();
      onTokenLogoCached(listener);
      listener.mockClear();
      fetchMock.mockReset();
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
      setup();
      evictCachedLogoDataUrl(dataUrl);
      expect(window.sidebarWarmLogos).toBeDefined();
      expect(listener).not.toHaveBeenCalled();
      delete window.sidebarWarmLogos;
      useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1foreign', foreignUri);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('isolates throwing subscribers without poisoning failedUntil and caps failure cooldowns', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Throwing subscriber does not mark a newly stored valid logo as failed or skip later listeners.
      onTokenLogoCached(() => {
        throw new Error('subscriber boom');
      });
      const afterThrow = jest.fn();
      onTokenLogoCached(afterThrow);
      const isoUri = logoUri('mtst1iso');
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      const stored = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1iso', isoUri);
      expect(stored).toMatch(/^data:image\/png;base64,/);
      expect(afterThrow).toHaveBeenCalledTimes(1);
      expect(resolveCachedLogoDataUrl(isoUri)).toBe(stored);
      // Not poisoned with failedUntil (prune without calling evictCachedLogoDataUrl or dispatching online).
      expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.TESTNET, new Map())).toBeUndefined();
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1iso', isoUri)).resolves.toMatch(
        /^data:image\/png;base64,/
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // failedUntil FIFO cap evicts oldest cooldown after MAX_CACHED_SIDEBAR_LOGOS distinct failures.
      resetTokenLogoDataCache();
      fetchMock.mockReset();
      for (let i = 0; i < MAX_CACHED_SIDEBAR_LOGOS + 1; i += 1) {
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, `tf${i}`, logoUri(`tf${i}`));
      }
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'tf0', logoUri('tf0'))).resolves.toMatch(
        /^data:image\/png;base64,/
      );

      // Concurrent fetch resolving after evictCachedLogoDataUrl must not resurrect the evicted logo.
      resetTokenLogoDataCache();
      fetchMock.mockReset();
      const listener = jest.fn();
      onTokenLogoCached(listener);
      const raceBytes = makePngBytes(24);
      const raceUrl = `data:image/png;base64,${Buffer.from(raceBytes).toString('base64')}`;
      const raceUri = logoUri('mtst1evictrace');
      window.sidebarWarmLogos = {
        accountId: 'acct-1',
        networkName: MIDEN_NETWORK_NAME.TESTNET,
        logos: { mtst1evictrace: { uri: raceUri, dataUrl: raceUrl } }
      };
      // Trigger FIFO eviction from RAM while window.sidebarWarmLogos still retains raceUrl.
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1evictrace', undefined, false)).toBe(raceUrl);
      const bigBytes = makePngBytes(60 * 1024);
      for (let i = 0; i < 7; i += 1) {
        fetchMock.mockResolvedValueOnce(pngResponse(bigBytes));
        await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, `ev${i}`, logoUri(`ev${i}`));
      }
      expect(resolveCachedLogoDataUrl(raceUri)).toBeUndefined();
      listener.mockClear();
      let resolveRace!: (res: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolveRace = r)));
      const inFlightLeader = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1evictrace', raceUri);
      const inFlightJoiner = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1evictrace', raceUri);
      evictCachedLogoDataUrl(raceUrl);
      expect(listener).toHaveBeenCalledTimes(1);
      // Even if online clears failedUntil before settlement, the evicted pre-eviction fetch must not resurrect it.
      window.dispatchEvent(new Event('online'));
      resolveRace(pngResponse(raceBytes));
      await expect(inFlightLeader).resolves.toBeUndefined();
      await expect(inFlightJoiner).resolves.toBeUndefined();
      expect(resolveCachedLogoDataUrl(raceUri)).toBeUndefined();
      expect(listener).toHaveBeenCalledTimes(1);

      // Synchronous throw from fetch resolves to undefined, records cooldown, and does not wedge inFlight.
      resetTokenLogoDataCache();
      fetchMock.mockReset();
      const syncUri = logoUri('mtst1syncthrow');
      fetchMock.mockImplementationOnce(() => {
        throw new Error('sync boom');
      });
      await expect(
        warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1syncthrow', syncUri)
      ).resolves.toBeUndefined();
      await expect(
        warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1syncthrow', syncUri)
      ).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new Event('online'));
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1syncthrow', syncUri)).resolves.toMatch(
        /^data:image\/png;base64,/
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // sidebar-warm-logos-cleared removes unpromoted warm-hydrated entries (notifying listeners),
      // while promoting a warm-hydrated entry via warmTokenLogoDataUrl keeps it alive without re-fetching.
      resetTokenLogoDataCache();
      fetchMock.mockReset();
      const clearedListener = jest.fn();
      onTokenLogoCached(clearedListener);
      const warmUri = logoUri('mtst1warmonly');
      const promoUri = logoUri('mtst1warmpromo');
      const liveUri = logoUri('mtst1livekeep');
      const pendUri = logoUri('mtst1pendkeep');
      window.sidebarWarmLogos = {
        accountId: 'acct-1',
        networkName: MIDEN_NETWORK_NAME.TESTNET,
        logos: {
          mtst1warmonly: { uri: warmUri, dataUrl: raceUrl },
          mtst1warmpromo: { uri: promoUri, dataUrl: raceUrl }
        }
      };
      // (a) Synchronous frame-1 warm peek returns dataUrl before any live fetch.
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warmonly', undefined, false)).toBe(raceUrl);
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warmpromo', undefined, false)).toBe(raceUrl);
      expect(fetchMock).not.toHaveBeenCalled();
      // (b) Live warmTokenLogoDataUrl promotes warm-hydrated URI; subsequent call does not re-fetch.
      fetchMock.mockResolvedValueOnce(pngResponse(raceBytes));
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warmpromo', promoUri)).resolves.toBe(raceUrl);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warmpromo', promoUri)).resolves.toBe(raceUrl);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
      const liveUrl = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1livekeep', liveUri);
      let resolvePend!: (res: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>(r => (resolvePend = r)));
      const pendPromise = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1pendkeep', pendUri);
      // (c) Clearing unpromoted warm-hydrated entry removes it and notifies listeners once.
      clearedListener.mockClear();
      window.dispatchEvent(new Event('sidebar-warm-logos-cleared'));
      expect(clearedListener).toHaveBeenCalledTimes(1);
      expect(resolveCachedLogoDataUrl(warmUri)).toBeUndefined();
      expect(resolveCachedLogoDataUrl(promoUri)).toBe(raceUrl);
      expect(resolveCachedLogoDataUrl(liveUri)).toBe(liveUrl);
      // Second clear is a no-op and does not notify again.
      window.dispatchEvent(new Event('sidebar-warm-logos-cleared'));
      expect(clearedListener).toHaveBeenCalledTimes(1);
      resolvePend(pngResponse(makePngBytes(24)));
      await expect(pendPromise).resolves.toMatch(/^data:image\/png;base64,/);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('matches suffixed faucet ids against bare verified logo URIs and persists validated logos per network', async () => {
    const bareId = 'mm1arnfum9xuwwlrvgvrefejwvlavn3vk24';
    const suffixedId = `${bareId}_qruqqypuyph`;
    const uri = logoUri(bareId);
    const bytes = makePngBytes(28);
    for (const key of Object.keys(mockStorageMap)) delete mockStorageMap[key];
    jest.useFakeTimers();
    try {
      const fetchMock = global.fetch as jest.Mock;
      fetchMock.mockResolvedValueOnce(pngResponse(bytes));
      const dataUrl = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, suffixedId, uri);
      expect(dataUrl).toMatch(/^data:image\/png;base64,/);
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, suffixedId, uri, true)).toBe(dataUrl);
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, bareId, undefined, false)).toBe(dataUrl);

      await jest.advanceTimersByTimeAsync(100);
      expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({ [bareId]: { uri, dataUrl } });

      // Simulate cold sidepanel realm: clear memory only, hydrate from persisted storage, and verify no network re-fetch.
      clearWarmSidebarLogos();
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, bareId, undefined, false)).toBeUndefined();
      await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
      expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, suffixedId, undefined, false)).toBe(dataUrl);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, suffixedId, uri)).resolves.toBe(dataUrl);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Corrupt/mismatched entries are rejected on hydrate.
      clearWarmSidebarLogos();
      mockStorageMap['sidebar_token_logos_v1:mainnet'] = {
        [bareId]: { uri: logoUri('other'), dataUrl },
        constructor: { uri, dataUrl },
        __PROTO__: { uri: logoUri('__proto__'), dataUrl },
        mtst1bad: { uri: logoUri('mtst1bad'), dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }
      };
      await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
      expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.MAINNET)).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('scopes chrome.storage.onChanged removal to the removed network without self-wiping warm logos', async () => {
    type StorageChangeListener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => void;
    let onChangedListener: StorageChangeListener | undefined;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      ...(typeof prevChrome === 'object' && prevChrome ? prevChrome : {}),
      storage: {
        onChanged: {
          addListener: jest.fn((fn: StorageChangeListener) => {
            onChangedListener = fn;
          })
        }
      }
    };
    try {
      await jest.isolateModulesAsync(async () => {
        const mod = await import('./logo-data-cache');
        const { useWalletStore: isolatedStore } = await import('lib/store');
        isolatedStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: 'acct-1' } as never
        });
        const mainUri = logoUri('mm1main');
        const warmOnlyUri = logoUri('mm1warmonly');
        const testUri = logoUri('mtst1keepnet');
        const warmBytes = makePngBytes(20);
        const warmDataUrl = `data:image/png;base64,${Buffer.from(warmBytes).toString('base64')}`;
        fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
        fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(28)));
        const mainData = await mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1main', mainUri);
        const testData = await mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mtst1keepnet', testUri);
        expect(mainData).toBeDefined();
        expect(testData).toBeDefined();
        await jest.advanceTimersByTimeAsync(100);
        expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toBeDefined();
        expect(mockStorageMap['sidebar_token_logos_v1:testnet']).toBeDefined();

        // Seed a surviving warm-only logo on mainnet and evict the last persisted mainnet logo.
        window.sidebarWarmLogos = {
          accountId: 'acct-1',
          networkName: MIDEN_NETWORK_NAME.MAINNET,
          logos: { mm1warmonly: { uri: warmOnlyUri, dataUrl: warmDataUrl } }
        };
        expect(mod.peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1warmonly', warmOnlyUri, true)).toBe(warmDataUrl);
        mod.evictCachedLogoDataUrl(mainData!);
        await jest.advanceTimersByTimeAsync(100);
        // Persisting empty object avoids firing chrome.storage.onChanged with newValue: undefined.
        expect(mockStorageProvider.remove).not.toHaveBeenCalled();
        expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({});
        expect(mod.peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1warmonly', warmOnlyUri, true)).toBe(warmDataUrl);
        expect(window.sidebarWarmLogos).toBeDefined();

        // Genuine external removal (e.g. reset.ts) clears mainnet warm & RAM entries while keeping testnet & cooldowns.
        const listener = jest.fn();
        mod.onTokenLogoCached(listener);
        expect(onChangedListener).toBeDefined();
        onChangedListener!({ 'sidebar_token_logos_v1:mainnet': { newValue: undefined } }, 'local');
        expect(window.sidebarWarmLogos).toBeUndefined();
        expect(listener).toHaveBeenCalledTimes(1);
        expect(mod.resolveCachedLogoDataUrl(testUri)).toBe(testData);
        fetchMock.mockClear();
        await expect(mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1main', mainUri)).resolves.toBeUndefined();
        expect(fetchMock).not.toHaveBeenCalled();

        // External removal clears mainnet RAM entry too without touching testnet.
        fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
        jest.advanceTimersByTime(30_000);
        const rewarmed = await mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1main', mainUri);
        expect(rewarmed).toBeDefined();
        listener.mockClear();
        onChangedListener!({ 'sidebar_token_logos_v1:mainnet': { newValue: undefined } }, 'local');
        expect(mod.resolveCachedLogoDataUrl(mainUri)).toBeUndefined();
        expect(mod.resolveCachedLogoDataUrl(testUri)).toBe(testData);
        expect(listener).toHaveBeenCalledTimes(1);
      });
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('defers persistence until hydration succeeds so partial RAM never overwrites or deletes stored logos', async () => {
    const uriA = logoUri('mm1tokena');
    const uriB = logoUri('mm1tokenb');
    const dataA = `data:image/png;base64,${Buffer.from(makePngBytes(20)).toString('base64')}`;
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = { mm1tokena: { uri: uriA, dataUrl: dataA } };

    let resolveGet!: (val: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>(resolve => (resolveGet = resolve))
    );
    const hydratePromise = hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);

    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    const dataB = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1tokenb', uriB);
    expect(dataB).toBeDefined();
    await jest.advanceTimersByTimeAsync(100);
    // Must not overwrite stored token A while hydration is still pending.
    expect(mockStorageProvider.set).not.toHaveBeenCalled();
    expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({ mm1tokena: { uri: uriA, dataUrl: dataA } });

    resolveGet({ 'sidebar_token_logos_v1:mainnet': { mm1tokena: { uri: uriA, dataUrl: dataA } } });
    await hydratePromise;
    await jest.advanceTimersByTimeAsync(100);
    expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({
      mm1tokena: { uri: uriA, dataUrl: dataA },
      mm1tokenb: { uri: uriB, dataUrl: dataB }
    });

    // Storage read failure leaves network unhydrated and never clobbers storage.
    clearWarmSidebarLogos();
    mockStorageProvider.set.mockClear();
    mockStorageProvider.remove.mockClear();
    mockStorageProvider.get.mockRejectedValueOnce(new Error('storage offline'));
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1tokenb', uriB);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockStorageProvider.set).not.toHaveBeenCalled();
    expect(mockStorageProvider.remove).not.toHaveBeenCalled();
  });

  it('persists warm-hydrated logos promoted by identical fetched PNG bytes', async () => {
    const uri = logoUri('mm1samebytes');
    const bytes = makePngBytes(26);
    const warmDataUrl = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.MAINNET,
      logos: { mm1samebytes: { uri, dataUrl: warmDataUrl } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1samebytes', uri, true)).toBe(warmDataUrl);
    fetchMock.mockResolvedValueOnce(pngResponse(bytes));
    const listener = jest.fn();
    onTokenLogoCached(listener);
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1samebytes', uri)).resolves.toBe(warmDataUrl);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({ mm1samebytes: { uri, dataUrl: warmDataUrl } });
    expect(listener).not.toHaveBeenCalled();
  });

  it('prevents late hydration from overwriting fresher mappings or resurrecting pruned keys', async () => {
    const staleUri = logoUri('mm1stale');
    const prunedUri = logoUri('mm1pruned');
    const bytesA = makePngBytes(22);
    const dataStale = `data:image/png;base64,${Buffer.from(bytesA).toString('base64')}`;
    let resolveGet!: (val: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>(resolve => (resolveGet = resolve))
    );
    const hydratePromise = hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);

    // Warm prunedUri and then prune it via snapshotSidebarLogos before hydration resolves.
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1pruned', prunedUri);
    snapshotSidebarLogos(MIDEN_NETWORK_NAME.MAINNET, new Map());
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1pruned', undefined, false)).toBeUndefined();

    // Warm a fresher URI for mm1stale (different casing) before hydration resolves.
    const fresherUri = logoUri('MM1STALE');
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(28)));
    const dataFresher = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1stale', fresherUri);
    expect(dataFresher).toBeDefined();

    resolveGet({
      'sidebar_token_logos_v1:mainnet': {
        mm1pruned: { uri: prunedUri, dataUrl: dataStale },
        mm1stale: { uri: staleUri, dataUrl: dataStale }
      }
    });
    await hydratePromise;

    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1pruned', undefined, false)).toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1stale', undefined, false)).toBe(dataFresher);
  });

  it('rejects non-plain objects and deduplicates duplicate canonical keys on hydrate', async () => {
    const bareId = 'mm1dupkey';
    const dataFirst = `data:image/png;base64,${Buffer.from(makePngBytes(20)).toString('base64')}`;
    const dataSecond = `data:image/png;base64,${Buffer.from(makePngBytes(24)).toString('base64')}`;
    const protoObj = Object.assign(Object.create({}), {
      [bareId]: { uri: logoUri(bareId), dataUrl: dataFirst }
    });
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = protoObj;
    await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.MAINNET)).toBeUndefined();

    clearWarmSidebarLogos();
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = {
      [bareId]: { uri: logoUri(bareId), dataUrl: dataFirst },
      [`${bareId}_suffix`]: { uri: logoUri(bareId), dataUrl: dataSecond }
    };
    await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    expect(snapshotSidebarLogos(MIDEN_NETWORK_NAME.MAINNET)).toEqual({
      [bareId]: { uri: logoUri(bareId), dataUrl: dataFirst }
    });
  });

  it('invalidates in-flight leader and cross-network joiner fetches when a network is cleared', async () => {
    type StorageChangeListener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => void;
    let onChangedListener: StorageChangeListener | undefined;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      ...(typeof prevChrome === 'object' && prevChrome ? prevChrome : {}),
      storage: {
        onChanged: {
          addListener: jest.fn((fn: StorageChangeListener) => {
            onChangedListener = fn;
          })
        }
      }
    };
    try {
      await jest.isolateModulesAsync(async () => {
        const mod = await import('./logo-data-cache');
        const { useWalletStore: isolatedStore } = await import('lib/store');
        isolatedStore.setState({
          status: WalletStatus.Ready,
          currentAccount: { publicKey: 'acct-1' } as never
        });
        const uri = logoUri('mm1shared');
        let resolveFetch!: (res: Response) => void;
        fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => (resolveFetch = resolve)));

        const leaderMainnet = mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1shared', uri);
        const joinerTestnet = mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mm1shared', uri);

        onChangedListener!({ 'sidebar_token_logos_v1:mainnet': { newValue: undefined } }, 'local');
        resolveFetch(pngResponse(makePngBytes(28)));

        await expect(leaderMainnet).resolves.toBeUndefined();
        const testnetData = await joinerTestnet;
        expect(testnetData).toMatch(/^data:image\/png;base64,/);
        await jest.advanceTimersByTimeAsync(100);

        expect(mod.peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1shared', undefined, false)).toBeUndefined();
        expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toBeUndefined();
        expect(mod.peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mm1shared', undefined, false)).toBe(testnetData);
      });
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('re-hydrates persisted logos after lock/unlock, account switch, and network switch', async () => {
    const uri = logoUri('mm1rehydrate');
    const dataUrl = `data:image/png;base64,${Buffer.from(makePngBytes(22)).toString('base64')}`;
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = { mm1rehydrate: { uri, dataUrl } };
    mockStorageMap['sidebar_token_logos_v1:testnet'] = { mm1rehydrate: { uri, dataUrl } };

    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    await jest.advanceTimersByTimeAsync(10);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1rehydrate', undefined, false)).toBe(dataUrl);

    useWalletStore.setState({ status: WalletStatus.Locked });
    await Promise.resolve();
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
    await jest.advanceTimersByTimeAsync(10);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1rehydrate', undefined, false)).toBe(dataUrl);

    useWalletStore.setState({ currentAccount: { publicKey: 'acct-2' } as never });
    await jest.advanceTimersByTimeAsync(10);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1rehydrate', undefined, false)).toBe(dataUrl);

    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.TESTNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    await jest.advanceTimersByTimeAsync(10);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mm1rehydrate', undefined, false)).toBe(dataUrl);
  });

  it('protects pre-hydration mutations on lazy hydrate and ignores transient warm-window read/clear events', async () => {
    const prunedUri = logoUri('mm1lazyprune');
    const warmUri = logoUri('mm1warmkeep');
    const freshUri = logoUri('mm1promote');
    const dataPruned = `data:image/png;base64,${Buffer.from(makePngBytes(20)).toString('base64')}`;
    const dataWarm = `data:image/png;base64,${Buffer.from(makePngBytes(22)).toString('base64')}`;
    const bytesFresh = makePngBytes(24);
    const dataFresh = `data:image/png;base64,${Buffer.from(bytesFresh).toString('base64')}`;

    // Case 1: Pre-hydration mutation + prune before lazy hydrate starts from schedulePersist.
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = {
      mm1lazyprune: { uri: prunedUri, dataUrl: dataPruned },
      mm1warmkeep: { uri: warmUri, dataUrl: dataWarm }
    };
    let resolveCase1!: (val: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>(resolve => (resolveCase1 = resolve))
    );
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(20)));
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1lazyprune', prunedUri);
    // Pruning runs while hydration is still pending on storage; mm1lazyprune must stay tombstoned.
    snapshotSidebarLogos(MIDEN_NETWORK_NAME.MAINNET, new Map());
    resolveCase1({ 'sidebar_token_logos_v1:mainnet': mockStorageMap['sidebar_token_logos_v1:mainnet'] });
    await jest.advanceTimersByTimeAsync(100);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1lazyprune', undefined, false)).toBeUndefined();
    expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({
      mm1warmkeep: { uri: warmUri, dataUrl: dataWarm }
    });

    // Case 2: Transient warm-window read + sidebar-warm-logos-cleared must not block hydration of persisted logos.
    clearWarmSidebarLogos();
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.MAINNET,
      logos: { mm1warmkeep: { uri: warmUri, dataUrl: dataWarm } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1warmkeep', warmUri, true)).toBe(dataWarm);
    let resolveGet!: (val: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>(resolve => (resolveGet = resolve))
    );
    const hydratePromise = hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    window.dispatchEvent(new Event('sidebar-warm-logos-cleared'));
    resolveGet({ 'sidebar_token_logos_v1:mainnet': { mm1warmkeep: { uri: warmUri, dataUrl: dataWarm } } });
    await hydratePromise;
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1warmkeep', warmUri, true)).toBe(dataWarm);
    // Confirm it was promoted out of warmHydratedUris so a subsequent clear does not wipe it.
    window.dispatchEvent(new Event('sidebar-warm-logos-cleared'));
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1warmkeep', warmUri, true)).toBe(dataWarm);

    // Case 3: Promoting a warm-window logo protects it against a stale in-flight hydration URI.
    clearWarmSidebarLogos();
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.MAINNET,
      logos: { mm1promote: { uri: freshUri, dataUrl: dataFresh } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1promote', freshUri, true)).toBe(dataFresh);
    mockStorageProvider.get.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>(resolve => (resolveGet = resolve))
    );
    const staleHydrate = hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    fetchMock.mockResolvedValueOnce(pngResponse(bytesFresh));
    await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1promote', freshUri);
    resolveGet({
      'sidebar_token_logos_v1:mainnet': { mm1promote: { uri: logoUri('MM1PROMOTE'), dataUrl: dataPruned } }
    });
    await staleHydrate;
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1promote', undefined, false)).toBe(dataFresh);
  });

  it('promotes warm-only URI on joiner path when leader network is invalidated', async () => {
    type StorageChangeListener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => void;
    let onChangedListener: StorageChangeListener | undefined;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      ...(typeof prevChrome === 'object' && prevChrome ? prevChrome : {}),
      storage: {
        onChanged: {
          addListener: jest.fn((fn: StorageChangeListener) => {
            onChangedListener = fn;
          })
        }
      }
    };
    try {
      await jest.isolateModulesAsync(async () => {
        const mod = await import('./logo-data-cache');
        const { useWalletStore: isolatedStore } = await import('lib/store');
        isolatedStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
        const uri = logoUri('mm1joinpromote');
        const bytes = makePngBytes(26);
        const dataUrl = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
        window.sidebarWarmLogos = {
          accountId: 'acct-1',
          networkName: MIDEN_NETWORK_NAME.TESTNET,
          logos: { mm1joinpromote: { uri, dataUrl } }
        };
        expect(mod.peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mm1joinpromote', uri, true)).toBe(dataUrl);

        let resolveFetch!: (res: Response) => void;
        fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => (resolveFetch = resolve)));
        const leaderMainnet = mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1joinpromote', uri);
        const joinerTestnet = mod.warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mm1joinpromote', uri);

        onChangedListener!({ 'sidebar_token_logos_v1:mainnet': { newValue: undefined } }, 'local');
        resolveFetch(pngResponse(bytes));

        await expect(leaderMainnet).resolves.toBeUndefined();
        await expect(joinerTestnet).resolves.toBe(dataUrl);
        await jest.advanceTimersByTimeAsync(100);
        expect(mockStorageMap['sidebar_token_logos_v1:testnet']).toEqual({ mm1joinpromote: { uri, dataUrl } });
      });
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('guards warm-window precedence, snapshot-prune in-flight aborts, network-switch inflight hydrates, divergent warm bytes, and joiner promotion', async () => {
    // F-027: readWarmWindowLogos must not overwrite an already-hydrated persisted mapping.
    const persistedUri = logoUri('mm1precedence');
    const staleWarmUri = logoUri('MM1PRECEDENCE');
    const dataPersisted = `data:image/png;base64,${Buffer.from(makePngBytes(22)).toString('base64')}`;
    const dataStaleWarm = `data:image/png;base64,${Buffer.from(makePngBytes(28)).toString('base64')}`;
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = { mm1precedence: { uri: persistedUri, dataUrl: dataPersisted } };
    await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.MAINNET,
      logos: { mm1precedence: { uri: staleWarmUri, dataUrl: dataStaleWarm } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1precedence', undefined, false)).toBe(dataPersisted);

    // F-025: hydratePersistedTokenLogos replaces divergent warm-only bytes with persisted bytes.
    clearWarmSidebarLogos();
    const sharedUri = logoUri('mm1divergent');
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = { mm1divergent: { uri: sharedUri, dataUrl: dataPersisted } };
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.MAINNET,
      logos: { mm1divergent: { uri: sharedUri, dataUrl: dataStaleWarm } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1divergent', sharedUri, true)).toBe(dataStaleWarm);
    await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1divergent', sharedUri, true)).toBe(dataPersisted);

    // F-023: switching networks while hydratePersistedTokenLogos is pending discards the old network's read.
    clearWarmSidebarLogos();
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    let resolveOldNet!: (val: Record<string, unknown>) => void;
    mockStorageProvider.get.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>(resolve => (resolveOldNet = resolve))
    );
    const oldHydrate = hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.TESTNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    resolveOldNet({ 'sidebar_token_logos_v1:mainnet': { mm1divergent: { uri: sharedUri, dataUrl: dataPersisted } } });
    await oldHydrate;
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1divergent', undefined, false)).toBeUndefined();

    // F-024: snapshotSidebarLogos aborts pruned in-flight fetches even when a warm entry was already held.
    clearWarmSidebarLogos();
    const prunedUri = logoUri('mm1inflightprune');
    let aborted = false;
    let resolvePruned!: (res: Response) => void;
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => (aborted = true));
      return new Promise<Response>(resolve => (resolvePruned = resolve));
    });
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.MAINNET,
      logos: { mm1inflightprune: { uri: prunedUri, dataUrl: dataPersisted } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1inflightprune', prunedUri, true)).toBe(dataPersisted);
    const prunedWarm = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1inflightprune', prunedUri);
    snapshotSidebarLogos(MIDEN_NETWORK_NAME.MAINNET, new Map());
    expect(aborted).toBe(true);
    resolvePruned(pngResponse(makePngBytes(24)));
    await expect(prunedWarm).resolves.toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1inflightprune', undefined, false)).toBeUndefined();

    // F-031: transient HTTP failure in warmTokenLogoDataUrl does not block hydratePersistedTokenLogos from restoring valid persisted PNGs.
    clearWarmSidebarLogos();
    const offlineUri = logoUri('mm1offlineok');
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = { mm1offlineok: { uri: offlineUri, dataUrl: dataPersisted } };
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      headers: new Headers(),
      body: null
    } as unknown as Response);
    await expect(warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1offlineok', offlineUri)).resolves.toBeUndefined();
    await hydratePersistedTokenLogos(MIDEN_NETWORK_NAME.MAINNET);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.MAINNET, 'mm1offlineok', offlineUri, true)).toBe(dataPersisted);

    // F-026: warm-window joiner persists on its own network even when leader (not cleared) already promoted global warmHydratedUris.
    clearWarmSidebarLogos();
    const joinUri = logoUri('mm1crosswarm');
    const joinBytes = makePngBytes(26);
    const joinData = `data:image/png;base64,${Buffer.from(joinBytes).toString('base64')}`;
    mockStorageMap['sidebar_token_logos_v1:mainnet'] = {};
    mockStorageMap['sidebar_token_logos_v1:testnet'] = {};
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: { mm1crosswarm: { uri: joinUri, dataUrl: joinData } }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mm1crosswarm', joinUri, true)).toBe(joinData);
    let resolveShared!: (res: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => (resolveShared = resolve)));
    const leaderMain = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.MAINNET, 'mm1crosswarm', joinUri);
    const joinerTest = warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'mm1crosswarm', joinUri);
    resolveShared(pngResponse(joinBytes));
    await expect(leaderMain).resolves.toBe(joinData);
    await expect(joinerTest).resolves.toBe(joinData);
    await jest.advanceTimersByTimeAsync(100);
    expect(mockStorageMap['sidebar_token_logos_v1:mainnet']).toEqual({
      mm1crosswarm: { uri: joinUri, dataUrl: joinData }
    });
    expect(mockStorageMap['sidebar_token_logos_v1:testnet']).toEqual({
      mm1crosswarm: { uri: joinUri, dataUrl: joinData }
    });
  });
});
