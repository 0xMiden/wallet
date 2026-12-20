import React from 'react';

import { useTranslation } from 'react-i18next';

import protectSafe from 'app/icons/onboarding/protect-safe.webp';
import { Button, ButtonVariant } from 'components/Button';
import { isIOS } from 'lib/platform';

import { OnboardingStepLayout } from './OnboardingStepLayout';

export interface ChooseProtectionScreenProps {
  onSelectBiometric?: () => void;
  onSelectPasscode?: () => void;
}

export const ChooseProtectionScreen: React.FC<ChooseProtectionScreenProps> = ({
  onSelectBiometric,
  onSelectPasscode
}) => {
  const { t } = useTranslation();
  const biometricLabel = isIOS() ? t('faceIdSetUp') : t('biometricSetUp');
  return (
    <OnboardingStepLayout
      data-testid="onboarding-choose-protection"
      title={t('chooseHowToProtect')}
      headingClassName="items-center text-center"
      footer={
        <>
          <Button className="max-w-none" title={biometricLabel} onClick={onSelectBiometric} />
          <Button
            className="max-w-none"
            title={t('setUpYourPasscode')}
            variant={ButtonVariant.Secondary}
            onClick={onSelectPasscode}
          />
        </>
      }
    >
      <div className="my-auto flex justify-center py-6">
        <img
          src={protectSafe}
          alt=""
          aria-hidden="true"
          width={840}
          height={668}
          className="h-auto w-full max-w-[330px]"
        />
      </div>
    </OnboardingStepLayout>
  );
};

export default ChooseProtectionScreen;
