/** @jest-environment node */
import {
  readMainnetMidenOutputCandidates,
  readMainnetMidenOwnNoteCreator,
  waitForMainnetMidenOwnNoteCreator
} from '../playwright/e2e/helpers/mainnet-miden-indexer';
jest.mock('node:timers/promises', () => ({
  setTimeout: jest.fn((_ms?: number, _value?: unknown, options?: { signal?: AbortSignal }) => {
    if (options?.signal?.aborted) {
      return Promise.reject(options.signal.reason ?? new Error('aborted'));
    }
    return Promise.resolve();
  })
}));
jest.mock('@miden-sdk/miden-sdk', () => ({
  Address: { fromBech32: () => ({ accountId: () => ({ toString: () => '0x593c167bec26769178dcbd1f9bcb40' }) }) }
}));
const txId = `0x${'a'.repeat(64)}`;
const noteId = `0x${'b'.repeat(64)}`;
const sender = 'mm1apeg8ae87qy4n52a2myu6kpk8c3y4mav';
const senderHex = '0x593c167bec26769178dcbd1f9bcb40';
const self = `0x${'11'.repeat(15)}`;
const transaction = () => ({ transaction_id: txId, account_bech: sender, block_number: '828100' });
const reply = () => ({
  data: {
    transactions: { edges: [{ node: transaction() }], pageInfo: { hasNextPage: false } },
    notes: { edges: [{ node: { note_id: noteId, sender, block_number: '828100' } }], pageInfo: { hasNextPage: false } }
  }
});
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
const fetcher = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: { transaction: transaction() } }))
    .mockResolvedValueOnce(json(reply()));
});
it('returns only candidates from the exact non-self maker transaction and its unique actor/block, never an amount match', async () => {
  await expect(readMainnetMidenOutputCandidates(txId, self, fetcher)).resolves.toEqual({
    transactionId: txId,
    senderAddress: sender,
    senderHex,
    blockNumber: 828100,
    noteIds: [noteId]
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const request = JSON.parse(fetcher.mock.calls[1]?.[1].body);
  expect(request.variables).toEqual({ account: sender, height: '828100' });
});
it('binds a NEAR return note to its unique maker without admitting sibling notes', async () => {
  const evidence = reply();
  evidence.data.notes.edges.push({ node: { note_id: `0x${'c'.repeat(64)}`, sender, block_number: '828100' } });
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: null, errors: [{ message: 'transaction not found', path: ['transaction'] }] }))
    .mockResolvedValueOnce(json({ data: { note: evidence.data.notes.edges[0]!.node } }))
    .mockResolvedValueOnce(json(evidence));
  await expect(readMainnetMidenOutputCandidates(noteId, self, fetcher, true)).resolves.toMatchObject({
    transactionId: txId,
    noteIds: [noteId]
  });
});
it('throws Missing exact provider return note when both transaction and note are absent', async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: null, errors: [{ message: 'transaction not found', path: ['transaction'] }] }))
    .mockResolvedValueOnce(json({ data: null, errors: [{ message: 'note not found', path: ['note'] }] }));
  await expect(readMainnetMidenOutputCandidates(noteId, self, fetcher, true)).rejects.toThrow(
    'Missing exact provider return note'
  );
});
it('does not interpret an indexer failure as a missing transaction', async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: null, errors: [{ message: 'database unavailable', path: ['transaction'] }] }));
  await expect(readMainnetMidenOutputCandidates(noteId, self, fetcher, true)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('rejects self-funded provider transaction metadata before scanning notes', async () => {
  await expect(readMainnetMidenOutputCandidates(txId, senderHex, fetcher)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('rejects a different transaction returned for the exact provider hash', async () => {
  fetcher.mockReset().mockResolvedValue(json({ data: { transaction: { ...transaction(), transaction_id: noteId } } }));
  await expect(readMainnetMidenOutputCandidates(txId, self, fetcher)).rejects.toThrow();
});
const invalid: [string, (value: ReturnType<typeof reply>) => void][] = [
  [
    'two maker transactions in one block',
    value => {
      value.data.transactions.edges.push({ node: { ...transaction(), transaction_id: noteId } });
    }
  ],
  [
    'truncated maker transaction history',
    value => {
      value.data.transactions.pageInfo.hasNextPage = true;
    }
  ],
  [
    'truncated note history',
    value => {
      value.data.notes.pageInfo.hasNextPage = true;
    }
  ],
  [
    'foreign note sender',
    value => {
      value.data.notes.edges[0]!.node.sender = 'mm1another';
    }
  ],
  [
    'foreign note block',
    value => {
      value.data.notes.edges[0]!.node.block_number = '828101';
    }
  ],
  [
    'duplicate note IDs',
    value => {
      value.data.notes.edges.push(value.data.notes.edges[0]!);
    }
  ],
  [
    'another transaction in the alleged unique slot',
    value => {
      value.data.transactions.edges[0]!.node.transaction_id = noteId;
    }
  ]
];
it.each(invalid)('refuses %s rather than guessing which payment belongs to the quote', async (_name, change) => {
  const changed = reply();
  change(changed);
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: { transaction: transaction() } }))
    .mockResolvedValueOnce(json(changed));
  await expect(readMainnetMidenOutputCandidates(txId, self, fetcher)).rejects.toThrow();
});
it('recovers the real creator hash for the exact original own output note, without inventing a transaction from a history label', async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: { note: { note_id: noteId, sender, block_number: '828100' } } }))
    .mockResolvedValueOnce(json(reply()));
  await expect(readMainnetMidenOwnNoteCreator(noteId, senderHex, fetcher)).resolves.toEqual({
    transactionId: txId,
    senderAddress: sender,
    senderHex,
    blockNumber: 828100,
    noteIds: [noteId]
  });
});
it("never attributes another sender's created note to the original funded wallet", async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: { note: { note_id: noteId, sender, block_number: '828100' } } }));
  await expect(readMainnetMidenOwnNoteCreator(noteId, self, fetcher)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('keeps original source-note recovery blocked when its maker submitted two transactions in that block', async () => {
  const changed = reply();
  changed.data.transactions.edges.push({ node: { ...transaction(), transaction_id: noteId } });
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: { note: { note_id: noteId, sender, block_number: '828100' } } }))
    .mockResolvedValueOnce(json(changed));
  await expect(readMainnetMidenOwnNoteCreator(noteId, senderHex, fetcher)).rejects.toThrow();
});
it('waits for exact indexer note absence, then verifies the original creator', async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: null, errors: [{ message: 'note not found', path: ['note'] }] }))
    .mockResolvedValueOnce(json({ data: { note: { note_id: noteId, sender, block_number: '828100' } } }))
    .mockResolvedValueOnce(json(reply()));
  await expect(
    waitForMainnetMidenOwnNoteCreator(noteId, senderHex, new AbortController().signal, fetcher)
  ).resolves.toMatchObject({ transactionId: txId, noteIds: [noteId] });
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it('waits past six missing-note responses when an AbortSignal is provided', async () => {
  fetcher.mockReset();
  for (let i = 0; i < 8; i++) {
    fetcher.mockResolvedValueOnce(json({ data: null, errors: [{ message: 'note not found', path: ['note'] }] }));
  }
  fetcher
    .mockResolvedValueOnce(json({ data: { note: { note_id: noteId, sender, block_number: '828100' } } }))
    .mockResolvedValueOnce(json(reply()));
  const controller = new AbortController();
  await expect(waitForMainnetMidenOwnNoteCreator(noteId, senderHex, controller.signal, fetcher)).resolves.toMatchObject(
    { transactionId: txId, noteIds: [noteId] }
  );
  expect(fetcher).toHaveBeenCalledTimes(10);
});
it('stops waiting when the AbortSignal fires during missing-note polling', async () => {
  const controller = new AbortController();
  let calls = 0;
  fetcher.mockReset().mockImplementation(async () => {
    calls += 1;
    if (calls === 8) controller.abort();
    return json({ data: null, errors: [{ message: 'note not found', path: ['note'] }] });
  });
  await expect(waitForMainnetMidenOwnNoteCreator(noteId, senderHex, controller.signal, fetcher)).rejects.toThrow();
  expect(calls).toBe(8);
});
it('does not poll a non-absence indexer failure', async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(json({ data: null, errors: [{ message: 'indexer failed', path: ['note'] }] }));
  await expect(
    waitForMainnetMidenOwnNoteCreator(noteId, senderHex, new AbortController().signal, fetcher)
  ).rejects.toThrow('Public mainnet maker lookup failed');
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('retries transient HTTP 429/5xx and network errors while polling for own note creator', async () => {
  fetcher
    .mockReset()
    .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    .mockRejectedValueOnce(new TypeError('network reset'))
    .mockResolvedValueOnce(json({ data: { note: { note_id: noteId, sender, block_number: '828100' } } }))
    .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
    .mockResolvedValueOnce(json(reply()));
  await expect(
    waitForMainnetMidenOwnNoteCreator(noteId, senderHex, new AbortController().signal, fetcher)
  ).resolves.toMatchObject({ transactionId: txId, noteIds: [noteId] });
  expect(fetcher).toHaveBeenCalledTimes(5);
});
it('refuses invalid provider fingerprints without contacting an indexer', async () => {
  await expect(readMainnetMidenOutputCandidates('not-a-hash', self, fetcher)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});
