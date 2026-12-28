// GET /v1/relay/{id}: the state of a stored relay. The id does not name its chain, so the route asks the Sender of each
// served chain in chain id order, or only the chain of the `chainId` query. It reads the Sender storage only, never
// the chain. The served chains are the same in both gas modes, so it parses the config in GAS_MODE and does not apply
// the gas mode setting: a stored relay answers in any mode. The env is the env in effect (router.ts), so the chains
// that only the dashboard serves are asked too.
import { chainOf } from './account';
import { answer } from './relay';
import { routeConfig } from '../config';
import { ApiError } from '../errors';
import type { Hex } from '../parse';
import type { RequestContext } from '../types';

export async function relayStatus(context: RequestContext, id: Hex): Promise<Response> {
  const config = routeConfig(context.env);
  const query = context.url.searchParams.get('chainId');
  const chainIds = query === null ? [...config.chains.keys()] : [chainOf(config, query).chainId];
  for (const chainId of chainIds) {
    const sender = context.senders(chainId);
    const job = sender.refresh ? await sender.refresh(id) : await sender.get(id);
    if (job !== null) return answer(job);
  }
  throw new ApiError(404, 'not_found', 'The relay does not exist.');
}
