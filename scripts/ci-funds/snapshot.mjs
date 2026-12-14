/**
 * CI funds snapshot, in one of two modes:
 *
 *   node scripts/ci-funds/run.mjs --phase inventory --out <file>
 *     The Pages workflow's mode. It derives the PUBLIC address of every CI funds source in catalog.mjs whose secret or
 *     variable is set in the environment, and reads its balances.
 *
 *   CI_FUNDS_SOURCES=<id,id> [CI_FUNDS_CHAINS=<chainId,chainId>] node scripts/ci-funds/run.mjs --phase start|end --out <file>
 *     A spending job's mode (.github/actions/ci-funds-snapshot). It takes no secret: it reads the named sources'
 *     addresses from the published page (CI_FUNDS_ADDRESSES_URL) and their balances by address, on the named chains
 *     only when CI_FUNDS_CHAINS is set. A private Guardian account has no public balance, so a job cannot read it.
 *
 * Direct execution or `node scripts/ci-funds/run.mjs` invokes this file directly. Only inventory's `miden-seed`
 * source needs `@miden/hd-key`, which is bundled lazily on demand because it ships extensionless ESM imports.
 *
 * The output holds addresses, balances and run metadata only. No key, phrase or signature is written or printed, and
 * an error message names the source, never the value: a library error about a key can quote the key, so every step
 * that touches a secret replaces its error with a fixed text.
 */
import {
  Account,
  AccountId,
  Address,
  AuthSecretKey,
  BasicFungibleFaucetComponent,
  Endpoint,
  MidenClient,
  NetworkId,
  RpcClient
} from '@miden-sdk/miden-sdk';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { EcdsaSigner, FalconSigner } from '@openzeppelin/miden-multisig-client';
import { mkdirSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPublicClient, erc20Abi, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { EVM_CHAINS, MIDEN_NETWORKS, SOURCES } from './catalog.mjs';

export const SNAPSHOT_SCHEMA = 'ci-funds-snapshot/v1';
const RPC_TIMEOUT_MS = 20_000;
const FALCON_HOT_KEY_RAW_HEX_LEN = 1281 * 2;
const FALCON_HOT_KEY_TAG_HEX = '02';

/** A failure whose message is safe to publish: it names the source and the step, never a secret's value. */
class SafeError extends Error {}

/** @param {string} value */
function bareHex(value) {
  return value.trim().replace(/^0x/i, '').toLowerCase();
}

/**
 * @param {string} value
 * @param {string} env
 * @returns {`0x${string}`}
 */
export function evmAddressFromKey(value, env) {
  const hex = bareHex(value);
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new SafeError(`${env}: the EVM key is not 64 hex characters`);
  try {
    return privateKeyToAccount(`0x${hex}`).address;
  } catch {
    // viem's own message can quote the key.
    throw new SafeError(`${env}: the EVM key is not a valid secp256k1 key`);
  }
}

/**
 * A `<hot>:<evm>` Guardian key pair, as parsePrivateKeyPair in src/lib/miden/guardian/private-key-pair.ts reads it.
 *
 * @param {string} value
 * @param {string} env
 */
export function splitKeyPair(value, env) {
  const fields = value.trim().split(':');
  if (fields.length !== 2) throw new SafeError(`${env}: the key pair is not <hot>:<evm>`);
  return { hot: fields[0], evm: fields[1] };
}

/**
 * The hot key as an AuthSecretKey, as deserializeHotSecretKey in src/lib/miden/guardian/hot-key-import.ts builds it.
 *
 * @param {string} hot
 * @param {string} env
 * @returns {{ key: AuthSecretKey, scheme: 'ecdsa' | 'falcon' }}
 */
function hotSecretKey(hot, env) {
  const hex = bareHex(hot);
  /** @type {string | undefined} */
  let full;
  /** @type {'ecdsa' | 'falcon'} */
  let scheme = 'ecdsa';
  switch (hex.length) {
    case 64: {
      const probe = AuthSecretKey.ecdsaWithRNG(new Uint8Array(32).fill(1));
      const tag = Buffer.from(probe.serialize().slice(0, 1)).toString('hex');
      // The Node build's objects have no free(); the web build's do.
      probe.free?.();
      full = tag + hex;
      break;
    }
    case 66:
      full = hex;
      break;
    case FALCON_HOT_KEY_RAW_HEX_LEN:
      full = FALCON_HOT_KEY_TAG_HEX + hex;
      scheme = 'falcon';
      break;
    case FALCON_HOT_KEY_RAW_HEX_LEN + 2:
      full = hex;
      scheme = 'falcon';
      break;
    default:
      throw new SafeError(`${env}: the hot key has an unknown length`);
  }
  if (!/^[0-9a-f]+$/.test(full)) throw new SafeError(`${env}: the hot key is not hex`);
  try {
    return { key: AuthSecretKey.deserialize(new Uint8Array(Buffer.from(full, 'hex'))), scheme };
  } catch {
    throw new SafeError(`${env}: the SDK cannot read the hot key`);
  }
}

/**
 * @param {AccountId} id
 * @param {'testnet' | 'mainnet'} network
 */
function bech32(id, network) {
  const networkId = network === 'mainnet' ? NetworkId.mainnet() : NetworkId.testnet();
  return Address.fromAccountId(id, 'BasicWallet').toBech32(networkId);
}

/** @type {Promise<{ deriveMidenAccountSeed: Function, mnemonicToSeed: Function, validateMnemonic: Function }> | undefined} */
let hdKeyPromise;

/**
 * Bundles and loads @miden/hd-key only when needed (inventory's miden-seed source).
 * start and end snapshots never derive from a recovery phrase, so they pay zero bundle overhead.
 */
export async function loadHdKey() {
  if (!hdKeyPromise) {
    hdKeyPromise = (async () => {
      const { build } = await import('esbuild');
      const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
      const outfile = join(root, 'node_modules', '.cache', 'ci-funds', 'hd-key.mjs');
      mkdirSync(dirname(outfile), { recursive: true });
      await build({
        stdin: {
          contents: "export { deriveMidenAccountSeed, mnemonicToSeed, validateMnemonic } from '@miden/hd-key';",
          resolveDir: root
        },
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node22',
        logLevel: 'warning',
        plugins: [
          {
            name: 'external-packages-but-hd-key',
            setup(builder) {
              builder.onResolve({ filter: /^[^./]/ }, args =>
                args.path === '@miden/hd-key' ? undefined : { path: args.path, external: true }
              );
            }
          }
        ]
      });
      return import(pathToFileURL(outfile).href);
    })().catch(error => {
      hdKeyPromise = undefined;
      throw error;
    });
  }
  return hdKeyPromise;
}

/**
 * The account a recovery phrase imports as a public single-key account: Vault.spawn derives the seed with the `v1`
 * scheme, wallet type on-chain (0), ECDSA (1) and HD index 0, and prepareWalletSeedRecovery builds the account id.
 *
 * @param {string} phrase
 * @param {string} env
 */
async function accountIdFromPhrase(phrase, env) {
  const { deriveMidenAccountSeed, mnemonicToSeed, validateMnemonic } = await loadHdKey();
  const words = phrase.trim().split(/\s+/).join(' ');
  if (!validateMnemonic(words)) throw new SafeError(`${env}: the recovery phrase is not a valid BIP-39 phrase`);
  /** @type {Uint8Array | undefined} */
  let seed;
  const master = mnemonicToSeed(words);
  try {
    seed = deriveMidenAccountSeed(master, {
      keyDerivation: 'v1',
      walletTypeIndex: 0,
      authSchemeIndex: 1,
      accountIndex: 0
    });
  } catch {
    throw new SafeError(`${env}: the account seed cannot be derived`);
  } finally {
    master.fill(0);
  }
  const mock = await MidenClient.createMock();
  try {
    const account = await mock.accounts.create({ storage: 'public', seed, auth: 'ecdsa' });
    return account.id();
  } catch {
    throw new SafeError(`${env}: the SDK cannot build the account from the phrase`);
  } finally {
    seed.fill(0);
    mock.terminate();
  }
}

/** @param {string} value */
export function accountIdFromText(value) {
  const text = value.trim().split('_')[0];
  return /^0x[0-9a-f]+$/i.test(text) ? AccountId.fromHex(text) : Address.fromBech32(text).accountId();
}

/**
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} call
 * @param {string} what
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
export async function withTimeout(call, what, timeoutMs = RPC_TIMEOUT_MS) {
  const controller = new AbortController();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    return await Promise.race([
      call(controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new SafeError(`${what}: no answer in ${timeoutMs / 1000} s`);
          controller.abort(error);
          reject(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** @param {unknown} error */
export function publicMessage(error) {
  if (error instanceof SafeError) return error.message;
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0].slice(0, 300);
}

/**
 * @typedef {object} Balance
 * @property {number | null} chainId null for Miden
 * @property {string} chain
 * @property {string} symbol
 * @property {string} asset the ERC-20 address, 'native', or the Miden faucet id
 * @property {number | null} decimals null when the token's scale could not be read
 * @property {string} amount base units, as a decimal string
 * @property {'stable' | 'ETH' | null} usd how the page prices one unit
 */

/**
 * @param {`0x${string}`} address
 * @param {'testnet' | 'mainnet'} network
 * @param {string[]} errors
 * @param {Set<number> | null} [onlyChains] read only these chains, when given
 * @returns {Promise<Balance[]>}
 */
async function evmBalances(address, network, errors, onlyChains = null) {
  const chains = EVM_CHAINS[network].filter(chain => !onlyChains || onlyChains.has(chain.chainId));
  const reads = chains.map(async chain => {
    const client = createPublicClient({ transport: http(chain.rpc, { timeout: RPC_TIMEOUT_MS, retryCount: 2 }) });
    /** @type {Balance[]} */
    const balances = [];
    for (const token of chain.tokens) {
      try {
        if (token.address === null) {
          const amount = await client.getBalance({ address });
          balances.push({
            chainId: chain.chainId,
            chain: chain.name,
            symbol: token.symbol,
            asset: 'native',
            decimals: 18,
            amount: amount.toString(),
            usd: token.usd ?? null
          });
          continue;
        }
        const [amount, decimals] = await Promise.all([
          client.readContract({ address: token.address, abi: erc20Abi, functionName: 'balanceOf', args: [address] }),
          client.readContract({ address: token.address, abi: erc20Abi, functionName: 'decimals' })
        ]);
        balances.push({
          chainId: chain.chainId,
          chain: chain.name,
          symbol: token.symbol,
          asset: token.address,
          decimals,
          amount: amount.toString(),
          usd: token.usd ?? null
        });
      } catch (error) {
        errors.push(`${chain.name} ${token.symbol}: ${publicMessage(error)}`);
      }
    }
    return balances;
  });
  return (await Promise.all(reads)).flat();
}

/** @type {Map<string, Promise<{ symbol: string, decimals: number | null }>>} */
const faucetMetadata = new Map();

/**
 * @param {RpcClient} rpc
 * @param {AccountId} faucetId
 * @param {'testnet' | 'mainnet'} network
 */
function readFaucetMetadata(rpc, faucetId, network) {
  const key = faucetId.toString();
  const cacheKey = `${network}:${key}`;
  const cached = faucetMetadata.get(cacheKey);
  if (cached) return cached;
  const read = withTimeout(async () => {
    const account = (await rpc.getAccountDetails(faucetId)).account();
    if (!account) throw new SafeError('the node returned no faucet account state');
    const faucet = BasicFungibleFaucetComponent.fromAccountStorage(account.storage());
    return { symbol: faucet.symbol().toString(), decimals: faucet.decimals() };
  }, `faucet ${key}`).catch(error => {
    if (faucetMetadata.get(cacheKey) === read) faucetMetadata.delete(cacheKey);
    throw error;
  });
  faucetMetadata.set(cacheKey, read);
  return read;
}

/**
 * @param {Account} account
 * @param {'testnet' | 'mainnet'} network
 * @param {string[]} [errors]
 * @param {RpcClient} [rpcClient]
 * @returns {Promise<Balance[]>}
 */
export async function midenVaultBalances(account, network, errors = [], rpcClient) {
  const rpc = rpcClient ?? new RpcClient(new Endpoint(MIDEN_NETWORKS[network].rpc));
  const priced = MIDEN_NETWORKS[network].pricedFaucets;
  return Promise.all(
    account
      .vault()
      .fungibleAssets()
      .map(async asset => {
        const faucetId = asset.faucetId();
        const hex = faucetId.toString();
        let metadata;
        try {
          metadata = await readFaucetMetadata(rpc, faucetId, network);
        } catch (error) {
          errors.push(`faucet ${hex}: ${publicMessage(error)}`);
          metadata = { symbol: hex, decimals: null };
        }
        return {
          chainId: null,
          chain: network === 'mainnet' ? 'Miden' : 'Miden Testnet',
          symbol: metadata.symbol,
          asset: hex,
          decimals: metadata.decimals,
          amount: asset.amount().toString(),
          usd: priced[hex.toLowerCase()] ?? null
        };
      })
  );
}

/**
 * @param {AccountId} id
 * @param {'testnet' | 'mainnet'} network
 * @param {string[]} [errors]
 * @param {RpcClient} [rpcClient]
 */
export async function publicMidenBalances(id, network, errors = [], rpcClient) {
  const rpc = rpcClient ?? new RpcClient(new Endpoint(MIDEN_NETWORKS[network].rpc));
  const fetched = await withTimeout(() => rpc.getAccountDetails(id), 'Miden account');
  if (fetched.isPrivate()) throw new SafeError('the account is private, so the node holds no balance for it');
  const account = fetched.account();
  if (!account) throw new SafeError('the node returned no account state');
  return midenVaultBalances(account, network, errors, rpc);
}

/** @param {string} url */
async function guardianEndpoints(url) {
  const document = await withTimeout(async signal => {
    const response = await fetch(url, { signal });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new SafeError(`wallet-config answered ${response.status}`);
    }
    return response.json();
  }, 'wallet-config');
  const guardians = Array.isArray(document?.guardians) ? document.guardians : [];
  return guardians
    .map(entry => entry?.endpoint)
    .filter(endpoint => typeof endpoint === 'string' && endpoint.startsWith('https://'));
}

/**
 * Reads and caches the normalized on-chain commitment for an accountId, returning undefined when undeployed.
 *
 * @param {RpcClient} rpc
 * @param {AccountId} id
 * @param {Map<string, string | undefined>} tipCommitments
 * @returns {Promise<string | undefined>}
 */
async function readTipCommitment(rpc, id, tipCommitments) {
  const idKey = id.toString();
  if (tipCommitments.has(idKey)) return tipCommitments.get(idKey);
  const proof = await withTimeout(() => rpc.getAccountProof(id, null, null), `Miden proof ${idKey}`);
  const commitmentWord = proof?.accountCommitment?.();
  try {
    const rawHex = commitmentWord ? bareHex(commitmentWord.toHex()) : '';
    if (!rawHex) throw new SafeError('the node returned no account commitment');
    const tipCommitment = /^0+$/.test(rawHex) ? undefined : rawHex;
    tipCommitments.set(idKey, tipCommitment);
    return tipCommitment;
  } finally {
    commitmentWord?.free?.();
    proof?.free?.();
  }
}

/**
 * The Guardian account of a hot key. Its state is private, so the balance comes from the operator's signed state read.
 * With several operators holding the account, the state with the highest nonce wins, as discovery's selectBest picks.
 *
 * @param {string} hot
 * @param {string} env
 * @param {'testnet' | 'mainnet'} network
 * @param {string[]} errors
 */
export async function guardianAccount(hot, env, network, errors, options = {}) {
  const { key, scheme } = hotSecretKey(hot, env);
  try {
    let signer;
    try {
      signer = scheme === 'falcon' ? new FalconSigner(key) : new EcdsaSigner(key);
    } catch {
      throw new SafeError(`${env}: the SDK cannot sign with the hot key`);
    }
    const rpc = options.rpcClient ?? new RpcClient(new Endpoint(MIDEN_NETWORKS[network].rpc));
    const endpoints = options.endpoints ?? (await guardianEndpoints(MIDEN_NETWORKS[network].config));
    const createClient = options.createGuardianClient ?? (endpoint => new GuardianHttpClient(endpoint));
    const deserialize = options.deserializeAccount ?? (bytes => Account.deserialize(bytes));
    /** @type {Map<string, string | undefined>} */
    const tipCommitments = new Map();
    /** @type {{ account: Account, nonce: bigint, endpoint: string } | undefined} */
    let best;
    /** @type {string[]} */
    const probeErrors = [];
    for (const endpoint of endpoints) {
      const host = new URL(endpoint).host;
      try {
        const client = createClient(endpoint);
        client.setSigner(signer);
        const lookup = await withTimeout(() => client.lookupAccountByKeyCommitment(signer.commitment), host);
        for (const { accountId } of lookup.accounts) {
          const state = await withTimeout(() => client.getState(accountId), host);
          const account = deserialize(new Uint8Array(Buffer.from(state.stateJson.data, 'base64')));
          let kept = false;
          try {
            // Verify against the Miden chain tip (or undeployed all-zero) so stale operator state fails closed.
            let tipCommitment;
            try {
              tipCommitment = await readTipCommitment(rpc, account.id(), tipCommitments);
            } catch (error) {
              probeErrors.push(`Miden proof (${host}): ${publicMessage(error)}`);
              continue;
            }
            const accountWord = account.to_commitment();
            const candidateCommitment = bareHex(accountWord.toHex());
            accountWord?.free?.();
            if (tipCommitment !== undefined && candidateCommitment !== tipCommitment) {
              probeErrors.push(`Guardian ${host}: state commitment does not match chain tip`);
              continue;
            }
            const nonce = account.nonce().asInt();
            if (!best || nonce > best.nonce) {
              best?.account?.free?.();
              best = { account, nonce, endpoint: host };
              kept = true;
            }
          } finally {
            if (!kept) account.free?.();
          }
        }
      } catch (error) {
        probeErrors.push(`Guardian ${host}: ${publicMessage(error)}`);
      }
    }
    if (!best) {
      errors.push(...probeErrors);
      throw new SafeError('no Guardian operator holds the current on-chain account state');
    }
    return best;
  } finally {
    key.free?.();
  }
}

/**
 * @typedef {object} AccountSnapshot
 * @property {string} source
 * @property {string} env
 * @property {'testnet' | 'mainnet'} network
 * @property {string} label
 * @property {'evm' | 'miden'} kind
 * @property {string | null} address
 * @property {string | null} explorer the address's page, when the network has an explorer
 * @property {string[]} workflows
 * @property {Balance[]} balances
 * @property {string[]} errors
 */

/**
 * @param {import('./catalog.mjs').FundsSource} source
 * @param {string} value
 * @returns {Promise<AccountSnapshot>}
 */
async function snapshotSource(source, value) {
  const kind = source.kind.startsWith('evm') ? 'evm' : 'miden';
  /** @type {AccountSnapshot} */
  const entry = {
    source: source.id,
    env: source.env,
    network: source.network,
    label: source.label,
    kind,
    address: null,
    explorer: null,
    workflows: source.workflows,
    balances: [],
    errors: []
  };
  try {
    switch (source.kind) {
      case 'evm-key':
      case 'evm-from-key-pair': {
        const key = source.kind === 'evm-key' ? value : splitKeyPair(value, source.env).evm;
        const address = evmAddressFromKey(key, source.env);
        entry.address = address;
        entry.balances = await evmBalances(address, source.network, entry.errors);
        break;
      }
      case 'miden-seed': {
        const id = await accountIdFromPhrase(value, source.env);
        entry.address = bech32(id, source.network);
        entry.balances = await publicMidenBalances(id, source.network, entry.errors);
        break;
      }
      case 'miden-account-id': {
        const id = accountIdFromText(value);
        entry.address = bech32(id, source.network);
        entry.balances = await publicMidenBalances(id, source.network, entry.errors);
        break;
      }
      case 'miden-guardian': {
        const { hot } = splitKeyPair(value, source.env);
        const found = await guardianAccount(hot, source.env, source.network, entry.errors);
        entry.address = bech32(found.account.id(), source.network);
        entry.balances = await midenVaultBalances(found.account, source.network, entry.errors);
        break;
      }
      default:
        throw new SafeError(`${source.id}: unknown source kind`);
    }
  } catch (error) {
    entry.errors.push(publicMessage(error));
  }
  const midenExplorer = MIDEN_NETWORKS[source.network].explorer;
  if (entry.address && kind === 'miden' && midenExplorer) entry.explorer = `${midenExplorer}/account/${entry.address}`;
  return entry;
}

/** @param {NodeJS.ProcessEnv} env */
function runMetadata(env) {
  if (!env.GITHUB_RUN_ID) return null;
  const server = env.GITHUB_SERVER_URL ?? 'https://github.com';
  return {
    repository: env.GITHUB_REPOSITORY ?? null,
    workflow: env.GITHUB_WORKFLOW ?? null,
    job: env.GITHUB_JOB ?? null,
    jobLabel: env.CI_FUNDS_JOB_LABEL || null,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT ?? '1',
    runNumber: env.GITHUB_RUN_NUMBER ?? null,
    event: env.GITHUB_EVENT_NAME ?? null,
    ref: env.GITHUB_REF ?? null,
    sha: env.GITHUB_SHA ?? null,
    jobStatus: env.CI_FUNDS_JOB_STATUS || null,
    url: `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
  };
}

export const PUBLISHED_DATA_URL = 'https://0xmiden.github.io/wallet/ci-funds/data.json';

/**
 * The addresses the published page derived, by source id.
 *
 * @param {string} url
 * @returns {Promise<Map<string, string>>}
 */
async function publishedAddresses(url) {
  const data = await withTimeout(async signal => {
    const response = await fetch(url, { cache: 'no-store', signal });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new SafeError(`the published CI funds page answered ${response.status}`);
    }
    return response.json();
  }, 'the published CI funds page');
  const accounts = Array.isArray(data?.inventory?.accounts) ? data.inventory.accounts : [];
  return new Map(
    accounts
      .filter(account => typeof account?.source === 'string' && typeof account?.address === 'string')
      .map(account => [account.source, account.address])
  );
}

/**
 * A spending job's read: the source's balances at its published address. No secret is involved.
 *
 * @param {import('./catalog.mjs').FundsSource} source
 * @param {string | undefined} address
 * @param {Set<number> | null} onlyChains
 * @returns {Promise<AccountSnapshot>}
 */
async function snapshotAddress(source, address, onlyChains) {
  const kind = source.kind.startsWith('evm') ? 'evm' : 'miden';
  /** @type {AccountSnapshot} */
  const entry = {
    source: source.id,
    env: source.env,
    network: source.network,
    label: source.label,
    kind,
    address: address ?? null,
    explorer: null,
    workflows: source.workflows,
    balances: [],
    errors: []
  };
  try {
    if (!address) throw new SafeError('the published page holds no address for this source yet');
    switch (source.kind) {
      case 'evm-key':
      case 'evm-from-key-pair':
        if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new SafeError('the published address is not an EVM address');
        entry.balances = await evmBalances(address, source.network, entry.errors, onlyChains);
        break;
      case 'miden-seed':
      case 'miden-account-id':
        entry.balances = await publicMidenBalances(accountIdFromText(address), source.network, entry.errors);
        break;
      case 'miden-guardian':
        throw new SafeError('the account is private; only the Pages workflow reads it, with the hot key');
      default:
        throw new SafeError(`${source.id}: unknown source kind`);
    }
  } catch (error) {
    entry.errors.push(publicMessage(error));
  }
  return entry;
}

/** @param {string | undefined} text */
function listOf(text) {
  return (text ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

/**
 * Parses and validates CI_FUNDS_CHAINS against selected EVM sources so invalid filters fail fast instead of returning
 * silently empty EVM balances.
 *
 * @param {string | undefined} text
 * @param {import('./catalog.mjs').FundsSource[]} selectedSources
 * @returns {Set<number> | null}
 */
function parseOnlyChains(text, selectedSources) {
  const tokens = listOf(text);
  if (tokens.length === 0) return null;
  const evmSources = selectedSources.filter(source => source.kind.startsWith('evm'));
  if (evmSources.length === 0) {
    throw new SafeError('CI_FUNDS_CHAINS requires at least one EVM source in CI_FUNDS_SOURCES');
  }
  const onlyChains = new Set();
  for (const token of tokens) {
    if (!/^[1-9][0-9]*$/.test(token)) throw new SafeError(`invalid CI_FUNDS_CHAINS chain id: ${token}`);
    const chainId = Number(token);
    if (!Number.isSafeInteger(chainId)) throw new SafeError(`invalid CI_FUNDS_CHAINS chain id: ${token}`);
    onlyChains.add(chainId);
  }
  const allowedBySource = evmSources.map(source => new Set(EVM_CHAINS[source.network].map(chain => chain.chainId)));
  const allAllowed = new Set(allowedBySource.flatMap(set => [...set]));
  const unexpected = [...onlyChains].filter(chainId => !allAllowed.has(chainId));
  if (unexpected.length) {
    throw new SafeError(`unknown or mismatched CI_FUNDS_CHAINS chain id(s): ${unexpected.join(', ')}`);
  }
  for (let i = 0; i < evmSources.length; i++) {
    const hasMatch = [...onlyChains].some(chainId => allowedBySource[i].has(chainId));
    if (!hasMatch) {
      throw new SafeError(`CI_FUNDS_CHAINS selects no chains for selected EVM source ${evmSources[i].id}`);
    }
  }
  return onlyChains;
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {'inventory' | 'start' | 'end'} phase
 */
export async function takeSnapshot(env, phase) {
  const accounts = [];
  if (phase === 'inventory') {
    const set = SOURCES.filter(source => (env[source.env] ?? '').trim() !== '');
    // One at a time: the Miden SDK's mock client and the Guardian reads share one WASM instance.
    for (const source of set) accounts.push(await snapshotSource(source, env[source.env] ?? ''));
  } else {
    const ids = listOf(env.CI_FUNDS_SOURCES);
    const unknown = ids.filter(id => !SOURCES.some(source => source.id === id));
    if (unknown.length) throw new SafeError(`unknown CI funds sources: ${unknown.join(', ')}`);
    const onlyChains = parseOnlyChains(
      env.CI_FUNDS_CHAINS,
      SOURCES.filter(entry => ids.includes(entry.id))
    );
    const addresses = await publishedAddresses(env.CI_FUNDS_ADDRESSES_URL || PUBLISHED_DATA_URL);
    for (const source of SOURCES.filter(entry => ids.includes(entry.id))) {
      accounts.push(await snapshotAddress(source, addresses.get(source.id), onlyChains));
    }
  }
  return { schema: SNAPSHOT_SCHEMA, phase, takenAt: new Date().toISOString(), run: runMetadata(env), accounts };
}

async function main() {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, phase: { type: 'string', default: 'inventory' } }
  });
  const phase = values.phase;
  if (phase !== 'inventory' && phase !== 'start' && phase !== 'end') throw new Error(`unknown phase ${phase}`);
  if (!values.out) throw new Error('--out is required');
  const snapshot = await takeSnapshot(process.env, phase);
  await writeFile(values.out, `${JSON.stringify(snapshot, null, 2)}\n`);
  for (const account of snapshot.accounts) {
    const held = account.balances.filter(balance => balance.amount !== '0').map(b => `${b.symbol}@${b.chain}`);
    console.log(
      `${account.label} (${account.env}): ${account.address ?? 'no address'}; holds ${held.join(', ') || 'nothing'}`
    );
    for (const error of account.errors) console.log(`  could not read: ${error}`);
  }
  if (snapshot.accounts.length === 0) console.log('No CI funds source is set in this environment.');
}

if (
  process.env.CI_FUNDS_SNAPSHOT_MAIN === '1' ||
  (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
) {
  main().then(
    () => process.exit(0),
    error => {
      console.error(`ci-funds snapshot failed: ${publicMessage(error)}`);
      process.exit(1);
    }
  );
}
