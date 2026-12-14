import React, { FC, useEffect, useRef, useState } from 'react';

import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant, Toggle } from 'components/ui';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { isMobile } from 'lib/platform';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { formatLeverageBadge, formatSignedPct, formatSignedUsd } from './formatters';

export interface PnLShareCardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  coin: string;
  isLong: boolean;
  leverage: number;
  entryPx: string;
  markPx: string;
  roePct: number;
  unrealizedPnlUsd: string;
}

const CARD_WIDTH = 640;
const CARD_HEIGHT = 360;

function readCssToken(name: string, fallback: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/**
 * Pure Canvas2D PnL share card generator with dollar-amount privacy redaction enabled by default.
 * Never loads external fonts/images or `html2canvas` so referrer/tracker leaks are impossible.
 */
export const PnLShareCard: FC<PnLShareCardProps> = ({
  open,
  onOpenChange,
  coin,
  isLong,
  leverage,
  entryPx,
  markPx,
  roePct,
  unrealizedPnlUsd
}) => {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [showDollar, setShowDollar] = useState(false);
  const [copied, setCopied] = useState(false);

  const sideText = isLong ? t('perpsLong') : t('perpsShort');
  const roiLine = formatSignedPct(roePct, 1);
  const dollarLine = formatSignedUsd(unrealizedPnlUsd);

  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const bgStart = readCssToken('--perps-share-bg-start', '#0f2023');
    const bgEnd = readCssToken('--perps-share-bg-end', '#1a383c');
    const borderColor = readCssToken('--perps-share-border', 'rgba(148, 196, 202, 0.25)');
    const accentColor = readCssToken('--perps-share-accent', '#94c4ca');
    const textColor = readCssToken('--perps-share-text', '#ffffff');
    const subtextColor = readCssToken('--perps-share-subtext', '#e2f1f3');
    const mutedColor = readCssToken('--perps-share-muted', '#9db5b8');
    const positiveColor = readCssToken('--perps-share-positive', '#3ad28a');
    const negativeColor = readCssToken('--perps-share-negative', '#ff6b6b');

    ctx.clearRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
    const grad = ctx.createLinearGradient(0, 0, CARD_WIDTH, CARD_HEIGHT);
    grad.addColorStop(0, bgStart);
    grad.addColorStop(1, bgEnd);
    ctx.fillStyle = grad as unknown as string;
    ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(16, 16, CARD_WIDTH - 32, CARD_HEIGHT - 32, 24);
    }
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = accentColor;
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('Miden Wallet · Perps', 40, 58);

    ctx.fillStyle = textColor;
    ctx.font = 'bold 30px sans-serif';
    ctx.fillText(`${coin}-USD · ${sideText} ${formatLeverageBadge(leverage)}`, 40, 110);

    ctx.fillStyle = roePct >= 0 ? positiveColor : negativeColor;
    ctx.font = 'bold 64px sans-serif';
    ctx.fillText(roiLine, 40, 195);

    if (showDollar) {
      ctx.fillStyle = subtextColor;
      ctx.font = 'bold 28px sans-serif';
      ctx.fillText(dollarLine, 40, 240);
    }

    ctx.fillStyle = mutedColor;
    ctx.font = '18px sans-serif';
    ctx.fillText(
      `${t('perpsEntryPriceLabel')}: ${formatUsdDisplay(entryPx)}   ·   ${t('perpsMarkPrice')}: ${formatUsdDisplay(markPx)}`,
      40,
      306
    );
  }, [coin, dollarLine, entryPx, leverage, markPx, open, roePct, roiLine, showDollar, sideText, t]);

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL('image/png');
    if (isMobile()) {
      const base64Data = url.split(',')[1] ?? '';
      if (!base64Data) return;
      const fileName = `${coin.toLowerCase()}-perps-pnl.png`;
      void Filesystem.writeFile({
        path: fileName,
        data: base64Data,
        directory: Directory.Cache
      })
        .then(({ uri }) =>
          Share.share({
            title: fileName,
            files: [uri],
            dialogTitle: t('perpsShareDownloadCta')
          })
        )
        .catch(() => {
          // Ignore share sheet cancellation or filesystem errors gracefully
        });
      return;
    }
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${coin.toLowerCase()}-perps-pnl.png`;
    anchor.click();
  };

  const handleCopy = async () => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      handleDownload();
      return;
    }
    await new Promise<void>(resolve => {
      canvas.toBlob(async blob => {
        if (blob) {
          try {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            // Ignore clipboard permission failure gracefully
          }
        }
        resolve();
      }, 'image/png');
    });
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="perps-pnl-share">
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{t('perpsShareModalTitle')}</DrawerTitle>
        </DrawerHeader>
        <div className="flex flex-col gap-4 px-4 pb-6">
          <canvas
            ref={canvasRef}
            width={CARD_WIDTH}
            height={CARD_HEIGHT}
            data-testid="perps-pnl-canvas"
            className="w-full rounded-2xl border border-hairline"
          />

          <div className="flex items-center justify-between rounded-2xl border border-hairline bg-fill px-3 py-2.5">
            <span className="text-body-sm text-ink">{t('perpsShareShowDollarLabel')}</span>
            <Toggle
              checked={showDollar}
              onCheckedChange={setShowDollar}
              accent="perps"
              aria-label={t('perpsShareShowDollarLabel')}
              data-testid="perps-pnl-show-dollar-toggle"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Button
              variant={ButtonVariant.Secondary}
              title={copied ? t('perpsShareCopied') : t('perpsShareCopyCta')}
              data-testid="perps-pnl-copy"
              onClick={() => void handleCopy()}
            />
            <Button
              accent="perps"
              title={t('perpsShareDownloadCta')}
              data-testid="perps-pnl-download"
              onClick={handleDownload}
            />
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
