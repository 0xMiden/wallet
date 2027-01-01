/**
 * @jest-environment node
 */
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { buildRepayCalls } from 'lib/borrow/batches';
import { TEST_BRIDGE_CONFIG_SNAPSHOT } from 'lib/epoch/testing/bridge-config';
import { getBorrowRelayBaseUrl, getRelayBaseUrl } from 'lib/evm-relay/base-url';
import { fetchRelayAccount } from 'lib/evm-relay/client';
import { estimateRelayFee, quoteRelayFee, relayQuoteFee } from 'lib/evm-relay/quote';
import { createRelaySubmitter } from 'lib/evm-relay/submit';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { BorrowMarketConfig, RelayConfig } from 'lib/remote-config/schema';
import { getBorrowRelayChain, getRelayChain } from 'lib/remote-config/values';
import type { RelaySignRequest, RelaySignResult } from 'lib/shared/types';

import { readBorrowChainContext } from './context';
import { planBorrowSignature } from './sign-rules';

// The whole way of a repayment: estimate, quote, signature, POST and job status. Only the network, the price and the
// wait are stubs, so a part that still reads the deposit relay fails here.

let mockSnapshot: BridgeConfigSnapshot;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockSnapshot)
);

const SEPOLIA = 11155111;
const ACCOUNT = '0x0123456789abcdef0123456789abcd';
const LOAN_KEY: Hex = `0x${'42'.repeat(32)}`;
const loanSigner = privateKeyToAccount(LOAN_KEY);
const LOAN = loanSigner.address;
const USDC: Address = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const EXECUTOR: Address = '0x4444444444444444444444444444444444444444';
const CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const NOW = 1_800_000_000;
const BORROW_RELAY_URL = 'https://borrow-relay.test';
const TX_HASH: Hex = `0x${'7e'.repeat(32)}`;
const FEE_UNITS = 200_000n;

const MARKET: BorrowMarketConfig = {
  id: 'aave-sepolia-eth',
  name: 'Aave V3',
  protocol: 'aave-v3',
  chainId: SEPOLIA,
  pool: '0x1111111111111111111111111111111111111111',
  collateral: { symbol: 'ETH', contractAddress: '0x2222222222222222222222222222222222222222' },
  loan: { symbol: 'USDC', contractAddress: USDC },
  swapRouter: '0x3333333333333333333333333333333333333333',
  borrowEnabled: false
};
const RELAY: RelayConfig = {
  baseUrl: BORROW_RELAY_URL,
  executor: EXECUTOR,
  calibur: {
    address: CALIBUR,
    runtimeHash: `0x${'ab'.repeat(32)}`,
    domainName: 'Calibur',
    domainVersion: '1.0.0'
  },
  maxFee: { l1: 1_000_000, l2: 50_000 }
};

/** A document with both switches off, and so with no deposit relay. */
function snapshotWith(relay?: RelayConfig): BridgeConfigSnapshot {
  const copy: BridgeConfigSnapshot = JSON.parse(JSON.stringify(TEST_BRIDGE_CONFIG_SNAPSHOT));
  if (!copy.config) throw new Error('The test snapshot is missing');
  copy.config.features = { ...copy.config.features, borrow: false, relayDeposit: false };
  copy.config.borrow = relay === undefined ? { markets: [MARKET] } : { markets: [MARKET], relay };
  return copy;
}

const fee = { chainId: SEPOLIA, token: USDC, recipient: EXECUTOR, fee: FEE_UNITS.toString(), gas: '210000' };
const requests: string[] = [];
let jobId: Hex = '0x';

function relayAnswer(method: string, { pathname }: URL): Response {
  switch (`${method} ${pathname}`) {
    case 'POST /v1/estimate':
      return Response.json(fee);
    case 'POST /v1/quote':
      return Response.json({ ...fee, sequence: '0', validUntil: NOW + 120, signature: `0x${'ab'.repeat(65)}` });
    case 'GET /v1/account':
      return Response.json({
        chainId: SEPOLIA,
        address: LOAN,
        mode: 'deduct',
        executor: EXECUTOR,
        feeRecipient: EXECUTOR,
        needsAuthorization: true,
        authorizationNonce: 0,
        salt: `0x${'00'.repeat(12)}${CALIBUR.slice(2)}`,
        sequence: '0',
        feeTokens: [USDC],
        allowedTargets: null,
        balances: []
      });
    case 'POST /v1/relay':
      return Response.json({ id: jobId, state: 'pending', txHash: TX_HASH });
    case `GET /v1/relay/${jobId}`:
      return Response.json({ id: jobId, state: 'succeeded', txHash: TX_HASH });
    default:
      throw new Error(`not a stubbed relay path: ${method} ${pathname}`);
  }
}

/** As the vault signs for a loan: the context comes from the config of the wallet. */
const sign = jest.fn(async (request: RelaySignRequest): Promise<RelaySignResult> => {
  const context = await readBorrowChainContext(SEPOLIA, request);
  const plan = planBorrowSignature(request, undefined, {
    ...context,
    loanAddress: LOAN,
    accountPublicKey: ACCOUNT,
    nowSeconds: NOW
  });
  switch (plan.op) {
    case 'authorization': {
      const { r, s, yParity } = await loanSigner.signAuthorization(plan.authorization);
      return { op: 'authorization', authorization: { ...plan.authorization, r, s, yParity: yParity === 1 ? 1 : 0 } };
    }
    case 'batch': {
      jobId = plan.digest;
      return { op: 'batch', digest: plan.digest, signature: await loanSigner.sign({ hash: plan.digest }) };
    }
  }
});

const savedDefine = process.env.MIDEN_EVM_RELAY_URL;
beforeEach(() => {
  delete process.env.MIDEN_EVM_RELAY_URL;
  requests.length = 0;
  sign.mockClear();
  jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    requests.push(`${init?.method} ${url.origin}${url.pathname}`);
    return relayAnswer(init?.method ?? 'GET', url);
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  if (savedDefine === undefined) delete process.env.MIDEN_EVM_RELAY_URL;
  else process.env.MIDEN_EVM_RELAY_URL = savedDefine;
});

const USDC_ASSET = { address: USDC, decimals: 6 };
const repayment = (feeUnits: bigint) =>
  buildRepayCalls({
    market: MARKET,
    address: LOAN,
    feeUnits,
    availableUnits: 500_000_000n,
    collateralWei: 10n ** 18n,
    closes: false
  }).calls;
const loanOptions = () => ({
  chain: getBorrowRelayChain(SEPOLIA) ?? undefined,
  baseUrl: getBorrowRelayBaseUrl() ?? undefined,
  priceMicroUsd: async () => 1_000_000n
});

it('repays through the relay of the loans while the deposit relay is off', async () => {
  mockSnapshot = snapshotWith(RELAY);
  expect(getRelayChain(SEPOLIA)).toBeNull();
  expect(getRelayBaseUrl()).toBeNull();
  const chain = getBorrowRelayChain(SEPOLIA);
  if (chain === null) throw new Error('the loans have no relay');

  const estimate = await estimateRelayFee(LOAN, SEPOLIA, repayment(0n), USDC_ASSET, loanOptions());
  expect(estimate.fee).toBe(FEE_UNITS);
  const quote = await quoteRelayFee(LOAN, SEPOLIA, repayment(0n), USDC_ASSET, loanOptions());
  const submitter = createRelaySubmitter({
    chain,
    address: LOAN,
    baseUrl: loanOptions().baseUrl,
    sign,
    sleep: async () => undefined
  });
  const sent = await submitter.submit(repayment(quote.fee), { fee: relayQuoteFee(quote) });
  expect(sent).toEqual({ id: jobId, hash: TX_HASH });
  expect(await submitter.check({ chainId: SEPOLIA, id: jobId, deadline: NOW + 600 })).toEqual({
    state: 'succeeded',
    hash: TX_HASH
  });

  expect(sign.mock.calls.map(([request]) => request.op)).toEqual(['authorization', 'batch']);
  const job = `GET ${BORROW_RELAY_URL}/v1/relay/${jobId}`;
  expect(requests).toEqual([
    `POST ${BORROW_RELAY_URL}/v1/estimate`,
    `POST ${BORROW_RELAY_URL}/v1/quote`,
    `GET ${BORROW_RELAY_URL}/v1/account`,
    `POST ${BORROW_RELAY_URL}/v1/relay`,
    job,
    job
  ]);
});

it('lets a loopback define go before the relay of the loans', () => {
  mockSnapshot = snapshotWith(RELAY);
  process.env.MIDEN_EVM_RELAY_URL = 'http://localhost:8788';
  expect(getBorrowRelayBaseUrl()).toBe('http://localhost:8788');
});

it('says not_configured before any signature or request while the loans have no relay', async () => {
  mockSnapshot = snapshotWith();
  const notConfigured = { name: 'RelayUnavailableError', reason: 'not_configured' };
  expect(getBorrowRelayChain(SEPOLIA)).toBeNull();
  expect(getBorrowRelayBaseUrl()).toBeNull();
  await expect(estimateRelayFee(LOAN, SEPOLIA, repayment(0n), USDC_ASSET, loanOptions())).rejects.toMatchObject(
    notConfigured
  );
  await expect(quoteRelayFee(LOAN, SEPOLIA, repayment(0n), USDC_ASSET, loanOptions())).rejects.toMatchObject(
    notConfigured
  );
  await expect(
    fetchRelayAccount({ chainId: SEPOLIA, address: LOAN }, { baseUrl: loanOptions().baseUrl })
  ).rejects.toMatchObject(notConfigured);
  // The vault refuses too, whatever the page asks.
  await expect(readBorrowChainContext(SEPOLIA, {})).rejects.toThrow('The relay does not serve this chain');
  expect(sign).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('signs nothing when a caller gives the chain but there is no address', async () => {
  mockSnapshot = snapshotWith(RELAY);
  const chain = getBorrowRelayChain(SEPOLIA);
  if (chain === null) throw new Error('the loans have no relay');
  const submitter = createRelaySubmitter({ chain, address: LOAN, sign, sleep: async () => undefined });
  await expect(submitter.submit(repayment(0n))).rejects.toMatchObject({ reason: 'not_configured' });
  expect(sign).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});
