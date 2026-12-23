/**
 * @jest-environment node
 */
/* eslint-disable import/first -- the jest.mock() factory must be registered before the module under test is imported. */
/** What the wallet queues for a private bridge-out, on the real SDK. The node reads and the queue are stubs. */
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

jest.mock('lib/miden/transaction/initiate', () => ({ initiatePrivateBridgeTransaction: jest.fn() }));
jest.mock('lib/settings/helpers', () => ({ isDelegateProofEnabled: () => true }));

import { TransactionRequest } from '@miden-sdk/miden-sdk/lazy';

import { soleOwnOutputNoteId } from 'lib/miden/sdk/own-output-request';
import { initiatePrivateBridgeTransaction } from 'lib/miden/transaction/initiate';
import { cacheScope, getNativeAssetId, getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { testBridgeSnapshot } from 'lib/remote-config/testing/fixture';
import { getPrivateBridgeConfig } from 'lib/remote-config/values';
import { readUsdcxMinimumBurn } from 'lib/usdcx/burn';
import { readUsdcxBurnPrice } from 'lib/usdcx/burn-price';
import { getUsdcxDestination } from 'lib/usdcx/constant';

import {
  type InitiatePrivateBridgeArgs,
  initiatePrivateBridge,
  readPrivateBridgeCosts,
  releaseTimeFor
} from './initiate';
import { serializePrivateBridgeRecord } from './record';
import { withPrivateBridgeChange } from './row';
import { CONFIG } from './testing/fixtures';

const FAUCET = '0x4cbdcaffe75f0a317482224dae6436';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BASE_SEPOLIA = 84_532;
const queue = jest.mocked(initiatePrivateBridgeTransaction);

const args = async (change: Partial<InitiatePrivateBridgeArgs> = {}): Promise<InitiatePrivateBridgeArgs> => ({
  senderPublicKey: '0xa95e28ec96b9ae0132266aa4d4ddb9',
  amount: 50_000_000n,
  destinationAddress: '0x3b53B7D794090379650819A972DA1670B19DDe07',
  destinationChainId: BASE_SEPOLIA,
  hours: 24,
  reviewed: await readPrivateBridgeCosts(50_000_000n),
  ...change
});

beforeEach(() => {
  jest.mocked(cacheScope).mockReturnValue('node-1');
  jest.mocked(getNativeAssetId).mockResolvedValue(FAUCET);
  jest.mocked(getNativeAssetIdSync).mockReturnValue(FAUCET);
  jest.mocked(getBridgeConfigSnapshot).mockReturnValue(testBridgeSnapshot());
  jest.mocked(getPrivateBridgeConfig).mockReturnValue(CONFIG);
  jest.mocked(readUsdcxMinimumBurn).mockResolvedValue(1_000_000n);
  jest.mocked(readUsdcxBurnPrice).mockResolvedValue(100n);
  queue.mockReset().mockResolvedValue('row-1');
});

describe('releaseTimeFor', () => {
  it.each([
    [1, 65, 75],
    [5, 305, 375],
    [24, 24 * 60 + 5, 30 * 60],
    // Near the limit the period moves earlier. It never goes past 72 hours and it never has no random part.
    [72, 72 * 60 - 11, 72 * 60 - 1]
  ])('adds a random part to %s hours, inside the limit', (hours, earliest, latest) => {
    expect(releaseTimeFor(hours, 0, 0)).toBe(earliest * MINUTE);
    expect(releaseTimeFor(hours, 0, 1 - 2 ** -32)).toBeGreaterThan((latest - 1) * MINUTE);
    expect(releaseTimeFor(hours, 0, 1 - 2 ** -32)).toBeLessThanOrEqual(latest * MINUTE);
  });

  it('draws from the cryptographic RNG', () => {
    const draw = jest.spyOn(crypto, 'getRandomValues');
    expect(new Set(Array.from({ length: 20 }, () => releaseTimeFor(24, 0))).size).toBeGreaterThan(15);
    expect(draw).toHaveBeenCalledTimes(20);
  });

  it.each([0, -1, 73, Number.NaN])('refuses %s hours', hours => {
    expect(() => releaseTimeFor(hours)).toThrow('release_time_invalid');
  });
});

it('queues the record and a request that makes exactly the note of the record', async () => {
  const before = Date.now();
  await expect(initiatePrivateBridge(await args())).resolves.toBe('row-1');
  const [accountId, record, requestBytes, delegateTransaction] = queue.mock.calls[0]!;
  expect(accountId).toBe('0xa95e28ec96b9ae0132266aa4d4ddb9');
  // The proving choice is the setting of the wallet.
  expect(delegateTransaction).toBe(true);
  expect(record.body.releaseAt).toBeGreaterThan(before + 24 * HOUR);
  expect(soleOwnOutputNoteId(TransactionRequest.deserialize(requestBytes))).toBe(record.noteId);
  // The burn of the row names the domain of the chain that the user chose.
  const extraInputs = { provider: 'private-usdcx', privateBridge: serializePrivateBridgeRecord(record) };
  expect(withPrivateBridgeChange({ type: 'bridged-send', extraInputs }, { status: 'released' })?.usdcxBurn).toEqual({
    noteId: record.burnNoteId,
    destinationDomain: getUsdcxDestination(BASE_SEPOLIA).domain,
    phase: 'pending',
    sourceNetwork: 'testnet'
  });
});

it('gives the cost lines, and refuses a total above them', async () => {
  const reviewed = await readPrivateBridgeCosts(50_000_000n);
  expect(reviewed).toEqual({ amount: 50_000_000n, passthroughFee: 10_000n, sponsorship: 1_000n, total: 50_011_000n });
  jest.mocked(readUsdcxBurnPrice).mockResolvedValue(101n);
  await expect(initiatePrivateBridge(await args({ reviewed }))).rejects.toMatchObject({ reason: 'cost_changed' });
  expect(queue).not.toHaveBeenCalled();
});
