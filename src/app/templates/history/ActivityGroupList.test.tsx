import React from 'react';

import { Address } from '@miden-sdk/miden-sdk/lazy';
import { render, screen, within } from '@testing-library/react';

import { recoveredHistoryRecord } from 'lib/miden/guardian/history';
import { _resetCanonicalWalletAccountIdsForTest } from 'lib/miden/sdk/helpers';
import { markActivityRead, resetActivityReadState } from 'lib/settings/activity-read';

import { ActivityGroupList } from './ActivityGroupList';
import { activityCounterpartyNames } from './activityGroups';
import { ACTIVITY_COUNTERPARTY_BECH32, mockActivityCounterpartyDecode } from './activityGroupTestFixtures';
import { historyEntryUnreadKey } from './activityUnread';
import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';

const FAUCET = 'miden-native-faucet';

const mockTranslate = (key: string, options?: Record<string, unknown>) =>
  key === 'activityGroupPartialCount'
    ? `${options?.count}+`
    : key === 'swapProgressPercent'
      ? `swapProgressPercent_${options?.percentage}`
      : key;
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }));

jest.mock('lib/miden-chain/native-asset', () => ({ getNativeAssetIdSync: () => FAUCET }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

// The rows navigate with the wallet's `Link`; a plain anchor is enough to read the destination.
jest.mock('lib/woozie', () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  )
}));

// `formatDistanceToNowStrict` is the only thing the subtitle's "when" half comes from.
jest.mock('date-fns', () => ({
  ...jest.requireActual('date-fns'),
  formatDistanceToNowStrict: () => '2 hours'
}));

jest.mock('lib/i18n', () => ({ getDateFnsLocale: () => undefined }));

// The props the list last handed the scroller, so a test can read the scroll parent and ask for a page
// when the real scroller would: after render, not during it.
type MockScrollerProps = {
  children: React.ReactNode;
  hasMore: boolean;
  loadMore: (page: number) => void;
  useWindow?: boolean;
  getScrollParent?: () => HTMLElement | null;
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
beforeEach(() => {
  mockScroller.props = undefined;
});

// Undefined leaves the real labels in place; a test sets sentinels to prove whose map the rows read.
const mockLabels: { value?: Record<string, string> } = {};
jest.mock('./activityGroups', () => {
  const actual = jest.requireActual('./activityGroups');
  return {
    ...actual,
    get ACTIVITY_GROUP_LABELS() {
      return mockLabels.value ?? actual.ACTIVITY_GROUP_LABELS;
    }
  };
});

let nextKey = 0;
const entry = (over: Partial<IHistoryEntry> = {}): IHistoryEntry => ({
  key: `entry-${++nextKey}`,
  address: 'me',
  timestamp: 1_000,
  message: 'Sent',
  type: HistoryEntryType.CompletedTransaction,
  txType: 'send',
  ...over
});

const renderList = (entries: IHistoryEntry[], over: Partial<React.ComponentProps<typeof ActivityGroupList>> = {}) =>
  render(
    <ActivityGroupList
      entries={entries}
      nameOf={() => undefined}
      initialLoading={false}
      hasMore={false}
      loadMore={jest.fn()}
      {...over}
    />
  );

const rows = () => screen.getAllByTestId('activity-group-row');

/** One entry for each category group. */
const CATEGORY_ENTRIES = () => [
  entry({ timestamp: 900, txType: 'swap' }),
  entry({ timestamp: 800, txType: 'switch-guardian' }),
  entry({ timestamp: 700, txType: 'consume', transactionIcon: 'RECEIVE', faucetId: FAUCET, secondaryAddress: FAUCET }),
  entry({ timestamp: 600, txType: 'execute' })
];

describe('ActivityGroupList — unread', () => {
  // Everything in the fixtures is dated after the seed, so a fresh install sees it all as unread.
  beforeEach(() => {
    localStorage.clear();
    resetActivityReadState();
    jest.spyOn(Date, 'now').mockReturnValue(0);
  });
  afterEach(() => jest.restoreAllMocks());

  const unreadRows = () => rows().filter(row => within(row).queryByTestId('list-row-unread'));

  it('marks a group unread while any of its entries is, and names it', () => {
    renderList([entry({ timestamp: 900, secondaryAddress: 'mtst1alice' })]);

    const dot = screen.getByTestId('list-row-unread');
    expect(dot).toHaveClass('bg-notification');
    expect(dot).toHaveTextContent('activityUnread');
  });

  it('keeps the dot while ONE child is still unread, and drops it when the last one is read', () => {
    const first = entry({ timestamp: 900, key: 'a', txId: 'a', secondaryAddress: 'mtst1alice' });
    const second = entry({ timestamp: 800, key: 'b', txId: 'b', secondaryAddress: 'mtst1alice' });

    const { rerender } = renderList([first, second]);
    expect(unreadRows()).toHaveLength(1);

    // Opening one child is not opening the group: the folder still holds something unread.
    markActivityRead(historyEntryUnreadKey(first), first.timestamp);
    rerender(
      <ActivityGroupList
        entries={[first, second]}
        nameOf={() => undefined}
        initialLoading={false}
        hasMore={false}
        loadMore={jest.fn()}
      />
    );
    expect(unreadRows()).toHaveLength(1);

    markActivityRead(historyEntryUnreadKey(second), second.timestamp);
    rerender(
      <ActivityGroupList
        entries={[first, second]}
        nameOf={() => undefined}
        initialLoading={false}
        hasMore={false}
        loadMore={jest.fn()}
      />
    );
    expect(unreadRows()).toHaveLength(0);
  });

  it('leaves an existing history read on first run, instead of a wall of dots', () => {
    jest.spyOn(Date, 'now').mockReturnValue(10_000_000);
    resetActivityReadState();

    renderList([entry({ timestamp: 900, secondaryAddress: 'mtst1alice' }), entry({ timestamp: 800, txType: 'swap' })]);

    expect(screen.queryByTestId('list-row-unread')).toBeNull();
  });

  it('excludes held peer swap payback claims from a group unread dot until the hold expires (#2665)', () => {
    const heldClaim = {
      note: {
        id: 'peer-payback-held',
        faucetId: 'token-faucet',
        senderAddress: 'mtst1alice',
        amount: '1',
        isBeingClaimed: false,
        type: 'unknown' as const,
        receivedAt: 1_000,
        metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
      },
      status: 'pending' as const,
      peerPaybackHoldUntil: 1_600
    };

    const { rerender } = renderList([], { claims: [heldClaim] });
    expect(screen.queryByTestId('list-row-unread')).toBeNull();

    rerender(
      <ActivityGroupList
        entries={[]}
        claims={[{ note: heldClaim.note, status: 'pending' }]}
        nameOf={() => undefined}
        initialLoading={false}
        hasMore={false}
        loadMore={jest.fn()}
      />
    );
    expect(screen.getByTestId('list-row-unread')).toBeInTheDocument();
  });
});

describe('ActivityGroupList', () => {
  it('retains decoded addresses only for the current list and account', () => {
    const decode = jest.mocked(Address.fromBech32);
    const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
    const firstEntry = entry({ secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 });
    const currentPage = [firstEntry];
    const props = { nameOf: () => undefined, initialLoading: false, hasMore: false, loadMore: jest.fn() };
    const list = (entries: IHistoryEntry[], accountAddress = 'first-account') => {
      const accountProps = { ...props, accountAddress };
      return <ActivityGroupList {...accountProps} entries={entries} />;
    };
    const clearDecodes = () => {
      _resetCanonicalWalletAccountIdsForTest();
      decode.mockClear();
    };

    try {
      clearDecodes();
      const { rerender, unmount } = render(list([firstEntry]));
      expect(decode).toHaveBeenCalledTimes(1);

      clearDecodes();
      rerender(list([firstEntry]));
      expect(decode).not.toHaveBeenCalled();

      rerender(list([]));
      rerender(list(currentPage));
      expect(decode).toHaveBeenCalledTimes(1);

      clearDecodes();
      rerender(list(currentPage, 'second-account'));
      expect(decode).toHaveBeenCalledTimes(1);

      clearDecodes();
      unmount();
      render(list([firstEntry], 'second-account'));
      expect(decode).toHaveBeenCalledTimes(1);
    } finally {
      restoreDecoder();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it('retries an address that could not be decoded during the first render', () => {
    const decode = jest.mocked(Address.fromBech32);
    const restoreDecoder = mockActivityCounterpartyDecode(Address.fromBech32);
    const firstEntry = entry({ secondaryAddress: ACTIVITY_COUNTERPARTY_BECH32 });
    const props = { nameOf: () => undefined, initialLoading: false, hasMore: false, loadMore: jest.fn() };

    try {
      _resetCanonicalWalletAccountIdsForTest();
      decode.mockClear();
      decode.mockImplementationOnce(() => {
        throw new Error('SDK unavailable');
      });
      const { rerender } = render(<ActivityGroupList {...props} entries={[firstEntry]} />);
      expect(rows()).toHaveLength(1);
      expect(decode).toHaveBeenCalledTimes(1);

      rerender(<ActivityGroupList {...props} entries={[firstEntry]} />);
      expect(rows()).toHaveLength(1);
      expect(decode).toHaveBeenCalledTimes(2);
      expect(decode).toHaveBeenLastCalledWith(ACTIVITY_COUNTERPARTY_BECH32);
    } finally {
      restoreDecoder();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it('reuses decoded counterparties when appending a page to a large history', () => {
    const counterparties = Array.from({ length: 258 }, (_, index) => ({
      address: `mtst1${index.toString(36).padStart(26, 'q')}`,
      accountId: `0x${index.toString(16).padStart(30, '0')}`
    }));
    const ids = new Map(counterparties.map(({ address, accountId }) => [address, accountId]));
    const firstPage = counterparties.slice(0, -1).map(({ address }) => entry({ secondaryAddress: address }));
    const existingAddress = counterparties[0]!.address;
    const newAddress = counterparties.at(-1)!.address;
    const decode = jest.mocked(Address.fromBech32);
    const originalDecode = decode.getMockImplementation();
    if (!originalDecode) throw new Error('The Jest SDK address decoder is unavailable');
    const firstCall = decode.mock.calls.length;
    const nameOf = activityCounterpartyNames([{ address: counterparties[0]!.accountId, name: 'Saved alias' }]);
    const props = { nameOf, initialLoading: false, loadMore: jest.fn() };

    _resetCanonicalWalletAccountIdsForTest();
    decode.mockImplementation(address => {
      const accountId = ids.get(address);
      return accountId === undefined
        ? originalDecode(address)
        : ({ accountId: () => ({ toString: () => accountId }) } as ReturnType<typeof Address.fromBech32>);
    });
    try {
      const { rerender } = render(<ActivityGroupList {...props} entries={firstPage} hasMore />);
      expect(rows()).toHaveLength(firstPage.length);
      expect(decode.mock.calls.slice(firstCall)).toHaveLength(firstPage.length);
      const firstAppendCall = decode.mock.calls.length;

      const nextPage = [entry({ secondaryAddress: existingAddress }), entry({ secondaryAddress: newAddress })];
      rerender(<ActivityGroupList {...props} entries={[...firstPage, ...nextPage]} hasMore={false} />);

      expect(rows()).toHaveLength(counterparties.length);
      const existingGroup = rows().find(row => row.dataset.groupId === existingAddress);
      expect(existingGroup).toHaveAttribute('data-group-count', '2');
      expect(existingGroup).toHaveTextContent('Saved alias');
      expect(rows().find(row => row.dataset.groupId === newAddress)).toHaveAttribute('data-group-count', '1');
      expect(decode.mock.calls.length - firstAppendCall).toBe(1);
      expect(decode).toHaveBeenLastCalledWith(newAddress);
    } finally {
      decode.mockImplementation(originalDecode);
      _resetCanonicalWalletAccountIdsForTest();
    }
  });

  it('spins while the first page is still loading', () => {
    const { container } = renderList([], { initialLoading: true });
    expect(screen.queryByTestId('activity-group-list')).toBeNull();
    expect(container.querySelector('svg')).toBeTruthy();
  });

  it('shows the empty state once the first page has landed with nothing in it', () => {
    renderList([]);
    expect(screen.getByText('noOperationsFound')).toBeTruthy();
    expect(screen.queryByTestId('activity-group-list')).toBeNull();
  });

  it('says a failed read failed, with Retry, instead of showing an empty history', () => {
    const onRetry = jest.fn();
    renderList([], { loadError: true, onRetry });

    const card = screen.getByTestId('history-load-error');
    expect(card).toHaveAttribute('role', 'alert');
    expect(within(card).getByText('tokenActivityLoadError')).toBeTruthy();
    expect(screen.queryByText('noOperationsFound')).toBeNull();
    screen.getByTestId('history-load-retry').click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('lets a failed read outrank one still loading', () => {
    renderList([], { initialLoading: true, loadError: true, onRetry: jest.fn() });
    expect(screen.getByTestId('history-load-error')).toBeTruthy();
  });

  it('keeps the groups it has and says above them that a read failed', () => {
    const onRetry = jest.fn();
    renderList([entry({ secondaryAddress: 'mtst1alice' })], { loadError: true, onRetry });

    const notice = screen.getByTestId('history-load-error-notice');
    expect(notice).toHaveAttribute('role', 'alert');
    expect(
      notice.compareDocumentPosition(screen.getByTestId('activity-group-list')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(rows()).toHaveLength(1);
    within(notice).getByTestId('history-load-retry').click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders one row per group, newest first, each linking to its own page', () => {
    renderList([
      entry({ timestamp: 900, secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 800, txType: 'swap', token: 'MIDEN', requestedToken: 'USDC' }),
      entry({ timestamp: 700, secondaryAddress: 'mtst1alice' })
    ]);

    const listed = rows();
    expect(listed).toHaveLength(2);
    expect(listed[0]).toHaveAttribute('data-group-id', 'mtst1alice');
    expect(listed[0]).toHaveAttribute('href', '/activity/group/address/mtst1alice');
    expect(listed[1]).toHaveAttribute('data-group-kind', 'swap');
    expect(listed[1]).toHaveAttribute('href', '/activity/group/swap');
  });

  it('titles a dApp group with its origin and finds it by the latest transaction contact', () => {
    const origin = 'https://dapp.test:8443';
    renderList([entry({ initiatingDappOrigin: origin, secondaryAddress: 'mtst1alice' })], {
      nameOf: activityCounterpartyNames([{ address: 'mtst1alice', name: 'Alice' }]),
      searchQuery: 'alice'
    });

    const row = screen.getByTestId('activity-group-row');
    expect(row).toHaveAttribute('href', '/activity/group/dapp/https%3A%2F%2Fdapp.test%3A8443');
    expect(row).toHaveAttribute('data-group-kind', 'dapp');
    expect(within(row).getByText(origin)).toBeTruthy();
    expect(within(row).getByText(/Alice/)).toBeTruthy();
  });

  it('finds a dApp group by the contact on its represented claim', () => {
    const initiatingDappOrigin = 'https://dapp.test:8443';
    const senderAddress = 'mtst1xyz';
    renderList([], {
      claims: [
        {
          note: {
            id: 'claim',
            faucetId: 'token-faucet',
            senderAddress,
            amount: '1',
            isBeingClaimed: true,
            type: 'unknown',
            receivedAt: 1_000,
            metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
          },
          status: 'claiming',
          txId: 'consume',
          initiatingDappOrigin
        }
      ],
      nameOf: activityCounterpartyNames([{ address: senderAddress, name: 'Alice' }]),
      searchQuery: 'alice'
    });

    const row = screen.getByTestId('activity-group-row');
    expect(row).toHaveAttribute('data-group-kind', 'dapp');
    expect(within(row).getByText(/Alice/)).toBeTruthy();
  });

  it('labels an untimed-only dApp group with its claim sender contact', () => {
    const aliceClaim = {
      note: {
        id: 'untimed-claim',
        faucetId: 'token-faucet',
        senderAddress: 'mtst1xyz',
        amount: '1',
        isBeingClaimed: true,
        type: 'unknown' as const,
        metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
      },
      status: 'claiming' as const,
      txId: 'consume',
      initiatingDappOrigin: 'https://dapp.test:8443'
    };
    const bobClaim = {
      ...aliceClaim,
      note: { ...aliceClaim.note, id: 'bob-claim', senderAddress: 'mtst1other' },
      txId: 'bob-consume'
    };
    const timedAlice = { ...aliceClaim, note: { ...aliceClaim.note, receivedAt: 1_000 } };
    const nameOf = activityCounterpartyNames([
      { address: 'mtst1xyz', name: 'Alice' },
      { address: 'mtst1other', name: 'Bob' }
    ]);
    const props = { entries: [], nameOf, initialLoading: false, hasMore: false, loadMore: jest.fn() };
    const { rerender } = render(<ActivityGroupList {...props} claims={[aliceClaim]} />);

    expect(screen.getByTestId('activity-group-row')).toHaveTextContent('received · Alice');
    expect(screen.getByTestId('activity-group-row')).not.toHaveTextContent('2 hours');

    rerender(<ActivityGroupList {...props} claims={[aliceClaim, bobClaim]} />);
    expect(screen.getByTestId('activity-group-row')).toHaveTextContent('received · Alice');
    expect(screen.getByTestId('activity-group-row')).not.toHaveTextContent('Bob');

    rerender(<ActivityGroupList {...props} claims={[bobClaim, timedAlice]} />);
    expect(screen.getByTestId('activity-group-row')).toHaveTextContent('received · Alice · 2 hours');
  });

  it('names a known counterparty and ellipsises an unknown address', () => {
    renderList(
      [
        entry({ timestamp: 900, secondaryAddress: 'mtst1aliceaddress0000' }),
        entry({ timestamp: 800, secondaryAddress: 'mtst1strangeraddress0' })
      ],
      { nameOf: address => (address === 'mtst1aliceaddress0000' ? 'Alice' : undefined) }
    );

    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByText('mtst1s…ess0')).toBeTruthy();
  });

  it('titles each category row from the shared label map', () => {
    mockLabels.value = { swap: 'label-swap', faucet: 'label-faucet', guardian: 'label-guardian', other: 'label-other' };
    try {
      renderList(CATEGORY_ENTRIES());

      for (const kind of ['swap', 'faucet', 'guardian', 'other']) {
        expect(screen.getByText(`label-${kind}`)).toBeTruthy();
      }
    } finally {
      mockLabels.value = undefined;
    }
  });

  it('names each category group', () => {
    renderList([
      entry({ timestamp: 900, txType: 'swap' }),
      entry({ timestamp: 800, txType: 'switch-guardian' }),
      entry({
        timestamp: 700,
        txType: 'consume',
        transactionIcon: 'RECEIVE',
        faucetId: FAUCET,
        secondaryAddress: FAUCET
      }),
      entry({ timestamp: 600, txType: 'execute' })
    ]);

    expect(screen.getByText('activityGroupSwaps')).toBeTruthy();
    expect(screen.getByText('activityGroupGuardian')).toBeTruthy();
    expect(screen.getByText('activityGroupFaucet')).toBeTruthy();
    expect(screen.getByText('activityGroupOther')).toBeTruthy();
  });

  it('gives every kind of group the same 40px round mark, tinted by kind', () => {
    renderList([
      entry({ timestamp: 900, secondaryAddress: 'mtst1aliceaddress0000' }),
      entry({ timestamp: 800, txType: 'swap' }),
      entry({ timestamp: 700, txType: 'switch-guardian' }),
      entry({
        timestamp: 600,
        txType: 'consume',
        transactionIcon: 'RECEIVE',
        faucetId: FAUCET,
        secondaryAddress: FAUCET
      }),
      entry({ timestamp: 500, txType: 'execute' })
    ]);

    // The contact keeps its initials avatar; the four category groups each get the circle they
    // were missing, so the title column starts at the same x on every row.
    expect(screen.getAllByTestId('contact-avatar')).toHaveLength(1);
    const marks = screen.getAllByTestId('activity-group-avatar');
    expect(marks.map(mark => mark.getAttribute('data-group-kind'))).toEqual(['swap', 'guardian', 'faucet', 'other']);
    for (const mark of [...marks, ...screen.getAllByTestId('contact-avatar')]) {
      const circle = mark.firstElementChild;
      expect(circle).toHaveClass('rounded-full', 'h-10', 'w-10');
    }
  });

  it('paints each category mark in the colour the flat feed gives that kind of row', () => {
    renderList([
      entry({ timestamp: 900, txType: 'swap' }),
      entry({ timestamp: 800, txType: 'switch-guardian' }),
      entry({
        timestamp: 700,
        txType: 'consume',
        transactionIcon: 'RECEIVE',
        faucetId: FAUCET,
        secondaryAddress: FAUCET
      }),
      entry({ timestamp: 600, txType: 'execute' })
    ]);

    const colorOf = (kind: string) => {
      const mark = screen.getAllByTestId('activity-group-avatar').find(m => m.dataset.groupKind === kind);
      return mark?.firstElementChild?.getAttribute('style');
    };
    expect(colorOf('swap')).toContain('var(--tx-swap)');
    expect(colorOf('faucet')).toContain('var(--tx-faucet)');
    // The slate `HistoryView` already paints a guardian row with (jsdom prints it as rgb).
    expect(colorOf('guardian')).toContain('rgb(119, 116, 135)');
    expect(colorOf('other')).toContain('var(--tx-other)');
  });

  it("reads the latest event and how long ago it was as the row's subtitle", () => {
    renderList([
      entry({ timestamp: 900, message: 'Sent', amount: '1', token: 'MIDEN', secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 100, message: 'Received', amount: '5', token: 'MIDEN', secondaryAddress: 'mtst1alice' })
    ]);

    expect(screen.getByText('Sent 1 MIDEN · 2 hours')).toBeTruthy();
  });

  it('names an asset whose scale is unknown without inventing a number for it', () => {
    renderList([entry({ message: 'Received', token: 'XYZ', secondaryAddress: 'mtst1alice' })]);
    expect(screen.getByText('Received XYZ · 2 hours')).toBeTruthy();
  });

  it('states a swap by its pair and a cancelled row as cancelled', () => {
    renderList([
      entry({ timestamp: 900, txType: 'swap', token: 'MIDEN', requestedToken: 'USDC' }),
      entry({ timestamp: 800, secondaryAddress: 'mtst1alice', isCancelled: true })
    ]);

    expect(screen.getByText('swap MIDEN → USDC · 2 hours')).toBeTruthy();
    expect(screen.getByText('cancelled · 2 hours')).toBeTruthy();
  });

  it('states partial-fill progress beside the swap pair, including zero and below 0.1%', () => {
    for (const percentage of ['40', '0', '<0.1']) {
      const view = renderList([
        entry({
          txType: 'swap',
          token: 'MIDEN',
          requestedToken: 'USDC',
          swapFillProgress: percentage
        })
      ]);

      expect(
        screen.getByText(`swap MIDEN → USDC · amountFilled: swapProgressPercent_${percentage} · 2 hours`)
      ).toBeTruthy();
      view.unmount();
    }
  });

  it('does not show swap progress without both tokens', () => {
    for (const swap of [
      entry({ txType: 'swap', message: 'Swapped', token: 'MIDEN', swapFillProgress: '40' }),
      entry({ txType: 'swap', message: 'Swapped', requestedToken: 'USDC', swapFillProgress: '40' })
    ]) {
      const view = renderList([swap]);

      expect(screen.queryByText(/swapProgressPercent/)).toBeNull();
      view.unmount();
    }
  });

  it('keeps cancelled and unconfirmed swap statuses ahead of fill progress', () => {
    for (const [status, expected] of [
      [{ isCancelled: true }, 'cancelled · 2 hours'],
      [{ isUnconfirmed: true }, 'notConfirmed · 2 hours']
    ] as const) {
      const view = renderList([
        entry({
          txType: 'swap',
          token: 'MIDEN',
          requestedToken: 'USDC',
          swapFillProgress: '40',
          ...status
        })
      ]);

      expect(screen.getByText(expected)).toBeTruthy();
      expect(screen.queryByText(/swapProgressPercent/)).toBeNull();
      view.unmount();
    }
  });

  it('localizes a failed group whose latest message is the English sentinel', () => {
    renderList([entry({ message: 'Transaction failed', secondaryAddress: 'mtst1alice' })]);
    expect(screen.getByText('transactionFailedNotificationTitle · 2 hours')).toBeTruthy();
  });

  it('badges a group that still has something in flight, and counts it', () => {
    renderList([
      entry({ timestamp: 900, type: HistoryEntryType.PendingTransaction, secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 800, secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 700, txType: 'swap' })
    ]);

    const [withPending, settled] = rows();
    expect(withPending).toHaveAttribute('data-group-pending', '1');
    expect(withPending).toHaveAttribute('data-group-count', '2');
    expect(screen.getAllByTestId('activity-group-pending')).toHaveLength(1);
    expect(settled).toHaveAttribute('data-group-pending', '0');
  });

  it('shows a settled count plainly once the history is exhausted', () => {
    renderList([entry({ secondaryAddress: 'mtst1alice' }), entry({ secondaryAddress: 'mtst1alice' })], {
      hasMore: false
    });
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('marks a count as partial while more pages can still arrive', () => {
    renderList([entry({ secondaryAddress: 'mtst1alice' }), entry({ secondaryAddress: 'mtst1alice' })], {
      hasMore: true,
      scrollParentRef: { current: null }
    });
    expect(screen.getByText('2+')).toBeTruthy();
  });

  it('pages the list as the user scrolls when it has a scroll parent', () => {
    const loadMore = jest.fn();
    const parent = document.createElement('div');
    const ref: { current: HTMLDivElement | null } = { current: null };
    renderList([entry({ secondaryAddress: 'mtst1alice' })], { hasMore: true, loadMore, scrollParentRef: ref });
    // Attached after render, as the page's ref is, so a scroll parent read during render comes back null.
    ref.current = parent;

    expect(screen.getByTestId('infinite-scroll')).toHaveAttribute('data-has-more', 'true');
    const scroller = mockScroller.props;
    expect(Object.keys(scroller ?? {}).sort()).toEqual([
      'children',
      'getScrollParent',
      'hasMore',
      'loadMore',
      'useWindow'
    ]);
    expect(scroller?.useWindow).toBe(false);
    expect(scroller?.getScrollParent?.()).toBe(parent);
    expect(loadMore).not.toHaveBeenCalled();
    scroller?.loadMore(2);
    expect(loadMore.mock.calls).toEqual([[2]]);
    expect(within(screen.getByTestId('infinite-scroll')).getAllByTestId('activity-group-row')).toHaveLength(1);
  });

  it('tells the scroller when the history is exhausted', () => {
    renderList([entry({ secondaryAddress: 'mtst1alice' })], {
      hasMore: false,
      scrollParentRef: { current: document.createElement('div') }
    });
    expect(mockScroller.props?.hasMore).toBe(false);
  });

  it('skips the scroller entirely without one', () => {
    renderList([entry({ secondaryAddress: 'mtst1alice' })]);
    expect(screen.queryByTestId('infinite-scroll')).toBeNull();
    expect(screen.getByTestId('activity-group-list')).toBeTruthy();
  });

  it('draws the rows plain on the page, not as a card around the whole list', () => {
    renderList([entry({ secondaryAddress: 'mtst1alice' }), entry({ txType: 'swap' })]);

    const list = screen.getByTestId('activity-group-list');
    // The `plain` surface: rows on the page's own margin, hairlines the full width of it.
    expect(list).toHaveClass('[&>*]:px-0', '[&>*]:before:left-0');
    // None of the boxed surfaces: no rounded corner, no border, no grey fill.
    expect(list).not.toHaveClass('rounded-2xl');
    expect(list).not.toHaveClass('border');
    expect(list).not.toHaveClass('bg-fill');
    expect(list).not.toHaveClass('bg-page');
  });

  describe('search', () => {
    const ALICE = 'mtst1qqqqqqqqqqqqqqqqqqqqqqqqqqqqaaaa';
    const BOB = 'mtst1zzzzzzzzzzzzzzzzzzzzzzzzzzzzbbbb';
    const searchable = () => [
      entry({ timestamp: 900, secondaryAddress: ALICE }),
      entry({ timestamp: 800, secondaryAddress: BOB, token: 'USDC' }),
      entry({ timestamp: 700, txType: 'swap', message: 'Swapped' })
    ];
    const nameOf = (address: string) => (address === ALICE ? 'Alice' : undefined);
    const shownIds = () => rows().map(row => row.getAttribute('data-group-id'));

    it("keeps a group found only by its contact's name", () => {
      renderList(searchable(), { nameOf, searchQuery: ' ALI ' });
      expect(shownIds()).toEqual([ALICE]);
    });

    it('keeps a group found only by its category label', () => {
      renderList(searchable(), { nameOf, searchQuery: 'GroupSwaps' });
      expect(shownIds()).toEqual(['swap']);
    });

    it("keeps a group one of whose entries matches, by the entry's token", () => {
      renderList(searchable(), { nameOf, searchQuery: 'usdc' });
      expect(shownIds()).toEqual([BOB]);
    });

    it('keeps a swap found only by the asset it asks for', () => {
      renderList([...searchable(), entry({ timestamp: 600, txType: 'swap', token: 'MIDEN', requestedToken: 'ETH' })], {
        nameOf,
        searchQuery: 'eth'
      });
      expect(shownIds()).toEqual(['swap']);
    });

    it('keeps an earn-deposit group entry found by localized earnDepositRowTitle rather than legacy lending message', () => {
      const legacyDeposit = entry({ timestamp: 600, txType: 'earn-deposit', message: 'Deposited to lending' });
      const { unmount } = renderList([...searchable(), legacyDeposit], {
        nameOf,
        searchQuery: 'earnDepositRowTitle'
      });
      expect(shownIds()).toEqual(['other']);
      unmount();

      renderList([...searchable(), legacyDeposit], {
        nameOf,
        searchQuery: 'lending'
      });
      expect(screen.queryByTestId('activity-group-row')).toBeNull();
    });

    it('can search older pages when the first page has no matching group', () => {
      const firstPage = searchable();
      const olderMatch = entry({ secondaryAddress: 'mtst1oldercontact', timestamp: 1 });
      const props = {
        nameOf,
        searchQuery: 'oldercontact',
        initialLoading: false,
        loadMore: jest.fn(),
        scrollParentRef: { current: document.createElement('div') }
      };
      const { rerender } = render(<ActivityGroupList {...props} entries={firstPage} hasMore />);

      expect(screen.getByTestId('infinite-scroll')).toHaveAttribute('data-has-more', 'true');
      expect(screen.queryByText('noOperationsFound')).toBeNull();
      mockScroller.props?.loadMore(2);
      expect(props.loadMore).toHaveBeenCalledWith(2);

      rerender(<ActivityGroupList {...props} entries={[...firstPage, olderMatch]} hasMore={false} />);
      expect(screen.getByTestId('activity-group-row')).toHaveAttribute('data-group-id', 'mtst1oldercontact');
    });

    it('shows the empty state when no group matches', () => {
      renderList(searchable(), { nameOf, searchQuery: 'zzzz-nothing' });
      expect(screen.queryByTestId('activity-group-row')).toBeNull();
      expect(screen.getByText('noOperationsFound')).toBeTruthy();
    });
  });
});

describe('recovered and legacy message-less rows', () => {
  it.each([
    ['p2id', 'sent'],
    ['consume_notes', 'received'],
    ['swap', 'guardianHistorySwap'],
    ['bridged_send', 'guardianHistoryBridgeOut'],
    ['earn_deposit', 'guardianHistoryEarnDeposit'],
    ['switch_guardian', 'guardianHistoryGuardianChanged'],
    ['update_procedure_threshold', 'guardianHistoryAccountSecured'],
    ['custom_transaction', 'guardianHistoryExecuted']
  ])('renders a real recovered %s record without a display message', (proposalType, title) => {
    const timestamp = '2026-08-01T00:00:00Z';
    const row = recoveredHistoryRecord(
      'me',
      '0x123',
      'testnet',
      'https://guardian.example',
      {
        nonce: 12,
        status: 'canonical',
        timestamp,
        newCommitment: 'final',
        inputNotes: [],
        outputNotes: [],
        decodeWarnings: []
      },
      {
        accountId: '0x123',
        nonce: 12,
        prevCommitment: 'previous',
        newCommitment: 'final',
        status: { status: 'canonical', timestamp },
        deltaPayload: { txSummary: { data: '' }, signatures: [] },
        metadata: { proposal: { proposalType } }
      }
    );
    expect(row.displayMessage).toBeUndefined();
    renderList([entry({ message: row.displayMessage, guardianRecovered: row.recovered, txType: row.type })]);
    expect(rows()[0]).toHaveTextContent(title);
  });

  it.each([undefined, '', '   '])('uses a known action for a legacy row with message %s', message => {
    renderList([entry({ message, txType: 'send', amount: '1', token: 'MIDEN' })]);
    expect(rows()[0]).toHaveTextContent('sent 1 MIDEN');
  });
});
