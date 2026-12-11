import { TEST_BRIDGE_CONFIG_SNAPSHOT, testSnapshotWithSwapPairs } from 'lib/epoch/testing/bridge-config';
import {
  TEST_SWAP_PAIRS,
  TEST_TOKEN_IBTC,
  TEST_TOKEN_IETH,
  TEST_TOKEN_IMIDEN,
  TEST_TOKEN_IUSDT,
  testSwapPairsToken
} from 'lib/miden/swap/testing/registry';
import { getSwapTokens } from 'lib/miden/swap/tokens';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

import { resolveSwapQueryPair } from './swap-query';

let mockSnapshot: BridgeConfigSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;

jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockSnapshot)
);

describe('resolveSwapQueryPair', () => {
  beforeEach(() => {
    mockSnapshot = testSnapshotWithSwapPairs(TEST_SWAP_PAIRS);
  });

  it('resolves ?to= and ?from= combinations against real swap snapshots and tokens', () => {
    const tokens = getSwapTokens();
    const midenHex = testSwapPairsToken(TEST_TOKEN_IMIDEN).faucetId;
    const ethHex = testSwapPairsToken(TEST_TOKEN_IETH).faucetId;
    const usdtHex = testSwapPairsToken(TEST_TOKEN_IUSDT).faucetId;
    const btcHex = testSwapPairsToken(TEST_TOKEN_IBTC).faucetId;

    const toEth = resolveSwapQueryPair(`?to=${ethHex}`);
    expect(toEth?.request.faucetId).toBe(ethHex);
    expect(toEth?.offer.faucetId).toBe(midenHex);

    const fromBtc = resolveSwapQueryPair(`?from=${btcHex}`, tokens);
    expect(fromBtc?.offer.faucetId).toBe(btcHex);
    expect(fromBtc?.request.faucetId).toBe(usdtHex);

    const explicit = resolveSwapQueryPair(`from=${ethHex}&to=${usdtHex}`, tokens);
    expect(explicit?.offer.faucetId).toBe(ethHex);
    expect(explicit?.request.faucetId).toBe(usdtHex);

    expect(resolveSwapQueryPair('', tokens)).toBeNull();
    expect(resolveSwapQueryPair(undefined, tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?to=${ethHex}&from=${ethHex}`, tokens)).toBeNull();
    expect(resolveSwapQueryPair('?to=unknown', tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?from=${midenHex}&to=${btcHex}`, tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?from=unknown&to=${ethHex}`, tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?from=${ethHex}&to=unknown`, tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?from=&to=${ethHex}`, tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?from=%20%20&to=${ethHex}`, tokens)).toBeNull();
    expect(resolveSwapQueryPair(`?from=${ethHex}&to=`, tokens)).toBeNull();

    mockSnapshot = testSnapshotWithSwapPairs({ tokens: [], pairs: [] });
    expect(resolveSwapQueryPair(`?to=${ethHex}`, tokens)).toBeNull();
  });
});
