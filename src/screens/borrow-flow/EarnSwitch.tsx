import React, { FC, ReactNode } from 'react';

import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { Notice } from 'components/ui/Notice';
import { SegmentedControl } from 'components/ui/SegmentedControl';
import { TextAction } from 'components/ui/TextAction';
import { usePreset } from 'lib/animation';
import type { BorrowLoanView } from 'lib/borrow/types';
import { navigate } from 'lib/woozie';

import { BorrowSide } from './BorrowSide';
import type { EarnSide, EarnSides } from './earn-side';
import { percentText } from './format';
import { loanAlertOf, loanFacts } from './loan-facts';
import { NOTICE_ACTION } from './parts';
import { borrowLoanPath } from './paths';

/** A loan that needs the user, on the Earn side. */
const LoanAlert: FC<{ view: BorrowLoanView }> = ({ view }) => {
  const { t } = useTranslation();
  const facts = loanFacts(view);
  const title = () => {
    switch (loanAlertOf(facts)) {
      case 'near':
        return t('borrowAlertNear', { percent: percentText(facts.risk?.roomBps ?? 0n) });
      case 'ended':
        return t('borrowEndedTitle');
      case undefined:
        return undefined;
    }
  };
  const text = title();
  if (text === undefined) return null;
  return (
    <Notice errorId={null} tone="negative" title={text} data-testid="earn-loan-alert">
      <TextAction
        onClick={() => navigate(borrowLoanPath(facts.loan.id))}
        className={NOTICE_ACTION}
        data-testid="earn-loan-alert-open"
      >
        {t('borrowViewLoan')}
      </TextAction>
    </Notice>
  );
};

/**
 * The Earn tab with its second side and the small switch between them. With no open market and no loan it draws only
 * `children`, which is the Earn side.
 */
export const EarnSwitch: FC<{ sides: EarnSides; children: ReactNode }> = ({ sides, children }) => {
  const { t } = useTranslation();
  const reveal = usePreset('reveal');
  const { shown, side, choose, loans, canOpen } = sides;
  if (!shown) return <>{children}</>;
  const [first] = loans;
  return (
    <div className="flex flex-col gap-4">
      <SegmentedControl<EarnSide>
        size="sm"
        accent={side}
        aria-label={t('borrowTabLabel')}
        value={side}
        onChange={choose}
        items={[
          { id: 'earn', label: t('earn'), 'data-testid': 'earn-side-earn' },
          { id: 'borrow', label: t('borrowTabBorrow'), 'data-testid': 'earn-side-borrow' }
        ]}
      />
      {side === 'earn' && first && <LoanAlert view={first} />}
      <motion.div key={side} initial={reveal.initial} animate={reveal.animate} transition={reveal.transition}>
        {side === 'earn' ? children : <BorrowSide loans={loans} canOpen={canOpen} />}
      </motion.div>
    </div>
  );
};
