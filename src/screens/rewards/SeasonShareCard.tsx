import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { isMobile } from 'lib/platform';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectRewardsConfig } from 'lib/remote-config/values';
import { formatCountdownParts, resolveActiveSeason } from 'lib/rewards/seasons';
import { REWARDS_TIER_BY_ID, formatRewardsTierLabel } from 'lib/rewards/tiers';
import type { RewardsPersistedState, RewardsTierId } from 'lib/rewards/types';
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { PRIVACY_MASK, TIER_VISUAL_STYLES, formatPointsMultiplier, formatRewardsPoints } from './tier-styles';

export interface SeasonShareCardRenderData {
  brandLabel: string;
  seasonLabel: string;
  tierLabel: string;
  tierId: RewardsTierId;
  pointsLabel: string;
  pointsValue: string;
  streakLabel: string;
  streakValue: string;
  multiplierLabel: string;
  multiplierValue: string;
  footerLabel: string;
}

/**
 * Pure offline Canvas2D card renderer (CSP-safe: zero external URLs or remote images).
 * Never renders wallet balances, USD volumes, addresses, tx hashes, or fee discounts.
 */
export function drawSeasonShareCard(canvas: HTMLCanvasElement, data: SeasonShareCardRenderData): void {
  const width = 720;
  const height = 420;
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const style = TIER_VISUAL_STYLES[data.tierId];
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, style.canvasGradient[0]);
  grad.addColorStop(1, style.canvasGradient[1]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Subtle decorative vector rings
  ctx.save();
  ctx.strokeStyle = style.canvasAccent;
  ctx.globalAlpha = 0.14;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(width - 90, 95, 130, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(width - 90, 95, 86, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Tier pill top-right (measured first to bound header maxWidth cleanly)
  ctx.font = '800 18px Nunito, Inter, system-ui, sans-serif';
  const pillMetrics = ctx.measureText(data.tierLabel);
  const pillW = Math.min(240, Math.max(124, Math.ceil(pillMetrics.width) + 44));
  const pillX = width - 44 - pillW;
  const pillY = 40;
  const headerMaxW = Math.max(200, pillX - 60);

  // Brand + Season header
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 26px Nunito, Inter, system-ui, sans-serif';
  ctx.fillText(data.brandLabel, 44, 62, headerMaxW);

  ctx.fillStyle = style.canvasAccent;
  ctx.font = '700 18px Inter, system-ui, sans-serif';
  ctx.fillText(data.seasonLabel, 44, 94, headerMaxW);

  ctx.fillStyle = style.canvasPillBg;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(pillX, pillY, pillW, 40, 20);
  } else {
    ctx.rect(pillX, pillY, pillW, 40);
  }
  ctx.fill();
  ctx.fillStyle = style.canvasPillInk;
  ctx.font = '800 18px Nunito, Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(data.tierLabel, pillX + pillW / 2, pillY + 27, pillW - 24);
  ctx.textAlign = 'left';

  // Primary points hero
  ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
  ctx.font = '600 18px Inter, system-ui, sans-serif';
  ctx.fillText(data.pointsLabel, 44, 178, width - 88);

  ctx.fillStyle = '#ffffff';
  ctx.font = '900 64px Nunito, Inter, system-ui, sans-serif';
  ctx.fillText(data.pointsValue, 44, 246, width - 88);

  // Streak + Multiplier bottom metrics
  ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
  ctx.font = '600 16px Inter, system-ui, sans-serif';
  ctx.fillText(data.streakLabel, 44, 318, 220);
  ctx.fillText(data.multiplierLabel, 290, 318, 380);

  ctx.fillStyle = style.canvasAccent;
  ctx.font = '800 28px Nunito, Inter, system-ui, sans-serif';
  ctx.fillText(data.streakValue, 44, 352, 220);
  ctx.fillText(data.multiplierValue, 290, 352, 380);

  // Verification footer (>= 4.5:1 contrast over dark/gold gradient endpoints)
  ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
  ctx.font = '500 15px Inter, system-ui, sans-serif';
  ctx.fillText(data.footerLabel, 44, 392, width - 88);
}

export interface SeasonShareDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: RewardsPersistedState | null;
  privacyHidden: boolean;
}

export const SeasonShareDrawer: React.FC<SeasonShareDrawerProps> = ({ open, onOpenChange, state, privacyHidden }) => {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const handleCanvasRef = useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    setCanvasEl(node);
  }, []);
  const [status, setStatus] = useState<{ tone: 'positive' | 'negative'; text: string } | null>(null);

  const tierId: RewardsTierId = state?.tierId ?? 'starter';
  const tierDef = REWARDS_TIER_BY_ID[tierId];
  const streak = state?.streak;
  const nowMs = state?.highWaterNowMs && state.highWaterNowMs > 0 ? state.highWaterNowMs : Date.now();
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: false });
  const remoteSeason = selectRewardsConfig(bridgeSnapshot)?.season;
  const season = resolveActiveSeason(nowMs, remoteSeason);
  const countdown = formatCountdownParts(Math.max(0, season.endsAt - nowMs));
  const totalPoints = state?.totalPoints ?? 0;
  const streakWeeks = streak?.currentWeeks ?? 0;
  const streakMultiplierBps = streak?.multiplierBps ?? 10_000;

  const renderData = useMemo<SeasonShareCardRenderData>(
    () => ({
      brandLabel: t('appName'),
      seasonLabel: t('rewardsShareSeasonSubtitle', { number: season.number, days: countdown.days }),
      tierLabel: formatRewardsTierLabel(tierId, t),
      tierId,
      pointsLabel: t('rewardsSeasonPointsLabel'),
      pointsValue: formatRewardsPoints(totalPoints, privacyHidden),
      streakLabel: t('rewardsStreakLabel'),
      streakValue: privacyHidden ? PRIVACY_MASK : t('rewardsWeeksShort', { count: streakWeeks }),
      multiplierLabel: t('rewardsMultiplierLabel'),
      multiplierValue: privacyHidden ? PRIVACY_MASK : formatPointsMultiplier(tierDef.tierBonusBps, streakMultiplierBps),
      footerLabel: t('rewardsShareFooter')
    }),
    [
      t,
      season.number,
      countdown.days,
      tierId,
      totalPoints,
      privacyHidden,
      streakWeeks,
      tierDef.tierBonusBps,
      streakMultiplierBps
    ]
  );

  useEffect(() => {
    if (!open || !canvasEl) return;
    drawSeasonShareCard(canvasEl, renderData);
    let cancelled = false;
    void document.fonts?.ready?.then(() => {
      if (!cancelled && open && canvasEl.isConnected) {
        drawSeasonShareCard(canvasEl, renderData);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, canvasEl, renderData]);

  useEffect(() => {
    if (!open) setStatus(null);
  }, [open]);

  const handleDownload = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawSeasonShareCard(canvas, renderData);
    const fileName = `bread-season-${season.number}-rewards.png`;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      if (isMobile()) {
        const base64Data = dataUrl.split(',')[1] ?? '';
        if (!base64Data) {
          setStatus({ tone: 'negative', text: t('rewardsShareActionFailed') });
          return;
        }
        const { uri } = await Filesystem.writeFile({
          path: fileName,
          data: base64Data,
          directory: Directory.Cache
        });
        await Share.share({
          title: fileName,
          files: [uri],
          dialogTitle: t('rewardsShareTitle')
        });
        setStatus({ tone: 'positive', text: t('rewardsShareDownloaded') });
        return;
      }
      const link = document.createElement('a');
      link.download = fileName;
      link.href = dataUrl;
      link.click();
      setStatus({ tone: 'positive', text: t('rewardsShareDownloaded') });
    } catch {
      setStatus({ tone: 'negative', text: t('rewardsShareActionFailed') });
    }
  };

  const handleCopySummary = async () => {
    const summaryText = privacyHidden
      ? t('rewardsShareSummaryMasked', {
          season: season.number,
          tier: formatRewardsTierLabel(tierId, t),
          mask: PRIVACY_MASK
        })
      : t('rewardsShareSummaryText', {
          season: season.number,
          tier: formatRewardsTierLabel(tierId, t),
          points: formatRewardsPoints(state?.totalPoints ?? 0),
          weeks: streak?.currentWeeks ?? 0
        });
    if (typeof navigator.clipboard?.writeText !== 'function') {
      setStatus({ tone: 'negative', text: t('rewardsShareActionFailed') });
      return;
    }
    try {
      await navigator.clipboard.writeText(summaryText);
      setStatus({ tone: 'positive', text: t('rewardsShareCopySummaryDone') });
    } catch {
      setStatus({ tone: 'negative', text: t('rewardsShareActionFailed') });
    }
  };

  return (
    <Drawer open={open} onOpenChange={onOpenChange} screenKey="rewards-share">
      <DrawerContent data-testid="rewards-share-drawer">
        <DrawerHeader>
          <DrawerTitle>{t('rewardsShareTitle')}</DrawerTitle>
        </DrawerHeader>
        <DrawerDescription>{t('rewardsShareSubtitle')}</DrawerDescription>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-6">
          <Card surface="fill" padding="none" className="overflow-hidden">
            <canvas
              key={privacyHidden ? 'masked' : 'visible'}
              ref={handleCanvasRef}
              width={720}
              height={420}
              aria-label={t('rewardsShareCardAria')}
              data-testid="rewards-share-canvas"
              className="block h-auto w-full"
            />
          </Card>

          {privacyHidden && (
            <Notice variant="inline" tone="caution" data-testid="rewards-share-privacy-notice">
              {t('rewardsSharePrivacyWarning')}
            </Notice>
          )}

          {status && (
            <Notice
              variant="inline"
              tone={status.tone}
              role="status"
              errorId={status.tone === 'negative' ? 'rewardsShareActionFailed' : null}
              data-testid="rewards-share-status"
            >
              {status.text}
            </Notice>
          )}

          <div className="flex gap-2.5">
            <Button
              variant={ButtonVariant.Secondary}
              onClick={() => void handleCopySummary()}
              className="flex-1"
              data-testid="rewards-share-copy-btn"
            >
              {t('rewardsShareCopyBtn')}
            </Button>
            <Button onClick={() => void handleDownload()} className="flex-1" data-testid="rewards-share-download-btn">
              {t('rewardsShareDownloadBtn')}
            </Button>
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
};
