/* eslint-disable no-empty-pattern -- Playwright parses the fixture function's source and requires
   the object destructuring pattern in its first argument; `async ({}, use)` is the required idiom. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hash,
  type Hex,
  http,
  type PublicClient
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

import { expect, test as base } from './two-wallets';
import { FakeBridgeConfig, fetchPublishedDocument } from '../helpers/fake-bridge-config';
import { type LocalEvmRelay, startLocalEvmRelay } from '../helpers/local-evm-relay';
import {
  checkedTestnetDocument,
  type DepositDocumentPlan,
  overlayTestnetDepositAddressConfig,
  publishedTestnetVersion,
  SUITE_KEY_VARIABLE,
  suiteKeyOf
} from '../helpers/testnet-deposit-address-config';

type BridgeConfig = import('../../../src/lib/remote-config/schema').BridgeConfig;

/**
 * The testnet stack of the deposit-address suite: Miden testnet and its Guardian (the two-wallet fixture), Ethereum
 * Sepolia, the evm-relay Worker under `wrangler dev` in `deduct` gas mode against a Sepolia RPC, and the served config
 * document (the published `testnet.json` with a `relay` and a `deposit` section). The ports are fixed because the
 * extension build bakes them in:
 *   - the relay :8788 (`MIDEN_EVM_RELAY_URL`), which the wallet uses in place of the document's `relay.baseUrl`;
 *   - the document :8550 (`MIDEN_REMOTE_CONFIG_URL`).
 *
 * `E2E_TESTNET_RELAY_EVM_KEY` is the key of the relayer and of the account that funds each deposit. One key is safe for
 * both roles: the spec waits for the funding receipt before the relay starts a batch, the Worker reads the pending
 * nonce of the chain for each new batch, and the workflow lets only one run go at a time. Without the variable, the
 * fixture makes a random key: the relay runs and the Deposit page works, but no spec can fund a deposit.
 */

export const SEPOLIA_CHAIN_ID = 11155111;
export const RELAY_PORT = 8788;

/** The public Sepolia node. `E2E_SEPOLIA_RPC_URL` replaces it for the relay and the Node reads, not for the wallet. */
const PUBLIC_SEPOLIA_RPC_URL = 'https://ethereum-sepolia-rpc.publicnode.com';
const ROOT_DIR = path.resolve(__dirname, '../../..');

/** The Sepolia RPC of the relay and of the Node reads. It can hold an API key, so no log shows it. */
function sepoliaRpcUrl(): string {
  return (process.env.E2E_SEPOLIA_RPC_URL ?? '').trim() || PUBLIC_SEPOLIA_RPC_URL;
}

/**
 * Chrome's id of the unpacked extension that the two-wallet fixture loads. With a manifest `key`, the id comes from the
 * key; without one, from the absolute path of the folder (symbolic links resolved). Each 4-bit value of the first 16
 * bytes of the SHA-256 becomes a letter from a to p. The relay must allow this origin before a wallet starts.
 */
export function unpackedExtensionId(extensionPath: string): string {
  const manifest: unknown = JSON.parse(fs.readFileSync(path.join(extensionPath, 'manifest.json'), 'utf8'));
  const key = typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, 'key') : undefined;
  const source = typeof key === 'string' ? Buffer.from(key, 'base64') : Buffer.from(fs.realpathSync(extensionPath));
  return createHash('sha256')
    .update(source)
    .digest('hex')
    .slice(0, 32)
    .replace(/[0-9a-f]/g, digit => String.fromCharCode(parseInt(digit, 16) + 97));
}

/** The extension origin that the relay allows, from the folder that the two-wallet fixture loads. */
export function extensionOrigin(): string {
  const extensionPath = process.env.EXTENSION_DIST ?? path.join(ROOT_DIR, 'dist', 'chrome_unpacked');
  return `chrome-extension://${unpackedExtensionId(extensionPath)}`;
}

/** The account of the suite key on Sepolia. The key stays in the fixture. */
export interface SuiteFunder {
  address: Address;
  /** Send `value` wei of ETH to `to`; resolve with the transaction hash, before it is mined. */
  sendEth(to: Address, value: bigint): Promise<Hash>;
}

function suiteFunderOf(key: Hex, rpcUrl: string): SuiteFunder {
  const account = privateKeyToAccount(key);
  const client = createWalletClient({ account, chain: sepolia, transport: http(rpcUrl, { retryCount: 5 }) });
  return {
    address: account.address,
    // Sign here and send the raw transaction: the key never leaves this process.
    sendEth: async (to, value) => {
      const request = await client.prepareTransactionRequest({ account, chain: sepolia, to, value });
      const serializedTransaction = await client.signTransaction(request);
      return client.sendRawTransaction({ serializedTransaction });
    }
  };
}

export interface DepositAddressStack {
  relay: LocalEvmRelay;
  /** The origin the relay allows; the wallet's own origin must equal it (`expectRelayOrigin`). */
  origin: string;
  /** A read-only Sepolia client. */
  sepolia: PublicClient;
  /** The account of `E2E_TESTNET_RELAY_EVM_KEY`, which funds the deposits. Null when the variable is empty. */
  funder: SuiteFunder | null;
  /** Build the document of `plan`, check it with the wallet parser and serve it at a higher version. */
  serve(plan: DepositDocumentPlan): BridgeConfig;
}

/** The default plan: the relay on, and the deposit-address form the default that the user cannot change. */
const DEFAULT_PLAN: DepositDocumentPlan = {
  relay: true,
  deposit: { defaultMode: 'deposit-address', userSelectable: false }
};

export const test = base.extend<
  { depositDocument: DepositDocumentPlan; servedDepositDocument: BridgeConfig },
  { depositAddress: DepositAddressStack }
>({
  depositAddress: [
    async ({}, use) => {
      const suiteKey = suiteKeyOf(process.env[SUITE_KEY_VARIABLE]);
      const rpcUrl = sepoliaRpcUrl();
      const published = await fetchPublishedDocument('testnet');
      let version = publishedTestnetVersion(published);
      const bridgeConfig = new FakeBridgeConfig();
      let relay: LocalEvmRelay | undefined;
      try {
        const origin = extensionOrigin();
        relay = await startLocalEvmRelay({
          rpcUrl,
          chainId: SEPOLIA_CHAIN_ID,
          port: RELAY_PORT,
          gasMode: 'deduct',
          allowedOrigins: [origin],
          relayerPrivateKey: suiteKey ?? generatePrivateKey()
        });
        await bridgeConfig.start();
        const running = relay;
        await use({
          relay: running,
          origin,
          sepolia: createPublicClient({ chain: sepolia, transport: http(rpcUrl, { retryCount: 5 }) }),
          funder: suiteKey === null ? null : suiteFunderOf(suiteKey, rpcUrl),
          serve(plan) {
            // A wallet accepts a replacement only above the version it holds.
            version += 1;
            const document = overlayTestnetDepositAddressConfig(published, plan, running, version);
            const config = checkedTestnetDocument(document, plan);
            bridgeConfig.setRawDocument('testnet', document);
            return config;
          }
        });
      } finally {
        await relay?.stop();
        await bridgeConfig.stop();
      }
    },
    { scope: 'worker', auto: true }
  ],
  depositDocument: [DEFAULT_PLAN, { option: true }],
  // Auto, so the document is served before a wallet launches and derives it.
  servedDepositDocument: [
    async ({ depositDocument, depositAddress }, use) => {
      await use(depositAddress.serve(depositDocument));
    },
    { auto: true }
  ]
});

export { expect };
