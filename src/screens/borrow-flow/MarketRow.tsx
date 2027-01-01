import React, { FC, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { NetworkLogo } from 'components/NetworkChip';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { evmChainSlug } from 'lib/remote-config/chains';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from 'lib/ui/drawer';

import { marketTitle, rateText } from './format';
import { type BorrowMarketChoice, type MarketOption, marketLends } from './useBorrowMarket';

const Mark: FC<{ option: MarketOption }> = ({ option }) => (
  <span className="grid size-10 place-items-center">
    <NetworkLogo kind="ethereum" network={evmChainSlug(option.market.chainId)} size="md" />
  </span>
);

/** The market of a new loan: its name, its chain and its rate. With more than one market, a tap opens the picker. */
export const MarketRow: FC<{ choice: BorrowMarketChoice; className?: string }> = ({ choice, className }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { options, selected, select } = choice;
  if (!selected) return null;
  const rateOf = ({ state }: MarketOption) =>
    state && t('borrowReviewInterestValue', { rate: rateText(state.borrowRate) });
  const nameOf = ({ market }: MarketOption) => t('borrowMarketOn', marketTitle(market));
  const row = { avatar: <Mark option={selected} />, title: nameOf(selected), subtitle: rateOf(selected) ?? '—' };

  return (
    <div className={className}>
      {options.length > 1 ? (
        <ListRow {...row} accent="borrow" chevron onClick={() => setOpen(true)} data-testid="borrow-market" />
      ) : (
        <ListRow {...row} data-testid="borrow-market" />
      )}
      <Drawer open={open} onOpenChange={setOpen} screenKey="borrow-market">
        <DrawerContent
          className="pb-[calc(0.5rem+env(safe-area-inset-bottom))]"
          data-testid="borrow-market-sheet"
          aria-describedby={undefined}
        >
          <DrawerHeader>
            <DrawerTitle>{t('borrowMarketTitle')}</DrawerTitle>
          </DrawerHeader>
          <div role="radiogroup" aria-label={t('borrowMarketTitle')} className="px-4">
            <ListGroup>
              {options.map(option => (
                <ListRow
                  key={option.market.id}
                  avatar={<Mark option={option} />}
                  title={nameOf(option)}
                  subtitle={
                    option.state && !marketLends(option.state) ? t('borrowMarketClosed') : (rateOf(option) ?? '—')
                  }
                  radio
                  checked={option.market.id === selected.market.id}
                  accent="borrow"
                  onClick={() => {
                    select(option.market.id);
                    setOpen(false);
                  }}
                  data-testid={`borrow-market-${option.market.id}`}
                />
              ))}
            </ListGroup>
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
};
