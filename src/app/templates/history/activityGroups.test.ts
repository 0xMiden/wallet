import { ICON_BY_TYPE, ITransactionType } from 'lib/miden/db/types';
import { canonicalWalletAccountId } from 'lib/miden/sdk/helpers';

import {
  ActivityCategory,
  ActivityKeyMemory,
  activityCategoryOf,
  activityClaimGroupKeyOf,
  activityClaimMatcher,
  activityCounterpartyNames,
  activityGroupKeyOf,
  activityGroupMatcher,
  activityGroupPath,
  groupActivityEntries,
  isActivityGroupKind,
  isFaucetClaimNote,
  isPendingActivityEntry
} from './activityGroups';
import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';

jest.mock('lib/miden/sdk/helpers', () => {
  const actual = jest.requireActual<typeof import('lib/miden/sdk/helpers')>('lib/miden/sdk/helpers');
  return { ...actual, canonicalWalletAccountId: jest.fn(actual.canonicalWalletAccountId) };
});

const FAUCET = 'miden-native-faucet';

// `isFaucetRequest` reads the chain's native asset id synchronously; nothing else in this module
// touches the chain.
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: () => FAUCET
}));
// The effective network: Testnet unless a case puts the wallet on Mainnet, which has no faucet.
let mockWalletNetwork = 'testnet';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => mockWalletNetwork
}));
afterEach(() => {
  mockWalletNetwork = 'testnet';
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

describe('verified dApp grouping', () => {
  it.each(['claiming', 'failed'] as const)(
    'keeps a represented %s consume in the same dApp group as its transaction',
    status => {
      const initiatingDappOrigin = 'https://example.test:8443';
      const note = {
        id: 'note',
        faucetId: FAUCET,
        senderAddress: 'mtst1alice',
        amount: '1',
        isBeingClaimed: status === 'claiming',
        type: 'unknown' as const,
        metadata: { name: 'Token', symbol: 'TOK', decimals: 6 }
      };
      const claim = { note, status, txId: 'consume', initiatingDappOrigin };
      const manualClaim = { note: { ...note, id: 'manual-note' }, status, txId: 'manual-consume' };
      const claims = [claim, manualClaim];
      const groups = groupActivityEntries([], () => 'Alice', claims);
      expect(groups.map(({ kind, id, claims }) => [kind, id, claims.length])).toEqual([
        ['dapp', initiatingDappOrigin, 1],
        ['address', note.senderAddress, 1]
      ]);
      expect(claims.filter(activityClaimMatcher('dapp', initiatingDappOrigin))).toEqual([claim]);
      expect(claims.filter(activityClaimMatcher('address', note.senderAddress))).toEqual([manualClaim]);
    }
  );

  it('groups once by exact initiating origin without grouping legacy or wait-result grant rows there', () => {
    const origin = 'https://example.test:8443';
    const counterparty = { secondaryAddress: 'mtst1alice' };
    const initiated = { ...entry(counterparty), initiatingDappOrigin: origin };
    const sameHostDifferentPort = { ...entry(counterparty), initiatingDappOrigin: 'https://example.test' };
    const grantOnly = { ...entry(counterparty), dappOrigins: [origin] };
    const legacy = entry(counterparty);
    const groups = groupActivityEntries([initiated, sameHostDifferentPort, grantOnly, legacy], () => 'Alice');

    expect(groups.map(({ kind, id, entries }) => ({ kind, id, keys: entries.map(row => row.key) }))).toEqual([
      { kind: 'dapp', id: 'https://example.test', keys: [sameHostDifferentPort.key] },
      { kind: 'dapp', id: origin, keys: [initiated.key] },
      { kind: 'address', id: 'mtst1alice', keys: [grantOnly.key, legacy.key] }
    ]);
    const dapp = groups[1]!;
    expect(activityGroupPath(dapp)).toBe('/activity/group/dapp/https%3A%2F%2Fexample.test%3A8443');
    expect(
      [initiated, sameHostDifferentPort, grantOnly, legacy].filter(activityGroupMatcher(dapp.kind, dapp.id))
    ).toEqual([initiated]);
  });
});

describe('activityGroupKeyOf', () => {
  it('keys a send and a receive by their counterparty', () => {
    expect(activityGroupKeyOf(entry({ txType: 'send', secondaryAddress: 'mtst1alice' }))).toEqual({
      kind: 'address',
      id: 'mtst1alice'
    });
    expect(activityGroupKeyOf(entry({ txType: 'consume', secondaryAddress: 'mtst1bob' }))).toEqual({
      kind: 'address',
      id: 'mtst1bob'
    });
  });

  it('keys every swap into one group, whatever the pair', () => {
    const usdc = activityGroupKeyOf(entry({ txType: 'swap', token: 'MIDEN', requestedToken: 'USDC' }));
    const eth = activityGroupKeyOf(entry({ txType: 'swap', token: 'USDC', requestedToken: 'ETH' }));
    expect(usdc).toEqual({ kind: 'swap', id: 'swap' });
    expect(eth).toEqual(usdc);
  });

  it('keys a faucet claim as faucet rather than as its faucet address', () => {
    const faucetClaim = entry({
      txType: 'consume',
      transactionIcon: 'RECEIVE',
      faucetId: FAUCET,
      secondaryAddress: FAUCET
    });
    expect(activityGroupKeyOf(faucetClaim)).toEqual({ kind: 'faucet', id: 'faucet' });
  });

  // A queued or processing claim's entry is built from the transaction row, which has no icon.
  it('keeps a faucet claim in the faucet group while it is queued, processing and completed', () => {
    const claim = { txType: 'consume' as const, faucetId: FAUCET, secondaryAddress: FAUCET };
    for (const type of [HistoryEntryType.PendingTransaction, HistoryEntryType.ProcessingTransaction]) {
      expect(activityGroupKeyOf(entry({ ...claim, type }))).toEqual({ kind: 'faucet', id: 'faucet' });
    }
    expect(activityGroupKeyOf(entry({ ...claim, transactionIcon: 'RECEIVE' }))).toEqual({
      kind: 'faucet',
      id: 'faucet'
    });
  });

  it('keeps a pending send to the faucet address out of the faucet group', () => {
    expect(
      activityGroupKeyOf(
        entry({
          type: HistoryEntryType.PendingTransaction,
          txType: 'send',
          faucetId: FAUCET,
          secondaryAddress: FAUCET
        })
      )
    ).toEqual({ kind: 'address', id: FAUCET });
  });

  it('keys both guardian operations into the system group', () => {
    expect(activityGroupKeyOf(entry({ txType: 'switch-guardian' }))).toEqual({ kind: 'guardian', id: 'guardian' });
    expect(activityGroupKeyOf(entry({ txType: 'replace-hot-key' }))).toEqual({ kind: 'guardian', id: 'guardian' });
  });

  it('keeps a guardian switch out of the address group even though it carries one', () => {
    expect(activityGroupKeyOf(entry({ txType: 'switch-guardian', secondaryAddress: 'mtst1guardian' })).kind).toBe(
      'guardian'
    );
  });

  it('falls back to `other` for an entry with no counterparty at all', () => {
    expect(activityGroupKeyOf(entry({ txType: 'execute' }))).toEqual({ kind: 'other', id: 'other' });
    expect(activityGroupKeyOf(entry({ txType: 'send', secondaryAddress: '   ' }))).toEqual({
      kind: 'other',
      id: 'other'
    });
  });
});

describe('groupActivityEntries', () => {
  it('returns one group per counterparty or category, with its count', () => {
    const groups = groupActivityEntries([
      entry({ timestamp: 500, secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 400, txType: 'consume', secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 300, txType: 'swap' })
    ]);

    expect(groups.map(g => [g.kind, g.id, g.count])).toEqual([
      ['address', 'mtst1alice', 2],
      ['swap', 'swap', 1]
    ]);
  });

  it('preserves unrecognized hexadecimal references without decoding them', () => {
    const parseHex = jest.mocked(canonicalWalletAccountId);
    const callsBefore = parseHex.mock.calls.length;
    const groups = groupActivityEntries([
      entry({ secondaryAddress: '0xABCD' }),
      entry({ secondaryAddress: '0xabcd' }),
      entry({ secondaryAddress: '0xABCD_tag' })
    ]);
    expect(groups.map(({ id, count }) => [id, count])).toEqual([
      ['0xABCD', 2],
      ['0xABCD_tag', 1]
    ]);
    expect(parseHex.mock.calls).toHaveLength(callsBefore);
  });

  it('sorts the groups by their latest entry, newest first', () => {
    const groups = groupActivityEntries([
      entry({ timestamp: 100, secondaryAddress: 'mtst1old' }),
      entry({ timestamp: 900, txType: 'swap' }),
      entry({ timestamp: 500, secondaryAddress: 'mtst1mid' })
    ]);

    expect(groups.map(g => g.id)).toEqual(['swap', 'mtst1mid', 'mtst1old']);
  });

  it('breaks a tie on the latest timestamp by id, so a lap that loads nothing new never reshuffles', () => {
    const groups = groupActivityEntries([
      entry({ timestamp: 100, secondaryAddress: 'mtst1zed' }),
      entry({ timestamp: 100, secondaryAddress: 'mtst1amy' })
    ]);

    expect(groups.map(g => g.id)).toEqual(['mtst1amy', 'mtst1zed']);
  });

  it("names the latest entry as the group's own, not whichever arrived last", () => {
    const newest = entry({ timestamp: 900, message: 'Sent', secondaryAddress: 'mtst1alice' });
    const groups = groupActivityEntries([
      newest,
      entry({ timestamp: 100, message: 'Received', secondaryAddress: 'mtst1alice' })
    ]);

    expect(groups[0]?.latest).toBe(newest);
    expect(groups[0]?.latestTimestamp).toBe(900);
  });

  it('keeps the feed order inside a group, so the first entry at one timestamp stays newest', () => {
    const first = entry({ timestamp: 100, message: 'Sent', secondaryAddress: 'mtst1alice' });
    const second = entry({ timestamp: 100, message: 'Received', secondaryAddress: 'mtst1alice' });
    const groups = groupActivityEntries([first, second]);

    expect(groups[0]?.entries).toEqual([first, second]);
    expect(groups[0]?.latest).toBe(first);
  });

  it('counts the in-flight rows rather than hiding them', () => {
    const groups = groupActivityEntries([
      entry({ timestamp: 900, type: HistoryEntryType.PendingTransaction, secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 800, type: HistoryEntryType.ProcessingTransaction, secondaryAddress: 'mtst1alice' }),
      entry({ timestamp: 700, secondaryAddress: 'mtst1alice' })
    ]);

    expect(groups[0]?.count).toBe(3);
    expect(groups[0]?.pendingCount).toBe(2);
  });

  it('reports no pending badge for a group that has settled', () => {
    const groups = groupActivityEntries([entry({ secondaryAddress: 'mtst1alice' })]);
    expect(groups[0]?.pendingCount).toBe(0);
  });

  it('names a counterparty that matches a contact and leaves an unknown address unnamed', () => {
    const groups = groupActivityEntries(
      [
        entry({ timestamp: 900, secondaryAddress: 'mtst1alice' }),
        entry({ timestamp: 800, secondaryAddress: '0xf00d' })
      ],
      address => (address === 'mtst1alice' ? 'Alice' : undefined)
    );

    expect(groups.map(g => [g.id, g.name])).toEqual([
      ['mtst1alice', 'Alice'],
      ['0xf00d', undefined]
    ]);
  });

  it('never names a category group', () => {
    const groups = groupActivityEntries([entry({ txType: 'swap' })], () => 'Should not be used');
    expect(groups[0]?.name).toBeUndefined();
  });

  it('treats two spellings of one `0x` address as one counterparty', () => {
    const groups = groupActivityEntries([
      entry({ timestamp: 900, secondaryAddress: '0xABCD' }),
      entry({ timestamp: 800, secondaryAddress: '0xabcd' })
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.count).toBe(2);
    // The first spelling seen wins the id, so the row reads as the newest entry wrote it.
    expect(groups[0]?.id).toBe('0xABCD');
  });

  it('sorts a group whose entries carry no usable timestamp last instead of first', () => {
    const groups = groupActivityEntries([
      entry({ timestamp: Number.NaN, secondaryAddress: 'mtst1broken' }),
      entry({ timestamp: 10, secondaryAddress: 'mtst1fine' })
    ]);

    expect(groups.map(g => g.id)).toEqual(['mtst1fine', 'mtst1broken']);
    expect(groups[1]?.latestTimestamp).toBe(-Infinity);
    // The row is still listed and still has an entry to describe itself with.
    expect(groups[1]?.latest).toBeDefined();
  });

  it('groups nothing into nothing', () => {
    expect(groupActivityEntries([])).toEqual([]);
  });
});

describe('isPendingActivityEntry', () => {
  it.each([
    [HistoryEntryType.PendingTransaction, true],
    [HistoryEntryType.ProcessingTransaction, true],
    [HistoryEntryType.CompletedTransaction, false]
  ])('reads %s as pending: %s', (type, expected) => {
    expect(isPendingActivityEntry(entry({ type }))).toBe(expected);
  });
});

describe('activityGroupMatcher', () => {
  it('keeps only the named counterparty, whatever the case of the address', () => {
    const matches = activityGroupMatcher('address', '0xABCD');

    expect(matches(entry({ secondaryAddress: '0xabcd' }))).toBe(true);
    expect(matches(entry({ secondaryAddress: '0xbeef' }))).toBe(false);
    expect(matches(entry({ txType: 'swap' }))).toBe(false);
  });

  it('keeps every entry of a category group', () => {
    const matches = activityGroupMatcher('swap');

    expect(matches(entry({ txType: 'swap' }))).toBe(true);
    expect(matches(entry({ secondaryAddress: 'mtst1alice' }))).toBe(false);
  });

  it('matches both guardian operations', () => {
    const matches = activityGroupMatcher('guardian');

    expect(matches(entry({ txType: 'switch-guardian' }))).toBe(true);
    expect(matches(entry({ txType: 'replace-hot-key' }))).toBe(true);
  });

  it('keeps case-distinct valid Base58 Solana counterparties separate', () => {
    const solLowerJ = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const solUpperJ = 'EPJFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const nameOf = activityCounterpartyNames([
      { address: solLowerJ, name: 'Sol One' },
      { address: solUpperJ, name: 'Sol Two' }
    ]);
    const activityKeys: ActivityKeyMemory = new Map();
    const groups = groupActivityEntries(
      [entry({ timestamp: 900, secondaryAddress: solLowerJ }), entry({ timestamp: 800, secondaryAddress: solUpperJ })],
      nameOf,
      [],
      activityKeys
    );

    expect(groups.map(g => [g.id, g.count, g.name])).toEqual([
      [solLowerJ, 1, 'Sol One'],
      [solUpperJ, 1, 'Sol Two']
    ]);
    expect(
      [entry({ secondaryAddress: solLowerJ }), entry({ secondaryAddress: solUpperJ })].filter(
        activityGroupMatcher('address', solLowerJ, activityKeys)
      )
    ).toHaveLength(1);
  });

  it('merges tagged and bare Miden counterparties on pre-WASM fallback without caching non-hex keys', () => {
    const parseHex = jest.mocked(canonicalWalletAccountId);
    const tagged = 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5_qruqqypuyph';
    const bare = 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5';
    const hexKey = '0x' + 'ab'.repeat(15);
    const activityKeys: ActivityKeyMemory = new Map();

    try {
      parseHex.mockImplementation(id => id.split('_')[0] ?? id);
      const nameOfPreWasm = activityCounterpartyNames([{ address: tagged, name: 'Alice' }]);
      const preWasmGroups = groupActivityEntries(
        [entry({ timestamp: 900, secondaryAddress: tagged }), entry({ timestamp: 800, secondaryAddress: bare })],
        nameOfPreWasm,
        [],
        activityKeys
      );

      expect(preWasmGroups).toHaveLength(1);
      expect(preWasmGroups[0]?.count).toBe(2);
      expect(preWasmGroups[0]?.name).toBe('Alice');
      expect(activityKeys.size).toBe(0);

      parseHex.mockImplementation(() => hexKey);
      const nameOfReady = activityCounterpartyNames([{ address: tagged, name: 'Alice' }]);
      const readyGroups = groupActivityEntries(
        [entry({ timestamp: 900, secondaryAddress: tagged })],
        nameOfReady,
        [],
        activityKeys
      );

      expect(readyGroups[0]?.name).toBe('Alice');
      expect(activityKeys.get(tagged)).toBe(hexKey);
    } finally {
      const actual = jest.requireActual<typeof import('lib/miden/sdk/helpers')>('lib/miden/sdk/helpers');
      parseHex.mockImplementation(actual.canonicalWalletAccountId);
    }
  });

  it('keeps distinct tag-only addresses in separate groups and avoids mislabeling across tags', () => {
    const nameOf = activityCounterpartyNames([
      { address: '_tag1', name: 'TagOne' },
      { address: '   ', name: 'BlankName' }
    ]);
    const groups = groupActivityEntries(
      [entry({ timestamp: 900, secondaryAddress: '_tag1' }), entry({ timestamp: 800, secondaryAddress: '_tag2' })],
      nameOf
    );

    expect(groups.map(g => [g.id, g.count, g.name])).toEqual([
      ['_tag1', 1, 'TagOne'],
      ['_tag2', 1, undefined]
    ]);
    expect(
      [entry({ secondaryAddress: '_tag1' }), entry({ secondaryAddress: '_tag2' })].filter(
        activityGroupMatcher('address', '_tag1')
      )
    ).toHaveLength(1);
  });

  it('matches nothing when an address group is asked for without an address', () => {
    expect(activityGroupMatcher('address')(entry({ secondaryAddress: 'mtst1alice' }))).toBe(false);
  });
});

describe('activityGroupPath', () => {
  it('encodes an address into the route', () => {
    expect(activityGroupPath({ kind: 'address', id: 'mtst1alice' })).toBe('/activity/group/address/mtst1alice');
    expect(activityGroupPath({ kind: 'address', id: 'a/b' })).toBe('/activity/group/address/a%2Fb');
  });

  it('leaves a category group without an id segment', () => {
    expect(activityGroupPath({ kind: 'swap', id: 'swap' })).toBe('/activity/group/swap');
    expect(activityGroupPath({ kind: 'guardian', id: 'guardian' })).toBe('/activity/group/guardian');
  });
});

describe('a bridge row of a loan', () => {
  const borrow = { loanId: 'me:0', operationId: 'operation', kind: 'open' } as const;

  it.each(['bridged-send', 'bridged-receive'] as const)('puts a %s in Earn, and not under the loan address', txType => {
    const trip = entry({ txType, secondaryAddress: '0x1111111111111111111111111111111111111111', borrow });
    expect(activityCategoryOf(trip)).toBe('earn');
    expect(activityGroupKeyOf(trip)).toEqual({ kind: 'other', id: 'other' });
  });
});

describe('activityCategoryOf', () => {
  const EXPECTED: Record<ITransactionType, ActivityCategory> = {
    send: 'transfer',
    consume: 'transfer',
    'bridged-send': 'transfer',
    'bridged-receive': 'transfer',
    swap: 'swap',
    'earn-deposit': 'earn',
    'earn-withdraw': 'earn',
    execute: 'others',
    'switch-guardian': 'others',
    'replace-hot-key': 'others',
    'switch-signature-scheme': 'others',
    'update-procedure-threshold': 'others',
    'register-name': 'others'
  };

  const TYPES: ITransactionType[] = [
    'send',
    'consume',
    'bridged-send',
    'bridged-receive',
    'swap',
    'earn-deposit',
    'earn-withdraw',
    'execute',
    'switch-guardian',
    'replace-hot-key',
    'switch-signature-scheme',
    'update-procedure-threshold',
    'register-name'
  ];

  it('puts each transaction type in its category', () => {
    for (const txType of TYPES) {
      expect([txType, activityCategoryOf(entry({ txType }))]).toEqual([txType, EXPECTED[txType]]);
    }
  });

  it('covers every transaction type the wallet stores', () => {
    expect([...TYPES].sort()).toEqual(Object.keys(ICON_BY_TYPE).sort());
  });

  it('keeps a failed row in the category of its type', () => {
    expect(activityCategoryOf(entry({ txType: 'send', transactionIcon: 'FAILED' }))).toBe('transfer');
    expect(activityCategoryOf(entry({ txType: 'consume', transactionIcon: 'FAILED' }))).toBe('transfer');
    expect(activityCategoryOf(entry({ txType: 'swap', transactionIcon: 'FAILED' }))).toBe('swap');
    expect(activityCategoryOf(entry({ txType: 'earn-withdraw', transactionIcon: 'FAILED' }))).toBe('earn');
  });
});

describe('isFaucetClaimNote', () => {
  it('is a note of the native asset that the native faucet sent', () => {
    expect(isFaucetClaimNote({ faucetId: FAUCET, senderAddress: FAUCET })).toBe(true);
    expect(isFaucetClaimNote({ faucetId: FAUCET, senderAddress: 'mtst1alice' })).toBe(false);
    expect(isFaucetClaimNote({ faucetId: 'other-faucet', senderAddress: 'other-faucet' })).toBe(false);
  });

  it('reads the id it is given, and recognises nothing while that id is unknown', () => {
    expect(isFaucetClaimNote({ faucetId: 'other-faucet', senderAddress: 'other-faucet' }, 'other-faucet')).toBe(true);
    expect(isFaucetClaimNote({ faucetId: FAUCET, senderAddress: FAUCET }, null)).toBe(false);
  });

  // On Mainnet the native faucet is the USDCx minter, so its note is a bridge-in, grouped by sender.
  it('is never a faucet claim on Mainnet, where the group is the faucet address', () => {
    mockWalletNetwork = 'mainnet';
    expect(isFaucetClaimNote({ faucetId: FAUCET, senderAddress: FAUCET })).toBe(false);
    expect(activityClaimGroupKeyOf({ faucetId: FAUCET, senderAddress: FAUCET })).toEqual({
      kind: 'address',
      id: FAUCET
    });
    expect(activityGroupKeyOf(entry({ txType: 'consume', faucetId: FAUCET, secondaryAddress: FAUCET }))).toEqual({
      kind: 'address',
      id: FAUCET
    });
  });
});

describe('isActivityGroupKind', () => {
  it('accepts the five kinds and nothing else', () => {
    for (const kind of ['address', 'swap', 'faucet', 'guardian', 'other']) {
      expect(isActivityGroupKind(kind)).toBe(true);
    }
    expect(isActivityGroupKind('bridges')).toBe(false);
    expect(isActivityGroupKind(undefined)).toBe(false);
  });
});
