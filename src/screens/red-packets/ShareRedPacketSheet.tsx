import React, { FC, useEffect, useMemo, useState } from 'react';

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
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

export interface ShareRedPacketSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packId?: string;
  shareUrls: readonly string[];
  mode: ClaimPacketMode;
  amount?: bigint;
  slotAmounts?: readonly bigint[];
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

export const ShareRedPacketSheet: FC<ShareRedPacketSheetProps> = ({
  open,
  onOpenChange,
  packId,
  shareUrls,
  mode,
  amount,
  slotAmounts,
  decimals,
  amountDisplay,
  symbol,
  memo,
  slotCount
}) => {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showQr, setShowQr] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [sharingChannel, setSharingChannel] = useState<RedPacketShareChannel | null>(null);

  useEffect(() => {
    setSelectedIndex(0);
    setShowQr(false);
    setFeedback(null);
  }, [open, shareUrls]);

  const availability = useMemo(() => (open ? detectAvailableShareChannels() : DEFAULT_AVAILABILITY), [open]);

  const activeIndex = shareUrls[selectedIndex] === undefined ? 0 : selectedIndex;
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
    if (!activeUrl) return;
    if (channel === 'qr') {
      setShowQr(prev => !prev);
      return;
    }
    setSharingChannel(channel);
    setFeedback(null);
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
      if (res.shared) {
        setFeedback(
          res.method === 'copy' || res.method === 'copy-fallback'
            ? t('redPacketsLinkCopied')
            : t('redPacketsShareOpened')
        );
      } else if (!res.cancelled) {
        setFeedback(t('redPacketsShareFailed'));
      }
    } finally {
      setSharingChannel(null);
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

  const channels: { id: RedPacketShareChannel; label: string; visible: boolean; icon: IconName }[] = [
    { id: 'imessage', label: t('redPacketsShareIMessage'), visible: availability.imessage, icon: IconName.Share },
    { id: 'telegram', label: t('redPacketsShareTelegram'), visible: availability.telegram, icon: IconName.Send },
    { id: 'whatsapp', label: t('redPacketsShareWhatsApp'), visible: availability.whatsapp, icon: IconName.Globe },
    { id: 'signal', label: t('redPacketsShareSignal'), visible: availability.signal, icon: IconName.Lock },
    { id: 'copy', label: t('redPacketsShareCopy'), visible: availability.copy, icon: IconName.Copy },
    { id: 'qr', label: t('redPacketsShareQr'), visible: availability.qr, icon: IconName.QrScan },
    { id: 'system', label: t('redPacketsShareSystem'), visible: availability.system, icon: IconName.Share }
  ];

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="red-packet-share">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('redPacketsShareTitle')}</DrawerTitle>
        </DrawerHeader>

        <div className="flex flex-col gap-4 overflow-y-auto px-4 pb-6">
          <div className="rounded-2xl border border-accent-primary/25 bg-accent-tint/50 p-4 text-center">
            <div className="text-caption-heading font-semibold uppercase tracking-wide text-accent-tint-ink">
              {mode === 'individual' ? t('redPacketsModeIndividual') : t('redPacketsModeGroup')}
            </div>
            <div className="mt-1 font-heading text-2xl font-extrabold text-ink">{headline}</div>
            {safeMemo && <div className="mt-1 text-caption italic text-muted">{`"${safeMemo}"`}</div>}
          </div>

          {shareUrls.length > 1 && (
            <div className="flex flex-col gap-1.5" data-testid="share-slot-picker">
              <div className="text-caption-heading font-medium text-muted">{t('redPacketsSelectGiftLink')}</div>
              <div className="flex flex-wrap gap-1.5">
                {shareUrls.map((_, idx) => (
                  <button
                    key={idx}
                    type="button"
                    data-testid={`share-slot-${idx}`}
                    onClick={() => setSelectedIndex(idx)}
                    className={`rounded-full px-3 py-1 text-caption font-semibold transition-colors ${
                      activeIndex === idx
                        ? 'bg-accent-primary text-pure-white'
                        : 'bg-fill text-ink hover:bg-fill-pressed'
                    }`}
                  >
                    {t('redPacketsGiftNumber', { index: idx + 1 })}
                  </button>
                ))}
              </div>
            </div>
          )}

          {showQr && activeUrl && (
            <div
              data-testid="share-qr-panel"
              className="flex flex-col items-center gap-2 rounded-2xl border border-hairline bg-page p-4"
            >
              <QRCode address={activeUrl} size={184} palette="orange" payload="plain" />
              <div className="text-caption text-muted">{t('redPacketsQrHint')}</div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            {channels
              .filter(c => c.visible)
              .map(c => (
                <Button
                  key={c.id}
                  type="button"
                  size="sm"
                  variant={c.id === 'imessage' ? ButtonVariant.Primary : ButtonVariant.Secondary}
                  data-testid={`share-channel-${c.id}`}
                  disabled={sharingChannel !== null || !activeUrl}
                  onClick={() => void handleShare(c.id)}
                  className="justify-start gap-2 rounded-xl px-3"
                >
                  <Icon name={c.icon} size="xs" />
                  <span className="truncate">{c.label}</span>
                </Button>
              ))}
          </div>

          {feedback && (
            <Notice tone="positive" role="status" data-testid="share-feedback">
              {feedback}
            </Notice>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
};
