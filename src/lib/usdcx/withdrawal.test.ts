import {
  encodeBurnWithdrawal,
  isUsdcxWithdrawalAvailable,
  isUsdcxWithdrawalNetwork,
  usdcxMinimumBurnShortfall,
  validateUsdcxWithdrawal
} from './withdrawal';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => {
    const snapshot = jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot();
    const sepoliaRoute = snapshot.config?.supportedEvmChains.sepolia?.bridges.usdcx;
    if (listsMainnet && snapshot.config && sepoliaRoute) {
      snapshot.config.supportedEvmChains.ethereum = {
        chainId: 1,
        bridges: { usdcx: { ...sepoliaRoute, withdrawalEnabled: true } }
      };
    }
    return network === 'testnet' ? snapshot : { ...snapshot, config: null };
  }
}));
let listsMainnet = false;

const USDCX_FAUCET_ID_BECH32 = 'mtst1native';
jest.mock('lib/miden-chain/native-asset', () => ({ getNativeAssetIdSync: () => 'mtst1native' }));

jest.mock('lib/miden/sdk/helpers', () => ({ sameWalletAccountId: (a: string, b: string) => a === b }));
let network = 'testnet';
jest.mock('lib/miden-chain/effective-endpoints', () => ({ getEffectiveNetworkName: () => network }));

describe('USDCx withdrawal encoding', () => {
  // The miden-usdcx 0.17 layout: word 0 is [domain, 0, 0, 0]; words 1 and 2 are the recipient.
  it('encodes Arc domain 26 in a zero-padded word, then the bytes32 recipient as unsigned little-endian limbs', () => {
    expect(encodeBurnWithdrawal('0x112233445566778899aabbccddeeff0011223344', 26)).toEqual([
      26n,
      0n,
      0n,
      0n,
      0n,
      0n,
      0n,
      0x44332211n,
      0x88776655n,
      0xccbbaa99n,
      0x00ffeeddn,
      0x44332211n
    ]);
  });

  it('does not sign-extend high recipient limbs or the domain', () => {
    expect(encodeBurnWithdrawal(`0x${'ff'.repeat(20)}`, 0xffffffff)).toEqual([
      0xffffffffn,
      0n,
      0n,
      0n,
      0n,
      0n,
      0n,
      0xffffffffn,
      0xffffffffn,
      0xffffffffn,
      0xffffffffn,
      0xffffffffn
    ]);
  });

  it.each([-1, 0x100000000, 1.5, NaN])('rejects invalid domain %s', domain => {
    expect(() => encodeBurnWithdrawal(`0x${'11'.repeat(20)}`, domain)).toThrow('usdcxInvalidDestination');
  });

  it.each(['0x1234', 'mtst1recipient', `0x${'11'.repeat(32)}`, `0x${'zz'.repeat(20)}`])(
    'rejects recipient %s',
    address => {
      expect(() => encodeBurnWithdrawal(address, 0)).toThrow('usdcxInvalidDestination');
    }
  );

  it('requires the configured faucet, testnet, positive amount, and a testnet destination chain id', () => {
    // Arc and the L2 destinations accept the wallet minimum.
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 1_000_000n)).not.toThrow();
    // Sepolia, Base Sepolia and Arbitrum Sepolia are direct-payout destinations of the burn.
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 11155111, 5_000_000n)).not.toThrow();
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 84532, 1_000_000n)).not.toThrow();
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 421614, 1_000_000n)).not.toThrow();
    expect(() => validateUsdcxWithdrawal('another-faucet', 5042002, 1n)).toThrow('usdcxUnsupportedFaucet');
    // Mainnet destinations are configured but not offered while withdrawals are testnet-only.
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 1, 1n)).toThrow('usdcxInvalidDestination');
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 0, 1n)).toThrow('usdcxInvalidDestination');
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 0n)).toThrow('usdcxInvalidAmount');
    network = 'devnet';
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 1n)).toThrow('usdcxUnsupportedFaucet');
    network = 'testnet';
  });

  it('refuses a burn below the minimum, naming it, and takes a larger faucet minimum', () => {
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 999_999n)).toThrow(
      expect.objectContaining({ translationKey: 'usdcxBelowMinimumBurn', values: { amount: '1' } })
    );
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 6_000_000n, 7_500_000n)).toThrow(
      expect.objectContaining({ translationKey: 'usdcxBelowMinimumBurn', values: { amount: '7.5' } })
    );
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 7_500_000n, 7_500_000n)).not.toThrow();
  });

  it('requires 3 USDCx gross on Testnet to Ethereum Sepolia and honors a higher faucet minimum', () => {
    const validate = (amount: bigint, minimum = 1_000_000n) =>
      validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 11155111, amount, minimum);
    expect(() => validate(2_999_999n)).toThrow(
      expect.objectContaining({ translationKey: 'usdcxBelowMinimumBurn', values: { amount: '3' } })
    );
    expect(() => validate(3_000_000n)).not.toThrow();
    expect(() => validate(3_000_000n, 4_000_000n)).toThrow(expect.objectContaining({ values: { amount: '4' } }));
  });

  it('keeps the mandatory burn floor in the helper when an explicit minimum is lower', () => {
    expect(usdcxMinimumBurnShortfall(1_000_000n, 1n)).toBeUndefined();
    expect(usdcxMinimumBurnShortfall(999_999n, 1n)).toEqual({ amount: '1' });
  });

  it('keeps the mandatory burn floor in the validator when an explicit minimum is lower', () => {
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 1_000_000n, 1n)).not.toThrow();
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 5042002, 999_999n, 1n)).toThrow(
      expect.objectContaining({ translationKey: 'usdcxBelowMinimumBurn', values: { amount: '1' } })
    );
  });

  it('keeps the existing minimum on other Miden networks', () => {
    network = 'mainnet';
    try {
      expect(usdcxMinimumBurnShortfall(1_500_001n, 1_000_000n, 11155111)).toBeUndefined();
    } finally {
      network = 'testnet';
    }
  });

  it('offers withdrawals on testnet only, whatever the token', () => {
    expect(isUsdcxWithdrawalNetwork()).toBe(true);
    network = 'devnet';
    expect(isUsdcxWithdrawalNetwork()).toBe(false);
    network = 'testnet';
  });

  it('refuses a document-listed mainnet destination on the testnet network', () => {
    listsMainnet = true;
    try {
      expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 1, 2_000_000n)).toThrow('usdcxInvalidDestination');
    } finally {
      listsMainnet = false;
    }
  });
});

it('does not offer Circle on Polygon when another chain supports it', () => {
  expect(isUsdcxWithdrawalAvailable(USDCX_FAUCET_ID_BECH32)).toBe(true);
  expect(isUsdcxWithdrawalAvailable(USDCX_FAUCET_ID_BECH32, 5042002)).toBe(true);
  expect(isUsdcxWithdrawalAvailable(USDCX_FAUCET_ID_BECH32, 137)).toBe(false);
});
