// GET /v1/account: the values that the wallet needs to sign a batch, and the balances of the tokens it asks for.
import { targetsOf } from '../call-rules';
import { ChainIntegrityError, maxFeeOf, RpcUnavailableError, type AccountState, type RelayerFunds } from '../chain';
import type { ChainConfig, Hex, RelayConfig } from '../config';
import { liveChain, servedChain } from '../control';
import { ApiError, invalidRequest, notConfigured } from '../errors';
import { configInEffect } from '../gas-mode';
import { json } from '../http';
import { optionalNonceKey } from '../parse';
import { limitReadAddress } from '../rate-limit';
import { takesRecovery } from '../recovery';
import { relayerAddress } from '../secrets';
import type { AccountResponse, RequestContext } from '../types';
import { parsed } from './relay';
import { RELAY_NONCE_KEY } from '../../../../src/lib/evm-relay/batch';

const CHAIN_ID = /^[1-9][0-9]{0,15}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** The most tokens that one read can ask for. */
const MAX_TOKENS = 16;
/** The browser may keep the answer for 5 seconds. The wallet polls the route. */
const CACHE_CONTROL = 'private, max-age=5';
/** The zero address: the native coin. */
const NATIVE_TOKEN: Hex = `0x${'0'.repeat(40)}`;
/**
 * The gas that the relayer must be able to pay in `sponsor` mode before the wallet starts a new deposit. An Epoch
 * deposit batch on Arbitrum One uses about 250,000 gas, so the reserve is the gas of about four batches: the relays of
 * other addresses, and the fee replacements of the Sender, can use the balance between this read and the relay of the
 * deposit.
 */
export const SPONSOR_RESERVE_GAS = 1_000_000n;
/** The time between two log lines of a low sponsor reserve on one chain, for each isolate. The wallet polls the route. */
const LOW_RESERVE_LOG_MS = 5 * 60_000;
/** The time of the last log line of each chain. */
const LOW_RESERVE_LOGGED_AT = new Map<number, number>();

/**
 * The chain of a `chainId` query value, from the deploy config: no control applies. GET /v1/relay/{id} and the
 * dashboard use it too.
 */
export function chainOf(config: RelayConfig, value: string | null): ChainConfig {
  const chainId = Number(value);
  if (value === null || !CHAIN_ID.test(value) || !Number.isSafeInteger(chainId)) {
    throw invalidRequest('chainId must be a positive decimal integer.');
  }
  return servedChain(config, chainId);
}

function addressOf(value: string | null, executor: Hex): Hex {
  if (value === null || !ADDRESS.test(value)) throw invalidRequest('address must be a 20-byte hex address.');
  const address: Hex = `0x${value.slice(2).toLowerCase()}`;
  if (address === executor) throw invalidRequest('address must not be the relayer.');
  return address;
}

/**
 * The tokens of the `tokens` query: a comma list of 1 to 16 distinct addresses, in lower case. The zero address is the
 * native coin. No `tokens` parameter means no token.
 */
function tokensOf(values: string[]): Hex[] {
  const [value] = values;
  if (value === undefined) return [];
  if (values.length > 1) throw invalidRequest('tokens must be given once.');
  const items = value.split(',');
  if (items.length > MAX_TOKENS) throw invalidRequest(`tokens must name at most ${MAX_TOKENS} tokens.`);
  const tokens: Hex[] = [];
  for (const item of items) {
    if (!ADDRESS.test(item)) throw invalidRequest('tokens must be 20-byte hex addresses.');
    const token: Hex = `0x${item.slice(2).toLowerCase()}`;
    if (tokens.includes(token)) throw invalidRequest('tokens must not repeat a token.');
    tokens.push(token);
  }
  return tokens;
}

/**
 * True when the relayer can pay the sponsor reserve at the relay's `maxFeePerGas`. The relay route keeps its own exact
 * check with the gas of the batch; this one tells the wallet before the user sends funds to the deposit address.
 */
function relayerFundedOf(chain: ChainConfig, funds: RelayerFunds | null): boolean {
  if (funds === null) throw new Error('The reader returned no relayer funds.');
  const funded = funds.balance >= SPONSOR_RESERVE_GAS * maxFeeOf(funds);
  if (funded) return true;
  const now = Date.now();
  const last = LOW_RESERVE_LOGGED_AT.get(chain.chainId);
  if (last === undefined || now - last >= LOW_RESERVE_LOG_MS) {
    LOW_RESERVE_LOGGED_AT.set(chain.chainId, now);
    // A fixed text and the chain id only.
    console.error(`evm-relay: the relayer balance is below the sponsor reserve on chain ${chain.chainId}.`);
  }
  return false;
}

async function readState(
  context: RequestContext,
  chain: ChainConfig,
  address: Hex,
  tokens: readonly Hex[],
  relayer: Hex | undefined,
  nonceKey: bigint | undefined
): Promise<AccountState> {
  try {
    return nonceKey === undefined
      ? await context.reader.readAccount(chain, address, tokens, relayer)
      : await context.reader.readAccount(chain, address, tokens, relayer, nonceKey);
  } catch (error) {
    if (error instanceof RpcUnavailableError) {
      throw new ApiError(502, 'rpc_unavailable', 'The chain RPC does not answer.');
    }
    if (error instanceof ChainIntegrityError) {
      // A fixed text only: no address, no chain value and no secret.
      console.error(`evm-relay: ${error.message}`);
      throw new ApiError(503, 'service_unavailable', 'The service is not available.');
    }
    throw error;
  }
}

/**
 * The targets that the wallet can check its calls against before it signs: the chain's target list, else the targets of
 * its call rules, else null. The answer does not have the call rules: the relay route applies them.
 */
function allowedTargetsOf(chain: ChainConfig): Hex[] | null {
  if (chain.allowedTargets !== null) return [...chain.allowedTargets];
  if (chain.allowedCalls !== null) return targetsOf(chain.allowedCalls);
  return null;
}

export async function account(context: RequestContext): Promise<Response> {
  // The gas mode in effect, read once: `mode`, `feeRecipient`, `feeTokens` and `relayerFunded` all follow it.
  const config = await configInEffect(context);
  const { searchParams } = context.url;
  // The control applies at the same step as the chain check, so a paused chain answers as a chain that is not served.
  const chain = await liveChain(context, chainOf(config, searchParams.get('chainId')));
  const executor = relayerAddress(context.env);
  if (executor === null) throw notConfigured();
  const address = addressOf(searchParams.get('address'), executor);
  const tokens = tokensOf(searchParams.getAll('tokens'));
  const rawNonceKey = searchParams.get('nonceKey');
  const nonceKey = parsed(() => optionalNonceKey(rawNonceKey === null ? undefined : rawNonceKey, 'nonceKey'));
  await limitReadAddress(context, address);
  // In sponsor mode the relayer pays the gas, so no token fee applies whatever the config holds. No estimate and no
  // quote exist there, so this read also says if the relayer can pay.
  const sponsored = config.gasMode === 'sponsor';
  const state = await readState(
    context,
    chain,
    address,
    tokens,
    sponsored ? executor : undefined,
    nonceKey !== RELAY_NONCE_KEY ? nonceKey : undefined
  );
  const body: AccountResponse = {
    chainId: chain.chainId,
    address,
    mode: config.gasMode,
    executor,
    feeRecipient: sponsored ? null : chain.feeRecipient,
    needsAuthorization: !state.delegated,
    authorizationNonce: state.authorizationNonce,
    salt: state.salt,
    sequence: state.sequence.toString(),
    // The native coin is always a fee token in deduct mode, and comes first.
    feeTokens: sponsored ? [] : [NATIVE_TOKEN, ...chain.feeTokens.keys()],
    allowedTargets: allowedTargetsOf(chain),
    balances: tokens.map((token, index) => {
      const balance = state.balances[index];
      if (balance === undefined) throw new Error('The reader returned fewer balances than tokens.');
      return { token, balance: balance.toString() };
    }),
    relayerFunded: sponsored ? relayerFundedOf(chain, state.relayer) : null,
    sponsorsRecovery: takesRecovery(chain)
  };
  return json(body, 200, { 'Cache-Control': CACHE_CONTROL });
}
