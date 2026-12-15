import { act, renderHook, waitFor } from '@testing-library/react';

import { canSupplyRecipientEvidence, isSendFailure, ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { normalizeMidenAddress } from 'lib/miden/transaction/recipient';
import { WalletContact } from 'lib/shared/types';

import { isNewRecipient, recipientKey, useIsNewRecipient } from './useIsNewRecipient';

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

// Both routing forms of the same account must collapse to one key, as the real SDK helper does; `0xself`
// is this wallet's account in hex, the form a dApp may name its sender in.
const CANONICAL: Record<string, string> = {
  mtst1sent: 'acct-sent',
  mtst1sentalias: 'acct-sent',
  '0xself': 'mtst1account'
};
const canonical = (id: string) => {
  const head = normalizeMidenAddress(id).split('_')[0] ?? id;
  return CANONICAL[head] ?? head;
};

// Each call stands for an SDK address parse, so a test can count them.
const mockCanonical = jest.fn((id: string) => canonical(id));
jest.mock('lib/miden/sdk/helpers', () => ({
  canonicalWalletAccountId: (id: string) => mockCanonical(id),
  sameWalletAccountId: (a: string, b: string) => mockCanonical(a) === mockCanonical(b)
}));

const mockHasSent = jest.fn<Promise<boolean>, [string, string]>();
jest.mock('lib/miden/repo', () => ({
  hasSentToRecipient: (sender: string, key: string) => mockHasSent(sender, key)
}));

let mockContacts: WalletContact[] = [];
jest.mock('lib/miden/front/use-filtered-contacts.hook', () => ({
  useFilteredContacts: () => ({ allContacts: mockContacts })
}));

const ACCOUNT = 'mtst1account';

const sendRow = (over: Partial<ITransaction> = {}): ITransaction =>
  ({
    type: 'send',
    accountId: ACCOUNT,
    secondaryAccountId: 'mtst1sent',
    status: ITransactionStatus.Completed,
    initiatedAt: 1_000,
    completedAt: 1_000,
    ...over
  }) as unknown as ITransaction;

const bridgedRow = (destinationAddress: string, over: Partial<ITransaction> = {}): ITransaction =>
  ({
    type: 'bridged-send',
    accountId: ACCOUNT,
    secondaryAccountId: 'mtst1bridgeallocator',
    status: ITransactionStatus.Completed,
    initiatedAt: 1_000,
    completedAt: 1_000,
    extraInputs: { destinationAddress, destinationNetwork: 11155111 },
    ...over
  }) as unknown as ITransaction;

const contact = (over: Partial<WalletContact> = {}): WalletContact => ({
  address: 'mtst1sent',
  name: 'Alice',
  ...over
});

describe('isNewRecipient', () => {
  const check = (to: string, rows: ITransaction[] = [], contacts: WalletContact[] = []) =>
    isNewRecipient({ to, accountId: ACCOUNT, rows, contacts });

  it('is new when nothing this account sent, no contact and no own account matches', () => {
    expect(
      check('mtst1sent', [sendRow({ secondaryAccountId: 'mtst1other' })], [contact({ address: 'mtst1else' })])
    ).toBe(true);
  });

  it('knows a recipient sent to before in another address form', () => {
    expect(check('mtst1sentalias', [sendRow({ secondaryAccountId: 'mtst1sent_qr7route' })])).toBe(false);
  });

  it('knows a bridged recipient whatever the letter case of its 0x address', () => {
    const rows = [bridgedRow('0xAbCdEf0000000000000000000000000000000001')];

    expect(check('0xabcdef0000000000000000000000000000000001', rows)).toBe(false);
  });

  it('keeps underscore-separated NEAR names distinct, normalizes uppercase Bitcoin bech32, and skips Miden parsing for Solana', () => {
    const nearRows = [bridgedRow('alice_bob.near', { extraInputs: { destinationAddress: 'alice_bob.near' } })];
    expect(check('alice_carol.near', nearRows)).toBe(true);

    const btcRows = [
      bridgedRow('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', {
        extraInputs: { destinationAddress: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }
      })
    ];
    expect(check('BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ', btcRows)).toBe(false);

    mockCanonical.mockClear();
    expect(recipientKey('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM')).toBe(
      '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
    );
    expect(mockCanonical).not.toHaveBeenCalled();
  });

  it('normalizes uniform-uppercase Miden addresses in recipientKey while leaving mixed-case intact', () => {
    expect(normalizeMidenAddress('  MTST1SENT  ')).toBe('mtst1sent');
    expect(normalizeMidenAddress('MTST1SENT_qr7qqq9wr6w')).toBe('mtst1sent_qr7qqq9wr6w');
    expect(normalizeMidenAddress('MTST1SENT_QR7QQQ9WR6W')).toBe('mtst1sent_qr7qqq9wr6w');
    expect(normalizeMidenAddress('MTST1SENT_Qr7qqq9wr6w')).toBe('mtst1sent_Qr7qqq9wr6w');
    expect(normalizeMidenAddress('Mtst1Sent_qr7qqq9wr6w')).toBe('Mtst1Sent_qr7qqq9wr6w');
    expect(normalizeMidenAddress('mtst1sent_QR7QQQ9WR6W')).toBe('mtst1sent_qr7qqq9wr6w');
    expect(normalizeMidenAddress('0XABCDEF01')).toBe('0XABCDEF01');
    expect(normalizeMidenAddress('0xAbCdEf01')).toBe('0xAbCdEf01');
    expect(normalizeMidenAddress('123456')).toBe('123456');
    expect(normalizeMidenAddress('')).toBe('');

    expect(recipientKey('MTST1SENT')).toBe('acct-sent');
    expect(recipientKey('MTST1SENT_qr7qqq9wr6w')).toBe('acct-sent');
    expect(recipientKey('MTST1SENT_QR7QQQ9WR6W')).toBe('acct-sent');
    expect(recipientKey('mtst1sent_QR7QQQ9WR6W')).toBe('acct-sent');
    expect(recipientKey('Mtst1Sent')).toBe('Mtst1Sent');
    expect(recipientKey('Mtst1Sent_qr7qqq9wr6w')).toBe('Mtst1Sent');
    expect(recipientKey('0XABCDEF0123456789ABCDEF0123456789ABCDEF01')).toBe(
      '0xabcdef0123456789abcdef0123456789abcdef01'
    );
    expect(recipientKey('0X000000000000000000000000000001_qr7qqq9wr6w')).toBe('0x000000000000000000000000000001');
  });

  it('does not count a row restored from a backup file', () => {
    expect(check('mtst1sent', [sendRow({ restoredFromBackup: true })])).toBe(true);
  });

  it('does not count a failed send', () => {
    expect(check('mtst1sent', [sendRow({ status: ITransactionStatus.Failed })])).toBe(true);
  });

  it.each([
    ['refunded', { phase: 'refunded', providerStatus: 'REFUNDED' }],
    ['failed', { phase: 'failed', providerStatus: 'FAILED' }],
    ['expired', { phase: 'expired' }],
    ['provider REFUNDED during processing', { phase: 'processing', providerStatus: 'REFUNDED' }]
  ])('does not count a completed NEAR Intents funding send whose 1Click delivery is %s', (_label, oneClickExtra) => {
    const evm = '0xAbCdEf0000000000000000000000000000000001';
    const bridged = bridgedRow(evm, {
      status: ITransactionStatus.Completed,
      extraInputs: {
        provider: 'near-intents',
        destinationAddress: evm,
        destinationNetwork: 1,
        oneClick: {
          direction: 'miden-to-evm',
          request: { recipient: evm },
          ...oneClickExtra
        }
      }
    });
    const legacy = sendRow({
      secondaryAccountId: 'mm1deposit',
      status: ITransactionStatus.Completed,
      extraInputs: {
        oneClick: {
          direction: 'miden-to-evm',
          request: { recipient: evm },
          ...oneClickExtra
        }
      }
    });

    expect(check(evm, [bridged])).toBe(true);
    expect(check(evm, [legacy])).toBe(true);
  });

  it.each([
    ['USDCx discarded burn', { provider: 'usdcx', usdcxBurn: { phase: 'discarded' } }],
    [
      'USDCx failed Circle payout',
      { provider: 'usdcx', usdcxBurn: { phase: 'confirmed', withdrawal: { status: 'failed' } } }
    ],
    ['Epoch failed fill', { provider: 'epoch', epochStatus: 'failed' }],
    ['Agglayer failed claim', { provider: 'agglayer', claimStatus: 'failed' }]
  ])('excludes completed bridged-send rows with %s from evidence and marks them failures', (_label, bridgeExtra) => {
    const evm = '0xAbCdEf0000000000000000000000000000000001';
    const failedBridge = bridgedRow(evm, {
      status: ITransactionStatus.Completed,
      extraInputs: { destinationAddress: evm, destinationNetwork: 11155111, ...bridgeExtra }
    });
    expect(isSendFailure(failedBridge)).toBe(true);
    expect(canSupplyRecipientEvidence(failedBridge)).toBe(false);
    expect(check(evm, [failedBridge])).toBe(true);
  });

  it('keeps completed USDCx bridged-send rows with an expired withdrawal attempt eligible while polling retries', () => {
    const evm = '0xAbCdEf0000000000000000000000000000000001';
    const retryingBridge = bridgedRow(evm, {
      status: ITransactionStatus.Completed,
      extraInputs: {
        provider: 'usdcx',
        destinationAddress: evm,
        destinationNetwork: 11155111,
        usdcxBurn: { phase: 'confirmed', withdrawal: { id: 'w-1', revision: 1, status: 'expired' } }
      }
    });
    expect(isSendFailure(retryingBridge)).toBe(false);
    expect(canSupplyRecipientEvidence(retryingBridge)).toBe(true);
    expect(check(evm, [retryingBridge])).toBe(false);
  });

  it('counts a send still in flight', () => {
    for (const status of [
      ITransactionStatus.Queued,
      ITransactionStatus.GeneratingTransaction,
      ITransactionStatus.Unconfirmed
    ]) {
      expect(check('mtst1sent', [sendRow({ status })])).toBe(false);
    }
  });

  it('does not count a send from another account', () => {
    expect(check('mtst1sent', [sendRow({ accountId: 'mtst1someoneelse' })])).toBe(true);
  });

  it('counts a send stored under a hex encoding of this account', () => {
    expect(check('mtst1sentalias', [sendRow({ accountId: '0xself', secondaryAccountId: 'mtst1sent_qr7route' })])).toBe(
      false
    );
  });

  it('knows a saved contact in another address form', () => {
    expect(check('mtst1sentalias', [], [contact({ address: 'mtst1sent_qr7route' })])).toBe(false);
  });

  it("knows one of the wallet's own accounts", () => {
    expect(check('mtst1sent', [], [contact({ address: 'mtst1sent_deadbeefpublickey', accountInWallet: true })])).toBe(
      false
    );
  });

  it('is never new for a blank recipient', () => {
    expect(check('  ')).toBe(false);
  });

  it('ignores recipient addresses on failed, restored and other account rows', () => {
    const rows = [
      sendRow({ accountId: '0xrestored', secondaryAccountId: 'mtst1restored', restoredFromBackup: true }),
      sendRow({ accountId: '0xfailed', secondaryAccountId: 'mtst1failed', status: ITransactionStatus.Failed }),
      sendRow({ accountId: '0xself', secondaryAccountId: 'mtst1other' }),
      sendRow({ accountId: '0xself', secondaryAccountId: 'mtst1elsewhere' }),
      sendRow({ accountId: 'mtst1someoneelse', secondaryAccountId: 'mtst1sent' }),
      sendRow({ accountId: 'mtst1someoneelse', secondaryAccountId: 'mtst1elsewhere2' }),
      sendRow({ accountId: `${ACCOUNT}_suffix`, secondaryAccountId: 'mtst1sent_qr7route' }),
      sendRow({ accountId: ACCOUNT, secondaryAccountId: 'mtst1ownform' })
    ];
    mockCanonical.mockClear();
    const parsesOf = (id: string) => mockCanonical.mock.calls.filter(([arg]) => arg === id);

    expect(check('mtst1sentalias', rows)).toBe(false);
    for (const id of ['0xrestored', '0xfailed', 'mtst1sent']) {
      expect(parsesOf(id)).toHaveLength(0);
    }
  });
});

describe('useIsNewRecipient', () => {
  beforeEach(() => {
    mockHasSent.mockReset();
    mockCanonical.mockReset().mockImplementation(canonical);
    mockContacts = [];
  });

  it('passes canonical sender and recipient keys to the history lookup', async () => {
    mockHasSent.mockResolvedValue(false);
    const { result } = renderHook(() => useIsNewRecipient('0xself', 'mtst1sentalias'));
    await waitFor(() => expect(result.current).toBe(true));
    expect(mockHasSent).toHaveBeenCalledWith(ACCOUNT, 'acct-sent');
  });

  it('normalizes uniform-uppercase bare and tagged sender IDs in isNewRecipient and useIsNewRecipient', async () => {
    expect(
      isNewRecipient({
        to: 'mtst1sent',
        accountId: 'mtst1account_qr7qqq9wr6w',
        rows: [sendRow({ accountId: 'MTST1ACCOUNT' })],
        contacts: []
      })
    ).toBe(false);
    expect(
      isNewRecipient({
        to: 'MTST1SENT',
        accountId: 'MTST1ACCOUNT_QR7QQQ9WR6W',
        rows: [sendRow({ accountId: 'mtst1account' })],
        contacts: []
      })
    ).toBe(false);

    mockHasSent.mockResolvedValue(true);
    const { result } = renderHook(() => useIsNewRecipient('MTST1ACCOUNT_QR7QQQ9WR6W', 'mtst1sent'));
    await waitFor(() => expect(result.current).toBe(false));
    expect(mockHasSent).toHaveBeenCalledWith(ACCOUNT, 'acct-sent');
  });

  it('treats tag-only recipients or tag-only senders safely in isNewRecipient', () => {
    expect(isNewRecipient({ to: '_tag', accountId: 'mtst1account', rows: [], contacts: [] })).toBe(false);
    expect(
      isNewRecipient({
        to: 'mtst1fresh',
        accountId: ' _tag',
        rows: [sendRow({ accountId: '_other', secondaryAccountId: 'mtst1fresh' })],
        contacts: []
      })
    ).toBe(true);
  });

  it('classifies recipients in a large Dexie history without scanning the transaction type index', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.unmock('lib/miden/repo');
      jest.unmock('lib/miden/sdk/helpers');
      const {
        renderHook: renderIsolatedHook,
        waitFor: waitIsolatedFor,
        cleanup
      } = await import('@testing-library/react/pure');
      const Repo = await import('lib/miden/repo');
      const { isNewRecipient: realIsNewRecipient, useIsNewRecipient: realUseIsNewRecipient } =
        await import('./useIsNewRecipient');
      await Repo.transactions.clear();
      await Repo.transactions.bulkAdd([
        ...Array.from({ length: 130 }, (_, i) =>
          sendRow({
            id: `send-${i}`,
            secondaryAccountId: i === 128 ? 'mtst1knownrecipient' : 'mtst1otherrecipient',
            initiatedAt: 1_700_000_000 + i,
            completedAt: 1_700_000_000 + i
          })
        ),
        sendRow({
          id: 'send-upper-bare',
          accountId: 'MTST1ACCOUNT',
          secondaryAccountId: 'mtst1upperknown',
          initiatedAt: 1_700_000_400,
          completedAt: 1_700_000_400
        }),
        sendRow({
          id: 'send-upper-tagged',
          accountId: 'MTST1ACCOUNT_QR7QQQ9WR6W',
          secondaryAccountId: 'mtst1uppertgtknown',
          initiatedAt: 1_700_000_450,
          completedAt: 1_700_000_450
        }),
        bridgedRow('0x0000000000000000000000000000000000000001', { id: 'bridged-send' }),
        sendRow({
          id: 'consume-ignored',
          type: 'consume',
          secondaryAccountId: 'mtst1unseenrecipient',
          initiatedAt: 1_700_000_500,
          completedAt: 1_700_000_500
        })
      ]);
      const filterSpy = jest.spyOn(Repo.transactions, 'filter');
      const cursorSpy = jest.spyOn(Repo.transactions.core, 'openCursor');
      try {
        expect(
          realIsNewRecipient({
            to: 'mtst1upperknown',
            accountId: 'mtst1account_qr7qqq9wr6w',
            rows: [sendRow({ accountId: 'MTST1ACCOUNT', secondaryAccountId: 'mtst1upperknown' })],
            contacts: []
          })
        ).toBe(false);
        expect(
          realIsNewRecipient({
            to: 'MTST1UPPERTGTKNOWN',
            accountId: 'mtst1account_qr7qqq9wr6w',
            rows: [sendRow({ accountId: 'MTST1ACCOUNT_QR7QQQ9WR6W', secondaryAccountId: 'mtst1uppertgtknown' })],
            contacts: []
          })
        ).toBe(false);

        const { result } = renderIsolatedHook(() => realUseIsNewRecipient(ACCOUNT, 'mtst1knownrecipient'));
        await waitIsolatedFor(() => expect(result.current).toBe(false));

        const { result: upperBare } = renderIsolatedHook(() =>
          realUseIsNewRecipient('mtst1account_qr7qqq9wr6w', 'MTST1UPPERKNOWN')
        );
        await waitIsolatedFor(() => expect(upperBare.current).toBe(false));

        const { result: upperTagged } = renderIsolatedHook(() =>
          realUseIsNewRecipient('mtst1account_qr7qqq9wr6w', 'MTST1UPPERTGTKNOWN')
        );
        await waitIsolatedFor(() => expect(upperTagged.current).toBe(false));

        const { result: fresh } = renderIsolatedHook(() => realUseIsNewRecipient(ACCOUNT, 'mtst1unseenrecipient'));
        await waitIsolatedFor(() => expect(fresh.current).toBe(true));
        expect(filterSpy).not.toHaveBeenCalled();
        expect(cursorSpy.mock.calls.map(([req]) => req.query.index.name)).not.toContain('type');
      } finally {
        cleanup();
        filterSpy.mockRestore();
        cursorSpy.mockRestore();
        await Repo.transactions.clear();
      }
    });
  });

  it('drops tag-only recipientEvidence in repo, rejects empty keys in hasSentToRecipient, and normalizes once in recipientKey', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.unmock('lib/miden/repo');
      jest.unmock('lib/miden/sdk/helpers');
      const Repo = await import('lib/miden/repo');
      const { recipientKey: realRecipientKey } = await import('lib/miden/transaction/recipient');
      await Repo.transactions.clear();
      await Repo.transactions.bulkAdd([
        sendRow({
          id: 'tag-only-row',
          accountId: '_tag1',
          secondaryAccountId: '_tag2'
        })
      ]);
      await Repo.prepareRecipientHistory();
      const stored = await Repo.transactions.get('tag-only-row');
      expect(stored?.recipientEvidence).toBeUndefined();

      const txSpy = jest.spyOn(Repo.db, 'transaction');
      try {
        expect(await Repo.hasSentToRecipient('', 'mtst1sent')).toBe(false);
        expect(await Repo.hasSentToRecipient('mtst1account', '')).toBe(false);
        expect(txSpy).not.toHaveBeenCalled();
      } finally {
        txSpy.mockRestore();
      }

      mockNormalizeMidenAddress.mockClear();
      expect(realRecipientKey('MTST1SENTKEY')).toBe('mtst1sentkey');
      expect(mockNormalizeMidenAddress).toHaveBeenCalledTimes(1);
      await Repo.transactions.clear();
    });
  });

  it('waits for SDK WASM readiness before canonicalizing sender and recipient keys and never flashes New recipient', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.unmock('lib/miden/repo');
      jest.unmock('lib/miden/sdk/helpers');
      const {
        act: isoAct,
        renderHook: isoRender,
        waitFor: isoWait,
        cleanup
      } = await import('@testing-library/react/pure');
      const sdk = await import('@miden-sdk/miden-sdk/lazy');
      const helpers = await import('lib/miden/sdk/helpers');
      const Repo = await import('lib/miden/repo');
      const { useIsNewRecipient: isoUseIsNewRecipient } = await import('./useIsNewRecipient');

      const sB32 = 'mtst1ap2autzy2mgkuqt6hx3qscrkd5hsxefv';
      const rB32 = 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5qruqqypuyph';
      const sHex = '0x000000000000000000000000000001';
      const rHex = '0x000000000000000000000000000002';
      const evm = '0x1111111111111111111111111111111111111111';
      let wasmReady = true;
      const origFromB32 = sdk.Address.fromBech32;
      const origReady = sdk.MidenClient.ready;
      const fromB32Spy = jest.spyOn(sdk.Address, 'fromBech32').mockImplementation(((a: string) => {
        if (!wasmReady) throw new Error('WASM not ready');
        if (a === sB32) return { accountId: () => ({ toString: () => sHex }) } as any;
        if (a === rB32) return { accountId: () => ({ toString: () => rHex }) } as any;
        return origFromB32(a);
      }) as typeof sdk.Address.fromBech32);
      const waiters: Array<() => void> = [];
      const resolveWasm = () => {
        wasmReady = true;
        while (waiters.length) waiters.shift()?.();
      };
      const readySpy = jest
        .spyOn(sdk.MidenClient, 'ready')
        .mockImplementation(() => (wasmReady ? Promise.resolve() : new Promise<void>(r => waiters.push(r))));

      try {
        await Repo.transactions.clear();
        await Repo.transactions.bulkAdd([
          sendRow({
            id: 'wasm-race-miden',
            accountId: `${sB32}_qr7qqq9wr6w`,
            secondaryAccountId: rB32,
            initiatedAt: 1_700_000_001,
            completedAt: 1_700_000_001
          }),
          bridgedRow(evm, {
            id: 'wasm-race-evm',
            accountId: `${sB32}_qr7qqq9wr6w`,
            initiatedAt: 1_700_000_002,
            completedAt: 1_700_000_002
          })
        ]);
        await Repo.prepareRecipientHistory();
        wasmReady = false;
        helpers._resetCanonicalWalletAccountIdsForTest();

        const seenMiden: Array<boolean | undefined> = [];
        const seenEvm: Array<boolean | undefined> = [];
        const { result: mRes } = isoRender(() => {
          const v = isoUseIsNewRecipient(`${sB32}_qr7qqq9wr6w`, rB32);
          seenMiden.push(v);
          return v;
        });
        const { result: eRes } = isoRender(() => {
          const v = isoUseIsNewRecipient(`${sB32}_qr7qqq9wr6w`, evm);
          seenEvm.push(v);
          return v;
        });
        expect(mRes.current).toBeUndefined();
        expect(eRes.current).toBeUndefined();

        await isoAct(async () => resolveWasm());
        await isoWait(() => expect(mRes.current).toBe(false));
        await isoWait(() => expect(eRes.current).toBe(false));
        expect(seenMiden).not.toContain(true);
        expect(seenEvm).not.toContain(true);

        cleanup();
        wasmReady = false;
        helpers._resetCanonicalWalletAccountIdsForTest();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        readySpy.mockImplementationOnce(() => Promise.reject(new Error('wasm init failed')));
        try {
          const { result: rejRes } = isoRender(() => isoUseIsNewRecipient(`${sB32}_qr7qqq9wr6w`, rB32));
          await isoAct(async () => new Promise(r => setTimeout(r, 25)));
          expect(rejRes.current).toBeUndefined();
        } finally {
          warnSpy.mockRestore();
        }
      } finally {
        cleanup();
        fromB32Spy.mockRestore();
        readySpy.mockImplementation(origReady);
        helpers._resetCanonicalWalletAccountIdsForTest();
        await Repo.transactions.clear();
      }
    });
  });

  it('does not look up history again when contacts change', async () => {
    mockHasSent.mockResolvedValue(false);
    const { result, rerender } = renderHook(() => useIsNewRecipient(ACCOUNT, 'mtst1fresh'));
    await waitFor(() => expect(result.current).toBe(true));

    mockContacts = [contact({ address: 'mtst1fresh' })];
    rerender();

    expect(result.current).toBe(false);
    expect(mockHasSent).toHaveBeenCalledTimes(1);
  });

  it('answers undefined until the history read lands, then true for a first send', async () => {
    mockHasSent.mockResolvedValue(false);

    const { result } = renderHook(() => useIsNewRecipient(ACCOUNT, 'mtst1sent'));

    expect(result.current).toBeUndefined();
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('reads the history once per recipient, so a send queued during review keeps the tag', async () => {
    mockHasSent.mockResolvedValueOnce(false).mockResolvedValue(true);

    const { result, rerender } = renderHook(() => useIsNewRecipient(ACCOUNT, 'mtst1sent'));
    await waitFor(() => expect(result.current).toBe(true));

    rerender();

    expect(result.current).toBe(true);
    expect(mockHasSent).toHaveBeenCalledTimes(1);
  });

  it('reads again for another recipient', async () => {
    mockHasSent.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const { result, rerender } = renderHook(({ to }) => useIsNewRecipient(ACCOUNT, to), {
      initialProps: { to: 'mtst1sent' }
    });
    await waitFor(() => expect(result.current).toBe(true));

    rerender({ to: 'mtst1second' });

    expect(result.current).toBeUndefined();
    await waitFor(() => expect(result.current).toBe(false));
    expect(mockHasSent).toHaveBeenCalledTimes(2);
  });

  it('ignores a history read that lands after the recipient changed', async () => {
    let resolveA: (known: boolean) => void = () => undefined;
    mockHasSent.mockReturnValueOnce(new Promise<boolean>(resolve => (resolveA = resolve))).mockResolvedValueOnce(false);

    const { result, rerender } = renderHook(({ to }) => useIsNewRecipient(ACCOUNT, to), {
      initialProps: { to: 'mtst1sent' }
    });
    await waitFor(() => expect(mockHasSent).toHaveBeenCalledTimes(1));
    rerender({ to: 'mtst1second' });
    await waitFor(() => expect(result.current).toBe(true));

    // The late read would make A known, and it must not leak into B's answer.
    await act(async () => resolveA(true));

    expect(result.current).toBe(true);
  });

  it('drops a stale read when canonical sender changes for an unchanged cross-chain recipient key', async () => {
    const evm = '0x1111111111111111111111111111111111111111';
    let sender = 'mtst1prewasm';
    mockCanonical.mockImplementation(() => sender);
    let resolve2!: (known: boolean) => void;
    mockHasSent.mockResolvedValueOnce(false).mockReturnValueOnce(new Promise<boolean>(r => (resolve2 = r)));
    const { result, rerender } = renderHook(() => useIsNewRecipient(ACCOUNT, evm));
    await waitFor(() => expect(result.current).toBe(true));
    sender = '0xcanonicalsender';
    rerender();
    expect(result.current).toBeUndefined();
    await act(async () => resolve2(true));
    expect(result.current).toBe(false);
  });

  it('stays undefined and warns when the history read fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const err = new Error('idb closed');
    mockHasSent.mockRejectedValue(err);
    const { result } = renderHook(() => useIsNewRecipient(ACCOUNT, 'mtst1sent'));
    await waitFor(() => expect(warn).toHaveBeenCalledWith('[useIsNewRecipient] history read failed', err));
    expect(result.current).toBeUndefined();
    warn.mockRestore();
  });

  it('reads nothing without an account or with a tag-only account, and canonicalizes sender once per render', async () => {
    expect(renderHook(() => useIsNewRecipient(undefined, 'mtst1sent')).result.current).toBeUndefined();
    expect(renderHook(() => useIsNewRecipient(' _tag', 'mtst1sent')).result.current).toBeUndefined();
    expect(mockHasSent).not.toHaveBeenCalled();

    mockCanonical.mockClear();
    mockHasSent.mockResolvedValueOnce(true);
    const { result } = renderHook(() => useIsNewRecipient(ACCOUNT, 'mtst1sent'));
    expect(mockCanonical.mock.calls.filter(([id]) => id === ACCOUNT)).toHaveLength(1);
    await waitFor(() => expect(result.current).toBe(false));
  });
});
