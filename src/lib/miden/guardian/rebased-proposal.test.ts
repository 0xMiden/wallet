import type { ITransaction } from 'lib/miden/db/types';

import { OUTGOING_SPEND_TYPES, shortfallTargetOf } from './rebased-proposal';

it('includes register-name in OUTGOING_SPEND_TYPES and builds its shortfall target', () => {
  expect(OUTGOING_SPEND_TYPES.has('register-name')).toBe(true);
  expect(
    shortfallTargetOf({
      type: 'register-name',
      faucetId: 'mtst1miden',
      amount: 20_000_000n
    } as ITransaction)
  ).toEqual({ faucetId: 'mtst1miden', amount: 20_000_000n });
});

it('accounts for same-faucet claimPacket fee dust and refuses cross-faucet understatement', () => {
  expect(
    shortfallTargetOf({
      type: 'send',
      faucetId: 'mtst1native',
      amount: 1000n,
      extraInputs: {
        claimPacket: { slotCount: 3, feeDustPerSlot: '50', feeDustFaucetId: 'mtst1native' }
      }
    } as ITransaction)
  ).toEqual({ faucetId: 'mtst1native', amount: 1150n });

  expect(
    shortfallTargetOf({
      type: 'send',
      faucetId: 'mtst1token',
      amount: 1000n,
      extraInputs: {
        claimPacket: { slotCount: 3, feeDustPerSlot: '50', feeDustFaucetId: 'mtst1native' }
      }
    } as ITransaction)
  ).toBeUndefined();
});
