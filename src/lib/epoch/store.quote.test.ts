import type { CrossChainQuote, EVMToMidenQuote } from './bridge';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import { useEpochStore } from './store';
import type { CrossChainIntentParams, EVMToMidenIntentParams, EVMToMidenSendParams } from './types';

const mockGetEVMToMidenQuote = jest.fn();
const mockGetEVMToMidenSendQuote = jest.fn();
const mockGetCrossChainQuote = jest.fn();

jest.mock('./bridge', () => ({
  getEVMToMidenQuote: (...args: unknown[]) => mockGetEVMToMidenQuote(...args),
  getEVMToMidenSendQuote: (...args: unknown[]) => mockGetEVMToMidenSendQuote(...args),
  getCrossChainQuote: (...args: unknown[]) => mockGetCrossChainQuote(...args)
}));
interface MockConnection {
  address: string;
  isNative: boolean;
  isRelay?: boolean;
  chainId?: number;
}
const mockSourceConnection = jest.fn(
  async (..._args: unknown[]): Promise<MockConnection> => ({ address: '0xowner', isNative: true })
);
const mockGetEpochSdk = jest.fn(async (_opts?: unknown) => ({}));
jest.mock('./client', () => ({
  getEvmConnection: async () => ({ address: '0xowner', isNative: true }),
  getEvmSourceConnection: (...args: unknown[]) => mockSourceConnection(...args)
}));
jest.mock('./sdk', () => ({ getEpochSdk: (opts?: unknown) => mockGetEpochSdk(opts) }));
jest.mock('lib/miden/activity/bridge-in', () => ({
  registerPendingBridgeIn: jest.fn(),
  resolveBridgeInNoteId: jest.fn()
}));
jest.mock('lib/miden/transaction/complete', () => ({ updateBridgedReceivePhase: jest.fn() }));
jest.mock('lib/miden/repo', () => ({ transactions: {} }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const depositParams = (minTokenOut: string): EVMToMidenIntentParams => ({
  sourceChainId: 11155111,
  destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
  evmSourceAddress: '0xowner',
  evmTokenAddress: '0x0000000000000000000000000000000000000002',
  midenRecipientId: '0x0123456789abcdef0123456789abcd',
  midenFaucetId: '0x123456789abcdef0123456789abcde',
  minTokenOut
});

const depositQuote = (minTokenOut: string): EVMToMidenQuote => ({
  taskTypeString: 'bridge',
  intentData: {},
  quoteResult: { success: true, resourceLockRequired: false, transactions: [], tokenIn: minTokenOut },
  params: depositParams(minTokenOut)
});

/** The input of a forward quote: a fixed deposit and no floor. */
const sendParams = (tokenInAmount: string): EVMToMidenSendParams => {
  const { minTokenOut: _floor, ...base } = depositParams('1');
  return { ...base, tokenInAmount };
};

/** The forward quote to sign for a deposit of `tokenInAmount`: what arrives is the deposit less 0.1 %. */
const sendQuote = (tokenInAmount: string): EVMToMidenQuote => {
  const minTokenOut = ((BigInt(tokenInAmount) * 999n) / 1000n).toString();
  return {
    taskTypeString: 'bridge',
    intentData: {},
    quoteResult: { success: true, resourceLockRequired: false, transactions: [], tokenIn: tokenInAmount },
    params: { ...depositParams(minTokenOut), tokenInAmount }
  };
};

const withdrawParams = (minTokenOut: string): CrossChainIntentParams => ({
  midenAccountId: '0x0123456789abcdef0123456789abcd',
  midenFaucetId: '0x123456789abcdef0123456789abcde',
  midenReclaimHeight: 5_000,
  evmRecipient: '0x0000000000000000000000000000000000000003',
  destinationChainId: 11155111,
  outputTokenAddress: '0x0000000000000000000000000000000000000002',
  minTokenOut
});

const withdrawQuote = (minTokenOut: string): CrossChainQuote => ({
  taskTypeString: 'bridge',
  intentData: {},
  quoteResult: { success: true, resourceLockRequired: false, transactions: [], tokenIn: minTokenOut },
  params: withdrawParams(minTokenOut)
});

const quotedAmount = () => useEpochStore.getState().quote?.params.minTokenOut;

beforeEach(() => {
  mockGetEVMToMidenQuote.mockReset();
  mockGetEVMToMidenSendQuote.mockReset();
  mockGetCrossChainQuote.mockReset();
  useEpochStore.getState().reset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('Epoch quote actions apply only the latest request', () => {
  it('clears a closed compact watch when a Miden quote starts', async () => {
    const response = deferred<CrossChainQuote>();
    mockGetCrossChainQuote.mockReturnValue(response.promise);
    useEpochStore.setState({ compactWatchClosed: true });

    const quoting = useEpochStore.getState().quoteMidenToEVM(withdrawParams('1'), '0xowner');
    expect(useEpochStore.getState().compactWatchClosed).toBe(false);
    response.resolve(withdrawQuote('1'));
    await quoting;
  });

  it('clears a closed compact watch before EVM deposit signing starts', async () => {
    useEpochStore.setState({
      flow: 'evm-to-miden',
      status: 'quoted',
      quote: depositQuote('1'),
      compactWatchClosed: true
    });

    const signing = useEpochStore.getState().executeEVMToMiden();
    expect(useEpochStore.getState().compactWatchClosed).toBe(false);
    await signing;
  });

  it('clears a closed compact watch before Miden withdrawal signing starts', async () => {
    useEpochStore.setState({
      flow: 'miden-to-evm',
      status: 'quoted',
      quote: withdrawQuote('1'),
      compactWatchClosed: true
    });

    const signing = useEpochStore.getState().executeMidenToEVM();
    expect(useEpochStore.getState().compactWatchClosed).toBe(false);
    await signing;
  });

  it('keeps the newer EVM→Miden quote when the older one answers last', async () => {
    const older = deferred<EVMToMidenQuote>();
    const newer = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenQuote.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const { quoteEVMToMiden } = useEpochStore.getState();

    const first = quoteEVMToMiden(depositParams('1000000'), '0xowner');
    const second = quoteEVMToMiden(depositParams('2000000'), '0xowner');
    newer.resolve(depositQuote('2000000'));
    await second;
    expect(quotedAmount()).toBe('2000000');

    older.resolve(depositQuote('1000000'));
    await first;
    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', flow: 'evm-to-miden', error: null });
    expect(quotedAmount()).toBe('2000000');
    expect(console.log).toHaveBeenCalledWith('[epoch] EVM→Miden quote', depositQuote('2000000'));
    expect(console.log).toHaveBeenCalledWith('[epoch] EVM→Miden quote (superseded)', depositQuote('1000000'));
  });

  it('keeps the newer EVM→Miden quote when the older request fails last', async () => {
    const older = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenQuote.mockReturnValueOnce(older.promise).mockResolvedValueOnce(depositQuote('2000000'));
    const { quoteEVMToMiden } = useEpochStore.getState();

    const first = quoteEVMToMiden(depositParams('1000000'), '0xowner');
    await quoteEVMToMiden(depositParams('2000000'), '0xowner');
    const timeout = new Error('allocator timeout');
    older.reject(timeout);
    await first;

    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', error: null });
    expect(quotedAmount()).toBe('2000000');
    expect(console.error).toHaveBeenCalledWith(
      '[epoch] quoteEVMToMiden failed (superseded)',
      expect.anything(),
      timeout
    );
  });

  it('keeps the failure of the latest request when an older quote answers after it', async () => {
    const older = deferred<EVMToMidenQuote>();
    const noRoute = new Error('no route');
    mockGetEVMToMidenQuote.mockReturnValueOnce(older.promise).mockRejectedValueOnce(noRoute);
    const { quoteEVMToMiden } = useEpochStore.getState();

    const first = quoteEVMToMiden(depositParams('1000000'), '0xowner');
    await quoteEVMToMiden(depositParams('2000000'), '0xowner');
    older.resolve(depositQuote('1000000'));
    await first;

    expect(useEpochStore.getState()).toMatchObject({ status: 'failed', error: 'no route', quote: null });
    expect(console.error).toHaveBeenCalledWith('[epoch] quoteEVMToMiden failed', expect.anything(), noRoute);
    expect(console.log).toHaveBeenCalledWith('[epoch] EVM→Miden quote (superseded)', depositQuote('1000000'));
  });

  it('keeps the newer Miden→EVM quote when the older one answers last', async () => {
    const older = deferred<CrossChainQuote>();
    mockGetCrossChainQuote.mockReturnValueOnce(older.promise).mockResolvedValueOnce(withdrawQuote('2000000'));
    const { quoteMidenToEVM } = useEpochStore.getState();

    const first = quoteMidenToEVM(withdrawParams('1000000'), '0xowner');
    await quoteMidenToEVM(withdrawParams('2000000'), '0xowner');
    older.resolve(withdrawQuote('1000000'));
    await first;

    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', flow: 'miden-to-evm', error: null });
    expect(quotedAmount()).toBe('2000000');
    expect(console.log).toHaveBeenCalledWith('[epoch] Miden→EVM quote', withdrawQuote('2000000'));
    expect(console.log).toHaveBeenCalledWith('[epoch] Miden→EVM quote (superseded)', withdrawQuote('1000000'));
  });

  it('keeps the newer Miden→EVM quote when the older request fails last', async () => {
    const older = deferred<CrossChainQuote>();
    mockGetCrossChainQuote.mockReturnValueOnce(older.promise).mockResolvedValueOnce(withdrawQuote('2000000'));
    const { quoteMidenToEVM } = useEpochStore.getState();

    const first = quoteMidenToEVM(withdrawParams('1000000'), '0xowner');
    await quoteMidenToEVM(withdrawParams('2000000'), '0xowner');
    const timeout = new Error('allocator timeout');
    older.reject(timeout);
    await first;

    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', error: null });
    expect(quotedAmount()).toBe('2000000');
    expect(console.error).toHaveBeenCalledWith('[epoch] quoteMidenToEVM failed (superseded)', timeout);
  });

  it('quotes a relay source with the SDK of the relay address, and an external wallet with no bound account', async () => {
    const relay = '0x00000000000000000000000000000000000000aa';
    mockGetEVMToMidenQuote.mockResolvedValue(depositQuote('1'));
    mockSourceConnection.mockResolvedValueOnce({ address: relay, isNative: false, isRelay: true, chainId: 11155111 });
    mockGetEpochSdk.mockClear();

    await useEpochStore.getState().quoteEVMToMiden({ ...depositParams('1'), evmSourceAddress: relay }, relay);
    expect(mockSourceConnection).toHaveBeenLastCalledWith(relay, 11155111);
    expect(mockGetEpochSdk).toHaveBeenLastCalledWith({ chainId: 11155111, account: relay });

    await useEpochStore.getState().quoteEVMToMiden(depositParams('1'), '0xowner');
    expect(mockGetEpochSdk).toHaveBeenLastCalledWith({ chainId: 11155111 });
  });

  it('drops a quote that answers after a reset', async () => {
    const pending = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenQuote.mockReturnValueOnce(pending.promise);

    const quoting = useEpochStore.getState().quoteEVMToMiden(depositParams('1000000'), '0xowner');
    useEpochStore.getState().reset();
    pending.resolve(depositQuote('1000000'));
    await quoting;

    expect(useEpochStore.getState()).toMatchObject({ status: 'idle', flow: null, quote: null, error: null });
  });
});

describe('quoteEVMToMidenSend: the forward quote of a fixed deposit', () => {
  it('keeps the quote to sign, with the state changes of a quote', async () => {
    const pending = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenSendQuote.mockReturnValueOnce(pending.promise);
    useEpochStore.setState({ status: 'failed', error: 'old', compactWatchClosed: true, bridgeReceiveTxId: 'row' });

    const quoting = useEpochStore.getState().quoteEVMToMidenSend(sendParams('5000000'), '0xowner');
    expect(useEpochStore.getState()).toMatchObject({
      status: 'quoting',
      flow: 'evm-to-miden',
      error: null,
      compactWatchClosed: false,
      bridgeReceiveTxId: null
    });
    pending.resolve(sendQuote('5000000'));
    await quoting;

    expect(mockGetEVMToMidenSendQuote).toHaveBeenCalledWith(expect.anything(), sendParams('5000000'), '0xowner');
    expect(mockGetEVMToMidenQuote).not.toHaveBeenCalled();
    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', quote: sendQuote('5000000'), error: null });
    expect(quotedAmount()).toBe('4995000');
  });

  it('keeps the newer quote when the older one answers last', async () => {
    const older = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenSendQuote.mockReturnValueOnce(older.promise).mockResolvedValueOnce(sendQuote('2000000'));
    const { quoteEVMToMidenSend } = useEpochStore.getState();

    const first = quoteEVMToMidenSend(sendParams('1000000'), '0xowner');
    await quoteEVMToMidenSend(sendParams('2000000'), '0xowner');
    older.resolve(sendQuote('1000000'));
    await first;

    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', quote: sendQuote('2000000') });
    expect(console.log).toHaveBeenCalledWith('[epoch] EVM→Miden quote (superseded)', sendQuote('1000000'));
  });

  it('is superseded by a reverse quote, and supersedes one', async () => {
    const send = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenSendQuote.mockReturnValueOnce(send.promise);
    mockGetEVMToMidenQuote.mockResolvedValueOnce(depositQuote('3000000'));

    const first = useEpochStore.getState().quoteEVMToMidenSend(sendParams('1000000'), '0xowner');
    await useEpochStore.getState().quoteEVMToMiden(depositParams('3000000'), '0xowner');
    send.resolve(sendQuote('1000000'));
    await first;

    expect(useEpochStore.getState().quote).toEqual(depositQuote('3000000'));
  });

  it('fails with the error of the quote', async () => {
    const refused = new Error("A quote isn't available for this intent");
    mockGetEVMToMidenSendQuote.mockRejectedValueOnce(refused);

    await useEpochStore.getState().quoteEVMToMidenSend(sendParams('1000000'), '0xowner');

    expect(useEpochStore.getState()).toMatchObject({
      status: 'failed',
      error: "A quote isn't available for this intent",
      quote: null
    });
    expect(console.error).toHaveBeenCalledWith('[epoch] quoteEVMToMidenSend failed', expect.anything(), refused);
  });

  it('keeps the newer quote when the older request fails last', async () => {
    const older = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenSendQuote.mockReturnValueOnce(older.promise).mockResolvedValueOnce(sendQuote('2000000'));
    const { quoteEVMToMidenSend } = useEpochStore.getState();

    const first = quoteEVMToMidenSend(sendParams('1000000'), '0xowner');
    await quoteEVMToMidenSend(sendParams('2000000'), '0xowner');
    const timeout = new Error('allocator timeout');
    older.reject(timeout);
    await first;

    expect(useEpochStore.getState()).toMatchObject({ status: 'quoted', error: null, quote: sendQuote('2000000') });
    expect(console.error).toHaveBeenCalledWith(
      '[epoch] quoteEVMToMidenSend failed (superseded)',
      expect.anything(),
      timeout
    );
  });

  it('quotes a relay source with the SDK of the relay address', async () => {
    const relay = '0x00000000000000000000000000000000000000aa';
    mockGetEVMToMidenSendQuote.mockResolvedValue(sendQuote('1000000'));
    mockSourceConnection.mockResolvedValueOnce({ address: relay, isNative: false, isRelay: true, chainId: 11155111 });
    mockGetEpochSdk.mockClear();

    await useEpochStore.getState().quoteEVMToMidenSend({ ...sendParams('1000000'), evmSourceAddress: relay }, relay);
    expect(mockSourceConnection).toHaveBeenLastCalledWith(relay, 11155111);
    expect(mockGetEpochSdk).toHaveBeenLastCalledWith({ chainId: 11155111, account: relay });
  });

  it('drops a quote that answers after a reset', async () => {
    const pending = deferred<EVMToMidenQuote>();
    mockGetEVMToMidenSendQuote.mockReturnValueOnce(pending.promise);

    const quoting = useEpochStore.getState().quoteEVMToMidenSend(sendParams('1000000'), '0xowner');
    useEpochStore.getState().reset();
    pending.resolve(sendQuote('1000000'));
    await quoting;

    expect(useEpochStore.getState()).toMatchObject({ status: 'idle', flow: null, quote: null, error: null });
  });
});
