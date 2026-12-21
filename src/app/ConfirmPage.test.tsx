/* eslint-disable no-restricted-globals */
import React from 'react';

import { Address, SigningInputs, SigningInputsType, Word } from '@miden-sdk/miden-sdk/lazy';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { expectDomainNeverClipped } from 'components/ui/dapp-origin-test-utils';
import { useMidenContext, useAccount } from 'lib/miden/front';
import { getNetworkId } from 'lib/miden-chain/constants';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { useRetryableSWR } from 'lib/swr';
import { snapshotCrashDiagnostics } from 'lib/telemetry/crash-diagnostics';
import * as userVisibleErrors from 'lib/telemetry/user-visible-error';
import { useLocation } from 'lib/woozie';

import { simulatedBytesToView, type TxAssetView } from './confirm/decode';
import { noteFlowFromSimulatedBytes, type NoteFlow } from './confirm/note-flow';
import { toSimulatedEffectsWire } from './confirm/simulated-wire';
import ConfirmPage from './ConfirmPage';
import { ConfirmPageSelectors } from './ConfirmPage.selectors';

jest.mock('lib/telemetry/user-visible-error', () => ({
  reportUserVisibleError: jest.fn(),
  isUserErrorId: (value: unknown) => jest.requireActual('lib/telemetry/user-visible-error').isUserErrorId(value),
  get USER_ERROR_SURFACES() {
    return jest.requireActual('lib/telemetry/user-visible-error').USER_ERROR_SURFACES;
  }
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// ESM wallet-adapter package: only the `PrivateDataPermission` enum is read.
jest.mock('@miden-sdk/miden-wallet-adapter-base', () => ({
  PrivateDataPermission: { UponRequest: 'UPON_REQUEST', Auto: 'AUTO' },
  AllowedPrivateData: { None: 0, Assets: 1, Notes: 2, Storage: 4, All: 65535 }
}));

// The `/lazy` SDK subpath is mapped to wasmMock, which lacks the members this
// component needs. Provide controllable stand-ins for the exact surface used.
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  Address: { fromAccountId: jest.fn() },
  FungibleAsset: jest.fn(),
  InputNoteState: {
    ConsumedAuthenticatedLocal: 'ConsumedAuthenticatedLocal',
    ConsumedUnauthenticatedLocal: 'ConsumedUnauthenticatedLocal',
    ConsumedExternal: 'ConsumedExternal'
  },
  NoteType: { Private: 0, Public: 1 },
  SigningInputs: { deserialize: jest.fn() },
  SigningInputsType: { TransactionSummary: 'TransactionSummary', Arbitrary: 'Arbitrary', Blind: 'Blind' },
  Word: { deserialize: jest.fn() }
}));

// `t` echoes the key back so rendered copy is assertable by key. It is a shared
// jest.fn so individual tests can override interpolation behaviour.
const t = jest.fn((key: string) => key);
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (...args: any[]) => (t as any)(...args) })
}));

jest.mock('lib/miden/front', () => ({
  useMidenContext: jest.fn(),
  useAccount: jest.fn(),
  MIDEN_METADATA: { decimals: 6, symbol: 'MIDEN', name: 'Miden' }
}));

jest.mock('lib/miden-chain/constants', () => ({
  getNetworkId: jest.fn(() => 'testnet')
}));

jest.mock('lib/settings/helpers', () => ({
  isDelegateProofEnabled: jest.fn(() => false)
}));

// The build's network unless a case puts the wallet on another.
let mockWalletNetwork: MIDEN_NETWORK_NAME | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return { ...actual, getEffectiveNetworkName: () => mockWalletNetwork ?? actual.getEffectiveNetworkName() };
});

jest.mock('lib/store', () => ({
  useWalletStore: { getState: jest.fn(() => ({ openTransactionModal: jest.fn() })) }
}));

jest.mock('lib/swr', () => ({
  useRetryableSWR: jest.fn()
}));

let mockBurnerShieldEnabled = false;
let mockBridgeSnapshotStatus: 'loading' | 'ready' = 'ready';
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useBurnerShieldEnabled: () => mockBurnerShieldEnabled,
  useBridgeConfigSnapshot: () => ({
    status: mockBridgeSnapshotStatus,
    network: 'mainnet',
    config: {
      network: 'mainnet',
      features: { burnerShield: mockBurnerShieldEnabled }
    }
  })
}));
jest.mock('app/components/shield/ShieldConfirmSheet', () => ({
  ShieldConfirmStandalone: ({ confirmId }: { confirmId: string }) => (
    <div data-testid="shield-confirm-standalone">{confirmId}</div>
  )
}));
jest.mock('lib/woozie', () => ({
  useLocation: jest.fn()
}));

const mockClipboardWrite = jest.fn();
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

// Layout/boundary wrappers: render children so `ConfirmDAppForm` mounts.
jest.mock('app/layouts/ContentContainer', () => ({
  __esModule: true,
  default: ({ children }: any) => <div data-testid="content-container">{children}</div>
}));
jest.mock('app/ErrorBoundary', () => ({
  __esModule: true,
  default: ({ children }: any) => <div data-testid="error-boundary">{children}</div>
}));
jest.mock('components/ui/Spinner', () => ({
  Spinner: () => <div data-testid="spinner" />
}));
const mockRetireLockoutRecord = jest.fn();
jest.mock('app/pages/Unlock', () => {
  const R = require('react');
  return {
    __esModule: true,
    default: ({ openForgotPasswordInFullPage }: any) => (
      <div data-testid="unlock" data-full-page={String(openForgotPasswordInFullPage)} />
    ),
    retireLockoutRecord: () => mockRetireLockoutRecord(),
    // The hook's contract, against the stubbed retire: once the wallet is ready, retire the record.
    useRetireLockoutOnReady: (ready: boolean) =>
      R.useEffect(() => {
        if (ready) mockRetireLockoutRecord();
      }, [ready])
  };
});
jest.mock('components/NetworkModeBanner', () => ({
  NetworkModeBanner: () => <div data-testid="network-mode-banner" />
}));

jest.mock('components/SpendingLimitChallenge', () => ({
  SpendingLimitChallenge: (props: any) => (
    <div data-testid="spending-limit-challenge">
      <span>{props.assessment.revision}</span>
      <button type="button" onClick={() => props.onResult({ id: 'ui-only-authorization' })}>
        authenticate-limit
      </button>
      <button type="button" onClick={() => props.onResult(undefined)}>
        cancel-limit
      </button>
    </div>
  )
}));

jest.mock('components/Button', () => ({
  ButtonVariant: { Primary: 'primary', Secondary: 'secondary', Ghost: 'ghost' },
  Button: ({
    children,
    title,
    onClick,
    isLoading,
    variant,
    className,
    type,
    size,
    disabled,
    'data-testid': dataTestId
  }: any) => (
    <button
      type={type ?? 'button'}
      onClick={onClick}
      disabled={disabled}
      data-loading={String(!!isLoading)}
      data-variant={variant}
      data-size={size}
      className={className}
      data-testid={dataTestId}
    >
      {children ?? title}
    </button>
  )
}));

// A recorder in front of the real telemetry: the real `useApprovalPrompt` runs, so the test sees whether the page
// begins an approval flow, not which arguments it passed to a stand-in.
const mockBeginFlow = jest.fn();
jest.mock('lib/telemetry', () => {
  const actual = jest.requireActual('lib/telemetry');
  return {
    ...actual,
    beginFlow: (...args: unknown[]) => {
      mockBeginFlow(...args);
      return actual.beginFlow(...args);
    }
  };
});

jest.mock('./confirm/note-flow', () => ({
  ...jest.requireActual('./confirm/note-flow'),
  noteFlowFromSimulatedBytes: jest.fn()
}));

// The real metadata read by default; a case that pins a rendered amount resolves its faucets to a known scale.
const mockFetchTokenMetadata = jest.fn();
jest.mock('lib/miden/metadata/fetch', () => ({
  ...jest.requireActual('lib/miden/metadata/fetch'),
  fetchTokenMetadata: (...args: unknown[]) => mockFetchTokenMetadata(...args)
}));

// Partial mock: `simulatedBytesToView` is stubbed so these UI tests don't touch the WASM SDK, and to prove
// the window never calls it.
jest.mock('./confirm/decode', () => ({
  ...jest.requireActual('./confirm/decode'),
  simulatedBytesToView: jest.fn()
}));

jest.mock('./atoms/Alert', () => {
  const actual = jest.requireActual<typeof import('./atoms/Alert')>('./atoms/Alert');
  return {
    __esModule: true,
    default: (props: React.ComponentProps<typeof actual.default>) => <actual.default {...props} data-testid="alert" />
  };
});
jest.mock('./icons/v2', () => ({
  Icon: ({ name }: any) => <span data-testid="icon" data-name={name} />,
  IconName: {
    Globe: 'Globe',
    WarningFill: 'WarningFill',
    Download: 'Download',
    FactCheck: 'FactCheck',
    FactAlert: 'FactAlert',
    FactCross: 'FactCross'
  }
}));

// ---------------------------------------------------------------------------
// Typed handles
// ---------------------------------------------------------------------------

const mockUseMidenContext = useMidenContext as jest.Mock;
const mockUseAccount = useAccount as jest.Mock;
const mockUseRetryableSWR = useRetryableSWR as jest.Mock;
const mockUseLocation = useLocation as jest.Mock;
const mockIsDelegateProofEnabled = isDelegateProofEnabled as jest.Mock;
const mockGetNetworkId = getNetworkId as jest.Mock;
const mockWord = Word as unknown as { deserialize: jest.Mock };
const mockSigningInputs = SigningInputs as unknown as { deserialize: jest.Mock };
const mockAddress = Address as unknown as { fromAccountId: jest.Mock };

const UPON_REQUEST = 'UPON_REQUEST';
const AUTO = 'AUTO';

const ctx = {
  ready: true,
  getDAppPayload: jest.fn(),
  confirmDAppPermission: jest.fn(),
  confirmDAppTransaction: jest.fn(),
  confirmDAppPrivateNotes: jest.fn(),
  confirmDAppSign: jest.fn(),
  confirmDAppAssets: jest.fn(),
  confirmDAppImportPrivateNote: jest.fn(),
  confirmDAppConsumableNotes: jest.fn(),
  confirmDAppUnlock: jest.fn(),
  simulateCustomTransaction: jest.fn()
};

const ACCOUNT = { name: 'Main', publicKey: 'mtst1account_ABCDpub', isPublic: true };

const APP_META = { name: 'DApp', description: 'x', iconUri: '' };

const baseFields = (origin = 'https://dapp.example.com') => ({
  origin,
  networkRpc: 'https://rpc.testnet.miden.io',
  appMeta: APP_META
});

const setPayload = (payload: any) => {
  mockUseRetryableSWR.mockReturnValue({ data: payload });
};

const b64 = (s: string) => Buffer.from(s, 'binary').toString('base64');

let consoleErrorSpy: jest.SpyInstance;
let consoleLogSpy: jest.SpyInstance;
let clickSpy: jest.SpyInstance;
let createObjSpy: jest.Mock;
let revokeObjSpy: jest.Mock;

beforeAll(() => {
  createObjSpy = jest.fn(() => 'blob:mock');
  revokeObjSpy = jest.fn();
  (URL as any).createObjectURL = createObjSpy;
  (URL as any).revokeObjectURL = revokeObjSpy;
  // jsdom logs "navigation not implemented" when an <a> with href is clicked.
  clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterAll(() => {
  clickSpy.mockRestore();
});

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchTokenMetadata.mockImplementation(
    jest.requireActual('lib/miden/metadata/fetch').fetchTokenMetadata as (...args: unknown[]) => unknown
  );
  t.mockImplementation((key: string) => key);
  ctx.ready = true;
  mockUseMidenContext.mockReturnValue(ctx);
  mockUseAccount.mockReturnValue(ACCOUNT);
  mockUseLocation.mockReturnValue({ search: '?id=req-1' });
  mockIsDelegateProofEnabled.mockReturnValue(false);
  mockGetNetworkId.mockReturnValue('testnet');
  consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  consoleErrorSpy.mockRestore();
  consoleLogSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// ConfirmPage (default export) gate
// ---------------------------------------------------------------------------

describe('ConfirmPage gate', () => {
  it('renders the Unlock screen when the context is not ready', () => {
    ctx.ready = false;
    setPayload({ type: 'assets', ...baseFields() });
    render(<ConfirmPage />);

    expect(screen.getByTestId('unlock')).toHaveAttribute('data-full-page', 'true');
    expect(screen.queryByTestId('content-container')).not.toBeInTheDocument();
    expect(screen.getByTestId('network-mode-banner')).toBeInTheDocument();
  });

  it('renders the confirm form inside the container/boundary/suspense when ready', () => {
    setPayload({ type: 'assets', ...baseFields() });
    render(<ConfirmPage />);

    expect(screen.getByTestId('content-container')).toBeInTheDocument();
    expect(screen.getByTestId('error-boundary')).toBeInTheDocument();
    expect(screen.queryByTestId('unlock')).not.toBeInTheDocument();
    // The banner (#875) tops the window, above the confirm form.
    const banner = screen.getByTestId('network-mode-banner');
    expect(banner.compareDocumentPosition(screen.getByTestId('content-container'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  });

  // The confirm window renders its own Unlock and never mounts PageRouter, so it retires the guess record
  // itself once the wallet is ready (#1192).
  it('retires the guess record once the wallet is ready', () => {
    setPayload({ type: 'assets', ...baseFields() });
    render(<ConfirmPage />);
    expect(mockRetireLockoutRecord).toHaveBeenCalledTimes(1);
  });

  it('leaves the guess record alone while the wallet is not ready', () => {
    ctx.ready = false;
    setPayload({ type: 'assets', ...baseFields() });
    render(<ConfirmPage />);
    expect(mockRetireLockoutRecord).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// ConfirmDAppForm — id derivation
// ---------------------------------------------------------------------------

describe('ConfirmDAppForm id derivation', () => {
  it.each([
    ['?foo=bar', 'missing'],
    ['?id=', 'empty']
  ])('annotates %s without retaining the route or id', (search, confirmationId) => {
    mockUseLocation.mockReturnValue({ search });
    setPayload({ type: 'assets', ...baseFields() });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    let failure: unknown;
    try {
      render(<ConfirmPage />);
    } catch (error) {
      failure = error;
    }
    expect(snapshotCrashDiagnostics(failure)).toEqual({ operation: 'confirm_payload', confirmationId });
    spy.mockRestore();
  });

  it('throws when the location has no id query param', () => {
    mockUseLocation.mockReturnValue({ search: '?foo=bar' });
    setPayload({ type: 'assets', ...baseFields() });
    // The throw happens during render; ErrorBoundary is a passthrough mock, so
    // it propagates out of render().
    expect(() => render(<ConfirmPage />)).toThrow('notIdentified');
  });
});

// ---------------------------------------------------------------------------
// connect payload
// ---------------------------------------------------------------------------

describe('connect payload', () => {
  const connectPayload = (overrides: any = {}) => ({
    type: 'connect',
    ...baseFields(),
    privateDataPermission: UPON_REQUEST,
    existingPermission: false,
    allowedPrivateData: ['balance'],
    ...overrides
  });

  it('renders the site, the connecting account and what the site will be able to do (UponRequest)', () => {
    setPayload(connectPayload());
    render(<ConfirmPage />);

    expect(screen.getByTestId('connect-origin')).toHaveAttribute('title', 'https://dapp.example.com');
    expect(screen.getByTestId('connect-account')).toHaveTextContent(ACCOUNT.name);
    expect(screen.getByText('connectFactsTitle')).toBeInTheDocument();
    // A public account: what it can see, what it asks for, what it can never do.
    expect(screen.getByTestId('connect-fact-balance')).toBeInTheDocument();
    expect(screen.getByTestId('connect-fact-transactions')).toBeInTheDocument();
    expect(screen.getByTestId('connect-fact-funds')).toBeInTheDocument();
    expect(screen.getByText('connectToWebsite')).toBeInTheDocument();
    // UponRequest + public account => no private-data checkbox.
    expect(screen.queryByTestId('connect-private-data-consent')).not.toBeInTheDocument();
    // Confirm/decline labels.
    expect(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton)).toHaveTextContent('connect');
    const declineButton = screen.getByText('deny').closest('button')!;
    expect(declineButton).toBeInTheDocument();
    // Only layout survives on the decline button: no restyled text color/weight
    // or transition fighting the Secondary variant's own anatomy.
    expect(declineButton).toHaveClass('w-full');
    expect(declineButton.className).not.toMatch(/text-ink|font-medium|transition/);
  });

  describe('network the dApp claims', () => {
    beforeEach(() => {
      mockWalletNetwork = MIDEN_NETWORK_NAME.MAINNET;
      t.mockImplementation((key: string, values?: Record<string, string>) =>
        values ? `${key}:${Object.values(values).join(',')}` : key
      );
    });
    afterEach(() => {
      mockWalletNetwork = undefined;
    });

    it("warns when it is not the wallet's network, naming both", () => {
      setPayload(connectPayload({ network: MIDEN_NETWORK_NAME.TESTNET }));
      render(<ConfirmPage />);

      expect(screen.getByTestId('dapp-network-mismatch')).toHaveTextContent('dappNetworkMismatch:testnet,mainnet');
    });

    it.each<[string, string | undefined]>([
      ['claims the network the wallet is on', MIDEN_NETWORK_NAME.MAINNET],
      ['claims no network', undefined]
    ])('does not warn when the dApp %s', (_label, network) => {
      setPayload(connectPayload({ network }));
      render(<ConfirmPage />);

      expect(screen.getByTestId('connect-account')).toBeInTheDocument();
      expect(screen.queryByTestId('dapp-network-mismatch')).not.toBeInTheDocument();
    });
  });

  it('auto-confirms an existing permission once, however often the form renders', () => {
    setPayload(connectPayload({ existingPermission: true }));
    const { rerender } = render(<ConfirmPage />);
    rerender(<ConfirmPage />);

    expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1);
    expect(ctx.confirmDAppPermission).toHaveBeenCalledWith('req-1', true, ACCOUNT.publicKey, UPON_REQUEST, ['balance']);
  });

  it('shows the error with Retry when the automatic answer to an existing permission fails, and Retry answers again', async () => {
    // The wallet could not read the account's key after the approval (#1471).
    ctx.confirmDAppPermission.mockRejectedValue(new Error('Account not found'));
    try {
      setPayload(connectPayload({ existingPermission: true }));
      render(<ConfirmPage />);

      await waitFor(() => expect(screen.getByText(/^Account not found\./)).toBeInTheDocument());
      const retry = screen.getByTestId(ConfirmPageSelectors.ConnectAction_RetryButton);
      expect(retry).toHaveTextContent('retry');
      expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1);

      ctx.confirmDAppPermission.mockResolvedValue(undefined);
      await act(async () => {
        fireEvent.click(retry);
      });

      await waitFor(() => expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(2));
      expect(ctx.confirmDAppPermission).toHaveBeenLastCalledWith('req-1', true, ACCOUNT.publicKey, UPON_REQUEST, [
        'balance'
      ]);
    } finally {
      ctx.confirmDAppPermission.mockReset();
    }
  });

  it('retries an existing permission with Auto private data on a private account without asking for the consent box', async () => {
    // The consent was given when the session was saved; a new connect still asks for it (the unchecked-box case below).
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    ctx.confirmDAppPermission.mockRejectedValue(new Error('Account not found'));
    try {
      setPayload(connectPayload({ existingPermission: true, privateDataPermission: AUTO }));
      render(<ConfirmPage />);

      await waitFor(() => expect(screen.getByText(/^Account not found\./)).toBeInTheDocument());
      expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1);

      ctx.confirmDAppPermission.mockResolvedValue(undefined);
      await act(async () => {
        fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_RetryButton));
      });

      await waitFor(() => expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(2));
      expect(ctx.confirmDAppPermission).toHaveBeenLastCalledWith('req-1', true, ACCOUNT.publicKey, AUTO, ['balance']);
      expect(screen.queryByTestId('connect-error')).not.toBeInTheDocument();
    } finally {
      ctx.confirmDAppPermission.mockReset();
    }
  });

  it('holds Connect for a new permission with Auto private data on a private account until the consent box is ticked', async () => {
    // A forced connect, or one under another app name, reaches the page as a new permission (#1471).
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    ctx.confirmDAppPermission.mockResolvedValue(undefined);
    try {
      setPayload(connectPayload({ existingPermission: false, privateDataPermission: AUTO }));
      render(<ConfirmPage />);

      const connect = screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton);
      expect(connect).toBeDisabled();
      await act(async () => {
        fireEvent.click(connect);
      });
      expect(ctx.confirmDAppPermission).not.toHaveBeenCalled();
      expect(screen.queryByTestId('connect-error')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('connect-private-data-consent'));
      expect(connect).toBeEnabled();
      await act(async () => {
        fireEvent.click(connect);
      });
      await waitFor(() => expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1));
      expect(ctx.confirmDAppPermission).toHaveBeenCalledWith('req-1', true, ACCOUNT.publicKey, AUTO, ['balance']);
    } finally {
      ctx.confirmDAppPermission.mockReset();
    }
  });

  it('shows the private-data checkbox when permission is Auto and account is non-public', () => {
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    setPayload(connectPayload({ privateDataPermission: AUTO }));
    render(<ConfirmPage />);

    expect(screen.getByTestId('connect-private-data-consent')).toHaveAttribute('aria-checked', 'false');
  });

  it('says a private account will be asked before each private-data read under Upon Request', () => {
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    setPayload(connectPayload());
    render(<ConfirmPage />);

    expect(screen.getByTestId('connect-fact-private-ask')).toHaveTextContent('confirmationRequired');
    expect(screen.queryByTestId('connect-fact-balance')).not.toBeInTheDocument();
  });

  it('shows the standing private-data scopes for Auto and asks when Auto allows no private data', () => {
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    setPayload(connectPayload({ privateDataPermission: AUTO, allowedPrivateData: 1 | 2 | 4 }));
    const { unmount } = render(<ConfirmPage />);

    expect(screen.getByTestId('connect-fact-private-auto')).toBeInTheDocument();
    expect(t).toHaveBeenCalledWith('connectFactReadPrivateDescription', { scopes: 'Assets, Notes, Storage' });
    unmount();

    setPayload(connectPayload({ privateDataPermission: AUTO, allowedPrivateData: 0 }));
    render(<ConfirmPage />);

    expect(screen.getByTestId('connect-fact-private-ask')).toBeInTheDocument();
    expect(screen.queryByTestId('connect-fact-private-auto')).not.toBeInTheDocument();
  });

  it('confirms the connection via onConfirm when the confirm button is clicked', async () => {
    ctx.confirmDAppPermission.mockResolvedValue(undefined);
    setPayload(connectPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton));
    });

    await waitFor(() =>
      expect(ctx.confirmDAppPermission).toHaveBeenLastCalledWith('req-1', true, ACCOUNT.publicKey, UPON_REQUEST, [
        'balance'
      ])
    );
  });

  it('keeps Connect disabled, with no error, while the private-data checkbox is unchecked', async () => {
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    setPayload(connectPayload({ privateDataPermission: AUTO }));
    render(<ConfirmPage />);

    expect(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton)).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton));
    });

    expect(screen.queryByTestId('connect-error')).not.toBeInTheDocument();
    expect(screen.getByTestId('connect-facts')).toBeInTheDocument();
    // The permission was never actually confirmed.
    expect(ctx.confirmDAppPermission).not.toHaveBeenCalled();
  });

  it('confirms once the private-data checkbox is checked', async () => {
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    ctx.confirmDAppPermission.mockResolvedValue(undefined);
    setPayload(connectPayload({ privateDataPermission: AUTO }));
    render(<ConfirmPage />);

    fireEvent.click(screen.getByTestId('connect-private-data-consent'));
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton));
    });

    await waitFor(() => expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1));
  });

  it('clears the connect error once Retry succeeds after a failed connect', async () => {
    mockUseAccount.mockReturnValue({ ...ACCOUNT, isPublic: false });
    ctx.confirmDAppPermission.mockRejectedValueOnce(new Error('network boom')).mockResolvedValue(undefined);
    try {
      setPayload(connectPayload({ privateDataPermission: AUTO }));
      render(<ConfirmPage />);

      fireEvent.click(screen.getByTestId('connect-private-data-consent'));
      await act(async () => {
        fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton));
      });
      await waitFor(() => expect(screen.getByTestId('connect-error')).toHaveTextContent('connectFailedTitle'));
      expect(screen.getByTestId('connect-error')).toHaveTextContent('connectRetryHint');

      await act(async () => {
        fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_RetryButton));
      });
      await waitFor(() => expect(screen.queryByTestId('connect-error')).not.toBeInTheDocument());
    } finally {
      ctx.confirmDAppPermission.mockReset();
    }
  });

  it('declines the connection and ignores concurrent clicks while a confirm is pending', async () => {
    // Deferred confirm keeps `confirming` true so the guard branches fire.
    let resolveConfirm: () => void = () => {};
    ctx.confirmDAppPermission.mockImplementation(() => new Promise<void>(res => (resolveConfirm = res)));
    setPayload(connectPayload());
    render(<ConfirmPage />);

    const confirmBtn = screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton);
    const declineBtn = screen.getByText('deny');

    // First click starts the (pending) confirm.
    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1);

    // Second confirm + a decline while pending are both swallowed by the guard.
    await act(async () => {
      fireEvent.click(confirmBtn);
      fireEvent.click(declineBtn);
    });
    expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveConfirm();
    });
  });

  it('declines the connection with confirmed=false', async () => {
    jest.useFakeTimers();
    ctx.confirmDAppPermission.mockResolvedValue(undefined);
    setPayload(connectPayload());
    try {
      render(<ConfirmPage />);
      await act(async () => fireEvent.click(screen.getByText('deny')));

      expect(ctx.confirmDAppPermission).toHaveBeenCalledWith('req-1', false, ACCOUNT.publicKey, UPON_REQUEST, [
        'balance'
      ]);
      act(() => jest.advanceTimersByTime(1300));
      expect(screen.queryByTestId('connect-error')).not.toBeInTheDocument();
      expect(userVisibleErrors.reportUserVisibleError).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['approve', 'decline', 'automatic_reconnect'] as const)(
    'reports only the closed confirmation origin %s',
    async origin => {
      jest.useFakeTimers();
      const canary = 'synthetic confirmation failure details';
      ctx.confirmDAppPermission.mockRejectedValueOnce(new Error(canary));
      setPayload(connectPayload({ existingPermission: origin === 'automatic_reconnect' }));

      try {
        const { rerender } = render(<ConfirmPage />);
        await act(async () => {
          if (origin === 'approve')
            fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton));
          if (origin === 'decline') fireEvent.click(screen.getByText('deny'));
        });
        expect(ctx.confirmDAppPermission).toHaveBeenCalledTimes(1);
        expect(ctx.confirmDAppPermission).toHaveBeenCalledWith(
          'req-1',
          origin !== 'decline',
          ACCOUNT.publicKey,
          UPON_REQUEST,
          ['balance']
        );
        await act(async () => {
          jest.advanceTimersByTime(300);
        });
        const notice = screen.getByTestId('connect-error');
        expect(notice).toHaveTextContent(canary);
        expect(notice).toHaveAttribute('role', 'alert');
        act(() => jest.advanceTimersByTime(999));
        expect(userVisibleErrors.reportUserVisibleError).not.toHaveBeenCalled();
        act(() => jest.advanceTimersByTime(1));
        expect(jest.mocked(userVisibleErrors.reportUserVisibleError).mock.calls).toEqual([
          [
            'raw_confirm_approval_failed',
            'notice',
            { kind: 'confirm_approval_failure', confirmApprovalFailureOrigin: origin }
          ]
        ]);

        rerender(<ConfirmPage />);
        act(() => jest.advanceTimersByTime(5000));
        expect(userVisibleErrors.reportUserVisibleError).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    }
  );

  it('falls back to the generic error message when the thrown error has none', async () => {
    ctx.confirmDAppPermission.mockRejectedValue({});
    setPayload(connectPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConnectAction_ConnectButton));
    });

    await waitFor(() => expect(screen.getByText(/^smthWentWrong\./)).toBeInTheDocument());
  });
});

// ---------------------------------------------------------------------------
// transaction / consume payloads (+ PayloadContent)
// ---------------------------------------------------------------------------

describe('transaction payload', () => {
  const txPayload = () => ({
    type: 'transaction',
    ...baseFields(),
    sourcePublicKey: 'src_key',
    preview: {},
    transactionMessages: [
      'Transfer note from faucet:',
      'mtst1faucetfaucetfaucet',
      // The backend (`formatSendTransactionPreview` / `formatConsumeTransactionPreview`)
      // already applies the faucet's real decimals, so the amount arrives display-ready.
      'From, mtst1senderaddress',
      'Amount, -1.5',
      'Recipient, mtst1abcdef_ghij',
      'Note Type, Private',
      // Lines the view does not lay out itself are still listed, as written.
      'Fee, 5',
      'NoComma'
    ]
  });

  it('renders the transaction rows with amount/recipient/plain formatting', () => {
    setPayload(txPayload());
    render(<ConfirmPage />);

    // The requesting site, by origin, in the request card.
    expect(screen.getByTestId('confirm-request-origin')).toHaveAttribute('title', 'https://dapp.example.com');
    // The sending account is the movement card's first party.
    expect(screen.getByText(ACCOUNT.name)).toBeInTheDocument();
    // Regression guard: ConfirmPage must NOT re-scale the amount. It used to divide
    // by a hardcoded 10 ** 6 (MIDEN's decimals), which mis-rendered every faucet with
    // different decimals and lost precision above 2^53 by routing through Number().
    expect(screen.getByTestId('confirm-tx-value-amount')).toHaveTextContent(/^-1\.5$/);
    expect(screen.getByTestId('confirm-tx-value-recipient')).toHaveTextContent('mtst1a');
    expect(screen.getByTestId('confirm-tx-value-note-type')).toHaveTextContent('Private');
    expect(screen.getByTestId('confirm-tx-faucet')).toHaveTextContent('mtst1faucetfaucetfaucet');
    // Unrecognised lines pass through untouched.
    expect(screen.getByText('Fee')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
    expect(screen.getByText('NoComma')).toBeInTheDocument();
  });

  it('opens the transaction modal and confirms with the delegate flag', async () => {
    mockIsDelegateProofEnabled.mockReturnValue(true);
    ctx.confirmDAppTransaction.mockResolvedValue(undefined);
    setPayload(txPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.TransactionAction_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppTransaction).toHaveBeenCalledWith('req-1', true, true));
  });

  it('does not confirm an over-limit transaction until strict authentication succeeds', async () => {
    mockIsDelegateProofEnabled.mockReturnValue(true);
    ctx.confirmDAppTransaction.mockResolvedValue(undefined);
    setPayload({
      ...txPayload(),
      spendingLimitAssessment: {
        accountId: ACCOUNT.publicKey,
        usdAmount: '5000000',
        revision: 'revision-1',
        assessedAt: 100,
        breach: { spent: '8000000', proposedTotal: '13000000', limit: '10000000', overBy: '3000000', resetAt: 200 }
      }
    });
    render(<ConfirmPage />);

    fireEvent.click(screen.getByTestId(ConfirmPageSelectors.TransactionAction_AcceptButton));

    expect(screen.getByTestId('spending-limit-challenge')).toHaveTextContent('revision-1');
    expect(ctx.confirmDAppTransaction).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'authenticate-limit' }));
    });

    // The deep-equality call above already pins all four arguments, so the UI-minted id cannot be
    // among them. (The previous `not.toContain` line here could not fail either way: the id would
    // have travelled as an object property, which toContain's element match never inspects.)
    await waitFor(() => expect(ctx.confirmDAppTransaction).toHaveBeenCalledWith('req-1', true, true, true));
  });

  it('denies an over-limit transaction when strict authentication is cancelled', async () => {
    ctx.confirmDAppTransaction.mockResolvedValue(undefined);
    setPayload({
      ...txPayload(),
      spendingLimitAssessment: {
        accountId: ACCOUNT.publicKey,
        usdAmount: '5000000',
        revision: 'revision-1',
        assessedAt: 100,
        breach: { spent: '8000000', proposedTotal: '13000000', limit: '10000000', overBy: '3000000', resetAt: 200 }
      }
    });
    render(<ConfirmPage />);

    fireEvent.click(screen.getByTestId(ConfirmPageSelectors.TransactionAction_AcceptButton));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'cancel-limit' }));
    });

    await waitFor(() => expect(ctx.confirmDAppTransaction).toHaveBeenCalledWith('req-1', false, false));
  });

  it('renders the payloadError instead of the derived content when present', async () => {
    setPayload({ ...txPayload(), error: 'preview failed' });
    render(<ConfirmPage />);

    expect(screen.getByText('preview failed')).toBeInTheDocument();
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(userVisibleErrors.reportUserVisibleError).toHaveBeenCalledWith('raw_confirm_payload_failed', 'inline');
  });
});

describe('consume payload', () => {
  const consumePayload = () => ({
    type: 'consume',
    ...baseFields(),
    sourcePublicKey: 'src_key',
    noteId: '0xnoteidlong1234567890',
    transactionMessages: ['Consuming note', 'Recipient, mtst1abcdef_ghij', 'Extra, plainvalue', 'NoCommaConsume']
  });

  it('renders consume rows including the note id and recipient/plain/empty formatting', () => {
    setPayload(consumePayload());
    render(<ConfirmPage />);

    expect(screen.getByText('confirmTxNoteFromFaucet')).toBeInTheDocument();
    expect(screen.getByText('noteId')).toBeInTheDocument();
    expect(screen.getByText('Recipient')).toBeInTheDocument();
    expect(screen.getByText('Extra')).toBeInTheDocument();
    expect(screen.getByText('plainvalue')).toBeInTheDocument();
    // A comma-less message => label with an empty value (nullish fallback).
    expect(screen.getByText('NoCommaConsume')).toBeInTheDocument();
  });

  it('confirms a consume via confirmDAppTransaction', async () => {
    ctx.confirmDAppTransaction.mockResolvedValue(undefined);
    setPayload(consumePayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.ConsumeAction_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppTransaction).toHaveBeenCalledWith('req-1', true, false));
  });

  it('marks each consume row value for E2E, as the transaction rows are', () => {
    setPayload({ ...consumePayload(), transactionMessages: ['Consuming note', 'Amount, 7.25', 'Note Type, Public'] });
    render(<ConfirmPage />);

    expect(screen.getByTestId('confirm-tx-value-amount')).toHaveTextContent('7.25');
    expect(screen.getByTestId('confirm-tx-value-note-type')).toHaveTextContent('Public');
  });
});

// ---------------------------------------------------------------------------
// privateNotes payload (+ downloadData)
// ---------------------------------------------------------------------------

describe('privateNotes payload', () => {
  const pnPayload = () => ({
    type: 'privateNotes',
    ...baseFields(),
    sourcePublicKey: 'mtst1abcdef_ghij',
    privateNotes: [{ id: 'n1' }],
    preview: {}
  });

  it('downloads the private-note data when the download button is clicked', () => {
    setPayload(pnPayload());
    render(<ConfirmPage />);

    // The intro copy is split across text nodes by a <br/>; match the button.
    const downloadButton = screen.getByText('downloadPrivateNoteData').closest('button')!;
    expect(downloadButton).toBeInTheDocument();
    // Was FormSecondaryButton's `small` prop; the canonical Button uses `sm`.
    expect(downloadButton).toHaveAttribute('data-size', 'sm');
    fireEvent.click(downloadButton);

    expect(createObjSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalled();
  });

  it('confirms private notes via confirmDAppPrivateNotes', async () => {
    ctx.confirmDAppPrivateNotes.mockResolvedValue(undefined);
    setPayload(pnPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.RequestPrivateNotes_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppPrivateNotes).toHaveBeenCalledWith('req-1', true));
  });

  // The notice says the request is still there and the action reads Try again, so the request stays in view.
  it('keeps the request and its download action in view above a failed Confirm', async () => {
    ctx.confirmDAppPrivateNotes.mockRejectedValue(new Error('share failed'));
    setPayload(pnPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.RequestPrivateNotes_AcceptButton));
    });

    await waitFor(() => expect(screen.getByTestId('confirm-tx-error')).toBeInTheDocument());
    expect(screen.getByText('sharePrivateNoteDataForAccount', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('downloadPrivateNoteData').closest('button')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// sign payload (word and signing-inputs signatures)
// ---------------------------------------------------------------------------

describe('sign payload — Guardian message', () => {
  it('renders the elements the background accepted, open, with the message headline', () => {
    setPayload({
      type: 'sign',
      ...baseFields(),
      sourcePublicKey: 'src',
      payload: b64('signing-inputs'),
      kind: 'signingInputs',
      preview: {},
      messageElements: ['1', '2', '3']
    });
    render(<ConfirmPage />);

    expect(screen.getByTestId('confirm-sign-message')).toHaveTextContent('signMessageTitle');
    expect(screen.getByText('signMessageWarning')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('1, 2, 3');
    expect(screen.queryByTestId('confirm-sign-opaque')).toBeNull();
  });

  it('keeps the opaque-signature body for a payload with no message elements (a single-key account)', () => {
    mockWord.deserialize.mockReturnValue({ toHex: () => '0xdeadbeefcafe' });
    setPayload({
      type: 'sign',
      ...baseFields(),
      sourcePublicKey: 'src',
      payload: b64('word-bytes'),
      kind: 'word',
      preview: {}
    });
    render(<ConfirmPage />);

    expect(screen.queryByTestId('confirm-sign-message')).toBeNull();
    expect(screen.getByTestId('confirm-sign-opaque')).toBeInTheDocument();
  });
});

describe('sign payload — word', () => {
  const wordPayload = () => ({
    type: 'sign',
    ...baseFields(),
    sourcePublicKey: 'src',
    payload: b64('word-bytes'),
    kind: 'word',
    preview: {}
  });

  it('renders the opaque-signature headline and the deserialized word hex, open and not copyable', () => {
    mockWord.deserialize.mockReturnValue({ toHex: () => '0xdeadbeefcafe' });
    setPayload(wordPayload());
    render(<ConfirmPage />);

    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-request-origin')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('0xdeadbeefcafe');
    expect(screen.getByTestId('confirm-sign-opaque')).toHaveTextContent('opaqueSignatureTitle');
    expect(within(screen.getByTestId('confirm-sign-raw-value').parentElement!).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toHaveTextContent(
      'opaqueSignatureNotATransaction'
    );
  });

  it('logs and shows the invalid-payload copy when deserialization throws', async () => {
    mockWord.deserialize.mockImplementation(() => {
      throw new Error('bad word');
    });
    setPayload(wordPayload());
    render(<ConfirmPage />);

    // Still renders the opaque-signature warning; the raw value is the invalid fallback.
    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.getByText('opaqueSignatureNotATransaction')).toBeInTheDocument();
    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('invalidPayload');
    expect(within(screen.getByTestId('confirm-sign-raw-value').parentElement!).queryByRole('button')).toBeNull();
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(userVisibleErrors.reportUserVisibleError).toHaveBeenCalledWith('invalidPayload', 'inline');
  });

  it('confirms the signature via confirmDAppSign', async () => {
    mockWord.deserialize.mockReturnValue({ toHex: () => '0xabc' });
    ctx.confirmDAppSign.mockResolvedValue(undefined);
    setPayload(wordPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.SignData_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', true));
  });
});

describe('sign payload — signingInputs', () => {
  const siPayload = () => ({
    type: 'sign',
    ...baseFields(),
    sourcePublicKey: 'src',
    payload: b64('signing-bytes'),
    kind: 'signingInputs',
    preview: {}
  });

  const makeAsset = (id: string, amount: number) => ({
    faucetId: () => ({ toString: () => id }),
    amount: () => BigInt(amount)
  });

  const transactionSummary = ({
    vaultEmpty = false,
    storageEmpty = false,
    removed = [] as any[],
    added = [] as any[],
    inputs = [] as any[]
  }) => {
    const vault = {
      isEmpty: () => vaultEmpty,
      removedFungibleAssets: () => removed,
      addedFungibleAssets: () => added,
      numAssets: () => removed.length + added.length
    };
    const accountDelta = {
      id: () => 'acc-id',
      vault: () => vault,
      storage: () => ({ isEmpty: () => storageEmpty })
    };
    const ts = {
      accountDelta: () => accountDelta,
      inputNotes: () => ({ numNotes: () => (inputs.length > 0 ? inputs.length : 2), notes: () => inputs }),
      // `notes()` as well: summary output notes now go through the fee split, because
      // `fee::pay_fee` runs in auth BEFORE the summary is built.
      outputNotes: () => ({
        numNotes: () => 3,
        notes: () => [
          {
            id: () => ({ toString: () => 'stub-note-1' }),
            assets: () => ({ fungibleAssets: () => [], nonFungibleAssets: () => [] }),
            metadata: () => ({ tag: () => ({ asU32: () => 0 }) })
          },
          {
            id: () => ({ toString: () => 'stub-note-2' }),
            assets: () => ({ fungibleAssets: () => [], nonFungibleAssets: () => [] }),
            metadata: () => ({ tag: () => ({ asU32: () => 0 }) })
          },
          {
            id: () => ({ toString: () => 'stub-note-3' }),
            assets: () => ({ fungibleAssets: () => [], nonFungibleAssets: () => [] }),
            metadata: () => ({ tag: () => ({ asU32: () => 0 }) })
          }
        ]
      })
    };
    return { variantType: SigningInputsType.TransactionSummary, transactionSummaryPayload: () => ts };
  };

  it('shows the parse-failure copy when SigningInputs.deserialize throws', async () => {
    mockSigningInputs.deserialize.mockImplementation(() => {
      throw new Error('bad si');
    });
    setPayload(siPayload());
    render(<ConfirmPage />);

    expect(screen.getByText('failedToParseSigningPayload')).toBeInTheDocument();
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(userVisibleErrors.reportUserVisibleError).toHaveBeenCalledWith('failedToParseSigningPayload', 'notice');
    expect(consoleErrorSpy).toHaveBeenCalled();
  });

  /** The holdings the background measured, empty unless a case says otherwise. */
  const measuredView = (fields: Partial<TxAssetView> = {}): TxAssetView => ({
    account: 'mtst1accbech_wxyz',
    outgoing: [],
    incoming: [],
    outgoingNfts: [],
    incomingNfts: [],
    unlistedAssets: 0,
    inputNotesConsumed: 0,
    outputNotesCreated: 0,
    storageChanged: false,
    heldNotesSpent: 0,
    viewConsumedNotes: [],
    createdNotes: [],
    ...fields
  });

  const bech32ById = () =>
    mockAddress.fromAccountId.mockImplementation((id: any) => ({
      toBech32: () => `bech32:${typeof id === 'string' ? id : id.toString()}`
    }));

  // The background measures the summary (`signingEffects`); the window lays that measure out and never measures
  // the summary itself.
  it('renders a measured TransactionSummary: the account, note counts, storage and the note flow', () => {
    bech32ById();
    const view = measuredView({
      account: 'bech32:acc-id',
      outgoing: [{ faucetId: 'bech32:rem1', amount: 100n }],
      incoming: [{ faucetId: 'bech32:add1', amount: 300n }],
      inputNotesConsumed: 2,
      outputNotesCreated: 3,
      storageChanged: true
    });
    const noteFlow: NoteFlow = {
      inputCount: 2,
      inputs: [],
      outputs: ['stub-note-1', 'stub-note-2', 'stub-note-3'].map(id => ({
        id,
        kind: 'custom' as const,
        visibility: 'public' as const
      }))
    };
    setPayload({ ...siPayload(), signingEffects: toSimulatedEffectsWire(view, noteFlow) });
    render(<ConfirmPage />);

    const shown = screen.getByTestId('tx-asset-view');
    expect(shown).toHaveAttribute('data-mode', 'verified');
    expect(shown).toHaveAttribute('data-account', 'bech32:acc-id');
    expect(screen.getByText('confirmSignTransactionSummary')).toBeInTheDocument();
    expect(screen.getByTestId('tx-output-notes-created')).toHaveTextContent('3');
    expect(screen.getByTestId('tx-storage-changed')).toHaveAttribute('data-changed', 'true');
    // The note flow arrived with the measure, so the "details unavailable" line is not drawn.
    expect(screen.queryByTestId('tx-note-flow-unavailable')).not.toBeInTheDocument();
    // A summary signature can authorize a transaction, so it never says it cannot.
    expect(screen.queryByTestId('opaque-signature-not-a-transaction')).not.toBeInTheDocument();
    expect(mockSigningInputs.deserialize).not.toHaveBeenCalled();
  });

  /** Every faucet a case reads resolves to TST at scale 0, so a rendered quantity is the measured base units. */
  const knownScaleMetadata = () =>
    mockFetchTokenMetadata.mockResolvedValue({ symbol: 'TST', name: 'Test', decimals: 0 });

  it("shows the background's held-note count and outgoing amount without decoding", async () => {
    knownScaleMetadata();
    setPayload({
      ...siPayload(),
      signingEffects: toSimulatedEffectsWire(
        measuredView({ outgoing: [{ faucetId: 'bech32:X', amount: 1000n }], inputNotesConsumed: 3, heldNotesSpent: 1 })
      )
    });
    render(<ConfirmPage />);

    // The measured outgoing amount is the window's figure, signed and with its symbol.
    expect((await screen.findByText('-1000')).parentElement).toHaveTextContent(/^-1000TST$/);

    expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified');
    expect(screen.queryByText('opaqueSignatureWarning')).not.toBeInTheDocument();
    expect(mockSigningInputs.deserialize).not.toHaveBeenCalled();
    expect(screen.getByText('inputNotesConsumed').parentElement).toHaveTextContent('inputNotesConsumed3');
    // Held notes are value the summary spends: the row names them, apart from the input-note total.
    expect(screen.getByTestId('tx-held-notes-spent')).toHaveTextContent(/^1$/);
    expect(screen.getByText('includesUnclaimedNotes')).toBeInTheDocument();
  });

  it('shows no held-note row when the measured summary spends no held note', () => {
    setPayload({
      ...siPayload(),
      signingEffects: toSimulatedEffectsWire(measuredView({ inputNotesConsumed: 2, heldNotesSpent: 0 }))
    });
    render(<ConfirmPage />);

    expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified');
    expect(screen.queryByTestId('tx-held-notes-spent')).not.toBeInTheDocument();
    expect(screen.queryByText('includesUnclaimedNotes')).not.toBeInTheDocument();
  });

  it('shows the amounts the background measured, not a decode of its own', async () => {
    knownScaleMetadata();
    bech32ById();
    mockSigningInputs.deserialize.mockReturnValue(transactionSummary({ removed: [makeAsset('rem1', 100)] }));
    const { view } = toSimulatedEffectsWire(measuredView());
    setPayload({
      ...siPayload(),
      signingEffects: { view: { ...view, outgoing: [{ faucetId: 'bech32:wire', amount: '7' }] } }
    });
    render(<ConfirmPage />);

    // The window lays out the wire's measure; the summary's own asset (rem1) is never decoded into it.
    expect((await screen.findByText('-7')).parentElement).toHaveTextContent(/^-7TST$/);
    expect(screen.queryByText('-100')).not.toBeInTheDocument();
    expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified');
    expect(mockSigningInputs.deserialize).not.toHaveBeenCalled();
  });

  it('renders the opaque-signature warning for measured holdings that do not parse, without decoding', () => {
    bech32ById();
    mockSigningInputs.deserialize.mockReturnValue(transactionSummary({ removed: [makeAsset('rem1', 100)] }));
    const { view } = toSimulatedEffectsWire(measuredView());
    setPayload({
      ...siPayload(),
      signingEffects: { view: { ...view, outgoing: [{ faucetId: 'bech32:wire', amount: 'nope' }] } }
    });
    render(<ConfirmPage />);

    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.queryByTestId('opaque-signature-not-a-transaction')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tx-asset-view')).not.toBeInTheDocument();
    expect(mockSigningInputs.deserialize).not.toHaveBeenCalled();
  });

  it('shows a summary with no background measure as unmeasured even when that summary lists its assets', () => {
    bech32ById();
    setPayload(siPayload());
    const decoded = transactionSummary({
      removed: [makeAsset('X', 1000)],
      inputs: [
        {
          id: () => ({ toString: () => 'held-note' }),
          note: () => ({
            assets: () => ({
              fungibleAssets: () => [makeAsset('X', 1000)],
              nonFungibleAssets: () => []
            })
          })
        }
      ]
    });
    const transactionSummaryPayload = jest.fn(decoded.transactionSummaryPayload);
    mockSigningInputs.deserialize.mockReturnValue({ ...decoded, transactionSummaryPayload });
    render(<ConfirmPage />);

    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.queryByTestId('opaque-signature-not-a-transaction')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tx-asset-view')).not.toBeInTheDocument();
    expect(transactionSummaryPayload).not.toHaveBeenCalled();
  });

  it("shows the background's empty holdings without decoding", () => {
    setPayload({ ...siPayload(), signingEffects: toSimulatedEffectsWire(measuredView()) });
    render(<ConfirmPage />);

    expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified');
    expect(screen.getByTestId('tx-storage-changed')).toHaveAttribute('data-changed', 'false');
    expect(mockSigningInputs.deserialize).not.toHaveBeenCalled();
  });

  it('downloads the signing-inputs bytes as transaction_summary.bin without decoding', async () => {
    setPayload({ ...siPayload(), signingEffects: toSimulatedEffectsWire(measuredView()) });
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByText('downloadFullSummary')).toBeInTheDocument());
    expect(mockSigningInputs.deserialize).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('downloadFullSummary'));

    const anchor: HTMLAnchorElement = clickSpy.mock.contexts[0];
    expect(anchor.download).toBe('transaction_summary.bin');
    const blob: Blob = createObjSpy.mock.calls[0][0];
    const downloaded = await new Promise<Buffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) resolve(Buffer.from(reader.result));
        else reject(new Error('expected the download blob to read as bytes'));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blob);
    });
    expect(downloaded).toEqual(Buffer.from(b64('signing-bytes'), 'base64'));
    // The revoke is scheduled on a 0ms timeout after the click.
    await waitFor(() => expect(revokeObjSpy).toHaveBeenCalled());
  });

  it('renders an opaque-signature warning and the arbitrary-payload copy for the Arbitrary variant', () => {
    setPayload(siPayload());
    mockSigningInputs.deserialize.mockReturnValue({ variantType: SigningInputsType.Arbitrary });
    render(<ConfirmPage />);

    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('signArbitraryPayload');
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toBeInTheDocument();
  });

  it('renders an opaque-signature warning and the blind-commitment copy for the Blind variant', () => {
    setPayload(siPayload());
    mockSigningInputs.deserialize.mockReturnValue({ variantType: SigningInputsType.Blind });
    render(<ConfirmPage />);

    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-sign-raw-value')).toHaveTextContent('signBlindCommitment');
    expect(screen.getByTestId('opaque-signature-not-a-transaction')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// loginSign payload: a sign-in with the account's login key for one site
// ---------------------------------------------------------------------------

describe('loginSign payload', () => {
  const LOGIN_ACCOUNT_ID = 'mtst1azcw08rget79fqp8ymr0zqkv5v4lj3s7_qruqqypuyph';
  const loginPayload = () => ({
    type: 'loginSign',
    ...baseFields('https://example.org'),
    domain: 'example.org',
    accountId: LOGIN_ACCOUNT_ID
  });

  beforeEach(() => {
    t.mockImplementation((key: string, values?: Record<string, string>) =>
      values ? `${key}:${Object.values(values).join(',')}` : key
    );
  });

  it("shows a login approval with the site's domain", () => {
    setPayload(loginPayload());
    render(<ConfirmPage />);

    expect(screen.getByRole('heading', { name: 'confirmLoginSignature:example.org' })).toBeInTheDocument();
    expect(screen.getByText('loginSignatureNote:example.org')).toBeInTheDocument();
    // The account the request names, stacked and in full, not the one selected in the wallet.
    expect(screen.getByTestId('confirm-login-account')).toHaveClass('flex-col');
    expect(screen.getByText(LOGIN_ACCOUNT_ID)).toBeInTheDocument();
    expect(screen.queryByText(ACCOUNT.publicKey)).not.toBeInTheDocument();
    expect(screen.queryByText('payload')).not.toBeInTheDocument();
    expect(screen.queryByText('opaqueSignatureWarning')).not.toBeInTheDocument();
    expect(screen.queryByText('opaqueSignatureNotATransaction')).not.toBeInTheDocument();
    expect(screen.queryByTestId('alert')).not.toBeInTheDocument();
  });

  it('copies the full signing account from its row', async () => {
    setPayload(loginPayload());
    render(<ConfirmPage />);

    const copy = screen.getByTestId('confirm-login-account-copy');
    expect(screen.getByTestId('confirm-login-account')).toContainElement(copy);
    await act(async () => {
      fireEvent.click(copy);
    });

    expect(mockClipboardWrite).toHaveBeenCalledWith({ string: LOGIN_ACCOUNT_ID });
  });

  it('approves and declines through the signature confirmation', async () => {
    ctx.confirmDAppSign.mockResolvedValue(undefined);
    setPayload(loginPayload());

    const approval = render(<ConfirmPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.LoginSign_AcceptButton));
    });
    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', true));
    approval.unmount();

    render(<ConfirmPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.LoginSign_RejectButton));
    });
    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', false));
    expect(ctx.confirmDAppSign).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// guardianAuth / multisigProposalApproval payloads
// ---------------------------------------------------------------------------

describe('guardianAuth and multisigProposalApproval payloads', () => {
  const DIGEST_HEX = `0x${'ab'.repeat(32)}`;
  const COMMIT_HEX = `0x${'cd'.repeat(32)}`;

  const guardianAuthPayload = (operation: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: 'guardianAuth',
    ...baseFields(),
    sourcePublicKey: 'pk-1',
    accountId: ACCOUNT.publicKey,
    operation,
    digestHex: DIGEST_HEX,
    preview: null,
    ...extra
  });

  const multisigPayload = (extra: Record<string, unknown> = {}) => ({
    type: 'multisigProposalApproval',
    ...baseFields(),
    sourcePublicKey: 'pk-1',
    accountId: ACCOUNT.publicKey,
    multisigAccountId: 'mtst1ms',
    proposalCommitmentHex: COMMIT_HEX,
    signingEffects: {
      view: {
        account: 'mtst1ms',
        outgoing: [],
        incoming: [],
        outgoingNfts: [],
        incomingNfts: [],
        unlistedAssets: 0,
        inputNotesConsumed: 0,
        outputNotesCreated: 1,
        storageChanged: false
      }
    },
    preview: null,
    ...extra
  });

  it('renders sessionGrant, sessionRevokeAll, lookup, and accountRequest with AdvancedDetails digest toggle', async () => {
    setPayload(
      guardianAuthPayload({
        kind: 'sessionGrant',
        guardianEndpoint: 'https://guardian.testnet.miden.io',
        signerCommitment: `0x${'11'.repeat(32)}`,
        grant: {
          signerCommitment: `0x${'11'.repeat(32)}`,
          sessionPublicKey: `0x02${'22'.repeat(32)}`,
          issuedAt: 1_700_000_000,
          expiresAt: 1_700_003_600,
          guardianCommitment: `0x${'33'.repeat(32)}`,
          network: 'testnet'
        }
      })
    );
    const view1 = render(<ConfirmPage />);
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent('guardianAuthSessionGrantTitle');
    expect(screen.getByTestId('confirm-guardian-auth-endpoint')).toHaveTextContent('https://guardian.testnet.miden.io');
    view1.unmount();

    setPayload(
      guardianAuthPayload({
        kind: 'sessionRevokeAll',
        signerCommitment: `0x${'11'.repeat(32)}`,
        timestampMs: 1_700_000_000_000
      })
    );
    const view2 = render(<ConfirmPage />);
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent('guardianAuthRevokeAllTitle');
    expect(screen.queryByTestId('confirm-guardian-auth-endpoint')).not.toBeInTheDocument();
    view2.unmount();

    setPayload(
      guardianAuthPayload({
        kind: 'lookup',
        guardianEndpoint: 'https://guardian.testnet.miden.io',
        signerCommitment: `0x${'11'.repeat(32)}`,
        keyCommitment: `0x${'11'.repeat(32)}`,
        timestampMs: 1_700_000_000_000
      })
    );
    const view3 = render(<ConfirmPage />);
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent('guardianAuthLookupTitle');
    view3.unmount();

    setPayload(
      guardianAuthPayload(
        {
          kind: 'accountRequest',
          guardianEndpoint: 'https://guardian.testnet.miden.io',
          signerCommitment: `0x${'11'.repeat(32)}`,
          accountId: 'mtst1ms',
          timestamp: 1_700_000_000_000,
          requestPayload: btoa('{"action":"ping"}')
        },
        { requestPayloadPreview: { payloadText: '{"action":"ping"}', byteLength: 17 } }
      )
    );
    const view4 = render(<ConfirmPage />);
    expect(screen.getByTestId('confirm-guardian-auth-headline')).toHaveTextContent('guardianAuthAccountRequestTitle');
    expect(screen.getByTestId('confirm-guardian-auth-target')).toHaveTextContent('mtst1ms');
    expect(screen.getByTestId('confirm-guardian-auth-payload')).toHaveTextContent('{"action":"ping"}');
    fireEvent.click(screen.getByTestId('advanced-details-toggle'));
    expect(screen.getByTestId('confirm-guardian-auth-digest')).toHaveTextContent(DIGEST_HEX);
    view4.unmount();

    setPayload(
      guardianAuthPayload({
        kind: 'accountRequest',
        signerCommitment: `0x${'11'.repeat(32)}`,
        accountId: 'mtst1ms',
        timestamp: 1_700_000_000_000
      })
    );
    render(<ConfirmPage />);
    expect(screen.getByText('guardianAuthLegacyFormat')).toBeInTheDocument();
  });

  it('approves and declines guardianAuth via confirmDAppSign', async () => {
    ctx.confirmDAppSign.mockResolvedValue(undefined);
    setPayload(
      guardianAuthPayload({
        kind: 'lookup',
        guardianEndpoint: 'https://guardian.testnet.miden.io',
        signerCommitment: `0x${'11'.repeat(32)}`,
        keyCommitment: `0x${'11'.repeat(32)}`,
        timestampMs: 1_700_000_000_000
      })
    );

    const view = render(<ConfirmPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.GuardianAuth_AcceptButton));
    });
    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', true));
    view.unmount();

    render(<ConfirmPage />);
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.GuardianAuth_RejectButton));
    });
    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', false));
  });

  it('renders multisigProposalApproval details (with optional endpoint) and approves or declines via confirmDAppSign', async () => {
    ctx.confirmDAppSign.mockResolvedValue(undefined);
    setPayload(multisigPayload({ guardianEndpoint: 'https://guardian.testnet.miden.io' }));

    const view = render(<ConfirmPage />);
    expect(screen.getByTestId('confirm-multisig-proposal-headline')).toHaveTextContent('multisigProposalTitle');
    expect(screen.getByTestId('confirm-multisig-endpoint')).toHaveTextContent('https://guardian.testnet.miden.io');
    expect(screen.getByTestId('confirm-multisig-account')).toHaveTextContent('mtst1ms');
    expect(screen.getByTestId('confirm-multisig-commitment')).toHaveTextContent(COMMIT_HEX);
    expect(screen.getByTestId('tx-asset-view')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.MultisigProposal_AcceptButton));
    });
    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', true));
    view.unmount();

    setPayload(multisigPayload());
    render(<ConfirmPage />);
    expect(screen.queryByTestId('confirm-multisig-endpoint')).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.MultisigProposal_RejectButton));
    });
    await waitFor(() => expect(ctx.confirmDAppSign).toHaveBeenCalledWith('req-1', false));
  });
});

// ---------------------------------------------------------------------------
// assets / importPrivateNote / consumableNotes (noPreview default + onConfirm)
// ---------------------------------------------------------------------------

describe('assets payload', () => {
  const assetsPayload = () => ({ type: 'assets', ...baseFields(), sourcePublicKey: 's', assets: [], preview: {} });

  it('renders the request-assets prompt with the no-preview default content', () => {
    setPayload(assetsPayload());
    render(<ConfirmPage />);

    expect(screen.getByText('requestsAssets')).toBeInTheDocument();
    expect(screen.getByText('noPreview')).toBeInTheDocument();
  });

  it('confirms assets via confirmDAppAssets', async () => {
    ctx.confirmDAppAssets.mockResolvedValue(undefined);
    setPayload(assetsPayload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.RequestAssets_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppAssets).toHaveBeenCalledWith('req-1', true));
  });

  it('heads the request card with the payload title', () => {
    setPayload(assetsPayload());
    render(<ConfirmPage />);

    expect(screen.getByRole('heading', { level: 2, name: 'payload' })).toBeInTheDocument();
  });
});

describe('importPrivateNote payload', () => {
  const payload = () => ({
    type: 'importPrivateNote',
    ...baseFields(),
    sourcePublicKey: 's',
    note: 'noteblob',
    preview: {}
  });

  it('renders the import-private-note prompt', () => {
    setPayload(payload());
    render(<ConfirmPage />);
    expect(screen.getByText('importPrivateNote')).toBeInTheDocument();
  });

  it('confirms via confirmDAppImportPrivateNote', async () => {
    ctx.confirmDAppImportPrivateNote.mockResolvedValue(undefined);
    setPayload(payload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.RequestImportPrivateNote_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppImportPrivateNote).toHaveBeenCalledWith('req-1', true));
  });
});

describe('consumableNotes payload', () => {
  const payload = () => ({
    type: 'consumableNotes',
    ...baseFields(),
    sourcePublicKey: 's',
    consumableNotes: [],
    preview: {}
  });

  it('renders the consumable-notes prompt', () => {
    setPayload(payload());
    render(<ConfirmPage />);
    expect(screen.getByText('requestsConsumableNotes')).toBeInTheDocument();
  });

  it('confirms via confirmDAppConsumableNotes', async () => {
    ctx.confirmDAppConsumableNotes.mockResolvedValue(undefined);
    setPayload(payload());
    render(<ConfirmPage />);

    await act(async () => {
      fireEvent.click(screen.getByTestId(ConfirmPageSelectors.RequestConsumableNotes_AcceptButton));
    });

    await waitFor(() => expect(ctx.confirmDAppConsumableNotes).toHaveBeenCalledWith('req-1', true));
  });
});

describe('unlock payload', () => {
  const unlockPayload = () => ({ type: 'unlock', ...baseFields() });

  it('answers once on its own after the unlock, with nothing to approve', async () => {
    ctx.confirmDAppUnlock.mockResolvedValue(undefined);
    setPayload(unlockPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(ctx.confirmDAppUnlock).toHaveBeenCalledWith('req-1'));
    expect(ctx.confirmDAppUnlock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
  });

  it('begins no approval telemetry, since the user is asked nothing', async () => {
    ctx.confirmDAppUnlock.mockResolvedValue(undefined);
    setPayload(unlockPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(ctx.confirmDAppUnlock).toHaveBeenCalled());
    expect(mockBeginFlow).not.toHaveBeenCalled();
  });
});

describe('request origin banner', () => {
  const LONG_ORIGIN = 'https://login.secure.account-verify.wallet.example.co.uk';

  it('keeps the registrable domain of a long origin out of the truncating part', () => {
    setPayload({
      type: 'importPrivateNote',
      ...baseFields(LONG_ORIGIN),
      sourcePublicKey: 's',
      note: 'noteblob',
      preview: {}
    });
    const { container } = render(<ConfirmPage />);

    const shown = screen.getByTestId('confirm-request-origin');
    expect(shown.textContent).toBe(LONG_ORIGIN);
    const domain = within(shown).getByTestId('dapp-origin-domain');
    expect(domain).toHaveTextContent(/^example\.co\.uk$/);
    expect(within(shown).getByTestId('dapp-origin-lead')).toHaveClass('truncate');
    expectDomainNeverClipped(domain, container);
  });
});

// ---------------------------------------------------------------------------
// transaction payload — custom-tx state machine (verifying -> verified | not
// simulated), driven by simulateCustomTransaction(id)
// ---------------------------------------------------------------------------

describe('ConfirmPage custom transaction', () => {
  const customPayload = (over: any = {}) => ({
    type: 'transaction',
    txKind: 'custom',
    requestBytes: 'reqB64',
    importNotes: [],
    recipientAddress: 'mtst1recipient',
    transactionMessages: [],
    ...baseFields(),
    ...over
  });

  const verifiedView = (account: string): TxAssetView => ({
    account,
    outgoing: [{ faucetId: 'fA', amount: 10n }],
    incoming: [{ faucetId: 'fB', amount: 3n }],
    outgoingNfts: [],
    incomingNfts: [],
    unlistedAssets: 0,
    inputNotesConsumed: 1,
    outputNotesCreated: 1,
    storageChanged: false
  });

  it('shows the verified view after simulation', async () => {
    const noteFlow: NoteFlow = { inputCount: 0, inputs: [], outputs: [] };
    (ctx as any).simulateCustomTransaction.mockResolvedValue({ view: verifiedView('mtst1acct'), noteFlow });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified'));
    expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-account', 'mtst1acct');
    expect((ctx as any).simulateCustomTransaction).toHaveBeenCalledWith('req-1');
    expect(screen.queryByTestId('tx-note-flow-unavailable')).not.toBeInTheDocument();
  });

  // expectVerifiedPreview (playwright/e2e/helpers/dapp-assertions.ts) filters the marked rows by /^1 TST$/: the
  // sign stays on screen but outside the marked element, as the view before the redesign kept it.
  it('marks each simulated row on its unsigned amount, the shape the E2E preview reads', async () => {
    mockFetchTokenMetadata.mockResolvedValue({ symbol: 'TST', name: 'Test', decimals: 0 });
    (ctx as any).simulateCustomTransaction.mockResolvedValue({
      view: {
        ...verifiedView('mtst1acct'),
        outgoing: [{ faucetId: 'marker-out', amount: 10n }],
        incoming: [{ faucetId: 'marker-in', amount: 3n }]
      }
    });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() =>
      expect(Array.from(document.querySelectorAll('[data-verified="true"]'), el => el.textContent)).toEqual([
        '10 TST',
        '3 TST'
      ])
    );
    expect(document.querySelector('[data-verified="true"]')?.parentElement).toHaveTextContent(/^-10 TST$/);
  });

  it('marks a simulated NFT row on its unsigned value too', async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({
      view: {
        ...verifiedView('mtst1acct'),
        outgoing: [],
        incoming: [],
        outgoingNfts: [{ faucetId: 'fN', assetId: '0xabc' }],
        incomingNfts: [{ faucetId: 'fM', assetId: '0xdef' }]
      }
    });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified'));
    expect(Array.from(document.querySelectorAll('[data-verified="true"]'), el => el.textContent)).toEqual([
      'nft 0xabc',
      'nft 0xdef'
    ]);
  });

  it("shows the simulated view's held-note count apart from its input notes", async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({
      view: { ...verifiedView('mtst1acct'), inputNotesConsumed: 3, heldNotesSpent: 2 }
    });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified'));
    expect(screen.getByTestId('tx-held-notes-spent')).toHaveTextContent(/^2$/);
    expect(screen.getByText('inputNotesConsumed').parentElement).toHaveTextContent('inputNotesConsumed3');
  });

  // The executed dry run of a fully authorized account stays in the background; the window renders only the view
  // the background decoded from it, so it has nothing of its own to decode.
  it('renders the verified view the background decoded, whatever the account kind', async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({ view: verifiedView('mtst1executed') });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified'));
    expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-account', 'mtst1executed');
    expect(screen.queryByText('couldNotVerifyBySimulation')).not.toBeInTheDocument();
    expect(simulatedBytesToView).not.toHaveBeenCalled();
    expect(noteFlowFromSimulatedBytes).not.toHaveBeenCalled();
  });

  // The user approves only the simulated view: the sheet never shows the declared view in its place.
  const acceptButton = () => screen.getByTestId(ConfirmPageSelectors.TransactionAction_AcceptButton);

  it('blocks the approval until the simulated view is on the sheet', async () => {
    let finish: (value: { view: TxAssetView }) => void = () => undefined;
    (ctx as any).simulateCustomTransaction.mockReturnValue(
      new Promise(resolve => {
        finish = resolve;
      })
    );
    setPayload(customPayload());
    render(<ConfirmPage />);

    expect(screen.getByTestId('tx-simulation-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('tx-asset-view')).not.toBeInTheDocument();
    expect(acceptButton()).toBeDisabled();
    // The window names the site that asks while it waits for the simulated view.
    expect(screen.getByTestId('confirm-request-origin')).toHaveAttribute('title', customPayload().origin);

    await act(async () => {
      finish({ view: verifiedView('mtst1acct') });
    });

    await waitFor(() => expect(screen.getByTestId('tx-asset-view')).toHaveAttribute('data-mode', 'verified'));
    expect(acceptButton()).not.toBeDisabled();
  });

  it('shows that the transaction cannot be approved when simulation errors, and no declared view', async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({ error: 'boom' });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByText('customTransactionNotSimulated')).toBeInTheDocument());
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1050));
    });
    expect(userVisibleErrors.reportUserVisibleError).toHaveBeenCalledWith('customTransactionNotSimulated', 'inline');
    expect(screen.queryByTestId('tx-asset-view')).not.toBeInTheDocument();
    expect(acceptButton()).toBeDisabled();
  });

  it('shows that the transaction cannot be approved when requestBytes is absent', async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({ error: 'x' });
    setPayload(customPayload({ requestBytes: undefined }));
    render(<ConfirmPage />);

    expect(screen.getByText('customTransactionNotSimulated')).toBeInTheDocument();
    expect(acceptButton()).toBeDisabled();
  });

  // A dry run the background could not decode answers with no view.
  it('shows that the transaction cannot be approved when the background returns no view', async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({});
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByText('customTransactionNotSimulated')).toBeInTheDocument());
    expect(screen.queryByTestId('tx-asset-view')).not.toBeInTheDocument();
    expect(acceptButton()).toBeDisabled();
  });

  it('shows that the transaction cannot be approved when simulation rejects', async () => {
    (ctx as any).simulateCustomTransaction.mockRejectedValue(new Error('service worker gone'));
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() => expect(screen.getByText('customTransactionNotSimulated')).toBeInTheDocument());
    expect(screen.queryByTestId('tx-asset-view')).not.toBeInTheDocument();
  });

  it('marks the could-not-simulate line for E2E', async () => {
    (ctx as any).simulateCustomTransaction.mockResolvedValue({ error: 'boom' });
    setPayload(customPayload());
    render(<ConfirmPage />);

    await waitFor(() =>
      expect(screen.getByTestId('tx-simulation-failed')).toHaveTextContent('customTransactionNotSimulated')
    );
    // A request that cannot be approved still names the site, so the user knows whose request they decline.
    expect(screen.getByTestId('confirm-request-origin')).toHaveAttribute('title', customPayload().origin);
  });
});

// ---------------------------------------------------------------------------
// opaque-signature hardening — kind:'word' and SigningInputs Arbitrary/Blind: the caution heading, then the
// raw value shown open (also exercised inline in the 'sign payload' describes above).
// ---------------------------------------------------------------------------

describe('ConfirmPage opaque signature', () => {
  it('shows a blind-sign warning for a raw word signature', () => {
    mockWord.deserialize.mockReturnValue({ toHex: () => '0xabc' });
    setPayload({ type: 'sign', kind: 'word', payload: b64('w'), ...baseFields() });
    render(<ConfirmPage />);

    // The Alert mock (top of file) renders its `description`; `t` echoes keys.
    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();
    expect(screen.getByText('opaqueSignatureNotATransaction')).toBeInTheDocument();
  });

  it('ignores shieldConfirm query param when burnerShield is disabled and renders standalone sheet when enabled', () => {
    mockBurnerShieldEnabled = false;
    (useLocation as jest.Mock).mockReturnValue({ search: '?id=req-1&shieldConfirm=cfm-1' });
    setPayload({ type: 'sign', kind: 'word', payload: b64('w'), ...baseFields() });
    const { rerender } = render(<ConfirmPage />);
    expect(screen.queryByTestId('shield-confirm-standalone')).toBeNull();
    expect(screen.getByText('opaqueSignatureWarning')).toBeInTheDocument();

    mockBurnerShieldEnabled = true;
    try {
      rerender(<ConfirmPage />);
      expect(screen.getByTestId('shield-confirm-standalone')).toHaveTextContent('cfm-1');
    } finally {
      mockBurnerShieldEnabled = false;
    }
  });

  it('waits on loading spinner for shieldConfirm while bridge config status is loading', () => {
    mockBridgeSnapshotStatus = 'loading';
    mockBurnerShieldEnabled = false;
    (useLocation as jest.Mock).mockReturnValue({ search: '?shieldConfirm=cfm-1' });
    try {
      const { rerender } = render(<ConfirmPage />);
      expect(screen.queryByTestId('shield-confirm-standalone')).toBeNull();
      expect(screen.queryByText('notIdentified')).toBeNull();

      mockBridgeSnapshotStatus = 'ready';
      mockBurnerShieldEnabled = true;
      rerender(<ConfirmPage />);
      expect(screen.getByTestId('shield-confirm-standalone')).toHaveTextContent('cfm-1');
    } finally {
      mockBridgeSnapshotStatus = 'ready';
      mockBurnerShieldEnabled = false;
    }
  });
});
