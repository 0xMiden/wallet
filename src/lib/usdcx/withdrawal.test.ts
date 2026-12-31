import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { parseBridgeConfig } from 'lib/remote-config/schema';
import testnetDocument from 'lib/remote-config/testing/testnet.json';

import {
  encodeBurnWithdrawal,
  isUsdcxWithdrawalAvailable,
  isUsdcxWithdrawalNetwork,
  parseUsdcxAmount,
  requireUsdcxFaucetId,
  usdcxBurnAmountIssue,
  usdcxMinimumBurnShortfall,
  validateUsdcxWithdrawal
} from './withdrawal';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => {
    if (configuredSnapshot) return configuredSnapshot;
    const snapshot = jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot();
    const sepoliaRoute = snapshot.config?.supportedEvmChains.sepolia?.bridges.usdcx;
    const base = snapshot.config?.supportedEvmChains['base-sepolia']?.bridges.usdcx;
    if (wrongBaseDomain && base) base.domain = 0;
    if (wrongDomain && sepoliaRoute) sepoliaRoute.domain = 6;
    if (listsMainnet && snapshot.config && sepoliaRoute) {
      snapshot.config.supportedEvmChains.ethereum = {
        chainId: 1,
        bridges: { usdcx: { ...sepoliaRoute, withdrawalEnabled: true } }
      };
    }
    return network === 'testnet' ? snapshot : { ...snapshot, config: null };
  }
}));
let configuredSnapshot: BridgeConfigSnapshot | undefined;
let wrongDomain = false;
let wrongBaseDomain = false;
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

  it.each([
    ['1', 'usdcxBelowMinimumBurn'],
    ['1.500001', 'usdcxBelowMinimumBurn'],
    ['2.42', 'usdcxBelowMinimumBurn'],
    ['2.83', 'usdcxBelowMinimumBurn'],
    ['2.999999', 'usdcxBelowMinimumBurn'],
    ['3', undefined],
    ['3.000000', undefined],
    ['3.000001', undefined],
    ['0', 'usdcxInvalidAmount'],
    ['-1', 'usdcxInvalidAmount'],
    ['3.', 'usdcxInvalidAmount'],
    ['2.9999999', 'usdcxInvalidAmount'],
    ['3e0', 'usdcxInvalidAmount'],
    ['NaN', 'usdcxInvalidAmount']
  ] as const)('checks Sepolia gross input %s in exact base units', (amount, error) => {
    const issue = usdcxBurnAmountIssue(parseUsdcxAmount(amount), 1_000_000n, 11155111);
    expect(issue?.key).toBe(error);
    expect(issue?.values).toEqual(error === 'usdcxBelowMinimumBurn' ? { amount: '3' } : undefined);
  });

  it('uses the higher faucet minimum on Sepolia', () => {
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 11155111, 3_000_000n, 4_000_000n)).toThrow(
      expect.objectContaining({ translationKey: 'usdcxBelowMinimumBurn', values: { amount: '4' } })
    );
    expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 11155111, 4_000_000n, 4_000_000n)).not.toThrow();
  });

  it('rejects a misconfigured Testnet sibling that would encode an Ethereum burn', () => {
    wrongBaseDomain = true;
    try {
      expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 84532, 1_000_000n)).toThrow(
        'usdcxInvalidDestination'
      );
    } finally {
      wrongBaseDomain = false;
    }
  });

  it('rejects a configured Sepolia chain with an inconsistent Circle domain', () => {
    wrongDomain = true;
    try {
      expect(() => validateUsdcxWithdrawal(USDCX_FAUCET_ID_BECH32, 11155111, 3_000_000n)).toThrow(
        'usdcxInvalidDestination'
      );
    } finally {
      wrongDomain = false;
    }
  });

  it.each(['devnet', 'localnet'])(
    'honors an explicitly configured %s Sepolia withdrawal without the Testnet floor',
    source => {
      network = source;
      try {
        const config = parseBridgeConfig({ ...testnetDocument, network: source }, source);
        if (!config) throw new Error('Invalid configured network fixture');
        configuredSnapshot = { network: source, config, status: 'ready', derived: null, lastFetch: null };
        const chainId = config.supportedEvmChains.sepolia!.chainId;
        const faucet = requireUsdcxFaucetId();
        expect(isUsdcxWithdrawalAvailable(faucet, chainId)).toBe(true);
        expect(() => validateUsdcxWithdrawal(faucet, chainId, 2_000_000n)).not.toThrow();
      } finally {
        configuredSnapshot = undefined;
        network = 'testnet';
      }
    }
  );

  it('offers withdrawals only on a configured network, whatever the token', () => {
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
