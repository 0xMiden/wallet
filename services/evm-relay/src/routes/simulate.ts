// POST /v1/simulate: simulate a Calibur batch via `debug_traceCall` (falling back to `eth_call` + `eth_estimateGas`)
// to show asset & approval diffs before signing. Never logs the request body or RPC URL.
import { ChainIntegrityError, RpcUnavailableError } from '../chain';
import { liveChain, servedChain } from '../control';
import { ApiError, invalidRequest, notConfigured } from '../errors';
import { configInEffect } from '../gas-mode';
import { json, readJson } from '../http';
import { address, safeInteger, shape } from '../parse';
import { encodeSelfExecution } from '../quote-gas';
import { limitReadAddress } from '../rate-limit';
import { relayerAddress } from '../secrets';
import type { RequestContext, SimulateResponse } from '../types';
import { checkAllowedCalls, parseCalls, parsed } from './relay';

const CACHE_CONTROL = 'private, no-store';

export async function simulate(context: RequestContext): Promise<Response> {
  const config = await configInEffect(context);
  const relayer = relayerAddress(context.env);
  if (relayer === null) throw notConfigured();
  const body = await readJson(context.request);
  const request = parsed(() => {
    const fields = shape(body, 'body', ['chainId', 'evmAddress', 'calls']);
    return {
      chainId: safeInteger(fields.chainId, 'chainId', 1),
      evmAddress: address(fields.evmAddress, 'evmAddress'),
      calls: parseCalls(fields.calls)
    };
  });
  // A paused chain answers as a chain that is not served, and an operator's target list applies, as in a relay.
  const chain = await liveChain(context, servedChain(config, request.chainId));
  if (request.evmAddress === relayer) throw invalidRequest('evmAddress must not be the relayer.');
  checkAllowedCalls(chain, request.calls);
  await limitReadAddress(context, request.evmAddress);

  if (context.reader.simulateBatch === undefined) throw notConfigured();
  const data = encodeSelfExecution(request.calls);
  let result;
  try {
    result = await context.reader.simulateBatch(chain, { evmAddress: request.evmAddress, data });
  } catch (error) {
    if (error instanceof RpcUnavailableError) {
      throw new ApiError(502, 'rpc_unavailable', 'The chain RPC does not answer.');
    }
    if (error instanceof ChainIntegrityError) {
      console.error(`evm-relay: ${error.message}`);
      throw new ApiError(503, 'service_unavailable', 'The service is not available.');
    }
    throw error;
  }

  const response: SimulateResponse = {
    ok: result.ok,
    gasEstimate: result.gasEstimate === null ? null : result.gasEstimate.toString(),
    limitedSimulation: result.limitedSimulation,
    assetChanges: result.assetChanges,
    approvalChanges: result.approvalChanges,
    ...(result.revertReason !== undefined ? { revertReason: result.revertReason } : {})
  };
  return json(response, 200, { 'Cache-Control': CACHE_CONTROL });
}
