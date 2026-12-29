import React from 'react';

import { useTranslation } from 'react-i18next';

import { Pill } from 'components/ui/Pill';
import { cn } from 'lib/ui/util';
import { TransactionStepRow } from 'screens/generating-transaction/components';

import { usdcxDepositSteps, UsdcxDepositStepsInput } from './usdcx-deposit-steps';

export interface UsdcxDepositStepsProps extends UsdcxDepositStepsInput {
  className?: string;
}

/**
 * The steps between Pending and Confirmed of a USDCx deposit under their title, drawn with the generating-transaction
 * step rows: done, in progress, or still to come. Same rows on the deposit status screen and in Activity. With
 * `claimFailed`, a failed claim step follows the mint (`usdcxDepositSteps`).
 */
export const UsdcxDepositSteps: React.FC<UsdcxDepositStepsProps> = ({ className, ...input }) => {
  const { t } = useTranslation();
  const steps = usdcxDepositSteps(input);

  return (
    <section className={cn('w-full', className)} data-testid="usdcx-deposit-steps">
      <h3 className="flex">
        <Pill>{t('usdcxProgress')}</Pill>
      </h3>
      <div className="mt-2 border-y border-rule-default">
        {steps.map((step, index) => (
          <TransactionStepRow
            key={step.id}
            step={{ id: step.id, labelKey: step.labelKey, defaultLabel: step.labelKey }}
            state={step.state}
            label={t(step.labelKey, step.network === undefined ? undefined : { network: step.network })}
            isLast={index === steps.length - 1}
            accent="receive"
            flush
          />
        ))}
      </div>
    </section>
  );
};
