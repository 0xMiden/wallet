import React, { useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { ReactComponent as ChevronDownIcon } from 'app/icons/v2/chevron-down-lucide.svg';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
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
  includeMiden?: boolean;
  network?: BridgeNetworkId;
  requireSelection?: boolean;
  onSelect: (network: BridgeNetworkId) => void;
  testIdPrefix: string;
  /** `pill`: a compact chip under the address, as on the Send page. Defaults to the labelled row. */
  appearance?: 'row' | 'pill';
}

export const NetworkField: React.FC<NetworkFieldProps> = ({
  chain,
  includeMiden = false,
  network,
  requireSelection = false,
  onSelect,
  testIdPrefix,
  networks,
  appearance = 'row'
}) => {
  const { t } = useTranslation();
  const nested = useIsInDrawer();
  // Command opens the list as a dropdown, whose rows sit on the panel itself as the bridge pickers' do.
  const dropdown = useFlowPresentation() === 'command';
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLButtonElement>(null);
  const kind = chain === undefined ? undefined : sendNetworkKind(chain);
  const offered: readonly NetworkOption[] = networks ?? BRIDGE_NETWORKS;
  const options =
    chain === undefined
      ? includeMiden
        ? [{ id: 'miden', name: t('miden') }, ...offered]
        : offered
      : offered.filter(option => (option.kind ?? 'evm') === kind);
  const selected = options.find(option => option.id === network);
  const canPick = chain === undefined || kind === 'evm';
  const needsSelection = canPick && requireSelection && selected === undefined;
  const choosable = canPick && (options.length > 1 || (options.length === 1 && needsSelection));
  const single = options.length === 1 && !needsSelection ? options[0] : undefined;
  const destination = selected ?? single;
  const isMiden = chain === 'miden' || destination?.id === 'miden';

  const title = isMiden ? t('miden') : (destination?.name ?? t('selectNetwork'));
  const fieldTestId = choosable
    ? `${testIdPrefix}-network-picker`
    : `${testIdPrefix}-network-${isMiden ? 'miden' : destination?.id}`;
  // Empty, the pill is an outline beside the filled action pills; once a network is chosen it fills
  // with the token pill's grey (`input-bg`), a value rather than a prompt.
  const pillTone = isMiden || destination ? 'neutral' : 'outline';
  // With Miden on offer and nothing chosen yet, a globe stands in for a network logo.
  const unchosen = includeMiden && !isMiden && !destination;
  const logo = unchosen ? (
    <Icon name={IconName.Globe} size="md" className="text-muted" aria-hidden="true" />
  ) : (
    <NetworkLogo kind={isMiden ? 'miden' : 'ethereum'} network={destination?.id} />
  );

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
            ref={rowRef}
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
              ref={rowRef}
              title={title}
              avatar={
                unchosen ? (
                  <Icon name={IconName.Globe} size="lg" className="text-muted" aria-hidden="true" />
                ) : (
                  <NetworkLogo kind={isMiden ? 'miden' : 'ethereum'} network={destination?.id} size="md" />
                )
              }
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
        anchorRef={rowRef}
        screenKey={`${testIdPrefix}-destination-network`}
      >
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{t('selectNetwork')}</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 overflow-y-auto">
            <ListGroup surface="plain" className={dropdown ? 'p-2' : 'mx-4 mb-6'}>
              {options.map(option => (
                <ListRow
                  variant="choice"
                  key={option.id}
                  title={option.name}
                  avatar={
                    <NetworkLogo kind={option.id === 'miden' ? 'miden' : 'ethereum'} network={option.id} size="md" />
                  }
                  checked={network === option.id}
                  accent="send"
                  className={dropdown ? 'rounded-xl before:hidden' : undefined}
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
