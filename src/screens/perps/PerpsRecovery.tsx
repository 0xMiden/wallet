import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

export const PerpsRecovery: FC = () => {
  const { t } = useTranslation();
  return (
    <div data-testid="perps-recovery" className="flex flex-1 flex-col p-4 text-ink">
      <h1 className="text-title-page">{t('perps')}</h1>
    </div>
  );
};
