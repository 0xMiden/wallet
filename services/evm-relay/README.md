# EVM relay

This Worker relays signed EVM batches for the relay addresses of the wallet. A relay address is an EOA that the wallet derives and that delegates to Uniswap Calibur through EIP-7702. The wallet puts the calls that it must send in a Calibur "signed batched call" and signs the batch with the key of the relay address. The Worker checks the batch, simulates it, and submits it from its relayer account, which pays the gas. In `deduct` mode, the last call of the batch pays a fee to a fee recipient: the simulated gas cost of the batch, priced in a fee token (see Fee rule). One kind of batch pays no fee: a call that recovers a locked Epoch deposit (see Recovery with no fee). The wallet asks `POST /v1/quote` for that fee before it signs. Before the funds are at the deposit address, it asks `POST /v1/estimate` for the same fee, for display only.

This Worker is separate from `services/wallet-api`. The wallet-api Worker stores encrypted backups, and it must not share a deploy with a funded key.

## State of this service

The service contains the config parse, the router, CORS, the error bodies, the rate limits, `/healthz`, the served chains read, the account read, the quote, the price source, the relay routes and the Sender Durable Object with its timer. The deploy workflow is `.github/workflows/deploy-evm-relay.yml` (see Deployment).

| Route | State |
| --- | --- |
| `GET /healthz` | Implemented |
| `GET /v1/chains` | Implemented |
| `GET /v1/account` | Implemented |
| `POST /v1/quote` | Implemented |
| `POST /v1/estimate` | Implemented |
| `POST /v1/relay` | Implemented |
| `GET /v1/relay/{id}` | Implemented |
| `/admin` (the operator dashboard) | Implemented, off by default (see Operator dashboard) |

## Source layout

| File | Responsibility |
| --- | --- |
| `src/worker.ts` | The Wrangler entry: exports the default `fetch` of `index.ts` and the Durable Object class |
| `src/index.ts` | CORS gate, `handleRequest`, the default `fetch` |
| `src/router.ts` | Typed route match, the method check, the rate limit and the dispatch |
| `src/config.ts` | Strict parse of `GAS_MODE`, `ALLOWED_ORIGINS` and `RELAY_CONFIG` into `RelayConfig`, and the served chains from the `RPC_URL_<chainId>` keys |
| `src/parse.ts` | The strict parse helpers of the config and the request bodies |
| `src/call-rules.ts` | The call rules of a chain (`allowedCalls`): their parse, and the byte comparison of a call with a rule |
| `src/default-call-rules.json` | The default call rules of each known chain: the bridge-in calls to Miden (see The default call rules) |
| `src/rate-limit.ts` | The read and relay rate limits per caller IP and per address |
| `src/secrets.ts` | The relayer address from `RELAYER_PRIVATE_KEY`, and the `RPC_URL_<chainId>` of a chain |
| `src/chain.ts` | The chain reader (the account reads, the quote read and the relay read, in JSON-RPC batches, and the cache of token decimals), the receipt and fee reads of the Sender, and the broadcast |
| `src/fee.ts` | The fee rule in integers: the price parse, the exact fee, the quoted fee, and the gas allowance margins |
| `src/prices.ts` | The USD prices: Binance, then Kraken, kept in isolate memory and in the Workers Cache API |
| `src/pricing.ts` | The fee step of the quote and relay routes: the prices of the chain's native coin and the fee token, then the fee rule |
| `src/quote-gas.ts` | The gas of a quote: the self-call batch, the calibration batch and the named overhead constants |
| `src/simulated-gas.ts` | The gas that the fee pays for: the `eth_simulateV1` calls of a quote, their decoding and the charge rule |
| `src/balance-override.ts` | The simulated fee token balance of an estimate: the balance slot candidates, the probe and its cache |
| `src/recovery.ts` | The recovery calls of The Compact that the relayer pays for in `deduct` mode: the check of the call and the read that shows the lock |
| `src/sender.ts` | `RelaySender`: the nonce, the signature, the stored row, the broadcast and the timer. Also the route's Sender client |
| `src/sender-object.ts` | `RelaySenderObject`: the Durable Object that wraps `RelaySender` and runs its alarm |
| `src/retry-simulation.ts` | The simulation of a late relay before the Sender signs it again |
| `src/routes/health.ts` | `/healthz` |
| `src/routes/chains.ts` | `GET /v1/chains` |
| `src/routes/account.ts` | `GET /v1/account` |
| `src/routes/quote.ts` | `POST /v1/quote` and `POST /v1/estimate` |
| `src/routes/relay.ts` | `POST /v1/relay` |
| `src/routes/relay-status.ts` | `GET /v1/relay/{id}` |
| `src/http.ts` | Responses, body read with the 64 KiB cap, CORS |
| `src/errors.ts` | `ApiError` and its helpers |
| `src/types.ts` | `Env`, `RequestContext`, `ErrorCode` and the wire shapes |
| `src/admin/gate.ts` | The `/admin` router: the sign-in check of the provider, the write check, the static files and the dashboard routes |
| `src/admin/access.ts` | The check of the Cloudflare Access token, and the cache of the signing keys |
| `src/admin/google.ts` | The `google` provider: the sign-in routes (`/admin/auth/login`, `/admin/auth/callback`, `/admin/auth/logout`) and the check of the Google ID token |
| `src/admin/session.ts` | The signed session cookie and sign-in cookie of the `google` provider |
| `src/admin/jwt.ts` | The RS256 token check of both providers: the signing keys of a JWKS URL and the signature check |
| `src/admin/encoding.ts` | base64url and a text compare in constant time |
| `src/admin/contract.ts` | The limits of the dashboard and the body of each dashboard route |
| `src/admin/chain-info.ts` | The name, the native symbol and the explorer of each chain |
| `src/admin/overview-read.ts`, `src/admin/routes/overview.ts` | The balances, the gas status and the counts of each served chain |
| `src/admin/routes/transactions.ts` | One page of the history of a chain |
| `src/admin/routes/control.ts` | The pause switch and the target list of a chain |
| `src/control.ts` | The controls of a chain for the public routes: the cache per isolate, and the chain config with the controls in effect |
| `src/admin/uniswap.ts`, `src/admin/swap-price.ts`, `src/admin/swap-rpc.ts`, `src/admin/routes/swap.ts` | The rebalance: the pinned Uniswap contracts, the calldata, the price check and the three swap routes |
| `src/admin/near.ts`, `src/admin/routes/bridge.ts` | The gas bridge: the NEAR Intents 1Click client, the pinned assets and the three bridge routes |
| `admin-app/` | The page of the dashboard and its Jest suites: a React app (Vite, TypeScript strict, Tailwind v4, shadcn/ui primitives). `admin-app/CONVENTIONS.md` gives its structure, its tabs, the hash rule, the theme, the CSP rules and the mock switches |
| `admin-dist/` | The build of the page (`yarn admin:build` writes `admin-dist/admin/`). Git keeps only `admin-dist/.gitkeep` |
| `dev/access-emulator.mjs` | A local stand-in for Cloudflare Access (see Local run) |
| `dev/google-emulator.mjs` | A local stand-in for the Google sign-in, for the `google` provider on `wrangler dev` (see Local run) |
| `dev/admin-mock.mjs` | A local stand-in for the dashboard routes, with seeded data, for work on the page |

The source of the Worker is TypeScript. Wrangler bundles it directly, with no build step. The page of the dashboard has a build step of its own (see Run the dashboard locally). Request bodies and variables enter as `unknown`, and runtime checks narrow them to the typed shapes. The code uses no `any` and no type assertion.

## Environment and secrets

| Name | Kind | Purpose |
| --- | --- | --- |
| `ALLOWED_ORIGINS` | Worker variable | JSON array of exact allowed origins, no wildcard. `[]` refuses every request that sends an `Origin` header |
| `DEPLOYMENT_REVISION` | Worker variable | The source commit that `/healthz` reports |
| `GAS_MODE` | Worker variable | The deploy gas mode. `sponsor`: the relayer pays the gas. `deduct`: each batch pays its simulated gas cost, priced in a fee token, to `feeRecipient`. An operator can set the other mode from the dashboard, and that value stays across deploys until an operator removes it (see Gas mode under Operator dashboard) |
| `RELAY_CONFIG` | Worker variable | JSON of the Calibur pin, the fee recipient and the values that are different on each chain, below |
| `READ_RATE_LIMIT` | Rate limit binding | About 60 requests per caller IP per 60 seconds, on the key `read:<CF-Connecting-IP>`. Counts `GET /v1/chains`, `GET /v1/account`, `POST /v1/quote`, `POST /v1/estimate` and `GET /v1/relay/{id}`. `GET /v1/account`, `POST /v1/quote` and `POST /v1/estimate` also count on the key `read-address:<address>`, so all callers of one address share one budget |
| `RELAY_RATE_LIMIT` | Rate limit binding | About 10 requests per caller IP per 60 seconds, on the key `relay:<CF-Connecting-IP>`. Counts `POST /v1/relay`. A relay that passes the signature checks also counts on the key `relay-address:<evmAddress>` |
| `RELAY_SENDER` | Durable Object binding | The class `RelaySenderObject`, with SQLite storage (migration `v1`, `new_sqlite_classes`). One object per chain, named by the decimal chain id, and one more object, named `settings`, that keeps the gas mode and the RPC endpoints that operators set, the change log of the dashboard, and the low-gas alert settings (see Gas mode, RPC endpoints, Change log and Low-gas email alerts under Operator dashboard) |
| `RELAYER_PRIVATE_KEY` | Worker secret | The key of the relayer account, 64 hex characters with or without `0x`. The relayer executes the batches and pays the gas. The Worker derives the `executor` address from it, and the Sender signs the relay transactions with it. The Worker never logs it |
| `RPC_URL_<chainId>` | Worker secret | The HTTP(S) JSON-RPC URL of a chain, for example `RPC_URL_8453`. The Worker serves each chain that has this secret, and each chain that has an RPC endpoint from the dashboard (see RPC endpoints under Operator dashboard). A dashboard endpoint of a chain takes the place of its secret. It is a paid URL: the Worker sends it only its own reads and signed relay transactions, and never forwards a caller's RPC request |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Worker variables, optional | The `access` sign-in provider of the operator dashboard (see Operator dashboard, Access) |
| `ADMIN_EMAIL_DOMAIN` | Worker variable, optional | The email domain of the operators, for example `miden.team`. Both sign-in providers use it. In the `google` provider it is also the Google Workspace domain |
| `GOOGLE_CLIENT_ID`, `ADMIN_ORIGIN` | Worker variables, optional | The `google` sign-in provider of the dashboard: the OAuth client id (`<id>.apps.googleusercontent.com`) and the one origin of the dashboard (`https://<host>`, no path) |
| `GOOGLE_CLIENT_SECRET` | Worker secret, optional | The OAuth client secret of the `google` provider. It is also the key that seals the refresh token of the alert sender: after a new value, the stored sender does not open and reads as no sender, so an operator must connect it again (see Low-gas email alerts). The Worker never logs it |
| `ADMIN_SESSION_SECRET` | Worker secret, optional | The `google` provider: 64 hex characters (32 random bytes, for example `openssl rand -hex 32`), the HMAC key of the dashboard cookies. A new value ends every session. The Worker never logs it |
| `GOOGLE_OIDC_BASE` | Worker variable, local development only | The origin of the local stand-in of Google (`dev/google-emulator.mjs`), for the sign-in and for the token, Gmail and revoke endpoints of the alerts. The Worker refuses it unless `ADMIN_ORIGIN` is a loopback `http:` origin |

The committed `wrangler.jsonc` holds placeholders: `ALLOWED_ORIGINS` is `[]`, `DEPLOYMENT_REVISION` is `unknown`, `GAS_MODE` is `sponsor` and `RELAY_CONFIG` has the Calibur pin (the Uniswap Calibur address and the hash of its runtime code) and the call rules of each chain of the wallet-config documents (see The committed call rules). That contract has the same address and the same code on each chain that was checked (Ethereum, Base, Arbitrum One, Polygon and Sepolia), so with an `RPC_URL_<chainId>` in `.dev.vars` a local Worker serves that chain with no other config. A local Worker thus relays only a bridge-in to Miden on these chains. The rate limits use the namespace ids 189405 and 189406; 189401 to 189404 belong to the other Workers of the account.

### Served chains

The Worker serves exactly the chains that have an `RPC_URL_<chainId>` secret. There is no second chain list. Every EVM chain uses the same Uniswap Calibur at the same address and the same relayer key, so `RELAY_CONFIG` has one Calibur pin and one fee recipient for all chains. Its optional `chains` object holds only the values that are different on each chain: the price symbol of the native coin, the fee tokens (token addresses are different on each chain) and the allowed targets (contract addresses are different on each chain). A served chain without an entry in `chains` has no price, no fee token and no target list. A request for a chain without an RPC URL gets `unsupported_chain`, also when `chains` has an entry for it.

`RELAY_CONFIG` has this shape:

```json
{ "calibur": { "address": "0x<40 hex>", "runtimeHash": "0x<64 hex>", "domainName": "Calibur", "domainVersion": "1.0.0" },
  "feeRecipient": "0x<40 hex>",
  "chains": { "<chainId as decimal string>": {
    "nativePrice": "<market symbol of the native coin against USD, for example ETHUSDT, or usd>",
    "feeTokens": { "0x<ERC-20 token address>": "<market symbol of the token against USD, or usd>" },
    "allowedTargets": ["0x<40 hex>"],
    "allowedCalls": [ { "targets": ["0x<40 hex>"], "selector": "0x<8 hex>",
                        "bytes": [ { "at": <byte offset>, "oneOf": ["0x<hex>"] } ] } ]
} } }
```

An entry has `allowedTargets` or `allowedCalls`, not the two together.

For example, a `deduct` setup on Base that takes the fee in the native coin and in USDC:

```json
{ "calibur": { "…": "the pin" },
  "feeRecipient": "0x<40 hex>",
  "chains": { "8453": { "nativePrice": "ETHUSDT", "feeTokens": { "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "usd" } } } }
```

For example, a `sponsor` setup for Base only, with no target list, is this `RELAY_CONFIG` and the secret `RPC_URL_8453`:

```json
{ "calibur": { "address": "0x000000009b1d0af20d8c6d0a44e162d11f9b8f00", "runtimeHash": "0x<keccak256 of the Calibur runtime code>", "domainName": "Calibur", "domainVersion": "1.0.0" } }
```

The parse is strict. It refuses an unknown field and a missing field, and it lower-cases every address and hash.

- `calibur` is required. `feeRecipient` and `chains` are optional. An entry of `chains` has only the optional fields `nativePrice`, `feeTokens`, `allowedTargets` and `allowedCalls`, so `{}` is a valid entry. The old `fees` table is an unknown field and is refused.
- A chain id (a key of `chains`, and the suffix of each `RPC_URL_` secret) is a positive decimal safe integer with no leading zero. An `RPC_URL_` secret with another suffix is a config error.
- An address is 20 bytes of hex, and never the zero address.
- A hash is 32 bytes of hex. `domainName` and `domainVersion` are non-empty strings.
- A price symbol is `usd` or a 5 to 20 character `A-Z0-9` market symbol ending in `USDT` or `USDC`. `usd` is a USD stablecoin, priced at 1 USD with no price request (for example USDC, or the native coin of Arc). Any other symbol is a USD market symbol of the price sources in the Binance form: `ETHUSDT`, `POLUSDT`, `BTCUSDC` (see Prices).
- `nativePrice` is the price symbol of the chain's native coin. It is optional for a chain of the Worker's default table, `DEFAULT_NATIVE_PRICES` in `src/config.ts`: `ETHUSDT` for Ethereum (1), Optimism (10), Robinhood (4663), Base (8453), Arbitrum One (42161), Base Sepolia (84532), Arbitrum Sepolia (421614) and Sepolia (11155111); `POLUSDT` for Polygon (137); `usd` for Arc (5042) and Arc Testnet (5042002). A testnet takes the symbol of its mainnet coin. A `nativePrice` in the entry replaces the value of the table. For a new chain, add a line to the table, or set `nativePrice` in its entry.
- `feeTokens` maps an ERC-20 token to its price symbol. A token occurs one time only, in any case. The zero address is refused: the native coin is always a fee token in `deduct` mode, and needs no price. No `feeTokens` is the same as `{}`. The Worker has a default table, `DEFAULT_FEE_TOKENS` in `src/config.ts`: the ERC-20 tokens that the wallet can bridge from each chain (the `supportedEvmChains` of the wallet config documents), each with its Binance price symbol. So a deposit pays its fee in the token that it bridges, with no `feeTokens` in the config. The fee tokens of a chain are the tokens of the table, then the tokens of the entry in config order; an entry that names a token of the table replaces its symbol. A chain that is not in the table, without `feeTokens`, takes the fee in the native coin only. For a new token, add a line to the table, or name it in `feeTokens`.
- `allowedTargets` is a non-empty list of distinct addresses that are not the zero address. It replaces the default call rules of the chain. Without it, and without `allowedCalls`, the chain takes its default call rules (see The default call rules), and a chain with no default rules relays no call (fail closed).
- `allowedCalls` is a non-empty list of call rules (see Call rules). A rule has `targets` (a non-empty list of distinct addresses that are not the zero address), `selector` (4 bytes of hex) and the optional `bytes` (a non-empty list). An entry of `bytes` has `at` (an integer of at least 4: a byte offset in the calldata) and `oneOf` (a non-empty list of distinct hex values of 1 to 1024 bytes, all of one length). An entry with `allowedTargets` and `allowedCalls` together is refused.
- When `GAS_MODE` is `deduct`, a config without `feeRecipient` pays the fee to the relayer (the address of `RELAYER_PRIVATE_KEY`, the `executor` of the API), and every served chain needs a native price: a chain that is not in the default table needs an entry with `nativePrice`. So for the chains and tokens of the default tables, `deduct` mode needs only `GAS_MODE`. In `sponsor` mode the parse checks `nativePrice` and `feeTokens` when they are present, and the Worker does not use them.
- The parse checks the entry of a chain without an RPC URL, but the Worker does not serve that chain. The release check refuses such an entry (see Release check).
- No `chains`, and no `RPC_URL_` secret, are valid. With no `RPC_URL_` secret, the Worker serves no chain.

### No bridge code

The Worker does not know a bridge, with one exception: `src/recovery.ts` knows the address and four functions of The Compact, the contract that holds the deposits of Epoch (see Recovery with no fee). The exception is there because a recovery cannot pay a fee, and only the call and the lock on the chain show that a batch is a recovery. No other source file has a rule for a contract other than Calibur and the fee tokens; the call rules are config (see Call rules).

A bridge flow in the wallet gives the transactions that it must send (`to`, `value`, `data`). The wallet puts them in a batch as calls, signs the batch and sends the calls in the relay request. The Worker relays the calls as the request sends them, in the same order, and never builds a call of a relay. (The quote adds a fee call of 1 base unit to the calls for its simulation only.) For all other batches it checks only rules that do not depend on a bridge: the signature, the nonce key, the deadline, the fee call in `deduct` mode, and `allowedTargets` or `allowedCalls` when the chain has one. A new bridge thus needs no change to the Worker; if the chain has `allowedTargets` or `allowedCalls`, add the contracts or the calls of the bridge to the config.

No served chain relays any call: a chain without `allowedTargets` and without `allowedCalls` (also a served chain without a `chains` entry) takes its default call rules, and a chain that has none relays no call (`target_not_allowed`, and `GET /v1/account` answers an empty `allowedTargets`). `allowedTargets` limits the gas to the calls of known contracts, but it does not read the calldata: a deposit batch approves its token, so the token is a target, and a batch can then also send `transfer` on that token to any address. `allowedCalls` closes this.

### Call rules

`allowedCalls` makes a chain relay only the calls that its config names. The relay is for a bridge-in to Miden only: the default rules name no call of another feature, for example the Hyperliquid CCTP funding of Perps and Predictions (see Hyperliquid funding is not relayed). The Worker has no caller authentication, so the rules do not say who can use the relay: each key whose batch has only allowed calls can use it.

Every call of a batch must match one rule or more (`target_not_allowed`). In `deduct` mode the fee call, which the fee rule checks, is not in this rule. A call matches a rule when:

- its `to` is in `targets`;
- its calldata starts with `selector`;
- for each entry of `bytes`, the calldata has one of the `oneOf` values at the byte offset `at`. The selector is at offset 0, so argument `n` of static type (counted from 0) is the 32 bytes at `4 + 32 × n`. Calldata that ends before the last byte of a value does not match.

A call with less than 4 bytes of calldata matches no rule, so a chain with `allowedCalls` relays no plain transfer of the native coin (the fee call of `deduct` mode excepted).

The Worker compares bytes and decodes no argument: the config holds the knowledge of each bridge. These rules must hold for a config to be safe:

- **Name each token.** Put only known tokens in the `targets` of an `approve` rule, and pin the token argument of a bridge call. A rule that lets the caller choose the token lets the caller run the code of a contract of its own (its `approve`, or the `transferFrom` that the bridge calls) with gas that the relayer pays.
- **Pin the spender of `approve`** to the bridge contract.
- **Pin the destination** of each bridge call to Miden.
- **Pin the offset word of a dynamic argument** before a value inside it. The offset word says where the contract reads the argument, so a value at a fixed offset proves nothing without it.
- **Do not name a contract that forwards calls** (a multicall or a router) as a target: the rules read only the outer call.

The calls of the wallet's bridge-in routes, with the bytes that a rule must pin:

| Route | Call | Selector | Pin |
| --- | --- | --- | --- |
| All | `approve(address spender, uint256 amount)` on the token | `0x095ea7b3` | `at: 4`: the bridge contract of the route (the Agglayer bridge, the xReserve, The Compact), as a 32-byte word |
| Agglayer | `bridgeAsset(uint32 destinationNetwork, address destinationAddress, uint256 amount, address token, bool, bytes)` | `0xcd586579` | `at: 4`: the network id of Miden. `at: 100`: the tokens (the zero word for the native coin) |
| Circle xReserve | `depositToRemote(uint256 value, uint32 remoteDomain, bytes32 remoteRecipient, address localToken, uint256 maxFee, bytes hookData)` | `0xfaadb53b` | `at: 36`: the domain of Miden. `at: 100`: USDC |
| Circle CCTP | `depositForBurnWithHookAndFees(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, bytes hookData, (bytes, address) claim)` on the token messenger | `0xc62fa55e` | From `at: 36` (the destination domain) to the end of the hook data: each byte but for the Miden recipient and the recovery address, in the layout of the wallet's encoders (`lib/usdcx/executor.ts`) |
| Epoch | `depositERC20AndRegister(address token, bytes12 lockTag, uint256 amount, bytes32 claimHash, bytes32 typehash)` on The Compact | `0x3ddf7400` | `at: 4`: the tokens. `at: 36`: the lock tags of the Epoch allocator, each as 12 bytes and then 20 zero bytes |
| Epoch | `depositNativeAndRegister(bytes12 lockTag, bytes32 claimHash, bytes32 typehash)` on The Compact | `0x01aaa5d8` | `at: 4`: the lock tags of the Epoch allocator |
| Epoch | `register(bytes32 claimHash, bytes32 typehash)` on The Compact (the retry of a deposit) | `0x2f926732` | None |

For example, the rules of an Agglayer bridge-in of one token, with the network id 77 for Miden:

```json
"allowedCalls": [
  { "targets": ["0x<token>"], "selector": "0x095ea7b3",
    "bytes": [ { "at": 4, "oneOf": ["0x000000000000000000000000<bridge, 40 hex>"] } ] },
  { "targets": ["0x<bridge>"], "selector": "0xcd586579",
    "bytes": [ { "at": 4, "oneOf": ["0x000000000000000000000000000000000000000000000000000000000000004d"] },
               { "at": 100, "oneOf": ["0x000000000000000000000000<token, 40 hex>"] } ] }
]
```

#### The default call rules

`src/default-call-rules.json` (chain id to a list of rules, in the shape of `allowedCalls`) has the rules of each chain of the testnet and mainnet wallet-config documents (`0xMiden/wallet-config`), for each route with `depositEnabled`. They are in the Worker source because a Cloudflare variable can have 5 KB at most, and the rules have more than 20 KB (4.5 KB for Ethereum alone). The Worker parses them when it loads, with the parse of `allowedCalls`. An `allowedCalls` or `allowedTargets` entry of `RELAY_CONFIG` replaces the rules of its chain, so `RELAY_CONFIG` holds overrides only. Change the file when a document changes a bridge, a token or a route, and deploy. Their values come from these sources:

| Value | Source |
| --- | --- |
| Bridge contracts, tokens, the Circle domains, the executor and its handler | The `supportedEvmChains` and `bridge-providers` of the document |
| The Compact address, and the lock tag of the Epoch allocator (reset period 4, scope 0) | `GET <bridge-providers.epoch.allocatorUrl>/health` |
| The Agglayer network id of Miden: 30 on mainnet, 73 on testnet | The document does not have it. It is the one rollup network whose exits the Agglayer indexer of the document serves (`GET <indexerUrl>/bridge?net_id=<id>&deposit_cnt=0`). The wallet reads the same id from the bridge account on Miden |
| The Circle CCTP burn (`depositForBurnWithHookAndFees`) | The wallet's encoders (`lib/usdcx/executor.ts`): the rule pins each byte from the destination domain to the end of the hook data, but for the Miden recipient and the recovery address |

Each chain has the three recovery calls of a locked Epoch deposit and `register` (see Known limits). An Agglayer rule names the tokens of the document and the native coin only, so a chain whose document has a `tokenApiUrl` does not relay a deposit of another token.

The release check (`prepare-deployment.mjs`) refuses a variable of more than 5 KB, and a served chain that has no default rules and no `allowedCalls` or `allowedTargets` entry. `wrangler dev` does not apply the 5 KB limit; a deploy does.

Known limits:

- **Epoch.** The destination of an Epoch deposit is in the intent, which is not on the chain: `register` has only its hash. The rules can prove that a deposit goes into the lock of the Epoch allocator, and cannot prove that the intent is for Miden. The lock tag also holds the reset period and the scope that the allocator reports, so a change of these needs a new value in `oneOf`.
- **Recovery of a locked Epoch deposit.** `enableForcedWithdrawal(uint256)` (`0xeb35a6d2`), `disableForcedWithdrawal(uint256)` (`0x70030190`) and `forcedWithdrawal(uint256 id, address recipient, uint256 amount)` (`0x2e3ff2f7`) on The Compact are not a bridge-in. The wallet sends them through the relay, because a relay address usually holds no native coin for gas. Without rules for them, the relay thus refuses the recovery of a locked deposit of a relay address. With them, a batch that pays its fee can withdraw a lock to any recipient after the reset period. A recovery with no fee can withdraw only to `evmAddress` (see Recovery with no fee).
- **Circle through CCTP** (`depositForBurnWithHookAndFees`). Miden is inside the hook data, behind two dynamic arguments and a nested call. The committed rule pins it by byte offset in the layout of the wallet's encoders, so a change of that layout, of the executor or of its handler needs a new rule. The rule does not pin the amount, the Miden recipient, the recovery address or the claim after the hook data.
- The rules do not read the `value` of a call, and they do not read what a call does inside the target contract.

`/healthz` answers `200 {"ok":true,"revision":"<DEPLOYMENT_REVISION>"}` when the variables parse, both rate limit bindings and the `RELAY_SENDER` binding are present, `RELAYER_PRIVATE_KEY` is a valid key and the `RPC_URL_<chainId>` of each served chain is an HTTP(S) URL. Else it answers `503` with `ok: false`. It never puts a variable or a secret in its body.

The Worker writes logs, with invocation logs off. `GET /v1/account` writes one line when the chain does not hold the pinned Calibur code or the signing domain is not the expected one; the line has no request data. `POST /v1/quote` and `POST /v1/estimate` write one fixed line when a fee token does not answer `decimals()` (or answers more than 36), when the calibration batch fails in simulation (`evm-relay: The quote calibration batch fails in simulation.`), and when the chain RPC fails (`evm-relay: <quote|estimate> RPC failed on chain <chainId>: <sanitized message>`). They write `evm-relay: no gas simulation on chain <chainId> (<method not supported|batch refused>): the fees use the gas estimate.` at most one time in 5 minutes for each chain and isolate (see Charged gas). `POST /v1/estimate` writes `evm-relay: the fee token balance probe failed for <token> on chain <chainId> (<batch error|undecided result>).` when the balance slot probe fails, and `evm-relay: no balance slot of the fee token <token> on chain <chainId>; estimates use the real balance.` one time for each token and isolate when no candidate matches. The price source writes `evm-relay: the price source <binance|kraken> failed.`, `evm-relay: the price source <source> does not know the symbol <symbol>.` (a config error: fix the symbol), `evm-relay: the price source <source> gave a price that is not valid for <symbol>.` and `evm-relay: no price for <symbols>.`; these lines name a source and symbols only, never a URL or the error text of a source. `POST /v1/relay` writes `evm-relay: the relayer account cannot pay the gas on chain <chainId>.` when it answers `relayer_unfunded`. In `sponsor` mode `GET /v1/account` writes `evm-relay: the relayer balance is below the sponsor reserve on chain <chainId>.` when it answers `relayerFunded: false`, at most one time in 5 minutes for each chain and isolate, because the wallet polls the route. The Sender timer writes `evm-relay: replaced the fee of nonce <nonce> on chain <chainId>, attempt <n>.` for each fee replacement, `evm-relay: cancelled nonce <nonce> on chain <chainId> after its deadline, attempt <n>.` or `evm-relay: cancelled nonce <nonce> on chain <chainId> because its batch reverts in simulation, attempt <n>.` for each cancel transaction, and `evm-relay: a Sender tick failed on chain <chainId>.` when a tick fails. The Worker never logs a request body, a signature, an authorization, signed transaction bytes or an RPC URL.

## Account read

`GET /v1/account` charges the caller IP, checks the query, then charges the address. Then it reads the chain in two JSON-RPC batches, with one time budget of 8 seconds for both:

1. The code of the address, its pending transaction count, the balance of each token of the `tokens` query (`eth_getBalance` for the native coin, `balanceOf` for an ERC-20) and, when the memory cache has none, the code at the Calibur address. In `sponsor` mode the batch ends with three more calls for `relayerFunded`: the native balance of the relayer, `eth_feeHistory` and `eth_maxPriorityFeePerGas`. The Worker checks that the keccak256 of the Calibur code is `runtimeHash`, and keeps the verified code in isolate memory for 5 minutes per chain.
2. `getSeq(RELAY_NONCE_KEY)` and `eip712Domain()`, both on the address. When the address does not delegate to the pinned Calibur, both calls send a state override that puts the Calibur code on the address, because the storage of an earlier delegation stays. The Worker checks that the domain has the configured name and version, the chain id, the address as verifying contract, and the Calibur address in the last 20 bytes of the salt.

One call thus makes two HTTP requests to the RPC, cold or warm. A failed request, an RPC error in the batch or a time-out gives `502 rpc_unavailable`. A wrong Calibur code or domain gives `503 service_unavailable`.

The 200 response has `Cache-Control: private, max-age=5`, so the browser of the caller can reuse it for 5 seconds. The Worker keeps no shared cache of the response: the Cloudflare documentation does not confirm that the Cache API works on a `workers.dev` hostname ("Workers deployed to custom domains have access to functional `cache` operations").

## Fee rule

In `deduct` mode the Worker calculates the fee from the expected gas cost in the native coin, then converts it to the fee token.

```
expected gas price = next-block base fee + priority fee
expected cost      = charged gas × expected gas price
quoted fee         = expected cost × price(native in USD) ÷ price(token in USD) × 110 %
```

- The fee has a margin of 10 % (`FEE_MARGIN_PERCENT`) for a gas price rise between the quote and the relay. On Ethereum the base fee can rise by up to 12.5 % in each block: a deposit of 28 December 2026 paid a gas price 5.3 % above the one of its quote.
- The charged gas is the gas that the batch uses in a simulation (see Charged gas). It is not the quote gas, which comes from `eth_estimateGas`: that is the smallest gas limit at which the batch passes, and a batch with storage refunds or nested calls uses clearly less (a Circle burn on Arbitrum: 745,869 gas used for an estimate of 919,461). When the node gives no simulation, the charged gas is the quote gas.
- Round the quote up to a whole fee token base unit. The minimum is 1 base unit. A native-coin fee uses the cost in wei, with the same margin.
- The Worker reads ERC-20 decimals from `decimals()` and keeps them in isolate memory. A token that fails to answer or reports more than 36 gives `503 service_unavailable`.
- The Worker signs each quote for its chain, deposit address, Calibur batch nonce, fee token, recipient, amount, expected gas units and expiry. The quote is valid for 120 seconds. The relayer covers a gas price increase after the quote that is above the margin.
- On submission the Worker checks the signature and simulates the signed batch. The simulation can use up to `floor(quote gas × 115 / 95)` gas. The allowance covers differences between the two gas estimates.
- For broadcast the Worker sets `maxFeePerGas` to 4 times the next-block base fee plus the priority fee (see Gas price). The gas limit is the signed batch estimate plus 20%.

For 250,000 gas at an expected price of 0.021 gwei, the expected cost is 0.00000525 ETH. At 3,456.78 USD per ETH and 1 USD per USDC, the quote is 0.018149 USDC after rounding up.

### Recovery with no fee

When Epoch refuses a deposit after the relay sent it, the tokens are in a lock of The Compact, and the sponsor of the lock is the relay address. The address then usually holds no token, so it cannot pay a fee. In `deduct` mode the relayer thus pays for the calls that release the lock. The wallet sends `recovery: { lockId }` with the batch, and the batch has no fee call and no quote. The field alone proves nothing. All these rules must pass (`src/recovery.ts`):

1. The request has no `quote`, and the nonce key is `RELAY_NONCE_KEY` (`invalid_request`).
2. The batch has exactly one call, with `value` 0, to The Compact (`0x00000000000000171ede64904551eedf3c6c9788`, the same address on every chain).
3. The calldata is exactly one of these calls, with no extra byte. The `id` is `lockId`. The recipient is `evmAddress`, and the amount is above 0.
4. The token of the lock (the low 160 bits of `lockId`; 0 is the native coin) is a fee token of the chain. A lock of a worthless token gets no free gas.
5. The target rule and the call rule apply: a chain with `allowedTargets` must have The Compact in the list, and a chain with `allowedCalls` must have a rule for the call (`target_not_allowed`).
6. The chain shows the lock, in the same JSON-RPC batch as the other reads of the relay.

| Call | Selector | What the chain must show |
| --- | --- | --- |
| `register(bytes32 claimHash, bytes32 typehash)` | `0x2f926732` | `balanceOf(evmAddress, lockId)` is above 0 |
| `enableForcedWithdrawal(uint256 id)` | `0xeb35a6d2` | `balanceOf(evmAddress, lockId)` is above 0 |
| `forcedWithdrawal(uint256 id, address recipient, uint256 amount)` | `0x2e3ff2f7` | `balanceOf(evmAddress, lockId)` is above 0 |
| `disableForcedWithdrawal(uint256 id)` | `0x70030190` | The status of `getForcedWithdrawalStatus(evmAddress, lockId)` is not 0 |

The balance can be 0 for `disableForcedWithdrawal`: after a finished withdrawal the status stays on and stops new deposits, so the user must be able to turn it off.

A failure of rules 2, 3, 4 or 6 gives `400 recovery_not_sponsored`. An empty answer (a chain without The Compact) or a revert of the lock read is a failure of rule 6. Any other RPC error is `502 rpc_unavailable`.

The Sender takes at most 10 recoveries of one address (`MAX_RECOVERIES_PER_ADDRESS`) and 50 of one chain (`MAX_RECOVERIES_PER_CHAIN`) in 24 hours. Each stored recovery counts from its `created_at`, whatever its state is. Above a limit the route answers `429 rate_limited`. `retryAfter` is the time until the oldest counted recovery is 24 hours old, at least 1 second and at most 3600 seconds.

In `sponsor` mode the route checks only the shape of `recovery` and then ignores it, because the relayer pays for every batch there.

**Known limits.** The lock can have a very small balance: rule 6 has no minimum amount. A caller with a small lock on five addresses can thus use the 50 recoveries of the chain, and then other users wait up to 24 hours for a recovery with no fee. The limits bound the cost of the relayer, not this delay. The API also takes the same calls with a normal fee call, but the wallet has no such path. There is no cost limit for each recovery, so a recovery on Ethereum costs the relayer more when the gas price is high.

### Gas price

`priorityFeeOf` and `maxFeeOf` in `src/chain.ts` give the two fees to every route and to the Sender.

**Priority fee.** The chain always charges it and the user pays it in the quoted fee, so it is as small as the blocks accept (`PRIORITY_FEE_RULES`):

| Chain | Priority fee | Floor | Cap |
| --- | --- | --- | --- |
| Ethereum | The highest 10th percentile tip of the last 5 blocks (`eth_feeHistory`) | 0.01 gwei | 0.5 gwei |
| Polygon | The suggestion of the node (`eth_maxPriorityFeePerGas`) | 25 gwei, the lowest tip in its blocks | None |
| Base | The suggestion of the node | 0.001 gwei | None |
| Arbitrum, Robinhood, Arc and other chains | The suggestion of the node | None: blocks take transactions with no tip | None |

On 28 December 2026 an Ethereum node suggested 65 wei. The next blocks were full and most of them took only tips of 0.1 gwei and more, so a relay was not mined before its bridge quote ended. In calm blocks the 10th percentile is almost 0, and the floor applies. After a full block it is the tip that the block accepted. When an Ethereum node sends no tips in its history, the Worker uses the suggestion of the node, inside the same limits.

**Maximum fee.** `maxFeePerGas` is 4 times the base fee of the next block (`MAX_FEE_BASE_MULTIPLE`) plus the priority fee. An Ethereum base fee rises at most 12.5 % per block, so it stays below this maximum for 12 blocks (144 seconds), longer than a quote is valid. The chain charges only the real base fee and the priority fee. When the base fee rises after the quote, the relayer pays the difference, up to this maximum. The funds checks also use this maximum: a relay of 1,150,000 gas at a base fee of 1 gwei needs a relayer balance of about 0.005 ETH.

The quote signature binds the chain, the address, the batch nonce, the fee token, the recipient, the fee amount, the gas and `validUntil` (`src/fee-quote-proof.ts`). It does not bind the calls. Thus a wallet can ask for the quote with a provisional amount, and then relay a batch whose bridge amount is the amount at the address less the quoted fee. The deposit flow of the wallet does this, so that nothing stays at the deposit address. The relay limits the cost of other calls with its gas check: an estimate above `floor(quote gas × (100 + QUOTE_GAS_ALLOWANCE_PERCENT) / (100 − GAS_ESTIMATE_TOLERANCE_PERCENT))` gives `invalid_fee_quote` (`maxGasForQuote` in `src/fee.ts`; the values are 15 and 5, thus `quote gas × 115 / 95`). A change that binds the calls into the quote breaks this wallet flow, and `test/quote-calls.test.ts` then fails.

## Prices

`src/prices.ts` gives the USD price of each market symbol that a fee needs: the native coin's `nativePrice` and the fee token's symbol, without the `usd` ones. A fee in the native coin, or a fee in a `usd` token on a `usd` chain, needs none.

1. A kept price that is not older than `PRICE_CACHE_SECONDS` (45) is used with no request. The Worker keeps each price in isolate memory and in the Workers Cache API (key `https://evm-relay-prices.invalid/v1/<symbol>`, kept for `PRICE_STALE_SECONDS`). The memory layer is there because the Cloudflare documentation does not confirm that the Cache API works on a `workers.dev` hostname; with no working Cache API, each isolate keeps its own prices.
2. The symbols without a young price go to Binance in one request: `GET https://data-api.binance.vision/api/v3/ticker/price?symbols=["ETHUSDT",…]` (the host of the wallet's own price feed, `src/lib/prices/binance.ts`).
3. The symbols that Binance does not give (a failure, a time-out of 3 seconds, an unknown symbol, a price that is not valid) go to Kraken in one request: `GET https://api.kraken.com/0/public/Ticker?pair=ETHUSD,…`. The Kraken pair is the base asset of the symbol against USD (`ETHUSDT` → `ETHUSD`, `BTCUSDC` → `XBTUSD`); Kraken can answer under its canonical name (`XETHZUSD`), and the Worker takes both forms. A symbol that does not end in `USDT` or `USDC` has no Kraken fallback.
4. When both sources fail for a symbol, a kept price that is not older than `PRICE_STALE_SECONDS` (300) is used. Else the route answers `503 price_unavailable`. The Worker never guesses a price.

A price is accepted only as plain decimal text above 0 (at most 30 integer digits and 18 fraction digits, no sign, no exponent). A symbol that a source does not know is a config error: the Worker writes a log line that names the source and the symbol, and the caller gets `price_unavailable` when no other source gives it. Binance does not say which symbol of a list it does not know, so with two symbols the line names both.

## Quote

`POST /v1/quote` charges the caller IP (`read:<CF-Connecting-IP>`), parses the config (`503 service_unavailable` when it does not parse), answers `400 fee_not_needed` in `sponsor` mode before it reads the body, then reads the body with the 64 KiB cap and parses it strictly (`invalid_request`). Then it checks the chain (`unsupported_chain`), that `evmAddress` is not the relayer (`invalid_request`), the fee token (`fee_token_not_accepted`: not the native coin and not in `feeTokens`), and `allowedTargets` or `allowedCalls` for each call of the request (`target_not_allowed`), charges the address (`read-address:<evmAddress>`), and reads the chain in one JSON-RPC batch (8 seconds):

1. `eth_getCode` of the address (does it delegate?), `eth_feeHistory` and `eth_maxPriorityFeePerGas`.
2. The estimate of the batch as the address itself (below).
3. Three estimates of the calibration batch (below).
4. The next Calibur relay sequence, the native balance of the relayer, and `decimals()` for an ERC-20 fee token whose decimals are absent from the cache.
5. The gas simulations of the fee, at the end of the batch (see Charged gas). A problem with them never fails the quote.

A relayer balance below the signed calibration estimate × `maxFeePerGas` (4 times the base fee plus the priority fee, as in the relay) gives `503 relayer_unfunded` and the log line of the relay route when the batch estimate reverts; this estimate is a lower bound for any batch, so the failed simulation cannot obscure an unfunded relayer. If the relayer can pay that lower bound, a revert gives `409 simulation_failed`. When the batch estimate succeeds, the exact `quote gas × maxFeePerGas` check gives `503 relayer_unfunded` as before, before any price read. The wallet then knows that the relay cannot run before the user sends funds to the deposit address. The relay route keeps its own check with the gas limit of the relay itself. Any RPC error, also a node that refuses a state override in `eth_estimateGas`, gives `502 rpc_unavailable`. A revert of the calibration batch gives `503 service_unavailable` and a log line. Then the route prices the charged gas (Charged gas, Fee rule, Prices) and answers. The `gas` of the answer and of the signature is the quote gas, not the charged gas: the relay route checks its own estimate against it. The Worker signs the quote. The wallet includes the signature when it submits the batch.

### Estimate

A quote works only when the funds are at the deposit address already: before that, the batch reverts in simulation (`409 simulation_failed`). `POST /v1/estimate` gives the fee of a batch before the funds arrive, so the wallet can show it on the review screen. It takes the body of `POST /v1/quote`, does the same checks in the same order, charges the same keys, and reads the chain in the same JSON-RPC batch. The gas rule, the floors, and the price rules are the same (`batchFee` in `src/routes/quote.ts`). There are two differences:

- The estimate of the batch as the address itself (the first estimate below) runs as the relayer. It is `execute(BatchedCall)` from the relayer to the relayer, with the delegation to the pinned Calibur put on the relayer by the state override (`simulateAs` of the quote read in `src/chain.ts`). The code read, which decides whether the relay needs the EIP-7702 authorization, and the sequence read stay on `evmAddress`.
- For an ERC-20 fee token, the same state override of that estimate also gives the relayer a simulated balance of 10^18 base units of the token: a `stateDiff` entry on the token that writes the balance slot of the relayer (`src/balance-override.ts`). Thus the real token balance of the relayer does not decide the estimate. The native coin gets no override: the relayer holds it to pay the gas. A quote never gets this override: there the real balance of the deposit address decides.

The Worker finds the balance slot of a token at run time; the config does not name it. Before the first estimate in a token, one more JSON-RPC batch (3 seconds) sends one `balanceOf(relayer)` per candidate, each with the simulated balance written at that candidate only. The candidates are the Solidity mapping layout `keccak256(abi.encode(account, slot))` for slots 0 to 15, and the ERC-7201 namespace of the OpenZeppelin v5 upgradeable ERC20 (`0x52c6…ace00`, whose first field is `_balances`). A unique candidate whose call reads back exactly the simulated balance is the slot (ambiguous matches or matches alongside an undecided candidate are verified once with `SIMULATED_BALANCE + 1`). A call never writes two candidates, because other mappings are keyed by the address too (the blacklist of USDT), and a write there can make the token revert. The value is below 2^64, because USDG keeps its balance in the low 64 bits of the word and its `balanceOf` reads only those bits, and far below 2^255, where Circle's USDC keeps its blacklist flag. It is 10^12 whole tokens at 6 decimals and 1 whole token at 18 decimals; the wallet's estimate batches move tiny sample amounts.

Live reads of the tokens of `DEFAULT_FEE_TOKENS` (December 2026): 17 tokens use the Solidity mapping at slot 0, 1, 2, 5 or 9 (Circle's USDC 9 on every chain, USDT 2, PYUSD, PAXG and USDG 1, WSOL and WBNB 5, the others 0). No token uses the ERC-7201 layout. Arc's USDC (`0x3600…0000` on Arc and Arc Testnet) has no balance slot: its `balanceOf` is the native balance of the account divided by 10^12. No candidate matches, so its estimate gets no override and uses the real balance of the relayer. The relayer pays the gas in that same coin on Arc, so a relayer that works there holds it.

The isolate keeps the result for each chain and token (at most 64 entries; the oldest goes first): the slot, or "no slot" when candidates gave deciding answers (hex or deterministic EVM revert) and none uniquely matched (ambiguous matches are re-probed once with `SIMULATED_BALANCE + 1n`). With no slot, the estimate runs with the real balance of the relayer, as before. The isolate keeps only resolved results (never sharing in-flight fetch promises across Worker requests), and a transient probe failure (an RPC batch failure, timeout, or non-revert error item) leaves the cache empty so the next estimate probes again without failing the estimate.

The wallet builds the calls with a tiny amount. The gas of a batch does not depend on the amount in a way that matters. When the token has no storage slot that the probe can find (such as Arc's USDC, whose `balanceOf` reads native balance), the estimate uses the relayer's real balance; if the relayer holds too little and the batch reverts, the answer is `409 simulation_failed` and the wallet shows its fee limit.

The route only simulates. It signs nothing, writes nothing to a Sender, and answers no sequence, no expiry and no signature, so `POST /v1/relay` cannot take an estimate. The fee that the wallet signs always comes from a quote, once the funds are at the address.

### Quote gas

At quote time the batch has no signature, so the Worker cannot simulate the real relay transaction, `execute(SignedBatchedCall, signature)` from the relayer. `src/quote-gas.ts` builds the quote gas from two simulations and named constants:

- **The batch as the address itself.** `eth_estimateGas` of `execute(BatchedCall)` (selector `0x99e1d016`, in the pinned Calibur runtime code) from the address to the address, with the calls of the request and a fee call of 1 base unit at the end, and a state override that puts the delegation to the pinned Calibur on the address (as the relay read's `getSeq` does). Calibur takes this self-call with the root key (`msg.sender == address(this)`) and runs each call with the address as `msg.sender`, as the signed path does. The estimate has no gas price, so the address needs no native coin for it.
- **The calibration batch.** The Worker's own calibration account (a random key of the isolate: new, empty, nonce 0) signs an empty batch with sequence 0 and the largest deadline. The batch measures the self-call (with the delegation override), the signed `execute` from the relayer (with the override), and the signed `execute` with the account's own EIP-7702 authorization (no override). The difference is what the signed path adds on this chain now: the 448 more calldata bytes, ecrecover, the first write of the nonce slot, the salt read and the authorization of an empty account. All these are worst cases. The chain's own gas schedule prices them, so a fork that changes the price of storage writes (as Ethereum Sepolia shows below) changes the quote with no change to the Worker.

```
quote gas = batch estimate
          + max(measured difference, MIN_SIGNATURE_CHECK_GAS (+ MIN_AUTHORIZATION_GAS), 448 × CALLDATA_GAS_PER_BYTE_BOUND)
          + HASH_GAS_PER_CALL × calls (fee call included)
          + HASH_GAS_PER_BYTE × bytes of the self-call calldata
          + VARIABLE_CALLDATA_BYTES × CALLDATA_GAS_PER_BYTE_BOUND
```

| Constant | Value | What it covers |
| --- | --- | --- |
| `SIGNED_EXTRA_CALLDATA_BYTES` | 448 | The signed `execute` has exactly 448 calldata bytes more than the self-call of the same calls, for any calls (a test proves it) |
| `CALLDATA_GAS_PER_BYTE_BOUND` | 64 | The most gas of one calldata byte: 4 tokens × 16. The EIP-7623 floor price is 10 per token (40 per byte) |
| `MIN_SIGNATURE_CHECK_GAS` | 30 000 | The floor of the measured difference: ecrecover, the cold read and first write of the nonce slot, the salt read |
| `MIN_AUTHORIZATION_GAS` | 25 000 | The floor of the measured authorization cost: `PER_EMPTY_ACCOUNT_COST` of EIP-7702 |
| `HASH_GAS_PER_CALL` | 3 000 | The EIP-712 hash of each call in the signed path, which the empty calibration batch does not have |
| `HASH_GAS_PER_BYTE` | 2 | The hash of the call data and one more copy of the batch into memory in the signed path |
| `VARIABLE_CALLDATA_BYTES` | 105 | Calldata bytes that the quote does not know: the fee amount (32), the sequence (8), the signature (65) |
| `QUOTE_GAS_ALLOWANCE_PERCENT` / `GAS_ESTIMATE_TOLERANCE_PERCENT` | 15 % / 5 % | The gas check of the relay route only: how far the signed estimate can be above the gas of the quote. They do not change the fee. |
| `FEE_MARGIN_PERCENT` | 10 % | The quoted fee is this percentage above the expected cost. |

Why not one constant for the signed path: on Base Sepolia the signed path of an empty batch measures about 37 500 gas, on Ethereum Sepolia about 125 700 (its newer gas schedule prices the first write of the nonce slot higher), and with an authorization about 62 600 and 364 400. Why an empty calibration batch: a batch with much calldata pays the EIP-7623 floor price, and a calibration batch at the floor would measure the floor; the floor term of the formula covers a user batch at the floor. A calibration batch with as many empty calls as the user batch was tried: on Ethereum Sepolia its per-call cost was not the same in the two paths, and it measured less than the real difference, so the per-call part stays a constant.

Evidence (27 November 2026, public RPCs, a new throwaway account with a WETH `deposit()` call, a call of 0 to 20 000 bytes of data and a native fee; 3 or 8 calls; with and without an authorization): the real `eth_estimateGas` of the signed `execute` was 64 % to 97 % of the quote gas on Ethereum Sepolia (reth) and 88 % to 93 % on Base Sepolia, before the gas allowance margins. The highest ratio, 0.971, was a 3-call batch with no data on Ethereum Sepolia. The relay check passes up to 1.21.

| Chain | Authorization | Calls | Data bytes | Batch estimate | Quote gas | Real estimate | Real / quote |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Base Sepolia | no | 3 | 0 | 103 053 | 157 599 | 144 047 | 0.914 |
| Base Sepolia | no | 8 | 0 | 157 825 | 229 291 | 208 004 | 0.907 |
| Base Sepolia | yes | 3 | 2 000 | 134 809 | 218 486 | 203 327 | 0.931 |
| Base Sepolia | yes | 3 | 20 000 | 837 321 | 956 966 | 845 677 | 0.884 |
| Ethereum Sepolia | no | 3 | 0 | 165 781 | 308 532 | 299 487 | 0.971 |
| Ethereum Sepolia | no | 8 | 0 | 235 081 | 394 752 | 377 003 | 0.955 |
| Ethereum Sepolia | no | 3 | 20 000 | 1 344 964 | 1 527 715 | 1 376 888 | 0.901 |
| Ethereum Sepolia | yes | 8 | 0 | 235 081 | 633 389 | 429 421 | 0.678 |

The tests in `quote.test.ts` submit the quoted fee after a gas price increase. The Worker accepts the signed batch up to the quoted gas allowance and rejects a batch that exceeds it.

### Charged gas

The quote gas is a limit, so it is higher than the gas that a relay uses. The fee pays for the simulated gas (`src/simulated-gas.ts`). `POST /v1/quote` and `POST /v1/estimate` use the same rule.

```
simulated gas = batch as the address itself
              + signed calibration batch - calibration batch as itself
              - LATER_NONCE_WRITE_SAVING                   (when the sequence of the address is above 0)
              + authorization                              (when the relay carries one)
              + L1 data part                               (Arbitrum One and Robinhood only)
              + SIGNED_GAS_PER_CALL × calls + bytes of the self-call calldata ÷ BYTES_PER_SIGNED_GAS
              + ORIGIN_MARGIN_GAS
charged gas   = simulated gas, at most the quote gas and at least MIN_CHARGED_PERCENT of it
```

- **One `eth_simulateV1`** runs the batch and the calibration batch as itself and signed. A second one runs the signed calibration batch with its authorization. The chain's own gas schedule thus prices the signature check, the nonce write and the authorization.
- **The L1 data part.** On Arbitrum One and Robinhood (`ARBITRUM_CHAIN_IDS`) a receipt includes gas for the L1 data, and `eth_simulateV1` does not. `gasEstimateL1Component` of the NodeInterface (`0x…00C8`) gives it, for the signed calldata and 104 more bytes when the relay can carry an authorization. The OP-Stack L1 fee is a separate read, as before.

| Constant | Value | Source |
| --- | --- | --- |
| `SIGNED_GAS_PER_CALL` | 1 650 | The EIP-712 hash of a call. Measured: 1 597 to 1 626 (1 to 8 calls) |
| `BYTES_PER_SIGNED_GAS` | 2 | The hash and one more copy of the data. Measured: 0.40 to 0.44 gas per byte (1 to 8 KB) |
| `AUTHORIZATION_GAS` | 25 000 | Used only when the simulation with the authorization fails. Measured: exactly 25 000 for an empty account |
| `LATER_NONCE_WRITE_SAVING` | 17 000 | The calibration writes the nonce slot for the first time. Measured saving of a later write: 17 064 to 17 088, on Polygon 17 940 |
| `ORIGIN_MARGIN_GAS` | 8 000 | In the self-call the address is `tx.origin`, in a relay the relayer is. Circle's contract does more checks then: 7 119 gas on a real Ethereum deposit. The margin is for every batch, so a small batch pays some percent too much |
| `MIN_CHARGED_PERCENT` | 70 | The quote does not bind the calls. A call can need a high gas limit and use almost no gas, so without this limit a caller could pay for little gas and then relay other calls that use all the quoted gas. Measured Circle deposits use 78 % or more |

**When there is no simulation**, the charged gas is the quote gas, as before. This is the case when the node does not know `eth_simulateV1` (Arc), when a simulation fails, reverts or does not decode, and when the L1 read fails. A node can also refuse the whole JSON-RPC batch because of the simulations, or answer too late. The batch with the simulations thus has 3 seconds (`SIMULATION_TIMEOUT_MS`); then the reads go one more time without them, with the other 5 of the 8 seconds. After an unknown method or a refused batch, the isolate sends no simulation to that chain for 5 minutes (`SIMULATION_PAUSE_MS`), so the next quotes do not wait.

Evidence (29 December 2026, public RPCs). "Real gas" is the simulation of the signed `execute` with a real signature, plus the L1 part of the NodeInterface on Arbitrum:

| Batch | Quote gas | Charged gas | Real gas | Charged / real |
| --- | --- | --- | --- | --- |
| Circle deposit on Ethereum, address that delegates | 660 163 | 523 859 | 517 314 | 1.013 |
| Circle deposit on Ethereum, new address with an authorization | 677 637 | 548 859 | 542 326 | 1.012 |
| Circle deposit on Arbitrum, address that delegates | 671 216 | 540 196 | 536 602 | 1.007 |
| Circle deposit on Arbitrum, new address with an authorization | 696 315 | 565 209 | 561 615 | 1.006 |
| Approve, transfer and fee on Base, new address | 210 076 | 204 278 | 195 516 | 1.045 |
| Approve, transfer and fee on Polygon, new address | 237 075 | 231 170 | 222 408 | 1.039 |

A mined Circle deposit on Ethereum used 780,416 gas; the rule gives 781,886 with its real fee and 786,662 with a fee of 1 base unit, as in a quote (a test has these numbers). The rule on 25 mined Calibur batches of other relayers on Ethereum gave 1.019 to 1.067 of the real gas for batches above 280,000 gas, and 1.069 to 1.16 for small ones, before the limit at the quote gas. It was never below the real gas.

### Request budget

| Request | RPC HTTP requests | Price HTTP requests |
| --- | --- | --- |
| `POST /v1/quote` | 1 (one JSON-RPC batch of 10 to 14 calls); 2 when the node refuses the batch with the gas simulations, at most one time in 5 minutes for each chain and isolate | 0 when the prices are young or not needed, 1 (Binance), 2 when Binance fails (Kraken) |
| `POST /v1/estimate` | 1 (the same batch as a quote); 2 for an ERC-20 fee token that the isolate has not probed (the balance slot probe of 17 calls first) | The same as a quote |
| `POST /v1/relay` | 2 (the read batch and the broadcast) | 0 |

A quote costs 4 `eth_estimateGas` and at most 2 `eth_simulateV1` in its batch. Each isolate signs one calibration batch per chain (two secp256k1 signatures) and keeps it.

### Known limits of the fee

- The signed fee is fixed. The relayer keeps any surplus and pays any shortfall after the transaction is mined.
- The fee pays for the gas of the simulated calls, and the relay takes other calls up to the gas allowance (`quote gas × 115 / 95`). A caller who relays other calls on purpose can thus use at most about 1.73 times the gas that the fee paid for (1.21 / 0.70), or 2.08 times when the calls use the whole gas limit (the estimate plus 20 %). `allowedTargets` limits the calls; on a chain without it, the rate limits are the only bound.
- The simulated authorization is of an empty account. An address that exists already (it has native coin or a nonce) gets a refund of 12,500 gas, which the fee does not subtract.
- The quote gas is an estimate: the quote-gas formula and the live measurements above bound the relay estimate, but a batch whose gas depends on the fee amount (a token with a fee on transfer, a rebasing token as the fee token) or on the state at the time of the relay can need more. The relay route always decides from its own estimate of the signed batch.
- The quote needs a chain RPC that takes a state override in `eth_estimateGas` (Geth, Reth, Nethermind and Erigon do). A provider that refuses it gives `502 rpc_unavailable` on every quote; relays still work. Test a new RPC URL with one quote before it serves users.
- An estimate runs the batch as the relayer, not as the deposit address, so the storage that the calls touch is the relayer's. When the fee recipient is the relayer, the simulated fee call is a transfer to itself, which costs less than the real one. A call to `evmAddress` itself runs differently too (the wallet never sends one). The simulated fee token balance is not zero after the batch, so a transfer of the whole balance does not get the refund of a cleared slot that the real batch can get. The estimate can thus be a little different from the quote of the same calls; it is for display, and the signed fee always comes from a quote.
- The balance slot probe finds only a balance that a token keeps in its own storage, in a mapping with one of the candidate layouts. A token that computes its balance (a rebasing token), a token with another layout (Vyper puts the key first), and a token that reads the balance from somewhere else (for example the native balance of the account) get no override; their estimate needs a funded relayer, as before.
- The calibration batch measures an empty account. An address that has native coin pays less for its authorization than the empty calibration account, so its first quote is high (on Ethereum Sepolia, up to about 200 000 gas too high with an authorization; on Base Sepolia, about 10 000).
- A price is the last trade against USDT on Binance, or against USD on Kraken. USDT and USD are taken as equal. The stale limit (300 seconds) bounds how old a price can be when both sources fail.
- Binance names no symbol in its "Invalid symbol" answer, so a log line for two symbols names both.

## Relay

`POST /v1/relay` runs its checks from the cheapest to the most expensive. A failed check stops the request.

1. The caller IP is charged on `relay:<CF-Connecting-IP>`. The body is read with the 64 KiB cap, and every field is parsed strictly. An unknown field is refused. `calls` has 1 to 8 calls; a call has a `to` that is not the zero address, a decimal `value` below 2^256 and `data` of whole bytes of hex (`0x` is valid).
2. The chain (`unsupported_chain`).
3. The envelope: `evmAddress` is not the relayer (`invalid_request`) and `isRelayNonce(batchNonce)` is true, so the top 192 bits are `RELAY_NONCE_KEY` (`invalid_request`).
4. The form of the fee call. `sponsor` mode has none. In `deduct` mode the batch needs a call before the fee call (`invalid_request`), and the last call must be a fee call that `readFeeCall` reads, to the chain's `feeRecipient` (`fee_too_low`, with no `required`), in a fee token of the chain: the native coin or a token of `feeTokens` (`fee_token_not_accepted`). A fee call is an ERC-20 `transfer(recipient, amount)` with no value, or a native transfer of `amount` with no data. A `deduct` request with `recovery` gets the checks of the recovery call in place of this step (`invalid_request` or `recovery_not_sponsored`; see Recovery with no fee).
5. The target rule and the call rule: when the chain has `allowedTargets`, every call must go to an address in the list, and when it has `allowedCalls`, every call must match one of its rules (`target_not_allowed` for the two; see Call rules). An operator's list, when one is set, is a target rule too (see Chain controls). In `deduct` mode the fee call that step 4 checked is not in these rules.
6. The Worker builds the batch from the calls exactly as the request sends them, in the same order. It recovers the batch signer and compares it with `evmAddress` (`bad_signature`). The `id` is the EIP-712 digest of the batch.
7. An authorization must name the pinned Calibur and the chain, have an `s` of at most secp256k1n/2, and recover to `evmAddress` (`bad_signature`).
8. The address is charged on `relay-address:<evmAddress>`.
9. When the Sender already holds a relay with this `id`, the route answers it and reads nothing from the chain.
10. When the relay is new, its deadline must be more than 60 seconds and at most 24 hours and 5 minutes after now (`stale_request`). The window judges a new relay only: a relay that step 9 found is answered whatever its deadline.
11. For a new relay in `deduct` mode, check the quote signature, the fee terms and the expiry. A failure returns `invalid_fee_quote`. A recovery has no quote.
12. One JSON-RPC batch reads the code and the pending nonce of the address, the pending nonce and the balance of the relayer, `eth_feeHistory` (the base fee of the next block, plus the tips of the last 5 blocks on Ethereum), `eth_maxPriorityFeePerGas`, `eth_estimateGas` from the relayer to the address with the `execute` calldata, and `getSeq(RELAY_NONCE_KEY)` on the address. The estimate includes the authorization list when the request has an authorization: a plain `eth_call` on an address that does not delegate executes nothing and succeeds, so it checks nothing. The `getSeq` call sends a state override that puts the EIP-7702 delegation to the pinned Calibur (`0xef0100` and the Calibur address) on the address, because the storage of an earlier delegation stays. For an address that delegates to the pinned Calibur, the override is its own code and changes nothing. The account read puts the verified Calibur code itself on the address; the relay read cannot, because that code is in the memory of some isolates only, and a second request to read it would cost one more HTTP request. For a recovery, the last call of the batch reads the lock on The Compact.
13. An address that does not delegate to the pinned Calibur needs an authorization whose nonce is its pending nonce (`stale_request`). An address that delegates gets no authorization list; the route ignores a supplied one.
14. The low 64 bits of `batchNonce` must be the sequence that `getSeq` read (`stale_request`). A lower sequence was used by an earlier batch, and a higher one is not reached yet. This check comes before the estimate is judged, because the simulation of such a batch reverts: a stale batch never gives `simulation_failed`. After it, a recovery whose lock the chain does not show gives `400 recovery_not_sponsored`, also when the estimate reverts.
15. A revert of the estimate gives `409 simulation_failed`. An RPC failure of any call of the batch, `getSeq` included, gives `502 rpc_unavailable`.
16. In `deduct` mode, return `400 invalid_fee_quote` if the estimate exceeds the quote gas allowance.
17. The gas limit is the estimate plus 20 %. `maxPriorityFeePerGas` and `maxFeePerGas` follow the Gas price section. A relayer balance below `gasLimit × maxFeePerGas` gives `503 relayer_unfunded` and one log line.
18. The route hands the job to the Sender of the chain and answers its result.

One new relay thus makes two HTTP requests to the RPC: the read batch and the broadcast. A repeated request makes none.

When the address delegates already and the request still has an authorization, the estimate includes that authorization but the transaction does not. A node skips an authorization that does not apply, so the gas limit is then a little higher than needed, never too low.

### Sender

The Sender is the Durable Object `RelaySenderObject` (binding `RELAY_SENDER`, SQLite storage). The route reaches the object of a chain with `idFromName(String(chainId))`, so one object owns the relayer nonce of one chain. The logic is the plain class `RelaySender` in `src/sender.ts`; the object only gives it the SQL storage, the alarm (`getAlarm`, `setAlarm` and the `alarm()` handler), the relayer key and its address, the RPC reads and the broadcast, and the clock. The Jest tests run `RelaySender` on `node:sqlite` with a fake chain and a fake alarm.

Its storage has two tables, created in the constructor:

- `meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`: `next_nonce` (the nonce after the last stored transaction), `chain_id` (the Sender refuses a job of another chain) and `relayer` (the address of the key that `next_nonce` counts for).
- `inflight`: `id` (primary key, the batch digest), `evm_address`, `relayer` (the address of the key that signed the row), `tx_hash` (the current hash; the mined hash once final), `sent_hashes` (JSON array of every hash broadcast for the row, the current one last), `cancel_hashes` (JSON array of the hashes in `sent_hashes` that are cancel transactions; a row with one is "cancelling"), `raw_tx` (the signed transaction, which carries `to`, `data`, `gas`, the chain id, the nonce and the authorization list; `data` is the `execute` calldata, which holds every call of the batch in the signed order; null once the row is final, because it holds the user's signature), `nonce`, `max_fee`, `max_priority_fee` (decimal text, the fees of the last signature), `deadline` (unix seconds), `state` (`pending`, `succeeded`, `reverted` or `expired`), `attempts` (signatures of the row, cancels included), `nonce_used` (1 when a node said that a mined transaction holds the nonce), `revert_seen` (1 when the previous retry simulation reverted; reset on `succeeds`, `unknown`, replacement or cancel), `sponsored_recovery` (1 for a recovery with no fee in `deduct` mode, which the recovery limits count), `created_at`, `signed_at` (the last signature), `updated_at` (milliseconds). A check refuses a `pending` row without `raw_tx`. Two partial unique indexes allow one `pending` row per `evm_address` and one `pending` row per `(relayer, nonce)`.

The dashboard added these tables, also created in the constructor:

- `history`: one row for each transaction that became final: `seq` (primary key, counts up, the cursor of a page), `id`, `kind` (`relay`, `approve` or `swap`), `state`, `evm_address`, `tx_hash`, `nonce`, `attempts`, `created_at`, `finished_at`, `gas_used` and `fee_wei` (decimal text, from the receipt; `fee_wei` is `gasUsed × effectiveGasPrice` plus the `l1Fee` of an L2 receipt; null when the receipt did not give them), `operator` and `detail` (only for an operator transaction). It holds no signed bytes. The cleanup keeps the newest 2000 rows (`HISTORY_MAX_ROWS`).
- `job_notes`: `id`, `kind`, `operator` (the email of the operator) and `detail` (JSON: the token, the amount in and the minimum out of a rebalance; the destination chain, the amount in, the minimum out and the deposit address of a gas bridge) of a pending operator transaction. The row moves into `history` when the transaction becomes final.
- `outcome_counts`: the count of final transactions per `kind` and `state`, for the whole life of the object. The cleanup never changes it. `meta.gas_spent_wei` is the sum of the known `fee_wei`, also for the whole life.

**A gas bridge is stored as `swap`.** A check of the deployed `history`, `job_notes` and `outcome_counts` tables accepts only the kinds `relay`, `approve` and `swap`, and a table that exists cannot change. Thus the Sender stores a gas bridge transfer (see Gas bridge) with the kind `swap` and its detail. When it reads a row, a detail with `toChainId` makes the kind `bridge` (`rowKindAndDetailOf` in `src/sender.ts`), so `history()` gives a bridge as `bridge`, pending and final. A bridge detail on a row of another kind is a corrupt row. `outcome_counts` counts a bridge under `swap`, so `stats().rebalances` includes the bridges.
- `pending_charges` and `history_charges`: the charge of a relay in `deduct` mode: `token` (the fee token; the zero address is the native coin), `amount` (the fee that the batch pays, in base units of the token), `quoted_gas` (the gas that the signed fee quote priced), `estimated_gas` (the route's gas estimate before the 20 % margin) and `estimated_cost_wei` (`estimated_gas × (base fee + priority fee)` at the fees that the route read). All values are decimal text. `pending_charges` holds the charge of a pending row, keyed by its `id`. When the row becomes final, the charge moves to `history_charges`, keyed by the `seq` of its history row.
- `charge_taken`: the sum of the fees of the succeeded charged relays per fee token, decimal text.

The run-time controls of the chain (see Chain controls) are `meta` keys, so they need no table: `paused` (`1` or `0`; absent is `0`), `targets` (the JSON of the operator's list of `{ address, label }`; absent is no list), and `paused_change` and `targets_change` (the JSON of `{ operator, at }`: the operator email and the time in milliseconds; absent is no change). A Sender of an earlier deploy has none of these keys and reads as not paused, with no list.

`CREATE TABLE IF NOT EXISTS` builds each table in a new object and adds a new table to an object that exists. It does not change a table that exists, so the constructor adds `revert_seen` and `sponsored_recovery` with `ALTER TABLE` if an existing `inflight` table lacks them. The other new values have tables of their own.

`submit(job)` does this:

1. Delete the final rows whose `updated_at` is more than 24 hours ago (the cleanup).
2. A row with the `id` exists: return it.
3. The chain is paused and the job is a relay (it has no `note`): refuse it with `ChainPausedError`. The route answers `400 unsupported_chain`. Nothing is signed or stored, and no nonce is taken. An operator transaction (`approve`, `swap`, a gas bridge) is not refused, so a rebalance and a gas bridge still run. A relay that step 2 found is answered also on a paused chain.
4. A `pending` row of the address exists: the route answers `409 busy` with that row's `id`. Then, for a recovery with no fee, count the stored recoveries of the last 24 hours: at the limit of the address or of the chain, the route answers `429 rate_limited`. Nothing is signed. The cleanup of step 1 never deletes a row that this count needs, because `updated_at` is never before `created_at` and both times are 24 hours.
5. Read the address of the current relayer key. When it is not `meta.relayer`, delete `next_nonce` and store the new address (see the key change below).
6. `nonce = max(the relayer's pending nonce that the route read, next_nonce)`.
7. Sign with `RELAYER_PRIVATE_KEY`: type 4 (EIP-7702) when the job has an authorization, else type 2. The transaction hash is the keccak256 of the signed bytes. Only a gas bridge job (note kind `bridge`) can have a `value` of more than 0; the Sender refuses a value on each other job before step 1, and a fee replacement keeps the value. Stored bytes with a value on a row that is not a bridge are corrupt, and the Sender does not sign them again.
8. When no alarm is armed after now, arm the alarm 30 seconds ahead. A failure to arm rejects the submit before anything is stored.
9. In one storage transaction, insert the row with the signed bytes and set `next_nonce = nonce + 1`.
10. Only then broadcast with `eth_sendRawTransaction`. "already known" counts as success. A failed broadcast does not fail the request and does not delete the row; the timer sends the same bytes again.
11. Return `{ id, state: "pending", txHash }`.

`control()` returns `{ paused, pausedChange, targets, targetsChange }`. `setPaused(paused, operator)` and `setTargets(targets | null, operator)` write in one storage transaction, record the operator and the time, and return the controls after the change. They run in the exclusive section, so a pause waits for a submit that is in the section: when the pause returns, no relay that started before it can still store a row. The Durable Object does not keep the class of an error across its RPC, so `RelaySenderObject.submit` answers `{ status: "paused" }` and `durableSenders` throws `ChainPausedError` again.

Steps 1 to 9 run in an exclusive section: a promise queue in the object lets one task at a time run them, and the next one starts only after the row of the one before is committed (or its signature failed). So two submits never get the same nonce, even when the signer yields to the event loop. The section has only one `await` besides the alarm calls, the signature, which does no I/O; storage calls are synchronous. A nonce is written only in the transaction that stores its signed bytes, so no nonce is reserved without a stored transaction. The unique index on the pending nonce is a second guard. The broadcast runs after the section, so a slow RPC does not hold other submits. The Durable Object output gate also holds the outgoing broadcast until the storage write is durable.

`get(id)` returns `{ id, state, txHash }` or null.

#### Timer

The alarm runs one tick. A tick does this:

1. Delete the final rows whose `updated_at` is more than 24 hours ago. A pending row stays whatever its age.
2. Read every pending row, lowest nonce first, and read the receipt of every hash in `sent_hashes` of every row with `eth_getTransactionReceipt`, in one JSON-RPC batch.
3. When a retry or a cancel is due for a row without a receipt (below), read the fees once: `eth_feeHistory` and `eth_maxPriorityFeePerGas` in one batch. A failed fee read stops the replacements, simulations and cancels of this tick. When the fees are known, simulate the batch of each row that is due for a retry in sequential JSON-RPC batches of at most 10 calls. These reads run before the exclusive section, so a slow RPC does not hold a submit.
4. In the exclusive section, read the pending rows again (a submit can have stored one since step 2) and, for each row:
   - A receipt for a hash in `cancel_hashes`: state `expired`, whatever the status of the receipt. A receipt for another hash (a signature of the user's batch) with status 1: state `succeeded` (the receipt status is the only input; it does not prove that Calibur ran the batch). Status 0: state `reverted`. `tx_hash` becomes the mined hash; `raw_tx` becomes null; `updated_at` is now. One `UPDATE` statement.
   - No receipt and a cancel is due: sign a cancel transaction at the same nonce with new fees, and store the new hash, bytes and fees, the hash in `sent_hashes` and in `cancel_hashes`, `attempts + 1` and `signed_at` in one `UPDATE` statement. Write one log line. A failed signature keeps the old bytes.
   - No receipt and a fee replacement is due: decode the stored bytes and sign them again with the new fees, and store the new hash, bytes and fees, the hash in `sent_hashes`, `attempts + 1` and `signed_at` in one `UPDATE` statement. Write one log line. A failed signature keeps the old bytes.
   - No receipt otherwise: keep the stored bytes.
5. After the section, broadcast the bytes of every row without a receipt, lowest nonce first: the same bytes again, the replacement or the cancel. A node can have lost a broadcast or dropped the transaction; the same bytes bring it back. "already known" is a success. "nonce too low" means that a mined transaction holds the nonce: the Sender sets `nonce_used` and the receipt read of a later tick finds the receipt. Any other failure changes nothing: the row keeps the stored bytes, and the next tick sends them again.
6. In the exclusive section, arm the next alarm 30 seconds ahead while a pending row remains. With no pending row, the Sender arms nothing, so an idle service costs nothing.

A tick never changes `next_nonce`. A failure of the receipt read changes no row: the tick writes `evm-relay: a Sender tick failed on chain <chainId>.` and still arms the next alarm.

One tick makes one HTTP request for the receipts, one more for the fees when a retry or a cancel is due, one `eth_estimateGas` batch request per 10 rows due for a retry (only when the fee read succeeded), and one `eth_sendRawTransaction` request per pending row without a receipt.

**Fee bump.** A fee replacement and a cancel use the same fees. The new `maxPriorityFeePerGas` is the larger of the priority fee now (see Gas price) and the old value plus 15 % (rounded up). The new `maxFeePerGas` is the larger of `maxFeeOf` in `src/chain.ts` (the rule of the relay route) and the old value plus 15 %. "The old value" is the value of the last signature of the row. Each bumped value is also at least the old value plus 1, so a fee of 0 goes up too. Nodes take a transaction at a used nonce only when both fees are higher than the old fees by at least about 10 to 12.5 %, and 15 % rounded up meets that.

A late transaction gets higher fees only when it needs them:

- Its `maxPriorityFeePerGas` is below the priority fee of the node, or its `maxFeePerGas` is below the next base fee plus that priority fee: it needs them now.
- Else, 3 minutes after its last signature (`ESCALATE_AFTER_MS`), and only while the bumped priority fee is at most 4 times the priority fee of the node (`MAX_PRIORITY_FEE_MULTIPLE`). Without this limit, a long deadline or a cancel that is not mined would let the 15 % bumps grow with no end.

The relayer pays the base fee of the block and at most the priority fee, never the full `maxFeePerGas`. The base fee follows the market with no absolute ceiling; on Ethereum, `readFees` still caps the reference priority fee at 0.5 gwei (`PRIORITY_FEE_RULES`), so sustained higher tip spikes escalate every 3 minutes up to at most 2.0 gwei.

**Retry.** A row is late when it has no receipt 25 seconds after its last signature (`REPLACE_AFTER_MS`, one tick less 5 seconds). So the first tick after the submit already handles a lone relay, about 30 seconds after its signature; a relay that joins an armed alarm waits at most about 55 seconds. A retry is due for a late row when the row is not cancelling, its batch deadline has not passed, `nonce_used` is 0, and the row was signed by the current relayer key.

A retry first simulates the transaction (`src/retry-simulation.ts`): `eth_estimateGas` on the latest state, with the caller, the calldata, the gas limit and the EIP-7702 authorization of the signed transaction. A batch can pass at the submit and revert later, for example when a bridge fee quote inside it ends.

- The simulation passes: replace the fee when the row needs higher fees (above), else send the stored bytes again.
- The simulation reverts: do not sign the batch again. On the first revert, set `revert_seen = 1` and send the stored bytes again. On the second consecutive revert, sign a cancel transaction (below), so the row ends as `expired` and costs 21000 gas, not the gas of a reverted batch. A `succeeds` or `unknown` simulation clears `revert_seen`.
- The RPC gives no answer, or an answer that is not a clear execution revert: sign nothing and send the stored bytes again.

When the original was mined just before the simulation, the simulation reverts because the batch nonce is used. The cancel is then harmless: its relayer nonce is used too, the node refuses it, and a later tick reads the receipt of the original.

**Fee replacement.** The signed fields (`to`, `data`, `gas`, the authorization list and the nonce) stay the same; the Sender reads them from `raw_tx`. After a replacement, either transaction can be mined, so the tick reads the receipt of every hash in `sent_hashes`.

**Deadline and cancel.** After the batch deadline, `execute` reverts, so the Sender does not replace the fee. For the first 60 seconds after the deadline (`CANCEL_AFTER_DEADLINE_MS`), it sends the same bytes again: the batch can still be mined, and then it reverts. When the deadline is more than 60 seconds in the past, the row has no receipt, `nonce_used` is 0 and the row was signed by the current relayer key, the tick signs a cancel transaction: from the relayer to the relayer, value 0, no data, gas limit 21000 (`CANCEL_GAS`), type 2, at the nonce of the row, with the bumped fees. The cancel needs no waiting time after the last signature. Like a fee replacement, its bytes, fees and hash are stored in one statement before the broadcast. The same cancel comes before the deadline when the simulation of a retry reverts (above).

From then on the row is cancelling. Each tick sends the stored cancel bytes again. When a cancelling row is late and needs higher fees (see the fee bump), the tick signs a new cancel at the same nonce with bumped fees. A cancelling row never signs the user's batch again. The receipt read still covers every hash in `sent_hashes`: a receipt for a hash of the user's batch ends the row as `succeeded` or `reverted`, as before; a receipt for a cancel hash ends it as `expired`, and `txHash` is that cancel hash. The public state of a cancelling row stays `pending` until a receipt comes; its `txHash` is the last signed hash, the cancel.

The cancel takes the nonce that the row holds, so it does not change `next_nonce` and reserves no new nonce. When the cancel is mined, the chain's pending count of the relayer passes that nonce, and the next submit takes `max(the pending count, next_nonce)` as before. An `expired` row is final: the address is free for a new relay at once, and the cleanup deletes the row 24 hours after it became final.

A row of an old relayer key (after a key change) gets no cancel, because the Sender has no old key to sign with. It keeps sending the same bytes until a receipt comes, as before.

**Cleanup.** A tick and a submit delete a final row 24 hours after its `updated_at`. No alarm runs only for the cleanup. After the cleanup, `GET /v1/relay/{id}` answers `404` for the row, and the same request sent again is a new relay. The route refuses it with `stale_request`: its deadline is near or past, or, for a batch that was executed, its Calibur sequence is used.

**History and counts.** When a row becomes final, one storage transaction updates the row, inserts its `history` row with the gas and the cost of the receipt, adds 1 to its `outcome_counts` entry and adds the cost to `meta.gas_spent_wei`. `history(query)` returns the pending rows and one page of final rows, newest first, at most 100 (`HISTORY_PAGE_MAX`); `before` is the `seq` cursor of the page before. `stats()` returns the counts, the gas spent, the relays of the last 24 hours and the mean cost of the last 20 relays (`RECENT_RELAYS_WINDOW`). The last two come from `history`, so they see at most 2000 rows.

**Charges.** In `deduct` mode the relay route gives the Sender the charge of each new relay with the job, and the Sender stores it in the transaction that stores the row. A `sponsor` relay and an operator transaction have no charge. The history shows the charge on a pending row and on a final row. When a charged row becomes final, the same transaction adds 1 to `meta.charged_relays`, its estimated cost to `meta.charged_estimated_wei`, its known receipt cost to `meta.charged_used_wei` (a cancel's cost included), and, only when the state is `succeeded`, its fee to `charge_taken`. A reverted or expired batch did not run its fee call, so it pays no fee. `stats().charges` returns these totals. The prune deletes the charge of a deleted history row and never lowers the totals. All sums are decimal text, because they can exceed 64 bits.

**Operator transactions.** A rebalance of the dashboard sends its transactions through the same `submit`, so the Sender stays the only owner of the relayer nonce. Such a job has a `note` (`approve` or `swap`, the operator's email and the amounts), no authorization and no user signature: its `evm_address` is the contract that the relayer calls (the token for an approval, the Uniswap router for a swap). The one-pending-row-per-address index thus allows one pending approval per token and one pending swap per chain. The timer treats the row like a relay: fee replacement, deadline and cancel.

**Key change.** `next_nonce` counts the nonces of one relayer account. When `RELAYER_PRIVATE_KEY` changes, the next submit sees another address than `meta.relayer`, deletes `next_nonce` and stores the new address, so its nonce is the pending count of the new account that the route read. Each row stores the address that signed it, and the pending nonce index is per relayer, so a pending row of the old key and a row of the new key can have the same nonce. The timer follows a pending row of an old key to its receipt and sends its bytes again, but never replaces its fee and never cancels it: the Sender has no old key to sign with.

**Known limits.**

- A nonce that another transaction of the relayer account took (the key used outside this service) never gets a receipt for the row: the row stays pending and its address stays busy.
- A pending row of an old relayer key gets no fee replacement and no cancel, since the Sender cannot sign for it. When its `maxFeePerGas` is below the base fee, it stays pending until the base fee falls below it, and its address stays busy for that time. New relays use the nonces of the new account, so they do not wait for it.
- A simulation judges the latest block. A batch whose inner quote ends in the next blocks can pass the simulation and still revert when it is mined.
- The Sender records a receipt at once and keeps no signed bytes after that. A reorganisation that drops the mined transaction leaves the row final.
- `succeeded` names the receipt, not the batch: the relay transaction was mined with status 1. When the key of the address itself clears or replaces its EIP-7702 delegation after the route read the chain and before inclusion, the type-2 call is a plain call that runs no Calibur code and, in `deduct` mode, no fee call, and the relay still ends `succeeded`. Only that key can do this, the wallet never does, and the relayer's cost is bounded by the gas limit as for any batch. A full proof (the Calibur logs or a sequence check per receipt) is a new mechanism and is not part of this service.
- All receipt reads of one tick go in one JSON-RPC batch. A provider with a small batch limit can refuse a tick with many pending rows and many replacements.

## Local run

Use Wrangler 4.151.3. Every package resolves from the repository root: `yarn install` at the root installs `@cloudflare/workers-types` and TypeScript. Do not run `npm install` in this directory.

```sh
yarn install   # at the repository root, once
cd services/evm-relay
yarn build         # tsc --noEmit on the Worker, on its tests and on the dashboard page (admin:typecheck)
yarn admin:build   # the build of the dashboard page into admin-dist/admin/; needed only with the dashboard on
yarn dev           # wrangler dev on port 8788
yarn test          # the deploy-script suites and the Jest suites in test/ and admin-app/
```

The tests of the Sender run its SQL on `node:sqlite`, which Node 22.13 and later load without a flag (Node prints an `ExperimentalWarning`). The Jest tests do not load `src/sender-object.ts` and `src/worker.ts`, because `cloudflare:workers` exists only in the Workers runtime.

Local state goes to `.wrangler/`, and local secrets go to `.dev.vars`. Git ignores both. Requests without an `Origin` header, such as `curl`, pass the CORS gate.

`yarn test` runs the `node --test` suites of the two deploy scripts, then the Jest suites of `test/` (the Worker) and `admin-app/` (the page). `yarn admin:test` runs only the suites of the page.

### Run the dashboard locally

The Worker serves the page from the build in `admin-dist/` (`wrangler.jsonc`, `assets.directory`). Git does not keep the build. Run `yarn admin:build` before `wrangler dev` with the dashboard on, and again after a change to `admin-app/`. Without the build, each file of the page answers `404`.

#### With the `access` provider

`dev/access-emulator.mjs` takes the place of Cloudflare Access, so the real gate runs on `wrangler dev` with no Cloudflare account. It makes a signing key in memory, serves its public key at `/cdn-cgi/access/certs`, shows a login page, and sends each other request to the Worker with a token that it signs. It binds to 127.0.0.1 only. Do not put it in front of a deployed Worker.

1. Start the emulator:

   ```sh
   cd services/evm-relay
   yarn access-emulator   # node dev/access-emulator.mjs; options: --port 8790 --upstream http://127.0.0.1:8788 --email-domain miden.team
   ```

2. Copy the three lines that it prints into `.dev.vars`:

   ```
   ACCESS_TEAM_DOMAIN=http://127.0.0.1:8790
   ACCESS_AUD=local-dev
   ADMIN_EMAIL_DOMAIN=miden.team
   ```

   Or give them to Wrangler on the command line: `yarn dev --var ACCESS_TEAM_DOMAIN:http://127.0.0.1:8790 --var ACCESS_AUD:local-dev --var ADMIN_EMAIL_DOMAIN:miden.team`.

3. Start the Worker in a second terminal: `yarn dev`.
4. Open `http://127.0.0.1:8790/admin/`. Type an email that ends in `@miden.team`. The emulator prints a 6-digit code in its terminal in place of an email. The code is for one use and expires after 10 minutes.

The emulator removes a `Cf-Access-Jwt-Assertion` header that the browser sends, and it does not send its session cookie to the Worker. It sets `Host` to the Worker's host and changes an `Origin` of its own page to the Worker's origin, so that the write check of the gate passes for the page and still refuses another site. Open `/cdn-cgi/access/logout` to sign out. The release check refuses the local team domain, so this setup cannot be deployed.

#### With the `google` provider

`dev/google-emulator.mjs` takes the place of Google, so the real `google` provider runs on `wrangler dev` with no Google project. It makes a signing key in memory and serves its public key at `/certs`. Its `/authorize` page is a form (an email and an "email verified" box), not a login: it accepts any email. The `hd` claim is the domain of the email, except for `gmail.com`, which gives no `hd`, as a consumer account. Its `/token` takes a code once, and checks the client id, the client secret, the redirect URI and the PKCE verifier. It listens on 127.0.0.1 or localhost only and refuses any other host. Do not use it for a deployed Worker: the Worker refuses `GOOGLE_OIDC_BASE` unless `ADMIN_ORIGIN` is a loopback `http:` origin.

The emulator has fixed development values: the client id `local-dev.apps.googleusercontent.com` and the client secret `local-dev-client-secret`. They are not secret.

1. Start the emulator:

   ```sh
   cd services/evm-relay
   yarn google-emulator   # node dev/google-emulator.mjs; options: --port 8792 --host 127.0.0.1
   ```

2. Add the two secrets to your own `.dev.vars` (remove the `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` lines if they are there: the Worker refuses the variables of both providers):

   ```
   GOOGLE_CLIENT_SECRET=local-dev-client-secret
   ADMIN_SESSION_SECRET=<64 hex characters, for example the output of: openssl rand -hex 32>
   ```

3. Start the Worker in a second terminal on a free port, here 8789, with the variables on the command line:

   ```sh
   npx wrangler@4.151.3 dev --port 8789 \
     --var GOOGLE_CLIENT_ID:local-dev.apps.googleusercontent.com \
     --var ADMIN_EMAIL_DOMAIN:miden.team \
     --var ADMIN_ORIGIN:http://127.0.0.1:8789 \
     --var GOOGLE_OIDC_BASE:http://127.0.0.1:8792
   ```

4. Open `http://127.0.0.1:8789/admin/` (exactly the origin of `ADMIN_ORIGIN`: `localhost` is another origin and answers `404`). The page redirects to `/admin/signin`. Sign in, type an email that ends in `@miden.team`, and keep "email verified". A `gmail.com` email, an email of another domain, or an email that is not verified shows the `domain` error.

The cookies on this origin are `relay_admin` and `relay_signin`, with no `Secure` attribute. To test the real Google with a local Worker, leave out `GOOGLE_OIDC_BASE`, use the client id and secret of a Google OAuth client, and add `http://127.0.0.1:8789/admin/auth/callback` to its authorized redirect URIs.

The dashboard reads the chains with the key and the RPC URLs of `.dev.vars`, and a rebalance there sends real transactions on those chains.

For work on the page alone, use the mock: it has the dashboard routes with seeded data and no Worker.

1. Start the mock: `yarn admin-mock` (`dev/admin-mock.mjs`, port 8791). It serves the build in `admin-dist/` on `http://127.0.0.1:8791/admin/`, with the CSP of the Worker.
2. Start the Vite dev server in a second terminal: `yarn admin:dev`. Open `http://127.0.0.1:5174/admin/`. Vite reloads the page after a change, and sends `/admin/api`, `/admin/auth` and `/__mock` to the mock.

A `?mock=` value on the page URL, before the hash, selects a data set or an error case (for example `?mock=sponsor,zero_gas#configuration`). The header comment of `dev/admin-mock.mjs` gives the full list of switches.

## API contract

This section is the reference for the wallet client. The five routes implement it.

All amounts are decimal strings in token base units. Addresses and hashes are lower-case hex in responses. The zero address means the native coin.

`GET /v1/chains` returns the chains that the Worker serves. The wallet must not show a deposit address for a chain that the relay does not serve, so it reads this route when the Deposit flow opens, before it has an address to send to `/v1/account`.

```
200 { mode: "sponsor" | "deduct",
      executor: <address of the relayer; the same value as the executor of /v1/account>,
      chains: [ <chain id as a JSON number>, … ] }
```

- `chains` lists the served chain ids in ascending order: each chain with an `RPC_URL_<chainId>` secret, from the same parse that the other routes use. A chain that an operator paused (see Chain controls) is not listed. `/v1/account` and `/v1/relay` accept exactly these chains, unless an operator paused one after the read, and answer `unsupported_chain` for every other chain, also for a chain that has a `chains` entry in `RELAY_CONFIG` and no RPC URL. With no `RPC_URL_` secret, `chains` is `[]`.
- The body has only these three fields: no RPC URL, no fee, no fee recipient, no target list and no other config value.
- The route makes no RPC call. It reads the control of each served chain from its Sender (kept 10 seconds per isolate) and leaves out a paused chain. A control that cannot be read, with no known value, gives `503 service_unavailable`. The caller IP is charged on `read:<CF-Connecting-IP>`.
- The 200 response has `Cache-Control: private, max-age=10`. An operator can pause a chain at any time.
- Errors: `403 origin_not_allowed` for an origin outside `ALLOWED_ORIGINS`, `429 rate_limited`, `405 method_not_allowed` for a method other than `GET` (`Allow: GET`), and `503 service_unavailable` when a variable does not parse, the read rate limit binding is missing, or `RELAYER_PRIVATE_KEY` is missing or not a valid key (the same answer as `/v1/account`).

`GET /v1/account?chainId=<int>&address=<0x40hex>[&tokens=<comma list of 1 to 16 addresses; zero address = native coin>]` returns everything the wallet needs to sign:

```
200 { chainId, address,
      mode: "sponsor" | "deduct",
      executor: <address of the relayer; the only account that may execute the batch>,
      feeRecipient: <address> | null,
      needsAuthorization: <boolean; true when the address does not delegate to the pinned Calibur>,
      authorizationNonce: <number; the pending transaction count of the address>,
      salt: <0x64hex; the Calibur EIP-712 domain salt of the address>,
      sequence: "<decimal; getSeq(RELAY_NONCE_KEY) of the address>",
      feeTokens: [ <address; the zero address first> ],
      allowedTargets: [ <address> ] | null,
      balances: [ { token, balance } ],
      relayerFunded: <boolean> | null,
      sponsorsRecovery: <boolean> }
```

- The wallet signs with `batchNonce = batchNonceOf(sequence)`.
- `feeTokens` lists the tokens that the chain takes a fee in, in `deduct` mode: the zero address (the native coin) first, then the `feeTokens` of the config in config order. The fee itself comes from `POST /v1/quote`. In `sponsor` mode `feeTokens` is `[]` and `feeRecipient` is `null`, whatever the config holds.
- `allowedTargets` is the operator's list when one is set (see Chain controls), else the chain's list, else the distinct targets of its call rules (its `allowedCalls`, else its default rules) in rule order. It is empty for a chain with no rules, which relays no call. `null` is kept in the shape for older Workers, which relayed any call on a chain without a list. The wallet can check its calls against it before it signs. The answer does not have the call rules: `POST /v1/relay` and `POST /v1/quote` apply them.
- `balances` has one entry for each token of the `tokens` query, in query order, and is `[]` without `tokens`. The tokens need not be fee tokens.
- `relayerFunded` is `false` in `sponsor` mode when the relayer balance is below the sponsor reserve: 1,000,000 gas (`SPONSOR_RESERVE_GAS`, the gas of about four deposit batches) at the relay's `maxFeePerGas` (4 times the base fee plus the priority fee). The wallet then starts no new deposit, so the user sends no funds to a deposit address that the relay cannot serve. The answer stays `200` with every other field, because a deposit whose funds are at the address can still try `POST /v1/relay`, which keeps its own exact check. In `deduct` mode the field is `null`: there `POST /v1/estimate` and `POST /v1/quote` answer `relayer_unfunded`.
- `sponsorsRecovery` is `true` when the chain can relay the recovery calls of The Compact: its target list, when it has one, has The Compact, and its call rules, when it has them, name all four calls. The default rules of Arc (5042) do not name them, so Arc answers `false`. It has the same value in both gas modes. It says nothing about the locks of the address or about the recovery limits. A Worker without this field does not know `recovery` and refuses it as an unknown field.
- Errors: `invalid_request` for a bad `chainId` or `address`, for the relayer's own address, and for a bad `tokens` value: an empty value, a value that is not an address, a token that occurs two times (in any case), more than 16 tokens, or a second `tokens` parameter. `unsupported_chain` for a chain that the Worker does not serve (it has no `RPC_URL_<chainId>`).

`POST /v1/quote` (`deduct` mode) gives the fee of a batch before the wallet signs it:

```
{ chainId: <number>, evmAddress,
  calls: [ { to: <0x40hex>, value: "<decimal string>", data: "<0x hex, even length, may be 0x>" } ],   1 to 7 calls, without the fee call
  feeToken: <0x40hex; the zero address is the native coin>,
  authorization?: true | false }
→ 200 { chainId, token: <the fee token>, recipient: <feeRecipient>,
        fee: "<base units of token>", gas: "<decimal; the quote gas>",
        sequence: "<decimal; the next Calibur relay sequence>",
        validUntil: <JSON number; unix seconds, now + 120>, signature: <0x130hex> }
```

- `calls` are the calls of the batch in the order the wallet will sign them, without the fee call; the same rules as the calls of `POST /v1/relay`. The wallet then signs the calls with `buildFeeCall({ token, recipient, amount: fee })` as the last call.
- `authorization`: true when the relay will carry an EIP-7702 authorization, false when not. Without it, the chain decides: true when the address does not delegate to the pinned Calibur.
- Submit the quote's `gas`, `validUntil` and `signature` with the batch. Use `batchNonceOf(sequence)` for the batch nonce.
- The response has `Cache-Control: private, no-store`.
- The caller IP is charged on `read:<CF-Connecting-IP>` and the address on `read-address:<evmAddress>`, as `GET /v1/account`.
- Errors: `400 fee_not_needed` in `sponsor` mode (for any body, before the body is read); `invalid_request` for a malformed body, an unknown field, 0 or more than 7 calls, a non-boolean `authorization` or the relayer as `evmAddress`; `unsupported_chain`; `target_not_allowed` for a call of the request outside `allowedTargets` or one that matches no rule of `allowedCalls` (the fee call is not checked); `fee_token_not_accepted`; `409 simulation_failed` when the calls revert and the relayer can pay the signed calibration estimate at the relay's `maxFeePerGas`; `503 relayer_unfunded` when the relayer balance is below that lower bound after a failed simulation or below the quote gas after a successful simulation; `503 price_unavailable`; `502 rpc_unavailable`; `rate_limited`, `origin_not_allowed`, `method_not_allowed` (`Allow: POST`), `payload_too_large` and `service_unavailable`.

`POST /v1/estimate` (`deduct` mode) gives the fee of a batch before the funds are at the deposit address (see Estimate):

```
{ chainId: <number>, evmAddress,
  calls: [ { to: <0x40hex>, value: "<decimal string>", data: "<0x hex, even length, may be 0x>" } ],   1 to 7 calls, without the fee call
  feeToken: <0x40hex; the zero address is the native coin>,
  authorization?: true | false }
→ 200 { chainId, token: <the fee token>, recipient: <feeRecipient>,
        fee: "<base units of token>", gas: "<decimal; the quote gas>" }
```

- The body is the body of `POST /v1/quote`, with the same rules. `evmAddress` is the deposit address, and `authorization` has the same meaning: without it, the chain decides for `evmAddress`.
- Build the calls with a tiny amount of the token. The Worker simulates them as the relayer with a simulated ERC-20 balance override where the probe finds a slot, falling back to the relayer's real balance when no balance storage slot exists.
- The answer has no `sequence`, no `validUntil` and no `signature`. It is for display, and for the amount that the wallet holds back for the fee. Ask `POST /v1/quote` for the fee to sign once the funds are at the address.
- The response has `Cache-Control: private, no-store`. The caller IP and the address are charged as for a quote.
- Errors: the same codes as `POST /v1/quote`. `409 simulation_failed` when the calls revert as the relayer (for example, the relayer holds none of the token yet); the wallet then shows its fee limit.

`POST /v1/relay` with

```
{ chainId: <number>, evmAddress,
  calls: [ { to: <0x40hex>, value: "<decimal string>", data: "<0x hex, even length, may be 0x>" } ],
  batchNonce: "<decimal; the FULL Calibur nonce: RELAY_NONCE_KEY << 64 | sequence>",
  salt: <0x64hex>, deadline: <JSON number; unix seconds>,
  signature: <0x130hex>,
  authorization?: { address, chainId: <number>, nonce: <number>, r: <0x64hex>, s: <0x64hex>, yParity: 0 | 1 },
  quote?: { gas: "<positive uint64 decimal string>", validUntil: <JSON number; unix seconds>, signature: <0x130hex> },
  recovery?: { lockId: "<decimal uint256; the ERC-6909 id of the lock in The Compact>" } }
→ 200 { id, state: "pending" | "succeeded" | "reverted" | "expired", txHash }
```

- `state`: `pending` until a transaction of the relay is mined. `succeeded`: the relay transaction was mined with status 1; this does not prove that Calibur ran the batch (see the known limits). `reverted`: the batch transaction was mined and reverted. `expired`: the batch was not executed and never will be; the Sender cancelled it after its deadline, or before it because the batch of a late relay reverts in simulation, and `txHash` is the cancel transaction. `succeeded`, `reverted` and `expired` are final.
- `calls` has 1 to 8 calls. `to` is not the zero address. `value` is below 2^256. Addresses and data can be in any case.
- `id` is the EIP-712 digest of the batch, lower case. `txHash` is always present.
- The server builds the batch from `calls` exactly as the request sends them, in the same order, and never adds, removes or changes a call. The request authenticates itself through the signature; there is no login.
- In `deduct` mode the batch must include `quote` and end with a transfer of the quoted fee to the configured recipient. It must include at least one other call. The one exception is a request with `recovery`.
- With `recovery` in `deduct` mode, the batch is exactly one recovery call of The Compact, with no fee call and no `quote` (see Recovery with no fee). A batch that is not a permitted recovery call, or a lock that the chain does not show, gives `400 recovery_not_sponsored`. In `sponsor` mode the field has no effect.
- A malformed fee call or an incorrect recipient gives `400 fee_too_low`. A missing, expired or mismatched quote, or a signed batch that exceeds the quote's gas allowance, gives `400 invalid_fee_quote`.
- When `allowedTargets` is not null, every call goes to an address in it, except the fee call in `deduct` mode. A chain with call rules also refuses a call to one of these addresses that matches no rule, with the same `target_not_allowed`.
- The same request sent again returns the stored relay in its current state (any of the four), not a new transaction, whatever its deadline now is. The id is the digest, so a request with another signature encoding of the same batch also returns it.
- A `batchNonce` whose key is not `RELAY_NONCE_KEY` is `invalid_request`. For a relay that the Sender does not hold, a deadline 60 seconds or less from now, or more than 24 hours and 5 minutes from now, is `stale_request`.
- Send `authorization` when `/v1/account` says `needsAuthorization`, with `nonce` = `authorizationNonce`. For an address that delegates already, the server ignores it.

`GET /v1/relay/{id}[?chainId=<int>]` → `200 { id, state: "pending" | "succeeded" | "reverted" | "expired", txHash }` or `404 not_found`. The states mean the same as for `POST /v1/relay`.

- `{id}` is `0x` and 64 hex characters, in any case. Another value is `404 not_found`, before the rate limit.
- The caller IP is charged on `read:<CF-Connecting-IP>`.
- The id does not name its chain, so the route asks the Sender of each served chain in chain id order until one knows the id. With `chainId`, it asks only that chain: an unknown chain is `unsupported_chain`, a bad value `invalid_request`.
- The route reads the Sender storage only, never the chain. The timer of the Sender updates `state` and `txHash`. While the relay is `pending`, `txHash` is the last signed hash: a fee replacement or a cancel changes it. Once final, `txHash` is the hash that was mined, which can be an earlier hash than the last one. For `expired`, it is the mined cancel.
- A final relay is deleted 24 hours after it became final; the route then answers `404`.

An error body contains `error`, `message` and optional fields `retryAfter` and `id`.

| Code | Status | Meaning |
| --- | --- | --- |
| `invalid_request` | 400 | The request is malformed |
| `unsupported_chain` | 400 | The Worker does not serve the chain: it has no `RPC_URL_<chainId>`, or an operator paused it |
| `target_not_allowed` | 400 | A call goes to an address that is not in the chain's `allowedTargets` or in the operator's list, or matches no rule of its `allowedCalls` |
| `fee_too_low` | 400 | The last call of a deduct batch must pay the configured fee recipient |
| `invalid_fee_quote` | 400 | The quote is missing, expired, does not match the fee terms, or covers less gas than the signed estimate |
| `fee_token_not_accepted` | 400 | In `deduct` mode, the fee token is not the native coin and not in the chain's `feeTokens` |
| `fee_not_needed` | 400 | `POST /v1/quote` or `POST /v1/estimate` in `sponsor` mode: the relayer pays the gas |
| `recovery_not_sponsored` | 400 | In `deduct` mode, a request with `recovery` whose batch is not a permitted recovery call, or whose lock the chain does not show |
| `bad_signature` | 400 | The signature or the authorization does not verify |
| `stale_request` | 409 | The deadline of a relay that the Sender does not hold is too near or too far, the authorization is missing or has an old nonce, or the sequence in `batchNonce` is not the current `getSeq(RELAY_NONCE_KEY)` of the address (an earlier batch used it, or the chain has not reached it): read `/v1/account` and sign again |
| `simulation_failed` | 409 | The batch fails in simulation |
| `busy` | 409 | Another relay is open for the address; the body also carries its `id` |
| `relayer_unfunded` | 503 | The relayer account cannot pay the gas |
| `price_unavailable` | 503 | In `deduct` mode, no price source gives a price of the native coin or the fee token, and no kept price is 300 seconds old or younger. Try again later |
| `rpc_unavailable` | 502 | The chain RPC does not answer |
| `rate_limited` | 429 | Too many requests. The response has `Retry-After: 60` and `retryAfter: 60`. For a recovery limit, both values are 1 to 3600 seconds |
| `origin_not_allowed` | 403 | The `Origin` is not in `ALLOWED_ORIGINS`, or a preflight asks for a method or header the API does not allow |
| `not_found` | 404 | The route or the relay does not exist |
| `method_not_allowed` | 405 | The route does not allow the method. The `Allow` header names the method |
| `payload_too_large` | 413 | The body is over 64 KiB |

Two more codes report a broken deployment, not a bad request: `service_unavailable` 503 (a variable does not parse or a binding is missing) and `internal_error` 500 (an unexpected failure).

## Operator dashboard

The Worker serves an operator dashboard under `/admin`: a page (`admin-dist/admin/index.html`, the build of `admin-app/`) and its API. The page has three tabs, and the URL hash holds the tab (`#overview`, `#transactions`, `#configuration`, and `#configuration/<chainId>` for one chain):

- **Overview**: the chains that need attention, the summary cards, and one card for each served chain with the balances of the relayer, a low-gas warning and the relay counts. A chain card has `Rebalance` (sell a stable token of the relayer for the native coin; the sheet has a token selector when the chain has more than one stablecoin), `Pause` or `Resume`, and a `Configure` link to the Configuration tab.
- **Transactions**: the transactions of each chain.
- **Configuration**: the gas mode card (see Gas mode), then one row for each chain with pause or resume and the allowed contracts. `Edit` opens the editor of the allowed contracts (see Chain controls).

The page has a light, a dark and a system theme. "Sign out" is in the account menu. `admin-app/CONVENTIONS.md` gives the other facts of the page. The dashboard is off by default. It is on only when the three variables below are set.

### Access

The dashboard has two sign-in providers. `parseAdminAuth` (`src/config.ts`) selects one from the variables that are set:

- `access`: Cloudflare Access signs the operator in. Each request holds an Access token. Variables: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_EMAIL_DOMAIN`.
- `google`: the Worker signs the operator in with a Google account of one Google Workspace domain, and keeps its own signed session cookie. This provider needs no Cloudflare Zero Trust. Variables: `GOOGLE_CLIENT_ID`, `ADMIN_ORIGIN`, `ADMIN_EMAIL_DOMAIN`, and the secrets `GOOGLE_CLIENT_SECRET` and `ADMIN_SESSION_SECRET`.

Set the variables of one provider only. Variables of both providers, a partial set, or a value that does not parse make each `/admin` path answer `503 service_unavailable`, and the error log names the variable (never its value). With no provider variable set, the dashboard is off. `GET /admin/api/overview` gives the provider in `auth.provider`, so the page shows "Sign out" only for `google`.

#### The `access` provider (Cloudflare Access)

The dashboard hostname is a custom domain of this Worker. A Cloudflare Access application protects that hostname with the One-time PIN login and a policy "emails ending in @miden.team". The `workers.dev` URL has no Access, because the wallet calls it. Without a custom domain, the dashboard can use the host of the wallet URL: then an Access application protects only the path `/admin` of that host (see Turn on the operator dashboard). Thus the Worker checks each `/admin` request itself (`src/admin/gate.ts`), on every hostname:

1. Access sends a signed token (a JWT) in the header `Cf-Access-Jwt-Assertion`. The Worker reads the signing keys from `<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` and keeps them for 1 hour. A token with an unknown key id reads the keys again, at most once each 60 seconds.
2. The token must be RS256, signed by a key of that list, with `iss` equal to `ACCESS_TEAM_DOMAIN`, `aud` that holds `ACCESS_AUD`, and `exp` and `nbf` valid (60 seconds of clock difference are allowed). Else the Worker answers `401 unauthorized`.
3. The `email` of the token, in lower case, must end in `@` and `ADMIN_EMAIL_DOMAIN` exactly. `a@evil-miden.team` and `a@x.miden.team` are refused. Else the Worker answers `403 forbidden`. This repeats the Access policy on purpose.
4. A request that is not `GET` must have an `Origin` equal to the origin of the request URL and a JSON content type. Else the Worker answers `403 forbidden`.

The check comes before the route match, so a caller without a token learns nothing about the routes. No log line holds a token or an email.

| Name | Kind | Purpose |
| --- | --- | --- |
| `ACCESS_TEAM_DOMAIN` | Worker variable | The Access team domain, `https://<team>.cloudflareaccess.com`, with no path and no trailing slash. The local emulator uses `http://127.0.0.1:<port>` |
| `ACCESS_AUD` | Worker variable | The Application Audience (AUD) tag of the Access application, 64 hex characters. The local emulator uses `local-dev` |
| `ADMIN_EMAIL_DOMAIN` | Worker variable | The email domain of the operators, for example `miden.team`, lower case and without `@` |
| `ASSETS` | Static assets binding | The files of the page, from the build in `admin-dist/` (`yarn admin:build`). `run_worker_first` is `true`, so the platform never serves a file before the Worker. The gate reads a file through this binding only after the check |

With none of the three variables set, each `/admin` path answers `404 not_found`, as an unknown route does. With only some of them set, or with a value that does not parse, each `/admin` path answers `503 service_unavailable`, and the public API works as before. In this provider the paths of the `google` provider (`/admin/signin`, `/admin/signin.js` and `/admin/auth/...`) answer `404 not_found` after the token check.

#### The `google` provider (Google sign-in)

The Worker does the OAuth 2.0 authorization code flow with PKCE (S256), `state` and `nonce` itself (`src/admin/google.ts`), then sets its own session cookie (`src/admin/session.ts`). The dashboard answers only on `ADMIN_ORIGIN`: an `/admin` request on another origin (for example the `workers.dev` URL of the wallet, when `ADMIN_ORIGIN` is a custom domain) answers `404 not_found`. The redirect URI is always `<ADMIN_ORIGIN>/admin/auth/callback`; the Worker never builds it from the `Host` of the request.

| Route | Method | Session | Purpose |
| --- | --- | --- | --- |
| `/admin/signin` | GET | not needed | The sign-in page (`admin-dist/admin/signin.html`, built from `admin-app/public/signin.html`), with the page CSP |
| `/admin/signin.js`, `/admin/style.css` | GET | not needed | The two files of the sign-in page. No other file is public |
| `/admin/auth/login` | GET | not needed | Makes `state`, `nonce` and a PKCE verifier (32 random bytes each), keeps them in the signed sign-in cookie for 10 minutes, and redirects to Google with `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email`, `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`, `hd=<ADMIN_EMAIL_DOMAIN>` and `prompt=select_account` |
| `/admin/auth/callback` | GET | not needed | Checks `state`, sends the code and the verifier to the token endpoint (5 seconds), checks the ID token, sets the session and redirects to `/admin/` |
| `/admin/auth/logout` | POST | not needed | Removes the session cookie and answers `204`. The write check applies (same `Origin`, JSON content type) |
| `/admin` and `/admin/` | GET | needed | Without a session: `302` to `/admin/signin` |
| Every other `/admin` path | any | needed | Without a session: `401 unauthorized`, before the route match, so a caller without a session learns nothing about the routes |

The callback checks the ID token: an RS256 signature by a key of `https://www.googleapis.com/oauth2/v3/certs` (kept for 1 hour, as the Access keys), `iss` `https://accounts.google.com` or `accounts.google.com`, `aud` (and `azp`, when present) equal to `GOOGLE_CLIENT_ID`, `exp`, `iat` and `nbf` (60 seconds of clock difference), and `nonce` equal to the nonce of the sign-in cookie. Then it checks the account: `email_verified` is `true`, `hd` is `ADMIN_EMAIL_DOMAIN` (in lower case), and the email ends in `@` and `ADMIN_EMAIL_DOMAIN` exactly. A consumer Google account has no `hd` and is refused, also when its email is of the domain. Each failure redirects to `/admin/signin?error=<code>` and sets no session. The code is one of a fixed set, and no answer holds a value of the request:

| Code | Cause |
| --- | --- |
| `denied` | Google returned an `error` (for example, the operator cancelled) |
| `state` | No valid sign-in cookie (missing, expired, tampered, or in the header two times), or `state` is not the state of the cookie |
| `failed` | No code, the code exchange failed or timed out, or the ID token failed a check of its signature, issuer, audience, time or nonce |
| `domain` | A valid ID token of an account outside the Workspace domain, or with an email that is not verified |

Every callback answer removes the sign-in cookie. The redirects and the auth routes have `Cache-Control: private, no-store`, the dashboard headers, and no CORS header. No log line holds a code, a token, a secret or an email.

**Cookies.** A cookie value is `<base64url(JSON payload)>.<base64url(HMAC-SHA256)>`, with the key `ADMIN_SESSION_SECRET`. The HMAC input starts with a purpose label, so a sign-in cookie is never a valid session cookie. The Worker checks the HMAC with WebCrypto (constant time), then the version, the purpose, the time and, for a session, the email domain again, on each request. A cookie that fails a check is the same as no cookie. A cookie name that is in the `Cookie` header two times is refused.

| Cookie | Payload | Attributes |
| --- | --- | --- |
| `__Host-relay_admin` (session) | `{ v: 1, email, iat, exp }`, 12 hours (`SESSION_SECONDS`) | `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200` |
| `__Host-relay_signin` (sign-in) | `{ v: 1, state, nonce, verifier, iat, exp }`, 10 minutes | `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600` |

`SameSite=Lax`, because the callback arrives from a cross-site redirect of Google. The write check stops a cross-site write. When `ADMIN_ORIGIN` is a loopback `http:` origin (local development), the names are `relay_admin` and `relay_signin`, with no `__Host-` prefix and no `Secure` attribute.

**Sessions cannot be revoked one by one.** The Worker keeps no session store: a session cookie is valid until its `exp`. "Sign out" removes the cookie from that browser only: a copy of the cookie stays valid. A session also stays valid for a person whose Workspace account was removed. To end every session at once, set a new `ADMIN_SESSION_SECRET` (`wrangler secret put ADMIN_SESSION_SECRET`, or the deploy secret). A change of `ADMIN_EMAIL_DOMAIN` also ends the sessions of the old domain.

**Google project.** In the Google Cloud console of the Workspace, make an OAuth client of the type "Web application" with the authorized redirect URI `<ADMIN_ORIGIN>/admin/auth/callback`, and set the consent screen to "Internal", so only accounts of the Workspace can sign in. The scopes are `openid` and `email`. The names of the console menus can change.

### Routes

| Route | Method | Purpose |
| --- | --- | --- |
| `/admin` | GET | Redirects to `/admin/` (`google` provider with no session: to `/admin/signin`) |
| `/admin/` and `/admin/<file>` | GET | The page and its files |
| `/admin/signin`, `/admin/signin.js` | GET | `google` provider only: the sign-in page and its script, with no session |
| `/admin/auth/login` | GET | `google` provider only: starts the sign-in and redirects to Google |
| `/admin/auth/callback` | GET | `google` provider only: the redirect URI. Finishes the sign-in and sets the session |
| `/admin/auth/logout` | POST | `google` provider only: removes the session cookie |
| `/admin/auth/sender/login` | GET | `google` provider only, session needed: starts the connection of the alert sender and redirects to Google (see Low-gas email alerts) |
| `/admin/api/overview` | GET | The balances, the gas status and the counts of each served chain, and the `alerts` view of the signed-in operator |
| `/admin/api/transactions` | GET | One page of the history of a chain (`chainId`, `limit` 1 to 100, default 25, and `before`, the cursor) |
| `/admin/api/swap/quote` | POST | A quote of a rebalance |
| `/admin/api/swap` | POST | The next transaction of a rebalance |
| `/admin/api/swap/status` | GET | The state of a rebalance transaction |
| `/admin/api/bridge/quote` | POST | A quote of a gas bridge (`{ fromChainId, toChainId, amountIn }`) |
| `/admin/api/bridge` | POST | Send a gas bridge (`{ fromChainId, toChainId, amountIn, minAmountOut }`) |
| `/admin/api/bridge/status` | GET | The NEAR Intents state of a gas bridge (`depositAddress`) |
| `/admin/api/chains/pause` | POST | Pause or resume a chain (`{ chainId, paused }`) |
| `/admin/api/chains/targets` | POST | Set the target list of a chain, or remove it (`{ chainId, targets }`) |
| `/admin/api/gas-mode` | POST | Set the gas mode of the Worker, or remove the dashboard value (`{ mode }`: `sponsor`, `deduct` or `null`) |
| `/admin/api/rpc` | POST | Set the RPC endpoint of a chain, or remove the dashboard endpoint (`{ chainId, url }`, `url` `null` to remove) |
| `/admin/api/audit` | GET | One page of the change log, newest first (`limit` 1 to 100, default 25, and `cursor`, the `nextCursor` of the page before) |
| `/admin/api/alerts` | POST | Turn the low-gas alerts of the signed-in operator on or off (`{ enabled }`) |
| `/admin/api/alerts/sender` | POST | `google` provider only: disconnect the alert sender (`{ connected: false }`) |
| `/admin/api/alerts/test` | POST | `google` provider only: send one test email to the signed-in operator (`{}`) |

A wrong method answers `405 method_not_allowed` with an `Allow` header. An unknown `/admin/api/` path answers `404 not_found`. The `access` provider answers `404 not_found` on the paths that are for the `google` provider only, after the token check. `src/admin/contract.ts` gives the body of each route. The `google` provider section above gives the session rules of each route.

Each dashboard response has `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`, and no CORS header. An API response has `Cache-Control: private, no-store`. A file of the page has `Cache-Control: private, no-cache` and this policy:

    Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'

### Overview

`GET /admin/api/overview` reads each served chain in one JSON-RPC batch: the native balance, the balance of each fee token, and the fees. A chain whose read or whose Sender fails is reported as `unavailable`; the other chains still answer. The gas status of a chain is the number of relays that the native balance can pay (`relaysLeft`): the balance divided by the cost of one relay. That cost is the mean cost of the last 20 relays, else an estimate of 250 000 gas (`FALLBACK_RELAY_GAS`) at the current fee. Under 100 relays (`LOW_RELAYS_LEFT`) the level is `low`, and under 25 (`CRITICAL_RELAYS_LEFT`) it is `critical`.

In `deduct` mode the overview and the transaction list also show, for each relay and as a total for each chain, three values: the estimated gas cost, the fee that the batch paid (taken), and the gas cost of the mined transaction (used). The page shows their difference in USD at the current price of the native coin, which is not the price at the time of each relay.

### Chain controls

An operator can change two controls of each served chain at run time. The Sender of the chain stores them, so they survive a deploy and a restart.

**Pause.** While a chain is paused, `GET /v1/chains` does not list it, and `GET /v1/account`, `POST /v1/quote`, `POST /v1/estimate` and `POST /v1/relay` answer `400 unsupported_chain` with the same body as for a chain that the Worker does not serve, also for a relay that the Sender holds (read it with `GET /v1/relay/{id}`). The Sender also refuses a new relay itself. A pending relay still finishes: the timer does not change. `GET /v1/relay/{id}` still answers and reads no control, and every `/admin` route still works for the chain, the rebalance included.

**Targets.** An operator can set a list of 1 to 32 (`MAX_TARGETS`) distinct addresses, none of them the zero address, each with a label of 1 to 40 (`MAX_TARGET_LABEL`) printable characters or null. The list is the target rule of the chain in the relay, quote and estimate routes (`target_not_allowed`) and the `allowedTargets` of `GET /v1/account`. Its effect depends on the deploy config of the chain:

- **A chain with call rules** (its `allowedCalls`, else the default rules; see Call rules). The rules stay: a call must match a rule and go to an address of the list. The list can thus only narrow the rules, which is how an operator turns a bridge off and on for one chain. The route refuses an address that no rule of the chain names (`400 invalid_request`). When a deploy changes the rules later, an address of a stored list that no rule names any more is left out, and a list with no address left relays no call.
- **A chain with `allowedTargets`.** The list takes the place of `allowedTargets`. It can name an address that `RELAY_CONFIG` does not.

In `deduct` mode the checked fee call is still outside the rule. `targets: null` removes the list, so the deploy config applies again. A list cannot be empty: pause the chain to stop every call. The Sender does not check targets, only the routes do. The `control` of the overview gives `rules` (the chain has call rules) and `deploy` (the `allowedTargets` of the chain, else the distinct targets of its rules; empty for a chain with no rule, which relays no call).

`POST /admin/api/chains/pause` takes `{ chainId, paused }` and `POST /admin/api/chains/targets` takes `{ chainId, targets }`. The parse is strict: an unknown field is refused, a label is trimmed and refused (not cut) when it is empty, too long or holds a control or format character, and a repeated address in any case is refused (`400 invalid_request`). `chainId` must be served by the deploy config; a paused chain is valid. Both routes answer `{ chainId, control }` with the controls after the change, and the Sender records the operator email and the time. The same value again is a change too. `GET /admin/api/overview` gives the `control` of each chain, read from its Sender; an `unavailable` chain has its control when the Sender answered it, else `null`.

**Cache.** Each isolate keeps the control of a chain for 10 seconds (`CONTROL_CACHE_MS`). A write updates the cache of the isolate that ran it, so the change applies there at once. Other isolates apply it at most 10 seconds later; for a pause, the Sender refuses a new relay in that time in any case, and a new target list can be up to 10 seconds late. When a control read fails, the isolate uses its last value, also an expired one. With no value, the public route answers `503 service_unavailable`: the Worker never uses `RELAY_CONFIG` in place of a control that it could not read. A cold cache makes one Durable Object read for each request until one answers.

### Gas mode

An operator can change the gas mode of the Worker at run time. One value applies to every chain. The gas mode in effect is the dashboard value when one is set, else `GAS_MODE`. The dashboard value lasts across deploys and restarts until an operator removes it: a deploy that changes `GAS_MODE` does not change the mode in effect while a dashboard value is set. To remove the dashboard value, select "Reset to deploy config" on the gas mode card of the Configuration tab.

**Before you select `deduct`.** These facts apply to the operator:

- The page lets you select `deduct` only when the deploy config passes the `deduct` rules for every served chain (see `deduct` needs more config, below).
- The wallet pays the fee to `relay.feeRecipient` of the wallet-config document, else to `relay.executor`. The Worker accepts a fee only to its own fee recipient (`RELAY_CONFIG.feeRecipient`, else the relayer address). Set `deduct` only when the address in the wallet-config document is the fee recipient of the Worker. The Worker cannot check this.
- A batch that a wallet quoted in the old mode is refused at relay time, and nothing is sent (see A change between a quote and a relay, below). The wallet must read the account and quote again.

**Storage.** One more instance of the Sender Durable Object class, named `settings`, keeps the value (`src/gas-mode.ts`). A Sender of a chain is named by its decimal chain id, so this name is never a chain. The instance keeps only the global settings in a table of its own and never takes a relay. It needs no new binding, no new class and no migration.

**The public routes.** `GET /v1/chains` (`mode`), `GET /v1/account` (`mode`, `feeRecipient`, `feeTokens`, `relayerFunded`), `POST /v1/quote` and `POST /v1/estimate` (`fee_not_needed` in `sponsor` mode, the fee recipient in `deduct` mode) and `POST /v1/relay` (the fee rule) all use the mode in effect. Each request reads it one time, at its start (`configInEffect`), and uses that one value to its end. In the mode in effect the Worker parses `RELAY_CONFIG` with the rules of that mode, so in `deduct` mode a config without `feeRecipient` pays the fee to the relayer, as with `GAS_MODE=deduct`. `GET /v1/relay/{id}` and `/healthz` do not depend on the mode and do not read it.

**Cache.** The setting has the cache and the failure rules of a chain control (see Chain controls): 10 seconds in each isolate, a write updates the cache of its isolate at once, a failed read uses the last value of the isolate, and with no value each public route answers `503 service_unavailable`. The Worker never uses `GAS_MODE` in place of a setting that it could not read, because the mode decides who pays the gas.

**`deduct` needs more config.** `deduct` mode needs a fee recipient (`feeRecipient`, else a valid relayer key) and a native price on each served chain (see Served chains). The route accepts `deduct` only when `RELAY_CONFIG` passes the `deduct` rules of the config parser on every served chain; else it answers `400 invalid_request`, and the message names each missing setting with its chain id, never a value. `sponsor` is always accepted. If a later deploy removes a value that a stored `deduct` value needs, each public route answers `503 service_unavailable` (log line: `the deploy config cannot serve the gas mode that the dashboard set`) until an operator sets `sponsor`, removes the value, or a deploy adds the missing value. The Worker never relays in a mode that its config cannot serve.

**A change between a quote and a relay.** Each route keeps its own rules in the mode in effect at the time of the request; no grace period applies. A batch that the wallet signed with no fee in `sponsor` mode and sends after a change to `deduct` is refused by the fee rule (`fee_too_low`, or `invalid_request` for a batch of one call). A batch with a fee call and a quote from `deduct` mode, sent after a change to `sponsor`, is refused as in `sponsor` mode: `target_not_allowed` when the fee recipient is not an allowed target of the chain, else `fee_not_needed`. Nothing is stored and nothing is broadcast. The wallet must read the account and quote again. A relay that the Sender already holds finishes in any mode, and `GET /v1/relay/{id}` follows it. A second `POST /v1/relay` of that batch after the change gets the rules of the new mode before the stored relay, as after a change of a target list.

`POST /admin/api/gas-mode` takes `{ mode }`, with `mode` `sponsor`, `deduct` or `null` (`null` removes the dashboard value, so `GAS_MODE` applies again). The parse is strict: an unknown field or another value is refused (`400 invalid_request`). The write check and the session rules of every dashboard write apply. The route records the operator email and the time; the same value again is a change too, and a reset is a change. It answers `{ gasMode }`, and a storage failure answers `503 service_unavailable`. `GET /admin/api/overview` gives `mode` (the mode in effect) and `gasMode`: `effective`, `deploy` (`GAS_MODE`), `source` (`deploy` or `dashboard`), `change` (the last change from the dashboard, `{ by, at }`, a reset included, else `null`), `deductAvailable` and `deductProblem` (the sentence of the refusal above, else `null`). The overview reads the setting from the `settings` instance, not from the cache; when the read fails and the isolate has no value, the overview answers `503 service_unavailable`.

### RPC endpoints

An operator can change the JSON-RPC endpoint of a chain at run time. The operator can:

- Set another endpoint for a served chain. It takes the place of the secret `RPC_URL_<chainId>`.
- Add an endpoint for a chain with no secret. The Worker then serves that chain.
- Remove a dashboard endpoint. A chain with a secret uses its secret again. A chain with no secret is no longer served.

**The URL is write-only.** An endpoint URL usually holds an API key. No answer, log line, error message or change log entry holds a URL, a path or a query. The page and the change log get only the host name.

**Storage and cache.** The `settings` instance keeps the endpoints with the gas mode (`src/gas-mode.ts`), and one Durable Object call reads both. The endpoints have the cache and the failure rules of the gas mode: 10 seconds in each isolate, a write updates the cache of its isolate at once, a failed read uses the last value of the isolate, and with no value each public route answers `503 service_unavailable`. The Worker never uses the deploy endpoints in place of settings that it could not read.

**The env in effect.** At the start of each request the Worker makes the env in effect: the deploy env with the `RPC_URL_<chainId>` value of each dashboard endpoint on top (`envInEffect`, `src/rpc-settings.ts`). Every reader of an RPC URL or of the served chains then reads this env: all public routes but `/healthz` (`GET /v1/chains`, `GET /v1/account`, `POST /v1/quote`, `POST /v1/estimate`, `POST /v1/relay` and `GET /v1/relay/{id}`), `configInEffect`, the `deduct` check of the gas mode, and every dashboard route. The Sender of a chain makes the same env for its broadcasts, its receipt reads, its fee reads and its alarm tick (`SenderEndpoints`), from its own read of the settings, which it keeps for 10 seconds. When that read fails, the last value applies; with no value the tick fails, and the alarm runs it again later. The Sender never uses a secret in place of a dashboard endpoint.

**`/healthz` reads the deploy env only.** It makes no Durable Object call, so it does not show a chain that only the dashboard serves, and a dashboard endpoint does not change its answer.

**The rules of a new endpoint.** In this order, each refusal changes nothing:

- `chainId` must be an integer of at least 1, and `url` must be `null` or a string.
- The URL must be an `https:` URL of at most 2048 characters, with no user name, no password and no fragment. Its host must be a DNS name with a dot: not an IP address (v4 or v6), not `localhost`, and not a name that ends in `.local`, `.internal` or `.localhost`. Else `400 invalid_request`, and the message names the rule, never the value.
- The dashboard can set at most 32 endpoints. A new one past that limit is `400 invalid_request`.
- For a chain that the Worker does not serve yet, the config parser of the Worker must accept the chain in the gas mode in effect. For example, `deduct` mode needs a native price of the chain. Else `400 invalid_request` with the message of the parser.
- The Worker sends `eth_chainId` to the endpoint, with a limit of 5 seconds, and does not follow a redirect. No answer, an HTTP error, a redirect, a bad answer or a timeout is `502 rpc_unavailable` ("The endpoint did not answer."). An answer for another chain is `400 invalid_request` ("The endpoint answers for chain <n>, not <chainId>.").

**Removal.** `url: null` removes the dashboard endpoint. The removal of an endpoint that the dashboard did not set is `400 invalid_request`. The Worker refuses the removal on a chain with no secret while its Sender holds a pending relay: `409 busy` ("The chain has pending relays."). A relay that a public route takes between that check and the write can still be pending after the removal; its Sender then fails its tick until an operator sets the endpoint again.

`POST /admin/api/rpc` takes `{ chainId, url }`. The write check and the session rules of every dashboard write apply. It answers `{ chainId, rpc, logged: true }`, where `rpc` is the endpoint in effect after the change, or `null` when the chain is no longer served. A storage failure answers `503 service_unavailable`. `GET /admin/api/overview` gives `rpc` for each chain, `ok` and `unavailable`: `host`, `source` (`deploy` or `dashboard`), `hasDeploy` (the chain has a secret) and `change` (the last change from the dashboard, `{ by, at }`, a removal included, else `null`).

**The effect on the wallet.** A chain that the dashboard adds shows in `GET /v1/chains` at most 10 seconds later. The wallet uses it only when its wallet-config document lists the chain.

**What a dashboard endpoint can do.** The Worker trusts the answers of a dashboard endpoint as much as the answers of a secret: the balances, the code of the Calibur pin, the fees, the gas estimates, the simulation results and the receipts all come from it. A hostile endpoint can:

- Make the Worker quote too high or too low a fee. In `deduct` mode the wallet signs the fee, and it refuses a fee above `relay.maxFee` of its wallet-config document.
- Give a high base fee or priority fee. The Sender then signs relay transactions with these fees, and the relayer pays them on chain. The Worker has no upper limit on these fees, so the relayer balance on that chain is the limit of the loss.
- Make a batch pass the simulation and then revert on chain, with a high gas estimate: the relayer pays that gas. The gas limit of a relay comes from the estimate of the endpoint, so again the relayer balance on that chain is the limit of the loss.
- Keep a relay pending, or report a wrong receipt, so that the history and the charges show a wrong state.

It cannot sign: the relayer key stays in the Worker. It cannot change the calls of a batch: the Worker builds each relay transaction from the batch that the wallet signed, and checks the call rules and the targets of the chain without the endpoint. It cannot move the funds of a relay address. Only an operator with a dashboard session can set an endpoint, and the change log records who did it.

### Change log

The `settings` instance keeps a change log of the dashboard (`src/audit.ts`). Each entry has an id, the time, the operator email of the session (never a value from the request body), the chain id or `null`, the action, a value before and after (at most 120 characters each, or `null`) and up to 40 short detail lines. The log keeps the newest 1000 entries: the write of an entry removes the older ones in the same transaction. No entry holds a secret, a URL, a token, a cookie or a request body.

| Action | Before and after | Details |
| --- | --- | --- |
| `chain_paused`, `chain_resumed` | `running` or `paused` | None |
| `targets_set`, `targets_reset` | The count, for example `3 of 5 contracts` | One line for each contract that the change removes or adds, with its label, for example `Removed 0x1234…abcd (Bridge)` |
| `gas_mode_set`, `gas_mode_reset` | The mode in effect; the deploy value is `sponsor (deploy config)` or `deduct (deploy config)` | None |
| `rpc_set`, `rpc_removed` | The host of the endpoint in effect, or `not served` | None |
| `rebalance_started` | `after` only, for example `412.18 USDC to ETH` | The minimum output |
| `gas_bridge_started` | `after` only, for example `0.02 ETH on Ethereum to POL on Polygon` | The minimum output and the deposit address |
| `alert_sender_connected`, `alert_sender_disconnected` | The email of the sender of the low-gas alerts | `Google refused the permission.` when the Worker removed the sender itself (the operator is then `relay`) |

**When an entry is written.** A gas mode change and an endpoint change write their entry in the same transaction as the change: the two succeed or fail together, and these routes always answer `logged: true`. A pause, a target list and a rebalance are in the Sender of a chain, which is another instance, so the route writes the entry after the change succeeded. A rebalance writes one entry, when the Sender accepts its `swap` transaction; a `reset` or an `approve` writes none, and the same request sent again writes none. A gas bridge writes one entry, when the Sender accepts its transfer. When the entry cannot be written, the change stays, the route answers `200` with `logged: false`, and the Worker writes one fixed log line with no value.

`GET /admin/api/audit` takes `limit` (1 to 100, default 25) and `cursor` (the `nextCursor` of the page before; its form is not part of the contract). It answers `{ entries, nextCursor }`, newest first, and `nextCursor` is `null` on the last page. Each entry has `chainName`, the name of a known chain, else `null`. A bad `limit` or `cursor`, a repeated key or another key is `400 invalid_request`. A storage failure answers `503 service_unavailable`. The route is behind the session, as every dashboard route.

### Low-gas email alerts

Each 5 minutes (the cron trigger `*/5 * * * *` of `wrangler.jsonc`), the Worker reads the gas of each served chain that is not paused. A chain is low when its relays left (the `relaysLeft` of the overview, with the same computation) are 10 (`ALERT_THRESHOLD_RELAYS`) or fewer. The Worker then sends one email for all low chains to the operators who get alerts. While a chain stays low, a reminder goes out each 24 hours. A chain is no longer low when its relays left are more than 20. A chain with an empty balance and no known relay cost counts as 0 relays left. A chain that cannot be read in 15 seconds changes nothing. The email gives, for each chain, its name, the relays left, the gas balance and the state, and then the relayer address and the dashboard URL. The alerts work only with the `google` provider: the emails go through the Gmail API as one Google account of an operator, the sender.

**Connect the sender.** An operator with a session selects "Connect" in the alert settings of the page, which opens `GET /admin/auth/sender/login`. The Worker redirects to Google with the same OAuth client and the same redirect URI as the sign-in, and asks for the scopes `openid`, `email` and `https://www.googleapis.com/auth/gmail.send` (send only: the Worker cannot read the mailbox), with `access_type=offline`, `prompt=consent`, `include_granted_scopes=false`, `login_hint=<email of the session>` and `hd=<ADMIN_EMAIL_DOMAIN>`. The flow has its own `state`, `nonce` and PKCE verifier in its own signed cookie (`__Host-relay_sender`, 10 minutes, another HMAC label than the sign-in cookie), so a sign-in state never completes a sender connection, and the reverse. The callback checks the session, each check of the ID token, that the Google account is the account of the session, that Google gave a refresh token, and that Google granted the Gmail scope. It does not change the session cookie. It then redirects to `/admin/?sender=<code>#configuration`:

| Code | Cause |
| --- | --- |
| `connected` | The Worker stored the sender |
| `denied` | Google returned `access_denied`, did not grant the Gmail scope, or gave no refresh token |
| `mismatch` | The Google account is not the account of the session (another email, another domain, or an email that is not verified) |
| `failed` | Each other failure: another Google error, no session or the session of another operator, a failed code exchange or ID token, a storage failure, or another operator connected a sender |

One sender at a time. An operator can connect again to replace their own sender. When another operator is the sender, the login redirects with `failed` and starts no flow: disconnect the sender first. In the Google Cloud console, enable the Gmail API in the project of the OAuth client, and add the scope `https://www.googleapis.com/auth/gmail.send` to the consent screen. The redirect URI does not change.

**The refresh token.** The Worker seals the refresh token with AES-256-GCM, with a key from HKDF of `GOOGLE_CLIENT_SECRET` (`src/alerts/seal.ts`), and stores only the sealed text. No answer, log line, error message or change log entry holds the refresh token, an access token or the client secret. A new `GOOGLE_CLIENT_SECRET` makes the stored token unreadable: the sender then reads as not connected, and an operator must connect it again. An operator with a session can connect, disconnect and send a test email. An operator cannot read the token, change the recipients of another operator, or send an email with another text.

**Recipients.** The Worker records an operator at each Google sign-in, and again at most once a day when the operator opens the dashboard. Alerts are on by default. An operator gets alerts when their alerts are on, they signed in or opened the dashboard in the last 90 days, and their email is a simple address of `ADMIN_EMAIL_DOMAIN`. One email goes to at most 50 operators (`MAX_RECIPIENTS`), the most recently seen first. A row that nobody saw in 180 days is removed.

**Failures.** When the email is not sent, the next run tries again. When Google refuses the permission (the refresh gives `invalid_grant`, or Gmail answers `401` or `403` for the permission), the Worker removes the sender and writes a change log entry by `relay`. Two runs at the same time send one email: a run takes a lease of 4 minutes in the `settings` instance before it sends.

**Change log.** The actions `alert_sender_connected` and `alert_sender_disconnected` have no chain. `before` and `after` are the email of the sender, or `null`. A removal by the Worker has `by` `relay` and the detail line `Google refused the permission.`. The connection, the removal and its entry are one transaction. A change of the alerts of one operator is not in the change log.

**Routes.**

- `GET /admin/api/overview` gives `alerts`: `available` (a sender is connected), `enabled` (the choice of the signed-in operator), `thresholdRelays` (10), `email` (the signed-in operator), `sender` (`{ email, at }` or `null`) and `senderSupported` (true only with the `google` provider). When the alert storage does not answer, the overview leaves out `alerts` and keeps the other fields.
- `POST /admin/api/alerts` takes `{ enabled }` (true or false) and answers `200 { alerts }`. It changes the row of the signed-in operator only. It works with both providers.
- `POST /admin/api/alerts/sender` takes `{ connected: false }` and answers `200 { alerts }`. Any operator can disconnect the sender. The Worker removes the sender, its token and the alert state, then asks Google one time to revoke the token (`POST https://oauth2.googleapis.com/revoke`, 5 seconds). A failed revocation does not fail the route. Another body is `400 invalid_request`. With no sender: `400 invalid_request` ("No sender is connected.").
- `POST /admin/api/alerts/test` takes `{}` and answers `200 { sent: true }`. It sends one test email from the sender to the signed-in operator only. At most 5 tests for each operator in one hour: then `429 rate_limited` with `Retry-After`. With no sender: `400 invalid_request`. When the email is not sent: `502 email_failed` with "Google refused the sender's permission. Connect the account again." (the Worker also removes the sender), "Google limits the sender now. Try again later." or "The email was not sent.".

The write check and the session rules of every dashboard write apply to the three `POST` routes. A storage failure answers `503 service_unavailable`. With the `access` provider, `/admin/auth/sender/login` and the `sender` and `test` routes answer `404 not_found`.

**Google endpoints.** The Worker sends the refresh token only to `https://oauth2.googleapis.com/token` and `https://oauth2.googleapis.com/revoke`, and the access token only to `https://gmail.googleapis.com`, with no redirect. With `GOOGLE_OIDC_BASE` (local development) the same paths go to the local stand-in. The Worker accepts this only when `GOOGLE_OIDC_BASE` and `ADMIN_ORIGIN` are both loopback `http:` origins, and the release check refuses `GOOGLE_OIDC_BASE`, so a deployed Worker cannot send a token to another host.

**Run it locally.** Start the Google stand-in and the Worker as in "With the `google` provider" under Local run, and add `--test-scheduled` to the `wrangler dev` command. The stand-in shows a consent box for the Gmail scope. Its default is on; `yarn google-emulator --gmail-scope deny` sets it off. Then:

1. Sign in, open the Configuration tab and connect the sender with the same email.
2. Start one run: `curl "http://127.0.0.1:8789/__scheduled?cron=*/5+*+*+*+*"`. The run reads the chains of `.dev.vars`.
3. The stand-in prints the recipients and the subject of each email, never the text. `GET http://127.0.0.1:8792/emulator/messages` gives the same records.
4. To test a refused permission: `curl -X POST -d answer=invalid_grant http://127.0.0.1:8792/emulator/refresh` (or start the stand-in with `--refresh invalid_grant`). The next run or test email removes the sender. `answer=ok` sets the refresh back.

The local Worker sends a low-gas email only for a chain that is low. To see one, use a relayer key of `.dev.vars` with a small balance on a test chain.

### Rebalance

The relay fees arrive in stable tokens and the gas leaves in the native coin. A rebalance sells a stable fee token of the relayer for the native coin of the same chain through Uniswap v3. These rules hold in the Worker, not in the page:

- One direction only: a stable fee token of the chain (price symbol `usd`) to the native coin. There is no sale of the native coin.
- The native coin always goes to the relayer. No request field names a recipient, a router, a pool or calldata: the Worker builds every call from the pinned deployment table of `src/admin/uniswap.ts` (`SwapRouter02`, `QuoterV2` and the wrapped native coin of each chain).
- The amount is at least 5 USD on Ethereum and Sepolia and 2 USD on every other chain (`minSwapUsd`) and at most the relayer's balance of the token.
- The quote must be within 3 % (`MAX_PRICE_DEVIATION_BPS`) of the Worker's own price of the native coin. With no price, the Worker does not swap. This check also limits the loss from a pool that someone moved.
- `minAmountOut` is the quote less 0.5 % (`SWAP_SLIPPAGE_BPS`), and never under the price floor. The swap reverts under it.
- An approval is for the exact amount, never unlimited. A token with a non-zero allowance that is too low first gets an approval of 0 (the `reset` step), which USDT needs.
- Every transaction goes through the Sender of the chain, with a deadline of 10 minutes (`REBALANCE_DEADLINE_SECONDS`), and the Sender records the operator's email with it.

`POST /admin/api/swap/quote` reads `QuoterV2.quoteExactInputSingle` for the fee tiers 100, 500, 3000 and 10000 and takes the best one. `POST /admin/api/swap` sends one transaction for each call: `reset`, `approve` or `swap`, whichever the chain state needs next. The page calls it again after each transaction is mined. The swap is `multicall(deadline, [exactInputSingle(recipient = the router), unwrapWETH9(minAmountOut, relayer)])`. The Worker simulates each transaction before it sends it. The id of a transaction is the keccak256 of the chain id, the target, the calldata and the relayer's pending nonce, so the same request sent again returns the same transaction.

The dashboard errors: `swap_unavailable` 400 (the chain has no pinned Uniswap deployment, the native coin of the chain is a stable token, or the token is not a stable fee token), `amount_too_low` 400, `insufficient_balance` 409, `no_route` 409 (no pool), `price_check_failed` 409, `quote_changed` 409 (the pool now pays less than `minAmountOut`), `simulation_failed` 409, `busy` 409 (a transaction of this rebalance is pending) and `relayer_unfunded` 503.

A chain with no deployment in the table (Arc today) shows its balances and has no rebalance.

### Gas bridge

The relayer pays gas on each served chain in the native coin of that chain. A gas bridge moves the relayer's ETH on Ethereum to the relayer's native coin on another served chain through NEAR Intents 1Click (`https://1click.chaindefuser.com`, `src/admin/near.ts`). The Worker asks 1Click for a quote whose recipient and refund address are the relayer. 1Click gives a deposit address on Ethereum. The relayer sends a plain ETH transfer to that address through the Sender of Ethereum. 1Click then delivers the destination coin to the relayer. This is the one dashboard action that sends funds to an address that the Worker does not control.

**Ethereum is the only source.** To use the gas bridge, the operator must:

1. Add Ethereum (chain id 1) as a served chain: the secret `RPC_URL_1`, or an endpoint in RPC endpoints.
2. Fund the relayer with ETH on Ethereum.
3. Optional: pause Ethereum (see Chain controls), so it relays nothing. A paused chain still runs operator jobs, so the gas bridge still works.

When the Worker does not serve Ethereum, both POST routes answer `400 unsupported_chain`.

These rules hold in the Worker, not in the page:

- The source is always ETH on Ethereum (`BRIDGE_SOURCE_CHAIN_ID`). A `fromChainId` that is not 1 is `400 unsupported_chain`.
- The destination is another served chain whose native coin `src/admin/near.ts` pins, with a native price symbol that is not `usd`. Else `400 bridge_unavailable`, or `400 unsupported_chain` for a chain that the Worker does not serve.
- No request field names an address, an asset or calldata. The relayer is always the recipient and the refund address.
- One bridge moves at most 100 USD (`MAX_BRIDGE_USD`) at the Worker's price of ETH, and at most the relayer's balance less the gas of the transfer.
- The lowest output of the quote (`minAmountOut`) must be within 3 % (`MAX_PRICE_DEVIATION_BPS`) of the output at the Worker's own prices of the two coins. With no price, the Worker does not bridge.
- The quote asks for a slippage of 1 % (`BRIDGE_SLIPPAGE_BPS`) and a deadline of 30 minutes (`BRIDGE_DEADLINE_SECONDS`).
- The deposit quote must echo the request: the two assets, the amount, the relayer as recipient and refund address, `EXACT_INPUT`, and the types `ORIGIN_CHAIN`, `ORIGIN_CHAIN` and `DESTINATION_CHAIN`. Its deposit address must be an EVM address that is not zero and not the relayer. It must have no deposit memo, and its funding deadline must be at least 15 minutes after now. Else `502 quote_invalid`, and nothing is sent.
- The transfer goes through the Sender of Ethereum with a deadline of 10 minutes. The Sender cancels it after that, before the funding deadline of the quote.

The pinned assets:

| Chain | Chain id | 1Click asset | Coin |
| --- | --- | --- | --- |
| Ethereum | 1 | `nep141:eth.omft.near` | ETH |
| Optimism | 10 | `nep245:v2_1.omni.hot.tg:10_11111111111111111111` | ETH |
| Polygon | 137 | `nep141:pol.omdep.near` | POL |
| Robinhood | 4663 | `nep141:hood.omft.near` | ETH |
| Base | 8453 | `nep141:base.omft.near` | ETH |
| Arbitrum One | 42161 | `nep141:arb.omft.near` | ETH |

Arc has no entry: its native coin is USDC. `GET /admin/api/overview` gives `gasBridge: true` for each served chain with a pinned asset and a native price symbol that is not `usd` (Ethereum as the source, the other chains as destinations), and `limits.maxBridgeUsd`.

`POST /admin/api/bridge/quote` takes `{ fromChainId, toChainId, amountIn }` (wei) and asks 1Click for a dry quote, which gives no deposit address. It answers the amounts, the reference output at the Worker's prices, the deviation of `amountOut` from the reference in basis points, the time estimate of 1Click, the gas of the transfer (`null` when the estimate fails) and `validUntil` (30 seconds).

`POST /admin/api/bridge` takes `{ fromChainId, toChainId, amountIn, minAmountOut }`. It reads the relayer nonce, the balance and the fees in one batch, and makes the job id: the keccak256 of the tag `evm-relay gas bridge`, the two chain ids, the amount and the relayer's pending nonce. When the Sender knows the id, or holds a pending bridge of the same amount to the same chain, the route answers `409 bridge_in_progress` with its `id` before it asks 1Click for a deposit address. Then it asks for a real quote, checks it, estimates the transfer to the deposit address (plus 20 %), checks the balance again and submits the transfer. It answers `{ fromChainId, toChainId, depositAddress, minAmountOut, job, logged }` and writes the `gas_bridge_started` entry.

`GET /admin/api/bridge/status?depositAddress=0x…` reads the 1Click status of the deposit address and answers `{ depositAddress, state, amountOut, destinationTxHash }`. `state` is `waiting` (`PENDING_DEPOSIT`), `processing` (`KNOWN_DEPOSIT_TX`, `PROCESSING`, `INCOMPLETE_DEPOSIT`), `delivered` (`SUCCESS`), `refunded` (`REFUNDED`), `failed` (`FAILED`) or `unknown` (another status, a failed read, or an answer for another address). A failed read is `200` with `unknown`, so the page reads again later.

**1Click requests.** Each request has a limit of 10 seconds, does not follow a redirect (a `3xx` is a failure) and reads at most 64 KiB of the answer. No answer, log line or error message holds a text, a URL or an address from 1Click: a log line gives only a fixed code.

**Storage.** The Sender stores a bridge transfer as kind `swap` (see Sender), so `outcome_counts` and `stats().rebalances` count it with the rebalances. `history()` gives it as kind `bridge`.

**Known limits.** The Worker does not check the signature of a 1Click quote. When the first transfer is mined, the same click again is a new bridge with a new deposit address. A transfer that the Sender cancels after its deadline sends nothing, and the deposit address of its quote expires.

The dashboard errors: `unsupported_chain` 400, `bridge_unavailable` 400, `amount_too_high` 400, `amount_too_low` 400 (1Click refuses an amount this low), `insufficient_balance` 409, `no_liquidity` 409, `no_route` 409 (1Click does not quote the pair now), `price_check_failed` 409, `quote_changed` 409 (the deposit quote is under `minAmountOut` by more than 0.5 %, `BRIDGE_QUOTE_DRIFT_BPS`: the price of two different coins moves between the two quotes), `bridge_in_progress` 409, `simulation_failed` 409, `busy` 409, `quote_invalid` 502, `near_unavailable` 502, `rpc_unavailable` 502 and `price_unavailable` 503.

## Deployment

Every deploy is `.github/workflows/deploy-evm-relay.yml`, started by hand from the Actions tab. The workflow has only a `workflow_dispatch` trigger. Run it with a published release tag (`deployment_source: published-release` and `release_tag`), or with `deployment_source: main` from `main`. A published release or a merge into `main` deploys nothing. The job runs in the GitHub environment `evm-relay-production`, and one deploy runs at a time.

The job does these steps in this order:

1. It checks out the chosen source and installs the dependencies.
2. It type-checks the Worker, then type-checks and builds the dashboard page (`yarn -s admin:typecheck && yarn -s admin:build`) into `admin-dist/`. Git does not keep that build, so a manual deploy must run `yarn admin:build` first. The PR workflow `.github/workflows/evm-relay.yml` runs the same two commands.
3. `prepare-deployment.mjs` checks the release values (below). Then it writes a release copy of `wrangler.jsonc` with the real variables and a secrets file, both to `RUNNER_TEMP` with mode 0600. The committed `wrangler.jsonc` does not change, and no file goes into the repository or an artifact. When the dashboard settings are set, the release copy also has the static assets of the page, and for a custom domain also the custom domain route of the dashboard. When the dashboard is on the wallet URL, the copy has no route. When the settings are not set, it has neither. With Google sign-in, the secrets file also holds `GOOGLE_CLIENT_SECRET` and `ADMIN_SESSION_SECRET`; the release copy never holds a secret.
4. `wrangler deploy --config <release copy> --secrets-file <secrets file>` deploys the Worker. The Durable Object migration (`v1`, `new_sqlite_classes`) is in `wrangler.jsonc`, so the deploy applies it. There is no database step.
5. `check-deployment.mjs` probes the deployment (below).
6. The last step removes the two files, also when a step before it fails.

### Secrets and variables

The workflow reads these from the repository's Actions secrets and variables, or from the GitHub environment `evm-relay-production` when an admin creates one with required reviewers. The workflow names that environment, so GitHub creates it without rules on the first run.

| Name | Kind | Value |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | A token with Workers Scripts: Edit and Account Settings: Read on the Cloudflare account of the Worker. The wallet-api deploy uses the same name |
| `CLOUDFLARE_ACCOUNT_ID` | secret | That account's id |
| `EVM_RELAY_RELAYER_PRIVATE_KEY` | secret | The key of the relayer account, `0x` and 64 hex characters. It becomes the Worker secret `RELAYER_PRIVATE_KEY` |
| `EVM_RELAY_RPC_URLS` | secret | One JSON object of decimal chain id to the `https:` JSON-RPC URL of that chain, for example `{"8453":"https://base.example/v2/<key>"}`. Each entry becomes the Worker secret `RPC_URL_<chainId>`. Its chains are the chains that the Worker serves |
| `EVM_RELAY_ALLOWED_ORIGINS` | variable | JSON array of exact wallet origins, no wildcard: each store extension origin `chrome-extension://<id>`, iOS `capacitor://localhost`, Android `http://localhost`, desktop `http://tauri.localhost` and `tauri://localhost`. It becomes `ALLOWED_ORIGINS` |
| `EVM_RELAY_GAS_MODE` | variable | `sponsor` or `deduct`. It becomes `GAS_MODE` |
| `EVM_RELAY_CONFIG` | variable | The `RELAY_CONFIG` JSON (shape above): the Calibur pin, and in `deduct` mode the fee recipient and, for each chain, the optional `feeTokens`, and `nativePrice` when the chain is not in the default table. It becomes `RELAY_CONFIG` |
| `EVM_RELAY_URL` | variable | The base URL of the deployed Worker, `https:` and no trailing slash, for example `https://miden-evm-relay.<subdomain>.workers.dev` |
| `EVM_RELAY_GOOGLE_CLIENT_ID` | variable, optional (Google sign-in) | The client id of the Google OAuth client, `<id>.apps.googleusercontent.com`. It becomes `GOOGLE_CLIENT_ID`. When it is set, the probe tests the Google sign-in |
| `EVM_RELAY_GOOGLE_CLIENT_SECRET` | secret, optional (Google sign-in) | The client secret of that OAuth client. It becomes the Worker secret `GOOGLE_CLIENT_SECRET` |
| `EVM_RELAY_ADMIN_SESSION_SECRET` | secret, optional (Google sign-in) | 64 hex characters (32 random bytes), the HMAC key of the dashboard cookies. Make it with `openssl rand -hex 32`. It becomes the Worker secret `ADMIN_SESSION_SECRET`. A new value ends every session |
| `EVM_RELAY_ACCESS_TEAM_DOMAIN` | variable, optional (Cloudflare Access) | The Access team domain, `https://<team>.cloudflareaccess.com`. It becomes `ACCESS_TEAM_DOMAIN` |
| `EVM_RELAY_ACCESS_AUD` | variable, optional (Cloudflare Access) | The Application Audience (AUD) tag of the Access application, 64 lower-case hex characters. It becomes `ACCESS_AUD` |
| `EVM_RELAY_ADMIN_EMAIL_DOMAIN` | variable, optional (both providers) | The email domain of the operators, for example `miden.team`. With Google sign-in, it is the Google Workspace domain. It becomes `ADMIN_EMAIL_DOMAIN` |
| `EVM_RELAY_ADMIN_HOSTNAME` | variable, optional (both providers) | The dashboard hostname, a bare lower-case hostname. Two modes: (1) a hostname such as `relay-admin.example.com` on a zone of the same Cloudflare account, which the release copy adds as a custom domain of the Worker; (2) exactly the host of `EVM_RELAY_URL`, for example `miden-evm-relay.<subdomain>.workers.dev`, for which the release copy adds no route. In mode 2 with Cloudflare Access, an Access application for the path `/admin` of that host must protect the dashboard. With Google sign-in, it also gives `ADMIN_ORIGIN` (`https://<hostname>`) and the redirect URI `https://<hostname>/admin/auth/callback` |

The dashboard is off, or on with one sign-in provider:

- **Off**: none of the seven dashboard settings is set. The deploy is as before.
- **Google sign-in**: `EVM_RELAY_GOOGLE_CLIENT_ID`, `EVM_RELAY_GOOGLE_CLIENT_SECRET`, `EVM_RELAY_ADMIN_SESSION_SECRET`, `EVM_RELAY_ADMIN_EMAIL_DOMAIN` and `EVM_RELAY_ADMIN_HOSTNAME`. It needs no Cloudflare Zero Trust.
- **Cloudflare Access**: `EVM_RELAY_ACCESS_TEAM_DOMAIN`, `EVM_RELAY_ACCESS_AUD`, `EVM_RELAY_ADMIN_EMAIL_DOMAIN` and `EVM_RELAY_ADMIN_HOSTNAME`.

A partial set, or settings of both providers, stops the release check. With the dashboard on, the deploy keeps the `workers.dev` URL for the wallet. For a custom domain it also adds the custom domain.

`--secrets-file` does not delete a secret. When you turn Google sign-in off, or change to Cloudflare Access, delete the two Worker secrets first: `npx wrangler@4.151.3 secret delete GOOGLE_CLIENT_SECRET` and `npx wrangler@4.151.3 secret delete ADMIN_SESSION_SECRET`. Else the Worker sees a partial Google set (or settings of both providers), each `/admin` path answers `503 service_unavailable`, and the deploy probe fails.

The workflow sets `DEPLOYMENT_REVISION` to the deployed commit. The RPC URLs are one secret, so a new chain needs no change to the workflow: add its URL to `EVM_RELAY_RPC_URLS`. Add an entry for it to the `chains` of `EVM_RELAY_CONFIG` only when it has a native price, fee tokens or allowed targets (always in `deduct` mode, which needs `nativePrice`). GitHub masks a secret only as a whole value, not each URL in it. The scripts never print a secret or a part of one, and Wrangler prints each secret as `(hidden)`.

### Release check

`prepare-deployment.mjs` stops the job before the deploy when a value is wrong. Its message names the setting, and never the value of a secret. It checks that:

- every setting in the table is set;
- `EVM_RELAY_GAS_MODE` is `sponsor` or `deduct`;
- `EVM_RELAY_RELAYER_PRIVATE_KEY` is `0x` and 64 hex characters, and a valid secp256k1 key;
- `EVM_RELAY_ALLOWED_ORIGINS` is a nonempty JSON array of strings with no wildcard;
- `EVM_RELAY_URL` is `https:` with no credentials, query, fragment or trailing slash;
- `EVM_RELAY_RPC_URLS` is a JSON object that names at least one chain, each key a decimal chain id and each value an `https:` URL;
- `EVM_RELAY_CONFIG` is a JSON object, and the Worker's own `parseConfig` (`src/config.ts`) accepts it with the gas mode, the origins and the `RPC_URL_<chainId>` keys of `EVM_RELAY_RPC_URLS`. esbuild bundles that parse in memory, so the deploy refuses a config that the live Worker would refuse, for example a `deduct` config without `nativePrice` for a chain of `EVM_RELAY_RPC_URLS`, a config that still has the old `fees` table, a price symbol that is neither `usd` nor a 5 to 20 character `A-Z0-9` market symbol ending in `USDT` or `USDC`, or the zero address in `feeTokens`. The check cannot know whether a price source knows a symbol: the Worker logs an unknown symbol at the first fee that needs it;
- no Worker variable has more than 5 KB (5120 bytes), the limit of Cloudflare;
- each chain of `EVM_RELAY_RPC_URLS` has call rules (default rules in `src/default-call-rules.json`, or an `allowedCalls` entry) or an `allowedTargets` entry. The Worker would serve a chain without them and relay no call there;
- each key of the `chains` of `EVM_RELAY_CONFIG` is a chain of `EVM_RELAY_RPC_URLS`. The Worker would ignore an entry for a chain that it does not serve, but such a key is often a mistake, and then the chain that the entry is for gets no price, no fee token and no target list;
- `wrangler.jsonc` has the two rate limit bindings (60 and 10 per 60 seconds, two namespaces) and binds `RELAY_SENDER` to `RelaySenderObject` with its SQLite migration;
- the dashboard settings are all empty, or are the full set of one provider (Google sign-in or Cloudflare Access). A partial set fails with the names of the missing settings, and settings of both providers fail with the names of the settings of each provider. `GOOGLE_OIDC_BASE` (or `EVM_RELAY_GOOGLE_OIDC_BASE`) must not be set: the local stand-in of Google is for development only, and the release copy never holds it;
- with Google sign-in: `EVM_RELAY_GOOGLE_CLIENT_ID` is `<id>.apps.googleusercontent.com`, `EVM_RELAY_ADMIN_SESSION_SECRET` is 64 hex characters, and `EVM_RELAY_ADMIN_EMAIL_DOMAIN` is a lower-case domain without `@`. The Worker's own `parseAdminAuth` accepts the values with `ADMIN_ORIGIN` = `https://<EVM_RELAY_ADMIN_HOSTNAME>` (it also checks `EVM_RELAY_GOOGLE_CLIENT_SECRET`: printable ASCII with no space, at most 256 characters). The release copy gets `GOOGLE_CLIENT_ID`, `ADMIN_EMAIL_DOMAIN` and `ADMIN_ORIGIN`; the secrets file gets `GOOGLE_CLIENT_SECRET` and `ADMIN_SESSION_SECRET`. The step log prints `Operator dashboard: on, Google sign-in, at https://<hostname>/admin/` (custom domain) or `Operator dashboard: on, Google sign-in, at the wallet URL https://<hostname>/admin/`, then `Authorized redirect URI of the Google OAuth client: https://<hostname>/admin/auth/callback`;
- with Cloudflare Access: `EVM_RELAY_ACCESS_TEAM_DOMAIN` is `https://<team>.cloudflareaccess.com` with no path, `EVM_RELAY_ACCESS_AUD` is 64 lower-case hex characters, and `EVM_RELAY_ADMIN_EMAIL_DOMAIN` is a lower-case domain without `@`. The Worker's own `parseAdminAuth` accepts the three values as the `access` provider. The step log says which mode applies: `Operator dashboard: on at https://<hostname>/admin/` (custom domain) or `Operator dashboard: on, at the wallet URL https://<hostname>/admin/ (a path-scoped Access application must protect /admin)`;
- with either provider, `EVM_RELAY_ADMIN_HOSTNAME` is a bare lower-case hostname. A hostname equal to the host of `EVM_RELAY_URL` selects the wallet-url mode (no route). Any other hostname selects the custom-domain mode, and it must not be a `workers.dev` host. It is never a `cloudflareaccess.com` host;
- `wrangler.jsonc` binds `ASSETS` with `run_worker_first: true` and has no route;
- with the dashboard on, the build of the page is in the assets directory (`admin-dist/`): `admin/index.html`, `admin/signin.html`, `admin/signin.js` and `admin/style.css` (`checkDashboardBuild`). Else the check stops with `The dashboard build has no <files> in <directory>. Run "yarn admin:build" in services/evm-relay.`

The step log then prints `Relayer address (executor): 0x…`, the address that the key derives. The address is public.

### Deploy probe

After the deploy, `check-deployment.mjs` checks that:

- `GET /healthz` answers `200` with `ok: true`, the deployed revision and `Cache-Control: no-store`. It tries 5 times, 2 seconds apart. `ok: true` means that the variables parse, the bindings exist, the key is valid and the RPC URL of each served chain is an HTTP(S) URL;
- a CORS preflight of `POST /v1/relay` from the first configured origin answers `204` with that origin, `Vary: Origin`, the methods `GET` and `POST` and the header `content-type`;
- `GET /healthz` from an unknown origin answers `403` with no `Access-Control-Allow-Origin`;
- `GET /v1/account` with no query, from the first configured origin, answers `400 invalid_request`. The route parses the config before it checks the query, so this proves that the router and the config are live. It reads no chain.
- `POST /v1/quote` with the body `{}`, from the first configured origin, answers `400 fee_not_needed` (sponsor mode) or `400 invalid_request` (deduct mode), with that origin and `no-store`. This proves that the quote route is deployed. It reads no chain and asks no price source.
- `GET /admin/api/overview` and `GET /admin/` with no token answer `404 not_found` when the dashboard is off (`EVM_RELAY_ADMIN_HOSTNAME` is empty), with `no-store` and no `Access-Control-Allow-Origin`.
- With Google sign-in (`EVM_RELAY_GOOGLE_CLIENT_ID` is set), the probe reads these paths of the dashboard origin with no cookie and does not follow a redirect. The dashboard origin is `https://<EVM_RELAY_ADMIN_HOSTNAME>` at a custom domain, and the origin of `EVM_RELAY_URL` at the wallet URL. The probe never prints a `Location` header or a cookie.
  - `GET /admin/` answers `302` with `Location: /admin/signin` exactly.
  - `GET /admin/api/overview` answers `401 unauthorized` with `no-store` and no `Access-Control-Allow-Origin`. A `200` fails the probe.
  - `GET /admin/signin` answers `200` with `Content-Type: text/html` and a `Content-Security-Policy` header.
  - `GET /admin/auth/login` answers `302` to `https://accounts.google.com/o/oauth2/v2/auth` with `client_id` equal to `EVM_RELAY_GOOGLE_CLIENT_ID`, `redirect_uri` equal to `<dashboard origin>/admin/auth/callback`, `response_type=code`, a `code_challenge` and `code_challenge_method=S256`, and with a `Set-Cookie` header (the sign-in cookie).
  - At a custom domain, `GET /admin/api/overview` and `GET /admin/` of `EVM_RELAY_URL` (the `workers.dev` URL) answer `404 not_found`: the Worker serves the dashboard only on its `ADMIN_ORIGIN`.
- With Cloudflare Access at a custom domain, `GET /admin/api/overview` and `GET /admin/` of `EVM_RELAY_URL` with no token answer `401 unauthorized`, with `no-store` and no `Access-Control-Allow-Origin`. A `200` fails the probe: it would mean that the `workers.dev` URL serves the dashboard without Access.
- With Cloudflare Access on the wallet URL (`EVM_RELAY_ADMIN_HOSTNAME` is the host of `EVM_RELAY_URL`), the probe reads the same two paths with no token and does not follow a redirect. Each path must answer with a redirect (301, 302, 303 or 307) to `https://<team>.cloudflareaccess.com/...`: Access is in front of the path. When `EVM_RELAY_ACCESS_TEAM_DOMAIN` is set, the redirect must go to that team. A `401 unauthorized` from the Worker also passes: no Access application protects the path yet, and the Worker still refuses. Then the probe prints a notice (a warning in GitHub Actions) that no operator can sign in. A `200`, a `404` (the dashboard is off although the settings say on) and any other answer fail the probe. In this mode, when `GET /healthz` redirects to the Access login, the probe fails with a message that the Access application covers the whole hostname and must be limited to the path `/admin`.

The probe sends no relay and writes no data. Run it by hand with `EVM_RELAY_URL`, `EVM_RELAY_ALLOWED_ORIGINS` and `EVM_RELAY_REVISION` set (and `EVM_RELAY_ADMIN_HOSTNAME` for the dashboard, with `EVM_RELAY_GOOGLE_CLIENT_ID` for Google sign-in or the optional `EVM_RELAY_ACCESS_TEAM_DOMAIN` for Cloudflare Access): `yarn check-deployment` in this folder.

### One-time setup

1. Choose the Cloudflare account. The rate limit bindings need no resource: their `namespace_id` (189405 and 189406) is an integer that no other rate limit binding of the account may use. If the account uses those ids already, choose two free ids in `wrangler.jsonc`.
2. Create a new relayer key for this service only. Do not reuse a key of another service.
3. Set the secrets and the variables in the table. `EVM_RELAY_RPC_URLS` names the chains to serve. `EVM_RELAY_CONFIG` needs the one Calibur pin; a `sponsor` setup with no target list needs nothing else (see the example under Served chains).
4. Run the workflow. The step log prints the relayer address and the served chains.
5. Fund the relayer address on each chain of `EVM_RELAY_RPC_URLS` with a small amount of the native coin. The relayer pays the gas of every relay in both gas modes. `/healthz` does not check the balance, so a deploy passes with no funds. After the deploy, `GET /v1/account?chainId=<id>&address=<any address>` also gives the address as `executor`.
6. Set the `relay` section of the `0xMiden/wallet-config` document. The wallet reads the service URL, the executor address and the Calibur pin from that section. The executor there must be the address of the deployed key: the wallet signs batches that only that executor can run. The Calibur pin there must be the `calibur` of `EVM_RELAY_CONFIG`.

### Turn on the operator dashboard

There are three procedures. Google sign-in (first below) needs no Cloudflare Zero Trust. The two Cloudflare Access procedures follow it: with a custom domain, or without one (on the wallet URL).

#### With Google sign-in

The operators sign in with a Google account of the Google Workspace domain (for example `miden.team`). The dashboard host can be the host of the wallet URL (`EVM_RELAY_URL`, for example `miden-evm-relay.<subdomain>.workers.dev`: no custom domain is necessary), or a custom domain on a zone of the same Cloudflare account. With a custom domain, the `workers.dev` URL answers `404` for each `/admin` path. Do these steps one time:

1. In the Google Cloud console, open a project of the Workspace organization. Go to **APIs & Services** > **Credentials** > **Create credentials** > **OAuth client ID**. Set:
   - Application type: **Web application**.
   - Authorized redirect URIs: `https://<dashboard host>/admin/auth/callback`, exactly.
   - On the consent screen (Google Auth Platform > **Audience**), the user type **Internal**, when the project is in the Workspace organization. Then only accounts of the Workspace can sign in. The scopes are `openid` and `email`.

   Copy the client ID and the client secret.

2. Make the session secret: `openssl rand -hex 32`. Keep it secret, as the client secret.
3. Set the five settings: the variable `EVM_RELAY_GOOGLE_CLIENT_ID` (step 1), the secret `EVM_RELAY_GOOGLE_CLIENT_SECRET` (step 1), the secret `EVM_RELAY_ADMIN_SESSION_SECRET` (step 2), the variable `EVM_RELAY_ADMIN_EMAIL_DOMAIN` (the Workspace domain, without `@`) and the variable `EVM_RELAY_ADMIN_HOSTNAME` (the dashboard host, with no `https://` and no path: exactly the host of `EVM_RELAY_URL`, or the custom domain). Do not set an `EVM_RELAY_ACCESS_` setting.
4. Run the deploy workflow. For a custom domain, make sure first that `CLOUDFLARE_API_TOKEN` can deploy a custom domain (see step 7 of the next procedure). The step log prints the dashboard URL and `Authorized redirect URI of the Google OAuth client: https://<dashboard host>/admin/auth/callback`: it must be the redirect URI of step 1. The probe checks the sign-in redirect, the sign-in page and the `401` of the API.
5. Open `https://<dashboard host>/admin/`. The page sends you to the sign-in page; select **Sign in with Google** and choose your Workspace account. After the sign-in, the page opens.

To turn the dashboard off, delete the two Worker secrets (`npx wrangler@4.151.3 secret delete GOOGLE_CLIENT_SECRET` and `npx wrangler@4.151.3 secret delete ADMIN_SESSION_SECRET`), clear the five settings and run the workflow again. `--secrets-file` does not delete a secret, so without the delete each `/admin` path answers `503` and the probe fails. To end every session, set a new `EVM_RELAY_ADMIN_SESSION_SECRET` and run the workflow again.

The names of the Google Cloud console menus can change, so treat step 1 as a guide.

#### With Cloudflare Access and a custom domain

Do these steps one time. You need a zone (a domain) on the same Cloudflare account as the Worker.

1. In the Cloudflare dashboard, open **Zero Trust**. If Cloudflare asks, choose a team name and the Free plan. The team domain is `https://<team name>.cloudflareaccess.com`. Write it down.
2. Go to **Settings** > **Authentication** > **Login methods**. Make sure that **One-time PIN** is in the list. If it is not, select **Add new** > **One-time PIN**.
3. Choose the dashboard hostname, for example `relay-admin.<your domain>`. Do not use the hostname of `EVM_RELAY_URL`. The hostname must not have a DNS record yet: the deploy makes it.
4. Go to **Access controls** > **Applications** > **Add an application** > **Self-hosted**. Set:
   - Application name: `EVM relay dashboard`.
   - Public hostname: the dashboard hostname, with no path.
   - Session duration: 24 hours or less.
   - Policy: action **Allow**, include rule **Emails ending in** with `@miden.team`.
   - Login methods: **One-time PIN** only.
5. Save the application. Open it again and copy the **Application Audience (AUD) Tag** from **Additional settings**.
6. Do not turn on Access for the `workers.dev` URL of the Worker (the Workers & Pages setting "Cloudflare Access" on the Worker). The wallet calls that URL with no login.
7. Make sure that `CLOUDFLARE_API_TOKEN` can deploy a custom domain. This probably needs the permission Zone > Workers Routes: Edit for the zone of the dashboard hostname; the first deploy shows whether the token has enough.
8. Set the four variables: `EVM_RELAY_ACCESS_TEAM_DOMAIN` (step 1), `EVM_RELAY_ACCESS_AUD` (step 5), `EVM_RELAY_ADMIN_EMAIL_DOMAIN` (`miden.team`) and `EVM_RELAY_ADMIN_HOSTNAME` (step 3).
9. Run the deploy workflow. The deploy adds the custom domain and its certificate. The step log prints `Operator dashboard: on at https://<hostname>/admin/`. The probe checks that the `workers.dev` URL refuses the dashboard without a token.
10. Open `https://<hostname>/admin/`. Access asks for your email and sends a code to it. After the login, the page opens.

To turn the dashboard off, clear the four variables and run the workflow again. The Worker then answers `404` for each `/admin` path. The custom domain stays until you remove it from the Worker (Settings > Domains & Routes).

The names of the Cloudflare menus can change, and no deploy with a custom domain has run yet, so treat steps 1 to 7 as a guide.

#### With Cloudflare Access and without a custom domain

Use this procedure when the account has no zone. The dashboard is then at `https://<host of EVM_RELAY_URL>/admin/`, for example `https://miden-evm-relay.<subdomain>.workers.dev/admin/`. The dashboard and the wallet API share one hostname, so an Access application can protect only the path `/admin`. The Worker's own token check still refuses each `/admin` request when the Access application is missing or wrong.

1. In the Cloudflare dashboard, open **Zero Trust** for the account of the Worker. If Cloudflare asks, choose a team name and the Free plan.
2. Go to **Settings** > **Authentication** > **Login methods**. Make sure that **One-time PIN** is in the list.
3. Go to **Access controls** > **Applications** > **Add an application** > **Self-hosted**. Set:
   - Application name: `EVM relay dashboard`.
   - Destination: the `workers.dev` hostname of the Worker (the host of `EVM_RELAY_URL`), with the path `admin`. When the form asks for a wildcard, add a second destination with the path `admin/*`.
   - Session duration: 24 hours or less.
   - Policy: action **Allow**, include rule **Emails ending in** with `@<the operators' domain>`, for example `@miden.team`.
   - Login methods: **One-time PIN** only.

   Do not make an application for the whole hostname, and do not use the Worker setting "Protect this Worker behind Access" (Workers & Pages > the Worker > Settings). The wallet calls the same hostname with no login: Access on the whole hostname stops every relay. The deploy probe fails when `/healthz` redirects to the Access login.

4. Save the application. Copy the team domain (`https://<team name>.cloudflareaccess.com`) and the **Application Audience (AUD) Tag** of the application.
5. Set the four variables: `EVM_RELAY_ACCESS_TEAM_DOMAIN` and `EVM_RELAY_ACCESS_AUD` (step 4), `EVM_RELAY_ADMIN_EMAIL_DOMAIN` (the operators' domain, without `@`) and `EVM_RELAY_ADMIN_HOSTNAME`, exactly the host of `EVM_RELAY_URL` (no `https://`, no path).
6. Run the deploy workflow. The deploy adds no route. The step log prints `Operator dashboard: on, at the wallet URL https://<hostname>/admin/ (a path-scoped Access application must protect /admin)`. The probe passes when the dashboard paths redirect to the Access login. It also passes when they answer `401` from the Worker, but then it prints a notice that Access does not protect `/admin` yet: examine the Access application of step 3.
7. Open `https://<hostname>/admin/`. Access asks for your email and sends a code to it. After the login, the page opens.

To turn the dashboard off, clear the four variables, run the workflow again and delete the Access application.

No deploy in this mode has run yet, and the Cloudflare menus can change, so treat steps 1 to 4 as a guide.

### Change the gas mode or the config

`GAS_MODE`, `ALLOWED_ORIGINS` and `RELAY_CONFIG` are variables of the deploy. Change `EVM_RELAY_GAS_MODE`, `EVM_RELAY_ALLOWED_ORIGINS` or `EVM_RELAY_CONFIG` (and `EVM_RELAY_RPC_URLS` for a new chain), then run the workflow again. Each deploy sets the variables again. A gas mode that an operator set in the dashboard stays in effect across deploys: a deploy that changes `GAS_MODE` has no effect until an operator selects "Reset to deploy config" in the Configuration tab (see Gas mode under Operator dashboard). `deduct` mode needs a `nativePrice` only for a chain of `EVM_RELAY_RPC_URLS` that is not in `DEFAULT_NATIVE_PRICES`, and the fee goes to the relayer when the config has no `feeRecipient`. The release check refuses a config without a necessary value. Update the wallet-config `relay` section when it names a value that changed: the wallet pins the fee recipient (`relay.feeRecipient`, else `relay.executor`) and a USD limit of the fee of one batch (`relay.maxFee.l1` for Ethereum and Sepolia, `relay.maxFee.l2` for every other chain; 0.50 USD and 0.05 USD by default). The wallet values the quoted fee with its own price of the fee token, and it refuses a quote above the limit.

To move a config from the old fixed fee table: remove `fees` from each chain entry, add `nativePrice` only for a chain that the default table does not have (the Binance symbol of the native coin against USDT, or `usd`), and put each ERC-20 of the old `fees` in `feeTokens` with its symbol (`usd` for USDC). The native coin needs no entry: it is always a fee token.

`--secrets-file` adds and replaces secrets, and it does not delete one. The Worker serves each chain that has an `RPC_URL_<chainId>` secret, so a chain that you remove from `EVM_RELAY_RPC_URLS` stays served until you delete its secret: `npx wrangler@4.151.3 secret delete RPC_URL_<chainId>`. In `deduct` mode, delete the secret before you remove the entry of that chain from `EVM_RELAY_CONFIG`, else the Worker refuses its config: the API routes answer `503 service_unavailable` and `/healthz` reports `ok: false`.

### Rotate the relayer key

Each Sender stores the address of the relayer key with `next_nonce`. When a submit finds another address, the Sender drops `next_nonce`, so the next nonce is the pending count of the new account on the chain. Each row records the relayer that signed it. The timer follows a pending row of the old key to its receipt and sends its stored bytes again, but it cannot replace its fee or cancel it (after its deadline or after reverting simulations), because it cannot sign for the old key. Thus:

1. Wait until no relay is `pending`, so no row of the old key waits for a fee replacement or a cancel.
2. Set `EVM_RELAY_RELAYER_PRIVATE_KEY` to the new key, fund the new address, update the executor in the wallet-config `relay` section, and run the workflow.
3. Move the remaining funds out of the old account.

A batch that a wallet signed for the old executor is refused after the change, because the batch names its executor. The wallet reads the account again and signs for the new executor.

### Hyperliquid funding is not relayed

The relay is for a bridge-in to Miden only. The default call rules of Arbitrum (`42161` and `421614`) allow the Circle CCTP burn to Miden through the executor, and do not allow the Hyperliquid funding of the Perps and Predictions burner addresses: `depositForBurnWithHookAndFees` to Hyperliquid's Arbitrum CCTP forwarder with the `hypercore-deposit` hook, and the `USDC2` token of Hyperliquid Testnet on `421614`. The relay refuses these calls with `target_not_allowed`. Do not add rules for them to `src/default-call-rules.json`. To relay them on a deployment that needs them, give that chain an `allowedTargets` entry in `EVM_RELAY_CONFIG`, which replaces its call rules with a target list and so removes the calldata checks of that chain.

### Recovery target (The Compact)

On a chain that has `allowedTargets` (or an operator's target list) and Epoch deposits, include The Compact (`0x00000000000000171ede64904551eedf3c6c9788`). On a chain with its own `allowedCalls`, include a rule for each of the four recovery calls. Without it, `GET /v1/account` answers `sponsorsRecovery: false`, and a user cannot release a locked deposit through the relay.

### Read the `relayer_unfunded` log

`POST /v1/relay` answers `503 relayer_unfunded` when the relayer balance is below `gasLimit × maxFeePerGas` of the relay. `POST /v1/quote` and `POST /v1/estimate` answer it when the batch estimate succeeds and the balance is below the quote gas at that `maxFeePerGas`, or when the batch estimate fails and the balance is below the signed calibration estimate at that `maxFeePerGas`. Then the Worker writes one line to the Workers logs (Cloudflare dashboard, the Worker, Observability or Logs):

```
evm-relay: the relayer account cannot pay the gas on chain <chainId>.
```

The line names only the chain. Fund the relayer address on that chain. No deploy is necessary: the next relay reads the balance again.

In `sponsor` mode an earlier line shows that the balance is low, before a relay fails:

```
evm-relay: the relayer balance is below the sponsor reserve on chain <chainId>.
```

`GET /v1/account` writes it when the balance is below 1,000,000 gas at the relay's `maxFeePerGas`, and answers `relayerFunded: false`. The wallet then offers no new deposit on that chain until the relayer has funds again.
