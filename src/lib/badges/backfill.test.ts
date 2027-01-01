import { ITransactionStatus, type ITransaction } from 'lib/miden/db/types';

import { backfillWalletBadges, badgesFromHistory, type BadgeBackfillSource } from './backfill';
import { ISSUABLE_BADGES } from './evidence';
import type { BadgeId } from './types';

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

const row = (patch: Partial<ITransaction> = {}): ITransaction => ({
  id: 'send',
  type: 'send',
  accountId: 'account-a_tag',
  secondaryAccountId: 'recipient',
  faucetId: 'coin-a',
  amount: 10n,
  status: ITransactionStatus.Completed,
  initiatedAt: 1,
  displayIcon: 'SEND',
  badgeNetwork: 'mainnet',
  ...patch
});
const swap = () =>
  row({ id: 'swap', type: 'swap', extraInputs: { requestedAmount: 100n, requestedFaucetId: 'coin-b' } });
const claim = (id: string, amount = 100n) =>
  row({
    id,
    type: 'consume',
    amount,
    faucetId: 'coin-b',
    noteIds: [id],
    extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'settle' }
  });
const evaluate = (rows: ITransaction[]) => badgesFromHistory(rows, ['account-a', 'account-b'], ISSUABLE_BADGES);

it('awards a completed send without a chain ID, SDK record, or balance snapshot', () => {
  expect(evaluate([row()])).toEqual(['first-send']);
});

it('requires locally proven network provenance for recovered badge history', () => {
  const recovered = row({
    badgeNetwork: undefined,
    recovered: true,
    restoredFromBackup: true,
    recovery: {
      version: 5,
      network: 'mainnet',
      operators: ['guardian'],
      nonce: 1,
      inputNotes: [],
      outputNotes: [],
      completeness: 'decoded',
      reclaimed: false
    }
  });
  expect(evaluate([recovered])).toEqual([]);
  expect(evaluate([{ ...recovered, recoveredBadgeNetwork: 'mainnet' }])).toEqual(['first-send']);
});

it.each<Partial<ITransaction>>([
  { status: ITransactionStatus.Queued },
  { status: ITransactionStatus.GeneratingTransaction },
  { status: ITransactionStatus.Failed },
  { status: ITransactionStatus.Unconfirmed },
  { badgeNetwork: undefined },
  { badgeNetwork: 'testnet' },
  { accountId: 'another-wallet' },
  { restoredFromBackup: true },
  { amount: 0n },
  { amount: -1n },
  { secondaryAccountId: undefined },
  { secondaryAccountId: 'account-b_tag' },
  { dappOrigins: ['https://app.example'] }
])('does not award an ineligible send: %s', patch => {
  expect(evaluate([row(patch)])).toEqual([]);
});

it.each(['submitting', 'delivering', 'ready', 'failed', undefined])(
  'does not treat a Completed bridge tracking row in phase %s as a deposit',
  phase => {
    expect(evaluate([row({ type: 'bridged-receive', extraInputs: { phase } })])).toEqual([]);
  }
);

it('awards a received deposit without claim links or submission nonce evidence', () => {
  expect(evaluate([row({ type: 'bridged-receive', extraInputs: { phase: 'received' } })])).toEqual(['first-deposit']);
  expect(evaluate([row({ type: 'bridged-receive', extraInputs: { phase: 'received', provider: 'epoch' } })])).toEqual([
    'first-deposit'
  ]);
});

it('does not treat money that comes back from a loan as a deposit', () => {
  const borrow = { loanId: 'account-a:0', operationId: 'operation', kind: 'open' };
  const trip = row({ type: 'bridged-receive', extraInputs: { phase: 'received', provider: 'usdcx', borrow } });
  expect(evaluate([trip])).toEqual([]);
});

it('does not treat a NEAR Intents deposit receipt as a Stage-1 first-deposit badge', () => {
  expect(
    evaluate([row({ type: 'bridged-receive', extraInputs: { phase: 'received', provider: 'near-intents' } })])
  ).toEqual([]);
});

it('waits for the requested swap amount and combines distinct completed claims', () => {
  expect(evaluate([swap()])).toEqual([]);
  expect(evaluate([swap(), claim('a', 50n)])).toEqual([]);
  expect(evaluate([swap(), claim('a', 50n), claim('b', 50n)])).toEqual(['first-swap']);
});

it('does not count duplicate notes, incomplete claims, another account, or another token', () => {
  const first = claim('a', 50n);
  expect(evaluate([swap(), first, { ...first, id: 'duplicate' }])).toEqual([]);
  expect(evaluate([swap(), { ...claim('a'), noteIds: ['a', 'a'] }])).toEqual([]);
  expect(evaluate([swap(), { ...claim('a'), noteIds: undefined }])).toEqual([]);
  expect(evaluate([swap(), { ...claim('a'), status: ITransactionStatus.Failed }])).toEqual([]);
  expect(evaluate([swap(), { ...claim('a'), accountId: 'account-b' }])).toEqual([]);
  expect(evaluate([swap(), { ...claim('a'), faucetId: 'coin-c' }])).toEqual([]);
});

it('does not award reclaimed swaps or unavailable tasks', () => {
  expect(evaluate([{ ...swap(), extraInputs: { ...swap().extraInputs, reclaimedAt: 5 } }, claim('a')])).toEqual([]);
  const reclaim = { ...claim('reclaim'), extraInputs: { swapOrderTxId: 'swap', swapSettleKind: 'reclaim' } };
  expect(evaluate([swap(), claim('a'), reclaim])).toEqual([]);
  expect(badgesFromHistory([row()], ['account-a'], ['first-receive', 'recovery-checked', 'miniapp-explorer'])).toEqual(
    []
  );
  expect(
    badgesFromHistory(
      [
        row({
          type: 'bridged-send',
          extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'delivered' } }
        })
      ],
      ['account-a'],
      ['miniapp-explorer']
    )
  ).toEqual(['miniapp-explorer']);
  expect(
    badgesFromHistory(
      [
        row({
          id: 'usdcx-ok',
          type: 'bridged-send',
          extraInputs: {
            provider: 'usdcx',
            shieldFunding: true,
            usdcxBurn: { phase: 'confirmed', payout: { transactionHash: '0x1234' } }
          }
        })
      ],
      ['account-a'],
      ['miniapp-explorer']
    )
  ).toEqual(['miniapp-explorer']);
  expect(
    badgesFromHistory(
      [
        row({
          id: 'usdcx-balance-ok',
          type: 'bridged-send',
          extraInputs: {
            provider: 'usdcx',
            shieldFunding: true,
            usdcxBurn: { phase: 'confirmed', destinationBalanceConfirmed: { balance: '500', blockNumber: '9' } }
          }
        })
      ],
      ['account-a'],
      ['miniapp-explorer']
    )
  ).toEqual(['miniapp-explorer']);
  expect(
    badgesFromHistory(
      [
        row({ id: 'missing-provider', type: 'bridged-send', extraInputs: { shieldFunding: true } }),
        row({
          id: 'unflagged-near',
          type: 'bridged-send',
          extraInputs: { provider: 'near-intents', oneClick: { phase: 'delivered' } }
        }),
        row({
          id: 'unflagged-usdcx',
          type: 'bridged-send',
          extraInputs: { provider: 'usdcx', usdcxBurn: { phase: 'confirmed', payout: { transactionHash: '0x1234' } } }
        }),
        row({
          id: 'unflagged-epoch',
          type: 'bridged-send',
          extraInputs: { provider: 'epoch', epochStatus: 'confirmed' }
        }),
        row({
          id: 'unflagged-agglayer',
          type: 'bridged-send',
          extraInputs: { provider: 'agglayer', claimStatus: 'claimed' }
        }),
        row({
          id: 'near-refunded',
          type: 'bridged-send',
          extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'refunded' } }
        }),
        row({
          id: 'usdcx-burn-confirmed-unpaid',
          type: 'bridged-send',
          extraInputs: { provider: 'usdcx', shieldFunding: true, usdcxBurn: { phase: 'confirmed' } }
        }),
        row({
          id: 'usdcx-failed',
          type: 'bridged-send',
          extraInputs: {
            provider: 'usdcx',
            shieldFunding: true,
            usdcxBurn: { phase: 'confirmed', withdrawal: { status: 'failed' } }
          }
        }),
        row({
          id: 'usdcx-expired',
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
        row({
          id: 'epoch-failed',
          type: 'bridged-send',
          extraInputs: { provider: 'epoch', shieldFunding: true, epochStatus: 'failed' }
        }),
        row({
          id: 'agglayer-pending',
          type: 'bridged-send',
          extraInputs: { provider: 'agglayer', shieldFunding: true, claimStatus: 'pending' }
        })
      ],
      ['account-a'],
      ['miniapp-explorer']
    )
  ).toEqual([]);
});

function source(earned: BadgeId[] = []): BadgeBackfillSource {
  return {
    readAwards: jest.fn(async () => earned),
    readTransactions: jest.fn(async () => [row()]),
    accounts: ['account-a'],
    isCurrent: jest.fn(() => true),
    mergeAwards: jest.fn(async () => {})
  };
}

it('reads saved awards before history and queries only missing tasks', async () => {
  mockBurnerShieldEnabled = true;
  const testSource = source(['first-deposit']);
  testSource.readTransactions = jest.fn(async wanted => {
    expect(testSource.readAwards).toHaveBeenCalledTimes(1);
    expect(wanted).toEqual(['first-send', 'first-swap', 'miniapp-explorer']);
    return [row()];
  });
  await backfillWalletBadges(testSource);
  expect(testSource.mergeAwards).toHaveBeenCalledWith(['first-send'], testSource.isCurrent);
});

it('omits miniapp-explorer from backfill when burnerShield is disabled', async () => {
  mockBurnerShieldEnabled = false;
  try {
    expect(
      badgesFromHistory(
        [
          row({
            type: 'bridged-send',
            extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'delivered' } }
          })
        ],
        ['account-a'],
        ['miniapp-explorer']
      )
    ).toEqual([]);
    const testSource = source(['first-deposit']);
    testSource.readTransactions = jest.fn(async wanted => {
      expect(wanted).toEqual(['first-send', 'first-swap']);
      return [row()];
    });
    await backfillWalletBadges(testSource);
    expect(testSource.readTransactions).toHaveBeenCalledTimes(1);
  } finally {
    mockBurnerShieldEnabled = true;
  }
});

it('guards mergeAwards predicate when burnerShield flips off before commit for miniapp-explorer', async () => {
  mockBurnerShieldEnabled = true;
  const testSource = source(['first-send', 'first-deposit', 'first-swap']);
  testSource.readTransactions = jest.fn(async () => [
    row({
      type: 'bridged-send',
      extraInputs: { provider: 'near-intents', shieldFunding: true, oneClick: { phase: 'delivered' } }
    })
  ]);
  await backfillWalletBadges(testSource);
  expect(testSource.mergeAwards).toHaveBeenCalledTimes(1);
  const [, predicate] = jest.mocked(testSource.mergeAwards).mock.calls[0]!;
  expect(predicate()).toBe(true);
  try {
    mockBurnerShieldEnabled = false;
    expect(predicate()).toBe(false);
  } finally {
    mockBurnerShieldEnabled = true;
  }
});

it('does not scan history when all available awards are saved', async () => {
  const testSource = source([...ISSUABLE_BADGES]);
  await backfillWalletBadges(testSource);
  expect(testSource.readTransactions).not.toHaveBeenCalled();
  expect(testSource.mergeAwards).not.toHaveBeenCalled();
});

it('does not scan on another network or after page close', async () => {
  const testSource = source();
  testSource.isCurrent = () => false;
  await backfillWalletBadges(testSource);
  expect(testSource.readAwards).toHaveBeenCalledTimes(1);
  expect(testSource.readTransactions).not.toHaveBeenCalled();
});

it('does not save an award if the page closes during the history read', async () => {
  const testSource = source();
  testSource.readTransactions = async () => {
    testSource.isCurrent = () => false;
    return [row()];
  };
  await backfillWalletBadges(testSource);
  expect(testSource.mergeAwards).not.toHaveBeenCalled();
});

it('awards first-swap across hex and bech32 equivalent faucet IDs while preserving empty, different-faucet, and recovery safeguards', () => {
  const hexFaucet = '0x817edea77acc5d71616e493afecea3';
  const bech32Faucet = 'mm1azqhah480tx96utpdeyn4lkw5v5fsdmw';
  const otherBech32Faucet = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2v';

  const hexOrder = row({
    id: 'swap',
    type: 'swap',
    extraInputs: { requestedAmount: 100n, requestedFaucetId: hexFaucet }
  });
  const bech32Settle = { ...claim('a', 100n), faucetId: bech32Faucet };
  expect(badgesFromHistory([hexOrder, bech32Settle], ['account-a'], ['first-swap'])).toEqual(['first-swap']);

  const bech32Order = row({
    id: 'swap',
    type: 'swap',
    extraInputs: { requestedAmount: 100n, requestedFaucetId: bech32Faucet }
  });
  const hexSettle = { ...claim('a', 100n), faucetId: hexFaucet };
  expect(badgesFromHistory([bech32Order, hexSettle], ['account-a'], ['first-swap'])).toEqual(['first-swap']);

  expect(
    badgesFromHistory([hexOrder, { ...claim('a', 100n), faucetId: otherBech32Faucet }], ['account-a'], ['first-swap'])
  ).toEqual([]);
  expect(
    badgesFromHistory(
      [
        row({ id: 'swap', type: 'swap', extraInputs: { requestedAmount: 100n, requestedFaucetId: '' } }),
        { ...claim('a', 100n), faucetId: '' }
      ],
      ['account-a'],
      ['first-swap']
    )
  ).toEqual([]);
  expect(
    badgesFromHistory(
      [hexOrder, { ...bech32Settle, recovered: true, badgeNetwork: undefined, recoveredBadgeNetwork: 'testnet' }],
      ['account-a'],
      ['first-swap']
    )
  ).toEqual([]);
});

it('extracts optional historical witnesses and forwards them to mergeAwards when tx hashes exist', async () => {
  const txHash = '0x' + '9'.repeat(64);
  const testSource = source(['first-deposit']);
  testSource.readTransactions = jest.fn(async () => [
    row({ id: 'send-no-hash', transactionId: undefined }),
    row({ transactionId: txHash })
  ]);
  await backfillWalletBadges(testSource);
  expect(testSource.mergeAwards).toHaveBeenCalledWith(['first-send'], testSource.isCurrent, {
    'first-send': { transactionIds: ['9'.repeat(64)], verifiedAt: expect.any(Number) }
  });
});

it('recognizes all BADGE_BRIDGE_PROVIDERS for first-deposit backfill', () => {
  expect(
    evaluate([row({ type: 'bridged-receive', extraInputs: { phase: 'received', provider: 'agglayer' } })])
  ).toEqual(['first-deposit']);
  expect(evaluate([row({ type: 'bridged-receive', extraInputs: { phase: 'received', provider: 'usdcx' } })])).toEqual([
    'first-deposit'
  ]);
});
