import type { MidenClient } from '@miden-sdk/miden-sdk/lazy';

import { prepareCustomRequestBytes } from './custom-request';
import type { WasmLockHold } from './miden-client';

const rootWord = { free: jest.fn() };
const hasProcedure = jest.fn(() => true);
const getAccount = jest.fn(async (): Promise<object | null> => ({ code: () => ({ hasProcedure }) }));
const client = { accounts: { get: getAccount } } as unknown as MidenClient;
const hold: WasmLockHold = Object.create(null);
const originalBytes = new Uint8Array([1, 2, 3]);
const preparedBytes = new Uint8Array([4, 5, 6]);
const request = { authArg: jest.fn((): object | undefined => undefined) };
const prepared = { serialize: jest.fn(() => preparedBytes) };
const builder = {};
let current = true;
const deserialize = jest.fn((..._args: unknown[]) => request);
const feeAwareRequestBuilder = jest.fn(async (..._args: unknown[]) => builder);
const accountRefToSdk = jest.fn((account: string) => ({ toString: () => account.toLowerCase() }));
const enrichOwnOutputRequest = jest.fn((..._args: unknown[]): object => prepared);

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  TransactionRequest: { deserialize: (...args: unknown[]) => deserialize(...args) },
  Word: { fromHex: () => rootWord }
}));
jest.mock('@openzeppelin/miden-multisig-client', () => ({ getProcedureRoot: () => 'public-pinned-root' }));
jest.mock('./helpers', () => ({
  accountRefToSdk: (account: string) => accountRefToSdk(account),
  feeAwareRequestBuilder: (...args: unknown[]) => feeAwareRequestBuilder(...args),
  randomFeeSalt: () => ({ salt: true })
}));
jest.mock('./own-output-request', () => ({
  enrichOwnOutputRequest: (...args: unknown[]) => enrichOwnOutputRequest(...args)
}));
jest.mock('./miden-client', () => ({
  assertWasmHoldCurrent: () => {
    if (!current) throw new Error('operation abandoned');
  }
}));

beforeEach(() => {
  jest.clearAllMocks();
  current = true;
  hasProcedure.mockReturnValue(true);
  getAccount.mockResolvedValue({ code: () => ({ hasProcedure }) });
  request.authArg.mockReturnValue(undefined);
  feeAwareRequestBuilder.mockImplementation(async () => builder);
  enrichOwnOutputRequest.mockReturnValue(prepared);
});

it('returns the enriched bytes resolved for the executing wallet account', async () => {
  expect(await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold)).toBe(preparedBytes);
  expect(feeAwareRequestBuilder).toHaveBeenCalledWith(client, '0xsender', { salt: true });
  expect(enrichOwnOutputRequest).toHaveBeenCalledWith(request, builder, originalBytes);
});

it('canonicalizes uppercase hex account references before resolving SDK authentication', async () => {
  await prepareCustomRequestBytes(client, '0XSENDER', originalBytes, hold);
  expect(accountRefToSdk).toHaveBeenCalledWith('0XSENDER');
  expect(feeAwareRequestBuilder).toHaveBeenCalledWith(client, '0xsender', { salt: true });
});

it('keeps already authenticated bytes without resolving a new salt', async () => {
  request.authArg.mockReturnValue({ auth: true });
  expect(await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold)).toBe(originalBytes);
  expect(feeAwareRequestBuilder).not.toHaveBeenCalled();
});

it('returns original bytes when the executing account needs no enrichment', async () => {
  enrichOwnOutputRequest.mockReturnValue(request);
  expect(await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold)).toBe(originalBytes);
});

it('stops before deserialization when its lock hold is already evicted', async () => {
  current = false;
  const observe = jest.fn();
  await expect(prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, observe)).rejects.toThrow(
    'operation abandoned'
  );
  expect(deserialize).not.toHaveBeenCalled();
  expect(observe).toHaveBeenCalledWith({
    authPreparation: 'failed',
    authPreparationFailurePhase: 'hold_check',
    authLayout: 'unavailable',
    commitmentMatch: 'unavailable',
    accountAuthCode: 'unavailable'
  });
});

it('stops before rebuilding when the fee-aware builder evicts its hold', async () => {
  feeAwareRequestBuilder.mockImplementationOnce(async () => {
    current = false;
    return builder;
  });
  const observe = jest.fn();
  await expect(prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, observe)).rejects.toThrow(
    'operation abandoned'
  );
  expect(enrichOwnOutputRequest).not.toHaveBeenCalled();
  expect(prepared.serialize).not.toHaveBeenCalled();
  expect(observe).toHaveBeenLastCalledWith({
    authPreparation: 'failed',
    authPreparationFailurePhase: 'hold_check',
    authLayout: 'absent',
    commitmentMatch: 'unavailable',
    accountAuthCode: 'current_guardian'
  });
});

it('propagates unsupported request refusal before returning any replacement bytes', async () => {
  enrichOwnOutputRequest.mockImplementationOnce(() => {
    throw new Error('only own output notes');
  });
  await expect(prepareCustomRequestBytes(client, '0xsender', originalBytes, hold)).rejects.toThrow(
    'only own output notes'
  );
  expect(prepared.serialize).not.toHaveBeenCalled();
});

it('records supplied authentication without rebuilding the dApp request', async () => {
  request.authArg.mockReturnValue({ auth: true });
  const observations: unknown[] = [];
  await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, (value: unknown) => {
    observations.push(value);
  });
  expect(observations).toEqual([
    {
      authPreparation: 'provided',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'current_guardian'
    }
  ]);
});

it('records the original authentication state when preparation fails', async () => {
  const failure = new Error('synthetic request reconstruction failure');
  enrichOwnOutputRequest.mockImplementationOnce(() => {
    throw failure;
  });
  const observations: unknown[] = [];
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, (value: unknown) => {
      observations.push(value);
    })
  ).rejects.toBe(failure);
  expect(observations).toEqual([
    {
      authPreparation: 'unchanged',
      authLayout: 'absent',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'current_guardian'
    },
    {
      authPreparation: 'failed',
      authPreparationFailurePhase: 'request_rebuild',
      authLayout: 'absent',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'current_guardian'
    }
  ]);
});

it('does not let a diagnostics observer abort request preparation', async () => {
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, () => {
      throw new Error('diagnostics failed');
    })
  ).resolves.toBe(preparedBytes);
});

it('records wallet enrichment only after replacement bytes serialize', async () => {
  const observations: unknown[] = [];
  await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value));
  expect(observations).toEqual([
    {
      authPreparation: 'unchanged',
      authLayout: 'absent',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'current_guardian'
    },
    {
      authPreparation: 'wallet_enriched',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'current_guardian'
    }
  ]);
});

it('records a failed preparation even when deserialization fails', async () => {
  const failure = new Error('synthetic SDK deserialization failure');
  deserialize.mockImplementationOnce(() => {
    throw failure;
  });
  const observations: unknown[] = [];
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value))
  ).rejects.toBe(failure);
  expect(observations).toEqual([
    {
      authPreparation: 'failed',
      authPreparationFailurePhase: 'request_deserialize',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'unavailable'
    }
  ]);
});

it.each([
  [true, 'current_guardian'],
  [false, 'unrecognized']
])('records locally recognized account code when the current auth root is present: %s', async (matches, code) => {
  hasProcedure.mockReturnValue(matches);
  request.authArg.mockReturnValue({ auth: true });
  const observations: unknown[] = [];
  const result = await prepareCustomRequestBytes(client, '0XSENDER', originalBytes, hold, value =>
    observations.push(value)
  );
  expect(result).toBe(originalBytes);
  expect(observations).toEqual([
    {
      authPreparation: 'provided',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: code
    }
  ]);
  expect(getAccount).toHaveBeenCalledWith('0xsender');
});

it('does not read account code for unobserved preview preparation', async () => {
  request.authArg.mockReturnValue({ auth: true });
  await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold);
  expect(getAccount).not.toHaveBeenCalled();
});

it('records unavailable account code when the local account is missing', async () => {
  getAccount.mockResolvedValueOnce(null);
  request.authArg.mockReturnValue({ auth: true });
  const observations: unknown[] = [];
  await prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value));
  expect(observations).toEqual([
    {
      authPreparation: 'provided',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'unavailable'
    }
  ]);
});

it('contains local account lookup failure without leaking the error or failing preparation', async () => {
  getAccount.mockRejectedValueOnce(new Error('sensitive account data'));
  request.authArg.mockReturnValue({ auth: true });
  const observations: unknown[] = [];
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value))
  ).resolves.toBe(originalBytes);
  expect(observations).toEqual([
    {
      authPreparation: 'provided',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'unavailable'
    }
  ]);
});

it('contains an account code accessor failure and preserves authored request bytes', async () => {
  getAccount.mockResolvedValueOnce({
    code: () => {
      throw new Error('sensitive stored account');
    }
  });
  request.authArg.mockReturnValue({ auth: true });
  const observations: unknown[] = [];
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value))
  ).resolves.toBe(originalBytes);
  expect(observations).toEqual([
    {
      authPreparation: 'provided',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'unavailable'
    }
  ]);
});

it('checks its lock after the diagnostic account read before returning authored bytes', async () => {
  getAccount.mockImplementationOnce(async () => {
    current = false;
    return { code: () => ({ hasProcedure }) };
  });
  request.authArg.mockReturnValue({ auth: true });
  const observations: unknown[] = [];
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value))
  ).rejects.toThrow('operation abandoned');
  expect(observations).toEqual([
    {
      authPreparation: 'failed',
      authPreparationFailurePhase: 'hold_check',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'current_guardian'
    }
  ]);
});

it('rejects with a trap from the auth diagnostics before the fee-aware builder, recording the failure', async () => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  request.authArg.mockImplementationOnce(() => {
    throw trap;
  });
  const observations: unknown[] = [];
  await expect(
    prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, value => observations.push(value))
  ).rejects.toBe(trap);
  expect(feeAwareRequestBuilder).not.toHaveBeenCalled();
  expect(observations).toEqual([
    {
      authPreparation: 'failed',
      authPreparationFailurePhase: 'auth_observation',
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable',
      accountAuthCode: 'unavailable'
    }
  ]);
});

it('rejects with a trap from the diagnostic account read before the fee-aware builder', async () => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  getAccount.mockRejectedValueOnce(trap);
  await expect(prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, () => undefined)).rejects.toBe(trap);
  expect(feeAwareRequestBuilder).not.toHaveBeenCalled();
});

it('rejects with the terminated client a diagnostic account read meets, as itself', async () => {
  const terminated = new Error('Client terminated');
  getAccount.mockRejectedValueOnce(terminated);
  await expect(prepareCustomRequestBytes(client, '0xsender', originalBytes, hold, () => undefined)).rejects.toBe(
    terminated
  );
  expect(feeAwareRequestBuilder).not.toHaveBeenCalled();
});
