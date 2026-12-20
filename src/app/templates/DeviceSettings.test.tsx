import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { SubPageHeaderProvider } from 'components/ui/SubPageLayout';
import { usePauseParentEdgeSwipe } from 'lib/mobile/useEdgeSwipeBack';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';

import DeviceSettings from './DeviceSettings';

const mockInitiate = jest.fn(async (..._args: (string | boolean | object)[]) => 'revocation-row');
const mockNavigate = jest.fn();
const mockConfirm = jest.fn(async () => true);
const otherDeviceCommitment = `0x${'2'.repeat(64)}`;
const mockDevices = [
  { commitment: `0x${'1'.repeat(64)}`, current: true },
  { commitment: otherDeviceCommitment, current: false }
];
const mockState = { currentAccount: { publicKey: 'account' }, seedPhraseStatus: 'stored' };
let mockAuthenticationPurpose: string | undefined;

jest.mock('components/StrictActionAuthentication', () => ({
  StrictActionAuthentication: ({
    onResult,
    purpose
  }: {
    onResult: (result: 'authenticated' | 'cancelled') => void;
    purpose: string;
  }) => {
    mockAuthenticationPurpose = purpose;
    return (
      <>
        <button onClick={() => onResult('authenticated')}>Authenticate</button>
        <button onClick={() => onResult('cancelled')}>Cancel authentication</button>
      </>
    );
  }
}));
jest.mock('lib/mobile/useEdgeSwipeBack', () => ({ usePauseParentEdgeSwipe: jest.fn() }));
jest.mock('lib/mobile/useMobileBackHandler', () => ({ useMobileBackHandler: jest.fn() }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/store', () => ({
  useWalletStore: <T,>(selector: (state: typeof mockState) => T) => selector(mockState)
}));
jest.mock('lib/miden/front/useDeviceSigners', () => ({
  useDeviceSigners: () => ({ devices: mockDevices, failed: false })
}));
jest.mock('lib/miden/front', () => ({ useMidenContext: () => ({ signTransaction: jest.fn() }) }));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: {} }));
jest.mock('lib/miden/activity', () => ({
  initiateRevokeDeviceTransaction: (...args: string[]) => mockInitiate(...args),
  requestSWTransactionProcessing: jest.fn(),
  startBackgroundTransactionProcessing: jest.fn()
}));
jest.mock('lib/settings/helpers', () => ({ isDelegateProofEnabled: () => false }));
jest.mock('lib/platform', () => ({ isExtension: () => true, isMobile: () => false }));
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => mockConfirm }));
jest.mock('lib/woozie', () => ({ navigate: (...args: string[]) => mockNavigate(...args) }));

beforeEach(() => {
  jest.clearAllMocks();
  mockAuthenticationPurpose = undefined;
  mockConfirm.mockResolvedValue(true);
  mockState.seedPhraseStatus = 'stored';
});

it('marks this device and offers revocation only for the other signer', () => {
  render(<DeviceSettings />);
  expect(screen.getByText('currentDevice')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'revokeDevice' })).toHaveLength(1);
  expect(screen.getByText('deviceRecoveryStored')).toBeInTheDocument();
});

// The E2E drivers identify a device by the element under this test id, so it holds the full commitment and
// nothing else on every row; the other devices' shortened form is display only, beside it.
it('tags exactly the full commitment of each device, with the short form shown outside the tag', () => {
  render(<DeviceSettings />);

  const tagged = screen.getAllByTestId('device-signer-commitment');
  expect(tagged.map(element => element.textContent)).toEqual([`0x${'1'.repeat(64)}`, otherDeviceCommitment]);
  // The other device's key as drawn: its first 10 and last 6 characters, hidden from screen readers, which
  // read the full key in the tag instead.
  const shown = within(screen.getAllByTestId('device-signer-row')[1]!).getByText(`0x22222222…222222`);
  expect(shown).toHaveAttribute('aria-hidden', 'true');
  expect(shown.contains(tagged[1]!)).toBe(false);
});

it('explains the phrase prompt when the phrase is absent and queues the selected commitment', async () => {
  mockState.seedPhraseStatus = 'removed';
  render(<DeviceSettings />);
  expect(screen.getByText('deviceRecoveryRequired')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'revokeDevice' }));
  await screen.findByRole('button', { name: 'Authenticate' });
  expect(mockAuthenticationPurpose).toBe('remove-device');
  expect(mockInitiate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Authenticate' }));
  await waitFor(() => expect(mockInitiate).toHaveBeenCalledWith('account', otherDeviceCommitment, false, {}));
  expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/revocation-row');
});

it('does not submit when confirmation is cancelled', async () => {
  mockConfirm.mockResolvedValue(false);
  render(<DeviceSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'revokeDevice' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'revokeDevice' })).not.toBeDisabled());
  expect(mockInitiate).not.toHaveBeenCalled();
});

it('does not queue a revocation when authentication is cancelled', async () => {
  render(<DeviceSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'revokeDevice' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel authentication' }));
  expect(mockInitiate).not.toHaveBeenCalled();
  expect(mockNavigate).not.toHaveBeenCalled();
});

it('pauses parent edge swipe and guards back while busy or authenticating', async () => {
  let resolveConfirm!: (accepted: boolean) => void;
  mockConfirm.mockImplementation(
    () =>
      new Promise<boolean>(resolve => {
        resolveConfirm = resolve;
      })
  );

  render(<DeviceSettings />);
  const mockUsePause = jest.mocked(usePauseParentEdgeSwipe);
  const mockUseBack = jest.mocked(useMobileBackHandler);

  expect(mockUsePause).toHaveBeenLastCalledWith(false);
  expect(mockUseBack.mock.calls.at(-1)?.[0]('edge_swipe')).toBe(false);

  // While confirmation is pending (`busy === true`, `pending.current === true`), parent swipe is paused and back is consumed.
  fireEvent.click(screen.getByRole('button', { name: 'revokeDevice' }));
  expect(mockUsePause).toHaveBeenLastCalledWith(true);
  expect(mockUseBack.mock.calls.at(-1)?.[1]).toEqual([null, true]);
  expect(mockUseBack.mock.calls.at(-1)?.[0]('edge_swipe')).toBe(true);

  resolveConfirm(true);
  await screen.findByRole('button', { name: 'Authenticate' });
  expect(mockUsePause).toHaveBeenLastCalledWith(true);
  // Pressing back on auth view clears authTarget instead of dropping to parent Settings.
  act(() => {
    expect(mockUseBack.mock.calls.at(-1)?.[0]('edge_swipe')).toBe(true);
  });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Authenticate' })).not.toBeInTheDocument());
  expect(mockUsePause).toHaveBeenLastCalledWith(false);
});

it('disables the inherited header back button while confirmation is pending', async () => {
  let resolveConfirm!: (accepted: boolean) => void;
  mockConfirm.mockImplementation(
    () =>
      new Promise<boolean>(resolve => {
        resolveConfirm = resolve;
      })
  );
  const parentBack = jest.fn();

  render(
    <SubPageHeaderProvider value={{ title: 'devices', onBack: parentBack }}>
      <DeviceSettings />
    </SubPageHeaderProvider>
  );

  fireEvent.click(screen.getByRole('button', { name: 'revokeDevice' }));
  expect(screen.getByTestId('page-back')).toBeDisabled();
  fireEvent.click(screen.getByTestId('page-back'));
  expect(parentBack).not.toHaveBeenCalled();

  await act(async () => {
    resolveConfirm(false);
  });
  await waitFor(() => expect(screen.getByTestId('page-back')).toBeEnabled());
  fireEvent.click(screen.getByTestId('page-back'));
  expect(parentBack).toHaveBeenCalledTimes(1);
});
