import { parseAlertDeepLink } from 'lib/alerts/deep-link';
import type { AlertInboxItem } from 'lib/alerts/types';
import type { PerpsStoreState } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';

export interface AlertMarginProof {
  alertId: string;
  accountPublicKey: string;
  network: string;
  burnerAddress: string;
}

export function positionOnSnapshot(snapshot: PerpsBurnerAccountSnapshot | undefined, coin: string) {
  const positions = snapshot?.clearinghouse?.assetPositions;
  return (
    positions?.find(entry => entry.position.coin === coin) ??
    positions?.find(entry => entry.position.coin.toUpperCase() === coin.toUpperCase())
  )?.position;
}

export function matchesAlertMarginItem(
  item: AlertInboxItem | undefined,
  proof: AlertMarginProof,
  coin: string
): boolean {
  return Boolean(
    item &&
    item.id === proof.alertId &&
    item.accountPublicKey === proof.accountPublicKey &&
    item.network === proof.network &&
    item.burnerAddress?.trim().toLowerCase() === proof.burnerAddress.toLowerCase() &&
    (item.kind === 'liquidation_urgent' || item.kind === 'liquidation_caution') &&
    parseAlertDeepLink(item.route).pathname.toUpperCase() === `/perps/position/${coin}`.toUpperCase()
  );
}

export function resolveCrossMarginAlertBurner(
  item: AlertInboxItem | undefined,
  scope: Omit<AlertMarginProof, 'burnerAddress'>,
  { markets, burners, burnerSnapshots }: Pick<PerpsStoreState, 'markets' | 'burners' | 'burnerSnapshots'>
) {
  const burnerAddress = item?.burnerAddress?.trim().toLowerCase();
  const coin = parseAlertDeepLink(item?.route).pathname.split('/')[3];
  if (
    !burnerAddress ||
    !coin ||
    !matchesAlertMarginItem(item, { ...scope, burnerAddress }, coin) ||
    !markets.some(market => market.coin.toUpperCase() === coin.toUpperCase())
  ) {
    return undefined;
  }

  const burner = burners.find(candidate => candidate.address.toLowerCase() === burnerAddress);
  const snapshot = burner ? burnerSnapshots[burner.index] : undefined;
  const position = positionOnSnapshot(snapshot, coin);
  const size = Number(position?.szi);
  if (
    snapshot?.address.toLowerCase() !== burnerAddress ||
    position?.leverage.type !== 'cross' ||
    !Number.isFinite(size) ||
    size === 0
  ) {
    return undefined;
  }
  return burner;
}
