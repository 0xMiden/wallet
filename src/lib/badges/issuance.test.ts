import { compareAccountIds } from 'lib/miden/activity/utils';
import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';

import { badgeCandidates } from './evidence';
import { createBadgeIssuer, type BadgeIssuanceSource } from './issuance';
import { readEarnedBadges, type BadgeId } from './types';

let mockBurnerShieldEnabled = true;
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
  isBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));

const CANONICAL_FAUCETS = [
  {
    hex: '0x817edea77acc5d71616e493afecea3',
    bech32: 'mm1azqhah480tx96utpdeyn4lkw5v5fsdmw',
    canonical: '0x817edea77acc5d71616e493afecea3'
  },
  {
    hex: '0x111111111111111111111111111111',
    bech32: 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2v',
    canonical: '0x111111111111111111111111111111'
  }
];

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const actual = jest.requireActual<typeof import('@miden-sdk/miden-sdk/lazy')>('@miden-sdk/miden-sdk/lazy');
  const fromHex = jest.fn((hex: string) => {
    const match = CANONICAL_FAUCETS.find(item => item.hex === hex.toLowerCase());
    if (!match) throw new Error(`invalid hex account id: ${hex}`);
    return { toString: () => match.canonical };
  });
  return {
    ...actual,
    AccountId: Object.assign(actual.AccountId, { fromHex }),
    Address: {
      ...actual.Address,
      fromBech32: jest.fn((address: string): unknown => {
        const match = CANONICAL_FAUCETS.find(item => item.bech32 === address);
        if (match) {
          return {
            accountId: () => ({ toString: () => match.canonical }),
            interface: () => 'BasicWallet',
            toNoteTag: jest.fn()
          };
        }
        return actual.Address.fromBech32(address);
      })
    }
  };
});

jest.mock('lib/miden/activity/utils', () => {
  const actual = jest.requireActual<typeof import('lib/miden/activity/utils')>('lib/miden/activity/utils');
  return { ...actual, compareAccountIds: jest.fn(actual.compareAccountIds) };
});

const hash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const base = (patch: Partial<ITransaction> = {}): ITransaction => ({
  id: 'send',
  type: 'send',
  accountId: 'account-a_tag',
  secondaryAccountId: 'recipient',
  faucetId: 'coin-a',
  amount: 10n,
  status: ITransactionStatus.Completed,
  transactionId: hash(1),
  initiatedAt: 1,
  displayIcon: 'SEND',
  badgeNetwork: 'mainnet',
  submitEvidence: [{ attemptId: 'claim', capturedAt: 1, source: 'stage', transactionId: hash(1), initialNonce: '4' }],
  ...patch
});
const deposit = (phase = 'received') =>
  base({
    id: 'deposit',
    type: 'bridged-receive',
    extraInputs: { phase, provider: 'epoch', midenNoteId: 'note-deposit' }
  });
const depositClaim = () =>
  base({
    id: 'deposit-claim',
    type: 'consume',
    noteIds: ['note-deposit'],
    consumedNotes: [{ id: 'note-deposit', senderAddress: 'bridge', faucetId: 'coin-a', amount: 10n }]
  });
const swap = () =>
  base({ id: 'swap', type: 'swap', extraInputs: { requestedAmount: 100n, requestedFaucetId: 'coin-b', orderId: '7' } });
const fill = (n: number, amount = 50n) =>
  base({
    id: `fill-${n}`,
    type: 'consume',
    transactionId: hash(n + 1),
    submitEvidence: [
      { attemptId: 'claim', capturedAt: 1, source: 'stage', transactionId: hash(n + 1), initialNonce: String(n + 4) }
    ],
    noteIds: [`payback-${n}`],
    faucetId: 'coin-b',
    amount,
    extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'settle' }
  });

// The retry backoff reads the monotonic clock; `later()` moves it past any backoff. The wall clock
// follows it unless a test sets the system time back.
let clock = 1_000_000;
let wallOffset = 0;
const later = () => {
  clock += 60 * 60_000;
};
beforeEach(() => {
  clock = 1_000_000;
  wallOffset = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => clock);
  jest.spyOn(Date, 'now').mockImplementation(() => clock + wallOffset);
});
afterEach(() => jest.restoreAllMocks());

function harness(rows: ITransaction[] = [base()]) {
  let awards: BadgeId[] = [];
  const source: BadgeIssuanceSource = {
    accounts: () => ['account-a', 'account-b'],
    isMainnet: () => true,
    canVerify: jest.fn(() => true),
    readTransactions: jest.fn(async () => rows),
    isCommitted: jest.fn(async () => true),
    isBalanceReflected: jest.fn(() => true),
    isFilledApprovedSwap: jest.fn(async () => true),
    reportVerified: jest.fn(),
    readAwards: jest.fn(async () => awards),
    mergeAwards: jest.fn(async (newAwards, current) => {
      if (current()) awards = readEarnedBadges([...awards, ...newAwards]);
    }),
    reportError: jest.fn()
  };
  return { source, issuer: createBadgeIssuer(source), awards: () => awards };
}

describe('verified wallet-wide badge issuance', () => {
  it('does nothing after stop, including a later timer refresh', async () => {
    const h = harness();
    h.issuer.stop();
    await h.issuer.refresh();
    expect(h.source.readTransactions).not.toHaveBeenCalled();
  });
  it('checks the wallet again immediately before each chain read', async () => {
    const h = harness();
    let reads = 0;
    h.source.accounts = () => (++reads >= 4 ? ['new-wallet'] : ['account-a', 'account-b']);
    await h.issuer.refresh();
    expect(h.source.isCommitted).not.toHaveBeenCalled();
  });
  it('coalesces overlapping DB wake-ups without issuing twice', async () => {
    const h = harness();
    h.source.isCommitted = async () => {
      void h.issuer.refresh();
      return true;
    };
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
    expect(h.source.mergeAwards).toHaveBeenCalledTimes(1);
  });
  it('accepts only known, deduplicated identifiers from persistent storage', () => {
    expect(readEarnedBadges(null)).toEqual([]);
    expect(readEarnedBadges({ badge: 'first-send' })).toEqual([]);
    expect(readEarnedBadges(['first-send', 'first-send', 'unknown', 3])).toEqual(['first-send']);
  });
  it('does not issue when completion is cancelled during confirmation', async () => {
    const h = harness();
    h.source.isCommitted = async () => {
      jest.mocked(h.source.readTransactions).mockResolvedValue([base({ status: ITransactionStatus.Failed })]);
      return true;
    };
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it('does not publish an award on failed persistence, and retries it later', async () => {
    const h = harness();
    jest.mocked(h.source.mergeAwards).mockRejectedValueOnce(new Error('storage unavailable'));
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
  });
  it('waits for actual chain confirmation, even when the local row says Completed', async () => {
    const h = harness();
    jest.mocked(h.source.isCommitted).mockResolvedValueOnce(false);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    later();
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
  });
  it('shares the first award across all wallet accounts and deduplicates replays', async () => {
    const h = harness([base({ accountId: 'account-b' }), base({ id: 'retry', accountId: 'account-b' })]);
    await h.issuer.refresh();
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
    expect(h.source.mergeAwards).toHaveBeenCalledTimes(1);
  });
  it.each([
    ITransactionStatus.Queued,
    ITransactionStatus.GeneratingTransaction,
    ITransactionStatus.Failed,
    ITransactionStatus.Unconfirmed
  ])('does not issue for non-completed status %s', async status => {
    const h = harness([base({ status })]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it.each([undefined, 'testnet', 'devnet', 'localnet'])(
    'does not relabel %s history as Mainnet',
    async badgeNetwork => {
      const h = harness([base({ badgeNetwork })]);
      await h.issuer.refresh();
      expect(h.awards()).toEqual([]);
    }
  );
  it.each<Partial<ITransaction>>([
    { accountId: 'another-wallet' },
    { restoredFromBackup: true },
    { recovered: true },
    { amount: 0n },
    { amount: -1n },
    { transactionId: undefined },
    { transactionId: 'not-a-chain-id' },
    { secondaryAccountId: 'account-a' },
    { secondaryAccountId: 'account-b_tag' },
    { dappOrigins: ['https://app.example'] }
  ])('rejects unsupported send evidence %s', async patch => {
    const h = harness([base(patch)]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it('does no evidence reads on a non-Mainnet runtime', async () => {
    const h = harness();
    h.source.isMainnet = () => false;
    await h.issuer.refresh();
    expect(h.source.readTransactions).not.toHaveBeenCalled();
  });
  it('reuses persistent awards on restart without duplicating a grant', async () => {
    const h = harness();
    await h.issuer.refresh();
    const restarted = createBadgeIssuer(h.source);
    await restarted.refresh();
    expect(h.awards()).toEqual(['first-send']);
    expect(h.source.mergeAwards).toHaveBeenCalledTimes(1);
  });
  it('retries unavailable evidence instead of treating an error as success', async () => {
    const h = harness();
    jest.mocked(h.source.isCommitted).mockRejectedValueOnce(new Error('offline'));
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    expect(h.source.reportError).toHaveBeenCalledTimes(1);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
  });
  it('does not commit an in-flight award after stop', async () => {
    const h = harness();
    h.source.isCommitted = async () => {
      h.issuer.stop();
      return true;
    };
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it('rejects a stale result after a wallet or network switch', async () => {
    const h = harness();
    h.source.isCommitted = async () => {
      h.source.accounts = () => ['new-wallet'];
      return true;
    };
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    const other = harness();
    other.source.isCommitted = async () => {
      other.source.isMainnet = () => false;
      return true;
    };
    await other.issuer.refresh();
    expect(other.awards()).toEqual([]);
  });
  it('stops rescanning transaction blobs once all supported badges are earned', async () => {
    const h = harness();
    h.source.readAwards = async () => ['first-send', 'first-deposit', 'first-swap', 'miniapp-explorer'];
    await h.issuer.refresh();
    expect(h.source.readTransactions).not.toHaveBeenCalled();
  });
  it('makes no deposit candidate from money that comes back from a loan', () => {
    const trip = deposit();
    const borrow = { loanId: 'account-a:0', operationId: 'operation', kind: 'open' };
    const rows = [{ ...trip, extraInputs: { ...trip.extraInputs, borrow } }, depositClaim()];
    expect(badgeCandidates(rows, ['account-a'], ['first-deposit'])).toEqual([]);
  });
  it('builds and verifies candidates only for the badges not yet earned', async () => {
    const rows = [base(), swap(), fill(1, 100n), deposit(), depositClaim()];
    expect(badgeCandidates(rows, ['account-a'], ['first-deposit']).map(candidate => candidate.badge)).toEqual([
      'first-deposit'
    ]);
    const h = harness(rows);
    h.source.readAwards = async () => ['first-send', 'first-swap', 'miniapp-explorer'];
    await h.issuer.refresh();
    expect(h.source.readTransactions).toHaveBeenNthCalledWith(1, ['first-deposit']);
    expect(h.source.isFilledApprovedSwap).not.toHaveBeenCalled();
    expect(h.awards()).toEqual(['first-deposit']);
  });
  it('keeps a committed verdict across passes', async () => {
    const h = harness();
    jest.mocked(h.source.mergeAwards).mockRejectedValueOnce(new Error('storage unavailable'));
    await h.issuer.refresh();
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
    expect(h.source.isCommitted).toHaveBeenCalledTimes(1);
  });
  it('backs off a candidate that failed verification instead of re-checking it on every wake', async () => {
    const h = harness();
    jest.mocked(h.source.isCommitted).mockResolvedValue(false);
    await h.issuer.refresh();
    await h.issuer.refresh();
    expect(h.source.isCommitted).toHaveBeenCalledTimes(1);
    clock += 15_000;
    await h.issuer.refresh();
    expect(h.source.isCommitted).toHaveBeenCalledTimes(2);
    clock += 15_000;
    await h.issuer.refresh();
    expect(h.source.isCommitted).toHaveBeenCalledTimes(2);
    jest.mocked(h.source.isCommitted).mockResolvedValue(true);
    later();
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
  });
  it('checks a backed-off candidate again once its interval has run, even after the system time is set back', async () => {
    const h = harness();
    jest.mocked(h.source.isCommitted).mockResolvedValueOnce(false);
    await h.issuer.refresh();
    clock += 15_000;
    wallOffset = -60 * 60_000;
    await h.issuer.refresh();
    expect(h.source.isCommitted).toHaveBeenCalledTimes(2);
    expect(h.awards()).toEqual(['first-send']);
  });
});

describe('the verdict fuse', () => {
  it('leaves a candidate unchecked while the client is fused and verifies it on the first pass after', async () => {
    const h = harness();
    jest.mocked(h.source.canVerify).mockReturnValue(false);
    await h.issuer.refresh();
    expect(h.source.isCommitted).not.toHaveBeenCalled();
    expect(h.source.readTransactions).not.toHaveBeenCalled();
    jest.mocked(h.source.canVerify).mockReturnValue(true);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
  });
  it('takes no further hold once a fuse lights mid-pass, and does not back the candidate off', async () => {
    const h = harness([swap(), fill(1, 100n)]);
    let lit = false;
    jest.mocked(h.source.canVerify).mockImplementation(() => !lit);
    jest.mocked(h.source.isCommitted).mockImplementationOnce(async () => {
      lit = true;
      return true;
    });
    await h.issuer.refresh();
    expect(h.source.isCommitted).toHaveBeenCalledTimes(1);
    expect(h.source.isFilledApprovedSwap).not.toHaveBeenCalled();
    expect(h.source.reportVerified).toHaveBeenCalledTimes(1);
    lit = false;
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-swap']);
  });
  it('reports success only after a pass whose holds all answered', async () => {
    const h = harness();
    jest.mocked(h.source.isCommitted).mockRejectedValueOnce(new Error('offline'));
    await h.issuer.refresh();
    expect(h.source.reportVerified).not.toHaveBeenCalled();
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-send']);
    expect(h.source.reportVerified).toHaveBeenCalledTimes(1);
    await h.issuer.refresh();
    expect(h.source.reportVerified).toHaveBeenCalledTimes(1);
  });
  it('leaves a candidate whose hold declined unchecked: no backoff, no award and no success', async () => {
    const h = harness();
    jest.mocked(h.source.isCommitted).mockResolvedValue(null);
    await h.issuer.refresh();
    await h.issuer.refresh();
    expect(h.source.isCommitted).toHaveBeenCalledTimes(2);
    expect(h.awards()).toEqual([]);
    expect(h.source.reportVerified).not.toHaveBeenCalled();
  });
});

describe('deposit completion evidence', () => {
  it('keeps a confirmed consume locked until its balance snapshot has landed', async () => {
    const h = harness([deposit(), depositClaim()]);
    jest.mocked(h.source.isBalanceReflected).mockReturnValue(false);
    await h.issuer.refresh();
    expect(h.source.isCommitted).not.toHaveBeenCalled();
    expect(h.awards()).toEqual([]);
    expect(h.source.isBalanceReflected).toHaveBeenCalledWith({
      accountId: 'account-a_tag',
      faucetId: 'coin-a',
      minimumNonce: '5'
    });
    jest.mocked(h.source.isBalanceReflected).mockReturnValue(true);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-deposit']);
  });
  it('rechecks displayed balance evidence after waiting for the storage lock', async () => {
    const h = harness([deposit(), depositClaim()]);
    h.source.mergeAwards = async (_ids, current) => {
      jest.mocked(h.source.isBalanceReflected).mockReturnValue(false);
      expect(current()).toBe(false);
    };
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it.each([
    undefined,
    [],
    [{ attemptId: 'a', capturedAt: 1, source: 'stage' as const, transactionId: hash(1), initialNonce: '-1' }],
    [{ attemptId: 'a', capturedAt: 1, source: 'stage' as const, transactionId: hash(2), initialNonce: '4' }],
    [{ attemptId: 'a', capturedAt: 1, source: 'stage' as const, transactionId: hash(1) }],
    [
      { attemptId: 'a', capturedAt: 1, source: 'stage' as const, transactionId: hash(1), initialNonce: '4' },
      { attemptId: 'b', capturedAt: 1, source: 'stage' as const, transactionId: hash(1), initialNonce: '5' }
    ]
  ])('rejects a claim with missing, unrelated, invalid or conflicting nonce evidence %s', async submitEvidence => {
    const h = harness([deposit(), { ...depositClaim(), submitEvidence }]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it.each(['submitting', 'delivering', 'ready', 'failed'])('does not award for bridge phase %s', async phase => {
    const h = harness([deposit(phase), depositClaim()]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it('requires an exact completed claim of the bridge output before granting First Deposit', async () => {
    const h = harness([deposit()]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    jest.mocked(h.source.readTransactions).mockResolvedValue([deposit(), depositClaim()]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-deposit']);
  });
  it('credits a deposit claimed in a batch whose first note is another asset', async () => {
    const batch: ITransaction = {
      ...depositClaim(),
      faucetId: 'coin-x',
      amount: 1n,
      noteIds: ['note-other', 'note-deposit'],
      consumedNotes: [
        { id: 'note-other', senderAddress: 'someone', faucetId: 'coin-x', amount: 1n },
        { id: 'note-deposit', senderAddress: 'bridge', faucetId: 'coin-a', amount: 10n }
      ],
      assetTotals: [
        { faucetId: 'coin-x', amount: 1n },
        { faucetId: 'coin-a', amount: 10n }
      ]
    };
    const h = harness([deposit(), batch]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-deposit']);
    expect(h.source.isBalanceReflected).toHaveBeenCalledWith({
      accountId: 'account-a_tag',
      faucetId: 'coin-a',
      minimumNonce: '5'
    });
    const legacy = harness([deposit(), { ...batch, assetTotals: undefined }]);
    await legacy.issuer.refresh();
    expect(legacy.awards()).toEqual([]);
  });
  it('matches a deposit to the first of its qualifying claims in history order', () => {
    const claim = (initialNonce: string): ITransaction => ({
      ...depositClaim(),
      id: `claim-${initialNonce}`,
      submitEvidence: [{ attemptId: 'claim', capturedAt: 1, source: 'stage', transactionId: hash(1), initialNonce }]
    });
    const nonces = (rows: ITransaction[]) =>
      badgeCandidates(rows, ['account-a'], ['first-deposit']).map(candidate => candidate.balances?.[0]?.minimumNonce);
    expect(nonces([deposit(), claim('4'), claim('7')])).toEqual(['5']);
    expect(nonces([deposit(), claim('7'), claim('4')])).toEqual(['8']);
    expect(nonces([claim('7'), deposit(), claim('4')])).toEqual(['8']);
  });
  it('builds every deposit claimed in one batch while reading each note a bounded number of times', () => {
    let reads = 0;
    const counted = <T extends object>(value: T): T =>
      new Proxy(value, {
        get: (target, key, receiver) => {
          reads += 1;
          return Reflect.get(target, key, receiver);
        }
      });
    const count = 200;
    const deposits = Array.from({ length: count }, (_, n) =>
      base({
        id: `deposit-${n}`,
        type: 'bridged-receive',
        faucetId: `coin-${n}`,
        extraInputs: { phase: 'received', provider: 'epoch', midenNoteId: `note-${n}` }
      })
    );
    const batch = base({
      id: 'batch-claim',
      type: 'consume',
      consumedNotes: deposits.map((_, n) =>
        counted({ id: `note-${n}`, senderAddress: 'bridge', faucetId: `coin-${n}`, amount: 10n })
      ),
      assetTotals: deposits.map((_, n) => counted({ faucetId: `coin-${n}`, amount: 10n }))
    });
    const rows = [...deposits, batch];
    reads = 0;
    expect(badgeCandidates(rows, ['account-a'], ['first-deposit'])).toEqual(
      deposits.map((_, n) => ({
        badge: 'first-deposit',
        bridgeProvider: 'epoch',
        transactionIds: [hash(1)],
        balances: [{ accountId: 'account-a_tag', faucetId: `coin-${n}`, minimumNonce: '5' }]
      }))
    );
    expect(reads).toBeLessThanOrEqual(4 * (rows.length + count));
  });
  it.each<Partial<ITransaction>>([
    { amount: 9n },
    { accountId: 'account-b' },
    { status: ITransactionStatus.Failed },
    { restoredFromBackup: true },
    { transactionId: hash(9) },
    { consumedNotes: [] }
  ])('does not credit mismatched bridge output %s', async patch => {
    const h = harness([deposit(), { ...depositClaim(), ...patch }]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
});

describe('fully settled swap evidence', () => {
  it('waits for every claimed fill to be reflected in the displayed account balances', async () => {
    const h = harness([swap(), fill(1), fill(2)]);
    jest.mocked(h.source.isBalanceReflected).mockImplementation(requirement => requirement.minimumNonce === '6');
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    jest.mocked(h.source.isBalanceReflected).mockReturnValue(true);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-swap']);
  });
  it.each([
    { requestedAmount: 0n, requestedFaucetId: 'coin-b', orderId: '7' },
    { requestedAmount: 100n, requestedFaucetId: undefined, orderId: '7' },
    { requestedAmount: 100n, requestedFaucetId: 'coin-b' },
    { requestedAmount: 100n, requestedFaucetId: 'coin-b', orderId: '7', reclaimedAt: 9 }
  ])('refuses incomplete or reclaimed order metadata %s', async extraInputs => {
    const h = harness([{ ...swap(), extraInputs }, fill(1), fill(2)]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it('rejects a claim of the wrong asset or one without identifiable notes', () => {
    expect(badgeCandidates([swap(), { ...fill(1, 100n), faucetId: 'wrong' }], ['account-a'])).toEqual([]);
    expect(
      badgeCandidates([swap(), { ...fill(1, 100n), noteIds: undefined, noteId: undefined }], ['account-a'])
    ).toEqual([]);
  });
  it('accepts legacy single-note fields for a new, provenance-stamped settlement', async () => {
    const h = harness([swap(), { ...fill(1, 100n), noteIds: undefined, noteId: 'single-note' }]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-swap']);
  });
  it('does not award for order placement or only a partial payback', async () => {
    for (const rows of [[swap()], [swap(), fill(1)]]) {
      const h = harness(rows);
      await h.issuer.refresh();
      expect(h.awards()).toEqual([]);
    }
  });
  it('requires full claimed output, every claim committed, and an approved fully-filled lineage', async () => {
    const h = harness([swap(), fill(1), fill(2)]);
    jest.mocked(h.source.isCommitted).mockImplementation(async id => id !== hash(3));
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    later();
    jest.mocked(h.source.isCommitted).mockResolvedValue(true);
    jest.mocked(h.source.isFilledApprovedSwap).mockResolvedValueOnce(false);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    later();
    await h.issuer.refresh();
    expect(h.awards()).toEqual(['first-swap']);
  });
  it('compares accounts a bounded number of times per row when no order has a claim', () => {
    const rows = Array.from({ length: 300 }, (_, n) => [
      base({
        id: `swap-${n}`,
        type: 'swap',
        transactionId: hash(1_000 + n),
        extraInputs: { requestedAmount: 100n, requestedFaucetId: 'coin-b', orderId: String(n) }
      }),
      { ...fill(n), extraInputs: { swapOrderTxId: `other-${n}`, swapSettleKind: 'settle' } }
    ]).flat();
    jest.mocked(compareAccountIds).mockClear();
    expect(badgeCandidates(rows, ['account-a', 'account-b'])).toEqual([]);
    expect(jest.mocked(compareAccountIds).mock.calls.length).toBeLessThanOrEqual(4 * rows.length);
  });
  it('does not count overlapping notes or replayed consumes toward a full fill', () => {
    expect(badgeCandidates([swap(), fill(1), { ...fill(2), noteIds: ['payback-1'] }], ['account-a'])).toEqual([]);
    expect(badgeCandidates([swap(), fill(1), { ...fill(2), transactionId: hash(2) }], ['account-a'])).toEqual([]);
  });
  it('does not award cancelled or partially-filled-then-reclaimed orders', async () => {
    const h = harness([
      swap(),
      fill(1),
      fill(2),
      { ...fill(3), extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'reclaim' } }
    ]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
  });
  it('does not award unsupported receive, recovery or un-flagged miniapp events', async () => {
    const unflaggedDelivered: ITransaction[] = [
      base({
        id: 'unflagged-near',
        type: 'bridged-send',
        extraInputs: { provider: 'near-intents', oneClick: { phase: 'delivered' } }
      }),
      base({
        id: 'unflagged-usdcx',
        type: 'bridged-send',
        extraInputs: { provider: 'usdcx', usdcxBurn: { phase: 'confirmed', payout: { transactionHash: '0x1234' } } }
      }),
      base({
        id: 'unflagged-epoch',
        type: 'bridged-send',
        extraInputs: { provider: 'epoch', epochStatus: 'confirmed' }
      }),
      base({
        id: 'unflagged-agglayer',
        type: 'bridged-send',
        extraInputs: { provider: 'agglayer', claimStatus: 'claimed' }
      })
    ];
    const h = harness([
      base({ type: 'consume' }),
      base({ type: 'execute' }),
      base({ type: 'bridged-send' }),
      ...unflaggedDelivered
    ]);
    await h.issuer.refresh();
    expect(h.awards()).toEqual([]);
    expect(badgeCandidates(unflaggedDelivered, ['account-a'], ['miniapp-explorer'])).toEqual([]);
  });

  it('awards miniapp-explorer only for committed Mainnet shield funding rows with confirmed bridge delivery', async () => {
    const deliveredNearIntents = base({
      type: 'bridged-send',
      extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'delivered' } }
    });
    mockBurnerShieldEnabled = false;
    try {
      const disabled = harness([deliveredNearIntents]);
      await disabled.issuer.refresh();
      expect(disabled.awards()).toEqual([]);
      expect(badgeCandidates([deliveredNearIntents], ['account-a'], ['miniapp-explorer'])).toEqual([]);
    } finally {
      mockBurnerShieldEnabled = true;
    }

    const uncommitted = harness([deliveredNearIntents]);
    jest.mocked(uncommitted.source.isCommitted).mockResolvedValue(false);
    await uncommitted.issuer.refresh();
    expect(uncommitted.awards()).toEqual([]);

    const committed = harness([deliveredNearIntents]);
    await committed.issuer.refresh();
    expect(committed.awards()).toEqual(['miniapp-explorer']);

    expect(
      badgeCandidates(
        [
          base({
            id: 'delivered-usdcx',
            type: 'bridged-send',
            extraInputs: {
              provider: 'usdcx',
              shieldFunding: true,
              usdcxBurn: { phase: 'confirmed', payout: { transactionHash: '0x1234' } }
            }
          }),
          base({
            id: 'delivered-usdcx-balance',
            type: 'bridged-send',
            extraInputs: {
              provider: 'usdcx',
              shieldFunding: true,
              usdcxBurn: { phase: 'confirmed', destinationBalanceConfirmed: { balance: '500', blockNumber: '9' } }
            }
          }),
          base({
            id: 'delivered-epoch',
            type: 'bridged-send',
            extraInputs: { provider: 'epoch', shieldFunding: true, epochStatus: 'confirmed' }
          }),
          base({
            id: 'delivered-agglayer',
            type: 'bridged-send',
            extraInputs: { provider: 'agglayer', shieldFunding: true, claimStatus: 'claimed' }
          })
        ],
        ['account-a'],
        ['miniapp-explorer']
      )
    ).toHaveLength(4);

    const rejectedCases: ITransaction[] = [
      base({ id: 'no-provider', type: 'bridged-send', extraInputs: { shieldFunding: true } }),
      base({
        id: 'near-refunded',
        type: 'bridged-send',
        extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'refunded' } }
      }),
      base({
        id: 'near-pending',
        type: 'bridged-send',
        extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'pending-deposit' } }
      }),
      base({
        id: 'near-expired',
        type: 'bridged-send',
        extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'expired' } }
      }),
      base({
        id: 'usdcx-pending',
        type: 'bridged-send',
        extraInputs: { provider: 'usdcx', shieldFunding: true, usdcxBurn: { phase: 'pending' } }
      }),
      base({
        id: 'usdcx-discarded',
        type: 'bridged-send',
        extraInputs: { provider: 'usdcx', shieldFunding: true, usdcxBurn: { phase: 'discarded' } }
      }),
      base({
        id: 'usdcx-burn-confirmed-unpaid',
        type: 'bridged-send',
        extraInputs: { provider: 'usdcx', shieldFunding: true, usdcxBurn: { phase: 'confirmed' } }
      }),
      base({
        id: 'usdcx-withdrawal-created-unpaid',
        type: 'bridged-send',
        extraInputs: {
          provider: 'usdcx',
          shieldFunding: true,
          usdcxBurn: { phase: 'confirmed', withdrawal: { id: 'w1', revision: 1 } }
        }
      }),
      base({
        id: 'usdcx-withdrawal-failed',
        type: 'bridged-send',
        extraInputs: {
          provider: 'usdcx',
          shieldFunding: true,
          usdcxBurn: {
            phase: 'confirmed',
            withdrawal: { status: 'failed' },
            destinationBalanceConfirmed: { balance: '500', blockNumber: '9' }
          }
        }
      }),
      base({
        id: 'usdcx-withdrawal-expired',
        type: 'bridged-send',
        extraInputs: {
          provider: 'usdcx',
          shieldFunding: true,
          usdcxBurn: {
            phase: 'confirmed',
            withdrawal: { status: 'expired' },
            destinationBalanceConfirmed: { balance: '500', blockNumber: '9' }
          }
        }
      }),
      base({
        id: 'epoch-pending',
        type: 'bridged-send',
        extraInputs: { provider: 'epoch', shieldFunding: true, epochStatus: 'pending' }
      }),
      base({
        id: 'epoch-failed',
        type: 'bridged-send',
        extraInputs: { provider: 'epoch', shieldFunding: true, epochStatus: 'failed' }
      }),
      base({
        id: 'epoch-claim-failed',
        type: 'bridged-send',
        extraInputs: { provider: 'epoch', shieldFunding: true, epochStatus: 'confirmed', claimStatus: 'failed' }
      }),
      base({
        id: 'agglayer-ready',
        type: 'bridged-send',
        extraInputs: { provider: 'agglayer', shieldFunding: true, claimStatus: 'ready' }
      }),
      base({
        id: 'agglayer-failed',
        type: 'bridged-send',
        extraInputs: { provider: 'agglayer', shieldFunding: true, claimStatus: 'failed' }
      })
    ];
    expect(badgeCandidates(rejectedCases, ['account-a'], ['miniapp-explorer'])).toEqual([]);
  });

  it('guards mergeAwards ready predicate when burnerShield flips off before commit for miniapp-explorer', async () => {
    const deliveredNearIntents = base({
      type: 'bridged-send',
      extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'delivered' } }
    });
    const h = harness([deliveredNearIntents]);
    let capturedReady: (() => boolean) | undefined;
    jest.mocked(h.source.mergeAwards).mockImplementationOnce(async (_badges, isCurrent) => {
      capturedReady = isCurrent;
      return true;
    });
    await h.issuer.refresh();
    expect(capturedReady).toBeDefined();
    expect(capturedReady!()).toBe(true);
    try {
      mockBurnerShieldEnabled = false;
      expect(capturedReady!()).toBe(false);
    } finally {
      mockBurnerShieldEnabled = true;
    }
  });

  it('matches hex and bech32 equivalent faucet IDs for first-swap and first-deposit evidence while preserving safeguards', () => {
    const hexFaucet = '0x817edea77acc5d71616e493afecea3';
    const bech32Faucet = 'mm1azqhah480tx96utpdeyn4lkw5v5fsdmw';
    const otherBech32Faucet = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2v';

    const hexSwap = {
      ...swap(),
      extraInputs: { requestedAmount: 100n, requestedFaucetId: hexFaucet, orderId: '7' }
    };
    const bech32Fill = { ...fill(1, 100n), faucetId: bech32Faucet };
    expect(badgeCandidates([hexSwap, bech32Fill], ['account-a'], ['first-swap']).map(c => c.badge)).toEqual([
      'first-swap'
    ]);

    const bech32Swap = {
      ...swap(),
      extraInputs: { requestedAmount: 100n, requestedFaucetId: bech32Faucet, orderId: '7' }
    };
    const hexFill = { ...fill(1, 100n), faucetId: hexFaucet };
    expect(badgeCandidates([bech32Swap, hexFill], ['account-a'], ['first-swap']).map(c => c.badge)).toEqual([
      'first-swap'
    ]);

    expect(
      badgeCandidates([hexSwap, { ...fill(1, 100n), faucetId: otherBech32Faucet }], ['account-a'], ['first-swap'])
    ).toEqual([]);
    expect(
      badgeCandidates(
        [
          { ...swap(), extraInputs: { requestedAmount: 100n, requestedFaucetId: '', orderId: '7' } },
          { ...fill(1, 100n), faucetId: '' }
        ],
        ['account-a'],
        ['first-swap']
      )
    ).toEqual([]);

    const hexDeposit = { ...deposit(), faucetId: hexFaucet };
    const bech32DepositClaim = {
      ...depositClaim(),
      faucetId: bech32Faucet,
      consumedNotes: [{ id: 'note-deposit', senderAddress: 'bridge', faucetId: bech32Faucet, amount: 10n }],
      assetTotals: [{ faucetId: bech32Faucet, amount: 10n }]
    };
    expect(
      badgeCandidates([hexDeposit, bech32DepositClaim], ['account-a'], ['first-deposit']).map(c => c.badge)
    ).toEqual(['first-deposit']);
    expect(
      badgeCandidates(
        [hexDeposit, { ...bech32DepositClaim, assetTotals: undefined }],
        ['account-a'],
        ['first-deposit']
      ).map(c => c.badge)
    ).toEqual(['first-deposit']);
  });

  it('forwards extracted transaction, bridgeProvider, and swap witnesses to mergeAwards', async () => {
    const h = harness([base(), deposit(), depositClaim(), swap(), fill(1), fill(2)]);
    await h.issuer.refresh();
    expect(h.source.mergeAwards).toHaveBeenCalledTimes(1);
    const [badges, , witnesses] = jest.mocked(h.source.mergeAwards).mock.calls[0]!;
    expect(badges).toEqual(['first-send', 'first-deposit', 'first-swap']);
    expect(witnesses).toMatchObject({
      'first-send': { transactionIds: [hash(1).slice(2).toLowerCase()] },
      'first-deposit': { transactionIds: [hash(1).slice(2).toLowerCase()], bridgeProvider: 'epoch' },
      'first-swap': {
        transactionIds: [
          hash(1).slice(2).toLowerCase(),
          hash(2).slice(2).toLowerCase(),
          hash(3).slice(2).toLowerCase()
        ],
        swap: { orderId: '7', offeredFaucetId: 'coin-a', requestedFaucetId: 'coin-b' }
      }
    });
  });
});
