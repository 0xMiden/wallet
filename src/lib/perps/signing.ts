import type { Address } from 'viem';

import type { AuthPurpose } from 'lib/auth/auth-purpose';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import type { HyperliquidUserActionPayload } from 'lib/miden/perps-key/hyperliquid-digest';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import type {
  PerpsDiscoveredBurnerInput,
  PerpsEnsureAgentResult,
  PerpsSignL1ActionResult,
  PerpsSignUserActionResult,
  RelaySignRequest,
  RelaySignResult
} from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

export interface PerpsSignerPort {
  perpsListBurners: (accountPublicKey: string) => Promise<PerpsBurnerMetadata[]>;
  perpsCreateBurner: (accountPublicKey: string, alias?: string) => Promise<PerpsBurnerMetadata>;
  perpsRenameBurner: (accountPublicKey: string, burnerIndex: number, alias: string) => Promise<PerpsBurnerMetadata[]>;
  perpsRestoreBurners: (
    accountPublicKey: string,
    discovered: PerpsDiscoveredBurnerInput[]
  ) => Promise<PerpsBurnerMetadata[]>;
  perpsPreviewBurnerAddresses: (
    accountPublicKey: string,
    startIndex: number,
    count: number
  ) => Promise<Array<{ index: number; address: Address }>>;
  perpsEnsureAgent: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<PerpsEnsureAgentResult>;
  perpsMarkAgentApproved: (accountPublicKey: string, burnerIndex: number, agentAddress: Address) => Promise<void>;
  perpsSignL1Action: (
    accountPublicKey: string,
    burnerIndex: number,
    action: Record<string, unknown>,
    opts?: { vaultAddress?: Address; expiresAfter?: number }
  ) => Promise<PerpsSignL1ActionResult>;
  perpsSignUserAction: (
    accountPublicKey: string,
    burnerIndex: number,
    action: HyperliquidUserActionPayload,
    opts?: { credential?: string; platformCredential?: PlatformAuthCredential; authPurpose?: AuthPurpose }
  ) => Promise<PerpsSignUserActionResult>;
  perpsSignBurnerEvmOp: (
    accountPublicKey: string,
    burnerIndex: number,
    request: RelaySignRequest
  ) => Promise<RelaySignResult>;
}

/**
 * Returns the default frontend signing port backed by `useWalletStore` IPC actions.
 * Keys never leave Vault.
 */
export function buildWalletPerpsSigner(): PerpsSignerPort {
  return {
    perpsListBurners: accountPublicKey => useWalletStore.getState().perpsListBurners(accountPublicKey),
    perpsCreateBurner: (accountPublicKey, alias) =>
      useWalletStore.getState().perpsCreateBurner(accountPublicKey, alias),
    perpsRenameBurner: (accountPublicKey, burnerIndex, alias) =>
      useWalletStore.getState().perpsRenameBurner(accountPublicKey, burnerIndex, alias),
    perpsRestoreBurners: (accountPublicKey, discovered) =>
      useWalletStore.getState().perpsRestoreBurners(accountPublicKey, discovered),
    perpsPreviewBurnerAddresses: (accountPublicKey, startIndex, count) =>
      useWalletStore.getState().perpsPreviewBurnerAddresses(accountPublicKey, startIndex, count),
    perpsEnsureAgent: (accountPublicKey, burnerIndex, opts) =>
      useWalletStore.getState().perpsEnsureAgent(accountPublicKey, burnerIndex, opts),
    perpsMarkAgentApproved: (accountPublicKey, burnerIndex, agentAddress) =>
      useWalletStore.getState().perpsMarkAgentApproved(accountPublicKey, burnerIndex, agentAddress),
    perpsSignL1Action: (accountPublicKey, burnerIndex, action, opts) =>
      useWalletStore.getState().perpsSignL1Action(accountPublicKey, burnerIndex, action, opts),
    perpsSignUserAction: (accountPublicKey, burnerIndex, action, opts) =>
      useWalletStore.getState().perpsSignUserAction(accountPublicKey, burnerIndex, action, opts),
    perpsSignBurnerEvmOp: (accountPublicKey, burnerIndex, request) =>
      useWalletStore.getState().perpsSignBurnerEvmOp(accountPublicKey, burnerIndex, request)
  };
}
