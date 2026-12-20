import type { Address } from 'viem';

import type { HyperliquidUserActionPayload } from 'lib/miden/perps-key/hyperliquid-digest';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import type { PlatformAuthCredential } from 'lib/platform-auth/types';
import type {
  PredictionsDiscoveredBurnerInput,
  PredictionsEnsureAgentResult,
  PredictionsSignL1ActionResult,
  PredictionsSignUserActionResult,
  RelaySignRequest,
  RelaySignResult
} from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

export interface PredictionsSignerPort {
  predictionsListBurners: (accountPublicKey: string) => Promise<PredictionsBurnerMetadata[]>;
  predictionsCreateBurner: (accountPublicKey: string, alias?: string) => Promise<PredictionsBurnerMetadata>;
  predictionsRenameBurner: (
    accountPublicKey: string,
    burnerIndex: number,
    alias: string
  ) => Promise<PredictionsBurnerMetadata[]>;
  predictionsRestoreBurners: (
    accountPublicKey: string,
    discovered: PredictionsDiscoveredBurnerInput[]
  ) => Promise<PredictionsBurnerMetadata[]>;
  predictionsPreviewBurnerAddresses: (
    accountPublicKey: string,
    startIndex: number,
    count: number
  ) => Promise<Array<{ index: number; address: Address }>>;
  predictionsEnsureAgent: (
    accountPublicKey: string,
    burnerIndex: number,
    opts?: { forceRotate?: boolean }
  ) => Promise<PredictionsEnsureAgentResult>;
  predictionsMarkAgentApproved: (accountPublicKey: string, burnerIndex: number, agentAddress: Address) => Promise<void>;
  predictionsSignL1Action: (
    accountPublicKey: string,
    burnerIndex: number,
    action: Record<string, unknown>,
    opts?: { vaultAddress?: Address; expiresAfter?: number }
  ) => Promise<PredictionsSignL1ActionResult>;
  predictionsSignUserAction: (
    accountPublicKey: string,
    burnerIndex: number,
    action: HyperliquidUserActionPayload,
    opts?: { credential?: string; platformCredential?: PlatformAuthCredential }
  ) => Promise<PredictionsSignUserActionResult>;
  predictionsSignBurnerEvmOp: (
    accountPublicKey: string,
    burnerIndex: number,
    request: RelaySignRequest
  ) => Promise<RelaySignResult>;
}

/**
 * Returns the frontend Predictions signing port backed by `useWalletStore` IPC actions.
 */
export function buildWalletPredictionsSigner(): PredictionsSignerPort {
  return {
    predictionsListBurners: accountPublicKey => useWalletStore.getState().predictionsListBurners(accountPublicKey),
    predictionsCreateBurner: (accountPublicKey, alias) =>
      useWalletStore.getState().predictionsCreateBurner(accountPublicKey, alias),
    predictionsRenameBurner: (accountPublicKey, burnerIndex, alias) =>
      useWalletStore.getState().predictionsRenameBurner(accountPublicKey, burnerIndex, alias),
    predictionsRestoreBurners: (accountPublicKey, discovered) =>
      useWalletStore.getState().predictionsRestoreBurners(accountPublicKey, discovered),
    predictionsPreviewBurnerAddresses: (accountPublicKey, startIndex, count) =>
      useWalletStore.getState().predictionsPreviewBurnerAddresses(accountPublicKey, startIndex, count),
    predictionsEnsureAgent: (accountPublicKey, burnerIndex, opts) =>
      useWalletStore.getState().predictionsEnsureAgent(accountPublicKey, burnerIndex, opts),
    predictionsMarkAgentApproved: (accountPublicKey, burnerIndex, agentAddress) =>
      useWalletStore.getState().predictionsMarkAgentApproved(accountPublicKey, burnerIndex, agentAddress),
    predictionsSignL1Action: (accountPublicKey, burnerIndex, action, opts) =>
      useWalletStore.getState().predictionsSignL1Action(accountPublicKey, burnerIndex, action, opts),
    predictionsSignUserAction: (accountPublicKey, burnerIndex, action, opts) =>
      useWalletStore.getState().predictionsSignUserAction(accountPublicKey, burnerIndex, action, opts),
    predictionsSignBurnerEvmOp: (accountPublicKey, burnerIndex, request) =>
      useWalletStore.getState().predictionsSignBurnerEvmOp(accountPublicKey, burnerIndex, request)
  };
}
