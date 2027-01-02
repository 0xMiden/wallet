import { registerPlugin } from '@capacitor/core';
import { Share } from '@capacitor/share';

import { isIOS, isMobile } from 'lib/platform';
import {
  classifyRedPacketCopyFailureReason,
  type RedPacketCopyFailureReason,
  type RedPacketDocumentFocused
} from 'lib/telemetry/ui-producer-diagnostics';
import { writeSecretToClipboard } from 'lib/ui/secret-clipboard';

import { parseClaimLinkUrl, sanitizeClaimMemo } from './payload';
import type { ClaimPacketMode } from './types';

type RedPacketLinkShareChannel = 'imessage' | 'telegram' | 'whatsapp' | 'signal' | 'system' | 'copy' | 'qr';
export type RedPacketShareChannel = RedPacketLinkShareChannel | 'imessage-card';

type RedPacketShareMethod = RedPacketLinkShareChannel | 'copy-fallback' | 'system-fallback';

type RedPacketShareResult =
  | { method: 'imessage-card'; staged: boolean }
  | {
      method: RedPacketShareMethod;
      shared: boolean;
      cancelled?: boolean;
      copyFailureReason?: RedPacketCopyFailureReason;
      documentFocused?: RedPacketDocumentFocused;
    };

export type NativeMessengerChannel = 'imessage' | 'telegram' | 'whatsapp' | 'signal';

export interface MessengerSharePlugin {
  shareToMessenger(options: {
    channel: NativeMessengerChannel;
    url: string;
    text: string;
  }): Promise<{ opened: boolean; busy?: boolean; cancelled?: boolean }>;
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

let shelfGeneration = 0;
let shelfClearInFlight: Promise<void> | undefined;
const shelfStagesInFlight = new Set<Promise<unknown>>();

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
  if (!checkIsIOS() || shelfClearInFlight) return false;
  const generation = shelfGeneration;
  try {
    const staging = RedPacketBridge.stagePacket({
      packId: payload.packId,
      shareUrl: payload.url,
      slotIndex: payload.slotIndex,
      amountDisplay: payload.amountDisplay,
      symbol: payload.symbol,
      memo: sanitizeClaimMemo(payload.memo)
    });
    shelfStagesInFlight.add(staging);
    const res = await staging.finally(() => {
      shelfStagesInFlight.delete(staging);
    });
    return generation === shelfGeneration && Boolean(res?.staged);
  } catch {
    console.warn('[claim-links] stagePacketForIMessage failed');
    return false;
  }
}

/** Wipes App Group staged iMessage Red Packet summaries on wallet lock or reset. */
export async function clearStagedIMessagePackets(): Promise<void> {
  if (!checkIsIOS()) return;
  if (shelfClearInFlight) return shelfClearInFlight;
  shelfGeneration += 1;
  // A native write may complete even if its reply fails.
  const clearing = Promise.allSettled(shelfStagesInFlight)
    .then(() => RedPacketBridge.clearStagedPackets())
    .then(result => {
      if (!result?.cleared) throw new Error('Red Packet shelf is still active');
    })
    .catch(() => {
      throw new Error('Could not clear the Messages Red Packet shelf');
    })
    .finally(() => {
      shelfClearInFlight = undefined;
    });
  shelfClearInFlight = clearing;
  return clearing;
}

/** Unstages a specific pack from iOS App Group storage once all slots are terminal. */
export async function unstageIMessagePacket(packId: string): Promise<boolean> {
  if (!checkIsIOS() || !packId) return true;
  try {
    return Boolean((await RedPacketBridge.unstagePacket({ packId }))?.unstaged);
  } catch {
    console.warn('[claim-links] unstageIMessagePacket failed');
    return false;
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
}

function resolveAmountHeadline(input: Pick<RedPacketSharePayload, 'url' | 'amountDisplay' | 'symbol' | 'mode'>): {
  amountDisplay?: string;
  symbol?: string;
} {
  if (input.mode === 'individual' && !input.amountDisplay) return {};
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

/** Resolves available Level-1 sharing channels for the current platform. */
export function detectAvailableShareChannels(): RedPacketShareAvailability {
  const mobile = isMobile();
  const ios = isIOS();
  const canNavigatorShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return {
    imessage: ios,
    telegram: mobile,
    whatsapp: mobile,
    signal: mobile,
    system: mobile || canNavigatorShare,
    copy: true,
    qr: true
  };
}

function isShareCancellation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name === 'AbortError' || err.code === 'ERR_CANCELED') return true;
  if (typeof err.message === 'string') {
    return /\b(?:share\s+)?cancel(?:l)?ed\b|\babort(?:ed)?\b/i.test(err.message);
  }
  return false;
}

async function tryNativeShareSheet(
  title: string,
  text: string,
  url: string
): Promise<'shared' | 'cancelled' | 'unavailable'> {
  if (!isMobile()) return 'unavailable';
  try {
    await Share.share({
      title,
      text,
      url,
      dialogTitle: title
    });
    return 'shared';
  } catch (error) {
    if (isShareCancellation(error)) return 'cancelled';
    console.warn('[claim-links] native Share.share failed');
    return 'unavailable';
  }
}

async function tryNavigatorShare(
  title: string,
  text: string,
  url: string
): Promise<'shared' | 'cancelled' | 'unavailable'> {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
    return 'unavailable';
  }
  try {
    await navigator.share({ title, text, url });
    return 'shared';
  } catch (error) {
    if (isShareCancellation(error)) return 'cancelled';
    console.warn('[claim-links] navigator.share failed');
    return 'unavailable';
  }
}

type CopyTextResult =
  | { ok: true }
  | { ok: false; copyFailureReason: RedPacketCopyFailureReason; documentFocused: RedPacketDocumentFocused };

function readDocumentFocused(): RedPacketDocumentFocused {
  try {
    if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return 'unavailable';
    return document.hasFocus() ? 'yes' : 'no';
  } catch {
    return 'unavailable';
  }
}

function finishCopy(method: 'copy' | 'copy-fallback', copy: CopyTextResult): RedPacketShareResult {
  if (copy.ok) return { shared: true, method };
  return {
    shared: false,
    method,
    copyFailureReason: copy.copyFailureReason,
    documentFocused: copy.documentFocused
  };
}

async function copyText(value: string): Promise<CopyTextResult> {
  if (isMobile()) {
    try {
      await writeSecretToClipboard(value);
      return { ok: true };
    } catch {
      console.warn('[claim-links] native clipboard failed');
      return { ok: false, copyFailureReason: 'native_failed', documentFocused: readDocumentFocused() };
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return { ok: true };
    } catch (error) {
      console.warn('[claim-links] web clipboard failed');
      return {
        ok: false,
        copyFailureReason: classifyRedPacketCopyFailureReason(error),
        documentFocused: readDocumentFocused()
      };
    }
  }
  return { ok: false, copyFailureReason: 'clipboard_api_unavailable', documentFocused: readDocumentFocused() };
}

/**
 * Prepares a card for the iMessage extension or shares the claim link. Logs contain only fixed diagnostics.
 */
export async function shareRedPacket(
  channel: RedPacketShareChannel,
  payload: RedPacketSharePayload
): Promise<RedPacketShareResult> {
  if (channel === 'imessage-card') {
    return { method: channel, staged: await stagePacketForIMessage(payload) };
  }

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
    return finishCopy('copy', await copyText(payload.url));
  }

  if (channel === 'imessage' && (!checkIsIOS() || shelfClearInFlight)) {
    return { shared: false, method: 'imessage' };
  }

  if (channel === 'imessage' || channel === 'telegram' || channel === 'whatsapp' || channel === 'signal') {
    if (isMobile() && !(channel === 'signal' && checkIsIOS())) {
      try {
        const res = await MessengerShare.shareToMessenger({
          channel,
          url: payload.url,
          text: memoCaption
        });
        if (res.busy) return { shared: false, method: channel };
        if (res.cancelled) return { shared: false, method: channel, cancelled: true };
        if (res.opened) {
          return { shared: true, method: channel };
        }
      } catch {
        console.warn('[claim-links] native shareToMessenger failed');
      }
    }

    if (channel === 'imessage') return { shared: false, method: channel };

    const nativeStatus = await tryNativeShareSheet(caption, memoCaption, payload.url);
    if (nativeStatus === 'shared') return { shared: true, method: 'system-fallback' };
    if (nativeStatus === 'cancelled') return { shared: false, method: channel, cancelled: true };

    const navStatus = await tryNavigatorShare(caption, fullMessage, payload.url);
    if (navStatus === 'shared') return { shared: true, method: 'system-fallback' };
    if (navStatus === 'cancelled') return { shared: false, method: channel, cancelled: true };

    return finishCopy('copy-fallback', await copyText(fullMessage));
  }

  const nativeStatus = await tryNativeShareSheet(caption, memoCaption, payload.url);
  if (nativeStatus === 'shared') return { shared: true, method: 'system' };
  if (nativeStatus === 'cancelled') return { shared: false, method: 'system', cancelled: true };

  const navStatus = await tryNavigatorShare(caption, fullMessage, payload.url);
  if (navStatus === 'shared') return { shared: true, method: 'system' };
  if (navStatus === 'cancelled') return { shared: false, method: 'system', cancelled: true };

  return finishCopy('copy-fallback', await copyText(payload.url));
}
