/* eslint-disable import/first */
const mockShareToMessenger = jest.fn();
const mockStagePacket = jest.fn();
const mockClearStagedPackets = jest.fn();
const mockUnstagePacket = jest.fn();
const mockClipboardWrite = jest.fn();
const mockWriteSecretToClipboard = jest.fn();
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

jest.mock('lib/ui/secret-clipboard', () => ({
  writeSecretToClipboard: (...args: unknown[]) => mockWriteSecretToClipboard(...args)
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
    mockWriteSecretToClipboard.mockReset().mockResolvedValue(undefined);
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

  it('builds share messages with amount and optional memo', () => {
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

    const individual = { url: LINK, mode: 'individual', symbol: 'USDCx' } as const;
    expect(buildRedPacketShareMessage(individual)).toMatch(/^Sent you a Bread Red Packet/);
    expect(buildRedPacketShareMessage({ ...individual, amountDisplay: '1' })).toMatch(
      /^Sent you a 1 USDCx Bread Red Packet/
    );
  });

  it('detects channels synchronously across desktop, iOS, and Android', () => {
    const desktop = detectAvailableShareChannels();
    expect(desktop instanceof Promise).toBe(false);
    expect(desktop.imessage).toBe(false);
    expect(desktop.telegram).toBe(false);
    expect(desktop.whatsapp).toBe(false);
    expect(desktop.signal).toBe(false);
    expect(desktop.system).toBe(false);
    Object.defineProperty(navigator, 'share', { configurable: true, value: jest.fn() });
    expect(detectAvailableShareChannels()).toMatchObject({
      system: true,
      telegram: false,
      whatsapp: false,
      signal: false
    });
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

    const webClipboard = jest.mocked(navigator.clipboard.writeText);
    const copiedBeforeCancel = webClipboard.mock.calls.length;
    navShare.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: false, method: 'signal', cancelled: true });
    expect(webClipboard).toHaveBeenCalledTimes(copiedBeforeCancel);
    expect(mockClipboardWrite).not.toHaveBeenCalled();

    navShare.mockRejectedValue(new Error('share not supported'));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });
    expect(webClipboard).toHaveBeenLastCalledWith(expect.stringContaining(LINK));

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
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: true, method: 'system-fallback' });
    expect(mockShareToMessenger).not.toHaveBeenCalled();
    expect(mockSharePlugin).toHaveBeenCalledTimes(1);

    // Cancelling native Share.share stops without calling navigator.share or copying the claim link
    navShare.mockClear();
    const writeTextSpy = jest.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: writeTextSpy } });
    mockSharePlugin.mockRejectedValueOnce(new Error('Share canceled'));
    expect(await shareRedPacket('signal', { url: LINK })).toEqual({ shared: false, method: 'signal', cancelled: true });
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
    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: false, method: 'system', cancelled: true });
    expect(writeTextSpy).not.toHaveBeenCalled();
    mockSharePlugin.mockRejectedValue(new Error(`share fail ${LINK}`));
    await shareRedPacket('system', { url: LINK });
    warnSpy.mockRestore();
    openSpy.mockRestore();
  });

  it.each([true, false])('reports the native card stage result %s without opening or sending a link', async staged => {
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    mockStagePacket.mockResolvedValueOnce({ staged, id: 'pack:2' });
    const payload = { url: LINK, packId: 'pack', slotIndex: 2, amountDisplay: '3', symbol: 'USDCx' };

    await expect(shareRedPacket('imessage-card', payload)).resolves.toEqual({ method: 'imessage-card', staged });
    expect(mockStagePacket).toHaveBeenCalledWith({
      packId: 'pack',
      shareUrl: LINK,
      slotIndex: 2,
      amountDisplay: '3',
      symbol: 'USDCx',
      memo: undefined
    });
    expect(mockShareToMessenger).not.toHaveBeenCalled();
    expect(mockSharePlugin).not.toHaveBeenCalled();
    expect(mockWriteSecretToClipboard).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps the Messages composer local if it stops (cancelled=%s)', async cancelled => {
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    mockShareToMessenger.mockResolvedValueOnce({ opened: false, cancelled });
    const webShare = jest.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: webShare });

    await expect(shareRedPacket('imessage', { url: LINK })).resolves.toEqual({
      shared: false,
      method: 'imessage',
      ...(cancelled ? { cancelled: true } : {})
    });
    expect(mockShareToMessenger).toHaveBeenCalledWith({ channel: 'imessage', url: LINK, text: expect.any(String) });
    expect(mockStagePacket).not.toHaveBeenCalled();
    expect(mockSharePlugin).not.toHaveBeenCalled();
    expect(webShare).not.toHaveBeenCalled();
    expect(mockWriteSecretToClipboard).not.toHaveBeenCalled();
  });

  it('leaves the Messages shelf empty after pending stages settle', async () => {
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const shelf = new Set<string>();
    let finishStaging!: () => void;
    let loseStageReply!: () => void;
    mockStagePacket
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishStaging = () => {
              shelf.add('pack:0');
              resolve({ staged: true, id: 'pack:0' });
            };
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            loseStageReply = () => {
              shelf.add('pack:1');
              reject(new Error('Stage reply lost'));
            };
          })
      );
    mockClearStagedPackets.mockImplementation(async () => {
      shelf.clear();
      return { cleared: true };
    });

    const stage = stagePacketForIMessage({ url: LINK });
    const secondStage = stagePacketForIMessage({ url: LINK });
    const clear = clearStagedIMessagePackets();
    const blockedStage = await stagePacketForIMessage({ url: LINK });
    finishStaging();
    await expect(stage).resolves.toBe(false);
    loseStageReply();
    await expect(secondStage).resolves.toBe(false);
    await expect(clear).resolves.toBeUndefined();

    expect(shelf.size).toBe(0);
    expect(blockedStage).toBe(false);
    expect(mockStagePacket).toHaveBeenCalledTimes(2);
    expect(mockClearStagedPackets).toHaveBeenCalledTimes(1);
    expect(mockShareToMessenger).not.toHaveBeenCalled();
    expect(mockWriteSecretToClipboard).not.toHaveBeenCalled();
  });

  it('blocks staging during a coalesced shelf clear and lets a failed clear be retried', async () => {
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    let finishClear!: (result: { cleared: boolean }) => void;
    mockClearStagedPackets.mockReturnValueOnce(
      new Promise(resolve => {
        finishClear = resolve;
      })
    );

    const firstClear = clearStagedIMessagePackets();
    const secondClear = clearStagedIMessagePackets();
    const clearResults = Promise.allSettled([firstClear, secondClear]);
    await expect(stagePacketForIMessage({ url: LINK })).resolves.toBe(false);
    expect(mockStagePacket).not.toHaveBeenCalled();
    expect(mockShareToMessenger).not.toHaveBeenCalled();
    expect(mockClearStagedPackets).toHaveBeenCalledTimes(1);

    finishClear({ cleared: false });
    expect((await clearResults).map(result => result.status)).toEqual(['rejected', 'rejected']);
    await expect(clearStagedIMessagePackets()).resolves.toBeUndefined();
    expect(mockClearStagedPackets).toHaveBeenCalledTimes(2);
  });

  it('honors Web Share cancellation and copies locally only when sharing is unavailable', async () => {
    const webShare = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ code: 'ERR_CANCELED' })
      .mockRejectedValueOnce({ code: 'ERR_UNAVAILABLE' })
      .mockRejectedValueOnce('not available');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    Object.defineProperty(navigator, 'share', { configurable: true, value: webShare });

    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: true, method: 'system' });
    expect(webShare).toHaveBeenCalledWith(expect.objectContaining({ url: LINK }));
    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: false, method: 'system', cancelled: true });
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });
    expect(await shareRedPacket('system', { url: LINK })).toEqual({ shared: true, method: 'copy-fallback' });
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(2);
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(LINK);
    expect(warn.mock.calls).toEqual([
      ['[claim-links] navigator.share failed'],
      ['[claim-links] navigator.share failed']
    ]);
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
    await expect(clearStagedIMessagePackets()).rejects.toThrow('Could not clear the Messages Red Packet shelf');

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

  it.each([
    ['extension', 'telegram'],
    ['desktop', 'whatsapp']
  ] as const)('keeps %s %s shares on the local clipboard', async (platform, channel) => {
    const url = 'https://example.invalid/claim#synthetic-fixture';
    mockIsExtension.mockReturnValue(platform === 'extension');
    mockIsDesktop.mockReturnValue(platform === 'desktop');

    const result = await shareRedPacket(channel, { url, memo: 'Gift' });

    expect(mockOpenUrlInNewTab.mock.calls.length + mockTauriInvoke.mock.calls.length).toBe(0);
    expect(result).toEqual({ shared: true, method: 'copy-fallback' });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining(url));
  });

  it.each(['telegram', 'whatsapp'] as const)('uses the OS share sheet when native %s is unavailable', async channel => {
    const url = 'https://example.invalid/claim#synthetic-fixture';
    mockIsMobile.mockReturnValue(true);
    mockShareToMessenger.mockResolvedValue({ opened: false });

    const result = await shareRedPacket(channel, { url });

    expect(mockSharePlugin).toHaveBeenCalledWith(expect.objectContaining({ url }));
    expect(result).toEqual({ shared: true, method: 'system-fallback' });

    mockSharePlugin.mockRejectedValueOnce(new Error('Share canceled'));
    expect(await shareRedPacket(channel, { url })).toEqual({ shared: false, method: channel, cancelled: true });
    expect(mockClipboardWrite).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('uses the protected mobile clipboard for direct and fallback copies', async () => {
    mockIsMobile.mockReturnValue(true);
    mockShareToMessenger.mockResolvedValue({ opened: false });
    mockSharePlugin.mockRejectedValue(new Error('Share unavailable'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const payload = { url: LINK, memo: 'Gift' };

    await expect(shareRedPacket('copy', payload)).resolves.toEqual({ shared: true, method: 'copy' });
    await expect(shareRedPacket('telegram', payload)).resolves.toEqual({ shared: true, method: 'copy-fallback' });
    await expect(shareRedPacket('system', payload)).resolves.toEqual({ shared: true, method: 'copy-fallback' });
    expect(mockWriteSecretToClipboard.mock.calls).toEqual([[LINK], [buildRedPacketShareMessage(payload)], [LINK]]);
    expect(mockClipboardWrite).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('fails closed when the protected mobile clipboard rejects', async () => {
    mockIsMobile.mockReturnValue(true);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockWriteSecretToClipboard.mockRejectedValue(new Error(`Clipboard unavailable ${LINK}`));

    await expect(shareRedPacket('copy', { url: LINK })).resolves.toEqual({
      shared: false,
      method: 'copy',
      copyFailureReason: 'native_failed',
      documentFocused: 'no'
    });
    expect(mockClipboardWrite).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['[claim-links] native clipboard failed']]);
  });

  it.each(['imessage', 'telegram'] as const)('keeps a busy %s share from falling through', async channel => {
    mockIsMobile.mockReturnValue(true);
    mockIsIOS.mockReturnValue(true);
    mockShareToMessenger.mockResolvedValue({ opened: false, busy: true });
    const webShare = jest.fn(async () => undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: webShare });

    await expect(shareRedPacket(channel, { url: LINK })).resolves.toEqual({ shared: false, method: channel });
    expect(mockSharePlugin).not.toHaveBeenCalled();
    expect(webShare).not.toHaveBeenCalled();
    expect(mockWriteSecretToClipboard).not.toHaveBeenCalled();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('covers message fallbacks, clipboard errors, and missing window.open', async () => {
    expect(buildRedPacketShareMessage({ url: LINK })).toContain('USDCx');
    expect(buildRedPacketShareMessage({ url: 'not-a-claim-url' })).toContain('Sent you a Bread Red Packet');
    expect(buildRedPacketShareMessage({ url: 'https://example.com', amountDisplay: '5' })).toContain('5');

    jest.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('Clipboard unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(shareRedPacket('copy', { url: LINK })).resolves.toEqual({
      shared: false,
      method: 'copy',
      copyFailureReason: 'other',
      documentFocused: 'no'
    });
    expect(warn.mock.calls).toEqual([['[claim-links] web clipboard failed']]);

    // Non-mobile Telegram fallback when window.open is missing & navigator.share missing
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

  it('records only closed copy failure diagnostics for direct, fallback, missing-API, focus, and native failures', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const canary = `${LINK} 0xdeadbeef 420.50 pack-99 memo=Gift`;
    const hasFocus = jest.spyOn(document, 'hasFocus').mockReturnValue(false);

    const okResult = await shareRedPacket('copy', { url: LINK });
    expect(okResult).toEqual({ shared: true, method: 'copy' });

    const notAllowed = Object.assign(new Error(canary), { name: 'NotAllowedError' });
    jest.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(notAllowed);
    const copyFailed = await shareRedPacket('copy', { url: LINK });
    expect(copyFailed).toEqual({
      shared: false,
      method: 'copy',
      copyFailureReason: 'not_allowed',
      documentFocused: 'no'
    });

    hasFocus.mockReturnValue(true);
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: jest.fn().mockRejectedValueOnce(new Error(`share fail ${canary}`))
    });
    jest.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new TypeError(canary));
    const fallbackFailed = await shareRedPacket('system', { url: LINK });
    expect(fallbackFailed).toEqual({
      shared: false,
      method: 'copy-fallback',
      copyFailureReason: 'type_error',
      documentFocused: 'yes'
    });

    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    const securityError = Object.assign(new Error(canary), { name: 'SecurityError' });
    jest.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(securityError);
    const messengerFallbackFailed = await shareRedPacket('telegram', { url: LINK });
    expect(messengerFallbackFailed).toEqual({
      shared: false,
      method: 'copy-fallback',
      copyFailureReason: 'security_error',
      documentFocused: 'yes'
    });

    hasFocus.mockImplementation(() => {
      throw new Error(canary);
    });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    const unavailable = await shareRedPacket('copy', { url: LINK });
    expect(unavailable).toEqual({
      shared: false,
      method: 'copy',
      copyFailureReason: 'clipboard_api_unavailable',
      documentFocused: 'unavailable'
    });

    const originalHasFocus = Object.getOwnPropertyDescriptor(document, 'hasFocus');
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: undefined });
    try {
      const noFocusFn = await shareRedPacket('copy', { url: LINK });
      expect(noFocusFn).toEqual({
        shared: false,
        method: 'copy',
        copyFailureReason: 'clipboard_api_unavailable',
        documentFocused: 'unavailable'
      });
    } finally {
      if (originalHasFocus) Object.defineProperty(document, 'hasFocus', originalHasFocus);
      else Reflect.deleteProperty(document, 'hasFocus');
    }

    mockIsMobile.mockReturnValue(true);
    jest.spyOn(document, 'hasFocus').mockReturnValue(true);
    mockWriteSecretToClipboard.mockRejectedValueOnce(new Error(canary));
    const nativeFailed = await shareRedPacket('copy', { url: LINK });
    expect(nativeFailed).toEqual({
      shared: false,
      method: 'copy',
      copyFailureReason: 'native_failed',
      documentFocused: 'yes'
    });

    expect(warn).toHaveBeenCalledTimes(5);
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toMatch(/v=1&p=|0xdeadbeef|420\.50|pack-99|memo=Gift/);
    }
  });
});
