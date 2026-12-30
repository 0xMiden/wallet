// Types of the bindings, the request context and the wire shapes. The config types are in config.ts.
import type { ChainReader } from './chain';
import type { GasMode, Hex } from './config';
import type { ControlCache } from './control';
import type { SettingsClient } from './gas-mode';
import type { PriceSource } from './prices';
import type { SenderDirectory } from './sender';
import type { RelaySenderObject } from './sender-object';

/** The error codes of the API contract (README), and the two codes of a broken deployment. */
export type ErrorCode =
  | 'invalid_request'
  | 'unsupported_chain'
  | 'target_not_allowed'
  | 'fee_too_low'
  | 'invalid_fee_quote'
  | 'fee_token_not_accepted'
  | 'fee_not_needed'
  | 'recovery_not_sponsored'
  | 'bad_signature'
  | 'stale_request'
  | 'simulation_failed'
  | 'busy'
  | 'relayer_unfunded'
  | 'price_unavailable'
  | 'rpc_unavailable'
  | 'rate_limited'
  | 'origin_not_allowed'
  | 'not_found'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'service_unavailable'
  | 'internal_error'
  // The codes of the operator dashboard routes (`/admin`, src/admin/contract.ts).
  | 'unauthorized'
  | 'forbidden'
  | 'swap_unavailable'
  | 'no_route'
  | 'amount_too_low'
  | 'insufficient_balance'
  | 'price_check_failed'
  | 'quote_changed'
  | 'email_failed'
  // The codes of the gas bridge (src/admin/routes/bridge.ts).
  | 'bridge_unavailable'
  | 'amount_too_high'
  | 'bridge_in_progress'
  | 'no_liquidity'
  | 'near_unavailable'
  | 'quote_invalid';

/**
 * The Worker bindings. Wrangler can deploy a Worker without a binding or a variable,
 * so each one is optional and the code checks it. /healthz reports a missing one.
 * The secret `RPC_URL_<chainId>` of each chain has a dynamic name, so it is not a field here: `rpcUrlOf` reads it.
 * The chains that have this secret are the chains that the Worker serves (`servedChainIds` in config.ts).
 */
export interface Env {
  /** Per caller IP, on GET /v1/chains, GET /v1/account, POST /v1/quote, POST /v1/estimate and GET /v1/relay/{id}. */
  READ_RATE_LIMIT?: RateLimit;
  /** Per caller IP and per address, on POST /v1/relay. */
  RELAY_RATE_LIMIT?: RateLimit;
  /**
   * The Sender Durable Objects, one per chain, named by the decimal chain id, and one more named `settings` that keeps
   * the global settings (gas-mode.ts).
   */
  RELAY_SENDER?: DurableObjectNamespace<RelaySenderObject>;
  ALLOWED_ORIGINS?: string;
  DEPLOYMENT_REVISION?: string;
  GAS_MODE?: string;
  RELAY_CONFIG?: string;
  /** Secret: the key of the relayer account, 64 hex characters with or without `0x`. Read it with `relayerKey`. */
  RELAYER_PRIVATE_KEY?: string;
  /**
   * The operator dashboard (`/admin`). It is on only when the variables of one sign-in provider are set
   * (`parseAdminAuth` in config.ts): `access` (ACCESS_TEAM_DOMAIN, ACCESS_AUD, ADMIN_EMAIL_DOMAIN) or `google`
   * (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ADMIN_SESSION_SECRET, ADMIN_ORIGIN, ADMIN_EMAIL_DOMAIN). Without them every
   * `/admin` path answers `404 not_found`.
   * The Cloudflare Access team domain, `https://<team>.cloudflareaccess.com`. The Worker reads the signing keys of the
   * Access token from it.
   */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Application Audience (AUD) tag of the Access application that protects the dashboard hostname. */
  ACCESS_AUD?: string;
  /**
   * The email domain of the operators, for example `miden.team`, in both providers. The Worker refuses a token of
   * another domain. In the `google` provider it is also the Google Workspace domain (`hd`).
   */
  ADMIN_EMAIL_DOMAIN?: string;
  /** The `google` provider: the OAuth client id, `<id>.apps.googleusercontent.com`. */
  GOOGLE_CLIENT_ID?: string;
  /** Secret, `google` provider: the OAuth client secret. */
  GOOGLE_CLIENT_SECRET?: string;
  /** Secret, `google` provider: 64 hex characters (32 random bytes), the HMAC key of the dashboard cookies. */
  ADMIN_SESSION_SECRET?: string;
  /**
   * The `google` provider: the one origin of the dashboard, `https://<host>` with no path. The redirect URI is
   * `<ADMIN_ORIGIN>/admin/auth/callback`.
   */
  ADMIN_ORIGIN?: string;
  /**
   * The `google` provider, local development only: the origin of the local stand-in of Google
   * (dev/google-emulator.mjs), `http://127.0.0.1:<port>`. Allowed only with a loopback ADMIN_ORIGIN.
   */
  GOOGLE_OIDC_BASE?: string;
  /** The static files of the dashboard page (`admin-dist/`). The Worker serves them only after the sign-in check. */
  ASSETS?: Fetcher;
}

export interface RequestContext {
  request: Request;
  /**
   * The env in effect: the deploy env with the RPC endpoints of the dashboard on top (rpc-settings.ts). /healthz gets
   * the deploy env.
   */
  env: Env;
  url: URL;
  reader: ChainReader;
  senders: SenderDirectory;
  prices: PriceSource;
  /** The run-time controls of the chains and the gas mode setting, cached in the isolate (control.ts). */
  controls: ControlCache;
  /** The store of the global settings: the gas mode and the RPC endpoints that operators set (gas-mode.ts). */
  settings: SettingsClient;
}

export type Handler = (context: RequestContext) => Response | Promise<Response>;

export interface ErrorBody {
  error: ErrorCode;
  message: string;
  /** Seconds to wait before a retry. */
  retryAfter?: number;
  /** The id of the open relay, on `busy`. */
  id?: string;
}

export interface HealthResponse {
  ok: boolean;
  revision: string;
}

/** The balance of one token of the `tokens` query, a decimal string in base units. */
export interface AccountBalance {
  token: Hex;
  balance: string;
}

/** The body of `GET /v1/chains`. It has no RPC URL and no config value. */
export interface ChainsResponse {
  /** The gas mode in effect: the dashboard value when one is set, else GAS_MODE. */
  mode: GasMode;
  /** The relayer address, the same value as the `executor` of `GET /v1/account`. */
  executor: Hex;
  /** The served chain ids in ascending order: each chain with an `RPC_URL_<chainId>` secret. */
  chains: number[];
}

/** The body of `GET /v1/account`. */
export interface AccountResponse {
  chainId: number;
  address: Hex;
  /** The gas mode in effect, as in `GET /v1/chains`. */
  mode: GasMode;
  executor: Hex;
  feeRecipient: Hex | null;
  needsAuthorization: boolean;
  authorizationNonce: number;
  salt: Hex;
  /** `getSeq(RELAY_NONCE_KEY)` of the address, as a decimal string. */
  sequence: string;
  /**
   * The tokens that the chain takes a fee in, in `deduct` mode: the zero address (the native coin) first, then the
   * `feeTokens` of the chain in config order. Empty in `sponsor` mode.
   */
  feeTokens: Hex[];
  /**
   * The allowed call targets of the chain: its `allowedTargets`, else the targets of its `allowedCalls`. Null when any
   * target is allowed.
   */
  allowedTargets: Hex[] | null;
  /** One balance for each token of the `tokens` query, in query order. */
  balances: AccountBalance[];
  /**
   * `sponsor` mode: false when the relayer balance is below the sponsor reserve (`SPONSOR_RESERVE_GAS` at the relay's
   * `maxFeePerGas`), so the wallet must not start a new deposit. Null in `deduct` mode: there the estimate and the
   * quote answer `relayer_unfunded`.
   */
  relayerFunded: boolean | null;
  /**
   * True when the chain can relay the recovery calls of The Compact with no fee (`recovery` in `POST /v1/relay`): its
   * target list and its call rules, when it has them, let the four calls pass. The value has the same meaning in both
   * gas modes.
   */
  sponsorsRecovery: boolean;
}

/** The signed fee quote from `POST /v1/quote`. */
export interface QuoteResponse {
  chainId: number;
  /** The fee token. The zero address is the native coin. */
  token: Hex;
  /** The fee recipient of the config. */
  recipient: Hex;
  /** The quoted fee in base units of `token`, a decimal string. */
  fee: string;
  /** The gas that the fee pays for, a decimal string. */
  gas: string;
  /** The Calibur relay sequence for this quote, a decimal string. */
  sequence: string;
  /** Unix seconds: the time of the quote plus QUOTE_VALID_SECONDS. */
  validUntil: number;
  /** Optional OP-Stack / rollup L1 data fee in wei (omitted when 0). */
  l1Fee?: string;
  /** The relayer's signature of the quote terms. */
  signature: Hex;
}

export interface SimulatedAssetChange {
  token: Hex;
  amount: string;
  direction: 'in' | 'out';
  tokenType: 'native' | 'erc20' | 'erc721' | 'erc1155';
  tokenId?: string;
}

export interface SimulatedApprovalChange {
  token: Hex;
  spender: Hex;
  amount: string;
  unlimited: boolean;
  standard: 'erc20' | 'permit2' | 'nft-all';
}

export interface SimulateResponse {
  ok: boolean;
  gasEstimate: string | null;
  limitedSimulation: boolean;
  assetChanges: SimulatedAssetChange[];
  approvalChanges: SimulatedApprovalChange[];
  revertReason?: string;
}

/**
 * The fee estimate from `POST /v1/estimate`: the fields of a quote with no sequence, no expiry and no signature. The
 * Worker never signs an estimate, so `POST /v1/relay` cannot take it.
 */
export type EstimateResponse = Pick<QuoteResponse, 'chainId' | 'token' | 'recipient' | 'fee' | 'gas'>;
