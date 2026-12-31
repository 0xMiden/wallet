import { padHex } from 'viem';

import { bindTransferQuote } from 'lib/bridge/core/quote';
import { assertReviewedBridge, type ReviewedTransfer } from 'lib/bridge/core/review';
import { bridgeOperationOf } from 'lib/bridge/operation';
import { runXReserveSend } from 'lib/bridge/providers/xreserve/flows';
import { accounts, native, now } from 'lib/bridge/testing/fixtures';
import { reviewedCircleTransfer } from 'lib/bridge/testing/operation-fixtures';
import * as Repo from 'lib/miden/repo';
import { getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';

import { initiateUsdcxBurn } from './burn';
import { getUsdcxDestination } from './constant';

const faucetProof = (minimum?: bigint) => ({
  getStorageSlotValue: () => (minimum === undefined ? undefined : { toFelts: () => [{ asInt: () => minimum }] })
});
const mockMinimumProof = jest.fn(async () => faucetProof());
const mockOwnNotes = jest.fn(() => [{ id: () => ({ toString: () => 'burn-note-id' }) }]);
jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const felts = { toFelts: () => [] };
  const builder = {
    withOwnOutputNotes: () => builder,
    withFeeConversionSalt: () => builder,
    build: () => ({ serialize: () => new Uint8Array([1, 2, 3]), expectedOutputOwnNotes: () => mockOwnNotes() })
  };
  return {
    ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
    AccountId: { fromHex: (hex: string) => ({ toString: () => hex.toLowerCase() }) },
    Endpoint: jest.fn(),
    RpcClient: jest.fn(() => ({
      getAccountProof: () => mockMinimumProof(),
      free: () => undefined
    })),
    NoteScript: { burn: () => ({}) },
    FeltArray: jest.fn(),
    FungibleAsset: jest.fn(() => ({ vaultKey: () => felts, intoWord: () => felts })),
    NetworkAccountTarget: jest.fn(() => ({ toAttachment: () => ({}) })),
    Note: { withAttachments: () => ({}) },
    NoteArray: jest.fn(),
    NoteAssets: jest.fn(),
    NoteAttachment: { fromWords: () => ({}) },
    NoteAttachmentScheme: jest.fn(),
    NoteExecutionHint: { always: () => ({}) },
    NoteMetadata: jest.fn(),
    NoteRecipient: { fromScript: () => ({}) },
    NoteStorage: jest.fn(),
    NoteTag: jest.fn(),
    TransactionRequestBuilder: jest.fn(() => builder),
    Word: jest.fn()
  };
});
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  getBech32AddressFromAccountId: (id: { toString: () => string }) => id.toString(),
  randomFeeSalt: () => ({})
}));
jest.mock('lib/miden/back/miden-client-proxy', () => ({ midenClientProxy: {} }));
jest.mock('lib/miden/activity/notes', () => ({ queueNoteImport: jest.fn() }));
jest.mock('lib/miden/guardian/account', () => ({ resolveGuardianEndpoint: jest.fn() }));
jest.mock('lib/store', () => ({ getIntercom: jest.fn() }));
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: async () => jest.requireActual('lib/bridge/testing/fixtures').native.faucetId,
  getNativeAssetIdSync: () => jest.requireActual('lib/bridge/testing/fixtures').native.faucetId,
  getSdkSyncedNativeAssetIdSync: () => jest.requireActual('lib/bridge/testing/fixtures').native.faucetId,
  cacheScope: () => 'rpc-a|testnet'
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getActiveOverride: () => null,
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: jest.fn(() => 'https://wallet-rpc.example/private')
}));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => jest.requireActual('lib/bridge/testing/fixtures').referenceSnapshot('testnet')
}));

const fetchMock = jest.fn();
const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
beforeAll(() => Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock }));
afterAll(() => {
  if (descriptor) Object.defineProperty(globalThis, 'fetch', descriptor);
  else Reflect.deleteProperty(globalThis, 'fetch');
});
let live: ReviewedTransfer;
let changeIntent: (intent: ReturnType<typeof payoutIntent>) => void;
function payoutIntent() {
  const token =
    live.route.destination.kind === 'erc20'
      ? (`0x${live.route.destination.address.slice(2)}` satisfies `0x${string}`)
      : '0x';
  return {
    maxFee: '100000',
    spec: {
      version: 1,
      sourceDomain: 26,
      destinationDomain: 0,
      destinationToken: padHex(token, { size: 32 }),
      destinationRecipient: padHex(`0x${accounts.evmAddress.slice(2)}`, { size: 32 }),
      value: '5900000',
      hookData: {
        remoteDomain: 10007,
        remoteDepositor: padHex(`0x${accounts.midenAccount.slice(2)}00`, { size: 32 }),
        remoteToken: padHex(`0x${native.faucetId.slice(2)}00`, { size: 32 }),
        forwardingContractAddress: '0x0000000000000000000000000000000000000000',
        forwardingCalldata: '0x'
      }
    }
  };
}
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
    checks: { readCurrent: async () => live, now: () => now }
  };
}
beforeEach(async () => {
  jest.clearAllMocks();
  mockMinimumProof.mockReset().mockResolvedValue(faucetProof());
  jest.spyOn(Date, 'now').mockReturnValue(now);
  jest.mocked(getEffectiveRpcUrl).mockReturnValue('https://wallet-rpc.example/private');
  changeIntent = () => undefined;
  fetchMock.mockReset().mockImplementation(async () => {
    const intent = payoutIntent();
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
  expect(row?.approvedOutputNoteIds).toEqual(['burn-note-id']);
  expect(row?.extraInputs.usdcxBurn?.phase).toBe('pending');
  expect(row?.extraInputs.usdcxBurn?.sourceNetwork).toBe('testnet');
});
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

it('checks the Sepolia minimum before preparing or queuing the burn', async () => {
  const request = smallStandardBurn(11155111, '11099', '2988901');
  await expect(initiateUsdcxBurn({ ...request, amount: 2_999_999n })).rejects.toThrow('usdcxBelowMinimumBurn');
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await Repo.transactions.count()).toBe(0);

  const id = await initiateUsdcxBurn({ ...request, amount: 3_000_000n });
  expect((await Repo.transactions.get(id))?.amount).toBe(3_000_000n);
});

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
  expect(row?.extraInputs.usdcxBurn?.noteId).toBe('burn-note-id');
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
