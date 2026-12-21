import React from 'react';

import { Address, MidenClient } from '@miden-sdk/miden-sdk/lazy';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ActivityGroupList } from 'app/templates/history/ActivityGroupList';
import {
  ACTIVITY_COUNTERPARTY_BECH32,
  ACTIVITY_COUNTERPARTY_HEX,
  ACTIVITY_COUNTERPARTY_PUBLIC_KEY,
  mockActivityCounterpartyDecode
} from 'app/templates/history/activityGroupTestFixtures';
import { HistoryEntryType, IHistoryEntry } from 'app/templates/history/IHistoryEntry';
import type { PendingActivityItem } from 'app/templates/history/PendingActivityCard';
import { _resetCanonicalWalletAccountIdsForTest } from 'lib/miden/sdk/helpers';

import { ActivityGroupPage } from './ActivityGroup';

const FAUCET = 'miden-native-faucet';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => (options?.count === undefined ? key : `${key}:${options.count}`)
  })
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => FAUCET,
  getNativeAssetId: () => Promise.resolve(FAUCET),
  onNativeAssetChanged: () => () => {}
}));

const mockBack = jest.fn();
const backFallback = { path: '' };
jest.mock('app/hooks/useBackWithFallback', () => ({
  useBackWithFallback: (fallback: string) => {
    backFallback.path = fallback;
    return mockBack;
  }
}));

jest.mock('lib/miden/front', () => ({ useAccount: () => ({ publicKey: '0xme' }) }));

const claimNote = (id: string, senderAddress: string, faucetId = 'token-faucet') => ({
  id,
  faucetId,
  amount: '1000000',
  senderAddress,
  isBeingClaimed: false,
  type: 'unknown' as const,
  metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
});
const mockClaims: { items: PendingActivityItem[] } = { items: [] };
const mockHidden = { ids: new Set<string>(), loaded: true, failed: false, hide: jest.fn(), restore: jest.fn() };
jest.mock('app/hooks/useActivityClaims', () => ({
  useActivityClaims: () => ({
    items: mockClaims.items,
    accept: jest.fn(),
    acceptMany: jest.fn(),
    account: { publicKey: '0xme' },
    isLoadingNotes: false
  })
}));
jest.mock('app/hooks/useActivityHiddenNotes', () => ({ useActivityHiddenNotes: () => mockHidden }));
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => jest.fn() }));
jest.mock('components/Button', () => ({
  ButtonVariant: { Secondary: 'secondary' },
  Button: ({ title, onClick }: { title: string; onClick: () => void }) => (
    <button type="button" onClick={onClick}>
      {title}
    </button>
  )
}));

const contacts = {
  value: [
    { address: 'mtst1aliceaddress0000', name: 'Alice' },
    { address: 'mtst1blankaddress0000', name: '   ' }
  ]
};
const mockOwnContactAccount = { publicKey: 'mtst1own', name: 'My account', isPublic: false };
const mockUpdateSettings = jest.fn();
let mockRealContacts = false;
jest.mock('lib/miden/front/client', () => ({ useMidenContext: () => ({ updateSettings: mockUpdateSettings }) }));
jest.mock('lib/miden/front/ready', () => ({
  useSettings: () => ({ contacts: contacts.value }),
  useAllAccounts: () => [mockOwnContactAccount]
}));
jest.mock('lib/miden/front/use-filtered-contacts.hook', () => ({
  useFilteredContacts: () =>
    mockRealContacts
      ? jest.requireActual('lib/miden/front/use-filtered-contacts.hook').useFilteredContacts()
      : { allContacts: contacts.value, contacts: contacts.value },
  useActivityContacts: () =>
    mockRealContacts
      ? jest.requireActual('lib/miden/front/use-filtered-contacts.hook').useActivityContacts()
      : contacts.value
}));

jest.mock('lib/woozie', () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  Redirect: ({ to }: { to: string }) => <div data-testid="redirect" data-to={to} />
}));

// Undefined leaves the real labels in place; a test sets sentinels to prove whose map the heading reads.
const mockLabels: { value?: Record<string, string> } = {};
jest.mock('app/templates/history/activityGroups', () => {
  const actual = jest.requireActual('app/templates/history/activityGroups');
  return {
    ...actual,
    get ACTIVITY_GROUP_LABELS() {
      return mockLabels.value ?? actual.ACTIVITY_GROUP_LABELS;
    }
  };
});

// The page hands History the group's batch filter; History has its own suite.
let historyProps: Record<string, unknown> = {};
jest.mock('app/templates/history/History', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    historyProps = props;
    return <div data-testid="history" />;
  }
}));

const entry = (over: Partial<IHistoryEntry> = {}): IHistoryEntry => ({
  key: 'entry-1',
  address: 'me',
  timestamp: 1_000,
  message: 'Sent',
  type: HistoryEntryType.CompletedTransaction,
  txType: 'send',
  ...over
});

const filterGroupEntries = (entries: IHistoryEntry[]) => {
  const filterEntries = historyProps.filterEntries as (loaded: readonly IHistoryEntry[]) => IHistoryEntry[];
  return filterEntries(entries);
};
const predicate = () => (historyEntry: IHistoryEntry) => filterGroupEntries([historyEntry]).length === 1;

describe('ActivityGroupPage', () => {
  beforeEach(() => {
    historyProps = {};
    mockLabels.value = undefined;
    mockClaims.items = [];
    mockHidden.ids = new Set();
    mockRealContacts = false;
    jest.clearAllMocks();
  });

  it('names a known counterparty in the header, with its avatar', () => {
    render(<ActivityGroupPage kind="address" id="mtst1aliceaddress0000" />);

    expect(screen.getByRole('heading', { name: 'Alice' })).toBeTruthy();
    expect(screen.getByTestId('contact-avatar')).toBeTruthy();
  });

  it('opens the verified origin and resolves the transaction counterparty independently of its heading', () => {
    const origin = 'https://dapp.test:8443';
    const secondaryAddress = 'mtst1aliceaddress0000';
    const initiated = entry({ secondaryAddress, initiatingDappOrigin: origin });
    const grantOnly = entry({ secondaryAddress, dappOrigins: [origin] });
    const anotherPort = entry({ secondaryAddress, initiatingDappOrigin: 'https://dapp.test' });
    mockClaims.items = [{ note: claimNote('note-1', secondaryAddress), status: 'pending' }];

    render(<ActivityGroupPage kind="dapp" id={origin} />);

    expect(screen.getByRole('heading', { name: origin })).toBeTruthy();
    expect(filterGroupEntries([grantOnly, anotherPort, initiated])).toEqual([initiated]);
    expect(historyProps.drawnPendingItems).toEqual([]);
    expect(historyProps.counterpartyNameOf).toEqual(expect.any(Function));
    expect((historyProps.counterpartyNameOf as (address: string) => string)(secondaryAddress)).toBe('Alice');
  });

  it('labels a represented dApp claim with the saved sender name', () => {
    const initiatingDappOrigin = 'https://dapp.test:8443';
    const note = claimNote('note-1', 'mtst1aliceaddress0000');
    const claim = { note, status: 'claiming' as const, txId: 'consume', initiatingDappOrigin };
    mockClaims.items = [claim];

    const { rerender } = render(<ActivityGroupPage kind="dapp" id={initiatingDappOrigin} />);

    expect(historyProps.drawnPendingItems).toEqual([claim]);
    const renderClaim = historyProps.renderPendingItem as (item: typeof claim) => React.ReactElement;
    expect(renderClaim(claim).props.senderName).toBe('Alice');
    expect(renderClaim({ ...claim, note: claimNote('note-2', 'unknown') }).props.senderName).toBeUndefined();

    contacts.value = [{ address: note.senderAddress!, name: 'Updated name' }];
    rerender(<ActivityGroupPage kind="dapp" id={initiatingDappOrigin} />);
    const renderUpdatedClaim = historyProps.renderPendingItem as typeof renderClaim;
    expect(renderUpdatedClaim(claim).props.senderName).toBe('Updated name');
  });

  it('redirects a dApp group without its origin', () => {
    render(<ActivityGroupPage kind="dapp" />);
    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/history');
  });

  it('opens a group detail using a saved alias without writing settings', () => {
    const savedContacts = contacts.value;
    try {
      mockRealContacts = true;
      contacts.value = [{ address: mockOwnContactAccount.publicKey, name: 'Saved alias' }];

      render(<ActivityGroupPage kind="address" id={mockOwnContactAccount.publicKey} />);

      expect({
        savedAlias: Boolean(screen.queryByRole('heading', { name: 'Saved alias' })),
        settingsWrites: mockUpdateSettings.mock.calls.length
      }).toEqual({ savedAlias: true, settingsWrites: 0 });
    } finally {
      contacts.value = savedContacts;
    }
  });

  it('uses an independent decoded-address cache for a group page', () => {
    const decode = jest.mocked(Address.fromBech32);
    const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
    const firstEntry = entry({ secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 });
    const props = { nameOf: () => undefined, initialLoading: false, hasMore: false, loadMore: jest.fn() };
    const clearDecodes = () => {
      _resetCanonicalWalletAccountIdsForTest();
      decode.mockClear();
    };
    const counterpartyDecodes = () => decode.mock.calls.filter(([address]) => address === ACTIVITY_COUNTERPARTY_BECH32);

    try {
      clearDecodes();
      const list = render(<ActivityGroupList {...props} entries={[firstEntry]} />);
      expect(list.getByTestId('activity-group-row')).toBeInTheDocument();
      expect(counterpartyDecodes()).toHaveLength(1);

      clearDecodes();
      mockClaims.items = [{ note: claimNote('first-note', ACTIVITY_COUNTERPARTY_BECH32), status: 'pending' }];
      const page = render(<ActivityGroupPage kind="address" id={ACTIVITY_COUNTERPARTY_HEX} />);
      expect(predicate()(firstEntry)).toBe(true);
      expect(historyProps.drawnPendingItems).toEqual(mockClaims.items);
      expect(counterpartyDecodes()).toHaveLength(1);

      clearDecodes();
      list.rerender(<ActivityGroupList {...props} entries={[firstEntry]} />);
      mockClaims.items = [{ note: claimNote('second-note', ACTIVITY_COUNTERPARTY_BECH32), status: 'pending' }];
      page.rerender(<ActivityGroupPage kind="address" id={ACTIVITY_COUNTERPARTY_HEX} />);
      expect(predicate()(firstEntry)).toBe(true);
      expect(historyProps.drawnPendingItems).toEqual(mockClaims.items);
      expect(counterpartyDecodes()).toHaveLength(0);
    } finally {
      restoreDecoder();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it('drops a decoded history spelling after an empty detail pass', () => {
    const decode = jest.mocked(Address.fromBech32);
    const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
    const counterpartyEntry = entry({ secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 });
    const counterpartyDecodes = () => decode.mock.calls.filter(([address]) => address === ACTIVITY_COUNTERPARTY_BECH32);

    try {
      _resetCanonicalWalletAccountIdsForTest();
      render(<ActivityGroupPage kind="address" id={ACTIVITY_COUNTERPARTY_HEX} />);
      expect(filterGroupEntries([counterpartyEntry])).toEqual([counterpartyEntry]);

      _resetCanonicalWalletAccountIdsForTest();
      decode.mockClear();
      expect(filterGroupEntries([counterpartyEntry])).toEqual([counterpartyEntry]);
      expect(counterpartyDecodes()).toHaveLength(0);

      expect(filterGroupEntries([])).toEqual([]);
      expect(filterGroupEntries([counterpartyEntry])).toEqual([counterpartyEntry]);
      expect(counterpartyDecodes()).toHaveLength(1);
    } finally {
      restoreDecoder();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it.each([
    ['bare', ACTIVITY_COUNTERPARTY_HEX],
    ['tagged', `${ACTIVITY_COUNTERPARTY_HEX}_qr7qqq9wr6w`]
  ])('opens the same named group for a %s hex route and Bech32 counterparties', (_kind, routeId) => {
    const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
    const savedContacts = contacts.value;
    try {
      contacts.value = [{ address: ACTIVITY_COUNTERPARTY_PUBLIC_KEY, name: 'Saved counterparty' }];
      mockClaims.items = [{ note: claimNote('incoming-bech32', ACTIVITY_COUNTERPARTY_BECH32), status: 'pending' }];
      render(<ActivityGroupPage kind="address" id={routeId} />);

      expect(predicate()(entry({ secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 }))).toBe(true);
      expect(screen.getByRole('heading', { name: 'Saved counterparty' })).toBeInTheDocument();
      expect(historyProps.drawnPendingItems).toEqual(mockClaims.items);
    } finally {
      contacts.value = savedContacts;
      restoreDecoder();
    }
  });

  it('falls back to the ellipsised address for a counterparty nobody has named', () => {
    render(<ActivityGroupPage kind="address" id="mtst1strangeraddress0" />);

    expect(screen.getByRole('heading', { name: 'mtst1s…ess0' })).toBeTruthy();
    expect(screen.getByTestId('contact-avatar')).toBeTruthy();
  });

  it('falls back to the ellipsised address for a contact saved with a blank name', () => {
    render(<ActivityGroupPage kind="address" id="mtst1blankaddress0000" />);

    expect(screen.getByRole('heading', { name: 'mtst1b…0000' })).toBeTruthy();
  });

  it('names every category page from the shared label map', () => {
    mockLabels.value = { swap: 'label-swap', faucet: 'label-faucet', guardian: 'label-guardian', other: 'label-other' };

    for (const kind of ['swap', 'faucet', 'guardian', 'other']) {
      const { unmount } = render(<ActivityGroupPage kind={kind} />);
      expect(screen.getByRole('heading', { name: `label-${kind}` })).toBeTruthy();
      unmount();
    }
  });

  it('names a category group and shows no avatar', () => {
    render(<ActivityGroupPage kind="swap" />);

    expect(screen.getByRole('heading', { name: 'activityGroupSwaps' })).toBeTruthy();
    expect(screen.queryByTestId('contact-avatar')).toBeNull();
  });

  it('shows the same list, narrowed to this group and paging off the body it scrolls in', () => {
    render(<ActivityGroupPage kind="address" id="mtst1aliceaddress0000" />);

    expect(screen.getByTestId('history')).toBeTruthy();
    expect(historyProps.address).toBe('0xme');
    expect(historyProps.fullHistory).toBe(true);
    expect(historyProps.scrollParentRef).toBeTruthy();

    expect(predicate()(entry({ secondaryAddress: 'MTST1ALICEADDRESS0000' }))).toBe(true);
    expect(predicate()(entry({ secondaryAddress: 'mtst1someoneelse' }))).toBe(false);
    expect(predicate()(entry({ txType: 'swap' }))).toBe(false);
  });

  it('keeps a category page to its own kind', () => {
    render(<ActivityGroupPage kind="guardian" />);

    expect(predicate()(entry({ txType: 'switch-guardian' }))).toBe(true);
    expect(predicate()(entry({ txType: 'replace-hot-key' }))).toBe(true);
    expect(predicate()(entry({ secondaryAddress: 'mtst1alice' }))).toBe(false);
  });

  it('keeps the rows still in flight, which is how the pending badge stays honest', () => {
    render(<ActivityGroupPage kind="address" id="mtst1alice" />);

    expect(predicate()(entry({ type: HistoryEntryType.PendingTransaction, secondaryAddress: 'mtst1alice' }))).toBe(
      true
    );
  });

  it('goes back to the Activity tab when there is nothing to go back to', () => {
    render(<ActivityGroupPage kind="swap" />);
    expect(backFallback.path).toBe('/history');
  });

  it('sends an unknown kind back to the tab rather than showing an empty list', () => {
    render(<ActivityGroupPage kind="bridges" />);

    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/history');
    expect(screen.queryByTestId('history')).toBeNull();
  });

  it('sends an address group with no address back too', () => {
    render(<ActivityGroupPage kind="address" />);

    expect(screen.getByTestId('redirect')).toHaveAttribute('data-to', '/history');
    expect(screen.queryByTestId('history')).toBeNull();
  });

  describe('the claims of this group', () => {
    const drawn = () => ((historyProps.drawnPendingItems ?? []) as PendingActivityItem[]).map(item => item.note.id);
    const represented = () => ((historyProps.pendingItems ?? []) as PendingActivityItem[]).map(item => item.note.id);

    it('draws the claim card of a note from this address and keeps its consume row out', () => {
      mockClaims.items = [{ note: claimNote('from-alice', 'MTST1ALICEADDRESS0000'), status: 'claiming', txId: 'tx' }];
      render(<ActivityGroupPage kind="address" id="mtst1aliceaddress0000" />);

      expect(drawn()).toEqual(['from-alice']);
      expect(represented()).toEqual(['from-alice']);
      expect(historyProps.renderPendingItem).toEqual(expect.any(Function));
    });

    it('draws a claiming card and a failed card on the initiating origin', () => {
      const origin = 'https://dapp.test:8443';
      const sender = 'mtst1aliceaddress0000';
      mockClaims.items = [
        { note: claimNote('note-claiming', sender), status: 'claiming', txId: 'pending', initiatingDappOrigin: origin },
        { note: claimNote('note-failed', sender), status: 'failed', txId: 'failed', initiatingDappOrigin: origin },
        { note: claimNote('note-manual', sender), status: 'claiming', txId: 'manual' }
      ];

      const { rerender } = render(<ActivityGroupPage kind="dapp" id={origin} />);
      expect(drawn()).toEqual(['note-claiming', 'note-failed']);
      expect(represented()).toEqual(['note-claiming', 'note-failed', 'note-manual']);

      rerender(<ActivityGroupPage kind="address" id={sender} />);
      expect(drawn()).toEqual(['note-manual']);
      expect(represented()).toEqual(['note-claiming', 'note-failed', 'note-manual']);
    });

    it('draws no card for a claim from another address', () => {
      mockClaims.items = [{ note: claimNote('from-bob', 'mtst1bobaddress'), status: 'pending' }];
      render(<ActivityGroupPage kind="address" id="mtst1aliceaddress0000" />);

      expect(drawn()).toEqual([]);
      // Still represented, as in the Activity views, so its consume row stays out wherever it would land.
      expect(represented()).toEqual(['from-bob']);
    });

    it('draws a faucet claim on the faucet page and not on the faucet address page', () => {
      mockClaims.items = [
        { note: claimNote('minted', FAUCET, FAUCET), status: 'pending' },
        { note: claimNote('from-alice', 'mtst1aliceaddress0000'), status: 'pending' }
      ];
      const { unmount } = render(<ActivityGroupPage kind="faucet" />);
      expect(drawn()).toEqual(['minted']);
      unmount();

      render(<ActivityGroupPage kind="address" id={FAUCET} />);
      expect(drawn()).toEqual([]);
    });

    it('restores a declined failed claim only from its initiating dApp group', () => {
      const origin = 'https://dapp.test:8443';
      const sender = 'mtst1aliceaddress0000';
      mockClaims.items = [
        {
          note: claimNote('dapp-failed', sender),
          status: 'failed',
          txId: 'dapp-consume',
          initiatingDappOrigin: origin
        },
        { note: claimNote('manual-failed', sender), status: 'failed', txId: 'manual-consume' }
      ];
      mockHidden.ids = new Set(['dapp-failed', 'manual-failed']);

      const { rerender } = render(<ActivityGroupPage kind="dapp" id={origin} />);
      fireEvent.click(screen.getByRole('button', { name: 'activityRestoreTransfers' }));
      expect(mockHidden.restore).toHaveBeenNthCalledWith(1, ['dapp-failed']);

      rerender(<ActivityGroupPage kind="address" id={sender} />);
      fireEvent.click(screen.getByRole('button', { name: 'activityRestoreTransfers' }));
      expect(mockHidden.restore).toHaveBeenNthCalledWith(2, ['manual-failed']);
    });

    it('counts and restores only the declined claims of this group', () => {
      mockClaims.items = [
        { note: claimNote('alice-declined', 'mtst1aliceaddress0000'), status: 'pending' },
        { note: claimNote('alice-failed', 'mtst1aliceaddress0000'), status: 'failed' },
        { note: claimNote('bob-declined', 'mtst1bobaddress'), status: 'pending' }
      ];
      mockHidden.ids = new Set(['alice-declined', 'alice-failed', 'bob-declined']);
      render(<ActivityGroupPage kind="address" id="mtst1aliceaddress0000" />);

      expect(screen.getByText('activityHiddenTransfers:2')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'activityRestoreTransfers' }));
      expect(mockHidden.restore).toHaveBeenCalledWith(['alice-declined', 'alice-failed']);
    });

    it('resolves the heading contact name for a hex address group after SDK WASM becomes ready', async () => {
      const savedContacts = contacts.value;
      const decode = jest.mocked(Address.fromBech32);
      const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
      const originalDecode = decode.getMockImplementation()!;
      let wasmReady = false;
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>(r => {
        resolveReady = r;
      });
      decode.mockImplementation(((addr: string) => {
        if (!wasmReady) throw new Error('WASM not ready');
        return originalDecode(addr);
      }) as typeof Address.fromBech32);
      const readySpy = jest.spyOn(MidenClient, 'ready').mockImplementation(() => readyPromise);
      try {
        _resetCanonicalWalletAccountIdsForTest();
        mockRealContacts = true;
        contacts.value = [{ address: ACTIVITY_COUNTERPARTY_PUBLIC_KEY, name: 'Alice' }];
        const bech32Entry = entry({ secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 });
        const bech32Claim = {
          note: claimNote('deferred-note', ACTIVITY_COUNTERPARTY_BECH32),
          status: 'pending' as const
        };
        mockClaims.items = [bech32Claim];

        render(<ActivityGroupPage kind="address" id={ACTIVITY_COUNTERPARTY_HEX} />);
        expect(screen.queryByRole('heading', { name: 'Alice' })).toBeNull();
        expect(filterGroupEntries([bech32Entry])).toEqual([]);
        expect(historyProps.drawnPendingItems).toEqual([]);

        await act(async () => {
          wasmReady = true;
          resolveReady();
          await readyPromise;
        });

        await waitFor(() => expect(screen.getByRole('heading', { name: 'Alice' })).toBeInTheDocument());
        await waitFor(() => expect(historyProps.drawnPendingItems).toEqual([bech32Claim]));
        expect(filterGroupEntries([bech32Entry])).toEqual([bech32Entry]);
        expect(mockUpdateSettings).not.toHaveBeenCalled();
      } finally {
        contacts.value = savedContacts;
        readySpy.mockRestore();
        restoreDecoder();
        _resetCanonicalWalletAccountIdsForTest();
      }
    });
  });
});
