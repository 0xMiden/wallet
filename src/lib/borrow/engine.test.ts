import { type Address, zeroAddress } from 'viem';

import { clearEarnSubmissionLocksForTests } from 'lib/epoch/earn-submission-lock';
import type { EpochSendArgs } from 'lib/epoch/epoch-send';
import { RelayRefusedError, RelayRevertedError, RelayUnknownOutcomeError } from 'lib/evm-relay/errors';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type { ITransaction } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';

import type { BorrowBatch } from './batches';
import {
  advanceLoan,
  BorrowAddressTakenError,
  BorrowBusyError,
  BorrowUnavailableError,
  bringBack,
  followLateTrips,
  type LoanDeps,
  markBorrowSaleSeen,
  openLoan,
  retryRefusedLoan,
  startLoanOperation
} from './engine';
import { debtWithReserve, newLoanPosition } from './math';
import { recordFailure } from './operation';
import {
  BorrowQuoteError,
  type LoanActionQuote,
  type LoanReturnQuote,
  type LoanTripOut,
  type OpenLoanQuote
} from './quote';
import type { BorrowLoanRecord } from './record';
import type { LoanBatch } from './relay';
import { changeLoan, getLoan, withLoanLock } from './repo';
import { TEST_BASE_MARKET } from './testing';
import { type RelayMood, World } from './testing-world';
import type { BorrowDepositRecord, BorrowLoan } from './types';
import { recordLoanPosition } from './watch';

const mockAccount = 'mtst1account';
const mockAddressOf = (index: number): Address => `0x${(index + 1).toString(16).padStart(40, '0')}`;
const LOAN_ID = `${mockAccount}:0`;
const ETH = 10n ** 18n;
const USDC = 1_000_000n;

let mockWorld: World;
/** What the relay does with the next batches, in order. */
let mockMoods: (RelayMood | 'refuses-quote' | 'signs-late' | 'fine')[] = [];
/** A page that the browser put aside gets its signature when this runs. */
let mockWakePage: () => void = () => undefined;
let mockRelayReady = true;
/** What happens to the Miden transaction of a send. */
let mockSend: 'arrives' | 'dies-before-row' | 'fails' | 'fails-after-submit' | 'no-solver' | 'slow-solver' = 'arrives';
/** What Epoch says about each trip. */
let mockFill: 'pending' | 'confirmed' | 'failed' = 'pending';
/** Aave gives this part of what was sent. */
let mockArrivesBps = 9_995n;
let mockUsedNonces = new Map<string, number>();
let mockNow = 0;

/** True while work of the open wallet waits for ever, at the place where the test closes the wallet. */
let mockStuck = false;
const mockNever = () => {
  mockStuck = true;
  return new Promise<never>(() => undefined);
};

// One test here can make hundreds of steps.
jest.setTimeout(20_000);

jest.mock('lib/store', () => ({
  useWalletStore: {
    getState: () => ({ getBorrowLoanAddress: async (_id: string, index: number) => mockAddressOf(index) })
  }
}));
jest.mock('lib/remote-config/runtime', () => {
  const config = jest.requireActual<typeof import('lib/epoch/testing/bridge-config')>(
    'lib/epoch/testing/bridge-config'
  );
  return config.remoteConfigRuntimeMock(() => config.TEST_BRIDGE_CONFIG_SNAPSHOT);
});
jest.mock('lib/remote-config/values', () => {
  const { TEST_BASE_MARKET: market } = jest.requireActual<typeof import('./testing')>('./testing');
  return {
    ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
    selectBorrowMarkets: () => [market],
    selectBorrowMarket: () => market,
    getBorrowRelayChain: () => ({ chainId: market.chainId, maxFeeMicroUsd: '50000' })
  };
});
jest.mock('lib/miden-chain/native-asset', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset'),
  getNativeAssetId: async () => 'usdcx-faucet'
}));
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: () => `0x${'AB'.repeat(32)}` }));
jest.mock('lib/miden/spending-limits/queue', () => ({ assessOutgoingSpendingLimitDetails: async () => undefined }));
jest.mock('./reads', () => ({
  readBorrowMarkets: async () => new Map([[mockWorld.state().market.id, mockWorld.state()]]),
  readLoanPositions: async (queries: { key: string; address: Address }[]) =>
    new Map(queries.map(({ key, address }) => [key, mockWorld.position(address)])),
  borrowClientFor: () => ({
    getTransactionCount: async ({ address }: { address: Address }) => mockUsedNonces.get(address) ?? 0
  })
}));
jest.mock('./eth-return', () => ({
  readEthLock: async (_chain: number, address: Address) => mockWorld.lock(address),
  readEthLocks: async (_chain: number, addresses: Address[]) => addresses.map(address => mockWorld.lock(address)),
  sampleDepositCalls: (_lock: object, wei: bigint) => mockWorld.deposit(wei).calls,
  buildEthDeposit: async (_loan: object, _lock: object, wei: bigint) => {
    if (wei > mockWorld.epochLimitWei) throw Object.assign(new Error('no quote'), { code: 'NO_QUOTE_AVAILABLE' });
    return mockWorld.deposit(wei);
  },
  depositOutputWei: ({ wei }: BorrowDepositRecord) => BigInt(wei),
  epochHasDeposit: async (_loan: object, { nonce }: BorrowDepositRecord) => mockWorld.knowsIntent(nonce),
  startEpochTrip: async (_loan: object, { nonce, wei }: BorrowDepositRecord) => {
    if (mockWorld.epochRefusesIntent) {
      const { APIError: Refusal } = jest.requireActual<typeof import('@epoch-protocol/epoch-intents-sdk')>(
        '@epoch-protocol/epoch-intents-sdk'
      );
      throw new Refusal('no', 400);
    }
    mockWorld.startTrip(nonce, BigInt(wei));
  },
  lockCallOf: (kind: 'enable' | 'disable' | 'withdraw') => mockWorld.lockCall(kind)
}));
jest.mock('./quote', () => {
  const actual = jest.requireActual<typeof import('./quote')>('./quote');
  const { BorrowQuoteError } = actual;
  const price = async ({
    build,
    limitMicroUsd,
    provisionalFeeUnits = 0n
  }: Parameters<typeof actual.priceBorrowBatch>[0]) => {
    const first: BorrowBatch = await build(provisionalFeeUnits);
    const { feeMicroUsd, feeWei, feeUsdc } = mockWorld;
    if (feeMicroUsd > limitMicroUsd) {
      throw new BorrowQuoteError('fee-too-high', 'fee', { fee: { microUsd: feeMicroUsd, limitMicroUsd } });
    }
    const token = first.fee.address;
    const fee = token === zeroAddress ? feeWei : feeUsdc;
    const quote = {
      chainId: 8453,
      token,
      recipient: token,
      fee,
      gas: 1n,
      sequence: 0n,
      validUntil: 1,
      signature: '0x',
      tokenValue: { decimals: first.fee.decimals, priceMicroUsd: 1n }
    };
    return { batch: await build(fee), quote, feeMicroUsd, limitMicroUsd };
  };
  return {
    ...actual,
    quoteLoanBurn: async ({ budget }: { budget: bigint }) => mockWorld.burn(budget),
    priceBorrowBatch: async (input: Parameters<typeof actual.priceBorrowBatch>[0]) => {
      try {
        return await price(input);
      } catch (error) {
        if (error instanceof BorrowQuoteError || error instanceof TypeError) throw error;
        throw new BorrowQuoteError('unavailable', 'no quote', { cause: error });
      }
    }
  };
});
jest.mock('./relay', () => {
  const actual = jest.requireActual<typeof import('./relay')>('./relay');
  return {
    BorrowUnavailableError: actual.BorrowUnavailableError,
    assertRelayTakesBorrow: async () => {
      if (!mockRelayReady) throw new actual.BorrowUnavailableError('no');
    },
    checkLoanJob: async (_loan: object, job: RelayJobRef) => mockWorld.check(job),
    sendLoanBatch: async (_loan: object, { calls, fee, lockId, deadline, onJob }: LoanBatch) => {
      const mood = mockMoods.shift() ?? 'fine';
      if (fee === undefined && lockId === undefined) throw new Error('a batch with no fee');
      if (fee !== undefined && calls.length > 7) throw new Error('too many calls');
      if (deadline !== undefined && deadline < mockNow / 1000) throw new Error('the deadline is over');
      if (mood === 'refuses-quote') throw new RelayRefusedError('quote-expired');
      if (mood === 'dies-unsigned') await mockNever();
      if (mood === 'signs-late') {
        await new Promise<void>(resolve => {
          mockWakePage = resolve;
          mockStuck = true;
        });
      }
      const outcome = mood === 'reverts' || mood === 'expires' ? mood : 'runs';
      const { ref, run } = mockWorld.post({ calls, fee }, outcome);
      await onJob(ref);
      if (mood === 'dies-unsent') await mockNever();
      run();
      if (mood === 'dies-sent') await mockNever();
      if (mood === 'silent') throw new RelayUnknownOutcomeError(ref);
      if (mood === 'reverts') throw new RelayRevertedError(ref.id, ref.id);
    }
  };
});
jest.mock('lib/epoch/epoch-send', () => ({
  bridgeEpochSend: async (args: EpochSendArgs) => {
    if (mockSend === 'dies-before-row') await mockNever();
    const id = `send-${args.borrow?.operationId}`;
    const submitClaimed = mockSend === 'fails-after-submit';
    const failed = mockSend === 'fails' || submitClaimed;
    const row: ITransaction = {
      id,
      type: 'bridged-send',
      accountId: args.senderPublicKey,
      amount: args.amount,
      faucetId: args.faucetId,
      status: failed ? 3 : 2,
      initiatedAt: Math.floor(mockNow / 1000),
      displayIcon: 'DEFAULT',
      extraInputs: {
        borrow: args.borrow,
        provider: 'epoch',
        reclaimNoteId: `note-${id}`,
        submitClaimed: submitClaimed ? true : undefined,
        intentNonce: mockSend === 'no-solver' || failed ? undefined : '5'
      }
    };
    await Repo.transactions.add(row);
    mockSent.push(args);
    if (failed) throw new Error('the send failed');
    if (mockSend === 'arrives') mockArrive(args);
    return { txId: id };
  },
  pollEpochIntentFill: async () => ({ status: mockFill })
}));

const mockSent: EpochSendArgs[] = [];
/** Sends of the tests use the EVM units also on Miden. */
function mockArrive({ amount, faucetId }: EpochSendArgs): void {
  const units = (amount * mockArrivesBps) / 10_000n;
  if (faucetId === 'eth') mockWorld.money.eth += units;
  else mockWorld.money.usdc += units;
}

const deps = (onStarted?: LoanDeps['onStarted']): LoanDeps => ({
  signTransaction: async () => new Uint8Array(),
  guardianProvider: {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: async () => ''
  },
  onStarted
});

const trip = (token: 'ETH' | 'USDC', units: bigint): LoanTripOut => ({
  token,
  faucetId: token === 'ETH' ? 'eth' : 'usdc',
  midenDecimals: 8,
  midenUnits: units,
  units,
  expected: (units * 9_995n) / 10_000n,
  minimum: (units * 9_990n) / 10_000n
});

const base = () => ({
  market: TEST_BASE_MARKET,
  state: mockWorld.state(),
  accountId: mockAccount,
  address: mockAddressOf(0),
  fees: [],
  feesMicroUsd: 0n,
  feeLimitMicroUsd: 50_000n,
  aboveUsualFee: false,
  quotedAt: mockNow
});

const openQuote = (wei = ETH, borrowUnits = 900n * USDC): OpenLoanQuote => ({
  ...base(),
  kind: 'open',
  ltvBps: 3_000n,
  borrowUnits,
  position: newLoanPosition(wei, borrowUnits),
  send: trip('ETH', wei),
  receive: { token: 'USDC', expected: borrowUnits, minimum: borrowUnits }
});

const actionQuote = (input: Pick<LoanActionQuote, 'kind' | 'amount'> & Partial<LoanActionQuote>): LoanActionQuote => ({
  ...base(),
  closes: false,
  position: mockWorld.position(mockAddressOf(0)),
  returnFeeLimitMicroUsd: 200_000n,
  returnParts: 1,
  ...input
});

const returnQuote = (input: Partial<LoanReturnQuote> = {}): LoanReturnQuote => ({
  ...base(),
  kind: 'return',
  returnFeeLimitMicroUsd: 200_000n,
  returnParts: 1,
  receiveEth: { token: 'ETH', expected: 1n, minimum: 1n },
  receiveUsdc: { token: 'USDC', expected: 1n, minimum: 1n },
  staysWei: 0n,
  staysUsdcUnits: 0n,
  ...input
});

const loanNow = async (): Promise<BorrowLoanRecord> => {
  const loan = await getLoan(LOAN_ID);
  if (loan === undefined) throw new Error('no loan');
  return loan;
};

/** The claim pairing of the wallet: money that is on its way to Miden arrives. */
async function deliver(): Promise<void> {
  const rows = await Repo.transactions.where('type').equals('bridged-receive').toArray();
  for (const row of rows) {
    if (row.extraInputs?.phase !== 'delivering') continue;
    await Repo.transactions.put({ ...row, extraInputs: { ...row.extraInputs, phase: 'received' } });
  }
}

/** Waits until no work on the loan runs. */
const idle = () => withLoanLock(LOAN_ID, async () => undefined);

/** The open wallet: it advances the loan every few seconds until its operation ends. */
async function drive(limit = 400): Promise<BorrowLoanRecord> {
  for (let pass = 0; pass < limit; pass += 1) {
    await advanceLoan(LOAN_ID);
    await idle();
    const loan = await loanNow();
    const { operation: op } = loan;
    if (op?.status !== 'running' && op?.job === undefined && op?.executedAt === undefined) return loan;
    await deliver();
    mockNow += 10_000;
  }
  throw new Error(`the operation does not end: ${JSON.stringify((await loanNow()).operation)}`);
}

/** The wallet closes: no promise of it goes on, and its locks are free. */
const closeWallet = () => {
  clearEarnSubmissionLocksForTests();
  mockStuck = false;
};
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits until `work` and the steps behind it end, or until they wait for ever. It does not count time. */
async function settle(work: Promise<object | void> = Promise.resolve()): Promise<void> {
  let ended = false;
  work
    .catch(() => undefined)
    .then(idle)
    .catch(() => undefined)
    .then(() => {
      ended = true;
    });
  while (!ended && !mockStuck) await pause(1);
}

async function openOne(quote = openQuote()): Promise<BorrowLoanRecord> {
  await openLoan({ quote, accountId: mockAccount }, deps());
  const loan = await drive();
  // The next read must be later than the time that a node needs to settle.
  mockNow += 60_000;
  return loan;
}

const received = async (symbol: string): Promise<ITransaction[]> =>
  (await Repo.transactions.where('type').equals('bridged-receive').toArray()).filter(
    row => row.extraInputs?.sourceSymbol === symbol
  );

beforeEach(async () => {
  mockNow = 1_790_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockWorld = new World(mockAddressOf(0), () => mockNow);
  mockMoods = [];
  mockRelayReady = true;
  mockSend = 'arrives';
  mockFill = 'pending';
  mockArrivesBps = 9_995n;
  mockUsedNonces = new Map();
  mockSent.length = 0;
  await Repo.borrowLoans.clear();
  await Repo.transactions.clear();
});

afterEach(() => {
  closeWallet();
  jest.restoreAllMocks();
});

describe('openLoan', () => {
  it('locks the ETH, borrows one time and sends the USDC to Miden', async () => {
    const loan = await openOne();
    const { money } = mockWorld;
    expect(loan).toMatchObject({ phase: 'open', borrowedUnits: '900000000', operation: { status: 'done' } });
    expect(loan.lastKnown).toMatchObject({ collateralWei: money.collateral.toString(), debtUnits: '900000000' });
    expect(mockSent).toHaveLength(1);
    expect(money.borrowed).toBe(900n * USDC);
    expect(money.usdcBurned).toBe(900n * USDC - mockWorld.feeUsdc);
    expect(money.eth + money.usdc).toBe(0n);
    expect(mockWorld.ethTotal()).toBe((ETH * 9_995n) / 10_000n);
    expect(mockWorld.usdcBalanced(0n)).toBe(true);
    const rows = await received('USDC');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.amount).toBe(money.usdcBurned - mockWorld.circleFee);
    expect(rows[0]?.extraInputs).toMatchObject({
      borrow: { loanId: LOAN_ID, kind: 'open' },
      cctp: { forwarded: true, sourceDomain: 6 },
      usdcxRemoteRecipient: `0x${'ab'.repeat(32)}`
    });
  });

  it('tells the page when the record is stored, before the money moves', async () => {
    mockSend = 'dies-before-row';
    const onStarted = jest.fn();
    await settle(openLoan({ quote: openQuote(), accountId: mockAccount }, deps(onStarted)));
    expect(onStarted).toHaveBeenCalledWith({ loanId: LOAN_ID, operationId: expect.any(String) });
    expect(await loanNow()).toMatchObject({ phase: 'opening', operation: { step: 'send', feeLimitMicroUsd: '50000' } });
  });

  it('goes on when the callback throws', async () => {
    const onStarted = () => {
      throw new Error('page is gone');
    };
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps(onStarted));
    expect(await drive()).toMatchObject({ phase: 'open' });
  });

  it('ends with nothing at risk when the wallet closed before the send', async () => {
    mockSend = 'dies-before-row';
    await settle(openLoan({ quote: openQuote(), accountId: mockAccount }, deps()));
    closeWallet();
    mockSend = 'arrives';
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'closed', operation: { status: 'failed' } });
    expect(mockSent).toHaveLength(0);
  });

  it('keeps no record when the relay does not take Borrow', async () => {
    mockRelayReady = false;
    await expect(openLoan({ quote: openQuote(), accountId: mockAccount }, deps())).rejects.toBeInstanceOf(
      BorrowUnavailableError
    );
    expect(await getLoan(LOAN_ID)).toBeUndefined();
    expect(mockSent).toHaveLength(0);
  });

  it('closes the record when the send fails', async () => {
    mockSend = 'fails';
    await expect(openLoan({ quote: openQuote(), accountId: mockAccount }, deps())).rejects.toThrow('the send failed');
    expect(await loanNow()).toMatchObject({ phase: 'closed', operation: { status: 'failed' } });
  });

  it('opens one loan when two tabs sign for one address', async () => {
    const quote = openQuote();
    const results = await Promise.allSettled([
      openLoan({ quote, accountId: mockAccount }, deps()),
      openLoan({ quote, accountId: mockAccount }, deps())
    ]);
    const refused = results.flatMap(result => (result.status === 'rejected' ? [result.reason] : []));
    expect(refused).toEqual([expect.any(BorrowAddressTakenError)]);
    expect(mockSent).toHaveLength(1);
    expect(await Repo.borrowLoans.count()).toBe(1);
  });

  it('never takes an index that a chain knows', async () => {
    mockUsedNonces.set(mockAddressOf(0), 2);
    await expect(openLoan({ quote: openQuote(), accountId: mockAccount }, deps())).rejects.toBeInstanceOf(
      BorrowAddressTakenError
    );
    expect(mockSent).toHaveLength(0);
  });

  it('works one time when two tabs advance the loan', async () => {
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    await Promise.all([advanceLoan(LOAN_ID), advanceLoan(LOAN_ID), advanceLoan(LOAN_ID)]);
    await drive();
    expect(mockWorld.money.borrowed).toBe(900n * USDC);
    expect(mockWorld.batches).toHaveLength(1);
  });
});

describe('a refused opening', () => {
  const refuse = async () => {
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    return drive();
  };

  it.each([
    ['price-fell', () => (mockWorld.ethPrice = 1_700n * 10n ** 8n)],
    ['pool-closed', () => (mockWorld.takesLoans = false)],
    ['pool-closed', () => (mockWorld.availableUsdc = 5n)],
    ['too-little-arrived', () => (mockArrivesBps = 9_000n)],
    ['fee-too-high', () => (mockWorld.feeMicroUsd = 50_001n)]
  ])('stops with %s and leaves the ETH at the address', async (refusal, change) => {
    change();
    const loan = await refuse();
    expect(loan).toMatchObject({ phase: 'refused', operation: { status: 'refused', refusal } });
    expect(mockWorld.money.eth).toBe(mockWorld.ethTotal());
    expect(mockWorld.batches).toHaveLength(0);
  });

  it('opens with a smaller loan that the user chose', async () => {
    mockWorld.ethPrice = 1_700n * 10n ** 8n;
    await refuse();
    await retryRefusedLoan(LOAN_ID, 500n * USDC);
    expect(await drive()).toMatchObject({ phase: 'open', borrowedUnits: '500000000' });
    expect(mockSent).toHaveLength(1);
  });

  it('brings all the ETH back', async () => {
    mockWorld.takesLoans = false;
    await refuse();
    await bringBack(LOAN_ID, returnQuote());
    const loan = await drive();
    const { money } = mockWorld;
    expect(loan).toMatchObject({ phase: 'closed', operation: { status: 'done', kind: 'return' } });
    expect(money.eth).toBe(0n);
    expect(money.ethToMiden).toBe(mockWorld.ethTotal() - mockWorld.feeWei);
    expect(BigInt(loan.returnedWei ?? 0)).toBe((money.ethToMiden / 10n ** 10n) * 10n ** 10n);
  });
});

describe('a trip that does not arrive in time', () => {
  const HOUR = 60 * 60_000;
  /** The open wallet for some hours, with one look at the loans every five minutes. */
  const pass = async (hours: number, looksPerHour = 12): Promise<BorrowLoanRecord> => {
    for (let look = 0; look < hours * looksPerHour; look += 1) {
      await idle();
      mockNow += HOUR / looksPerHour;
      await advanceLoan(LOAN_ID);
      await followLateTrips(LOAN_ID);
    }
    return loanNow();
  };
  const openSlow = async (send: typeof mockSend = 'slow-solver') => {
    mockSend = send;
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps()).catch(() => undefined);
  };
  const sendRow = async () => {
    const [row] = await Repo.transactions.where('type').equals('bridged-send').toArray();
    if (row === undefined) throw new Error('no send');
    return row;
  };
  /** "Reclaim funds" in Activity. */
  const takeBack = async () => {
    const { extraInputs } = await sendRow();
    await Repo.transactions.add({
      id: 'reclaim',
      type: 'consume',
      accountId: mockAccount,
      noteId: extraInputs?.reclaimNoteId,
      status: 2,
      initiatedAt: 1,
      displayIcon: 'RECEIVE'
    });
  };

  it.each(['slow-solver', 'no-solver'] as const)(
    'keeps an opening in sight when only the time is over (%s)',
    async send => {
      await openSlow(send);
      expect(await pass(send === 'no-solver' ? 1 : 25)).toMatchObject({
        phase: 'opening',
        operation: { status: 'running', step: 'arrive', late: true }
      });
      expect(await pass(72)).toMatchObject({ phase: 'opening', operation: { status: 'running', late: true } });
    }
  );

  it('opens no loan with ETH that comes late, and lets the user borrow or bring it back', async () => {
    await openSlow();
    await pass(30);
    mockArrive(mockSent[0]!);
    const loan = await pass(1);
    expect(loan).toMatchObject({ phase: 'refused', operation: { status: 'refused', late: true } });
    expect(loan.operation?.refusal).toBeUndefined();
    expect(mockWorld.batches).toHaveLength(0);
    await retryRefusedLoan(LOAN_ID, 900n * USDC);
    expect(await drive()).toMatchObject({ phase: 'open', borrowedUnits: '900000000' });
  });

  it('opens no loan with no tap when the wallet was closed for days', async () => {
    await openSlow();
    await idle();
    mockArrive(mockSent[0]!);
    mockNow += 72 * HOUR;
    expect(await drive()).toMatchObject({ phase: 'refused', operation: { status: 'refused', late: true } });
    await bringBack(LOAN_ID, returnQuote());
    expect(await drive()).toMatchObject({ phase: 'closed' });
    expect(mockWorld.money.borrowed).toBe(0n);
    expect(mockWorld.money.eth).toBe(0n);
  });

  it('closes an opening when Epoch says that the trip failed, and tells the row', async () => {
    await openSlow();
    mockFill = 'failed';
    expect(await pass(1)).toMatchObject({ phase: 'closed', operation: { status: 'failed' } });
    expect((await sendRow()).extraInputs).toMatchObject({ epochStatus: 'failed' });
  });

  it('closes an opening when the user took the note back', async () => {
    await openSlow('no-solver');
    expect(await pass(2)).toMatchObject({ phase: 'opening' });
    await takeBack();
    expect(await pass(1)).toMatchObject({ phase: 'closed', operation: { status: 'failed' } });
  });

  it('keeps an opening whose send failed after its submit, until the note is back', async () => {
    await openSlow('fails-after-submit');
    expect(await pass(1)).toMatchObject({ phase: 'opening', operation: { step: 'arrive', late: true } });
    await takeBack();
    expect(await pass(1)).toMatchObject({ phase: 'closed' });
  });

  const repaySlow = async () => {
    await openOne();
    mockSend = 'slow-solver';
    const quote = actionQuote({ kind: 'repay', amount: 400n * USDC, send: trip('USDC', 401n * USDC) });
    await startLoanOperation(LOAN_ID, quote, deps());
    return pass(25);
  };

  it('ends a repayment that is late, and follows its trip', async () => {
    const loan = await repaySlow();
    expect(loan).toMatchObject({ phase: 'open', operation: { kind: 'repay', status: 'failed' } });
    expect(loan.lateTrips).toEqual([{ rowId: loan.operation?.sendTxId }]);
    mockFill = 'failed';
    expect((await pass(1)).lateTrips).toBeUndefined();
  });

  it('shows a closed loan again when its late repayment arrives, and brings it back', async () => {
    await repaySlow();
    const sale = { sellWei: (ETH * 31n) / 100n, minimumUsdcUnits: debtWithReserve(900n * USDC, mockWorld.state()) };
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'sell', amount: sale.sellWei, closes: true, sale }), deps());
    expect(await drive()).toMatchObject({ phase: 'closed', operation: { status: 'done' } });
    // Much later than the time that the wallet looks at each closed loan.
    expect(await pass(72, 1)).toMatchObject({ phase: 'closed', lateTrips: [{}] });
    mockArrive(mockSent[1]!);
    mockFill = 'confirmed';
    const back = await pass(1);
    expect(back.phase).toBe('ended');
    expect(back.lateTrips).toBeUndefined();
    await bringBack(LOAN_ID, returnQuote({ receiveEth: undefined }));
    expect(await drive()).toMatchObject({ phase: 'closed', operation: { kind: 'return', status: 'done' } });
    expect(mockWorld.money.usdc).toBe(0n);
  });

  it('follows the second repayment when the money of the first one paid for it', async () => {
    await repaySlow();
    const quote = actionQuote({ kind: 'repay', amount: 400n * USDC, send: trip('USDC', 401n * USDC) });
    await startLoanOperation(LOAN_ID, quote, deps());
    mockArrive(mockSent[1]!);
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'open', operation: { kind: 'repay', status: 'done' } });
    expect(loan.lateTrips).toHaveLength(2);
    expect(mockWorld.money.repaid).toBeLessThan(402n * USDC);
  });
});

const MOODS: RelayMood[] = ['dies-unsigned', 'dies-unsent', 'dies-sent', 'silent', 'reverts', 'expires'];

/** Starts an operation, and closes the wallet in the middle when a batch dies. */
async function survive(start: () => Promise<object | void>, moods: typeof mockMoods): Promise<BorrowLoanRecord> {
  mockMoods = [...moods];
  let work = start();
  for (let pass = 0; pass < moods.length + 1; pass += 1) {
    await settle(work);
    closeWallet();
    mockNow += 5 * 60_000;
    work = advanceLoan(LOAN_ID).catch(() => undefined);
    await deliver();
  }
  await settle(work);
  closeWallet();
  return drive();
}

describe('a closed wallet', () => {
  it.each(MOODS)('borrows one time when the opening batch %s', async mood => {
    const loan = await survive(() => openLoan({ quote: openQuote(), accountId: mockAccount }, deps()), [mood]);
    expect(loan).toMatchObject({ phase: 'open', borrowedUnits: '900000000', operation: { status: 'done' } });
    expect(mockWorld.money.borrowed).toBe(900n * USDC);
    expect(mockWorld.ethTotal()).toBe((ETH * 9_995n) / 10_000n);
    expect(await received('USDC')).toHaveLength(1);
  });

  const closing = () => {
    const units = debtWithReserve(900n * USDC, mockWorld.state()) + USDC;
    return actionQuote({ kind: 'repay', amount: 900n * USDC, closes: true, send: trip('USDC', units) });
  };

  it.each(MOODS.flatMap(mood => [[mood, 0] as const, [mood, 1] as const, [mood, 2] as const]))(
    'closes the loan one time when batch %s at place %i',
    async (mood, place) => {
      await openOne();
      const quote = closing();
      const sent = quote.send?.units ?? 0n;
      const moods = [...Array.from({ length: place }, () => 'fine' as const), mood];
      const loan = await survive(() => startLoanOperation(LOAN_ID, quote, deps()), moods);
      const { money } = mockWorld;
      expect(loan).toMatchObject({ phase: 'closed', operation: { status: 'done', closes: true } });
      expect(money.repaid).toBe(900n * USDC);
      expect(money.debt + money.collateral + money.eth + money.locked).toBe(0n);
      expect(money.ethToMiden).toBe(mockWorld.ethTotal() - money.ethFees);
      expect(await received('ETH')).toHaveLength(1);
      expect(mockWorld.usdcBalanced((sent * 9_995n) / 10_000n)).toBe(true);
      expect(mockSent).toHaveLength(2);
      expect(BigInt(loan.returnedWei ?? 0)).toBe((money.ethToMiden / 10n ** 10n) * 10n ** 10n);
    }
  );

  it('posts no second batch from a page that wakes up after another page did the work', async () => {
    await openOne();
    mockMoods = ['signs-late'];
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'more', amount: 100n * USDC }), deps());
    await settle();
    closeWallet();
    const loan = await drive();
    expect(loan).toMatchObject({ operation: { status: 'done' } });
    expect(mockWorld.money.borrowed).toBe(1_000n * USDC);
    mockWakePage();
    // Nothing tells when the old page is done, because its lock is gone.
    await pause(20);
    expect(mockWorld.money.borrowed).toBe(1_000n * USDC);
    expect((await loanNow()).operation).toMatchObject({ id: loan.operation?.id, status: 'done', job: undefined });
  });

  it('counts and pays one time when two pages run with no lock between them', async () => {
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    const driveTwice = async () => {
      for (let pass = 0; pass < 60; pass += 1) {
        advanceLoan(LOAN_ID).catch(() => undefined);
        // The browser puts the first page aside at different points, so its lock is free while its code still runs.
        await pause(pass % 5);
        closeWallet();
        await advanceLoan(LOAN_ID);
        await pause(20);
        await deliver();
        mockNow += 10 * 60_000;
      }
      return loanNow();
    };
    expect(await driveTwice()).toMatchObject({ phase: 'open', borrowedUnits: '900000000' });
    await startLoanOperation(LOAN_ID, closing(), deps());
    const loan = await driveTwice();
    const { money } = mockWorld;
    expect(loan).toMatchObject({ phase: 'closed', borrowedUnits: '900000000', repaidUnits: '900000000' });
    expect(loan.operation?.partsSent).toBe(1);
    expect([money.borrowed, money.repaid]).toEqual([900n * USDC, 900n * USDC]);
    expect(BigInt(loan.returnedWei ?? 0)).toBe((money.ethToMiden / 10n ** 10n) * 10n ** 10n);
    expect(await received('ETH')).toHaveLength(1);
  });

  it('decides from the chain when the relay forgot the job', async () => {
    mockMoods = ['dies-sent'];
    await settle(openLoan({ quote: openQuote(), accountId: mockAccount }, deps()));
    await settle(advanceLoan(LOAN_ID));
    closeWallet();
    expect((await loanNow()).operation?.job).toBeDefined();
    mockWorld.forgetJobs();
    mockNow += 3 * 24 * 60 * 60_000;
    expect(await drive()).toMatchObject({ phase: 'open', borrowedUnits: '900000000' });
    expect(mockWorld.money.borrowed).toBe(900n * USDC);
  });

  it('starts again at once when a quote ended before the signature', async () => {
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    mockMoods = ['refuses-quote', 'refuses-quote'];
    await advanceLoan(LOAN_ID);
    await idle();
    expect(mockWorld.money.borrowed).toBe(900n * USDC);
  });
});

describe('the operations', () => {
  it('borrows more', async () => {
    await openOne();
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'more', amount: 100n * USDC }), deps());
    expect(await drive()).toMatchObject({ phase: 'open', borrowedUnits: '1000000000' });
    expect(mockWorld.money.debt).toBe(1_000n * USDC);
    expect(mockWorld.money.usdc).toBe(0n);
    expect(await received('USDC')).toHaveLength(2);
  });

  it('adds what arrived, less the fee', async () => {
    await openOne();
    const before = mockWorld.money.collateral;
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'add', amount: ETH, send: trip('ETH', ETH) }), deps());
    expect(await drive()).toMatchObject({ phase: 'open', operation: { status: 'done' } });
    expect(mockWorld.money.collateral - before).toBe((ETH * 9_995n) / 10_000n - mockWorld.feeWei);
    expect(mockWorld.money.eth).toBe(0n);
  });

  it('repays a part', async () => {
    await openOne();
    const quote = actionQuote({ kind: 'repay', amount: 100n * USDC, send: trip('USDC', 101n * USDC) });
    await startLoanOperation(LOAN_ID, quote, deps());
    const loan = await drive();
    const paid = (101n * USDC * 9_995n) / 10_000n - mockWorld.feeUsdc;
    expect(loan).toMatchObject({ phase: 'open', repaidUnits: paid.toString() });
    expect(mockWorld.money.debt).toBe(900n * USDC - paid);
  });

  it('takes ETH out and brings it to Miden', async () => {
    await openOne();
    const wei = ETH / 10n;
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'take', amount: wei }), deps());
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'open', operation: { status: 'done' } });
    expect(loan.sale).toBeUndefined();
    expect(mockWorld.money.ethToMiden).toBe(wei - 2n * mockWorld.feeWei);
    expect(mockWorld.money.debt).toBe(900n * USDC);
  });

  it('sells a part of the ETH and repays with it', async () => {
    await openOne();
    const sale = { sellWei: ETH / 10n, minimumUsdcUnits: 297n * USDC };
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'sell', amount: sale.sellWei, sale }), deps());
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'open', operation: { status: 'done' } });
    expect(loan.sale).toBeUndefined();
    expect(mockWorld.money.repaid).toBe(297n * USDC - mockWorld.feeUsdc);
  });

  it('sells to close, and brings the rest to Miden', async () => {
    await openOne();
    const minimumUsdcUnits = debtWithReserve(900n * USDC, mockWorld.state());
    const sale = { sellWei: (ETH * 31n) / 100n, minimumUsdcUnits };
    const quote = actionQuote({ kind: 'sell', amount: sale.sellWei, closes: true, sale });
    await startLoanOperation(LOAN_ID, quote, deps());
    const loan = await drive();
    const { money } = mockWorld;
    expect(loan).toMatchObject({ phase: 'closed', operation: { status: 'done' } });
    expect(money.debt + money.collateral + money.eth).toBe(0n);
    // The rest of the sale also goes back.
    expect(money.usdc).toBe(0n);
    expect(mockWorld.usdcBalanced(0n)).toBe(true);
  });

  it('closes a loan when only a rest that cannot pay its own trip stays', async () => {
    await openOne();
    const units = debtWithReserve(900n * USDC, mockWorld.state()) + USDC / 4n;
    const quote = actionQuote({ kind: 'repay', amount: 900n * USDC, closes: true, send: trip('USDC', units) });
    mockArrivesBps = 10_000n;
    await startLoanOperation(LOAN_ID, quote, deps());
    const loan = await drive();
    expect(mockWorld.money.usdc).toBeGreaterThan(0n);
    expect(mockWorld.money.usdc).toBeLessThan(USDC);
    expect(loan).toMatchObject({ phase: 'closed', operation: { status: 'done' } });
    expect(loan.closedAt).toBeDefined();
  });

  it('stops a sale when the limit fell after the chain read', async () => {
    await openOne();
    const error = new BorrowQuoteError('above-sale-limit', 'too much', { largestWei: 1n });
    const id = (await loanNow()).operation?.id ?? '';
    await changeLoan(LOAN_ID, loan => ({
      ...loan,
      operation: loan.operation && { ...loan.operation, status: 'running' }
    }));
    await recordFailure(LOAN_ID, id, error);
    expect(await loanNow()).toMatchObject({
      phase: 'open',
      operation: { status: 'refused', refusal: 'sale-too-large' }
    });
  });

  it('does not sign a sale that Aave would refuse now', async () => {
    await openOne();
    const sale = { sellWei: ETH / 2n, minimumUsdcUnits: 500n * USDC };
    const quote = actionQuote({ kind: 'sell', amount: sale.sellWei, sale });
    mockWorld.ethPrice = 1_300n * 10n ** 8n;
    await startLoanOperation(LOAN_ID, quote, deps());
    expect(await drive()).toMatchObject({
      phase: 'open',
      operation: { status: 'refused', refusal: 'sale-too-large' }
    });
    expect(mockWorld.batches).toHaveLength(1);
  });

  it('runs one operation at a time', async () => {
    await openOne();
    mockSend = 'no-solver';
    const add = actionQuote({ kind: 'add', amount: ETH, send: trip('ETH', ETH) });
    await startLoanOperation(LOAN_ID, add, deps());
    await expect(
      startLoanOperation(LOAN_ID, actionQuote({ kind: 'more', amount: USDC }), deps())
    ).rejects.toBeInstanceOf(BorrowBusyError);
    await expect(bringBack(LOAN_ID, returnQuote())).rejects.toBeInstanceOf(BorrowBusyError);
  });

  it('stops above the reviewed fee and pays nothing', async () => {
    await openOne();
    const quote = actionQuote({ kind: 'more', amount: 100n * USDC });
    mockWorld.feeMicroUsd = 60_000n;
    await startLoanOperation(LOAN_ID, quote, deps());
    expect(await drive()).toMatchObject({ phase: 'open', operation: { status: 'refused', refusal: 'fee-too-high' } });
    expect(mockWorld.money.debt).toBe(900n * USDC);
  });
});

describe('the way back of the ETH', () => {
  const takeAll = async () => {
    mockWorld.takesLoans = false;
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    await drive();
  };

  it('frees the ETH when Epoch refuses it after the deposit, and sends it again', async () => {
    await takeAll();
    mockWorld.epochRefusesIntent = true;
    await bringBack(LOAN_ID, returnQuote());
    for (let pass = 0; pass < 100 && mockWorld.withdrawal.status !== 'Pending'; pass += 1) {
      await advanceLoan(LOAN_ID);
      await idle();
      mockNow += 6_000;
    }
    mockNow += 60_000;
    await advanceLoan(LOAN_ID);
    const waiting = await loanNow();
    expect(waiting.operation).toMatchObject({ step: 'unlock', lockedWei: mockWorld.money.locked.toString() });
    expect(waiting.operation?.unlockAt).toBe((mockWorld.withdrawal.withdrawableAt ?? 0) * 1000);
    mockWorld.epochRefusesIntent = false;
    closeWallet();
    const loan = await drive();
    const { money } = mockWorld;
    expect(loan).toMatchObject({ phase: 'closed', operation: { status: 'done' } });
    expect(money.ethToMiden).toBe(mockWorld.ethTotal() - money.ethFees);
    expect(money.ethFees).toBe(2n * mockWorld.feeWei);
    expect(mockWorld.withdrawal.status).toBe('Disabled');
    expect(await received('ETH')).toHaveLength(1);
    expect(BigInt(loan.returnedWei ?? 0)).toBe((money.ethToMiden / 10n ** 10n) * 10n ** 10n);
  });

  it('uses what is left of its own limit after an unlock', async () => {
    await takeAll();
    mockWorld.epochRefusesIntent = true;
    await bringBack(LOAN_ID, returnQuote({ returnFeeLimitMicroUsd: 40_000n }));
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'refused', operation: { status: 'refused', refusal: 'fee-too-high' } });
    expect(mockWorld.money.eth).toBe(mockWorld.ethTotal() - mockWorld.feeWei);
  });

  it('sends the reviewed parts one at a time, also over a restart', async () => {
    await takeAll();
    mockWorld.epochLimitWei = (ETH * 3n) / 10n;
    const loan = await survive(
      () => bringBack(LOAN_ID, returnQuote({ returnParts: 4 })),
      ['fine', 'dies-sent', 'fine', 'dies-unsent']
    );
    expect(loan).toMatchObject({ phase: 'closed' });
    const { money } = mockWorld;
    expect(await received('ETH')).toHaveLength(4);
    expect(money.ethToMiden).toBe(mockWorld.ethTotal() - money.ethFees);
    expect(money.ethFees).toBe(4n * mockWorld.feeWei);
  });

  it('sends less when Epoch takes less than the review said', async () => {
    await takeAll();
    mockWorld.epochLimitWei = (ETH * 6n) / 10n;
    await bringBack(LOAN_ID, returnQuote());
    expect(await drive()).toMatchObject({ phase: 'closed' });
    expect(await received('ETH')).toHaveLength(2);
  });

  it('waits when the route of Epoch is off, and then goes on', async () => {
    await takeAll();
    mockWorld.epochLimitWei = 0n;
    await bringBack(LOAN_ID, returnQuote());
    await settle();
    await advanceLoan(LOAN_ID);
    expect((await loanNow()).operation).toMatchObject({ status: 'running', step: 'return' });
    expect((await loanNow()).operation?.partLimitWei).toBeUndefined();
    expect(mockWorld.batches).toHaveLength(0);
    mockWorld.epochLimitWei = ETH;
    expect(await drive()).toMatchObject({ phase: 'closed' });
  });
});

describe('a forced sale', () => {
  const look = async (): Promise<BorrowLoan> => {
    const loan = await loanNow();
    return recordLoanPosition(loan, mockWorld.position(loan.address));
  };
  const repayQuote = () => actionQuote({ kind: 'repay', amount: 400n * USDC, send: trip('USDC', 401n * USDC) });

  it('is found one time when no operation runs', async () => {
    await openOne();
    mockWorld.forcedSale(ETH / 5n, 450n * USDC);
    expect(await look()).toMatchObject({
      phase: 'open',
      sale: { ethWei: (ETH / 5n).toString(), paidUnits: '450000000', seen: false }
    });
    mockNow += 60_000;
    expect((await look()).sale?.paidUnits).toBe('450000000');
  });

  it('is not made up by a loan that gets smaller through its own batches', async () => {
    await openOne();
    const before = mockWorld.position(mockAddressOf(0));
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'take', amount: ETH / 10n }), deps());
    await drive();
    // A read from before the batch, or from an old node, proves nothing.
    await recordLoanPosition(await loanNow(), before);
    expect((await loanNow()).sale).toBeUndefined();
  });

  it('pays only the debt that is left when a part was sold while the repayment travels', async () => {
    await openOne();
    mockSend = 'no-solver';
    const quote = repayQuote();
    await startLoanOperation(LOAN_ID, quote, deps());
    await settle();
    mockWorld.forcedSale(ETH / 4n, 700n * USDC);
    mockWorld.money.usdc += 401n * USDC;
    const loan = await drive();
    expect(loan.sale).toMatchObject({ paidUnits: '700000000', seen: false });
    expect(mockWorld.money.debt).toBe(0n);
    expect(mockWorld.money.repaid).toBe(200n * USDC);
    // The rest waits at the address, and `bringBack` returns it.
    expect(mockWorld.money.usdc).toBe(201n * USDC - mockWorld.feeUsdc);
    expect(loan.phase).toBe('ended');
  });

  it('keeps the repayment when the sale ended the loan, and brings it back', async () => {
    await openOne();
    mockSend = 'no-solver';
    await startLoanOperation(LOAN_ID, repayQuote(), deps());
    await settle();
    mockWorld.forcedSale(ETH / 3n, 900n * USDC);
    mockWorld.money.usdc += 401n * USDC;
    const ended = await drive();
    expect(ended).toMatchObject({ phase: 'ended', operation: { status: 'failed' }, sale: { paidUnits: '900000000' } });
    expect(mockWorld.money.usdc).toBe(401n * USDC);
    // One `take` of all the ETH also brings the USDC.
    const all = actionQuote({ kind: 'take', amount: mockWorld.money.collateral });
    const burned = mockWorld.money.usdcBurned;
    await startLoanOperation(LOAN_ID, all, deps());
    const loan = await drive();
    const { money } = mockWorld;
    expect(loan.phase).toBe('closed');
    expect(money.eth + money.usdc + money.collateral + money.locked).toBe(0n);
    expect(money.usdcBurned - burned).toBe(401n * USDC - mockWorld.feeUsdc);
  });

  it('is found when it comes in the same minutes as the batch', async () => {
    await openOne();
    mockMoods = ['silent'];
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'more', amount: 100n * USDC }), deps());
    await settle();
    mockWorld.forcedSale(ETH / 5n, 450n * USDC);
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'open', borrowedUnits: '1000000000', sale: { paidUnits: '450000000' } });
  });

  it('closes an ended loan only when nothing is left and nothing runs', async () => {
    await openOne();
    mockSend = 'no-solver';
    await startLoanOperation(LOAN_ID, repayQuote(), deps());
    await settle();
    mockWorld.forcedSale(mockWorld.money.collateral, 900n * USDC);
    await look();
    await markBorrowSaleSeen(LOAN_ID);
    expect(await loanNow()).toMatchObject({ phase: 'ended', sale: { seen: true }, operation: { status: 'running' } });
    mockWorld.money.usdc += 401n * USDC;
    await drive();
    await markBorrowSaleSeen(LOAN_ID);
    expect((await loanNow()).phase).toBe('ended');
    await bringBack(LOAN_ID, returnQuote({ receiveEth: undefined }));
    expect((await drive()).phase).toBe('closed');
  });

  it('closes an ended loan with only some cents left when the user saw the sale', async () => {
    await openOne();
    mockWorld.forcedSale(mockWorld.money.collateral, 900n * USDC);
    mockWorld.money.usdc += 210_000n;
    await look();
    await markBorrowSaleSeen(LOAN_ID);
    expect(await loanNow()).toMatchObject({ phase: 'closed', sale: { seen: true } });
  });
});

describe('a refused batch', () => {
  it('stops after a few reverted batches and keeps the ETH', async () => {
    mockMoods = ['reverts', 'reverts', 'reverts', 'reverts', 'reverts'];
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    const loan = await drive();
    expect(loan).toMatchObject({ phase: 'refused', operation: { status: 'failed' } });
    expect(mockMoods).toHaveLength(2);
    expect(mockWorld.money.eth).toBe(mockWorld.ethTotal());
  });

  it('lets the user bring the ETH back while no batch can be signed', async () => {
    mockMoods = ['refuses-quote', 'refuses-quote', 'refuses-quote'];
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    await idle();
    expect((await loanNow()).operation).toMatchObject({ status: 'running', step: 'execute' });
    expect(mockMoods).toHaveLength(0);
    await bringBack(LOAN_ID, returnQuote());
    expect(await drive()).toMatchObject({ phase: 'closed', operation: { kind: 'return', status: 'done' } });
    expect(mockWorld.money.borrowed).toBe(0n);
    expect(mockWorld.money.ethToMiden).toBe(mockWorld.ethTotal() - mockWorld.feeWei);
  });

  it('does not touch the ETH while a signed batch can still run', async () => {
    mockMoods = ['dies-unsent'];
    await settle(openLoan({ quote: openQuote(), accountId: mockAccount }, deps()));
    closeWallet();
    await expect(bringBack(LOAN_ID, returnQuote())).rejects.toBeInstanceOf(BorrowBusyError);
    expect((await loanNow()).operation).toMatchObject({ kind: 'open', status: 'running' });
    expect(await drive()).toMatchObject({ phase: 'open', borrowedUnits: '900000000' });
  });

  it('starts a new operation while the first USDC is on its way', async () => {
    await openLoan({ quote: openQuote(), accountId: mockAccount }, deps());
    await idle();
    expect((await loanNow()).operation).toMatchObject({ kind: 'open', step: 'deliver' });
    await startLoanOperation(LOAN_ID, actionQuote({ kind: 'more', amount: 100n * USDC }), deps());
    expect(await drive()).toMatchObject({ phase: 'open', borrowedUnits: '1000000000' });
    expect(await received('USDC')).toHaveLength(2);
  });
});
