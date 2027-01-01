import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/Button';
import type { LoanActionKind } from 'lib/borrow/math';
import { navigate } from 'lib/woozie';

import { borrowActionPath } from './paths';
import type { LoanActions } from './useLoanActions';

interface RescueActionsProps {
  loanId: string;
  actions: LoanActions;
  /** What the action page must know about where it was opened. */
  search?: string;
}

/**
 * The two ways to save a loan with little room. Repay comes first, because Aave limits how much ETH one sale can take.
 * With no USDC to repay, the sale has the strong colour.
 */
export const RescueActions: FC<RescueActionsProps> = ({ loanId, actions, search = '' }) => {
  const { t } = useTranslation();
  const strong: LoanActionKind = actions.off('repay') && !actions.off('sell') ? 'sell' : 'repay';
  const button = (kind: LoanActionKind, title: string) => (
    <Button
      variant={kind === strong ? ButtonVariant.Primary : ButtonVariant.Secondary}
      accent={kind === strong ? 'borrow' : undefined}
      title={title}
      disabled={actions.off(kind)}
      onClick={() => navigate(`${borrowActionPath(loanId, kind)}${search}`)}
      className="w-full max-w-none"
      data-testid={`borrow-rescue-${kind}`}
    />
  );
  const repay = button('repay', t('borrowActRepayShort'));
  const sell = button('sell', t('borrowActSellShort'));
  return (
    <div className="grid grid-cols-2 gap-3">
      {repay}
      {sell}
    </div>
  );
};
