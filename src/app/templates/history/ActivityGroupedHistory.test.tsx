import React from 'react';

import { Address, MidenClient } from '@miden-sdk/miden-sdk/lazy';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { HISTORY_PAGE_SIZE } from 'app/defaults';
import { getUncompletedTransactions, supersededFailedConsumeIds, suppressedLinkedConsumeIds } from 'lib/miden/activity';
import { ITransactionStatus } from 'lib/miden/db/types';
import { _resetCanonicalWalletAccountIdsForTest } from 'lib/miden/sdk/helpers';
import type { CompletedTransactionsPageRequest } from 'lib/miden/transaction/get';
import { markActivityRead } from 'lib/settings/activity-read';

import { ActivityGroupedHistory } from './ActivityGroupedHistory';
import {
  ACTIVITY_COUNTERPARTY_BECH32,
  ACTIVITY_COUNTERPARTY_HEX,
  ACTIVITY_COUNTERPARTY_PUBLIC_KEY,
  mockActivityCounterpartyDecode
} from './activityGroupTestFixtures';
import { historyEntryUnreadKey } from './activityUnread';
import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';
import type { PendingActivityItem } from './PendingActivityCard';

const entry = (over: Partial<IHistoryEntry> = {}): IHistoryEntry => ({
  key: 'entry-1',
  address: 'me',
  timestamp: 1_000,
  message: 'Sent',
  type: HistoryEntryType.CompletedTransaction,
  txType: 'send',
  ...over
});

// The loaded entries this view rolls up, plus the props it hands `History`.
const loaded: IHistoryEntry[] = [];
let historyProps: Record<string, unknown> = {};
// Set by a case that needs History's own filtering rather than the stub below.
let mockRealHistory = false;
const mockLatest: IHistoryEntry[] = [];
// What the stubbed History reports about paging.
const mockView = { hasMore: false };
// Real History, with the fetcher actually run, so a Groups case can page.
let mockRunFetcher = false;
const mockGetCompletedTransactionsPage = jest.fn();
// Set by a case that needs the real list, to see what the reads' state draws.
let mockRealGroupList = false;
// Each read's state, keyed by its SWR key's first element.
const mockReads: Record<string, { isLoading: boolean; error?: Error; mutate: jest.Mock }> = {};
const mockRead = (key: string) => (mockReads[key] ??= { isLoading: false, mutate: jest.fn() });

jest.mock('./History', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    historyProps = props;
    if (mockRealHistory) {
      const Real = jest.requireActual('./History').default;
      return <Real {...props} />;
    }
    const render = props.renderEntries as (view: unknown) => React.ReactNode;
    return (
      <div data-testid="history">
        {render({ entries: loaded, initialLoading: false, hasMore: mockView.hasMore, loadMore: jest.fn() })}
      </div>
    );
  }
}));

// The list itself has its own suite; here it only has to report what it was handed.
jest.mock('./ActivityGroupList', () => ({
  ActivityGroupList: (props: {
    entries: IHistoryEntry[];
    nameOf: (address: string) => string | undefined;
    hasMore: boolean;
    searchQuery?: string;
    accountAddress?: string;
  }) => {
    if (mockRealGroupList) {
      const Real = jest.requireActual('./ActivityGroupList').ActivityGroupList;
      return <Real {...props} />;
    }
    return <MockGroupList {...props} />;
  }
}));

let lastGroupListNameOf: ((address: string) => string | undefined) | undefined;
const MockGroupList = (props: {
  entries: IHistoryEntry[];
  nameOf: (address: string) => string | undefined;
  hasMore: boolean;
  searchQuery?: string;
  accountAddress?: string;
}) => {
  lastGroupListNameOf = props.nameOf;
  return (
    <div
      data-testid="group-list"
      data-count={String(props.entries.length)}
      data-has-more={String(props.hasMore)}
      data-keys={props.entries.map(e => e.key).join(',')}
      data-search={props.searchQuery ?? ''}
      data-account-address={props.accountAddress}
      data-alice={props.nameOf('MTST1ALICE') ?? ''}
      data-stranger={props.nameOf('mtst1stranger') ?? ''}
      data-blank={String(props.nameOf('mtst1blank'))}
    />
  );
};

const contacts = {
  value: [
    { address: 'mtst1alice', name: 'Alice' },
    { address: 'mtst1blank', name: '   ' }
  ] as Array<{ address: string; name: string }>
};
const mockUpdateSettings = jest.fn();
let mockRealContacts = false;
const mockOwnAccount = { publicKey: 'mtst1own', name: 'My account', isPublic: false };
const mockOtherOwnAccount = { publicKey: 'mtst1otherown', name: 'Other owned account', isPublic: false };

jest.mock('lib/miden/front/client', () => ({
  ...jest.requireActual('lib/miden/front/client'),
  useMidenContext: () => ({ updateSettings: mockUpdateSettings })
}));
jest.mock('lib/miden/front/ready', () => ({
  ...jest.requireActual('lib/miden/front/ready'),
  useSettings: () => ({ contacts: contacts.value }),
  useAllAccounts: () => [mockOwnAccount, mockOtherOwnAccount]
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

jest.mock('lib/swr', () => ({
  useRetryableSWR: (
    key: unknown[] | null,
    fetcher: () => Promise<unknown>,
    config?: { onSuccess?: (...args: unknown[]) => void }
  ) => {
    const latestPage = React.useMemo(
      () => ({
        entries: mockLatest,
        rawIds: mockLatest.flatMap(entry => (entry.txId ? [entry.txId] : [])),
        rawCount: mockLatest.length,
        hasMore: false,
        nextCursor: null
      }),
      []
    );
    const fetchingResult = useFetchingHistorySWR(key, fetcher, config, mockRunFetcher);
    // A read that is not running holds a null key: no data, not loading.
    if (!mockRunFetcher) {
      if (key === null) return { data: undefined, isLoading: false, error: undefined, mutate: jest.fn() };
      const read = mockRead(String(key[0]));
      const data = read.isLoading || read.error ? undefined : key[0] === 'latest-transactions' ? latestPage : [];
      return {
        data,
        isLoading: read.isLoading,
        error: read.error,
        mutate: read.mutate
      };
    }
    return fetchingResult;
  }
}));

const useFetchingHistorySWR = (
  key: unknown[] | null,
  fetcher: () => Promise<unknown>,
  config: { onSuccess?: (...args: unknown[]) => void } | undefined,
  enabled: boolean
) => {
  const keyStr = JSON.stringify(key);
  const [state, setState] = React.useState<{ data: unknown; isLoading: boolean; error?: unknown }>({
    data: undefined,
    isLoading: key !== null
  });
  React.useEffect(() => {
    if (!enabled || key === null) return undefined;
    let active = true;
    Promise.resolve(fetcher()).then(
      data => {
        if (!active) return;
        setState({ data, isLoading: false });
        config?.onSuccess?.(data, key, config);
      },
      error => {
        if (active) setState({ data: undefined, isLoading: false, error });
      }
    );
    return () => {
      active = false;
    };
    // The key string stands in for the key array; the fetcher closes over the test's page mock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyStr, enabled]);
  if (!enabled || key === null) return { data: undefined, isLoading: false, error: undefined, mutate: jest.fn() };
  return { data: state.data, isLoading: state.isLoading, error: state.error, mutate: jest.fn() };
};

jest.mock('lib/miden/transaction/get', () => ({
  ...jest.requireActual('lib/miden/transaction/get'),
  getCompletedTransactionsPage: (request: unknown) => mockGetCompletedTransactionsPage(request)
}));
jest.mock('lib/miden/activity', () => ({
  cancelTransactionById: jest.fn(),
  getCompletedTransactions: jest.fn(),
  getUncompletedTransactions: jest.fn(),
  isCancellableTransaction: () => false,
  isOutcomeUnconfirmed: () => false,
  isUserCancelledTransaction: () => false,
  suppressedLinkedConsumeIds: jest.fn(),
  supersededFailedConsumeIds: jest.fn(async () => new Set()),
  USER_CANCELLED_TRANSACTION_REASON: 'cancelled'
}));

const mockAccept = jest.fn();
const mockHide = jest.fn();
const mockConfirm = jest.fn();
const mockRestore = jest.fn();
const mockClaims: { items: PendingActivityItem[]; isLoadingNotes: boolean } = { items: [], isLoadingNotes: false };
const mockHidden = { ids: new Set<string>(), loaded: true, failed: false, hide: mockHide, restore: mockRestore };
const claim = (id: string, status: PendingActivityItem['status']): PendingActivityItem => ({
  note: {
    id,
    faucetId: 'faucet',
    amount: '1000000',
    senderAddress: 'mtst1sender',
    isBeingClaimed: false,
    type: 'unknown',
    metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
  },
  status
});

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => {
      if (key === 'activityGroupPartialCount' && options?.count !== undefined) return `${options.count}+`;
      if (key === 'activityPendingWaiting' && options?.count !== undefined) return `${options.count} waiting`;
      return key;
    }
  })
}));
let mockAccountAddress = '0xme';
jest.mock('app/hooks/useActivityClaims', () => ({
  useActivityClaims: () => ({
    items: mockClaims.items,
    accept: mockAccept,
    acceptMany: jest.fn(),
    account: { publicKey: mockAccountAddress },
    isLoadingNotes: mockClaims.isLoadingNotes
  })
}));
jest.mock('app/hooks/useActivityHiddenNotes', () => ({ useActivityHiddenNotes: () => mockHidden }));
jest.mock('lib/ui/dialog', () => ({ useConfirm: () => mockConfirm }));
// The real History reaches the `components/ui` barrel through HistoryView, and the barrel's
// WaveDots reads `easings` at module load.
jest.mock('lib/animation', () => ({
  springs: { standard: {} },
  durations: {},
  easings: {},
  reducedMotionTransition: {},
  useMotion: () => ({ duration: 0 }),
  // C9's pending card takes its disclosure motion from the `reveal` preset.
  usePreset: () => ({ initial: {}, animate: {}, exit: {}, transition: { duration: 0 } })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('lib/woozie', () => ({
  navigate: jest.fn(),
  useLocation: () => ({ pathname: '/history' }),
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  )
}));

type MockScrollerProps = {
  children: React.ReactNode;
  hasMore: boolean;
  loadMore: (page: number) => void;
};
const mockScroller: { props?: MockScrollerProps } = {};
jest.mock('react-infinite-scroller', () => ({
  __esModule: true,
  default: (props: MockScrollerProps) => {
    mockScroller.props = props;
    return (
      <div data-testid="infinite-scroll" data-has-more={String(props.hasMore)}>
        {props.children}
      </div>
    );
  }
}));
jest.mock('app/icons/v2', () => ({ Icon: () => null, IconName: {} }));
jest.mock('lib/i18n/numbers', () => ({ formatBigInt: () => '1', getAdaptiveDecimalPlaces: () => 3 }));
jest.mock('components/Button', () => ({
  ButtonVariant: { Secondary: 'secondary' },
  Button: ({
    title,
    variant,
    isLoading,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    isLoading?: boolean;
  }) => <button {...props}>{title}</button>
}));

describe('ActivityGroupedHistory', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    loaded.length = 0;
    historyProps = {};
    mockRealHistory = false;
    mockLatest.length = 0;
    mockView.hasMore = false;
    mockRunFetcher = false;
    mockRealGroupList = false;
    mockRealContacts = false;
    lastGroupListNameOf = undefined;
    mockScroller.props = undefined;
    for (const key of Object.keys(mockReads)) delete mockReads[key];
    mockClaims.items = [];
    mockClaims.isLoadingNotes = false;
    mockAccountAddress = '0xme';
    mockHidden.ids = new Set();
    mockHidden.loaded = true;
    mockConfirm.mockResolvedValue(true);
  });

  it('finds the represented dApp claim card by its saved sender name', () => {
    const item = claim('note-dapp', 'claiming');
    mockClaims.items = [{ ...item, txId: 'tx-dapp', initiatingDappOrigin: 'https://dapp.test' }];
    contacts.value.push({ address: item.note.senderAddress, name: 'Alicia' });

    try {
      render(<ActivityGroupedHistory search="Alicia" onReturnToList={jest.fn()} />);

      const claims = screen.getByTestId('activity-group-claims');
      expect(within(claims).getByText('from: Alicia')).toBeInTheDocument();
    } finally {
      contacts.value.pop();
    }
  });

  it('draws an incoming transfer above the groups, with Accept and Decline', async () => {
    mockClaims.items = [claim('note-1', 'pending')];
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    const card = screen.getByTestId('activity-group-claims').querySelector('[data-pending-note-id="note-1"]');
    if (!(card instanceof HTMLElement)) throw new Error('Missing claim card');
    expect(
      card.compareDocumentPosition(screen.getByTestId('group-list')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'activityAcceptTransfer' }));
    expect(mockAccept).toHaveBeenCalledWith(mockClaims.items[0]?.note);

    fireEvent.click(within(card).getByRole('button', { name: 'activityRejectTransfer' }));
    await waitFor(() => expect(mockHide).toHaveBeenCalledWith('note-1'));
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'activityRejectTransfer' }));
  });

  it('forwards the changed wallet account to the mounted Groups list', () => {
    const props = { onReturnToList: jest.fn(), search: '' };
    const { rerender } = render(<ActivityGroupedHistory {...props} />);
    expect(screen.getByTestId('group-list')).toHaveAttribute('data-account-address', '0xme');

    mockAccountAddress = '0xother';
    rerender(<ActivityGroupedHistory {...props} />);
    expect(screen.getByTestId('group-list')).toHaveAttribute('data-account-address', '0xother');
  });

  it('shows waiting transfers for their counterparty without counting a hidden or in-flight claim', () => {
    mockRealGroupList = true;
    loaded.push(
      entry({ key: 'alice-history', secondaryAddress: 'mtst1alice' }),
      entry({ key: 'bob-history', secondaryAddress: 'mtst1bob', type: HistoryEntryType.PendingTransaction })
    );
    const fromAlice = (id: string, status: PendingActivityItem['status']): PendingActivityItem => {
      const item = claim(id, status);
      return { ...item, note: { ...item.note, senderAddress: 'MTST1ALICE' } };
    };
    mockClaims.items = [
      fromAlice('open', 'pending'),
      fromAlice('retryable', 'failed'),
      fromAlice('accepting', 'claiming'),
      fromAlice('declined', 'pending')
    ];
    mockHidden.ids = new Set(['declined']);

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    const alice = screen.getByRole('link', { name: /Alice/ });
    const bob = screen.getByRole('link', { name: /mtst1bob/ });
    expect(within(bob).getByTestId('activity-group-pending')).toBeInTheDocument();
    expect(within(bob).queryByText(/waiting/)).toBeNull();
    expect(within(alice).getByText('2 waiting')).toBeInTheDocument();
  });

  it('links to a counterparty group when its only activity is a transfer waiting to be accepted', () => {
    mockRealGroupList = true;
    mockClaims.items = [claim('first-transfer', 'pending')];

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getByRole('button', { name: 'activityAcceptTransfer' })).toBeInTheDocument();
    const sender = screen.getByRole('link', { name: /mtst1sender/ });
    expect(sender).toHaveAttribute('href', '/activity/group/address/mtst1sender');
    expect(within(sender).getByText('1 waiting')).toBeInTheDocument();
  });

  it.each([
    ['claim-only', false],
    ['mixed', true]
  ])('keeps a %s group unread until its incoming transfer is read', async (kind, includesHistory) => {
    mockRealGroupList = true;
    const noteId = `${kind}-unread-note`;
    mockClaims.items = [claim(noteId, 'pending')];
    const historyEntry = entry({
      key: `${kind}-unread-history`,
      secondaryAddress: 'mtst1sender',
      timestamp: Math.floor(Date.now() / 1000) + 60
    });
    if (includesHistory) loaded.push(historyEntry);

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    const sender = screen.getByRole('link', { name: /mtst1sender/ });
    expect(screen.getByTestId('pending-activity-unread')).toBeInTheDocument();
    expect(within(sender).queryAllByTestId('list-row-unread').length).toBeGreaterThanOrEqual(Number(includesHistory));
    if (includesHistory) act(() => markActivityRead(historyEntryUnreadKey(historyEntry), historyEntry.timestamp));
    expect(within(sender).getByTestId('list-row-unread')).toBeInTheDocument();

    mockHide.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'activityRejectTransfer' }));
    await waitFor(() => {
      expect(mockHide).toHaveBeenCalledWith(noteId);
      expect(screen.queryByTestId('pending-activity-unread')).toBeNull();
      expect(within(sender).queryByTestId('list-row-unread')).toBeNull();
    });
  });

  it('keeps the sender group when search matches its waiting transfer token', () => {
    mockRealGroupList = true;
    mockClaims.items = [claim('first-transfer', 'pending')];

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="tok" />);

    expect(screen.getByRole('button', { name: 'activityAcceptTransfer' })).toBeInTheDocument();
    const sender = screen.getByRole('link', { name: /mtst1sender/ });
    expect(within(sender).getByText('1 waiting')).toBeInTheDocument();
  });

  it('groups equivalent hex and Bech32 counterparties under the saved contact name', () => {
    const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
    const savedContacts = contacts.value;
    try {
      mockRealGroupList = true;
      contacts.value = [{ address: ACTIVITY_COUNTERPARTY_PUBLIC_KEY, name: 'Saved counterparty' }];
      loaded.push(
        entry({ key: 'hex-transfer', secondaryAddress: ACTIVITY_COUNTERPARTY_HEX }),
        entry({ key: 'bech32-transfer', secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 })
      );
      render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

      expect(screen.getAllByTestId('activity-group-row')).toHaveLength(1);
      const group = screen.getByRole('link', { name: /Saved counterparty/ });
      expect(group).toHaveAttribute('data-group-count', '2');
      expect(group).toHaveAttribute('href', `/activity/group/address/${ACTIVITY_COUNTERPARTY_BECH32}`);
    } finally {
      contacts.value = savedContacts;
      restoreDecoder();
    }
  });

  it('opens Groups without writing saved contacts that overlap with own accounts', () => {
    const savedContacts = contacts.value;
    try {
      mockRealContacts = true;
      mockRealGroupList = true;
      contacts.value = [{ address: mockOwnAccount.publicKey, name: 'Saved alias' }];
      loaded.push(
        entry({ key: 'aliased', secondaryAddress: mockOwnAccount.publicKey }),
        entry({ key: 'owned', secondaryAddress: mockOtherOwnAccount.publicKey })
      );

      render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

      expect(screen.getByRole('link', { name: /Other owned account/ })).toBeInTheDocument();
      expect({
        savedAlias: Boolean(screen.queryByRole('link', { name: /Saved alias/ })),
        settingsWrites: mockUpdateSettings.mock.calls.length
      }).toEqual({ savedAlias: true, settingsWrites: 0 });
    } finally {
      contacts.value = savedContacts;
    }
  });

  it('counts a transfer that can be declined even when the fee blocks acceptance', () => {
    mockRealGroupList = true;
    mockHidden.loaded = false;
    mockClaims.items = [{ ...claim('no-fee', 'pending'), cannotPayFee: true }];

    const view = render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    const sender = () => screen.getByRole('link', { name: /mtst1sender/ });
    expect(screen.getByRole('button', { name: 'activityAcceptTransfer' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'activityRejectTransfer' })).toBeNull();
    expect(within(sender()).queryByText(/waiting/)).toBeNull();

    mockHidden.loaded = true;
    view.rerender(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getByRole('button', { name: 'activityAcceptTransfer' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'activityRejectTransfer' })).toBeEnabled();
    expect(within(sender()).getByText('1 waiting')).toBeInTheDocument();
  });

  it.each([false, true])(
    'counts a failed Guardian-held transfer while Decline is available (fee blocked %s)',
    cannotPayFee => {
      mockRealGroupList = true;
      mockHidden.loaded = false;
      const holdUntil = Math.floor(Date.now() / 1000) + 600;
      mockClaims.items = [{ ...claim('guardian-held', 'failed'), holdUntil, cannotPayFee }];
      const props = { onReturnToList: jest.fn(), search: '' };
      const { rerender } = render(<ActivityGroupedHistory {...props} />);

      const sender = () => screen.getByRole('link', { name: /mtst1sender/ });
      expect(screen.getByRole('button', { name: 'retry' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'activityRejectTransfer' })).toBeNull();
      expect(within(sender()).queryByText(/waiting/)).toBeNull();

      mockHidden.loaded = true;
      rerender(<ActivityGroupedHistory {...props} />);

      expect(screen.getByRole('button', { name: 'retry' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'activityRejectTransfer' })).toBeEnabled();
      expect(within(sender()).getByText('1 waiting')).toBeInTheDocument();
    }
  );

  it('keeps cached and Guardian-held in-flight claims out of the waiting count after hidden notes load', () => {
    mockRealGroupList = true;
    const held = claim('guardian-held-retry', 'claiming');
    const cached = claim('cached-transfer', 'pending');
    mockClaims.items = [
      { ...held, held: true, holdUntil: Math.floor(Date.now() / 1000) + 600 },
      { ...cached, note: { ...cached.note, fromCache: true, senderAddress: 'mtst1cached' } }
    ];

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getByRole('button', { name: 'activityRejectTransfer' })).toBeDisabled();
    for (const sender of ['mtst1sender', 'mtst1cached']) {
      expect(within(screen.getByRole('link', { name: new RegExp(sender) })).queryByText(/waiting/)).toBeNull();
    }
  });

  it('counts a held retry without a hold and omits cached, held-until, and other in-flight claims', () => {
    mockRealGroupList = true;
    mockHidden.loaded = false;
    const sentBy = (id: string, status: PendingActivityItem['status'], senderAddress: string): PendingActivityItem => {
      const item = claim(id, status);
      return { ...item, note: { ...item.note, senderAddress } };
    };
    const cached = sentBy('cached', 'pending', 'mtst1cache');
    cached.note = { ...cached.note, fromCache: true };
    const until = sentBy('until', 'pending', 'mtst1hold');
    until.holdUntil = 1_700_000_000;
    mockClaims.items = [
      { ...sentBy('held-retry', 'claiming', 'mtst1held'), held: true },
      cached,
      until,
      sentBy('inflight', 'claiming', 'mtst1busy')
    ];

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    const claims = screen.getByTestId('activity-group-claims');
    const heldCard = claims.querySelector('[data-pending-note-id="held-retry"]');
    if (!(heldCard instanceof HTMLElement)) throw new Error('Missing held claim card');
    expect(within(heldCard).queryByRole('button', { name: 'activityRejectTransfer' })).toBeNull();
    expect(within(screen.getByRole('link', { name: /mtst1held/ })).getByText('1 waiting')).toBeInTheDocument();
    for (const sender of ['mtst1cache', 'mtst1hold', 'mtst1busy']) {
      expect(within(screen.getByRole('link', { name: new RegExp(sender) })).queryByText(/waiting/)).toBeNull();
    }
  });

  it('groups a tagged hex reference with the equivalent bare account ID', () => {
    mockRealGroupList = true;
    loaded.push(
      entry({ key: 'tagged', secondaryAddress: `${ACTIVITY_COUNTERPARTY_HEX}_qr7qqq9wr6w` }),
      entry({ key: 'bare', secondaryAddress: ACTIVITY_COUNTERPARTY_HEX })
    );

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getAllByTestId('activity-group-row')).toHaveLength(1);
  });

  it('offers Restore above the claim cards while a declined transfer can still be accepted', () => {
    mockClaims.items = [claim('note-declined', 'pending'), claim('note-open', 'pending')];
    mockHidden.ids = new Set(['note-declined', 'gone']);
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getByText('activityHiddenTransfers')).toBeInTheDocument();
    const restore = screen.getByRole('button', { name: 'activityRestoreTransfers' });
    expect(
      restore.compareDocumentPosition(screen.getByTestId('activity-group-claims')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    fireEvent.click(restore);
    expect(mockRestore).toHaveBeenCalledTimes(1);
    // The decline the banner counted, not 'gone', which no loaded transfer stands for.
    expect(mockRestore).toHaveBeenCalledWith(['note-declined']);
  });

  it('offers no Restore when no declined transfer can still be accepted', () => {
    mockClaims.items = [claim('note-declined', 'claimed')];
    mockHidden.ids = new Set(['note-declined', 'gone']);
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.queryByRole('button', { name: 'activityRestoreTransfers' })).toBeNull();
  });

  it('shows the claims loading while incoming notes are still being read', () => {
    const { rerender } = render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);
    expect(screen.queryByRole('progressbar')).toBeNull();

    mockClaims.isLoadingNotes = true;
    rerender(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
  });

  it("hands History the claims, so a claiming note's consume row is not a group row", () => {
    mockRealHistory = true;
    const claiming = claim('note-claiming', 'claiming');
    mockClaims.items = [claiming];
    mockLatest.push(
      entry({ key: 'consume-claiming', txType: 'consume', consumedNoteIds: ['note-claiming'] }),
      entry({ key: 'send-1' })
    );
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(historyProps.pendingItems).toEqual([claiming]);
    expect(screen.getByTestId('group-list')).toHaveAttribute('data-keys', 'send-1');
  });

  it("keeps a claiming note's consume row out of the groups while a search hides its card", () => {
    mockRealHistory = true;
    const claiming = claim('note-claiming', 'claiming');
    mockClaims.items = [claiming];
    mockLatest.push(
      entry({ key: 'consume-claiming', txType: 'consume', consumedNoteIds: ['note-claiming'] }),
      entry({ key: 'send-1' })
    );
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="zzzz-nothing" />);

    expect(historyProps.pendingItems).toEqual([claiming]);
    expect(screen.queryByTestId('activity-group-claims')).toBeNull();
    expect(screen.getByTestId('group-list')).toHaveAttribute('data-keys', 'send-1');
  });

  it('rolls up the loaded entries and searches the groups rather than the entries', () => {
    loaded.push(entry(), entry({ key: 'entry-2' }));
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="usdc" programId="prog-1" />);

    expect(screen.getByTestId('group-list')).toHaveAttribute('data-count', '2');
    expect(historyProps.searchQuery).toBeUndefined();
    expect(screen.getByTestId('group-list')).toHaveAttribute('data-search', 'usdc');
    expect(historyProps.programId).toBe('prog-1');
    expect(historyProps.address).toBe('0xme');
  });

  it('forwards History hasMore so a count stays partial while older pages remain', () => {
    mockView.hasMore = true;
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getByTestId('group-list')).toHaveAttribute('data-has-more', 'true');
  });

  it('pages an older counterparty and keeps the count partial until the history is exhausted', async () => {
    mockRealHistory = true;
    mockRealGroupList = true;
    mockRunFetcher = true;
    const newest = Array.from({ length: HISTORY_PAGE_SIZE }, (_, index) => ({
      id: `alice-${index}`,
      accountId: '0xme',
      status: ITransactionStatus.Completed,
      type: 'send',
      displayMessage: 'Sent',
      displayIcon: 'SEND',
      secondaryAccountId: 'mtst1alice',
      completedAt: 20_000 - index,
      initiatedAt: 20_000 - index
    }));
    const older = {
      id: 'bob-only',
      accountId: '0xme',
      status: ITransactionStatus.Completed,
      type: 'send',
      displayMessage: 'Sent',
      displayIcon: 'SEND',
      secondaryAccountId: 'mtst1bob',
      completedAt: 1,
      initiatedAt: 1
    };
    const cursorFor = (row: { id: string; completedAt: number; initiatedAt: number; status: ITransactionStatus }) => ({
      effectiveTimestamp: row.completedAt,
      transactionId: row.id,
      status: row.status,
      initiatedAt: row.initiatedAt
    });
    mockGetCompletedTransactionsPage.mockImplementation(async (request: CompletedTransactionsPageRequest) => {
      if (request.fromEnd) {
        return {
          transactions: newest,
          rawCount: newest.length,
          hasMore: true,
          nextCursor: cursorFor(newest[newest.length - 1]!)
        };
      }
      return {
        transactions: [older],
        rawCount: 1,
        hasMore: false,
        nextCursor: cursorFor(older)
      };
    });
    jest.mocked(suppressedLinkedConsumeIds).mockResolvedValue(new Set());
    jest.mocked(supersededFailedConsumeIds).mockResolvedValue(new Set());
    jest.mocked(getUncompletedTransactions).mockResolvedValue([]);

    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    await waitFor(() => expect(screen.getByText(`${HISTORY_PAGE_SIZE}+`)).toBeTruthy());
    expect(document.querySelector('[data-group-id="mtst1bob"]')).toBeNull();
    expect(mockScroller.props?.hasMore).toBe(true);

    await act(async () => {
      await mockScroller.props?.loadMore(1);
    });

    await waitFor(() => expect(document.querySelector('[data-group-id="mtst1bob"]')).toBeTruthy());
    expect(document.querySelector('[data-group-id="mtst1alice"]')).toHaveAttribute(
      'data-group-count',
      String(HISTORY_PAGE_SIZE)
    );
    expect(screen.getByText(String(HISTORY_PAGE_SIZE))).toBeTruthy();
    expect(screen.getByText('1')).toBeTruthy();
    expect(screen.queryByText(`${HISTORY_PAGE_SIZE}+`)).toBeNull();
    expect(mockScroller.props?.hasMore).toBe(false);
  });

  it('narrows by nothing else: grouping the whole history is what this view filters by', () => {
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(historyProps.filter).toBeUndefined();
    expect(historyProps.predicate).toBeUndefined();
  });

  it('keeps the rows still in flight, so a group can report them', () => {
    loaded.push(entry({ type: HistoryEntryType.PendingTransaction }), entry({ key: 'entry-2' }));
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.getByTestId('group-list')).toHaveAttribute('data-count', '2');
  });

  it('resolves a counterparty to its contact, whatever the case, and ignores a blank name', () => {
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    const list = screen.getByTestId('group-list');
    expect(list).toHaveAttribute('data-alice', 'Alice');
    expect(list).toHaveAttribute('data-stranger', '');
    expect(list).toHaveAttribute('data-blank', 'undefined');
  });
  it('spins, rather than reporting no activity, while the pending read has not answered yet', () => {
    mockRealHistory = true;
    mockRealGroupList = true;
    mockRead('latest-pending-transactions').isLoading = true;
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.queryByText('noOperationsFound')).toBeNull();
    expect(screen.queryByTestId('history-load-error')).toBeNull();
    expect(screen.getByTestId('activity-groups').querySelector('svg')).toBeTruthy();
  });

  it('says a failed pending read failed, and Retry re-runs both reads', () => {
    mockRealHistory = true;
    mockRealGroupList = true;
    mockRead('latest-pending-transactions').error = new Error('boom');
    render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);

    expect(screen.queryByText('noOperationsFound')).toBeNull();
    const card = screen.getByTestId('history-load-error');
    expect(card).toHaveAttribute('role', 'alert');
    fireEvent.click(within(card).getByTestId('history-load-retry'));
    expect(mockRead('latest-transactions').mutate).toHaveBeenCalledTimes(1);
    expect(mockRead('latest-pending-transactions').mutate).toHaveBeenCalledTimes(1);
  });

  it('rebuilds nameOf with canonical hex keys when SDK WASM settles after mount', async () => {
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

      render(<ActivityGroupedHistory onReturnToList={jest.fn()} search="" />);
      expect(lastGroupListNameOf?.(ACTIVITY_COUNTERPARTY_HEX)).toBeUndefined();

      await act(async () => {
        wasmReady = true;
        resolveReady();
        await readyPromise;
      });

      await waitFor(() => expect(lastGroupListNameOf?.(ACTIVITY_COUNTERPARTY_HEX)).toBe('Alice'));
      expect(mockUpdateSettings).not.toHaveBeenCalled();
    } finally {
      contacts.value = savedContacts;
      readySpy.mockRestore();
      restoreDecoder();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });
});
