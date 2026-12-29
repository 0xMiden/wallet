import { parseUnits, type Hash } from 'viem';

import { reviewedCircleTransfer } from 'lib/bridge/testing/operation-fixtures';
import { BridgedReceiveTransaction } from 'lib/miden/db/types';
import { getUsdcxExecutorSource } from 'lib/usdcx/constant';
import { EvmTransactionRevertedError } from 'lib/walletconnect/receipt';

import { recoverOwnedCctpSourceProof } from './cctp-status';

const HASH: Hash = `0x${'ab'.repeat(32)}`;
const TRANSMITTER = '0x2222222222222222222222222222222222222222' as const;
const mockFindAdmitted = jest.fn();
const mockReadOutcome = jest.fn();
const mockUpdatePhase = jest.fn();

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => jest.requireActual('lib/bridge/testing/fixtures').referenceSnapshot('testnet')
}));
jest.mock('lib/bridge/operation', () => ({
  ...jest.requireActual('lib/bridge/operation'),
  findAdmittedBridgeOperation: (...args: unknown[]) => mockFindAdmitted(...args)
}));
jest.mock('lib/walletconnect/receipt', () => ({
  ...jest.requireActual('lib/walletconnect/receipt'),
  readEvmReceiptOutcome: (...args: unknown[]) => mockReadOutcome(...args)
}));
jest.mock('lib/miden/transaction/complete', () => ({
  updateBridgedReceivePhase: (...args: unknown[]) => mockUpdatePhase(...args)
}));

describe('recoverOwnedCctpSourceProof', () => {
  beforeEach(() => jest.clearAllMocks());

  it('marks reconciler origin when the source receipt reverted', async () => {
    const review = reviewedCircleTransfer();
    const source = getUsdcxExecutorSource(11155111);
    const row = new BridgedReceiveTransaction(
      review.accounts.midenAccount,
      parseUnits(review.amount, 6),
      review.route.destination.kind === 'miden' ? review.route.destination.faucetId : '',
      'usdcx',
      review.accounts.evmAddress,
      review.amount,
      'USDC'
    );
    row.extraInputs = {
      ...row.extraInputs,
      provider: 'usdcx',
      phase: 'submitting',
      sourceChainId: source.chain.id,
      usdcxSource: source,
      evmTxHash: HASH,
      cctp: { sourceDomain: source.domain, messageTransmitter: TRANSMITTER },
      bridgeOperation: {
        version: 1,
        owner: 'wallet',
        operationId: 'cctp-op-1',
        revision: 'rev-1',
        review,
        walletScope: { network: 'testnet', rpcUrl: 'https://rpc.example' },
        sourceAttempt: { phase: 'known', hash: HASH }
      }
    };
    mockFindAdmitted.mockResolvedValue(row);
    mockReadOutcome.mockResolvedValue('reverted');

    await recoverOwnedCctpSourceProof(row, source);

    expect(mockUpdatePhase).toHaveBeenCalledWith(
      row.id,
      'failed',
      {
        error: expect.any(String),
        failure: {
          step: 'reconciler_receipt',
          cause: expect.any(EvmTransactionRevertedError),
          origin: 'reconciler'
        }
      },
      undefined,
      { canUpdate: expect.any(Function) }
    );
  });
});
