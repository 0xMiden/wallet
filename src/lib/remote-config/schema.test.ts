import { keccak256, toBytes } from 'viem';

import { TESTNET_MIDEN_NAME_DEPLOYMENT } from 'lib/miden/name/test-support/deployment';

import {
  DEFAULT_RELAY_MAX_FEE,
  EARN_VAULT_PROTOCOLS,
  MAX_HARD_UPDATE_BREAKPOINTS,
  parseBridgeConfig,
  SUPPORTED_EVM_CHAIN_IDS
} from './schema';
import testnet from './testing/testnet.json';

describe('EARN_VAULT_PROTOCOLS', () => {
  it('names the protocol strings a vault can list', () => {
    expect(EARN_VAULT_PROTOCOLS).toEqual(['1delta', 'dummy-lending']);
  });

  it('keeps the hash the testnet deposits use for the dummy lender', () => {
    expect(keccak256(toBytes('dummy-lending'))).toBe(
      '0x7a2ccf6fa10307c054284131a341a8d8cbd10ec7d3cc469fbf369c40fd86d0f9'
    );
  });
});

type ConfigValue = Parameters<typeof parseBridgeConfig>[0];
/** The testnet document's one Earn vault, as written: the dummy lender's market of Sepolia USDC. */
const DUMMY_VAULT = {
  id: 'dummy-lending-sepolia-usdc',
  marketUid: 'DUMMY_LENDING:11155111:0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
  name: 'Dummy Lending USDC',
  protocol: 'dummy-lending'
};
const doc = (overrides: Record<string, ConfigValue> = {}) => ({
  network: 'testnet',
  version: 1,
  'bridge-providers': {
    epoch: {
      allocatorUrl: 'https://testnet-dev.epochprotocol.xyz',
      positionsUrl: 'https://positions-testnet-dev.epochprotocol.xyz',
      outputs: { 'usdc-testnet-output': { faucetId: '0x537c15a622074e91188aa894456c52' } }
    },
    agglayer: { indexerUrl: 'https://miden-testnet-bridge.dev.eu-north-3.gateway.fm/api' },
    usdcx: {}
  },
  supportedEvmChains: {
    sepolia: {
      chainId: 11155111,
      bridges: {
        epoch: {
          depositEnabled: true,
          withdrawalEnabled: true,
          tokens: {
            USDC: { contractAddress: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69', outputs: ['usdc-testnet-output'] }
          }
        },
        agglayer: {
          depositEnabled: true,
          withdrawalEnabled: true,
          contractAddress: '0x1348947e282138d8f377b467f7d9c2eb0f335d1f',
          midenBridgeId: '0x3b66e20b5088f25133b69216484652'
        }
      }
    }
  },
  features: { earn: true },
  earn: { vaults: [DUMMY_VAULT] },
  mainnetCountdown: { enabled: true, launchAt: '2026-10-26T00:00:00Z' },
  ...overrides
});

describe('Miden Name deployment', () => {
  it('reads an enabled Mainnet deployment and a disabled Testnet deployment', () => {
    const mainnet = {
      ...TESTNET_MIDEN_NAME_DEPLOYMENT,
      registryAccountIdHex: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      paymentFaucetIdHex: '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      registryCreationBlock: 1
    };
    const testnet = { ...TESTNET_MIDEN_NAME_DEPLOYMENT, enabled: false };
    const parsedMainnet = parseBridgeConfig(
      { network: 'mainnet', version: 1, midenName: mainnet },
      'mainnet'
    )?.midenName;
    expect(parsedMainnet).toEqual({
      enabled: true,
      registryAccountIdHex: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      paymentFaucetIdHex: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      registryCreationBlock: 1
    });
    expect(parsedMainnet).not.toEqual(TESTNET_MIDEN_NAME_DEPLOYMENT);
    expect(parseBridgeConfig(doc({ midenName: testnet }), 'testnet')?.midenName).toEqual(testnet);
    expect(parseBridgeConfig(doc(), 'testnet')?.midenName).toBeUndefined();
  });

  it.each([
    { enabled: 'true' },
    { registryAccountIdHex: 'invalid' },
    { paymentFaucetIdHex: null },
    { registryCreationBlock: -1 },
    { registryCreationBlock: 0x1_0000_0000 }
  ])('rejects an invalid deployment field (%p)', badField => {
    expect(
      parseBridgeConfig(doc({ midenName: { ...TESTNET_MIDEN_NAME_DEPLOYMENT, ...badField } }), 'testnet')
    ).toBeNull();
  });
});

type Section = 'evm' | 'agglayer' | 'epoch' | 'features' | 'mainnetCountdown';
const withSection = (name: Section, fields: Record<string, ConfigValue>) => {
  const base = doc();
  const providers = base['bridge-providers'];
  const chain = base.supportedEvmChains.sepolia;
  switch (name) {
    case 'evm':
      return { ...base, supportedEvmChains: { sepolia: { ...chain, ...fields } } };
    case 'features': {
      const route = { ...chain.bridges.agglayer };
      if ('bridgeIn' in fields)
        return {
          ...base,
          supportedEvmChains: {
            sepolia: {
              ...chain,
              bridges: { ...chain.bridges, agglayer: { ...route, depositEnabled: fields.bridgeIn } }
            }
          }
        };
      if ('bridgeOut' in fields)
        return {
          ...base,
          supportedEvmChains: {
            sepolia: {
              ...chain,
              bridges: { ...chain.bridges, agglayer: { ...route, withdrawalEnabled: fields.bridgeOut } }
            }
          }
        };
      return { ...base, features: { ...base.features, ...fields } };
    }
    case 'mainnetCountdown':
      return { ...base, mainnetCountdown: { ...base.mainnetCountdown, ...fields } };
    case 'epoch': {
      const token = chain.bridges.epoch.tokens.USDC;
      const faucetId = fields.midenUsdcFaucet ?? providers.epoch.outputs['usdc-testnet-output'].faucetId;
      return {
        ...base,
        'bridge-providers': {
          ...providers,
          epoch: { ...providers.epoch, ...fields, outputs: { 'usdc-testnet-output': { faucetId } } }
        },
        supportedEvmChains: {
          sepolia: {
            ...chain,
            bridges: {
              ...chain.bridges,
              epoch: {
                ...chain.bridges.epoch,
                tokens: { USDC: { ...token, contractAddress: fields.evmUsdc ?? token.contractAddress } }
              }
            }
          }
        }
      };
    }
    case 'agglayer':
      return {
        ...base,
        'bridge-providers': { ...providers, agglayer: { ...providers.agglayer, ...fields } },
        supportedEvmChains: {
          sepolia: {
            ...chain,
            bridges: {
              ...chain.bridges,
              agglayer: {
                ...chain.bridges.agglayer,
                ...fields,
                contractAddress: 'l1Bridge' in fields ? fields.l1Bridge : chain.bridges.agglayer.contractAddress,
                midenBridgeId: fields.midenBridge ?? chain.bridges.agglayer.midenBridgeId
              }
            }
          }
        }
      };
  }
};

const ALL_OFF = { earn: false, nearIntents: false };

it('parses the testnet document and normalizes addresses', () => {
  const parsed = parseBridgeConfig(doc(), 'testnet');
  expect(parsed).not.toBeNull();
  expect(parsed?.network).toBe('testnet');
  expect(parsed?.version).toBe(1);
  expect(parsed?.['bridge-providers']).toEqual(doc()['bridge-providers']);
  expect(parsed?.supportedEvmChains.sepolia?.bridges.agglayer).toEqual(
    doc().supportedEvmChains.sepolia.bridges.agglayer
  );
  expect(parsed?.supportedEvmChains.sepolia?.bridges.epoch?.tokens.USDC).toEqual({
    contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69',
    outputs: ['usdc-testnet-output']
  });
  expect(parsed?.features).toEqual({ earn: true, nearIntents: false });
  expect(parsed?.mainnetCountdown).toEqual({ enabled: true, launchAt: Date.UTC(2026, 9, 26) });
  expect(parsed?.swap).toEqual({});
});

describe('features.arcadeGcPurchase and arcade.sale', () => {
  const seller = '0xA6BE5C4D8FDC03415BDE66453D5F91';

  it('is left out when absent, and the sale exists exactly when the switch is on', () => {
    const parsed = parseBridgeConfig(doc(), 'testnet');
    expect(parsed?.features.arcadeGcPurchase).toBeUndefined();
    expect(parsed?.arcade).toBeUndefined();
    const on = parseBridgeConfig(
      doc({ features: { earn: true, arcadeGcPurchase: true }, arcade: { sale: { seller } } }),
      'testnet'
    );
    expect(on?.features.arcadeGcPurchase).toBe(true);
    expect(on?.arcade).toEqual({ sale: { seller: seller.toLowerCase() } });
    expect(
      parseBridgeConfig(doc({ features: { earn: true, arcadeGcPurchase: false } }), 'testnet')?.features
        .arcadeGcPurchase
    ).toBe(false);
  });

  it.each([
    ['the switch on without a sale', { features: { earn: true, arcadeGcPurchase: true } }],
    ['a sale while the switch is off', { features: { earn: true }, arcade: { sale: { seller } } }],
    ['a sale with no seller', { features: { earn: true, arcadeGcPurchase: true }, arcade: { sale: {} } }],
    [
      'a bech32 seller',
      {
        features: { earn: true, arcadeGcPurchase: true },
        arcade: { sale: { seller: 'mm1azntuhzd3lwqxs2mmeny202ljy3fxnpm' } }
      }
    ],
    ['a nonboolean switch', { features: { earn: true, arcadeGcPurchase: 'true' } }]
  ])('rejects %s', (_name, overrides) => {
    expect(parseBridgeConfig(doc(overrides), 'testnet')).toBeNull();
  });
});

describe('features.encryptedBackup and backup.baseUrl', () => {
  const baseUrl = 'https://wallet-api.example.workers.dev';
  const on = (backup: ConfigValue) => doc({ features: { earn: true, encryptedBackup: true }, backup });

  it('is left out when absent, so the backup is off, and has no section', () => {
    const parsed = parseBridgeConfig(doc(), 'testnet');
    expect(parsed?.features.encryptedBackup).toBeUndefined();
    expect(parsed?.backup).toBeUndefined();
  });

  it('reads the section while the switch is on', () => {
    const parsed = parseBridgeConfig(on({ baseUrl }), 'testnet');
    expect(parsed?.features.encryptedBackup).toBe(true);
    expect(parsed?.backup).toEqual({ baseUrl });
    expect(parseBridgeConfig(on({ baseUrl: `${baseUrl}/v1` }), 'testnet')?.backup).toEqual({
      baseUrl: `${baseUrl}/v1`
    });
  });

  it('lower-cases the host and drops a default port, as the config repo validator does', () => {
    expect(
      parseBridgeConfig(on({ baseUrl: 'https://Wallet-API.Example.workers.dev:443/v1' }), 'testnet')?.backup
    ).toEqual({ baseUrl: `${baseUrl}/v1` });
  });

  it('keeps an explicit off without a section', () => {
    const parsed = parseBridgeConfig(doc({ features: { earn: true, encryptedBackup: false } }), 'testnet');
    expect(parsed?.features.encryptedBackup).toBe(false);
    expect(parsed?.backup).toBeUndefined();
  });

  it.each([
    ['the switch on without a section', { features: { earn: true, encryptedBackup: true } }],
    ['a section while the switch is off', { features: { earn: true, encryptedBackup: false }, backup: { baseUrl } }],
    ['a section while the switch is absent', { backup: { baseUrl } }],
    ['a section with no base URL', { features: { earn: true, encryptedBackup: true }, backup: {} }],
    ['a nonboolean switch', { features: { earn: true, encryptedBackup: 'true' }, backup: { baseUrl } }],
    ['a section that is not an object', { features: { earn: true, encryptedBackup: true }, backup: baseUrl }]
  ])('rejects %s', (_name, overrides) => {
    expect(parseBridgeConfig(doc(overrides), 'testnet')).toBeNull();
  });

  it.each([
    ['an http URL', 'http://wallet-api.example.workers.dev'],
    ['a loopback http URL', 'http://127.0.0.1:8787'],
    ['a trailing slash', `${baseUrl}/`],
    ['a path with a trailing slash', `${baseUrl}/backup/`],
    ['a query', `${baseUrl}?network=testnet`],
    ['an empty query', `${baseUrl}?`],
    ['a fragment', `${baseUrl}#backup`],
    ['credentials', 'https://user:secret@wallet-api.example.workers.dev'],
    ['a relative URL', '/v1'],
    ['another scheme', 'wss://wallet-api.example.workers.dev'],
    ['a number', 8787]
  ])('rejects a base URL with %s', (_name, value) => {
    expect(parseBridgeConfig(on({ baseUrl: value }), 'testnet')).toBeNull();
    // The E2E local http allowance of the other URLs does not reach this one.
    expect(parseBridgeConfig(on({ baseUrl: value }), 'testnet', { allowLocalHttp: true })).toBeNull();
  });
});

describe('features.relayDeposit and the relay section', () => {
  const baseUrl = 'https://relay.example.org';
  const NATIVE = '0x0000000000000000000000000000000000000000';
  const USDC = '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69';
  const CALIBUR = {
    address: '0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00',
    runtimeHash: `0x${'AB'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  };
  const relay = (fields: Record<string, ConfigValue> = {}) => ({
    baseUrl,
    executor: '0x1111111111111111111111111111111111111111',
    calibur: CALIBUR,
    maxFee: { l1: '0.75', l2: '0.02' },
    ...fields
  });
  const calibur = (fields: Record<string, ConfigValue>) => relay({ calibur: { ...CALIBUR, ...fields } });
  const on = (section: ConfigValue, overrides: Record<string, ConfigValue> = {}) =>
    doc({ features: { earn: true, relayDeposit: true }, relay: section, ...overrides });

  it('is off with no section when the switch is absent or false', () => {
    const parsed = parseBridgeConfig(doc(), 'testnet');
    expect(parsed?.features.relayDeposit).toBeUndefined();
    expect(parsed?.relay).toBeUndefined();
    const off = parseBridgeConfig(doc({ features: { earn: true, relayDeposit: false } }), 'testnet');
    expect(off?.features.relayDeposit).toBe(false);
    expect(off?.relay).toBeUndefined();
  });

  it('reads the section while the switch is on, with addresses and the hash in lowercase', () => {
    const parsed = parseBridgeConfig(on(relay()), 'testnet');
    expect(parsed?.features.relayDeposit).toBe(true);
    expect(parsed?.relay).toEqual({
      baseUrl,
      executor: '0x1111111111111111111111111111111111111111',
      calibur: {
        address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
        runtimeHash: `0x${'ab'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1.0.0'
      },
      maxFee: { l1: 750_000, l2: 20_000 }
    });
  });

  it('uses the default fee limits (0.50 USD on L1, 0.05 USD on L2) for each limit that the section does not give', () => {
    const maxFeeOf = (maxFee: ConfigValue) => parseBridgeConfig(on(relay({ maxFee })), 'testnet')?.relay?.maxFee;
    expect(DEFAULT_RELAY_MAX_FEE).toEqual({ l1: 500_000, l2: 50_000 });
    expect(maxFeeOf(undefined)).toEqual(DEFAULT_RELAY_MAX_FEE);
    expect(maxFeeOf({})).toEqual(DEFAULT_RELAY_MAX_FEE);
    expect(maxFeeOf({ l1: '1' })).toEqual({ l1: 1_000_000, l2: 50_000 });
    expect(maxFeeOf({ l2: '0.1' })).toEqual({ l1: 500_000, l2: 100_000 });
    // The token addresses of the older document shape are unknown keys.
    expect(maxFeeOf({ [NATIVE]: '1000000000000000', [USDC]: '2500000' })).toEqual(DEFAULT_RELAY_MAX_FEE);
  });

  it.each<[string, number]>([
    ['0.000001', 1],
    ['0.05', 50_000],
    ['0.50', 500_000],
    ['12', 12_000_000],
    ['999999.999999', 999_999_999_999]
  ])('reads the fee limit %s USD as %s micro-dollars', (usd, micro) => {
    expect(parseBridgeConfig(on(relay({ maxFee: { l1: usd, l2: usd } })), 'testnet')?.relay?.maxFee).toEqual({
      l1: micro,
      l2: micro
    });
  });

  it('accepts a base path and unknown keys', () => {
    const parsed = parseBridgeConfig(on(relay({ baseUrl: `${baseUrl}/v1`, extra: 1 })), 'testnet');
    expect(parsed?.relay?.baseUrl).toBe(`${baseUrl}/v1`);
    expect(parsed?.relay).not.toHaveProperty('extra');
  });

  it('ignores the per-chain list of the older document shape', () => {
    const chains = { sepolia: { executor: '0x2222222222222222222222222222222222222222', maxFee: {} } };
    const parsed = parseBridgeConfig(on(relay({ chains })), 'testnet');
    expect(parsed?.relay).not.toHaveProperty('chains');
    expect(parsed?.relay?.executor).toBe('0x1111111111111111111111111111111111111111');
    // A per-chain list without the values at the top level does not give them.
    expect(parseBridgeConfig(on({ baseUrl, chains: { sepolia: relay() } }), 'testnet')).toBeNull();
  });

  it('reads an optional fee recipient in lowercase, and leaves it out when the section has none', () => {
    const recipient = '0xFeFeFeFeFeFeFeFeFeFeFeFeFeFeFeFeFeFeFeFe';
    const parsed = parseBridgeConfig(on(relay({ feeRecipient: recipient })), 'testnet');
    expect(parsed?.relay?.feeRecipient).toBe(recipient.toLowerCase());
    const without = parseBridgeConfig(on(relay()), 'testnet');
    expect(without?.relay).not.toHaveProperty('feeRecipient');
  });

  it.each([
    ['the switch on without a section', { features: { earn: true, relayDeposit: true } }],
    ['a section while the switch is off', { features: { earn: true, relayDeposit: false }, relay: relay() }],
    ['a section while the switch is absent', { relay: relay() }],
    ['a nonboolean switch', { features: { earn: true, relayDeposit: 'true' }, relay: relay() }]
  ])('rejects %s', (_name, overrides) => {
    expect(parseBridgeConfig(doc(overrides), 'testnet')).toBeNull();
  });

  it.each<[string, ConfigValue]>([
    ['a section that is not an object', baseUrl],
    ['a section list', [relay()]],
    ['no base URL', relay({ baseUrl: undefined })],
    ['an http base URL', relay({ baseUrl: 'http://relay.example.org' })],
    ['a base URL with a trailing slash', relay({ baseUrl: `${baseUrl}/` })],
    ['a base URL with a query', relay({ baseUrl: `${baseUrl}?a=1` })],
    ['no executor', relay({ executor: undefined })],
    ['a short executor', relay({ executor: '0x1234' })],
    ['a zero executor', relay({ executor: NATIVE })],
    ['no Calibur section', relay({ calibur: undefined })],
    ['a Calibur section that is not an object', relay({ calibur: 'Calibur' })],
    ['a zero Calibur address', calibur({ address: NATIVE })],
    ['a Calibur address that is not hex', calibur({ address: `0x${'g'.repeat(40)}` })],
    ['a short runtime hash', calibur({ runtimeHash: `0x${'ab'.repeat(31)}` })],
    ['a runtime hash without 0x', calibur({ runtimeHash: 'ab'.repeat(32) })],
    ['an empty domain name', calibur({ domainName: '' })],
    ['a domain name over 32 characters', calibur({ domainName: 'x'.repeat(33) })],
    ['a domain name with a control character', calibur({ domainName: 'Cal\nibur' })],
    ['an empty domain version', calibur({ domainVersion: '' })],
    ['a domain version over 16 characters', calibur({ domainVersion: '1'.repeat(17) })],
    ['a null fee map', relay({ maxFee: null })],
    ['a fee list', relay({ maxFee: [] })],
    ['a zero fee limit', relay({ maxFee: { l1: '0' } })],
    ['a zero fee limit with a fraction', relay({ maxFee: { l2: '0.000000' } })],
    ['a fee limit with a leading zero', relay({ maxFee: { l1: '00.5' } })],
    ['a negative fee limit', relay({ maxFee: { l2: '-0.05' } })],
    ['a fee limit with more than 6 fraction digits', relay({ maxFee: { l2: '0.0500001' } })],
    ['a fee limit with no digit after the point', relay({ maxFee: { l1: '1.' } })],
    ['a fee limit with no digit before the point', relay({ maxFee: { l2: '.05' } })],
    ['a fee limit in exponent form', relay({ maxFee: { l2: '5e-2' } })],
    ['a fee limit of 1,000,000 USD', relay({ maxFee: { l1: '1000000' } })],
    ['a fee limit as a number', relay({ maxFee: { l2: 0.05 } })],
    ['a null fee limit', relay({ maxFee: { l1: null } })],
    ['a zero fee recipient', relay({ feeRecipient: NATIVE })],
    ['a fee recipient that is not an address', relay({ feeRecipient: '0x1234' })],
    ['a null fee recipient', relay({ feeRecipient: null })]
  ])('rejects a section with %s', (_name, section) => {
    expect(parseBridgeConfig(on(section), 'testnet')).toBeNull();
  });
});

describe('the deposit section', () => {
  const withDeposit = (deposit: ConfigValue) => doc({ deposit });

  it('is left out when absent', () => {
    const parsed = parseBridgeConfig(doc(), 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('deposit');
  });

  it.each([
    [{ defaultMode: 'connect-wallet', userSelectable: false }],
    [{ defaultMode: 'deposit-address', userSelectable: true }],
    [{ defaultMode: 'deposit-address', userSelectable: false }]
  ])('reads %j', deposit => {
    expect(parseBridgeConfig(withDeposit(deposit), 'testnet')?.deposit).toEqual(deposit);
  });

  it('ignores unknown keys', () => {
    const parsed = parseBridgeConfig(
      withDeposit({ defaultMode: 'connect-wallet', userSelectable: true, extra: 1 }),
      'testnet'
    );
    expect(parsed?.deposit).toEqual({ defaultMode: 'connect-wallet', userSelectable: true });
  });

  it.each([
    ['a null section', null],
    ['a section that is not an object', 'deposit-address'],
    ['a section list', [{ defaultMode: 'connect-wallet', userSelectable: false }]],
    ['an empty section', {}],
    ['no default mode', { userSelectable: true }],
    ['no userSelectable', { defaultMode: 'connect-wallet' }],
    ['an unknown default mode', { defaultMode: 'walletconnect', userSelectable: true }],
    ['a default mode in another case', { defaultMode: 'Deposit-Address', userSelectable: true }],
    ['a null default mode', { defaultMode: null, userSelectable: true }],
    ['a string userSelectable', { defaultMode: 'connect-wallet', userSelectable: 'true' }],
    ['a number userSelectable', { defaultMode: 'connect-wallet', userSelectable: 1 }],
    ['a null userSelectable', { defaultMode: 'connect-wallet', userSelectable: null }]
  ])('rejects %s', (_name, deposit) => {
    expect(parseBridgeConfig(withDeposit(deposit), 'testnet')).toBeNull();
  });
});

describe('features.nearIntents', () => {
  it('defaults to false when absent and accepts an explicit true', () => {
    expect(parseBridgeConfig(doc(), 'testnet')?.features.nearIntents).toBe(false);
    expect(
      parseBridgeConfig(doc({ features: { earn: true, nearIntents: true } }), 'testnet')?.features.nearIntents
    ).toBe(true);
  });

  it.each([null, 0, 1, 'true', {}])('rejects a nonboolean nearIntents switch: %j', nearIntents => {
    expect(parseBridgeConfig(doc({ features: { earn: true, nearIntents } }), 'testnet')).toBeNull();
  });
});

describe('swap section', () => {
  it('reads a missing section, or a section that names no solver, as no solver', () => {
    expect(parseBridgeConfig(doc({}), 'testnet')?.swap).toStrictEqual({});
    expect(parseBridgeConfig(doc({ swap: {} }), 'testnet')?.swap).toStrictEqual({});
  });

  it('reads the solver as a base URL, normalized like every other URL field', () => {
    const swap = { etaUrl: 'https://Quotes.Example:443/dex/' };
    expect(parseBridgeConfig(doc({ swap }), 'testnet')?.swap).toStrictEqual({ etaUrl: 'https://quotes.example/dex' });
    expect(parseBridgeConfig(doc({ swap: { etaUrl: 'http://quotes.example' } }), 'testnet')).toBeNull();
    expect(parseBridgeConfig(doc({ swap: { etaUrl: 'https://quotes.example/?x=1' } }), 'testnet')).toBeNull();
    expect(parseBridgeConfig(doc({ swap: { etaUrl: 42 } }), 'testnet')).toBeNull();
  });

  // The registry is the solver's /v2/pairs now: a list an older document still carries is not read, whatever it holds.
  it('ignores a token list the document still carries', () => {
    const swap = { etaUrl: 'https://quotes.example', tokens: [{ symbol: 'iEth', faucetId: 'not-an-id' }] };
    expect(parseBridgeConfig(doc({ swap }), 'testnet')?.swap).toStrictEqual({ etaUrl: 'https://quotes.example' });
  });

  // NEAR Intents is the top-level `nearIntents` section now: a `swap.oneClick` an older document carries is not read.
  it('ignores a swap.oneClick section, valid or not, on every network', () => {
    const assets = {
      usdcx: { assetId: 'miden:usdc', faucetId: '0x537c15a622074e91188aa894456c52', decimals: 6 }
    };
    const chains = {
      eth: {
        name: 'Ethereum',
        addressKind: 'evm',
        tokens: { ETH: { assetId: 'nep141:eth.omft.near', decimals: 18, miden: ['usdcx'] } }
      }
    };
    const retired = { serviceUrl: 'https://retired.example', midenAssets: assets, chains };
    const swap = { etaUrl: 'https://quotes.example', oneClick: retired };
    const parsed = parseBridgeConfig(
      { ...doc({ swap, nearIntents: { ...retired, serviceUrl: 'https://one-click.example' } }), network: 'mainnet' },
      'mainnet'
    );
    expect(parsed?.nearIntents?.serviceUrl).toBe('https://one-click.example');
    expect(parsed?.swap).toStrictEqual({ etaUrl: 'https://quotes.example' });

    // This section is invalid. Parsing it would reject the document.
    const invalidSwap = {
      etaUrl: 'https://quotes.example',
      oneClick: { serviceUrl: 'http://bad', midenAssets: 'none' }
    };
    expect(parseBridgeConfig({ ...doc({ swap: invalidSwap }), network: 'mainnet' }, 'mainnet')?.swap).toStrictEqual({
      etaUrl: 'https://quotes.example'
    });
    expect(parseBridgeConfig(doc({ swap: invalidSwap }), 'testnet')?.swap).toStrictEqual({
      etaUrl: 'https://quotes.example'
    });
  });
});

describe('nearIntents section', () => {
  const USDCX = 'nep141:miden-0xe69e6ca6e39df1b10c1e5399399feb.omft.near';
  const ETH_USDC = 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near';
  type Section = Record<string, ConfigValue>;
  const FAUCET_1 = `0x${'1'.repeat(30)}`;
  const FAUCET_2 = `0x${'2'.repeat(30)}`;
  const ETH_CHAIN = {
    name: 'Ethereum',
    addressKind: 'evm',
    tokens: {
      USDC: {
        assetId: ETH_USDC,
        decimals: 6,
        contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
        miden: ['usdcx']
      },
      ETH: { assetId: 'nep141:eth.omft.near', decimals: 18, miden: ['eth'] }
    }
  };
  const SOL_CHAIN = {
    name: 'Solana',
    addressKind: 'solana',
    tokens: { SOL: { assetId: 'nep141:sol.omft.near', decimals: 9, miden: ['usdcx', 'eth'] } }
  };
  const section = (overrides: Section = {}): Section => ({
    serviceUrl: 'https://intents.example/',
    midenAssets: {
      usdcx: { assetId: USDCX, faucetId: '0xE69E6CA6E39DF1B10C1E5399399FEB', decimals: 6 },
      eth: { assetId: 'nep141:miden-eth.omft.near', faucetId: '0x123456789012345678901234567890', decimals: 8 }
    },
    chains: {
      eth: ETH_CHAIN,
      sol: SOL_CHAIN,
      btc: {
        name: 'Bitcoin',
        addressKind: 'bitcoin',
        tokens: { BTC: { assetId: 'nep141:btc.omft.near', decimals: 8, miden: ['usdcx'] } }
      },
      near: {
        name: 'NEAR',
        addressKind: 'near',
        tokens: { wNEAR: { assetId: 'nep141:wrap.near', decimals: 24, miden: ['usdcx'] } }
      }
    },
    ...overrides
  });
  const parse = (nearIntents: ConfigValue) =>
    parseBridgeConfig({ ...doc({ nearIntents }), network: 'mainnet' }, 'mainnet');
  const usdcToken = (overrides: Section = {}): Section => ({
    assetId: ETH_USDC,
    decimals: 6,
    miden: ['usdcx'],
    ...overrides
  });
  const withEthTokens = (tokens: Section) =>
    section({ chains: { eth: { name: 'Ethereum', addressKind: 'evm', tokens } } });
  const withEthToken = (token: Section) => withEthTokens({ USDC: token });
  // `count` Miden assets m0, m1, and so on, each with its own asset id and faucet.
  const manyMidenAssets = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `m${index}`,
        { assetId: `miden-${index}`, faucetId: `0x${index.toString(16).padStart(30, '0')}`, decimals: 6 }
      ])
    );
  const manyTokens = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`T${index}`, usdcToken({ assetId: `t-${index}`, miden: ['m0'] })])
    );

  it('parses the keyed maps into lists in document order, with the key as id or symbol', () => {
    expect(parse(section())?.nearIntents).toStrictEqual({
      serviceUrl: 'https://intents.example',
      midenAssets: [
        { id: 'usdcx', assetId: USDCX, faucetId: '0xe69e6ca6e39df1b10c1e5399399feb', decimals: 6 },
        { id: 'eth', assetId: 'nep141:miden-eth.omft.near', faucetId: '0x123456789012345678901234567890', decimals: 8 }
      ],
      chains: [
        {
          id: 'eth',
          name: 'Ethereum',
          addressKind: 'evm',
          tokens: [
            {
              symbol: 'USDC',
              assetId: ETH_USDC,
              decimals: 6,
              contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
              miden: ['usdcx']
            },
            { symbol: 'ETH', assetId: 'nep141:eth.omft.near', decimals: 18, miden: ['eth'] }
          ]
        },
        {
          id: 'sol',
          name: 'Solana',
          addressKind: 'solana',
          tokens: [{ symbol: 'SOL', assetId: 'nep141:sol.omft.near', decimals: 9, miden: ['usdcx', 'eth'] }]
        },
        {
          id: 'btc',
          name: 'Bitcoin',
          addressKind: 'bitcoin',
          tokens: [{ symbol: 'BTC', assetId: 'nep141:btc.omft.near', decimals: 8, miden: ['usdcx'] }]
        },
        {
          id: 'near',
          name: 'NEAR',
          addressKind: 'near',
          tokens: [{ symbol: 'wNEAR', assetId: 'nep141:wrap.near', decimals: 24, miden: ['usdcx'] }]
        }
      ]
    });
  });

  it('keeps the order the document writes, not an alphabetical one', () => {
    const reordered = section({ chains: { sol: SOL_CHAIN, eth: ETH_CHAIN } });
    expect(parse(reordered)?.nearIntents?.chains.map(chain => chain.id)).toEqual(['sol', 'eth']);
  });

  it('accepts a section that still names appFees and does not read them', () => {
    const withFees = section({ appFees: [{ recipient: 'wallet.near', fee: 25 }] });
    expect(parse(withFees)?.nearIntents).toStrictEqual(parse(section())?.nearIntents);
    expect(parse(withFees)?.nearIntents).not.toHaveProperty('appFees');
  });

  it('is absent when the document has no section', () => {
    expect(parseBridgeConfig({ ...doc(), network: 'mainnet' }, 'mainnet')?.nearIntents).toBeUndefined();
  });

  it('is not read outside mainnet, so a malformed section there does not reject the document', () => {
    expect(parseBridgeConfig(doc({ nearIntents: section() }), 'testnet')?.nearIntents).toBeUndefined();
    const parsed = parseBridgeConfig(doc({ nearIntents: { serviceUrl: 'http://bad' } }), 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed?.nearIntents).toBeUndefined();
  });

  it('accepts every limit at its edge', () => {
    const outputs = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const edge = usdcToken({
      assetId: 'a'.repeat(256),
      decimals: 38,
      contractAddress: 'c'.repeat(256),
      miden: outputs
    });
    const first = { name: 'n'.repeat(64), addressKind: 'evm', tokens: { ...manyTokens(63), ['S'.repeat(32)]: edge } };
    const other = (index: number) => ({
      name: 'C',
      addressKind: 'near',
      tokens: { T: usdcToken({ assetId: `c-${index}`, decimals: 0, miden: ['m0'] }) }
    });
    const chains = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => (index === 0 ? ['a'.repeat(32), first] : [`c${index}`, other(index)]))
    );
    const parsed = parse(section({ midenAssets: manyMidenAssets(64), chains }))?.nearIntents;
    expect(parsed?.midenAssets).toHaveLength(64);
    expect(parsed?.chains).toHaveLength(32);
    expect(parsed?.chains[0]?.tokens).toHaveLength(64);
    expect(parsed?.chains[0]?.tokens[63]?.miden).toEqual(outputs);
  });

  it.each<[string, ConfigValue]>([
    ['a section that is not an object', []],
    ['an http service', section({ serviceUrl: 'http://intents.example' })],
    ['a service with a query', section({ serviceUrl: 'https://intents.example/?key=x' })],
    ['no Miden asset', section({ midenAssets: {} })],
    ['Miden assets as a list', section({ midenAssets: [{ assetId: USDCX, faucetId: FAUCET_1, decimals: 6 }] })],
    ['more than 64 Miden assets', section({ midenAssets: manyMidenAssets(65) })],
    [
      'a Miden asset key in upper case',
      section({ midenAssets: { USDCX: { assetId: USDCX, faucetId: FAUCET_1, decimals: 6 } } })
    ],
    [
      'a Miden asset id with a control character',
      section({ midenAssets: { usdcx: { assetId: 'a\u0007b', faucetId: FAUCET_1, decimals: 6 } } })
    ],
    [
      'a Miden asset id longer than 256',
      section({ midenAssets: { usdcx: { assetId: 'a'.repeat(257), faucetId: FAUCET_1, decimals: 6 } } })
    ],
    ['a bad faucet id', section({ midenAssets: { usdcx: { assetId: USDCX, faucetId: 'bad id', decimals: 6 } } })],
    [
      'Miden decimals above 38',
      section({ midenAssets: { usdcx: { assetId: USDCX, faucetId: FAUCET_1, decimals: 39 } } })
    ],
    [
      'two Miden assets with one asset id',
      section({
        midenAssets: {
          usdcx: { assetId: USDCX, faucetId: FAUCET_1, decimals: 6 },
          eth: { assetId: USDCX, faucetId: FAUCET_2, decimals: 6 }
        }
      })
    ],
    [
      'two Miden assets with one faucet, written in two cases',
      section({
        midenAssets: {
          usdcx: { assetId: USDCX, faucetId: '0xabcdefabcdefabcdefabcdefabcdef', decimals: 6 },
          eth: { assetId: 'other', faucetId: '0xABCDEFABCDEFABCDEFABCDEFABCDEF', decimals: 6 }
        }
      })
    ],
    ['no chain', section({ chains: {} })],
    [
      'more than 32 chains',
      section({
        chains: Object.fromEntries(
          Array.from({ length: 33 }, (_, index) => [
            `c${index}`,
            { name: 'C', addressKind: 'evm', tokens: { T: usdcToken({ assetId: `t-${index}` }) } }
          ])
        )
      })
    ],
    ['a chain named miden', section({ chains: { miden: ETH_CHAIN } })],
    ['a chain key in upper case', section({ chains: { ETH: ETH_CHAIN } })],
    ['a chain key longer than 32', section({ chains: { ['a'.repeat(33)]: ETH_CHAIN } })],
    ['a chain with no name', section({ chains: { eth: { addressKind: 'evm', tokens: { USDC: usdcToken() } } } })],
    [
      'a chain name longer than 64',
      section({ chains: { eth: { name: 'n'.repeat(65), addressKind: 'evm', tokens: { USDC: usdcToken() } } } })
    ],
    [
      'an unknown address kind',
      section({ chains: { eth: { name: 'Ethereum', addressKind: 'cosmos', tokens: { USDC: usdcToken() } } } })
    ],
    ['a chain with no token', withEthTokens({})],
    [
      'more than 64 tokens on a chain',
      section({
        midenAssets: manyMidenAssets(1),
        chains: { eth: { name: 'Ethereum', addressKind: 'evm', tokens: manyTokens(65) } }
      })
    ],
    ['a symbol longer than 32', withEthTokens({ ['S'.repeat(33)]: usdcToken() })],
    ['a symbol with a control character', withEthTokens({ 'US\nDC': usdcToken() })],
    ['a token with no asset id', withEthToken(usdcToken({ assetId: undefined }))],
    ['a token asset id longer than 256', withEthToken(usdcToken({ assetId: 'a'.repeat(257) }))],
    ['token decimals above 38', withEthToken(usdcToken({ decimals: 39 }))],
    ['negative token decimals', withEthToken(usdcToken({ decimals: -1 }))],
    ['an empty contract address', withEthToken(usdcToken({ contractAddress: '' }))],
    ['a contract address longer than 256', withEthToken(usdcToken({ contractAddress: 'a'.repeat(257) }))],
    ['a token with no Miden output', withEthToken(usdcToken({ miden: [] }))],
    ['a Miden output that is not listed', withEthToken(usdcToken({ miden: ['wbtc'] }))],
    ['a Miden output listed twice', withEthToken(usdcToken({ miden: ['usdcx', 'usdcx'] }))],
    [
      'more than 8 Miden outputs',
      section({
        midenAssets: manyMidenAssets(9),
        chains: {
          eth: {
            name: 'Ethereum',
            addressKind: 'evm',
            tokens: { USDC: usdcToken({ miden: Object.keys(manyMidenAssets(9)) }) }
          }
        }
      })
    ],
    ['a token asset id that is a Miden asset id', withEthToken(usdcToken({ assetId: USDCX }))],
    [
      'one token asset id on two chains',
      section({
        chains: {
          eth: { name: 'Ethereum', addressKind: 'evm', tokens: { USDC: usdcToken() } },
          base: { name: 'Base', addressKind: 'evm', tokens: { USDC: usdcToken() } }
        }
      })
    ]
  ])('rejects the document for %s', (_label, nearIntents) => {
    expect(parse(nearIntents)).toBeNull();
  });
});

it('lowercases Miden account ids written in upper case', () => {
  const parsed = parseBridgeConfig(
    withSection('agglayer', { midenBridge: '0x3B66E20B5088F25133B69216484652' }),
    'testnet'
  );
  expect(parsed?.supportedEvmChains.sepolia?.bridges.agglayer?.midenBridgeId).toBe('0x3b66e20b5088f25133b69216484652');
});

it.each([
  ['https://allocator.example/', 'https://allocator.example'],
  ['https://allocator.example//', 'https://allocator.example'],
  ['https://bridge.example/api/', 'https://bridge.example/api'],
  ['https://Allocator.Example:8443/v1', 'https://allocator.example:8443/v1']
])('normalizes the base URL %s to %s in every URL field', (input, expected) => {
  const epoch = parseBridgeConfig(withSection('epoch', { allocatorUrl: input, positionsUrl: input }), 'testnet');
  const agglayer = parseBridgeConfig(withSection('agglayer', { indexerUrl: input }), 'testnet');
  expect(epoch?.['bridge-providers'].epoch.allocatorUrl).toBe(expected);
  expect(epoch?.['bridge-providers'].epoch.positionsUrl).toBe(expected);
  expect(agglayer?.['bridge-providers'].agglayer.indexerUrl).toBe(expected);
});

it('ignores unknown fields at each level', () => {
  const base = doc();
  const extended = {
    ...base,
    schema: 2,
    'bridge-providers': { ...base['bridge-providers'], epoch: { ...base['bridge-providers'].epoch, solver: 1 } },
    supportedEvmChains: { sepolia: { ...base.supportedEvmChains.sepolia, rpcUrl: 'https://rpc.example' } },
    features: { ...base.features, swap: true },
    mainnetCountdown: { ...base.mainnetCountdown, label: 'never read' }
  };
  expect(parseBridgeConfig(extended, 'testnet')).toStrictEqual(parseBridgeConfig(doc(), 'testnet'));
});

it('reads absent sections as empty and absent switches as off', () => {
  expect(parseBridgeConfig({ network: 'devnet', version: 3 }, 'devnet')).toStrictEqual({
    network: 'devnet',
    version: 3,
    'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
    supportedEvmChains: {},
    features: ALL_OFF,
    mainnetCountdown: { enabled: false },
    swap: {}
  });
});

describe('limits.bridgeInMaxBalanceUsd', () => {
  it('reads the bridge-in balance ceiling', () => {
    const parsed = parseBridgeConfig(doc({ limits: { bridgeInMaxBalanceUsd: 1232.462 } }), 'testnet');
    expect(parsed?.limits).toStrictEqual({ bridgeInMaxBalanceUsd: 1232.462 });
  });

  it.each([
    ['no limits section', doc()],
    ['an empty limits section', doc({ limits: {} })],
    ['a limits section with other fields', doc({ limits: { other: 1 } })]
  ])('leaves limits out for %s', (_label, body) => {
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('limits');
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1232.462', null, true])(
    'fails the document on the malformed ceiling %p',
    bridgeInMaxBalanceUsd => {
      expect(parseBridgeConfig(doc({ limits: { bridgeInMaxBalanceUsd } }), 'testnet')).toBeNull();
    }
  );

  it('fails the document on a limits section that is not an object', () => {
    expect(parseBridgeConfig(doc({ limits: 1232 }), 'testnet')).toBeNull();
  });
});

describe('onboarding', () => {
  // The countdown's moment is the one switch behind the invite-only Welcome, so a document's `onboarding`
  // section, which older wallets read, is neither read nor checked.
  it.each([
    ['an onboarding section', doc({ onboarding: { inviteOnly: true } })],
    ['an onboarding section that is not an object', doc({ onboarding: true })],
    ['an invite-only flag written as text', doc({ onboarding: { inviteOnly: 'true' } })]
  ])('ignores %s', (_label, body) => {
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('onboarding');
  });
});

it('leaves absent provider fields out', () => {
  const partial = {
    network: 'testnet',
    version: 2,
    'bridge-providers': { epoch: { allocatorUrl: 'https://allocator.example' } },
    features: { earn: false }
  };
  expect(parseBridgeConfig(partial, 'testnet')).toEqual({
    ...partial,
    features: { earn: false, nearIntents: false },
    'bridge-providers': { epoch: partial['bridge-providers'].epoch, agglayer: {}, usdcx: {} },
    supportedEvmChains: {},
    mainnetCountdown: { enabled: false },
    swap: {}
  });
});

it('reads the countdown switch without its moment, and a moment with fractional seconds', () => {
  expect(parseBridgeConfig(doc({ mainnetCountdown: { enabled: true } }), 'testnet')?.mainnetCountdown).toStrictEqual({
    enabled: true
  });
  expect(
    parseBridgeConfig(doc({ mainnetCountdown: { launchAt: '2026-10-26T00:00:00.500Z' } }), 'testnet')?.mainnetCountdown
  ).toStrictEqual({ enabled: false, launchAt: Date.UTC(2026, 9, 26, 0, 0, 0, 500) });
});

it('rejects a chain whose slug and id do not match', () => {
  expect(parseBridgeConfig(withSection('evm', { chainId: 84532 }), 'testnet')).toBeNull();
  expect(parseBridgeConfig(doc({ supportedEvmChains: { polygon: { chainId: 11155111 } } }), 'testnet')).toBeNull();
});

describe('values this build does not know', () => {
  const published = parseBridgeConfig(testnet, 'testnet');
  const chains = testnet.supportedEvmChains;
  const providers = testnet['bridge-providers'];
  const withChains = (supportedEvmChains: Record<string, ConfigValue>) => ({ ...testnet, supportedEvmChains });
  const withProviders = (fields: Record<string, ConfigValue>) => ({
    ...testnet,
    'bridge-providers': { ...providers, ...fields }
  });

  it('skips a chain this build has no name for and keeps the rest', () => {
    const body = withChains({
      ...chains,
      'polygon-amoy': { chainId: 80002, bridges: { usdcx: chains['base-sepolia'].bridges.usdcx } }
    });
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed).toStrictEqual(published);
  });

  it('leaves out a USDCx deposit route it does not know and every executor deposit through that chain', () => {
    const arc = chains['arc-testnet'];
    const body = withChains({
      ...chains,
      'arc-testnet': {
        ...arc,
        bridges: {
          usdcx: { ...arc.bridges.usdcx, deposit: { route: 'cctp-v3', bridge: arc.bridges.usdcx.executor.address } }
        }
      }
    });
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed?.swap).toStrictEqual(published?.swap);
    expect(parsed?.supportedEvmChains.sepolia?.bridges.epoch).toStrictEqual(
      published?.supportedEvmChains.sepolia?.bridges.epoch
    );
    expect(parsed?.supportedEvmChains.sepolia?.bridges.agglayer).toStrictEqual(
      published?.supportedEvmChains.sepolia?.bridges.agglayer
    );
    const arcRoute = parsed?.supportedEvmChains['arc-testnet']?.bridges.usdcx;
    expect(arcRoute?.tokens).toStrictEqual(published?.supportedEvmChains['arc-testnet']?.bridges.usdcx?.tokens);
    expect(arcRoute).not.toHaveProperty('deposit');
    expect(arcRoute).not.toHaveProperty('executor');
    for (const slug of ['sepolia', 'base-sepolia', 'arbitrum-sepolia']) {
      const source = parsed?.supportedEvmChains[slug]?.bridges.usdcx;
      expect(source?.depositEnabled).toBe(true);
      expect(source).not.toHaveProperty('deposit');
    }
  });

  it('keeps an Epoch route of any token and its Miden symbol, and leaves out one that lists none', () => {
    const baseSepolia = chains['base-sepolia'];
    const listed = { WETH: { contractAddress: '0x4200000000000000000000000000000000000006', midenSymbol: 'ETH' } };
    const withEpoch = (
      tokens: Record<string, { contractAddress: string; midenSymbol?: string; outputs?: ConfigValue }>
    ) => {
      const epoch = { depositEnabled: true, withdrawalEnabled: true, tokens };
      return parseBridgeConfig(
        withChains({ ...chains, 'base-sepolia': { ...baseSepolia, bridges: { ...baseSepolia.bridges, epoch } } }),
        'testnet'
      );
    };
    expect(withEpoch(listed)?.supportedEvmChains['base-sepolia']?.bridges.epoch?.tokens).toStrictEqual({
      WETH: { contractAddress: '0x4200000000000000000000000000000000000006', midenSymbol: 'ETH', outputs: [] }
    });
    expect(withEpoch({})).toStrictEqual(published);
    expect(withEpoch({ WETH: { ...listed.WETH, midenSymbol: 'eth' } })).toBeNull();
    expect(withEpoch({ weth: listed.WETH })).toBeNull();
    expect(withEpoch({ ...listed, ETH: listed.WETH })).toBeNull();
    expect(withEpoch({ WETH: { ...listed.WETH, outputs: 'usdc-testnet-output' } })).toBeNull();
    expect(withEpoch({ WETH: { ...listed.WETH, outputs: [10] } })).toBeNull();
    expect(withEpoch({ WETH: { ...listed.WETH, outputs: ['usdc-testnet-output', 'usdc-testnet-output'] } })).toBeNull();
  });

  it('leaves out a USDCx route that lists no token it knows', () => {
    const baseSepolia = chains['base-sepolia'];
    const tokens = { USDT: { contractAddress: '0x7169D38820dfd117C3FA1f22a697dBA58d90BA06' } };
    const usdcx = { ...baseSepolia.bridges.usdcx, tokens };
    const parsed = parseBridgeConfig(
      withChains({ ...chains, 'base-sepolia': { ...baseSepolia, bridges: { usdcx } } }),
      'testnet'
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.supportedEvmChains['base-sepolia']?.bridges).toStrictEqual({});
  });

  it('reads an Epoch output under any name and leaves out a token output nothing declares', () => {
    const sepolia = chains.sepolia;
    const usdc = sepolia.bridges.epoch.tokens.USDC;
    const outputs = {
      ...providers.epoch.outputs,
      'usdc-mainnet-output': { faucetId: '0x537c15a622074e91188aa894456c52' }
    };
    const epoch = {
      ...sepolia.bridges.epoch,
      tokens: { USDC: { ...usdc, outputs: ['usdc-mainnet-output', 'usdc-other'] } }
    };
    const body = {
      ...withProviders({ epoch: { ...providers.epoch, outputs } }),
      supportedEvmChains: { ...chains, sepolia: { ...sepolia, bridges: { ...sepolia.bridges, epoch } } }
    };
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed?.['bridge-providers'].epoch.outputs).toStrictEqual(outputs);
    expect(parsed?.supportedEvmChains.sepolia?.bridges.epoch?.tokens.USDC?.outputs).toStrictEqual([
      'usdc-mainnet-output'
    ]);
    expect(parsed?.swap).toStrictEqual(published?.swap);
  });

  it('keeps only the declared Epoch output where Object.hasOwn is missing', () => {
    const sepolia = chains.sepolia;
    const usdc = sepolia.bridges.epoch.tokens.USDC;
    const epoch = {
      ...sepolia.bridges.epoch,
      tokens: { USDC: { ...usdc, outputs: ['usdc-testnet-output', 'usdc-other'] } }
    };
    const body = {
      ...withProviders({ epoch: providers.epoch }),
      supportedEvmChains: { ...chains, sepolia: { ...sepolia, bridges: { ...sepolia.bridges, epoch } } }
    };
    const saved = Object.hasOwn;
    // @ts-expect-error simulating Safari before 15.4
    delete Object.hasOwn;
    try {
      const parsed = parseBridgeConfig(body, 'testnet');
      expect(parsed?.supportedEvmChains.sepolia?.bridges.epoch?.tokens.USDC?.outputs).toStrictEqual([
        'usdc-testnet-output'
      ]);
    } finally {
      Object.hasOwn = saved;
    }
  });

  it('reads Epoch outputs off testnet', () => {
    const outputs = { 'usdc-mainnet-output': { faucetId: '0x537c15a622074e91188aa894456c52' } };
    const parsed = parseBridgeConfig(
      { network: 'mainnet', version: 1, 'bridge-providers': { epoch: { outputs } } },
      'mainnet'
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.['bridge-providers'].epoch.outputs).toStrictEqual(outputs);
  });

  it('still rejects an executor deposit through a listed chain that never had an executor, and a route id not text', () => {
    const baseSepolia = chains['base-sepolia'];
    const usdcx = baseSepolia.bridges.usdcx;
    const through = (deposit: Record<string, ConfigValue>) =>
      withChains({ ...chains, 'base-sepolia': { ...baseSepolia, bridges: { usdcx: { ...usdcx, deposit } } } });
    expect(parseBridgeConfig(through({ ...usdcx.deposit, executorChain: 'sepolia' }), 'testnet')).toBeNull();
    expect(parseBridgeConfig(through({ ...usdcx.deposit, route: 7 }), 'testnet')).toBeNull();
  });

  it.each([
    ['indexerUrl', { agglayer: {} }, 'agglayer'],
    ['positionsUrl', { epoch: { ...providers.epoch, positionsUrl: undefined } }, 'epoch'],
    ['allocatorUrl', { epoch: { ...providers.epoch, allocatorUrl: undefined } }, 'epoch'],
    ['irisUrl', { usdcx: { ...providers.usdcx, irisUrl: undefined } }, 'usdcx'],
    ['attestationUrl', { usdcx: { ...providers.usdcx, attestationUrl: undefined } }, 'usdcx'],
    ['midenDomain', { usdcx: { ...providers.usdcx, midenDomain: undefined } }, 'usdcx']
  ])('leaves out every route that needs a missing %s and keeps the rest', (_name, fields, bridge) => {
    const parsed = parseBridgeConfig(withProviders(fields), 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed?.swap).toStrictEqual(published?.swap);
    expect(parsed?.features).toStrictEqual(published?.features);
    expect(parsed?.mainnetCountdown).toStrictEqual(published?.mainnetCountdown);
    for (const [slug, chain] of Object.entries(published?.supportedEvmChains ?? {})) {
      const kept = Object.fromEntries(Object.entries(chain.bridges).filter(([name]) => name !== bridge));
      expect(parsed?.supportedEvmChains[slug]?.bridges).toStrictEqual(kept);
    }
  });
});

it('ignores removed market configuration', () => {
  const parsed = parseBridgeConfig(withSection('epoch', { earnProtocol: 'aave-v3' }), 'testnet');
  expect(parsed?.['bridge-providers'].epoch).not.toHaveProperty('earnProtocol');
  expect(parsed?.['bridge-providers'].epoch.allocatorUrl).toBe('https://testnet-dev.epochprotocol.xyz');
});

it('supports each chain in the wallet registry', () => {
  expect(SUPPORTED_EVM_CHAIN_IDS).toEqual([11155111, 5042002, 84532, 421614, 1, 8453, 42161, 5042, 10, 137, 4663]);
});

it('takes supported ids from the wallet registry', () => {
  let schema!: typeof import('./schema');
  jest.isolateModules(() => {
    jest.doMock('lib/walletconnect/config', () => ({ SUPPORTED_CHAINS: [{ id: 11155111 }, { id: 84532 }] }));
    schema = require('./schema');
  });
  expect(schema.SUPPORTED_EVM_CHAIN_IDS).toEqual([11155111, 84532]);
});

it.each([
  ['a string', 'testnet'],
  ['null', null],
  ['an array', [doc()]],
  ['another network', doc({ network: 'devnet' })],
  ['no network', doc({ network: undefined })],
  ['version 0', doc({ version: 0 })],
  ['a negative version', doc({ version: -1 })],
  ['a fractional version', doc({ version: 1.5 })],
  ['a version written as text', doc({ version: '1' })],
  ['a version past the safe integers', doc({ version: 2 ** 53 })],
  ['no version', doc({ version: undefined })],
  ['an evm section that is not an object', doc({ supportedEvmChains: 11155111 })],
  ['a null agglayer section', doc({ 'bridge-providers': { agglayer: null } })],
  ['an epoch section that is an array', doc({ 'bridge-providers': { epoch: [] } })],
  ['a features section that is not an object', doc({ features: true })],
  ['a chain id written as text', withSection('evm', { chainId: '11155111' })],
  ['chain id 0', withSection('evm', { chainId: 0 })],
  ['a fractional chain id', withSection('evm', { chainId: 1.5 })],
  ['a null field', withSection('agglayer', { l1Bridge: null })],
  ['a 19-byte L1 bridge', withSection('agglayer', { l1Bridge: '0x1348947e282138d8f377b467f7d9c2eb0f335d' })],
  ['an L1 bridge without 0x', withSection('agglayer', { l1Bridge: '1348947e282138d8f377b467f7d9c2eb0f335d1f' })],
  ['an EVM USDC that is not hex', withSection('epoch', { evmUsdc: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefdZZ' })],
  ['a 16-byte Miden bridge', withSection('agglayer', { midenBridge: '0x3b66e20b5088f25133b6921648465200' })],
  ['a bech32 Miden USDC faucet', withSection('epoch', { midenUsdcFaucet: 'mtst1qpg3usdcfaucet' })],
  ['a numeric account id', withSection('epoch', { midenUsdcFaucet: 12 })],
  ['an http URL', withSection('epoch', { allocatorUrl: 'http://testnet-dev.epochprotocol.xyz' })],
  ['local http without the E2E allowance', withSection('epoch', { allocatorUrl: 'http://127.0.0.1:8548' })],
  ['an ftp URL', withSection('agglayer', { indexerUrl: 'ftp://bridge.example/api' })],
  ['a URL that does not parse', withSection('epoch', { positionsUrl: 'positions.example' })],
  ['a URL with a user name', withSection('epoch', { allocatorUrl: 'https://user@allocator.example' })],
  ['a URL with a password', withSection('epoch', { allocatorUrl: 'https://:secret@allocator.example' })],
  ['a URL with a query', withSection('epoch', { allocatorUrl: 'https://allocator.example/?key=1' })],
  ['a URL with a fragment', withSection('epoch', { allocatorUrl: 'https://allocator.example/#top' })],
  ['a numeric URL', withSection('agglayer', { indexerUrl: 443 })],
  ['a numeric output list', doc({ 'bridge-providers': { epoch: { outputs: 1 } } })],
  ['a switch written as text', withSection('features', { earn: 'true' })],
  ['a numeric switch', withSection('features', { bridgeIn: 1 })],
  ['a null switch', withSection('features', { bridgeOut: null })],
  ['a geo section that is not an object', doc({ geo: [] })],
  ['a geo rule that is not an object', doc({ geo: { earn: ['block UK'] } })],
  ['a geo answer that is not yes or no', doc({ geo: { earn: { 'block UK': true } } })]
])('rejects a document with %s', (_label, body) => {
  expect(parseBridgeConfig(body, 'testnet')).toBeNull();
});

it.each([
  ['a countdown section that is an array', doc({ mainnetCountdown: [] })],
  ['a null countdown section', doc({ mainnetCountdown: null })],
  ['a countdown switch written as text', withSection('mainnetCountdown', { enabled: 'true' })],
  ['a countdown moment as a date only', withSection('mainnetCountdown', { launchAt: '2026-10-26' })],
  ['a countdown moment with an offset', withSection('mainnetCountdown', { launchAt: '2026-10-26T00:00:00+02:00' })],
  ['a countdown moment with a space', withSection('mainnetCountdown', { launchAt: '2026-10-26 00:00:00Z' })],
  ['a countdown moment that is not a date', withSection('mainnetCountdown', { launchAt: '2026-13-40T00:00:00Z' })],
  ['a countdown moment on an impossible day', withSection('mainnetCountdown', { launchAt: '2026-02-30T00:00:00Z' })],
  ['a numeric countdown moment', withSection('mainnetCountdown', { launchAt: 1792000000000 })]
])('turns the countdown off, and keeps the rest, for %s', (_label, body) => {
  const parsed = parseBridgeConfig(body, 'testnet');
  expect(parsed).not.toBeNull();
  expect(parsed?.mainnetCountdown).toStrictEqual({ enabled: false });
  expect(parsed?.features).toStrictEqual({ earn: true, nearIntents: false });
  expect(parsed?.supportedEvmChains.sepolia?.chainId).toBe(11155111);
  expect(parsed?.['bridge-providers'].epoch.allocatorUrl).toBe('https://testnet-dev.epochprotocol.xyz');
});

it('reads a fraction of any length as the same instant', () => {
  const at = (launchAt: string) =>
    parseBridgeConfig(withSection('mainnetCountdown', { launchAt }), 'testnet')?.mainnetCountdown;
  expect(at('2026-10-26T00:00:00.5Z')).toStrictEqual(at('2026-10-26T00:00:00.500Z'));
  expect(at('2026-10-26T00:00:00.5Z')?.launchAt).toBe(Date.UTC(2026, 9, 26, 0, 0, 0, 500));
});

describe('the Earn vaults', () => {
  const SEPOLIA_USDC = '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69';
  const withVaults = (vaults: ConfigValue) => doc({ earn: { vaults } });
  const withVault = (fields: Record<string, ConfigValue>) => withVaults([{ ...DUMMY_VAULT, ...fields }]);
  const without = (field: string) =>
    withVaults([Object.fromEntries(Object.entries(DUMMY_VAULT).filter(([key]) => key !== field))]);
  // A second chain with no Epoch route. A vault can name it: the document lists it.
  const withArc = (vaults: ConfigValue) => {
    const base = withVaults(vaults);
    return {
      ...base,
      supportedEvmChains: { ...base.supportedEvmChains, 'arc-testnet': { chainId: 5042002, bridges: {} } }
    };
  };

  it('keeps each vault in the document order, its uid in lowercase and its deposits on by default', () => {
    const aave = {
      id: 'aave-v3-sepolia-usdc',
      marketUid: `AAVE_V3:11155111:${SEPOLIA_USDC}`,
      name: 'Aave V3 USDC',
      protocol: '1delta',
      about: 'Lends USDC to Aave V3 borrowers.',
      risk: 'medium',
      depositsEnabled: false
    };
    expect(parseBridgeConfig(withVaults([DUMMY_VAULT, aave]), 'testnet')?.earn).toStrictEqual({
      vaults: [
        {
          id: 'dummy-lending-sepolia-usdc',
          marketUid: `dummy_lending:11155111:${SEPOLIA_USDC}`,
          name: 'Dummy Lending USDC',
          protocol: 'dummy-lending',
          depositsEnabled: true
        },
        {
          id: 'aave-v3-sepolia-usdc',
          marketUid: `aave_v3:11155111:${SEPOLIA_USDC}`,
          name: 'Aave V3 USDC',
          protocol: '1delta',
          about: 'Lends USDC to Aave V3 borrowers.',
          risk: 'medium',
          depositsEnabled: false
        }
      ]
    });
  });

  it('parses the bundled testnet document with its vault', () => {
    expect(parseBridgeConfig(testnet, 'testnet')?.earn?.vaults.map(vault => vault.id)).toEqual([
      'dummy-lending-sepolia-usdc'
    ]);
  });

  it.each([
    ['a 64-character name', withVault({ name: 'n'.repeat(64) })],
    ['a 200-character about', withVault({ about: 'a'.repeat(200) })],
    ['a name with spaces at its ends, which no rule checks', withVault({ name: ' Dummy ' })],
    ['a risk of low', withVault({ risk: 'low' })],
    ['a risk of medium', withVault({ risk: 'medium' })],
    ['a risk of high', withVault({ risk: 'high' })],
    ['vaults that all stop deposits', withVault({ depositsEnabled: false })],
    ['an unknown field', withVault({ colour: 'blue' })],
    ['an SVG logo', withVault({ logo: 'icons/aave.svg' })],
    ['a PNG logo with hyphens and digits', withVault({ logo: 'icons/morpho-blue-2.png' })]
  ])('accepts %s', (_label, body) => {
    expect(parseBridgeConfig(body, 'testnet')?.earn?.vaults).toHaveLength(1);
  });

  it('keeps a logo as written and omits one the vault does not name', () => {
    const second = { ...DUMMY_VAULT, id: 'aave-v3-sepolia-usdc', marketUid: `AAVE_V3:11155111:${SEPOLIA_USDC}` };
    const vaults = parseBridgeConfig(
      withVaults([
        { ...DUMMY_VAULT, logo: 'icons/aave.svg' },
        { ...second, logo: 'icons/aave.svg' },
        { ...second, id: 'third', marketUid: `MORPHO_BLUE:11155111:${SEPOLIA_USDC}` }
      ]),
      'testnet'
    )?.earn?.vaults;
    // Two vaults may share one file.
    expect(vaults?.map(vault => vault.logo)).toEqual(['icons/aave.svg', 'icons/aave.svg', undefined]);
    expect(vaults?.[2]).not.toHaveProperty('logo');
  });

  it('accepts as many vaults as the document lists', () => {
    const vaults = Array.from({ length: 40 }, (_, i) => ({
      ...DUMMY_VAULT,
      id: `vault-${i}`,
      marketUid: `LENDER_${i}:11155111:${SEPOLIA_USDC}`
    }));
    expect(parseBridgeConfig(withVaults(vaults), 'testnet')?.earn?.vaults).toHaveLength(40);
  });

  it('reads a vault on a route this build leaves out, as the config repo reads it', () => {
    const base = doc();
    const futureChain = {
      chainId: 999999999,
      bridges: {
        epoch: {
          depositEnabled: true,
          withdrawalEnabled: true,
          tokens: { USDC: { contractAddress: '0x1111111111111111111111111111111111111111' } }
        }
      }
    };
    const body = {
      ...base,
      supportedEvmChains: { ...base.supportedEvmChains, 'future-chain': futureChain },
      earn: {
        vaults: [
          DUMMY_VAULT,
          { ...DUMMY_VAULT, id: 'future', marketUid: 'AAVE_V3:999999999:0x1111111111111111111111111111111111111111' }
        ]
      }
    };
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed?.supportedEvmChains).not.toHaveProperty('future-chain');
    expect(parsed?.earn?.vaults.map(vault => vault.id)).toEqual(['dummy-lending-sepolia-usdc', 'future']);
  });

  it('reads a vault in any token on a chain the document lists, with or without an Epoch route', () => {
    const WETH = '0x7b79995e5f793a07bc00c21412e50ecae098e7f9';
    const parsed = parseBridgeConfig(
      withArc([
        DUMMY_VAULT,
        { ...DUMMY_VAULT, id: 'aave-v3-sepolia-weth', marketUid: `AAVE_V3:11155111:${WETH}` },
        { ...DUMMY_VAULT, id: 'arc-vault', marketUid: `DUMMY_LENDING:5042002:${SEPOLIA_USDC}` }
      ]),
      'testnet'
    );
    expect(parsed?.earn?.vaults.map(vault => vault.marketUid)).toEqual([
      `dummy_lending:11155111:${SEPOLIA_USDC}`,
      `aave_v3:11155111:${WETH}`,
      `dummy_lending:5042002:${SEPOLIA_USDC}`
    ]);
  });

  it('reads a vault on an Epoch route left out for want of provider values', () => {
    const body = withSection('epoch', { allocatorUrl: undefined });
    const parsed = parseBridgeConfig(body, 'testnet');
    expect(parsed?.supportedEvmChains.sepolia?.bridges).not.toHaveProperty('epoch');
    expect(parsed?.earn?.vaults).toHaveLength(1);
  });

  it.each([
    ['Earn on with no earn section', doc({ earn: undefined })],
    ['Earn on with an empty vault list', withVaults([])],
    ['Earn on with no vault list', doc({ earn: {} })],
    ['an earn section with Earn off', doc({ features: { earn: false } })],
    ['an earn section with no Earn switch', doc({ features: {} })],
    ['an earn section that is not an object', doc({ earn: [DUMMY_VAULT] })],
    ['a vault list that is not an array', withVaults({ dummy: DUMMY_VAULT })],
    ['a vault that is not an object', withVaults(['dummy-lending-sepolia-usdc'])],
    ['a vault with no id', without('id')],
    ['an id with a capital letter', withVault({ id: 'Dummy-lending' })],
    ['an id that starts with a digit', withVault({ id: '1-dummy' })],
    ['an id that starts with a hyphen', withVault({ id: '-dummy' })],
    ['an id with an underscore', withVault({ id: 'dummy_lending' })],
    ['an empty id', withVault({ id: '' })],
    ['a numeric id', withVault({ id: 7 })],
    [
      'two vaults with one id',
      withVaults([DUMMY_VAULT, { ...DUMMY_VAULT, marketUid: `AAVE_V3:11155111:${SEPOLIA_USDC}` }])
    ],
    ['a vault with no market', without('marketUid')],
    ['a market of two parts', withVault({ marketUid: `DUMMY_LENDING:${SEPOLIA_USDC}` })],
    ['a market of four parts', withVault({ marketUid: `DUMMY_LENDING:11155111:${SEPOLIA_USDC}:1` })],
    ['a lowercase lender key', withVault({ marketUid: `dummy_lending:11155111:${SEPOLIA_USDC}` })],
    ['a lender key with a hyphen', withVault({ marketUid: `DUMMY-LENDING:11155111:${SEPOLIA_USDC}` })],
    ['an empty lender key', withVault({ marketUid: `:11155111:${SEPOLIA_USDC}` })],
    ['a chain id of zero', withVault({ marketUid: `DUMMY_LENDING:0:${SEPOLIA_USDC}` })],
    ['a chain id with a leading zero', withVault({ marketUid: `DUMMY_LENDING:011155111:${SEPOLIA_USDC}` })],
    ['a chain id that is not a number', withVault({ marketUid: `DUMMY_LENDING:sepolia:${SEPOLIA_USDC}` })],
    ['a chain the document does not list', withVault({ marketUid: `DUMMY_LENDING:1:${SEPOLIA_USDC}` })],
    [
      'a checksummed token',
      withVault({ marketUid: 'DUMMY_LENDING:11155111:0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69' })
    ],
    ['a token without 0x', withVault({ marketUid: `DUMMY_LENDING:11155111:${SEPOLIA_USDC.slice(2)}` })],
    ['a numeric market', withVault({ marketUid: 11155111 })],
    ['two vaults with one market', withVaults([DUMMY_VAULT, { ...DUMMY_VAULT, id: 'dummy-again' }])],
    ['a vault with no name', without('name')],
    ['an empty name', withVault({ name: '' })],
    ['a 65-character name', withVault({ name: 'n'.repeat(65) })],
    ['a numeric name', withVault({ name: 12 })],
    ['a vault with no protocol', without('protocol')],
    ['an unknown protocol', withVault({ protocol: 'aave-v3' })],
    ['a protocol in capitals', withVault({ protocol: '1DELTA' })],
    ['an empty about', withVault({ about: '' })],
    ['a 201-character about', withVault({ about: 'a'.repeat(201) })],
    ['a null about', withVault({ about: null })],
    ['an unknown risk', withVault({ risk: 'extreme' })],
    ['a risk in capitals', withVault({ risk: 'Low' })],
    ['a deposits switch written as text', withVault({ depositsEnabled: 'false' })],
    ['a null deposits switch', withVault({ depositsEnabled: null })],
    ['a logo outside icons/', withVault({ logo: 'aave.svg' })],
    ['a logo that is a URL', withVault({ logo: 'https://example.com/icons/aave.svg' })],
    ['a logo that climbs out of icons/', withVault({ logo: 'icons/../aave.svg' })],
    ['a logo in a folder under icons/', withVault({ logo: 'icons/lender/aave.svg' })],
    ['a logo with a capital letter', withVault({ logo: 'icons/Aave.svg' })],
    ['a logo with an underscore', withVault({ logo: 'icons/aave_v3.svg' })],
    ['a logo with a doubled hyphen', withVault({ logo: 'icons/aave--v3.svg' })],
    ['a logo with a leading hyphen', withVault({ logo: 'icons/-aave.svg' })],
    ['a WebP logo', withVault({ logo: 'icons/aave.webp' })],
    ['a logo with an upper-case extension', withVault({ logo: 'icons/aave.SVG' })],
    ['a logo with a query', withVault({ logo: 'icons/aave.svg?x=1' })],
    ['an empty logo', withVault({ logo: '' })],
    ['a null logo', withVault({ logo: null })],
    ['a numeric logo', withVault({ logo: 7 })]
  ])('rejects a document with %s', (_label, body) => {
    expect(parseBridgeConfig(body, 'testnet')).toBeNull();
  });

  it('accepts no earn section while Earn is off or absent', () => {
    expect(parseBridgeConfig(doc({ features: { earn: false }, earn: undefined }), 'testnet')?.earn).toBeUndefined();
    expect(parseBridgeConfig(doc({ features: {}, earn: undefined }), 'testnet')?.features.earn).toBe(false);
  });
});

describe('the Guardian operators', () => {
  const OZ = {
    id: 'open-zeppelin',
    name: 'OpenZeppelin',
    operatedBy: 'OpenZeppelin',
    location: 'US-EAST',
    endpoint: 'https://guardian-testnet.openzeppelin.com'
  };
  const KODA = {
    id: 'kodax',
    name: 'Koda',
    operatedBy: 'Korea Digital Asset (Koda)',
    location: 'Asia (SK)',
    endpoint: 'https://guardian-testnet.kodax.com'
  };
  const entry = (index: number) => ({ ...OZ, id: `operator-${index}`, endpoint: `https://guardian-${index}.example` });
  const guardians = (list: unknown) => parseBridgeConfig(doc({ guardians: list }), 'testnet');

  it('reads no list from a document that has none, so the wallet keeps its own', () => {
    const parsed = parseBridgeConfig(doc(), 'testnet');
    expect(parsed).not.toBeNull();
    expect(parsed && 'guardians' in parsed).toBe(false);
  });

  it('reads the list in document order', () => {
    expect(guardians([KODA, OZ])?.guardians).toStrictEqual([KODA, OZ]);
  });

  it('puts an endpoint in the form the wallet compares: lowercase host, no default port, no trailing slash', () => {
    const parsed = guardians([{ ...OZ, endpoint: 'https://GUARDIAN-TESTNET.openzeppelin.com:443//' }]);
    expect(parsed?.guardians?.[0]?.endpoint).toBe('https://guardian-testnet.openzeppelin.com');
  });

  it('ignores a field of an entry that it does not know', () => {
    expect(guardians([{ ...OZ, logoUrl: 'https://example.com/logo.png' }])?.guardians).toStrictEqual([OZ]);
  });

  it('accepts 16 operators and refuses 17', () => {
    expect(guardians(Array.from({ length: 16 }, (_, index) => entry(index)))?.guardians).toHaveLength(16);
    expect(guardians(Array.from({ length: 17 }, (_, index) => entry(index)))).toBeNull();
  });

  it.each<[string, unknown]>([
    ['a list that is an object', {}],
    ['a list that is null', null],
    ['an empty list', []],
    ['an entry that is a URL string', [OZ.endpoint]],
    ['an entry that is null', [null]],
    ['an id with an upper-case letter', [{ ...OZ, id: 'OpenZeppelin' }]],
    ['an id with a double hyphen', [{ ...OZ, id: 'open--zeppelin' }]],
    ['an id that ends in a hyphen', [{ ...OZ, id: 'open-' }]],
    ['an empty id', [{ ...OZ, id: '' }]],
    ['an id of 33 characters', [{ ...OZ, id: 'a'.repeat(33) }]],
    ['a numeric id', [{ ...OZ, id: 7 }]],
    ['the id of the custom endpoint', [{ ...OZ, id: 'custom' }]],
    ['the id of the no-Guardian choice', [{ ...OZ, id: 'no-guardian' }]],
    ['a missing name', [{ id: OZ.id, operatedBy: OZ.operatedBy, location: OZ.location, endpoint: OZ.endpoint }]],
    ['an empty name', [{ ...OZ, name: '' }]],
    ['a name of 49 characters', [{ ...OZ, name: 'n'.repeat(49) }]],
    ['a name with a space at its start', [{ ...OZ, name: ' OpenZeppelin' }]],
    ['an operator with a line break', [{ ...OZ, operatedBy: 'Open\nZeppelin' }]],
    ['an operator with a C1 control', [{ ...OZ, operatedBy: 'Open\u0085Zeppelin' }]],
    ['a numeric location', [{ ...OZ, location: 7 }]],
    ['a missing endpoint', [{ id: OZ.id, name: OZ.name, operatedBy: OZ.operatedBy, location: OZ.location }]],
    ['an http endpoint', [{ ...OZ, endpoint: 'http://guardian-testnet.openzeppelin.com' }]],
    ['a local http endpoint', [{ ...OZ, endpoint: 'http://localhost:3000' }]],
    ['an endpoint with a query', [{ ...OZ, endpoint: 'https://guardian-testnet.openzeppelin.com/?a=1' }]],
    ['an endpoint with credentials', [{ ...OZ, endpoint: 'https://user:pass@guardian-testnet.openzeppelin.com' }]],
    ['an about that is an object', [{ ...OZ, about: { en: 'A security company.' } }]],
    ['an empty about', [{ ...OZ, about: '' }]],
    ['an about of 161 characters', [{ ...OZ, about: 'a'.repeat(161) }]],
    ['an about with a line break', [{ ...OZ, about: 'A security\ncompany.' }]],
    ['an about with a space at its end', [{ ...OZ, about: 'A security company. ' }]],
    ['a kind that is null', [{ ...OZ, kind: null }]],
    ['a numeric kind', [{ ...OZ, kind: 7 }]],
    ['a kind of 65 characters', [{ ...OZ, kind: 'k'.repeat(65) }]],
    ['two entries with one id', [OZ, { ...KODA, id: OZ.id }]],
    [
      'two entries with one endpoint in two spellings',
      [OZ, { ...KODA, endpoint: 'https://Guardian-Testnet.OpenZeppelin.com/' }]
    ]
  ])('rejects the document for %s', (_label, list) => {
    expect(guardians(list)).toBeNull();
  });

  it('reads the about and kind texts as written', () => {
    const described = { ...OZ, about: 'A smart contract security company.', kind: 'Smart contract security' };
    expect(guardians([described, KODA])?.guardians).toStrictEqual([described, KODA]);
  });

  it('accepts an about and a kind at their length limits', () => {
    const parsed = guardians([{ ...OZ, about: 'a'.repeat(160), kind: 'k'.repeat(64) }]);
    expect(parsed?.guardians?.[0]).toMatchObject({ about: 'a'.repeat(160), kind: 'k'.repeat(64) });
  });

  it('accepts a name and an id at their length limits', () => {
    const parsed = guardians([{ ...OZ, id: 'a'.repeat(32), name: 'n'.repeat(48) }]);
    expect(parsed?.guardians?.[0]).toMatchObject({ id: 'a'.repeat(32), name: 'n'.repeat(48) });
  });

  it('accepts a local http endpoint only under the E2E allowance', () => {
    const parsed = parseBridgeConfig(doc({ guardians: [{ ...OZ, endpoint: 'http://localhost:3000/' }] }), 'testnet', {
      allowLocalHttp: true
    });
    expect(parsed?.guardians?.[0]?.endpoint).toBe('http://localhost:3000');
  });
});

describe('the E2E local http allowance', () => {
  it.each(['http://127.0.0.1:8548', 'http://localhost:8549/'])('accepts %s when allowed', input => {
    const parsed = parseBridgeConfig(withSection('epoch', { allocatorUrl: input }), 'testnet', {
      allowLocalHttp: true
    });
    expect(parsed?.['bridge-providers'].epoch.allocatorUrl).toBe(input.replace(/\/$/, ''));
  });

  it.each(['http://allocator.example', 'http://10.0.2.2:8548'])('still rejects %s', input => {
    const body = withSection('epoch', { allocatorUrl: input });
    expect(parseBridgeConfig(body, 'testnet', { allowLocalHttp: true })).toBeNull();
  });
});

describe('the NEAR Intents local E2E gate', () => {
  const nearIntents = (serviceUrl: string) => ({
    serviceUrl,
    midenAssets: { usdcx: { assetId: 'miden:usdc', faucetId: '0x537c15a622074e91188aa894456c52', decimals: 6 } },
    chains: {
      eth: {
        name: 'Ethereum',
        addressKind: 'evm',
        tokens: { ETH: { assetId: 'nep141:eth.omft.near', decimals: 18, miden: ['usdcx'] } }
      }
    }
  });
  const configured = doc({ nearIntents: nearIntents('https://one-click.example') });
  const local = { ...doc({ nearIntents: nearIntents('http://127.0.0.1:8550') }), network: 'localnet' };
  const both = { allowLocalHttp: true, allowOneClickLocalE2E: true };

  it('rejects a mainnet LAN URL and a mainnet localhost URL outside the hermetic gate', () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      MODE_ENV: 'development',
      MIDEN_E2E_TEST: 'false'
    });
    try {
      const mainnet = { ...local, network: 'mainnet' };
      expect(parseBridgeConfig(mainnet, 'mainnet')).toBeNull();
      const lanConfig = { ...mainnet, nearIntents: nearIntents('http://192.168.29.144:8787') };
      expect(parseBridgeConfig(lanConfig, 'mainnet')).toBeNull();
      const localhostConfig = { ...mainnet, nearIntents: nearIntents('http://localhost:8787') };
      expect(parseBridgeConfig(localhostConfig, 'mainnet')).toBeNull();
    } finally {
      env.restore();
    }
  });

  it('hides NEAR Intents outside mainnet unless the explicit local E2E option is enabled', () => {
    expect(parseBridgeConfig(configured, 'testnet')?.nearIntents).toBeUndefined();
    expect(parseBridgeConfig(local, 'localnet')?.nearIntents).toBeUndefined();
    expect(parseBridgeConfig(local, 'localnet', both)?.nearIntents).toMatchObject({
      serviceUrl: 'http://127.0.0.1:8550'
    });
  });

  it('does not allow the local E2E option to enable NEAR Intents on testnet or another network', () => {
    expect(parseBridgeConfig(configured, 'testnet', { allowOneClickLocalE2E: true })?.nearIntents).toBeUndefined();
    expect(
      parseBridgeConfig({ ...configured, network: 'devnet' }, 'devnet', { allowOneClickLocalE2E: true })?.nearIntents
    ).toBeUndefined();
  });

  it('allows loopback HTTP for NEAR Intents only when both local E2E allowances are enabled', () => {
    expect(parseBridgeConfig(local, 'localnet', { allowLocalHttp: true })?.nearIntents).toBeUndefined();
    expect(parseBridgeConfig(local, 'localnet', { allowOneClickLocalE2E: true })).toBeNull();
    expect(parseBridgeConfig(local, 'localnet', both)?.nearIntents).toMatchObject({
      serviceUrl: 'http://127.0.0.1:8550'
    });
    expect(parseBridgeConfig({ ...local, network: 'mainnet' }, 'mainnet', both)).toBeNull();
    expect(
      parseBridgeConfig({ ...local, nearIntents: nearIntents('https://one-click.example') }, 'localnet', both)
    ).toBeNull();
  });
});

describe('the AggLayer deposit tokens', () => {
  const agglayerRoute = (body: ReturnType<typeof parseBridgeConfig>) =>
    body?.supportedEvmChains.sepolia?.bridges.agglayer;

  it('reads the listed tokens, addresses lowercase, and the Blockscout root without its trailing slash', () => {
    const parsed = parseBridgeConfig(
      withSection('agglayer', {
        tokens: {
          USDC: { contractAddress: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69' },
          WBTC: { contractAddress: '0x21472DF1B5d2b673F6444B41258C6460294a2C06' }
        },
        tokenApiUrl: 'https://eth-sepolia.blockscout.com/api/v2/'
      }),
      'testnet'
    );
    expect(agglayerRoute(parsed)).toMatchObject({
      tokens: {
        USDC: { contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69' },
        WBTC: { contractAddress: '0x21472df1b5d2b673f6444b41258c6460294a2c06' }
      },
      tokenApiUrl: 'https://eth-sepolia.blockscout.com/api/v2'
    });
  });

  it('leaves both out when the document names none', () => {
    const route = agglayerRoute(parseBridgeConfig(doc(), 'testnet'));
    expect(route).not.toHaveProperty('tokens');
    expect(route).not.toHaveProperty('tokenApiUrl');
  });

  it.each<[string, Record<string, ConfigValue>]>([
    ['a list instead of a map', { tokens: [] }],
    ['a lower-case symbol', { tokens: { usdc: { contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69' } } }],
    ['a short address', { tokens: { USDC: { contractAddress: '0x1' } } }],
    [
      'one address twice',
      {
        tokens: {
          USDC: { contractAddress: '0x2bb4ffd7e2c6d432b697554efd77fa13bdbefd69' },
          USDT: { contractAddress: '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69' }
        }
      }
    ],
    ['an http Blockscout root', { tokenApiUrl: 'http://eth-sepolia.blockscout.com/api/v2' }],
    ['a Blockscout root with a query', { tokenApiUrl: 'https://eth-sepolia.blockscout.com/api/v2?x=1' }]
  ])('rejects %s', (_label, fields) => {
    expect(parseBridgeConfig(withSection('agglayer', fields), 'testnet')).toBeNull();
  });
});

describe('geo place rules', () => {
  it('keeps yes answers for earn and swap, and drops a no, an unknown phrase, and an unknown feature', () => {
    const parsed = parseBridgeConfig(
      doc({
        geo: {
          earn: { 'block NY state': 'yes', 'block UK': 'yes', 'block US-CA': 'no', 'block Narnia': 'yes' },
          swap: { 'block DE': 'yes' },
          bridgeIn: { 'block UK': 'yes' }
        }
      }),
      'testnet'
    );
    expect(parsed?.geo).toEqual({
      earn: [{ country: 'US', region: 'NY' }, { country: 'GB' }],
      swap: [{ country: 'DE' }]
    });
  });

  it('omits the section when the document names none', () => {
    expect(parseBridgeConfig(doc(), 'testnet')?.geo).toBeUndefined();
  });
});

describe('updates.hardBreakpoints', () => {
  it('omits updates when absent or when hardBreakpoints is omitted', () => {
    expect(parseBridgeConfig(doc(), 'testnet')?.updates).toBeUndefined();
    expect(parseBridgeConfig(doc({ updates: {} }), 'testnet')?.updates).toBeUndefined();
  });

  it('accepts an empty hardBreakpoints list and deduplicates repeated entries', () => {
    expect(parseBridgeConfig(doc({ updates: { hardBreakpoints: [] } }), 'testnet')?.updates).toEqual({
      hardBreakpoints: []
    });
    expect(
      parseBridgeConfig(doc({ updates: { hardBreakpoints: ['1.18.0', '1.19.2', '1.18.0'] } }), 'testnet')?.updates
    ).toEqual({
      hardBreakpoints: ['1.18.0', '1.19.2']
    });
  });

  it.each<[string, ConfigValue]>([
    ['a non-object updates section', '1.18.0'],
    ['an array updates section', ['1.18.0']],
    ['a non-array hardBreakpoints field', { hardBreakpoints: '1.18.0' }],
    ['a non-string entry in hardBreakpoints', { hardBreakpoints: [123] }],
    ['an invalid semver entry', { hardBreakpoints: ['not-a-version'] }],
    ['a prerelease semver entry', { hardBreakpoints: ['1.18.0-rc.1'] }],
    ['a v-prefixed version entry', { hardBreakpoints: ['v1.18.0'] }],
    ['a leading-zero version entry', { hardBreakpoints: ['01.18.0'] }],
    [
      'more entries than MAX_HARD_UPDATE_BREAKPOINTS allows',
      { hardBreakpoints: Array.from({ length: MAX_HARD_UPDATE_BREAKPOINTS + 1 }, (_, i) => `1.0.${i}`) }
    ]
  ])('rejects %s', (_label, updates) => {
    expect(parseBridgeConfig(doc({ updates }), 'testnet')).toBeNull();
  });
});

describe('perps config section', () => {
  const validCctp = {
    chainId: 42161,
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    tokenMessengerWithFees: '0x1111111111111111111111111111111111111111',
    cctpForwarder: '0x2222222222222222222222222222222222222222',
    bridge2: '0x3333333333333333333333333333333333333333',
    hyperEvmDomain: 19,
    relay: {
      baseUrl: 'https://relay.example',
      executor: '0x4444444444444444444444444444444444444444',
      calibur: {
        address: '0x5555555555555555555555555555555555555555',
        runtimeHash: `0x${'aa'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1'
      },
      maxFee: { l1: '5.00', l2: '0.50' }
    }
  };

  const validPerps = {
    apiUrl: 'https://api.hyperliquid.xyz',
    wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
    isTestnet: false,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 0,
    maxLeverage: 40,
    termsVersion: '2026-12-07',
    funding: {
      cctp: validCctp,
      nearIntents: {
        serviceUrl: 'https://1click.chaindefuser.com/v0',
        spotUsdcTokenId: '0x6d1e7cde53ba9467b783cb7c530ce054',
        midenAssets: {
          usdcx: { assetId: 'miden:usdc', faucetId: `0x${'ab'.repeat(15)}`, decimals: 6 }
        },
        chains: {
          hypercore: {
            name: 'HyperCore',
            addressKind: 'evm',
            tokens: { USDC: { assetId: 'nep141:hypercore-usdc', decimals: 6, miden: ['usdcx'] } }
          }
        }
      }
    }
  };

  it.each([
    ['omitted funding', {}],
    ['empty funding', { funding: {} }]
  ])('applies Perps defaults with %s', (_label, overrides) => {
    const { apiUrl, wsBaseUrl, termsVersion } = validPerps;
    const parsed = parseBridgeConfig(
      doc({
        features: { earn: true, perps: true },
        perps: { apiUrl, wsBaseUrl, termsVersion, ...overrides }
      }),
      'testnet'
    );

    expect(parsed?.perps).toEqual({
      apiUrl,
      wsBaseUrl,
      termsVersion,
      isTestnet: false,
      platforms: { ios: true, android: true, extension: true, desktop: true },
      maxBuilderFeeBps: 0,
      maxLeverage: 40
    });
  });

  it('keeps older NEAR-only Perps configuration without a Spot USDC token ID', () => {
    const { serviceUrl, chains, midenAssets } = validPerps.funding.nearIntents;
    const parsed = parseBridgeConfig(
      doc({
        network: 'mainnet',
        features: { earn: true, perps: true },
        perps: { ...validPerps, funding: { nearIntents: { serviceUrl, chains, midenAssets } } }
      }),
      'mainnet'
    );

    expect(parsed?.perps?.funding).toEqual({
      nearIntents: {
        serviceUrl,
        chains: [expect.objectContaining({ id: 'hypercore' })],
        midenAssets: [{ id: 'usdcx', ...midenAssets.usdcx }]
      }
    });
  });

  it('reads the configured Perps builder fee and address', () => {
    const builderAddress = '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const parsed = parseBridgeConfig(
      doc({
        features: { earn: true, perps: true },
        perps: { ...validPerps, maxBuilderFeeBps: 100, builderAddress }
      }),
      'testnet'
    );

    expect(parsed?.perps).toMatchObject({ maxBuilderFeeBps: 100, builderAddress: builderAddress.toLowerCase() });
  });

  it.each([
    ['leverage below the minimum', { maxLeverage: 0 }],
    ['leverage above the maximum', { maxLeverage: 101 }],
    ['a builder fee above the maximum', { maxBuilderFeeBps: 101, builderAddress: validCctp.bridge2 }],
    ['a nonpositive CCTP chain ID', { funding: { cctp: { ...validCctp, chainId: 0 } } }],
    ['a WebSocket endpoint given as a number', { wsBaseUrl: 123 }],
    ['a malformed WebSocket endpoint', { wsBaseUrl: 'not a URL' }]
  ])('rejects %s in the Perps section', (_label, overrides) => {
    expect(
      parseBridgeConfig(
        doc({ features: { earn: true, perps: true }, perps: { ...validPerps, ...overrides } }),
        'testnet'
      )
    ).toBeNull();
  });

  it('parses a complete Perps section on mainnet including isolated funding.nearIntents and retains it when features.perps is false (Close-Only)', () => {
    const active = parseBridgeConfig(
      doc({ network: 'mainnet', features: { earn: true, perps: true }, perps: validPerps }),
      'mainnet'
    );
    expect(active?.features.perps).toBe(true);
    expect(active?.perps?.apiUrl).toBe('https://api.hyperliquid.xyz');
    expect(active?.perps?.wsBaseUrl).toBe('wss://api.hyperliquid.xyz/ws');
    expect(active?.perps?.funding?.nearIntents?.chains[0]?.id).toBe('hypercore');
    expect(active?.nearIntents).toBeUndefined();

    const killSwitched = parseBridgeConfig(
      doc({ network: 'mainnet', features: { earn: true, perps: false }, perps: validPerps }),
      'mainnet'
    );
    expect(killSwitched?.features.perps).toBe(false);
    expect(killSwitched?.perps?.apiUrl).toBe('https://api.hyperliquid.xyz');
    expect(killSwitched?.perps?.funding?.cctp?.chainId).toBe(42161);
  });

  it('drops perps.funding.nearIntents on non-mainnet unless local E2E gate is enabled', () => {
    const parsedTestnet = parseBridgeConfig(
      doc({ features: { earn: true, perps: true }, perps: validPerps }),
      'testnet'
    );
    expect(parsedTestnet?.perps?.funding?.nearIntents).toBeUndefined();
    expect(parsedTestnet?.perps?.funding?.cctp?.chainId).toBe(42161);

    const parsedLocalE2e = parseBridgeConfig(
      doc({
        features: { earn: true, perps: true },
        perps: {
          ...validPerps,
          apiUrl: 'http://127.0.0.1:8560',
          wsBaseUrl: 'ws://127.0.0.1:8560/ws',
          funding: {
            ...validPerps.funding,
            nearIntents: { ...validPerps.funding.nearIntents, serviceUrl: 'http://127.0.0.1:8550' }
          }
        }
      }),
      'testnet',
      { allowLocalHttp: true, allowOneClickLocalE2E: true }
    );
    expect(parsedLocalE2e?.perps?.funding?.nearIntents?.serviceUrl).toBe('http://127.0.0.1:8550');
  });

  it('rejects missing perps when enabled, insecure ws:, or non-zero builder fee without builderAddress', () => {
    expect(parseBridgeConfig(doc({ features: { earn: true, perps: true } }), 'testnet')).toBeNull();
    expect(
      parseBridgeConfig(
        doc({
          features: { earn: true, perps: true },
          perps: { ...validPerps, wsBaseUrl: 'ws://api.hyperliquid.xyz/ws' }
        }),
        'testnet'
      )
    ).toBeNull();
    expect(
      parseBridgeConfig(
        doc({
          features: { earn: true, perps: true },
          perps: { ...validPerps, maxBuilderFeeBps: 10 }
        }),
        'testnet'
      )
    ).toBeNull();
    expect(
      parseBridgeConfig(
        doc({
          network: 'mainnet',
          features: { earn: true, perps: true },
          perps: {
            ...validPerps,
            funding: {
              ...validPerps.funding,
              nearIntents: {
                ...validPerps.funding.nearIntents,
                spotUsdcTokenId: 'invalid-token-id'
              }
            }
          }
        }),
        'mainnet'
      )
    ).toBeNull();
  });
});

describe('predictions config section', () => {
  const validCctp = {
    chainId: 42161,
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    tokenMessengerWithFees: '0x1111111111111111111111111111111111111111',
    cctpForwarder: '0x2222222222222222222222222222222222222222',
    bridge2: '0x3333333333333333333333333333333333333333',
    hyperEvmDomain: 19
  };

  const validPredictions = {
    venue: 'hyperliquid-hip4',
    apiUrl: 'https://api.hyperliquid.xyz',
    wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
    isTestnet: false,
    platforms: { ios: true, android: true, extension: true, desktop: true },
    maxBuilderFeeBps: 0,
    minOrderNotionalUsd: 10,
    termsVersion: '2026-12-08',
    funding: {
      cctp: validCctp,
      nearIntents: {
        serviceUrl: 'https://1click.chaindefuser.com/v0',
        spotUsdcTokenId: '0x6D1E7CDE53BA9467B783CB7C530CE054',
        midenAssets: {
          usdcx: { assetId: 'miden:usdc', faucetId: `0x${'ab'.repeat(15)}`, decimals: 6 }
        },
        chains: {
          hypercore: {
            name: 'HyperCore',
            addressKind: 'evm',
            tokens: { USDC: { assetId: 'nep141:hypercore-usdc', decimals: 6, miden: ['usdcx'] } }
          }
        }
      }
    }
  };

  it('parses a complete Predictions section, normalizes spotUsdcTokenId to lowercase, and retains when disabled (Close-Only)', () => {
    const active = parseBridgeConfig(
      doc({ network: 'mainnet', features: { earn: true, predictions: true }, predictions: validPredictions }),
      'mainnet'
    );
    expect(active?.features.predictions).toBe(true);
    expect(active?.predictions?.venue).toBe('hyperliquid-hip4');
    expect(active?.predictions?.minOrderNotionalUsd).toBe(10);
    expect(active?.predictions?.funding?.nearIntents?.spotUsdcTokenId).toBe('0x6d1e7cde53ba9467b783cb7c530ce054');

    const killSwitched = parseBridgeConfig(
      doc({ network: 'mainnet', features: { earn: true, predictions: false }, predictions: validPredictions }),
      'mainnet'
    );
    expect(killSwitched?.features.predictions).toBe(false);
    expect(killSwitched?.predictions?.apiUrl).toBe('https://api.hyperliquid.xyz');
  });

  it('rejects missing spotUsdcTokenId on predictions.funding.nearIntents, out-of-bounds minOrderNotionalUsd, or unknown venue', () => {
    const missingSpotToken = {
      ...validPredictions,
      funding: {
        ...validPredictions.funding,
        nearIntents: {
          serviceUrl: 'https://1click.chaindefuser.com/v0',
          midenAssets: validPredictions.funding.nearIntents.midenAssets,
          chains: validPredictions.funding.nearIntents.chains
        }
      }
    };
    expect(
      parseBridgeConfig(
        doc({ network: 'mainnet', features: { earn: true, predictions: true }, predictions: missingSpotToken }),
        'mainnet'
      )
    ).toBeNull();
    expect(
      parseBridgeConfig(
        doc({
          features: { earn: true, predictions: true },
          predictions: { ...validPredictions, minOrderNotionalUsd: 0.5 }
        }),
        'testnet'
      )
    ).toBeNull();
    expect(
      parseBridgeConfig(
        doc({ features: { earn: true, predictions: true }, predictions: { ...validPredictions, venue: 'unknown' } }),
        'testnet'
      )
    ).toBeNull();
    expect(
      parseBridgeConfig(
        doc({ features: { earn: true, predictions: true }, predictions: { ...validPredictions, venue: 'polymarket' } }),
        'testnet'
      )
    ).toBeNull();
  });

  it('defaults omitted Predictions options while honoring an explicit platform switch', () => {
    const predictions = {
      apiUrl: validPredictions.apiUrl,
      wsBaseUrl: validPredictions.wsBaseUrl,
      isTestnet: false,
      maxBuilderFeeBps: 0,
      termsVersion: validPredictions.termsVersion,
      platforms: { ios: false }
    };
    const parsed = parseBridgeConfig(
      doc({ network: 'mainnet', features: { earn: true, predictions: true }, predictions }),
      'mainnet'
    );
    expect(parsed?.predictions).toEqual({
      ...predictions,
      venue: 'hyperliquid-hip4',
      minOrderNotionalUsd: 10,
      platforms: { ios: false, android: true, extension: true, desktop: true }
    });
  });

  it.each([1, 1000])('preserves the %s USD Predictions limit with CCTP as the only funding rail', min => {
    const parsed = parseBridgeConfig(
      doc({
        network: 'mainnet',
        features: { earn: true, predictions: true },
        predictions: { ...validPredictions, minOrderNotionalUsd: min, funding: { cctp: validCctp } }
      }),
      'mainnet'
    );
    expect(parsed?.predictions?.minOrderNotionalUsd).toBe(min);
    expect(parsed?.predictions?.funding).toEqual({ cctp: validCctp });
  });

  it('requires a Predictions section only when the feature is enabled', () => {
    expect(
      parseBridgeConfig(doc({ network: 'mainnet', features: { earn: true, predictions: true } }), 'mainnet')
    ).toBeNull();
    expect(
      parseBridgeConfig(doc({ network: 'mainnet', features: { earn: true, predictions: false } }), 'mainnet')?.features
        .predictions
    ).toBe(false);
  });
});

describe('the Borrow markets', () => {
  const MARKET = {
    id: 'aave-sepolia-eth',
    name: 'Aave V3',
    protocol: 'aave-v3',
    chainId: 11155111,
    pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
    collateral: { symbol: 'ETH', contractAddress: '0x4200000000000000000000000000000000000006' },
    loan: { symbol: 'USDC', contractAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' },
    swapRouter: '0x2626664c2603336E57B271c5C0b26F421741e481'
  };
  const ZERO = '0x0000000000000000000000000000000000000000';
  const withMarkets = (markets: ConfigValue, borrow: ConfigValue = true) =>
    doc({ features: { earn: true, borrow }, borrow: { markets } });
  const withMarket = (fields: Record<string, ConfigValue>) => withMarkets([{ ...MARKET, ...fields }]);
  const without = (field: string) =>
    withMarkets([Object.fromEntries(Object.entries(MARKET).filter(([key]) => key !== field))]);
  const marketsOf = (body: ConfigValue) => parseBridgeConfig(body, 'testnet')?.borrow?.markets;

  it('reads a market with lowercase addresses, and takes new loans by default', () => {
    expect(marketsOf(withMarkets([MARKET]))).toStrictEqual([
      {
        ...MARKET,
        pool: MARKET.pool.toLowerCase(),
        loan: { symbol: 'USDC', contractAddress: MARKET.loan.contractAddress.toLowerCase() },
        swapRouter: MARKET.swapRouter.toLowerCase(),
        borrowEnabled: true
      }
    ]);
  });

  it('keeps the document order, the stop of new loans and the logo', () => {
    const second = { ...MARKET, id: 'second', borrowEnabled: false, logo: 'icons/aave.svg' };
    const markets = marketsOf(withMarkets([second, MARKET]));
    expect(markets?.map(({ id, borrowEnabled, logo }) => [id, borrowEnabled, logo])).toEqual([
      ['second', false, 'icons/aave.svg'],
      ['aave-sepolia-eth', true, undefined]
    ]);
    expect(markets?.[1]).not.toHaveProperty('logo');
  });

  // An open loan needs its market after the document stops new loans.
  it('keeps the section while the switch is off or absent', () => {
    expect(marketsOf(withMarkets([MARKET], false))).toHaveLength(1);
    expect(marketsOf(doc({ borrow: { markets: [MARKET] } }))).toHaveLength(1);
  });

  describe('the relay of the loans', () => {
    const RELAY = {
      baseUrl: 'https://relay.test',
      executor: '0x79290A956E764884E887030F38191FBE2D4FA9BC',
      calibur: {
        address: '0x000000009B1D0AF20D8C6D0A44E162D11F9B8F00',
        runtimeHash: `0x${'ab'.repeat(32)}`,
        domainName: 'Calibur',
        domainVersion: '1.0.0'
      },
      maxFee: { l1: '1.00' }
    };
    const withRelay = (relay: ConfigValue, features: Record<string, ConfigValue> = {}) =>
      parseBridgeConfig(
        doc({ features: { earn: true, ...features }, borrow: { markets: [MARKET], relay } }),
        'testnet'
      );

    it.each([
      ['both switches off', { borrow: false, relayDeposit: false }],
      ['both switches absent', {}],
      ['only Borrow on', { borrow: true, relayDeposit: false }]
    ])('reads it with %s, as the deposit relay is read', (_name, features) => {
      const config = withRelay(RELAY, features);
      expect(config?.relay).toBeUndefined();
      expect(config?.borrow?.relay).toStrictEqual({
        baseUrl: 'https://relay.test',
        executor: RELAY.executor.toLowerCase(),
        calibur: { ...RELAY.calibur, address: RELAY.calibur.address.toLowerCase() },
        maxFee: { l1: 1_000_000, l2: 50_000 }
      });
    });

    it('is optional', () => {
      expect(parseBridgeConfig(withMarkets([MARKET]), 'testnet')?.borrow).not.toHaveProperty('relay');
    });

    it.each<[string, ConfigValue]>([
      ['a relay that is not a record', 'https://relay.test'],
      ['null', null],
      ['an http address', { ...RELAY, baseUrl: 'http://relay.test' }],
      ['a zero executor', { ...RELAY, executor: ZERO }],
      ['a short runtime hash', { ...RELAY, calibur: { ...RELAY.calibur, runtimeHash: '0xab' } }],
      ['a fee limit that is not text', { ...RELAY, maxFee: { l1: 1 } }]
    ])('rejects the document for %s', (_name, relay) => {
      expect(withRelay(relay)).toBeNull();
    });
  });

  it('needs the section only while the switch is on', () => {
    const off = parseBridgeConfig(doc(), 'testnet');
    expect(off).not.toBeNull();
    expect(off).not.toHaveProperty('borrow');
    expect(off?.features).not.toHaveProperty('borrow');
    expect(parseBridgeConfig(doc({ features: { earn: true, borrow: false } }), 'testnet')?.features.borrow).toBe(false);
    expect(parseBridgeConfig(doc({ features: { earn: true, borrow: true } }), 'testnet')).toBeNull();
  });

  it('leaves out only a market of a protocol that this build does not know', () => {
    const future = { id: 'future', protocol: 'morpho-blue' };
    expect(marketsOf(withMarkets([future, MARKET]))?.map(market => market.id)).toEqual(['aave-sepolia-eth']);
    expect(marketsOf(withMarkets([future]))).toEqual([]);
  });

  it.each<[string, ConfigValue]>([
    ['a switch that is not a boolean', withMarkets([MARKET], 'true')],
    ['a section that is not a record', doc({ borrow: [MARKET] })],
    ['a section with no markets', doc({ borrow: {} })],
    ['an empty list', withMarkets([])],
    ['a market that is not a record', withMarkets(['aave'])],
    ['two markets with one id', withMarkets([MARKET, MARKET])],
    ['a protocol that is not text', withMarket({ protocol: 3 })],
    ['no protocol', without('protocol')],
    ['an id with capitals', withMarket({ id: 'Aave' })],
    ['no id', without('id')],
    ['an empty name', withMarket({ name: '' })],
    ['a name of 65 characters', withMarket({ name: 'n'.repeat(65) })],
    ['a chain that the document does not list', withMarket({ chainId: 8453 })],
    ['a chain as text', withMarket({ chainId: '11155111' })],
    ['no pool', without('pool')],
    ['a short pool', withMarket({ pool: '0x1234' })],
    ['a zero pool', withMarket({ pool: ZERO })],
    ['a zero router', withMarket({ swapRouter: ZERO })],
    ['no router', without('swapRouter')],
    [
      'the native coin as the collateral contract',
      withMarket({ collateral: { symbol: 'ETH', contractAddress: ZERO } })
    ],
    ['a zero loan token', withMarket({ loan: { symbol: 'USDC', contractAddress: ZERO } })],
    ['a symbol in lowercase', withMarket({ loan: { ...MARKET.loan, symbol: 'usdc' } })],
    ['no collateral', without('collateral')],
    ['a borrowEnabled that is not a boolean', withMarket({ borrowEnabled: 1 })],
    ['a logo outside icons/', withMarket({ logo: 'https://evil.test/aave.svg' })]
  ])('refuses the document for %s', (_label, body) => {
    expect(parseBridgeConfig(body, 'testnet')).toBeNull();
  });
});

describe('features.burnerShield', () => {
  it('omits burnerShield when absent, preserves booleans, and rejects non-booleans', () => {
    const omitted = parseBridgeConfig(doc({ features: { earn: true } }), 'testnet');
    expect(omitted).not.toBeNull();
    expect(omitted?.features.burnerShield).toBeUndefined();
    expect(
      parseBridgeConfig(doc({ features: { earn: true, burnerShield: false } }), 'testnet')?.features.burnerShield
    ).toBe(false);
    expect(
      parseBridgeConfig(doc({ features: { earn: true, burnerShield: true } }), 'testnet')?.features.burnerShield
    ).toBe(true);
    expect(parseBridgeConfig(doc({ features: { earn: true, burnerShield: 'true' } }), 'testnet')).toBeNull();
  });
});
