import React, { FC } from 'react';

import { ReactComponent as SendIcon } from 'app/icons/v2/send-new.svg';
import { TokenLogo } from 'components/TokenLogo';

import { TRANSACTION_COLORS } from './transactionUtils';

/**
 * The hero logo of a bridge out of Miden, on its success receipt and its Activity page: the token with the send
 * arrow on the bridge slate, the colour every bridged send is listed in.
 */
export const BridgeTokenLogo: FC<{ faucetId: string | undefined }> = ({ faucetId }) => (
  <TokenLogo
    faucetId={faucetId}
    size="2xl"
    className="size-18!"
    badge={
      <span
        className="grid size-full place-items-center rounded-full"
        style={{ backgroundColor: TRANSACTION_COLORS.bridge }}
      >
        <SendIcon className="size-3 [&_path]:fill-pure-white" />
      </span>
    }
  />
);
