// The scheduled run of the low-gas alerts. The cron trigger of wrangler.jsonc starts it each 5 minutes (index.ts).
//
// The order:
// 1. One read of the alert storage (`runRead`): the sender and the alert state. No usable sender: stop, with no RPC
//    read. The alerts need the `google` dashboard provider: its client secret opens the sealed refresh token.
// 2. The env in effect (the RPC endpoints of the dashboard) and the gas mode in effect, from one settings read.
// 3. For each served chain that is not paused: the relays left, with the computation of the dashboard overview
//    (`gasStatusOf`). Each chain has its own time limit; a chain that cannot be read is `relaysLeft: null`.
// 4. `decideAlerts`. Nothing to send: store the state when it changed, and stop.
// 5. Take the lease (`runClaim`). It fails when another run holds it or changed the state since step 1, so two runs
//    never send the same alert. The claim gives the recipients. None: store the state as sent.
// 6. An access token, the message of all low chains, and ONE email. Sent: store the state. Not sent: store
//    `restoreUnsent`, so the next run tries again. Google refused the permission: remove the sender, with a change log
//    entry by `relay`.
//
// `scheduledAlerts` never throws. Each failure writes one fixed log line with no value: never a token, a secret, an
// email, a URL or a chain value.
import { accessTokenOf, mimeMessage, sendEmail, type GmailFetch } from './gmail';
import { lowGasEmail, type LowGasItem } from './message';
import {
  ALERT_THRESHOLD_RELAYS,
  decideAlerts,
  readAlertState,
  restoreUnsent,
  type AlertState,
  type ChainReading
} from './rule';
import { dashboardUrlOf, openSender, removeRefusedSender } from './sender';
import type { AlertStoreClient } from './store';
import { knownChainName, nativeSymbol } from '../admin/chain-info';
import type { RpcBatch } from '../admin/contract';
import { gasStatusOf, readChainFunds } from '../admin/overview-read';
import { chainBatch } from '../chain';
import { googleApiEndpoints, parseAdminAuth, routeConfig, type AdminGoogleAuth, type ChainConfig } from '../config';
import { NATIVE_DECIMALS } from '../fee';
import { configForMode, type SettingsClient } from '../gas-mode';
import type { Hex } from '../parse';
import { envInEffect } from '../rpc-settings';
import { relayerAddress } from '../secrets';
import type { SenderDirectory } from '../sender';
import type { Env } from '../types';

/** The time limit of the read of one chain, in milliseconds. A slow chain does not block the others. */
export const CHAIN_READ_TIMEOUT_MS = 15_000;
/** The digits after the point of a gas balance in an email. */
const BALANCE_DIGITS = 6;

/** The dependencies of a run. index.ts gives the live ones; the tests give fakes. */
export interface AlertRunDeps {
  /** The deploy env. */
  env: Env;
  settings: SettingsClient;
  alerts: AlertStoreClient;
  senders: SenderDirectory;
  /** The JSON-RPC batch of the chain reads. The default is `chainBatch` in the env in effect. */
  rpc?: RpcBatch;
  /** The fetch of the Google endpoints. */
  fetch: GmailFetch;
  /** Milliseconds. */
  now: () => number;
  /** The default is CHAIN_READ_TIMEOUT_MS. */
  chainTimeoutMs?: number;
}

/**
 * The end of a run. `off`: the dashboard does not use Google sign-in. `no_sender`: no sender (or one that does not
 * open). `quiet`: nothing to send. `busy`: another run holds the lease or changed the state. `no_recipients`: no
 * operator gets alerts; the state is stored as sent. `sent`: the email went out. `removed`: Google refused the
 * permission and the sender is removed. `failed`: each other failure; the next run tries again.
 */
export type AlertRunOutcome = 'off' | 'no_sender' | 'quiet' | 'busy' | 'no_recipients' | 'sent' | 'removed' | 'failed';

/** One reading of a chain, with its native balance when it was read. */
interface ChainRead {
  reading: ChainReading;
  /** Wei. Null when the chain was not read. */
  balance: bigint | null;
}

/** The value of the promise, or the error of a time-out after `ms`. The timer always ends. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The chain read timed out.')), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The reading of one chain, or null for a paused chain (it is not in the readings, so it loses its state). The relays
 * left come from `gasStatusOf`, as on the dashboard; an empty balance with no known cost is 0 relays left. A failure or
 * a time-out is `relaysLeft: null`.
 */
async function readChain(
  deps: AlertRunDeps,
  rpc: RpcBatch,
  chain: ChainConfig,
  relayer: Hex,
  timeoutMs: number
): Promise<ChainRead | null> {
  const { chainId } = chain;
  const read = async (): Promise<ChainRead | null> => {
    const sender = deps.senders(chainId);
    const control = await sender.control();
    if (control.paused) return null;
    // No fee token: the alert needs the native balance and the fees only.
    const gasChain: ChainConfig = { ...chain, feeTokens: new Map() };
    const [funds, stats] = await Promise.all([readChainFunds(rpc, gasChain, relayer, new Map()), sender.stats()]);
    const { relaysLeft } = gasStatusOf(stats, funds);
    return {
      reading: { chainId, relaysLeft: relaysLeft ?? (funds.nativeBalance === 0n ? 0 : null) },
      balance: funds.nativeBalance
    };
  };
  try {
    return await withTimeout(read(), timeoutMs);
  } catch {
    console.warn('evm-relay: the alert run could not read a chain.');
    return { reading: { chainId, relaysLeft: null }, balance: null };
  }
}

/** A native balance for an email, rounded down to BALANCE_DIGITS digits, with the symbol: `0.0021 ETH`. */
export function gasBalanceText(wei: bigint, symbol: string): string {
  const unit = 10n ** BigInt(NATIVE_DECIMALS - BALANCE_DIGITS);
  const scaled = wei / unit;
  if (scaled === 0n && wei > 0n) return `less than 0.${'0'.repeat(BALANCE_DIGITS - 1)}1 ${symbol}`;
  const divisor = 10n ** BigInt(BALANCE_DIGITS);
  const fraction = (scaled % divisor).toString().padStart(BALANCE_DIGITS, '0').replace(/0+$/, '');
  const whole = (scaled / divisor).toString();
  return `${fraction === '' ? whole : `${whole}.${fraction}`} ${symbol}`;
}

/** The stored state text as an AlertState. A text that is not JSON gives the empty state. */
function stateOf(text: string): AlertState {
  try {
    return readAlertState(JSON.parse(text));
  } catch {
    return {};
  }
}

/** The `google` provider settings, or null when the alerts cannot run. A bad config is one log line. */
function googleAuthOf(env: Env): AdminGoogleAuth | null {
  try {
    const auth = parseAdminAuth(env);
    return auth?.provider === 'google' ? auth : null;
  } catch {
    console.error('evm-relay: the alert run stopped: the dashboard config is not valid.');
    return null;
  }
}

/** The served chains in the env in effect and the gas mode in effect, in chain id order, and the env in effect. */
async function chainsInEffect(deps: AlertRunDeps): Promise<{ env: Env; chains: ChainConfig[] }> {
  const record = await deps.settings.read();
  const env = envInEffect(deps.env, record.rpc);
  const deploy = routeConfig(env);
  const config = configForMode(env, deploy, record.gasMode.mode ?? deploy.gasMode);
  const chains = [...config.chains.values()].sort((left, right) => left.chainId - right.chainId);
  return { env, chains };
}

/** Run the alerts one time. It can throw on an unexpected failure; `scheduledAlerts` catches it. */
export async function runAlerts(deps: AlertRunDeps): Promise<AlertRunOutcome> {
  const auth = googleAuthOf(deps.env);
  if (auth === null) return 'off';
  const { alerts } = deps;
  const read = await alerts.runRead();
  const sender = await openSender(read.sender, auth.clientSecret);
  if (sender === null) {
    if (read.sender !== null) console.warn('evm-relay: the stored alert sender does not open with the client secret.');
    return 'no_sender';
  }
  const endpoints = googleApiEndpoints(auth);

  const { env, chains } = await chainsInEffect(deps);
  const relayer = relayerAddress(env);
  if (relayer === null) {
    console.error('evm-relay: the alert run stopped: RELAYER_PRIVATE_KEY is not valid.');
    return 'failed';
  }
  const rpc: RpcBatch = deps.rpc ?? ((chainId, calls) => chainBatch(env, chainId, calls));
  const timeoutMs = deps.chainTimeoutMs ?? CHAIN_READ_TIMEOUT_MS;
  const reads = (await Promise.all(chains.map(chain => readChain(deps, rpc, chain, relayer, timeoutMs)))).filter(
    (entry): entry is ChainRead => entry !== null
  );

  const previous = stateOf(read.state);
  const decision = decideAlerts({ state: previous, readings: reads.map(entry => entry.reading), now: deps.now() });
  const next = JSON.stringify(decision.state);
  if (decision.notify.length === 0) {
    if (next !== read.state) await alerts.runStore(read.state, next);
    return 'quiet';
  }

  const claim = await alerts.runClaim({
    expectedState: read.state,
    sealedToken: sender.sealedToken,
    domain: auth.emailDomain
  });
  if (claim === null) return 'busy';
  const finish = async (state: AlertState): Promise<void> => {
    if (!(await alerts.runFinish(claim.lease, JSON.stringify(state)))) {
      console.warn('evm-relay: the alert run lost its lease; the state is not stored.');
    }
  };
  if (claim.recipients.length === 0) {
    // The rule stays quiet until a reminder is due, as after a sent alert.
    await finish(decision.state);
    return 'no_recipients';
  }
  const unsent = (): AlertState =>
    restoreUnsent(
      previous,
      decision.state,
      decision.notify.map(notice => notice.chainId)
    );

  const token = await accessTokenOf({
    clientId: auth.clientId,
    clientSecret: auth.clientSecret,
    refreshToken: sender.refreshToken,
    fetch: deps.fetch,
    url: endpoints.token
  });
  if (!token.ok) {
    switch (token.reason) {
      case 'revoked':
        await removeRefusedSender(alerts, sender.sealedToken);
        return 'removed';
      case 'failed':
        await finish(unsent());
        return 'failed';
    }
  }

  const balances = new Map(reads.map(entry => [entry.reading.chainId, entry.balance]));
  const items: LowGasItem[] = decision.notify.map(notice => {
    const balance = balances.get(notice.chainId) ?? null;
    return {
      chainId: notice.chainId,
      chainName: knownChainName(notice.chainId),
      relaysLeft: notice.relaysLeft,
      gasBalance: balance === null ? null : gasBalanceText(balance, nativeSymbol(notice.chainId)),
      kind: notice.kind
    };
  });
  let message: string;
  try {
    const email = lowGasEmail({
      items,
      dashboardUrl: dashboardUrlOf(auth),
      relayer,
      threshold: ALERT_THRESHOLD_RELAYS
    });
    message = mimeMessage({ from: sender.email, to: claim.recipients, ...email });
  } catch {
    console.error('evm-relay: the alert email could not be made.');
    await finish(unsent());
    return 'failed';
  }

  const sent = await sendEmail({
    accessToken: token.accessToken,
    message,
    fetch: deps.fetch,
    url: endpoints.gmailSend
  });
  if (sent.ok) {
    await finish(decision.state);
    return 'sent';
  }
  switch (sent.reason) {
    case 'unauthorized':
      await removeRefusedSender(alerts, sender.sealedToken);
      return 'removed';
    case 'rate_limited':
    case 'failed':
      await finish(unsent());
      return 'failed';
  }
}

/** The scheduled handler of the alerts. It never throws: an unexpected failure is one fixed log line. */
export async function scheduledAlerts(deps: AlertRunDeps): Promise<AlertRunOutcome> {
  try {
    return await runAlerts(deps);
  } catch {
    console.error('evm-relay: the alert run failed.');
    return 'failed';
  }
}
