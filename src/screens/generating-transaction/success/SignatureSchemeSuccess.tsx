import React from 'react';

import { useTranslation } from 'react-i18next';

import falconArt from 'app/illustrations/falcon.webp';

import { TransactionSuccessLayout, type TransactionSuccessProps } from './TransactionSuccessLayout';

export function SignatureSchemeSuccess({ onDoneClick }: TransactionSuccessProps) {
  const { t } = useTranslation();
  return (
    <TransactionSuccessLayout
      headerTitle=""
      title={t('signatureSchemeSwitched')}
      hero={<img src={falconArt} alt="" className="h-40 w-auto object-contain" />}
      primaryAction={{ label: t('backToHomepage'), onClick: onDoneClick }}
      onClose={onDoneClick}
    >
      <p className="text-center text-body text-muted">{t('signatureSchemeSwitchedDescription')}</p>
    </TransactionSuccessLayout>
  );
}
