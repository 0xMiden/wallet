/* eslint-disable import/first */
const mockShareToMessenger = jest.fn();
const mockStagePacket = jest.fn();
const mockClearStagedPackets = jest.fn();
const mockUnstagePacket = jest.fn();
const mockClipboardWrite = jest.fn();
const mockSharePlugin = jest.fn();
const mockIsMobile = jest.fn(() => false);
const mockIsIOS = jest.fn(() => false);
const mockIsExtension = jest.fn(() => false);
const mockIsDesktop = jest.fn(() => false);
const mockOpenUrlInNewTab = jest.fn();
const mockTauriInvoke = jest.fn();

jest.mock('@capacitor/core', () => ({
  registerPlugin: jest.fn((name: string) =>
    name === 'RedPacketBridge'
      ? {
          stagePacket: (...args: unknown[]) => mockStagePacket(...args),
          clearStagedPackets: (...args: unknown[]) => mockClearStagedPackets(...args),
          unstagePacket: (...args: unknown[]) => mockUnstagePacket(...args)
        }
      : {
          shareToMessenger: (...args: unknown[]) => mockShareToMessenger(...args)
        }
  )
}));

jest.mock('@capacitor/clipboard', () => ({
  Clipboard: {
    write: (...args: unknown[]) => mockClipboardWrite(...args)
  }
}));

jest.mock('@capacitor/share', () => ({
  Share: {
    share: (...args: unknown[]) => mockSharePlugin(...args)
  }
}));

jest.mock('app/env', () => ({
  openUrlInNewTab: (...args: unknown[]) => mockOpenUrlInNewTab(...args)
}));

jest.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args)
}));

jest.mock('lib/platform', () => ({
  isDesktop: () => mockIsDesktop(),
  isExtension: () => mockIsExtension(),
  isMobile: () => mockIsMobile(),
  isIOS: () => mockIsIOS()
}));

import { encodeClaimLinkUrl } from './payload';
import {
  buildMessengerWebShareUrl,
  buildRedPacketShareMessage,
  clearStagedIMessagePackets,
  detectAvailableShareChannels,
  shareRedPacket,
  stagePacketForIMessage,
  unstageIMessagePacket
} from './share';

const LINK = encodeClaimLinkUrl({
  mode: 'group',
  network: 'testnet',
  slotCount: 3,
  slotIndex: 0,
  createdAtBlock: 100,
  reclaimHeight: 200,
  senderAccountIdHex: '0x112233445566778899001122334455',
  faucetIdHex: '0x998877665544332211009988776655',
  amounts: [1_000_000n, 1_000_000n, 1_000_000n],
  keyBytes: new Uint8Array(16).fill(0xcc),
  previewSymbol: 'USDCx',
  previewDecimals: 6,
  memo: 'Team lunch'
});

describe('claim-links Level-1 messenger share engine', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    mockIsMobile.mockReturnValue(false);
    mockIsIOS.mockReturnValue(false);
    mockIsExtension.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);
    mockShareToMessenger.mockReset().mockResolvedValue({ opened: true });
    mockStagePacket.mockReset().mockResolvedValue({ staged: true, id: 'pack:0' });
    mockClearStagedPackets.mockReset().mockResolvedValue({ cleared: true });
    mockUnstagePacket.mockReset().mockResolvedValue({ unstaged: true });
    mockOpenUrlInNewTab.mockReset().mockResolvedValue(undefined);
    mockTauriInvoke.mockReset().mockResolvedValue(undefined);
    mockClipboardWrite.mockReset().mockResolvedValue(undefined);
    mockSharePlugin.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: jest.fn(async () => undefined) }
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: undefined
    });
  });

  it('builds share messages and messenger web URLs without Discord', () => {
    const msg = buildRedPacketShareMessage({
      url: LINK,
      amountDisplay: '3',
      symbol: 'USDCx',
      memo: 'Team lunch'
    });
    expect(msg).toContain('Sent you a 3 USDCx Bread Red Packet — "Team lunch"');
    expect(msg).toContain(LINK);

    const parsedFallback = buildRedPacketShareMessage({ url: LINK });
    expect(parsedFallback).toContain('USDCx');

    const tgUrl = buildMessengerWebShareUrl('telegram', LINK, 'Gift');
    expect(tgUrl.startsWith('https://t.me/share/url?')).toBe(true);
    expect(tgUrl).toContain(encodeURIComponent(LINK));

    const waUrl = buildMessengerWebShareUrl('whatsapp', LINK, 'Gift');
    expect(waUrl.startsWith('https://wa.me/?text=')).toBe(true);
  });

  it('detects channels synchronously across desktop, iOS, and Android', () => {
    const desktop = detectAvailableShareChannels();
    expect(desktop instanceof Promise).toBe(false);
    expect(desktop.imessage).toBe(false);
    expect(desktop.telegram).toBe(true);
    expect(desktop.whatsapp).toBe(true);
    expect(desktop.copy).toBe(true);
    expect(desktop.qr).toBe(true);
    expect('installedApps' in desktop).toBe(false);

    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    const ios = detectAvailableShareChannels();
    expect(ios.imessage).toBe(true);
    expect(ios.signal).toBe(true);
    expect(ios.system).toBe(true);

    mockIsIOS.mockReturnValue(false);
    const android = detectAvailableShareChannels();
    expect(android.imessage).toBe(false);
    expect(android.telegram).toBe(true);
    expect(android.system).toBe(true);
  });

  it('shares via native plugin on mobile and falls back to the system sheet or clipboard', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);

    // iMessage blocked on non-iOS
    expect(await shareRedPacket('imessage', { url: LINK })).toEqual({ shared: false, method: 'imessage' });
    expect(await shareRedPacket('qr', { url: LINK })).toEqual({ shared: true, method: 'qr' });

    expect(await shareRedPacket('copy', { url: LINK })).toEqual({ shared: true, method: 'copy' });
    expect(await shareRedPacket('telegram', { url: LINK, amountDisplay: '3', symbol: 'USDCx' })).toEqual({
      shared: true,
      method: 'copy-fallback'
    });
    expect(await shareRedPacket('whatsapp', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });
    expect(openSpy).not.toHaveBeenCalled();

    // Signal falls back cleanly on web to navigator.share -> clipboard on unsupported error, but stops on cancel
    const navShare = jest.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: navShare });
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'system-fallback' });

    navShare.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: false, method: 'signal' });
    expect(mockClipboardWrite).not.toHaveBeenCalled();

    navShare.mockRejectedValue(new Error('share not supported'));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });

    // Native iOS iMessage, iOS Signal -> Share.share (without MessengerShare), and error redaction
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    expect(
      await shareRedPacket('imessage', {
        url: LINK,
        amountDisplay: '3',
        symbol: 'USDCx',
        memo: 'Hi',
        slotCount: 3,
        mode: 'group'
      })
    ).toEqual({ shared: true, method: 'imessage' });
    expect(mockShareToMessenger).toHaveBeenCalledWith({
      channel: 'imessage',
      url: LINK,
      text: expect.any(String)
    });

    mockShareToMessenger.mockClear();
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'signal' });
    expect(mockShareToMessenger).not.toHaveBeenCalled();
    expect(mockSharePlugin).toHaveBeenCalledTimes(1);

    // Cancelling native Share.share stops without calling navigator.share or copying the claim link
    navShare.mockClear();
    const writeTextSpy = jest.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: writeTextSpy } });
    mockSharePlugin.mockRejectedValueOnce(new Error('Share canceled'));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: false, method: 'signal' });
    expect(navShare).not.toHaveBeenCalled();
    expect(writeTextSpy).not.toHaveBeenCalled();

    // Android Signal uses native MessengerShare plugin
    mockIsIOS.mockReturnValue(false);
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'signal' });
    expect(mockShareToMessenger).toHaveBeenCalledWith({
      channel: 'signal',
      url: LINK,
      text: expect.any(String)
    });

    mockIsIOS.mockReturnValue(true);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockShareToMessenger.mockRejectedValue(new Error(`failed for ${LINK}`));
    await shareRedPacket('telegram', { url: LINK });
    expect(warnSpy.mock.calls[0]).toEqual([expect.stringContaining('native shareToMessenger failed')]);

    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: true, method: 'system' });
    mockSharePlugin.mockRejectedValueOnce(new Error('Share canceled'));
    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: false, method: 'system' });
    expect(writeTextSpy).not.toHaveBeenCalled();
    mockSharePlugin.mockRejectedValue(new Error(`share fail ${LINK}`));
    await shareRedPacket('system', { url: LINK });
    warnSpy.mockRestore();
    openSpy.mockRestore();
  });

  it('stages and clears App Group packets only on iOS and logs fixed diagnostics on failure', async () => {
    mockIsIOS.mockReturnValue(false);
    expect(await stagePacketForIMessage({ url: LINK })).toBe(false);
    await clearStagedIMessagePackets();
    expect(mockStagePacket).not.toHaveBeenCalled();
    expect(mockClearStagedPackets).not.toHaveBeenCalled();

    mockIsIOS.mockReturnValue(true);
    expect(
      await stagePacketForIMessage({ url: LINK, packId: 'pack-1', slotIndex: 0, amountDisplay: '3', symbol: 'USDCx' })
    ).toBe(true);
    await clearStagedIMessagePackets();
    expect(mockStagePacket).toHaveBeenCalledTimes(1);
    expect(mockClearStagedPackets).toHaveBeenCalledTimes(1);

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockStagePacket.mockRejectedValueOnce(new Error(`fail ${LINK}`));
    expect(await stagePacketForIMessage({ url: LINK })).toBe(false);
    expect(warnSpy.mock.calls[0]).toEqual([expect.stringContaining('stagePacketForIMessage failed')]);

    mockClearStagedPackets.mockRejectedValueOnce(new Error('wipe err'));
    await clearStagedIMessagePackets();

    mockIsIOS.mockReturnValue(false);
    await unstageIMessagePacket('pack-1');
    expect(mockUnstagePacket).not.toHaveBeenCalled();

    mockIsIOS.mockReturnValue(true);
    await unstageIMessagePacket('');
    expect(mockUnstagePacket).not.toHaveBeenCalled();

    await unstageIMessagePacket('pack-1');
    expect(mockUnstagePacket).toHaveBeenCalledWith({ packId: 'pack-1' });

    mockUnstagePacket.mockRejectedValueOnce(new Error(`unstage fail ${LINK}`));
    await unstageIMessagePacket('pack-2');
    expect(warnSpy.mock.calls.at(-1)).toEqual([expect.stringContaining('unstageIMessagePacket failed')]);
    warnSpy.mockRestore();
  });

  it('uses confirmed platform openers and reports the real fallback result when either opener rejects', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      mockIsExtension.mockReturnValue(true);
      expect(await shareRedPacket('telegram', { url: LINK })).toEqual({ shared: true, method: 'telegram' });
      expect(mockOpenUrlInNewTab).toHaveBeenCalledWith(expect.stringContaining('https://t.me/share/url?'));

      mockOpenUrlInNewTab.mockRejectedValueOnce(new Error('tab failed'));
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      expect(await shareRedPacket('telegram', { url: LINK })).toEqual({ shared: false, method: 'copy-fallback' });

      mockIsExtension.mockReturnValue(false);
      mockIsDesktop.mockReturnValue(true);
      expect(await shareRedPacket('whatsapp', { url: LINK })).toEqual({ shared: true, method: 'whatsapp' });
      expect(mockTauriInvoke).toHaveBeenCalledWith('plugin:shell|open', {
        path: expect.stringContaining('https://wa.me/?text=')
      });

      mockTauriInvoke.mockRejectedValueOnce(new Error('shell failed'));
      const nativeShare = jest.fn(async () => undefined);
      Object.defineProperty(navigator, 'share', { configurable: true, value: nativeShare });
      expect(await shareRedPacket('whatsapp', { url: LINK })).toEqual({ shared: true, method: 'system-fallback' });
      expect(nativeShare).toHaveBeenCalledTimes(1);
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('keeps encoded claim URLs out of messenger opener warnings', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mockIsExtension.mockReturnValue(true);
      mockOpenUrlInNewTab.mockImplementationOnce(async (url: string) => {
        throw new Error(url);
      });
      await shareRedPacket('telegram', { url: LINK });

      mockIsExtension.mockReturnValue(false);
      mockIsDesktop.mockReturnValue(true);
      mockTauriInvoke.mockImplementationOnce(async (_command: string, { path }: { path: string }) => {
        throw new Error(path);
      });
      await shareRedPacket('whatsapp', { url: LINK });

      expect(warnSpy.mock.calls).toEqual([
        [expect.stringContaining('openUrlInNewTab failed')],
        [expect.stringContaining('tauri shell open failed')]
      ]);
    } finally {
      warnSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('covers message fallbacks, clipboard errors, and missing window.open', async () => {
    expect(buildRedPacketShareMessage({ url: LINK })).toContain('USDCx');
    expect(buildRedPacketShareMessage({ url: 'not-a-claim-url' })).toContain('Sent you a Bread Red Packet');
    expect(buildRedPacketShareMessage({ url: 'https://example.com', amountDisplay: '5' })).toContain('5');

    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(false);

    // Clipboard failures on both Capacitor Clipboard and navigator.clipboard
    mockClipboardWrite.mockRejectedValueOnce(new Error(`cap fail ${LINK}`));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: jest.fn(async () => {
          throw new Error('web clip fail');
        })
      }
    });
    expect(await shareRedPacket('copy', { url: LINK })).toEqual({ shared: false, method: 'copy' });

    // Non-mobile Telegram fallback when window.open is missing & navigator.share missing
    mockIsMobile.mockReturnValue(false);
    const origOpen = window.open;
    // @ts-expect-error test unset window.open
    window.open = undefined;
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: jest.fn(async () => undefined) }
    });
    expect(await shareRedPacket('telegram', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });
    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });
    window.open = origOpen;
  });
});
