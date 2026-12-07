import {
  decodeRelayDepositForm,
  encodeRelayDepositForm,
  pendingRelayDepositOf,
  relayRouteOf,
  startPendingRelayDeposit,
  type RelayDepositFields,
  type RelayDepositForm
} from './relay-deposit-record';

const mockStorage = new Map<string, unknown>();
const mockTurns: string[] = [];
let mockPutFailure: Error | null = null;
const mockTurnTails = new Map<string, Promise<void>>();
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: async (key: string) => mockStorage.get(key),
  putToStorage: async (key: string, value: unknown) => {
    if (mockPutFailure !== null) throw mockPutFailure;
    mockStorage.set(key, value);
  },
  inStorageTurn: <T>(name: string, operation: () => Promise<T>) => {
    mockTurns.push(name);
    const run = (mockTurnTails.get(name) ?? Promise.resolve()).then(operation);
    mockTurnTails.set(
      name,
      run.then(
        () => undefined,
        () => undefined
      )
    );
    return run;
  }
}));

const ACCOUNT = 'mtst1account';
const KEY = `relay_pending_deposits_v1:${ACCOUNT}`;
const deposit = (id: string, createdAt: number): RelayDepositFields => ({
  id,
  accountPublicKey: ACCOUNT,
  address: '0x00000000000000000000000000000000000000e5',
  chainId: 1,
  route: 'agglayer',
  token: { address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', decimals: 18 },
  amount: '1',
  amountBaseUnits: '1000000000000000000',
  createdAt
});

beforeEach(() => {
  mockStorage.clear();
  mockTurns.length = 0;
  mockPutFailure = null;
  mockTurnTails.clear();
});

describe('relay deposit form', () => {
  it.each([
    ['ETH', 'ETH'],
    ['the engine USDC', 'USDC'],
    ['Circle USDC', 'CIRCLE_USDC'],
    ['an Epoch token', { kind: 'epoch', key: 'POL' }],
    ['an ERC-20', { kind: 'erc20', contractAddress: '0x00000000000000000000000000000000000000c0' }]
  ] satisfies [string, RelayDepositForm['token']][])('reads back %s', (_case, token) => {
    const form: RelayDepositForm = { token, chainId: 8453, route: 'epoch', amount: '12.5' };
    expect(decodeRelayDepositForm(encodeRelayDepositForm(form))).toEqual(form);
  });

  it.each(['agglayer', 'epoch', 'usdcx'] satisfies RelayDepositForm['route'][])('reads back the %s route', route => {
    const form: RelayDepositForm = { token: 'CIRCLE_USDC', chainId: 5042002, route, amount: '2' };
    expect(decodeRelayDepositForm(encodeRelayDepositForm(form))).toEqual(form);
  });

  it.each([
    ['no form', undefined],
    ['an unknown token', { tokenKind: 'SOL', tokenId: '', chainId: '1', route: 'agglayer', amount: '1' }],
    ['a bad route', { tokenKind: 'ETH', tokenId: '', chainId: '1', route: 'near-intents', amount: '1' }],
    ['a bad amount', { tokenKind: 'ETH', tokenId: '', chainId: '1', route: 'agglayer', amount: '1.' }],
    ['a bad chain', { tokenKind: 'ETH', tokenId: '', chainId: '-1', route: 'agglayer', amount: '1' }],
    ['a bad contract', { tokenKind: 'erc20', tokenId: '0xC0', chainId: '1', route: 'agglayer', amount: '1' }],
    ['a bad Epoch key', { tokenKind: 'epoch', tokenId: 'a b', chainId: '1', route: 'agglayer', amount: '1' }]
  ])('refuses %s', (_case, form) => {
    expect(decodeRelayDepositForm(form)).toBeNull();
  });
});

describe('relayRouteOf', () => {
  it('gives the route of a record whose id the screen knows', () => {
    expect(relayRouteOf({ route: 'usdcx' })).toBe('usdcx');
  });

  it('gives null for no record and for an id the screen does not know', () => {
    expect(relayRouteOf(null)).toBeNull();
    expect(relayRouteOf({ route: 'other-route' })).toBeNull();
  });
});

describe('pendingRelayDepositOf', () => {
  it('gives the record that the parser reads back', () => {
    expect(pendingRelayDepositOf(deposit('a', 1))).toEqual(deposit('a', 1));
  });

  it('gives null for a record that does not parse', () => {
    expect(pendingRelayDepositOf({ ...deposit('a', 1), amountBaseUnits: '0' })).toBeNull();
  });
});

describe('startPendingRelayDeposit', () => {
  const START_TURN = `${KEY}:start:a`;

  it('keeps the record while the start runs, and removes it once the start made a row', async () => {
    mockStorage.set(KEY, [deposit('b', 2), deposit('a', 1)]);
    const seen: unknown[] = [];

    await expect(
      startPendingRelayDeposit(ACCOUNT, 'a', async started => {
        seen.push(started, mockStorage.get(KEY));
        return true;
      })
    ).resolves.toBe('started');

    // The start got the record, and the record was still stored while it ran: a page that ends there loses nothing.
    expect(seen).toEqual([deposit('a', 1), [deposit('b', 2), deposit('a', 1)]]);
    expect(mockStorage.get(KEY)).toEqual([deposit('b', 2)]);
    // The start has a turn of its own, so the removal can take the turn of the list.
    expect(mockTurns[0]).toBe(START_TURN);
    expect(mockTurns).toContain(KEY);
  });

  it('leaves the record when the start made no row', async () => {
    mockStorage.set(KEY, [deposit('a', 1)]);

    await expect(startPendingRelayDeposit(ACCOUNT, 'a', async () => false)).resolves.toBe('not-started');
    expect(mockStorage.get(KEY)).toEqual([deposit('a', 1)]);
  });

  it('leaves the record when the start throws, and gives the error to the caller', async () => {
    mockStorage.set(KEY, [deposit('a', 1)]);
    const failure = new Error('the row was not written');

    await expect(
      startPendingRelayDeposit(ACCOUNT, 'a', async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(mockStorage.get(KEY)).toEqual([deposit('a', 1)]);
  });

  it('still says started when the record cannot be removed after the row exists', async () => {
    mockStorage.set(KEY, [deposit('a', 1)]);
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPutFailure = new Error('the storage is full');

    await expect(startPendingRelayDeposit(ACCOUNT, 'a', async () => true)).resolves.toBe('started');
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it('does not run the start for a deposit that is not there', async () => {
    mockStorage.set(KEY, [deposit('b', 2)]);
    const start = jest.fn(async () => true);

    await expect(startPendingRelayDeposit(ACCOUNT, 'a', start)).resolves.toBe('gone');
    expect(start).not.toHaveBeenCalled();
    expect(mockStorage.get(KEY)).toEqual([deposit('b', 2)]);
  });

  it('serializes two starts of one deposit, so the second finds it gone', async () => {
    mockStorage.set(KEY, [deposit('a', 1)]);
    let finishFirst!: () => void;
    const firstStart = new Promise<void>(resolve => {
      finishFirst = resolve;
    });
    const start = jest.fn(async () => {
      if (start.mock.calls.length === 1) await firstStart;
      return true;
    });

    const first = startPendingRelayDeposit(ACCOUNT, 'a', start);
    await Promise.resolve();
    const second = startPendingRelayDeposit(ACCOUNT, 'a', start);
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(1);
    finishFirst();
    await expect(first).resolves.toBe('started');
    await expect(second).resolves.toBe('gone');
    expect(start).toHaveBeenCalledTimes(1);
  });
});
