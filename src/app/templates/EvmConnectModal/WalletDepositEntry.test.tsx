import React from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { ReportDeposit } from 'app/hooks/useFundTelemetry';
import type { NearIntentsConfig } from 'lib/one-click/types';
import type { FeatureAvailability } from 'lib/remote-config/availability';
import type { WalletAccount } from 'lib/shared/types';
import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';
import { WalletType } from 'screens/onboarding/types';

import { WalletDepositEntry } from './WalletDepositEntry';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

// The network banner tops this screen. Its sheet and the effective-endpoint lookup are tested in their own suites;
// stubbing only those keeps the banner itself real here, so the assertion is not on a stub.
// The network the USDCx route reads: on testnet that route keeps the entry open on its own.
let mockEffectiveNetwork = 'testnet';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => (mockEffectiveNetwork === 'mainnet' ? null : 'testnet'),
  getEffectiveNetworkName: () => mockEffectiveNetwork
}));
jest.mock('components/NetworkModeSheet', () => ({ NetworkModeSheet: () => null }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('@reown/appkit/react', () => ({
  useAppKit: () => ({ open: jest.fn() }),
  useDisconnect: () => ({ disconnect: () => mockDisconnect() })
}));
let mockDisconnect: jest.Mock = jest.fn();

let mockConnectionError: string | null = null;
let mockConnection: { address: string | undefined; connected: boolean } = { address: undefined, connected: false };
jest.mock('lib/walletconnect/useEvmWalletConnection', () => ({
  useEvmWalletConnection: () => ({
    ...mockConnection,
    status: 'idle',
    nativeReown: { error: mockConnectionError },
    useNativeReownWallet: false
  })
}));

let mockOpenConnectModal: jest.Mock = jest.fn();
jest.mock('lib/walletconnect/appkit', () => ({
  prepareAppKitConnection: jest.fn(async () => undefined),
  openConnectModal: () => mockOpenConnectModal()
}));

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));

// The mobile back handlers that are registered now, in their order of registration.
const mockBackHandlers: Array<() => boolean | void> = [];
jest.mock('lib/mobile/useMobileBackHandler', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return {
    useMobileBackHandler: (handler: () => boolean | void, deps: readonly unknown[]) => {
      useEffect(() => {
        mockBackHandlers.push(handler);
        return () => {
          mockBackHandlers.splice(mockBackHandlers.indexOf(handler), 1);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps);
    }
  };
});

let mockUsdcxDepositAvailable = false;
let mockBridgeIn: FeatureAvailability = { state: 'available' };
const mockAnyFeatureAvailability = jest.fn(
  (features: readonly string[], _options?: { hold?: boolean }): FeatureAvailability =>
    features.join() === 'fastBridgeIn,bridgeIn,usdcxDeposit'
      ? mockUsdcxDepositAvailable
        ? { state: 'available' }
        : mockBridgeIn
      : { state: 'loading' }
);
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useAnyFeatureAvailability: (features: readonly string[], options?: { hold?: boolean }) =>
    mockAnyFeatureAvailability(features, options)
}));

jest.mock('components/ui/Button', () => ({
  ...jest.requireActual('components/ui/Button'),
  Button: ({
    children,
    title,
    onClick,
    disabled,
    'data-testid': testId
  }: {
    children?: React.ReactNode;
    title?: string;
    onClick?: () => void;
    disabled?: boolean;
    'data-testid'?: string;
  }) => (
    <button type="button" onClick={onClick} disabled={disabled} data-testid={testId}>
      {children ?? title}
    </button>
  )
}));

const mockReportDeposit: ReportDeposit = attempt => attempt();

jest.mock('./EvmBridgeDepositScreen', () => ({
  EvmBridgeDepositScreen: ({
    evmAddress,
    relaySource,
    reportDeposit,
    onClose,
    onConnectAnother,
    onOtherChain
  }: {
    evmAddress: string;
    relaySource?: { address: string };
    reportDeposit?: unknown;
    onClose: () => void;
    onConnectAnother?: () => void;
    onOtherChain?: () => void;
  }) => (
    <div
      data-testid="bridge-deposit-screen"
      data-wallet={evmAddress}
      data-relay={relaySource?.address ?? 'none'}
      data-reports={String(reportDeposit === mockReportDeposit)}
    >
      <button type="button" onClick={onConnectAnother}>
        switch
      </button>
      {onOtherChain !== undefined && (
        <button type="button" onClick={onOtherChain}>
          other chain
        </button>
      )}
      <button type="button" onClick={onClose}>
        back
      </button>
    </div>
  )
}));

// The Deposit flow has its own suite. The stub shows what it was given and offers its back and its close.
jest.mock('./DepositFlow', () => ({
  DepositFlow: ({
    relaySource,
    nearConfig,
    relayOffCause,
    onClose,
    onExit
  }: {
    relaySource: { address: string } | null;
    nearConfig: { serviceUrl: string } | null;
    relayOffCause: string;
    onClose: () => void;
    onExit: () => void;
  }) => (
    <div
      data-testid="deposit-flow"
      data-relay={relaySource?.address ?? 'none'}
      data-near={nearConfig?.serviceUrl ?? 'none'}
      data-cause={relayOffCause}
    >
      <button type="button" onClick={onClose}>
        near back
      </button>
      <button type="button" onClick={onExit}>
        near exit
      </button>
    </div>
  )
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { WarningFill: 'WarningFill' }
}));

const ACCOUNT: WalletAccount = {
  publicKey: 'miden-account',
  name: 'Account 1',
  isPublic: true,
  type: WalletType.Guardian,
  hdIndex: 0,
  authScheme: 'ecdsa'
};
const NEAR_CONFIG: NearIntentsConfig = { serviceUrl: 'https://one-click.test', chains: [], midenAssets: [] };

const onClose = jest.fn();
const onExit = jest.fn();

function renderEntry(nearConfig: NearIntentsConfig | null = null) {
  return render(
    <WalletDepositEntry
      midenAccount={ACCOUNT}
      nearConfig={nearConfig}
      onClose={onClose}
      onExit={onExit}
      reportDeposit={mockReportDeposit}
    />
  );
}

beforeEach(() => {
  mockConnection = { address: undefined, connected: false };
  mockConnectionError = null;
  mockBridgeIn = { state: 'available' };
  mockUsdcxDepositAvailable = false;
  mockEffectiveNetwork = 'testnet';
  mockOpenConnectModal = jest.fn();
  mockDisconnect = jest.fn();
  mockBackHandlers.length = 0;
  onClose.mockClear();
  onExit.mockClear();
});
afterEach(cleanup);

describe('WalletDepositEntry: the connect walkthrough', () => {
  // The NOT-YET-CONNECTED prompt. This suite stubs EvmBridgeDepositScreen, so this case covers only that prompt; the
  // connected flow that commits is EvmBridgeDepositScreen's own shell, registered in the banner registry.
  it('names the network on the connect-your-wallet prompt', () => {
    renderEntry();

    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();
  });

  it('keeps the active bridge step number legible on the receive tint', () => {
    renderEntry();

    const currentStep = screen.getByText('1').parentElement;
    const nextStep = screen.getByText('2').parentElement;
    expect(currentStep).toHaveClass('bg-accent-receive-tint', 'text-accent-receive-ink');
    expect(nextStep).not.toHaveClass('bg-accent-receive-tint', 'text-accent-receive-ink');
  });

  it('names the receiving account on the route row', () => {
    renderEntry();

    expect(screen.getByTestId('bridge-connect-route')).toHaveTextContent('Account 1');
  });

  it('leaves with back and goes Home with the close', () => {
    renderEntry();

    fireEvent.click(screen.getByTestId('flow-back'));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('flow-close'));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('registers no mobile back handler of its own, so mobile back leaves the page', () => {
    renderEntry(NEAR_CONFIG);

    expect(mockBackHandlers).toHaveLength(0);
  });

  it('warns to connect a test wallet only while no EVM wallet is connected', () => {
    renderEntry();

    const warning = screen.getByTestId('evm-connect-test-wallet-warning');
    expect(warning).toHaveAttribute('role', 'note');
    expect(warning).toHaveAttribute('data-tone', 'caution');
    expect(warning.querySelector('[data-slot="title"]')?.textContent).toBe('evmConnectTestWalletTitle');
    expect(warning.querySelector('[data-slot="body"]')?.textContent).toBe('bridgeConnectTestWalletBody');
  });

  it('shows no test-wallet warning on mainnet, where the funds are real', () => {
    mockEffectiveNetwork = 'mainnet';
    renderEntry();

    // The title heads the page and names step 1.
    expect(screen.getAllByText('bridgeConnectWalletTitle')).toHaveLength(2);
    expect(screen.queryByTestId('evm-connect-test-wallet-warning')).not.toBeInTheDocument();
  });

  it('opens a wallet while a bridge-in route can start', () => {
    renderEntry();

    expect(screen.getByRole('button', { name: 'bridgeConnectWalletAction' })).toBeEnabled();
    expect(screen.queryByTestId('feature-unavailable-notice')).not.toBeInTheDocument();
  });

  // Off testnet there is no USDCx route, so the Fast and Slow routes alone decide.
  it('greys out Connect wallet under the notice while neither bridge-in route can start', () => {
    mockEffectiveNetwork = 'devnet';
    mockBridgeIn = { state: 'unavailable', reason: 'not-deployed', detail: 'l1Bridge has no code' };
    renderEntry();

    expect(screen.getByRole('button', { name: 'bridgeConnectWalletAction' })).toBeDisabled();
    expect(screen.getByTestId('feature-unavailable-notice')).toHaveTextContent('bridgeFeatureUnavailableTitle');
  });

  // A configured USDCx route keeps the entry open when the other routes are unavailable.
  it('keeps Connect wallet enabled on testnet while the Fast and Slow routes cannot start', () => {
    mockUsdcxDepositAvailable = true;
    mockBridgeIn = { state: 'unavailable', reason: 'not-deployed', detail: 'l1Bridge has no code' };
    renderEntry();

    expect(screen.getByRole('button', { name: 'bridgeConnectWalletAction' })).toBeEnabled();
    expect(screen.queryByTestId('feature-unavailable-notice')).not.toBeInTheDocument();
    expect(mockAnyFeatureAvailability).toHaveBeenLastCalledWith(['fastBridgeIn', 'bridgeIn', 'usdcxDeposit'], {
      hold: true
    });
  });

  // The connected branch hands the page to the deposit screen, which holds for its own greyed-out routes.
  it.each([
    ['while no wallet is connected', false, true],
    ['once a wallet is connected', true, false]
  ])('asks for the fast-poll hold only where it draws the notice: %s', (_when, connected, hold) => {
    mockConnection = connected ? { address: '0xabc', connected: true } : { address: undefined, connected: false };
    mockEffectiveNetwork = 'devnet';
    mockBridgeIn = { state: 'unavailable', reason: 'not-deployed', detail: 'l1Bridge has no code' };

    renderEntry();

    expect(screen.queryByTestId('feature-unavailable-notice') !== null).toBe(hold);
    expect(mockAnyFeatureAvailability).toHaveBeenLastCalledWith(['fastBridgeIn', 'bridgeIn', 'usdcxDeposit'], { hold });
  });
});

describe('WalletDepositEntry: a connected wallet', () => {
  it('hands the wallet to the deposit screen with no relay source, whose form carries its own warning', () => {
    mockConnection = { address: '0xabc', connected: true };
    renderEntry(NEAR_CONFIG);

    const depositScreen = screen.getByTestId('bridge-deposit-screen');
    expect(depositScreen).toHaveAttribute('data-wallet', '0xabc');
    expect(depositScreen).toHaveAttribute('data-relay', 'none');
    expect(depositScreen).toHaveAttribute('data-reports', 'true');
    expect(screen.queryByTestId('evm-connect-test-wallet-warning')).not.toBeInTheDocument();
    expect(screen.queryByTestId('deposit-flow')).not.toBeInTheDocument();
  });

  it('leaves the page with the back of the deposit screen', () => {
    mockConnection = { address: '0xabc', connected: true };
    renderEntry();

    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the walkthrough when a connected flag has no address', () => {
    mockConnection = { address: undefined, connected: true };
    renderEntry();

    expect(screen.queryByTestId('bridge-deposit-screen')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'bridgeConnectWalletAction' })).toBeInTheDocument();
  });
});

describe('WalletDepositEntry: NEAR Intents', () => {
  it('offers no NEAR Intents deposit while NEAR Intents is off', () => {
    renderEntry(null);

    expect(screen.queryByTestId('bridge-connect-other-chain')).not.toBeInTheDocument();
    expect(screen.queryByText('bridgeConnectOtherChainHint')).not.toBeInTheDocument();
  });

  it('offers the NEAR Intents deposit, named in a muted line, while NEAR Intents is on', () => {
    renderEntry(NEAR_CONFIG);

    expect(screen.getByTestId('bridge-connect-other-chain')).toHaveTextContent('bridgeConnectOtherChainAction');
    expect(screen.getByText('bridgeConnectOtherChainHint')).toBeInTheDocument();
  });

  it('keeps the NEAR Intents deposit open while no bridge-in route can start', () => {
    mockEffectiveNetwork = 'devnet';
    mockBridgeIn = { state: 'unavailable', reason: 'not-deployed', detail: 'l1Bridge has no code' };
    renderEntry(NEAR_CONFIG);

    expect(screen.getByTestId('bridge-connect-other-chain')).toBeEnabled();
  });

  it('opens the Deposit flow on NEAR Intents only, and its back returns to the walkthrough', () => {
    renderEntry(NEAR_CONFIG);

    fireEvent.click(screen.getByTestId('bridge-connect-other-chain'));

    const flow = screen.getByTestId('deposit-flow');
    expect(flow).toHaveAttribute('data-relay', 'none');
    expect(flow).toHaveAttribute('data-near', NEAR_CONFIG.serviceUrl);
    expect(flow).toHaveAttribute('data-cause', 'off');
    expect(screen.queryByRole('button', { name: 'bridgeConnectWalletAction' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'near back' }));

    expect(screen.queryByTestId('deposit-flow')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'bridgeConnectWalletAction' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves for Home from the close of the NEAR Intents flow', () => {
    renderEntry(NEAR_CONFIG);
    fireEvent.click(screen.getByTestId('bridge-connect-other-chain'));

    fireEvent.click(screen.getByRole('button', { name: 'near exit' }));

    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('returns to the walkthrough on mobile back, and registers no handler once it is back', () => {
    renderEntry(NEAR_CONFIG);
    fireEvent.click(screen.getByTestId('bridge-connect-other-chain'));
    expect(mockBackHandlers).toHaveLength(1);

    act(() => {
      expect(mockBackHandlers[0]?.()).toBe(true);
    });

    expect(screen.getByRole('button', { name: 'bridgeConnectWalletAction' })).toBeInTheDocument();
    expect(mockBackHandlers).toHaveLength(0);
  });

  it('keeps the NEAR Intents flow open when a wallet connects meanwhile', () => {
    const view = renderEntry(NEAR_CONFIG);
    fireEvent.click(screen.getByTestId('bridge-connect-other-chain'));

    mockConnection = { address: '0xabc', connected: true };
    view.rerender(
      <WalletDepositEntry
        midenAccount={ACCOUNT}
        nearConfig={NEAR_CONFIG}
        onClose={onClose}
        onExit={onExit}
        reportDeposit={mockReportDeposit}
      />
    );

    expect(screen.getByTestId('deposit-flow')).toBeInTheDocument();
    expect(screen.queryByTestId('bridge-deposit-screen')).not.toBeInTheDocument();
  });

  it('opens the NEAR Intents flow from the connected wallet form, and its back returns to that form', () => {
    mockConnection = { address: '0xabc', connected: true };
    renderEntry(NEAR_CONFIG);

    fireEvent.click(screen.getByRole('button', { name: 'other chain' }));

    expect(screen.getByTestId('deposit-flow')).toBeInTheDocument();
    expect(screen.queryByTestId('bridge-deposit-screen')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'near back' }));

    expect(screen.getByTestId('bridge-deposit-screen')).toBeInTheDocument();
  });

  it('gives the connected wallet form no NEAR Intents action while NEAR Intents is off', () => {
    mockConnection = { address: '0xabc', connected: true };
    renderEntry(null);

    expect(screen.getByTestId('bridge-deposit-screen')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'other chain' })).not.toBeInTheDocument();
  });
});

it('reports a displayed wallet connection failure after 1000 ms without its text', async () => {
  jest.useFakeTimers();
  mockConnectionError = 'private connection failure';
  jest.mocked(reportUserVisibleError).mockClear();
  try {
    renderEntry();
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1000);
    });
    expect(reportUserVisibleError).toHaveBeenCalledWith('raw_bridge_connect_failed', 'notice');
  } finally {
    mockConnectionError = null;
    jest.useRealTimers();
  }
});

describe('WalletDepositEntry web connect failure (#2109)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('shows the failure when the connect modal cannot open instead of leaving the button dead', async () => {
    mockOpenConnectModal = jest.fn().mockRejectedValue(new Error('WalletConnect relay unreachable'));
    renderEntry();

    fireEvent.click(screen.getByRole('button', { name: 'bridgeConnectWalletAction' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('WalletConnect relay unreachable');
  });

  it('clears the failure on the next attempt that opens', async () => {
    mockOpenConnectModal = jest.fn().mockRejectedValueOnce(new Error('first failure')).mockResolvedValue(undefined);
    renderEntry();
    const connect = screen.getByRole('button', { name: 'bridgeConnectWalletAction' });

    fireEvent.click(connect);
    expect(await screen.findByRole('alert')).toHaveTextContent('first failure');
    fireEvent.click(connect);

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('shows a localized fallback when the failure carries no message', async () => {
    mockOpenConnectModal = jest.fn().mockRejectedValue('refused');
    renderEntry();

    fireEvent.click(screen.getByRole('button', { name: 'bridgeConnectWalletAction' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('bridgeConnectPickerFailed');
  });

  it('shows the failure when switching wallets cannot reopen the picker', async () => {
    mockConnection = { address: '0xabc', connected: true };
    mockDisconnect = jest.fn(async () => {
      mockConnection = { address: undefined, connected: false };
    });
    mockOpenConnectModal = jest.fn().mockRejectedValue(new Error('picker refused'));
    renderEntry();

    fireEvent.click(screen.getByRole('button', { name: 'switch' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('picker refused');
  });
});
