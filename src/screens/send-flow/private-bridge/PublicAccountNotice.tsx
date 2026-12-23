import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Notice } from 'components/ui/Notice';

/** For a public account: the choice is not available, and why. */
export const PublicAccountNotice: React.FC<{ className?: string }> = ({ className }) => {
  const { t } = useTranslation();
  return (
    <Notice
      icon={<Icon name={IconName.InformationFill} size="xs" fill="currentColor" />}
      title={t('privateBridgePublicAccountTitle')}
      className={className}
      data-testid="private-bridge-public-account"
    >
      {t('privateBridgePublicAccountBody')}
    </Notice>
  );
};
