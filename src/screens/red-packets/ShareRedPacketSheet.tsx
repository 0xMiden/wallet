import React, { FC, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { QRCode } from 'components/QRCode';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Notice } from 'components/ui/Notice';
import { TokenAmount } from 'components/ui/TokenAmount';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import {
  type RedPacketShareAvailability,
  type RedPacketShareChannel,
  detectAvailableShareChannels,
  shareRedPacket
} from 'lib/miden/claim-links/share';
import type { ClaimPacketMode } from 'lib/miden/claim-links/types';
import { snapshotRedPacketCopyFailure, type UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { RedPacketOpening } from './RedPacketOpening';

export interface ShareRedPacketSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packId?: string;
  shareUrls: readonly string[];
  mode: ClaimPacketMode;
  amount?: bigint;
  slotAmounts?: readonly bigint[];
  availableSlotIndices?: readonly number[];
  decimals?: number;
  amountDisplay?: string;
  symbol?: string;
  memo?: string;
  slotCount?: number;
}

const DEFAULT_AVAILABILITY: RedPacketShareAvailability = {
  imessage: false,
  telegram: true,
  whatsapp: true,
  signal: true,
  system: false,
  copy: true,
  qr: true
};

function redPacketCopyDiagnostics(
  method: RedPacketShareChannel | 'copy-fallback' | 'system-fallback',
  copyFailure?: ReturnType<typeof snapshotRedPacketCopyFailure>
): UiEvidenceInput {
  const copyMethod = method === 'copy' ? 'copy' : method === 'copy-fallback' ? 'copy_fallback' : 'unavailable';
  return {
    kind: 'red_packet_copy_failed',
    copyMethod,
    copyFailureReason: copyFailure?.copyFailureReason ?? 'unavailable',
    documentFocused: copyFailure?.documentFocused ?? 'unavailable'
  };
}

export const ShareRedPacketSheet: FC<ShareRedPacketSheetProps> = ({
  open,
  onOpenChange,
  packId,
  shareUrls,
  mode,
  amount,
  slotAmounts,
  availableSlotIndices,
  decimals,
  amountDisplay,
  symbol,
  memo,
  slotCount
}) => {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showQr, setShowQr] = useState(false);
  const [feedback, setFeedback] = useState<{
    slotIndex: number;
    message: string;
    errorId?: UserErrorId;
    errorDiagnostics?: UiEvidenceInput;
  } | null>(null);
  const [sharingChannel, setSharingChannel] = useState<RedPacketShareChannel | null>(null);
  const shareRequest = useRef<symbol>();

  useEffect(() => {
    setSelectedIndex(0);
    setShowQr(false);
    setFeedback(null);
    setSharingChannel(null);
    return () => {
      shareRequest.current = undefined;
    };
  }, [open, shareUrls]);

  const availability = useMemo(() => (open ? detectAvailableShareChannels() : DEFAULT_AVAILABILITY), [open]);

  const slotIndices = shareUrls.flatMap((url, index) =>
    url && (!availableSlotIndices || availableSlotIndices.includes(index)) ? [index] : []
  );
  const activeIndex = slotIndices.includes(selectedIndex) ? selectedIndex : (slotIndices[0] ?? -1);
  const activeUrl = shareUrls[activeIndex] ?? '';
  const activeAmount = mode === 'individual' ? slotAmounts?.[activeIndex] : amount;
  const fallbackAmountDisplay = mode === 'group' ? amountDisplay : undefined;
  const safeMemo = useMemo(() => sanitizeClaimMemo(memo), [memo]);
  const formattedAmountDisplay = useMemo(
    () =>
      activeAmount !== undefined && decimals !== undefined
        ? formatAmountDisplay(activeAmount, { decimals })
        : fallbackAmountDisplay,
    [activeAmount, decimals, fallbackAmountDisplay]
  );

  const handleShare = async (channel: RedPacketShareChannel) => {
    if (!activeUrl || shareRequest.current) return;
    if (channel === 'qr') {
      setShowQr(prev => !prev);
      return;
    }
    const request = Symbol();
    shareRequest.current = request;
    setSharingChannel(channel);
    setFeedback(null);
    const fail = (
      method: RedPacketShareChannel | 'copy-fallback' | 'system-fallback',
      copyFailure?: ReturnType<typeof snapshotRedPacketCopyFailure>
    ) => {
      if (shareRequest.current !== request) return;
      const errorId =
        method === 'imessage-card'
          ? 'redPacketsIMessageCardFailed'
          : method === 'copy' || method === 'copy-fallback'
            ? 'redPacketsCopyFailed'
            : 'redPacketsShareFailed';
      const errorDiagnostics =
        errorId === 'redPacketsCopyFailed' ? redPacketCopyDiagnostics(method, copyFailure) : undefined;
      setFeedback({ slotIndex: activeIndex, message: t(errorId), errorId, errorDiagnostics });
    };
    try {
      const res = await shareRedPacket(channel, {
        url: activeUrl,
        packId,
        slotIndex: activeIndex,
        amountDisplay: formattedAmountDisplay,
        symbol,
        memo: safeMemo,
        slotCount,
        mode
      });
      if (shareRequest.current !== request) return;
      if (res.method === 'imessage-card') {
        if (res.staged) {
          setFeedback({ slotIndex: activeIndex, message: t('redPacketsIMessageCardReady') });
        } else {
          fail(res.method);
        }
        return;
      }
      if (res.cancelled) return;
      if (!res.shared) {
        fail(
          res.method,
          res.method === 'copy' || res.method === 'copy-fallback' ? snapshotRedPacketCopyFailure(res) : undefined
        );
      } else if (res.method === 'copy' || res.method === 'copy-fallback') {
        setFeedback({ slotIndex: activeIndex, message: t('redPacketsLinkCopied') });
      } else if (res.method === 'system' || res.method === 'system-fallback') {
        setFeedback({ slotIndex: activeIndex, message: t('redPacketsShareOpened') });
      } else {
        setFeedback({ slotIndex: activeIndex, message: t('redPacketsMessengerOpened') });
      }
    } catch {
      fail(channel);
    } finally {
      if (shareRequest.current === request) {
        shareRequest.current = undefined;
        setSharingChannel(null);
      }
    }
  };

  const headline =
    activeAmount !== undefined && decimals !== undefined ? (
      <TokenAmount amount={activeAmount} decimals={decimals} symbol={symbol} />
    ) : formattedAmountDisplay && symbol ? (
      `${formattedAmountDisplay} ${symbol}`
    ) : (
      t('redPacketsSealedGiftFallback')
    );

  const primaryChannel = availability.imessage ? 'imessage-card' : availability.system ? 'system' : 'copy';
  const channels: { id: RedPacketShareChannel; label: string; visible: boolean; icon: IconName }[] = [
    {
      id: 'imessage-card',
      label: t('redPacketsStageIMessageCard'),
      visible: availability.imessage,
      icon: IconName.Share
    },
    { id: 'imessage', label: t('redPacketsSendIMessageLink'), visible: availability.imessage, icon: IconName.Send },
    { id: 'telegram', label: t('redPacketsShareTelegram'), visible: availability.telegram, icon: IconName.Send },
    { id: 'whatsapp', label: t('redPacketsShareWhatsApp'), visible: availability.whatsapp, icon: IconName.Globe },
    { id: 'signal', label: t('redPacketsShareSignal'), visible: availability.signal, icon: IconName.Lock },
    { id: 'copy', label: t('redPacketsShareCopy'), visible: availability.copy, icon: IconName.Copy },
    { id: 'qr', label: t('redPacketsShareQr'), visible: availability.qr, icon: IconName.QrScan },
    {
      id: 'system',
      label: t(primaryChannel === 'system' ? 'redPacketsShareButton' : 'redPacketsShareSystem'),
      visible: availability.system,
      icon: IconName.Share
    }
  ];
  const visibleChannels = channels.filter(channel => channel.visible);
  const primaryIndex = visibleChannels.findIndex(channel => channel.id === primaryChannel);
  if (primaryIndex > 0) visibleChannels.unshift(...visibleChannels.splice(primaryIndex, 1));
  const activeFeedback = feedback?.slotIndex === activeIndex ? feedback : null;
  const wholePacket = mode === 'group' && slotCount !== undefined && slotCount > 1;

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="red-packet-share">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('redPacketsShareTitle')}</DrawerTitle>
        </DrawerHeader>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-4 pb-6">
          <div className="red-packet-paper flex items-center gap-3 rounded-2xl border border-pure-white/25 p-3 text-pure-white shadow-sm">
            <RedPacketOpening open={false} busy={false} compact />
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <div className="text-caption-heading font-semibold text-pure-white/85">
                {wholePacket
                  ? t('redPacketsGroupSlotsSummary', { count: slotCount })
                  : t(mode === 'individual' ? 'redPacketsModeIndividual' : 'redPacketsModeGroup')}
              </div>
              <div className="mt-0.5 text-title-page font-extrabold text-pure-white">{headline}</div>
              {wholePacket && formattedAmountDisplay && (symbol || activeAmount !== undefined) && (
                <div className="text-caption text-pure-white/85">{t('redPacketsPacketTotal')}</div>
              )}
              {safeMemo && <div className="mt-1 text-caption italic text-pure-white/90">{`"${safeMemo}"`}</div>}
            </div>
          </div>

          {shareUrls.length > 1 && slotIndices.length > 0 && (
            <label className="flex flex-col gap-1.5" data-testid="share-slot-picker">
              <span className="text-caption-heading font-medium text-muted">{t('redPacketsSelectGiftLink')}</span>
              <select
                value={activeIndex}
                disabled={sharingChannel !== null}
                onChange={event => {
                  setSelectedIndex(Number(event.target.value));
                  setFeedback(null);
                }}
                className="min-h-11 rounded-xl border border-hairline bg-page px-3 py-2 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
              >
                {slotIndices.map(index => (
                  <option key={index} value={index}>
                    {t('redPacketsGiftNumber', { index: index + 1 })}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div role="status" className="sr-only">
            {!activeFeedback?.errorId && activeFeedback?.message}
          </div>
          {activeFeedback && (
            <Notice
              tone={activeFeedback.errorId ? 'negative' : 'positive'}
              role={activeFeedback.errorId ? 'alert' : 'note'}
              errorId={activeFeedback.errorId}
              errorDiagnostics={activeFeedback.errorDiagnostics}
              data-testid="share-feedback"
            >
              {activeFeedback.message}
            </Notice>
          )}

          <div className="grid grid-cols-2 gap-2">
            {visibleChannels.map(c => (
              <Button
                key={c.id}
                type="button"
                size="sm"
                accent="packet"
                variant={c.id === primaryChannel ? ButtonVariant.Primary : ButtonVariant.Secondary}
                data-testid={`share-channel-${c.id}`}
                aria-expanded={c.id === 'qr' ? showQr : undefined}
                isLoading={sharingChannel === c.id}
                disabled={sharingChannel !== null || !activeUrl}
                onClick={() => void handleShare(c.id)}
                className={
                  c.id === primaryChannel || c.id === 'imessage'
                    ? 'col-span-2 h-auto min-h-11 gap-2 rounded-xl px-3 py-2'
                    : 'min-h-11 justify-start gap-2 rounded-xl px-3'
                }
              >
                <Icon
                  name={c.icon}
                  size="xs"
                  fill={c.icon === IconName.Copy ? 'none' : 'currentColor'}
                  aria-hidden="true"
                />
                <span className={c.id === primaryChannel || c.id === 'imessage' ? 'min-w-0' : 'truncate'}>
                  {c.label}
                </span>
              </Button>
            ))}
          </div>

          {showQr && activeUrl && (
            <div
              data-testid="share-qr-panel"
              className="flex flex-col items-center gap-2 rounded-2xl border border-hairline bg-page p-4"
            >
              <QRCode key={activeIndex} address={activeUrl} size={184} palette="orange" payload="plain" sensitive />
              <div className="text-caption text-muted">{t('redPacketsQrHint')}</div>
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
};
