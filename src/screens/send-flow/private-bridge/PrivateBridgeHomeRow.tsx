import React from 'react';

import { useTranslation } from 'react-i18next';

import { ReactComponent as ChevronRightIcon } from 'app/icons/v2/chevron-right-lucide.svg';
import { CardButton } from 'components/ui/Card';
import { ProgressMeter } from 'components/ui/ProgressMeter';

import { LoafDisc } from './Loaf';
import { durationText } from './words';

/** `failed`: the release did not go out, and the user can take the money back. `returning`: the take-back runs. */
export type PrivateBridgeRowState = 'waiting' | 'sending' | 'failed' | 'returning';

export interface PrivateBridgeHomeRowProps {
  state: PrivateBridgeRowState;
  networkName: string;
  startedAt: number;
  releaseAt: number;
  now: number;
  /** Opens the page of this private bridge. */
  onClick: () => void;
  className?: string;
}

/** The Home row of an open private bridge: the loaf, the time that is left and a bar. The whole row is one button. */
export const PrivateBridgeHomeRow: React.FC<PrivateBridgeHomeRowProps> = ({
  state,
  networkName,
  startedAt,
  releaseAt,
  now,
  onClick,
  className
}) => {
  const { t } = useTranslation();
  const line = () => {
    switch (state) {
      case 'waiting':
        return t('privateBridgeTimeLeft', { time: durationText(t, releaseAt - now) });
      case 'sending':
        return t('privateBridgeSending');
      case 'returning':
        return t('privateBridgeTakingBack');
      case 'failed':
        return t('privateBridgeRowFailed');
    }
  };
  return (
    <CardButton
      surface="outline"
      padding="row"
      onClick={onClick}
      data-state={state}
      data-testid="private-bridge-home-row"
      className={className}
    >
      <span className="flex w-full items-center gap-3">
        <LoafDisc className="size-10" loafClassName="w-6" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-row-title text-ink">
            {t('privateBridgeTo', { network: networkName })}
          </span>
          <span className="block text-caption text-muted tabular-nums">{line()}</span>
          {(state === 'waiting' || state === 'sending') && (
            <ProgressMeter
              value={now - startedAt}
              max={releaseAt - startedAt}
              aria-label={t('privateBridgeWait')}
              className="mt-2 h-1 bg-fill-pressed"
              barClassName="bg-accent-send"
            />
          )}
        </span>
        <ChevronRightIcon aria-hidden="true" className="h-5 w-5 shrink-0 stroke-muted" />
      </span>
    </CardButton>
  );
};
