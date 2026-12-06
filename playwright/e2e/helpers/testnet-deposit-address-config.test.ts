/**
 * @jest-environment node
 */
import { encodeAbiParameters, encodeEventTopics, erc20Abi, type Hex, zeroAddress } from 'viem';

import { testnetBridgeInDocument } from './fake-bridge-config';
import {
  aggLayerBridgeEvents,
  aggLayerDestinationOf,
  checkedTestnetDocument,
  type DepositDocumentPlan,
  midenAccountIdHex,
  overlayTestnetDepositAddressConfig,
  publishedTestnetVersion,
  RELAY_DOCUMENT_BASE_URL,
  sepoliaAggLayerRoute,
  sepoliaEpochRoute,
  suiteKeyOf,
  type TestnetRelayValues
} from './testnet-deposit-address-config';
import { AGGLAYER_BRIDGE_ABI } from '../../../src/lib/agglayer/constant';

/** A testnet document that the wallet parser accepts, with a Sepolia AggLayer route, as the published one has. */
function publishedStandIn(): unknown {
  const document = testnetBridgeInDocument({
    network: 'testnet',
    version: 19,
    agglayer: {
      midenBridge: '0x187cabbc404359d16be94954ca9879',
      indexerUrl: 'https://miden-testnet-bridge.dev.eu-north-3.gateway.fm/api'
    },
    epoch: { midenUsdcFaucet: '0x537c15a622074e91188aa894456c52' }
  });
  return JSON.parse(JSON.stringify(document));
}

const RELAY: TestnetRelayValues = {
  executor: '0x00000000000000000000000000000000000E4EC1',
  calibur: {
    address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
    runtimeHash: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  }
};

const ON: DepositDocumentPlan = { relay: true, deposit: { defaultMode: 'deposit-address', userSelectable: false } };

describe('the testnet document overlay', () => {
  it('adds the relay and deposit sections, turns the relay switch on, and passes the wallet parser', () => {
    const published = publishedStandIn();
    const document = overlayTestnetDepositAddressConfig(published, ON, RELAY, 20);
    const config = checkedTestnetDocument(document, ON);
    expect(config.version).toBe(20);
    expect(config.features.relayDeposit).toBe(true);
    expect(config.relay).toMatchObject({
      baseUrl: RELAY_DOCUMENT_BASE_URL,
      executor: '0x00000000000000000000000000000000000e4ec1',
      calibur: RELAY.calibur,
      maxFee: { l1: 1_000_000, l2: 50_000 }
    });
    expect(config.relay?.feeRecipient).toBeUndefined();
    expect(config.deposit).toEqual(ON.deposit);
    expect(published).toEqual(publishedStandIn());
  });

  it('turns the relay off and removes the sections that the plan does not give', () => {
    const plan: DepositDocumentPlan = {
      relay: false,
      deposit: { defaultMode: 'deposit-address', userSelectable: false }
    };
    const withSections = overlayTestnetDepositAddressConfig(publishedStandIn(), ON, RELAY, 20);
    const document = overlayTestnetDepositAddressConfig(withSections, plan, RELAY, 21);
    const config = checkedTestnetDocument(document, plan);
    expect(config.relay).toBeUndefined();
    expect(config.features.relayDeposit).toBe(false);
    const bare = overlayTestnetDepositAddressConfig(withSections, { relay: true }, RELAY, 22);
    expect(checkedTestnetDocument(bare, { relay: true }).deposit).toBeUndefined();
  });

  it('turns the mainnet countdown off, as the prelaunch mode of the eligibility fixture does', () => {
    const published = {
      network: 'testnet',
      version: 3,
      features: {},
      mainnetCountdown: { enabled: true, launchAt: 1 }
    };
    const document = overlayTestnetDepositAddressConfig(published, { relay: false }, RELAY, 4);
    expect(document.mainnetCountdown).toEqual({ enabled: false, launchAt: 1 });
    expect(published.mainnetCountdown.enabled).toBe(true);
    expect(overlayTestnetDepositAddressConfig(publishedStandIn(), ON, RELAY, 20).mainnetCountdown).toBeUndefined();
  });

  it('refuses a document that is not a versioned testnet document', () => {
    expect(() => publishedTestnetVersion({ network: 'mainnet', version: 3, features: {} })).toThrow('testnet');
    expect(() => publishedTestnetVersion({ network: 'testnet', features: {} })).toThrow('versioned');
    expect(publishedTestnetVersion(publishedStandIn())).toBe(19);
  });

  it('refuses a parsed document whose sections differ from the plan', () => {
    const document = overlayTestnetDepositAddressConfig(publishedStandIn(), ON, RELAY, 20);
    expect(() => checkedTestnetDocument(document, { relay: false, deposit: ON.deposit })).toThrow('relay section');
    expect(() => checkedTestnetDocument(document, { relay: true })).toThrow('deposit section');
  });

  it('reads the Sepolia AggLayer route', () => {
    const config = checkedTestnetDocument(overlayTestnetDepositAddressConfig(publishedStandIn(), ON, RELAY, 20), ON);
    expect(sepoliaAggLayerRoute(config).midenBridgeId).toBe('0x187cabbc404359d16be94954ca9879');
  });

  it('reads the USDC of the Sepolia Epoch route', () => {
    const config = checkedTestnetDocument(overlayTestnetDepositAddressConfig(publishedStandIn(), ON, RELAY, 20), ON);
    const expected = config.supportedEvmChains.sepolia?.bridges.epoch?.tokens.USDC?.contractAddress;
    expect(expected).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(sepoliaEpochRoute(config).tokenAddress).toBe(expected);
  });
});

describe('the suite key', () => {
  const KEY = `0x${'ab'.repeat(32)}`;

  it('reads a key with or without 0x, and an empty variable as no key', () => {
    expect(suiteKeyOf(KEY)).toBe(KEY);
    expect(suiteKeyOf(` ${KEY.slice(2).toUpperCase()}\n`)).toBe(KEY);
    expect(suiteKeyOf(undefined)).toBeNull();
    expect(suiteKeyOf('  ')).toBeNull();
  });

  it('refuses a value that is not a 32-byte key, and the error does not show the value', () => {
    const value = `0x${'cd'.repeat(31)}`;
    expect(() => suiteKeyOf(value)).toThrow('E2E_TESTNET_RELAY_EVM_KEY is not a 32-byte hex key');
    let message = '';
    try {
      suiteKeyOf(value);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toContain('cdcd');
  });

  it('says what is wrong with the value: its length, an address, or characters that are not hex', () => {
    expect(() => suiteKeyOf(`0x${'cd'.repeat(31)}`)).toThrow('it has 62 hex digits; a private key has 64');
    expect(() => suiteKeyOf(`0x${'cd'.repeat(20)}`)).toThrow('which is the length of an address');
    expect(() => suiteKeyOf(`"0x${'cd'.repeat(32)}"`)).toThrow('characters that are not hex digits');
    expect(() => suiteKeyOf('<a Sepolia test key>')).toThrow('characters that are not hex digits');
  });
});

describe('the AggLayer destination of a Miden account', () => {
  // The vector of src/lib/remote-config/derive.registry.test.ts: the live testnet bridge-in sender and its id.
  const ADDRESS = 'mtst1aq9nwte8xh3nayfpdkv4hu5mjy90arem_qr7qqq9wr6w';

  it('decodes the account id of a bech32m address, with or without its routing suffix', () => {
    expect(midenAccountIdHex(ADDRESS)).toBe('0x0b372f2735e33e91216d995bf29b91');
    expect(midenAccountIdHex(ADDRESS.split('_')[0] ?? '')).toBe('0x0b372f2735e33e91216d995bf29b91');
  });

  it('pads the id as midenAddrToEvmAddr does', () => {
    expect(aggLayerDestinationOf(ADDRESS)).toBe('0x000000000b372f2735e33e91216d995bf29b9100');
  });

  it('reads the BridgeEvent of the bridge contract and skips other logs', () => {
    const bridge = '0x528e26b25a34a4a5d0dbda1d57d318153d2ed582';
    const destination = aggLayerDestinationOf(ADDRESS);
    const data = encodeAbiParameters(
      [
        { type: 'uint8' },
        { type: 'uint32' },
        { type: 'address' },
        { type: 'uint32' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'bytes' },
        { type: 'uint32' }
      ],
      [0, 0, zeroAddress, 73, destination, 4_900_000_000_000_000n, '0x', 12]
    );
    const isTopic = (topic: Hex | Hex[] | null): topic is Hex => typeof topic === 'string';
    const topics = encodeEventTopics({ abi: AGGLAYER_BRIDGE_ABI, eventName: 'BridgeEvent' }).filter(isTopic);
    const transferTopics = encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: zeroAddress, to: destination }
    }).filter(isTopic);
    const logs = [
      { address: bridge.toUpperCase().replace('0X', '0x'), topics, data },
      { address: '0x0000000000000000000000000000000000000001', topics, data },
      { address: bridge, topics: transferTopics, data: encodeAbiParameters([{ type: 'uint256' }], [1n]) }
    ];
    expect(aggLayerBridgeEvents(logs, bridge)).toEqual([
      {
        leafType: 0,
        originNetwork: 0,
        originAddress: zeroAddress,
        destinationNetwork: 73,
        destinationAddress: expect.any(String),
        amount: 4_900_000_000_000_000n,
        depositCount: 12
      }
    ]);
    expect(aggLayerBridgeEvents(logs, bridge)[0]?.destinationAddress.toLowerCase()).toBe(destination);
  });

  it('refuses a bad checksum and a text that is not an address', () => {
    expect(() => midenAccountIdHex('mtst1aq9nwte8xh3nayfpdkv4hu5mjy90arex')).toThrow('checksum');
    expect(() => midenAccountIdHex('not an address')).toThrow('bech32');
  });
});
