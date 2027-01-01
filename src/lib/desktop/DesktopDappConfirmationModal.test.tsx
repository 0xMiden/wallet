/* eslint-disable import/first */
/**
 * Tests for `DesktopDappConfirmationModal` — the desktop dApp approval prompt.
 *
 * SECURITY REGRESSION. The prompt used to be a JS string handed to
 * `show_dapp_confirmation_overlay` → `dapp_window.eval(...)`, i.e. injected into the
 * REQUESTING PAGE's main world. Its DOM, its `#miden-btn-approve` listener and its
 * standing-private-data checkbox were all page-owned, so a `MutationObserver` in the
 * dApp could tick the box and fire a synthetic click the instant the overlay
 * appeared — granting standing private-data access and executing sends with no user
 * interaction beyond having the page open. The verdict then came back over a
 * navigation to a fixed host that any page could perform itself, with no proof it
 * came from the wallet.
 *
 * These tests pin the replacement: the request drives `dappConfirmationStore`, the
 * shared `<DappConfirmationModal>` (the one mobile renders) is mounted in the
 * WALLET's own React tree, and the verdict comes from a click on that tree. The real
 * modal is rendered, not a stub, so "the approval control exists in the wallet
 * document" is what is actually asserted.
 */

import React from 'react';

import { AllowedPrivateData, PrivateDataPermission } from '@miden-sdk/miden-wallet-adapter-base';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { flushSync } from 'react-dom';

import {
  dappConfirmationStore,
  DAppConfirmationRequest,
  DAppConfirmationResult
} from 'lib/dapp-browser/confirmation-store';
import { truncateAddress } from 'utils/string';

import DesktopDappConfirmationModal, {
  DesktopDappConfirmationModal as NamedDesktopDappConfirmationModal
} from './DesktopDappConfirmationModal';

// ── ./dapp-browser — Tauri command bindings ────────────────────────
// Only `focusMainWindow` may remain. The mock deliberately exposes NOTHING else, so
// re-introducing an overlay-eval call would fail with "is not a function" instead of
// silently passing.
const mockFocusMainWindow: jest.Mock = jest.fn(() => Promise.resolve());
jest.mock('./dapp-browser', () => ({
  focusMainWindow: () => mockFocusMainWindow()
}));

// ── @miden-sdk/miden-wallet-adapter-base — real enum values ───────
// The package is untransformed ESM, so jest substitutes the repo-level manual mock,
// whose `AllowedPrivateData` is `{}` and whose `PrivateDataPermission` has neither
// member. Every scope assertion would then compare `undefined` with `undefined` and
// pass regardless of behaviour; these values mirror the real enums.
jest.mock('@miden-sdk/miden-wallet-adapter-base', () => ({
  PrivateDataPermission: { UponRequest: 'UPON_REQUEST', Auto: 'AUTO' },
  AllowedPrivateData: { None: 0, Assets: 1, Notes: 2, Storage: 4, All: 65535 }
}));

// ── lib/platform — control the desktop guard ───────────────────────
const mockIsDesktop: jest.Mock = jest.fn(() => true);
jest.mock('lib/platform', () => ({
  isDesktop: () => mockIsDesktop(),
  isMobile: () => false,
  isExtension: () => false,
  isIOS: () => false
}));

// ── lib/store — selector-based wallet store stub ───────────────────
// A wallet account always has a name: the connect prompt draws it beside the key.
let mockCurrentAccount: { publicKey: string; name: string; isPublic?: boolean } | null = null;
let mockAccounts: Array<{ publicKey: string; name: string }> = [];
jest.mock('lib/store', () => ({
  useWalletStore: (selector: (s: unknown) => unknown) =>
    selector({ currentAccount: mockCurrentAccount, accounts: mockAccounts })
}));

let mockWalletNetwork: string | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return { ...actual, getEffectiveNetworkName: () => mockWalletNetwork ?? actual.getEffectiveNetworkName() };
});

// ── shared-modal environment (mirrors DappConfirmationModal.test.tsx) ──
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k })
}));

jest.mock('lib/animation', () => ({
  durations: { fast: 0, normal: 0 },
  easings: {},
  installSheetKeyframes: () => {},
  sheetMotionVars: {},
  useSprings: () => ({ overlay: {}, modal: {}, sheetPresent: {}, reduceMotion: false }),
  usePreset: () => ({}),
  resolveTransition: () => ({}),
  springs: { snappy: {} },
  tabBarMotion: { highlight: {} },
  useTabBarMotion: () => ({ press: {} })
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticMedium: jest.fn(),
  hapticSelection: jest.fn()
}));

jest.mock('lib/mobile/useMobileBackHandler', () => ({
  useMobileBackHandler: () => undefined
}));

jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  // Each `motion.<tag>` renders its own tag (the shared Button is a `motion.button`), minus framer-only props.
  const cache: Record<string, unknown> = {};
  const forTag = (tag: string) =>
    (cache[tag] ??= ReactActual.forwardRef(
      (
        { children, whileTap: _whileTap, transition: _transition, ...rest }: Record<string, unknown>,
        ref: React.Ref<HTMLElement>
      ) => ReactActual.createElement(tag, { ref, ...rest }, children)
    ));
  return {
    motion: new Proxy({}, { get: (_target, tag) => forTag(String(tag)) }),
    useReducedMotion: () => false
  };
});

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: {}
}));

jest.mock('components/SpendingLimitChallenge', () => {
  const { Drawer, DrawerContent, DrawerTitle } = jest.requireActual('lib/ui/drawer');
  return {
    SpendingLimitChallenge: (props: {
      assessment: { revision: string };
      onResult: (authorization: { id: string } | undefined) => void;
    }) => (
      <Drawer open onOpenChange={(open: boolean) => !open && props.onResult(undefined)}>
        <DrawerContent data-testid="spending-limit-challenge">
          <DrawerTitle>Challenge</DrawerTitle>
          <span>{props.assessment.revision}</span>
          <button type="button" onClick={() => props.onResult({ id: 'ui-only-authorization' })}>
            authenticate-limit
          </button>
        </DrawerContent>
      </Drawer>
    )
  };
});

const FULL_KEY = 'mtst1apsnkg6x57mhxyrq09aavyq08yu5dy4p_qr7qqq9wr6w';
// The account a login names, not the selected one (FULL_KEY), so the panel is seen to show the request's.
const LOGIN_ACCOUNT_KEY = 'mtst1azcw08rget79fqp8ymr0zqkv5v4lj3s7_qruqqypuyph';

function buildRequest(overrides: Partial<DAppConfirmationRequest> = {}): DAppConfirmationRequest {
  return {
    id: 'req-1',
    type: 'connect',
    origin: 'https://faucet.testnet.miden.io',
    appMeta: { name: 'Miden Faucet' },
    network: 'testnet',
    networkRpc: 'https://rpc.testnet.miden.io',
    privateDataPermission: PrivateDataPermission.UponRequest,
    allowedPrivateData: AllowedPrivateData.None,
    existingPermission: false,
    ...overrides
  } as DAppConfirmationRequest;
}

function buildLimitedRequest(): DAppConfirmationRequest {
  return buildRequest({
    type: 'transaction',
    sourcePublicKey: FULL_KEY,
    transactionMessages: ['Send 5 MIDEN'],
    spendingLimitAssessment: {
      accountId: FULL_KEY,
      usdAmount: 5_000_000n,
      revision: 'revision-1',
      assessedAt: 100,
      breach: {
        spent: 8_000_000n,
        proposedTotal: 13_000_000n,
        limit: 10_000_000n,
        overBy: 3_000_000n,
        resetAt: 200
      }
    }
  });
}

/** Push a request into the REAL store and expose its eventual resolution. */
function pushRequest(request: DAppConfirmationRequest): { get: () => DAppConfirmationResult | undefined } {
  let resolved: DAppConfirmationResult | undefined;
  act(() => {
    void dappConfirmationStore.requestConfirmation(request).then(result => {
      resolved = result;
    });
  });
  return { get: () => resolved };
}

/** Flush pending microtasks inside act. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockIsDesktop.mockReturnValue(true);
  mockCurrentAccount = { publicKey: FULL_KEY, name: 'Mine', isPublic: false };
  mockAccounts = [];
  mockWalletNetwork = undefined;
});

afterEach(async () => {
  // The store is a module singleton — never leave a request pending for the next test.
  act(() => {
    dappConfirmationStore.resolveConfirmation(undefined, { confirmed: false });
  });
  await flush();
});

describe('DesktopDappConfirmationModal', () => {
  it('renders nothing while no confirmation is pending', () => {
    const { container } = render(<DesktopDappConfirmationModal />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is exported both as default and by name (App.tsx lazy-imports the named one)', () => {
    expect(NamedDesktopDappConfirmationModal).toBe(DesktopDappConfirmationModal);
  });

  it('stays inert off desktop, so mobile keeps its own provider-rendered modal', async () => {
    mockIsDesktop.mockReturnValue(false);
    const { container } = render(<DesktopDappConfirmationModal />);
    pushRequest(buildRequest());
    await flush();

    expect(container).toBeEmptyDOMElement();
    expect(mockFocusMainWindow).not.toHaveBeenCalled();
  });

  it('renders the approval in the WALLET window and resolves from a click there', async () => {
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildRequest());
    await flush();

    // The prompt is in this document — the wallet's own React tree — not in a
    // string handed to the dApp webview to evaluate.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // The dApp-sent name is never shown: the title is the verified origin.
    expect(screen.queryByText('Miden Faucet')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'https://faucet.testnet.miden.io' })).toBeInTheDocument();
    expect(screen.getByTestId('dapp-confirmation-origin').textContent).toBe('https://faucet.testnet.miden.io');

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-approve'));
    });
    await flush();

    expect(result.get()).toMatchObject({ confirmed: true, accountPublicKey: FULL_KEY });
    // And the prompt is gone once answered.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('resolves a denial from the wallet-side Deny button', async () => {
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildRequest());
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-deny'));
    });
    await flush();

    expect(result.get()).toEqual({ confirmed: false });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['approve', true],
    ['deny', false]
  ] as const)('shows a login approval in the wallet window and settles it from %s', async (button, confirmed) => {
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(
      buildRequest({
        type: 'loginSign',
        origin: 'https://example.org',
        appMeta: { name: 'example.org' },
        domain: 'example.org',
        accountId: LOGIN_ACCOUNT_KEY
      })
    );
    await flush();

    expect(screen.getByText('dappLoginSignRequest')).toBeInTheDocument();
    expect(screen.getByText('loginSignatureNote')).toBeInTheDocument();
    // The shared panel truncates every account it shows.
    expect(screen.getByText(truncateAddress(LOGIN_ACCOUNT_KEY))).toBeInTheDocument();
    expect(screen.queryByText(truncateAddress(FULL_KEY))).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: button }));
    });
    await flush();

    expect(result.get()).toMatchObject({ confirmed });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps a newer request on screen when Deny lands on the request it replaced', async () => {
    render(<DesktopDappConfirmationModal />);
    const first = pushRequest(buildRequest({ id: 'req-1', origin: 'https://first.test' }));
    await flush();

    // Outside act, so React has not re-rendered: the Deny below is still the first request's.
    let second: DAppConfirmationResult | undefined;
    void dappConfirmationStore
      .requestConfirmation(buildRequest({ id: 'req-2', origin: 'https://second.test' }))
      .then(result => {
        second = result;
      });
    fireEvent.click(screen.getByTestId('dapp-confirmation-deny'));

    await waitFor(() => expect(screen.getByRole('dialog', { name: 'https://second.test' })).toBeInTheDocument());
    expect(first.get()).toEqual({ confirmed: false });
    expect(second).toBeUndefined();

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-deny'));
    });
    await flush();
    expect(second).toEqual({ confirmed: false });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps an over-limit desktop send pending until strict authentication succeeds', async () => {
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildLimitedRequest());
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'confirm' }));
    expect(screen.getByTestId('spending-limit-challenge')).toHaveTextContent('revision-1');
    expect(result.get()).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'authenticate-limit' }));
    await flush();

    expect(result.get()).toMatchObject({ confirmed: true, spendingLimitAuthenticated: true });
    expect(result.get()).not.toHaveProperty('spendingLimitAuthorization');
  });

  it('makes the nested strict-authentication dialog the accessible top modal', async () => {
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildLimitedRequest());
    await flush();

    fireEvent.click(screen.getByRole('button', { name: 'confirm' }));

    const challenge = screen.getByRole('dialog', { name: 'Challenge' });
    expect(screen.getAllByRole('dialog')).toEqual([challenge]);
    expect(challenge).toContainElement(screen.getByRole('button', { name: 'authenticate-limit' }));
    expect(result.get()).toBeUndefined();
  });

  it('hides the underlying Confirm control while strict authentication is active', async () => {
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildLimitedRequest());
    await flush();
    const confirm = screen.getByRole('button', { name: 'confirm' });

    fireEvent.click(confirm);

    expect(screen.getByTestId('spending-limit-challenge')).toHaveTextContent('revision-1');
    expect(confirm).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'confirm' })).not.toBeInTheDocument();
    expect(result.get()).toBeUndefined();
  });

  it('raises the wallet window once per request, since it sits behind the dApp window', async () => {
    render(<DesktopDappConfirmationModal />);
    pushRequest(buildRequest());
    await flush();

    expect(mockFocusMainWindow).toHaveBeenCalledTimes(1);

    // An unrelated store notification must not re-raise the window.
    act(() => {
      dappConfirmationStore.resolveConfirmation('some-other-session', { confirmed: false });
    });
    await flush();
    expect(mockFocusMainWindow).toHaveBeenCalledTimes(1);
  });

  it('still prompts when raising the window fails', async () => {
    mockFocusMainWindow.mockRejectedValueOnce(new Error('no window'));
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildRequest());
    await flush();

    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-approve'));
    });
    await flush();
    expect(result.get()).toMatchObject({ confirmed: true });
  });

  it('falls back to the first account when none is current', async () => {
    mockCurrentAccount = null;
    mockAccounts = [{ publicKey: FULL_KEY, name: 'Mine' }];
    render(<DesktopDappConfirmationModal />);
    const result = pushRequest(buildRequest());
    await flush();

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-approve'));
    });
    await flush();
    expect(result.get()).toMatchObject({ accountPublicKey: FULL_KEY });
  });

  it('cannot approve a connect with no account at all', async () => {
    mockCurrentAccount = null;
    mockAccounts = [];
    render(<DesktopDappConfirmationModal />);
    pushRequest(buildRequest());
    await flush();

    expect(screen.getByTestId('dapp-confirmation-approve')).toBeDisabled();
  });

  it('unsubscribes from the store on unmount', async () => {
    const { unmount } = render(<DesktopDappConfirmationModal />);
    unmount();

    pushRequest(buildRequest());
    await flush();
    // No focus call means the subscription is really gone (the component is
    // unmounted, so there is no tree left to assert against).
    expect(mockFocusMainWindow).not.toHaveBeenCalled();
  });

  it('downgrades an unacknowledged Auto connect request to UponRequest and grants Auto only after ticking consent', async () => {
    const autoConnect = (overrides: Partial<DAppConfirmationRequest> = {}) =>
      buildRequest({
        privateDataPermission: PrivateDataPermission.Auto,
        allowedPrivateData: AllowedPrivateData.Notes | AllowedPrivateData.Assets,
        ...overrides
      });

    render(<DesktopDappConfirmationModal />);
    const first = pushRequest(autoConnect({ id: 'req-auto-1' }));
    await flush();

    expect(screen.getByTestId('connect-private-data-consent')).not.toBeChecked();
    expect(screen.getByTestId('connect-fact-private-ask')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-approve'));
    });
    await flush();
    expect(first.get()?.privateDataPermission).toBe(PrivateDataPermission.UponRequest);

    const second = pushRequest(autoConnect({ id: 'req-auto-2' }));
    await flush();
    fireEvent.click(screen.getByTestId('connect-private-data-consent'));
    expect(screen.getByTestId('connect-fact-private-auto')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('dapp-confirmation-approve'));
    });
    await flush();
    expect(second.get()?.privateDataPermission).toBe(PrivateDataPermission.Auto);
  });

  it('resets standing-access consent immediately when a new request replaces the current one before effects run', async () => {
    const autoConnect = (overrides: Partial<DAppConfirmationRequest> = {}) =>
      buildRequest({
        privateDataPermission: PrivateDataPermission.Auto,
        allowedPrivateData: AllowedPrivateData.Notes,
        ...overrides
      });

    render(<DesktopDappConfirmationModal />);
    pushRequest(autoConnect({ id: 'req-1', origin: 'https://first.test' }));
    await flush();

    fireEvent.click(screen.getByTestId('connect-private-data-consent'));
    expect(screen.getByTestId('connect-private-data-consent')).toBeChecked();

    let second: DAppConfirmationResult | undefined;
    flushSync(() => {
      void dappConfirmationStore
        .requestConfirmation(autoConnect({ id: 'req-2', origin: 'https://second.test' }))
        .then(result => {
          second = result;
        });
    });

    expect(screen.getByTestId('connect-private-data-consent')).not.toBeChecked();
    expect(screen.getByTestId('connect-fact-private-ask')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('dapp-confirmation-approve'));
    await flush();

    expect(second?.confirmed).toBe(true);
    expect(second?.privateDataPermission).toBe(PrivateDataPermission.UponRequest);
  });

  it('discloses a network mismatch warning on connect when claimed network differs from effective network', async () => {
    mockWalletNetwork = 'mainnet';
    render(<DesktopDappConfirmationModal />);
    pushRequest(buildRequest({ network: 'testnet' }));
    await flush();

    expect(screen.getByTestId('dapp-network-mismatch')).toBeInTheDocument();
  });
});
