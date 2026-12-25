/**
 * @jest-environment node
 */
/* eslint-disable import/first -- the jest.mock() factory must be registered before the module under test is imported. */
/** The checks before the build, and the record that comes out, on the real SDK. The node reads are stubs. */
jest.mock('@miden-sdk/miden-sdk/lazy', () => jest.requireActual('./testing/node-sdk').nodeSdk());
jest.mock('lib/miden-chain/constants', () => ({
  ...jest.requireActual('lib/miden-chain/constants'),
  ensureSdkWasmReady: jest.fn()
}));
jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: jest.fn(),
  getNativeAssetId: jest.fn(),
  getNativeAssetIdSync: jest.fn()
}));
jest.mock('lib/miden/sdk/miden-client', () => ({ retireWasmClientForUnheldTrap: jest.fn() }));
jest.mock('lib/remote-config/runtime', () => ({
  ...jest.requireActual('lib/remote-config/runtime'),
  initBridgeConfig: jest.fn(),
  getBridgeConfigSnapshot: jest.fn()
}));
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  getPrivateBridgeConfig: jest.fn()
}));
jest.mock('lib/usdcx/burn', () => ({ readUsdcxMinimumBurn: jest.fn() }));
jest.mock('lib/usdcx/burn-price', () => ({ readUsdcxBurnPrice: jest.fn() }));

import { retireWasmClientForUnheldTrap } from 'lib/miden/sdk/miden-client';
import { cacheScope, getNativeAssetId, getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { testBridgeSnapshot } from 'lib/remote-config/testing/fixture';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';
import { readUsdcxMinimumBurn } from 'lib/usdcx/burn';
import { readUsdcxBurnPrice } from 'lib/usdcx/burn-price';

import { buildPrivateBridgeOut, type PrivateBridgeOutInputs } from './bridge-out';
import { type BridgeNotePlan, verifyBridgeNotes } from './notes';
import { parsePrivateBridgeRecord, privateBridgeTotal, serializePrivateBridgeRecord } from './record';
import { CONFIG } from './testing/fixtures';

const FAUCET = '0x4cbdcaffe75f0a317482224dae6436';
const SENDER = '0xa95e28ec96b9ae0132266aa4d4ddb9';
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const INPUTS: PrivateBridgeOutInputs = {
  senderPublicKey: SENDER,
  amount: 50_000_000n,
  destinationAddress: '0x3b53B7D794090379650819A972DA1670B19DDe07',
  destinationChainId: 11_155_111,
  releaseAt: NOW + 24 * HOUR
};
const build = (change: Partial<PrivateBridgeOutInputs> = {}) => buildPrivateBridgeOut({ ...INPUTS, ...change });

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  jest.mocked(cacheScope).mockReset().mockReturnValue('node-1');
  jest.mocked(getNativeAssetId).mockReset().mockResolvedValue(FAUCET);
  jest.mocked(getNativeAssetIdSync).mockReset().mockReturnValue(FAUCET);
  jest.mocked(getBridgeConfigSnapshot).mockReturnValue(testBridgeSnapshot());
  jest.mocked(getPrivateBridgeConfig).mockReset().mockReturnValue(CONFIG);
  jest.mocked(readUsdcxMinimumBurn).mockReset().mockResolvedValue(1_000_000n);
  jest.mocked(readUsdcxBurnPrice).mockReset().mockResolvedValue(100n);
  jest.mocked(retireWasmClientForUnheldTrap).mockReset();
});
afterEach(() => jest.restoreAllMocks());

it('gives a record with verified notes, ready to store', async () => {
  const record = await build();
  expect(record).toMatchObject({
    network: 'testnet',
    serviceUrl: CONFIG.baseUrl,
    amount: '50000000',
    fee: '10000',
    sponsorship: '1000',
    destinationAddress: INPUTS.destinationAddress.toLowerCase(),
    destinationChainId: INPUTS.destinationChainId,
    status: 'prepared'
  });
  expect(record.body.releaseAt).toBe(INPUTS.releaseAt);
  expect(privateBridgeTotal(record)).toBe(50_011_000n);
  expect(parsePrivateBridgeRecord(serializePrivateBridgeRecord(record))).toEqual(record);
  // The stored text is enough to check the notes again.
  const plan: BridgeNotePlan = {
    senderId: SENDER,
    passthroughId: CONFIG.passthroughId,
    faucetId: FAUCET,
    amount: 50_000_000n,
    fee: 10_000n,
    sponsorship: 1_000n,
    destinationAddress: '0x3b53b7d794090379650819a972da1670b19dde07',
    destinationDomain: 0
  };
  expect(() => verifyBridgeNotes(plan, record)).not.toThrow();
});

it('gives a new ID and new notes for each call', async () => {
  const [first, second] = [await build(), await build()];
  expect(first.releaseId).not.toBe(second.releaseId);
  expect(first.noteId).not.toBe(second.noteId);
});

it.each<[string, Partial<PrivateBridgeOutInputs>, object]>([
  ['the zero address', { destinationAddress: `0x${'0'.repeat(40)}` }, { translationKey: 'usdcxInvalidDestination' }],
  [
    'an address with a wrong checksum',
    { destinationAddress: '0x3B53B7D794090379650819A972DA1670B19DDe07' },
    { translationKey: 'usdcxInvalidDestination' }
  ],
  ['a chain with no USDCx', { destinationChainId: 1_234_567 }, { translationKey: 'usdcxInvalidDestination' }],
  ['a release after 72 hours', { releaseAt: NOW + 72 * HOUR + 1 }, { reason: 'release_time_invalid' }],
  ['a release time with a fraction', { releaseAt: NOW + 0.5 }, { reason: 'release_time_invalid' }]
])('refuses %s', async (_name, change, error) => {
  await expect(build(change)).rejects.toMatchObject(error);
});

it('refuses an amount below the minimum of the faucet', async () => {
  jest.mocked(readUsdcxMinimumBurn).mockResolvedValue(60_000_000n);
  await expect(build()).rejects.toMatchObject({ name: 'UsdcxBurnError' });
});

it('refuses a public account before it reads the node', async () => {
  // The ID of the sender with the storage mode of a public account.
  await expect(build({ senderPublicKey: '0xa95e28ec96b9ae1132266aa4d4ddb9' })).rejects.toMatchObject({
    reason: 'public_account'
  });
  expect(getNativeAssetId).not.toHaveBeenCalled();
});

it('refuses while the switch is off', async () => {
  jest.mocked(getPrivateBridgeConfig).mockReturnValue(null);
  await expect(build()).rejects.toMatchObject({ reason: 'not_configured' });
});

it('refuses when the node or the document changed during the reads', async () => {
  jest.mocked(cacheScope).mockReturnValueOnce('node-1').mockReturnValue('node-2');
  await expect(build()).rejects.toMatchObject({ reason: 'configuration_changed' });
  jest.mocked(cacheScope).mockReset().mockReturnValue('node-1');
  jest.mocked(getPrivateBridgeConfig).mockReturnValueOnce(CONFIG).mockReturnValue(null);
  await expect(build()).rejects.toMatchObject({ reason: 'configuration_changed' });
});

it('stops when the caller aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(build({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

it('retires the client for a trap, and only for a trap', async () => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  jest.mocked(readUsdcxBurnPrice).mockRejectedValueOnce(trap);
  await expect(build()).rejects.toBe(trap);
  expect(retireWasmClientForUnheldTrap).toHaveBeenCalledTimes(1);
  jest.mocked(readUsdcxBurnPrice).mockRejectedValueOnce(new Error('offline'));
  await expect(build()).rejects.toThrow('offline');
  expect(retireWasmClientForUnheldTrap).toHaveBeenCalledTimes(1);
});
