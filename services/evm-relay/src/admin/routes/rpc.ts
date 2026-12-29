// POST /admin/api/rpc: the JSON-RPC endpoint of a chain at run time (src/rpc-settings.ts). The settings instance stores
// the endpoint, the operator and the time, and the change log entry, in one transaction (src/gas-mode.ts). After the
// write, the route updates the cache of the isolate, so the public routes of this isolate use the endpoint at once. The
// other isolates, and the Sender of the chain, use it at most CONTROL_CACHE_MS later.
//
// The rules:
// - A new URL passes `checkRpcUrl`, then the endpoint must answer `eth_chainId` with this chain id.
// - A chain with no secret `RPC_URL_<chainId>` and no dashboard endpoint becomes a served chain. The config parser of
//   the Worker must accept it in the gas mode in effect (for example, `deduct` needs a native price of the chain).
// - `url: null` removes the dashboard endpoint. A chain with a secret goes back to it. A chain with no secret is no
//   longer served, so the route refuses the removal while its Sender holds a pending relay.
// - The URL is write-only: no answer, log line or change log entry holds it. The page gets the host.
import { ConfigError, parseRelayConfig, servedChainIds, type GasMode } from '../../config';
import { ApiError, invalidRequest } from '../../errors';
import type { RpcWriteResult, SettingsRecord } from '../../gas-mode';
import { json, readJson } from '../../http';
import { fail, safeInteger, shape } from '../../parse';
import { parsed } from '../../routes/relay';
import { checkRpcChainId, checkRpcUrl, deployRpcUrl, rpcHostOf, rpcViewOf } from '../../rpc-settings';
import { relayerAddress } from '../../secrets';
import {
  MAX_DASHBOARD_RPC,
  type AdminContext,
  type AdminHandler,
  type RpcRequest,
  type RpcResponse
} from '../contract';

/** The network check of a new endpoint. The tests give a fake. */
export type RpcChecker = (url: string, chainId: number) => Promise<void>;

function parseRequest(body: Record<string, unknown>): RpcRequest {
  const fields = shape(body, 'body', ['chainId', 'url']);
  const { url } = fields;
  if (url !== null && typeof url !== 'string') fail('url', 'must be null or a string');
  return { chainId: safeInteger(fields.chainId, 'chainId', 1), url };
}

const serviceUnavailable = (): ApiError => new ApiError(503, 'service_unavailable', 'The service is not available.');

/**
 * A chain that the Worker does not serve yet must pass the config parser in the gas mode in effect. The message of a
 * refusal names a setting and a chain id, never a value.
 */
function checkNewChain(context: AdminContext, chainId: number, mode: GasMode): void {
  const chainIds = [...servedChainIds(context.env), chainId];
  try {
    parseRelayConfig(context.env.RELAY_CONFIG, mode, chainIds, relayerAddress(context.env));
  } catch (error) {
    if (error instanceof ConfigError) throw invalidRequest(error.message);
    throw error;
  }
}

/** Refuse the removal while the Sender of the chain holds a pending relay. A Sender that does not answer is `503`. */
async function checkNoPending(context: AdminContext, chainId: number): Promise<void> {
  let pending: number;
  try {
    pending = (await context.senders(chainId).stats()).pending;
  } catch {
    // A fixed text and the chain id only.
    console.error(`evm-relay: the Sender of chain ${chainId} did not answer before an endpoint removal.`);
    throw serviceUnavailable();
  }
  if (pending > 0) throw new ApiError(409, 'busy', 'The chain has pending relays.');
}

/** Store the change. A storage failure is `503`, and nothing is known to have changed. */
async function store(context: AdminContext, chainId: number, url: string | null): Promise<SettingsRecord> {
  const deploy = deployRpcUrl(context.deployEnv, chainId);
  let result: RpcWriteResult;
  try {
    result = await context.settings.setRpc({
      chainId,
      url,
      operator: context.operator.email,
      deployHost: deploy === null ? null : rpcHostOf(deploy)
    });
  } catch {
    // A fixed text only.
    console.error('evm-relay: the RPC setting could not be stored.');
    throw serviceUnavailable();
  }
  switch (result.status) {
    case 'ok':
      return result.record;
    case 'not_found':
      throw invalidRequest('The chain has no dashboard endpoint.');
    case 'limit':
      throw invalidRequest(`The dashboard can set at most ${MAX_DASHBOARD_RPC} endpoints.`);
  }
}

/** The POST /admin/api/rpc handler over a network check. */
export function createSetRpc(check: RpcChecker): AdminHandler {
  return async context => {
    const body = await readJson(context.request);
    const request = parsed(() => parseRequest(body));
    const { chainId } = request;
    const url = request.url === null ? null : checkRpcUrl(request.url);
    // The value that the gate read (from the settings, not the cache), so no second Durable Object call.
    const current = await context.controls.settings(context.settings);
    const dashboard = current.rpc.find(setting => setting.chainId === chainId)?.url ?? null;
    const hasDeploy = deployRpcUrl(context.deployEnv, chainId) !== null;

    if (url === null) {
      if (dashboard === null) throw invalidRequest('The chain has no dashboard endpoint.');
      if (!hasDeploy) await checkNoPending(context, chainId);
    } else {
      const set = current.rpc.filter(setting => setting.url !== null).length;
      if (dashboard === null && set >= MAX_DASHBOARD_RPC) {
        throw invalidRequest(`The dashboard can set at most ${MAX_DASHBOARD_RPC} endpoints.`);
      }
      if (!context.config.chains.has(chainId)) {
        checkNewChain(context, chainId, current.gasMode.mode ?? context.config.gasMode);
      }
      await check(url, chainId);
    }

    const record = await store(context, chainId, url);
    context.controls.storeSettings(record);
    const answer: RpcResponse = { chainId, rpc: rpcViewOf(context.deployEnv, record.rpc, chainId), logged: true };
    return json(answer);
  };
}

export const setRpc: AdminHandler = createSetRpc((url, chainId) => checkRpcChainId(url, chainId));
