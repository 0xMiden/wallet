import {
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  subscribeEffectiveEndpoints
} from 'lib/miden-chain/effective-endpoints';

import { getMidenNameDeployment, subscribeMidenNameDeployments } from './deployment';

export function subscribeMidenNameScope(listener: () => void): () => void {
  const unsubscribeEndpoints = subscribeEffectiveEndpoints(listener);
  const unsubscribeDeployments = subscribeMidenNameDeployments(listener);
  return () => {
    unsubscribeEndpoints();
    unsubscribeDeployments();
  };
}

export function getMidenNameScope(): string {
  const network = getEffectiveNetworkName();
  const rpcUrl = getEffectiveRpcUrl();
  const deployment = getMidenNameDeployment(network);
  if (!deployment?.enabled) return JSON.stringify([network, rpcUrl]);
  return JSON.stringify([
    network,
    rpcUrl,
    deployment.registryAccountIdHex,
    deployment.paymentFaucetIdHex,
    deployment.registryCreationBlock
  ]);
}
