/** @jest-environment node */
import { erc20Abi, getAddress, type Account, type Address, type Hash } from 'viem';
import { arbitrum } from 'viem/chains';

import { epochCheckpointFixture, epochForwardRequestAuthorityFixture } from './helpers/mainnet-epoch-fixture';
import {
  ensureErc20AllowanceSettled,
  planEpochRoundTrip,
  validateEpochForwardWalletQuote
} from '../playwright/e2e/helpers/mainnet-epoch-ui';

const candidate = () => ({ ...epochCheckpointFixture(), forwardMinimum: '1001000' });

it('budgets quote losses and native/shared-principal fees once, not the transferred principal', () => {
  const plan = planEpochRoundTrip(candidate(), 1_000_501n);
  expect(plan?.worstCaseCostUsdMicros).toBe(12_501n);
  expect(plan?.nativeFeesUsdMicros).toBe(3_000n);
});
it('refuses a route that fits $2 alone but exceeds the shared remaining allowance', () => {
  expect(() => planEpochRoundTrip({ ...candidate(), lossBudgetUsdMicros: '12500' }, 1_000_501n)).toThrow();
});
it.each([0n, 1_001_001n])('never funds an invalid or oversized reverse input %s', amount => {
  expect(() => planEpochRoundTrip(candidate(), amount)).toThrow();
});
it('does not treat an unconfirmed forward credit as available reverse principal', () => {
  expect(() => planEpochRoundTrip({ ...epochCheckpointFixture(), forwardReceived: '1001000' }, 1_000_501n)).toThrow();
});
it('uses settled receipt proceeds without charging already-paid fees a second time', () => {
  const hash = `0x${'a'.repeat(64)}`;
  const plan = planEpochRoundTrip(
    {
      ...epochCheckpointFixture(),
      phase: 'forward-settled',
      forwardNoteId: hash,
      forwardMidenTxId: hash,
      forwardAuthority: {
        minimumOutput: '1000001',
        bindingHash: hash,
        reclaimHeight: 7200,
        mandateReclaimHeight: 2200
      },
      forwardRequestAuthority: epochForwardRequestAuthorityFixture(hash, epochCheckpointFixture().createdAt),
      forwardEvmTxHash: hash,
      forwardReceived: '1001000',
      paidMidenFees: '266'
    },
    1_000_501n
  );
  expect(plan?.worstCaseCostUsdMicros).toBe(12_501n);
});
it('reserves gas from the same Miden balance as principal', () => {
  const state = candidate();
  expect(() =>
    planEpochRoundTrip({ ...state, native: { ...state.native, balance: state.principal } }, 1_000_501n)
  ).toThrow();
});
it('requires existing EVM gas rather than silently funding the signer', () => {
  const state = candidate();
  expect(() => planEpochRoundTrip({ ...state, evm: { ...state.evm, nativeBalance: '0' } }, 1_000_501n)).toThrow();
});
it('does not use a profitable quote to enlarge the shared loss allowance', () => {
  expect(() =>
    planEpochRoundTrip(
      { ...candidate(), forwardMinimum: '1020000', reverseMinimum: '1020000', lossBudgetUsdMicros: '2000' },
      1_000_501n
    )
  ).toThrow();
});

describe('validateEpochForwardWalletQuote', () => {
  const validExchange = (overrides: Partial<Parameters<typeof validateEpochForwardWalletQuote>[0]> = {}) => ({
    ok: true,
    status: 200,
    requestBody: { compact: { mandate: { tokenInAmount: '1000000' } } },
    body: { success: true, tokenOut: '995000' },
    ...overrides
  });

  it('accepts a live quote whose request compact.mandate.tokenInAmount matches principal without echoed tokenIn', () => {
    expect(validateEpochForwardWalletQuote(validExchange(), 1_000_000n, 995_000n)).toBe(995_000n);
  });

  it('accepts an empty echoed tokenIn and a matching non-empty tokenIn', () => {
    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '', tokenOut: '995000' } }),
        1_000_000n,
        995_000n
      )
    ).toBe(995_000n);
    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '1.0', tokenOut: '996000' } }),
        1_000_000n,
        995_000n
      )
    ).toBe(996_000n);
  });

  it('rejects missing or mismatched compact.mandate.tokenInAmount', () => {
    expect(() => validateEpochForwardWalletQuote(validExchange({ requestBody: null }), 1_000_000n, 995_000n)).toThrow(
      /compact\.mandate\.tokenInAmount/
    );
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ requestBody: { compact: { mandate: { tokenInAmount: '999999' } } } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/compact\.mandate\.tokenInAmount/);
  });

  it('rejects mismatched non-empty echoed tokenIn, HTTP 500, HTTP 200 success=false, unusable tokenOut, and tokenOut below forwardMinOut', () => {
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '999999', tokenOut: '995000' } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/tokenIn 999999/);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ ok: false, status: 500, body: { tokenOut: '995000' } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/status=500/);
    for (const success of [false, undefined, null, 0, 'false']) {
      expect(() =>
        validateEpochForwardWalletQuote(
          validExchange({ ok: true, status: 200, body: { success, tokenOut: '995000' } }),
          1_000_000n,
          995_000n
        )
      ).toThrow(new RegExp(`success=${String(success)}`));
    }
    for (const tokenOut of [undefined, 'abc', '0']) {
      expect(() =>
        validateEpochForwardWalletQuote(validExchange({ body: { success: true, tokenOut } }), 1_000_000n, 995_000n)
      ).toThrow(/tokenOut is unusable/);
    }
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenOut: '994999' } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/fell below capped preflight quote 995000/);
  });

  it('falls back to path[0] when top-level tokenIn or tokenOut is absent or blank', () => {
    const makePath = (tokenIn: string, tokenOut: string) => [
      [
        [[{ name: 'Miden' }], [{ name: 'USDCX', token: { amount: tokenIn, decimals: 6 } }], [{ name: 'calldata' }]],
        [[{ name: 'Arbitrum' }], [{ name: 'USDC', token: { amount: tokenOut, decimals: 6 } }], [{ name: 'calldata' }]]
      ]
    ];

    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, path: makePath('1000000', '996000') } }),
        1_000_000n,
        995_000n
      )
    ).toBe(996_000n);
    expect(
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '', tokenOut: '  ', path: makePath('1000000', '997000') } }),
        1_000_000n,
        995_000n
      )
    ).toBe(997_000n);
    expect(
      validateEpochForwardWalletQuote(
        validExchange({
          body: { success: true, tokenIn: '1000000', tokenOut: '998000', path: makePath('999999', '1') }
        }),
        1_000_000n,
        995_000n
      )
    ).toBe(998_000n);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '', path: makePath('999999', '996000') } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/tokenIn 999999/);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, path: makePath('1000000', '994000') } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/fell below capped preflight quote 995000/);
    expect(() =>
      validateEpochForwardWalletQuote(
        validExchange({ body: { success: true, tokenIn: '1000000', path: makePath('999999', '996000') } }),
        1_000_000n,
        995_000n
      )
    ).toThrow(/path\[0\]\.tokenIn 999999 did not match principal 1000000/);
    expect(() =>
      validateEpochForwardWalletQuote(validExchange({ body: { success: true, path: [[[]]] } }), 1_000_000n, 995_000n)
    ).toThrow(/tokenOut is unusable/);
  });

  it('rejects array or non-object request envelopes', () => {
    const validMandate = { tokenInAmount: '1000000' };
    for (const requestBody of [
      Object.assign([], { compact: { mandate: validMandate } }),
      'bad',
      { compact: Object.assign([], { mandate: validMandate }) },
      { compact: { mandate: Object.assign([], validMandate) } }
    ]) {
      expect(() => validateEpochForwardWalletQuote(validExchange({ requestBody }), 1_000_000n, 995_000n)).toThrow(
        /compact\.mandate\.tokenInAmount/
      );
    }
  });
});

describe('ensureErc20AllowanceSettled', () => {
  const account = { address: getAddress('0x1111111111111111111111111111111111111111') } as Account;
  const token = getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831') as Address;
  const spender = getAddress('0x00000000000000171ede64904551eedf3c6c9788') as Address;
  const txHash = `0x${'ab'.repeat(32)}` as Hash;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects non-positive requiredAmount without reading or writing on-chain', async () => {
    const publicClient = { readContract: jest.fn(), waitForTransactionReceipt: jest.fn() };
    const walletClient = { writeContract: jest.fn() };
    const onApproveSubmitted = jest.fn();
    const base = { publicClient, walletClient, account, chain: arbitrum, token, spender, onApproveSubmitted };

    await expect(ensureErc20AllowanceSettled({ ...base, requiredAmount: 0n })).rejects.toThrow(/requiredAmount/);
    await expect(ensureErc20AllowanceSettled({ ...base, requiredAmount: -1n })).rejects.toThrow(/requiredAmount/);
    expect(publicClient.readContract).not.toHaveBeenCalled();
    expect(walletClient.writeContract).not.toHaveBeenCalled();
    expect(onApproveSubmitted).not.toHaveBeenCalled();
  });

  it('skips approve only after three consecutive reads cover requiredAmount', async () => {
    const publicClient = {
      readContract: jest
        .fn()
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(1_000_000n),
      waitForTransactionReceipt: jest.fn()
    };
    const walletClient = { writeContract: jest.fn() };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    });
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(settled).resolves.toBeUndefined();

    expect(publicClient.readContract).toHaveBeenCalledTimes(3);
    for (let i = 1; i <= 3; i += 1) {
      expect(publicClient.readContract).toHaveBeenNthCalledWith(i, {
        address: token,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [account.address, spender]
      });
    }
    expect(walletClient.writeContract).not.toHaveBeenCalled();
    expect(publicClient.waitForTransactionReceipt).not.toHaveBeenCalled();
    expect(onApproveSubmitted).not.toHaveBeenCalled();
  });

  it('retries transient RPC errors during the initial check before skipping approve', async () => {
    const publicClient = {
      readContract: jest
        .fn()
        .mockResolvedValueOnce(999_716n)
        .mockRejectedValueOnce(new Error('RPC timeout'))
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n),
      waitForTransactionReceipt: jest.fn()
    };
    const walletClient = { writeContract: jest.fn() };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    });
    await jest.advanceTimersByTimeAsync(4_000);
    await expect(settled).resolves.toBeUndefined();

    expect(publicClient.readContract).toHaveBeenCalledTimes(5);
    expect(walletClient.writeContract).not.toHaveBeenCalled();
    expect(onApproveSubmitted).not.toHaveBeenCalled();
  });

  it('throws with last error when initial RPC errors persist past the settle deadline', async () => {
    const publicClient = {
      readContract: jest.fn().mockRejectedValue(new Error('RPC timeout')),
      waitForTransactionReceipt: jest.fn()
    };
    const walletClient = { writeContract: jest.fn() };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(settled).resolves.toMatchObject({
      message: expect.stringMatching(/during initial check within 60000ms \(last error: RPC timeout\)/)
    });
    expect(walletClient.writeContract).not.toHaveBeenCalled();
    expect(onApproveSubmitted).not.toHaveBeenCalled();
  });

  it('does not short-circuit on a stale-high initial read and resets streak on stale reads and transient errors', async () => {
    const publicClient = {
      readContract: jest
        .fn()
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(0n)
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(0n)
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n)
        .mockRejectedValueOnce(new Error('RPC timeout'))
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n)
        .mockResolvedValueOnce(999_716n),
      waitForTransactionReceipt: jest.fn().mockResolvedValue({ status: 'success' })
    };
    const walletClient = { writeContract: jest.fn().mockResolvedValue(txHash) };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    });
    await jest.advanceTimersByTimeAsync(9_000);
    await expect(settled).resolves.toBeUndefined();

    expect(onApproveSubmitted).toHaveBeenCalledWith(txHash);
    expect(walletClient.writeContract).toHaveBeenCalledWith({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [spender, 999_716n],
      account,
      chain: arbitrum
    });
    expect(publicClient.waitForTransactionReceipt).toHaveBeenCalledWith({
      hash: txHash,
      confirmations: 4,
      timeout: 180_000
    });
    expect(publicClient.readContract).toHaveBeenCalledTimes(11);
    for (let i = 1; i <= 11; i += 1) {
      expect(publicClient.readContract).toHaveBeenNthCalledWith(i, {
        address: token,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [account.address, spender]
      });
    }
  });

  it('includes the approve hash and cause when waiting for the receipt fails', async () => {
    const rpcError = new Error('503 Service Unavailable');
    const publicClient = {
      readContract: jest.fn().mockResolvedValue(0n),
      waitForTransactionReceipt: jest.fn().mockRejectedValue(rpcError)
    };
    const walletClient = { writeContract: jest.fn().mockResolvedValue(txHash) };
    const onApproveSubmitted = jest.fn();

    const caught = await ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    }).catch((error: unknown) => error);
    expect(onApproveSubmitted).toHaveBeenCalledWith(txHash);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain(txHash);
    expect((caught as Error).message).toContain('503 Service Unavailable');
    expect((caught as Error).cause).toBe(rpcError);
    expect(publicClient.readContract).toHaveBeenCalledTimes(1);
  });

  it('throws when the approve transaction receipt is reverted', async () => {
    const publicClient = {
      readContract: jest.fn().mockResolvedValue(0n),
      waitForTransactionReceipt: jest.fn().mockResolvedValue({ status: 'reverted' })
    };
    const walletClient = { writeContract: jest.fn().mockResolvedValue(txHash) };
    const onApproveSubmitted = jest.fn();

    await expect(
      ensureErc20AllowanceSettled({
        publicClient,
        walletClient,
        account,
        chain: arbitrum,
        token,
        spender,
        requiredAmount: 999_716n,
        onApproveSubmitted
      })
    ).rejects.toThrow(new RegExp(`${txHash}.*reverted`));
    expect(onApproveSubmitted).toHaveBeenCalledWith(txHash);
    expect(publicClient.readContract).toHaveBeenCalledTimes(1);
  });

  it('throws with last allowance when the settle deadline expires on stale reads', async () => {
    const publicClient = {
      readContract: jest.fn().mockResolvedValueOnce(0n).mockResolvedValue(5n),
      waitForTransactionReceipt: jest.fn().mockResolvedValue({ status: 'success' })
    };
    const walletClient = { writeContract: jest.fn().mockResolvedValue(txHash) };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(settled).resolves.toMatchObject({
      message: expect.stringMatching(
        new RegExp(`during post-approve settle \\(approve tx ${txHash}\\) within 60000ms \\(last allowance: 5\\)`)
      )
    });
    expect(onApproveSubmitted).toHaveBeenCalledWith(txHash);
  });

  it('throws with last error when the settle deadline expires on RPC errors', async () => {
    const publicClient = {
      readContract: jest.fn().mockResolvedValueOnce(0n).mockRejectedValue(new Error('429 rate limited')),
      waitForTransactionReceipt: jest.fn().mockResolvedValue({ status: 'success' })
    };
    const walletClient = { writeContract: jest.fn().mockResolvedValue(txHash) };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(settled).resolves.toMatchObject({
      message: expect.stringMatching(
        new RegExp(
          `during post-approve settle \\(approve tx ${txHash}\\) within 60000ms \\(last error: 429 rate limited\\)`
        )
      )
    });
    expect(onApproveSubmitted).toHaveBeenCalledWith(txHash);
  });

  it('clears a prior RPC error when subsequent stale reads persist until the settle deadline', async () => {
    const publicClient = {
      readContract: jest
        .fn()
        .mockResolvedValueOnce(0n)
        .mockRejectedValueOnce(new Error('429 rate limited'))
        .mockResolvedValue(5n),
      waitForTransactionReceipt: jest.fn().mockResolvedValue({ status: 'success' })
    };
    const walletClient = { writeContract: jest.fn().mockResolvedValue(txHash) };
    const onApproveSubmitted = jest.fn();

    const settled = ensureErc20AllowanceSettled({
      publicClient,
      walletClient,
      account,
      chain: arbitrum,
      token,
      spender,
      requiredAmount: 999_716n,
      onApproveSubmitted
    }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(settled).resolves.toMatchObject({
      message: expect.stringMatching(/did not settle.*last allowance: 5/)
    });
    await expect(settled).resolves.toMatchObject({
      message: expect.not.stringMatching(/last error:/)
    });
  });
});
