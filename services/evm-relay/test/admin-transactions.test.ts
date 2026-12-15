/**
 * @jest-environment node
 */
import { describe, expect, it } from '@jest/globals';

import { adminFixture } from './admin-fakes';
import type { AdminContext } from '../src/admin/contract';
import { DEFAULT_HISTORY_LIMIT, transactions } from '../src/admin/routes/transactions';
import { HISTORY_PAGE_MAX, type HistoryPage, type HistoryQuery, type HistoryRow } from '../src/sender';

const ROW: HistoryRow = {
  id: `0x${'ab'.repeat(32)}`,
  kind: 'relay',
  state: 'succeeded',
  evmAddress: `0x${'0a'.repeat(20)}`,
  txHash: `0x${'cd'.repeat(32)}`,
  nonce: 5,
  attempts: 1,
  createdAt: 1_700_000_000_000,
  finishedAt: 1_700_000_030_000,
  gasUsed: '210000',
  feeWei: '231000000000000',
  operator: null,
  detail: null,
  charge: null
};
const PAGE: HistoryPage = { pending: [], rows: [ROW], nextBefore: 17 };

interface Setup {
  context: AdminContext;
  /** The query of each history read, with its chain. */
  queries: { chainId: number; query: HistoryQuery }[];
}

/** The context of a request to the path, with Senders that answer PAGE and record each query. */
function setup(path: string): Setup {
  const fixture = adminFixture({ chains: [8453, 42161], path });
  const queries: Setup['queries'] = [];
  const context: AdminContext = {
    ...fixture.context,
    senders: chainId => ({
      get: async () => null,
      submit: async () => {
        throw new Error('The route must not submit.');
      },
      history: async query => {
        queries.push({ chainId, query });
        return PAGE;
      },
      stats: async () => {
        throw new Error('The route must not read the stats.');
      },
      control: async () => {
        throw new Error('The route must not read the control.');
      },
      setPaused: async () => {
        throw new Error('The route must not change the control.');
      },
      setTargets: async () => {
        throw new Error('The route must not change the control.');
      }
    })
  };
  return { context, queries };
}

describe('GET /admin/api/transactions', () => {
  it('reads the first page of the chain with the default limit', async () => {
    const { context, queries } = setup('/admin/api/transactions?chainId=42161');

    const response = await transactions(context);

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({ chainId: 42161, ...PAGE });
    expect(queries).toEqual([{ chainId: 42161, query: { limit: DEFAULT_HISTORY_LIMIT, before: null } }]);
    expect(DEFAULT_HISTORY_LIMIT).toBe(25);
  });

  it.each([
    ['limit=1&before=0', { limit: 1, before: 0 }],
    [`limit=${HISTORY_PAGE_MAX}`, { limit: HISTORY_PAGE_MAX, before: null }],
    [`before=${Number.MAX_SAFE_INTEGER}`, { limit: DEFAULT_HISTORY_LIMIT, before: Number.MAX_SAFE_INTEGER }]
  ])('passes %s to the Sender', async (query, expected) => {
    const { context, queries } = setup(`/admin/api/transactions?chainId=8453&${query}`);

    await transactions(context);

    expect(queries).toEqual([{ chainId: 8453, query: expected }]);
  });

  it.each([
    ['no chainId', ''],
    ['an empty chainId', 'chainId='],
    ['a chainId that is not decimal', 'chainId=0x2105'],
    ['a repeated chainId', 'chainId=8453&chainId=8453'],
    ['a limit of 0', 'chainId=8453&limit=0'],
    ['a limit over the page maximum', `chainId=8453&limit=${HISTORY_PAGE_MAX + 1}`],
    ['a limit with a leading zero', 'chainId=8453&limit=010'],
    ['an empty limit', 'chainId=8453&limit='],
    ['a negative cursor', 'chainId=8453&before=-1'],
    ['a cursor that is not an integer', 'chainId=8453&before=1.5'],
    ['a cursor with a leading zero', 'chainId=8453&before=01'],
    ['a cursor over the largest safe integer', `chainId=8453&before=${Number.MAX_SAFE_INTEGER + 1}`],
    ['a repeated cursor', 'chainId=8453&before=1&before=2'],
    ['an unknown key', 'chainId=8453&offset=10']
  ])('refuses %s', async (_name, query) => {
    const { context, queries } = setup(`/admin/api/transactions?${query}`);

    await expect(transactions(context)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(queries).toEqual([]);
  });

  it('refuses a chain that the Worker does not serve', async () => {
    const { context, queries } = setup('/admin/api/transactions?chainId=1');

    await expect(transactions(context)).rejects.toMatchObject({ status: 400, code: 'unsupported_chain' });
    expect(queries).toEqual([]);
  });
});
