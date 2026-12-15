// The requests of the dashboard API (src/admin/contract.ts) and the checks of their answers. The page uses an answer
// only after it passed these checks, so a broken or changed Worker shows a clear error and not a wrong number.
import { ApiError } from './errors.js';
import { ADDRESS_RE, HASH_RE, toBigInt } from './format.js';
import { MAX_TARGETS } from './targets-model.js';

const API = '/admin/api';
const JOB_STATES = ['pending', 'succeeded', 'reverted', 'expired'];
const JOB_KINDS = ['relay', 'approve', 'swap'];
const STEPS = ['reset', 'approve', 'swap'];
const LEVELS = ['ok', 'low', 'critical'];
const REASONS = ['native_is_stable', 'no_uniswap', 'no_stable_token'];
const SOURCES = ['deploy', 'dashboard'];
/** A job id: the EIP-712 digest of a batch, or a digest that the swap route makes. */
const ID_RE = HASH_RE;

class ShapeError extends Error {}

/**
 * The control of a Worker older than the call rules: its targets have no `rules`, and a null list meant "any
 * contract". The page cannot show such a control correctly, so it shows that it could not read the control.
 */
class OldControlError extends ShapeError {}

/** True after the console got the OldControlError message once: the overview comes again every few seconds. */
let oldControlReported = false;

/**
 * @param {boolean} condition
 * @param {string} path
 * @returns {asserts condition}
 */
function check(condition, path) {
  if (!condition) throw new ShapeError(path);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @param {string} path @returns {Record<string, unknown>} */
function object(value, path) {
  check(isObject(value), path);
  return value;
}

/** @param {unknown} value @param {string} path @returns {unknown[]} */
function list(value, path) {
  if (!Array.isArray(value)) throw new ShapeError(path);
  return value;
}

/** @param {unknown} value @param {string} path @returns {string} */
function amount(value, path) {
  check(toBigInt(value) !== null, path);
  return String(value);
}

/** @param {unknown} value @param {string} path @returns {string | null} */
function amountOrNull(value, path) {
  return value === null ? null : amount(value, path);
}

/** @param {unknown} value @param {string} path @returns {string} */
function text(value, path) {
  check(typeof value === 'string', path);
  return String(value);
}

/** @param {unknown} value @param {string} path @returns {number} */
function integer(value, path) {
  check(typeof value === 'number' && Number.isSafeInteger(value), path);
  return Number(value);
}

/** @param {unknown} value @param {string} path @returns {number} */
function decimals(value, path) {
  const result = integer(value, path);
  check(result >= 0 && result <= 36, path);
  return result;
}

/** @param {unknown} value @param {RegExp} pattern @param {string} path @returns {string} */
function hex(value, pattern, path) {
  check(typeof value === 'string' && pattern.test(value), path);
  return String(value);
}

/** @param {unknown} value @param {string} path @returns {string | null} */
function urlOrNull(value, path) {
  if (value === null) return null;
  return text(value, path);
}

/**
 * @template {string} T
 * @param {unknown} value
 * @param {readonly T[]} allowed
 * @param {string} path
 * @returns {T}
 */
function oneOf(value, allowed, path) {
  const found = allowed.find(item => item === value);
  check(found !== undefined, path);
  return found;
}

/** @param {unknown} value @param {string} path */
function readJob(value, path) {
  const job = object(value, path);
  return {
    id: hex(job.id, ID_RE, `${path}.id`),
    state: oneOf(job.state, JOB_STATES, `${path}.state`),
    txHash: hex(job.txHash, HASH_RE, `${path}.txHash`)
  };
}

/** @param {unknown} value @param {string} path */
function readCounts(value, path) {
  const counts = object(value, path);
  return {
    succeeded: integer(counts.succeeded, `${path}.succeeded`),
    reverted: integer(counts.reverted, `${path}.reverted`),
    expired: integer(counts.expired, `${path}.expired`)
  };
}

/**
 * The fee terms of a relay in `deduct` mode. A Worker without the field gives none.
 * @param {unknown} value
 * @param {string} path
 */
function readCharge(value, path) {
  if (value === null || value === undefined) return null;
  const charge = object(value, path);
  return {
    token: hex(charge.token, ADDRESS_RE, `${path}.token`),
    amount: amount(charge.amount, `${path}.amount`),
    quotedGas: amount(charge.quotedGas, `${path}.quotedGas`),
    estimatedGas: amount(charge.estimatedGas, `${path}.estimatedGas`),
    estimatedCostWei: amount(charge.estimatedCostWei, `${path}.estimatedCostWei`)
  };
}

/**
 * The fee totals of a chain. A Worker without the field gives none.
 * @param {unknown} value
 * @param {string} path
 */
function readChargeTotals(value, path) {
  if (value === null || value === undefined) return null;
  const totals = object(value, path);
  return {
    relays: integer(totals.relays, `${path}.relays`),
    estimatedCostWei: amount(totals.estimatedCostWei, `${path}.estimatedCostWei`),
    usedCostWei: amount(totals.usedCostWei, `${path}.usedCostWei`),
    taken: list(totals.taken, `${path}.taken`).map((item, i) => {
      const entry = object(item, `${path}.taken[${i}]`);
      return {
        token: hex(entry.token, ADDRESS_RE, `${path}.taken[${i}].token`),
        amount: amount(entry.amount, `${path}.taken[${i}].amount`)
      };
    })
  };
}

/** @param {unknown} value @param {string} path @returns {{ operator: string, at: number } | null} */
function readChange(value, path) {
  if (value === null) return null;
  const change = object(value, path);
  return { operator: text(change.operator, `${path}.operator`), at: integer(change.at, `${path}.at`) };
}

/**
 * An address of a target list. The Worker stores it in lower case; the page compares it in lower case.
 * @param {unknown} value
 * @param {string} path
 */
function target(value, path) {
  return hex(value, ADDRESS_RE, path).toLowerCase();
}

/**
 * The run-time controls of a chain (ChainControlView). Every field must be there: a broken answer raises an error.
 * A control with no `rules` comes from a Worker older than the call rules: it raises OldControlError.
 * @param {unknown} value
 * @param {string} path
 */
export function readControl(value, path = 'control') {
  const control = object(value, path);
  check(typeof control.paused === 'boolean', `${path}.paused`);
  const targets = object(control.targets, `${path}.targets`);
  if (!('rules' in targets) || targets.rules === undefined) throw new OldControlError(`${path}.targets.rules`);
  check(typeof targets.rules === 'boolean', `${path}.targets.rules`);
  const source = oneOf(targets.source, SOURCES, `${path}.targets.source`);
  const entries = list(targets.list, `${path}.targets.list`).map((item, i) => {
    const entry = object(item, `${path}.targets.list[${i}]`);
    const label = entry.label === null ? null : text(entry.label, `${path}.targets.list[${i}].label`);
    check(label === null || label.length > 0, `${path}.targets.list[${i}].label`);
    return { address: target(entry.address, `${path}.targets.list[${i}].address`), label };
  });
  const deploy = list(targets.deploy, `${path}.targets.deploy`).map((item, i) =>
    target(item, `${path}.targets.deploy[${i}]`)
  );
  // The list in effect is empty only when the deploy config has no target. The dashboard sets 1 to MAX_TARGETS.
  check(entries.length > 0 || deploy.length === 0, `${path}.targets.list`);
  check(source !== 'dashboard' || (entries.length > 0 && entries.length <= MAX_TARGETS), `${path}.targets.list`);
  return {
    paused: control.paused === true,
    pausedChange: readChange(control.pausedChange, `${path}.pausedChange`),
    targets: {
      source,
      rules: targets.rules === true,
      list: entries,
      deploy,
      change: readChange(targets.change, `${path}.targets.change`)
    }
  };
}

/** @typedef {ReturnType<typeof readControl>} ChainControl */

/**
 * The control of an overview chain. A Worker without the field (an older version) gives none, and the page hides the
 * controls. Null: the Worker could not read the controls of the chain, or the control comes from a Worker older than
 * the call rules. The page then says that it could not read the controls.
 * @param {Record<string, unknown>} chain
 * @param {string} path
 */
function readChainControl(chain, path) {
  if (!('control' in chain) || chain.control === undefined) return { control: null, controlAbsent: true };
  if (chain.control === null) return { control: null, controlAbsent: false };
  try {
    return { control: readControl(chain.control, path), controlAbsent: false };
  } catch (error) {
    if (!(error instanceof OldControlError)) throw error;
    if (!oldControlReported) {
      oldControlReported = true;
      console.error(`The control of the Worker has no call rules field (${error.message}). Deploy the new Worker.`);
    }
    return { control: null, controlAbsent: false };
  }
}

/** @param {unknown} value @param {string} path */
function readChain(value, path) {
  const chain = object(value, path);
  const identity = {
    chainId: integer(chain.chainId, `${path}.chainId`),
    name: text(chain.name, `${path}.name`),
    explorerTxUrl: urlOrNull(chain.explorerTxUrl, `${path}.explorerTxUrl`),
    explorerAddressUrl: urlOrNull(chain.explorerAddressUrl, `${path}.explorerAddressUrl`),
    ...readChainControl(chain, `${path}.control`)
  };
  if (chain.status === 'unavailable') return { ...identity, status: 'unavailable', unavailable: true };
  check(chain.status === 'ok', `${path}.status`);
  const native = object(chain.native, `${path}.native`);
  const gas = object(chain.gas, `${path}.gas`);
  const stats = object(chain.stats, `${path}.stats`);
  const swap = object(chain.swap, `${path}.swap`);
  const tokens = list(chain.tokens, `${path}.tokens`).map((item, i) => {
    const token = object(item, `${path}.tokens[${i}]`);
    return {
      token: hex(token.token, ADDRESS_RE, `${path}.tokens[${i}].token`),
      symbol: text(token.symbol, `${path}.tokens[${i}].symbol`),
      decimals: decimals(token.decimals, `${path}.tokens[${i}].decimals`),
      balance: amount(token.balance, `${path}.tokens[${i}].balance`),
      stable: token.stable === true,
      swappable: token.swappable === true
    };
  });
  check(swap.available === true || swap.available === false, `${path}.swap.available`);
  return {
    ...identity,
    status: 'ok',
    unavailable: false,
    native: {
      symbol: text(native.symbol, `${path}.native.symbol`),
      decimals: decimals(native.decimals, `${path}.native.decimals`),
      balance: amount(native.balance, `${path}.native.balance`),
      priceUsd: native.priceUsd === null ? null : text(native.priceUsd, `${path}.native.priceUsd`)
    },
    tokens,
    gas: {
      level: oneOf(gas.level, LEVELS, `${path}.gas.level`),
      relaysLeft: gas.relaysLeft === null ? null : integer(gas.relaysLeft, `${path}.gas.relaysLeft`),
      costPerRelayWei: amountOrNull(gas.costPerRelayWei, `${path}.gas.costPerRelayWei`),
      costSource:
        gas.costSource === null ? null : oneOf(gas.costSource, ['history', 'estimate'], `${path}.gas.costSource`)
    },
    stats: {
      pending: integer(stats.pending, `${path}.stats.pending`),
      relays: readCounts(stats.relays, `${path}.stats.relays`),
      rebalances: readCounts(stats.rebalances, `${path}.stats.rebalances`),
      relaysLast24h: integer(stats.relaysLast24h, `${path}.stats.relaysLast24h`),
      gasSpentWei: amount(stats.gasSpentWei, `${path}.stats.gasSpentWei`),
      recentRelayCostWei: amountOrNull(stats.recentRelayCostWei, `${path}.stats.recentRelayCostWei`),
      charges: readChargeTotals(stats.charges, `${path}.stats.charges`)
    },
    swap: {
      available: swap.available === true,
      reason: swap.available === true ? null : oneOf(swap.reason, REASONS, `${path}.swap.reason`)
    }
  };
}

/** @typedef {ReturnType<typeof readOverview>} Overview */
/** @typedef {Overview['chains'][number]} Chain */
/** @typedef {Extract<Chain, { status: 'ok' }>} ChainOk */

/** @param {unknown} value */
export function readOverview(value) {
  const body = object(value, 'overview');
  const limits = object(body.limits, 'overview.limits');
  return {
    operator: text(body.operator, 'overview.operator'),
    mode: text(body.mode, 'overview.mode'),
    relayer: hex(body.relayer, ADDRESS_RE, 'overview.relayer'),
    revision: text(body.revision, 'overview.revision'),
    generatedAt: integer(body.generatedAt, 'overview.generatedAt'),
    limits: {
      minSwapUsd: integer(limits.minSwapUsd, 'limits.minSwapUsd'),
      slippageBps: integer(limits.slippageBps, 'limits.slippageBps'),
      maxPriceDeviationBps: integer(limits.maxPriceDeviationBps, 'limits.maxPriceDeviationBps'),
      lowRelaysLeft: integer(limits.lowRelaysLeft, 'limits.lowRelaysLeft'),
      criticalRelaysLeft: integer(limits.criticalRelaysLeft, 'limits.criticalRelaysLeft'),
      quoteSeconds: integer(limits.quoteSeconds, 'limits.quoteSeconds')
    },
    chains: list(body.chains, 'overview.chains').map((chain, i) => readChain(chain, `overview.chains[${i}]`))
  };
}

/** @param {unknown} value @param {string} path */
function readRow(value, path) {
  const row = object(value, path);
  const detail = row.detail === null ? null : object(row.detail, `${path}.detail`);
  return {
    id: hex(row.id, ID_RE, `${path}.id`),
    kind: oneOf(row.kind, JOB_KINDS, `${path}.kind`),
    state: oneOf(row.state, JOB_STATES, `${path}.state`),
    evmAddress: hex(row.evmAddress, ADDRESS_RE, `${path}.evmAddress`),
    txHash: hex(row.txHash, HASH_RE, `${path}.txHash`),
    nonce: integer(row.nonce, `${path}.nonce`),
    attempts: integer(row.attempts, `${path}.attempts`),
    createdAt: integer(row.createdAt, `${path}.createdAt`),
    finishedAt: row.finishedAt === null ? null : integer(row.finishedAt, `${path}.finishedAt`),
    gasUsed: amountOrNull(row.gasUsed, `${path}.gasUsed`),
    feeWei: amountOrNull(row.feeWei, `${path}.feeWei`),
    operator: row.operator === null ? null : text(row.operator, `${path}.operator`),
    charge: readCharge(row.charge, `${path}.charge`),
    detail:
      detail === null
        ? null
        : {
            token: hex(detail.token, ADDRESS_RE, `${path}.detail.token`),
            amountIn: amount(detail.amountIn, `${path}.detail.amountIn`),
            minAmountOut: amountOrNull(detail.minAmountOut, `${path}.detail.minAmountOut`)
          }
  };
}

/** @typedef {ReturnType<typeof readRow>} HistoryRow */

/** @param {unknown} value */
export function readTransactions(value) {
  const body = object(value, 'transactions');
  return {
    chainId: integer(body.chainId, 'transactions.chainId'),
    pending: list(body.pending, 'transactions.pending').map((row, i) => readRow(row, `pending[${i}]`)),
    rows: list(body.rows, 'transactions.rows').map((row, i) => readRow(row, `rows[${i}]`)),
    nextBefore: body.nextBefore === null ? null : integer(body.nextBefore, 'transactions.nextBefore')
  };
}

/** @param {unknown} value */
export function readQuote(value) {
  const body = object(value, 'quote');
  const gas = body.gas === null ? null : object(body.gas, 'quote.gas');
  const steps = list(body.steps, 'quote.steps').map((step, i) => oneOf(step, STEPS, `quote.steps[${i}]`));
  check(steps.length > 0 && steps[steps.length - 1] === 'swap', 'quote.steps');
  return {
    chainId: integer(body.chainId, 'quote.chainId'),
    token: hex(body.token, ADDRESS_RE, 'quote.token'),
    tokenSymbol: text(body.tokenSymbol, 'quote.tokenSymbol'),
    tokenDecimals: decimals(body.tokenDecimals, 'quote.tokenDecimals'),
    nativeSymbol: text(body.nativeSymbol, 'quote.nativeSymbol'),
    amountIn: amount(body.amountIn, 'quote.amountIn'),
    amountOut: amount(body.amountOut, 'quote.amountOut'),
    minAmountOut: amount(body.minAmountOut, 'quote.minAmountOut'),
    poolFee: integer(body.poolFee, 'quote.poolFee'),
    referenceOut: amount(body.referenceOut, 'quote.referenceOut'),
    deviationBps: integer(body.deviationBps, 'quote.deviationBps'),
    gas:
      gas === null
        ? null
        : { units: amount(gas.units, 'quote.gas.units'), feeWei: amount(gas.feeWei, 'quote.gas.feeWei') },
    steps,
    validUntil: integer(body.validUntil, 'quote.validUntil')
  };
}

/** @typedef {ReturnType<typeof readQuote>} Quote */

/** @param {unknown} value */
export function readSwap(value) {
  const body = object(value, 'swap');
  return {
    chainId: integer(body.chainId, 'swap.chainId'),
    step: oneOf(body.step, STEPS, 'swap.step'),
    job: readJob(body.job, 'swap.job')
  };
}

/** @param {unknown} value */
export function readSwapStatus(value) {
  const body = object(value, 'status');
  return { chainId: integer(body.chainId, 'status.chainId'), job: readJob(body.job, 'status.job') };
}

/**
 * The answer of both control routes (ChainControlResponse).
 * @param {unknown} value
 */
export function readControlResponse(value) {
  const body = object(value, 'controlResponse');
  return {
    chainId: integer(body.chainId, 'controlResponse.chainId'),
    control: readControl(body.control, 'controlResponse.control')
  };
}

/**
 * Read the ErrorBody of a failed answer.
 * @param {number} status
 * @param {unknown} body
 */
export function errorFromBody(status, body) {
  if (status === 401 || status === 403) return new ApiError({ kind: 'session', status });
  if (!isObject(body) || typeof body.error !== 'string') return new ApiError({ kind: 'shape', status });
  return new ApiError({
    kind: 'api',
    status,
    code: body.error,
    message: typeof body.message === 'string' ? body.message : '',
    retryAfter: typeof body.retryAfter === 'number' && body.retryAfter > 0 ? Math.ceil(body.retryAfter) : undefined,
    id: typeof body.id === 'string' && ID_RE.test(body.id) ? body.id : undefined
  });
}

/**
 * One request to the API. It throws an ApiError for every failure.
 * @template T
 * @param {string} path
 * @param {(body: unknown) => T} reader
 * @param {{ body?: object, signal?: AbortSignal }} [options]
 * @returns {Promise<T>}
 */
async function call(path, reader, options = {}) {
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json' };
  if (options.body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method: options.body ? 'POST' : 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'follow',
      signal: options.signal
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // Cloudflare Access sends an ended session to its login origin, which connect-src refuses: that also lands here.
    throw new ApiError({ kind: 'network' });
  }
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) {
    // An HTML answer after a redirect is the Access login page.
    if (response.redirected || response.status === 401 || response.status === 403) {
      throw new ApiError({ kind: 'session', status: response.status });
    }
    throw new ApiError({ kind: response.ok ? 'shape' : 'network', status: response.status });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new ApiError({ kind: 'shape', status: response.status });
  }
  if (!response.ok) throw errorFromBody(response.status, body);
  try {
    return reader(body);
  } catch (error) {
    if (error instanceof ShapeError) {
      console.error(`The answer of ${path} has an unexpected field: ${error.message}`);
      throw new ApiError({ kind: 'shape', status: response.status });
    }
    throw error;
  }
}

/** @param {AbortSignal} [signal] */
export function fetchOverview(signal) {
  return call('/overview', readOverview, { signal });
}

/**
 * @param {number} chainId
 * @param {{ limit: number, before: number | null, signal?: AbortSignal }} options
 */
export function fetchTransactions(chainId, options) {
  const query = new URLSearchParams({ chainId: String(chainId), limit: String(options.limit) });
  if (options.before !== null) query.set('before', String(options.before));
  return call(`/transactions?${query}`, readTransactions, { signal: options.signal });
}

/**
 * @param {{ chainId: number, token: string, amountIn: string }} request
 * @param {AbortSignal} [signal]
 */
export function fetchQuote(request, signal) {
  return call('/swap/quote', readQuote, { body: request, signal });
}

/** @param {{ chainId: number, token: string, amountIn: string, minAmountOut: string }} request */
export function postSwap(request) {
  return call('/swap', readSwap, { body: request });
}

/**
 * Pause or resume a chain.
 * @param {{ chainId: number, paused: boolean }} request
 * @param {AbortSignal} [signal]
 */
export function postPause(request, signal) {
  return call('/chains/pause', readControlResponse, { body: request, signal });
}

/**
 * Set the targets of a chain. `targets: null` removes the list of the operators, so the deploy config applies again.
 * @param {{ chainId: number, targets: { address: string, label: string | null }[] | null }} request
 * @param {AbortSignal} [signal]
 */
export function postTargets(request, signal) {
  return call('/chains/targets', readControlResponse, { body: request, signal });
}

/**
 * @param {number} chainId
 * @param {string} id
 */
export function fetchSwapStatus(chainId, id) {
  const query = new URLSearchParams({ chainId: String(chainId), id });
  return call(`/swap/status?${query}`, readSwapStatus);
}
