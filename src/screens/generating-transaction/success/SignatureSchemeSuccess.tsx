import React from 'react';

import { useTranslation } from 'react-i18next';

import ecdsaArt from 'app/illustrations/ecdsa.webp';
import falconArt from 'app/illustrations/falcon.webp';

import { TransactionSuccessLayout, type TransactionSuccessProps } from './TransactionSuccessLayout';

export function SignatureSchemeSuccess({ transaction, onDoneClick }: TransactionSuccessProps) {
  const { t } = useTranslation();
  const ecdsa = transaction?.extraInputs?.targetScheme === 'ecdsa';
  return (
    <TransactionSuccessLayout
      headerTitle=""
      title={t('signatureSchemeSwitched')}
      hero={
        <img
          src={ecdsa ? ecdsaArt : falconArt}
          alt=""
          width={ecdsa ? 900 : 609}
          height={ecdsa ? 892 : 640}
          className="h-40 w-auto object-contain"
        />
      }
      primaryAction={{ label: t('backToHomepage'), onClick: onDoneClick }}
      onClose={onDoneClick}
    >
      <p className="text-center text-body text-muted">
        {t(ecdsa ? 'signatureSchemeSwitchedEcdsaDescription' : 'signatureSchemeSwitchedDescription')}
      </p>
    </TransactionSuccessLayout>
  );
}
