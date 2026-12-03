import { signalTransactionCompleted } from 'lib/backup/adopt-signal';
import { ITransactionStatus, type ITransaction, type IUsdcxBurn } from 'lib/miden/db/types';

import {
  isUsdcxDestinationPending,
  isUsdcxPayoutConfirmed,
  isUsdcxPayoutDelayed,
  pollUsdcxDestination
} from './destination-status';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () =>
    jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot()
}));
jest.mock('lib/backup/adopt-signal', () => ({ signalTransactionCompleted: jest.fn() }));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => mockNetwork }));
jest.mock('lib/miden/repo', () => ({
  transactions: { where: () => ({ modify: async (update: (row: ITransaction) => void) => update(stored) }) }
}));

const NOTE = '0x99bad506d2b462de98c4a9259fc390fc9d39af9bb0c8b3cd3652914b66ec0b3a';
const ATTEMPT = '166c8fa7-a020-45ac-90ec-739b0a647fa6';
const REPLACEMENT = 'b5c334a2-59f8-430c-8c62-83e501ccfaa9';
const HASH = '0x08724a0b1ba7dcbed2dae5b3df546e3fe5f66aa37f8724b34723f68af7d06e41';
const RECIPIENT = '0x9cd3a17a7856ed8a1d21eaed6a4171d50d657383';
const LOOKUP = 'https://usdcx.testnet.miden.io';
const CIRCLE = 'https://xreserve-api-testnet.circle.com';

const mapping = (id: string | null = ATTEMPT, revision = 257) => ({ withdrawal_id: id, revision });
const finalized = (id = ATTEMPT) => ({
  withdrawalId: id,
  burnTxId: NOTE,
  status: 'finalized',
  transactionHash: HASH
});
function row(burn: Partial<IUsdcxBurn> = {}): ITransaction {
  return {
    id: 'row',
    type: 'bridged-send',
    accountId: 'sender',
    initiatedAt: 1,
    status: ITransactionStatus.Completed,
    displayIcon: 'SEND',
    amount: 1_000_000n,
    extraInputs: {
      provider: 'usdcx',
      sourceFaucetId: 'faucet',
      destinationAddress: RECIPIENT,
      destinationNetwork: 11155111,
      claimStatus: 'not-applicable',
      usdcxBurn: { noteId: NOTE, destinationDomain: 0, phase: 'confirmed', ...burn }
    }
  };
}
const burnOf = () => stored.extraInputs?.usdcxBurn;

const reply = (body: object, status = 200) => ({ ok: status === 200, status, text: async () => JSON.stringify(body) });
const mockFetch = jest.fn();
let stored: ITransaction;
let mockNetwork = 'testnet';
let originalFetch: typeof globalThis.fetch;

beforeAll(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});
beforeEach(() => {
  jest.clearAllMocks();
  stored = row();
  mockNetwork = 'testnet';
  mockFetch.mockReset();
});

it.each(['confirmed', 'finalized'])('records Circle status %s and its hash using only the APIs', async status => {
  stored = row({ noteId: '0x' + NOTE.slice(2).toUpperCase() });
  mockFetch.mockResolvedValueOnce(reply(mapping())).mockResolvedValueOnce(reply({ ...finalized(), status }));

  await pollUsdcxDestination(stored);

  expect(mockFetch).toHaveBeenNthCalledWith(1, `${LOOKUP}/withdrawals/${NOTE}.json`, expect.any(Object));
  expect(mockFetch).toHaveBeenNthCalledWith(2, `${CIRCLE}/v1/withdrawal/${ATTEMPT}`, expect.any(Object));
  expect(burnOf()).toMatchObject({ payout: { transactionHash: HASH }, withdrawal: { id: ATTEMPT, revision: 257 } });
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);

  if (status === 'finalized') {
    await pollUsdcxDestination(stored);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  }
});

it('polls the saved Circle attempt after showing a confirmed payout hash until finalization', async () => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'confirmed' }))
    .mockResolvedValueOnce(reply(finalized()));

  await pollUsdcxDestination(stored);
  expect(isUsdcxPayoutConfirmed(burnOf())).toBe(true);
  expect(burnOf()?.payout?.transactionHash).toBe(HASH);

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenNthCalledWith(3, `${CIRCLE}/v1/withdrawal/${ATTEMPT}`, expect.any(Object));

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('enriches a finalized attempt without a hash without reopening it', async () => {
  const circleAttempt = `${CIRCLE}/v1/withdrawal/${ATTEMPT}`;
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), transactionHash: '0x1234' }))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'expired' }))
    .mockResolvedValueOnce(reply(finalized()));

  await pollUsdcxDestination(stored);
  expect(burnOf()?.withdrawal?.status).toBe('finalized');
  expect(burnOf()?.payout).toEqual({});

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenNthCalledWith(3, circleAttempt, expect.any(Object));
  expect(burnOf()?.withdrawal?.status).toBe('finalized');
  expect(burnOf()?.payout).toEqual({});

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenNthCalledWith(4, circleAttempt, expect.any(Object));
  expect(burnOf()?.withdrawal?.status).toBe('finalized');
  expect(burnOf()?.payout).toEqual({ transactionHash: HASH });

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenCalledTimes(4);
});

it('replaces the provisional hash once a finalized response supplies the canonical hash', async () => {
  const provisionalHash = `0x${'a'.repeat(64)}`;
  const circleAttempt = `${CIRCLE}/v1/withdrawal/${ATTEMPT}`;
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'confirmed', transactionHash: provisionalHash }))
    .mockResolvedValueOnce(reply({ ...finalized(), transactionHash: '0x1234' }))
    .mockResolvedValueOnce(reply(finalized()));

  await pollUsdcxDestination(stored);
  expect(burnOf()?.payout).toEqual({ transactionHash: provisionalHash });

  await pollUsdcxDestination(stored);
  expect(burnOf()?.withdrawal?.status).toBe('finalized');
  expect(burnOf()?.payout).toEqual({ transactionHash: provisionalHash });

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenNthCalledWith(4, circleAttempt, expect.any(Object));
  expect(burnOf()?.payout).toEqual({ transactionHash: HASH });

  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenCalledTimes(4);
});

it('signals backup on the first Circle failure before a payout exists', async () => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'failed' }));

  await pollUsdcxDestination(stored);
  expect(burnOf()?.withdrawal?.status).toBe('failed');
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);

  await pollUsdcxDestination(stored);
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);
});

it('clears the confirmed payout on expiry and looks up a replacement without refetching the expired attempt', async () => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'confirmed' }))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'expired' }))
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply(mapping(REPLACEMENT, 258)))
    .mockResolvedValueOnce(reply(finalized(REPLACEMENT)));

  await pollUsdcxDestination(stored);
  expect(burnOf()?.payout?.transactionHash).toBe(HASH);

  await pollUsdcxDestination(stored);
  expect(isUsdcxPayoutConfirmed(burnOf())).toBe(false);
  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenCalledTimes(4);

  await pollUsdcxDestination(stored);
  expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
    `${LOOKUP}/withdrawals/${NOTE}.json`,
    `${CIRCLE}/v1/withdrawal/${ATTEMPT}`,
    `${CIRCLE}/v1/withdrawal/${ATTEMPT}`,
    `${LOOKUP}/withdrawals/${NOTE}.json`,
    `${LOOKUP}/withdrawals/${NOTE}.json`,
    `${CIRCLE}/v1/withdrawal/${REPLACEMENT}`
  ]);
  expect(burnOf()).toMatchObject({ withdrawal: { id: REPLACEMENT, revision: 258 }, payout: { transactionHash: HASH } });
});

it('clears the confirmed payout and stops polling when Circle reports failure', async () => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'confirmed' }))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'failed' }));

  await pollUsdcxDestination(stored);
  expect(burnOf()?.payout?.transactionHash).toBe(HASH);

  await pollUsdcxDestination(stored);
  expect(isUsdcxPayoutConfirmed(burnOf())).toBe(false);
  await pollUsdcxDestination(stored);
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('uses the mainnet public endpoints for a mainnet burn', async () => {
  stored = row({ sourceNetwork: 'mainnet' });
  mockNetwork = 'mainnet';
  mockFetch.mockResolvedValueOnce(reply(mapping())).mockResolvedValueOnce(reply(finalized()));

  await pollUsdcxDestination(stored);

  expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
    `https://usdcx.mainnet.miden.io/withdrawals/${NOTE}.json`,
    `https://xreserve-api.circle.com/v1/withdrawal/${ATTEMPT}`
  ]);
});

it.each([
  reply({}, 404),
  reply(mapping(null)),
  reply(mapping('not-a-uuid')),
  reply({ withdrawal_id: ATTEMPT, revision: '257' })
])('keeps checking when the Miden response has no usable withdrawal ID', async response => {
  mockFetch.mockResolvedValueOnce(response);
  await pollUsdcxDestination(stored);

  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(burnOf()?.payout).toBeUndefined();
});

it.each([
  ['created', undefined, true],
  ['verified', undefined, true],
  ['expired', 'expired', true],
  ['failed', 'failed', false]
])('records no payout for Circle status %s', async (status, savedStatus, pending) => {
  mockFetch.mockResolvedValueOnce(reply(mapping())).mockResolvedValueOnce(reply({ ...finalized(), status }));

  await pollUsdcxDestination(stored);

  const burn = burnOf()!;
  expect(burn.withdrawal).toEqual({ id: ATTEMPT, revision: 257, status: savedStatus });
  expect(burn.payout).toBeUndefined();
  expect(isUsdcxDestinationPending(burn)).toBe(pending);
});

it.each([{ withdrawalId: REPLACEMENT }, { burnTxId: HASH }])('ignores a Circle response with %j', async fields => {
  mockFetch.mockResolvedValueOnce(reply(mapping())).mockResolvedValueOnce(reply({ ...finalized(), ...fields }));

  await pollUsdcxDestination(stored);

  expect(burnOf()?.payout).toBeUndefined();
});

it('switches to a higher revision after an expired attempt', async () => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'expired' }))
    .mockResolvedValueOnce(reply(mapping(REPLACEMENT, 258)))
    .mockResolvedValueOnce(reply(finalized(REPLACEMENT)));

  await pollUsdcxDestination(stored);
  await pollUsdcxDestination(stored);

  expect(mockFetch).toHaveBeenLastCalledWith(`${CIRCLE}/v1/withdrawal/${REPLACEMENT}`, expect.any(Object));
  expect(burnOf()).toMatchObject({ withdrawal: { id: REPLACEMENT, revision: 258 }, payout: { transactionHash: HASH } });
});

it.each([256, 257])('ignores a conflicting mapping at revision %s', async revision => {
  stored = row({ withdrawal: { id: REPLACEMENT, revision: 257 } });
  mockFetch.mockResolvedValueOnce(reply(mapping(ATTEMPT, revision)));

  await pollUsdcxDestination(stored);

  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(burnOf()?.withdrawal).toEqual({ id: REPLACEMENT, revision: 257 });
});

it('discards a payout result if a newer mapping was saved during the request', async () => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockImplementationOnce(async () => {
      await pollUsdcxDestination(stored);
      return reply(finalized());
    })
    .mockResolvedValueOnce(reply(mapping(null, 258)));

  await pollUsdcxDestination(stored);

  expect(burnOf()?.withdrawal).toEqual({ id: null, revision: 258 });
  expect(burnOf()?.payout).toBeUndefined();
  expect(signalTransactionCompleted).not.toHaveBeenCalled();
});

it('saves a replacement before reading Circle so a failed read cannot revive the old ID', async () => {
  stored = row({ withdrawal: { id: ATTEMPT, revision: 257 } });
  mockFetch.mockResolvedValueOnce(reply(mapping(REPLACEMENT, 258))).mockResolvedValueOnce(reply({}, 503));
  await expect(pollUsdcxDestination(stored)).rejects.toThrow('503');

  mockFetch.mockResolvedValueOnce(reply(mapping()));
  await pollUsdcxDestination(stored);

  expect(burnOf()?.withdrawal).toEqual({ id: REPLACEMENT, revision: 258 });
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it.each([undefined, '0x1234'])('confirms without a usable hash (%s) and saves a link when it arrives', async hash => {
  mockFetch
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'confirmed', transactionHash: hash }))
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply({ ...finalized(), status: 'confirmed', transactionHash: hash }))
    .mockResolvedValueOnce(reply(mapping()))
    .mockResolvedValueOnce(reply(finalized()));

  await pollUsdcxDestination(stored);
  expect(burnOf()?.payout).toEqual({});
  expect(isUsdcxPayoutConfirmed(burnOf())).toBe(true);
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);

  await pollUsdcxDestination(stored);
  expect(signalTransactionCompleted).toHaveBeenCalledTimes(1);

  await pollUsdcxDestination(stored);
  expect(burnOf()?.payout).toEqual({ transactionHash: HASH });
});

it('replaces the saved confirmation without a hash when the withdrawal ID changes', async () => {
  stored = row({ withdrawal: { id: ATTEMPT, revision: 257 }, payout: {} });
  mockFetch
    .mockResolvedValueOnce(reply(mapping(REPLACEMENT, 258)))
    .mockResolvedValueOnce(reply({ ...finalized(REPLACEMENT), status: 'created' }));

  await pollUsdcxDestination(stored);

  expect(burnOf()?.withdrawal).toEqual({ id: REPLACEMENT, revision: 258 });
  expect(burnOf()?.payout).toBeUndefined();
});

it('skips a restored, unpaid-unconfirmed, legacy-paid, or other-network burn', async () => {
  await pollUsdcxDestination({ ...stored, restoredFromBackup: true });
  await pollUsdcxDestination(row({ phase: 'consuming' }));
  await pollUsdcxDestination(row({ destinationBalanceConfirmed: { balance: '500', blockNumber: '9' } }));
  await pollUsdcxDestination(row({ sourceNetwork: 'mainnet' }));

  expect(mockFetch).not.toHaveBeenCalled();
});

it('shows delay for an unpaid burn after two hours without requiring a snapshot', () => {
  const now = 10_000_000;
  const burn = burnOf();
  expect(isUsdcxPayoutDelayed(burn, now - 7_199_999, now)).toBe(false);
  expect(isUsdcxPayoutDelayed(burn, now - 7_200_000, now)).toBe(true);
  expect(isUsdcxPayoutDelayed(burn, now - 7_200_000, now, true)).toBe(false);
  expect(isUsdcxDestinationPending({ noteId: 'invalid', destinationDomain: 0, phase: 'confirmed' })).toBe(false);
});
