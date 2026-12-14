import { act, renderHook, waitFor } from '@testing-library/react';

import { NEAR_INTENTS_NO_EVM_CHAIN_ID, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import { recipientOf, selectRecentRecipients, useRecentRecipients } from './useRecentRecipients';

const mockDetectAddressChain = jest.fn<void, [string]>();
jest.mock('utils/miden', () => {
  const actual = jest.requireActual<typeof import('utils/miden')>('utils/miden');
  return {
    ...actual,
    detectAddressChain: (address: string) => {
      mockDetectAddressChain(address);
      return actual.detectAddressChain(address);
    }
  };
});

const mockNormalizeMidenAddress = jest.fn<void, [string]>();
jest.mock('lib/miden/sdk/normalize-miden-address', () => {
  const actual = jest.requireActual<typeof import('lib/miden/sdk/normalize-miden-address')>(
    'lib/miden/sdk/normalize-miden-address'
  );
  return {
    ...actual,
    normalizeMidenAddress: (address: string) => {
      mockNormalizeMidenAddress(address);
      return actual.normalizeMidenAddress(address);
    }
  };
});

// The NEAR Intents config offers Solana; the other lookups stay real.
jest.mock('./bridge-networks', () => ({
  ...jest.requireActual('./bridge-networks'),
  getSendNetwork: (id: string | undefined) =>
    id === 'solana'
      ? { id: 'solana', name: 'Solana', kind: 'solana', nearIntentsChainId: 'sol', bridge: false }
      : undefined
}));

// Counts liveQuery observer deliveries so stability assertions wait for delivery and React flush.
const mockLiveQueryDeliveries = { value: 0 };
jest.mock('lib/dexie-live-query', () => {
  const actual = jest.requireActual<typeof import('lib/dexie-live-query')>('lib/dexie-live-query');
  return {
    subscribeToLiveQuery: (
      query: () => unknown,
      observer: { next: (value: unknown) => void; error: (error: unknown) => void }
    ) =>
      actual.subscribeToLiveQuery(query, {
        ...observer,
        next: (value: unknown) => {
          observer.next(value);
          mockLiveQueryDeliveries.value += 1;
        }
      })
  };
});

// `selectRecentRecipients` is the whole of the recents feature: account
// scoping, self-exclusion, dedupe, ordering and the bridged-send recipient
// shape all live here. `SendManager` mocks the hook wholesale, so without
// these the logic never actually runs under test.

const ACCOUNT = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
const SEPOLIA_CHAIN_ID = 11155111;

const sendRow = (over: Partial<ITransaction> = {}): ITransaction =>
  ({
    type: 'send',
    accountId: ACCOUNT,
    secondaryAccountId: 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv',
    initiatedAt: 1_000,
    completedAt: 1_000,
    ...over
  }) as unknown as ITransaction;

const bridgedRow = (
  over: Partial<ITransaction> = {},
  destinationAddress = '0x1111111111111111111111111111111111111111'
) =>
  ({
    type: 'bridged-send',
    accountId: ACCOUNT,
    secondaryAccountId: 'mtst1apbridgeallocator000000000000000',
    initiatedAt: 1_000,
    completedAt: 1_000,
    extraInputs: { destinationAddress, destinationNetwork: SEPOLIA_CHAIN_ID },
    ...over
  }) as unknown as ITransaction;

describe('selectRecentRecipients', () => {
  it('names the NEAR Intents chain of a Solana recipient', () => {
    const solana = bridgedRow({}, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

    expect(selectRecentRecipients([solana], ACCOUNT)).toEqual([
      { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', chain: 'solana', networkName: 'Solana', sendCount: 1 }
    ]);
  });

  // A dump's rows must never become a trust signal. This is a fund-loss path:
  // the list is offered at the moment the user picks a destination, and the
  // wallet presenting an address as "recent" is the wallet vouching for it.
  it('excludes rows restored from a backup', () => {
    const attacker = sendRow({
      secondaryAccountId: 'mtst1apattacker0000000000000000000000',
      completedAt: 9_999,
      restoredFromBackup: true
    });
    const genuine = sendRow({ secondaryAccountId: 'mtst1apgenuine00000000000000000000000', completedAt: 10 });

    const recents = selectRecentRecipients([attacker, genuine], ACCOUNT);

    expect(recents.map(r => r.address)).toEqual(['mtst1apgenuine00000000000000000000000']);
  });

  it('excludes a restored bridged send even though it is the newest row', () => {
    const attacker = bridgedRow(
      { completedAt: 9_999, restoredFromBackup: true },
      '0x2222222222222222222222222222222222222222'
    );

    expect(selectRecentRecipients([attacker], ACCOUNT)).toEqual([]);
  });

  it('returns distinct recipients newest first', () => {
    const older = sendRow({ secondaryAccountId: 'mtst1apolder', completedAt: 10 });
    const newer = sendRow({ secondaryAccountId: 'mtst1apnewer', completedAt: 20 });

    expect(selectRecentRecipients([older, newer], ACCOUNT).map(r => r.address)).toEqual([
      'mtst1apnewer',
      'mtst1apolder'
    ]);
  });

  it('keeps only the most recent send per address', () => {
    const rows = [
      sendRow({ secondaryAccountId: 'mtst1aprepeat', completedAt: 10 }),
      sendRow({ secondaryAccountId: 'mtst1aprepeat', completedAt: 30 }),
      sendRow({ secondaryAccountId: 'mtst1apother', completedAt: 20 })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT).map(r => r.address)).toEqual(['mtst1aprepeat', 'mtst1apother']);
  });

  it('counts every send to an address, case-insensitively, but not a failed one', () => {
    const rows = [
      sendRow({ secondaryAccountId: 'mtst1aprepeat', completedAt: 10, status: ITransactionStatus.Completed }),
      sendRow({ secondaryAccountId: 'MTST1APREPEAT', completedAt: 20, status: ITransactionStatus.Completed }),
      sendRow({ secondaryAccountId: 'mtst1aprepeat', completedAt: 30, status: ITransactionStatus.Queued }),
      sendRow({ secondaryAccountId: 'mtst1aprepeat', completedAt: 40, status: ITransactionStatus.Failed }),
      sendRow({ secondaryAccountId: 'mtst1aponlyfailed', completedAt: 5, status: ITransactionStatus.Failed })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT).map(r => [r.address, r.sendCount])).toEqual([
      ['mtst1aprepeat', 3],
      ['mtst1aponlyfailed', 0]
    ]);
  });

  it('lowercases uniform-uppercase Miden winners (including composite tagged forms) while keeping mixed-case Miden and uppercase Solana casing intact', () => {
    const solUpper = '9WZDXWBBMKG8ZTBNMQUXVQRAYRZZDSGYDLVL9ZYTAWWM';
    const rows = [
      sendRow({ secondaryAccountId: 'MTST1APREPEAT', completedAt: 30, status: ITransactionStatus.Completed }),
      sendRow({
        secondaryAccountId: 'mtst1aptagged_qr7qqq9wr6w',
        completedAt: 25,
        status: ITransactionStatus.Completed
      }),
      sendRow({
        secondaryAccountId: 'MTST1APTAGGED_QR7QQQ9WR6W',
        completedAt: 35,
        status: ITransactionStatus.Completed
      }),
      sendRow({
        secondaryAccountId: 'MTST1APTAGGED_qr7qqq9wr6w',
        completedAt: 40,
        status: ITransactionStatus.Completed
      }),
      sendRow({ secondaryAccountId: 'Mtst1ApMixed', completedAt: 20, status: ITransactionStatus.Completed }),
      sendRow({
        secondaryAccountId: 'Mtst1ApMixedTag_qr7qqq9wr6w',
        completedAt: 15,
        status: ITransactionStatus.Completed
      }),
      bridgedRow(
        {
          completedAt: 10,
          status: ITransactionStatus.Completed,
          extraInputs: {
            provider: 'near-intents',
            destinationAddress: solUpper,
            destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
            destinationChain: { id: 'sol', name: 'Solana' }
          }
        },
        solUpper
      )
    ];

    expect(selectRecentRecipients(rows, ACCOUNT).map(r => [r.address, r.chain, r.sendCount])).toEqual([
      ['mtst1aptagged_qr7qqq9wr6w', 'miden', 3],
      ['mtst1aprepeat', 'miden', 1],
      ['Mtst1ApMixed', 'miden', 1],
      ['Mtst1ApMixedTag_qr7qqq9wr6w', 'miden', 1],
      [solUpper, 'solana', 1]
    ]);
  });

  it('groups bare and tagged Miden addresses as one recipient while keeping Solana addresses case-sensitive', () => {
    const bare = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
    const tagged = `${bare}_qr7qqq9wr6w`;
    const solUpper = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    const solLower = '9wzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
    const rows = [
      sendRow({ secondaryAccountId: bare, completedAt: 10, status: ITransactionStatus.Completed }),
      sendRow({ secondaryAccountId: tagged, completedAt: 20, status: ITransactionStatus.Completed }),
      bridgedRow(
        {
          completedAt: 30,
          status: ITransactionStatus.Completed,
          extraInputs: {
            provider: 'near-intents',
            destinationAddress: solUpper,
            destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
            destinationChain: { id: 'sol', name: 'Solana' }
          }
        },
        solUpper
      ),
      bridgedRow(
        {
          completedAt: 40,
          status: ITransactionStatus.Completed,
          extraInputs: {
            provider: 'near-intents',
            destinationAddress: solLower,
            destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
            destinationChain: { id: 'sol', name: 'Solana' }
          }
        },
        solLower
      )
    ];

    expect(selectRecentRecipients(rows, ACCOUNT)).toEqual([
      { address: solLower, chain: 'solana', networkName: 'Solana', sendCount: 1 },
      { address: solUpper, chain: 'solana', networkName: 'Solana', sendCount: 1 },
      { address: tagged, chain: 'miden', networkName: undefined, sendCount: 2 }
    ]);
  });

  it('ranks non-failed sends ahead of a newer failed retry or failed-only recipient', () => {
    const rows = [
      sendRow({ secondaryAccountId: 'mtst1apalice', completedAt: 10, status: ITransactionStatus.Completed }),
      sendRow({ secondaryAccountId: 'mtst1apbob', completedAt: 20, status: ITransactionStatus.Completed }),
      sendRow({ secondaryAccountId: 'mtst1apalice', completedAt: 30, status: ITransactionStatus.Failed }),
      sendRow({ secondaryAccountId: 'mtst1aponlyfailed', completedAt: 40, status: ITransactionStatus.Failed })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT).map(r => [r.address, r.sendCount])).toEqual([
      ['mtst1apbob', 1],
      ['mtst1apalice', 1],
      ['mtst1aponlyfailed', 0]
    ]);
  });

  it('falls back to initiatedAt when completedAt is 0 and breaks same-second ties with queuedSeq', () => {
    const rows = [
      sendRow({ secondaryAccountId: 'mtst1apfirst', completedAt: 0, initiatedAt: 100, queuedSeq: 10 }),
      sendRow({ secondaryAccountId: 'mtst1apsecond', completedAt: 0, initiatedAt: 100, queuedSeq: 20 }),
      sendRow({ secondaryAccountId: 'mtst1apolder', completedAt: 50, initiatedAt: 50, queuedSeq: 30 })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT).map(r => r.address)).toEqual([
      'mtst1apsecond',
      'mtst1apfirst',
      'mtst1apolder'
    ]);
  });

  it('counts sends to an address beyond the rows the list shows', () => {
    const rows = [
      sendRow({ secondaryAccountId: 'mtst1apold', completedAt: 1 }),
      ...Array.from({ length: 5 }, (_, i) => sendRow({ secondaryAccountId: `mtst1apaddr${i}`, completedAt: 10 + i })),
      sendRow({ secondaryAccountId: 'mtst1apaddr4', completedAt: 2 })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT)[0]).toMatchObject({ address: 'mtst1apaddr4', sendCount: 2 });
  });

  it('caps the list at five recipients', () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      sendRow({ secondaryAccountId: `mtst1apaddr${i}`, completedAt: i })
    );

    expect(selectRecentRecipients(rows, ACCOUNT)).toHaveLength(5);
  });

  it('ignores sends made from a different account', () => {
    const mine = sendRow({ secondaryAccountId: 'mtst1apmine' });
    const theirs = sendRow({ accountId: 'mtst1apsomeoneelse', secondaryAccountId: 'mtst1aptheirs' });

    expect(selectRecentRecipients([mine, theirs], ACCOUNT).map(r => r.address)).toEqual(['mtst1apmine']);
  });

  // Stored ids may carry a note-tag suffix, which is why the hook scopes with
  // `compareAccountIds` rather than an equality check on the raw id.
  it('matches the account through a note-tag suffix on the stored id', () => {
    const row = sendRow({ accountId: `${ACCOUNT}_tag42`, secondaryAccountId: 'mtst1apsuffixed' });

    expect(selectRecentRecipients([row], ACCOUNT).map(r => r.address)).toEqual(['mtst1apsuffixed']);
  });

  it('never suggests the account back to itself', () => {
    const rows = [sendRow({ secondaryAccountId: ACCOUNT }), sendRow({ secondaryAccountId: `${ACCOUNT}_tag7` })];

    expect(selectRecentRecipients(rows, ACCOUNT)).toEqual([]);
  });

  it('excludes bare and tagged uniform-uppercase self-sends against a tagged account under fallback canonicalization', () => {
    const taggedAccount = `${ACCOUNT}_qr7qqq9wr6w`;
    const rows = [
      sendRow({ accountId: taggedAccount, secondaryAccountId: ACCOUNT.toUpperCase(), completedAt: 40 }),
      sendRow({
        accountId: taggedAccount,
        secondaryAccountId: `${ACCOUNT.toUpperCase()}_qr7qqq9wr6w`,
        completedAt: 30
      }),
      sendRow({
        accountId: taggedAccount,
        secondaryAccountId: `${ACCOUNT.toUpperCase()}_QR7QQQ9WR6W`,
        completedAt: 20
      }),
      sendRow({
        accountId: taggedAccount,
        secondaryAccountId: 'mtst1apgenuine00000000000000000000000',
        completedAt: 10
      })
    ];

    expect(selectRecentRecipients(rows, taggedAccount).map(r => r.address)).toEqual([
      'mtst1apgenuine00000000000000000000000'
    ]);
  });

  it('matches bare and tagged uniform-uppercase stored sender ids against a tagged account', () => {
    const taggedAccount = `${ACCOUNT}_qr7qqq9wr6w`;
    const rows = [
      sendRow({ accountId: ACCOUNT.toUpperCase(), secondaryAccountId: 'mtst1apfromupperbare', completedAt: 30 }),
      sendRow({
        accountId: `${ACCOUNT.toUpperCase()}_qr7qqq9wr6w`,
        secondaryAccountId: 'mtst1apfromupperlowertag',
        completedAt: 20
      }),
      sendRow({
        accountId: `${ACCOUNT.toUpperCase()}_QR7QQQ9WR6W`,
        secondaryAccountId: 'mtst1apfromupperall',
        completedAt: 10
      })
    ];

    expect(selectRecentRecipients(rows, taggedAccount).map(r => r.address)).toEqual([
      'mtst1apfromupperbare',
      'mtst1apfromupperlowertag',
      'mtst1apfromupperall'
    ]);
  });

  it('takes a bridged send from its destination address and names the network', () => {
    expect(selectRecentRecipients([bridgedRow()], ACCOUNT)).toEqual([
      {
        address: '0x1111111111111111111111111111111111111111',
        chain: 'ethereum',
        networkName: 'Sepolia',
        sendCount: 1
      }
    ]);
  });

  it.each([
    ['USDCx discarded burn', { provider: 'usdcx', usdcxBurn: { phase: 'discarded' } }],
    [
      'USDCx failed Circle payout',
      { provider: 'usdcx', usdcxBurn: { phase: 'confirmed', withdrawal: { status: 'failed' } } }
    ],
    ['Epoch failed fill', { provider: 'epoch', epochStatus: 'failed' }],
    ['Agglayer failed claim', { provider: 'agglayer', claimStatus: 'failed' }]
  ])('suppresses sendCount and last-sent for completed bridged-send rows with %s', (_label, bridgeExtra) => {
    const addr = '0x1111111111111111111111111111111111111111';
    const row = bridgedRow(
      {
        status: ITransactionStatus.Completed,
        completedAt: 2_000,
        extraInputs: { destinationAddress: addr, destinationNetwork: SEPOLIA_CHAIN_ID, ...bridgeExtra }
      },
      addr
    );
    expect(selectRecentRecipients([row], ACCOUNT)).toEqual([
      {
        address: addr,
        chain: 'ethereum',
        networkName: 'Sepolia',
        sendCount: 0
      }
    ]);
  });

  it('keeps sendCount for completed USDCx bridged-send rows while expired payout retries continue', () => {
    const addr = '0x1111111111111111111111111111111111111111';
    const row = bridgedRow(
      {
        status: ITransactionStatus.Completed,
        completedAt: 2_000,
        extraInputs: {
          provider: 'usdcx',
          destinationAddress: addr,
          destinationNetwork: SEPOLIA_CHAIN_ID,
          usdcxBurn: { phase: 'confirmed', withdrawal: { id: 'w-1', revision: 1, status: 'expired' } }
        }
      },
      addr
    );
    expect(selectRecentRecipients([row], ACCOUNT)).toEqual([
      {
        address: addr,
        chain: 'ethereum',
        networkName: 'Sepolia',
        sendCount: 1
      }
    ]);
  });

  it('leaves the network unnamed for an unrecognised chain id', () => {
    const row = bridgedRow({ extraInputs: { destinationAddress: '0xabc', destinationNetwork: 999 } });

    expect(selectRecentRecipients([row], ACCOUNT)[0]?.networkName).toBeUndefined();
  });

  it('skips rows carrying no usable recipient', () => {
    const rows = [
      sendRow({ secondaryAccountId: undefined }),
      sendRow({ secondaryAccountId: '   ' }),
      bridgedRow({ extraInputs: {} })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT)).toEqual([]);
  });

  // A queued row has no `completedAt` yet, so it must still sort.
  it('orders a not-yet-completed send by when it was initiated', () => {
    const completed = sendRow({ secondaryAccountId: 'mtst1apdone', completedAt: 10, initiatedAt: 10 });
    const queued = sendRow({ secondaryAccountId: 'mtst1apqueued', completedAt: undefined, initiatedAt: 50 });

    expect(selectRecentRecipients([completed, queued], ACCOUNT).map(r => r.address)).toEqual([
      'mtst1apqueued',
      'mtst1apdone'
    ]);
  });

  describe('NEAR Intents sends', () => {
    // A 1Click deposit address is used for one quote only. Offered again, it sends funds to a dead quote.
    const DEPOSIT = 'mm1apcdepositaddress0000000000000_qr7qqq9wr6w';
    const EVM_RECIPIENT = '0x3333333333333333333333333333333333333333';
    const SOLANA_RECIPIENT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

    const tracking = (recipient: string, blockchain: string) => ({
      direction: 'miden-to-evm',
      request: { recipient },
      destinationAsset: { blockchain },
      config: {
        chains: [
          { id: 'eth', name: 'Ethereum' },
          { id: 'sol', name: 'Solana' }
        ]
      }
    });

    const legacySendRow = (recipient: string, blockchain: string, completedAt = 1_000) =>
      sendRow({
        secondaryAccountId: DEPOSIT,
        completedAt,
        extraInputs: { oneClick: tracking(recipient, blockchain) }
      });

    const nearIntentsRow = (recipient: string, blockchain: string, completedAt = 1_000, destination = recipient) =>
      bridgedRow({
        secondaryAccountId: DEPOSIT,
        completedAt,
        extraInputs: {
          provider: 'near-intents',
          destinationAddress: destination,
          destinationNetwork: blockchain === 'eth' ? 1 : -1,
          destinationChain: { id: blockchain, name: blockchain === 'eth' ? 'Ethereum' : 'Solana' },
          oneClick: tracking(recipient, blockchain)
        }
      });

    it('takes the real recipient of a legacy send row, never its deposit address', () => {
      expect(selectRecentRecipients([legacySendRow(EVM_RECIPIENT, 'eth')], ACCOUNT)).toEqual([
        { address: EVM_RECIPIENT, chain: 'ethereum', networkName: 'Ethereum', sendCount: 1 }
      ]);
    });

    it('takes the real recipient of a NEAR Intents bridged-send row with its chain', () => {
      expect(selectRecentRecipients([nearIntentsRow(SOLANA_RECIPIENT, 'sol')], ACCOUNT)).toEqual([
        { address: SOLANA_RECIPIENT, chain: 'solana', networkName: 'Solana', sendCount: 1 }
      ]);
    });

    it('gives one entry for two sends to one recipient and no deposit address at all', () => {
      const plain = sendRow({ secondaryAccountId: 'mtst1applainrecipient', completedAt: 10 });
      const recents = selectRecentRecipients(
        [legacySendRow(EVM_RECIPIENT, 'eth', 30), nearIntentsRow(EVM_RECIPIENT, 'eth', 20), plain],
        ACCOUNT
      );

      expect(recents.map(r => r.address)).toEqual([EVM_RECIPIENT, 'mtst1applainrecipient']);
      expect(recents.some(r => r.address === DEPOSIT)).toBe(false);
      expect(recents[0]?.sendCount).toBe(2);
      expect(recents[1]).toEqual({
        address: 'mtst1applainrecipient',
        chain: 'miden',
        networkName: undefined,
        sendCount: 1
      });
    });

    it('gives no entry when the row and its quote name two recipients', () => {
      const row = nearIntentsRow(EVM_RECIPIENT, 'eth', 1_000, '0x4444444444444444444444444444444444444444');

      expect(selectRecentRecipients([row], ACCOUNT)).toEqual([]);
    });

    it('includes non-EVM near-intents bridged-send rows with their detected chain and keeps destinationChain.name for unmapped EVM chains', () => {
      const solanaRow = bridgedRow({
        completedAt: 30,
        extraInputs: {
          provider: 'near-intents',
          destinationAddress: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
          destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
          destinationChain: { id: 'sol', name: 'Solana' }
        }
      });
      const mysteryEvmRow = bridgedRow({
        completedAt: 20,
        extraInputs: {
          provider: 'near-intents',
          destinationAddress: '0x3333333333333333333333333333333333333333',
          destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
          destinationChain: { id: 'mystery', name: 'Mystery EVM' }
        }
      });
      const invalidCrossChainRow = bridgedRow({
        completedAt: 10,
        extraInputs: {
          provider: 'near-intents',
          destinationAddress: 'not-a-valid-address',
          destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
          destinationChain: { id: 'unknown', name: 'Unknown' }
        }
      });

      expect(selectRecentRecipients([solanaRow, mysteryEvmRow, invalidCrossChainRow], ACCOUNT)).toEqual([
        {
          address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
          chain: 'solana',
          networkName: 'Solana',
          sendCount: 1
        },
        {
          address: '0x3333333333333333333333333333333333333333',
          chain: 'ethereum',
          networkName: 'Mystery EVM',
          sendCount: 1
        }
      ]);
      expect(recipientOf(solanaRow)).toEqual({
        address: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
        networkName: 'Solana'
      });
    });

    it('uses request.recipient on legacy send rows carrying oneClick instead of the deposit address', () => {
      const legacyNonEvm = sendRow({
        secondaryAccountId: 'mm1apdeposit111111111111111111111111111',
        completedAt: 40,
        extraInputs: {
          oneClick: {
            direction: 'miden-to-evm',
            request: { recipient: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' },
            destinationAsset: { blockchain: 'btc' },
            config: { chains: [{ id: 'btc', name: 'Bitcoin' }] }
          }
        }
      });
      const legacyEvm = sendRow({
        secondaryAccountId: 'mm1apdeposit222222222222222222222222222',
        completedAt: 30,
        extraInputs: {
          oneClick: {
            direction: 'miden-to-evm',
            request: { recipient: '0x4444444444444444444444444444444444444444' },
            destinationAsset: { blockchain: 'pol' },
            config: { chains: [{ id: 'pol', name: 'Polygon' }] }
          }
        }
      });

      expect(selectRecentRecipients([legacyNonEvm, legacyEvm], ACCOUNT)).toEqual([
        {
          address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
          chain: 'bitcoin',
          networkName: undefined,
          sendCount: 1
        },
        {
          address: '0x4444444444444444444444444444444444444444',
          chain: 'ethereum',
          networkName: 'Polygon',
          sendCount: 1
        }
      ]);
    });

    it('detects Miden-prefixed NEAR recipients as near instead of miden', () => {
      const m1NearRow = bridgedRow(
        {
          completedAt: 50,
          extraInputs: {
            destinationAddress: 'mm1.near',
            destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
            oneClick: {
              direction: 'miden-to-evm',
              request: { recipient: 'mm1.near' },
              destinationAsset: { blockchain: 'near' },
              config: { chains: [{ id: 'near', name: 'NEAR' }] }
            }
          }
        },
        'mm1.near'
      );

      expect(selectRecentRecipients([m1NearRow], ACCOUNT)).toEqual([
        {
          address: 'mm1.near',
          chain: 'near',
          networkName: undefined,
          sendCount: 1
        }
      ]);
    });

    it.each([
      ['phase refunded', { phase: 'refunded' }],
      ['phase failed', { phase: 'failed' }],
      ['phase expired', { phase: 'expired' }],
      ['providerStatus REFUNDED', { phase: 'processing', providerStatus: 'REFUNDED' }],
      ['providerStatus FAILED', { phase: 'processing', providerStatus: 'FAILED' }],
      ['statusResponse FAILED', { phase: 'processing', statusResponse: { status: 'FAILED' } }]
    ])(
      'excludes NEAR Intents rows whose 1Click delivery failed (%s) even when Miden funding completed',
      (_label, oneClickExtra) => {
        const refundedNearRow = bridgedRow({
          status: ITransactionStatus.Completed,
          secondaryAccountId: DEPOSIT,
          completedAt: 300,
          extraInputs: {
            provider: 'near-intents',
            destinationAddress: SOLANA_RECIPIENT,
            destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
            destinationChain: { id: 'sol', name: 'Solana' },
            oneClick: {
              ...tracking(SOLANA_RECIPIENT, 'sol'),
              ...oneClickExtra
            }
          }
        });
        const legacyFailedNearRow = sendRow({
          status: ITransactionStatus.Completed,
          secondaryAccountId: DEPOSIT,
          completedAt: 200,
          extraInputs: {
            oneClick: {
              ...tracking(EVM_RECIPIENT, 'eth'),
              ...oneClickExtra
            }
          }
        });
        const olderDeliveredRow = nearIntentsRow(EVM_RECIPIENT, 'eth', 100);
        const processingRow = bridgedRow({
          status: ITransactionStatus.Completed,
          secondaryAccountId: DEPOSIT,
          completedAt: 50,
          extraInputs: {
            provider: 'near-intents',
            destinationAddress: '0x5555555555555555555555555555555555555555',
            destinationNetwork: 1,
            destinationChain: { id: 'eth', name: 'Ethereum' },
            oneClick: {
              ...tracking('0x5555555555555555555555555555555555555555', 'eth'),
              phase: 'processing',
              providerStatus: 'PROCESSING'
            }
          }
        });

        expect(
          selectRecentRecipients([refundedNearRow, legacyFailedNearRow, olderDeliveredRow, processingRow], ACCOUNT)
        ).toEqual([
          { address: EVM_RECIPIENT, chain: 'ethereum', networkName: 'Ethereum', sendCount: 1 },
          {
            address: '0x5555555555555555555555555555555555555555',
            chain: 'ethereum',
            networkName: 'Ethereum',
            sendCount: 1
          },
          { address: SOLANA_RECIPIENT, chain: 'solana', networkName: 'Solana', sendCount: 0 }
        ]);
      }
    );
  });

  it('skips tag-only recipients with empty keys instead of grouping them under an empty key', () => {
    const rows = [
      sendRow({ id: 'tag-1', secondaryAccountId: '_tag1', completedAt: 100 }),
      sendRow({ id: 'tag-2', secondaryAccountId: '_tag2', completedAt: 200 }),
      sendRow({ id: 'valid-1', secondaryAccountId: '0x1111111111111111111111111111111111111111', completedAt: 300 })
    ];

    expect(selectRecentRecipients(rows, ACCOUNT).map(r => r.address)).toEqual([
      '0x1111111111111111111111111111111111111111'
    ]);
  });

  it('does not pre-detect sender chains or double-normalize sender IDs across own and foreign rows', () => {
    const ownSender = 'MTST1OWNUPPER_TAG1';
    const activeAccount = 'mtst1ownupper_tag2';
    const foreignSender = 'MTST1FOREIGNUPPER_TAG';
    const recipient = '0x1111111111111111111111111111111111111111';
    const rows = [
      bridgedRow({ id: 'own-1', accountId: ownSender, completedAt: 100 }, recipient),
      bridgedRow({ id: 'own-2', accountId: ownSender, completedAt: 200 }, recipient),
      bridgedRow(
        { id: 'foreign-1', accountId: foreignSender, completedAt: 300 },
        '0x2222222222222222222222222222222222222222'
      )
    ];
    mockDetectAddressChain.mockClear();
    mockNormalizeMidenAddress.mockClear();
    const recents = selectRecentRecipients(rows, activeAccount);
    expect(recents.map(r => r.address)).toEqual([recipient]);
    expect(mockDetectAddressChain.mock.calls.every(([addr]) => addr === recipient)).toBe(true);
    expect(mockNormalizeMidenAddress.mock.calls.filter(([addr]) => addr === ownSender)).toHaveLength(1);
    expect(mockNormalizeMidenAddress.mock.calls.filter(([addr]) => addr === foreignSender)).toHaveLength(1);
  });
});

describe('useRecentRecipients liveQuery integration', () => {
  beforeEach(async () => {
    mockLiveQueryDeliveries.value = 0;
    await Repo.transactions.clear();
  });

  it('uses Repo.transactions.where(type) against real IndexedDB, excludes restored/non-send rows, and updates reactively', async () => {
    const firstAddr = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
    const secondAddr = 'mtst1apgenuine00000000000000000000000';
    await Repo.transactions.bulkAdd([
      {
        ...sendRow({ id: 'live-send-1', secondaryAccountId: firstAddr, completedAt: 100 }),
        status: ITransactionStatus.Completed,
        displayIcon: 'SEND'
      } as ITransaction,
      {
        ...bridgedRow({ id: 'live-bridge-1', completedAt: 200 }, '0x2222222222222222222222222222222222222222'),
        status: ITransactionStatus.Completed,
        displayIcon: 'SEND'
      } as unknown as ITransaction,
      {
        ...sendRow({
          id: 'live-restored',
          secondaryAccountId: 'mtst1apattacker0000000000000000000000',
          completedAt: 9_999,
          restoredFromBackup: true
        }),
        status: ITransactionStatus.Completed,
        displayIcon: 'SEND'
      } as ITransaction,
      {
        ...sendRow({ id: 'live-consume', type: 'consume', secondaryAccountId: 'mtst1apignored', completedAt: 500 }),
        status: ITransactionStatus.Completed,
        displayIcon: 'RECEIVE'
      } as ITransaction
    ]);

    const whereSpy = jest.spyOn(Repo.transactions, 'where');
    const filterSpy = jest.spyOn(Repo.transactions, 'filter');
    try {
      const { result, unmount } = renderHook(() => useRecentRecipients(ACCOUNT));
      await waitFor(() =>
        expect(result.current.map(r => r.address)).toEqual(['0x2222222222222222222222222222222222222222', firstAddr])
      );
      expect(whereSpy).toHaveBeenCalledWith('type');
      expect(filterSpy).not.toHaveBeenCalled();
      const initialWhereCalls = whereSpy.mock.calls.length;

      await act(async () => {
        await Repo.transactions.add({
          ...sendRow({ id: 'live-send-2', secondaryAccountId: secondAddr, completedAt: 300 }),
          status: ITransactionStatus.Completed,
          displayIcon: 'SEND'
        } as ITransaction);
      });
      await waitFor(() =>
        expect(result.current.map(r => r.address)).toEqual([
          secondAddr,
          '0x2222222222222222222222222222222222222222',
          firstAddr
        ])
      );

      await act(async () => {
        await Repo.transactions.add({
          ...bridgedRow({ id: 'live-bridge-2', completedAt: 400 }, '0x3333333333333333333333333333333333333333'),
          status: ITransactionStatus.Completed,
          displayIcon: 'SEND'
        } as unknown as ITransaction);
      });
      await waitFor(() =>
        expect(result.current.map(r => r.address)).toEqual([
          '0x3333333333333333333333333333333333333333',
          secondAddr,
          '0x2222222222222222222222222222222222222222',
          firstAddr
        ])
      );

      const stableRef = result.current;
      const deliveriesBeforeConsume = mockLiveQueryDeliveries.value;
      const whereCallsBeforeConsume = whereSpy.mock.calls.length;
      await act(async () => {
        await Repo.transactions.add({
          ...sendRow({
            id: 'live-consume-2',
            type: 'consume',
            secondaryAccountId: 'mtst1apignored2',
            completedAt: 600
          }),
          status: ITransactionStatus.Completed,
          displayIcon: 'RECEIVE'
        } as ITransaction);
        await new Promise(resolve => setTimeout(resolve, 50));
      });
      expect(mockLiveQueryDeliveries.value).toBe(deliveriesBeforeConsume);
      expect(whereSpy.mock.calls.length).toBe(whereCallsBeforeConsume);
      expect(initialWhereCalls).toBe(2);
      expect(result.current).toBe(stableRef);

      const deliveriesBeforeForeignSend = mockLiveQueryDeliveries.value;
      await act(async () => {
        await Repo.transactions.add({
          ...sendRow({
            id: 'live-foreign-send',
            accountId: 'mtst1apotheraccount0000000000000000',
            secondaryAccountId: 'mtst1apforeign0000000000000000000000',
            completedAt: 700
          }),
          status: ITransactionStatus.Completed,
          displayIcon: 'SEND'
        } as ITransaction);
      });
      await waitFor(() => expect(mockLiveQueryDeliveries.value).toBeGreaterThan(deliveriesBeforeForeignSend));
      await act(async () => {});
      expect(result.current).toBe(stableRef);
      unmount();
    } finally {
      whereSpy.mockRestore();
      filterSpy.mockRestore();
    }
  });

  it('drops previous account recents synchronously across A -> B and A -> B -> A switches before liveQuery settles', async () => {
    const accountA = ACCOUNT;
    const accountB = 'mtst1apaccountbbbbbbbbbbbbbbbbbbbbbb';
    const addrA = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
    const addrB = 'mtst1aprecipientbbbbbbbbbbbbbbbbbbbb';
    await Repo.transactions.bulkAdd([
      {
        ...sendRow({ id: 'switch-a', accountId: accountA, secondaryAccountId: addrA, completedAt: 100 }),
        status: ITransactionStatus.Completed,
        displayIcon: 'SEND'
      } as ITransaction,
      {
        ...sendRow({ id: 'switch-b', accountId: accountB, secondaryAccountId: addrB, completedAt: 200 }),
        status: ITransactionStatus.Completed,
        displayIcon: 'SEND'
      } as ITransaction
    ]);

    const observed: Array<readonly string[]> = [];
    const initialProps: { id: string | null | undefined } = { id: accountA };
    const { result, rerender, unmount } = renderHook(
      ({ id }: { id: string | null | undefined }) => {
        const recents = useRecentRecipients(id);
        observed.push(recents.map(r => r.address));
        return recents;
      },
      { initialProps }
    );
    await waitFor(() => expect(result.current.map(r => r.address)).toEqual([addrA]));

    observed.length = 0;
    rerender({ id: accountB });
    expect(observed[0]).toEqual([]);

    observed.length = 0;
    rerender({ id: accountA });
    expect(observed[0]).toEqual([]);
    await waitFor(() => expect(result.current.map(r => r.address)).toEqual([addrA]));

    observed.length = 0;
    rerender({ id: null });
    expect(observed[0]).toEqual([]);
    unmount();
  });

  it('matches uniform-uppercase bare and tagged stored sender ids in indexed liveQuery and fallback filter paths', async () => {
    const taggedAccount = `${ACCOUNT}_qr7qqq9wr6w`;
    const upperBareRow = {
      ...sendRow({
        id: 'upper-sender-bare',
        accountId: ACCOUNT.toUpperCase(),
        secondaryAccountId: 'mtst1apupperbare000000000000000000000',
        completedAt: 200
      }),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const upperTaggedRow = {
      ...sendRow({
        id: 'upper-sender-tagged',
        accountId: `${ACCOUNT.toUpperCase()}_qr7qqq9wr6w`,
        secondaryAccountId: 'mtst1apuppertgt0000000000000000000000',
        completedAt: 100
      }),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    await Repo.transactions.bulkAdd([upperBareRow, upperTaggedRow]);

    const { result, unmount } = renderHook(() => useRecentRecipients(taggedAccount));
    await waitFor(() =>
      expect(result.current.map(r => r.address)).toEqual([
        'mtst1apupperbare000000000000000000000',
        'mtst1apuppertgt0000000000000000000000'
      ])
    );
    unmount();

    const origSchema = Repo.transactions.schema;
    let capturedPredicate: ((row: ITransaction) => boolean) | undefined;
    const filterSpy = jest.spyOn(Repo.transactions, 'filter').mockImplementation(((
      predicate: (row: ITransaction) => boolean
    ) => {
      capturedPredicate = predicate;
      return { toArray: async () => [upperBareRow, upperTaggedRow].filter(predicate) };
    }) as unknown as typeof Repo.transactions.filter);
    Object.defineProperty(Repo.transactions, 'schema', {
      configurable: true,
      value: { ...origSchema, idxByName: {} }
    });
    try {
      const { result: fallbackResult, unmount: unmountFallback } = renderHook(() => useRecentRecipients(taggedAccount));
      await waitFor(() =>
        expect(fallbackResult.current.map(r => r.address)).toEqual([
          'mtst1apupperbare000000000000000000000',
          'mtst1apuppertgt0000000000000000000000'
        ])
      );
      expect(capturedPredicate?.(upperBareRow)).toBe(true);
      expect(capturedPredicate?.(upperTaggedRow)).toBe(true);
      unmountFallback();
    } finally {
      filterSpy.mockRestore();
      Object.defineProperty(Repo.transactions, 'schema', { configurable: true, value: origSchema });
    }
  });

  it('falls back to Repo.transactions.filter when schema lacks the type index', async () => {
    const taggedActiveRow = {
      ...sendRow({
        id: 'fallback-send',
        accountId: `${ACCOUNT}_0`,
        secondaryAccountId: 'mtst1apfallback000000000000000000000',
        completedAt: 100
      }),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const foreignSendRow = {
      ...sendRow({
        id: 'fallback-foreign',
        accountId: 'mtst1apforeignacct000000000000000000',
        secondaryAccountId: 'mtst1apforeign0000000000000000000000',
        completedAt: 200
      }),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const restoredSendRow = {
      ...sendRow({
        id: 'fallback-restored',
        secondaryAccountId: 'mtst1aprestored000000000000000000000',
        completedAt: 300,
        restoredFromBackup: true
      }),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const consumeRow = {
      ...sendRow({
        id: 'fallback-consume',
        type: 'consume',
        secondaryAccountId: 'mtst1apconsume0000000000000000000000',
        completedAt: 400
      }),
      status: ITransactionStatus.Completed,
      displayIcon: 'RECEIVE'
    } as ITransaction;
    const fallbackRows: ITransaction[] = [taggedActiveRow, foreignSendRow, restoredSendRow, consumeRow];
    let capturedPredicate: ((row: ITransaction) => boolean) | undefined;
    const origSchema = Repo.transactions.schema;
    const filterSpy = jest.spyOn(Repo.transactions, 'filter').mockImplementation(((
      predicate: (row: ITransaction) => boolean
    ) => {
      capturedPredicate = predicate;
      return {
        toArray: async () => fallbackRows.filter(predicate)
      };
    }) as unknown as typeof Repo.transactions.filter);
    Object.defineProperty(Repo.transactions, 'schema', {
      configurable: true,
      value: { ...origSchema, idxByName: {} }
    });
    try {
      const { result, unmount } = renderHook(() => useRecentRecipients(ACCOUNT));
      await waitFor(() => expect(result.current.map(r => r.address)).toEqual(['mtst1apfallback000000000000000000000']));
      expect(filterSpy).toHaveBeenCalled();
      expect(capturedPredicate?.(taggedActiveRow)).toBe(true);
      expect(capturedPredicate?.(foreignSendRow)).toBe(false);
      expect(capturedPredicate?.(restoredSendRow)).toBe(false);
      expect(capturedPredicate?.(consumeRow)).toBe(false);
      unmount();
    } finally {
      filterSpy.mockRestore();
      Object.defineProperty(Repo.transactions, 'schema', { configurable: true, value: origSchema });
    }
  });

  it('does not pre-detect sender chains or double-normalize sender IDs in matchesAccountSend fallback filter', async () => {
    const activeAccount = 'mtst1fbmatch_tag2';
    const ownSender = 'MTST1FBMATCH_TAG1';
    const secondOwnSender = 'MTST1FBMATCH_TAG3';
    const foreignSender = 'MTST1FBFOREIGN_TAG';
    const recipient = '0x3333333333333333333333333333333333333333';
    const ownRow = {
      ...bridgedRow({ id: 'fb-own', accountId: ownSender, completedAt: 100 }, recipient),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const secondOwnRow = {
      ...bridgedRow({ id: 'fb-own-2', accountId: secondOwnSender, completedAt: 150 }, recipient),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const foreignRow = {
      ...bridgedRow(
        { id: 'fb-foreign', accountId: foreignSender, completedAt: 200 },
        '0x4444444444444444444444444444444444444444'
      ),
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND'
    } as ITransaction;
    const fallbackRows: ITransaction[] = [ownRow, foreignRow];
    let capturedPredicate: ((row: ITransaction) => boolean) | undefined;
    const origSchema = Repo.transactions.schema;
    const filterSpy = jest.spyOn(Repo.transactions, 'filter').mockImplementation(((
      predicate: (row: ITransaction) => boolean
    ) => {
      capturedPredicate = predicate;
      return {
        toArray: async () => fallbackRows.filter(predicate)
      };
    }) as unknown as typeof Repo.transactions.filter);
    Object.defineProperty(Repo.transactions, 'schema', {
      configurable: true,
      value: { ...origSchema, idxByName: {} }
    });
    mockDetectAddressChain.mockClear();
    mockNormalizeMidenAddress.mockClear();
    try {
      const { result, unmount } = renderHook(() => useRecentRecipients(activeAccount));
      await waitFor(() => expect(result.current.map(r => r.address)).toEqual([recipient]));
      expect(mockDetectAddressChain.mock.calls.every(([addr]) => addr === recipient)).toBe(true);
      expect(mockNormalizeMidenAddress.mock.calls.filter(([addr]) => addr === foreignSender)).toHaveLength(1);

      mockDetectAddressChain.mockClear();
      mockNormalizeMidenAddress.mockClear();
      expect(capturedPredicate?.(secondOwnRow)).toBe(true);
      expect(mockDetectAddressChain).not.toHaveBeenCalled();
      expect(mockNormalizeMidenAddress.mock.calls.filter(([addr]) => addr === secondOwnSender)).toHaveLength(1);
      unmount();
    } finally {
      filterSpy.mockRestore();
      Object.defineProperty(Repo.transactions, 'schema', { configurable: true, value: origSchema });
    }
  });

  it('drops sendCount to 0 reactively when a completed NEAR Intents send transitions to refunded', async () => {
    const solRecipient = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    await Repo.transactions.add({
      id: 'live-near-refunded',
      type: 'bridged-send',
      accountId: ACCOUNT,
      secondaryAccountId: 'mm1apdeposit00000000000000000000000000',
      initiatedAt: 500,
      completedAt: 500,
      status: ITransactionStatus.Completed,
      displayIcon: 'SEND',
      extraInputs: {
        provider: 'near-intents',
        destinationAddress: solRecipient,
        destinationNetwork: NEAR_INTENTS_NO_EVM_CHAIN_ID,
        destinationChain: { id: 'sol', name: 'Solana' },
        oneClick: {
          direction: 'miden-to-evm',
          phase: 'processing',
          request: { recipient: solRecipient },
          destinationAsset: { blockchain: 'sol' },
          config: { chains: [{ id: 'sol', name: 'Solana' }] }
        }
      }
    } as unknown as ITransaction);

    const { result, unmount } = renderHook(() => useRecentRecipients(ACCOUNT));
    await waitFor(() =>
      expect(result.current).toEqual([{ address: solRecipient, chain: 'solana', networkName: 'Solana', sendCount: 1 }])
    );

    await act(async () => {
      await Repo.transactions
        .where('id')
        .equals('live-near-refunded')
        .modify(row => {
          row.extraInputs = {
            ...row.extraInputs,
            oneClick: { ...row.extraInputs.oneClick, phase: 'refunded', providerStatus: 'REFUNDED' }
          };
        });
    });

    await waitFor(() =>
      expect(result.current).toEqual([{ address: solRecipient, chain: 'solana', networkName: 'Solana', sendCount: 0 }])
    );
    unmount();
  });

  it('waits for SDK WASM readiness on cold mount before matching hex and bech32 sender and recipient rows', async () => {
    const sdk = require('@miden-sdk/miden-sdk/lazy');
    const { _resetCanonicalWalletAccountIdsForTest } = require('lib/miden/sdk/helpers');
    const senderBech32 = 'mtst1apfjwvs5f8mey5f6a6s5llnhp533fe5p';
    const senderHex = '0x000000000000000000000000000001';
    const recipBech32 = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
    const recipBech32Alias = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv_other';
    const recipHex = '0x000000000000000000000000000002';

    let wasmReady = false;
    let resolveReady: (() => void) | undefined;
    const readyPromise = new Promise<void>(resolve => {
      resolveReady = resolve;
    });

    const fromBech32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((address: string) => {
      if (!wasmReady) throw new Error('WASM not ready');
      if (address === senderBech32) return { accountId: () => ({ toString: () => senderHex }) };
      if (address === recipBech32) return { accountId: () => ({ toString: () => recipHex }) };
      throw new Error(`unexpected bech32: ${address}`);
    }) as never);
    const readySpy = jest.spyOn(sdk.MidenClient, 'ready').mockImplementation(() => readyPromise);

    try {
      await Repo.transactions.clear();
      await Repo.transactions.bulkAdd([
        sendRow({ id: 'cold-hex', accountId: senderHex, secondaryAccountId: recipBech32Alias, completedAt: 100 }),
        sendRow({ id: 'cold-bech32', accountId: senderBech32, secondaryAccountId: recipBech32, completedAt: 200 }),
        sendRow({ id: 'cold-self', accountId: senderBech32, secondaryAccountId: senderHex, completedAt: 300 })
      ]);
      _resetCanonicalWalletAccountIdsForTest();

      const { result, unmount } = renderHook(() => useRecentRecipients(senderBech32));
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
      });

      wasmReady = true;
      resolveReady!();

      await waitFor(() =>
        expect(result.current).toEqual([
          {
            address: recipBech32,
            chain: 'miden',
            sendCount: 2
          }
        ])
      );
      expect(readySpy).toHaveBeenCalled();
      unmount();
    } finally {
      fromBech32Spy.mockRestore();
      readySpy.mockRestore();
      _resetCanonicalWalletAccountIdsForTest();
    }
  });
});
