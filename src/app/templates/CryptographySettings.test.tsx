import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import {
  CommandFlowBackProvider,
  FlowPresentationProvider,
  useCommandFlowBack
} from 'components/flow/FlowPresentation';
import { useEdgeSwipePauseHost } from 'lib/mobile/useEdgeSwipeBack';
import type { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import CryptographySettings from './CryptographySettings';
import { WalletPostQuantumBadge } from './WalletPostQuantumBadge';

const ecdsaStatus = {
  scheme: 'ecdsa',
  pending: false,
  eligibility: { canSwitch: true },
  feeMaximum: '0.0123 MIDEN',
  reviewToken: 'review-token'
};
const falconStatus = { scheme: 'falcon', pending: false, eligibility: { canSwitch: false } };
const failedFalconQuote = { ...falconStatus, quoteFailed: true };
const guardianAccount: WalletAccount = {
  authScheme: 'ecdsa',
  publicKey: 'account-ecdsa',
  name: 'Wallet',
  type: WalletType.Guardian,
  hdIndex: 0,
  isPublic: false
};
const mockState = { currentAccount: guardianAccount };
const mockGetStatus = jest.fn();
const mockSwitch = jest.fn();
const mockNavigate = jest.fn();
const mockStartProcessor = jest.fn();
const mockAlert = jest.fn();

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/miden/front/client', () => ({
  getGuardianSignatureSchemeStatus: (account: string) => mockGetStatus(account),
  switchGuardianSignatureScheme: (account: string, token: string) => mockSwitch(account, token)
}));
jest.mock('lib/miden/activity', () => ({ requestSWTransactionProcessing: () => mockStartProcessor() }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: () => 'https://testnet.example.test',
  subscribeEffectiveEndpoints: () => () => undefined
}));
let mockFeeFaucetId: string | null = 'fee-faucet';
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => mockFeeFaucetId }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
let mockExtension = true;
let mockMobile = false;
jest.mock('lib/platform', () => ({
  isExtension: () => mockExtension,
  hasExtensionRuntime: () => mockExtension,
  isMobile: () => mockMobile,
  isIOS: () => mockMobile,
  isAndroid: () => false
}));
const mockRegisteredHandlers: Array<(source?: 'edge_swipe') => boolean | void> = [];
jest.mock('lib/mobile/back-handler', () => {
  const actual = jest.requireActual<typeof import('lib/mobile/back-handler')>('lib/mobile/back-handler');
  return {
    ...actual,
    registerMobileBackHandler: (
      handler: (source?: 'edge_swipe') => boolean | void,
      options?: import('lib/mobile/back-handler').BackHandlerOptions
    ) => {
      mockRegisteredHandlers.push(handler);
      const unregister = actual.registerMobileBackHandler(handler, options);
      return () => {
        const idx = mockRegisteredHandlers.indexOf(handler);
        if (idx !== -1) mockRegisteredHandlers.splice(idx, 1);
        unregister();
      };
    }
  };
});
jest.mock('lib/store', () => ({
  useWalletStore: Object.assign((selector: (state: typeof mockState) => unknown) => selector(mockState), {
    getState: () => mockState
  })
}));
jest.mock('lib/ui/dialog', () => ({ useAlert: () => mockAlert }));
jest.mock('lib/woozie', () => ({ navigate: (to: string) => mockNavigate(to) }));

beforeEach(() => {
  jest.resetAllMocks();
  mockFeeFaucetId = 'fee-faucet';
  mockExtension = true;
  mockMobile = false;
  mockRegisteredHandlers.length = 0;
  mockState.currentAccount = guardianAccount;
  mockGetStatus.mockResolvedValue(ecdsaStatus);
  mockSwitch.mockResolvedValue('pending/tx');
});

async function openPicker() {
  const open = screen.getByTestId('signature-scheme-open');
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
}

it('offers an illustrated choice and forwards the reviewed fee token through the rotation', async () => {
  render(<CryptographySettings />);
  await openPicker();

  expect(screen.getByRole('heading', { name: 'signatureSchemeLabel' })).toHaveFocus();
  expect(screen.getByRole('radio', { name: 'ECDSA' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'SPHINCS+ signatureSchemeComingSoon' })).toBeDisabled();
  expect(screen.getByTestId('signature-scheme-review-button')).toBeDisabled();
  fireEvent.click(screen.getByRole('radio', { name: 'Falcon' }));
  fireEvent.click(screen.getByTestId('signature-scheme-review-button'));

  expect(screen.getByRole('heading', { name: 'signatureSchemeReviewTitle' })).toHaveFocus();
  expect(screen.getByTestId('signature-scheme-fee-maximum')).toHaveTextContent('0.0123 MIDEN');
  expect(screen.getByText('account-ecdsa')).toBeVisible();
  expect(screen.getByText('signatureSchemeGuardianAcknowledgement')).toBeVisible();
  const confirm = screen.getByTestId('signature-scheme-confirm');
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/pending%2Ftx'));
  expect(mockSwitch).toHaveBeenCalledTimes(1);
  expect(mockSwitch).toHaveBeenCalledWith('account-ecdsa', 'review-token');
  expect(mockStartProcessor).toHaveBeenCalledTimes(1);
});

it('gives both available schemes the same card layout, theme ink for ECDSA and a pastel wash for Falcon', async () => {
  render(<CryptographySettings />);
  await openPicker();

  const card = (name: string) => screen.getByRole('radio', { name }).closest('label');
  const falcon = card('Falcon');
  const ecdsa = card('ECDSA');

  expect(ecdsa).toHaveClass('text-ink', 'min-h-44', 'items-start', 'rounded-3xl', 'px-4', 'py-5');
  expect(falcon).toHaveClass('min-h-44', 'items-start', 'rounded-3xl', 'px-4', 'py-5');
  const artworkLayout = [
    'absolute',
    '-right-2',
    '-bottom-1.5',
    'h-[101%]',
    'w-[57%]',
    'object-contain',
    'object-right-bottom',
    'min-[390px]:w-[62%]'
  ];
  expect(ecdsa?.querySelector('img')).toHaveClass(...artworkLayout);
  // The painted falcon sits centred on the right, over a watercolour wash in one of three pastels.
  expect(falcon?.querySelector('img')).toHaveClass(
    'absolute',
    'top-1/2',
    '-right-3',
    'h-[118%]',
    'w-[64%]',
    'object-contain'
  );
  expect(falcon).toHaveClass('text-scheme-wash-ink');
  const wash = falcon?.querySelector('svg');
  expect(wash?.getAttribute('style')).toMatch(/background-color: var\(--scheme-wash-(blue|purple|green)\)/);
  expect(card('SPHINCS+ signatureSchemeComingSoon')).toHaveClass('min-h-16', 'bg-fill', 'text-muted');
});

it('reviews and queues a return to ECDSA when both current keys are Falcon', async () => {
  mockGetStatus.mockResolvedValue({ ...ecdsaStatus, scheme: 'falcon', reviewToken: 'reverse-token' });
  render(<CryptographySettings />);
  await openPicker();

  expect(screen.getByRole('radio', { name: 'Falcon' })).toBeChecked();
  const ecdsa = screen.getByRole('radio', { name: 'ECDSA' });
  expect(ecdsa).toBeEnabled();
  fireEvent.click(ecdsa);
  fireEvent.click(screen.getByTestId('signature-scheme-review-button'));

  expect(screen.getByRole('heading', { name: 'signatureSchemeReviewEcdsaTitle' })).toHaveFocus();
  fireEvent.click(screen.getByTestId('signature-scheme-confirm'));
  await waitFor(() => expect(mockSwitch).toHaveBeenCalledWith('account-ecdsa', 'reverse-token'));
  expect(mockSwitch).toHaveBeenCalledTimes(1);
});

it('shows Try Again for a failed Falcon quote and requests a fresh quote on retry', async () => {
  mockGetStatus
    .mockResolvedValueOnce(failedFalconQuote)
    .mockResolvedValue({ ...ecdsaStatus, scheme: 'falcon', reviewToken: 'fresh-token' });
  render(<CryptographySettings />);

  const retry = await screen.findByRole('button', { name: 'tryAgain' });
  expect(screen.getByTestId('signature-scheme-current')).toHaveTextContent('Falcon');
  expect(screen.queryByText('signatureSchemeUnavailable')).not.toBeInTheDocument();
  expect(screen.queryByText('signatureSchemeAccountNotReady')).not.toBeInTheDocument();
  expect(mockSwitch).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await waitFor(() => expect(mockGetStatus).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('button', { name: 'tryAgain' })).not.toBeInTheDocument();

  await openPicker();
  const ecdsa = await screen.findByRole('radio', { name: 'ECDSA' });
  await waitFor(() => expect(ecdsa).toBeEnabled());
  fireEvent.click(ecdsa);
  fireEvent.click(screen.getByTestId('signature-scheme-review-button'));
  fireEvent.click(screen.getByTestId('signature-scheme-confirm'));
  await waitFor(() => expect(mockSwitch).toHaveBeenCalledWith('account-ecdsa', 'fresh-token'));
});

it('fails closed if eligibility arrives without a review token', async () => {
  mockGetStatus.mockResolvedValue({ ...ecdsaStatus, reviewToken: undefined });
  render(<CryptographySettings />);
  await screen.findByText('signatureSchemeUnavailable');
  expect(screen.getByTestId('signature-scheme-open')).toBeDisabled();
  expect(mockSwitch).not.toHaveBeenCalled();
});

it('shows fee funding as the prerequisite when the Wallet cannot cover the switch', async () => {
  mockGetStatus.mockResolvedValue({ ...ecdsaStatus, eligibility: { canSwitch: false, reason: 'insufficient-fee' } });
  render(<CryptographySettings />);
  await screen.findByText('signatureSchemeInsufficientFee');
  expect(screen.getByTestId('signature-scheme-open')).toBeDisabled();
});

it('resumes the recorded rotation without starting another switch', async () => {
  mockGetStatus.mockResolvedValue({ ...ecdsaStatus, pending: true, pendingTransactionId: 'original' });
  render(<CryptographySettings />);
  await screen.findByText('signatureSchemePending');
  fireEvent.click(screen.getByTestId('signature-scheme-open'));
  expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/original');
  expect(mockSwitch).not.toHaveBeenCalled();
});

it('drops the reviewed change when another account becomes active', async () => {
  const { rerender } = render(<CryptographySettings />);
  await openPicker();
  fireEvent.click(screen.getByRole('radio', { name: 'Falcon' }));
  fireEvent.click(screen.getByTestId('signature-scheme-review-button'));

  mockState.currentAccount = { ...guardianAccount, publicKey: 'other-account' };
  mockGetStatus.mockResolvedValue(falconStatus);
  rerender(<CryptographySettings />);
  expect(screen.queryByTestId('signature-scheme-confirm')).not.toBeInTheDocument();
  await openPicker();
  expect(screen.getByRole('radio', { name: 'Falcon' })).toBeChecked();
  expect(screen.getByRole('radio', { name: 'ECDSA' })).toBeDisabled();
  expect(mockGetStatus).toHaveBeenLastCalledWith('other-account');
});

it('shows the PQ star on the confirmed Falcon account only, with the Guardian explanation', async () => {
  const pending = { ...falconStatus, pending: true };
  mockGetStatus.mockResolvedValueOnce(pending).mockResolvedValueOnce(falconStatus);
  const { rerender } = render(<WalletPostQuantumBadge account={guardianAccount} />);
  await waitFor(() => expect(mockGetStatus).toHaveBeenCalledTimes(1));
  expect(screen.queryByTestId('wallet-pq-badge')).not.toBeInTheDocument();

  rerender(<WalletPostQuantumBadge account={{ ...guardianAccount, publicKey: 'confirmed-account' }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'walletPostQuantumTitle' }));
  expect(mockAlert).toHaveBeenCalledWith(expect.objectContaining({ children: 'walletPostQuantumDescription' }));
  rerender(<WalletPostQuantumBadge account={{ ...guardianAccount, type: WalletType.OffChain }} />);
  expect(screen.queryByTestId('wallet-pq-badge')).not.toBeInTheDocument();
});

it('keeps the post-quantum badge when a Falcon quote fails', async () => {
  mockGetStatus.mockResolvedValue(failedFalconQuote);
  render(<WalletPostQuantumBadge account={guardianAccount} />);

  expect(await screen.findByTestId('wallet-pq-badge')).toBeVisible();
});

it('shows the current scheme large in the middle and explains a signature scheme behind the info button', async () => {
  render(<CryptographySettings />);

  expect(await screen.findByTestId('signature-scheme-current')).toHaveTextContent('ECDSA');
  expect(screen.getByText('signatureSchemeEcdsaDescription')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'signatureSchemeLabel' })).toBeInTheDocument();
  expect(screen.queryByText('signatureSchemeSettingsDescription')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'moreInfoAbout' }));
  expect(await screen.findByText('signatureSchemeExplainer')).toBeInTheDocument();
});

it('paints the checked Falcon selection ring above WatercolourWash instead of behind a -z-10 SVG', async () => {
  render(<CryptographySettings />);
  await openPicker();

  const falconRadio = screen.getByRole('radio', { name: 'Falcon' });
  fireEvent.click(falconRadio);
  const falconCard = falconRadio.closest('label');
  const wash = falconCard?.querySelector('svg');

  expect(wash).toHaveClass('z-0');
  expect(wash).not.toHaveClass('-z-10');
  expect(falconCard?.querySelector('img')).toHaveClass('z-0');
  expect(falconCard?.lastElementChild).toHaveClass('z-10');
  expect(falconCard).toHaveClass('after:z-20', 'after:ring-2', 'after:ring-inset', 'after:ring-accent-primary');
  expect(falconCard).not.toHaveClass('ring-2');
});

it('pauses parent edge swipe and handles back while choosing or submitting, but delegates when idle', async () => {
  mockExtension = false;
  mockMobile = true;
  let resolveSwitch!: (id: string) => void;
  mockSwitch.mockImplementation(
    () =>
      new Promise<string>(resolve => {
        resolveSwitch = resolve;
      })
  );

  function CommandProbe({ children }: { children: React.ReactNode }) {
    const commandBack = useCommandFlowBack()?.activeBack;
    return (
      <>
        <button type="button" data-testid="command-back" disabled={!commandBack} onClick={commandBack}>
          command-back
        </button>
        {children}
      </>
    );
  }

  function Host() {
    const { paused, EdgeSwipePauseProvider } = useEdgeSwipePauseHost();
    return (
      <div data-testid="pause-host" data-paused={String(paused)}>
        <EdgeSwipePauseProvider>
          <CryptographySettings />
        </EdgeSwipePauseProvider>
      </div>
    );
  }

  render(<Host />);
  await waitFor(() => expect(screen.getByTestId('signature-scheme-open')).toBeEnabled());
  expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'false');
  expect(mockRegisteredHandlers.at(-1)?.('edge_swipe')).toBe(false);

  fireEvent.click(screen.getByTestId('signature-scheme-open'));
  expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'true');

  fireEvent.click(screen.getByRole('radio', { name: 'Falcon' }));
  fireEvent.click(screen.getByTestId('signature-scheme-review-button'));
  expect(screen.getByTestId('signature-scheme-review')).toBeInTheDocument();
  expect(screen.getByTestId('page-back')).toBeEnabled();

  fireEvent.click(screen.getByTestId('signature-scheme-confirm'));
  expect(screen.getByTestId('pause-host')).toHaveAttribute('data-paused', 'true');
  expect(screen.getByTestId('page-back')).toBeDisabled();
  // While submitting, back is consumed without dismissing the review step.
  expect(mockRegisteredHandlers.at(-1)?.('edge_swipe')).toBe(true);
  expect(screen.getByTestId('signature-scheme-review')).toBeInTheDocument();

  await act(async () => {
    resolveSwitch('rot-1');
  });
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/generating-transaction-full/rot-1'));

  mockSwitch.mockImplementation(
    () =>
      new Promise<string>(resolve => {
        resolveSwitch = resolve;
      })
  );
  const { unmount } = render(
    <FlowPresentationProvider value="command">
      <CommandFlowBackProvider>
        <CommandProbe>
          <CryptographySettings />
        </CommandProbe>
      </CommandFlowBackProvider>
    </FlowPresentationProvider>
  );
  await waitFor(() => expect(screen.getAllByTestId('signature-scheme-open').at(-1)).toBeEnabled());
  fireEvent.click(screen.getAllByTestId('signature-scheme-open').at(-1)!);
  fireEvent.click(screen.getAllByRole('radio', { name: 'Falcon' }).at(-1)!);
  fireEvent.click(screen.getAllByTestId('signature-scheme-review-button').at(-1)!);
  expect(screen.getByTestId('command-back')).toBeEnabled();
  fireEvent.click(screen.getAllByTestId('signature-scheme-confirm').at(-1)!);
  expect(screen.getByTestId('command-back')).toBeDisabled();
  await act(async () => {
    resolveSwitch('rot-2');
  });
  unmount();
});

it('omits TokenLogo on signature-scheme-fee-maximum until useNativeFeeFaucetId resolves', async () => {
  mockFeeFaucetId = null;
  const { rerender, unmount } = render(<CryptographySettings />);
  await openPicker();
  fireEvent.click(screen.getByRole('radio', { name: 'Falcon' }));
  fireEvent.click(screen.getByTestId('signature-scheme-review-button'));

  const feeRow = screen.getByTestId('signature-scheme-fee-maximum');
  expect(feeRow).toHaveTextContent('0.0123 MIDEN');
  const valueSlot = feeRow.querySelector('[data-slot="value"]');
  expect(valueSlot?.firstElementChild).toBeNull();

  mockFeeFaucetId = 'fee-faucet';
  rerender(<CryptographySettings />);
  expect(feeRow.querySelector('[data-slot="value"]')?.firstElementChild).not.toBeNull();
  unmount();
});
