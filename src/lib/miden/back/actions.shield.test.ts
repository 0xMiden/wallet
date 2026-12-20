/**
 * @jest-environment node
 */
import type { Address, Hex } from 'viem';

import type { RelayChainConfig } from 'lib/remote-config/schema';
import type { RelaySignRequest, RelaySignResult, ShieldSignedMessageResult } from 'lib/shared/types';

import * as Actions from './actions';

const TEST_ACC_PUB = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
const TEST_ORIGIN = 'https://app.uniswap.org';
const TEST_BURNER: Address = '0x1111111111111111111111111111111111111111';
const TEST_EXECUTOR: Address = '0x2222222222222222222222222222222222222222';
const TEST_CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';

const mockRelayChain: RelayChainConfig = {
  key: 'base',
  chainId: 8453,
  executor: TEST_EXECUTOR,
  calibur: {
    address: TEST_CALIBUR,
    runtimeHash: `0x${'ab'.repeat(32)}` as Hex,
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFeeMicroUsd: 50_000
};

jest.mock('lib/miden/sdk/miden-client', () => ({
  getMidenClient: jest.fn(),
  resetMidenClient: jest.fn(async () => {}),
  installRealmKeystore: jest.fn(),
  uninstallRealmKeystore: jest.fn(),
  withWasmClientLock: jest.fn(async (fn: () => Promise<unknown>) => fn()),
  assertWasmHoldCurrent: jest.fn()
}));

jest.mock('lib/miden/sdk/helpers', () => ({
  sameWalletAccountId: jest.fn(() => false)
}));

jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn(async () => {})
}));

jest.mock('lib/usdcx/deposit-target', () => ({
  usdcxRemoteRecipientFor: jest.fn()
}));

jest.mock('lib/backup/refresh', () => ({
  deleteBackupProfile: jest.fn(),
  onBackupLock: jest.fn(),
  runBackupRefresh: jest.fn()
}));

jest.mock('lib/biometric', () => ({
  discardRevealApproval: jest.fn(async () => {})
}));

jest.mock('lib/miden/back/recovery-authorization', () => ({
  clearRecoveryAuthorizations: jest.fn()
}));

jest.mock('lib/miden/back/guardian-recovery', () => ({
  maybeStartGuardianRecovery: jest.fn(),
  releaseGuardianRecoveriesOnLock: jest.fn()
}));

const mockVault = {
  signShieldEvmOp: jest.fn<
    Promise<RelaySignResult>,
    [
      string,
      string,
      RelayChainConfig,
      RelaySignRequest,
      { expectedEpoch?: number; expectedAddress?: Address } | undefined
    ]
  >(),
  signShieldPersonalMessage: jest.fn<
    Promise<ShieldSignedMessageResult>,
    [string, string, string, { expectedEpoch?: number; expectedAddress?: Address } | undefined]
  >(),
  signShieldTypedData: jest.fn<
    Promise<ShieldSignedMessageResult>,
    [string, string, number, unknown, { expectedEpoch?: number; expectedAddress?: Address } | undefined]
  >()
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
  store: {
    getState: () => ({ vault: mockVault })
  },
  withInited: async <T>(fn: () => Promise<T> | T) => fn(),
  withUnlocked: async <T>(fn: (s: { vault: typeof mockVault }) => Promise<T> | T) => fn({ vault: mockVault })
}));

jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: jest.fn(async () => ({ status: 'ready' })),
  getBridgeConfigSnapshot: () => ({ status: 'ready' }),
  ensurePerpsBackendEligibility: jest.fn(async () => ({ allowed: true }))
}));

const mockIsBurnerShieldEnabled = jest.fn(() => true);
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  getRelayChain: jest.fn((chainId: number) => (chainId === 8453 ? mockRelayChain : null)),
  isBurnerShieldEnabled: () => mockIsBurnerShieldEnabled()
}));

describe('Shield actions expected burner guards', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsBurnerShieldEnabled.mockReturnValue(true);
  });

  it('forwards expectedEpoch and expectedAddress in shieldSignEvmOp', async () => {
    const req: RelaySignRequest = {
      op: 'authorization',
      chainId: 8453,
      nonce: 0
    };
    const expectedResult: RelaySignResult = {
      op: 'authorization',
      authorization: { chainId: 8453, address: TEST_CALIBUR, nonce: 0, r: '0x1', s: '0x2', yParity: 0 }
    };
    mockVault.signShieldEvmOp.mockResolvedValueOnce(expectedResult);

    const expected = { expectedEpoch: 2, expectedAddress: TEST_BURNER };
    const result = await Actions.shieldSignEvmOp(TEST_ACC_PUB, TEST_ORIGIN, 8453, req, expected);

    expect(result).toEqual(expectedResult);
    expect(mockVault.signShieldEvmOp).toHaveBeenCalledWith(TEST_ACC_PUB, TEST_ORIGIN, mockRelayChain, req, expected);
  });

  it('forwards expectedEpoch and expectedAddress in shieldSignPersonalMessage and shieldSignTypedData', async () => {
    const signed: ShieldSignedMessageResult = {
      address: TEST_BURNER,
      signature: `0x${'aa'.repeat(65)}`,
      erc1271Signature: `0x${'bb'.repeat(65)}`
    };
    mockVault.signShieldPersonalMessage.mockResolvedValueOnce(signed);
    mockVault.signShieldTypedData.mockResolvedValueOnce(signed);

    const expected = { expectedEpoch: 4, expectedAddress: TEST_BURNER };
    await expect(
      Actions.shieldSignPersonalMessage(TEST_ACC_PUB, TEST_ORIGIN, '0x48656c6c6f', expected)
    ).resolves.toEqual(signed);
    expect(mockVault.signShieldPersonalMessage).toHaveBeenCalledWith(
      TEST_ACC_PUB,
      TEST_ORIGIN,
      '0x48656c6c6f',
      expected
    );

    const typedData = {
      domain: { name: 'App', chainId: 8453 },
      types: { EIP712Domain: [], Msg: [{ name: 'v', type: 'string' }] },
      primaryType: 'Msg',
      message: { v: 'ok' }
    };
    await expect(Actions.shieldSignTypedData(TEST_ACC_PUB, TEST_ORIGIN, 8453, typedData, expected)).resolves.toEqual(
      signed
    );
    expect(mockVault.signShieldTypedData).toHaveBeenCalledWith(TEST_ACC_PUB, TEST_ORIGIN, 8453, typedData, expected);
  });

  it('fails closed on every shield* action when features.burnerShield is disabled', async () => {
    mockIsBurnerShieldEnabled.mockReturnValue(false);
    const req: RelaySignRequest = { op: 'authorization', chainId: 8453, nonce: 0 };

    expect(() => Actions.shieldGetOrCreateBurner(TEST_ACC_PUB, TEST_ORIGIN, 8453)).toThrow('Burner Shield is disabled');
    expect(() => Actions.shieldRotateBurner(TEST_ACC_PUB, TEST_ORIGIN, 8453)).toThrow('Burner Shield is disabled');
    expect(() => Actions.shieldRetireBurner(TEST_ACC_PUB, TEST_ORIGIN)).toThrow('Burner Shield is disabled');
    expect(() => Actions.shieldListBurners(TEST_ACC_PUB)).toThrow('Burner Shield is disabled');
    expect(() => Actions.shieldUpdateBurner(TEST_ACC_PUB, TEST_ORIGIN, { dirtyApprovals: true })).toThrow(
      'Burner Shield is disabled'
    );
    expect(() => Actions.shieldPreviewAddresses(TEST_ACC_PUB, 0, 1, 1)).toThrow('Burner Shield is disabled');
    await expect(Actions.shieldSignEvmOp(TEST_ACC_PUB, TEST_ORIGIN, 8453, req)).rejects.toThrow(
      'Burner Shield is disabled'
    );
    await expect(Actions.shieldSignSlotEvmOp(TEST_ACC_PUB, 0, 0, 8453, req)).rejects.toThrow(
      'Burner Shield is disabled'
    );
    expect(() => Actions.shieldSignPersonalMessage(TEST_ACC_PUB, TEST_ORIGIN, '0x48656c6c6f')).toThrow(
      'Burner Shield is disabled'
    );
    expect(() => Actions.shieldSignTypedData(TEST_ACC_PUB, TEST_ORIGIN, 8453, {})).toThrow('Burner Shield is disabled');
    expect(() => Actions.shieldGetTransitRingStatus(TEST_ACC_PUB)).toThrow('Burner Shield is disabled');
    expect(() => Actions.shieldEnsureTransitRing(TEST_ACC_PUB)).toThrow('Burner Shield is disabled');

    expect(mockVault.signShieldEvmOp).not.toHaveBeenCalled();
    expect(mockVault.signShieldPersonalMessage).not.toHaveBeenCalled();
    expect(mockVault.signShieldTypedData).not.toHaveBeenCalled();
  });
});
