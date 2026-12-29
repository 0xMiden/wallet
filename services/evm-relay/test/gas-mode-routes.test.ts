/**
 * @jest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import {
  FEE_RECIPIENT,
  NATIVE,
  TARGET,
  TEST_EXECUTOR,
  USDC,
  bodyOf,
  chainEntry,
  createHarness,
  relayConfigOf,
  send,
  type Harness
} from './harness';
import {
  NOW_MS,
  OPERATOR,
  SERVICE_UNAVAILABLE,
  accountOf,
  deductBody,
  expectBody,
  post,
  quoteBody,
  relayBody
} from './relay-fakes';
import type { GasMode } from '../src/config';

/** Chain 8453 allows the test targets, with ETHUSDT and USDC as a fee token: valid in both gas modes. */
const CONFIG = relayConfigOf({ '8453': chainEntry() });
/** The USDC of Base in DEFAULT_FEE_TOKENS. */
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

function harnessFor(deploy: GasMode, relayConfig = CONFIG, chains: readonly number[] = [8453]): Harness {
  return createHarness({ gasMode: deploy, relayConfig, chains });
}

/** Set the dashboard value as the admin route does: in the settings, and in the cache of the isolate. */
async function setMode(harness: Harness, mode: GasMode): Promise<void> {
  harness.controls.storeSettings(await harness.senders.settings.setGasMode(mode, OPERATOR, 'sponsor'));
}

/** Check that each public route answers 503, with no chain read, no control read and no broadcast. */
async function expectClosed(harness: Harness): Promise<void> {
  for (const response of [
    await send(harness, '/v1/chains'),
    await accountOf(harness),
    await post(harness, '/v1/quote', quoteBody()),
    await post(harness, '/v1/estimate', quoteBody()),
    await post(harness, '/v1/relay', await deductBody(harness)),
    await post(harness, '/v1/relay', await relayBody())
  ]) {
    await expectBody(response, 503, SERVICE_UNAVAILABLE);
  }
  const { reader, senders } = harness;
  expect([reader.calls, reader.quoteCalls, reader.relayCalls]).toEqual([[], [], []]);
  expect([senders.controlReads, senders.broadcasts]).toEqual([[], []]);
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('GET /v1/account', () => {
  it('gives the deduct terms when the dashboard sets deduct over a sponsor deploy', async () => {
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct');
    await expect(bodyOf(await accountOf(harness))).resolves.toMatchObject({
      mode: 'deduct',
      feeRecipient: FEE_RECIPIENT,
      // The native coin, the default token, then the token of the chain entry.
      feeTokens: [NATIVE, BASE_USDC, USDC],
      relayerFunded: null
    });
    // Deduct mode asks no relayer funds: the estimate and the quote say it there.
    expect(harness.reader.relayers).toEqual([undefined]);
  });

  it('pays the fee to the relayer when the config has no fee recipient', async () => {
    const harness = harnessFor('sponsor', relayConfigOf({ '8453': chainEntry() }, { feeRecipient: undefined }));
    await setMode(harness, 'deduct');
    await expect(bodyOf(await accountOf(harness))).resolves.toMatchObject({ feeRecipient: TEST_EXECUTOR });
    const quote = await post(harness, '/v1/quote', quoteBody());
    await expect(bodyOf(quote)).resolves.toMatchObject({ recipient: TEST_EXECUTOR });
  });
});

describe('POST /v1/quote and POST /v1/estimate', () => {
  it.each(['/v1/quote', '/v1/estimate'])('%s answers a fee when the dashboard sets deduct', async path => {
    const harness = harnessFor('sponsor');
    await expectBody(await post(harness, path, quoteBody()), 400, {
      error: 'fee_not_needed',
      message: 'The relayer pays the gas: a batch needs no fee.'
    });
    await setMode(harness, 'deduct');
    const response = await post(harness, path, quoteBody());
    expect(response.status).toBe(200);
    await expect(bodyOf(response)).resolves.toMatchObject({ chainId: 8453, token: USDC, recipient: FEE_RECIPIENT });
  });
});

describe('POST /v1/relay', () => {
  it('takes a deduct batch with its charge when the dashboard sets deduct over a sponsor deploy', async () => {
    const harness = harnessFor('sponsor');
    await setMode(harness, 'deduct');
    expect((await post(harness, '/v1/relay', await deductBody(harness))).status).toBe(200);
    const [row] = harness.senders.senderOf(8453).history({ limit: 10, before: null }).pending;
    expect(row?.charge).toMatchObject({ token: NATIVE, amount: '253000000000000' });
  });

  it('refuses a batch signed for sponsor mode after the change to deduct, so the wallet quotes again', async () => {
    const harness = harnessFor('sponsor');
    // The wallet read the account in sponsor mode and signed a batch with no fee.
    const body = await relayBody();
    await setMode(harness, 'deduct');
    await expectBody(await post(harness, '/v1/relay', body), 400, {
      error: 'fee_too_low',
      message: 'The last call of the batch must pay the fee.'
    });
    expect(harness.senders.rows(8453)).toEqual([]);
  });

  it('refuses a quoted batch with fee_not_needed after the change to sponsor when the chain allows the recipient', async () => {
    const open = relayConfigOf({ '8453': chainEntry({ allowedTargets: [TARGET, USDC, FEE_RECIPIENT] }) });
    const harness = harnessFor('deduct', open);
    const body = await deductBody(harness);
    await setMode(harness, 'sponsor');
    await expectBody(await post(harness, '/v1/relay', body), 400, {
      error: 'fee_not_needed',
      message: 'The relayer now sponsors the gas.'
    });
    expect(harness.senders.rows(8453)).toEqual([]);
  });
});

describe('a gas mode that the Worker cannot use', () => {
  it('answers 503 on each route when the setting cannot be read and the isolate has no value', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // The deploy value would serve each route. The Worker must not use it in place of the setting.
    const harness = harnessFor('deduct');
    harness.senders.settingsError = new Error('The Durable Object does not answer.');
    await expectClosed(harness);
    expect(logged).toHaveBeenCalledWith('evm-relay: the gas mode setting could not be read.');
  });

  it('fails closed on each public route with a fixed log line', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // Chain 999 has no native price: a deploy after the operator set deduct removed it, for example.
    const harness = harnessFor('sponsor', CONFIG, [8453, 999]);
    await setMode(harness, 'deduct');
    await expectClosed(harness);
    const line = 'evm-relay: the deploy config cannot serve the gas mode that the dashboard set.';
    expect(new Set(logged.mock.calls.flat())).toEqual(new Set([line]));
  });
});
