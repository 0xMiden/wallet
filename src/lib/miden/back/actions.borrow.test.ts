/**
 * @jest-environment node
 */
import type { BorrowChainContext } from 'lib/miden/borrow-key/context';
import type { BorrowEpochClaim, RelaySignRequest, RelaySignResult } from 'lib/shared/types';

import * as Actions from './actions';
import { PublicError } from './public-error';

const ACCOUNT = '0x0123456789abcdef0123456789abcd';
const ADDRESS = '0x1111111111111111111111111111111111111111';
const REQUEST: RelaySignRequest = { op: 'authorization', chainId: 8453, nonce: 0 };
const CLAIM: BorrowEpochClaim = { nonce: '1', expires: '2', minTokenOut: '3' };
const RESULT: RelaySignResult = { op: 'batch', digest: `0x${'11'.repeat(32)}`, signature: '0x22' };
const CONTEXT: BorrowChainContext = {
  chain: {
    key: 'base',
    chainId: 8453,
    executor: '0x2222222222222222222222222222222222222222',
    calibur: {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
      runtimeHash: `0x${'ab'.repeat(32)}`,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    },
    maxFeeMicroUsd: 50_000
  },
  markets: [],
  circle: null,
  epoch: null
};

const mockOrder: string[] = [];
const mockReadContext = jest.fn<Promise<BorrowChainContext>, [number, unknown]>();
jest.mock('lib/miden/borrow-key/context', () => ({
  readBorrowChainContext: (chainId: number, request: unknown) => {
    mockOrder.push('context');
    return mockReadContext(chainId, request);
  }
}));
jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: jest.fn(async () => {
    mockOrder.push('config');
  }),
  getBridgeConfigSnapshot: () => ({ status: 'ready' }),
  ensurePerpsBackendEligibility: jest.fn(async () => ({ allowed: true }))
}));

jest.mock('lib/miden/sdk/miden-client', () => ({
  getMidenClient: jest.fn(),
  resetMidenClient: jest.fn(async () => {}),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  withWasmClientLock: jest.fn(async (fn: () => Promise<unknown>) => fn()),
  assertWasmHoldCurrent: jest.fn()
}));
jest.mock('lib/miden/sdk/helpers', () => ({ sameWalletAccountId: jest.fn(() => false) }));
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(async () => {})
}));
jest.mock('lib/usdcx/deposit-target', () => ({ usdcxRemoteRecipientFor: jest.fn() }));
jest.mock('lib/backup/refresh', () => ({
  deleteBackupProfile: jest.fn(),
  onBackupLock: jest.fn(),
  runBackupRefresh: jest.fn()
}));
jest.mock('lib/biometric', () => ({ discardRevealApproval: jest.fn(async () => {}) }));
jest.mock('lib/miden/back/recovery-authorization', () => ({ clearRecoveryAuthorizations: jest.fn() }));
jest.mock('lib/miden/back/guardian-recovery', () => ({
  maybeStartGuardianRecovery: jest.fn(),
  releaseGuardianRecoveriesOnLock: jest.fn()
}));

const mockVault = {
  fetchAccounts: jest.fn(async () => []),
  getBorrowLoanAddress: jest.fn(async (_account: string, _index: number) => ADDRESS),
  signBorrowLoan: jest.fn(async (..._args: unknown[]) => RESULT)
};
jest.mock('lib/miden/back/store', () => ({
  toFront: jest.fn(),
  inited: jest.fn(),
  locked: jest.fn(),
  unlocked: jest.fn(),
  settingsUpdated: jest.fn(),
  seedPhraseStatusUpdated: jest.fn(),
  accountsUpdated: jest.fn(),
  currentAccountUpdated: jest.fn(),
  store: { getState: () => ({ vault: mockVault, accounts: [] }) },
  withInited: async <T>(fn: () => Promise<T> | T) => fn(),
  withUnlocked: async <T>(fn: (s: { vault: typeof mockVault }) => Promise<T> | T) => fn({ vault: mockVault })
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockOrder.length = 0;
  mockReadContext.mockResolvedValue(CONTEXT);
});

it('reads the loan address from the vault', async () => {
  await expect(Actions.getBorrowLoanAddress(ACCOUNT, 4)).resolves.toBe(ADDRESS);
  expect(mockVault.getBorrowLoanAddress).toHaveBeenCalledWith(ACCOUNT, 4);
});

it('loads the config, builds the context itself, and gives the vault the claim', async () => {
  await expect(Actions.signBorrowLoan(ACCOUNT, 4, REQUEST, CLAIM)).resolves.toBe(RESULT);
  expect(mockOrder).toEqual(['config', 'context']);
  expect(mockReadContext).toHaveBeenCalledWith(8453, REQUEST);
  expect(mockVault.signBorrowLoan).toHaveBeenCalledWith(ACCOUNT, 4, CONTEXT, REQUEST, CLAIM);
});

it('does not reach the vault for a request with no chain or a chain that the relay does not serve', async () => {
  const noChain: RelaySignRequest = { ...REQUEST, chainId: Number.NaN };
  await expect(Actions.signBorrowLoan(ACCOUNT, 4, noChain)).rejects.toBeInstanceOf(PublicError);
  mockReadContext.mockRejectedValueOnce(new PublicError('The relay does not serve this chain'));
  await expect(Actions.signBorrowLoan(ACCOUNT, 4, REQUEST)).rejects.toThrow('The relay does not serve this chain');
  expect(mockVault.signBorrowLoan).not.toHaveBeenCalled();
});
