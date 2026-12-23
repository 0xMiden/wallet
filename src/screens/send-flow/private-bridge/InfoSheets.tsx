import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { FactRow, IconCircle } from 'components/ui/FactRow';
import { ListGroup } from 'components/ui/ListGroup';
import { crowdAt } from 'lib/private-bridge/privacy';
import type { PrivateBridgeCrowdPoint } from 'lib/remote-config/schema';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { hoursText } from './words';

interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const InfoSheet: React.FC<SheetProps & { title: string; screenKey: string; children: React.ReactNode }> = ({
  open,
  onOpenChange,
  title,
  screenKey,
  children
}) => (
  <Drawer open={open} onOpenChange={onOpenChange} screenKey={screenKey}>
    <DrawerContent className="pb-[calc(1rem+env(safe-area-inset-bottom))]">
      <DrawerHeader>
        <DrawerTitle>{title}</DrawerTitle>
      </DrawerHeader>
      <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto px-4">{children}</div>
    </DrawerContent>
  </Drawer>
);

/** Who can see what. It says openly that the release service can link the money to the user. */
export const WhoCanSeeSheet: React.FC<SheetProps & { networkName: string }> = ({ networkName, ...sheet }) => {
  const { t } = useTranslation();
  const facts = [
    {
      icon: IconName.Eye,
      title: t('privateBridgeEveryone'),
      description: t('privateBridgeEveryoneSees', { network: networkName })
    },
    { icon: IconName.Lock, title: t('privateBridgeService'), description: t('privateBridgeServiceSees') },
    { icon: IconName.User, title: t('privateBridgeOnlyYou'), description: t('privateBridgeOnlyYouCan') }
  ];
  return (
    <InfoSheet {...sheet} title={t('privateBridgeWhoCanSee')} screenKey="private-bridge-who">
      <ListGroup surface="plain" insetHairlines>
        {facts.map(({ icon, title, description }) => (
          <FactRow
            key={title}
            titleAs="h3"
            leading={
              <IconCircle>
                <Icon name={icon} size="xs" fill="currentColor" />
              </IconCircle>
            }
            title={title}
            description={description}
          />
        ))}
      </ListGroup>
    </InfoSheet>
  );
};

const TABLE_HOURS = [1, 6, 12, 24, 48, 72];

/** How the crowd is counted, and the same numbers as the chart in a table. */
export const CrowdSheet: React.FC<SheetProps & { crowd: readonly PrivateBridgeCrowdPoint[] }> = ({
  crowd,
  ...sheet
}) => {
  const { t } = useTranslation();
  const headClass = 'py-1.5 text-right text-caption-heading text-muted first:text-left';
  const cellClass = 'border-t border-hairline py-1.5 text-right text-value text-ink first:text-left';
  return (
    <InfoSheet {...sheet} title={t('privateBridgeAboutCrowd')} screenKey="private-bridge-crowd">
      <p className="text-body-sm text-muted">{t('privateBridgeAboutCrowdBody')}</p>
      <table className="mt-3 w-full tabular-nums">
        <thead>
          <tr>
            {[t('privateBridgeWait'), t('privateBridgeQuietDay'), t('privateBridgeTypicalDay')].map(name => (
              <th key={name} scope="col" className={headClass}>
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TABLE_HOURS.map(hours => {
            const { typical, quiet } = crowdAt(crowd, hours);
            return (
              <tr key={hours}>
                <td className={cellClass}>{hoursText(t, hours)}</td>
                <td className={cellClass}>{Math.max(1, quiet)}</td>
                <td className={cellClass}>{Math.max(1, typical)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </InfoSheet>
  );
};
