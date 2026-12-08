import React, { FC } from 'react';

import { TokenLogo } from 'components/TokenLogo';

/**
 * An amount led by its token's small logo, as a receipt or a detail row shows it. `faucetId` is the
 * token's Miden faucet (`TokenLogo` draws the default mark for one it does not know).
 */
export const TokenValue: FC<{ faucetId: string | undefined; children: React.ReactNode }> = ({ faucetId, children }) => (
  <span className="inline-flex items-center gap-1.5">
    <TokenLogo faucetId={faucetId} size="sm" className="size-5!" />
    {children}
  </span>
);

export default TokenValue;
