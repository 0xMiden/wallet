import { getNativeAssetId, getVerificationBaseFee } from 'lib/miden-chain/native-asset';

import { readClaimFeeContext } from './claim-fee';
import { readVaultHoldings } from './vault-read';

jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetId: jest.fn(),
  getVerificationBaseFee: jest.fn()
}));
jest.mock('./vault-read', () => ({
  readVaultHoldings: jest.fn()
}));

const mockNative = jest.mocked(getNativeAssetId);
const mockFee = jest.mocked(getVerificationBaseFee);
const mockReadVault = jest.mocked(readVaultHoldings);

beforeEach(() => {
  jest.clearAllMocks();
});

it('reports fee_config_unknown when fee-config lookup throws without reading the vault', async () => {
  mockNative.mockRejectedValueOnce(new Error('discovery offline'));
  expect(await readClaimFeeContext('acct')).toEqual({
    vaultFeeAsset: null,
    nativeAssetId: null,
    verificationBaseFee: null,
    balanceUnknownReason: 'fee_config_unknown'
  });
  expect(mockReadVault).not.toHaveBeenCalled();

  mockNative.mockResolvedValueOnce('mtst1native');
  mockFee.mockRejectedValueOnce(new Error('fee lookup offline'));
  expect(await readClaimFeeContext('acct')).toEqual({
    vaultFeeAsset: null,
    nativeAssetId: 'mtst1native',
    verificationBaseFee: null,
    balanceUnknownReason: 'fee_config_unknown'
  });
  expect(mockReadVault).not.toHaveBeenCalled();
});

it('preserves unavailable reasons reported by readVaultHoldings', async () => {
  mockNative.mockResolvedValueOnce('mtst1native');
  mockFee.mockResolvedValueOnce(100);
  mockReadVault.mockImplementationOnce(async (_accountId, _label, onUnavailable) => {
    onUnavailable?.('lock_busy');
    return null;
  });
  expect(await readClaimFeeContext('acct')).toEqual({
    vaultFeeAsset: null,
    nativeAssetId: 'mtst1native',
    verificationBaseFee: 100,
    balanceUnknownReason: 'lock_busy'
  });
});
