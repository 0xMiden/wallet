import React from 'react';

import { useTranslation } from 'react-i18next';

import { useGuardianSignatureSchemeStatus } from 'app/hooks/useGuardianSignatureSchemeStatus';
import { usePageActive } from 'app/layouts/page-active';
import { Pill } from 'components/ui/Pill';
import type { WalletAccount } from 'lib/shared/types';
import { useAlert } from 'lib/ui/dialog';

const postQuantumStar = '✦';

export function WalletPostQuantumBadge({ account }: { account: WalletAccount }) {
  const active = usePageActive();
  const { status } = useGuardianSignatureSchemeStatus(account, active);

  if (status?.scheme !== 'falcon' || status.pending) return null;
  return <PostQuantumBadge />;
}

function PostQuantumBadge() {
  const { t } = useTranslation();
  const alert = useAlert();
  return (
    <div className="flex justify-center py-2">
      <Pill
        size="lg"
        tone="plain"
        className="border-[#e4bfdc] bg-[#f1e4f1] text-[#4b2854] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-tint-ink dark:border-[#73457a] dark:bg-[#372239] dark:text-[#f5dcf7]"
        aria-label={t('walletPostQuantumTitle')}
        aria-haspopup="dialog"
        data-testid="wallet-pq-badge"
        onClick={() =>
          void alert({
            title: t('walletPostQuantumTitle'),
            children: t('walletPostQuantumDescription'),
            variant: 'explanation',
            errorId: null
          })
        }
      >
        <span aria-hidden="true" className="text-lg text-[#854989] dark:text-[#e6abef]">
          {postQuantumStar}
        </span>
        {t('walletPostQuantumBadge')}
      </Pill>
    </div>
  );
}
