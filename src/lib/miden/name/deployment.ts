import { createListenerSet } from 'lib/listener-set';

export interface MidenNameDeployment {
  enabled: boolean;
  registryAccountIdHex: string;
  paymentFaucetIdHex: string;
  registryCreationBlock: number;
}

const deployments = new Map<string, MidenNameDeployment>();
const listeners = createListenerSet();

export const subscribeMidenNameDeployments = listeners.subscribe;

export function getMidenNameDeployment(network: string): MidenNameDeployment | undefined {
  return deployments.get(network);
}

export function setMidenNameDeployment(network: string, deployment: MidenNameDeployment | undefined): void {
  const current = deployments.get(network);
  if (deployment === undefined) {
    if (!deployments.delete(network)) return;
  } else {
    if (
      current?.enabled === deployment.enabled &&
      current.registryAccountIdHex === deployment.registryAccountIdHex &&
      current.paymentFaucetIdHex === deployment.paymentFaucetIdHex &&
      current.registryCreationBlock === deployment.registryCreationBlock
    )
      return;
    deployments.set(network, deployment);
  }
  listeners.notify();
}
