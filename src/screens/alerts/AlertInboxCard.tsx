import React, { FC } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant, Card, Pill, TextAction } from 'components/ui';
import { sanitizeAlertRoute } from 'lib/alerts/deep-link';
import type { AlertInboxItem } from 'lib/alerts/types';
import { navigate } from 'lib/woozie';

import { formatAlertTimestamp } from './alert-formatting';

export interface AlertInboxCardProps {
  item: AlertInboxItem;
  onMarkRead: (id: string) => void;
  onSnoozeRule?: (ruleId: string, ruleArmRev?: number) => void;
}

export const AlertInboxCard: FC<AlertInboxCardProps> = ({ item, onMarkRead, onSnoozeRule }) => {
  const { t } = useTranslation();
  const isUnread = typeof item.readAt !== 'number';
  const safeRoute = sanitizeAlertRoute(item.route);

  const severityTone = item.severity === 'urgent' ? 'negative' : item.severity === 'caution' ? 'warning' : 'neutral';

  const categoryLabel =
    item.category === 'prices'
      ? t('alertsCategoryPrices')
      : item.category === 'perps'
        ? t('alertsCategoryPerps')
        : item.category === 'predictions'
          ? t('alertsCategoryPredictions')
          : t('alertsCategoryWallet');

  const handleOpenPrimary = (route: string) => {
    onMarkRead(item.id);
    navigate(sanitizeAlertRoute(route));
  };

  const primaryLabel = item.primaryAction
    ? t(item.primaryAction.labelKey, { defaultValue: item.primaryAction.fallbackLabel })
    : null;

  return (
    <Card
      surface="fill"
      padding="none"
      data-testid={`alert-inbox-card-${item.id}`}
      className={classNames(
        'flex flex-col gap-2.5 p-3.5 border transition-colors',
        item.severity === 'urgent'
          ? 'border-negative-tint-ink/30 bg-negative-tint'
          : item.severity === 'caution'
            ? 'border-pending-tint-ink/30 bg-pending-tint'
            : 'border-hairline'
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {isUnread && (
            <>
              <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-notification" />
              <span className="sr-only">{t('alertsUnreadDotAria')}</span>
            </>
          )}
          <Pill size="xs" tone={severityTone}>
            {categoryLabel}
          </Pill>
          {item.severity === 'urgent' && (
            <Pill size="xs" tone="negative">
              {t('alertsSeverityUrgent')}
            </Pill>
          )}
          {item.severity === 'caution' && (
            <Pill size="xs" tone="warning">
              {t('alertsSeverityCaution')}
            </Pill>
          )}
        </div>
        <span className="shrink-0 text-badge text-muted tabular-nums">{formatAlertTimestamp(item.createdAt, t)}</span>
      </div>

      <button
        type="button"
        onClick={() => handleOpenPrimary(safeRoute)}
        className="flex flex-col gap-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary/40 rounded-lg"
      >
        <div className="text-row-title font-semibold text-ink">{item.detailedTitle}</div>
        <div className="text-body-sm text-muted">{item.detailedBody}</div>
      </button>

      {(item.primaryAction || (item.ruleId && onSnoozeRule)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            {item.primaryAction && primaryLabel && (
              <Button
                variant={item.severity === 'urgent' ? ButtonVariant.Primary : ButtonVariant.Secondary}
                size="sm"
                title={primaryLabel}
                data-testid={`alert-inbox-action-${item.id}`}
                onClick={() => handleOpenPrimary(item.primaryAction!.route)}
              />
            )}
          </div>
          {item.ruleId && onSnoozeRule && (
            <TextAction
              data-testid={`alert-inbox-snooze-${item.id}`}
              onClick={() => {
                onMarkRead(item.id);
                onSnoozeRule(item.ruleId!, item.ruleArmRev);
              }}
            >
              {t('alertsSnooze24h')}
            </TextAction>
          )}
        </div>
      )}
    </Card>
  );
};
