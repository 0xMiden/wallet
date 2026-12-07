import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

export const PerpsPositionDetail: FC<{ coin: string }> = ({ coin }) => {
  const { t } = useTranslation();
  return (
    <div data-testid="perps-position" data-coin={coin} className="flex flex-1 flex-col p-4 text-ink">
      <h1 className="text-title-page">{coin || t('perps')}</h1>
    </div>
  );
};
