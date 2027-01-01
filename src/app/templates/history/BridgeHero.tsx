import React, { FC } from 'react';

import { Icon, IconName } from 'app/icons/v2';
import { ReactComponent as ReceiveIcon } from 'app/icons/v2/receive-new.svg';
import { ReactComponent as SendIcon } from 'app/icons/v2/send-new.svg';
import { TokenLogo } from 'components/TokenLogo';
import { cn } from 'lib/ui/util';

import { TRANSACTION_COLORS } from './transactionUtils';

const MARKS = {
  send: <SendIcon className="size-3 [&_path]:fill-pure-white" />,
  receive: <ReceiveIcon className="size-3.5 [&_path]:fill-pure-white [&_path]:stroke-pure-white" />,
  failed: <Icon name={IconName.Close} size="xs" className="[&_path]:fill-pure-white [&_path]:stroke-pure-white" />
};

interface BridgeTokenLogoProps {
  faucetId: string | undefined;
  /** The way it crossed, or a cross on red once it failed. */
  mark?: keyof typeof MARKS;
  /** The arrow takes the Borrow colour, as the trips of a loan are listed. */
  borrow?: boolean;
}

/**
 * The hero logo of a bridge, on its success receipt and its Activity page: the token with the arrow of its direction
 * on the bridge slate, the colour every bridge is listed in.
 */
export const BridgeTokenLogo: FC<BridgeTokenLogoProps> = ({ faucetId, mark = 'send', borrow = false }) => (
  <TokenLogo
    faucetId={faucetId}
    size="2xl"
    className="size-18!"
    badge={
      <span
        className={cn('grid size-full place-items-center rounded-full', mark === 'failed' && 'bg-status-negative')}
        style={mark === 'failed' ? undefined : { backgroundColor: TRANSACTION_COLORS[borrow ? 'borrow' : 'bridge'] }}
        aria-hidden="true"
      >
        {MARKS[mark]}
      </span>
    }
  />
);
