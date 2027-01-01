import { getAddress } from 'viem';

import type { EarnVaultInfo } from 'lib/epoch/pools-read';
import type { RewardsRemoteConfig } from 'lib/rewards/types';
import { walletRaised } from 'lib/telemetry/bridge-receive-failure';

import { featureAvailability, geoFeatureGate } from './availability';
import type { AgglayerDepositToken, BridgeToken, DerivedChainConfig, Probe, TokenMetadata } from './derive';
import { getE2eOverrides, type MidenUsdc } from './e2e-overrides';
import { type BridgeConfigSnapshot, getBridgeConfigSnapshot } from './runtime';
import {
  type AgglayerRecoveryConfig,
  type BorrowMarketConfig,
  DEFAULT_DEPOSIT_MODE_CONFIG,
  type DepositModeConfig,
  EARN_VAULT_LOGO,
  type EarnVaultConfig,
  epochCollateralFaucetId,
  type AlertsPushConfig,
  RELAY_L1_CHAIN_IDS,
  type PerpsConfig,
  type PerpsPlatform,
  type PredictionsConfig,
  type RelayChainConfig,
  type RelayConfig,
  type SupportedEvmChainConfig
} from './schema';
import { bridgeConfigBaseUrl } from './source';
import type { SwapPairs } from './swap-pairs';

/** Thrown by a `get*` getter while the accepted document or its derivation cannot supply the value. */
export class BridgeConfigUnavailableError extends Error {
  constructor(readonly value: string) {
    super(`The bridge config has no usable ${value}.`);
    this.name = 'BridgeConfigUnavailableError';
    walletRaised(this);
  }
}

export interface EvmUsdc extends TokenMetadata {
  /** Checksummed, as the Epoch intents carry it. */
  address: `0x${string}`;
  chainId: number;
}

/** One EVM token of an Epoch route, with the symbol and decimals its contract reports. */
export interface EpochToken extends EvmUsdc {
  /** The symbol the document keys the token under. */
  key: string;
  /** The Miden faucet the solver settles the token into (lowercase hex, `EpochTokenRead`); absent when none resolved. */
  midenFaucetId?: string;
  /** That faucet's on-chain symbol and decimals; absent when its metadata could not be read. */
  midenSymbol?: string;
  midenDecimals?: number;
}

/** An Epoch token a deposit can deliver: one whose Miden faucet, and that faucet's scale, are known. */
export interface EpochDepositToken extends EpochToken {
  midenFaucetId: string;
  midenSymbol: string;
  midenDecimals: number;
}

export interface EarnMarket {
  marketUid: string;
  protocolHash: `0x${string}`;
  /** Checksummed, as the Epoch intents carry it. */
  underlying: `0x${string}`;
  chainId: number;
}

const NATIVE_ETH = '0x0000000000000000000000000000000000000000';

const okValue = <T>(probe: Probe<T> | undefined): T | null => (probe?.state === 'ok' ? probe.value : null);

export function selectEpochChain(s: BridgeConfigSnapshot, chainId?: number): SupportedEvmChainConfig | null {
  const chains = Object.values(s.config?.supportedEvmChains ?? {});
  return chains.find(chain => chain.bridges.epoch && (chainId === undefined || chain.chainId === chainId)) ?? null;
}

/** The id of every chain with an Epoch route, in document order, whether or not the route takes deposits. */
export function selectEpochChainIds(s: BridgeConfigSnapshot): number[] {
  return Object.values(s.config?.supportedEvmChains ?? {}).flatMap(chain =>
    chain.bridges.epoch ? [chain.chainId] : []
  );
}

export function selectAgglayerChain(s: BridgeConfigSnapshot, chainId?: number): SupportedEvmChainConfig | null {
  const chains = Object.values(s.config?.supportedEvmChains ?? {});
  return chains.find(chain => chain.bridges.agglayer && (chainId === undefined || chain.chainId === chainId)) ?? null;
}

// The reads of the AggLayer chain `chainId`, or of the first one listed when no chain is given.
function agglayerReads(s: BridgeConfigSnapshot, chainId?: number): DerivedChainConfig['agglayer'] | undefined {
  const chain = selectAgglayerChain(s, chainId);
  return chain ? s.derived?.chains[chain.chainId]?.agglayer : undefined;
}

export function selectEvmChainId(s: BridgeConfigSnapshot): number | null {
  return selectEpochChain(s)?.chainId ?? null;
}

/** The Earn collateral faucet: the E2E override first, else the document's, whether or not its read succeeded. */
export function selectMidenUsdcFaucetId(s: BridgeConfigSnapshot): string | null {
  return (
    getE2eOverrides().earnCollateralFaucet?.faucetId ??
    (s.config ? epochCollateralFaucetId(s.config) : undefined) ??
    null
  );
}

export function selectMidenUsdc(s: BridgeConfigSnapshot): MidenUsdc | null {
  const override = getE2eOverrides().earnCollateralFaucet;
  if (override) return override;
  const faucetId = s.config ? epochCollateralFaucetId(s.config) : undefined;
  const metadata = okValue(s.derived?.epoch.midenUsdcFaucet);
  return faucetId && metadata ? { faucetId, ...metadata } : null;
}

/** The solver's tokens and pairs (`GET /v2/pairs` on the document's `swap.etaUrl`), or null while no read has succeeded. */
export function selectSwapPairs(s: BridgeConfigSnapshot): SwapPairs | null {
  return okValue(s.derived?.swap?.pairs);
}

/** The faucet the solver lists a swap token under `ticker` at ('0x' + 30 lowercase hex), or null when it lists none. */

export function selectSwapTokenFaucetId(s: BridgeConfigSnapshot, ticker: string): string | null {
  return selectSwapPairs(s)?.tokens.find(token => token.ticker === ticker)?.faucetId ?? null;
}

export function selectEvmUsdc(s: BridgeConfigSnapshot, chainId?: number): EvmUsdc | null {
  const chain = selectEpochChain(s, chainId);
  const usdc = chain ? selectEpochToken(s, chain.chainId, 'USDC') : null;
  return usdc ? { address: usdc.address, chainId: usdc.chainId, symbol: usdc.symbol, decimals: usdc.decimals } : null;
}

/**
 * The token the document keys `key` on the Epoch route of `chainId`, or null while the route lists none or its
 * contract read has not succeeded.
 */
export function selectEpochToken(s: BridgeConfigSnapshot, chainId: number, key: string): EpochToken | null {
  const token = selectEpochChain(s, chainId)?.bridges.epoch?.tokens[key];
  const read = okValue(s.derived?.chains[chainId]?.epoch.tokens[key]);
  return token && read ? { key, address: getAddress(token.contractAddress), chainId, ...read } : null;
}

/** Every token of the Epoch route of `chainId` whose contract read has succeeded, in document order. */
export function selectEpochTokens(s: BridgeConfigSnapshot, chainId: number): EpochToken[] {
  const keys = Object.keys(selectEpochChain(s, chainId)?.bridges.epoch?.tokens ?? {});
  return keys.flatMap(key => selectEpochToken(s, chainId, key) ?? []);
}

/**
 * The tokens a Fast deposit can start from on `chainId`, in document order: those of a route with deposits on whose
 * Miden faucet and its scale the derivation read. Empty while the route takes no deposit.
 */
export function selectEpochDepositTokens(s: BridgeConfigSnapshot, chainId: number): EpochDepositToken[] {
  if (selectEpochChain(s, chainId)?.bridges.epoch?.depositEnabled !== true) return [];
  return selectEpochTokens(s, chainId).flatMap(token => {
    const { midenFaucetId, midenSymbol, midenDecimals } = token;
    if (midenFaucetId === undefined || midenSymbol === undefined || midenDecimals === undefined) return [];
    return [{ ...token, midenFaucetId, midenSymbol, midenDecimals }];
  });
}

/**
 * The EVM token a Fast send of the Miden faucet `midenFaucetId` (lowercase hex) arrives as on `chainId`: the route's
 * token that settles into that faucet. A route none of whose tokens resolved a faucet is read as a document from
 * before the token list, so its USDC is the output, as it always was. Null while no token of the route fits.
 */
export function selectEpochOutputToken(
  s: BridgeConfigSnapshot,
  chainId: number,
  midenFaucetId: string
): EpochToken | null {
  const tokens = selectEpochTokens(s, chainId);
  if (tokens.every(token => token.midenFaucetId === undefined)) return selectEpochToken(s, chainId, 'USDC');
  const faucet = midenFaucetId.toLowerCase();
  return tokens.find(token => token.midenFaucetId === faucet) ?? null;
}

/** Read the market returned by the Epoch positions service. */
export function selectEarnMarket(s: BridgeConfigSnapshot): EarnMarket | null {
  return okValue(s.derived?.epoch.market);
}

/**
 * The Miden account (lowercase hex) that the derivation read from the Epoch allocator at `allocatorUrl`
 * (`derived.epoch.allocatorAccount`). Null while no derivation holds one for that allocator, or while its read failed.
 */
export function selectEpochAllocatorAccount(s: BridgeConfigSnapshot): string | null {
  return okValue(s.derived?.epoch.allocatorAccount)?.accountId ?? null;
}

/**
 * The Epoch allocator the snapshot's document names, with the account the derivation read for it. Null while the
 * document names no `epoch.allocatorUrl`. The account is null while its probe is not `ok`.
 */
export function selectEpochAllocator(
  s: BridgeConfigSnapshot
): { allocatorUrl: string; accountId: string | null } | null {
  const allocatorUrl = s.config?.['bridge-providers'].epoch.allocatorUrl ?? null;
  if (allocatorUrl === null) return null;
  return { allocatorUrl, accountId: selectEpochAllocatorAccount(s) };
}

/**
 * The Earn vault catalogue the derivation read (`derived.epoch.vaults`): the listed vaults the service serves, in the
 * document's order. Null while no derivation holds one, or while its read failed or was skipped.
 */
export function selectEarnVaultCatalog(s: BridgeConfigSnapshot): EarnVaultInfo[] | null {
  return okValue(s.derived?.epoch.vaults);
}

const NO_EARN_VAULTS: readonly EarnVaultConfig[] = [];

/**
 * The Earn vaults the document lists (`earn.vaults`), in picker order: the only markets the wallet offers, and the
 * names it shows for them. Empty while no document is accepted, or when Earn is off.
 */
export function selectEarnVaults(s: BridgeConfigSnapshot): readonly EarnVaultConfig[] {
  return s.config?.earn?.vaults ?? NO_EARN_VAULTS;
}

/**
 * The Arcade sale configuration. The seller field is retained for compatibility, not seller filtering.
 * Null while no document is accepted, or while `features.arcadeGcPurchase` is off; a document that turns the
 * purchase off is the kill switch, and `getGcSaleConfig` (`lib/miden/arcade/gc-sale.ts`) tells the two apart.
 */
export function selectGcSale(s: BridgeConfigSnapshot): { seller: string } | null {
  return s.config?.features.arcadeGcPurchase === true ? (s.config.arcade?.sale ?? null) : null;
}

/**
 * The encrypted backup service's base URL (`backup.baseUrl`, without a trailing slash). Null while no document is
 * accepted, or while `features.encryptedBackup` is off. The document is per network, so it is also the backup's
 * network gate. `lib/backup/api-client.ts` lets a loopback build define go first, for a local Worker.
 */
export function selectBackupBaseUrl(s: BridgeConfigSnapshot): string | null {
  return s.config?.features.encryptedBackup === true ? (s.config.backup?.baseUrl ?? null) : null;
}

/**
 * True while the accepted document names the solver (`swap.etaUrl`), because the solver's Wallet Orders API is on the
 * origin of that URL. Private orders are the default wherever this is true. False with no document.
 */
export function selectPrivateSwapOrdersEnabled(s: BridgeConfigSnapshot): boolean {
  return s.config?.swap?.etaUrl !== undefined;
}

/**
 * The deposit-address relay (`relay`): its base URL and the values for every chain, addresses in lowercase. Null
 * while no document is accepted, or while `features.relayDeposit` is not exactly true.
 */
export function selectRelayConfig(s: BridgeConfigSnapshot): RelayConfig | null {
  return s.config?.features.relayDeposit === true ? (s.config.relay ?? null) : null;
}

export function selectPerpsConfig(s: BridgeConfigSnapshot | null | undefined): PerpsConfig | null {
  return s?.config?.perps ?? null;
}

export function selectPredictionsConfig(s: BridgeConfigSnapshot | null | undefined): PredictionsConfig | null {
  return s?.config?.predictions ?? null;
}

export function selectRewardsConfig(s: BridgeConfigSnapshot | null | undefined): RewardsRemoteConfig | null {
  return s?.config?.rewards ?? null;
}

export function selectAlertsConfig(s: BridgeConfigSnapshot | null | undefined): AlertsPushConfig | null {
  return s?.config?.features.alertsPush === true ? (s.config.alerts ?? null) : null;
}

export function selectAlertsServiceUrl(
  s: BridgeConfigSnapshot | null | undefined,
  platform: PerpsPlatform
): string | null {
  const alerts = selectAlertsConfig(s);
  return alerts && alerts.platforms[platform] === true ? alerts.serviceUrl : null;
}

function selectHyperCoreRelayConfig(
  s: BridgeConfigSnapshot | null | undefined,
  feature: 'perps' | 'predictions'
): RelayConfig | null {
  return s?.config?.[feature]?.funding?.cctp?.relay ?? s?.config?.relay ?? null;
}

/**
 * Selects the Arbitrum Calibur relay config for Perps CCTP transfers, bypassing `features.relayDeposit` so
 * Close-Only Safe Mode withdrawals continue functioning cleanly even if `relayDeposit` is toggled off.
 */
export function selectPerpsRelayConfig(s: BridgeConfigSnapshot | null | undefined): RelayConfig | null {
  return selectHyperCoreRelayConfig(s, 'perps');
}

/**
 * Selects the Arbitrum Calibur relay config for Predictions CCTP transfers, bypassing `features.relayDeposit` so
 * Close-Only Safe Mode withdrawals continue functioning cleanly even if `relayDeposit` is toggled off.
 */
export function selectPredictionsRelayConfig(s: BridgeConfigSnapshot | null | undefined): RelayConfig | null {
  return selectHyperCoreRelayConfig(s, 'predictions');
}

/**
 * The Deposit UI (`deposit`): the default mode and whether the user can change it. Never null: while no document is
 * accepted, or while the document has no section, this is `DEFAULT_DEPOSIT_MODE_CONFIG`.
 */
export function selectDepositModeConfig(s: BridgeConfigSnapshot): DepositModeConfig {
  return s.config?.deposit ?? DEFAULT_DEPOSIT_MODE_CONFIG;
}

/**
 * The relay values for `chainId`, with its fee limit (`maxFee.l1` for a chain of `RELAY_L1_CHAIN_IDS`, else
 * `maxFee.l2`) and its optional `feeRecipient` (the recipient of a `deduct` fee, else the executor). The relay
 * applies to every chain of the document's `supportedEvmChains`, so this is null only while `selectRelayConfig` is
 * null or while the document (as this build reads it) does not list the chain. The relay service tells at run time
 * whether it serves the chain (`unsupported_chain`). A new object on each call: no caller keeps its identity.
 */
export function selectRelayChain(s: BridgeConfigSnapshot, chainId: number): RelayChainConfig | null {
  return relayChainOf(s, selectRelayConfig(s), chainId);
}

/**
 * The relay of the Borrow loans: `borrow.relay` when the document gives it, else the deposit relay. It does not read
 * `features.borrow`, and `borrow.relay` does not need `features.relayDeposit`, so an open loan stays repayable.
 */
export function selectBorrowRelayConfig(s: BridgeConfigSnapshot): RelayConfig | null {
  return s.config?.borrow?.relay ?? selectRelayConfig(s);
}

/** `selectRelayChain` for the relay of the Borrow loans. */
export function selectBorrowRelayChain(s: BridgeConfigSnapshot, chainId: number): RelayChainConfig | null {
  return relayChainOf(s, selectBorrowRelayConfig(s), chainId);
}

function relayChainOf(s: BridgeConfigSnapshot, relay: RelayConfig | null, chainId: number): RelayChainConfig | null {
  if (s.config === null || relay === null) return null;
  const entry = Object.entries(s.config.supportedEvmChains).find(([, chain]) => chain.chainId === chainId);
  if (entry === undefined) return null;
  return {
    key: entry[0],
    chainId,
    executor: relay.executor,
    calibur: relay.calibur,
    maxFeeMicroUsd: RELAY_L1_CHAIN_IDS.has(chainId) ? relay.maxFee.l1 : relay.maxFee.l2,
    ...(relay.feeRecipient === undefined ? {} : { feeRecipient: relay.feeRecipient })
  };
}

/**
 * The absolute URL of a listed vault's `logo`: the path resolved against the base URL the network's document is
 * fetched from (`bridgeConfigBaseUrl`). Null when the entry names no logo. Draw it only through an `<img>`, so an SVG
 * never runs.
 */
export function selectEarnVaultLogoUrl(s: BridgeConfigSnapshot, listing: EarnVaultConfig): string | null {
  const { logo } = listing;
  return logo !== undefined && EARN_VAULT_LOGO.test(logo) ? `${bridgeConfigBaseUrl(s.network)}/${logo}` : null;
}

/**
 * The Borrow markets the document lists, also while `features.borrow` is off. A screen or a job for an open loan reads
 * this. Empty when the document lists none.
 */
export function selectBorrowMarkets(s: BridgeConfigSnapshot): readonly BorrowMarketConfig[] {
  return s.config?.borrow?.markets ?? [];
}

/**
 * The markets that take a new loan, in the document's order. A new loan also needs the relay and the Fast route out of
 * Miden on the market's chain. A place that blocks Earn blocks a new loan too.
 */
export function selectOpenBorrowMarkets(s: BridgeConfigSnapshot): readonly BorrowMarketConfig[] {
  if (s.config?.features.borrow !== true || geoFeatureGate('earn', s.geo) !== null) return [];
  return selectBorrowMarkets(s).filter(
    market =>
      market.borrowEnabled &&
      selectBorrowRelayChain(s, market.chainId) !== null &&
      featureAvailability('fastBridgeOut', s, undefined, market.chainId).state === 'available'
  );
}

/** The listed Borrow market of `id`, or null when the document lists none. */
export function selectBorrowMarket(s: BridgeConfigSnapshot, id: string): BorrowMarketConfig | null {
  return selectBorrowMarkets(s).find(market => market.id === id) ?? null;
}

/** The listed Earn vault of `marketUid` (in any case), or null when the document lists none for it. */
export function selectEarnVault(s: BridgeConfigSnapshot, marketUid: string): EarnVaultConfig | null {
  const key = marketUid.toLowerCase();
  return selectEarnVaults(s).find(vault => vault.marketUid === key) ?? null;
}

/**
 * The mainnet launch moment the document sets (`mainnetCountdown.launchAt`, epoch milliseconds, UTC). Null
 * while the countdown is off, names no moment, or no document is accepted yet. Before the moment the
 * wallet counts down to it; from the moment on, mainnet has launched (`hasMainnetLaunched`).
 */
export function selectMainnetLaunchAt(s: BridgeConfigSnapshot): number | null {
  const countdown = s.config?.mainnetCountdown;
  if (!countdown?.enabled || countdown.launchAt === undefined) return null;
  return countdown.launchAt;
}

/**
 * Whether mainnet has launched for this network at `now`: the countdown is on and its moment has passed.
 * This is the one switch behind the invite-only Welcome, the recover-only reset and the switch-to-mainnet
 * banner, so the document's moment is what moves every wallet, not a flag of its own.
 */
export function hasMainnetLaunched(s: BridgeConfigSnapshot, now: number): boolean {
  const launchAt = selectMainnetLaunchAt(s);
  return launchAt !== null && now >= launchAt;
}

/**
 * The registered token whose origin is native ETH on network 0: its faucet mints bridged ETH and sends its deliveries,
 * each a deposit of `w` wei arriving as `floor(w / 10^scale)` of the faucet's units.
 */
/**
 * The most the receiving account may hold in US dollars once a bridge-in lands (`limits.bridgeInMaxBalanceUsd`), or
 * null when the document sets no ceiling.
 */
export function selectBridgeInMaxBalanceUsd(s: BridgeConfigSnapshot): number | null {
  return s.config?.limits?.bridgeInMaxBalanceUsd ?? null;
}

export function selectNativeEthToken(s: BridgeConfigSnapshot, chainId?: number): BridgeToken | null {
  const tokens = okValue(agglayerReads(s, chainId)?.tokens) ?? [];
  return tokens.find(token => token.originToken === NATIVE_ETH && token.originNetwork === 0) ?? null;
}

/** The native-ETH token's faucet: it mints bridged ETH and sends its deliveries. */
export function selectNativeEthFaucet(s: BridgeConfigSnapshot, chainId?: number): string | null {
  return selectNativeEthToken(s, chainId)?.midenFaucetId ?? null;
}

/** Every listed AggLayer chain's native-ETH faucet, each once: any of them can send a delivery. */
export function selectNativeEthFaucets(s: BridgeConfigSnapshot): string[] {
  const chains = Object.values(s.config?.supportedEvmChains ?? {}).filter(chain => chain.bridges.agglayer);
  const faucets = chains.flatMap(chain => selectNativeEthFaucet(s, chain.chainId) ?? []);
  return [...new Set(faucets)];
}

export type { AgglayerDepositToken };

/**
 * The ERC-20s the deposit picker offers on `chainId`, as the derivation verified them against the bridge registry
 * (see probeDepositTokens): an empty list when there is nothing to offer, null while the read failed or has not
 * landed, which the picker reports rather than showing a shorter list.
 */
export function selectAgglayerDepositTokens(s: BridgeConfigSnapshot, chainId?: number): AgglayerDepositToken[] | null {
  const probe = agglayerReads(s, chainId)?.depositTokens;
  switch (probe?.state) {
    case 'ok':
      return probe.value;
    case 'absent':
    case 'skipped':
      return [];
    default:
      return null;
  }
}

/**
 * The registry entry for `originToken` (lowercase) on `chainId`: the faucet that mints its deliveries and the scale
 * it mints at. The same address registered from another network is another bridged token, so the entry must be from
 * `originNetwork` (a saved row's deposit network), else from the chain's read network id. Null while the registry
 * read is not ok, while neither network is known, or while the registry holds no faucet for the token there.
 */
export function selectAgglayerRegistryToken(
  s: BridgeConfigSnapshot,
  originToken: string,
  chainId?: number,
  originNetwork?: number
): BridgeToken | null {
  const reads = agglayerReads(s, chainId);
  const networkId = originNetwork ?? okValue(reads?.evmNetworkId);
  if (networkId === null) return null;
  const tokens = okValue(reads?.tokens) ?? [];
  return registeredToken(tokens, originToken, networkId);
}

/** The entry for `originToken` registered from `networkId` in a registry read, or null. */
export function registeredToken(tokens: BridgeToken[], originToken: string, networkId: number): BridgeToken | null {
  return tokens.find(token => token.originToken === originToken && token.originNetwork === networkId) ?? null;
}

/**
 * Every faucet the bridge registry of any listed AggLayer chain holds, each once: each mints one bridged token and
 * sends its deliveries, so a note from any of them is a bridge delivery.
 */
export function selectAgglayerDeliveryFaucets(s: BridgeConfigSnapshot): string[] {
  const chains = Object.values(s.config?.supportedEvmChains ?? {}).filter(chain => chain.bridges.agglayer);
  const faucets = chains.flatMap(chain =>
    (okValue(agglayerReads(s, chain.chainId)?.tokens) ?? []).map(token => token.midenFaucetId)
  );
  return [...new Set(faucets)];
}

// Read synchronously: each realm hydrates its snapshot at startup, and an entry point stays greyed until its values are
// in it, so code past one only reaches a null through a deep link or a document that changed under it.
function getValue<T>(value: string, select: (s: BridgeConfigSnapshot) => T | null): T {
  const found = select(getBridgeConfigSnapshot());
  if (found === null) throw new BridgeConfigUnavailableError(value);
  return found;
}

export function getEpochAllocatorUrl(): string {
  return getValue('epoch.allocatorUrl', s => s.config?.['bridge-providers'].epoch.allocatorUrl ?? null);
}

export function getEpochPositionsUrl(): string {
  return getValue('epoch.positionsUrl', s => s.config?.['bridge-providers'].epoch.positionsUrl ?? null);
}

export function getEvmChainId(): number {
  return getValue('evm.chainId', selectEvmChainId);
}

export function getMidenUsdc(): MidenUsdc {
  return getValue('Earn collateral faucet', selectMidenUsdc);
}

/** The token a Fast send of `midenFaucetId` (lowercase hex) arrives as on `chainId` (`selectEpochOutputToken`). */
export function getEpochOutputToken(chainId: number, midenFaucetId: string): EpochToken {
  return getValue('Epoch output token', s => selectEpochOutputToken(s, chainId, midenFaucetId));
}

/** The chain ids of the accepted document's `supportedEvmChains`, in document order. Empty with no document. */
export function getSupportedEvmChainIds(): number[] {
  return Object.values(getBridgeConfigSnapshot().config?.supportedEvmChains ?? {}).map(chain => chain.chainId);
}

export function getEarnMarket(): EarnMarket {
  return getValue('Earn market', selectEarnMarket);
}

/**
 * This realm's `selectBackupBaseUrl`: null, never a throw, while the backup is off. A path that runs without a user
 * action awaits `initBridgeConfig()` first, since this realm may not have hydrated its snapshot yet.
 */
export function getBackupBaseUrl(): string | null {
  return selectBackupBaseUrl(getBridgeConfigSnapshot());
}

/**
 * This realm's `selectPrivateSwapOrdersEnabled`: false, never a throw, while no document is accepted. A path that runs
 * without a user action awaits `initBridgeConfig()` first, since this realm may not have hydrated its snapshot yet.
 */
export function getPrivateSwapOrdersEnabled(): boolean {
  return selectPrivateSwapOrdersEnabled(getBridgeConfigSnapshot());
}

/**
 * This realm's `selectRelayConfig`: null, never a throw, while the relay is off. A path that runs without a user
 * action awaits `initBridgeConfig()` first, since this realm may not have hydrated its snapshot yet.
 */
export function getRelayConfig(): RelayConfig | null {
  return selectRelayConfig(getBridgeConfigSnapshot());
}

/** This realm's `selectDepositModeConfig`: the default, never a throw, while no document is accepted. */
export function getDepositModeConfig(): DepositModeConfig {
  return selectDepositModeConfig(getBridgeConfigSnapshot());
}

export function getPerpsConfig(): PerpsConfig {
  return getValue('perps config', selectPerpsConfig);
}

/**
 * This realm's `selectRelayChain`: null, never a throw, while the relay is off or the document does not list
 * `chainId`.
 */
export function getRelayChain(chainId: number): RelayChainConfig | null {
  return selectRelayChain(getBridgeConfigSnapshot(), chainId);
}

/** This realm's `selectBorrowRelayConfig`: null, never a throw, while the loans have no relay. */
export function getBorrowRelayConfig(): RelayConfig | null {
  return selectBorrowRelayConfig(getBridgeConfigSnapshot());
}

/** This realm's `selectBorrowRelayChain`: null, never a throw, while the loans have no relay on `chainId`. */
export function getBorrowRelayChain(chainId: number): RelayChainConfig | null {
  return selectBorrowRelayChain(getBridgeConfigSnapshot(), chainId);
}

/** This realm's `selectEarnVaults`: an empty list, never a throw, when the document lists none. */
export function getEarnVaults(): readonly EarnVaultConfig[] {
  return selectEarnVaults(getBridgeConfigSnapshot());
}

export function getAgglayerMidenBridge(chainId?: number): string {
  return getValue(
    'agglayer.midenBridge',
    s => selectAgglayerChain(s, chainId)?.bridges.agglayer?.midenBridgeId ?? null
  );
}

/** The indexer, while the AggLayer chain `chainId` (or any, when none is given) is listed. */
export function getAgglayerIndexerUrl(chainId?: number): string {
  return getValue('agglayer.indexerUrl', s =>
    selectAgglayerChain(s, chainId) ? (s.config?.['bridge-providers'].agglayer.indexerUrl ?? null) : null
  );
}

export function getAgglayerL1Bridge(chainId?: number): `0x${string}` {
  return getValue('agglayer.l1Bridge', s => selectAgglayerChain(s, chainId)?.bridges.agglayer?.contractAddress ?? null);
}

/** The Miden rollup id: a deposit's destination network, and the network the indexer files every Miden exit under. */
export function getAgglayerRollupId(chainId?: number): number {
  return getValue('Agglayer rollup id', s => okValue(agglayerReads(s, chainId)?.rollupId));
}

/** The L1 bridge's networkID(): the destination of every bridge-out note, and of the exit the indexer files for it. */
export function getAgglayerEvmNetworkId(chainId?: number): number {
  return getValue('Agglayer L1 network id', s => okValue(agglayerReads(s, chainId)?.evmNetworkId));
}

/** What a bridge-out note carries: the Miden bridge it targets and the L1 bridge's networkID() as its destination. */
export function getAgglayerBridgeOut(chainId?: number): {
  midenBridge: string;
  evmNetworkId: number;
  recovery: AgglayerRecoveryConfig;
} {
  return getValue('Agglayer bridge-out values', s => {
    const midenBridge = selectAgglayerChain(s, chainId)?.bridges.agglayer?.midenBridgeId;
    const evmNetworkId = okValue(agglayerReads(s, chainId)?.evmNetworkId);
    const recovery = selectAgglayerRecoveryConfig(s, chainId);
    return midenBridge && evmNetworkId !== null && recovery ? { midenBridge, evmNetworkId, recovery } : null;
  });
}

/** What an L1 deposit calls: the L1 bridge, with the Miden rollup id as the destination network. */
export function getAgglayerDeposit(chainId?: number): { l1Bridge: `0x${string}`; rollupId: number } {
  return getValue('Agglayer deposit values', s => {
    const l1Bridge = selectAgglayerChain(s, chainId)?.bridges.agglayer?.contractAddress;
    const rollupId = okValue(agglayerReads(s, chainId)?.rollupId);
    return l1Bridge && rollupId !== null ? { l1Bridge, rollupId } : null;
  });
}

export function selectAgglayerRecoveryConfig(
  s: BridgeConfigSnapshot,
  chainId?: number
): AgglayerRecoveryConfig | undefined {
  const chain = selectAgglayerChain(s, chainId);
  const route = chain?.bridges.agglayer;
  const indexerUrl = s.config?.['bridge-providers'].agglayer.indexerUrl;
  const reads = agglayerReads(s, chainId);
  const rollupId = okValue(reads?.rollupId);
  const evmNetworkId = okValue(reads?.evmNetworkId);
  if (!chain || !route || !indexerUrl || rollupId === null || evmNetworkId === null) return undefined;
  // Saved with the row, so its delivery still matches once the document drops the chain.
  const nativeEth = selectNativeEthToken(s, chain.chainId);
  return {
    chainId: chain.chainId,
    ...route,
    indexerUrl,
    rollupId,
    evmNetworkId,
    ...(nativeEth ? { nativeEthFaucetId: nativeEth.midenFaucetId, nativeEthScale: nativeEth.scale } : {})
  };
}

export function selectRedPacketsEnabled(s: BridgeConfigSnapshot): boolean {
  return s.config?.features.redPackets !== false;
}

/** Fail-closed Browser Burner Shield enable switch; only true when config is ready and explicitly enables it. */
export function selectBurnerShieldEnabled(s: BridgeConfigSnapshot): boolean {
  return s.status === 'ready' && s.config?.features.burnerShield === true;
}

/** Synchronous fail-closed check for Browser Burner Shield; never throws while loading. */
export function isBurnerShieldEnabled(): boolean {
  return selectBurnerShieldEnabled(getBridgeConfigSnapshot());
}
