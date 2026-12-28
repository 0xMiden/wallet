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

it('caches drift snapshots per account ref without evicting sibling accounts', async () => {
  const idB = '0x2222';
  const accountA = header(stateA, id);
  const accountB = header(stateB, idB);
  const listHeaderA = header(stateA, id);
  const listHeaderB = header(stateB, idB);
  const listHeaderA2 = header(stateA, id);
  const listHeaderB2 = header(stateB, idB);
  const changedHeaderA = header(stateB, id);
  const changedAccountA = header(stateB, id);
  const accounts = {
    list: jest
      .fn()
      .mockResolvedValueOnce([listHeaderA.value, listHeaderB.value])
      .mockResolvedValueOnce([listHeaderA2.value, listHeaderB2.value])
      .mockResolvedValueOnce([changedHeaderA.value, header(stateB, idB).value])
      .mockResolvedValueOnce([header(stateB, id).value, header(stateB, idB).value]),
    get: jest.fn().mockImplementation(async (ref: string) => (ref === id ? accountA.value : accountB.value))
  };
  jest
    .mocked(getGuardianCommitmentFromAccount)
    .mockImplementation(current => ((current as unknown) === accountB.value ? guardianB : guardianA));

  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianA);
  expect(await readGuardianDriftCommitment(accounts, idB, assertLive)).toBe(guardianB);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianA);
  expect(await readGuardianDriftCommitment(accounts, idB, assertLive)).toBe(guardianB);
  expect(accounts.get).toHaveBeenCalledTimes(2);

  accounts.get.mockResolvedValueOnce(changedAccountA.value);
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValueOnce(guardianB);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianB);
  expect(await readGuardianDriftCommitment(accounts, idB, assertLive)).toBe(guardianB);
  expect(accounts.get).toHaveBeenCalledTimes(3);

  jest.mocked(cacheScope).mockReturnValue('testnet');
  accounts.get.mockResolvedValueOnce(header(stateA, id).value).mockResolvedValueOnce(header(stateB, idB).value);
  await readGuardianDriftCommitment(accounts, id, assertLive);
  await readGuardianDriftCommitment(accounts, idB, assertLive);
  expect(accounts.get).toHaveBeenCalledTimes(5);
});

it('binds cached drift snapshot to the full account commitment rather than the list header', async () => {
  const stateC = `0x${'56'.repeat(32)}`;
  const guardianC = 'ef'.repeat(32);
  const initial = header(stateA);
  const staleList = header(stateB);
  const actualAccount = header(stateC);
  const staleListAgain = header(stateB);
  const freshAfterMiss = header(stateC);
  const matchingList = header(stateC);
  const accounts = {
    list: jest
      .fn()
      .mockResolvedValueOnce([staleList.value])
      .mockResolvedValueOnce([staleListAgain.value])
      .mockResolvedValueOnce([matchingList.value]),
    get: jest
      .fn()
      .mockResolvedValueOnce(initial.value)
      .mockResolvedValueOnce(actualAccount.value)
      .mockResolvedValueOnce(freshAfterMiss.value)
  };
  jest
    .mocked(getGuardianCommitmentFromAccount)
    .mockReturnValueOnce(guardianA)
    .mockReturnValueOnce(guardianB)
    .mockReturnValueOnce(guardianC);

  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianA);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianB);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianC);
  expect(accounts.get).toHaveBeenCalledTimes(3);
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianC);
  expect(accounts.get).toHaveBeenCalledTimes(3);
});

it('invalidates cached drift snapshots when client generation changes', async () => {
  const accounts = { list: jest.fn(), get: jest.fn().mockResolvedValue(header(stateA).value) };
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValue(guardianA);

  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  jest.mocked(wasmClientGeneration).mockReturnValue(1);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  expect(accounts.list).not.toHaveBeenCalled();
  expect(accounts.get).toHaveBeenCalledTimes(2);
});

it('deletes only the absent or non-guardian account from the drift cache', async () => {
  const idB = '0x2222';
  const accountA = header(stateA, id);
  const accountB = header(stateB, idB);
  const nonGuardianA = header(stateA, id);
  const accounts = {
    list: jest
      .fn()
      .mockResolvedValueOnce([header(stateB, idB).value])
      .mockResolvedValueOnce([header(stateB, idB).value])
      .mockResolvedValueOnce([header(stateB, idB).value]),
    get: jest
      .fn()
      .mockResolvedValueOnce(accountA.value)
      .mockResolvedValueOnce(accountB.value)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(nonGuardianA.value)
      .mockResolvedValueOnce(null)
  };
  jest
    .mocked(getGuardianCommitmentFromAccount)
    .mockReturnValueOnce(guardianA)
    .mockReturnValueOnce(guardianB)
    .mockReturnValueOnce('not-a-key');

  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBe(guardianA);
  expect(await readGuardianDriftCommitment(accounts, idB, assertLive)).toBe(guardianB);
  // Call 3: id missing from list -> full read returns null -> deletes id only.
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBeNull();
  expect(accounts.list).toHaveBeenCalledTimes(1);
  // Call 4: idB still hits cache.
  expect(await readGuardianDriftCommitment(accounts, idB, assertLive)).toBe(guardianB);
  expect(accounts.list).toHaveBeenCalledTimes(2);
  // Call 5: id must miss directly without consulting list, then non-guardian deletes id again.
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBeNull();
  expect(accounts.list).toHaveBeenCalledTimes(2);
  // Call 6: idB still hits cache.
  expect(await readGuardianDriftCommitment(accounts, idB, assertLive)).toBe(guardianB);
  expect(accounts.list).toHaveBeenCalledTimes(3);
  // Call 7: id must miss directly without consulting list after non-guardian read.
  expect(await readGuardianDriftCommitment(accounts, id, assertLive)).toBeNull();
  expect(accounts.list).toHaveBeenCalledTimes(3);
  expect(accounts.get).toHaveBeenCalledTimes(5);
});

it('frees headers on non-trap header inspection failure, skips free on WASM trap, and frees on kill error', async () => {
  const accounts = { list: jest.fn(), get: jest.fn().mockResolvedValue(header(stateA).value) };
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValue(guardianA);
  await readGuardianDriftCommitment(accounts, id, assertLive);

  const badHeader = header(stateA);
  const otherHeader = header(stateB, '0x2222');
  badHeader.value.id.mockImplementation(() => {
    throw new Error('decode failed');
  });
  accounts.list.mockResolvedValueOnce([badHeader.value, otherHeader.value]);
  accounts.get.mockResolvedValueOnce(header(stateA).value);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  expect(badHeader.value.free).toHaveBeenCalledTimes(1);
  expect(otherHeader.value.free).toHaveBeenCalledTimes(1);

  const trappedHeader = header(stateA);
  const trap = new WebAssembly.RuntimeError('trapped');
  trappedHeader.value.to_commitment.mockImplementation(() => {
    throw trap;
  });
  accounts.list.mockResolvedValueOnce([trappedHeader.value]);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(trap);
  expect(trappedHeader.value.free).not.toHaveBeenCalled();

  const killHeader = header(stateA);
  const kill = new Error('Client terminated');
  killHeader.value.id.mockImplementation(() => {
    throw kill;
  });
  accounts.list.mockResolvedValueOnce([killHeader.value]);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(kill);
  expect(killHeader.value.free).toHaveBeenCalledTimes(1);
});

it('frees returned handles when post-await checks fail without masking errors or freeing on traps', async () => {
  const first = header(stateA);
  const second = header(stateB, '0x2222');
  const evicted = new Error('hold replaced');
  let holdCurrent = true;
  const checkHold = (step: string) => {
    if (!holdCurrent && step.includes('after')) throw evicted;
  };
  const accounts = { list: jest.fn(), get: jest.fn().mockResolvedValue(first.value) };
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValue(guardianA);
  await readGuardianDriftCommitment(accounts, id, checkHold);

  const lateHeaderA = header(stateA);
  const lateHeaderB = header(stateB, '0x2222');
  lateHeaderA.value.free.mockImplementation(() => {
    throw new Error('free failed');
  });
  accounts.list.mockImplementationOnce(async () => {
    holdCurrent = false;
    return [lateHeaderA.value, lateHeaderB.value];
  });
  await expect(readGuardianDriftCommitment(accounts, id, checkHold)).rejects.toBe(evicted);
  expect(lateHeaderA.value.free).toHaveBeenCalledTimes(1);
  expect(lateHeaderB.value.free).toHaveBeenCalledTimes(1);

  holdCurrent = true;
  const lateDriftAccount = header(stateB);
  lateDriftAccount.value.free.mockImplementation(() => {
    throw new Error('free failed');
  });
  accounts.list.mockResolvedValueOnce([second.value]);
  accounts.get.mockImplementationOnce(async () => {
    holdCurrent = false;
    return lateDriftAccount.value;
  });
  await expect(readGuardianDriftCommitment(accounts, id, checkHold)).rejects.toBe(evicted);
  expect(lateDriftAccount.value.free).toHaveBeenCalledTimes(1);

  holdCurrent = true;
  const trap = new WebAssembly.RuntimeError('trapped');
  const checkTrap = (step: string) => {
    if (!holdCurrent && step.includes('after')) throw trap;
  };
  const trappedAccount = header(stateB);
  accounts.list.mockResolvedValueOnce([header(stateB, '0x2222').value]);
  accounts.get.mockImplementationOnce(async () => {
    holdCurrent = false;
    return trappedAccount.value;
  });
  await expect(readGuardianDriftCommitment(accounts, id, checkTrap)).rejects.toBe(trap);
  expect(trappedAccount.value.free).not.toHaveBeenCalled();

  holdCurrent = true;
  const cached = header(stateA);
  const lateSyncAccount = header(stateB);
  const readFullAccount = jest.fn(async () => {
    holdCurrent = false;
    return lateSyncAccount.value;
  });
  await expect(
    readGuardianSyncAccount(
      { list: jest.fn().mockResolvedValue([]) },
      cached.value,
      id,
      () => cached.value,
      readFullAccount,
      checkHold
    )
  ).rejects.toBe(evicted);
  expect(lateSyncAccount.value.free).toHaveBeenCalledTimes(1);
  expect(cached.value.free).not.toHaveBeenCalled();
});

it('does not free cachedAccount when readFullAccount returns it verbatim after hold loss', async () => {
  const cached = header(stateA);
  const evicted = new Error('hold replaced');
  let holdCurrent = true;
  const checkHold = (step: string) => {
    if (!holdCurrent && step.includes('after')) throw evicted;
  };
  const readFullAccount = jest.fn(async () => {
    holdCurrent = false;
    return cached.value;
  });
  await expect(
    readGuardianSyncAccount(
      { list: jest.fn().mockResolvedValue([]) },
      cached.value,
      id,
      () => cached.value,
      readFullAccount,
      checkHold
    )
  ).rejects.toBe(evicted);
  expect(cached.value.free).not.toHaveBeenCalled();
});

it('falls back when currentAccount swaps during sync header read and propagates traps', async () => {
  const cached = header(stateA);
  const swapped = header(stateA);
  const matching = header(stateA);
  const full = header(stateB);
  let active = cached.value;
  const list: jest.Mock = jest.fn(async () => {
    active = swapped.value;
    return [matching.value];
  });
  const readFullAccount = jest.fn().mockResolvedValue(full.value);

  expect(await readGuardianSyncAccount({ list }, cached.value, id, () => active, readFullAccount, assertLive)).toBe(
    full.value
  );
  expect(matching.value.free).toHaveBeenCalledTimes(1);
  expect(cached.value.free).not.toHaveBeenCalled();
  expect(readFullAccount).toHaveBeenCalledTimes(1);

  const mismatched = header(stateA, '0x2222');
  const mismatchList = jest.fn().mockResolvedValue([header(stateA, id).value]);
  const mismatchFull = header(stateB, id);
  readFullAccount.mockClear();
  readFullAccount.mockResolvedValueOnce(mismatchFull.value);
  expect(
    await readGuardianSyncAccount(
      { list: mismatchList },
      mismatched.value,
      id,
      () => mismatched.value,
      readFullAccount,
      assertLive
    )
  ).toBe(mismatchFull.value);
  expect(mismatchList).not.toHaveBeenCalled();
  expect(mismatched.value.free).not.toHaveBeenCalled();
  expect(readFullAccount).toHaveBeenCalledTimes(1);

  const trap = new WebAssembly.RuntimeError('trapped');
  list.mockRejectedValueOnce(trap);
  readFullAccount.mockClear();
  await expect(
    readGuardianSyncAccount({ list }, cached.value, id, () => cached.value, readFullAccount, assertLive)
  ).rejects.toBe(trap);
  expect(readFullAccount).not.toHaveBeenCalled();
});

it('propagates a trap from getGuardianCommitmentFromAccount without freeing or caching', async () => {
  const account = header(stateA);
  const fresh = header(stateA);
  const trap = new WebAssembly.RuntimeError('trapped');
  const accounts = {
    list: jest.fn().mockResolvedValue([header(stateA).value]),
    get: jest.fn().mockResolvedValueOnce(account.value).mockResolvedValueOnce(fresh.value)
  };
  jest
    .mocked(getGuardianCommitmentFromAccount)
    .mockImplementationOnce(() => {
      throw trap;
    })
    .mockReturnValueOnce(guardianA);

  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(trap);
  expect(account.value.free).not.toHaveBeenCalled();
  expect(accounts.list).not.toHaveBeenCalled();

  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).resolves.toBe(guardianA);
  expect(accounts.list).not.toHaveBeenCalled();
  expect(accounts.get).toHaveBeenCalledTimes(2);
});

it('propagates a trap from account.free while unwinding a non-trap check error', async () => {
  const freeTrap = new WebAssembly.RuntimeError('free trapped');
  const driftAccount = header(stateA);
  driftAccount.value.free.mockImplementation(() => {
    throw freeTrap;
  });
  const driftAccounts = {
    list: jest.fn(),
    get: jest.fn(async () => {
      jest.mocked(cacheScope).mockReturnValue('testnet');
      return driftAccount.value;
    }) as jest.Mock
  };
  await expect(readGuardianDriftCommitment(driftAccounts, id, assertLive)).rejects.toBe(freeTrap);
  expect(driftAccount.value.free).toHaveBeenCalledTimes(1);

  jest.mocked(cacheScope).mockReturnValue('mainnet');
  const cached = header(stateA);
  const syncAccount = header(stateB);
  syncAccount.value.free.mockImplementation(() => {
    throw freeTrap;
  });
  const readFullAccount = jest.fn(async () => {
    jest.mocked(cacheScope).mockReturnValue('testnet');
    return syncAccount.value;
  });
  await expect(
    readGuardianSyncAccount(
      { list: jest.fn().mockResolvedValue([]) },
      cached.value,
      id,
      () => cached.value,
      readFullAccount,
      assertLive
    )
  ).rejects.toBe(freeTrap);
  expect(syncAccount.value.free).toHaveBeenCalledTimes(1);
  expect(cached.value.free).not.toHaveBeenCalled();
});

it('propagates traps and kills from header.free on fallback and frees remaining headers on normal return', async () => {
  const accounts = { list: jest.fn(), get: jest.fn().mockResolvedValue(header(stateA).value) };
  jest.mocked(getGuardianCommitmentFromAccount).mockReturnValue(guardianA);
  await readGuardianDriftCommitment(accounts, id, assertLive);

  const trap = new WebAssembly.RuntimeError('free trapped');
  const badTrapHeader = header(stateA);
  const secondTrapHeader = header(stateB, '0x2222');
  badTrapHeader.value.id.mockImplementation(() => {
    throw new Error('decode failed');
  });
  badTrapHeader.value.free.mockImplementation(() => {
    throw trap;
  });
  accounts.list.mockResolvedValueOnce([badTrapHeader.value, secondTrapHeader.value]);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(trap);
  expect(secondTrapHeader.value.free).not.toHaveBeenCalled();
  expect(accounts.get).toHaveBeenCalledTimes(1);

  const kill = new Error('Client terminated');
  const badKillHeader = header(stateA);
  const secondKillHeader = header(stateB, '0x2222');
  badKillHeader.value.id.mockImplementation(() => {
    throw new Error('decode failed');
  });
  badKillHeader.value.free.mockImplementation(() => {
    throw kill;
  });
  accounts.list.mockResolvedValueOnce([badKillHeader.value, secondKillHeader.value]);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(kill);
  expect(secondKillHeader.value.free).toHaveBeenCalledTimes(1);
  expect(accounts.get).toHaveBeenCalledTimes(1);

  const freeErr = new Error('free failed');
  const firstNormal = header(stateA);
  const secondNormal = header(stateB, '0x2222');
  firstNormal.value.free.mockImplementation(() => {
    throw freeErr;
  });
  accounts.list.mockResolvedValueOnce([firstNormal.value, secondNormal.value]);
  await expect(readGuardianDriftCommitment(accounts, id, assertLive)).rejects.toBe(freeErr);
  expect(secondNormal.value.free).toHaveBeenCalledTimes(1);
});
