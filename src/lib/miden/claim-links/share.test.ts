/* eslint-disable import/first */
const mockDetectInstalledApps = jest.fn();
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
          detectInstalledApps: (...args: unknown[]) => mockDetectInstalledApps(...args),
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
  beforeEach(() => {
    mockIsMobile.mockReturnValue(false);
    mockIsIOS.mockReturnValue(false);
    mockIsExtension.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);
    mockDetectInstalledApps.mockReset().mockResolvedValue({ telegram: true, whatsapp: true, signal: true });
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

  it('detects channels appropriately across desktop, iOS, and Android', async () => {
    const desktop = await detectAvailableShareChannels();
    expect(desktop.imessage).toBe(false);
    expect(desktop.telegram).toBe(true);
    expect(desktop.whatsapp).toBe(true);
    expect(desktop.copy).toBe(true);
    expect(desktop.qr).toBe(true);

    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    mockDetectInstalledApps.mockResolvedValue({ imessage: true, telegram: true, whatsapp: false, signal: false });
    const ios = await detectAvailableShareChannels();
    expect(ios.imessage).toBe(true);
    expect(ios.signal).toBe(true);
    expect(ios.system).toBe(true);

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockIsIOS.mockReturnValue(false);
    mockDetectInstalledApps.mockRejectedValue(new Error('plugin missing'));
    const androidErr = await detectAvailableShareChannels();
    expect(androidErr.imessage).toBe(false);
    expect(androidErr.telegram).toBe(true);
    warn.mockRestore();
  });

  it('shares via native plugin on mobile, web links on desktop, and redacts secrets on errors', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);

    // iMessage blocked on non-iOS
    expect(await shareRedPacket('imessage', { url: LINK })).toEqual({ shared: false, method: 'imessage' });
    expect(await shareRedPacket('qr', { url: LINK })).toEqual({ shared: true, method: 'qr' });

    // Web copy + Telegram + WhatsApp
    expect(await shareRedPacket('copy', { url: LINK })).toEqual({ shared: true, method: 'copy' });
    expect(await shareRedPacket('telegram', { url: LINK, amountDisplay: '3', symbol: 'USDCx' })).toEqual({
      shared: true,
      method: 'telegram'
    });
    expect(await shareRedPacket('whatsapp', { url: LINK })).toEqual({ shared: true, method: 'whatsapp' });
    expect(openSpy).toHaveBeenCalledTimes(2);

    // Signal falls back cleanly on web to navigator.share -> clipboard
    const navShare = jest.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: navShare });
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'system-fallback' });

    navShare.mockRejectedValue(new Error('cancelled'));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });

    // Native iOS iMessage + native Share.share + error redaction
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
    expect(mockShareToMessenger).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'imessage', url: LINK, slotCount: 3, mode: 'group' })
    );

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockShareToMessenger.mockRejectedValue(new Error(`failed for ${LINK}`));
    await shareRedPacket('telegram', { url: LINK });
    expect(warnSpy.mock.calls[0]?.[1]).toContain('[REDACTED]');
    expect(warnSpy.mock.calls[0]?.[1]).not.toContain('p=');

    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: true, method: 'system' });
    mockSharePlugin.mockRejectedValue(new Error(`share fail ${LINK}`));
    await shareRedPacket('system', { url: LINK });
    warnSpy.mockRestore();
    openSpy.mockRestore();
  });

  it.each(['imessage', 'signal'] as const)(
    'returns cancellation without a fallback when native %s sharing is dismissed',
    async channel => {
      mockIsMobile.mockReturnValue(true);
      mockIsIOS.mockReturnValue(true);
      mockShareToMessenger.mockResolvedValueOnce({ opened: false, cancelled: true });
      const fallbackShare = jest.fn().mockRejectedValue(new Error('Fallback unavailable'));
      Object.defineProperty(navigator, 'share', { configurable: true, value: fallbackShare });

      expect(await shareRedPacket(channel, { url: 'https://example.invalid/packet' })).toEqual({
        shared: false,
        method: channel,
        cancelled: true
      });
      expect(fallbackShare).not.toHaveBeenCalled();
      expect(mockClipboardWrite).not.toHaveBeenCalled();
      expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    }
  );

  it('returns cancellation without a fallback when native system sharing is dismissed', async () => {
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    mockSharePlugin.mockRejectedValueOnce(new Error('Share canceled'));
    const fallbackShare = jest.fn().mockRejectedValue(new Error('Fallback unavailable'));
    Object.defineProperty(navigator, 'share', { configurable: true, value: fallbackShare });

    expect(await shareRedPacket('system', { url: 'https://example.invalid/packet' })).toEqual({
      shared: false,
      method: 'system',
      cancelled: true
    });
    expect(fallbackShare).not.toHaveBeenCalled();
    expect(mockClipboardWrite).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('stages and clears App Group packets only on iOS and redacts plugin errors', async () => {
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
    expect(warnSpy.mock.calls[0]?.[1]).toContain('[REDACTED]');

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
    expect(warnSpy.mock.calls.at(-1)?.[1]).toContain('[REDACTED]');
    warnSpy.mockRestore();
  });

  it('uses openUrlInNewTab on Extension and Tauri shell open on Desktop, falling back on errors', async () => {
    const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    mockIsExtension.mockReturnValue(true);
    expect(await shareRedPacket('telegram', { url: LINK })).toEqual({ shared: true, method: 'telegram' });
    expect(mockOpenUrlInNewTab).toHaveBeenCalledWith(expect.stringContaining('https://t.me/share/url?'));
    expect(openSpy).not.toHaveBeenCalled();

    mockOpenUrlInNewTab.mockRejectedValueOnce(new Error(`tab fail ${LINK}`));
    expect(await shareRedPacket('telegram', { url: LINK })).toEqual({ shared: true, method: 'telegram' });
    expect(warnSpy.mock.calls.at(-1)?.[1]).toContain('[REDACTED]');
    expect(openSpy).toHaveBeenCalledTimes(1);

    mockIsExtension.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(true);
    expect(await shareRedPacket('whatsapp', { url: LINK })).toEqual({ shared: true, method: 'whatsapp' });
    expect(mockTauriInvoke).toHaveBeenCalledWith('plugin:shell|open', {
      path: expect.stringContaining('https://wa.me/?text=')
    });

    mockTauriInvoke.mockRejectedValueOnce(new Error(`desktop fail ${LINK}`));
    expect(await shareRedPacket('whatsapp', { url: LINK })).toEqual({ shared: true, method: 'whatsapp' });
    expect(warnSpy.mock.calls.at(-1)?.[1]).toContain('[REDACTED]');
    expect(openSpy).toHaveBeenCalledTimes(2);

    warnSpy.mockRestore();
    openSpy.mockRestore();
  });

  it('covers message fallbacks, clipboard errors, missing window.open, and undefined installedApps', async () => {
    expect(buildRedPacketShareMessage({ url: LINK })).toContain('USDCx');
    expect(buildRedPacketShareMessage({ url: 'not-a-claim-url' })).toContain('Sent you a Bread Red Packet');
    expect(buildRedPacketShareMessage({ url: 'https://example.com', amountDisplay: '5' })).toContain('5');

    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(false);
    mockDetectInstalledApps.mockResolvedValueOnce(undefined);
    const undefApps = await detectAvailableShareChannels();
    expect(undefApps.installedApps).toEqual({});

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockDetectInstalledApps.mockRejectedValueOnce('string err');
    await detectAvailableShareChannels();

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

    warn.mockRestore();
  });
});
