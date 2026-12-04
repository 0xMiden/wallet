import type { WalletAccount } from 'lib/shared/types';
import { WalletType } from 'screens/onboarding/types';

import { isQualifiedFalconGuardian, quoteGuardianSignatureSwitch } from './signature-switch';

const ACCOUNT_ID = `0x${'01'.repeat(15)}`;
const ENDPOINT = 'https://guardian.example/Qualified';
const DISTINCT_PATH = 'https://guardian.example/qualified';
const ACK = `0x${'ab'.repeat(32)}`;
const OTHER_ACK = `0x${'ba'.repeat(32)}`;
const CHAIN_STATE = `0x${'13'.repeat(32)}`;
const HOT = `0x${'23'.repeat(32)}`;
const COLD = `0x${'32'.repeat(32)}`;
const EXTRA = `0x${'54'.repeat(32)}`;
const HOT_PUBLIC_KEY = '02' + '37'.repeat(32);
const COLD_PUBLIC_KEY = '03' + '37'.repeat(32);
const FEE_ASSET = 'native-faucet';

const ACCOUNT: WalletAccount = {
  publicKey: ACCOUNT_ID,
  name: 'Wallet',
  isPublic: false,
  type: WalletType.Guardian,
  hdIndex: 0,
  authScheme: 'ecdsa',
  guardianEndpoint: ENDPOINT,
  hotPublicKey: HOT_PUBLIC_KEY,
  coldPublicKey: COLD_PUBLIC_KEY
};

const mockGetGuardians = jest.fn();
const mockGetPubkey = jest.fn();
const mockGetAccount = jest.fn();
const mockFindOwnSigner = jest.fn();
const mockReadChainCommitment = jest.fn();
const mockInspector = jest.fn();
const mockGetFee = jest.fn();
let mockNetwork = 'testnet';
let mockFeeBalance = 300_000n;

jest.mock('@openzeppelin/guardian-client', () => ({
  GuardianHttpClient: class {
    constructor(private endpoint: string) {}
    async getPubkey(scheme: string) {
      return mockGetPubkey(this.endpoint, scheme);
    }
  }
}));
jest.mock('@openzeppelin/miden-multisig-client', () => ({
  AccountInspector: { fromAccount: (...args: unknown[]) => mockInspector(...args) }
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => mockNetwork }));
jest.mock('lib/miden-chain/guardian-registry', () => ({
  getNetworkGuardians: (network: string) => mockGetGuardians(network)
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  getVerificationBaseFee: () => mockGetFee(),
  getNativeAssetId: async () => FEE_ASSET,
  getNativeAssetMetadata: async () => ({ symbol: 'MIDEN', decimals: 6 })
}));
jest.mock('./account', () => ({
  assertGuardianKeyCommitment: (commitment: string) => commitment,
  findOwnSignerCommitment: (_account: unknown, publicKey: string) => mockFindOwnSigner(publicKey)
}));
jest.mock('./direct-switch', () => ({
  readChainAccountCommitment: (...args: unknown[]) => mockReadChainCommitment(...args)
}));
jest.mock('./discover', () => ({ withTimeout: <T>(work: Promise<T>) => work }));
jest.mock('./native-http');
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { getAccount: (...args: unknown[]) => mockGetAccount(...args) }
}));
jest.mock('../sdk/helpers', () => ({
  sameWalletAccountId: (id: string, other: string) => id === other,
  getBech32AddressFromAccountId: (id: string) => id
}));
jest.mock('../sdk/miden-client', () => ({
  withWasmClientLock: async <T>(work: (hold: object) => Promise<T>) => work({}),
  assertWasmHoldCurrent: jest.fn()
}));

function policy(signers: Array<{ commitment: string; scheme: 'ecdsa' | 'falcon' }>) {
  return {
    threshold: 1,
    numSigners: signers.length,
    signerCommitments: signers.map(signer => signer.commitment),
    signers,
    guardianCommitment: ACK,
    guardianScheme: 'ecdsa'
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  mockNetwork = 'testnet';
  mockFeeBalance = 300_000n;
  mockGetGuardians.mockImplementation(network =>
    network === 'testnet' ? [{ endpoint: ENDPOINT, falconWalletKeyAckCommitment: ACK }] : []
  );
  mockGetPubkey.mockResolvedValue({ commitment: ACK });
  mockGetAccount.mockResolvedValue({
    to_commitment: () => ({ toHex: () => CHAIN_STATE, free: jest.fn() }),
    vault: () => ({ fungibleAssets: () => [{ faucetId: () => FEE_ASSET, amount: () => mockFeeBalance }] })
  });
  mockFindOwnSigner.mockImplementation(async key =>
    key === HOT_PUBLIC_KEY ? HOT : key === COLD_PUBLIC_KEY ? COLD : undefined
  );
  mockInspector.mockReturnValue(
    policy([
      { commitment: HOT, scheme: 'ecdsa' },
      { commitment: COLD, scheme: 'ecdsa' }
    ])
  );
  mockReadChainCommitment.mockResolvedValue(CHAIN_STATE);
  mockGetFee.mockResolvedValue(10_000);
});

it('binds the Falcon quote to the account, canonical state, native fee and advertised ECDSA ACK', async () => {
  const { status, terms } = await quoteGuardianSignatureSwitch(ACCOUNT);
  expect(mockGetAccount).toHaveBeenCalledWith(ACCOUNT_ID);
  expect(mockReadChainCommitment).toHaveBeenCalledWith(ACCOUNT_ID, 8_000);
  expect(mockGetPubkey).toHaveBeenCalledWith(ENDPOINT, 'ecdsa');
  expect(terms).toEqual({
    guardianEndpoint: ENDPOINT,
    guardianCommitment: ACK,
    initialCommitment: CHAIN_STATE,
    oldSignerCommitments: [HOT, COLD],
    targetScheme: 'falcon',
    maxFee: '300000'
  });
  expect(status).toMatchObject({
    scheme: 'ecdsa',
    pending: false,
    eligibility: { canSwitch: true },
    feeMaximum: '0.3 MIDEN'
  });
  expect(JSON.parse(status.reviewToken!)).toEqual(['testnet', ACCOUNT_ID, FEE_ASSET, terms]);

  mockFeeBalance -= 1n;
  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).resolves.toMatchObject({
    status: { eligibility: { canSwitch: false, reason: 'insufficient-fee' } }
  });
});

it('quotes a return to ECDSA on the same verified account and binds that target to the review', async () => {
  mockInspector.mockReturnValue(
    policy([
      { commitment: HOT, scheme: 'falcon' },
      { commitment: COLD, scheme: 'falcon' }
    ])
  );
  const { status, terms } = await quoteGuardianSignatureSwitch({ ...ACCOUNT, authScheme: 'falcon' });

  expect(status).toMatchObject({ scheme: 'falcon', eligibility: { canSwitch: true }, feeMaximum: '0.3 MIDEN' });
  expect(terms).toMatchObject({
    targetScheme: 'ecdsa',
    guardianEndpoint: ENDPOINT,
    guardianCommitment: ACK,
    initialCommitment: CHAIN_STATE,
    oldSignerCommitments: [HOT, COLD],
    maxFee: '300000'
  });
  expect(mockGetPubkey).toHaveBeenCalledWith(ENDPOINT, 'ecdsa');
  expect(JSON.parse(status.reviewToken!)).toEqual(['testnet', ACCOUNT_ID, FEE_ASSET, terms]);
});

it('keeps the confirmed Falcon status when its reverse quote cannot reach the Guardian', async () => {
  mockInspector.mockReturnValue(
    policy([
      { commitment: HOT, scheme: 'falcon' },
      { commitment: COLD, scheme: 'falcon' }
    ])
  );
  mockGetPubkey.mockRejectedValueOnce(new Error('Guardian offline'));

  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).resolves.toEqual({
    status: { scheme: 'falcon', pending: false, eligibility: { canSwitch: false }, quoteFailed: true }
  });

  const { status, terms } = await quoteGuardianSignatureSwitch(ACCOUNT);
  expect(mockGetPubkey).toHaveBeenCalledTimes(2);
  expect(status.eligibility.canSwitch).toBe(true);
  expect(status).not.toHaveProperty('quoteFailed');
  expect(terms?.targetScheme).toBe('ecdsa');
});

it('rejects an ECDSA live quote that fails', async () => {
  mockGetPubkey.mockRejectedValue(new Error('Guardian offline'));

  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).rejects.toThrow('Guardian offline');
});

it('matches the capability by network, endpoint and commitment and checks the live ECDSA ACK', async () => {
  expect(isQualifiedFalconGuardian(`${ENDPOINT}/`, ACK.toUpperCase().replace('0X', '0x'))).toBe(true);
  expect(isQualifiedFalconGuardian(DISTINCT_PATH, ACK)).toBe(false);
  expect(isQualifiedFalconGuardian(ENDPOINT, OTHER_ACK)).toBe(false);
  mockNetwork = 'mainnet';
  expect(isQualifiedFalconGuardian(ENDPOINT, ACK)).toBe(false);
  mockNetwork = 'testnet';

  await expect(quoteGuardianSignatureSwitch({ ...ACCOUNT, guardianEndpoint: DISTINCT_PATH })).resolves.toMatchObject({
    status: { eligibility: { canSwitch: false, reason: 'guardian-unqualified' } }
  });
  expect(mockGetPubkey).not.toHaveBeenCalled();
  mockGetPubkey.mockResolvedValue({ commitment: OTHER_ACK });
  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).resolves.toMatchObject({
    status: { eligibility: { canSwitch: false, reason: 'guardian-unqualified' } }
  });
});

it('refuses a stale account snapshot and a device key missing from the account before asking the operator', async () => {
  mockReadChainCommitment.mockResolvedValueOnce(OTHER_ACK);
  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).resolves.toMatchObject({
    status: { scheme: null, eligibility: { canSwitch: false, reason: 'account-not-ready' } }
  });
  await expect(quoteGuardianSignatureSwitch({ ...ACCOUNT, hotPublicKey: 'other-device-key' })).resolves.toMatchObject({
    status: { scheme: null, eligibility: { canSwitch: false, reason: 'account-not-ready' } }
  });
  expect(mockGetPubkey).not.toHaveBeenCalled();
  expect(mockGetFee).not.toHaveBeenCalled();
});

it('refuses mixed Wallet schemes and an extra everyday signer and reports a fully Falcon account', async () => {
  mockInspector.mockReturnValueOnce(
    policy([
      { commitment: HOT, scheme: 'ecdsa' },
      { commitment: COLD, scheme: 'falcon' }
    ])
  );
  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).resolves.toMatchObject({
    status: { scheme: null, eligibility: { canSwitch: false, reason: 'account-not-ready' } }
  });
  mockInspector.mockReturnValueOnce(
    policy([
      { commitment: HOT, scheme: 'ecdsa' },
      { commitment: COLD, scheme: 'ecdsa' },
      { commitment: EXTRA, scheme: 'ecdsa' }
    ])
  );
  await expect(quoteGuardianSignatureSwitch(ACCOUNT)).resolves.toMatchObject({
    status: { scheme: 'ecdsa', eligibility: { canSwitch: false, reason: 'multiple-devices' } }
  });
  mockInspector.mockReturnValueOnce(
    policy([
      { commitment: HOT, scheme: 'falcon' },
      { commitment: COLD, scheme: 'falcon' }
    ])
  );
  await expect(
    quoteGuardianSignatureSwitch({ ...ACCOUNT, hdIndex: -1, coldPublicKey: undefined })
  ).resolves.toMatchObject({
    status: { scheme: 'falcon', eligibility: { canSwitch: false, reason: 'unsupported-account' } }
  });
  expect(mockGetPubkey).not.toHaveBeenCalled();
});
