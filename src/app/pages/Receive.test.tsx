import React from 'react';

import { Filesystem } from '@capacitor/filesystem';
import { Share, type ShareResult } from '@capacitor/share';
import { fireEvent, waitFor } from '@testing-library/react';
import { animate } from 'framer-motion';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { PageActiveContext } from 'app/layouts/page-active';
import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { stepFooterCushionClass } from 'components/flow/footer-cushion';
import { reducedMotionTransition, tabBarMotion } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import type { NearIntentsConfig } from 'lib/one-click/types';
import type { FeatureAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BridgeConfig } from 'lib/remote-config/schema';
import { ROUTE_DWELL_MS } from 'lib/telemetry/use-route-dwell';
import { CommandDraftProvider } from 'screens/command/command-drafts';

import { Receive } from './Receive';

// Surface the motion props the QR frame hands framer, so the logo's press dip is assertable, and
// keep every other `motion.*` real (the copy button animates its own glyph).
let mockReduceMotion = false;
jest.mock('framer-motion', () => {
  const actual = jest.requireActual('framer-motion');
  const ReactActual = jest.requireActual('react');
  const MotionDiv = ReactActual.forwardRef(({ animate, transition, children, ...rest }: any, ref: any) => (
    <div
      ref={ref}
      data-animate={JSON.stringify(animate ?? null)}
      data-transition={JSON.stringify(transition ?? null)}
      {...rest}
    >
      {children}
    </div>
  ));
  return {
    ...actual,
    animate: jest.fn(actual.animate),
    useReducedMotion: () => mockReduceMotion,
    motion: new Proxy(actual.motion, { get: (target: any, key: string) => (key === 'div' ? MotionDiv : target[key]) })
  };
});

// Command Receive shares Activity's native pending-note controller; compact remains address-only.

// Echoes the interpolated values so a test can tell which network reached the copy.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, p?: Record<string, string>) => (p ? `${key}:${p.network ?? ''}:${p.address ?? ''}` : key)
  })
}));

jest.mock('@capacitor/share', () => ({
  Share: { share: jest.fn() }
}));

jest.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE' },
  Filesystem: { writeFile: jest.fn() }
}));

// The canonical CopyButton (AddressTab's tap-to-copy address) writes through
// `@capacitor/clipboard`, which jsdom has no native implementation for; mock it the same way
// CopyButton.test.tsx does so the copied-feedback test below resolves deterministically.
const mockClipboardWrite = jest.fn().mockResolvedValue(undefined);
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

jest.mock('app/env', () => ({
  useAppEnv: () => ({ fullPage: false, sidePanel: false })
}));

jest.mock('app/icons/v2', () => ({
  Icon: () => null,
  IconName: {
    Add: 'Add',
    Checkmark: 'Checkmark',
    CopyNew: 'CopyNew',
    CrossChain: 'CrossChain',
    Receive: 'Receive',
    Share: 'Share',
    WarningFill: 'WarningFill'
  }
}));

let mockNetworkKey: 'testnet' | 'devnet' | 'localnet' | null = 'testnet';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getTestNetworkNameKey: () => mockNetworkKey,
  // The network the USDCx route reads: on testnet that route keeps Cross Chain open on its own.
  getEffectiveNetworkName: () => mockNetworkKey ?? 'mainnet',
  getEffectiveRpcUrl: () => 'https://rpc.test.invalid',
  subscribeEffectiveEndpoints: () => () => undefined
}));

// The Miden Name row reads Dexie and the network config; MidenNameReceiveRow.test.tsx covers it.
jest.mock('app/pages/Receive/MidenNameReceiveRow', () => ({
  MidenNameReceiveRow: () => null
}));

// The owned name reads Dexie; a test sets the label directly. Undefined is "no owned name".
let mockOwnedLabel: string | undefined;
jest.mock('lib/miden/name/registrations', () => ({
  useOwnedMidenName: () => mockOwnedLabel
}));

// The network deployment check. By default the network has no deployment.
let mockNameSupported = false;
jest.mock('lib/miden/name/config', () => ({
  ...jest.requireActual('lib/miden/name/config'),
  isMidenNameSupported: () => mockNameSupported
}));

// The registry record of the owned label: the account it points to, or null for no record.
let mockRecordAccount: string | null = null;
const mockFetchRecord = jest.fn(async (_label: string) => mockRecordAccount);
jest.mock('lib/miden/name/resolver', () => ({
  fetchDomainRecordAccount: (label: string) => mockFetchRecord(label)
}));

jest.mock('app/templates/EvmConnectModal', () => ({
  __esModule: true,
  default: () => null
}));

jest.mock('app/pages/BridgeDeposit', () => ({
  __esModule: true,
  default: () => <div data-testid="bridge-deposit" />
}));

jest.mock('components/Button', () => ({
  Button: ({
    children,
    disabled,
    onClick,
    title
  }: {
    children?: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    title?: string;
  }) => (
    <button onClick={onClick} disabled={disabled}>
      {children ?? title}
    </button>
  ),
  ButtonVariant: { Ghost: 'ghost', Primary: 'primary', Secondary: 'secondary' }
}));

const mockQRCodeProps = jest.fn();
// A Blob sends Share down the branches that attach the QR image, the ones real
// devices take; null keeps it on the text-only fallbacks.
let mockQrBlob: Blob | null = null;
// Set to make rendering the QR image fail; the share then goes out text-only.
let mockQrError: Error | null = null;
// The real component only reports `onPaletteCommitted` once a recolour actually paints; false
// simulates a staged draw that never lands, so the requested palette stays uncommitted.
let mockPaletteCommits = true;
jest.mock('components/QRCode', () => ({
  QRCode: React.forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    mockQRCodeProps(props);
    React.useImperativeHandle(ref, () => ({
      getImageBlob: async () => {
        if (mockQrError) throw mockQrError;
        return mockQrBlob;
      }
    }));
    React.useEffect(() => {
      if (mockPaletteCommits) (props.onPaletteCommitted as ((palette: unknown) => void) | undefined)?.(props.palette);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.palette, props.recolourAttempt]);
    return null;
  })
}));

let mockPublicKey = 'test-account-123';

jest.mock('lib/miden/front', () => ({
  request: jest.fn(),
  useAccount: () => ({ publicKey: mockPublicKey }),
  useAllTokensBaseMetadata: () => ({}),
  useAllBalances: () => ({
    data: [
      { tokenId: 'faucet-one', metadata: { symbol: 'ONE', name: 'One', decimals: 6 }, balance: 1 },
      { tokenId: 'faucet-two', metadata: { symbol: 'TWO', name: 'Two', decimals: 6 }, balance: 0 }
    ],
    isLoading: false
  })
}));

jest.mock('app/templates/history/useActivityClaimList', () => ({
  useActivityClaimList: () => ({
    listItems: [],
    renderPendingItem: () => null,
    isLoadingNotes: false,
    hidden: { loaded: true, failed: false }
  })
}));

type TelemetryHandle = { complete: jest.Mock; cancel: jest.Mock; fail: jest.Mock };
const telemetryHandles: TelemetryHandle[] = [];
const beginFlowMock = jest.fn((_flow: string) => {
  const handle: TelemetryHandle = { complete: jest.fn(), cancel: jest.fn(), fail: jest.fn() };
  telemetryHandles.push(handle);
  return handle;
});

jest.mock('lib/telemetry', () => ({
  beginFlow: (flow: string) => beginFlowMock(flow),
  classifyError: () => 'unknown'
}));

const mockIsMobile = jest.fn(() => false);
const mockIsExtension = jest.fn(() => false);
jest.mock('lib/platform', () => ({
  isMobile: () => mockIsMobile(),
  isExtension: () => mockIsExtension()
}));

let mockUsdcxDepositAvailable = false;
let mockCrossChain: FeatureAvailability = { state: 'available' };
const mockAnyFeatureAvailability = jest.fn(
  (
    features: readonly string[],
    _options?: { hold?: boolean | ((availability: FeatureAvailability) => boolean) }
  ): FeatureAvailability =>
    (mockLastFeatureAvailability =
      features.join() === 'fastBridgeIn,bridgeIn,usdcxDeposit'
        ? mockUsdcxDepositAvailable
          ? { state: 'available' }
          : mockCrossChain
        : { state: 'loading' })
);
let mockLastFeatureAvailability: FeatureAvailability = { state: 'available' };
// The accepted document, null for none. Receive reads only whether there is one.
const ACCEPTED_DOCUMENT: BridgeConfig = {
  network: 'testnet',
  version: 1,
  'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
  supportedEvmChains: {},
  features: { earn: false, nearIntents: false }
};
let mockBridgeConfig: BridgeConfig | null = ACCEPTED_DOCUMENT;
jest.mock('lib/remote-config/use-feature-availability', () => ({
  useAnyFeatureAvailability: (
    features: readonly string[],
    options?: { hold?: boolean | ((availability: FeatureAvailability) => boolean) }
  ) => mockAnyFeatureAvailability(features, options),
  useBridgeConfigSnapshot: (): BridgeConfigSnapshot => ({
    network: 'testnet',
    status: 'ready',
    config: mockBridgeConfig,
    derived: null,
    lastFetch: null
  })
}));

const expectBridgeInHold = (expected: boolean) => {
  const call = mockAnyFeatureAvailability.mock.calls[mockAnyFeatureAvailability.mock.calls.length - 1];
  const hold = call?.[1]?.hold;
  expect(hold).toEqual(expect.any(Function));
  if (typeof hold === 'function') expect(hold(mockLastFeatureAvailability)).toBe(expected);
};

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticSelection: jest.fn()
}));

// No NEAR Intents config by default: the page is the address alone, as before the tab existed.
let mockNearIntentsConfig: NearIntentsConfig | null = null;
jest.mock('lib/one-click/config', () => ({
  useNearIntentsConfig: () => mockNearIntentsConfig
}));

// The tab itself has its own suite (screens/near-intents-flow); here it only has to show the tabs it gets.
jest.mock('screens/near-intents-flow/NearIntentsTab', () => ({
  __esModule: true,
  default: ({ tabs }: { tabs?: React.ReactNode }) => <div data-testid="near-intents-tab">{tabs}</div>
}));

const NEAR_INTENTS_CONFIG: NearIntentsConfig = {
  serviceUrl: 'https://1click.example',
  chains: [],
  midenAssets: []
};

jest.mock('lib/walletconnect/useEvmWalletConnection', () => ({
  useEvmWalletConnection: () => ({ address: undefined, connected: false })
}));

let mockPathname = '/receive';

jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  // The receive flow only reports while its route is showing: the home carousel
  // keeps this page mounted for the whole session, so a mount-triggered flow
  // fired on every app open.
  useLocation: () => ({ pathname: mockPathname })
}));

jest.mock('utils/string', () => ({
  truncateAddress: (addr: string) => addr?.slice(0, 8) || ''
}));

// Both suites render this page as if its route were showing; the one test that
// checks the carousel case sets this to another page for itself.
beforeEach(() => {
  mockPathname = '/receive';
  mockIsExtension.mockReturnValue(false);
  mockNearIntentsConfig = null;
});

describe('Receive - Address', () => {
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;

  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    mockReduceMotion = false;
    mockCrossChain = { state: 'available' };
    mockBridgeConfig = ACCEPTED_DOCUMENT;
    mockUsdcxDepositAvailable = false;
    mockNetworkKey = 'testnet';
    mockQRCodeProps.mockClear();
    mockQrBlob = null;
    mockQrError = null;
    mockPaletteCommits = true;
    mockClipboardWrite.mockClear();
    mockIsMobile.mockReturnValue(false);
    jest.mocked(hapticLight).mockClear();
    mockOwnedLabel = undefined;
    mockNameSupported = false;
    mockRecordAccount = null;
    mockFetchRecord.mockClear();
  });

  afterEach(async () => {
    if (testRoot) {
      await act(async () => {
        testRoot!.unmount();
      });
      testRoot = null;
    }
    if (testContainer) {
      testContainer.remove();
      testContainer = null;
    }
  });

  const renderReceive = async (pageActive = true) => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    await act(async () => {
      testRoot!.render(
        <PageActiveContext.Provider value={pageActive}>
          <Receive />
        </PageActiveContext.Provider>
      );
    });
    return testContainer;
  };

  /** Re-renders under a different page-active value, as leaving the tab does. */
  const setPageActive = async (pageActive: boolean) => {
    await act(async () => {
      testRoot!.render(
        <PageActiveContext.Provider value={pageActive}>
          <Receive />
        </PageActiveContext.Provider>
      );
    });
  };

  describe('Near Intents rainbow ring', () => {
    const animation = jest.mocked(animate);
    const ring = '[data-testid="segmented-control-rainbow-ring"]';
    const ringLoop = [expect.anything(), 360, expect.objectContaining({ repeat: Infinity })];

    beforeEach(() => {
      mockNearIntentsConfig = NEAR_INTENTS_CONFIG;
      animation.mockClear();
    });

    it('does not start a loop when Receive first mounts behind Home', async () => {
      mockPathname = '/';
      const container = await renderReceive(false);

      expect(container.querySelector('[data-testid="receive-tabs"]')).not.toBeNull();
      expect(animate).not.toHaveBeenCalledWith(...ringLoop);
    });

    it('stops the loop on leaving Receive and restarts it on return', async () => {
      const container = await renderReceive();
      const tabs = container.querySelector('[data-testid="receive-tabs"]');
      expect(container.querySelector(ring)).not.toBeNull();
      expect(animate).toHaveBeenCalledWith(...ringLoop);
      const startIndex = animation.mock.calls.findIndex((call: readonly unknown[]) => call[1] === 360);
      const stop = jest.spyOn(animation.mock.results[startIndex]!.value, 'stop');
      animation.mockClear();

      mockPathname = '/';
      await setPageActive(false);

      expect(container.querySelector('[data-testid="receive-tabs"]')).toBe(tabs);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(animate).not.toHaveBeenCalledWith(...ringLoop);

      mockPathname = '/receive';
      await setPageActive(true);

      expect(container.querySelector(ring)).not.toBeNull();
      expect(animate).toHaveBeenCalledWith(...ringLoop);
    });

    it('shows the ring without a loop under reduced motion', async () => {
      mockReduceMotion = true;
      const container = await renderReceive();

      expect(container.querySelector(ring)).not.toBeNull();
      expect(animate).not.toHaveBeenCalledWith(...ringLoop);
    });
  });

  it('keeps a selected faucet across Receive minimize and reopen without changing the live account QR or copy', async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    const renderCommand = async (open: boolean) => {
      await act(async () => {
        testRoot!.render(
          <CommandDraftProvider scope={{ accountId: 'scope-one', network: 'testnet', rpcUrl: 'rpc-one' }}>
            <FlowPresentationProvider value="command">{open && <Receive />}</FlowPresentationProvider>
          </CommandDraftProvider>
        );
      });
    };
    await renderCommand(true);
    expect(mockQRCodeProps).toHaveBeenLastCalledWith(expect.objectContaining({ address: 'test-account-123' }));
    fireEvent.click(testContainer.querySelector('[data-testid="receive-asset-picker"]')!);
    fireEvent.click(document.body.querySelector('[data-testid="receive-asset-faucet-two"]')!);
    expect(testContainer.querySelector('[data-testid="receive-selected-asset"]')).toHaveTextContent('TWO');
    const bridge = testContainer.querySelector<HTMLButtonElement>('[data-testid="receive-cross-chain"]');
    const guide = testContainer.querySelector('[data-testid="receive-asset-picker"]');
    expect(bridge).not.toBeNull();
    expect(testContainer.querySelector('[data-testid="receive-actions"]')).not.toContainElement(bridge);
    expect(bridge!.closest('[data-testid="receive-bridge-utility"]')).not.toBeNull();
    expect(guide!.compareDocumentPosition(bridge!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(testContainer.querySelectorAll('[data-testid="receive-cross-chain"]')).toHaveLength(1);
    fireEvent.click(bridge!);
    expect(jest.requireMock<typeof import('lib/woozie')>('lib/woozie').navigate).toHaveBeenCalledWith(
      '/bridge/deposit'
    );
    await renderCommand(false);
    await renderCommand(true);
    expect(testContainer.querySelector('[data-testid="receive-selected-asset"]')).toHaveTextContent('TWO');
    expect(mockQRCodeProps).toHaveBeenLastCalledWith(expect.objectContaining({ address: 'test-account-123' }));
    fireEvent.click(testContainer.querySelector('[data-testid="receive-copy-address"]')!);
    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'test-account-123' }));
  });

  it('renders the account address', async () => {
    const container = await renderReceive();

    const full = container.querySelector('[data-testid="receive-address-full"]');
    expect(full?.textContent).toBe('test-account-123');
  });

  describe('Miden Name headline', () => {
    it('renders no headline when the account owns no name', async () => {
      const container = await renderReceive();

      expect(container.querySelector('[data-testid="receive-miden-name-headline"]')).toBeNull();
      expect(container.querySelector('[data-testid="receive-miden-name-unresolved"]')).toBeNull();
    });

    it('shows the owned name between the QR and the address, which the copy still copies', async () => {
      mockOwnedLabel = 'alice';
      const container = await renderReceive();

      const headline = container.querySelector('[data-testid="receive-miden-name-headline"]')!;
      expect(headline.textContent).toBe('alice.miden');
      expect(container.querySelector('[data-testid="receive-miden-name-unresolved"]')?.textContent).toBe(
        'midenNameNotYetResolvable'
      );
      expect(container.querySelector('[data-testid="receive-miden-name-resolves"]')).toBeNull();

      const qrSlot = container.querySelector('[data-testid="receive-qr-slot"]')!;
      const copyButton = container.querySelector('[data-testid="receive-copy-address"]')!;
      expect(qrSlot.compareDocumentPosition(headline)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(headline.compareDocumentPosition(copyButton)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

      await act(async () => {
        fireEvent.click(copyButton);
      });
      expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'test-account-123' });
    });

    it('does not read the registry record on a network without a deployment', async () => {
      mockOwnedLabel = 'alice';
      mockRecordAccount = 'test-account-123';
      await renderReceive();

      expect(mockFetchRecord).not.toHaveBeenCalled();
    });

    it('shows the resolves pill only when the registry record of the owned name points here', async () => {
      mockOwnedLabel = 'alice';
      mockNameSupported = true;
      mockRecordAccount = 'test-account-123';
      const container = await renderReceive();

      await waitFor(() =>
        expect(container.querySelector('[data-testid="receive-miden-name-resolves"]')?.textContent).toBe(
          'midenNameResolvesHere'
        )
      );
      expect(mockFetchRecord).toHaveBeenCalledWith('alice');
      expect(container.querySelector('[data-testid="receive-miden-name-unresolved"]')).toBeNull();
    });

    it('keeps the muted pill when the registry record points to another account', async () => {
      mockOwnedLabel = 'alice';
      mockNameSupported = true;
      mockRecordAccount = 'mtst1someoneelse';
      const container = await renderReceive();

      await waitFor(() => expect(mockFetchRecord).toHaveBeenCalled());
      expect(container.querySelector('[data-testid="receive-miden-name-resolves"]')).toBeNull();
      expect(container.querySelector('[data-testid="receive-miden-name-unresolved"]')).not.toBeNull();
    });
  });

  it('rolls the address to "copied" and morphs the glyph to a check for a beat, then reverts', async () => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    const container = await renderReceive();
    const copyButton = container.querySelector('[data-testid="receive-copy-address"]')!;

    // The address is a full-width 44px pill on `fill`, aligned with the notice and actions.
    expect(copyButton).toHaveClass('h-11', 'w-full', 'rounded-full', 'bg-fill', 'text-ink');
    // The shared CopyButton: the animated glyph leads, the address label rolls to "copied".
    const label = () => copyButton.querySelector('[data-copy-label] [data-present="true"]');
    const glyph = () => copyButton.querySelector('[data-copy-icon] [data-present="true"]');
    expect(copyButton.querySelector('[aria-live]')!.firstElementChild).toHaveAttribute('data-copy-icon');
    expect(label()?.textContent).toBe('test-acc');
    expect(glyph()).toHaveAttribute('data-copy-state', 'idle');

    await act(async () => {
      fireEvent.click(copyButton);
    });
    expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'test-account-123' });
    expect(label()?.textContent).toBe('copied');
    expect(glyph()).toHaveAttribute('data-copy-state', 'copied');

    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(label()?.textContent).toBe('test-acc');
    expect(glyph()).toHaveAttribute('data-copy-state', 'idle');

    jest.useRealTimers();
  });

  it('warns about test funds in a quiet caption under the share and bridge actions (#875)', async () => {
    const container = await renderReceive();

    const warning = container.querySelector('[data-testid="receive-test-funds-warning"]')!;
    // The shared Notice in its inline variant: the warning tone and its glyph, but no tinted block
    // — between the address and the actions it was the loudest thing on the page.
    expect(warning).toHaveAttribute('role', 'note');
    expect(warning).toHaveAttribute('data-tone', 'warning');
    expect(warning).toHaveAttribute('data-variant', 'inline');
    expect(warning.className).not.toMatch(/(^|\s)bg-|rounded-2xl|border-dashed/);
    expect(warning.querySelector('[data-slot="body"]')?.textContent).toBe('receiveTestFundsBody:testnet:');
    expect(warning.querySelector('[data-slot="body"]')).toHaveClass('text-caption', 'text-muted');
    expect(warning.querySelector('[data-slot="icon"]')).toHaveClass('text-pending-ink');
    // Last on the page: code, address, actions, then the warning that qualifies them.
    const shareButton = container.querySelector('[data-testid="receive-share"]')!;
    const crossChain = container.querySelector('[data-testid="receive-cross-chain"]')!;
    expect(warning.compareDocumentPosition(shareButton)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(warning.compareDocumentPosition(crossChain)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    expect(container.querySelector('[data-testid="receive-actions"]')!.nextElementSibling).toBe(warning);
  });

  it('opens the bridge page directly when Cross-chain is tapped without an EVM connection', async () => {
    const container = await renderReceive();
    const { navigate } = jest.requireMock<typeof import('lib/woozie')>('lib/woozie');
    jest.mocked(navigate).mockClear();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="receive-cross-chain"]')!.click();
    });
    expect(navigate).toHaveBeenCalledWith('/bridge/deposit');
  });

  it('reports funding discovery only for the active, available Receive tile', async () => {
    jest.useFakeTimers();
    const previousObserver = window.IntersectionObserver;
    const observers: IntersectionObserverCallback[] = [];
    window.IntersectionObserver = jest.fn(callback => {
      observers.push(callback);
      return { observe: jest.fn(), disconnect: jest.fn() };
    }) as unknown as typeof IntersectionObserver;
    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { request } = jest.requireMock<typeof import('lib/miden/front')>('lib/miden/front');
    const reporter = jest.mocked(request);
    reporter.mockClear();
    const tile = () => testContainer!.querySelector<HTMLButtonElement>('[data-testid="receive-cross-chain"]')!;
    try {
      mockNetworkKey = 'devnet';
      mockCrossChain = { state: 'unavailable', reason: 'service-down', detail: 'fixture unavailable' };
      const container = await renderReceive();
      document.body.append(container);

      expect(tile()).toBeDisabled();
      tile().click();
      expect(reporter).not.toHaveBeenCalled();
      expect(observers).toHaveLength(0);

      mockCrossChain = { state: 'available' };
      await setPageActive(false);
      expect(tile()).toBeEnabled();
      tile().click();
      expect(reporter).not.toHaveBeenCalled();
      expect(observers).toHaveLength(0);

      await setPageActive(true);
      expect(observers).toHaveLength(1);
      act(() => {
        observers[0]!(
          [{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
          {} as IntersectionObserver
        );
        jest.advanceTimersByTime(ROUTE_DWELL_MS - 1);
      });
      expect(reporter).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(1));
      await act(async () => tile().click());

      expect(reporter.mock.calls.map(([message]) => 'event' in message && message.event)).toEqual([
        expect.objectContaining({
          phase: 'discovery',
          feature: 'funding',
          entryPoint: 'receive_tile',
          discoveryAction: 'exposed'
        }),
        expect.objectContaining({
          phase: 'discovery',
          feature: 'funding',
          entryPoint: 'receive_tile',
          discoveryAction: 'selected'
        })
      ]);
    } finally {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      visibility.mockRestore();
      reporter.mockClear();
      window.IntersectionObserver = previousObserver;
      jest.useRealTimers();
    }
  });

  it('renders Share and Cross-chain as two chunky tiles side by side, with one haptic per tap', async () => {
    const container = await renderReceive();

    const actions = container.querySelector('[data-testid="receive-actions"]')!;
    // Two equal choices in a row, each its own chunky tile, with room under them for the edge.
    expect(actions).toHaveClass('flex', 'gap-3', 'pb-1.5');
    const share = actions.querySelector('[data-testid="receive-share"]')!;
    const crossChain = actions.querySelector('[data-testid="receive-cross-chain"]')!;
    expect(share.tagName).toBe('BUTTON');
    expect(crossChain.tagName).toBe('BUTTON');
    for (const tile of [share, crossChain]) {
      expect(tile).toHaveClass('flex-1', 'flex-col', 'items-center', 'text-center', 'shadow-chunky');
      expect(tile).not.toHaveClass('bg-fill');
    }
    expect(share.querySelector('[data-slot="title"]')?.textContent).toBe('share');
    expect(share.querySelector('[data-slot="caption"]')?.textContent).toBe('receiveShareCaption');
    expect(crossChain.querySelector('[data-slot="title"]')?.textContent).toBe('crossChain');
    // The captions are semibold, the one weight step up from the body caption.
    expect(share.querySelector('[data-slot="caption"]')).toHaveClass('text-caption', 'font-semibold', 'text-muted');
    // No label is sized by hand any more (the 40px `text-[2.5rem]` spans).
    expect(container.querySelector('[class*="text-[2.5rem]"]')).toBeNull();

    await act(async () => {
      fireEvent.click(crossChain);
    });
    expect(hapticLight).toHaveBeenCalledTimes(1);
  });

  // A configured USDCx route keeps the tile open when the other routes are unavailable.
  it('keeps Cross Chain enabled on testnet while the Fast and Slow routes cannot start', async () => {
    mockUsdcxDepositAvailable = true;
    mockCrossChain = { state: 'unavailable', reason: 'service-down', detail: 'indexer /healthz: timeout' };
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-cross-chain"]')).toBeEnabled();
    expect(container.querySelector('[data-testid="feature-unavailable-notice"]')).toBeNull();
    expect(mockAnyFeatureAvailability).toHaveBeenLastCalledWith(['fastBridgeIn', 'bridgeIn', 'usdcxDeposit'], {
      hold: expect.any(Function)
    });
    expectBridgeInHold(true);
  });

  // Off testnet there is no USDCx route, so the Fast and Slow routes alone decide.
  it('greys out Cross Chain under the notice while neither bridge-in route can start', async () => {
    mockNetworkKey = 'devnet';
    mockCrossChain = { state: 'unavailable', reason: 'service-down', detail: 'indexer /healthz: timeout' };
    const container = await renderReceive();

    const crossChain = container.querySelector('[data-testid="receive-cross-chain"]')!;
    expect(crossChain).toBeDisabled();
    expect(crossChain).toHaveClass('disabled:opacity-50');
    expect(container.querySelector('[data-testid="feature-unavailable-notice"]')?.textContent).toContain(
      'bridgeFeatureUnavailableBody'
    );
    expectBridgeInHold(true);
    await act(async () => {
      fireEvent.click(crossChain);
    });
    expect(hapticLight).not.toHaveBeenCalled();
  });

  // Mainnet's document configures no bridge-in route: no tile at all, rather than a greyed one blaming a service.
  it('draws no Cross Chain and no notice on a network that configures no bridge-in route', async () => {
    mockNetworkKey = null;
    mockBridgeConfig = { ...ACCEPTED_DOCUMENT, network: 'mainnet' };
    mockCrossChain = { state: 'unavailable', reason: 'not-configured', detail: 'no listed route' };
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-cross-chain"]')).toBeNull();
    expect(container.querySelector('[data-testid="feature-unavailable-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="receive-share"]')).not.toBeNull();
    expectBridgeInHold(false);
  });

  // With no accepted document nothing says what the network configures: a config outage keeps the greyed tile.
  it.each<[string, 'testnet' | null]>([
    ['testnet', 'testnet'],
    ['mainnet', null]
  ])('greys out Cross Chain under the notice on %s when no document has been accepted', async (_network, key) => {
    mockNetworkKey = key;
    mockBridgeConfig = null;
    mockCrossChain = { state: 'unavailable', reason: 'not-configured', detail: 'no accepted document' };
    const container = await renderReceive();

    const crossChain = container.querySelector('[data-testid="receive-cross-chain"]');
    expect(crossChain).not.toBeNull();
    expect(crossChain).toBeDisabled();
    expect(container.querySelector('[data-testid="feature-unavailable-notice"]')?.textContent).toContain(
      'bridgeFeatureUnavailableBody'
    );
    expectBridgeInHold(true);
  });

  // Every platform draws Cross Chain, the extension included (its relay socket closed only because
  // the page's placeholder Buffer broke the relay token), so each one holds the fast poll.
  it.each([
    ['off the extension', false],
    ['on the extension', true]
  ])('draws Cross Chain and asks for the fast-poll hold: %s', async (_where, extension) => {
    mockIsExtension.mockReturnValue(extension);
    mockNetworkKey = 'devnet';
    mockCrossChain = { state: 'unavailable', reason: 'service-down', detail: 'indexer /healthz: timeout' };
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-cross-chain"]')).not.toBeNull();
    // The hold applies on every platform.
    expect(mockAnyFeatureAvailability).toHaveBeenLastCalledWith(['fastBridgeIn', 'bridgeIn', 'usdcxDeposit'], {
      hold: expect.any(Function)
    });
    expectBridgeInHold(true);
  });

  it("opens the pane on the code through the frame's visual top, not a page-local pull-up", async () => {
    const container = await renderReceive();

    const page = container.querySelector('[data-testid="receive-page"]')!;
    expect(page).toHaveClass('pt-5');
    expect(page).not.toHaveClass('pt-9');
    expect(container.querySelector('[data-testid="receive-qr-block"]')!.className).not.toMatch(/(^|\s)-mt-/);
  });

  it('keeps the page heading for assistive tech only, so the code leads the page', async () => {
    const container = await renderReceive();

    const title = container.querySelector('[data-testid="receive-title"]')!;
    expect(title.tagName).toBe('H1');
    expect(title.textContent).toBe('receiveAt');
    expect(title).toHaveClass('sr-only');
    // First in the column, above the code.
    const block = container.querySelector('[data-testid="receive-qr-block"]')!;
    expect(block.parentElement!.contains(title)).toBe(true);
    expect(title.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('names the network in a NetworkChip and keeps the caption to the shared QR image', async () => {
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-network"]')?.textContent).toBe('qrNetworkCaption:testnet:');
    expect(mockQRCodeProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ caption: 'qrNetworkCaption:testnet:', size: 300 })
    );
  });

  it('draws the code at a fixed, scannable size on the page itself, with no card around it', async () => {
    const container = await renderReceive();

    const card = container.querySelector('[data-testid="receive-qr-card"]')!;
    // No card: the code, its chip and the address sit straight on the page.
    expect(card.className).not.toContain('bg-page');
    expect(card.className).not.toContain('rounded-2xl');
    const slot = container.querySelector('[data-testid="receive-qr-slot"]')!;
    // 272px, not the leftover height: the rest of the page gets the room back.
    expect(slot).toHaveClass('relative', 'w-full', 'max-w-68');
    expect(slot).not.toHaveClass('flex-1');
    const frame = container.querySelector('[data-testid="receive-qr-frame"]')!;
    expect(frame).toHaveClass('aspect-square', 'w-full');
    expect(frame.className).not.toContain('max-h-72');
    // The chip and the address stay in the same block as the code.
    expect(card.contains(container.querySelector('[data-testid="receive-network"]'))).toBe(true);
    expect(card.contains(container.querySelector('[data-testid="receive-copy-address"]'))).toBe(true);
    // One column, the shared home-group pane body: the code block sits straight in it, at the
    // 16px gutter every pane shares.
    // Through the page's font scope, a `contents` box that adds no layout of its own.
    const fontScope = container.querySelector('[data-testid="receive-qr-block"]')!.parentElement!;
    expect(fontScope).toHaveClass('contents', 'face-heading');
    const column = fontScope.parentElement!;
    expect(column).toBe(container.querySelector('[data-testid="receive-page"]'));
    expect(column).toHaveClass('flex', 'flex-col', 'px-4', 'pt-5');
  });

  it('clears the docked tab bar from the same expression the flow CTAs use', async () => {
    // Was a fixed pb-18/pb-20 of its own. The shell takes it from `stepFooterCushionClass`, so a
    // pane with no CTA ends where a pane with one ends its button, and it collapses with the
    // keyboard rather than a frame later.
    mockIsMobile.mockReturnValue(true);
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-page"]')).toHaveClass(stepFooterCushionClass());
  });

  it('pans on both axes and never scrolls sideways itself', async () => {
    // Both axes stay free for a sideways scroller inside, and the body itself never becomes one.
    const container = await renderReceive();

    const page = container.querySelector<HTMLElement>('[data-testid="receive-page"]')!;
    expect(page.style.touchAction).toBe('pan-x pan-y');
    expect(page).toHaveClass('overflow-x-hidden', 'overscroll-y-contain');
  });

  describe('the receive green', () => {
    it('paints the tiles’ glyphs and the copy glyph in the flow accent', async () => {
      const container = await renderReceive();

      // The page keeps the app's surface: the green is in the affordances, not a wash.
      expect(container.querySelector('[data-testid="receive-page"]')!.className).not.toContain(
        'bg-accent-receive-tint'
      );

      for (const testId of ['receive-share', 'receive-cross-chain']) {
        const tile = container.querySelector(`[data-testid="${testId}"]`)!;
        expect(tile.querySelector('[data-slot="icon"]')).toHaveClass('bg-accent-receive-tint', 'text-accent-receive');
        // The shared IconCircle at its 36px size, not a disc drawn on the page.
        expect(tile.querySelector('[data-slot="icon"]')).toHaveClass('shrink-0', 'h-9', 'w-9', 'rounded-full');
        // The titles stay `ink`: the accent is under 4.5:1 as text.
        expect(tile.querySelector('[data-slot="title"]')).toHaveClass('text-ink');
      }

      const copy = container.querySelector('[data-testid="receive-copy-address"]')!;
      expect(copy.querySelector('[data-copy-icon]')).toHaveClass('text-accent-receive');
      expect(copy).toHaveClass('focus-visible:ring-accent-receive');
    });

    it('leaves the test-funds notice in its own warning tone', async () => {
      const container = await renderReceive();

      // A status is not an accent: the warning keeps saying "warning", green page or not.
      expect(container.querySelector('[data-testid="receive-test-funds-warning"]')).toHaveAttribute(
        'data-tone',
        'warning'
      );
    });

    it('names the network with the shared NetworkChip, in the same neutral style as send and contacts', async () => {
      const container = await renderReceive();

      const chip = container.querySelector('[data-testid="receive-network"]')!;
      expect(chip).toHaveClass('bg-fill', 'text-ink', 'rounded-xl');
      expect(chip.querySelector('[data-testid="miden-logo"]')).not.toBeNull();
    });
  });

  describe('the QR logo easter egg', () => {
    const logo = (container: HTMLElement) => container.querySelector('[data-testid="receive-qr-logo"]')! as HTMLElement;
    const palette = () => mockQRCodeProps.mock.lastCall![0].palette;

    it('opens on the brand orange and walks the card palette, one tap at a time', async () => {
      const container = await renderReceive();

      expect(palette()).toBe('orange');
      const order = ['green', 'slate', 'blue', 'purple', 'orange'];
      for (const next of order) {
        await act(async () => {
          fireEvent.click(logo(container));
        });
        expect(palette()).toBe(next);
      }
      // One haptic per tap, and the address never moved.
      expect(hapticLight).toHaveBeenCalledTimes(order.length);
      expect(container.querySelector('[data-testid="receive-address-full"]')?.textContent).toBe('test-account-123');
    });

    it('carries an accessible name and a 44px-clear target over the middle of the code', async () => {
      const container = await renderReceive();

      const button = logo(container);
      expect(button.tagName).toBe('BUTTON');
      expect(button).toHaveAttribute('aria-label', 'receiveQrColorAction');
      // 28% of the 272px code is 76px, past the 44px minimum.
      expect(button).toHaveClass('h-[28%]', 'w-[28%]', 'absolute', 'left-1/2', 'top-1/2');
    });

    it('dips the code while the logo is held, on the tab bar press spring', async () => {
      const container = await renderReceive();
      const frame = container.querySelector('[data-testid="receive-qr-frame"]')!;

      expect(JSON.parse(frame.getAttribute('data-animate')!)).toEqual({ scale: 1 });
      expect(JSON.parse(frame.getAttribute('data-transition')!)).toEqual(tabBarMotion.press);

      await act(async () => {
        fireEvent.pointerDown(logo(container));
      });
      expect(JSON.parse(frame.getAttribute('data-animate')!)).toEqual({ scale: tabBarMotion.pressScale });

      await act(async () => {
        fireEvent.pointerUp(logo(container));
      });
      expect(JSON.parse(frame.getAttribute('data-animate')!)).toEqual({ scale: 1 });
    });

    it('dips only for a primary press on the logo: not a right click, not a second finger', async () => {
      const container = await renderReceive();
      const frame = container.querySelector('[data-testid="receive-qr-frame"]')!;
      // jsdom has no PointerEvent, so a MouseEvent carries the fields React reads.
      const press = async (init: MouseEventInit, isPrimary?: boolean) => {
        const event = new MouseEvent('pointerdown', { bubbles: true, ...init });
        if (isPrimary !== undefined) Object.defineProperty(event, 'isPrimary', { value: isPrimary });
        await act(async () => {
          logo(container).dispatchEvent(event);
        });
      };

      await press({ button: 2 });
      expect(JSON.parse(frame.getAttribute('data-animate')!)).toEqual({ scale: 1 });
      await press({ button: 0 }, false);
      expect(JSON.parse(frame.getAttribute('data-animate')!)).toEqual({ scale: 1 });
    });

    it('does not dip under reduced motion, and still cycles', async () => {
      mockReduceMotion = true;
      const container = await renderReceive();
      const frame = container.querySelector('[data-testid="receive-qr-frame"]')!;

      await act(async () => {
        fireEvent.pointerDown(logo(container));
      });
      expect(JSON.parse(frame.getAttribute('data-animate')!)).toEqual({ scale: 1 });
      expect(JSON.parse(frame.getAttribute('data-transition')!)).toEqual(reducedMotionTransition);

      await act(async () => {
        fireEvent.click(logo(container));
      });
      expect(palette()).toBe('green');
    });

    it('retries the same palette on the next tap when a recolour never commits', async () => {
      const container = await renderReceive();
      expect(palette()).toBe('orange');

      mockPaletteCommits = false;
      await act(async () => {
        fireEvent.click(logo(container));
      });
      expect(palette()).toBe('green');

      // The 'green' draw never landed, so the next tap asks for it again, not 'slate'.
      mockPaletteCommits = true;
      await act(async () => {
        fireEvent.click(logo(container));
      });
      expect(palette()).toBe('green');

      // Now that 'green' has committed, the tap after it moves on.
      await act(async () => {
        fireEvent.click(logo(container));
      });
      expect(palette()).toBe('slate');
    });

    it('goes back to the brand orange once the page is no longer the one on screen', async () => {
      const container = await renderReceive();

      await act(async () => {
        fireEvent.click(logo(container));
      });
      expect(palette()).toBe('green');

      // The tab stays mounted under another one, so leaving is a page-active change.
      await setPageActive(false);
      expect(palette()).toBe('orange');
      await setPageActive(true);
      expect(palette()).toBe('orange');
    });
  });

  it('does not render a pending tab switcher', async () => {
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-address-full"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="receive-tab-pending"]')).toBeNull();
  });

  describe('network naming (#875)', () => {
    const share = jest.fn();
    const QR_FILE_URI = 'file:///cache/miden-address.png';

    beforeEach(() => {
      share.mockReset().mockResolvedValue(undefined);
      jest.mocked(Share.share).mockClear();
      jest.mocked(Filesystem.writeFile).mockReset().mockResolvedValue({ uri: QR_FILE_URI });
      Object.defineProperty(navigator, 'share', { value: share, configurable: true });
      Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    });

    afterEach(() => {
      delete (navigator as { share?: unknown }).share;
      delete (navigator as { canShare?: unknown }).canShare;
    });

    const clickShare = async (container: HTMLElement) => {
      const button = container.querySelector<HTMLButtonElement>('[data-testid="receive-share"]');
      await act(async () => {
        button!.click();
      });
    };

    it('names the effective network in the warning and the QR caption', async () => {
      mockNetworkKey = 'devnet';
      const container = await renderReceive();

      const warning = container.querySelector('[data-testid="receive-test-funds-warning"]');
      expect(warning?.textContent).toContain('receiveTestFundsBody:devnet');
      expect(mockQRCodeProps).toHaveBeenLastCalledWith(
        expect.objectContaining({ caption: 'qrNetworkCaption:devnet:' })
      );
    });

    it('shows no test-network copy on mainnet', async () => {
      mockNetworkKey = null;
      const container = await renderReceive();

      // The QR still renders on mainnet; only the test-network copy goes away.
      expect(mockQRCodeProps).toHaveBeenCalled();
      expect(container.querySelector('[data-testid="receive-test-funds-warning"]')).toBeNull();
      expect(container.querySelector('[data-testid="receive-network"]')).toBeNull();
      expect(mockQRCodeProps.mock.lastCall![0].caption).toBeUndefined();
    });

    // Every branch of handleShare, on a test network (the network-named text) and
    // on mainnet (the bare address). The native file branch base64-encodes the QR
    // through FileReader, which finishes after the click's act settles, hence waitFor.
    const SHARE_BRANCHES = [
      {
        branch: 'native + file',
        mobile: true,
        qr: true,
        writes: ['miden-address.png'],
        call: (text: string) => ({ text, files: [QR_FILE_URI], dialogTitle: 'receive' })
      },
      {
        branch: 'native text-only',
        mobile: true,
        qr: false,
        writes: [],
        call: (text: string) => ({ text, dialogTitle: 'receive' })
      },
      {
        branch: 'web + file',
        mobile: false,
        qr: true,
        writes: [],
        call: (text: string) => ({ files: [expect.any(File)], text })
      },
      {
        branch: 'web text-only',
        mobile: false,
        qr: false,
        writes: [],
        call: (text: string) => ({ text })
      }
    ];
    const SHARE_CASES = SHARE_BRANCHES.flatMap(branch => [
      { ...branch, network: 'devnet', networkKey: 'devnet' as const, text: 'shareAddressText:devnet:test-account-123' },
      { ...branch, network: 'mainnet', networkKey: null, text: 'test-account-123' }
    ]);

    it.each(SHARE_CASES)(
      'shares through the $branch branch on $network',
      async ({ mobile, qr, networkKey, text, writes, call }) => {
        mockNetworkKey = networkKey;
        mockIsMobile.mockReturnValue(mobile);
        mockQrBlob = qr ? new Blob(['qr'], { type: 'image/png' }) : null;
        const container = await renderReceive();

        await clickShare(container);

        const used = mobile ? jest.mocked(Share.share) : share;
        await waitFor(() => expect(used).toHaveBeenCalledTimes(1));
        expect(used).toHaveBeenCalledWith(call(text));
        expect(mobile ? share : Share.share).not.toHaveBeenCalled();
        expect(jest.mocked(Filesystem.writeFile).mock.calls.map(([options]) => options.path)).toEqual(writes);
        // A successful share returns before the copy fallback, and shares once.
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(used).toHaveBeenCalledTimes(1);
        expect(mockClipboardWrite).not.toHaveBeenCalled();
      }
    );

    // Web Share without file support still sends the network-named text, just no QR image.
    // One network is enough: shareText is computed once, and the matrix above covers both.
    const CAPABILITY_CASES = [
      {
        label: 'canShare returns false',
        setup: () => Object.defineProperty(navigator, 'canShare', { value: () => false, configurable: true })
      },
      {
        label: 'canShare is absent',
        setup: () => delete (navigator as { canShare?: unknown }).canShare
      }
    ];

    it.each(CAPABILITY_CASES)('shares text only on web when $label', async ({ setup }) => {
      mockNetworkKey = 'devnet';
      mockQrBlob = new Blob(['qr'], { type: 'image/png' });
      setup();
      const container = await renderReceive();

      await clickShare(container);

      await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
      expect(share).toHaveBeenCalledWith({ text: 'shareAddressText:devnet:test-account-123' });
      expect(mockClipboardWrite).not.toHaveBeenCalled();
    });

    it.each([
      { platform: 'web', mobile: false },
      { platform: 'native', mobile: true }
    ])('shares text only when rendering the QR image fails ($platform), and says so', async ({ mobile }) => {
      mockNetworkKey = 'devnet';
      mockIsMobile.mockReturnValue(mobile);
      mockQrError = new Error('canvas gone');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const container = await renderReceive();
        await clickShare(container);

        const used = mobile ? jest.mocked(Share.share) : share;
        await waitFor(() => expect(used).toHaveBeenCalledTimes(1));
        expect(used).toHaveBeenCalledWith(
          mobile
            ? { text: 'shareAddressText:devnet:test-account-123', dialogTitle: 'receive' }
            : { text: 'shareAddressText:devnet:test-account-123' }
        );
        expect(warn).toHaveBeenCalledWith('[Receive] failed to render QR image for share:', mockQrError);
        expect(Filesystem.writeFile).not.toHaveBeenCalled();
        expect(mockClipboardWrite).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    // When nothing can share, or the share fails, the address goes to the clipboard instead
    // (bare, by design: F-012).
    const FALLBACK_CASES = [
      {
        label: 'the web has no navigator.share',
        mobile: false,
        qr: false,
        setup: () => delete (navigator as { share?: unknown }).share,
        warns: false
      },
      {
        label: 'the web share rejects',
        mobile: false,
        qr: false,
        setup: () => share.mockRejectedValue(new Error('dismissed')),
        warns: true
      },
      {
        label: 'the native share rejects',
        mobile: true,
        qr: false,
        setup: () => jest.mocked(Share.share).mockRejectedValueOnce(new Error('dismissed')),
        warns: true
      },
      {
        label: 'writing the QR file rejects',
        mobile: true,
        qr: true,
        setup: () => jest.mocked(Filesystem.writeFile).mockRejectedValueOnce(new Error('no space')),
        warns: true
      }
    ];

    it.each(FALLBACK_CASES)('copies the address when $label', async ({ mobile, qr, setup, warns }) => {
      mockNetworkKey = 'devnet';
      mockIsMobile.mockReturnValue(mobile);
      mockQrBlob = qr ? new Blob(['qr'], { type: 'image/png' }) : null;
      setup();
      const dismissed = [['[Receive] share dismissed:', expect.any(Error)]];
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const container = await renderReceive();
        await clickShare(container);

        await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'test-account-123' }));
        expect(mockClipboardWrite).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-testid="receive-share-copy-failed"]')).toBeNull();
        expect(warn.mock.calls).toEqual(warns ? dismissed : []);
      } finally {
        warn.mockRestore();
      }
    });

    // The fallback used to write to the clipboard unawaited and uncaught, so a rejected write was an
    // unhandled promise rejection. It now goes through the hook the page's copy control uses, which
    // catches and logs: the page itself shows nothing for the failure, and the address stays on
    // screen to copy by hand. If the write goes uncaught again, Jest itself fails this test on the
    // unhandled rejection; Node reports one only after a macrotask, hence the wait. (A
    // process.on('unhandledRejection') listener here would never fire: each test file gets its own
    // copy of `process`.)
    it('handles a rejected clipboard write in the fallback', async () => {
      mockIsMobile.mockReturnValue(false);
      delete (navigator as { share?: unknown }).share;
      mockClipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'));
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const container = await renderReceive();
        await clickShare(container);

        await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'test-account-123' }));
        expect(mockClipboardWrite).toHaveBeenCalledTimes(1);
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
        });
        expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[clipboard\]/), expect.any(Error));
        const failure = container.querySelector('[data-testid="receive-share-copy-failed"]');
        expect(failure).toHaveAttribute('role', 'alert');
        expect(failure).toHaveTextContent('receiveShareCopyFailed');
        const selectable = container.querySelector<HTMLTextAreaElement>('[data-testid="receive-share-manual-address"]');
        expect(selectable).toHaveValue('test-account-123');
        document.body.appendChild(testContainer!);
        const select = jest.spyOn(selectable!, 'select');
        selectable!.focus();
        expect(document.activeElement).toBe(selectable);
        expect(select).toHaveBeenCalledTimes(1);
        expect(selectable!.selectionStart).toBe(0);
        expect(selectable!.selectionEnd).toBe('test-account-123'.length);
        Object.defineProperty(navigator, 'share', { value: share, configurable: true });
        await clickShare(container);
        expect(share).toHaveBeenCalledTimes(1);
        expect(mockClipboardWrite).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-testid="receive-share-copy-failed"]')).toBeNull();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('offers the same selectable address when Command Share and its clipboard fallback fail', async () => {
      mockIsMobile.mockReturnValue(false);
      delete (navigator as { share?: unknown }).share;
      mockClipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'));
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        testContainer = document.createElement('div');
        testRoot = createRoot(testContainer);
        await act(async () => {
          testRoot!.render(
            <CommandDraftProvider scope={{ accountId: 'scope-one', network: 'testnet', rpcUrl: 'rpc-one' }}>
              <FlowPresentationProvider value="command">
                <Receive />
              </FlowPresentationProvider>
            </CommandDraftProvider>
          );
        });
        await act(async () => {
          testContainer!.querySelector<HTMLButtonElement>('[data-testid="receive-share"]')!.click();
        });
        await waitFor(() =>
          expect(testContainer!.querySelector('[data-testid="receive-share-copy-failed"]')).not.toBeNull()
        );
        expect(testContainer!.querySelector('[data-testid="receive-share-manual-address"]')).toHaveValue(
          'test-account-123'
        );
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it.each([
      { platform: 'web', mobile: false, changeAccount: false },
      { platform: 'native', mobile: true, changeAccount: false },
      { platform: 'web after account change', mobile: false, changeAccount: true }
    ])(
      'does not let an older $platform Share success erase a newer clipboard failure',
      async ({ mobile, changeAccount }) => {
        const originalAccount = mockPublicKey;
        mockIsMobile.mockReturnValue(mobile);
        let finishOlderShare: () => void = () => {};
        const olderShare = new Promise<ShareResult>(resolve => {
          finishOlderShare = () => resolve({ activityType: 'test-share' });
        });
        const shareAction = mobile ? jest.mocked(Share.share) : share;
        shareAction
          .mockReset()
          .mockImplementationOnce(() => olderShare)
          .mockRejectedValueOnce(new Error('dismissed'));
        mockClipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'));
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const error = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const container = await renderReceive();
          await clickShare(container);
          expect(shareAction).toHaveBeenCalledTimes(1);
          if (changeAccount) {
            mockPublicKey = 'other-account';
            await setPageActive(true);
          }
          await clickShare(container);
          await waitFor(() =>
            expect(container.querySelector('[data-testid="receive-share-copy-failed"]')).not.toBeNull()
          );
          expect(container.querySelector('[data-testid="receive-share-manual-address"]')).toHaveValue(mockPublicKey);
          await act(async () => finishOlderShare());
          expect(shareAction).toHaveBeenCalledTimes(2);
          expect(mockClipboardWrite).toHaveBeenCalledTimes(1);
          expect(container.querySelector('[data-testid="receive-share-copy-failed"]')).toHaveAttribute('role', 'alert');
          expect(container.querySelector('[data-testid="receive-share-manual-address"]')).toHaveValue(mockPublicKey);
        } finally {
          finishOlderShare();
          mockPublicKey = originalAccount;
          warn.mockRestore();
          error.mockRestore();
        }
      }
    );

    it('does not copy a previous account when its Share rejects after switching accounts', async () => {
      const originalAccount = mockPublicKey;
      let rejectOlderShare: (error: Error) => void = () => {};
      const olderShare = new Promise<void>((_, reject) => {
        rejectOlderShare = reject;
      });
      share.mockReset().mockImplementationOnce(() => olderShare);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const container = await renderReceive();
        await clickShare(container);
        expect(share).toHaveBeenCalledTimes(1);
        mockPublicKey = 'other-account';
        await setPageActive(true);
        await act(async () => rejectOlderShare(new Error('dismissed')));
        expect(mockClipboardWrite).not.toHaveBeenCalled();
        expect(container.querySelector('[data-testid="receive-share-copy-failed"]')).toBeNull();
        expect(container.querySelector('[data-testid="receive-address-full"]')).toHaveTextContent('other-account');
      } finally {
        mockPublicKey = originalAccount;
        warn.mockRestore();
      }
    });

    it('copies the address when reading the QR image fails on native', async () => {
      mockNetworkKey = 'devnet';
      mockIsMobile.mockReturnValue(true);
      mockQrBlob = new Blob(['qr'], { type: 'image/png' });
      const read = jest.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (this: FileReader) {
        this.onerror?.call(this, new ProgressEvent('error') as ProgressEvent<FileReader>);
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const container = await renderReceive();
        await clickShare(container);

        await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'test-account-123' }));
        expect(mockClipboardWrite).toHaveBeenCalledTimes(1);
        expect(Filesystem.writeFile).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith('[Receive] share dismissed:', expect.any(Error));
      } finally {
        read.mockRestore();
        warn.mockRestore();
      }
    });

    // The source chains come from the remote config and differ per network, so the tile names none.
    it('names no source network on the cross-chain tile', async () => {
      const container = await renderReceive();

      const tile = container.querySelector('[data-testid="receive-cross-chain"]');
      expect(tile?.textContent).toContain('crossChain');
      expect(tile?.textContent).not.toContain('crossChainFromNetwork');
    });
  });
});

// The receive surface is a view: its job is to put a usable address in front of
// the user (QR, copy, share), so that is what "completed" means here.
describe('Receive - receive_share telemetry', () => {
  /** Throwing accessor so a missing handle names how many flows were begun. */
  const handleAt = (index: number): TelemetryHandle => {
    const handle = telemetryHandles[index];
    if (!handle) throw new Error(`no flow was begun at index ${index} (begun: ${telemetryHandles.length})`);
    return handle;
  };

  /** Everything this suite handed to telemetry, for the privacy assertions. */
  const telemetryPayload = () =>
    JSON.stringify({
      begun: beginFlowMock.mock.calls,
      settled: telemetryHandles.map(handle => [
        handle.complete.mock.calls,
        handle.cancel.mock.calls,
        handle.fail.mock.calls
      ])
    });

  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;

  /**
   * Let the route settle. Entering a pane no longer begins its flow on arrival:
   * quick taps and back pops commit every route they pass, so a route has to hold
   * still to count as a visit — see `useRouteDwell`. Every render helper below
   * dwells by default, since that is what a real visit does; the tests that
   * exercise a transit are the ones that deliberately do not.
   */
  const dwell = async () => {
    await act(async () => {
      jest.advanceTimersByTime(ROUTE_DWELL_MS);
    });
  };

  const mount = async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    await act(async () => {
      testRoot!.render(<Receive />);
    });
  };

  const renderReceive = async () => {
    await mount();
    await dwell();
  };

  /** Re-render in place, as a route change does — no unmount. */
  const rerenderReceive = async () => {
    await act(async () => {
      testRoot!.render(<Receive />);
    });
    await dwell();
  };

  const unmountReceive = async () => {
    await act(async () => {
      testRoot!.unmount();
    });
    testRoot = null;
  };

  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    telemetryHandles.length = 0;
    mockPublicKey = 'test-account-123';
  });

  afterEach(async () => {
    if (testRoot) await unmountReceive();
    jest.useRealTimers();
    if (testContainer) {
      testContainer.remove();
      testContainer = null;
    }
  });

  it('reports nothing while another home page is showing, since the carousel keeps this one mounted', async () => {
    // TabLayout renders Overview / Send / Receive / Earn / Swap as one carousel
    // and mounts every page at once for the whole session. The address renders
    // unconditionally, so a mount-triggered flow both began AND completed a
    // receive-address share on every single app open — making this the wallet's
    // most numerous event and none of it evidence that anyone shared anything.
    mockPathname = '/';

    await renderReceive();

    expect(beginFlowMock).not.toHaveBeenCalled();
  });

  it('completes the share when the user arrives from another home page, not just on a direct mount', async () => {
    // The production sequence, and the one the route gate broke: this page is
    // mounted by the carousel while the app is at `/`, so the flow starts on the
    // LATER navigation to `/receive`. An effect keyed only on the address would
    // have run once at mount, found no flow, and never fired again — reporting
    // every share as abandoned.
    mockPathname = '/';
    await renderReceive();
    expect(beginFlowMock).not.toHaveBeenCalled();

    mockPathname = '/receive';
    await rerenderReceive();

    expect(beginFlowMock).toHaveBeenCalledWith('receive_share');
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
  });

  it('begins one receive_share flow on entry', async () => {
    await renderReceive();

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
    expect(beginFlowMock).toHaveBeenCalledWith('receive_share');
  });

  it('completes the flow once the address is presented', async () => {
    await renderReceive();

    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
  });

  it('does not re-report the presented address on unmount', async () => {
    await renderReceive();

    await unmountReceive();

    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    expect(handleAt(0).cancel).not.toHaveBeenCalled();
  });

  it('cancels the flow when there is no address to present', async () => {
    mockPublicKey = '';

    await renderReceive();
    expect(handleAt(0).complete).not.toHaveBeenCalled();

    await unmountReceive();

    expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
  });

  it('completes a flow that was waiting once the address arrives', async () => {
    mockPublicKey = '';
    await renderReceive();

    mockPublicKey = 'test-account-123';
    await rerenderReceive();

    expect(beginFlowMock).toHaveBeenCalledTimes(1);
    expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
  });

  it('reports nothing for a pane only passed through', async () => {
    // Receive sits between Send and Earn, so it is the pane transited most, and
    // its flow completes on sight of the address, so passing through it used
    // to emit a `completed` share indistinguishable from a real one. No
    // duration filter on the reading side could separate them, because both
    // last milliseconds. This is why the gate is a dwell and not a route check.
    mockPathname = '/';
    await mount();

    mockPathname = '/receive';
    await act(async () => {
      testRoot!.render(<Receive />);
    });
    // Swiped straight on to Earn without stopping.
    await act(async () => {
      jest.advanceTimersByTime(ROUTE_DWELL_MS - 1);
    });
    mockPathname = '/earn';
    await act(async () => {
      testRoot!.render(<Receive />);
    });
    await dwell();

    expect(beginFlowMock).not.toHaveBeenCalled();
  });

  it('never passes the address to telemetry', async () => {
    await renderReceive();

    expect(beginFlowMock.mock.calls.length).toBeGreaterThan(0);
    expect(telemetryPayload()).not.toContain('test-account-123');
  });

  describe('with the Near Intents tab', () => {
    const chooseTab = async (id: 'miden' | 'near-intents') => {
      const tab = testContainer!.querySelector(`[data-testid="receive-tab-${id}"]`);
      if (!tab) throw new Error(`no ${id} tab`);
      await act(async () => {
        fireEvent.click(tab);
      });
    };

    beforeEach(() => {
      mockNearIntentsConfig = NEAR_INTENTS_CONFIG;
    });

    it('does not complete the share while the Near Intents tab hides the address', async () => {
      await mount();
      await chooseTab('near-intents');
      await dwell();

      expect(beginFlowMock).toHaveBeenCalledWith('receive_share');
      expect(handleAt(0).complete).not.toHaveBeenCalled();
    });

    it('completes the share once the user goes back to the Miden tab', async () => {
      await mount();
      await chooseTab('near-intents');
      await dwell();
      await chooseTab('miden');

      expect(handleAt(0).complete).toHaveBeenCalledTimes(1);
    });

    it('cancels the share when the user leaves from the Near Intents tab', async () => {
      await mount();
      await chooseTab('near-intents');
      await dwell();
      await unmountReceive();

      expect(handleAt(0).complete).not.toHaveBeenCalled();
      expect(handleAt(0).cancel).toHaveBeenCalledTimes(1);
    });
  });
});

describe('Receive - tabs', () => {
  let testRoot: ReturnType<typeof createRoot> | null = null;
  let testContainer: HTMLDivElement | null = null;

  beforeAll(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterAll(() => {
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  afterEach(async () => {
    if (testRoot) {
      await act(async () => {
        testRoot!.unmount();
      });
      testRoot = null;
    }
    testContainer?.remove();
    testContainer = null;
  });

  const renderReceive = async () => {
    testContainer = document.createElement('div');
    testRoot = createRoot(testContainer);
    await act(async () => {
      testRoot!.render(<Receive />);
    });
    return testContainer;
  };

  it('draws no tabs without a Near Intents config, so the page is the address alone', async () => {
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-tabs"]')).toBeNull();
    expect(container.querySelector('[data-testid="receive-page"]')).not.toBeNull();
  });

  it('draws the Miden and Near Intents tabs over the address, and switches to the Near Intents tab', async () => {
    mockNearIntentsConfig = NEAR_INTENTS_CONFIG;
    const container = await renderReceive();

    expect(container.querySelector('[data-testid="receive-page"] [data-testid="receive-tabs"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="receive-tab-miden"]')?.textContent).toBe('miden');
    // The Near Intents tab has the rainbow ring and the beta badge on the edge of its pill, beside the button.
    const nearIntentsTab = container.querySelector('[data-testid="receive-tab-near-intents"]');
    expect(nearIntentsTab?.textContent).toBe('nearIntentsTab');
    const decoration = nearIntentsTab?.parentElement;
    expect(decoration?.querySelector('[data-testid="segmented-control-rainbow-ring"]')).not.toBeNull();
    expect(decoration?.querySelector('[data-testid="segmented-control-badge"]')?.textContent).toBe('nearIntentsBeta');
    expect(container.querySelectorAll('[data-testid="segmented-control-rainbow-ring"]')).toHaveLength(1);

    const nearIntents = container.querySelector('[data-testid="receive-tab-near-intents"]');
    await act(async () => {
      fireEvent.click(nearIntents!);
    });
    await waitFor(() => expect(container.querySelector('[data-testid="near-intents-tab"]')).not.toBeNull());
    expect(container.querySelector('[data-testid="receive-page"]')).toBeNull();
    expect(container.querySelector('[data-testid="near-intents-tab"] [data-testid="receive-tabs"]')).not.toBeNull();
  });

  it('shows the address again when the config goes away', async () => {
    mockNearIntentsConfig = NEAR_INTENTS_CONFIG;
    const container = await renderReceive();
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="receive-tab-near-intents"]')!);
    });

    mockNearIntentsConfig = null;
    await act(async () => {
      testRoot!.render(<Receive />);
    });

    expect(container.querySelector('[data-testid="receive-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="receive-tabs"]')).toBeNull();
  });
});
