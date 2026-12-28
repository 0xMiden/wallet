import React, { useState } from 'react';

import { useTranslation } from 'react-i18next';

import guardianHighFive from 'app/icons/onboarding/guardian-high-five.webp';
import { Icon, IconName } from 'app/icons/v2';
import { Button } from 'components/Button';
import { FactRow, IconCircle } from 'components/ui/FactRow';
import { ListGroup } from 'components/ui/ListGroup';
import { Pill } from 'components/ui/Pill';
import { cn } from 'lib/ui/util';

import { GuardianInfoDrawer } from './GuardianInfoDrawer';
import { OnboardingStepLayout } from './OnboardingStepLayout';

interface GuardianIntroPoint {
  /** Stable id, for test hooks: `recover`, `funds`, `switch`. */
  id: string;
  icon: IconName;
  /** The point's tint and glyph colour: a flow accent, so the three read apart. */
  tone: string;
  titleKey: string;
  bodyKey: string;
}

/** What a Guardian does for the user, before any operator is named. */
export const GUARDIAN_INTRO_POINTS: readonly GuardianIntroPoint[] = [
  {
    id: 'recover',
    icon: IconName.Refresh,
    tone: 'bg-accent-receive text-accent-receive-on',
    titleKey: 'guardianIntroRecoverTitle',
    bodyKey: 'guardianIntroRecoverBody'
  },
  {
    id: 'funds',
    icon: IconName.LockFilled,
    tone: 'bg-accent-send text-accent-send-on',
    titleKey: 'guardianIntroFundsTitle',
    bodyKey: 'guardianIntroFundsBody'
  },
  {
    id: 'switch',
    icon: IconName.SwitchArrows,
    tone: 'bg-accent-swap text-accent-swap-on',
    titleKey: 'guardianIntroSwitchTitle',
    bodyKey: 'guardianIntroSwitchBody'
  }
];

export interface GuardianIntroScreenProps {
  onContinue?: () => void;
}

/**
 * The create flow's first guardian screen: what a Guardian is, as an illustration and three benefits,
 * each on its own outlined card, with the fuller explainer one tap away. The next screen names the
 * operator that will do it.
 */
export const GuardianIntroScreen: React.FC<GuardianIntroScreenProps> = ({ onContinue }) => {
  const { t } = useTranslation();
  const [isInfoOpen, setIsInfoOpen] = useState(false);

  return (
    <OnboardingStepLayout
      data-testid="onboarding-guardian-intro"
      title={t('guardianIntroTitle')}
      description={t('guardianIntroDescription')}
      // The title's line box sits 8px above its letters; this puts the letters where the Testnet notice's pill starts.
      aside={
        // The same pill as the test-network notice: brand dot, label, info glyph at the far end.
        <Pill
          data-testid="guardian-intro-more-about"
          aria-haspopup="dialog"
          aria-expanded={isInfoOpen}
          onClick={() => setIsInfoOpen(true)}
          icon={<span aria-hidden="true" className="h-2 w-2 rounded-full bg-accent-primary" />}
        >
          {t('guardianIntroMoreAbout')}
        </Pill>
      }
      footer={
        <Button
          className="max-w-none"
          data-testid="guardian-intro-continue"
          title={t('continue')}
          onClick={onContinue}
        />
      }
    >
      {/* The illustration as the design crops it: 375 by 234, flat along its bottom so the cloud meets
          the first benefit, straight under the pill and 5px past the right margin. */}
      <div className="-mt-5 flex shrink-0 flex-col overflow-hidden">
        <img
          src={guardianHighFive}
          alt=""
          aria-hidden="true"
          className="h-[220px] w-[calc(100%+5px)] max-w-none object-cover object-top"
        />

        {/* Each benefit 96px apart (80px row and 16px gap in the design), its content inset 16px and the
            divider across the full width. */}
        <ListGroup
          as="ul"
          surface="plain"
          className="shrink-0 [&_p]:text-[13px] [&_p]:leading-[17px] [&>li]:px-4 [&>li]:py-4 [&>li:last-child]:pb-2"
        >
          {GUARDIAN_INTRO_POINTS.map(point => (
            <FactRow
              key={point.id}
              as="li"
              data-testid={`guardian-intro-point-${point.id}`}
              leading={
                <IconCircle size="lg" className={cn('h-10 w-10 [&>svg]:h-6 [&>svg]:w-6', point.tone)}>
                  <Icon name={point.icon} fill="currentColor" />
                </IconCircle>
              }
              title={t(point.titleKey)}
              description={t(point.bodyKey)}
            />
          ))}
        </ListGroup>
      </div>

      <GuardianInfoDrawer open={isInfoOpen} onOpenChange={setIsInfoOpen} />
    </OnboardingStepLayout>
  );
};

export default GuardianIntroScreen;
