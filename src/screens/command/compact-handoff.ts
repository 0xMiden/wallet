import type { CommandPrefillHandoff, OrchestratorWalletContext } from 'lib/command-ai/orchestrator';
import { normalizeMidenIdToHex } from 'lib/epoch/bridge';
import { navigate } from 'lib/woozie';
import { getBridgeNetwork } from 'screens/send-flow/bridge-networks';
import { notifyCompactSendHandoff, setSendDraft } from 'screens/send-flow/send-draft';

/**
 * Opens a finished request on the phone's own screens, filled in. Command keeps its drafts in a context the phone does
 * not have, so each flow gets its values the way it already takes them: Send through its draft or its review link, Swap
 * and Earn through theirs. A deposit opens empty, since the amount belongs to the wallet the money comes from.
 */
export function openCompactHandoff(handoff: CommandPrefillHandoff, wallet: OrchestratorWalletContext): void {
  if (handoff.action === 'send') {
    const { amount, recipientAddress, tokenId, bridgeNetwork, bridgeRoute } = handoff.draft;
    if (!handoff.jumpToConfirm) {
      setSendDraft({ amount, recipientAddress, tokenId, bridgeNetwork, bridgeRoute });
      notifyCompactSendHandoff();
    }
    navigate(handoff.path);
    return;
  }
  if (handoff.action === 'swap') {
    const { payTokenId, receiveTokenId, payAmount } = handoff.draft;
    const params = new URLSearchParams({ from: payTokenId, to: receiveTokenId, amount: payAmount });
    navigate(`/swap?${params.toString()}`);
    return;
  }
  // The phone has no bridge-out page: money leaves Miden through Send.
  if (handoff.action === 'bridge' && handoff.draft.direction === 'out') {
    const route = wallet.bridgeRoutes.find(item => item.id === handoff.draft.route);
    const faucet = route?.midenFaucetId && normalizeMidenIdToHex(route.midenFaucetId);
    const tokenId = faucet && wallet.balances.find(row => normalizeMidenIdToHex(row.tokenId) === faucet)?.tokenId;
    const recipientAddress = handoff.draft.externalAccountId;
    if (!tokenId) {
      navigate('/send');
      return;
    }
    if (!recipientAddress) {
      navigate(`/send?${new URLSearchParams({ tokenId }).toString()}`);
      return;
    }
    const network = getBridgeNetwork(route.destinationNetwork.replace(/-mainnet$/, ''))?.id;
    setSendDraft({
      amount: handoff.draft.amount,
      recipientAddress,
      tokenId,
      bridgeNetwork: network,
      bridgeRoute:
        handoff.draft.route === 'agglayer' || handoff.draft.route === 'epoch' ? handoff.draft.route : undefined
    });
    notifyCompactSendHandoff();
    navigate('/send');
    return;
  }
  if (handoff.action === 'earn' && handoff.draft.amount && !handoff.path.includes('?')) {
    navigate(`${handoff.path}?${new URLSearchParams({ amount: handoff.draft.amount }).toString()}`);
    return;
  }
  navigate(handoff.path);
}
