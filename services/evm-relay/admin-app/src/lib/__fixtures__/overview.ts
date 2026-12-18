// Answers of the Worker for the tests, as JSON values (before the readers of api.ts). A feature test can use them.
// Not in __tests__: Jest runs every file in a __tests__ folder as a test file.

export const TARGET = `0x${'09'.repeat(20)}`;
export const USDC = `0x${'83'.repeat(20)}`;

/** A ChainControlView of a paused chain with call rules. */
export function controlBody() {
  return {
    paused: true,
    pausedChange: { operator: 'operator-a@miden.team', at: 1_800_000_000_000 },
    targets: {
      source: 'dashboard',
      rules: true,
      list: [{ address: TARGET.toUpperCase().replace('0X', '0x'), label: 'Agglayer bridge' }],
      deploy: [TARGET],
      change: { operator: 'ops@miden.team', at: 1_799_000_000_000 }
    }
  };
}

export interface OverviewBodyOptions {
  /** The `auth` field. Undefined: no field (a Worker older than Google sign-in). */
  auth?: unknown;
  /** False: no `charges` field on the Base chain. Default true. */
  charges?: boolean;
  /** The native balance of the Base chain. Default '2141000000000000'. */
  nativeBalance?: string;
  /** The gas level of the Base chain. Default 'critical'. */
  gasLevel?: string;
  /** The `control` field of [Optimism, Base]. Undefined: no field. */
  controls?: [unknown, unknown];
  /** False: no chains. Default true. */
  chains?: boolean;
  /** The `gasMode` field. Undefined: no field (a Worker older than the gas mode setting). */
  gasMode?: unknown;
  /** The `mode` field. Default 'deduct'. */
  mode?: string;
  /** The `rpc` field of [Optimism, Base]. Undefined: no field (a Worker older than the endpoint setting). */
  rpc?: [unknown, unknown];
  /** The `alerts` field. Undefined: no field (a Worker older than the email alerts). */
  alerts?: unknown;
}

/** An RpcView: the endpoint of the deploy config. */
export function rpcBody(patch: Record<string, unknown> = {}) {
  return { host: 'base.example.org', source: 'deploy', hasDeploy: true, change: null, ...patch };
}

/** An AlertsView: alerts on, with a connected sender. */
export function alertsBody(patch: Record<string, unknown> = {}) {
  return {
    available: true,
    enabled: true,
    thresholdRelays: 10,
    email: 'ops@miden.team',
    sender: { email: 'lead@miden.team', at: 1_799_000_000_000 },
    senderSupported: true,
    ...patch
  };
}

/** A GasModeView: deduct from the deploy config, which can also set sponsor. */
export function gasModeBody(patch: Record<string, unknown> = {}) {
  return {
    effective: 'deduct',
    deploy: 'deduct',
    source: 'deploy',
    change: null,
    deductAvailable: true,
    deductProblem: null,
    ...patch
  };
}

/** An overview with an unavailable chain (Optimism, 10) and a served chain (Base, 8453). */
export function overviewBody(options: OverviewBodyOptions = {}) {
  const [optimismControl, baseControl] = options.controls ?? [undefined, undefined];
  const optimism = {
    chainId: 10,
    name: 'Optimism',
    explorerTxUrl: null,
    explorerAddressUrl: null,
    status: 'unavailable',
    ...(optimismControl === undefined ? {} : { control: optimismControl }),
    ...(options.rpc === undefined ? {} : { rpc: options.rpc[0] })
  };
  const charges = {
    relays: 8439,
    estimatedCostWei: '1100000000000000000',
    usedCostWei: '981130000000000000',
    taken: [{ token: USDC, amount: '3900000000' }]
  };
  const base = {
    chainId: 8453,
    name: 'Base',
    explorerTxUrl: 'https://basescan.org/tx/',
    explorerAddressUrl: 'https://basescan.org/address/',
    status: 'ok',
    native: { symbol: 'ETH', decimals: 18, balance: options.nativeBalance ?? '2141000000000000', priceUsd: '3412.55' },
    tokens: [{ token: USDC, symbol: 'USDC', decimals: 6, balance: '412180044', stable: true, swappable: true }],
    gas: {
      level: options.gasLevel ?? 'critical',
      relaysLeft: 18,
      costPerRelayWei: '117900000000000',
      costSource: 'history'
    },
    stats: {
      pending: 2,
      relays: { succeeded: 8412, reverted: 21, expired: 6 },
      rebalances: { succeeded: 4, reverted: 0, expired: 0 },
      relaysLast24h: 412,
      gasSpentWei: '981130000000000000',
      recentRelayCostWei: '117900000000000',
      ...(options.charges === false ? {} : { charges })
    },
    swap: { available: true },
    gasBridge: true,
    ...(baseControl === undefined ? {} : { control: baseControl }),
    ...(options.rpc === undefined ? {} : { rpc: options.rpc[1] })
  };
  return {
    operator: 'ops@miden.team',
    mode: options.mode ?? 'deduct',
    ...(options.gasMode === undefined ? {} : { gasMode: options.gasMode }),
    relayer: `0x${'7a'.repeat(20)}`,
    revision: 'b4c1e9a',
    generatedAt: 1_800_000_000_000,
    limits: {
      minSwapUsd: 5,
      slippageBps: 50,
      maxPriceDeviationBps: 300,
      lowRelaysLeft: 100,
      criticalRelaysLeft: 25,
      quoteSeconds: 30,
      maxBridgeUsd: 100
    },
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    ...(options.alerts === undefined ? {} : { alerts: options.alerts }),
    chains: options.chains === false ? [] : [optimism, base]
  };
}
