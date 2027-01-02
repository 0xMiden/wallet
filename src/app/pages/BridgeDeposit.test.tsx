import React from 'react';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { RelayServiceState } from 'lib/evm-relay/use-relay-service';
import type { NearIntentsCatalog, NearIntentsConfig } from 'lib/one-click/types';
import {
  createLocationState,
  HistoryAction,
  navigate,
  Provider as WoozieProvider,
  resetHistoryPosition
} from 'lib/woozie';
import type { NearIntentsCatalogState } from 'screens/near-intents-flow/useNearIntentsCatalog';

import { BridgeDeposit } from './BridgeDeposit';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));
const mockBridgeEmittedSteps: unknown[] = [];
const mockBeginFlow = jest.fn((_flow: string) => ({
  flowId: 'flow-bridge-1',
  runId: 'run-bridge-123456789012',
  complete: jest.fn(),
  cancel: jest.fn(),
  fail: jest.fn(),
  step: jest.fn()
}));
jest.mock('lib/telemetry', () => ({
  beginFlow: (flow: string) => mockBeginFlow(flow),
  classifyError: () => 'rpc'
}));
jest.mock('lib/telemetry/report-flow', () => ({
  reportTelemetryEvent: (event: unknown) => mockBridgeEmittedSteps.push(event)
}));

// The network banner tops every page of this route. Its sheet and the effective-endpoint lookup are tested in their
// own suites; stubbing only those keeps the banner itself real here, so the assertion is not on a stub.
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getTestNetworkNameKey: () => 'testnet',
  getEffectiveNetworkName: () => 'testnet'
}));
jest.mock('components/NetworkModeSheet', () => ({ NetworkModeSheet: () => null }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// The current account: a case removes it to read the page with no account.
let mockAccount: { publicKey: string } | null = { publicKey: 'miden-account' };
jest.mock('lib/store', () => ({
  useWalletStore: (select: (state: { currentAccount: { publicKey: string } | null }) => unknown) =>
    select({ currentAccount: mockAccount })
}));

// The deposit mode that the user or the document prefers. As the real hook does, `deposit-address` falls back to
// `connect-wallet` when the relay is not available.
let mockPreferredMode: 'connect-wallet' | 'deposit-address' = 'deposit-address';
const mockUseDepositMode = jest.fn((relayAvailable: boolean) =>
  mockPreferredMode === 'deposit-address' && relayAvailable ? 'deposit-address' : 'connect-wallet'
);
jest.mock('lib/settings/deposit-mode', () => ({
  useDepositMode: (relayAvailable: boolean) => mockUseDepositMode(relayAvailable)
}));

// The connect-wallet entry has its own suite. The stub shows what it was given and offers its back and its close.
jest.mock('app/templates/EvmConnectModal/WalletDepositEntry', () => ({
  WalletDepositEntry: ({
    midenAccount,
    nearConfig,
    reportDeposit,
    onClose,
    onExit
  }: {
    midenAccount: { publicKey: string };
    nearConfig: { serviceUrl: string } | null;
    reportDeposit?: unknown;
    onClose: () => void;
    onExit: () => void;
  }) => (
    <div
      data-testid="wallet-deposit-entry"
      data-account={midenAccount.publicKey}
      data-near={nearConfig?.serviceUrl ?? 'none'}
      data-reports={String(typeof reportDeposit === 'function')}
    >
      <button type="button" onClick={onClose}>
        entry back
      </button>
      <button type="button" onClick={onExit}>
        entry exit
      </button>
    </div>
  )
}));
jest.mock('app/hooks/useMidenFaucetId', () => ({ __esModule: true, default: () => 'usdcx' }));

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticMedium: jest.fn() }));
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBridgeConfigSnapshot: () => ({ status: 'ready' })
}));

// The relay: off unless a case turns it on. With it on, the account has a relay source unless a case removes it.
let mockRelayOn = false;
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  getRelayConfig: () => (mockRelayOn ? { chains: {} } : null)
}));
jest.mock('lib/evm-relay/base-url', () => ({ getRelayBaseUrl: () => (mockRelayOn ? 'https://relay.test' : null) }));
const RELAY = '0x00000000000000000000000000000000000000e5';
let mockRelaySource: { accountPublicKey: string; address: string } | null = null;
jest.mock('lib/evm-relay/source', () => ({ relaySourceOf: () => mockRelaySource }));
// The relay service (`GET /v1/chains`): it serves the one chain of the relay token below, unless a case says otherwise.
let mockService: RelayServiceState = {
  status: 'ready',
  service: { mode: 'sponsor', executor: '0x00000000000000000000000000000000000000e1', chains: [1] }
};
jest.mock('lib/evm-relay/use-relay-service', () => ({
  useRelayService: (enabled: boolean) => (enabled ? mockService : { status: 'off' })
}));
jest.mock('app/templates/EvmConnectModal/relay-token-choices', () => ({
  ...jest.requireActual('app/templates/EvmConnectModal/relay-token-choices'),
  depositSourceNetworks: () => [],
  relayTokenChoices: () => [
    {
      option: {
        id: '1:ETH',
        symbol: 'ETH',
        receivedSymbol: 'ETH',
        logoFaucetId: undefined,
        network: { id: 'ethereum', name: 'Ethereum' }
      },
      chainId: 1,
      token: 'ETH',
      address: '0x0000000000000000000000000000000000000000',
      routes: ['agglayer']
    }
  ]
}));

// NEAR Intents: off unless a case sets a config. Its flow is stubbed; `DepositFlow` has its own suite.
let mockNearConfig: NearIntentsConfig | null = null;
jest.mock('lib/one-click/config', () => ({ useNearIntentsConfig: () => mockNearConfig }));
let mockCatalogState: NearIntentsCatalogState = { status: 'unavailable' };
jest.mock('screens/near-intents-flow/useNearIntentsCatalog', () => ({
  useNearIntentsCatalog: (config: NearIntentsConfig | null) =>
    config === null ? { status: 'unavailable' } : mockCatalogState
}));
jest.mock('app/templates/EvmConnectModal/NearDepositFlow', () => ({
  NearDepositFlow: () => <div data-testid="near-deposit-flow" />
}));

jest.mock('components/ui/Button', () => ({
  Button: ({ title, onClick }: { title?: string; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {title}
    </button>
  )
}));

let mockScreenInstances = 0;
jest.mock('app/templates/EvmConnectModal/EvmBridgeDepositScreen', () => ({
  EvmBridgeDepositScreen: ({
    evmAddress,
    relaySource,
    pendingDepositId,
    initialForm,
    onClose,
    onExit
  }: {
    evmAddress: string;
    relaySource?: { address: string };
    pendingDepositId?: string;
    initialForm?: { chainId: number; token: unknown; amount: string; route?: string };
    onClose: () => void;
    onExit?: () => void;
  }) => {
    const [instance] = React.useState(() => ++mockScreenInstances);
    return (
      <div
        data-testid="bridge-deposit-screen"
        data-instance={String(instance)}
        data-source={evmAddress}
        data-relay={relaySource?.address ?? 'none'}
        data-pending={pendingDepositId ?? 'none'}
        data-form={initialForm === undefined ? 'none' : JSON.stringify(initialForm)}
      >
        <button type="button" onClick={onClose}>
          back
        </button>
        {onExit && (
          <button type="button" onClick={onExit}>
            exit
          </button>
        )}
      </div>
    );
  }
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: { WarningFill: 'WarningFill', ArrowLeft: 'ArrowLeft', Close: 'Close', ChevronLeft: 'ChevronLeft' }
}));

const NEAR_CONFIG: NearIntentsConfig = { serviceUrl: 'https://one-click.test', chains: [], midenAssets: [] };
const CATALOG: NearIntentsCatalog = {
  chains: [
    {
      id: 'sol',
      name: 'Solana',
      addressKind: 'solana',
      tokens: [
        {
          symbol: 'SOL',
          asset: { assetId: 'sol:SOL', blockchain: 'sol', symbol: 'SOL', decimals: 9 },
          outputs: [{ assetId: 'miden:wsol', blockchain: 'miden', symbol: 'wSOL', decimals: 8, faucetId: 'wsol' }]
        }
      ]
    }
  ]
};

let warn: jest.SpyInstance;
beforeEach(() => {
  mockService = {
    status: 'ready',
    service: { mode: 'sponsor', executor: '0x00000000000000000000000000000000000000e1', chains: [1] }
  };
  mockRelayOn = false;
  mockRelaySource = null;
  mockScreenInstances = 0;
  mockNearConfig = null;
  mockAccount = { publicKey: 'miden-account' };
  mockPreferredMode = 'deposit-address';
  mockUseDepositMode.mockClear();
  mockCatalogState = { status: 'ready', catalog: CATALOG };
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  navigate('/bridge/deposit', HistoryAction.Replace);
  resetHistoryPosition();
});
afterEach(() => {
  warn.mockRestore();
  cleanup();
});

describe('BridgeDeposit: deposit-address mode, the relay serves the account', () => {
  beforeEach(() => {
    mockRelayOn = true;
    mockRelaySource = { accountPublicKey: 'miden-account', address: RELAY };
  });

  it('opens the deposit screen on the relay address, with no connect step', () => {
    render(<BridgeDeposit />);

    const depositScreen = screen.getByTestId('bridge-deposit-screen');
    expect(depositScreen).toHaveAttribute('data-source', RELAY);
    expect(depositScreen).toHaveAttribute('data-relay', RELAY);
    expect(screen.queryByTestId('wallet-deposit-entry')).not.toBeInTheDocument();
    expect(mockUseDepositMode).toHaveBeenLastCalledWith(true);
  });

  it('opens the relay flow on the pending deposit that the query names', () => {
    navigate('/bridge/deposit?pending=pending-7', HistoryAction.Replace);
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    expect(screen.getByTestId('bridge-deposit-screen')).toHaveAttribute('data-pending', 'pending-7');
  });

  it.each<'deposit-address' | 'connect-wallet'>(['deposit-address', 'connect-wallet'])(
    'opens the relay flow on the form of a retry in the %s mode',
    mode => {
      mockPreferredMode = mode;
      navigate(
        '/bridge/deposit?tokenKind=CIRCLE_USDC&tokenId=&chainId=8453&route=epoch&amount=11.397875&retry=1',
        HistoryAction.Replace
      );
      render(
        <WoozieProvider>
          <BridgeDeposit />
        </WoozieProvider>
      );

      expect(JSON.parse(screen.getByTestId('bridge-deposit-screen').dataset.form ?? '')).toEqual({
        token: 'CIRCLE_USDC',
        chainId: 8453,
        route: 'epoch',
        amount: '11.397875'
      });
    }
  );

  it('opens a new deposit when the form of a retry does not read back', () => {
    navigate('/bridge/deposit?retry=1&tokenKind=CIRCLE_USDC&amount=abc', HistoryAction.Replace);
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    expect(screen.getByTestId('bridge-deposit-screen')).toHaveAttribute('data-form', 'none');
  });

  it('names no pending deposit without the query, and leaves for Home from the close', () => {
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    expect(screen.getByTestId('bridge-deposit-screen')).toHaveAttribute('data-pending', 'none');
    fireEvent.click(screen.getByRole('button', { name: 'exit' }));
    expect(createLocationState()).toMatchObject({ pathname: '/' });
  });

  it.each(['/', '/receive'])('returns to %s on back', async origin => {
    navigate(origin, HistoryAction.Replace);
    navigate('/bridge/deposit');
    render(<BridgeDeposit />);

    fireEvent.click(screen.getByRole('button', { name: 'back' }));

    await waitFor(() => expect(createLocationState().pathname).toBe(origin));
    expect(createLocationState()).toMatchObject({ trigger: HistoryAction.Pop, historyPosition: 0 });
  });

  it('uses an explicit close handler for back and close when provided', () => {
    const onClose = jest.fn();
    render(<BridgeDeposit onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    fireEvent.click(screen.getByRole('button', { name: 'exit' }));

    expect(onClose).toHaveBeenCalledTimes(2);
    expect(createLocationState().pathname).toBe('/bridge/deposit');
  });

  it('opens the relay screen when NEAR Intents serves the account too', () => {
    mockNearConfig = NEAR_CONFIG;
    render(<BridgeDeposit />);

    expect(screen.getByTestId('bridge-deposit-screen')).toHaveAttribute('data-relay', RELAY);
    expect(screen.queryByTestId('near-deposit-flow')).not.toBeInTheDocument();
  });

  it('opens NEAR Intents, with no relay route, when the deposit service cannot be reached', () => {
    mockService = { status: 'unreachable', error: new Error('relay (404 not_found)') };
    mockNearConfig = NEAR_CONFIG;
    render(<BridgeDeposit />);

    expect(screen.getByTestId('near-deposit-flow')).toBeInTheDocument();
    expect(screen.queryByTestId('bridge-deposit-screen')).not.toBeInTheDocument();
  });

  it('says the deposit service cannot be reached when NEAR Intents is off too', () => {
    mockService = { status: 'unreachable', error: new Error('relay (404 not_found)') };
    render(<BridgeDeposit />);

    const notice = screen.getByTestId('deposit-unavailable');
    expect(notice).toHaveAttribute('data-cause', 'unreachable');
    expect(notice).toHaveTextContent('depositFlowUnavailableUnreachable');
    expect(warn).toHaveBeenCalledWith('[deposit] the Deposit flow is not available:', 'unreachable');
  });
});

describe('BridgeDeposit fund step progression', () => {
  beforeEach(() => {
    mockRelayOn = true;
    mockRelaySource = { accountPublicKey: 'miden-account', address: RELAY };
    mockBridgeEmittedSteps.length = 0;
    mockBeginFlow.mockClear();
  });

  it('starts the fund flow at select_amount, with no connect step, and records the close', () => {
    const view = render(<BridgeDeposit onClose={jest.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    view.unmount();

    expect(mockBeginFlow).toHaveBeenCalledWith('fund');
    expect(mockBridgeEmittedSteps).toMatchObject([
      { phase: 'step', flow: 'fund', step: 'select_amount', stepAction: 'close', order: 1 }
    ]);
  });

  it('records a leave from select_amount when the page unmounts with no close', () => {
    const view = render(<BridgeDeposit />);

    view.unmount();

    expect(mockBridgeEmittedSteps).toMatchObject([
      { phase: 'step', flow: 'fund', step: 'select_amount', stepAction: 'leave', order: 1 }
    ]);
  });
});

describe('BridgeDeposit: connect-wallet mode', () => {
  beforeEach(() => {
    mockPreferredMode = 'connect-wallet';
    mockRelayOn = true;
    mockRelaySource = { accountPublicKey: 'miden-account', address: RELAY };
  });

  it('opens the connect-wallet entry, not the relay flow, while the relay serves the account', () => {
    render(<BridgeDeposit />);

    const entry = screen.getByTestId('wallet-deposit-entry');
    expect(entry).toHaveAttribute('data-account', 'miden-account');
    expect(entry).toHaveAttribute('data-near', 'none');
    expect(entry).toHaveAttribute('data-reports', 'true');
    expect(screen.queryByTestId('bridge-deposit-screen')).not.toBeInTheDocument();
    expect(mockUseDepositMode).toHaveBeenLastCalledWith(true);
  });

  it('gives the entry the NEAR Intents config while NEAR Intents is on', () => {
    mockNearConfig = NEAR_CONFIG;
    render(<BridgeDeposit />);

    expect(screen.getByTestId('wallet-deposit-entry')).toHaveAttribute('data-near', NEAR_CONFIG.serviceUrl);
    expect(screen.queryByTestId('near-deposit-flow')).not.toBeInTheDocument();
  });

  it.each(['/', '/receive'])('returns to %s on back', async origin => {
    navigate(origin, HistoryAction.Replace);
    navigate('/bridge/deposit');
    render(<BridgeDeposit />);

    fireEvent.click(screen.getByRole('button', { name: 'entry back' }));

    await waitFor(() => expect(createLocationState().pathname).toBe(origin));
    expect(createLocationState()).toMatchObject({ trigger: HistoryAction.Pop, historyPosition: 0 });
  });

  it('returns a deposit opened without history to Home without adding a history entry', () => {
    render(<BridgeDeposit />);

    fireEvent.click(screen.getByRole('button', { name: 'entry back' }));

    expect(createLocationState()).toMatchObject({ pathname: '/', trigger: HistoryAction.Replace, historyPosition: 0 });
  });

  it('leaves for Home from the close', () => {
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'entry exit' }));
    expect(createLocationState()).toMatchObject({ pathname: '/' });
  });

  it('uses an explicit close handler for back and close when provided', () => {
    const onClose = jest.fn();
    render(<BridgeDeposit onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'entry back' }));
    fireEvent.click(screen.getByRole('button', { name: 'entry exit' }));

    expect(onClose).toHaveBeenCalledTimes(2);
    expect(createLocationState().pathname).toBe('/bridge/deposit');
  });
});

describe('BridgeDeposit: a pending relay deposit', () => {
  beforeEach(() => {
    mockPreferredMode = 'connect-wallet';
    navigate('/bridge/deposit?pending=pending-7', HistoryAction.Replace);
  });

  it('opens the relay flow on the pending deposit in connect-wallet mode', () => {
    mockRelayOn = true;
    mockRelaySource = { accountPublicKey: 'miden-account', address: RELAY };
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    const depositScreen = screen.getByTestId('bridge-deposit-screen');
    expect(depositScreen).toHaveAttribute('data-pending', 'pending-7');
    expect(depositScreen).toHaveAttribute('data-relay', RELAY);
    expect(screen.queryByTestId('wallet-deposit-entry')).not.toBeInTheDocument();
  });

  it('opens the connect-wallet entry when the account has no relay source', () => {
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    expect(screen.getByTestId('wallet-deposit-entry')).toBeInTheDocument();
    expect(screen.queryByTestId('bridge-deposit-screen')).not.toBeInTheDocument();
  });

  it('remounts DepositFlow and clears ?new=1 when navigated with the reset param', async () => {
    mockPreferredMode = 'deposit-address';
    mockRelayOn = true;
    mockRelaySource = { accountPublicKey: 'miden-account', address: RELAY };
    navigate('/bridge/deposit?pending=dep-1', HistoryAction.Replace);
    render(
      <WoozieProvider>
        <BridgeDeposit />
      </WoozieProvider>
    );

    const first = screen.getByTestId('bridge-deposit-screen');
    expect(first).toHaveAttribute('data-pending', 'dep-1');
    const firstInstance = first.getAttribute('data-instance');

    navigate('/bridge/deposit?new=1', HistoryAction.Replace);

    await waitFor(() => {
      const next = screen.getByTestId('bridge-deposit-screen');
      expect(next.getAttribute('data-instance')).not.toBe(firstInstance);
      expect(next).toHaveAttribute('data-pending', 'none');
    });
    expect(createLocationState()).toMatchObject({
      pathname: '/bridge/deposit',
      search: '',
      trigger: HistoryAction.Replace
    });
  });
});

describe('BridgeDeposit: the relay is not available', () => {
  it('falls back to the connect-wallet entry when the relay is off, under deposit-address mode', () => {
    render(<BridgeDeposit />);

    expect(screen.getByTestId('wallet-deposit-entry')).toBeInTheDocument();
    expect(screen.queryByTestId('deposit-unavailable')).not.toBeInTheDocument();
    expect(mockUseDepositMode).toHaveBeenLastCalledWith(false);
  });

  it('falls back to the connect-wallet entry when the account has no deposit address', () => {
    mockRelayOn = true;
    render(<BridgeDeposit />);

    expect(screen.getByTestId('wallet-deposit-entry')).toBeInTheDocument();
    expect(screen.queryByTestId('deposit-unavailable')).not.toBeInTheDocument();
  });

  it('gives the entry the NEAR Intents config, so NEAR Intents stays reachable', () => {
    mockNearConfig = NEAR_CONFIG;
    render(<BridgeDeposit />);

    expect(screen.getByTestId('wallet-deposit-entry')).toHaveAttribute('data-near', NEAR_CONFIG.serviceUrl);
    expect(screen.queryByTestId('near-deposit-flow')).not.toBeInTheDocument();
  });
});

describe('BridgeDeposit: no account', () => {
  beforeEach(() => {
    mockAccount = null;
  });

  it('says the flow is not available, under the network banner', () => {
    mockNearConfig = NEAR_CONFIG;
    render(<BridgeDeposit />);

    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();
    const notice = screen.getByTestId('deposit-unavailable');
    expect(notice).toHaveAttribute('data-cause', 'off');
    expect(notice).toHaveTextContent('depositFlowUnavailableTitle');
    expect(notice).toHaveTextContent('depositFlowUnavailableOff');
    expect(screen.queryByTestId('wallet-deposit-entry')).not.toBeInTheDocument();
    expect(warn.mock.calls.filter(([message]) => String(message).startsWith('[deposit]'))).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith('[deposit] the Deposit flow is not available:', 'off');
  });

  it('says the account has no deposit address when the relay is on', () => {
    mockRelayOn = true;
    render(<BridgeDeposit />);

    const notice = screen.getByTestId('deposit-unavailable');
    expect(notice).toHaveAttribute('data-cause', 'no-address');
    expect(notice).toHaveTextContent('depositFlowUnavailableNoAddress');
    expect(warn).toHaveBeenCalledWith('[deposit] the Deposit flow is not available:', 'no-address');
  });

  it('leaves with Done and goes Home with the close', () => {
    render(<BridgeDeposit />);

    fireEvent.click(screen.getByRole('button', { name: 'done' }));
    expect(createLocationState()).toMatchObject({ pathname: '/', trigger: HistoryAction.Replace });

    navigate('/bridge/deposit', HistoryAction.Replace);
    cleanup();
    render(<BridgeDeposit />);
    fireEvent.click(screen.getByTestId('flow-close'));
    expect(createLocationState()).toMatchObject({ pathname: '/' });
  });
});
