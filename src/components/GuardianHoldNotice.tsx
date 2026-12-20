import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { HoldCountdownNotice } from 'components/HoldCountdownNotice';
import { NoticeProps } from 'components/ui/Notice';
import { getCurrentLocale } from 'lib/i18n/core';
import { formatHoldDeadline } from 'lib/i18n/hold-deadline';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';

interface GuardianHoldNoticeProps {
  /** From `useGuardianHoldUntil`, or the row's reading of the same rule. */
  clearsAtSec: number;
  variant?: NoticeProps['variant'];
  className?: string;
}

/**
 * Why Retry is off and when it comes back (#2060). The screens around it are large, so the ticking lives here and they
 * learn only the hold's end. The wall-clock deadline is the announced line; the countdown sits outside the status role.
 * A disabled Retry never reaches the refusal `guardian_hold` counts, so this reports its own showing instead.
 */
export const GuardianHoldNotice: FC<GuardianHoldNoticeProps> = ({ clearsAtSec, variant, className }) => {
  const { t } = useTranslation();
  useUserVisibleError('guardianHoldNotice', 'notice');

  return (
    <HoldCountdownNotice
      clearsAtSec={clearsAtSec}
      variant={variant}
      className={className}
      title={t('guardianHoldNotice', { time: formatHoldDeadline(clearsAtSec, { locale: getCurrentLocale() }) })}
      data-testid="guardian-hold-notice"
      countdownTestId="guardian-hold-countdown"
    />
  );
};
