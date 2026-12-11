import './RedPacketOpening.css';

import React, { FC } from 'react';

export const RedPacketOpening: FC<{ open: boolean; busy: boolean; compact?: boolean }> = ({ open, busy, compact }) => (
  <div
    className={compact ? 'red-packet-opening red-packet-opening--compact' : 'red-packet-opening'}
    data-testid="red-packet-opening"
    data-open={open}
    data-busy={busy}
    aria-hidden="true"
  >
    <div className="red-packet-opening__envelope">
      <div className="red-packet-opening__reverse" />
      <div className="red-packet-opening__insert" />
      <div className="red-packet-opening__pocket" />
      <div className="red-packet-opening__flap">
        <span className="red-packet-opening__seal" />
      </div>
      <div className="red-packet-opening__foil">
        <span />
        <span />
        <span />
        <span />
      </div>
    </div>
  </div>
);
