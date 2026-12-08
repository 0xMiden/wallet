import { readReceiptExtra } from './history-receipt';

it('round-trips the closed unconfirmed bridge reply marker without provider error text', () => {
  const errorId = 'bridgeWalletReplyUnconfirmed';
  const projected = readReceiptExtra('bridged-receive', { errorId, error: 'opaque provider fixture' });

  expect(projected).toEqual({ errorId });
  expect(readReceiptExtra('bridged-receive', JSON.parse(JSON.stringify(projected)))).toEqual({ errorId });
  expect(readReceiptExtra('bridged-receive', { errorId: 'unknown-fixture-error' })).toBeUndefined();
  expect(readReceiptExtra('bridged-send', { errorId })).toBeUndefined();
});
