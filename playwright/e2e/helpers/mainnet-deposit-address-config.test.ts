/** @jest-environment node */
import { caliburPinOf, readWranglerConfig } from './local-evm-relay';
import {
  MAINNET_RELAY_CALIBUR,
  overlayMainnetDepositAddressConfig,
  readMainnetRelayGate
} from './mainnet-deposit-address-config';
import { DEFAULT_RELAY_MAX_FEE, parseBridgeConfig } from '../../../src/lib/remote-config/schema';

const EXECUTOR = '0x1111111111111111111111111111111111111111';
const RECIPIENT = '0x2222222222222222222222222222222222222222';

/** A short copy of the published mainnet document (version 24), with the routes that the job uses. */
const published = () => ({
  network: 'mainnet',
  version: 24,
  features: { earn: false, nearIntents: false, fastBridge: true, bridgeIn: true, bridgeOut: true },
  'bridge-providers': {
    epoch: {
      allocatorUrl: 'https://mainnet-api.epochprotocol.xyz',
      positionsUrl: 'https://positions-mainnet.epochprotocol.xyz'
    },
    agglayer: { indexerUrl: 'https://bridge-cedar-miden.eu-north-3.gateway.fm/api' },
    usdcx: {
      midenDomain: 10007,
      attestationUrl: 'https://xreserve-api.circle.com',
      irisUrl: 'https://iris-api.circle.com'
    }
  },
  supportedEvmChains: {
    ethereum: {
      chainId: 1,
      bridges: {
        agglayer: {
          depositEnabled: true,
          withdrawalEnabled: true,
          contractAddress: '0x2a3dd3eb832af982ec71669e178424b10dca2ede',
          midenBridgeId: '0x69980662db6f43915a1f4750adabd3'
        }
      }
    },
    base: {
      chainId: 8453,
      bridges: {
        epoch: {
          depositEnabled: true,
          withdrawalEnabled: true,
          tokens: { USDC: { contractAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', midenSymbol: 'USDCX' } }
        }
      }
    }
  }
});

describe('readMainnetRelayGate', () => {
  it('reads the base URL and the executor, and the fee recipient when it is set', () => {
    expect(
      readMainnetRelayGate({
        E2E_MAINNET_RELAY_BASE_URL: ' https://relay.example.org/api ',
        E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR.toUpperCase().replace('0X', '0x'),
        E2E_MAINNET_RELAY_FEE_RECIPIENT: ''
      })
    ).toEqual({ baseUrl: 'https://relay.example.org/api', executor: EXECUTOR });
    expect(
      readMainnetRelayGate({
        E2E_MAINNET_RELAY_BASE_URL: 'https://relay.example.org',
        E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR,
        E2E_MAINNET_RELAY_FEE_RECIPIENT: RECIPIENT
      })
    ).toEqual({ baseUrl: 'https://relay.example.org', executor: EXECUTOR, feeRecipient: RECIPIENT });
  });

  it.each([
    ['no base URL', { E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR }],
    [
      'an http base URL',
      { E2E_MAINNET_RELAY_BASE_URL: 'http://relay.example.org', E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR }
    ],
    [
      'a trailing slash',
      { E2E_MAINNET_RELAY_BASE_URL: 'https://relay.example.org/', E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR }
    ],
    ['a query', { E2E_MAINNET_RELAY_BASE_URL: 'https://relay.example.org?a=1', E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR }],
    [
      'credentials',
      { E2E_MAINNET_RELAY_BASE_URL: 'https://a:b@relay.example.org', E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR }
    ],
    ['no executor', { E2E_MAINNET_RELAY_BASE_URL: 'https://relay.example.org' }],
    [
      'the zero executor',
      { E2E_MAINNET_RELAY_BASE_URL: 'https://relay.example.org', E2E_MAINNET_RELAY_EXECUTOR: `0x${'0'.repeat(40)}` }
    ],
    [
      'a bad fee recipient',
      {
        E2E_MAINNET_RELAY_BASE_URL: 'https://relay.example.org',
        E2E_MAINNET_RELAY_EXECUTOR: EXECUTOR,
        E2E_MAINNET_RELAY_FEE_RECIPIENT: '0x12'
      }
    ]
  ])('refuses %s', (_name, env) => {
    expect(() => readMainnetRelayGate(env)).toThrow();
  });
});

describe('MAINNET_RELAY_CALIBUR', () => {
  it('is the Calibur pin of the committed services/evm-relay/wrangler.jsonc', () => {
    // The overlay serves this copy to the wallet; a pin change in wrangler.jsonc must fail here, not on a funded leg.
    expect(MAINNET_RELAY_CALIBUR).toEqual(caliburPinOf(readWranglerConfig()));
  });
});

describe('overlayMainnetDepositAddressConfig', () => {
  it('gives a document that the wallet parses with the relay on and the deposit-address form as the default', () => {
    const source = published();
    const overlay = overlayMainnetDepositAddressConfig(source, {
      baseUrl: 'https://relay.example.org',
      executor: EXECUTOR,
      feeRecipient: RECIPIENT
    });
    const parsed = parseBridgeConfig(overlay, 'mainnet');
    expect(parsed).not.toBeNull();
    expect(parsed?.features.relayDeposit).toBe(true);
    expect(parsed?.relay).toEqual({
      baseUrl: 'https://relay.example.org',
      executor: EXECUTOR,
      calibur: MAINNET_RELAY_CALIBUR,
      maxFee: DEFAULT_RELAY_MAX_FEE,
      feeRecipient: RECIPIENT
    });
    expect(parsed?.deposit).toEqual({ defaultMode: 'deposit-address', userSelectable: false });
    // The routes of the published document stay.
    expect(Object.keys(parsed?.supportedEvmChains ?? {}).sort()).toEqual(['base', 'ethereum']);
    // The input is not changed.
    expect(source).toEqual(published());
  });

  it('leaves out the fee recipient when the variables do not name one', () => {
    const overlay = overlayMainnetDepositAddressConfig(published(), {
      baseUrl: 'https://relay.example.org',
      executor: EXECUTOR
    });
    expect(parseBridgeConfig(overlay, 'mainnet')?.relay?.feeRecipient).toBeUndefined();
  });

  it('replaces a relay section of the published document with the job values', () => {
    const overlay = overlayMainnetDepositAddressConfig(
      {
        ...published(),
        features: { ...published().features, relayDeposit: true },
        relay: { baseUrl: 'https://other.example.org', executor: RECIPIENT, calibur: MAINNET_RELAY_CALIBUR },
        deposit: { defaultMode: 'connect-wallet', userSelectable: true }
      },
      { baseUrl: 'https://relay.example.org', executor: EXECUTOR }
    );
    const parsed = parseBridgeConfig(overlay, 'mainnet');
    expect(parsed?.relay?.baseUrl).toBe('https://relay.example.org');
    expect(parsed?.relay?.executor).toBe(EXECUTOR);
    expect(parsed?.deposit).toEqual({ defaultMode: 'deposit-address', userSelectable: false });
  });

  it.each([
    ['a testnet document', { ...published(), network: 'testnet' }],
    ['a document with no version', { ...published(), version: undefined }],
    ['a document with no features', { ...published(), features: undefined }],
    ['a list', []]
  ])('refuses %s', (_name, document) => {
    expect(() =>
      overlayMainnetDepositAddressConfig(document, { baseUrl: 'https://relay.example.org', executor: EXECUTOR })
    ).toThrow();
  });
});
