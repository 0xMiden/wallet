import React, { useState } from 'react';

import { useTranslation } from 'react-i18next';

import { ReactComponent as ChevronDownIcon } from 'app/icons/v2/chevron-down-lucide.svg';
import { NetworkLogo } from 'components/NetworkChip';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { Pill } from 'components/ui/Pill';
import { SectionHeader } from 'components/ui/SectionHeader';
import type { NearIntentsAddressKind } from 'lib/one-click/types';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, useIsInDrawer } from 'lib/ui/drawer';
import { AddressChain } from 'utils/miden';

import { BRIDGE_NETWORKS, BridgeNetwork, BridgeNetworkId } from './bridge-networks';
import { sendNetworkKind } from './send-network-kind';

/** A destination network the field can offer. A network with no `kind` is an EVM network. */
export type NetworkOption = Pick<BridgeNetwork, 'id' | 'name'> & { kind?: NearIntentsAddressKind };

export interface NetworkFieldProps {
  networks?: readonly NetworkOption[];
  /** Omit the chain to offer every configured destination before the address is valid. */
  chain?: AddressChain;
  network?: BridgeNetworkId;
  requireSelection?: boolean;
  onSelect: (network: BridgeNetworkId) => void;
  testIdPrefix: string;
  /** `pill`: a compact chip under the address, as on the Send page. Defaults to the labelled row. */
  appearance?: 'row' | 'pill';
}

export const NetworkField: React.FC<NetworkFieldProps> = ({
  chain,
  network,
  requireSelection = false,
  onSelect,
  testIdPrefix,
  networks,
  appearance = 'row'
}) => {
  const { t } = useTranslation();
  const nested = useIsInDrawer();
  const [open, setOpen] = useState(false);
  const kind = chain === undefined ? undefined : sendNetworkKind(chain);
  const offered: readonly NetworkOption[] = networks ?? BRIDGE_NETWORKS;
  const options = chain === undefined ? offered : offered.filter(option => (option.kind ?? 'evm') === kind);
  const selected = options.find(option => option.id === network);
  const canPick = chain === undefined || kind === 'evm';
  const needsSelection = canPick && requireSelection && selected === undefined;
  const choosable = canPick && (options.length > 1 || (options.length === 1 && needsSelection));
  const single = options.length === 1 && !needsSelection ? options[0] : undefined;
  const destination = selected ?? single;
  const isMiden = chain === 'miden';

  const title = isMiden ? t('miden') : (destination?.name ?? t('selectNetwork'));
  const fieldTestId = choosable
    ? `${testIdPrefix}-network-picker`
    : `${testIdPrefix}-network-${isMiden ? 'miden' : destination?.id}`;
  // Empty, the pill is an outline beside the filled action pills; once a network is chosen it fills
  // with the token pill's grey (`input-bg`), a value rather than a prompt.
  const pillTone = isMiden || destination ? 'neutral' : 'outline';
  const logo = <NetworkLogo kind={isMiden ? 'miden' : 'ethereum'} network={destination?.id} />;

  return (
    <div data-testid={`${testIdPrefix}-network-options`}>
      {appearance === 'pill' ? (
        choosable ? (
          <Pill
            size="lg"
            tone={pillTone}
            className={pillTone === 'neutral' ? 'bg-input-bg' : undefined}
            icon={logo}
            trailingIcon={<ChevronDownIcon className="stroke-muted" aria-hidden="true" />}
            onClick={() => setOpen(true)}
            aria-haspopup="dialog"
            data-testid={fieldTestId}
          >
            {title}
          </Pill>
        ) : (
          <Pill
            size="lg"
            tone={pillTone}
            className={pillTone === 'neutral' ? 'bg-input-bg' : undefined}
            icon={logo}
            data-testid={fieldTestId}
          >
            {title}
          </Pill>
        )
      ) : (
        <>
          <SectionHeader>{t('network')}</SectionHeader>
          <ListGroup surface="outline">
            <ListRow
              title={title}
              avatar={<NetworkLogo kind={isMiden ? 'miden' : 'ethereum'} network={destination?.id} size="md" />}
              onClick={choosable ? () => setOpen(true) : undefined}
              chevron={choosable}
              accent="send"
              data-testid={fieldTestId}
            />
          </ListGroup>
        </>
      )}
      <Drawer
        nested={nested}
        open={open && choosable}
        onOpenChange={setOpen}
        screenKey={`${testIdPrefix}-destination-network`}
      >
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{t('selectNetwork')}</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 overflow-y-auto">
            <ListGroup surface="plain" className="mx-4 mb-6">
              {options.map(option => (
                <ListRow
                  variant="choice"
                  key={option.id}
                  title={option.name}
                  avatar={<NetworkLogo kind="ethereum" network={option.id} size="md" />}
                  checked={network === option.id}
                  accent="send"
                  onClick={() => {
                    onSelect(option.id);
                    setOpen(false);
                  }}
                  data-testid={`${testIdPrefix}-network-${option.id}`}
                />
              ))}
            </ListGroup>
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
};
