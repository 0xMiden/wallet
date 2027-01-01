import { accounts, native } from 'lib/bridge/testing/fixtures';
import { queueOutgoingTransaction } from 'lib/miden/spending-limits/queue';
import { initiateBridgedSendTransaction } from 'lib/miden/transaction/initiate';

import { burnSdk } from './testing/burn-sdk';

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  ...jest.requireActual<typeof import('./testing/burn-sdk')>('./testing/burn-sdk').burnSdk()
}));
jest.mock('lib/miden/spending-limits/queue', () => ({
  get spendsOf() {
    return jest.requireActual<typeof import('lib/miden/spending-limits/queue')>('lib/miden/spending-limits/queue')
      .spendsOf;
  },
  queueOutgoingTransaction: jest.fn()
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => 'testnet'
}));
jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () => jest.requireActual('lib/bridge/testing/fixtures').referenceSnapshot('testnet')
}));

// The native binding takes plain arrays where the browser binding takes Uint8Array and NoteArray.
function burn(domain: number) {
  const sdk = burnSdk();
  const note = sdk.Note.createXReserveBurnNote(
    sdk.AccountId.fromHex(accounts.midenAccount),
    sdk.AccountId.fromHex(native.faucetId),
    1_000_000n,
    domain,
    Buffer.from(accounts.evmAddress.slice(2).padStart(64, '0'), 'hex')
  );
  const bytes = new sdk.TransactionRequestBuilder().withOwnOutputNotes([note]).build().serialize();
  return { bytes: new Uint8Array(bytes), id: String(note.id().toString()) };
}

beforeEach(() => jest.clearAllMocks());

function queueBurn(encoded: number, declared: number, sourceNetwork = 'testnet') {
  const { bytes, id } = burn(encoded);
  const original = bytes.slice();
  const authorization = {
    kind: 'usd' as const,
    id: 'auth',
    accountId: accounts.midenAccount,
    usdAmount: 1_000_000n,
    spendsDigest: 'digest',
    revision: 'v1',
    issuedAt: 1,
    expiresAt: 2
  };
  const burnFacts = {
    noteId: id,
    destinationDomain: declared,
    phase: 'pending' as const,
    sourceNetwork
  };
  const admit = initiateBridgedSendTransaction(
    accounts.midenAccount,
    1_000_000n,
    native.faucetId,
    accounts.evmAddress,
    declared === 26 ? 5042002 : 11155111,
    'usdcx',
    id,
    bytes,
    true,
    undefined,
    authorization,
    undefined,
    burnFacts
  );
  return { admit, bytes, original, id, authorization, burnFacts };
}

it('queues the encoded Arc destination with the original bytes and spending authorization', async () => {
  const { admit, bytes, original, id, authorization, burnFacts } = queueBurn(26, 26);
  bytes.fill(0);
  await expect(admit).resolves.toEqual(expect.any(String));
  expect(queueOutgoingTransaction).toHaveBeenCalledWith(
    expect.objectContaining({
      requestBytes: original,
      approvedOutputNoteIds: [id],
      extraInputs: expect.objectContaining({ provider: 'usdcx', usdcxBurn: burnFacts })
    }),
    [{ faucetId: native.faucetId, amount: 1_000_000n }],
    authorization
  );
});

it.each([
  { name: 'a Sepolia note labelled as Arc', declared: 26, error: 'usdcxInvalidDestination' },
  { name: 'a correctly labelled Sepolia note without consent', declared: 0, error: 'Circle live review unavailable' },
  {
    name: 'a Testnet note claiming a devnet source',
    declared: 0,
    source: 'devnet',
    error: 'Circle live review unavailable'
  }
])('refuses $name', async ({ declared, source, error }) => {
  await expect(queueBurn(0, declared, source).admit).rejects.toThrow(error);
  expect(queueOutgoingTransaction).not.toHaveBeenCalled();
});

it('refuses a Testnet burn supplied as an Epoch collateral request', async () => {
  const { bytes, id } = burn(0);
  await expect(
    initiateBridgedSendTransaction(
      accounts.midenAccount,
      1_000_000n,
      native.faucetId,
      accounts.evmAddress,
      11155111,
      'epoch',
      id,
      bytes
    )
  ).rejects.toThrow('usdcxInvalidDestination');
  expect(queueOutgoingTransaction).not.toHaveBeenCalled();
});
