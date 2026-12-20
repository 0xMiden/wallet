import React, { HTMLAttributes } from 'react';

import classNames from 'clsx';

import { Icon, IconName } from 'app/icons/v2';

export enum AlertVariant {
  Info = 'info',
  Warning = 'warning',
  Error = 'error',
  Success = 'success'
}

export interface AlertProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  variant: AlertVariant;
  title?: string | React.ReactNode;
  canDismiss?: boolean;
  className?: string;
}

const propsPerVariant = {
  [AlertVariant.Info]: {
    icon: IconName.InformationFill,
    color: 'var(--ds-accent-tint-ink)',
    backgroundColor: 'bg-accent-tint text-accent-tint-ink'
  },
  [AlertVariant.Warning]: {
    icon: IconName.WarningFill,
    color: 'var(--ds-pending-tint-ink)',
    backgroundColor: 'bg-pending-tint text-pending-tint-ink'
  },
  [AlertVariant.Error]: {
    icon: IconName.CloseCircleFill,
    color: 'var(--ds-negative-tint-ink)',
    backgroundColor: 'bg-negative-tint text-negative-tint-ink'
  },
  [AlertVariant.Success]: {
    icon: IconName.CheckboxCircleFill,
    color: 'var(--ds-positive-tint-ink)',
    backgroundColor: 'bg-positive-tint text-positive-tint-ink'
  }
};

export const Alert: React.FC<AlertProps> = ({
  className,
  variant = AlertVariant.Info,
  title = 'Alert Title',
  canDismiss = false
}) => {
  const iconName = propsPerVariant[variant].icon;
  const iconColor = propsPerVariant[variant].color;
  /* c8 ignore next -- title has default param, never falsy */
  const Title = title || 'Alert Title';

  return (
    <div className={classNames(propsPerVariant[variant].backgroundColor, 'rounded-2xl relative', className)}>
      <div className="flex flex-row items-center gap-2 p-4">
        {/* style.color drives currentColor-based icons; fill covers icons without path-level fills */}
        <Icon name={iconName} fill={iconColor} style={{ color: iconColor }} size="sm" />
        <span className="flex-1 text-xs">{Title}</span>
      </div>

      {canDismiss && (
        <button type="button" className="absolute -top-1 -right-3 bg-fill text-ink rounded-full shadow">
          <Icon name={IconName.Close} fill="currentColor" size="sm" />
        </button>
      )}
    </div>
  );
};
