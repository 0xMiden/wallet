// Register the shared SDK mocks before loading the real wallet modules.
import './testing/burn-boundaries';

import { formatUnits, padHex } from 'viem';

import { bindTransferQuote } from 'lib/bridge/core/quote';
import { assertReviewedBridge, type ReviewedTransfer } from 'lib/bridge/core/review';
import { bridgeOperationOf, bridgeRequestHash } from 'lib/bridge/operation';
import { runXReserveSend } from 'lib/bridge/providers/xreserve/flows';
import { accounts, native, now } from 'lib/bridge/testing/fixtures';
import { reviewedCircleTransfer } from 'lib/bridge/testing/operation-fixtures';
import { quoteBridgeTransfer } from 'lib/bridge/wallet-transport';
import * as Repo from 'lib/miden/repo';
import * as Initiate from 'lib/miden/transaction/initiate';
import { sepoliaApproval } from 'lib/miden/transaction/sepolia-approval';
import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { parseBridgeConfig } from 'lib/remote-config/schema';
import testnetDocument from 'lib/remote-config/testing/testnet.json';

import { buildUsdcxBurnRequest, initiateUsdcxBurn } from './burn';
import { getUsdcxDestination } from './constant';
import { currentUsdcxFeeScope } from './fee-scope';

const { faucetProof, fetchMock, mockLeaf, mockMinimumProof, mockOwnNotes, mockSubmit, mockVault, payoutIntent } =
  jest.requireActual<typeof import('./testing/burn-boundaries')>('./testing/burn-boundaries');

// Keep the real queue and make its read-only export replaceable for the late recipient mutation test.
jest.mock('lib/miden/transaction/initiate', () => ({
  __esModule: true,
  ...jest.requireActual('lib/miden/transaction/initiate')
}));
let mockUnlockId: string | undefined;
jest.mock('lib/miden/back/store', () => ({
  store: { getState: () => ({ unlockId: mockUnlockId }) },
  isUnlocked: () => !!mockUnlockId
}));
jest.mock('lib/store', () => ({
  getIntercom: jest.fn(),
  useWalletStore: { getState: () => ({ unlockId: mockUnlockId, accounts: [], setLastCompletedTxHash: jest.fn() }) }
}));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => jest.requireActual('lib/bridge/testing/fixtures').referenceSnapshot('testnet')
}));

const endpoints = jest.requireMock<typeof import('lib/miden-chain/effective-endpoints')>(
  'lib/miden-chain/effective-endpoints'
);
const nativeAsset = jest.requireMock<typeof import('lib/miden-chain/native-asset')>('lib/miden-chain/native-asset');
const runtime = jest.requireMock<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime');

let live: ReviewedTransfer;
let changeIntent: (intent: ReturnType<typeof payoutIntent>) => void;
function input() {
  const incoming = reviewedCircleTransfer();
  const route = {
    ...incoming.route,
    mode: 'send',
    source: incoming.route.destination,
    destination: incoming.route.source
  } satisfies ReviewedTransfer['route'];
  const review = {
    route,
    amount: '6',
    accounts,
    networkFeeBudget: {
      faucetId: native.faucetId,
      maxAmount: '300',
      scope: '0eab4363008ac48565a556005f9429c4a85838ec79dc00c463d15dcbb4c14c5c'
    },
    quote: bindTransferQuote(
      { route, amount: '6', ...accounts },
      {
        kind: 'withdrawal',
        received: '5.9',
        fee: '0.1',
        validity: { kind: 'time', expiresAt: now + 60000 }
      }
    )
  };
  live = structuredClone(review);
  assertReviewedBridge(review, live, now);
  return {
    senderPublicKey: accounts.midenAccount,
    faucetId: native.faucetId,
    amount: 6000000n,
    destinationAddress: accounts.evmAddress,
    destinationChainId: 11155111,
    networkFeeBudget: structuredClone(review.networkFeeBudget),
    operation: { operationId: 'circle-native', review },
    checks: { readCurrent: async () => live, now: () => Date.now(), assertSessionCurrent: () => {} }
  };
}
beforeEach(async () => {
  jest.clearAllMocks();
  mockUnlockId = 'test-unlock';
  mockVault.balance = 10_000_000n;
  mockMinimumProof.mockReset().mockResolvedValue(faucetProof());
  jest.spyOn(Date, 'now').mockReturnValue(now);
  jest.mocked(getEffectiveRpcUrl).mockReturnValue('https://wallet-rpc.example/private');
  changeIntent = () => undefined;
  fetchMock.mockReset().mockImplementation(async () => {
    const intent = payoutIntent(
      live.route.destination.kind === 'erc20' ? `0x${live.route.destination.address.slice(2)}` : '0x'
    );
    changeIntent(intent);
    const body = { batches: [{ burnIntents: [intent] }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  });
  await Repo.transactions.clear();
});
afterEach(() => jest.restoreAllMocks());

it('queues the exact burn through real admission with note-bound native source and network', async () => {
  const id = await initiateUsdcxBurn(input());
  const row = await Repo.transactions.get(id);
  expect(row?.type).toBe('bridged-send');
  expect(row?.amount).toBe(6000000n);
  expect(row?.approvedOutputNoteIds).toEqual([mockOwnNotes.mock.calls[0]![0]]);
  expect(row?.extraInputs.usdcxBurn?.phase).toBe('pending');
  expect(row?.extraInputs.usdcxBurn?.sourceNetwork).toBe('testnet');
  if (!row) throw new Error('Missing reviewed burn');
  jest.spyOn(endpoints, 'getEffectiveNetworkName').mockReturnValue(MIDEN_NETWORK_NAME.DEVNET);
  row.extraInputs.usdcxBurn.sourceNetwork = 'devnet';
  expect(() => sepoliaApproval(row)).toThrow('Circle withdrawal requires a new review');
});

it.each([MIDEN_NETWORK_NAME.DEVNET, MIDEN_NETWORK_NAME.LOCALNET])(
  'admits a configured %s burn to Sepolia without requiring Testnet approval',
  async network => {
    const config = parseBridgeConfig({ ...testnetDocument, network }, network);
    if (!config) throw new Error('Missing configured network');
    jest.spyOn(endpoints, 'getEffectiveNetworkName').mockReturnValue(network);
    jest.spyOn(endpoints, 'provenBadgeNetwork').mockReturnValue(network);
    jest.spyOn(nativeAsset, 'cacheScope').mockReturnValue(`rpc-a|${network}`);
    jest.spyOn(runtime, 'getBridgeConfigSnapshot').mockReturnValue({
      network,
      config,
      status: 'ready',
      derived: null,
      lastFetch: null
    });
    mockMinimumProof.mockResolvedValue(faucetProof(1_000_000n));
    const id = await initiateUsdcxBurn({
      senderPublicKey: accounts.midenAccount,
      faucetId: native.faucetId,
      amount: 2_000_000n,
      destinationAddress: accounts.evmAddress,
      destinationChainId: config.supportedEvmChains.sepolia!.chainId,
      networkFeeBudget: { faucetId: native.faucetId, maxAmount: '300', scope: currentUsdcxFeeScope() }
    });
    const row = await Repo.transactions.get(id);
    if (!row) throw new Error('Missing configured burn');
    expect(row.extraInputs.usdcxBurn.sourceNetwork).toBe(network);
    expect(row.approvedOutputNoteIds).toEqual([mockOwnNotes.mock.calls[0]![0]]);
    expect(sepoliaApproval(row)).toBeUndefined();
    for (const source of ['testnet', undefined]) {
      row.extraInputs.usdcxBurn.sourceNetwork = source;
      expect(() => sepoliaApproval(row)).toThrow('Circle withdrawal requires a new review');
    }
  }
);
it('prepares the exact read-only Circle payout before native admission', async () => {
  await initiateUsdcxBurn(input());
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/v1/prepare-withdrawal'),
    expect.objectContaining({ method: 'POST' })
  );
  expect(await Repo.transactions.count()).toBe(1);
});

function smallStandardBurn(destinationChainId: number, maxFee = '11099', payout = '988901') {
  const request = input();
  const destination = getUsdcxDestination(destinationChainId);
  mockMinimumProof.mockResolvedValue(faucetProof(1_000_000n));
  changeIntent = intent => {
    intent.maxFee = maxFee;
    intent.spec.value = payout;
    intent.spec.destinationDomain = destination.domain;
    intent.spec.destinationToken = padHex(destination.usdc, { size: 32 });
  };
  return { ...request, amount: 1_000_000n, destinationChainId, operation: undefined, checks: undefined };
}

it.each([
  { chain: 'Base', chainId: 84532, domain: 6 },
  { chain: 'Arbitrum', chainId: 421614, domain: 3 }
])('requires a positive live payout for a small Standard Send to $chain', async ({ chainId, domain }) => {
  const request = smallStandardBurn(chainId);
  const id = await initiateUsdcxBurn(request);

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining('/v1/prepare-withdrawal'),
    expect.objectContaining({
      body: expect.stringContaining(`"finalDestinationDomain":${domain}`),
      method: 'POST'
    })
  );
  expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('"valueIncludingFees":"1"');
  expect((await Repo.transactions.get(id))?.amount).toBe(1_000_000n);
});

it('keeps the previous Standard Send path for a 5 USDCx burn to Base', async () => {
  const request = smallStandardBurn(84532);

  await initiateUsdcxBurn({ ...request, amount: 5_000_000n });

  expect(fetchMock).not.toHaveBeenCalled();
  expect(await Repo.transactions.count()).toBe(1);
});

it('refuses a small Standard Send when Circle returns a zero payout', async () => {
  const request = smallStandardBurn(84532, '1000000', '0');

  await expect(initiateUsdcxBurn(request)).rejects.toThrow('usdcxPayoutQuoteUnavailable');
  expect(mockOwnNotes).not.toHaveBeenCalled();
  expect(await Repo.transactions.count()).toBe(0);
});

it('refuses a small Standard Send when Circle cannot return a quote', async () => {
  const request = smallStandardBurn(421614);
  fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });

  await expect(initiateUsdcxBurn(request)).rejects.toThrow('usdcxPayoutQuoteUnavailable');
  expect(mockOwnNotes).not.toHaveBeenCalled();
  expect(await Repo.transactions.count()).toBe(0);
});

it.each([
  'domain',
  'recipient',
  'token',
  'depositor',
  'remote token',
  'remote domain',
  'forwarding script',
  'minimum payout',
  'fee increase',
  'version'
])('refuses unapproved Circle %s before queueing a native burn', async term => {
  changeIntent = intent => {
    if (term === 'domain') intent.spec.destinationDomain = 3;
    if (term === 'recipient') intent.spec.destinationRecipient = `0x${'0'.repeat(64)}`;
    if (term === 'token') intent.spec.destinationToken = `0x${'0'.repeat(64)}`;
    if (term === 'depositor') intent.spec.hookData.remoteDepositor = `0x${'0'.repeat(64)}`;
    if (term === 'remote token') intent.spec.hookData.remoteToken = `0x${'0'.repeat(64)}`;
    if (term === 'remote domain') intent.spec.hookData.remoteDomain = 1;
    if (term === 'forwarding script') intent.spec.hookData.forwardingCalldata = '0x1234';
    if (term === 'minimum payout') {
      intent.spec.value = '5899999';
      intent.maxFee = '100001';
    }
    if (term === 'fee increase') intent.maxFee = '100001';
    if (term === 'version') intent.spec.version = 2;
  };
  await expect(initiateUsdcxBurn(input())).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(0);
});

it('adapts the reviewed provider send to the exact existing native queue', async () => {
  const request = input();
  const id = await runXReserveSend(request.operation, request.checks);
  const row = await Repo.transactions.get(id);
  expect(row?.amount).toBe(6000000n);
  expect(row?.extraInputs.usdcxBurn?.noteId).toBe(mockOwnNotes.mock.calls[0]![0]);
  expect(bridgeOperationOf(row!)?.operationId).toBe('circle-native');
  expect(await Repo.transactions.count()).toBe(1);
});

it('coalesces an original reviewed burn instead of admitting a second native source', async () => {
  const request = input();
  const first = await initiateUsdcxBurn(request);
  const second = await initiateUsdcxBurn(request);
  expect(second).toBe(first);
  expect(await Repo.transactions.count()).toBe(1);
  const row = await Repo.transactions.get(first);
  expect(bridgeOperationOf(row!)?.operationId).toBe('circle-native');
});
it('refuses RPC departure during the Circle quote check', async () => {
  changeIntent = () => {
    jest.mocked(getEffectiveRpcUrl).mockReturnValue('https://other.example/private');
  };
  await expect(initiateUsdcxBurn(input())).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(0);
});
it('refuses live reviewed amount departure during the Circle quote check', async () => {
  changeIntent = () => {
    live.amount = '7';
  };
  await expect(initiateUsdcxBurn(input())).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(0);
});
it('refuses a native actual amount that differs from the owned review', async () => {
  await expect(initiateUsdcxBurn({ ...input(), amount: 7000000n })).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(0);
});

it('forwards only the explicitly reviewed native fee cap through the original provider wrapper', async () => {
  const request = input();
  const id = await runXReserveSend(request.operation, request.checks);
  const row = await Repo.transactions.get(id);
  expect(row?.extraInputs.usdcxBurn?.networkFeeBudget).toEqual(request.operation.review.networkFeeBudget);
  expect(bridgeOperationOf(row!)?.review.networkFeeBudget).toEqual(request.operation.review.networkFeeBudget);
  expect(await Repo.transactions.count()).toBe(1);
});

it('refuses a changed live native fee cap during the Circle quote check', async () => {
  changeIntent = () => {
    if (!live.networkFeeBudget) throw new Error('Missing measured fee fixture');
    live.networkFeeBudget.maxAmount = '900';
  };
  await expect(initiateUsdcxBurn(input())).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(0);
});

it('cannot admit a native cap different from the original material review', async () => {
  const request = input();
  request.networkFeeBudget.maxAmount = '900';
  await expect(initiateUsdcxBurn(request)).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(0);
});

it('refuses original-row recovery when the stored native cap no longer matches its operation review', async () => {
  const request = input();
  const id = await initiateUsdcxBurn(request);
  await Repo.transactions.update(id, {
    'extraInputs.usdcxBurn.networkFeeBudget': { ...request.networkFeeBudget, maxAmount: '900' }
  });
  await expect(initiateUsdcxBurn(request)).rejects.toThrow();
  expect(await Repo.transactions.count()).toBe(1);
});

it('keeps original-row lookup passive after departure without a new fee measurement or source write', async () => {
  const request = input();
  const id = await initiateUsdcxBurn(request);
  const reads = fetchMock.mock.calls.length;
  request.checks.readCurrent = async () => {
    throw new Error('Departed, no new review');
  };
  expect(await initiateUsdcxBurn(request)).toBe(id);
  expect(fetchMock).toHaveBeenCalledTimes(reads);
  expect(await Repo.transactions.count()).toBe(1);
});

it('preserves minimum-read fallback without disclosing native RPC error payloads', async () => {
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockMinimumProof.mockRejectedValue(new Error('private-native-minimum-rpc-placeholder'));
  const id = await initiateUsdcxBurn(input());
  expect((await Repo.transactions.get(id))?.amount).toBe(6000000n);
  expect(mockMinimumProof).toHaveBeenCalledTimes(2);
  expect(warning).toHaveBeenCalled();
  const diagnostics = warning.mock.calls.flat().map(value => (value instanceof Error ? value.message : String(value)));
  expect(diagnostics.join(' ')).not.toContain('private-native-minimum-rpc-placeholder');
});

it('aborts pending operation recovery, live review reads, and payout quotes cleanly without submitting', async () => {
  // 1. Stalled operation lookup aborts immediately before reading current review.
  const opController = new AbortController();
  const readCurrentSpy = jest.fn(async () => live);
  jest.spyOn(Repo.transactions, 'filter').mockReturnValueOnce({
    toArray: () => new Promise<never>(() => undefined)
  } as never);
  const opReq = input();
  opReq.checks.readCurrent = readCurrentSpy;
  const pendingOp = initiateUsdcxBurn({ ...opReq, signal: opController.signal });
  opController.abort(new Error('op lookup abort'));
  await expect(pendingOp).rejects.toThrow('op lookup abort');
  expect(readCurrentSpy).not.toHaveBeenCalled();

  // 2. Stalled live review readCurrent aborts immediately before minimum proof or fetch.
  const reviewController = new AbortController();
  const reviewReq = input();
  let markReviewEntered!: () => void;
  const reviewEntered = new Promise<void>(resolve => {
    markReviewEntered = resolve;
  });
  reviewReq.checks.readCurrent = () => {
    markReviewEntered();
    return new Promise<never>(() => undefined);
  };
  const pendingReview = initiateUsdcxBurn({ ...reviewReq, signal: reviewController.signal });
  await reviewEntered;
  reviewController.abort(new Error('review read abort'));
  await expect(pendingReview).rejects.toThrow('review read abort');
  expect(fetchMock).not.toHaveBeenCalled();

  // 3. Stalled quoteXReserveWithdrawal on operation path aborts immediately.
  const opQuoteController = new AbortController();
  let markOpFetchEntered!: () => void;
  const opFetchEntered = new Promise<void>(resolve => {
    markOpFetchEntered = resolve;
  });
  fetchMock.mockImplementationOnce(() => {
    markOpFetchEntered();
    return new Promise<never>(() => undefined);
  });
  const pendingOpQuote = initiateUsdcxBurn({ ...input(), signal: opQuoteController.signal });
  await opFetchEntered;
  opQuoteController.abort(new Error('op quote abort'));
  await expect(pendingOpQuote).rejects.toThrow('op quote abort');

  // 4. Stalled readXReserveWithdrawalQuote on non-operation small burn (<5 USDCx, Arbitrum) preserves abort error.
  mockMinimumProof.mockResolvedValueOnce(faucetProof(1_000_000n));
  const smallQuoteController = new AbortController();
  let markSmallFetchEntered!: () => void;
  const smallFetchEntered = new Promise<void>(resolve => {
    markSmallFetchEntered = resolve;
  });
  fetchMock.mockImplementationOnce(() => {
    markSmallFetchEntered();
    return new Promise<never>(() => undefined);
  });
  const { operation: _op, checks: _checks, ...smallReq } = input();
  const pendingSmallQuote = initiateUsdcxBurn({
    ...smallReq,
    amount: 2_000_000n,
    destinationChainId: 421614,
    signal: smallQuoteController.signal
  });
  await smallFetchEntered;
  smallQuoteController.abort(new Error('small quote abort'));
  await expect(pendingSmallQuote).rejects.toThrow('small quote abort');
  expect(await Repo.transactions.count()).toBe(0);
});

jest.mock('lib/miden/spending-limits/valuation', () => ({ resolveSpendsUsd: jest.fn() }));

describe('Sepolia admission with a live spending limit', () => {
  const valuation = jest.requireMock<typeof import('lib/miden/spending-limits/valuation')>(
    'lib/miden/spending-limits/valuation'
  );
  beforeEach(async () => {
    await Repo.spendingLimits.put({
      accountId: accounts.midenAccount,
      revision: 'v1',
      createdAt: 1,
      updatedAt: 1,
      limit: '50000000'
    });
    jest.mocked(valuation.resolveSpendsUsd).mockResolvedValue(6_000_000n);
  });
  afterEach(async () => {
    await Repo.spendingLimits.clear();
  });

  it('books the approved spend once and finds it passively even after expiry', async () => {
    const original = input();
    const id = await initiateUsdcxBurn(original);
    expect(await Repo.transactions.get(id)).toMatchObject({ spentUsd: 6_000_000n });
    jest.spyOn(Date, 'now').mockReturnValue(now + 60000);
    await expect(initiateUsdcxBurn(original)).resolves.toBe(id);
    expect(valuation.resolveSpendsUsd).toHaveBeenCalledTimes(1);
    expect(mockOwnNotes).toHaveBeenCalledTimes(1);
    expect(await Repo.transactions.count()).toBe(1);
  });

  it.each(['price', 'insert'])('vetoes a session change during %s without booking a spend', async phase => {
    const controller = new AbortController();
    const invalidate = jest.fn(() => controller.abort());
    if (phase === 'price') {
      jest.mocked(valuation.resolveSpendsUsd).mockImplementationOnce(async () => {
        invalidate();
        return 6_000_000n;
      });
    } else {
      Repo.transactions.hook('creating', invalidate);
    }
    try {
      const result = await initiateUsdcxBurn({ ...input(), signal: controller.signal }).catch(() => undefined);
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(mockOwnNotes).toHaveBeenCalledTimes(1);
      expect(await Repo.transactions.count()).toBe(0);
      expect(result).toBeUndefined();
    } finally {
      Repo.transactions.hook('creating').unsubscribe(invalidate);
    }
  });

  it('rejects a recipient swapped after the owner built and approved the exact request', async () => {
    const original = Initiate.initiateBridgedSendTransaction;
    const queued = jest.spyOn(Initiate, 'initiateBridgedSendTransaction').mockImplementationOnce((...args) => {
      args[3] = '0x' + '2'.repeat(40);
      return original(...args);
    });
    await expect(initiateUsdcxBurn(exactBurn())).rejects.toThrow('usdcxInvalidDestination');
    expect(queued).toHaveBeenCalledTimes(1);
    expect(mockOwnNotes).toHaveBeenCalledTimes(1);
    expect(await Repo.transactions.count()).toBe(0);
    expect(mockLeaf).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('rolls back the stamped row when the deadline arrives inside add', async () => {
    const expire = jest.fn(() => {
      jest.spyOn(Date, 'now').mockReturnValue(now + 60000);
    });
    Repo.transactions.hook('creating', expire);
    try {
      const result = await initiateUsdcxBurn(input()).catch(() => undefined);
      expect(expire).toHaveBeenCalledTimes(1);
      expect(valuation.resolveSpendsUsd).toHaveBeenCalledTimes(1);
      expect(await Repo.transactions.count()).toBe(0);
      expect(result).toBeUndefined();
    } finally {
      Repo.transactions.hook('creating').unsubscribe(expire);
    }
  });
});

function exactBurn(amount = 3_000_000n) {
  const request = input();
  const review = request.operation.review;
  request.amount = amount;
  review.amount = review.quote.request.amount = formatUnits(amount, 6);
  review.quote.received = formatUnits(amount - 100_000n, 6);
  changeIntent = intent => {
    intent.spec.value = String(amount - 100_000n);
  };
  mockMinimumProof.mockResolvedValue(faucetProof(1_000_000n));
  live = structuredClone(review);
  return request;
}

async function refusedBeforeBuild(promise: Promise<unknown>) {
  await expect(promise).rejects.toThrow();
  expect(mockOwnNotes).not.toHaveBeenCalled();
  expect(mockLeaf).not.toHaveBeenCalled();
  expect(mockSubmit).not.toHaveBeenCalled();
  return Repo.transactions.count();
}

it('refuses a below-floor Sepolia quote before contacting Circle', async () => {
  const { route } = exactBurn().operation.review;
  await expect(
    quoteBridgeTransfer({ route, amount: '2.83', ...accounts }, new AbortController().signal)
  ).rejects.toThrow('usdcxBelowMinimumBurn');
  expect(fetchMock).not.toHaveBeenCalled();
  expect(mockOwnNotes).not.toHaveBeenCalled();
});

it.each([undefined, 4_000_000n])('checks the faucet before quoting 3 with minimum %s', async minimum => {
  const { route } = exactBurn().operation.review;
  mockMinimumProof.mockResolvedValue(faucetProof(minimum));
  await expect(
    quoteBridgeTransfer({ route, amount: '3', ...accounts }, new AbortController().signal)
  ).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('refuses an unreviewed alternate caller even above the proof threshold', async () => {
  expect(
    await refusedBeforeBuild(initiateUsdcxBurn({ ...exactBurn(6_000_000n), checks: undefined, operation: undefined }))
  ).toBe(0);
});

it('refuses a below-floor burn even with a matching positive quote', async () => {
  expect(await refusedBeforeBuild(initiateUsdcxBurn(exactBurn(2_830_000n)))).toBe(0);
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([undefined, 3_000_299n])('requires a current native vault covering fee and gross, got %s', async balance => {
  mockVault.balance = balance;
  expect(await refusedBeforeBuild(initiateUsdcxBurn(exactBurn()))).toBe(0);
});

it('refuses an original review at its deadline while reading the new quote', async () => {
  const request = exactBurn();
  changeIntent = intent => {
    intent.spec.value = '2900000';
    jest.spyOn(Date, 'now').mockReturnValue(now + 60000);
  };
  expect(await refusedBeforeBuild(initiateUsdcxBurn(request))).toBe(0);
});

it('carries the shorter refreshed deadline without changing the original review identity', async () => {
  const request = exactBurn();
  const validity = request.operation.review.quote.validity;
  if (validity.kind !== 'time') throw new Error('Expected time');
  validity.expiresAt += 1000;
  live = structuredClone(request.operation.review);
  const id = await initiateUsdcxBurn(request);
  expect((await Repo.transactions.get(id))?.extraInputs.bridgeOperation).toMatchObject({
    review: request.operation.review,
    sepoliaBurn: { expiresAt: now + 60000 }
  });
});

it.each(['-1', '3000000', '99999', '100001'])('refuses a malformed or changed refreshed net with fee %s', async fee => {
  const request = exactBurn();
  changeIntent = intent => {
    intent.maxFee = fee;
    intent.spec.value = String(3000000 - Number(fee));
  };
  expect(await refusedBeforeBuild(initiateUsdcxBurn(request))).toBe(0);
});

it('refuses copied review metadata even for matching note bytes at raw admission', async () => {
  const request = exactBurn();
  const { burnNoteId, requestBytes } = buildUsdcxBurnRequest(
    accounts.midenAccount,
    request.amount,
    accounts.evmAddress,
    0
  );
  const operation = {
    ...request.operation,
    sepoliaBurn: {
      noteId: burnNoteId,
      requestHash: bridgeRequestHash(requestBytes),
      expiresAt: now + 60_000,
      unlockId: 'test-unlock'
    }
  };
  await expect(
    Initiate.initiateBridgedSendTransaction(
      accounts.midenAccount,
      request.amount,
      native.faucetId,
      accounts.evmAddress,
      11155111,
      'usdcx',
      burnNoteId,
      requestBytes,
      true,
      undefined,
      undefined,
      undefined,
      {
        noteId: burnNoteId,
        destinationDomain: 0,
        networkFeeBudget: request.networkFeeBudget,
        sourceNetwork: 'testnet',
        phase: 'pending'
      },
      undefined,
      undefined,
      operation
    )
  ).rejects.toThrow('usdcxPayoutQuoteUnavailable');
  expect(await Repo.transactions.count()).toBe(0);
  expect(mockSubmit).not.toHaveBeenCalled();
});

it('invalidates a review when the wallet locks and unlocks during a quote', async () => {
  const request = exactBurn();
  changeIntent = intent => {
    intent.spec.value = '2900000';
    mockUnlockId = 'new-unlock';
  };
  expect(await refusedBeforeBuild(initiateUsdcxBurn(request))).toBe(0);
});

it('keeps passive lookup of an earlier sub-3 burn without replaying it or changing its payout', async () => {
  const id = await initiateUsdcxBurn(exactBurn());
  const old = exactBurn(2_830_000n);
  const legacyPayout = { transactionHash: '0x1234', blockNumber: '24', value: '1730000' };
  await Repo.transactions.update(id, {
    amount: old.amount,
    mayHaveSubmitted: true,
    'extraInputs.bridgeOperation.review': old.operation.review,
    'extraInputs.bridgeOperation.sepoliaBurn': undefined,
    'extraInputs.usdcxBurn.payout': legacyPayout
  });
  const before = await Repo.transactions.get(id);
  jest.spyOn(Date, 'now').mockReturnValue(now + 60000);
  await expect(initiateUsdcxBurn(old)).resolves.toBe(id);
  expect(await Repo.transactions.get(id)).toEqual(before);
  expect(mockOwnNotes).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(mockSubmit).not.toHaveBeenCalled();
});
