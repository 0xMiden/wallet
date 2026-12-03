/* eslint-disable no-empty-pattern -- Playwright parses the fixture function's source and requires
   the object destructuring pattern in its first argument; `async ({}, use)` is the required idiom. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Address } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';

import { expect, test as bridgeTest } from './hermetic-bridge';
import {
  type BridgeConfigDocument,
  FAKE_BRIDGE_CONFIG_URL,
  localnetEpochDocument,
  type RelayDocumentSection
} from '../helpers/fake-bridge-config';
import { FakeEpochAllocator } from '../helpers/fake-epoch-allocator';
import { type LocalEvmRelay, startLocalEvmRelay } from '../helpers/local-evm-relay';
import { setEthBalance } from '../helpers/relay-evm-doubles';
import { getUsdcxXReserveSource, USDCX_REMOTE_DOMAIN } from '../helpers/usdcx-config';
import { AnvilInstance } from '../ios/helpers/anvil';
import { installMockCompact } from '../ios/helpers/evm-doubles';

type DepositModeConfig = import('../../../src/lib/remote-config/schema').DepositModeConfig;

/**
 * The hermetic stack of the deposit-address suite: the local Miden node and Guardian (from the CI job), a local Anvil
 * on the Sepolia chain id, the evm-relay Worker under `wrangler dev` in `deduct` gas mode, the fake Epoch allocator,
 * and the served config document. The ports are fixed because the extension build bakes them in:
 *   - Anvil :8545 (`E2E_EVM_RPC_URL`), the EVM RPC of every Sepolia read and of the relay;
 *   - the relay :8788 (`MIDEN_EVM_RELAY_URL`), which the wallet uses in place of the document's `relay.baseUrl`;
 *   - the fake allocator :8548 and the document :8550 (`MIDEN_REMOTE_CONFIG_URL`).
 */

export const SEPOLIA_CHAIN_ID = 11155111;
export const ANVIL_PORT = 8545;
export const RELAY_PORT = 8788;
export const ALLOCATOR_PORT = 8548;

/**
 * The `https:` base URL that the document gives. The parser accepts only `https:`; the build define
 * `MIDEN_EVM_RELAY_URL=http://127.0.0.1:8788` goes first, so the wallet never sends a request here.
 */
export const RELAY_DOCUMENT_BASE_URL = 'https://relay.e2e.invalid';

/** The account that receives the relay fee in `deduct` mode. Not the executor, so the fee is its whole balance. */
export const RELAY_FEE_RECIPIENT: Address = '0x00000000000000000000000000000000000fee01';

/**
 * The fee limits of the document. Sepolia is an L1 chain for the wallet (`RELAY_L1_CHAIN_IDS`). Anvil's gas price
 * makes a batch cost more than the default 0.50 USD limit, so the suite gives room: the limit is not under test.
 */
export const RELAY_MAX_FEE = { l1: '5', l2: '0.05' };

/**
 * The USD prices of the suite, one table for both sides: the relay's price fixture reads Binance ticker symbols
 * (`ETH` answers `ETHUSDT`), and the wallet's price feed reads the fake Binance answers of `routeFakeMarketPrices`.
 * USDC is 1 USD on both sides.
 */
export const MARKET_PRICES: Readonly<Record<string, string>> = { ETH: '1000', USDC: '1', USDT: '1' };

const RELAYER_GAS_WEI = 100n * 10n ** 18n;

/** The Circle side of the Sepolia chain: the real Sepolia USDC and xReserve addresses, where the doubles go. */
export const CIRCLE_SOURCE = getUsdcxXReserveSource(SEPOLIA_CHAIN_ID);

const ROOT_DIR = path.resolve(__dirname, '../../..');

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

/** What the served document of one test holds. Every section that the plan does not ask for is off. */
export interface DepositDocumentPlan {
  /** The relay section (and `features.relayDeposit`). */
  relay: boolean;
  /** The `deposit` section. Absent: the wallet's default (`connect-wallet`, not selectable). */
  deposit?: DepositModeConfig;
  /** Create a local Miden faucet as the Sepolia Epoch USDC output, before the wallet starts. */
  epochOutput?: { symbol: string; decimals: number };
  /** The direct xReserve route of Circle on Sepolia. */
  circle?: boolean;
}

export interface ServedDepositDocument {
  document: BridgeConfigDocument;
  /** The Epoch output faucet (hex), when the plan asked for one. */
  epochFaucetHex?: string;
}

export interface DepositAddressStack {
  anvil: AnvilInstance;
  relay: LocalEvmRelay;
  allocator: FakeEpochAllocator;
  /** The origin the relay allows; the wallet's own origin must equal it (`expectRelayOrigin`). */
  origin: string;
  /** The relay section of the document, from the running Worker. */
  relaySection(): RelayDocumentSection;
  /** Build the document of `plan` (with an Epoch output faucet when given) and serve it at a higher version. */
  serve(plan: DepositDocumentPlan, epochFaucetHex?: string): BridgeConfigDocument;
}

let documentVersion = 2;

function relaySectionOf(relay: LocalEvmRelay): RelayDocumentSection {
  return {
    baseUrl: RELAY_DOCUMENT_BASE_URL,
    executor: relay.executor,
    calibur: relay.calibur,
    maxFee: { ...RELAY_MAX_FEE },
    ...(relay.feeRecipient === null ? {} : { feeRecipient: relay.feeRecipient })
  };
}

/** `document` with the direct xReserve route of Circle on Sepolia. Circle's services point at a loopback 404. */
function withCircleRoute(document: BridgeConfigDocument): BridgeConfigDocument {
  const sepolia = document.supportedEvmChains.sepolia;
  if (sepolia === undefined) throw new Error('the localnet document has no Sepolia chain');
  return {
    ...document,
    'bridge-providers': {
      ...document['bridge-providers'],
      usdcx: {
        midenDomain: USDCX_REMOTE_DOMAIN,
        attestationUrl: `${FAKE_BRIDGE_CONFIG_URL}/circle-attestation`,
        irisUrl: `${FAKE_BRIDGE_CONFIG_URL}/circle-iris`
      }
    },
    supportedEvmChains: {
      ...document.supportedEvmChains,
      sepolia: {
        ...sepolia,
        bridges: {
          ...sepolia.bridges,
          usdcx: {
            depositEnabled: true,
            withdrawalEnabled: false,
            domain: CIRCLE_SOURCE.domain,
            tokens: { USDC: { contractAddress: CIRCLE_SOURCE.usdc } },
            deposit: { route: 'xreserve', xReserve: CIRCLE_SOURCE.xReserve }
          }
        }
      }
    }
  };
}

const DEFAULT_PLAN: DepositDocumentPlan = { relay: true };

export const test = bridgeTest.extend<
  { depositDocument: DepositDocumentPlan; servedDepositDocument: ServedDepositDocument },
  { depositAddress: DepositAddressStack }
>({
  depositAddress: [
    async ({ bridgeConfig }, use) => {
      const anvil = await AnvilInstance.start({ port: ANVIL_PORT, args: ['--hardfork', 'prague'] });
      const allocator = new FakeEpochAllocator(ALLOCATOR_PORT);
      let relay: LocalEvmRelay | undefined;
      try {
        // The Epoch deposit's Compact. The tokens are per spec: each spec places a stateful token.
        await installMockCompact(anvil.rpcUrl);
        // A fresh relayer key per run: the suite holds no key that it did not make.
        const relayerPrivateKey = generatePrivateKey();
        await setEthBalance(anvil.rpcUrl, privateKeyToAddress(relayerPrivateKey), RELAYER_GAS_WEI);
        const origin = extensionOrigin();
        relay = await startLocalEvmRelay({
          rpcUrl: anvil.rpcUrl,
          chainId: SEPOLIA_CHAIN_ID,
          port: RELAY_PORT,
          gasMode: 'deduct',
          allowedOrigins: [origin],
          relayerPrivateKey,
          feeRecipient: RELAY_FEE_RECIPIENT,
          prices: { ...MARKET_PRICES }
        });
        await allocator.start();
        const running = relay;
        await use({
          anvil,
          relay: running,
          allocator,
          origin,
          relaySection: () => relaySectionOf(running),
          serve(plan, epochFaucetHex) {
            const base = localnetEpochDocument(epochFaucetHex, {
              ...(plan.relay ? { relay: relaySectionOf(running) } : {}),
              ...(plan.deposit === undefined ? {} : { deposit: plan.deposit })
            });
            const document: BridgeConfigDocument = {
              ...(plan.circle === true ? withCircleRoute(base) : base),
              version: documentVersion++
            };
            document.features.fastBridge = true;
            bridgeConfig.setDocument(document);
            return document;
          }
        });
      } finally {
        await relay?.stop();
        await allocator.stop();
        anvil.stop();
      }
    },
    { scope: 'worker', auto: true }
  ],
  depositDocument: [DEFAULT_PLAN, { option: true }],
  // Auto, so the document is served before either wallet launches and derives it.
  servedDepositDocument: [
    async ({ depositDocument, depositAddress, midenCli }, use) => {
      let epochFaucetHex: string | undefined;
      if (depositDocument.epochOutput !== undefined) {
        await midenCli.init();
        epochFaucetHex = await midenCli.createFaucet(
          depositDocument.epochOutput.symbol,
          depositDocument.epochOutput.decimals
        );
      }
      const document = depositAddress.serve(depositDocument, epochFaucetHex);
      await use({ document, ...(epochFaucetHex === undefined ? {} : { epochFaucetHex }) });
    },
    { auto: true }
  ]
});

export { expect };
