import React, { FC } from 'react';

import { Icon, IconName } from 'app/icons/v2';
import { Notice, NoticeProps } from 'components/ui/Notice';
import { formatHoldCountdown, holdSecondsLeft } from 'lib/i18n/hold-deadline';
import { useDeadlineNow } from 'lib/ui/deadline-ticker';

interface HoldCountdownNoticeProps {
  clearsAtSec: number;
  title: React.ReactNode;
  children?: React.ReactNode;
  variant?: NoticeProps['variant'];
  className?: string;
  id?: string;
  'data-testid'?: string;
  countdownTestId?: string;
}

/**
 * Shared caution notice with an Hourglass icon, announced hold title, and live wall-clock countdown
 * placed outside the status role so ticking values do not spam assistive tech.
 */
export const HoldCountdownNotice: FC<HoldCountdownNoticeProps> = ({
  clearsAtSec,
  title,
  children,
  variant,
  className,
  id,
  'data-testid': testId,
  countdownTestId
}) => {
  const nowMs = useDeadlineNow(clearsAtSec * 1000);
  const secondsLeft = holdSecondsLeft(clearsAtSec, nowMs);
  if (secondsLeft <= 0) return null;

  return (
    <Notice
      role="status"
      tone="caution"
      variant={variant}
      className={className}
      id={id}
      icon={<Icon name={IconName.Hourglass} size="sm" fill="currentColor" />}
      title={title}
      trailing={
        <time
          dateTime={`PT${secondsLeft}S`}
          className="shrink-0 text-label tabular-nums text-pending-tint-ink"
          data-testid={countdownTestId}
        >
          {formatHoldCountdown(secondsLeft)}
        </time>
      }
      data-testid={testId}
    >
      {children}
    </Notice>
  );
};
