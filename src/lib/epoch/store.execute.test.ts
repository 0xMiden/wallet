import { type Address, encodeFunctionData, erc20Abi } from 'viem';

import type { BatchCall } from 'lib/evm-relay/batch';
import {
  RelayApiError,
  RelayRefusedError,
  RelayStillPendingError,
  RelayUnknownOutcomeError
} from 'lib/evm-relay/errors';
import { reportOpenRelayJob } from 'lib/evm-relay/open-jobs';
import type { RelaySendHooks } from 'lib/evm-relay/provider';
import type { RelayJobRef } from 'lib/evm-relay/types';
import type { updateBridgedReceivePhase } from 'lib/miden/transaction/complete';
import { bridgeReceiveIdentity, classifyReownAbsenceReason } from 'lib/telemetry/bridge-receive-failure';
import { readReownNativeFailure, type ReownNativeFailure } from 'lib/walletconnect/native-request-failure';

import type { EVMToMidenQuote } from './bridge';
import { MIDEN_DESTINATION_CHAIN_ID } from './config';
import { useEpochStore } from './store';

const mockRegister = jest.fn();
const mockGetRow = jest.fn();
const SOLVED_INTENT = {
  taskTypeString: 'bridge',
  intentData: {},
  intentNonce: 'nonce-1',
  solveResult: { hash: '0xdeposit' }
};
const mockBuildIntent = jest.fn();

jest.mock('./bridge', () => ({ buildEVMToMidenIntent: (...args: unknown[]) => mockBuildIntent(...args) }));
const mockConnection = jest.fn();
const mockSwitchWebWalletChain = jest.fn();
jest.mock('./client', () => ({
  getEvmConnection: () => mockConnection(),
  getEvmSourceConnection: (...args: unknown[]) => mockConnection(...args),
  switchWebWalletChain: (...args: unknown[]) => mockSwitchWebWalletChain(...args)
}));
type MockSdkOptions = {
  allocatorUrl?: string;
  onNativeSendFailure?: (failure: ReownNativeFailure | undefined | null) => void;
  relayHooks?: RelaySendHooks;
};
const mockGetEpochSdk = jest.fn<Promise<object | null>, [opts?: MockSdkOptions]>(async () => ({}));
jest.mock('./sdk', () => ({ getEpochSdk: (opts?: MockSdkOptions) => mockGetEpochSdk(opts) }));
let mockDocumentAllocator = 'https://allocator.document';
jest.mock('lib/remote-config/values', () => ({ getEpochAllocatorUrl: () => mockDocumentAllocator }));
jest.mock('./intent-status', () => ({ readEpochIntentStatus: async () => [] }));
jest.mock('lib/miden/activity/bridge-in', () => ({
  registerPendingBridgeIn: (...args: unknown[]) => mockRegister(...args),
  resolveBridgeInNoteId: jest.fn()
}));
const mockUpdatePhase = jest.fn(async (..._args: Parameters<typeof updateBridgedReceivePhase>) => undefined);
jest.mock('lib/miden/transaction/complete', () => ({
  updateBridgedReceivePhase: (...args: Parameters<typeof updateBridgedReceivePhase>) => mockUpdatePhase(...args)
}));
jest.mock('lib/miden/repo', () => ({ transactions: { get: (...args: unknown[]) => mockGetRow(...args) } }));

const quote: EVMToMidenQuote = {
  taskTypeString: 'bridge',
  intentData: {},
  // Deliberately not the row's amount: the pending record must not re-derive it.
  quoteResult: { success: true, resourceLockRequired: false, transactions: [], tokenIn: '99' },
  params: {
    sourceChainId: 11155111,
    destinationChainId: MIDEN_DESTINATION_CHAIN_ID,
    evmSourceAddress: '0xowner',
    evmTokenAddress: '0x0000000000000000000000000000000000000002',
    midenRecipientId: '0x0123456789abcdef0123456789abcd',
    midenFaucetId: '0x123456789abcdef0123456789abcde',
    minTokenOut: '1000000'
  }
};

beforeEach(() => {
  mockConnection.mockReset().mockResolvedValue({ address: '0xowner', isNative: true });
  mockSwitchWebWalletChain.mockReset().mockResolvedValue(undefined);
  mockRegister.mockReset().mockResolvedValue(undefined);
  mockBuildIntent.mockReset().mockResolvedValue(SOLVED_INTENT);
  mockGetRow.mockReset().mockResolvedValue({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress: '0xowner' }
  });
  mockGetEpochSdk.mockClear();
  mockUpdatePhase.mockClear();
  mockDocumentAllocator = 'https://allocator.document';
  useEpochStore.getState().reset();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

it('records the pending bridge-in with the exact amount and the symbol the tracking row holds', async () => {
  mockGetRow.mockResolvedValue({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: {
      provider: 'epoch',
      phase: 'submitting',
      sourceAddress: '0xowner',
      sourceAmount: '10.012345678901234567',
      sourceSymbol: 'USDC',
      epochAllocatorUrl: 'https://allocator.saved'
    }
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockRegister).toHaveBeenCalledWith(
    '0xowner',
    'nonce-1',
    expect.objectContaining({
      sourceAmount: '10.012345678901234567',
      sourceSymbol: 'USDC',
      bridgeReceiveTxId: 'row-1',
      epochAllocatorUrl: 'https://allocator.saved'
    })
  );
});

// A USDCx deposit switches the web wallet to Arc or Base; the Fast route switches it back instead of failing.
it('switches a web wallet left on another chain to Sepolia before executing', async () => {
  mockConnection
    .mockResolvedValueOnce({ address: '0xowner', isNative: false, chainId: 5042002 })
    .mockResolvedValue({ address: '0xowner', isNative: false, chainId: 11155111 });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockSwitchWebWalletChain).toHaveBeenCalledWith(11155111);
  expect(mockRegister).toHaveBeenCalled();
});

it('still refuses when the web wallet stays on another chain', async () => {
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: false, chainId: 5042002 });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockSwitchWebWalletChain).toHaveBeenCalledWith(11155111);
  expect(useEpochStore.getState()).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('did not switch to the source chain')
  });
  expect(mockRegister).not.toHaveBeenCalled();
});

it('refuses without switching when no wallet is connected, and when the wallet disconnects during the switch', async () => {
  mockConnection.mockResolvedValue({ isNative: false, chainId: 5042002 });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockSwitchWebWalletChain).not.toHaveBeenCalled();

  mockConnection
    .mockResolvedValueOnce({ address: '0xowner', isNative: false, chainId: 5042002 })
    .mockResolvedValue({ isNative: false, chainId: 11155111 });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockSwitchWebWalletChain).toHaveBeenCalledTimes(1);
  expect(useEpochStore.getState()).toMatchObject({ status: 'failed', error: 'Connect an EVM wallet first' });
  expect(mockRegister).not.toHaveBeenCalled();
});

// The Epoch SDK keeps only viem's flattened text, so the solve's failure reaches the row, and its report, as a string.
it('fails the tracking row at the solve, with what failed it, when the Epoch SDK refuses the intent', async () => {
  const refusal = 'An unknown RPC error occurred.\n\nDetails: User rejected the request.\nVersion: viem@2.55.4';
  mockBuildIntent.mockResolvedValue({ taskTypeString: 'bridge', intentData: {}, error: refusal });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    error: refusal,
    failure: { step: 'epoch_solve', cause: refusal, requestClient: 'native_reown', origin: 'deposit_screen' }
  });

  mockUpdatePhase.mockClear();
  mockConnection.mockResolvedValueOnce({ address: '0xowner', isNative: false, chainId: 11155111 });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    error: refusal,
    failure: { step: 'epoch_solve', cause: refusal, requestClient: 'wagmi', origin: 'deposit_screen' }
  });
  expect(mockSwitchWebWalletChain).not.toHaveBeenCalled();
});

it('requires the live native send observation to classify an unconfirmed wallet reply', async () => {
  const cause = 'An unknown RPC error occurred. Details: Request expired';
  mockBuildIntent.mockResolvedValue({
    taskTypeString: 'bridge',
    intentData: {},
    error: cause,
    nativeFailure: {
      nativeOrigin: 'request_expired',
      requestAge: 'over_300s',
      published: 'confirmed',
      backgrounded: 'yes'
    }
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockBuildIntent).toHaveBeenCalledTimes(1);
  expect(mockUpdatePhase).toHaveBeenCalledTimes(1);
  expect(mockRegister).not.toHaveBeenCalled();
  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    error: cause,
    failure: expect.objectContaining({ step: 'epoch_solve', cause, requestClient: 'native_reown' })
  });
});

it('uses scoped native expiry for the row when the Epoch SDK drops the original cause', async () => {
  const error = 'The request failed';
  const failure: ReownNativeFailure = {
    nativeOrigin: 'request_expired',
    requestAge: 'over_300s',
    published: 'confirmed',
    backgrounded: 'yes'
  };
  mockGetEpochSdk.mockImplementationOnce(async opts => ({
    reportNativeSendFailure: () => opts?.onNativeSendFailure?.(failure)
  }));
  mockBuildIntent.mockImplementationOnce(async (sdk: { reportNativeSendFailure: () => void }) => {
    sdk.reportNativeSendFailure();
    return { taskTypeString: 'bridge', intentData: {}, error };
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockBuildIntent).toHaveBeenCalledTimes(1);
  expect(mockUpdatePhase).toHaveBeenCalledTimes(1);
  expect(mockRegister).not.toHaveBeenCalled();
  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    errorId: 'bridgeWalletReplyUnconfirmed',
    failure: expect.objectContaining({ step: 'epoch_solve', requestClient: 'native_reown' })
  });
  const diagnosticsCause = mockUpdatePhase.mock.calls[0]?.[2]?.failure?.cause;
  expect(readReownNativeFailure(diagnosticsCause)).toEqual(failure);
  expect(diagnosticsCause).toHaveProperty('message', error);
});

it('preserves non-request_expired native wallet error observations on epoch_solve without marking unconfirmed', async () => {
  const error = 'The request failed';
  const failure: ReownNativeFailure = {
    nativeOrigin: 'wallet_error',
    walletResponseCode: 'rpc_server_error',
    requestAge: 'under_30s',
    published: 'confirmed',
    backgrounded: 'no'
  };
  mockGetEpochSdk.mockImplementationOnce(async opts => ({
    reportNativeSendFailure: () => opts?.onNativeSendFailure?.(failure)
  }));
  mockBuildIntent.mockImplementationOnce(async (sdk: { reportNativeSendFailure: () => void }) => {
    sdk.reportNativeSendFailure();
    return { taskTypeString: 'bridge', intentData: {}, error };
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledTimes(1);
  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    error,
    failure: expect.objectContaining({ step: 'epoch_solve', requestClient: 'native_reown' })
  });
  expect(mockUpdatePhase.mock.calls[0]?.[2]?.errorId).toBeUndefined();
  const diagnosticsCause = mockUpdatePhase.mock.calls[0]?.[2]?.failure?.cause;
  expect(readReownNativeFailure(diagnosticsCause)).toEqual(failure);
  expect(diagnosticsCause).toHaveProperty('message', error);
});

it('clears a recovered native failure before a later unmarked solve error and preserves request_expired across non-expiry failures', async () => {
  const error = 'Unrelated error';
  const expired: ReownNativeFailure = {
    nativeOrigin: 'request_expired',
    requestAge: 'over_300s',
    published: 'confirmed',
    backgrounded: 'yes'
  };
  const reverted: ReownNativeFailure = {
    nativeOrigin: 'wallet_error',
    walletResponseCode: 'execution_reverted',
    requestAge: 'under_30s',
    published: 'confirmed',
    backgrounded: 'no'
  };
  mockGetEpochSdk.mockImplementationOnce(async opts => ({
    run: () => {
      opts?.onNativeSendFailure?.(expired);
      opts?.onNativeSendFailure?.(undefined);
    }
  }));
  mockBuildIntent.mockImplementationOnce(async (sdk: { run: () => void }) => {
    sdk.run();
    return { taskTypeString: 'bridge', intentData: {}, error };
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase.mock.calls[0]?.[2]?.errorId).toBeUndefined();
  expect(readReownNativeFailure(mockUpdatePhase.mock.calls[0]?.[2]?.failure?.cause)).toBeUndefined();

  mockUpdatePhase.mockClear();
  mockGetEpochSdk.mockImplementationOnce(async opts => ({
    run: () => {
      opts?.onNativeSendFailure?.(expired);
      opts?.onNativeSendFailure?.(reverted);
    }
  }));
  mockBuildIntent.mockImplementationOnce(async (sdk: { run: () => void }) => {
    sdk.run();
    return { taskTypeString: 'bridge', intentData: {}, error };
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase.mock.calls[0]?.[2]?.errorId).toBe('bridgeWalletReplyUnconfirmed');
  expect(readReownNativeFailure(mockUpdatePhase.mock.calls[0]?.[2]?.failure?.cause)).toEqual(expired);

  mockUpdatePhase.mockClear();
  mockGetEpochSdk.mockImplementationOnce(async opts => ({
    run: () => {
      opts?.onNativeSendFailure?.(expired);
      opts?.onNativeSendFailure?.(null);
    }
  }));
  mockBuildIntent.mockImplementationOnce(async (sdk: { run: () => void }) => {
    sdk.run();
    return { taskTypeString: 'bridge', intentData: {}, error };
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase.mock.calls[0]?.[2]?.errorId).toBe('bridgeWalletReplyUnconfirmed');
  expect(readReownNativeFailure(mockUpdatePhase.mock.calls[0]?.[2]?.failure?.cause)).toEqual(expired);

  mockUpdatePhase.mockClear();
  mockGetEpochSdk.mockImplementationOnce(async opts => ({
    run: () => {
      opts?.onNativeSendFailure?.(reverted);
      opts?.onNativeSendFailure?.(null);
    }
  }));
  mockBuildIntent.mockImplementationOnce(async (sdk: { run: () => void }) => {
    sdk.run();
    return { taskTypeString: 'bridge', intentData: {}, error };
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase.mock.calls[0]?.[2]?.errorId).toBeUndefined();
  expect(readReownNativeFailure(mockUpdatePhase.mock.calls[0]?.[2]?.failure?.cause)).toBeUndefined();
});

it.each([
  ['switched wallet', { address: '0xother', isNative: true }],
  ['disconnected wallet', { address: undefined, isNative: true }]
])('omits requestClient and preserves walletRaised on epoch_solve when beforeSolve sees %s', async (_label, next) => {
  mockConnection.mockResolvedValueOnce({ address: '0xowner', isNative: true }).mockResolvedValueOnce(next);
  mockBuildIntent.mockImplementationOnce(async (_sdk: unknown, _params: unknown, beforeSolve?: () => Promise<void>) => {
    try {
      await beforeSolve?.();
      return SOLVED_INTENT;
    } catch (err) {
      return {
        taskTypeString: 'bridge',
        intentData: {},
        error: err instanceof Error ? err.message : 'Failed'
      };
    }
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledTimes(1);
  const details = mockUpdatePhase.mock.calls[0]?.[2];
  expect(details?.failure?.step).toBe('epoch_solve');
  expect(details?.failure).not.toHaveProperty('requestClient');
  expect(classifyReownAbsenceReason(details?.failure?.cause)).toBe('wallet_raised');
  expect(bridgeReceiveIdentity({ route: 'epoch', ...details?.failure })).toContain('evm error none');
});

it.each([
  ['unmarked_object', 'unmarked_object'],
  ['wallet_raised', 'wallet_raised'],
  ['terms_changed', 'terms_changed'],
  ['invalid_tx_hash', 'invalid_tx_hash'],
  ['non_object_rejection', 'non_object_rejection'],
  ['string_rejection', 'string_rejection']
] as const)('maps intent.errorAbsenceReason %s onto failure.cause on epoch_solve', async (reason, expected) => {
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: true });
  mockBuildIntent.mockResolvedValueOnce({
    taskTypeString: 'bridge',
    intentData: {},
    error: 'Synthetic solve failure',
    errorAbsenceReason: reason
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledTimes(1);
  const details = mockUpdatePhase.mock.calls[0]?.[2];
  expect(details?.failure?.step).toBe('epoch_solve');
  expect(classifyReownAbsenceReason(details?.failure?.cause)).toBe(expected);
  expect(readReownNativeFailure(details?.failure?.cause)).toBeUndefined();
});

it('omits requestClient on epoch_execute when getEpochSdk returns null', async () => {
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: true });
  mockGetEpochSdk.mockResolvedValueOnce(null);
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledTimes(1);
  const details = mockUpdatePhase.mock.calls[0]?.[2];
  expect(details?.failure?.step).toBe('epoch_execute');
  expect(details?.failure?.epochExecutePhase).toBe('sdk_init');
  expect(details?.failure).not.toHaveProperty('requestClient');
});

it('keeps a deposit that a refused allocation left in The Compact on the row, for recovery (#2120)', async () => {
  const refusal = 'Nonce has already been used; request a fresh nonce';
  jest.spyOn(Date, 'now').mockReturnValue(5_000_000);
  mockBuildIntent.mockResolvedValue({
    taskTypeString: 'bridge',
    intentData: { tokenIn: '0x0000000000000000000000000000000000000002' },
    error: refusal,
    strandedDeposit: { lockId: '42', amount: '99', tokenAddress: '0x0000000000000000000000000000000000000002' }
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(useEpochStore.getState()).toMatchObject({ status: 'failed', error: refusal });
  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    error: refusal,
    epochAllocatorUrl: 'https://allocator.document',
    epochLockedDeposit: {
      sponsorAddress: '0xowner',
      chainId: 11155111,
      lockId: '42',
      tokenAddress: '0x0000000000000000000000000000000000000002',
      isNative: false,
      amount: '99',
      taskTypeString: 'bridge',
      intentData: { tokenIn: '0x0000000000000000000000000000000000000002' },
      lockedAt: 5000
    },
    failure: { step: 'epoch_solve', cause: refusal, requestClient: 'native_reown', origin: 'deposit_screen' }
  });
});

it('fails the tracking row at the execute, with what failed it, when the deposit throws before the solve', async () => {
  const cause = new Error('Wallet did not switch');
  mockConnection.mockRejectedValue(cause);
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

  await useEpochStore.getState().executeEVMToMiden('row-1');

  expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
    error: 'Wallet did not switch',
    failure: { step: 'epoch_execute', epochExecutePhase: 'connection', cause, origin: 'deposit_screen' }
  });
});

it('tracks epochExecutePhase and requestClient across non-relay execute failures', async () => {
  // precheck: tracking row sourceAddress does not match reviewed source.
  mockGetRow.mockResolvedValue({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress: '0xother' }
  });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'Bridge operation terms changed',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'precheck',
      cause: expect.any(Error),
      origin: 'deposit_screen'
    }
  });

  // switch_chain: wagmi connection resolved before chain switch threw.
  mockUpdatePhase.mockClear();
  mockGetRow.mockResolvedValue({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress: '0xowner' }
  });
  const switchError = new Error('HTTP request failed.');
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: false, chainId: 5042002 });
  mockSwitchWebWalletChain.mockRejectedValueOnce(switchError);
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'HTTP request failed.',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'switch_chain',
      requestClient: 'wagmi',
      cause: switchError,
      origin: 'deposit_screen'
    }
  });

  // sdk_init: native_reown connection resolved before getEpochSdk threw.
  mockUpdatePhase.mockClear();
  const sdkError = new TypeError('Failed to fetch');
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: true });
  mockGetEpochSdk.mockRejectedValueOnce(sdkError);
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'Failed to fetch',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'sdk_init',
      requestClient: 'native_reown',
      cause: sdkError,
      origin: 'deposit_screen'
    }
  });

  // persist_failure: solve failed and writing the failed phase threw.
  mockUpdatePhase.mockReset();
  const persistFailErr = new Error('db write failed');
  mockUpdatePhase.mockRejectedValueOnce(persistFailErr).mockResolvedValue(undefined);
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: false, chainId: 11155111 });
  mockBuildIntent.mockResolvedValueOnce({ taskTypeString: 'bridge', intentData: {}, error: 'solve refused' });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'db write failed',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'persist_failure',
      requestClient: 'wagmi',
      cause: persistFailErr,
      origin: 'deposit_screen'
    }
  });

  // persist_delivering: solve succeeded and writing delivering threw.
  mockUpdatePhase.mockReset();
  const deliverErr = new Error('deliver write failed');
  mockUpdatePhase.mockRejectedValueOnce(deliverErr).mockResolvedValue(undefined);
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: true });
  mockBuildIntent.mockResolvedValueOnce(SOLVED_INTENT);
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'deliver write failed',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'persist_delivering',
      requestClient: 'native_reown',
      cause: deliverErr,
      origin: 'deposit_screen'
    }
  });

  // register_pending: reading the tracking row after delivering threw.
  mockUpdatePhase.mockReset().mockResolvedValue(undefined);
  const readErr = new Error('tracking read failed');
  mockGetRow
    .mockResolvedValueOnce({
      id: 'row-1',
      type: 'bridged-receive',
      extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress: '0xowner' }
    })
    .mockRejectedValueOnce(readErr);
  mockConnection.mockResolvedValue({ address: '0xowner', isNative: false, chainId: 11155111 });
  mockBuildIntent.mockResolvedValueOnce(SOLVED_INTENT);
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'tracking read failed',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'register_pending',
      requestClient: 'wagmi',
      cause: readErr,
      origin: 'deposit_screen'
    }
  });

  // Unmatched connection omits requestClient so a disconnected or foreign wallet is not mislabeled.
  mockUpdatePhase.mockReset().mockResolvedValue(undefined);
  mockGetRow.mockResolvedValue({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress: '0xowner' }
  });
  mockConnection.mockResolvedValue({ address: '0xother', isNative: false, chainId: 11155111 });
  useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
  await useEpochStore.getState().executeEVMToMiden('row-1');
  expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
    error: 'Bridge operation terms changed',
    failure: {
      step: 'epoch_execute',
      epochExecutePhase: 'connection',
      cause: expect.any(Error),
      origin: 'deposit_screen'
    }
  });
});

describe('a relay source', () => {
  const RELAY = '0x00000000000000000000000000000000000000aa';
  const relayQuote: EVMToMidenQuote = { ...quote, params: { ...quote.params, evmSourceAddress: RELAY } };
  const relayConnection = { address: RELAY, chainId: 11155111, isNative: false, isRelay: true };
  /** The tracking row: it names the reviewed source, as the execute requires. */
  const rowFrom = (sourceAddress: string) => ({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress }
  });

  beforeEach(() => {
    mockConnection.mockReset().mockResolvedValue(relayConnection);
    mockGetRow.mockResolvedValue(rowFrom(RELAY));
  });

  it('reads the reviewed source, switches no wallet chain, and binds the SDK to the relay address', async () => {
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });

    await useEpochStore.getState().executeEVMToMiden('row-1');

    expect(mockConnection).toHaveBeenCalledWith(RELAY, 11155111);
    expect(mockSwitchWebWalletChain).not.toHaveBeenCalled();
    expect(mockGetEpochSdk).toHaveBeenCalledWith(expect.objectContaining({ account: RELAY, chainId: 11155111 }));
    expect(mockRegister).toHaveBeenCalledWith(RELAY, 'nonce-1', expect.anything());
  });

  it('gives the relay fee of each send to the relay SDK in deduct mode, and none without it', async () => {
    const relayFeeFor = jest.fn();
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });
    await useEpochStore.getState().executeEVMToMiden('row-1', { relayFeeFor });
    expect(mockGetEpochSdk).toHaveBeenCalledWith(
      expect.objectContaining({
        account: RELAY,
        relayHooks: expect.objectContaining({ feeFor: relayFeeFor, onJob: expect.any(Function) })
      })
    );

    mockGetEpochSdk.mockClear();
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });
    await useEpochStore.getState().executeEVMToMiden('row-1');
    expect(mockGetEpochSdk).toHaveBeenCalledWith(
      expect.objectContaining({ relayHooks: expect.objectContaining({ onJob: expect.any(Function) }) })
    );
    expect(mockGetEpochSdk.mock.calls[0]?.[0]?.relayHooks?.feeFor).toBeUndefined();
  });

  it('gives no relay hooks to the SDK of an external wallet', async () => {
    mockGetRow.mockResolvedValue(rowFrom('0xowner'));
    mockConnection.mockResolvedValue({ address: '0xowner', isNative: true });
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
    await useEpochStore.getState().executeEVMToMiden('row-1', { relayFeeFor: jest.fn() });
    expect(mockGetEpochSdk).toHaveBeenCalledWith({
      chainId: 11155111,
      allocatorUrl: 'https://allocator.document',
      account: '0xowner',
      onNativeSendFailure: expect.any(Function)
    });
  });

  // The Epoch SDK takes the Compact address of its calls from the allocator's `/health`, and the relay key signs with no
  // prompt. So the store checks the calls of each relay send itself, in every gas mode.
  describe('the calls of a relay send', () => {
    const COMPACT: Address = '0x00000000000000171ede64904551eeDF3C6C9788';
    const TOKEN: Address = '0x0000000000000000000000000000000000000002';
    const OTHER: Address = '0x00000000000000000000000000000000000000bb';
    const approveOf = (token: Address, spender: Address): BatchCall => ({
      to: token,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, 5n] })
    });
    const depositTo = (target: Address, value = 0n): BatchCall => ({ to: target, value, data: '0xdeadbeef' });
    /** The check that the execute gives to the relay provider of the SDK. */
    const checkOf = async (
      opts?: Parameters<ReturnType<typeof useEpochStore.getState>['executeEVMToMiden']>[1],
      relayed: EVMToMidenQuote = relayQuote
    ) => {
      useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayed });
      await useEpochStore.getState().executeEVMToMiden('row-1', opts);
      const check = mockGetEpochSdk.mock.calls[0]?.[0]?.relayHooks?.checkCalls;
      if (check === undefined) throw new Error('the relay hooks have no checkCalls');
      return async (calls: BatchCall[]) => check(calls);
    };

    it.each<[string, { relayFeeFor: jest.Mock } | undefined]>([
      ['sponsor', undefined],
      ['deduct', { relayFeeFor: jest.fn() }]
    ])('accepts the approvals of the known Compact address and the deposit to it, in %s mode', async (_mode, opts) => {
      const check = await checkOf(opts);

      await expect(check([approveOf(TOKEN, COMPACT), depositTo(COMPACT)])).resolves.toBeUndefined();
      // Some tokens need an approval of 0 first, and the native coin goes as the value of the one deposit call.
      await expect(
        check([approveOf(TOKEN, COMPACT), approveOf(TOKEN, COMPACT), depositTo(COMPACT)])
      ).resolves.toBeUndefined();
      await expect(check([depositTo(COMPACT, 7n)])).resolves.toBeUndefined();
    });

    it.each<[string, BatchCall[]]>([
      ['a deposit to another contract', [approveOf(TOKEN, COMPACT), depositTo(OTHER)]],
      ['an approval of another spender', [approveOf(TOKEN, OTHER), depositTo(COMPACT)]],
      ['an approval on another token', [approveOf(OTHER, COMPACT), depositTo(COMPACT)]],
      ['a call to the token that is no approval', [{ to: TOKEN, value: 0n, data: '0xa9059cbb' }, depositTo(COMPACT)]]
    ])('refuses %s, in sponsor mode too', async (_name, calls) => {
      const check = await checkOf();

      await expect(check(calls)).rejects.toBeInstanceOf(RelayRefusedError);
      await expect(check(calls)).rejects.toMatchObject({ reason: 'target-not-allowed' });
    });

    it('refuses every call on a chain with no known Compact address', async () => {
      const chainId = 424242;
      mockConnection.mockResolvedValue({ ...relayConnection, chainId });
      const check = await checkOf(undefined, {
        ...relayQuote,
        params: { ...relayQuote.params, sourceChainId: chainId }
      });

      await expect(check([depositTo(COMPACT)])).rejects.toBeInstanceOf(RelayRefusedError);
    });
  });

  it('reports a refused solve with no wallet request client', async () => {
    mockBuildIntent.mockResolvedValue({ taskTypeString: 'bridge', intentData: {}, error: 'refused' });
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });

    await useEpochStore.getState().executeEVMToMiden('row-1');

    expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', {
      error: 'refused',
      failure: { step: 'epoch_solve', cause: 'refused', origin: 'deposit_screen' }
    });
  });

  it('polls the intent status of the relay address with the relay SDK', async () => {
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });
    await useEpochStore.getState().executeEVMToMiden('row-1');
    mockGetEpochSdk.mockClear();

    await useEpochStore.getState().poll();

    expect(mockGetEpochSdk).toHaveBeenCalledWith(expect.objectContaining({ account: RELAY, chainId: 11155111 }));
  });

  describe('a relay send whose outcome is not known', () => {
    const JOB: RelayJobRef = { chainId: 11155111, id: `0x${'ab'.repeat(32)}`, deadline: 1_900_000_000 };
    const SDK_TEXT = 'An unknown RPC error occurred.\n\nDetails: relay: the outcome of the batch is not known';

    /**
     * A send of this attempt: the relay provider gives the job to the attempt's `onJob` hook before the POST. Nothing
     * when the SDK of this attempt has no hooks (an external wallet).
     */
    async function sendOf(job: RelayJobRef): Promise<void> {
      const calls = mockGetEpochSdk.mock.calls;
      await calls[calls.length - 1]?.[0]?.relayHooks?.onJob?.(job);
    }

    /** The SDK as it is: the submitter reports the open job, and the SDK gives back its own text alone. */
    function sdkLosesTheCause(job: RelayJobRef, address = RELAY, extra: Record<string, unknown> = {}) {
      mockBuildIntent.mockImplementation(async () => {
        await sendOf(job);
        reportOpenRelayJob(address, job);
        return { taskTypeString: 'bridge', intentData: {}, error: SDK_TEXT, ...extra };
      });
    }

    beforeEach(() => {
      useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });
    });

    it('keeps the row open with the job that the relay reported, when the SDK drops the cause', async () => {
      sdkLosesTheCause(JOB);

      await useEpochStore.getState().executeEVMToMiden('row-1');

      // The job before the POST, then again once the outcome is known not to be known; never a failure.
      expect(mockUpdatePhase.mock.calls).toEqual([
        ['row-1', 'submitting', { relayJob: JOB }],
        ['row-1', 'submitting', { relayJob: JOB }]
      ]);
      expect(useEpochStore.getState()).toMatchObject({ status: 'failed', error: SDK_TEXT });
      expect(mockRegister).not.toHaveBeenCalled();
    });

    it('records the job before the send resolves', async () => {
      mockBuildIntent.mockImplementation(async () => {
        const onJob = mockGetEpochSdk.mock.calls[0]?.[0]?.relayHooks?.onJob;
        expect(onJob).toBeDefined();
        await onJob?.(JOB);
        expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'submitting', { relayJob: JOB });
        return { taskTypeString: 'bridge', intentData: {}, error: SDK_TEXT };
      });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockGetEpochSdk).toHaveBeenCalledWith(
        expect.objectContaining({
          relayHooks: expect.objectContaining({ onJob: expect.any(Function) })
        })
      );
      expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'submitting', { relayJob: JOB });
    });

    describe('another send from the same relay address while the attempt runs (a recovery write, another SDK)', () => {
      const OTHER: RelayJobRef = { ...JOB, id: `0x${'cd'.repeat(32)}` };

      it('keeps the row on its own open job, not on the other send job reported after it', async () => {
        mockBuildIntent.mockImplementation(async () => {
          await sendOf(JOB);
          reportOpenRelayJob(RELAY, JOB);
          reportOpenRelayJob(RELAY, OTHER);
          return { taskTypeString: 'bridge', intentData: {}, error: SDK_TEXT };
        });

        await useEpochStore.getState().executeEVMToMiden('row-1');

        expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'submitting', { relayJob: JOB });
        expect(mockUpdatePhase).not.toHaveBeenCalledWith('row-1', 'submitting', { relayJob: OTHER });
      });

      it('fails the row when only the other send left a job open', async () => {
        mockBuildIntent.mockImplementation(async () => {
          await sendOf(JOB);
          reportOpenRelayJob(RELAY, OTHER);
          return { taskTypeString: 'bridge', intentData: {}, error: SDK_TEXT };
        });

        await useEpochStore.getState().executeEVMToMiden('row-1');

        expect(mockUpdatePhase).not.toHaveBeenCalledWith('row-1', 'submitting', { relayJob: OTHER });
        expect(mockUpdatePhase).toHaveBeenLastCalledWith(
          'row-1',
          'failed',
          expect.objectContaining({ error: SDK_TEXT })
        );
      });
    });

    it.each<[string, Error]>([
      ['a still-pending job', new RelayStillPendingError(JOB, `0x${'c1'.repeat(32)}`)],
      ['a job whose outcome is not known', new RelayUnknownOutcomeError(JOB)]
    ])('keeps the row open for %s in the cause chain of a thrown error', async (_name, relayError) => {
      mockBuildIntent.mockImplementation(async () => {
        await sendOf(JOB);
        throw new Error('wrapped', { cause: new Error('rpc', { cause: relayError }) });
      });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase.mock.calls).toEqual([
        ['row-1', 'submitting', { relayJob: JOB }],
        ['row-1', 'submitting', { relayJob: JOB }]
      ]);
    });

    it('takes no job from a thrown error that this attempt did not send', async () => {
      mockBuildIntent.mockRejectedValue(
        new Error('wrapped', { cause: new Error('rpc', { cause: new RelayUnknownOutcomeError(JOB) }) })
      );

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).not.toHaveBeenCalledWith('row-1', 'submitting', expect.anything());
      expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', expect.objectContaining({ error: 'wrapped' }));
    });

    it('keeps the row open with the reported job when the build throws with the text alone', async () => {
      mockBuildIntent.mockImplementation(async () => {
        await sendOf(JOB);
        reportOpenRelayJob(RELAY, JOB);
        throw new Error(SDK_TEXT);
      });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'submitting', { relayJob: JOB });
      expect(mockUpdatePhase).not.toHaveBeenCalledWith('row-1', 'failed', expect.anything());
    });

    it('lets the stranded rule decide when the lock already shows the deposit', async () => {
      sdkLosesTheCause(JOB, RELAY, {
        strandedDeposit: { lockId: '42', amount: '99', tokenAddress: '0x0000000000000000000000000000000000000002' }
      });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      // The job was written before the POST; the stranded rule then fails the row with the lock to recover.
      expect(mockUpdatePhase).toHaveBeenLastCalledWith(
        'row-1',
        'failed',
        expect.objectContaining({
          epochLockedDeposit: expect.objectContaining({ lockId: '42', sponsorAddress: RELAY })
        })
      );
      expect(mockUpdatePhase).toHaveBeenCalledTimes(2);
    });

    it.each<[string, RelayJobRef, string]>([
      ['another chain', { ...JOB, chainId: 84532 }, RELAY],
      ['another address', JOB, '0x00000000000000000000000000000000000000bb']
    ])('still fails the row for an open job of %s', async (_name, job, address) => {
      sdkLosesTheCause(job, address);

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', expect.objectContaining({ error: SDK_TEXT }));
    });

    it('still fails the row on a relay refusal, thrown or as text', async () => {
      const refusal = new RelayApiError('bad_signature', 400, 'no');
      mockBuildIntent.mockImplementation(async () => {
        await sendOf(JOB);
        throw new Error('wrapped', { cause: refusal });
      });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).toHaveBeenLastCalledWith('row-1', 'failed', {
        error: 'wrapped',
        failure: {
          step: 'epoch_execute',
          epochExecutePhase: 'build_intent',
          cause: expect.any(Error),
          origin: 'deposit_screen'
        }
      });
    });

    it('fails the row when an earlier send of the attempt ended and a later one was refused', async () => {
      // The SDK sends `approve` (its job finished) and then the deposit, which the relay refuses: no job is open.
      const DEPOSIT: RelayJobRef = { ...JOB, id: `0x${'ef'.repeat(32)}` };
      mockBuildIntent.mockImplementation(async () => {
        await sendOf(JOB);
        await sendOf(DEPOSIT);
        return { taskTypeString: 'bridge', intentData: {}, error: 'relay: the batch was refused' };
      });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).toHaveBeenLastCalledWith(
        'row-1',
        'failed',
        expect.objectContaining({ error: 'relay: the batch was refused' })
      );
    });

    it('does not carry an open job of an earlier attempt into the next one', async () => {
      sdkLosesTheCause(JOB);
      await useEpochStore.getState().executeEVMToMiden('row-1');
      // A report after the attempt ended reaches no watch.
      reportOpenRelayJob(RELAY, JOB);
      mockUpdatePhase.mockClear();
      mockBuildIntent.mockResolvedValue({ taskTypeString: 'bridge', intentData: {}, error: 'refused' });
      useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote: relayQuote });

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', expect.objectContaining({ error: 'refused' }));
    });

    it('watches nothing for an external wallet', async () => {
      mockConnection.mockResolvedValue({ address: RELAY, isNative: true });
      sdkLosesTheCause(JOB);

      await useEpochStore.getState().executeEVMToMiden('row-1');

      expect(mockUpdatePhase).toHaveBeenCalledWith('row-1', 'failed', expect.objectContaining({ error: SDK_TEXT }));
    });
  });

  it('binds only the reviewed account, with no relay binding, for an external wallet and for a source that is not an address', async () => {
    mockGetRow.mockResolvedValue(rowFrom('0xowner'));
    mockConnection.mockResolvedValue({ address: '0xowner', isNative: true });
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
    await useEpochStore.getState().executeEVMToMiden('row-1');
    expect(mockGetEpochSdk).toHaveBeenCalledWith({
      chainId: 11155111,
      allocatorUrl: 'https://allocator.document',
      account: '0xowner',
      onNativeSendFailure: expect.any(Function)
    });

    mockGetEpochSdk.mockClear();
    mockConnection.mockResolvedValue({ ...relayConnection, address: '0xowner' });
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
    await useEpochStore.getState().executeEVMToMiden('row-1');
    expect(mockGetEpochSdk).toHaveBeenCalledWith({
      chainId: 11155111,
      allocatorUrl: 'https://allocator.document',
      account: '0xowner'
    });
  });
});

describe('the allocator an intent was submitted to', () => {
  const trackingRow = (epochAllocatorUrl?: string) => ({
    id: 'row-1',
    type: 'bridged-receive',
    extraInputs: { provider: 'epoch', phase: 'submitting', sourceAddress: '0xowner', epochAllocatorUrl }
  });

  it('is the one the tracking row saved, for the build and for every later status read', async () => {
    mockGetRow.mockResolvedValue(trackingRow('https://allocator.saved'));
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

    await useEpochStore.getState().executeEVMToMiden('row-1');
    mockDocumentAllocator = 'https://allocator.moved';
    await useEpochStore.getState().poll();

    expect(mockGetEpochSdk).toHaveBeenLastCalledWith(
      expect.objectContaining({ allocatorUrl: 'https://allocator.saved' })
    );
  });

  it('is the document allocator at submission when the row saved none, on every sink', async () => {
    mockGetRow.mockResolvedValue(trackingRow());
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });

    await useEpochStore.getState().executeEVMToMiden('row-1');
    mockDocumentAllocator = 'https://allocator.moved';
    await useEpochStore.getState().poll();

    expect(mockRegister).toHaveBeenCalledWith(
      '0xowner',
      'nonce-1',
      expect.objectContaining({ epochAllocatorUrl: 'https://allocator.document' })
    );
    expect(mockUpdatePhase).toHaveBeenCalledWith(
      'row-1',
      'delivering',
      expect.objectContaining({ epochAllocatorUrl: 'https://allocator.document' })
    );
    expect(mockGetEpochSdk).toHaveBeenLastCalledWith(
      expect.objectContaining({ allocatorUrl: 'https://allocator.document' })
    );
  });

  it('is forgotten on reset', async () => {
    mockGetRow.mockResolvedValue(trackingRow('https://allocator.saved'));
    useEpochStore.setState({ flow: 'evm-to-miden', status: 'quoted', quote });
    await useEpochStore.getState().executeEVMToMiden('row-1');

    useEpochStore.getState().reset();

    expect(useEpochStore.getState().allocatorUrl).toBeNull();
  });
});
