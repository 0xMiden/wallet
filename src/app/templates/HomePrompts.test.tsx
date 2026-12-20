import React from 'react';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { IconName } from 'app/icons/v2';
import {
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET,
  TEST_NATIVE_ETH_FAUCET as MIDEN_AGGLAYER_FAUCET_ID
} from 'lib/epoch/testing/bridge-config';
import { SharedEarnLocks } from 'lib/epoch/testing/earn-locks';
import {
  clearGuardianNoteRecoveryProgress,
  fetchGuardianNoteRecoveryProgress,
  GUARDIAN_NOTE_RECOVERY_PROGRESS_STALE_MS,
  GUARDIAN_NOTE_RECOVERY_PROGRESS_STORAGE_KEY,
  reportGuardianNoteRecoveryProgress
} from 'lib/guardian-note-recovery-progress';
import type { TokenBalanceData } from 'lib/miden/front';
import { TEST_TOKEN_IETH } from 'lib/miden/swap/testing/registry';
import { _setSwapTokensForTest } from 'lib/miden/swap/tokens';
import {
  FaucetAmountOverCapError,
  FaucetOutcomeUnknownError,
  FaucetRateLimitedError
} from 'lib/miden-chain/faucet-api';
import { isExtension } from 'lib/platform';
import type { PlatformUnlockState } from 'lib/platform-auth/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { WalletAccount } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import type { FaucetFundingMarker, PendingNoteValue } from 'lib/wallet-prompts';
import {
  FAUCET_FUNDS_ARRIVAL_TIMEOUT_MS,
  FAUCET_UNSUBMITTED_MARKER_MS,
  FaucetRequestInProgressError,
  FaucetRequestUnresolvedError,
  isFaucetFundingMarkerLive,
  WalletPromptStatus,
  WalletPromptType,
  withFaucetFundingMarkerLock
} from 'lib/wallet-prompts';

import { FAUCET_FUNDED_BEAT_MS, HomePrompts } from './HomePrompts';

const mockFaucet = jest.fn();
const mockGetInFlightFaucetRequest = jest.fn();
const mockGetInFlightFaucetMarker = jest.fn();
const mockGetFaucetRequestSettledAt = jest.fn();
const mockFetchActiveBridgePrompts = jest.fn();
const mockUseWalletPromptStorage = jest.fn();
const mockFetchHotKeyHardwareError = jest.fn();
const mockFetchFaucetFundingMarker = jest.fn();
const mockSetFaucetFundingMarker = jest.fn();
const mockClearFaucetFundingMarker = jest.fn();
const mockConfirm = jest.fn();
const unsupportedPasskey: PlatformUnlockState = { available: false, hasPassword: false, credential: null };
let mockPlatformUnlockState = unsupportedPasskey;
let mockSidePanel = true;
jest.mock('app/env', () => ({ useAppEnv: () => ({ sidePanel: mockSidePanel }) }));
jest.mock('app/hooks/usePlatformUnlock', () => ({
  usePlatformUnlock: () => ({ state: mockPlatformUnlockState })
}));
// Backs the two marker mocks by default, so a later read sees what an earlier write
// left behind, as storage would.
const markerStore = new Map<string, unknown>();
// Storage's own reading, so every double answers as production does for each stored shape.
const { parseFaucetFundingMarker } = jest.requireActual<typeof import('lib/wallet-prompts')>('lib/wallet-prompts');
// The refusals the real request makes under the marker lock (wallet-prompts.test.ts), in its order: a
// live record of another request is in progress, and only then is another one read as sent unresolved,
// unless the request names it.
const mockUnresolvedRefusal = (address: string, marker: FaucetFundingMarker, replaces: number | undefined) => {
  const record = parseFaucetFundingMarker(markerStore.get(address) ?? null);
  if (record === null || record.requestedAt === marker.requestedAt) return null;
  const settledAt = mockGetFaucetRequestSettledAt(address, record.requestedAt);
  if (isFaucetFundingMarkerLive(record, { runningHere: false, settledAt })) {
    return new FaucetRequestInProgressError(record);
  }
  return record.submitted && replaces !== record.requestedAt ? new FaucetRequestUnresolvedError(record) : null;
};

let mockBaseFee: number | null = 0;
// The effective network's own answer unless a case puts the wallet on a network with no faucet.
let mockFaucetConfigured: boolean | undefined;
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return { ...actual, isFaucetConfigured: () => mockFaucetConfigured ?? actual.isFaucetConfigured() };
});
// The bridged price entries the testnet config names (the manual mock beside the module).
jest.mock('lib/miden/swap/bridge-price-allowlist');
// Set verified price assets directly. Swap metadata does not set price assets.
const mockVerifiedPriceAssets = new Map<string, string>();
jest.mock('lib/token-list/runtime', () => ({
  ...jest.requireActual<typeof import('lib/token-list/runtime')>('lib/token-list/runtime'),
  peekTokenPriceAssets: () => mockVerifiedPriceAssets
}));
beforeEach(() => {
  mockVerifiedPriceAssets.clear();
});

let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
jest.mock('app/hooks/useVerificationBaseFee', () => ({ __esModule: true, default: () => mockBaseFee }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { amount?: string; count?: number; seconds?: string }) => {
      const value = values?.amount ?? values?.count ?? values?.seconds;
      const text =
        mockRealTelemetryDisplays &&
        [
          'faucetRateLimited',
          'faucetRateLimitedWait',
          'faucetOverCap',
          'guardianHistoryFailed',
          'guardianHistoryPartial',
          'hotKeyRotationPromptBody',
          'hotKeyHardwareErrorPromptBody'
        ].includes(key)
          ? `Visible ${key}`
          : key;
      return value === undefined ? text : `${text}:${value}`;
    }
  })
}));

let mockRealTelemetryDisplays = false;
jest.mock('components/ui', () => {
  const legacy = {
    PromptCarousel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    PromptCard: ({
      title,
      body,
      bodyValue,
      hero,
      onClick,
      actionLabel,
      onAction,
      actionDisabled,
      status,
      onDismiss,
      variant,
      icon
    }: {
      title: string;
      body?: string;
      bodyValue?: string;
      hero?: { icon: string; label: string; subLabel?: string; tone: string };
      onClick?: () => void;
      actionLabel?: string;
      onAction?: () => void;
      actionDisabled?: boolean;
      status?: string;
      onDismiss?: () => void;
      variant?: string;
      icon?: string;
    }) => (
      <section
        data-testid="prompt-card"
        data-title={title}
        data-status={status}
        data-variant={variant}
        data-icon={icon}
        data-hero={hero?.label}
        data-hero-sub={hero?.subLabel}
        // The real PromptCard renders no action button at all without onClick, but
        // this double always renders one - so tests must read actionability here,
        // or a removed readiness gate still passes behind fundWallet's own guard.
        data-actionable={onClick ? 'true' : 'false'}
      >
        <button type="button" onClick={onClick}>
          {title}
        </button>
        {body && <p>{body}</p>}
        {bodyValue && <p data-testid="prompt-card-value">{bodyValue}</p>}
        {actionLabel && (
          <button type="button" onClick={onAction} disabled={actionDisabled}>
            {actionLabel}
          </button>
        )}
        {onDismiss && (
          <button type="button" onClick={onDismiss} aria-label={`dismiss-${title}`}>
            dismiss
          </button>
        )}
      </section>
    )
  };
  return {
    ...legacy,
    PromptCard: (props: React.ComponentProps<typeof import('components/ui/PromptCard').PromptCard>) =>
      mockRealTelemetryDisplays
        ? React.createElement(
            jest.requireActual<typeof import('components/ui/PromptCard')>('components/ui/PromptCard').PromptCard,
            props
          )
        : React.createElement(legacy.PromptCard, props)
  };
});

const mockHiddenNotes = { ids: new Set<string>(), loaded: true, failed: false };
jest.mock('app/hooks/useActivityHiddenNotes', () => ({
  useActivityHiddenNotes: () => ({ ...mockHiddenNotes, hide: jest.fn(), restore: jest.fn() })
}));

jest.mock('lib/wallet-prompts', () => {
  const actual = jest.requireActual('lib/wallet-prompts');
  return {
    ...actual,
    // Persists the marker it is handed, as the real request does before anything can
    // mint (flagging it submitted is covered in wallet-prompts.test.ts). Refuses first where
    // the real request does under the marker lock, so `mockFaucet` sees only requests that
    // would go out.
    faucet: (address: string, marker?: FaucetFundingMarker, options?: { replaces?: number }) => {
      const refusal = marker ? mockUnresolvedRefusal(address, marker, options?.replaces) : null;
      if (refusal) return Promise.reject(refusal);
      if (marker) markerStore.set(address, marker);
      return mockFaucet(address, marker);
    },
    getInFlightFaucetRequest: (address: string) => mockGetInFlightFaucetRequest(address),
    getInFlightFaucetMarker: (address: string) => mockGetInFlightFaucetMarker(address),
    getFaucetRequestSettledAt: (address: string, requestedAt: number) =>
      mockGetFaucetRequestSettledAt(address, requestedAt),
    fetchActiveBridgePrompts: (address: string) => mockFetchActiveBridgePrompts(address),
    fetchFaucetFundingMarker: (address: string) => mockFetchFaucetFundingMarker(address),
    setFaucetFundingMarker: (address: string, marker: unknown) => mockSetFaucetFundingMarker(address, marker),
    clearFaucetFundingMarker: (address: string) => mockClearFaucetFundingMarker(address),
    fetchHotKeyHardwareError: () => mockFetchHotKeyHardwareError(),
    useWalletPromptStorage: () => mockUseWalletPromptStorage()
  };
});

// Backs the real note-recovery progress module, whose record and dismissal the recovery card reads.
const mockStorageValues = new Map<string, unknown>();
let mockRecoveryProgressRead: ((snapshot: unknown) => Promise<unknown>) | null = null;
jest.mock('lib/miden/front/storage', () => ({
  ...jest.requireActual('lib/miden/front/storage'),
  fetchFromStorage: async (key: string) => {
    const snapshot = mockStorageValues.get(key) ?? null;
    return key === GUARDIAN_NOTE_RECOVERY_PROGRESS_STORAGE_KEY && mockRecoveryProgressRead
      ? mockRecoveryProgressRead(snapshot)
      : snapshot;
  },
  putToStorage: async (key: string, value: unknown) => {
    mockStorageValues.set(key, value);
  }
}));

jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => mockConfirm }));

let mockLegacyFeeIdentity: string | undefined;
jest.mock('app/hooks/useMidenFaucetId', () => ({
  __esModule: true,
  default: () => mockLegacyFeeIdentity ?? '0xnative'
}));
jest.mock('app/hooks/useNativeFeeFaucetId', () => ({ __esModule: true, default: () => '0xnative' }));

const mockInitiateReplaceHotKeyTransaction = jest.fn();
const mockRequestSWTransactionProcessing = jest.fn();
jest.mock('lib/miden/activity', () => ({
  initiateReplaceHotKeyTransaction: (...args: unknown[]) => mockInitiateReplaceHotKeyTransaction(...args),
  requestSWTransactionProcessing: () => mockRequestSWTransactionProcessing()
}));
jest.mock('lib/miden/front/guardian-sync', () => ({ zustandProvider: { tag: 'zustand-provider' } }));
jest.mock('lib/settings/helpers', () => ({ isDelegateProofEnabled: () => true }));
jest.mock('lib/platform', () => ({ isExtension: jest.fn(() => false), isMobile: () => false }));

// The banner has its own suite; here only whether Home mounts it matters.
jest.mock('app/templates/GuardianNeedsUrlBanner', () => ({
  GuardianNeedsUrlBanner: () => <div data-testid="guardian-needs-url-banner" />
}));

const mockClipboardWrite = jest.fn();
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

const account = {
  publicKey: 'accountA',
  name: 'Account A',
  isPublic: false,
  hdIndex: 0
} as WalletAccount;

const accountB = {
  publicKey: 'accountB',
  name: 'Account B',
  isPublic: false,
  hdIndex: 1
} as WalletAccount;

const zeroBalance = [{ tokenId: 'token', balance: 0 }] as TokenBalanceData[];
const fundedBalance = [{ tokenId: 'token', balance: 1 }] as TokenBalanceData[];
// Must match the mocked useMidenFaucetId above - arrival only counts notes minted by the native
// faucet. No allowlist entry names it (#1131), so a native note has no quote even with MIDEN quoted.
const NATIVE_FAUCET_ID = '0xnative';
const pendingNotes: PendingNoteValue[] = [
  {
    id: 'note-1',
    amount: '1250000',
    faucetId: NATIVE_FAUCET_ID,
    metadata: { decimals: 6, symbol: 'MIDEN', name: 'Miden' }
  },
  {
    id: 'note-2',
    amount: '2000000',
    faucetId: MIDEN_USDC_FAUCET,
    metadata: { decimals: 6, symbol: 'USDC', name: 'USDC' }
  }
];
const nonNativeNotes: PendingNoteValue[] = [
  {
    id: 'note-usdc-1',
    amount: '2000000',
    faucetId: MIDEN_USDC_FAUCET,
    metadata: { decimals: 6, symbol: 'USDC', name: 'USDC' }
  }
];
// Notes from faucets the allowlist names, so each has a quote: 1.25 Agglayer ETH at $2 and 2 USDC
// at $1, $4.50 in all.
const quotedNotes: PendingNoteValue[] = [
  {
    id: 'note-1',
    amount: '1250000',
    faucetId: MIDEN_AGGLAYER_FAUCET_ID,
    metadata: { decimals: 6, symbol: 'ETH', name: 'Ether' }
  },
  {
    id: 'note-2',
    amount: '2000000',
    faucetId: MIDEN_USDC_FAUCET,
    metadata: { decimals: 6, symbol: 'USDC', name: 'USDC' }
  }
];
// A note the feed has no price for: it must leave no dollar figure, never one at $1 a unit.
const unquotedNote: PendingNoteValue = {
  id: 'note-other',
  amount: '3000000',
  faucetId: '0xother',
  metadata: { decimals: 6, symbol: 'OTHER', name: 'Other' }
};
const tokenPrices = {
  MIDEN: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
  ETH: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
  USDC: { price: 1, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
};

// The faucet prompt's status is per account, so its writes are asserted with the
// account they belong to rather than through the wallet-wide prompt spies.
const mockSetFaucetStatus = jest.fn();

const makePromptState = ({ storage, ...overrides }: { storage?: object } & Record<string, unknown> = {}) => ({
  isLoaded: true,
  setPromptStatus: jest.fn(),
  setFaucetStatus: mockSetFaucetStatus,
  dismissPrompt: jest.fn(),
  completePrompt: jest.fn(),
  isPromptPending: (type: WalletPromptType) => type === WalletPromptType.VerifySeedPhrase,
  ...overrides,
  // Merged, so a fixture states only the storage fields its test is about.
  storage: { version: 1, prompts: {}, pendingNotesDismissedIds: [], faucetByAccount: {}, ...storage }
});

describe('HomePrompts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFaucetConfigured = undefined;
    jest.mocked(isExtension).mockReturnValue(false);
    mockPlatformUnlockState = unsupportedPasskey;
    mockSidePanel = true;
    // The hidden (declined) set is module-scoped state, so a test that declines something must
    // not leave it declined for the next one.
    mockHiddenNotes.ids = new Set<string>();
    mockHiddenNotes.loaded = true;
    mockHiddenNotes.failed = false;
    mockFaucet.mockResolvedValue(undefined);
    mockFetchActiveBridgePrompts.mockResolvedValue([]);
    mockFetchHotKeyHardwareError.mockResolvedValue(null);
    mockClipboardWrite.mockResolvedValue(undefined);
    markerStore.clear();
    // clearAllMocks keeps a queued once-implementation, and an unused held read must not reach the next test.
    mockFetchFaucetFundingMarker.mockReset();
    mockSetFaucetFundingMarker.mockReset();
    mockClearFaucetFundingMarker.mockReset();
    mockConfirm.mockReset();
    mockConfirm.mockResolvedValue(true);
    mockFetchFaucetFundingMarker.mockImplementation(async (address: string) =>
      parseFaucetFundingMarker(markerStore.get(address) ?? null)
    );
    mockSetFaucetFundingMarker.mockImplementation(async (address: string, marker: unknown) => {
      markerStore.set(address, marker);
    });
    mockClearFaucetFundingMarker.mockImplementation(async (address: string) => {
      markerStore.delete(address);
    });
    mockGetInFlightFaucetRequest.mockReturnValue(null);
    mockGetInFlightFaucetMarker.mockReturnValue(null);
    mockGetFaucetRequestSettledAt.mockReturnValue(null);
    // One lock manager standing in for navigator.locks, which every extension surface shares.
    Object.defineProperty(navigator, 'locks', { configurable: true, value: new SharedEarnLocks() });
  });

  it('shows and dismisses a pending bridge through the wallet prompt type', async () => {
    const dismissPrompt = jest.fn();
    const bridgeTransaction = { id: 'bridge-1', type: 'bridged-send' };
    mockFetchActiveBridgePrompts.mockResolvedValue([bridgeTransaction]);
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        dismissPrompt,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.Bridge]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.Bridge
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    const bridgeCard = await screen.findByText('bridgePromptTitle');
    fireEvent.click(bridgeCard);
    expect(jest.requireMock('lib/woozie').navigate).toHaveBeenCalledWith('/history-details/bridge-1');

    fireEvent.click(screen.getByRole('button', { name: 'dismiss-bridgePromptTitle' }));
    expect(dismissPrompt).toHaveBeenCalledWith(WalletPromptType.Bridge);
  });

  it('shows the faucet prompt before seed verification for a loaded empty account', () => {
    const promptState = makePromptState();
    mockUseWalletPromptStorage.mockReturnValue(promptState);

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    expect(screen.getAllByTestId('prompt-card').map(card => card.dataset.title)).toEqual([
      'faucetPromptTitle',
      'verifySeedPhrasePromptTitle'
    ]);
    expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Pending);
  });

  describe('passkey unlock prompt', () => {
    const eligible: PlatformUnlockState = { available: true, hasPassword: true, credential: null };
    const passkeyStorage = (status = WalletPromptStatus.Pending) =>
      makePromptState({
        storage: { prompts: { passkeyUnlock: status } },
        isPromptPending: (type: WalletPromptType) =>
          type === WalletPromptType.VerifySeedPhrase ||
          (type === 'passkeyUnlock' && status === WalletPromptStatus.Pending)
      });
    const fundedHome = () => (
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    beforeEach(() => {
      jest.mocked(isExtension).mockReturnValue(true);
      mockPlatformUnlockState = eligible;
      mockUseWalletPromptStorage.mockReturnValue(passkeyStorage());
    });

    it('shows the passkey card immediately after backup and opens passkey settings', async () => {
      mockFetchActiveBridgePrompts.mockResolvedValue([{ id: 'bridge-1', type: 'bridged-send' }]);
      const storage = passkeyStorage();
      mockUseWalletPromptStorage.mockReturnValue({
        ...storage,
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.Bridge || storage.isPromptPending(type)
      });
      render(fundedHome());
      await screen.findByRole('button', { name: 'bridgePromptTitle' });

      expect(screen.getAllByTestId('prompt-card').map(card => card.dataset.title)).toEqual([
        'bridgePromptTitle',
        'verifySeedPhrasePromptTitle',
        'passkeyPromptTitle'
      ]);
      expect(screen.getByText('passkeyPromptBody')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'passkeyPromptTitle' }));
      expect(jest.requireMock('lib/woozie').navigate).toHaveBeenCalledWith('/settings/passkey-unlock');
    });

    it('offers passkey setup only with native support, a password and no enrolled credential', async () => {
      const { rerender } = render(fundedHome());
      expect(await screen.findByRole('button', { name: 'passkeyPromptTitle' })).toBeInTheDocument();

      for (const state of [
        { ...eligible, available: false },
        { ...eligible, hasPassword: false },
        { ...eligible, credential: { credentialId: 'BQYHCA', prfSalt: 'A'.repeat(43), backupEligible: true } }
      ]) {
        mockPlatformUnlockState = state;
        rerender(fundedHome());
        expect(screen.queryByRole('button', { name: 'passkeyPromptTitle' })).not.toBeInTheDocument();
      }

      mockPlatformUnlockState = eligible;
      mockSidePanel = false;
      rerender(fundedHome());
      expect(screen.queryByRole('button', { name: 'passkeyPromptTitle' })).not.toBeInTheDocument();
    });

    it('keeps the passkey card hidden after dismissal by wallet prompt type', async () => {
      const dismissPrompt = jest.fn((type: string) => {
        if (type === 'passkeyUnlock') {
          mockUseWalletPromptStorage.mockReturnValue(passkeyStorage(WalletPromptStatus.Dismissed));
        }
      });
      mockUseWalletPromptStorage.mockReturnValue({ ...passkeyStorage(), dismissPrompt });
      const { rerender } = render(fundedHome());

      fireEvent.click(await screen.findByRole('button', { name: 'dismiss-passkeyPromptTitle' }));
      expect(dismissPrompt).toHaveBeenCalledWith('passkeyUnlock');
      rerender(fundedHome());
      expect(screen.queryByRole('button', { name: 'passkeyPromptTitle' })).not.toBeInTheDocument();
    });
  });

  // Mainnet has no faucet: the card would send the mainnet address to another network's faucet.
  describe('on a network with or without a faucet', () => {
    const renderFeeBroke = () =>
      render(
        <HomePrompts
          account={account}
          balances={[{ tokenId: NATIVE_FAUCET_ID, balance: 0 }] as TokenBalanceData[]}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
    beforeEach(() => {
      mockBaseFee = 7;
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    });
    afterEach(() => {
      mockBaseFee = 0;
    });

    it('offers no Fund card and requests nothing where the network has no faucet (mainnet)', async () => {
      mockFaucetConfigured = false;
      renderFeeBroke();
      await act(async () => {});

      expect(screen.getByText('verifySeedPhrasePromptTitle')).toBeInTheDocument();
      expect(screen.queryByText('faucetPromptTitle')).not.toBeInTheDocument();
      expect(mockFaucet).not.toHaveBeenCalled();
    });

    it("offers the Fund card and requests on the build's network, which has one (testnet)", async () => {
      renderFeeBroke();
      const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
      await act(async () => {});

      expect(faucetCard).toHaveAttribute('data-title', 'faucetPromptTitle');
      fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
      await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
    });
  });

  it('re-offers a dismissed faucet prompt once the account can no longer pay a fee', () => {
    // Dismiss means "not now", not "never again". An account that has run its
    // native balance to zero on a fee-charging chain is stuck, and the prompt is
    // the way out -- keeping it hidden strands the user with no affordance.
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: {},
          pendingNotesDismissedIds: [],
          faucetByAccount: { accountA: WalletPromptStatus.Dismissed }
        }
      })
    );
    const renderCard = () => (
      <HomePrompts
        account={account}
        balances={[{ tokenId: NATIVE_FAUCET_ID, balance: 0 }] as TokenBalanceData[]}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    // While fees cost nothing, this account's own dismissal keeps the card away...
    mockBaseFee = 0;
    const { rerender } = render(renderCard());
    expect(screen.queryByText('faucetPromptTitle')).not.toBeInTheDocument();

    // ...and once the account cannot pay a fee, the prompt is back despite it.
    mockBaseFee = 10000;
    rerender(renderCard());
    expect(screen.getByText('faucetPromptTitle')).toBeInTheDocument();
  });

  it('withholds the faucet dismiss control while the account cannot pay a fee', () => {
    // The card re-arms on every render while fee-broke, so a dismiss X would write
    // storage and change nothing: it is withheld, and a per-account dismiss handler
    // must not quietly put it back.
    mockBaseFee = 10000;
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    render(
      <HomePrompts
        account={account}
        balances={[{ tokenId: NATIVE_FAUCET_ID, balance: 0 }] as TokenBalanceData[]}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.getByText('faucetPromptTitle')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'dismiss-faucetPromptTitle' })).not.toBeInTheDocument();
  });

  it('fee identity: actual native funding suppresses Fund despite an empty legacy display row', () => {
    mockLegacyFeeIdentity = 'legacy-B';
    mockBaseFee = 7;
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    render(
      <HomePrompts
        account={account}
        balances={
          [
            { tokenId: NATIVE_FAUCET_ID, balance: 1 },
            { tokenId: 'legacy-B', balance: 0 }
          ] as TokenBalanceData[]
        }
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.queryByText('faucetPromptTitle')).not.toBeInTheDocument();
  });

  it('still offers the faucet when the account holds tokens but none of the fee asset', () => {
    // Holding USDC is not the same as being funded: the fee comes out of the
    // native balance, so this account cannot transact and needs the faucet.
    mockBaseFee = 10000;
    render(
      <HomePrompts
        account={account}
        balances={
          [
            { tokenId: 'token', balance: 5 },
            { tokenId: NATIVE_FAUCET_ID, balance: 0 }
          ] as TokenBalanceData[]
        }
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.getByText('faucetPromptTitle')).toBeInTheDocument();
  });

  it('still offers Fund on an unfunded account after another account completed its prompt (#921)', () => {
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          // An older build stored the faucet status once for the whole wallet...
          prompts: { [WalletPromptType.Faucet]: WalletPromptStatus.Completed },
          pendingNotesDismissedIds: [],
          // ...and account A completed its own.
          faucetByAccount: { accountA: WalletPromptStatus.Completed }
        }
      })
    );

    // A funded account: its card is done.
    const { unmount } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.queryByText('faucetPromptTitle')).not.toBeInTheDocument();
    unmount();

    // Account B has never been funded: A's completion must not hide Fund here, and
    // B's own status is seeded for B.
    render(
      <HomePrompts
        account={accountB}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.getByText('faucetPromptTitle')).toBeInTheDocument();
    expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountB', WalletPromptStatus.Pending);
  });

  it('does not show the faucet while balances load or when the account has funds', () => {
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: {},
          pendingNotesDismissedIds: [],
          faucetByAccount: { accountA: WalletPromptStatus.Pending }
        }
      })
    );

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.queryByText('faucetPromptTitle')).not.toBeInTheDocument();

    rerender(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    expect(screen.queryByText('faucetPromptTitle')).not.toBeInTheDocument();
    expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
  });

  it('shows the Funding hero in the same render as the tap, before anything is awaited (#923)', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    await act(async () => {});

    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));

    // No waitFor: PromptCard keeps keyboard focus in the card only for a hero the tap
    // commits before the handler's first await.
    expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');
    await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
  });

  it('funds on card tap, holds the Funding hero, then plays Funded! and completes when notes arrive', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));

    await waitFor(() => expect(mockFaucet).toHaveBeenCalledWith('accountA', expect.anything()));
    expect(mockFaucet).toHaveBeenCalledTimes(1);
    // The faucet ack alone must not complete the prompt — the Funding hero
    // holds until the minted funds are actually visible.
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    expect(faucetCard).toHaveAttribute('data-status', 'loading');
    expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);

    // The minted note becomes claimable → Funded! beat, then completion. Fake
    // timers from here: the beat is what these steps race, and the waits above
    // are just the faucet mock's own promise resolution.
    jest.useFakeTimers();
    try {
      rerender(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={pendingNotes}
          fundingNotes={pendingNotes}
          tokenPrices={tokenPrices}
        />
      );
      await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      expect(faucetCard).toHaveAttribute('data-status', 'success');
      // The prompt is completed AT ARRIVAL, while the beat is still on screen: the
      // marker is cleared in the same pass, so deferring completion to the beat's
      // in-memory timer lost it whenever the app closed on this screen.
      expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
      // The pending-notes card must hold back while the success beat plays -
      // it sorts first in the carousel and would push the hero off-screen.
      expect(screen.queryByText('pendingNotesPromptTitle')).not.toBeInTheDocument();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(FAUCET_FUNDED_BEAT_MS - 1);
      });
      expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded');
      expect(screen.queryByText('pendingNotesPromptTitle')).not.toBeInTheDocument();

      // Beat over (FAUCET_FUNDED_BEAT_MS) → the pending-notes card takes the stage.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByText('pendingNotesPromptTitle')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('fee identity: faucet arrival still follows the legacy display override independently of the fee ID', async () => {
    mockLegacyFeeIdentity = 'legacy-B';
    mockBaseFee = 0;
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const renderWith = (notes: PendingNoteValue[]) => (
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={tokenPrices}
      />
    );
    const { rerender } = render(renderWith([]));
    const card = screen.getAllByTestId('prompt-card')[0]!;
    await act(async () => {});
    fireEvent.click(within(card).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    rerender(renderWith([{ ...pendingNotes[0]!, faucetId: NATIVE_FAUCET_ID }]));
    expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
    rerender(renderWith([{ ...pendingNotes[0]!, faucetId: 'legacy-B' }]));
    await waitFor(() => expect(card).toHaveAttribute('data-hero', 'faucetPromptFunded'));
  });

  it('shows the generic line for a native mint, even with MIDEN quoted, since no allowlist entry names it', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const renderWith = (notes: PendingNoteValue[]) => (
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={tokenPrices}
      />
    );

    const { rerender } = render(renderWith([]));
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));

    // The native note is the mint: 1.25 MIDEN, with MIDEN quoted at $2. A note is priced by its
    // faucet id, never its symbol (#1131), and no allowlist entry names the native faucet, so the
    // mint has no figure. The claimable USDC note did not come from the faucet either.
    rerender(renderWith(pendingNotes));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
    expect(faucetCard).toHaveAttribute('data-hero-sub', 'faucetPromptFundedSubGeneric');
  });

  it('says what the mint brought in dollars once an allowlist entry names the native faucet', async () => {
    mockVerifiedPriceAssets.set(NATIVE_FAUCET_ID, 'MIDEN');
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const renderWith = (notes: PendingNoteValue[]) => (
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={notes}
          fundingNotes={notes}
          tokenPrices={tokenPrices}
        />
      );

      const { rerender } = render(renderWith([]));
      const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
      await act(async () => {});
      fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
      await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));

      // The native note is the mint: 1.25 MIDEN at $2. The claimable USDC note did not come from
      // the faucet, so it is not what was deposited.
      rerender(renderWith(pendingNotes));
      await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      expect(faucetCard).toHaveAttribute('data-hero-sub', 'faucetPromptFundedSub:$2.50');
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  it('revalues the funded hero on verified price asset changes and removes an unavailable total', async () => {
    _setSwapTokensForTest(undefined);
    mockVerifiedPriceAssets.set(TEST_TOKEN_IETH.faucetId, 'ETH');
    mockLegacyFeeIdentity = TEST_TOKEN_IETH.faucetId;
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const prices = {
      ETH: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
      BTC: { price: 4, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    };
    const notes: PendingNoteValue[] = [
      {
        id: 'configured-mint',
        amount: '125000000',
        faucetId: TEST_TOKEN_IETH.faucetId,
        metadata: { symbol: TEST_TOKEN_IETH.symbol, name: 'Ether', decimals: TEST_TOKEN_IETH.decimals }
      }
    ];
    const renderWith = (currentNotes: PendingNoteValue[]) => (
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={currentNotes}
        fundingNotes={currentNotes}
        tokenPrices={prices}
      />
    );
    const view = render(renderWith([]));
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    jest.useFakeTimers();
    try {
      view.rerender(renderWith(notes));
      await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      expect(faucetCard).toHaveAttribute('data-hero-sub', 'faucetPromptFundedSub:$2.50');

      mockVerifiedPriceAssets.set(TEST_TOKEN_IETH.faucetId, 'BTC');
      view.rerender(renderWith(notes));
      expect(faucetCard).toHaveAttribute('data-hero-sub', 'faucetPromptFundedSub:$5.00');

      mockVerifiedPriceAssets.delete(TEST_TOKEN_IETH.faucetId);
      view.rerender(renderWith(notes));
      expect(faucetCard).toHaveAttribute('data-hero-sub', 'faucetPromptFundedSubGeneric');
    } finally {
      jest.useRealTimers();
      _setSwapTokensForTest(undefined);
    }
  });

  it('uses the generic line when funds arrive as a balance, whatever else is claimable', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const renderWith = (balances: TokenBalanceData[], notes: PendingNoteValue[]) => (
      <HomePrompts
        account={account}
        balances={balances}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={tokenPrices}
      />
    );

    const { rerender } = render(renderWith(zeroBalance, []));
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));

    // No new native note: the balance is what arrived, so there is no mint to put a figure on,
    // and the quoted USDC note that happens to be claimable is not it.
    rerender(renderWith(fundedBalance, nonNativeNotes));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
    expect(faucetCard).toHaveAttribute('data-hero-sub', 'faucetPromptFundedSubGeneric');
  });

  it("clears only its own request's marker when its funds arrive", async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // This card resumes the wait for a request that went out a minute ago...
    markerStore.set('accountA', { requestedAt: Date.now() - 60_000, baselineNoteIds: [], submitted: true });
    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');
    // ...while another surface, whose own wait for it ended, has since sent a newer one.
    const newer = { requestedAt: Date.now() - 1_000, baselineNoteIds: [], submitted: true };
    markerStore.set('accountA', newer);

    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
    await act(async () => {});

    expect(markerStore.get('accountA')).toEqual(newer);
  });

  it('plays the Funded! beat and completes when the balance arrives directly', async () => {
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: {},
          pendingNotesDismissedIds: [],
          faucetByAccount: { accountA: WalletPromptStatus.Pending }
        }
      })
    );

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(mockFaucet).toHaveBeenCalledWith('accountA', expect.anything()));
    expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);

    // The balance arrives directly. Fake timers from here: the beat is what
    // these steps race, and the wait above is the faucet mock's own promise
    // resolution.
    jest.useFakeTimers();
    try {
      rerender(
        <HomePrompts
          account={account}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      // Completed AT ARRIVAL, not after the beat.
      expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(FAUCET_FUNDED_BEAT_MS - 1);
      });
      expect(faucetCard).toBeInTheDocument();
      expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      // Beat over: the balance hides the faucet card.
      expect(faucetCard).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('resumes the Funding hero from a persisted marker after a remount mid-wait', async () => {
    // Stored, so the clear at arrival removes it and the read after the beat finds nothing to resume.
    markerStore.set('accountA', { requestedAt: Date.now() - 5_000, baselineNoteIds: [], submitted: true });
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: {},
          pendingNotesDismissedIds: [],
          faucetByAccount: { accountA: WalletPromptStatus.Pending }
        }
      })
    );

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    // No tap happened this session — the hero resumes from the marker alone.
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    expect(mockFaucet).not.toHaveBeenCalled();

    // Funds land → success beat plays and the marker is cleared. Fake timers
    // from here: the beat is what these steps race, and the wait above is the
    // resumed marker's own promise resolution.
    jest.useFakeTimers();
    try {
      rerender(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={pendingNotes}
          fundingNotes={pendingNotes}
          tokenPrices={tokenPrices}
        />
      );
      await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      expect(mockClearFaucetFundingMarker).toHaveBeenCalledWith('accountA');
      // Completed AT ARRIVAL, not after the beat.
      expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(FAUCET_FUNDED_BEAT_MS - 1);
      });
      expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      // Beat over: the pending-notes card takes the stage.
      expect(screen.getByText('pendingNotesPromptTitle')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps one account Funding wait off another account and resumes it on switch-back', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));

    // Switching to another (also unfunded) account must show ITS actionable
    // card, not account A's Funding hero…
    rerender(
      <HomePrompts
        account={accountB}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const cardOnB = screen.getAllByTestId('prompt-card')[0]!;
    await waitFor(() => expect(cardOnB).not.toHaveAttribute('data-hero'));
    expect(cardOnB).toHaveAttribute('data-title', 'faucetPromptTitle');
    // …consulting B's own marker, and never clearing A's still-in-flight one.
    await waitFor(() => expect(mockFetchFaucetFundingMarker).toHaveBeenCalledWith('accountB'));
    expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');

    // Switching back resumes A's wait from A's own persisted marker.
    mockFetchFaucetFundingMarker.mockImplementation((address: string) =>
      address === 'accountA'
        ? Promise.resolve({ requestedAt: Date.now() - 5_000, baselineNoteIds: [], submitted: true })
        : Promise.resolve(null)
    );
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );
    expect(mockFaucet).toHaveBeenCalledTimes(1);
  });

  it('does not treat a pre-existing claimable note as the faucet mint landing', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const preexistingNote = pendingNotes[0]!;

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[preexistingNote]}
        fundingNotes={[preexistingNote]}
        tokenPrices={tokenPrices}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card').find(card => card.dataset.title === 'faucetPromptTitle')!;
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));

    // The note that already existed at request time must NOT flip the card
    // straight to success — the Funding hero holds.
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    await act(async () => {});
    expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);

    // Only a NEW note (beyond the request-time baseline) lands the funds.
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[preexistingNote, { ...pendingNotes[0]!, id: 'minted-note' }]}
        fundingNotes={[preexistingNote, { ...pendingNotes[0]!, id: 'minted-note' }]}
        tokenPrices={tokenPrices}
      />
    );
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
  });

  it('caps the backstop at three minutes when the clock steps backwards', async () => {
    jest.useFakeTimers();
    try {
      const base = Date.now();
      // A backward wall-clock step (NTP correction, manual change) leaves the
      // persisted `requestedAt` ten minutes in the FUTURE, so the raw
      // `requestedAt + TIMEOUT - now` delay is 13 minutes. Unclamped, the hero -
      // and the pending-notes suppression with it - holds for all of it.
      // Only the FIRST read returns the marker; the backstop clears it.
      mockFetchFaucetFundingMarker.mockResolvedValue(null);
      mockFetchFaucetFundingMarker.mockResolvedValueOnce({ requestedAt: base, baselineNoteIds: [], submitted: true });
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      jest.setSystemTime(base - 10 * 60_000);

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
      await act(async () => {});
      expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');

      // Just past the 3-minute ceiling the backstop must have fired anyway.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3 * 60_000 + 1_000);
      });

      expect(screen.getAllByTestId('prompt-card')[0]!).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it('ends a resumed wait three minutes after the original request, not after the remount, and names the request it keeps', async () => {
    jest.useFakeTimers();
    try {
      // The marker is already 2:50 old at remount.
      const requestedAt = Date.now() - 170_000;
      mockFetchFaucetFundingMarker.mockResolvedValue({ requestedAt, baselineNoteIds: [], submitted: true });
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
      // Flush the resume fetch so the hero comes up.
      await act(async () => {});
      expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');

      // Three minutes after the REQUEST is only ~10s away — the backstop must
      // fire then, not three minutes from this mount.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(11_000);
      });
      expect(faucetCard).not.toHaveAttribute('data-hero');
      // Kept, not cleared, and named on a card that offers Fund again (#709).
      expect(faucetCard).toHaveAttribute('data-status', 'idle');
      expect(faucetCard).toHaveAttribute('data-actionable', 'true');
      expect(faucetCard).toHaveTextContent('faucetPromptUnresolvedBody');
      expect(mockSetFaucetFundingMarker).toHaveBeenCalledWith(
        'accountA',
        expect.objectContaining({ unresolved: true })
      );
      expect(markerStore.get('accountA')).toEqual({
        requestedAt,
        baselineNoteIds: [],
        submitted: true,
        unresolved: true
      });
      expect(mockClearFaucetFundingMarker).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  describe('a faucet request left unresolved when its wait ends (#709)', () => {
    const renderWith = (notes: PendingNoteValue[], forAccount: WalletAccount = account) => (
      <HomePrompts
        account={forAccount}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={tokenPrices}
      />
    );
    const faucetCard = () =>
      screen.getAllByTestId('prompt-card').find(card => card.dataset.title === 'faucetPromptTitle')!;
    const tapFund = () => fireEvent.click(within(faucetCard()).getByRole('button', { name: 'faucetPromptTitle' }));
    // Sent ten minutes ago and flagged when its wait ended: the note already claimable then is its baseline.
    const baselineNote: PendingNoteValue = { ...pendingNotes[0]!, id: 'note-before' };
    const unresolvedMarker = {
      requestedAt: Date.now() - 10 * 60_000,
      baselineNoteIds: [baselineNote.id],
      submitted: true,
      unresolved: true
    };

    it('keeps a sent request whose wait ended while the app was closed, and names it', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const requestedAt = Date.now() - FAUCET_FUNDS_ARRIVAL_TIMEOUT_MS - 60_000;
      markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true });

      render(renderWith([]));
      await act(async () => {});

      expect(faucetCard()).not.toHaveAttribute('data-hero');
      expect(faucetCard()).toHaveAttribute('data-actionable', 'true');
      expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
      expect(markerStore.get('accountA')).toEqual({
        requestedAt,
        baselineNoteIds: [],
        submitted: true,
        unresolved: true
      });
      expect(mockClearFaucetFundingMarker).not.toHaveBeenCalled();
    });

    it('names a request already flagged unresolved as the card mounts, and leaves it as stored', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', unresolvedMarker);

      render(renderWith([baselineNote]));
      await act(async () => {});

      expect(faucetCard()).not.toHaveAttribute('data-hero');
      expect(faucetCard()).toHaveAttribute('data-actionable', 'true');
      expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
      expect(markerStore.get('accountA')).toEqual(unresolvedMarker);
      expect(mockSetFaucetFundingMarker).toHaveBeenCalledTimes(1);
      expect(mockClearFaucetFundingMarker).not.toHaveBeenCalled();
    });

    it('does not treat a peer swap payback as an arriving faucet mint during an active wait or on hold expiry', async () => {
      jest.useFakeTimers();
      try {
        const startMs = 1_800_000_000_000;
        jest.setSystemTime(startMs);
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        const requestedAt = startMs - 10_000;
        markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true });
        const peerPayback: PendingNoteValue = {
          ...pendingNotes[0]!,
          id: 'peer-payback-note',
          peerSwapPayback: true,
          receivedAt: Math.floor(startMs / 1000) - 590
        };

        render(renderWith([peerPayback]));
        await act(async () => {});

        expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
        expect(markerStore.has('accountA')).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(10_500);
        });

        expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
        expect(markerStore.has('accountA')).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('captures a pre-existing held peer swap payback in baselineNoteIds and ignores its hold expiry', async () => {
      jest.useFakeTimers();
      try {
        const startMs = 1_800_000_000_000;
        jest.setSystemTime(startMs);
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        mockFaucet.mockResolvedValueOnce({ status: 'ok' });
        const heldPeer: PendingNoteValue = {
          ...pendingNotes[0]!,
          id: 'preexisting-peer-payback',
          peerSwapPayback: true,
          receivedAt: Math.floor(startMs / 1000) - 590
        };

        render(renderWith([heldPeer]));
        await act(async () => {});
        tapFund();
        await act(async () => {});

        expect(markerStore.get('accountA')).toEqual(
          expect.objectContaining({ baselineNoteIds: ['preexisting-peer-payback'] })
        );

        await act(async () => {
          jest.advanceTimersByTime(10_500);
        });

        expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
        expect(markerStore.has('accountA')).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('stores the flag on a sent request stamped in the future, which the read only derived', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const ahead = { requestedAt: Date.now() + 60_000, baselineNoteIds: [], submitted: true };
      markerStore.set('accountA', ahead);

      render(renderWith([]));
      await act(async () => {});

      expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
      expect(markerStore.get('accountA')).toEqual({ ...ahead, unresolved: true });
    });

    it('still names it once the clock passes its stamp, and asks before a second request', async () => {
      jest.useFakeTimers();
      try {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        const requestedAt = Date.now() + 60_000;
        markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true });
        const { unmount } = render(renderWith([]));
        await act(async () => {});
        unmount();

        // Unflagged, the record would now read as a request sent a second ago, still inside its window.
        jest.setSystemTime(requestedAt + 1_000);
        // Left open: nothing may go out before a yes.
        mockConfirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
        render(renderWith([]));
        await act(async () => {});

        expect(faucetCard()).not.toHaveAttribute('data-hero');
        expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
        tapFund();
        await act(async () => {});
        expect(mockConfirm).toHaveBeenCalledTimes(1);
        expect(mockFaucet).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('still clears a request that never went out, and never names it unresolved', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', {
        requestedAt: Date.now() - FAUCET_UNSUBMITTED_MARKER_MS - 5_000,
        baselineNoteIds: []
      });

      render(renderWith([]));
      await act(async () => {});

      expect(markerStore.has('accountA')).toBe(false);
      expect(mockSetFaucetFundingMarker).not.toHaveBeenCalled();
      expect(faucetCard()).toHaveAttribute('data-actionable', 'true');
      expect(faucetCard()).not.toHaveTextContent('faucetPromptUnresolvedBody');
    });

    it('plays the Funded beat and completes the prompt when an unresolved request lands', async () => {
      mockUseWalletPromptStorage.mockReturnValue(
        makePromptState({ storage: { faucetByAccount: { accountA: WalletPromptStatus.Pending } } })
      );
      markerStore.set('accountA', unresolvedMarker);
      const { rerender } = render(renderWith([baselineNote]));
      await act(async () => {});
      expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');

      // A native note beyond the record's baseline is the requested mint landing.
      rerender(renderWith([baselineNote, { ...pendingNotes[0]!, id: 'minted-late' }]));

      await waitFor(() => expect(faucetCard()).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      expect(faucetCard()).toHaveAttribute('data-status', 'success');
      expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
      await act(async () => {});
      expect(markerStore.has('accountA')).toBe(false);
      expect(mockFaucet).not.toHaveBeenCalled();
    });

    describe('on a card the user dismissed', () => {
      const findFaucetCard = () =>
        screen.queryAllByTestId('prompt-card').find(card => card.dataset.title === 'faucetPromptTitle');
      const mintedNote: PendingNoteValue = { ...pendingNotes[0]!, id: 'minted-late' };
      // Stateful, so a dismiss or a completion re-renders the card as it does in the app.
      const promptStorageFrom = (initial: WalletPromptStatus) => () => {
        const [faucetByAccount, setFaucetByAccount] = React.useState<Record<string, WalletPromptStatus>>({
          accountA: initial
        });
        const setFaucetStatus = React.useCallback((address: string, status: WalletPromptStatus) => {
          mockSetFaucetStatus(address, status);
          setFaucetByAccount(current => ({ ...current, [address]: status }));
        }, []);
        const base = React.useMemo(() => makePromptState(), []);
        return React.useMemo(
          () => ({ ...base, setFaucetStatus, storage: { ...base.storage, faucetByAccount } }),
          [base, faucetByAccount, setFaucetStatus]
        );
      };
      // No native balance: on a fee-charging chain the dismissed card comes back.
      const brokeNative: TokenBalanceData[] = [
        {
          tokenId: NATIVE_FAUCET_ID,
          tokenSlug: NATIVE_FAUCET_ID,
          metadata: { decimals: 6, symbol: 'MIDEN', name: 'Miden' },
          balance: 0,
          fiatPrice: 0,
          change24h: 0
        }
      ];
      const renderAt = (notes: PendingNoteValue[], balances: TokenBalanceData[]) => (
        <HomePrompts
          account={account}
          balances={balances}
          balancesLoading={false}
          claimableNotes={notes}
          fundingNotes={notes}
          tokenPrices={tokenPrices}
        />
      );

      it.each([
        // The note waits to be claimed, so the record stays until a balance shows.
        ['a new native note', [baselineNote, mintedNote], zeroBalance, unresolvedMarker],
        ['a balance', [baselineNote], fundedBalance, undefined]
      ])('keeps it dismissed when the funds land as %s', async (_case, notes, balances, markerAfter) => {
        mockUseWalletPromptStorage.mockImplementation(promptStorageFrom(WalletPromptStatus.Pending));
        markerStore.set('accountA', unresolvedMarker);
        const { rerender } = render(renderAt([baselineNote], zeroBalance));
        await act(async () => {});
        expect(findFaucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');

        fireEvent.click(within(findFaucetCard()!).getByRole('button', { name: 'dismiss-faucetPromptTitle' }));
        await act(async () => {});
        expect(findFaucetCard()).toBeUndefined();

        rerender(renderAt(notes, balances));
        await act(async () => {});
        await act(async () => {});

        expect(findFaucetCard()).toBeUndefined();
        expect(mockSetFaucetStatus).toHaveBeenCalledTimes(1);
        expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Dismissed);
        expect(markerStore.get('accountA')).toEqual(markerAfter);
      });

      it('still plays the Funded beat when the fee-broke rule shows it again', async () => {
        mockUseWalletPromptStorage.mockImplementation(promptStorageFrom(WalletPromptStatus.Dismissed));
        markerStore.set('accountA', unresolvedMarker);
        try {
          mockBaseFee = 10000;
          const { rerender } = render(renderAt([baselineNote], brokeNative));
          await act(async () => {});
          // A dismissal does not hide the only way out of an account that cannot pay a fee.
          expect(findFaucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');

          rerender(renderAt([baselineNote, mintedNote], brokeNative));

          await waitFor(() => expect(findFaucetCard()).toHaveAttribute('data-hero', 'faucetPromptFunded'));
          expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
        } finally {
          mockBaseFee = 0;
        }
      });

      it('stops naming it once its funds land as a balance, so a later fee-broke card sends without asking', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockUseWalletPromptStorage.mockImplementation(promptStorageFrom(WalletPromptStatus.Pending));
        markerStore.set('accountA', unresolvedMarker);
        const { rerender } = render(renderAt([baselineNote], zeroBalance));
        await act(async () => {});
        fireEvent.click(within(findFaucetCard()!).getByRole('button', { name: 'dismiss-faucetPromptTitle' }));
        await act(async () => {});
        rerender(renderAt([baselineNote], fundedBalance));
        await act(async () => {});
        await act(async () => {});
        expect(markerStore.has('accountA')).toBe(false);
        // The balance is then spent to nothing, and the returning card's read fails, which keeps what it
        // held: only the settle can have let the request go.
        mockFetchFaucetFundingMarker.mockRejectedValueOnce(new Error('storage unreadable'));
        try {
          mockBaseFee = 10000;
          rerender(renderAt([baselineNote], brokeNative));
          await act(async () => {});

          expect(findFaucetCard()).toHaveTextContent('insufficientFeeAsset');
          expect(findFaucetCard()).not.toHaveTextContent('faucetPromptUnresolvedBody');
          tapFund();
          await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
          expect(mockConfirm).not.toHaveBeenCalled();
        } finally {
          mockBaseFee = 0;
        }
      });

      it('stops naming it once storage no longer holds it, so a later fee-broke card sends without asking', async () => {
        mockUseWalletPromptStorage.mockImplementation(promptStorageFrom(WalletPromptStatus.Pending));
        markerStore.set('accountA', unresolvedMarker);
        const { rerender } = render(renderAt([baselineNote], zeroBalance));
        await act(async () => {});
        fireEvent.click(within(findFaucetCard()!).getByRole('button', { name: 'dismiss-faucetPromptTitle' }));
        await act(async () => {});
        // Another surface saw the funds land and cleared the record, with no balance showing here.
        markerStore.delete('accountA');
        try {
          mockBaseFee = 10000;
          rerender(renderAt([baselineNote], brokeNative));
          await act(async () => {});

          expect(findFaucetCard()).toHaveTextContent('insufficientFeeAsset');
          expect(findFaucetCard()).not.toHaveTextContent('faucetPromptUnresolvedBody');
          tapFund();
          await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
          expect(mockConfirm).not.toHaveBeenCalled();
        } finally {
          mockBaseFee = 0;
        }
      });
    });

    it('asks before a second request, and sends nothing when the answer is no', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', unresolvedMarker);
      mockConfirm.mockResolvedValueOnce(false);
      render(renderWith([baselineNote]));
      await act(async () => {});

      tapFund();
      await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
      await act(async () => {});

      expect(mockConfirm).toHaveBeenCalledWith({
        title: 'faucetRequestAgainTitle',
        children: 'faucetRequestAgainBody',
        confirmLabel: 'faucetRequestAgainAction'
      });
      expect(mockFaucet).not.toHaveBeenCalled();
      expect(markerStore.get('accountA')).toEqual(unresolvedMarker);
      expect(faucetCard()).not.toHaveAttribute('data-hero');
      expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
    });

    it('sends one request with a fresh request time once the user confirms', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', unresolvedMarker);
      mockConfirm.mockResolvedValueOnce(true);
      render(renderWith([baselineNote]));
      await act(async () => {});

      tapFund();
      await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));

      expect(mockConfirm).toHaveBeenCalledTimes(1);
      const sent = { requestedAt: expect.any(Number), baselineNoteIds: [baselineNote.id] };
      expect(mockFaucet).toHaveBeenCalledWith('accountA', sent);
      expect(mockFaucet).not.toHaveBeenCalledWith(
        'accountA',
        expect.objectContaining({ requestedAt: unresolvedMarker.requestedAt })
      );
      expect(faucetCard()).toHaveAttribute('data-hero', 'faucetPromptFunding');
    });

    it('sends at once, without asking, when no request is unresolved', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(renderWith([]));
      await act(async () => {});

      tapFund();
      await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));

      expect(mockConfirm).not.toHaveBeenCalled();
    });

    describe.each([
      [
        'read no marker as it mounted, before another surface flagged its request',
        async () => {
          render(renderWith([baselineNote]));
          await act(async () => {});
          // Another surface's wait ends, and its backstop flags the record this card never read.
          markerStore.set('accountA', unresolvedMarker);
        }
      ],
      [
        'could not read the marker as it mounted (#936)',
        async () => {
          jest.spyOn(console, 'warn').mockImplementation(() => undefined);
          markerStore.set('accountA', unresolvedMarker);
          mockFetchFaucetFundingMarker.mockRejectedValueOnce(new Error('storage unreadable'));
          render(renderWith([baselineNote]));
          await act(async () => {});
        }
      ]
    ])('on a card that %s', (_case, arrange) => {
      it('asks once before anything is sent, and sends exactly one request on a yes', async () => {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        let answer: (accepted: boolean) => void = () => {};
        mockConfirm.mockImplementationOnce(
          () =>
            new Promise<boolean>(resolve => {
              answer = resolve;
            })
        );
        await arrange();
        expect(faucetCard()).toHaveAttribute('data-actionable', 'true');
        expect(faucetCard()).not.toHaveTextContent('faucetPromptUnresolvedBody');

        tapFund();
        await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
        expect(mockFaucet).not.toHaveBeenCalled();
        expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
        expect(faucetCard()).not.toHaveAttribute('data-hero');

        await act(async () => answer(true));

        await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
        expect(mockConfirm).toHaveBeenCalledTimes(1);
        expect(faucetCard()).toHaveAttribute('data-hero', 'faucetPromptFunding');
      });

      it('sends nothing when the answer is no, and keeps naming the record', async () => {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        mockConfirm.mockResolvedValueOnce(false);
        await arrange();

        tapFund();
        await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));
        await act(async () => {});

        expect(mockFaucet).not.toHaveBeenCalled();
        expect(markerStore.get('accountA')).toEqual(unresolvedMarker);
        expect(faucetCard()).not.toHaveAttribute('data-hero');
        expect(faucetCard()).toHaveAttribute('data-status', 'idle');
        expect(faucetCard()).toHaveAttribute('data-actionable', 'true');
        expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
      });
    });

    it("waits for another surface's live request on a tap, without sending or asking", async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(renderWith([]));
      await act(async () => {});
      // Another surface's request went out 20 s ago, after this card read no marker.
      markerStore.set('accountA', { requestedAt: Date.now() - 20_000, baselineNoteIds: [], submitted: true });

      tapFund();
      await act(async () => {});

      expect(faucetCard()).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockFaucet).not.toHaveBeenCalled();
    });

    it('sends nothing when the unresolved request lands while the question is open', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', unresolvedMarker);
      let answer: (accepted: boolean) => void = () => {};
      mockConfirm.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            answer = resolve;
          })
      );
      const { rerender } = render(renderWith([baselineNote]));
      await act(async () => {});
      tapFund();
      await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));

      rerender(renderWith([baselineNote, { ...pendingNotes[0]!, id: 'minted-late' }]));
      await waitFor(() => expect(faucetCard()).toHaveAttribute('data-hero', 'faucetPromptFunded'));
      await act(async () => answer(true));

      expect(mockFaucet).not.toHaveBeenCalled();
    });

    it('sends nothing for an account the user switched away from while the question was open', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', unresolvedMarker);
      let answer: (accepted: boolean) => void = () => {};
      mockConfirm.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            answer = resolve;
          })
      );
      const { rerender } = render(renderWith([baselineNote]));
      await act(async () => {});
      tapFund();
      await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1));

      rerender(renderWith([], accountB));
      await act(async () => {});
      await act(async () => answer(true));

      expect(mockFaucet).not.toHaveBeenCalled();
      expect(markerStore.get('accountA')).toEqual(unresolvedMarker);
    });

    it.each([
      ['past its arrival window', 10 * 60_000],
      ['still inside its arrival window', 90_000]
    ])('settles a sent request %s whose funds landed while no card watched', async (_case, age) => {
      // Stateful prompt storage: completing the prompt re-renders the card as terminal, as it does in the app.
      mockUseWalletPromptStorage.mockImplementation(() => {
        const [faucetByAccount, setFaucetByAccount] = React.useState<Record<string, WalletPromptStatus>>({
          accountA: WalletPromptStatus.Pending
        });
        const setFaucetStatus = React.useCallback((address: string, status: WalletPromptStatus) => {
          mockSetFaucetStatus(address, status);
          setFaucetByAccount(current => ({ ...current, [address]: status }));
        }, []);
        const base = React.useMemo(() => makePromptState(), []);
        return React.useMemo(
          () => ({ ...base, setFaucetStatus, storage: { ...base.storage, faucetByAccount } }),
          [base, faucetByAccount, setFaucetStatus]
        );
      });
      markerStore.set('accountA', { requestedAt: Date.now() - age, baselineNoteIds: [], submitted: true });
      const renderAt = (nativeBalance: number) => (
        <HomePrompts
          account={account}
          balances={[{ tokenId: NATIVE_FAUCET_ID, balance: nativeBalance }] as TokenBalanceData[]}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={tokenPrices}
        />
      );
      try {
        // Reopened after the mint landed and was consumed while the app was closed: the prompt completes
        // before the card's own read of the marker settles.
        mockBaseFee = 0;
        const { rerender } = render(renderAt(100));
        await act(async () => {});
        await act(async () => {});
        expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
        expect(markerStore.has('accountA')).toBe(false);

        // Spent to nothing on a fee-charging chain, the prompt re-arms with no earlier request to name.
        mockBaseFee = 10000;
        rerender(renderAt(0));
        await act(async () => {});
        await act(async () => {});
        expect(faucetCard()).not.toHaveTextContent('faucetPromptUnresolvedBody');
        expect(faucetCard()).toHaveTextContent('insufficientFeeAsset');
      } finally {
        mockBaseFee = 0;
      }
    });

    it('names the unresolved request on a fee-broke re-arm of a completed prompt, over the missing fee asset', async () => {
      mockUseWalletPromptStorage.mockReturnValue(
        makePromptState({ storage: { faucetByAccount: { accountA: WalletPromptStatus.Completed } } })
      );
      markerStore.set('accountA', unresolvedMarker);
      try {
        mockBaseFee = 10000;
        render(
          <HomePrompts
            account={account}
            balances={[{ tokenId: NATIVE_FAUCET_ID, balance: 0 }] as TokenBalanceData[]}
            balancesLoading={false}
            claimableNotes={[]}
            fundingNotes={[]}
            tokenPrices={tokenPrices}
          />
        );
        await act(async () => {});

        // A completed prompt is no sign the record resolved: this request's funds never arrived.
        expect(faucetCard()).toHaveTextContent('faucetPromptUnresolvedBody');
        expect(faucetCard()).not.toHaveTextContent('insufficientFeeAsset');
        expect(markerStore.get('accountA')).toEqual(unresolvedMarker);
      } finally {
        mockBaseFee = 0;
      }
    });

    it.each([
      ['not sent yet, which another surface may still be sending', { requestedAt: Date.now() - 5_000 }, false],
      ['still running here', { requestedAt: Date.now() - 10 * 60_000, submitted: true }, true]
    ])('leaves the marker of a request %s, whatever the balance', async (_case, stamp, runningHere) => {
      mockUseWalletPromptStorage.mockReturnValue(
        makePromptState({ storage: { faucetByAccount: { accountA: WalletPromptStatus.Completed } } })
      );
      if (runningHere) mockGetInFlightFaucetRequest.mockReturnValue(new Promise(() => undefined));
      const marker = { ...stamp, baselineNoteIds: [] };
      markerStore.set('accountA', marker);

      render(
        <HomePrompts
          account={account}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={tokenPrices}
        />
      );
      await act(async () => {});
      await act(async () => {});

      expect(markerStore.get('accountA')).toEqual(marker);
    });
  });

  it('shows a failure state and allows the faucet request to be retried by tapping again', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFaucet.mockRejectedValueOnce(new Error('rate limited')).mockResolvedValueOnce(undefined);
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    const card = within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' });

    fireEvent.click(card);
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-status', 'failure'));
    // The failure must carry the faucet's ACTUAL message — a bare red X can't
    // distinguish a rate limit from an outage (#425).
    expect(faucetCard).toHaveTextContent('rate limited');
    // A failed request clears its pre-persisted marker so nothing resumes it.
    await waitFor(() => expect(mockClearFaucetFundingMarker).toHaveBeenCalledWith('accountA'));
    fireEvent.click(card);

    await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(2));
    // Retrying clears the previous error from the card.
    expect(faucetCard).not.toHaveTextContent('rate limited');
  });

  describe('a faucet refusal the user can act on', () => {
    const RATE_LIMITED = 'Faucet token request failed with status 429: Account is rate limited for 25 more seconds.';
    const OVER_CAP =
      'Faucet PoW request failed with status 400: requested amount 100000000 exceeds the maximum claimable amount of 10000000';

    const renderFaucetCard = async () => {
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      return screen.getAllByTestId('prompt-card')[0]!;
    };
    const tapFund = async (card: HTMLElement) => {
      fireEvent.click(within(card).getByRole('button', { name: 'faucetPromptTitle' }));
      await waitFor(() => expect(card).toHaveAttribute('data-status', 'failure'));
    };

    beforeEach(() => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    });

    it.each([
      { seconds: 25, copy: 'faucetRateLimitedWait:25' },
      { seconds: 1, copy: 'faucetRateLimited' },
      { seconds: 0, copy: 'faucetRateLimited' },
      { seconds: null, copy: 'faucetRateLimited' }
    ])('says a rate limit of $seconds seconds in plain words, never the raw reply', async ({ seconds, copy }) => {
      mockFaucet.mockRejectedValueOnce(new FaucetRateLimitedError(RATE_LIMITED, seconds));
      const card = await renderFaucetCard();

      await tapFund(card);

      expect(within(card).getByText(copy)).toBeInTheDocument();
      expect(card).not.toHaveTextContent('rate limited for');
    });

    it('says an amount over the faucet cap in plain words', async () => {
      mockFaucet.mockRejectedValueOnce(new FaucetAmountOverCapError(OVER_CAP, 10_000_000n));
      const card = await renderFaucetCard();

      await tapFund(card);

      expect(within(card).getByText('faucetOverCap')).toBeInTheDocument();
      expect(card).not.toHaveTextContent('maximum claimable');
    });

    it('says the same when the card re-attaches to a request the faucet refuses', async () => {
      let rejectInFlight!: (error: Error) => void;
      mockGetInFlightFaucetRequest.mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          rejectInFlight = reject;
        })
      );
      const card = await renderFaucetCard();

      await act(async () => {
        rejectInFlight(new FaucetRateLimitedError(RATE_LIMITED, 25));
      });

      await waitFor(() => expect(card).toHaveAttribute('data-status', 'failure'));
      expect(within(card).getByText('faucetRateLimitedWait:25')).toBeInTheDocument();
    });
  });

  it('still completes the prompt when the account is switched during the Funded beat', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );

    // The native mint lands: the Funded beat starts its completion timer.
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunded')
    );

    // Switch away mid-beat. Resetting an untagged arrival flag here cancelled
    // the timer, leaving the prompt Pending and re-offering Fund for funds that
    // had already landed.
    rerender(
      <HomePrompts
        account={accountB}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    await waitFor(() => expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed), {
      timeout: 3500
    });
  });

  it('does not offer the Fund card as actionable until the claimable notes have loaded', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={undefined}
        fundingNotes={undefined}
        tokenPrices={{}}
      />
    );
    // Let the marker read settle, so the notes are the only gate left.
    await act(async () => {});
    const faucetCard = () =>
      screen.getAllByTestId('prompt-card').find(card => card.dataset.title === 'faucetPromptTitle')!;
    // The baseline can't be snapshotted yet, so the card has no action at all -
    // not a tap it would silently drop behind a confirming haptic.
    expect(faucetCard()).toHaveAttribute('data-actionable', 'false');

    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );
    expect(faucetCard()).toHaveAttribute('data-actionable', 'true');
    fireEvent.click(within(faucetCard()).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
    expect(mockFaucet).toHaveBeenCalledWith(
      'accountA',
      expect.objectContaining({ baselineNoteIds: pendingNotes.map(note => note.id) })
    );
  });

  it('does not start a mint while the funding marker for this account is still being read', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // A mint that acked before a remount has no in-flight join left; only the
    // persisted marker says it is still inbound. Until that read settles, a tap
    // must not be able to start a second real mint.
    let settleRead!: (marker: { requestedAt: number; baselineNoteIds: string[]; submitted?: true } | null) => void;
    mockFetchFaucetFundingMarker.mockImplementation(
      () =>
        new Promise(resolve => {
          settleRead = resolve;
        })
    );

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    // While the read is pending the card offers no action at all.
    expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-actionable', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'faucetPromptTitle' }));
    expect(mockFaucet).not.toHaveBeenCalled();

    // The read lands and says a mint is still on its way: the wait resumes and
    // the card becomes the Funding hero, never an actionable Fund card.
    await act(async () => {
      settleRead({ requestedAt: Date.now() - 10_000, baselineNoteIds: [], submitted: true });
    });
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );
    fireEvent.click(screen.getByRole('button', { name: 'faucetPromptTitle' }));
    expect(mockFaucet).not.toHaveBeenCalled();
  });

  it('treats a balance as arrival even while the claimable notes are still loading', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Resume a wait whose notes never load: only the balance can signal arrival.
    mockFetchFaucetFundingMarker.mockResolvedValue({
      requestedAt: Date.now() - 10_000,
      baselineNoteIds: [],
      submitted: true
    });

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={undefined}
        fundingNotes={undefined}
        tokenPrices={{}}
      />
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );

    rerender(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={undefined}
        fundingNotes={undefined}
        tokenPrices={{}}
      />
    );

    // Spendable funds are visible - the beat plays instead of holding the
    // Funding hero toward the 3-minute backstop until the notes happen to load.
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunded')
    );
  });

  it('sees the faucet mint land even though auto-consume hides it from the attention list', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );

    // With auto-consume on (the default) Explore's attention list drops the
    // native note the auto-consumer is about to claim - which is the faucet's
    // own mint. Only the unfiltered list carries it. Grading arrival against the
    // attention list never saw the mint land.
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );

    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunded')
    );
  });

  it('re-gates Fund on every visit, so A -> B -> A cannot reuse a stale marker read', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const renderFor = (who: WalletAccount) => (
      <HomePrompts
        account={who}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    const { rerender } = render(renderFor(account));
    await act(async () => {});
    expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-actionable', 'true');

    // From here every marker read hangs: A's second visit must wait for its own.
    mockFetchFaucetFundingMarker.mockImplementation(() => new Promise(() => {}));
    rerender(renderFor(accountB));
    await act(async () => {});
    rerender(renderFor(account));
    await act(async () => {});

    // An address-only proof from A's FIRST visit would re-expose Fund here,
    // before the marker that may say a mint is still inbound has been re-read.
    expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-actionable', 'false');
  });

  it('keeps a failure retryable when the request fails before the marker read settles', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // A remount re-attaches to a request still running at module scope, and the
    // marker read never settles before that request fails.
    let rejectInFlight!: (error: Error) => void;
    mockGetInFlightFaucetRequest.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectInFlight = reject;
      })
    );
    mockFetchFaucetFundingMarker.mockImplementation(() => new Promise(() => {}));

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {
      rejectInFlight(new Error('rate limited'));
    });

    const card = screen.getAllByTestId('prompt-card')[0]!;
    await waitFor(() => expect(card).toHaveAttribute('data-status', 'failure'));
    // A failure clears the marker, so there is nothing left to resume: the card
    // must offer a retry rather than dead-end on a read that was cancelled.
    await waitFor(() => expect(card).toHaveAttribute('data-actionable', 'true'));
  });

  it('does not carry a failure from one account into the next account visit', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    mockFaucet.mockRejectedValueOnce(new Error('rate limited'));
    const renderFor = (who: WalletAccount) => (
      <HomePrompts
        account={who}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    const { rerender } = render(renderFor(account));
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() => expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-status', 'failure'));

    // Switch to B, whose marker read never settles. A's failure used to be reset
    // only after commit, so B's first commit read it: that settled B's readiness
    // without a read and painted A's error on B's card.
    mockFetchFaucetFundingMarker.mockImplementation(() => new Promise(() => {}));
    rerender(renderFor(accountB));
    await act(async () => {});

    const card = screen.getAllByTestId('prompt-card')[0]!;
    expect(card).toHaveAttribute('data-actionable', 'false');
    expect(card).not.toHaveAttribute('data-status', 'failure');
    expect(card).not.toHaveTextContent('rate limited');
  });

  it('does not let a delayed request settling overwrite the wait another account started', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // A's request hangs; B's resolves. fundingWait is a single slot.
    let persistA!: () => void;
    mockFaucet.mockImplementation((address: string) =>
      address === 'accountA'
        ? new Promise<void>(resolve => {
            persistA = () => resolve();
          })
        : Promise.resolve()
    );
    const renderFor = (who: WalletAccount) => (
      <HomePrompts
        account={who}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    const { rerender } = render(renderFor(account));
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );

    // Switch to B and fund B while A's write is still pending.
    rerender(renderFor(accountB));
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );

    // A's request finally settles. Installing A's wait now would evict B's,
    // dropping B's arrival, success beat and backstop.
    await act(async () => {
      persistA();
    });
    await act(async () => {});

    expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding');
  });

  it('logs a failed unresolved flag when the backstop fires, and flags it on the next read', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', { requestedAt: Date.now() - 170_000, baselineNoteIds: [], submitted: true });
      mockSetFaucetFundingMarker.mockRejectedValueOnce(new Error('storage unavailable'));

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      await act(async () => {
        await jest.advanceTimersByTimeAsync(11_000);
      });

      // Every other marker write in this file logs; a silent failure here would leave no trail.
      expect(warn).toHaveBeenCalledWith(
        '[wallet-prompts] failed to flag faucet funding marker unresolved:',
        expect.any(Error)
      );
      expect(markerStore.get('accountA')).toMatchObject({ unresolved: true });
    } finally {
      jest.useRealTimers();
    }
  });

  describe('a marker clear storage refuses stays logged, at every clear', () => {
    // Every clear logs the same line, so each case refuses one clear and reaches no other before its own.
    const refuseNextClear = () => mockClearFaucetFundingMarker.mockRejectedValueOnce(new Error('storage unavailable'));
    const expectClearFailureLogged = (warn: jest.SpyInstance) =>
      expect(warn).toHaveBeenCalledWith('[wallet-prompts] failed to clear faucet funding marker:', expect.any(Error));
    const renderWith = (balances: TokenBalanceData[], notes: PendingNoteValue[] = []) => (
      <HomePrompts
        account={account}
        balances={balances}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={tokenPrices}
      />
    );

    it('when funds arrive for a waiting card', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        markerStore.set('accountA', { requestedAt: Date.now() - 5_000, baselineNoteIds: [], submitted: true });
        const { rerender } = render(renderWith(zeroBalance));
        const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
        await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));
        refuseNextClear();

        rerender(renderWith(zeroBalance, pendingNotes));
        await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
        await waitFor(() => expectClearFailureLogged(warn));
      } finally {
        warn.mockRestore();
      }
    });

    it('when the read on mount clears a request that never went out, and still offers Fund', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        markerStore.set('accountA', {
          requestedAt: Date.now() - FAUCET_UNSUBMITTED_MARKER_MS - 1_000,
          baselineNoteIds: []
        });
        refuseNextClear();

        render(renderWith(zeroBalance));
        await waitFor(() => expectClearFailureLogged(warn));

        const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
        expect(faucetCard).toHaveAttribute('data-actionable', 'true');
        expect(faucetCard).not.toHaveAttribute('data-hero');
      } finally {
        warn.mockRestore();
      }
    });

    it('when a balance settles a sent request no card waits on', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // Completed, so the read on mount does not run and no card names the request.
        mockUseWalletPromptStorage.mockReturnValue(
          makePromptState({ storage: { faucetByAccount: { accountA: WalletPromptStatus.Completed } } })
        );
        markerStore.set('accountA', { requestedAt: Date.now() - 60_000, baselineNoteIds: [], submitted: true });
        refuseNextClear();

        render(renderWith(fundedBalance));
        await waitFor(() => expectClearFailureLogged(warn));
        expect(mockClearFaucetFundingMarker).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('when the backstop ends the wait of a request that never went out, installing no Funding hero again', async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        markerStore.set('accountA', { requestedAt: Date.now() - 10_000, baselineNoteIds: [] });
        render(renderWith(zeroBalance));
        await act(async () => {});
        const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
        expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');
        refuseNextClear();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(FAUCET_UNSUBMITTED_MARKER_MS);
        });

        expectClearFailureLogged(warn);
        expect(faucetCard).not.toHaveAttribute('data-hero');
      } finally {
        warn.mockRestore();
        jest.useRealTimers();
      }
    });
  });

  it('keeps the prompt completed when the app closes during the Funds deposited beat', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const renderIt = (notes: typeof pendingNotes) => (
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={tokenPrices}
      />
    );

    const { rerender, unmount } = render(renderIt([]));
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );

    rerender(renderIt(pendingNotes));
    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunded')
    );

    // The user closes the app on the success screen, well inside the beat. The
    // marker is already cleared at arrival, so the prompt must already be complete
    // - a completion held for the beat's in-memory timer would be lost here, and
    // the next open would re-offer Fund for a mint that has landed.
    unmount();
    expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);
  });

  it('does not re-offer Fund after completion while the minted note is still claimable', async () => {
    // A fee-charging chain: main's fee-broke re-arm shows the card again after
    // completion, until the minted native note is consumed into the balance.
    mockBaseFee = 10000;
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: {},
          pendingNotesDismissedIds: [],
          faucetByAccount: { accountA: WalletPromptStatus.Completed }
        }
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={[{ tokenId: NATIVE_FAUCET_ID, balance: 0 }] as TokenBalanceData[]}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );
    await act(async () => {});

    const faucetCard = screen.getAllByTestId('prompt-card').find(card => card.dataset.title === 'faucetPromptTitle')!;
    // The card is re-armed and visible (the user cannot pay a fee yet)...
    expect(faucetCard).toBeInTheDocument();
    // ...but offering Fund would start a second real mint for funds already here.
    expect(faucetCard).toHaveAttribute('data-actionable', 'false');
  });

  it('does not suppress fee-broke faucet re-arming for a held peer swap payback until hold expiry', async () => {
    jest.useFakeTimers();
    try {
      const startMs = 1_800_000_000_000;
      jest.setSystemTime(startMs);
      mockBaseFee = 10000;
      mockUseWalletPromptStorage.mockReturnValue(
        makePromptState({
          storage: {
            version: 1,
            prompts: {},
            pendingNotesDismissedIds: [],
            faucetByAccount: { accountA: WalletPromptStatus.Completed }
          }
        })
      );
      const heldPeer: PendingNoteValue = {
        ...pendingNotes[0]!,
        id: 'held-peer-payback',
        peerSwapPayback: true,
        receivedAt: Math.floor(startMs / 1000) - 590
      };

      render(
        <HomePrompts
          account={account}
          balances={[{ tokenId: NATIVE_FAUCET_ID, balance: 0 }] as TokenBalanceData[]}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[heldPeer]}
          tokenPrices={tokenPrices}
        />
      );
      await act(async () => {});

      const getFaucetCard = () =>
        screen.getAllByTestId('prompt-card').find(card => card.dataset.title === 'faucetPromptTitle')!;
      expect(getFaucetCard()).toHaveAttribute('data-actionable', 'true');

      await act(async () => {
        jest.advanceTimersByTime(10_500);
      });

      expect(getFaucetCard()).toHaveAttribute('data-actionable', 'false');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps waiting instead of offering a retry when the mint request outcome is unknown (#919)', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // The token request went out and was never answered: the faucet may have
    // minted, and a retry would mint a second time.
    mockFaucet.mockRejectedValueOnce(new FaucetOutcomeUnknownError('Faucet token request got no response'));

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() => expect(mockFaucet).toHaveBeenCalledTimes(1));
    await act(async () => {});

    const card = screen.getAllByTestId('prompt-card')[0]!;
    // Still Funding, never a failure with a retry...
    expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(card).not.toHaveAttribute('data-status', 'failure');
    expect(card).toHaveAttribute('data-actionable', 'false');
    // ...and the flagged marker stays, so a remount keeps waiting too.
    expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');
  });

  it('offers Fund when the marker cannot be read (#936)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      // Storage refuses the read this mount makes, so nothing here knows whether a
      // request is on its way.
      mockFetchFaucetFundingMarker.mockRejectedValueOnce(new Error('storage unreadable'));
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});

      // Fund is offered rather than withheld for as long as storage stays broken (#504).
      // Safe because a tap re-reads the marker before any proof of work, which is where
      // an unreadable marker or a request already on its way refuses it; that read is
      // covered in wallet-prompts.test.ts, since this file mocks the faucet.
      expect(warn).toHaveBeenCalledWith(
        '[wallet-prompts] failed to read faucet funding marker; offering Fund for',
        'accountA',
        expect.any(Error)
      );
      const card = screen.getAllByTestId('prompt-card').find(one => one.dataset.title === 'faucetPromptTitle')!;
      expect(card).toHaveAttribute('data-actionable', 'true');
      expect(card).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      warn.mockRestore();
    }
  });

  it("waits for another surface's live request instead of failing when a tap is refused over it", async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      // Another surface sent a request after this card read no marker, so the tap is refused.
      const running = { requestedAt: Date.now() - 20_000, baselineNoteIds: [], submitted: true as const };
      mockFaucet.mockImplementationOnce(async () => {
        markerStore.set('accountA', running);
        throw new FaucetRequestInProgressError(running);
      });
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});

      const card = screen.getAllByTestId('prompt-card')[0]!;
      expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(card).not.toHaveAttribute('data-status', 'failure');
      expect(card).toHaveAttribute('data-actionable', 'false');
      expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');

      // The card waits through that request's arrival window (it went out 20s ago), past
      // an unsent request's own deadline, and gives Fund back once the window has passed.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(70_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3 * 60_000 - 20_000 - 70_000 + 1_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits from the settle this realm recorded when a tap is refused over a request it saw go out', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      // Sent long ago but settled here only a minute ago: its window runs from that settle.
      const running = {
        requestedAt: Date.now() - 200_000,
        baselineNoteIds: [],
        submitted: true as const,
        submittedAt: Date.now() - 195_000
      };
      const settledAt = Date.now() - 60_000;
      mockGetFaucetRequestSettledAt.mockImplementation((_address: string, requestedAt: number) =>
        requestedAt === running.requestedAt ? settledAt : null
      );
      mockFaucet.mockImplementationOnce(async () => {
        markerStore.set('accountA', running);
        throw new FaucetRequestInProgressError(running);
      });
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});

      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it("waits for another surface's live request when a request this card joined is refused over it", async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const running = { requestedAt: Date.now() - 20_000, baselineNoteIds: [], submitted: true as const };
    let refuse = () => {};
    mockGetInFlightFaucetRequest.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        refuse = () => reject(new FaucetRequestInProgressError(running));
      })
    );
    mockGetInFlightFaucetMarker.mockReturnValue({ requestedAt: Date.now() - 1_000, baselineNoteIds: [] });

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    mockGetInFlightFaucetRequest.mockReturnValue(null);
    await act(async () => {
      refuse();
    });

    const card = screen.getAllByTestId('prompt-card')[0]!;
    expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(card).not.toHaveAttribute('data-status', 'failure');
    expect(card).toHaveAttribute('data-actionable', 'false');
  });

  it('names the unresolved record a request this card joined is refused over, and paints no failure', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Remounted between the tap and the lock's refusal, over a record this card's own read did not find.
    const record = { requestedAt: Date.now() - 10 * 60_000, baselineNoteIds: [] };
    let refuse = () => {};
    mockGetInFlightFaucetRequest.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        refuse = () => reject(new FaucetRequestUnresolvedError(record));
      })
    );
    mockGetInFlightFaucetMarker.mockReturnValue({ requestedAt: Date.now() - 1_000, baselineNoteIds: [] });

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    // Stored since this card's read, as the sent record the lock refuses over.
    markerStore.set('accountA', { ...record, submitted: true });
    // The read the refusal's idle status re-runs fails and keeps what the card holds, so only the
    // refusal's own handler can name the record.
    mockFetchFaucetFundingMarker.mockRejectedValueOnce(new Error('storage unreadable'));
    mockGetInFlightFaucetRequest.mockReturnValue(null);
    await act(async () => {
      refuse();
    });

    const card = screen.getAllByTestId('prompt-card')[0]!;
    expect(card).toHaveTextContent('faucetPromptUnresolvedBody');
    expect(card).toHaveAttribute('data-status', 'idle');
    expect(card).not.toHaveAttribute('data-hero');
    expect(card).toHaveAttribute('data-actionable', 'true');
  });

  describe('another surface writing the marker while this card decides to clear it (#935)', () => {
    // This card's read of the marker answers late, with the record as it was when asked.
    const holdNextMarkerRead = () => {
      const hold = { requested: false, release: () => {} };
      mockFetchFaucetFundingMarker.mockImplementationOnce((address: string) => {
        hold.requested = true;
        const snapshot = markerStore.get(address) ?? null;
        return new Promise(resolve => {
          hold.release = () => resolve(snapshot);
        });
      });
      return hold;
    };
    // The card read the marker, cleared it, and only then did the other surface's write land.
    const expectClearedBefore = (sent: object) => {
      expect(mockClearFaucetFundingMarker).toHaveBeenCalledWith('accountA');
      expect(markerStore.get('accountA')).toEqual(sent);
    };
    const anotherSurfaceSends = () => {
      const sent = { requestedAt: Date.now(), baselineNoteIds: [], submitted: true, submittedAt: Date.now() };
      const write = withFaucetFundingMarkerLock('accountA', async () => {
        markerStore.set('accountA', sent);
      });
      return { sent, write };
    };
    const renderCard = () =>
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );

    it('keeps it when resuming finds an abandoned marker', async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', {
        requestedAt: Date.now() - FAUCET_UNSUBMITTED_MARKER_MS - 5_000,
        baselineNoteIds: []
      });
      const read = holdNextMarkerRead();
      renderCard();
      await act(async () => {});
      expect(read.requested).toBe(true);

      const { sent, write } = anotherSurfaceSends();
      await act(async () => {});
      await act(async () => {
        read.release();
        await write;
      });

      expectClearedBefore(sent);
    });

    it("keeps it when this card's own request fails", async () => {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      renderCard();
      await act(async () => {});
      mockFaucet.mockRejectedValueOnce(new Error('rate limited'));
      const read = holdNextMarkerRead();
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});
      expect(read.requested).toBe(true);

      const { sent, write } = anotherSurfaceSends();
      await act(async () => {});
      await act(async () => {
        read.release();
        await write;
      });

      expectClearedBefore(sent);
    });

    it("keeps it when an unsent request's wait ends", async () => {
      jest.useFakeTimers();
      try {
        mockUseWalletPromptStorage.mockReturnValue(makePromptState());
        const age = 30_000;
        markerStore.set('accountA', { requestedAt: Date.now() - age, baselineNoteIds: [] });
        renderCard();
        await act(async () => {});
        expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');

        const read = holdNextMarkerRead();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(FAUCET_UNSUBMITTED_MARKER_MS - age + 5_000);
        });
        expect(read.requested).toBe(true);
        const { sent, write } = anotherSurfaceSends();
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        await act(async () => {
          read.release();
          await write;
        });

        expectClearedBefore(sent);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('clears a funding marker whose request never went out and has nothing running (#922)', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // The realm that owned the request died during the proof of work (an
    // extension popup closed), and its request timeout has long passed: the marker
    // was never flagged submitted, so nothing was minted and there is nothing to wait for.
    mockFetchFaucetFundingMarker.mockResolvedValue({ requestedAt: Date.now() - 70_000, baselineNoteIds: [] });

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});

    await waitFor(() => expect(mockClearFaucetFundingMarker).toHaveBeenCalledWith('accountA'));
    const card = screen.getAllByTestId('prompt-card')[0]!;
    expect(card).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(card).toHaveAttribute('data-actionable', 'true');
  });

  it('keeps a recent unflagged marker with no request here: another surface may still be sending it', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // The popup and the side panel share storage but not their in-flight requests, so
    // a surface opened during another's proof of work finds no request of its own.
    markerStore.set('accountA', { requestedAt: Date.now() - 5_000, baselineNoteIds: [] });

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );
    expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-actionable', 'false');
    expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');
  });

  it('ends a wait for a request never flagged submitted once its request timeout has passed', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      markerStore.set('accountA', { requestedAt: Date.now() - 5_000, baselineNoteIds: [] });
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding');

      // Still unflagged when the owning request must have timed out: it never went out.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
      });

      const card = screen.getAllByTestId('prompt-card')[0]!;
      expect(card).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(card).toHaveAttribute('data-actionable', 'true');
      expect(markerStore.has('accountA')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps waiting past the request timeout when another surface flagged the request as sent', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const requestedAt = Date.now() - 5_000;
      markerStore.set('accountA', { requestedAt, baselineNoteIds: [] });
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      // The other surface's proof of work finishes and its token request goes out.
      markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
      });

      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(markerStore.get('accountA')).toEqual({ requestedAt, baselineNoteIds: [], submitted: true });

      // Promoted, the wait runs to the arrival backstop and then ends: it is not left hanging.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2 * 60_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]!).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(markerStore.get('accountA')).toEqual({
        requestedAt,
        baselineNoteIds: [],
        submitted: true,
        unresolved: true
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['was accepted', () => mockFaucet.mockResolvedValueOnce(undefined)],
    [
      'went unanswered',
      () => mockFaucet.mockRejectedValueOnce(new FaucetOutcomeUnknownError('Faucet token request got no response'))
    ]
  ])('keeps waiting for the mint after its own request %s, past the request timeout', async (_outcome, settle) => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      settle();
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});
      expect(mockFaucet).toHaveBeenCalledTimes(1);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(70_000);
      });

      // Either way it was sent: the wait runs to the arrival backstop, not the request timeout.
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not extend another account's wait when an earlier request is accepted", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      let acceptA!: () => void;
      mockFaucet.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            acceptA = resolve;
          })
      );
      // B has a recent marker a surface that is now gone never flagged.
      markerStore.set('accountB', { requestedAt: Date.now() - 5_000, baselineNoteIds: [] });
      const renderFor = (who: WalletAccount) => (
        <HomePrompts
          account={who}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      const { rerender } = render(renderFor(account));
      await act(async () => {});
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});
      rerender(renderFor(accountB));
      await act(async () => {});
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding');

      // A's request is accepted while B's wait is on screen.
      await act(async () => {
        acceptA();
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
      });

      // B's request never went out, so B's wait still ends with its request timeout.
      expect(screen.getAllByTestId('prompt-card')[0]!).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['succeeds', (settle: { resolve: () => void; reject: (error: Error) => void }) => settle.resolve()],
    [
      'ends with an unknown outcome',
      (settle: { resolve: () => void; reject: (error: Error) => void }) =>
        settle.reject(new FaucetOutcomeUnknownError('Faucet token request got no response'))
    ]
  ])('waits for the mint of a joined request that %s, from its own marker rather than storage', async (_how, end) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Remounted mid-request, with nothing readable in storage: the first marker write
    // never landed, and every later read fails.
    const settle: { resolve: () => void; reject: (error: Error) => void } = {
      resolve: () => undefined,
      reject: () => undefined
    };
    mockGetInFlightFaucetRequest.mockReturnValue(
      new Promise<void>((resolve, reject) => {
        settle.resolve = () => resolve();
        settle.reject = error => reject(error);
      })
    );
    mockGetInFlightFaucetMarker.mockReturnValue({ requestedAt: Date.now() - 5_000, baselineNoteIds: [] });
    mockFetchFaucetFundingMarker.mockResolvedValueOnce(null).mockRejectedValue(new Error('storage unavailable'));

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    await act(async () => {
      end(settle);
    });

    const card = screen.getAllByTestId('prompt-card')[0]!;
    expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(card).toHaveAttribute('data-actionable', 'false');
  });

  it.each([
    ['its own request is accepted', 'tap-accepted'],
    ['its own request ends with an unknown outcome', 'tap-unknown'],
    ['a request it joined is accepted', 'join-accepted'],
    ['a request it joined ends with an unknown outcome', 'join-unknown']
  ])('keeps the Funding wait when %s after the app was away for minutes', async (_when, mode) => {
    const joined = mode.startsWith('join');
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const settle: { resolve: () => void; reject: (error: Error) => void } = {
        resolve: () => undefined,
        reject: () => undefined
      };
      const pending = new Promise<void>((resolve, reject) => {
        settle.resolve = () => resolve();
        settle.reject = error => reject(error);
      });
      if (joined) {
        const requestedAt = Date.now() - 5_000;
        markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true });
        mockGetInFlightFaucetRequest.mockReturnValue(pending);
        mockGetInFlightFaucetMarker.mockReturnValue({ requestedAt, baselineNoteIds: [] });
      } else {
        mockFaucet.mockReturnValueOnce(pending);
      }
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      if (!joined) {
        fireEvent.click(
          within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
        );
        await act(async () => {});
      }

      // Backgrounded while the request was out: the wall clock moved on, the timers did not.
      jest.setSystemTime(Date.now() + 4 * 60_000);
      await act(async () => {
        // As in production, a settled request is no longer reported as running.
        if (joined) mockGetInFlightFaucetRequest.mockReturnValue(null);
        if (mode.endsWith('unknown'))
          settle.reject(new FaucetOutcomeUnknownError('Faucet token request got no response'));
        else settle.resolve();
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });

      // The mint may only now be landing: the wait runs from when this surface saw it go out.
      const card = screen.getAllByTestId('prompt-card')[0]!;
      expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(card).toHaveAttribute('data-actionable', 'false');
      expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the marker and the wait of a sent request still running here, however long ago it was asked for', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // This realm's timers were held for minutes mid-request (a backgrounded app).
    const marker = { requestedAt: Date.now() - 4 * 60_000, baselineNoteIds: [], submitted: true as const };
    markerStore.set('accountA', marker);
    mockGetInFlightFaucetRequest.mockReturnValue(new Promise<void>(() => {}));
    mockGetInFlightFaucetMarker.mockReturnValue(marker);

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});

    expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(markerStore.get('accountA')).toEqual(marker);
    expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');
  });

  it('keeps waiting past the window of a sent request that still runs here, since it has not settled', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const marker = { requestedAt: Date.now() - 170_000, baselineNoteIds: [], submitted: true as const };
      markerStore.set('accountA', marker);
      mockGetInFlightFaucetRequest.mockReturnValue(new Promise<void>(() => {}));
      mockGetInFlightFaucetMarker.mockReturnValue(marker);

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });

      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(markerStore.get('accountA')).toEqual(marker);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['once 3 minutes from its recorded settle pass', 0],
    ['on time after the clock steps back past its recorded settle', 60 * 60_000]
  ])('ends a Funding wait %s', async (_when, clockStepBackMs) => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});
      // The request settled now, and this realm recorded it.
      const settledAt = Date.now();
      mockGetFaucetRequestSettledAt.mockImplementation(() => settledAt);
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');

      if (clockStepBackMs) jest.setSystemTime(Date.now() - clockStepBackMs);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3 * 60_000 + 1_000);
      });

      expect(screen.getAllByTestId('prompt-card')[0]).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the wait when its request settles just before an overdue backstop runs', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const marker = {
        requestedAt: Date.now() - 10_000,
        baselineNoteIds: [],
        submitted: true as const,
        submittedAt: Date.now() - 5_000
      };
      markerStore.set('accountA', marker);
      mockGetInFlightFaucetRequest.mockReturnValue(new Promise<void>(() => {}));
      mockGetInFlightFaucetMarker.mockReturnValue(marker);

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});

      // Frozen for minutes: on resume the request settles (recorded, and gone from the
      // in-flight map) and the overdue backstop runs before React renders the re-anchor.
      act(() => {
        mockGetInFlightFaucetRequest.mockReturnValue(null);
        mockGetFaucetRequestSettledAt.mockImplementation(() => Date.now());
        jest.advanceTimersByTime(3 * 60_000);
      });
      await act(async () => {});

      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(markerStore.get('accountA')).toEqual(marker);
      expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits out the arrival window from when a request went out, for a request sent late', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      // Asked for 5 minutes ago, sent 30s ago by a realm that was held back, then closed.
      markerStore.set('accountA', {
        requestedAt: Date.now() - 5 * 60_000,
        baselineNoteIds: [],
        submitted: true,
        submittedAt: Date.now() - 30_000
      });

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-actionable', 'false');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(2 * 60_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(31_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it('runs a promoted wait from when its request went out', async () => {
    jest.useFakeTimers();
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      const requestedAt = Date.now() - 30_000;
      markerStore.set('accountA', { requestedAt, baselineNoteIds: [] });

      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      // The surface that owns the request sends it late, 20s from now.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(20_000);
      });
      markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true, submittedAt: Date.now() });

      // Past this wait's unsent deadline it is promoted...
      await act(async () => {
        await jest.advanceTimersByTimeAsync(20_000);
      });
      // ...then held for 3 minutes from the send, well past 3 minutes from the request.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(2 * 60_000 + 30_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not clear another surface's newer marker when its own wait times out", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(
        <HomePrompts
          account={account}
          balances={zeroBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await act(async () => {});
      fireEvent.click(
        within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
      );
      await act(async () => {});

      // Shortly before this surface's wait ends, another surface (whose own wait ended
      // earlier) retries and sends a new request.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3 * 60_000 - 10_000);
      });
      const newer = { requestedAt: Date.now(), baselineNoteIds: [], submitted: true };
      markerStore.set('accountA', newer);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(15_000);
      });

      // This surface's wait is over, but the newer request's marker is not its to clear:
      // the card waits for that request now...
      expect(markerStore.get('accountA')).toEqual(newer);
      expect(screen.getAllByTestId('prompt-card')[0]).toHaveAttribute('data-hero', 'faucetPromptFunding');

      // ...and gives Fund back once that request's own arrival window has passed.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(3 * 60_000);
      });
      expect(screen.getAllByTestId('prompt-card')[0]).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
    } finally {
      jest.useRealTimers();
    }
  });

  it('resumes a wait from when this realm saw its request settle, not from the request time', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Asked for four minutes ago, but this realm saw it go out only just now: the app was
    // away in between. A remount must not end a wait whose mint may only now be landing.
    const requestedAt = Date.now() - 4 * 60_000;
    markerStore.set('accountA', { requestedAt, baselineNoteIds: [], submitted: true });
    mockGetFaucetRequestSettledAt.mockImplementation((address: string, at: number) =>
      address === 'accountA' && at === requestedAt ? Date.now() - 5_000 : null
    );

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});

    expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(markerStore.has('accountA')).toBe(true);
  });

  it('keeps an unflagged marker while its request is still running in this realm (#922)', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Old enough to read as abandoned, but the request that wrote it is still running
    // here - its timers were held back (a backgrounded app), not its realm gone.
    mockFetchFaucetFundingMarker.mockResolvedValue({ requestedAt: Date.now() - 70_000, baselineNoteIds: [] });
    mockGetInFlightFaucetRequest.mockReturnValue(new Promise<void>(() => {}));

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});

    await waitFor(() =>
      expect(screen.getAllByTestId('prompt-card')[0]!).toHaveAttribute('data-hero', 'faucetPromptFunding')
    );
    expect(mockClearFaucetFundingMarker).not.toHaveBeenCalledWith('accountA');
  });

  it('keeps waiting when a request a remounted card joined ends with an unknown outcome (#919)', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // The card was remounted while the token request was out: it observes the
    // outcome through the in-flight join, not through its own tap.
    mockFetchFaucetFundingMarker.mockResolvedValue({
      requestedAt: Date.now() - 5_000,
      baselineNoteIds: [],
      submitted: true
    });
    let rejectInFlight!: (error: Error) => void;
    mockGetInFlightFaucetRequest.mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        rejectInFlight = reject;
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const card = screen.getAllByTestId('prompt-card')[0]!;
    await waitFor(() => expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding'));

    await act(async () => {
      rejectInFlight(new FaucetOutcomeUnknownError('Faucet request timed out after the token request was sent'));
    });

    // The faucet may have minted: no failure, and no retry.
    expect(card).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(card).not.toHaveAttribute('data-status', 'failure');
    expect(card).toHaveAttribute('data-actionable', 'false');
  });

  it('does not count a non-native note as the mint arriving', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(within(faucetCard).getByRole('button', { name: 'faucetPromptTitle' }));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));

    // A new note from a DIFFERENT faucet (e.g. an unrelated inbound transfer,
    // or a pre-existing note whose metadata only just resolved) must NOT play
    // the success beat - the request only ever mints native MIDEN.
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={nonNativeNotes}
        fundingNotes={nonNativeNotes}
        tokenPrices={tokenPrices}
      />
    );
    expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding');
    expect(mockSetFaucetStatus).not.toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed);

    // The native mint landing still completes the lifecycle.
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[...nonNativeNotes, ...pendingNotes]}
        fundingNotes={[...nonNativeNotes, ...pendingNotes]}
        tokenPrices={tokenPrices}
      />
    );
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunded'));
    await waitFor(() => expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Completed), {
      timeout: 3500
    });
  });

  it('stops suppressing pending notes once the faucet card itself is gone', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // A remount re-attaches to a request still running at module scope, which
    // paints the loading indicator WITHOUT arming a wait. On an account that
    // already has a balance the faucet card is not shown at all, so a hero flag
    // that keys off the indicator alone suppresses pending-notes behind a card
    // that is not on stage - an empty carousel for up to the 60s timeout.
    mockGetInFlightFaucetRequest.mockReturnValue(new Promise<void>(() => {}));

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );

    const cardByTitle = (title: string) =>
      screen.queryAllByTestId('prompt-card').find(card => card.getAttribute('data-title') === title);

    // The faucet card is genuinely gone…
    await waitFor(() => expect(cardByTitle('faucetPromptTitle')).toBeUndefined());
    // …so the pending-notes card must be reachable rather than held back by it.
    expect(cardByTitle('pendingNotesPromptTitle')).toBeDefined();
  });

  it('drops the wait when the request fails after a switch away mid-request', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // A's request is still out when the user switches to B, and it fails with B
    // on screen. Its marker is already persisted and flagged, so if the failure
    // left it behind, switching back to A would resume a Funding hero with no
    // request behind it until the 3-minute backstop.
    let rejectFaucet!: (error: Error) => void;
    mockFaucet.mockImplementation(
      (address: string, marker: object) =>
        new Promise<void>((_resolve, reject) => {
          // As the real request does before it sends anything that can mint.
          markerStore.set(address, { ...marker, submitted: true });
          rejectFaucet = reject;
        })
    );

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(
      within(screen.getAllByTestId('prompt-card')[0]!).getByRole('button', { name: 'faucetPromptTitle' })
    );
    await waitFor(() => expect(mockFaucet).toHaveBeenCalledWith('accountA', expect.anything()));

    rerender(
      <HomePrompts
        account={accountB}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {
      rejectFaucet(new Error('rate limited'));
    });

    // The failed request clears A's persisted marker even though B was on screen.
    await waitFor(() => expect(mockClearFaucetFundingMarker).toHaveBeenCalledWith('accountA'));

    // Switching back must show an actionable card: the request is over and the
    // marker was cleared. Re-arming the hero here strands the user in a Funding
    // state with nothing behind it until the 3-minute backstop.
    rerender(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    await act(async () => {});
    expect(screen.getAllByTestId('prompt-card')[0]!).not.toHaveAttribute('data-hero', 'faucetPromptFunding');
  });

  it('joins an in-flight request from a remount instead of starting a second mint', async () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Simulate the module-scoped request a previous mount left running.
    let rejectInFlight!: (error: Error) => void;
    const inFlight = new Promise<void>((_resolve, reject) => {
      rejectInFlight = reject;
    });
    mockGetInFlightFaucetRequest.mockReturnValue(inFlight);

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const faucetCard = screen.getAllByTestId('prompt-card')[0]!;
    // The remounted card re-attaches: loading state, and no second faucet call
    // even though nothing was tapped on THIS mount.
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    expect(mockFaucet).not.toHaveBeenCalled();

    // The in-flight request failing paints THIS card with the reason.
    rejectInFlight(new Error('faucet exploded'));
    await waitFor(() => expect(faucetCard).toHaveAttribute('data-status', 'failure'));
    expect(faucetCard).toHaveTextContent('faucet exploded');
  });

  it('funding one account does not block funding another', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // Account A has a request in flight at module scope; account B does not.
    mockGetInFlightFaucetRequest.mockImplementation((address: string) =>
      address === 'accountA' ? new Promise<void>(() => undefined) : null
    );

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    // Tapping A's card joins the running request rather than re-minting.
    const cardA = screen.getAllByTestId('prompt-card')[0]!;
    await waitFor(() => expect(cardA).toHaveAttribute('data-hero', 'faucetPromptFunding'));
    expect(mockFaucet).not.toHaveBeenCalled();

    rerender(
      <HomePrompts
        account={accountB}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    const cardB = screen.getAllByTestId('prompt-card')[0]!;
    // Let this account's funding marker read settle: the card is not offered
    // as actionable until it has.
    await act(async () => {});
    fireEvent.click(within(cardB).getByRole('button', { name: 'faucetPromptTitle' }));

    await waitFor(() => expect(mockFaucet).toHaveBeenCalledWith('accountB', expect.anything()));
  });

  it('dismisses the faucet prompt without calling the faucet', () => {
    const dismissPrompt = jest.fn();
    mockUseWalletPromptStorage.mockReturnValue(makePromptState({ dismissPrompt }));

    render(
      <HomePrompts
        account={account}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'dismiss-faucetPromptTitle' }));

    expect(mockSetFaucetStatus).toHaveBeenCalledWith('accountA', WalletPromptStatus.Dismissed);
    expect(mockFaucet).not.toHaveBeenCalled();
  });

  it('shows pending notes first with their USD value and navigates on card tap', () => {
    const promptState = makePromptState();
    mockUseWalletPromptStorage.mockReturnValue(promptState);

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={quotedNotes}
        fundingNotes={quotedNotes}
        tokenPrices={tokenPrices}
      />
    );

    expect(screen.getAllByTestId('prompt-card').map(card => card.dataset.title)).toEqual([
      'pendingNotesPromptTitle',
      'verifySeedPhrasePromptTitle'
    ]);
    // The money is its own value on the body line, not a number buried in a translated sentence.
    expect(screen.getByTestId('prompt-card-value')).toHaveTextContent('$4.50');
    expect(screen.queryByRole('button', { name: 'pendingNotesPromptAction' })).not.toBeInTheDocument();
    // Nothing waiting to be accepted can be swept away.
    expect(screen.queryByRole('button', { name: 'dismiss-pendingNotesPromptTitle' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'pendingNotesPromptTitle' }));
    expect(jest.requireMock('lib/woozie').navigate).toHaveBeenCalledWith('/history?filter=pending&view=list');
  });

  it('revalues stable pending notes on verified price asset changes and removes an unavailable total', async () => {
    _setSwapTokensForTest(undefined);
    mockVerifiedPriceAssets.set(TEST_TOKEN_IETH.faucetId, 'ETH');
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const notes: PendingNoteValue[] = [
      {
        id: 'configured-pending',
        amount: '125000000',
        faucetId: TEST_TOKEN_IETH.faucetId,
        metadata: { symbol: TEST_TOKEN_IETH.symbol, name: 'Ether', decimals: TEST_TOKEN_IETH.decimals }
      }
    ];
    const prices = {
      ETH: { price: 2, change24h: 0, percentageChange24h: 0, kind: 'market' as const },
      BTC: { price: 4, change24h: 0, percentageChange24h: 0, kind: 'market' as const }
    };
    const content = (
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={notes}
        fundingNotes={notes}
        tokenPrices={prices}
      />
    );
    try {
      const view = render(content);
      await act(async () => {});
      expect(screen.getByTestId('prompt-card-value')).toHaveTextContent('$2.50');

      mockVerifiedPriceAssets.set(TEST_TOKEN_IETH.faucetId, 'BTC');
      view.rerender(React.cloneElement(content));
      expect(screen.getByTestId('prompt-card-value')).toHaveTextContent('$5.00');

      mockVerifiedPriceAssets.delete(TEST_TOKEN_IETH.faucetId);
      view.rerender(React.cloneElement(content));
      expect(screen.queryByTestId('prompt-card-value')).not.toBeInTheDocument();
      expect(screen.getByText('pendingNotesPromptBodyReview:1')).toBeInTheDocument();
    } finally {
      _setSwapTokensForTest(undefined);
    }
  });

  // Money waiting to be accepted takes the Receive tint and glyph, apart from the notices; the seed
  // reminder keeps its warning tint under a shield.
  it('draws pending notes as a receive card and seed verification under a shield', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={quotedNotes}
        fundingNotes={quotedNotes}
        tokenPrices={tokenPrices}
      />
    );

    const [pendingNotes, verifySeedPhrase] = screen.getAllByTestId('prompt-card');
    expect(pendingNotes).toHaveAttribute('data-title', 'pendingNotesPromptTitle');
    expect(pendingNotes).toHaveAttribute('data-variant', 'receive');
    expect(pendingNotes).toHaveAttribute('data-icon', IconName.Receive);
    expect(verifySeedPhrase).toHaveAttribute('data-title', 'verifySeedPhrasePromptTitle');
    expect(verifySeedPhrase).toHaveAttribute('data-variant', 'warning');
    expect(verifySeedPhrase).toHaveAttribute('data-icon', IconName.ShieldCheck);
  });

  it('shows the pending-notes card without a total when any waiting note has no price', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[...quotedNotes, unquotedNote]}
        fundingNotes={[]}
        tokenPrices={tokenPrices}
      />
    );

    expect(screen.getByText('pendingNotesPromptTitle')).toBeInTheDocument();
    expect(screen.queryByTestId('prompt-card-value')).not.toBeInTheDocument();
  });

  it('hides Command pending-note count, value and action while the declined-note preference is unreadable', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    mockHiddenNotes.loaded = false;
    mockHiddenNotes.failed = true;
    const content = (
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={quotedNotes}
        fundingNotes={quotedNotes}
        tokenPrices={tokenPrices}
        requireReadableHiddenNotes
      />
    );
    const view = render(content);
    expect(screen.queryByText('pendingNotesPromptTitle')).not.toBeInTheDocument();
    expect(screen.queryByText('pendingNotesPromptBodyReview:2')).not.toBeInTheDocument();
    expect(screen.queryByText('$4.50')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'pendingNotesPromptTitle' })).not.toBeInTheDocument();

    mockHiddenNotes.loaded = true;
    mockHiddenNotes.failed = false;
    mockHiddenNotes.ids = new Set(['note-1']);
    view.rerender(React.cloneElement(content));
    expect(screen.getByText('pendingNotesPromptTitle')).toBeInTheDocument();
    expect(screen.getByText('pendingNotesPromptBodyReview:1')).toBeInTheDocument();
    expect(screen.queryByText('$4.50')).not.toBeInTheDocument();
  });

  it('keeps the existing Compact pending-note fallback when the hidden-note preference is unreadable', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    mockHiddenNotes.loaded = false;
    mockHiddenNotes.failed = true;
    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={quotedNotes}
        fundingNotes={quotedNotes}
        tokenPrices={tokenPrices}
      />
    );
    expect(screen.getByText('pendingNotesPromptBodyReview:2')).toBeInTheDocument();
    expect(screen.getByTestId('prompt-card-value')).toHaveTextContent('$4.50');
  });

  it('leaves a declined transfer out of the count and out of the total, until it is restored', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    // `note-1` was declined on the Activity tab. It is still claimable — declining only hides it
    // — so the raw list still carries it, and the banner used to count it and add its value.
    mockHiddenNotes.ids = new Set(['note-1']);

    const { rerender } = render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={quotedNotes}
        fundingNotes={quotedNotes}
        tokenPrices={tokenPrices}
      />
    );

    expect(screen.getByTestId('prompt-card-value')).not.toHaveTextContent('$4.50');
    expect(screen.getByText('pendingNotesPromptBodyReview:1')).toBeInTheDocument();

    // Restore puts it back, and the banner agrees again.
    mockHiddenNotes.ids = new Set();
    rerender(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={quotedNotes}
        fundingNotes={quotedNotes}
        tokenPrices={tokenPrices}
      />
    );
    expect(screen.getByTestId('prompt-card-value')).toHaveTextContent('$4.50');
    expect(screen.getByText('pendingNotesPromptBodyReview:2')).toBeInTheDocument();
  });

  it('shows nothing at all when every pending transfer has been declined', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    mockHiddenNotes.ids = new Set(['note-1', 'note-2']);

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );

    expect(screen.queryByText('pendingNotesPromptTitle')).not.toBeInTheDocument();
  });

  it('ignores a dismissal an older build stored: the card cannot be dismissed any more', () => {
    const setPromptStatus = jest.fn();
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        setPromptStatus,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.PendingNotes]: WalletPromptStatus.Dismissed },
          pendingNotesDismissedIds: ['note-1', 'note-2']
        },
        isPromptPending: () => false
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[pendingNotes[0]!, { ...pendingNotes[1]!, id: 'note-3' }]}
        fundingNotes={[pendingNotes[0]!, { ...pendingNotes[1]!, id: 'note-3' }]}
        tokenPrices={tokenPrices}
      />
    );

    // A wallet that dismissed the card once must not go silent about every later transfer.
    expect(screen.getByText('pendingNotesPromptTitle')).toBeInTheDocument();
    expect(setPromptStatus).not.toHaveBeenCalled();
  });

  it('resurfaces for a later batch disjoint from the dismissed note ids', () => {
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: { [WalletPromptType.PendingNotes]: WalletPromptStatus.Dismissed },
          pendingNotesDismissedIds: ['old-note']
        },
        isPromptPending: () => false
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={pendingNotes}
        fundingNotes={pendingNotes}
        tokenPrices={tokenPrices}
      />
    );

    expect(screen.getByText('pendingNotesPromptTitle')).toBeInTheDocument();
  });

  it('shows no pending-note prompt and writes no status when no notes remain', () => {
    const setPromptStatus = jest.fn();
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        setPromptStatus,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.PendingNotes]: WalletPromptStatus.Dismissed },
          pendingNotesDismissedIds: ['note-1']
        },
        isPromptPending: () => false
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    expect(screen.queryByText('pendingNotesPromptTitle')).not.toBeInTheDocument();
    expect(setPromptStatus).not.toHaveBeenCalled();
  });

  it('completes the bridge prompt when no active bridge remains at fetch time', async () => {
    const completePrompt = jest.fn();
    mockFetchActiveBridgePrompts.mockResolvedValue([]);
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        completePrompt,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.Bridge]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.Bridge
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    await waitFor(() => expect(completePrompt).toHaveBeenCalledWith(WalletPromptType.Bridge));
    expect(screen.queryByText('bridgePromptTitle')).not.toBeInTheDocument();
  });

  it('completes the bridge prompt once a later read finds the last bridge settled', async () => {
    jest.useFakeTimers();
    const completePrompt = jest.fn();
    const bridgeTransaction = { id: 'bridge-1', type: 'bridged-send' };
    mockFetchActiveBridgePrompts.mockResolvedValueOnce([bridgeTransaction]).mockResolvedValueOnce([]);
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        completePrompt,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.Bridge]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.Bridge
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    await act(async () => {});
    expect(await screen.findByText('bridgePromptTitle')).toBeInTheDocument();
    expect(completePrompt).not.toHaveBeenCalled();

    // The app-root watcher settles the row; the next read sees it gone.
    await act(async () => {
      jest.advanceTimersByTime(8_000);
    });
    await act(async () => {});
    expect(mockFetchActiveBridgePrompts).toHaveBeenCalledTimes(2);
    expect(completePrompt).toHaveBeenCalledWith(WalletPromptType.Bridge);
    jest.useRealTimers();
  });

  it('survives a bridge poll failure without completing the prompt', async () => {
    const completePrompt = jest.fn();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockFetchActiveBridgePrompts.mockRejectedValue(new Error('indexer down'));
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        completePrompt,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.Bridge]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.Bridge
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    await waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith('[wallet-prompts] bridge poll failed:', expect.any(Error))
    );
    expect(completePrompt).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('shows the stored hot-key hardware error and copies it on the report action', async () => {
    mockFetchHotKeyHardwareError.mockResolvedValue({ message: 'TEE unavailable (code 7)' });
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        storage: {
          version: 1,
          prompts: { [WalletPromptType.HotKeyHardwareUnavailable]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.HotKeyHardwareUnavailable
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    await waitFor(() => expect(mockFetchHotKeyHardwareError).toHaveBeenCalled());
    // Flush the microtask that lands the fetched error in component state.
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'hotKeyHardwareErrorPromptAction' }));
    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'TEE unavailable (code 7)' }));
    await waitFor(() => {
      expect(screen.getByTestId('prompt-card')).toHaveAttribute('data-status', 'success');
    });
  });

  it('marks the copy action failed when the clipboard rejects', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockClipboardWrite.mockRejectedValue(new Error('denied'));
      mockUseWalletPromptStorage.mockReturnValue(
        makePromptState({
          storage: {
            version: 1,
            prompts: { [WalletPromptType.HotKeyHardwareUnavailable]: WalletPromptStatus.Pending },
            pendingNotesDismissedIds: []
          },
          isPromptPending: (type: WalletPromptType) => type === WalletPromptType.HotKeyHardwareUnavailable
        })
      );

      render(
        <HomePrompts
          account={account}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: 'hotKeyHardwareErrorPromptAction' }));
      await waitFor(() => {
        expect(screen.getByTestId('prompt-card')).toHaveAttribute('data-status', 'failure');
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^\[clipboard\]/), expect.any(Error));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('initiates a hot-key rotation and routes to the generating-transaction page from the rotation prompt', async () => {
    const completePrompt = jest.fn();
    mockInitiateReplaceHotKeyTransaction.mockResolvedValue('tx-rotate-1');
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        completePrompt,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.HotKeyRotationNeeded]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.HotKeyRotationNeeded
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'hotKeyRotationPromptAction' }));

    await waitFor(() =>
      expect(mockInitiateReplaceHotKeyTransaction).toHaveBeenCalledWith('accountA', true, { tag: 'zustand-provider' })
    );
    expect(completePrompt).toHaveBeenCalledWith(WalletPromptType.HotKeyRotationNeeded);
    expect(jest.requireMock('lib/woozie').navigate).toHaveBeenCalledWith('/generating-transaction/tx-rotate-1');
  });

  it('marks the rotation action failed when the initiate rejects, without completing the prompt', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const completePrompt = jest.fn();
    mockInitiateReplaceHotKeyTransaction.mockRejectedValue(new Error('not a guardian account'));
    mockUseWalletPromptStorage.mockReturnValue(
      makePromptState({
        completePrompt,
        storage: {
          version: 1,
          prompts: { [WalletPromptType.HotKeyRotationNeeded]: WalletPromptStatus.Pending },
          pendingNotesDismissedIds: []
        },
        isPromptPending: (type: WalletPromptType) => type === WalletPromptType.HotKeyRotationNeeded
      })
    );

    render(
      <HomePrompts
        account={account}
        balances={fundedBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'hotKeyRotationPromptAction' }));

    await waitFor(() => {
      expect(screen.getByTestId('prompt-card')).toHaveAttribute('data-status', 'failure');
    });
    expect(completePrompt).not.toHaveBeenCalled();
    expect(jest.requireMock('lib/woozie').navigate).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('mounts the guardian URL prompt only while the account is drifted', () => {
    mockUseWalletPromptStorage.mockReturnValue(makePromptState());
    const props = {
      balances: fundedBalance,
      balancesLoading: false,
      claimableNotes: [],
      fundingNotes: [],
      tokenPrices: {}
    };
    const { rerender } = render(
      <HomePrompts {...props} account={{ ...account, guardianSyncStatus: 'needs-user-input' }} />
    );
    expect(screen.getByTestId('guardian-needs-url-banner')).toBeInTheDocument();

    rerender(<HomePrompts {...props} account={{ ...account, guardianSyncStatus: 'in-sync' }} />);
    expect(screen.queryByTestId('guardian-needs-url-banner')).toBeNull();
  });

  it('runs no guardian status clock on Home', () => {
    // The drift gate needs no freshness, so nothing on Home may re-render on the 15 s status tick.
    const drifted = { ...account, guardianSyncStatus: 'needs-user-input' as const };
    const previous = useWalletStore.getState().currentAccount;
    useWalletStore.setState({ currentAccount: drifted });
    const intervalSpy = jest.spyOn(global, 'setInterval');
    try {
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      render(
        <HomePrompts
          account={drifted}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      expect(intervalSpy.mock.calls.filter(([, delay]) => delay === 15_000)).toEqual([]);
    } finally {
      intervalSpy.mockRestore();
      useWalletStore.setState({ currentAccount: previous });
    }
  });

  describe('Guardian history recovery card', () => {
    const recoveringAccount = { ...account, guardianNoteRecoveryPending: true } as WalletAccount;
    const renderCard = () =>
      render(
        <HomePrompts
          account={recoveringAccount}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
    const settle = async () => {
      for (let i = 0; i < 10; i++) await act(async () => {});
    };

    beforeEach(() => {
      mockStorageValues.clear();
      mockUseWalletPromptStorage.mockReturnValue(makePromptState({ isPromptPending: () => false }));
    });

    it('hides a dismissed partial history card and keeps the record a retry resumes from', async () => {
      await reportGuardianNoteRecoveryProgress({
        accountId: account.publicKey,
        step: 'history-partial',
        restored: 2,
        sourcesClean: true
      });
      const { unmount } = renderCard();

      fireEvent.click(await screen.findByRole('button', { name: 'dismiss-guardianNoteRecoveryPromptTitle' }));
      await settle();

      expect(await fetchGuardianNoteRecoveryProgress(account.publicKey)).toMatchObject({
        step: 'history-partial',
        sourcesClean: true
      });
      expect(screen.queryByText('guardianNoteRecoveryPromptTitle')).not.toBeInTheDocument();
      unmount();
      renderCard();
      await settle();
      expect(screen.queryByText('guardianNoteRecoveryPromptTitle')).not.toBeInTheDocument();
    });

    it('clears a dismissed failed history record', async () => {
      await reportGuardianNoteRecoveryProgress({ accountId: account.publicKey, step: 'history-failed', restored: 0 });
      renderCard();

      fireEvent.click(await screen.findByRole('button', { name: 'dismiss-guardianNoteRecoveryPromptTitle' }));

      await waitFor(async () => expect(await fetchGuardianNoteRecoveryProgress(account.publicKey)).toBeNull());
    });

    // A terminal history failure clears the flag and keeps its record, so the card outlives the flag.
    it('shows a failed history card after the flag is cleared, and clears the record on dismiss', async () => {
      await reportGuardianNoteRecoveryProgress({ accountId: account.publicKey, step: 'history-failed', restored: 0 });
      render(
        <HomePrompts
          account={{ ...account, guardianNoteRecoveryPending: false } as WalletAccount}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );

      fireEvent.click(await screen.findByRole('button', { name: 'dismiss-guardianNoteRecoveryPromptTitle' }));

      await waitFor(async () => expect(await fetchGuardianNoteRecoveryProgress(account.publicKey)).toBeNull());
    });

    it('shows no card for a live history record once the flag is cleared', async () => {
      await reportGuardianNoteRecoveryProgress({
        accountId: account.publicKey,
        step: 'history',
        operator: 'https://guardian.test',
        restored: 1,
        sourcesClean: true
      });
      render(
        <HomePrompts
          account={{ ...account, guardianNoteRecoveryPending: false } as WalletAccount}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await settle();

      expect(screen.queryByText('guardianNoteRecoveryPromptTitle')).not.toBeInTheDocument();
    });

    // A terminal record is written once and stays until its card is dismissed, so the live-record age rule skips it.
    it.each(['history-failed', 'history-partial'] as const)(
      'keeps a %s card up after the live-record window has passed',
      async step => {
        const writtenAt = Date.now() - GUARDIAN_NOTE_RECOVERY_PROGRESS_STALE_MS - 1_000;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(writtenAt);
        try {
          await reportGuardianNoteRecoveryProgress({
            accountId: account.publicKey,
            step,
            restored: 2,
            sourcesClean: true
          });
        } finally {
          clock.mockRestore();
        }
        renderCard();

        expect(
          await screen.findByRole('button', { name: 'dismiss-guardianNoteRecoveryPromptTitle' })
        ).toBeInTheDocument();
      }
    );
  });
  describe('user-visible real home prompt errors', () => {
    const settleTelemetry = () =>
      act(async () => {
        for (let tick = 0; tick < 40; tick++) {
          await Promise.resolve();
        }
      });
    const renderTelemetryHome = (who: WalletAccount = account) => (
      <HomePrompts
        account={who}
        balances={zeroBalance}
        balancesLoading={false}
        claimableNotes={[]}
        fundingNotes={[]}
        tokenPrices={{}}
      />
    );
    beforeEach(async () => {
      await clearGuardianNoteRecoveryProgress(account.publicKey);
      mockRealTelemetryDisplays = true;
      mockUseWalletPromptStorage.mockReturnValue(makePromptState());
      mockInitiateReplaceHotKeyTransaction.mockReset().mockResolvedValue('synthetic-rotation');
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    });
    afterEach(() => {
      mockRealTelemetryDisplays = false;
      jest.useRealTimers();
    });

    it.each([
      [
        new Error('private faucet amount 42 at https://synthetic.invalid'),
        'private faucet amount 42 at https://synthetic.invalid',
        'raw_home_faucet_failed'
      ],
      [new FaucetRateLimitedError('private refusal', null), 'Visible faucetRateLimited', 'faucetRateLimited'],
      [new FaucetRateLimitedError('private refusal', 15), 'Visible faucetRateLimitedWait:15', 'faucetRateLimitedWait'],
      [new FaucetAmountOverCapError('private cap', 42n), 'Visible faucetOverCap', 'faucetOverCap']
    ])('reports a real faucet PromptCard failure using its producer identity, branch %#', async (failure, text, id) => {
      mockFaucet.mockRejectedValueOnce(failure);
      render(renderTelemetryHome());
      await settleTelemetry();
      fireEvent.click(screen.getByRole('button', { name: /faucetPromptTitle/ }));
      await settleTelemetry();
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.getByRole('status', { name: 'failed' })).toBeInTheDocument();
      const diagnostics =
        id === 'raw_home_faucet_failed' ? { kind: 'faucet_failure', faucetFailurePhase: 'unrecorded' } : undefined;
      await expectErrorAfterDwell(id, 'prompt', diagnostics);
    });

    it('keeps waiting without reporting a faucet failure when the mint outcome is unknown', async () => {
      mockFaucet.mockRejectedValueOnce(new FaucetOutcomeUnknownError('synthetic unknown mint outcome'));
      render(renderTelemetryHome());
      await settleTelemetry();
      fireEvent.click(screen.getByRole('button', { name: /faucetPromptTitle/ }));
      await settleTelemetry();

      expect(mockFaucet).toHaveBeenCalledTimes(1);
      expect(screen.getByText('faucetPromptFunding')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /faucetPromptTitle/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'failed' })).not.toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });

    it.each([
      [
        WalletPromptType.HotKeyRotationNeeded,
        'hotKeyRotationPromptAction',
        'Visible hotKeyRotationPromptBody',
        'hotKeyRotationPromptBody'
      ],
      [
        WalletPromptType.HotKeyHardwareUnavailable,
        'hotKeyHardwareErrorPromptAction',
        'Visible hotKeyHardwareErrorPromptBody',
        'hotKeyHardwareErrorPromptBody'
      ]
    ])('reports the real action failure PromptCard for %s', async (type, action, text, id) => {
      mockUseWalletPromptStorage.mockReturnValue(
        makePromptState({ isPromptPending: (candidate: WalletPromptType) => candidate === type })
      );
      if (type === WalletPromptType.HotKeyRotationNeeded)
        mockInitiateReplaceHotKeyTransaction.mockRejectedValueOnce(new Error('private rotation cause'));
      if (type === WalletPromptType.HotKeyHardwareUnavailable)
        mockClipboardWrite.mockRejectedValueOnce(new Error('private clipboard cause'));
      render(
        <HomePrompts
          account={account}
          balances={fundedBalance}
          balancesLoading={false}
          claimableNotes={[]}
          fundingNotes={[]}
          tokenPrices={{}}
        />
      );
      await settleTelemetry();
      fireEvent.click(screen.getByRole('button', { name: action }));
      await settleTelemetry();
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.getByRole('status', { name: 'failed' })).toBeInTheDocument();
      await expectErrorAfterDwell(id, 'prompt');
    });

    it.each([
      ['history-failed', 'guardianHistoryFailed', 'Visible guardianHistoryFailed'],
      ['history-partial', 'guardianHistoryPartial', 'Visible guardianHistoryPartial:2']
    ] as const)('reports the actual recovery prompt failure body for %s', async (step, id, text) => {
      const recovering: WalletAccount = { ...account, guardianNoteRecoveryPending: true };
      render(renderTelemetryHome(recovering));
      await settleTelemetry();
      await act(async () => {
        await reportGuardianNoteRecoveryProgress({
          accountId: account.publicKey,
          step,
          restored: 2,
          sourcesClean: true
        });
      });
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      await settleTelemetry();
      expect(screen.getByText(text)).toBeInTheDocument();
      await expectErrorAfterDwell(id, 'prompt');
    });

    it.each<{ outcome: 'delayed' | 'rejected' }>([{ outcome: 'delayed' }, { outcome: 'rejected' }])(
      'keeps a persisted recovery failure silent on A-to-B-to-A with a $outcome baseline read',
      async ({ outcome }) => {
        await clearGuardianNoteRecoveryProgress(accountB.publicKey);
        const recoveringA: WalletAccount = { ...account, guardianNoteRecoveryPending: true };
        const recoveringB: WalletAccount = { ...accountB, guardianNoteRecoveryPending: true };
        const held: { releaseB?: () => void; releaseA?: () => void; rejectA?: (reason: Error) => void } = {};
        const reads: Array<{ visit: string; ordinal: number; snapshot: unknown; status: string }> = [];
        let visit = 'B';
        let ordinal = 0;
        const view = render(renderTelemetryHome(recoveringA));
        try {
          await settleTelemetry();
          expect(await fetchGuardianNoteRecoveryProgress(account.publicKey)).toBeNull();
          expect(screen.queryByText('Visible guardianHistoryFailed')).not.toBeInTheDocument();
          await act(async () => {
            await reportGuardianNoteRecoveryProgress({
              accountId: account.publicKey,
              step: 'history-failed',
              restored: 0
            });
            jest.advanceTimersByTime(2000);
          });
          await settleTelemetry();
          const storedFailure = await fetchGuardianNoteRecoveryProgress(account.publicKey);
          expect(storedFailure).toMatchObject({ accountId: account.publicKey, step: 'history-failed', restored: 0 });
          expect(screen.getByText('Visible guardianHistoryFailed')).toBeInTheDocument();
          await act(async () => {
            jest.advanceTimersByTime(999);
          });
          expect(mockReportUserVisibleError.mock.calls).toEqual([]);

          mockRecoveryProgressRead = async snapshot => {
            const read = { visit, ordinal: ++ordinal, snapshot, status: 'resolved' };
            reads.push(read);
            if (read.ordinal !== 2) return snapshot;
            read.status = 'pending';
            return new Promise<unknown>((resolve, reject) => {
              const release = () => {
                read.status = 'resolved';
                resolve(snapshot);
              };
              if (read.visit === 'B') held.releaseB = release;
              else {
                held.releaseA = release;
                held.rejectA = reason => {
                  read.status = 'rejected';
                  reject(reason);
                };
              }
            });
          };
          view.rerender(renderTelemetryHome(recoveringB));
          await settleTelemetry();
          expect(reads.map(read => `${read.visit}:${read.ordinal}:${read.status}`)).toEqual([
            'B:1:resolved',
            'B:2:pending'
          ]);
          expect(screen.queryByText('Visible guardianHistoryFailed')).not.toBeInTheDocument();
          visit = 'return-A';
          ordinal = 0;
          view.rerender(renderTelemetryHome(recoveringA));
          await settleTelemetry();
          expect(reads.map(read => `${read.visit}:${read.ordinal}:${read.status}`)).toEqual([
            'B:1:resolved',
            'B:2:pending',
            'return-A:1:resolved',
            'return-A:2:pending'
          ]);
          expect(reads[2]?.snapshot).toEqual({ [account.publicKey]: storedFailure });
          expect(reads[3]?.snapshot).toEqual(reads[2]?.snapshot);
          expect(screen.getByText('Visible guardianHistoryFailed')).toBeInTheDocument();
          expect(typeof held.rejectA).toBe('function');
          if (outcome === 'rejected') {
            await act(async () => {
              held.rejectA?.(new Error('synthetic baseline read unavailable'));
            });
            await settleTelemetry();
          }
          expect(reads[1]?.status).toBe('pending');
          expect(reads[3]?.status).toBe(outcome === 'rejected' ? 'rejected' : 'pending');
          await act(async () => {
            jest.advanceTimersByTime(999);
          });
          expect(mockReportUserVisibleError.mock.calls).toEqual([]);
          await act(async () => {
            jest.advanceTimersByTime(2);
          });
          expect(screen.getByText('Visible guardianHistoryFailed')).toBeInTheDocument();
          expect(mockReportUserVisibleError.mock.calls).toEqual([]);
        } finally {
          mockRecoveryProgressRead = null;
          view.unmount();
          held.releaseB?.();
          held.releaseA?.();
        }
      }
    );

    it.each(['retry', 'unmount', 'account switch'])(
      'clears a short faucet failure on %s without a report',
      async control => {
        mockFaucet.mockRejectedValueOnce(new Error('short faucet failure'));
        const view = render(renderTelemetryHome());
        await settleTelemetry();
        fireEvent.click(screen.getByRole('button', { name: /faucetPromptTitle/ }));
        await settleTelemetry();
        expect(screen.getByText('short faucet failure')).toBeInTheDocument();
        await act(async () => {
          jest.advanceTimersByTime(999);
        });
        if (control === 'retry') {
          fireEvent.click(screen.getByRole('button', { name: /faucetPromptTitle/ }));
          await settleTelemetry();
        } else if (control === 'account switch') {
          view.rerender(renderTelemetryHome(accountB));
          await settleTelemetry();
        } else view.unmount();
        expect(screen.queryByText('short faucet failure')).not.toBeInTheDocument();
        await act(async () => {
          jest.advanceTimersByTime(2000);
        });
        expect(mockReportUserVisibleError.mock.calls).toEqual([]);
      }
    );

    it('keeps idle safety prompts, loading funding and a successful faucet request silent', async () => {
      render(renderTelemetryHome());
      await settleTelemetry();
      await act(async () => {
        jest.advanceTimersByTime(1500);
      });
      fireEvent.click(screen.getByRole('button', { name: /faucetPromptTitle/ }));
      await settleTelemetry();
      expect(screen.getByText('faucetPromptFunding')).toBeInTheDocument();
      await act(async () => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockReportUserVisibleError.mock.calls).toEqual([]);
    });
  });
});

beforeEach(() => {
  mockLegacyFeeIdentity = undefined;
  mockBridgeSnapshot = undefined;
});

const mockReportUserVisibleError = jest.fn();
jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: (...args: unknown[]) => mockReportUserVisibleError(...args)
}));

const expectErrorAfterDwell = async (id: string, surface: string, diagnostics?: Record<string, unknown>) => {
  const expected = diagnostics === undefined ? [id, surface] : [id, surface, diagnostics];
  await act(async () => {
    jest.advanceTimersByTime(999);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([]);
  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([expected]);
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockReportUserVisibleError.mock.calls).toEqual([expected]);
};
