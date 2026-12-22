import type { Address, Hex } from 'viem';

import { resolveShieldUsdcAddress, shieldChainById } from '../constants';
import { readMulticallNativeAndTokens } from '../multicall';

export const DEFAULT_SCAN_SITE_BATCH = 10;
export const DEFAULT_SCAN_EPOCHS_PER_SITE = 3;

export interface PreviewShieldAddress {
  siteIndex: number;
  epoch: number;
  address: Address;
}

export interface DiscoveredShieldBurner {
  siteIndex: number;
  epoch: number;
  address: Address;
  nativeWei: bigint;
  usdcBalance: bigint;
  hasPastActivity: boolean;
}

export interface ShieldRecoveryScanResult {
  discovered: DiscoveredShieldBurner[];
  scannedCount: number;
  nextSiteIndex: number;
}

/**
 * Deterministically scans gaps of `siteIndex` x `epoch` addresses (10 x 3 by default) via Multicall3
 * and optional log hint queries to recover funded or active Burner Shields from seed phrase alone.
 */
export async function scanShieldRecoveryBatch(params: {
  chainId: number;
  startSiteIndex?: number;
  siteBatchSize?: number;
  epochsPerSite?: number;
  previewAddresses: (
    startSiteIndex: number,
    siteCount: number,
    epochsPerSite: number
  ) => Promise<PreviewShieldAddress[]>;
  ethCall: (to: Address, data: Hex) => Promise<Hex>;
  hasTransferOrAuthActivity?: (chainId: number, addresses: readonly Address[]) => Promise<ReadonlySet<Address>>;
}): Promise<ShieldRecoveryScanResult> {
  const chainMeta = shieldChainById(params.chainId);
  if (!chainMeta) throw new Error(`Unsupported Shield chain ${params.chainId}`);

  const startSiteIndex = params.startSiteIndex ?? 0;
  const siteBatchSize = params.siteBatchSize ?? DEFAULT_SCAN_SITE_BATCH;
  const epochsPerSite = params.epochsPerSite ?? DEFAULT_SCAN_EPOCHS_PER_SITE;

  const derived = await params.previewAddresses(startSiteIndex, siteBatchSize, epochsPerSite);
  if (derived.length === 0) {
    return { discovered: [], scannedCount: 0, nextSiteIndex: startSiteIndex + siteBatchSize };
  }

  const usdcAddress = resolveShieldUsdcAddress(params.chainId) ?? chainMeta.usdc;
  const results = await readMulticallNativeAndTokens(
    params.ethCall,
    derived.map(entry => ({ account: entry.address, tokens: [usdcAddress] }))
  );
  if (results.length !== derived.length) {
    throw new Error(`Multicall3 returned ${results.length} results for ${derived.length} recovery addresses`);
  }

  const activeSet = params.hasTransferOrAuthActivity
    ? await params.hasTransferOrAuthActivity(
        params.chainId,
        derived.map(d => d.address)
      )
    : new Set<Address>();

  const discovered: DiscoveredShieldBurner[] = [];
  derived.forEach((entry, idx) => {
    const mc = results[idx];
    if (!mc || mc.tokenBalances.length !== 1 || mc.tokenBalances[0] === undefined) {
      throw new Error(`Multicall3 returned incomplete balances for recovery address ${entry.address}`);
    }
    const nativeWei = mc.nativeWei;
    const usdcBalance = mc.tokenBalances[0];
    const lowerAddr = entry.address.toLowerCase() as Address;
    const hasPastActivity = activeSet.has(lowerAddr) || activeSet.has(entry.address);
    if (nativeWei > 0n || usdcBalance > 0n || hasPastActivity) {
      discovered.push({
        siteIndex: entry.siteIndex,
        epoch: entry.epoch,
        address: lowerAddr,
        nativeWei,
        usdcBalance,
        hasPastActivity
      });
    }
  });

  return {
    discovered,
    scannedCount: derived.length,
    nextSiteIndex: startSiteIndex + siteBatchSize
  };
}
