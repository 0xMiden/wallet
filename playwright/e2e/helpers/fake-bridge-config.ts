import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

import { getUsdcxXReserveSource, USDCX_REMOTE_DOMAIN } from './usdcx-config';
import { AGGLAYER_BRIDGE_ADDRESS, MOCK_USDC_ADDRESS } from '../ios/helpers/evm-doubles';

/**
 * Serves the wallet's remote Epoch and Agglayer config document (`/<network>.json`, the shape
 * 0xMiden/wallet-config publishes) from the test, so a hermetic suite controls every value and
 * switch. E2E builds read it from `MIDEN_REMOTE_CONFIG_URL`, which the suites' workflows and
 * package.json scripts set to `FAKE_BRIDGE_CONFIG_URL`, so the port here is fixed.
 */
export const FAKE_BRIDGE_CONFIG_PORT = 8550;
export const FAKE_BRIDGE_CONFIG_URL = `http://127.0.0.1:${FAKE_BRIDGE_CONFIG_PORT}`;

/** Where wallets read the published documents (0xMiden/wallet-config, branch main). */
export const PUBLISHED_BRIDGE_CONFIG_URL = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main';

/** The fake allocator (:8548) and positions service (:8549) every hermetic suite starts. */
const FAKE_ALLOCATOR_URL = 'http://127.0.0.1:8548';
const FAKE_POSITIONS_URL = 'http://127.0.0.1:8549';
const SEPOLIA_CHAIN_ID = 11155111;

type ParsedBridgeConfig = import('../../../src/lib/remote-config/schema').BridgeConfig;
type NearIntentsAddressKind = import('../../../src/lib/one-click/types').NearIntentsAddressKind;
type RelayCaliburConfig = import('../../../src/lib/remote-config/schema').RelayCaliburConfig;
type DepositModeConfig = import('../../../src/lib/remote-config/schema').DepositModeConfig;
type EvmAddress = import('../../../src/lib/remote-config/schema').EvmAddress;

/**
 * The `relay` section as the document writes it. The parsed `RelayConfig` holds the fee limits in micro-dollars, but
 * the document gives them as USD decimal strings (`'0.50'`), so the written section has its own type.
 */
export interface RelayDocumentSection {
  /** An absolute `https:` URL. A build with a loopback `MIDEN_EVM_RELAY_URL` define uses the define instead. */
  baseUrl: string;
  executor: EvmAddress;
  calibur: RelayCaliburConfig;
  maxFee?: { l1?: string; l2?: string };
  feeRecipient?: EvmAddress;
}

/**
 * The optional deposit-address sections of a served document. Each one is off when it is not given: `relay` also
 * sets `features.relayDeposit`, because the parser requires the section exactly while that switch is true.
 */
export interface DepositAddressDocumentOptions {
  relay?: RelayDocumentSection;
  deposit?: DepositModeConfig;
}

/**
 * The `nearIntents` section as the document writes it: keyed maps, not the parsed lists. The key of a Miden asset is
 * the id that a chain token names in `miden`; the key of a chain is the 1Click blockchain name; the key of a token is
 * its symbol. The order of the keys is the display order.
 */
export interface NearIntentsDocumentSection {
  serviceUrl: string;
  midenAssets: Record<string, { assetId: string; faucetId: string; decimals: number }>;
  chains: Record<
    string,
    {
      name: string;
      addressKind: NearIntentsAddressKind;
      tokens: Record<string, { assetId: string; decimals: number; contractAddress?: string; miden: string[] }>;
    }
  >;
}

/**
 * The document as served. The parsed type describes the other sections well enough for the suites, but the written
 * `nearIntents` and `relay` sections differ from the parsed ones, so they have their own types.
 */
export type BridgeConfigDocument = Omit<ParsedBridgeConfig, 'nearIntents' | 'relay'> & {
  nearIntents?: NearIntentsDocumentSection;
  relay?: RelayDocumentSection;
};

/**
 * A copy of `document` with the deposit-address sections of `options`. A section that `options` does not give is
 * left as it is in `document`; the defaults of `localnetEpochDocument` give none.
 */
export function withDepositAddressSections(
  document: BridgeConfigDocument,
  options: DepositAddressDocumentOptions
): BridgeConfigDocument {
  const { relay, deposit } = options;
  return {
    ...document,
    features: { ...document.features, ...(relay === undefined ? {} : { relayDeposit: true }) },
    ...(relay === undefined ? {} : { relay }),
    ...(deposit === undefined ? {} : { deposit })
  };
}

/**
 * Epoch routes on the local node. A bridge test supplies its collateral faucet before the wallet starts.
 * Earn tests can use `__TEST_SET_EARN_FAUCET__` instead. No AggLayer route is configured. The relay and the
 * deposit-mode sections are off unless `options` gives them.
 */
export function localnetEpochDocument(
  collateralFaucetId?: string,
  options: DepositAddressDocumentOptions = {}
): BridgeConfigDocument {
  return withDepositAddressSections(baseLocalnetEpochDocument(collateralFaucetId), options);
}

function baseLocalnetEpochDocument(collateralFaucetId: string | undefined): BridgeConfigDocument {
  return {
    network: 'localnet',
    version: 1,
    'bridge-providers': {
      epoch: {
        allocatorUrl: FAKE_ALLOCATOR_URL,
        positionsUrl: FAKE_POSITIONS_URL,
        ...(collateralFaucetId === undefined
          ? {}
          : { outputs: { 'usdc-localnet-output': { faucetId: collateralFaucetId } } })
      },
      agglayer: {},
      usdcx: {}
    },
    supportedEvmChains: {
      sepolia: {
        chainId: SEPOLIA_CHAIN_ID,
        bridges: {
          epoch: {
            depositEnabled: true,
            withdrawalEnabled: true,
            tokens: {
              USDC: {
                contractAddress: MOCK_USDC_ADDRESS,
                outputs: collateralFaucetId === undefined ? [] : ['usdc-localnet-output']
              }
            }
          }
        }
      }
    },
    features: { earn: true, nearIntents: false },
    // Earn on needs the vaults it offers: the dummy lender's market of the mock USDC, which the positions fake serves.
    earn: {
      vaults: [
        {
          id: 'dummy-lending-sepolia-usdc',
          marketUid: `DUMMY_LENDING:${SEPOLIA_CHAIN_ID}:${MOCK_USDC_ADDRESS.toLowerCase()}`,
          name: 'Dummy Lending USDC',
          protocol: 'dummy-lending',
          depositsEnabled: true
        }
      ]
    }
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function publishedText(published: Record<string, unknown>, section: string, field: string): string {
  const values = published[section];
  const value = isRecord(values) ? values[field] : undefined;
  if (typeof value !== 'string' || value === '') {
    throw new Error(`the published testnet document has no ${section}.${field}, which the bridge-in suite reads`);
  }
  return value;
}

/**
 * Bridge-in on iOS: the Miden leg is live testnet, so its bridge account, indexer and USDC faucet
 * come from the published `testnet.json`; the EVM leg is the local Anvil, whose mocks sit at the
 * bridge and USDC addresses this document names, and the allocator is the local fake.
 */
export function testnetBridgeInDocument(published: unknown): BridgeConfigDocument {
  if (!isRecord(published) || published.network !== 'testnet') {
    throw new Error('the published testnet document is not a testnet config object');
  }
  const providers = published['bridge-providers'];
  const chains = published.supportedEvmChains;
  const sepolia = isRecord(chains) ? chains.sepolia : undefined;
  const bridges = isRecord(sepolia) ? sepolia.bridges : undefined;
  const agglayer = isRecord(bridges) ? bridges.agglayer : undefined;
  const epoch = isRecord(providers) ? providers.epoch : undefined;
  const outputs = isRecord(epoch) ? epoch.outputs : undefined;
  const output = isRecord(outputs) ? outputs['usdc-testnet-output'] : undefined;
  const bridgeId =
    isRecord(agglayer) && typeof agglayer.midenBridgeId === 'string'
      ? agglayer.midenBridgeId
      : publishedText(published, 'agglayer', 'midenBridge');
  const indexerUrl = isRecord(providers)
    ? publishedText(providers, 'agglayer', 'indexerUrl')
    : publishedText(published, 'agglayer', 'indexerUrl');
  const faucetId =
    isRecord(output) && typeof output.faucetId === 'string'
      ? output.faucetId
      : publishedText(published, 'epoch', 'midenUsdcFaucet');
  const local = localnetEpochDocument();
  const circle = getUsdcxXReserveSource(SEPOLIA_CHAIN_ID);
  return {
    ...local,
    network: 'testnet',
    version: typeof published.version === 'number' ? published.version : 1,
    'bridge-providers': {
      ...local['bridge-providers'],
      epoch: { ...local['bridge-providers'].epoch, outputs: { 'usdc-testnet-output': { faucetId } } },
      agglayer: { indexerUrl },
      usdcx: {
        midenDomain: USDCX_REMOTE_DOMAIN,
        attestationUrl: circle.attestationApi,
        irisUrl: 'https://iris-api-sandbox.circle.com'
      }
    },
    supportedEvmChains: {
      sepolia: {
        chainId: SEPOLIA_CHAIN_ID,
        bridges: {
          epoch: {
            depositEnabled: true,
            withdrawalEnabled: true,
            tokens: { USDC: { contractAddress: MOCK_USDC_ADDRESS, outputs: ['usdc-testnet-output'] } }
          },
          usdcx: {
            depositEnabled: true,
            withdrawalEnabled: true,
            domain: circle.domain,
            tokens: { USDC: { contractAddress: circle.usdc } },
            deposit: { route: 'xreserve', xReserve: circle.xReserve }
          },
          agglayer: {
            depositEnabled: true,
            withdrawalEnabled: true,
            contractAddress: AGGLAYER_BRIDGE_ADDRESS,
            midenBridgeId: bridgeId
          }
        }
      }
    }
  };
}

/** The document wallets on `network` read today. */
export async function fetchPublishedDocument(network: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const url = `${PUBLISHED_BRIDGE_CONFIG_URL}/${network}.json`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.json();
}

export interface BridgeConfigRequestLog {
  method: string;
  path: string;
  receivedAt: number;
}

export class FakeBridgeConfig {
  private server?: Server;
  private readonly documents = new Map<string, BridgeConfigDocument>();
  /** Every request served, for assertions. */
  readonly requests: BridgeConfigRequestLog[] = [];

  constructor(private readonly port: number = FAKE_BRIDGE_CONFIG_PORT) {}

  get baseUrl(): string {
    const address = this.server?.address();
    const port = address && typeof address === 'object' ? address.port : this.port;
    return `http://127.0.0.1:${port}`;
  }

  /**
   * Serve `document` as `/<document.network>.json`. A wallet accepts a replacement only above the
   * version it already holds (at that version, only the same document), so a test that changes a
   * document mid-run raises its version.
   */
  setDocument(document: BridgeConfigDocument): void {
    this.documents.set(document.network, structuredClone(document));
  }

  removeDocument(network: string): void {
    this.documents.delete(network);
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => resolve());
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '').split('?')[0] ?? '';
    this.requests.push({ method, path, receivedAt: Date.now() });
    // The extension pages run cross-origin isolated, and the service worker fetches too.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    const match = /^\/([a-z]+)\.json$/.exec(path);
    const document = method === 'GET' && match?.[1] ? this.documents.get(match[1]) : undefined;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    if (!document) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `no document at ${path}` }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify(document));
  }
}
