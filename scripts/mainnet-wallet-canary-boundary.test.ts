/** @jest-environment node */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { releaseMainnetSendAuthorization } from '../playwright/e2e/helpers/mainnet-send-authorization';
import { saveMainnetSwapCheckpoint } from '../playwright/e2e/helpers/mainnet-swap-checkpoint';
import { readLiveSwapLeg } from '../playwright/e2e/helpers/mainnet-swap-ui';
import { MainnetWalletCanaryLedger } from '../playwright/e2e/helpers/mainnet-wallet-canary-ledger';
import { planCanarySwap } from '../playwright/e2e/helpers/mainnet-wallet-canary-plan';
import { openCanaryWallet, runCanary, type CanaryBrowser } from '../playwright/e2e/helpers/mainnet-wallet-canary';
import type { GuardianAwareWalletPage } from '../playwright/e2e/fixtures/two-wallets';
import type { MainnetSwapCheckpoint, SwapOrderEvidence } from '../playwright/e2e/helpers/mainnet-swap-checkpoint';
import { TEST_SEND_AUTHORIZATION_KEY } from '../src/lib/miden/sdk/test-send-authorization';
import { TEST_CONSUME_AUTHORIZATION_KEY } from '../src/lib/miden/sdk/test-consume-authorization';
import {
  WALLET_CANARY_REPORT_FILENAME,
  WALLET_CANARY_WORKFLOW_PATH
} from '../playwright/e2e/reporting/wallet-canary-report';

const slotStart = '2026-11-23T00:00:00Z';
const start = Date.parse(slotStart);
const account = 'mm1canaryfixture';
const offer = {
  faucetId: 'mm1offerfixture',
  hex: '0x' + '1'.repeat(30),
  symbol: 'USDCX',
  decimals: 6,
  balance: '10000000',
  usdMicros: '1000000'
};
const request = { ...offer, faucetId: 'mm1requestfixture', hex: '0x' + '2'.repeat(30), symbol: 'USDC' };
const native = { ...offer, faucetId: 'mm1nativefixture', hex: '0x' + '3'.repeat(30), symbol: 'MIDEN' };
const planInput = {
  account,
  runId: '900001',
  offer,
  request,
  native,
  principal: 1_100_000n,
  baseFee: 1n,
  pricedAt: slotStart,
  now: start + 1000,
  maxPrincipalUsdMicros: 1_200_000n,
  maxFeeBaseUnits: 80n,
  maxLossUsdMicros: 1_200_000n
};

afterEach(() => jest.restoreAllMocks());

it('blocks a locked profile before account access if its private credential is unavailable or rejected', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-canary-private-unlock-'));
  const file = join(directory, 'profile-unlock-password');
  const fixturePassword = 'synthetic locked-profile input';
  const locator = { or: () => locator, first: () => locator, waitFor: async () => {}, isVisible: async () => true };
  const wallet = {
    page: { getByTestId: () => locator, evaluate: async () => {} },
    unlockWallet: jest.fn(async (value: string) => {
      throw new Error('fixture browser rejected ' + value);
    }),
    getAccountAddress: jest.fn()
  };
  const attempt = () => openCanaryWallet(wallet as unknown as GuardianAwareWalletPage, directory, account);
  const failure = new Error('Could not unlock the wallet canary profile with its private password file');
  try {
    await expect(attempt()).rejects.toEqual(failure);
    const target = join(directory, 'synthetic-only');
    writeFileSync(target, fixturePassword, { mode: 0o600 });
    symlinkSync(target, file);
    await expect(attempt()).rejects.toEqual(failure);
    unlinkSync(file);
    writeFileSync(file, fixturePassword, { mode: 0o600 });
    chmodSync(file, 0o644);
    await expect(attempt()).rejects.toEqual(failure);
    chmodSync(file, 0o600);
    for (const contents of ['', '\n', 'line one\nline two', 'contains\0nul']) {
      writeFileSync(file, contents);
      await expect(attempt()).rejects.toEqual(failure);
    }
    expect(wallet.unlockWallet).not.toHaveBeenCalled();
    writeFileSync(file, fixturePassword);
    chmodSync(file, 0o400);
    await expect(attempt()).rejects.toEqual(failure);
    expect(wallet.unlockWallet.mock.calls).toEqual([[fixturePassword]]);
    expect(wallet.getAccountAddress).not.toHaveBeenCalled();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixtureQuotes() {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(String(input));
    expect(url.searchParams.get('offered_faucet')).toBe(offer.hex);
    expect(url.searchParams.get('requested_faucet')).toBe(request.hex);
    if (url.pathname === '/v2/pair-price')
      return Response.json({
        offeredFaucet: offer.hex,
        requestedFaucet: request.hex,
        offeredDecimals: 6,
        requestedDecimals: 6,
        fillPrice: '1',
        asOf: Math.floor(Date.now() / 1000)
      });
    expect(url.pathname).toBe('/v2/swap-eta');
    const minimum = url.searchParams.get('requested_amount');
    return Response.json({
      offeredFaucet: offer.hex,
      requestedFaucet: request.hex,
      offeredAmount: '1100000',
      requestedAmount: minimum,
      settlementsRunning: true,
      fillStatus: 'full',
      priceBand: 'at_market',
      reason: null,
      fillableOfferedAmount: '1100000',
      fillableRequestedAmount: minimum
    });
  });
}

it('prices one chosen direction and reserves the whole exposed principal and both wallet fees', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(start + 1000);
  const fetch = fixtureQuotes();
  const plan = planCanarySwap(planInput);
  const quote = await readLiveSwapLeg('https://solver.example', offer, request, planInput.principal);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(plan.checkpoint(quote.minimumReceive, []).forwardMinimum).toBe(quote.minimumReceive.toString());
  expect(plan.feeReserveBaseUnits).toBe(60n);
  expect(plan.lossReserveUsdMicros).toBe(1_100_060n);
  expect(() => planCanarySwap({ ...planInput, principal: 1_000_000n })).toThrow(/greater-than/);
  expect(() => planCanarySwap({ ...planInput, maxFeeBaseUnits: 59n })).toThrow(/reserve/);
  expect(() => planCanarySwap({ ...planInput, now: start + 300_001 })).toThrow(/valuation/);
});

function canaryFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-canary-restart-'));
  const readReport = () =>
    JSON.parse(readFileSync(join(process.env.MAINNET_CANARY_REPORT_DIR!, WALLET_CANARY_REPORT_FILENAME), 'utf8'));
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 1000);
  const fetch = fixtureQuotes();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    MAINNET_CANARY_LOCK_HELD: 'true',
    MAINNET_CANARY_SLOT: slotStart,
    MAINNET_CANARY_STATE_DIR: directory,
    MAINNET_CANARY_RUN_DIR: directory,
    MAINNET_CANARY_CHECKPOINT_PATH: join(directory, 'checkpoint.json'),
    MAINNET_CANARY_REPORT_DIR: join(directory, 'first'),
    E2E_WALLET_B_PROFILE: join(directory, 'profile'),
    MAINNET_CANARY_ACCOUNT: account,
    MAINNET_CANARY_OFFER_FAUCET: offer.hex,
    MAINNET_CANARY_REQUEST_FAUCET: request.hex,
    MAINNET_CANARY_DAILY_FEE_BASE_UNITS: '600',
    MAINNET_CANARY_DAILY_LOSS_USD_MICROS: '10000000',
    MAINNET_CANARY_PRINCIPAL_BASE_UNITS: '1100000',
    MAINNET_CANARY_MAX_PRINCIPAL_USD_MICROS: '1200000',
    MAINNET_CANARY_MAX_ORDER_FEE_BASE_UNITS: '80',
    MAINNET_CANARY_MAX_ORDER_LOSS_USD_MICROS: '1200000',
    MAINNET_CANARY_WORKFLOW_ID: '123',
    MAINNET_SWAP_SDK_GATE: join(directory, 'ack'),
    GITHUB_REPOSITORY: '0xMiden/wallet',
    GITHUB_REPOSITORY_ID: '853430876',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: 'a'.repeat(40),
    GITHUB_JOB: 'wallet-canary',
    GITHUB_WORKFLOW_REF: `0xMiden/wallet/${WALLET_CANARY_WORKFLOW_PATH}@refs/heads/main`,
    GITHUB_RUN_ID: planInput.runId,
    GITHUB_RUN_ATTEMPT: '1'
  });
  const ledgerOptions = {
    directory,
    account,
    activationSlot: slotStart,
    dailyFeeBaseUnits: 600n,
    dailyLossUsdMicros: 10_000_000n,
    maxPrincipalUsdMicros: 1_200_000n
  };
  new MainnetWalletCanaryLedger({ ...ledgerOptions, initialize: true }).close();

  const storage: Record<string, unknown> = {};
  const chrome = {
    storage: {
      local: {
        get: async (keys: string[], callback?: (items: Record<string, unknown>) => void) => {
          const items = Object.fromEntries(keys.map(key => [key, storage[key]]));
          callback?.(items);
          return items;
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(storage, items);
        },
        remove: async (keys: string[]) => {
          for (const key of keys) delete storage[key];
        }
      }
    }
  };
  const globals = { chrome, localStorage: { setItem: jest.fn() } };
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  const credential = join(directory, 'profile-unlock-password');
  const fixturePassword = '  synthetic profile password  ';
  writeFileSync(credential, fixturePassword + '\r\n', { mode: 0o600 });
  let locked = true;
  const locator = { or: () => locator, first: () => locator, waitFor: async () => {}, isVisible: async () => locked };
  const unlockWallet = jest.fn(async (password: string) => {
    if (password !== fixturePassword) throw new Error('Incorrect synthetic profile password');
    locked = false;
  });
  const wallet = {
    page: {
      getByTestId: () => locator,
      evaluate: async (callback: (arg: unknown) => unknown, arg: unknown) => callback(arg)
    },
    unlockWallet,
    getAccountAddress: async () => account,
    triggerSync: async () => {}
  } as unknown as GuardianAwareWalletPage;
  const orders = new Set<string>();
  const noteId = (purpose: string, state: MainnetSwapCheckpoint) =>
    '0x' + createHash('sha256').update(purpose).update(state.sourceRunId).digest('hex');
  const submit = jest.fn(
    async (_: GuardianAwareWalletPage, state: MainnetSwapCheckpoint, leg: string, control: CanaryBrowser) => {
      expect(leg).toBe('forward');
      const authority = {
        noteId: noteId('order', state),
        sha256: 'b'.repeat(64),
        canonicalSha256: 'c'.repeat(64),
        nonce: '11111111-1111-4111-8111-' + state.sourceRunId.padStart(12, '0'),
        orderId: state.sourceRunId,
        minimumReceive: state.forwardMinimum,
        expiresAt: control.slotEnd
      };
      state.forwardOrderId = authority.orderId;
      state.forwardRequestAuthority = authority;
      control.beforeRelease(state);
      expect(orders.has(authority.noteId)).toBe(false);
      orders.add(authority.noteId);
      storage[TEST_SEND_AUTHORIZATION_KEY] = { ...authority, accountId: account, status: 'spent' };
      storage[`${TEST_SEND_AUTHORIZATION_KEY}_required`] = { accountId: account, nonce: authority.nonce };
      control.observe(
        { outcome: 'authorization_released' },
        { key: 'execution', origin: 'wallet_assertion', status: 'passed' }
      );
    }
  );
  const claimFor = (state: MainnetSwapCheckpoint) => ({
    noteId: noteId('claim', state),
    sha256: 'e'.repeat(64),
    canonicalSha256: 'f'.repeat(64),
    requestCanonicalSha256: '0'.repeat(64),
    nonce: '22222222-2222-4222-8222-' + state.sourceRunId.padStart(12, '0'),
    expiresAt: Date.now() + 240_000,
    amount: state.principal,
    walletRowId: '33333333-3333-4333-8333-' + state.sourceRunId.padStart(12, '0')
  });
  const settle = jest.fn(
    async (_: GuardianAwareWalletPage, state: MainnetSwapCheckpoint, leg: string, control: CanaryBrowser) => {
      expect(leg).toBe('forward');
      expect(state.forwardOrderId).toBe(state.sourceRunId);
      const reconciling = process.env.GITHUB_RUN_ID !== state.sourceRunId;
      expect(control.phaseTimeout(300_000)).toBe(reconciling ? 300_000 : 299_000);
      if (!reconciling) {
        control.observe({ outcome: 'included' }, { key: 'inclusion', origin: 'sdk_read', status: 'passed' });
      }
      if (!reconciling && state.sourceRunId === planInput.runId) {
        control.markPaybackTimeout();
        throw new Error('fixture order included, unpaid');
      }
      if (reconciling) expect(storage[TEST_SEND_AUTHORIZATION_KEY]).toBeUndefined();
      expect(storage[`${TEST_CONSUME_AUTHORIZATION_KEY}_required`]).toEqual({ status: 'blocked' });
      const claim = claimFor(state);
      state.forwardClaimAuthority = claim;
      state.paidFees = '1';
      control.save(state);
      control.observe({ outcome: 'fully_filled' }, { key: 'order', origin: 'sdk_read', status: 'passed' });
      control.observe(undefined, { key: 'payback', origin: 'sdk_read', status: 'passed' });
      control.observe({ outcome: 'claimed' }, { key: 'claim', origin: 'sdk_read', status: 'passed' });
      storage[TEST_CONSUME_AUTHORIZATION_KEY] = { ...claim, accountId: account, status: 'spent' };
      storage[`${TEST_CONSUME_AUTHORIZATION_KEY}_required`] = { accountId: account, nonce: claim.nonce };
      return { refunded: 0n, fees: 2n, now: { offer: 8_900_000n, request: 11_100_000n, native: 9_999_998n } };
    }
  );
  const browser = {
    registry: async () => ({
      service: 'https://solver.example',
      tokens: [offer, request, native],
      native,
      baseFee: 1n,
      pairs: [{ faucetIds: [offer.hex, request.hex] }] as never,
      prices: { pricesUpdatedAt: new Date(Date.now()).toISOString() }
    }),
    evidence: async () => ({ orders: [] }),
    submit,
    settle
  };
  return {
    directory,
    readReport,
    clock,
    fetch,
    storage,
    credential,
    fixturePassword,
    unlockWallet,
    wallet,
    orders,
    submit,
    settle,
    browser,
    claimFor,
    openLedger: () => new MainnetWalletCanaryLedger(ledgerOptions),
    lockWallet: () => {
      locked = true;
    },
    close: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

it('reconciles an included unpaid order and submits one distinct order in each slot of a healthy hour', async () => {
  const fixture = canaryFixture();
  const { directory, readReport, clock, fetch, storage, credential, fixturePassword } = fixture;
  const { unlockWallet, wallet, orders, submit, browser } = fixture;
  try {
    await expect(runCanary(wallet, 'canary', browser)).rejects.toThrow(/included, unpaid/);
    expect(unlockWallet).toHaveBeenCalledTimes(1);
    const first = readReport();
    expect(first.slot.status).toBe('submitted');
    expect(first.observations.map(({ stage }: { stage: string }) => stage)).toEqual(
      expect.arrayContaining(['authorization_released', 'submission', 'inclusion', 'timed_out'])
    );
    expect(first.slot.usableReceiptAt).toBeNull();
    process.env.GITHUB_RUN_ID = '900002';
    process.env.MAINNET_CANARY_REPORT_DIR = join(directory, 'duplicate');
    await runCanary(wallet, 'canary', browser);
    expect(existsSync(process.env.MAINNET_CANARY_REPORT_DIR)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(start + 301_000);
    process.env.MAINNET_CANARY_REPORT_DIR = join(directory, 'recover');
    fixture.lockWallet();
    await runCanary(wallet, 'canary-recover', browser);
    expect(unlockWallet).toHaveBeenCalledTimes(2);
    const recovered = readReport();
    expect(JSON.stringify([first, recovered])).not.toContain(fixturePassword.trim());
    unlinkSync(credential);
    expect(recovered.original).toEqual(first.original);
    expect(recovered.source.runId).toBe('900002');
    expect(recovered.slot).toMatchObject({ status: 'usable_receipt', submittedAt: first.slot.submittedAt });
    expect(recovered.observations.map(({ stage }: { stage: string }) => stage)).toEqual(
      expect.arrayContaining(['full_fill', 'payback', 'claim', 'usable_receipt'])
    );
    expect(storage[TEST_CONSUME_AUTHORIZATION_KEY]).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);

    process.env.GITHUB_RUN_ID = '900003';
    process.env.MAINNET_CANARY_SLOT = '2026-11-23T00:05:00Z';
    process.env.MAINNET_CANARY_REPORT_DIR = join(directory, 'refused');
    fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(runCanary(wallet, 'canary', browser)).rejects.toThrow();
    expect(readReport().slot).toMatchObject({ status: 'blocked', reason: 'quote_unavailable', submittedAt: null });
    expect(submit).toHaveBeenCalledTimes(1);

    const healthyHour = start + 60 * 60_000;
    for (let index = 0; index < 12; index++) {
      const boundary = healthyHour + index * 300_000;
      clock.mockReturnValue(boundary + 1_000);
      process.env.GITHUB_RUN_ID = String(901_000 + index);
      process.env.MAINNET_CANARY_SLOT = new Date(boundary).toISOString().replace('.000Z', 'Z');
      process.env.MAINNET_CANARY_REPORT_DIR = join(directory, 'healthy', String(index));
      await runCanary(wallet, 'canary', browser);
      const { slot } = readReport();
      expect(slot).toMatchObject({ status: 'usable_receipt', slotStart: process.env.MAINNET_CANARY_SLOT });
      expect(Date.parse(slot.submittedAt)).toBe(boundary + 1_000);
    }
    expect(submit).toHaveBeenCalledTimes(13);
    expect(orders.size).toBe(13);
    expect(unlockWallet).toHaveBeenCalledTimes(2);

    fixture.lockWallet();
    const incorrect = 'synthetic rejected input';
    writeFileSync(credential, incorrect, { mode: 0o600 });
    const nextSlot = healthyHour + 12 * 300_000;
    clock.mockReturnValue(nextSlot + 1_000);
    process.env.GITHUB_RUN_ID = '901012';
    process.env.MAINNET_CANARY_SLOT = new Date(nextSlot).toISOString().replace('.000Z', 'Z');
    process.env.MAINNET_CANARY_REPORT_DIR = join(directory, 'locked');
    await expect(runCanary(wallet, 'canary', browser)).rejects.toThrow('Could not unlock the wallet canary profile');
    const blocked = readReport();
    expect(blocked.slot).toMatchObject({ status: 'blocked', submittedAt: null });
    expect(JSON.stringify(blocked)).not.toContain(incorrect);
    expect(submit).toHaveBeenCalledTimes(13);
  } finally {
    fixture.close();
  }
});

function completedOrder(orderId: string, secondsBeforeSlot: number): SwapOrderEvidence {
  return {
    id: 'row-' + orderId,
    orderId,
    account,
    offeredFaucet: offer.faucetId,
    requestedFaucet: request.faucetId,
    offer: planInput.principal.toString(),
    minimumReceive: '1100000',
    initiatedAt: start / 1000 - secondsBeforeSlot
  };
}

it.each([2_500, 4_097])('keeps the signed canary checkpoint bounded after %i historical orders', async count => {
  const fixture = canaryFixture();
  try {
    const recent = completedOrder('4000', 1);
    const old = Array.from({ length: count }, (_, index) =>
      completedOrder((10_000_000_000_000_000_000n + BigInt(index)).toString(), 31)
    );
    const browser = { ...fixture.browser, evidence: async () => ({ orders: [...old, recent] }) };
    await expect(runCanary(fixture.wallet, 'canary', browser)).rejects.toThrow(/included, unpaid/);
    const bytes = readFileSync(join(fixture.directory, 'checkpoint.json'));
    expect(bytes.length).toBeLessThanOrEqual(65_536);
    const ledger = fixture.openLedger();
    try {
      expect(ledger.get(slotStart)?.checkpoint).toMatchObject({
        knownOrderIds: [recent.orderId],
        forwardRequestAuthority: { orderId: planInput.runId }
      });
    } finally {
      ledger.close();
    }
  } finally {
    fixture.close();
  }
});

it('rejects an oversized authorization snapshot before recording the send intent', async () => {
  const fixture = canaryFixture();
  try {
    const prepared = planCanarySwap(planInput).checkpoint(1_100_000n, []);
    const count = Math.floor((65_536 - Buffer.byteLength(JSON.stringify(prepared, null, 2)) - 64) / 28);
    const recent = Array.from({ length: count }, (_, index) =>
      completedOrder((10_000_000_000_000_000_000n + BigInt(index)).toString(), 1)
    );
    const browser = { ...fixture.browser, evidence: async () => ({ orders: recent }) };
    await expect(runCanary(fixture.wallet, 'canary', browser)).rejects.toThrow(/checkpoint|bytes|size|limit|bound/i);
    const ledger = fixture.openLedger();
    try {
      const checkpoint = ledger.get(slotStart)?.checkpoint;
      expect(checkpoint?.knownOrderIds).toHaveLength(count);
      expect(checkpoint?.forwardRequestAuthority).toBeUndefined();
      expect(ledger.get(slotStart)?.submittedAt).toBeUndefined();
    } finally {
      ledger.close();
    }
    expect(fixture.orders.size).toBe(0);
    expect(fixture.storage[TEST_SEND_AUTHORIZATION_KEY]).toBeUndefined();
  } finally {
    fixture.close();
  }
});

it('refuses an old order ID omitted from the checkpoint before arming the signed request', async () => {
  const fixture = canaryFixture();
  try {
    const old = completedOrder(planInput.runId, 31);
    const browser = { ...fixture.browser, evidence: async () => ({ orders: [old] }) };
    await expect(runCanary(fixture.wallet, 'canary', browser)).rejects.toThrow(/order|checkpoint/i);
    const ledger = fixture.openLedger();
    try {
      const checkpoint = ledger.get(slotStart)?.checkpoint;
      expect(checkpoint?.knownOrderIds).toEqual([]);
      expect(checkpoint?.forwardRequestAuthority).toBeUndefined();
    } finally {
      ledger.close();
    }
    expect(fixture.orders.size).toBe(0);
    expect(fixture.storage[TEST_SEND_AUTHORIZATION_KEY]).toBeUndefined();
  } finally {
    fixture.close();
  }
});

it.each([
  ['captured', 'claim_captured_unreleased'],
  ['legacy', 'claim_release_ambiguous'],
  ['release-started', 'claim_release_started_unproved'],
  ['partial', 'partial_fill_unresolved']
])('reports %s without consuming the original canary reservation', async (stage, expected) => {
  const fixture = canaryFixture();
  const operatorStatus = join(fixture.directory, 'operator-status');
  try {
    fixture.settle.mockImplementation(async (_, state, _leg, control) => {
      control.observe({ outcome: 'included' }, { key: 'inclusion', origin: 'sdk_read', status: 'passed' });
      if (stage === 'partial') {
        control.markPartialFill();
      } else if (!state.forwardClaimAuthority) {
        const claim = fixture.claimFor(state);
        state.forwardClaimAuthority = claim;
        control.save(state);
        fixture.storage[TEST_CONSUME_AUTHORIZATION_KEY] = { ...claim, accountId: account, status: 'waiting' };
        fixture.storage[`${TEST_CONSUME_AUTHORIZATION_KEY}_required`] = { accountId: account, nonce: claim.nonce };
        if (stage === 'release-started') {
          const beforeClaimRelease: unknown = Reflect.get(control, 'beforeClaimRelease');
          if (typeof beforeClaimRelease === 'function') beforeClaimRelease(state);
        }
      }
      throw new Error('fixture did not prove a completed claim');
    });
    await expect(runCanary(fixture.wallet, 'canary', fixture.browser)).rejects.toThrow(
      'fixture did not prove a completed claim'
    );
    if (existsSync(operatorStatus)) unlinkSync(operatorStatus);
    if (stage === 'legacy') {
      const connection = new DatabaseSync(join(fixture.directory, 'one-way-slots.sqlite'));
      try {
        const columns = connection.prepare('PRAGMA table_info(canary_slots)').all();
        if (columns.some(column => column.name === 'claim_captured_at')) {
          connection.exec('UPDATE canary_slots SET claim_captured_at = NULL, claim_release_started_at = NULL');
        }
      } finally {
        connection.close();
      }
    }
    fixture.clock.mockReturnValue(start + 301_000);
    process.env.GITHUB_RUN_ID = '900002';
    process.env.MAINNET_CANARY_REPORT_DIR = join(fixture.directory, 'recover');
    await expect(runCanary(fixture.wallet, 'canary-recover', fixture.browser)).rejects.toThrow();
    expect(existsSync(operatorStatus) ? readFileSync(operatorStatus, 'utf8') : undefined).toBe(expected + '\n');
    const ledger = fixture.openLedger();
    try {
      expect(ledger.active()).toMatchObject({
        status: 'submitted',
        slotStart,
        feeReserveBaseUnits: 60n,
        lossReserveUsdMicros: 1_100_060n
      });
    } finally {
      ledger.close();
    }
    expect(fixture.submit).toHaveBeenCalledTimes(1);
    expect(fixture.orders.size).toBe(1);
    if (stage === 'captured') expect(fixture.settle).toHaveBeenCalledTimes(1);
    if (stage === 'partial') expect(fixture.settle).toHaveBeenCalledTimes(2);
    expect(fixture.storage[TEST_CONSUME_AUTHORIZATION_KEY]).toBeUndefined();
  } finally {
    fixture.close();
  }
});

it('commits the exact held request before acknowledgement and never re-admits it after restart', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(start + 1000);
  const directory = mkdtempSync(join(tmpdir(), 'wallet-canary-boundary-'));
  const options = {
    directory,
    account,
    dailyFeeBaseUnits: 600n,
    dailyLossUsdMicros: 10_000_000n,
    maxPrincipalUsdMicros: 1_200_000n
  };
  let ledger = new MainnetWalletCanaryLedger({ ...options, initialize: true, activationSlot: slotStart });
  const plan = planCanarySwap(planInput);
  const admission = {
    slotStart,
    runId: planInput.runId,
    runAttempt: '1',
    offerFaucetId: offer.hex,
    requestFaucetId: request.hex,
    principalBaseUnits: planInput.principal,
    principalUsdMicros: plan.principalUsdMicros,
    feeReserveBaseUnits: plan.feeReserveBaseUnits,
    lossReserveUsdMicros: plan.lossReserveUsdMicros
  };
  const intent = plan.checkpoint(1_050_000n, []);
  const handle = {
    kind: 'swap' as const,
    accountId: '0x' + '4'.repeat(30),
    faucetId: offer.hex,
    amount: '1100000',
    requestedFaucetId: request.hex,
    requestedAmount: intent.forwardMinimum,
    expiresAt: start + 300_000,
    nonce: '11111111-1111-4111-8111-111111111111'
  };
  const authority = {
    noteId: '0x' + 'a'.repeat(64),
    sha256: 'b'.repeat(64),
    canonicalSha256: 'c'.repeat(64),
    orderId: '42'
  };
  const checkpointPath = join(directory, 'checkpoint.json');
  const gatePath = join(directory, 'ack');
  let releases = 0;
  const page = {
    evaluate: jest
      .fn()
      .mockResolvedValueOnce({ ...handle, ...authority, status: 'waiting' })
      .mockImplementationOnce(async () => {
        expect(ledger.get(slotStart)?.checkpoint?.forwardRequestAuthority?.noteId).toBe(authority.noteId);
        expect(ledger.get(slotStart)?.status).toBe('unknown');
        expect(existsSync(gatePath)).toBe(true);
        releases++;
      })
  };
  const ack = setInterval(() => {
    if (existsSync(gatePath + '.ready') && !existsSync(gatePath)) {
      writeFileSync(gatePath, readFileSync(gatePath + '.ready'), { mode: 0o600, flag: 'wx' });
    }
  }, 10);
  try {
    expect(ledger.admit(admission).kind).toBe('admitted');
    ledger.saveCheckpoint(slotStart, intent);
    await releaseMainnetSendAuthorization(page, handle, {
      checkpointPath,
      gatePath,
      signal: new AbortController().signal,
      persist: async () => {
        intent.forwardOrderId = authority.orderId;
        intent.forwardRequestAuthority = {
          ...authority,
          minimumReceive: intent.forwardMinimum,
          expiresAt: handle.expiresAt,
          nonce: handle.nonce
        };
        ledger.armSend(slotStart, intent);
        saveMainnetSwapCheckpoint(checkpointPath, intent);
      }
    });
    expect(releases).toBe(1);
    expect(ledger.get(slotStart)?.submittedAt).toBeUndefined();
    ledger.close();
    ledger = new MainnetWalletCanaryLedger(options);
    expect(ledger.admit({ ...admission, runId: '900002' }).kind).toBe('duplicate');
    expect(() => ledger.armSend(slotStart, intent)).toThrow();
    expect(ledger.active()?.checkpoint?.forwardOrderId).toBe('42');
    expect(releases).toBe(1);
  } finally {
    clearInterval(ack);
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
