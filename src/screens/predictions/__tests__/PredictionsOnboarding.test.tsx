import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { PredictionsOnboarding } from '../PredictionsOnboarding';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DrawerContent: ({ children, 'data-testid': testId }: { children: React.ReactNode; 'data-testid'?: string }) => (
    <div data-testid={testId}>{children}</div>
  ),
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>
}));

describe('PredictionsOnboarding', () => {
  beforeEach(() => {
    useWalletStore.setState({ status: WalletStatus.Ready, currentAccount: { publicKey: 'mid1acct' } as never });
    act(() => {
      usePredictionsStore.setState({ acceptedTermsVersion: undefined });
    });
  });

  it('requires risk checkbox before accepting terms and triggers onAccepted', () => {
    const onAccepted = jest.fn();
    const onOpenChange = jest.fn();
    render(<PredictionsOnboarding open onOpenChange={onOpenChange} termsVersion="v2" onAccepted={onAccepted} />);

    const cta = screen.getByTestId('predictions-onboarding-continue');
    expect(cta).toBeDisabled();

    fireEvent.click(screen.getByTestId('predictions-onboarding-consent'));
    expect(cta).toBeEnabled();

    fireEvent.click(cta);
    expect(usePredictionsStore.getState().acceptedTermsVersion).toBe('v2');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });
});
