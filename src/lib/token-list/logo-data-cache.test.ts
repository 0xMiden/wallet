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
  onTokenLogoCached,
  peekWarmTokenLogo,
  resetTokenLogoDataCache,
  resolveCachedLogoDataUrl,
  snapshotSidebarLogos,
  warmTokenLogoDataUrl
} from './logo-data-cache';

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
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(40_000), 'image/png; charset=binary'));

    const result = await warmTokenLogoDataUrl(MIDEN_NETWORK_NAME.TESTNET, 'MTST1ABC', uri);

    expect(fetchMock).toHaveBeenCalledWith(uri, { mode: 'cors', credentials: 'omit' });
    expect(result).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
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

    // Online event clears cooldown.
    window.dispatchEvent(new Event('online'));
    fetchMock.mockResolvedValueOnce(pngResponse(makePngBytes(24)));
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
    // Not Ready does not hydrate.
    useWalletStore.setState({ status: WalletStatus.Locked });
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBeUndefined();
    // Wrong account does not hydrate.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-2' } as never });
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBeUndefined();

    // Restore matching scope: valid entry hydrates, invalid entries skipped.
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-1' } as never });
    window.sidebarWarmLogos = {
      accountId: 'acct-1',
      networkName: MIDEN_NETWORK_NAME.TESTNET,
      logos: {
        mtst1warm: { uri, dataUrl },
        mtst1svg: { uri: svgUri, dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
        mtst1bad: { uri: 'https://evil.example/logo.png', dataUrl }
      }
    };
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1warm', undefined, false)).toBe(dataUrl);
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1svg', undefined, false)).toBeUndefined();
    expect(peekWarmTokenLogo(MIDEN_NETWORK_NAME.TESTNET, 'mtst1bad', undefined, false)).toBeUndefined();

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

    // Network switch clears warm logos.
    adoptEndpointState({
      override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET),
      feeFaucetId: prevEndpointState.feeFaucetId
    });
    expect(window.sidebarWarmLogos).toBeUndefined();
    expect(resolveCachedLogoDataUrl(uri)).toBeUndefined();

    // Account switch clears warm logos.
    adoptEndpointState({ override: null, feeFaucetId: prevEndpointState.feeFaucetId });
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
});
