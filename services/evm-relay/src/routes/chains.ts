// GET /v1/chains: the chains that the Worker serves, the gas mode and the relayer address. The wallet reads it when
// the Deposit flow opens, so it does not show a deposit address for a chain that the relay does not serve. The route
// makes no RPC call. It reads the control of each served chain (control.ts) and leaves out a paused chain. `mode` is the
// gas mode in effect (gas-mode.ts).
import { CONTROL_CACHE_MS } from '../admin/contract';
import { liveChains } from '../control';
import { notConfigured } from '../errors';
import { configInEffect } from '../gas-mode';
import { json } from '../http';
import { relayerAddress } from '../secrets';
import type { ChainsResponse, RequestContext } from '../types';

/**
 * The browser may keep the answer as long as an isolate keeps a control. An operator can pause a chain or change the
 * gas mode at any time, so the list and the mode can change without a deploy.
 */
const CACHE_CONTROL = `private, max-age=${CONTROL_CACHE_MS / 1000}`;

export async function chains(context: RequestContext): Promise<Response> {
  // The account route and the relay routes use the same parse and the same controls, so a listed chain is never
  // `unsupported_chain` there, unless an operator paused it after the read.
  const config = await configInEffect(context);
  const executor = relayerAddress(context.env);
  if (executor === null) throw notConfigured();
  const live = await liveChains(context, config);
  const body: ChainsResponse = { mode: config.gasMode, executor, chains: live.map(chain => chain.chainId) };
  return json(body, 200, { 'Cache-Control': CACHE_CONTROL });
}
