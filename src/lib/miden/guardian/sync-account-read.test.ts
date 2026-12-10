import { cacheScope } from 'lib/miden-chain/native-asset';

import { getGuardianCommitmentFromAccount } from './account';
import { readGuardianDriftCommitment, readGuardianSyncAccount } from './sync-account-read';
import { wasmClientGeneration } from '../sdk/wasm-client-poison';

jest.mock('./account', () => ({ getGuardianCommitmentFromAccount: jest.fn() }));
jest.mock('../sdk/helpers', () => ({ accountRefToSdk: jest.fn() }));
jest.mock('lib/miden-chain/native-asset', () => ({ cacheScope: jest.fn() }));

jest.mock('../sdk/wasm-client-poison', () => ({
  ...jest.requireActual('../sdk/wasm-client-poison'),
  wasmClientGeneration: jest.fn()
}));
const id = '0x1111';
const stateA = `0x${'12'.repeat(32)}`;
const stateB = `0x${'34'.repeat(32)}`;
const guardianA = 'ab'.repeat(32);
const guardianB = 'cd'.repeat(32);

function header(commitment: string, accountId = id) {
  const idHandle = { toString: () => accountId, free: jest.fn() };
  const commitmentHandle = { toHex: () => commitment, free: jest.fn() };
  return {
    value: {
      id: jest.fn().mockReturnValue(idHandle),
      to_commitment: jest.fn().mockReturnValue(commitmentHandle),
      free: jest.fn()
    },
    idHandle,
    commitmentHandle
  };
}

const assertLive = () => {};

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(cacheScope).mockReturnValue('mainnet');
  jest.mocked(wasmClientGeneration).mockReturnValue(0);
  const idHandle = { toString: () => id, free: jest.fn() };
  jest.requireMock<{ accountRefToSdk: jest.Mock }>('../sdk/helpers').accountRefToSdk.mockReturnValue(idHandle);
});

it('reuses the drift key only for the full commitment of the coherent account snapshot', async () => {
  const latest = header(stateA);
  const persisted = header(stateB);
  const changed = header(stateB);
  const accounts = { list: jest.fn().mockResolvedValue([latest.value]), get: jest.fn() };
  accounts.get.mockResolvedValueOnce(latest.value).mockResolvedValueOnce(changed.value);
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValueOnce(guardianA).mockReturnValueOnce(guardianB);

  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianA);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianA);
  expect(accounts.get).toHaveBeenCalledTimes(1);

  accounts.list.mockResolvedValue([persisted.value]);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianB);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianB);
  expect(accounts.get).toHaveBeenCalledTimes(2);
  expect(changed.value.free).toHaveBeenCalled();
  expect(persisted.idHandle.free).toHaveBeenCalled();
  expect(persisted.commitmentHandle.free).toHaveBeenCalled();
});

it('invalidates the drift cache when the network scope changes', async () => {
  const accounts = { list: jest.fn(), get: jest.fn().mockResolvedValue(header(stateA).value) };
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValue(guardianA);

  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  jest.mocked(cacheScope).mockReturnValue('testnet');
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  expect(accounts.list).not.toHaveBeenCalled();
  expect(accounts.get).toHaveBeenCalledTimes(2);
});

it('falls back when the stored drift header read fails normally and propagates a WASM trap', async () => {
  const accounts = { list: jest.fn(), get: jest.fn().mockResolvedValue(header(stateA).value) };
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValue(guardianA);
  await readGuardianDriftCommitment(accounts, id, assertLive);

  accounts.list.mockRejectedValueOnce(new Error('database busy'));
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  const trap = new WebAssembly.RuntimeError('trapped');
  accounts.list.mockRejectedValueOnce(trap);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(trap);
  expect(accounts.get).toHaveBeenCalledTimes(2);
});

it('reuses the page account only while its identity and full commitment match', async () => {
  const cached = header(stateA);
  const matching = header(stateA);
  const accounts = { list: jest.fn().mockResolvedValue([matching.value]) };
  const readFullAccount = jest.fn();
  const read = () =>
    readGuardianSyncAccount(accounts, cached.value, id, () => cached.value, readFullAccount, assertLive);

  expect(await read()).toBe(cached.value);
  expect(matching.value.free).toHaveBeenCalledTimes(1);
  expect(cached.value.free).not.toHaveBeenCalled();
  expect(readFullAccount).not.toHaveBeenCalled();

  const changed = header(stateB);
  accounts.list.mockResolvedValue([changed.value]);
  readFullAccount.mockResolvedValue(changed.value);
  expect(await read()).toBe(changed.value);
  expect(readFullAccount).toHaveBeenCalledTimes(1);
});

it('does not start a full page read when the header read outlives its hold', async () => {
  const cached = header(stateA).value;
  const readFullAccount = jest.fn();
  let holdCurrent = true;
  const evicted = new Error('hold replaced');
  const checkHold = () => {
    if (!holdCurrent) throw evicted;
  };
  const list = jest.fn(async () => {
    holdCurrent = false;
    return [];
  });
  await expect(readGuardianSyncAccount({ list }, cached, id, () => cached, readFullAccount, checkHold)).rejects.toBe(
    evicted
  );
  expect(readFullAccount).not.toHaveBeenCalled();
});
