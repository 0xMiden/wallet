import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { usePerpsStore } from 'lib/perps/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { PerpsOnboarding } from '../PerpsOnboarding';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => `${key}:${JSON.stringify(vars ?? {})}` })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

describe('PerpsOnboarding', () => {
  beforeEach(() => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'acct-onb' } as never });
    usePerpsStore.setState({ acceptedTermsVersion: undefined });
  });

  it('requires explicit consent checkbox before calling acceptTerms(termsVersion)', () => {
    render(<PerpsOnboarding termsVersion="2026-12-01" maxLeverage={40} />);

    const cta = screen.getByTestId('perps-onboarding-continue');
    expect(cta).toBeDisabled();
    expect(screen.getByText('perpsOnboardingActivationTitle:{}')).toBeInTheDocument();
    expect(screen.getByText('perpsOnboardingShieldedTitle:{}')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('perps-onboarding-consent'));
    expect(cta).toBeEnabled();

    fireEvent.click(cta);
    expect(usePerpsStore.getState().acceptedTermsVersion).toBe('2026-12-01');
  });
});
