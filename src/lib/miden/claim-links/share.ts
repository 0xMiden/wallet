import { Clipboard } from '@capacitor/clipboard';
import { registerPlugin } from '@capacitor/core';
import { Share } from '@capacitor/share';

import { openUrlInNewTab } from 'app/env';
import { isShareCancellation } from 'lib/mobile/share-cancellation';
import { isDesktop, isExtension, isIOS, isMobile } from 'lib/platform';

import { parseClaimLinkUrl, redactClaimUrl, sanitizeClaimMemo } from './payload';
import type { ClaimPacketMode } from './types';

export type RedPacketShareChannel = 'imessage' | 'telegram' | 'whatsapp' | 'signal' | 'system' | 'copy' | 'qr';

export type NativeMessengerChannel = 'imessage' | 'telegram' | 'whatsapp' | 'signal';

export interface InstalledMessengerApps {
  imessage?: boolean;
  telegram?: boolean;
  whatsapp?: boolean;
  signal?: boolean;
}

export interface MessengerSharePlugin {
  detectInstalledApps(): Promise<InstalledMessengerApps>;
  shareToMessenger(options: {
    channel: NativeMessengerChannel;
    url: string;
    text: string;
    title?: string;
    amountDisplay?: string;
    symbol?: string;
    memo?: string;
    slotCount?: number;
    mode?: ClaimPacketMode;
  }): Promise<{ opened: boolean; cancelled?: boolean }>;
}

interface RedPacketBridgePlugin {
  stagePacket(options: {
    packId?: string;
    shareUrl: string;
    slotIndex?: number;
    amountDisplay?: string;
    symbol?: string;
    memo?: string;
    ttlSeconds?: number;
  }): Promise<{ staged: boolean; id: string }>;
  clearStagedPackets(): Promise<{ cleared: boolean }>;
  unstagePacket(options: { packId: string }): Promise<{ unstaged: boolean }>;
}

const MessengerShare = registerPlugin<MessengerSharePlugin>('MessengerShare');
const RedPacketBridge = registerPlugin<RedPacketBridgePlugin>('RedPacketBridge');

export interface RedPacketSharePayload {
  url: string;
  packId?: string;
  slotIndex?: number;
  amountDisplay?: string;
  symbol?: string;
  memo?: string;
  slotCount?: number;
  mode?: ClaimPacketMode;
}

const checkIsIOS = (): boolean => typeof isIOS === 'function' && isIOS();

/** Stages a Red Packet summary inside iOS App Group storage (`.completeFileProtection`) for `BreadMessagesExtension`. */
export async function stagePacketForIMessage(payload: RedPacketSharePayload): Promise<boolean> {
  if (!checkIsIOS()) return false;
  try {
    const res = await RedPacketBridge.stagePacket({
      packId: payload.packId,
      shareUrl: payload.url,
      slotIndex: payload.slotIndex,
      amountDisplay: payload.amountDisplay,
      symbol: payload.symbol,
      memo: sanitizeClaimMemo(payload.memo)
    });
    return Boolean(res?.staged);
  } catch (error) {
    console.warn('[claim-links] stagePacketForIMessage failed:', redactClaimUrl(String(error)));
    return false;
  }
}

/** Wipes App Group staged iMessage Red Packet summaries on wallet lock or reset. */
export async function clearStagedIMessagePackets(): Promise<void> {
  if (!checkIsIOS()) return;
  try {
    await RedPacketBridge.clearStagedPackets();
  } catch (error) {
    console.warn('[claim-links] clearStagedIMessagePackets failed:', redactClaimUrl(String(error)));
  }
}

/** Unstages a specific pack from iOS App Group storage once all slots are terminal. */
export async function unstageIMessagePacket(packId: string): Promise<void> {
  if (!checkIsIOS() || !packId) return;
  try {
    await RedPacketBridge.unstagePacket({ packId });
  } catch (error) {
    console.warn('[claim-links] unstageIMessagePacket failed:', redactClaimUrl(String(error)));
  }
}

export interface RedPacketShareAvailability {
  imessage: boolean;
  telegram: boolean;
  whatsapp: boolean;
  signal: boolean;
  system: boolean;
  copy: boolean;
  qr: boolean;
  installedApps: InstalledMessengerApps;
}

function resolveAmountHeadline(input: Pick<RedPacketSharePayload, 'url' | 'amountDisplay' | 'symbol'>): {
  amountDisplay?: string;
  symbol?: string;
} {
  if (input.amountDisplay || input.symbol) {
    return { amountDisplay: input.amountDisplay, symbol: input.symbol };
  }
  const parsed = parseClaimLinkUrl(input.url);
  if (!parsed) return {};
  return { symbol: parsed.previewSymbol };
}

/** Builds the human-readable share body with amount/symbol, optional memo, and the claim URL. */
export function buildRedPacketShareMessage(input: RedPacketSharePayload): string {
  const { amountDisplay, symbol } = resolveAmountHeadline(input);
  const amountPart = amountDisplay && symbol ? `${amountDisplay} ${symbol}` : (amountDisplay ?? symbol ?? '');
  const header = amountPart ? `Sent you a ${amountPart} Bread Red Packet` : 'Sent you a Bread Red Packet';
  const safeMemo = sanitizeClaimMemo(input.memo);
  const memoPart = safeMemo ? ` — "${safeMemo}"` : '';
  return `${header}${memoPart}\nOpen in Bread to claim privately:\n${input.url}`;
}

export function buildMessengerWebShareUrl(
  channel: Extract<NativeMessengerChannel, 'telegram' | 'whatsapp'>,
  url: string,
  text: string
): string {
  if (channel === 'telegram') {
    return `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;
  }
  return `https://wa.me/?text=${encodeURIComponent(`${text}\n${url}`)}`;
}

/** Resolves available Level-1 sharing channels for the current platform. */
export async function detectAvailableShareChannels(): Promise<RedPacketShareAvailability> {
  const mobile = isMobile();
  const ios = isIOS();
  let installedApps: InstalledMessengerApps = {};

  if (mobile) {
    try {
      installedApps = (await MessengerShare.detectInstalledApps()) ?? {};
    } catch (error) {
      console.warn('[claim-links] detectInstalledApps failed:', error instanceof Error ? error.message : String(error));
    }
  }

  const canNavigatorShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return {
    imessage: ios,
    telegram: true,
    whatsapp: true,
    signal: true,
    system: mobile || canNavigatorShare,
    copy: true,
    qr: true,
    installedApps
  };
}

async function copyText(value: string): Promise<boolean> {
  try {
    if (isMobile()) {
      await Clipboard.write({ string: value });
      return true;
    }
  } catch (error) {
    console.warn('[claim-links] native clipboard failed:', redactClaimUrl(String(error)));
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (error) {
      console.warn('[claim-links] web clipboard failed:', redactClaimUrl(String(error)));
    }
  }
  return false;
}

async function openExternalShareUrl(shareUrl: string): Promise<boolean> {
  if (typeof isExtension === 'function' && isExtension()) {
    try {
      await openUrlInNewTab(shareUrl);
      return true;
    } catch (error) {
      console.warn('[claim-links] openUrlInNewTab failed:', redactClaimUrl(String(error)));
    }
  }

  if (typeof isDesktop === 'function' && isDesktop()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('plugin:shell|open', { path: shareUrl });
      return true;
    } catch (error) {
      console.warn('[claim-links] tauri shell open failed:', redactClaimUrl(String(error)));
    }
  }

  if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
  window.open(shareUrl, '_blank', 'noopener,noreferrer');
  return true;
}

/**
 * Dispatches Level-1 Red Packet sharing to iMessage (iOS), Telegram, WhatsApp, Signal,
 * System Share Sheet, or Copy Clipboard. Errors are redacted before logging so link secrets
 * never hit telemetry or console logs.
 */
export async function shareRedPacket(
  channel: RedPacketShareChannel,
  payload: RedPacketSharePayload
): Promise<{
  shared: boolean;
  method: RedPacketShareChannel | 'copy-fallback' | 'system-fallback';
  cancelled?: true;
}> {
  const { amountDisplay, symbol } = resolveAmountHeadline(payload);
  const fullMessage = buildRedPacketShareMessage(payload);
  const caption =
    amountDisplay && symbol
      ? `Bread Red Packet: ${amountDisplay} ${symbol}`
      : 'Bread Red Packet — claim privately on Miden';
  const safeMemo = sanitizeClaimMemo(payload.memo);
  const memoCaption = safeMemo ? `${caption} ("${safeMemo}")` : caption;

  if (channel === 'qr') {
    return { shared: true, method: 'qr' };
  }

  if (channel === 'copy') {
    const ok = await copyText(payload.url);
    return { shared: ok, method: 'copy' };
  }

  if (channel === 'imessage' && !checkIsIOS()) {
    return { shared: false, method: 'imessage' };
  }

  if (channel === 'imessage' || channel === 'telegram' || channel === 'whatsapp' || channel === 'signal') {
    if (channel === 'imessage') {
      await stagePacketForIMessage(payload);
    }
    if (isMobile()) {
      try {
        const res = await MessengerShare.shareToMessenger({
          channel,
          url: payload.url,
          text: memoCaption,
          title: caption,
          amountDisplay,
          symbol,
          memo: safeMemo,
          slotCount: payload.slotCount,
          mode: payload.mode
        });
        if (res.cancelled) {
          return { shared: false, method: channel, cancelled: true };
        }
        if (res.opened) {
          return { shared: true, method: channel };
        }
      } catch (error) {
        console.warn('[claim-links] native shareToMessenger failed:', redactClaimUrl(String(error)));
      }
    }

    if (channel === 'telegram' || channel === 'whatsapp') {
      if (await openExternalShareUrl(buildMessengerWebShareUrl(channel, payload.url, memoCaption))) {
        return { shared: true, method: channel };
      }
    }

    // Signal / iOS web fallback: prefer system share or copy so user still completes share seamlessly.
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: caption, text: fullMessage, url: payload.url });
        return { shared: true, method: 'system-fallback' };
      } catch {
        // User cancelled or share failed; fall through to clipboard copy.
      }
    }

    const copied = await copyText(fullMessage);
    return { shared: copied, method: 'copy-fallback' };
  }

  if (isMobile()) {
    try {
      await Share.share({
        title: caption,
        text: memoCaption,
        url: payload.url,
        dialogTitle: caption
      });
      return { shared: true, method: 'system' };
    } catch (error) {
      if (isShareCancellation(error)) {
        return { shared: false, method: 'system', cancelled: true };
      }
      console.warn('[claim-links] native Share.share failed:', redactClaimUrl(String(error)));
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ title: caption, text: fullMessage, url: payload.url });
      return { shared: true, method: 'system' };
    } catch (error) {
      console.warn('[claim-links] navigator.share failed:', redactClaimUrl(String(error)));
    }
  }

  const copied = await copyText(payload.url);
  return { shared: copied, method: 'copy-fallback' };
}
