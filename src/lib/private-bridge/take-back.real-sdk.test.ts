/**
 * @jest-environment node
 */
/* eslint-disable import/first -- the jest.mock() factory must be registered before the module under test is imported. */
/** The take-back request for a real private note. The node read and the fee-aware builder are stubs. */
const mockAuthenticated = jest.fn();
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('./testing/node-sdk').nodeSdk(),
  InputNote: { authenticated: (note: object, proof: object) => mockAuthenticated(note, proof) },
  MidenClient: { create: async () => ({}) }
}));
const mockExplicitInput = jest.fn();
const mockBuilder = jest.fn();
jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  feeAwareRequestBuilder: (client: object, account: string) => mockBuilder(client, account)
}));
const mockGetNotes = jest.fn();
jest.mock('lib/usdcx/rpc-client', () => ({
  readWithOwnRpcClient: (read: (rpc: object) => Promise<object>) => read({ getNotesById: mockGetNotes })
}));

import { MidenClient, Note, NoteAssets, NoteMetadata, NoteTag, NoteType, Word } from '@miden-sdk/miden-sdk/lazy';
import { hexToBytes } from 'viem';

import { bytesToHex } from 'lib/shared/helpers';

import { type BridgeNotePlan, createBridgeNotes } from './notes';
import { buildTakeBackRequest } from './take-back';

const PLAN: BridgeNotePlan = {
  senderId: '0xa95e28ec96b9ae0132266aa4d4ddb9',
  passthroughId: '0xbd89649957b1359162fe01cbec20b5',
  faucetId: '0x4cbdcaffe75f0a317482224dae6436',
  amount: 5_000_000n,
  fee: 10_000n,
  sponsorship: 1_000n,
  destinationAddress: '0x3b53B7D794090379650819A972DA1670B19DDe07',
  destinationDomain: 0
};
const { body, noteId } = createBridgeNotes(PLAN);
const PROOF = { proof: true };
const BYTES = new Uint8Array([1, 2]);

beforeEach(() => {
  jest.clearAllMocks();
  mockGetNotes.mockResolvedValue([{ noteId: { toString: () => noteId }, inclusionProof: PROOF }]);
  mockAuthenticated.mockReturnValue('input note');
  mockExplicitInput.mockReturnValue({ build: () => ({ serialize: () => BYTES }) });
  mockBuilder.mockResolvedValue({ withExplicitInputNote: mockExplicitInput });
});

it('spends the note with its proof and the argument [1, 0, 0, 0]', async () => {
  const client = await MidenClient.create();
  const assertLive = jest.fn();
  await expect(buildTakeBackRequest(client, PLAN.senderId, body, assertLive)).resolves.toBe(BYTES);
  expect(mockBuilder).toHaveBeenCalledWith(client, PLAN.senderId);
  const [note, proof]: [Note, object] = mockAuthenticated.mock.calls[0];
  expect(note.id().toString()).toBe(noteId);
  expect(proof).toBe(PROOF);
  const [input, args]: [string, Word] = mockExplicitInput.mock.calls[0];
  expect(input).toBe('input note');
  expect(args.toFelts().map(felt => felt.asInt())).toEqual([1n, 0n, 0n, 0n]);
  expect(assertLive).toHaveBeenCalledTimes(2);
});

it('refuses a note of a different account, before it reads the node', async () => {
  const client = await MidenClient.create();
  const other = buildTakeBackRequest(client, PLAN.passthroughId, body, jest.fn());
  await expect(other).rejects.toMatchObject({ reason: 'note_not_ours' });
  expect(mockGetNotes).not.toHaveBeenCalled();
});

it('refuses a note with a different script', async () => {
  const client = await MidenClient.create();
  const note = Note.deserialize(hexToBytes(`0x${body.note}`));
  const burn = Note.deserialize(hexToBytes(`0x${body.burn}`));
  const changed = new Note(
    new NoteAssets(note.assets().assets()),
    new NoteMetadata(note.metadata().sender(), NoteType.Private, new NoteTag(0)),
    burn.recipient()
  );
  const request = buildTakeBackRequest(client, PLAN.senderId, { note: bytesToHex(changed.serialize()) }, jest.fn());
  await expect(request).rejects.toMatchObject({ reason: 'note_not_ours' });
});

it('refuses a note that the node does not have', async () => {
  const client = await MidenClient.create();
  mockGetNotes.mockResolvedValue([]);
  await expect(buildTakeBackRequest(client, PLAN.senderId, body, jest.fn())).rejects.toMatchObject({
    reason: 'note_not_found'
  });
});

it('stops after the node read when the hold is not current', async () => {
  const client = await MidenClient.create();
  const evicted = new Error('evicted');
  const assertLive = jest.fn(() => {
    throw evicted;
  });
  await expect(buildTakeBackRequest(client, PLAN.senderId, body, assertLive)).rejects.toBe(evicted);
  expect(mockBuilder).not.toHaveBeenCalled();
});
