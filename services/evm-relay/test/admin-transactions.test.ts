/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { adminFixture } from './admin-fakes';
import { bodyOf } from './harness';
import type { AdminContext } from '../src/admin/contract';
import { transactions } from '../src/admin/routes/transactions';
import { HISTORY_PAGE_MAX, type HistoryQuery } from '../src/sender';

/** The context of a request with the query, over the test Senders, and the query of each history read. */
function setup(query: string) {
  const fixture = adminFixture({ chains: [8453, 42161], path: `/admin/api/transactions?${query}` });
  const { directory } = fixture.senders;
  const reads: { chainId: number; query: HistoryQuery }[] = [];
  const context: AdminContext = {
    ...fixture.context,
    senders: chainId => ({
      ...directory(chainId),
      history: read => {
        reads.push({ chainId, query: read });
        return directory(chainId).history(read);
      }
    })
  };
  return { context, directory, reads };
}

describe('GET /admin/api/transactions', () => {
  it('reads the first page of the chain with the default limit', async () => {
    const { context, directory, reads } = setup('chainId=42161');
    await directory(42161).submit({
      id: `0x${'ab'.repeat(32)}`,
      chainId: 42161,
      evmAddress: `0x${'0a'.repeat(20)}`,
      data: '0x',
      gas: 21_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      authorization: null,
      deadline: 1_900_000_000,
      chainNonce: 5
    });

    const response = await transactions(context);

    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(bodyOf(response)).resolves.toEqual({
      chainId: 42161,
      pending: [expect.objectContaining({ id: `0x${'ab'.repeat(32)}`, kind: 'relay', state: 'pending', nonce: 5 })],
      rows: [],
      nextBefore: null
    });
    // A next page has the limit and the cursor of its query.
    const next = setup('chainId=8453&limit=2&before=17');
    await transactions(next.context);
    expect([...reads, ...next.reads]).toEqual([
      { chainId: 42161, query: { limit: 25, before: null } },
      { chainId: 8453, query: { limit: 2, before: 17 } }
    ]);
  });

  it.each([
    ['a repeated chainId', 'chainId=8453&chainId=8453', 'invalid_request'],
    ['a limit over the page maximum', `chainId=8453&limit=${HISTORY_PAGE_MAX + 1}`, 'invalid_request'],
    ['a cursor that is not an integer', 'chainId=8453&before=1.5', 'invalid_request'],
    ['an unknown key', 'chainId=8453&offset=10', 'invalid_request'],
    ['a chain that the Worker does not serve', 'chainId=1', 'unsupported_chain']
  ])('refuses %s', async (_name, query, code) => {
    const { context, reads } = setup(query);
    await expect(transactions(context)).rejects.toMatchObject({ status: 400, code });
    expect(reads).toEqual([]);
  });
});
