import React, { useSyncExternalStore, FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { MidenNameClaimSlot } from 'app/templates/MidenNameClaimSlot';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { isMidenNameSupported } from 'lib/miden/name/config';
import { formatMidenName } from 'lib/miden/name/encoding';
import {
  ownedLabelOf,
  phaseOf,
  registerNameInputsOf,
  uiStateOf,
  useMidenNameRegistrations
} from 'lib/miden/name/registrations';
import { subscribeMidenNameScope } from 'lib/miden/name/scope';
import { navigate } from 'lib/woozie';

interface MidenNameReceiveRowProps {
  address: string;
}

/**
 * The Miden Name row under the Receive action tiles, in its own list group. It
 * shows the owned name, the claim in progress, or the offer to claim a name.
 * Nothing shows on a network with no Miden Name deployment.
 */
export const MidenNameReceiveRow: FC<MidenNameReceiveRowProps> = ({ address }) => {
  const supported = useSyncExternalStore(subscribeMidenNameScope, isMidenNameSupported);
  const { t } = useTranslation();
  const { rows, loaded } = useMidenNameRegistrations(supported ? address : undefined);

  if (!supported) return null;

  const ownedLabel = ownedLabelOf(rows);
  // The rows are newest first, so this is the newest claim in progress.
  const liveClaim = rows.find(row => uiStateOf(phaseOf(row)) === 'claiming');
  const liveLabel = liveClaim ? registerNameInputsOf(liveClaim)?.label : undefined;
  const icon = <Icon name={IconName.User} size="xs" />;

  if (ownedLabel !== undefined) {
    return (
      <ListGroup data-testid="receive-miden-name-group">
        <ListRow
          icon={icon}
          title={t('midenName')}
          subtitle={formatMidenName(ownedLabel)}
          chevron
          onClick={() => navigate('/settings/miden-name')}
          data-testid="receive-miden-name"
        />
      </ListGroup>
    );
  }

  if (liveClaim !== undefined && liveLabel !== undefined) {
    return (
      <ListGroup data-testid="receive-miden-name-group">
        <ListRow
          icon={icon}
          title={t('midenName')}
          subtitle={t('midenNameClaiming', { name: formatMidenName(liveLabel) })}
          chevron
          onClick={() => navigate(`/miden-name/status/${encodeURIComponent(liveClaim.id)}`)}
          data-testid="receive-miden-name"
        />
      </ListGroup>
    );
  }

  // No name yet: the same dashed slot as the top of Settings, so the offer looks the same everywhere.
  return loaded ? <MidenNameClaimSlot data-testid="receive-miden-name" /> : null;
};
