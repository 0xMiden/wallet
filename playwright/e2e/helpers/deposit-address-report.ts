import { test } from '@playwright/test';
import { sepolia } from 'viem/chains';

import { MIDEN_EXPLORER_ENDPOINTS, MIDEN_NETWORK_NAME } from '../../../src/lib/miden-chain/networks-config';

/**
 * The run report of the testnet deposit-address suite: each address and transaction of a run, with its block explorer
 * link, in the job log and in the Playwright report. A person who reads a failed run can open each link at once.
 *
 * Every value here is public chain data. A key or an RPC URL must never go through this module.
 */

const SEPOLIA_EXPLORER_URL = sepolia.blockExplorers.default.url;

/** The Etherscan page of a Sepolia transaction. */
export function sepoliaTxUrl(hash: string): string {
  return `${SEPOLIA_EXPLORER_URL}/tx/${hash}`;
}

/** The Etherscan page of a Sepolia address. */
export function sepoliaAddressUrl(address: string): string {
  return `${SEPOLIA_EXPLORER_URL}/address/${address}`;
}

/** The explorer page of an account on Miden testnet, or undefined when the wallet names no testnet explorer. */
export function midenTestnetAccountUrl(address: string): string | undefined {
  const base = MIDEN_EXPLORER_ENDPOINTS.get(MIDEN_NETWORK_NAME.TESTNET);
  return base === undefined ? undefined : `${base}/account/${address}`;
}

/** One line of the run report: the label, the value, and the link when there is one. */
export function reportLine(label: string, value: string, url?: string): string {
  return url === undefined ? `${label}: ${value}` : `${label}: ${value}  ${url}`;
}

/** Print one fact of the run to the job log, and keep it as an annotation in the Playwright report. */
export function reportFact(label: string, value: string, url?: string): void {
  console.log(`[deposit-address] ${reportLine(label, value, url)}`);
  test.info().annotations.push({ type: label, description: url === undefined ? value : `${value} ${url}` });
}
