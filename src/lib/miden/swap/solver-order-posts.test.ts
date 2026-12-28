import { type ISwapExtraInputs, type ISwapSolverPost, type ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { transactions } from 'lib/miden/repo';
import { NoteTypeEnum } from 'lib/miden/types';
import { initBridgeConfig } from 'lib/remote-config/runtime';
import { getPrivateSwapOrdersEnabled } from 'lib/remote-config/values';

import { cancelSwapOrder } from './cancel-order';
import {
  __resetSolverOrderPostsForTests,
  nextSolverPost,
  postSolverOrders,
  SOLVER_POST_BACKOFF_MAX_SECONDS,
  SOLVER_POST_STATUS_CHECK_SECONDS,
  SOLVER_POSTS_IN_FLIGHT_MAX,
  SOLVER_POSTS_PER_TICK
} from './solver-order-posts';
import { type PostOrderAnswer, postOrderNote } from './solver-orders';

jest.mock('lib/miden/back/miden-client-proxy', () => ({ midenClientProxy: {} }));
jest.mock('lib/miden/sdk/miden-client', () => ({}));
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({ PswapLineageState: {} }));
jest.mock('lib/remote-config/runtime', () => ({ initBridgeConfig: jest.fn(), getBridgeConfigSnapshot: jest.fn() }));
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
  getPrivateSwapOrdersEnabled: jest.fn()
}));
jest.mock('./cancel-order', () => ({ cancelSwapOrder: jest.fn() }));
jest.mock('./solver-orders', () => ({ postOrderNote: jest.fn() }));

const NOW = 1_800_000_000;
const NOTE = new Uint8Array([9, 8, 7]);

function swapRow(
  id: string,
  overrides: Partial<ITransaction> = {},
  extra: Partial<ISwapExtraInputs> = {}
): ITransaction {
  return {
    id,
    type: 'swap',
    accountId: 'account-1',
    initiatedAt: NOW - 100,
    completedAt: NOW - 50,
    status: ITransactionStatus.Completed,
    displayIcon: 'SWAP',
    amount: 100n,
    faucetId: 'faucet-offered',
    noteType: NoteTypeEnum.Private,
    extraInputs: {
      requestedFaucetId: 'faucet-requested',
      requestedAmount: 200n,
      orderId: '42',
      expiresAt: NOW + 3600,
      orderNoteBytes: NOTE,
      ...extra
    },
    ...overrides
  };
}

const accepted = (state: 'live' | 'settling' | 'done'): PostOrderAnswer => ({ kind: 'accepted', noteId: '0xn', state });
const retry = (retryAfterSeconds = 2, reason = 'busy'): PostOrderAnswer => ({
  kind: 'retry',
  status: 429,
  reason,
  retryAfterSeconds
});
const rejected = (
  status: number,
  error: 'invalid' | 'pair_not_traded' | 'too_large' | 'content_type',
  reason: string
) => ({ kind: 'rejected', status, error, reason }) satisfies PostOrderAnswer;

async function solverPostOf(id: string): Promise<ISwapSolverPost | undefined> {
  const row = await transactions.get(id);
  return row?.extraInputs?.solverPost;
}

/** One tick over the rows as the settlement tick reads them. */
async function tick(nowSeconds: number): Promise<void> {
  await postSolverOrders(await transactions.toArray(), nowSeconds, () => nowSeconds);
}

beforeEach(async () => {
  jest.clearAllMocks();
  __resetSolverOrderPostsForTests();
  jest.mocked(getPrivateSwapOrdersEnabled).mockReturnValue(true);
  jest.mocked(initBridgeConfig).mockResolvedValue({
    network: 'testnet',
    status: 'ready',
    config: null,
    derived: null,
    lastFetch: null
  });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await transactions.clear();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await transactions.clear();
});

describe('postSolverOrders', () => {
  it('posts a new order, starts it as pending, and keeps the state the solver answers', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockResolvedValue(accepted('live'));

    await tick(NOW);

    expect(postOrderNote).toHaveBeenCalledTimes(1);
    expect(jest.mocked(postOrderNote).mock.calls[0]![0]).toEqual(NOTE);
    expect(await solverPostOf('swap-1')).toEqual({
      state: 'live',
      firstAttemptAt: NOW,
      failures: 0,
      nextAttemptAt: NOW + SOLVER_POST_STATUS_CHECK_SECONDS
    });
  });

  it('posts a public order the same as a private one', async () => {
    await transactions.add(swapRow('public-1', { noteType: NoteTypeEnum.Public }));
    await transactions.add(swapRow('legacy-1', { noteType: undefined }));
    jest.mocked(postOrderNote).mockResolvedValue(accepted('live'));

    await tick(NOW);

    expect(postOrderNote).toHaveBeenCalledTimes(2);
    expect(await solverPostOf('public-1')).toMatchObject({ state: 'live', firstAttemptAt: NOW });
    expect(await solverPostOf('legacy-1')).toMatchObject({ state: 'live', firstAttemptAt: NOW });
  });

  it('checks the status of a live order only at its next attempt, and stops at done', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockResolvedValueOnce(accepted('live'));
    await tick(NOW);

    await tick(NOW + SOLVER_POST_STATUS_CHECK_SECONDS - 1);
    expect(postOrderNote).toHaveBeenCalledTimes(1);

    jest.mocked(postOrderNote).mockResolvedValueOnce(accepted('settling'));
    await tick(NOW + SOLVER_POST_STATUS_CHECK_SECONDS);
    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'settling' });

    jest.mocked(postOrderNote).mockResolvedValueOnce(accepted('done'));
    await tick(NOW + 2 * SOLVER_POST_STATUS_CHECK_SECONDS);
    expect(await solverPostOf('swap-1')).toEqual({ state: 'done', firstAttemptAt: NOW, failures: 0 });

    await tick(NOW + 10_000);
    expect(postOrderNote).toHaveBeenCalledTimes(3);
  });

  it('waits after a temporary failure for the longer of Retry-After and the backoff', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockResolvedValue(retry(30, 'busy'));

    await tick(NOW);
    expect(await solverPostOf('swap-1')).toEqual({
      state: 'pending',
      firstAttemptAt: NOW,
      failures: 1,
      reason: 'busy',
      nextAttemptAt: NOW + 30
    });

    await tick(NOW + 29);
    expect(postOrderNote).toHaveBeenCalledTimes(1);

    jest.mocked(postOrderNote).mockResolvedValue(retry(2, 'not_in_block'));
    await tick(NOW + 30);
    // The second failure in sequence waits 4 s: the backoff is longer than Retry-After.
    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'pending', failures: 2, nextAttemptAt: NOW + 34 });
  });

  it('keeps posting after five minutes of failures, with the backoff at its cap, and never cancels for time', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockResolvedValue(retry(2));

    let now = NOW;
    const waits: number[] = [];
    for (let i = 0; i < 12; i++) {
      await tick(now);
      const next = (await solverPostOf('swap-1'))?.nextAttemptAt ?? now;
      waits.push(next - now);
      now = next;
    }

    expect(waits.slice(0, 4)).toEqual([2, 4, 8, 16]);
    expect(waits.at(-1)).toBe(SOLVER_POST_BACKOFF_MAX_SECONDS);
    expect(now - NOW).toBeGreaterThan(5 * 60);
    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'pending', failures: 12, firstAttemptAt: NOW });
    expect(postOrderNote).toHaveBeenCalledTimes(12);
    expect(cancelSwapOrder).not.toHaveBeenCalled();

    jest.mocked(postOrderNote).mockResolvedValue(accepted('live'));
    await tick(now);
    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'live', failures: 0 });
  });

  it('keeps the state of an accepted order when a status check fails', async () => {
    await transactions.add(swapRow('swap-1', {}, { solverPost: { state: 'live', firstAttemptAt: NOW - 60 } }));
    jest.mocked(postOrderNote).mockResolvedValue(retry(5, 'unavailable'));

    await tick(NOW);

    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'live', failures: 1, reason: 'unavailable' });
  });

  it.each<[string, PostOrderAnswer]>([
    ['400 invalid', rejected(400, 'invalid', 'unfillable')],
    ['413 too_large', rejected(413, 'too_large', 'too_large')],
    ['415 content_type', rejected(415, 'content_type', 'expected octet-stream')],
    ['422 pair_not_traded', rejected(422, 'pair_not_traded', 'pair_not_traded')]
  ])('marks a private order rejected on %s and cancels it once', async (_name, answer) => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockResolvedValue(answer);

    await tick(NOW);

    expect(await solverPostOf('swap-1')).toEqual({
      state: 'rejected',
      firstAttemptAt: NOW,
      failures: 0,
      reason: answer.kind === 'rejected' ? answer.reason : ''
    });
    expect(cancelSwapOrder).toHaveBeenCalledWith('swap-1');

    // The order is still open at the second tick (it expires at NOW + 3600), so only the once-per-realm guard
    // stops a second cancel. The cancel mock stamps nothing, as a refused cancel does.
    await tick(NOW + 60);
    expect(postOrderNote).toHaveBeenCalledTimes(1);
    expect(cancelSwapOrder).toHaveBeenCalledTimes(1);
  });

  it('logs a 413 or a 415 as a wallet bug', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockResolvedValue(rejected(415, 'content_type', 'bad'));

    await tick(NOW);

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('wallet bug'),
      'swap-1',
      expect.objectContaining({ error: 'content_type' })
    );
  });

  it('marks a refused public order rejected and does not cancel it', async () => {
    await transactions.add(swapRow('public-1', { noteType: NoteTypeEnum.Public }));
    jest.mocked(postOrderNote).mockResolvedValue(rejected(422, 'pair_not_traded', 'pair_not_traded'));

    await tick(NOW);

    expect(await solverPostOf('public-1')).toMatchObject({ state: 'rejected' });
    expect(cancelSwapOrder).not.toHaveBeenCalled();
  });

  it('leaves a refused private order with Auto accept off to its expiry (#2635)', async () => {
    await transactions.add(swapRow('swap-1', {}, { autoConsume: false }));
    jest.mocked(postOrderNote).mockResolvedValue(rejected(422, 'pair_not_traded', 'pair_not_traded'));

    await tick(NOW);
    await tick(NOW + 60);

    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'rejected' });
    expect(cancelSwapOrder).not.toHaveBeenCalled();
  });

  it('keeps the tick alive when the cancel refuses', async () => {
    await transactions.add(swapRow('swap-1'));
    await transactions.add(swapRow('swap-2'));
    jest.mocked(postOrderNote).mockImplementation(async () => rejected(400, 'invalid', 'own_order'));
    jest.mocked(cancelSwapOrder).mockRejectedValue(new Error('Swap swap-1 has no open order to cancel'));

    await expect(tick(NOW)).resolves.toBeUndefined();

    expect(await solverPostOf('swap-1')).toMatchObject({ state: 'rejected' });
    expect(await solverPostOf('swap-2')).toMatchObject({ state: 'rejected' });
  });

  it('cancels a rejected private order whose cancel did not run', async () => {
    await transactions.add(swapRow('swap-1', {}, { solverPost: { state: 'rejected', reason: 'unfillable' } }));

    await tick(NOW);

    expect(postOrderNote).not.toHaveBeenCalled();
    expect(cancelSwapOrder).toHaveBeenCalledWith('swap-1');
  });

  it('does nothing while the feature is off', async () => {
    jest.mocked(getPrivateSwapOrdersEnabled).mockReturnValue(false);
    await transactions.add(swapRow('swap-1'));

    await tick(NOW);

    expect(postOrderNote).not.toHaveBeenCalled();
    expect(await solverPostOf('swap-1')).toBeUndefined();
  });

  it.each<[string, ITransaction]>([
    ['no note bytes', swapRow('x', {}, { orderNoteBytes: undefined })],
    ['a place transaction that is not complete', swapRow('x', { status: ITransactionStatus.GeneratingTransaction })],
    ['a row restored from a backup', swapRow('x', { restoredFromBackup: true })],
    ['a settled order', swapRow('x', {}, { settledAt: NOW - 1 })],
    ['a reclaimed order', swapRow('x', {}, { reclaimedAt: NOW - 1 })],
    ['a cancelled order', swapRow('x', {}, { expiryTriggeredAt: NOW - 1 })],
    ['an expired order', swapRow('x', {}, { expiresAt: NOW - 1 })],
    ['a done order', swapRow('x', {}, { solverPost: { state: 'done' } })]
  ])('does not post %s', async (_name, row) => {
    await transactions.add(row);

    await tick(NOW);

    expect(postOrderNote).not.toHaveBeenCalled();
    expect(initBridgeConfig).not.toHaveBeenCalled();
  });

  it('starts at most a bounded number of posts in one tick, the most overdue first', async () => {
    const rows = Array.from({ length: SOLVER_POSTS_PER_TICK + 2 }, (_, i) =>
      swapRow(`swap-${i}`, {}, { solverPost: { state: 'pending', nextAttemptAt: NOW - i } })
    );
    await transactions.bulkAdd(rows);
    jest.mocked(postOrderNote).mockResolvedValue(accepted('live'));

    await tick(NOW);

    expect(postOrderNote).toHaveBeenCalledTimes(SOLVER_POSTS_PER_TICK);
    expect(await solverPostOf(`swap-${SOLVER_POSTS_PER_TICK + 1}`)).toMatchObject({ state: 'live' });
    expect(await solverPostOf('swap-0')).toMatchObject({ state: 'pending' });
  });

  it('keeps one post in flight per row', async () => {
    await transactions.add(swapRow('swap-1'));
    let answer: (value: PostOrderAnswer) => void = () => {};
    jest.mocked(postOrderNote).mockReturnValue(
      new Promise<PostOrderAnswer>(resolve => {
        answer = resolve;
      })
    );

    const first = tick(NOW);
    await new Promise(resolve => setTimeout(resolve, 20));
    await tick(NOW);
    answer(accepted('live'));
    await first;

    expect(postOrderNote).toHaveBeenCalledTimes(1);
  });

  it('counts the next attempt from the time of the answer, not from the start of the tick', async () => {
    await transactions.add(swapRow('swap-1'));
    let clock = NOW;
    jest.mocked(postOrderNote).mockImplementation(async () => {
      clock = NOW + 30;
      return retry(2);
    });

    await postSolverOrders(await transactions.toArray(), NOW, () => clock);

    expect(await solverPostOf('swap-1')).toMatchObject({
      state: 'pending',
      firstAttemptAt: NOW,
      nextAttemptAt: NOW + 32
    });
  });

  it('starts no new post while the cap of posts is in flight', async () => {
    const rows = Array.from({ length: SOLVER_POSTS_IN_FLIGHT_MAX + 4 }, (_, i) =>
      swapRow(`swap-${i}`, {}, { solverPost: { state: 'pending', firstAttemptAt: NOW - 100, nextAttemptAt: NOW - i } })
    );
    await transactions.bulkAdd(rows);
    const answers: ((value: PostOrderAnswer) => void)[] = [];
    jest.mocked(postOrderNote).mockImplementation(
      () =>
        new Promise<PostOrderAnswer>(resolve => {
          answers.push(resolve);
        })
    );

    const first = tick(NOW);
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = tick(NOW);
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(postOrderNote).toHaveBeenCalledTimes(SOLVER_POSTS_IN_FLIGHT_MAX);
    answers.forEach(answer => answer(accepted('live')));
    await Promise.all([first, second]);
  });

  // A refusal that loses the race to a `done` write must not cancel: the order is filled, and a cancel would stamp
  // an expiry on a filled order.
  it('does not cancel a private order that another realm marked done while the refused post was out', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockImplementation(async () => {
      await transactions.update('swap-1', { 'extraInputs.solverPost': { state: 'done', firstAttemptAt: NOW } });
      return rejected(422, 'pair_not_traded', 'pair_not_traded');
    });

    await tick(NOW);

    expect(await solverPostOf('swap-1')).toEqual({ state: 'done', firstAttemptAt: NOW });
    expect(cancelSwapOrder).not.toHaveBeenCalled();
  });

  // A refused private order's funds must come back even after the document stops naming a solver.
  it('still cancels a rejected private order while the document names no solver, and posts nothing', async () => {
    jest.mocked(getPrivateSwapOrdersEnabled).mockReturnValue(false);
    await transactions.add(
      swapRow('swap-1', {}, { solverPost: { state: 'rejected', firstAttemptAt: NOW - 10, reason: 'invalid' } })
    );
    await transactions.add(swapRow('swap-2'));

    await tick(NOW);

    expect(cancelSwapOrder).toHaveBeenCalledTimes(1);
    expect(cancelSwapOrder).toHaveBeenCalledWith('swap-1');
    expect(postOrderNote).not.toHaveBeenCalled();
  });

  it('does not write over a done state that another realm wrote during the post', async () => {
    await transactions.add(swapRow('swap-1'));
    jest.mocked(postOrderNote).mockImplementation(async () => {
      await transactions.update('swap-1', { 'extraInputs.solverPost': { state: 'done', firstAttemptAt: NOW } });
      return retry(2);
    });

    await tick(NOW);

    expect(await solverPostOf('swap-1')).toEqual({ state: 'done', firstAttemptAt: NOW });
  });
});

describe('nextSolverPost', () => {
  it('keeps the first attempt time and resets the failures on an answer', () => {
    expect(
      nextSolverPost({ state: 'pending', firstAttemptAt: NOW - 900, failures: 7 }, accepted('settling'), NOW)
    ).toEqual({
      state: 'settling',
      firstAttemptAt: NOW - 900,
      failures: 0,
      nextAttemptAt: NOW + SOLVER_POST_STATUS_CHECK_SECONDS
    });
  });
});
