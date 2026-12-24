# Private bridge-out

This service releases private bridge-outs. Circle pays a USDCx burn, and Epoch pays an order for USDCx or a different asset. Only Miden testnet is supported now.

The user sends a private note to the passthrough account. The wallet gives the note details to this Worker, which stores them encrypted until the release time. Then the Worker runs the passthrough transaction, gets the proof from the remote Miden prover, and submits it. On the Circle route, the transaction makes the public USDCx burn note, and Circle pays the burn to the Ethereum address. On the Epoch route, it makes the public collateral note. Then the Worker sends the order to Epoch, and Epoch pays the Ethereum address.

- The public cannot see a direct link between the user and the burn or the collateral. See "Privacy limits" for who can.
- The Worker holds no key that controls funds. It cannot take the money or change the Ethereum address.
- Until the release, the user can take the note back with a transaction of their own account. This does not need the Worker.

## Layout

| Path                                          | Content                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `contracts/*.masm`                            | The auth component and the emit component of the passthrough account, and the note scripts                           |
| `contracts/*.mjs`                             | Compile the contracts, make the private notes, the release bodies and the transaction requests                       |
| `contracts/passthrough.testnet.json`          | The generated artifact: the passthrough account, its ID, and the script roots                                        |
| `src/index.ts`, `src/cors.ts`, `src/parse.ts` | The front Worker: origins, rate limits, body size, cheap checks. It uses no WebAssembly                              |
| `src/state.ts`                                | The state machine and all its times. It has no I/O                                                                   |
| `src/release.ts`, `src/release-object.ts`     | One release: row, encrypted body, one alarm. One Durable Object per release                                          |
| `src/releaser.ts`, `src/releaser-object.ts`   | The one Durable Object with WebAssembly. It runs one operation at a time                                             |
| `src/quota.ts`                                | The limit of new releases of all callers                                                                             |
| `src/passthrough.ts`                          | The operations with the Miden SDK: check a body, look for the note, release, read the network                        |
| `src/epoch-types.ts`, `src/epoch-order.ts`    | An Epoch order: its shape, its hash, and the border to the client                                                    |
| `src/epoch-client.ts`                         | The HTTP calls to Epoch. Only the object of a release uses it                                                        |
| `src/sdk-session.ts`                          | The SDK instance: request time limits, in-memory databases, silent console                                           |
| `src/local.ts`, `dev/prover-bridge.mjs`       | For `wrangler dev` only                                                                                              |
| `vendor-sdk.mjs`                              | Makes `vendor/` (ignored by git) from the installed SDK. It fails if the SDK does not have the text that it replaces |
| `test/`                                       | Jest tests (`*.test.ts`), and `*.node.mjs`, which use the real SDK                                                   |
| `checks/`                                     | Checks against testnet. They are not a part of CI                                                                    |

## The contract

The passthrough account has no key, so anybody can run a transaction with it. Its auth procedure is the only guard:

- the input notes must be one of the two sets below;
- a transaction script is refused;
- the account state must not change, and the vault must be empty at the end.

| Input notes                                               | Transaction                    |
| --------------------------------------------------------- | ------------------------------ |
| One note with the script `note.masm`                      | The release of a USDCx burn    |
| One note with the script `epoch.masm`                     | The release of an Epoch bridge |
| A P2IDE note, then one note with the script `refund.masm` | The refund of an Epoch bridge  |

One transaction handles one bridge-out. With more notes, one note could use the money that another note put in the vault.

### The USDCx burn

`note.masm` has two actions. Action 0 runs only on the passthrough account. It makes the burn note, the note that pays the USDCx faucet for the burn, and the fee note of the transaction. All values come from the note storage, so the caller cannot change them. Action 1 runs only on the account that sent the note, and gives the money back.

The burn note pays 10 times the burn price of now, because the price can go up while the note waits. If a burn pays too little, the faucet does not consume it. Then a second fee sponsorship note for the same burn, from any account, corrects it.

### The Epoch route

`epoch.masm` has the same two actions. Action 0 makes three notes, and all values come from the note storage:

1. The collateral note: a public P2IDE note to the Epoch allocator, with the hash of the order as its attachment. It gets all the money after the two fees, in USDCx or in a different asset such as ETH.
2. The refund note: a private note that holds the fee of a possible refund, in USDCx.
3. The fee note of the transaction, in USDCx.

If Epoch does not take the collateral, the passthrough account can take it back from the reclaim height. The public would see the user as the reclaimer, so the passthrough account is the reclaimer. This is how the money goes to the correct person:

- The refund terms are the recipient of a private return note, 4 random items, and the tag of the return note. The serial number of the collateral note is the hash of the terms. It looks like a random serial number.
- The refund note has the terms in its private storage. In a refund, its script compares the hash of the terms with the serial number of the collateral note, and the sender of the collateral note with the passthrough account. Then it moves all of the collateral to the return note.
- The fee comes only from the refund note. Thus a runner cannot take a fee from the collateral, and a refund of ETH works too.
- Anybody who has the terms can run a refund, but the money always goes to the return note. If the refund note is lost, or its fee is too small, the user sends a new one from their own account (`makeRefundNote`).
- If Epoch pays, the user takes the money of the refund note back. The storage names the user as its owner.

**Only the terms can release the collateral.** `makeEpochBridgeOut` gives them in `refund`. The wallet must store `refund` before it sends the private note. The release body does not contain the terms, so the Worker cannot run a refund and does not see the return note. Nobody can take the collateral back if the terms are lost and Epoch does not pay.

The account accepts only the P2IDE script of `p2ideScriptRoot`. If an SDK update changes that script, `makeEpochBridgeOut` stops with an error, because this account could not take such a note back.

### The artifact

`contracts/passthrough.testnet.json` has these fields: `network`, `rpcUrl`, `proverUrl`, `usdcxFaucetId`, `passthroughId`, `noteScriptRoot`, `epochScriptRoot`, `refundScriptRoot`, `p2ideScriptRoot`, and `passthroughAccount` (the serialized account in hex, without `0x`). The Worker imports this file. It does not compile MASM.

`passthroughAccount` is the account before its first transaction (nonce 0). The first transaction sets the nonce to 1, and then the network refuses a transaction that starts from nonce 0. Thus each client first imports the account from the network by `passthroughId`. It uses `passthroughAccount` only when the network does not have the account.

`npm run build:artifact` makes the file again. After a change of a note script, `steps.masm`, `emit.masm` or the P2IDE script of the SDK, add `-- --update-root`. A change of the contracts gives a new account ID. The wallet pins `noteScriptRoot`, so do not change `note.masm` or `emit.masm` without a change of the wallet. `test/notes.node.mjs` fails when the file is not the build of the contracts.

## The API

The client selects `{id}`: 32 random bytes in lowercase hex. The ID is the only capability for `GET` and `DELETE`, so keep it secret. Do not derive it from the note, because the note ID is public.

| Route                      | Result                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`             | `200 { "status": "ok", "network": "testnet", "passthroughId": "0x…" }`                                                                                        |
| `PUT /v1/releases/{id}`    | `201 { "status": "scheduled", "releaseAt": n }`. The same body again gives `200` and the current state. A different body for the same ID gives `409 conflict` |
| `GET /v1/releases/{id}`    | `200 { "status", "releaseAt", "failure"?, "orderNonce"? }`, or `404 not_found`                                                                                |
| `DELETE /v1/releases/{id}` | `200 { "status": "cancelled" }` while the status is `scheduled`. After that, `409 not_cancellable`                                                            |

### The release body

The wallet makes the body and stores it before it sends the private note. Without the note details, the user cannot get the money back.

The Circle route has no `route` field:

```json
{
  "note": "<hex of the serialized private Note>",
  "burn": "<hex of the serialized burn Note>",
  "sponsorship": "<hex of the serialized fee sponsorship Note>",
  "attachments": [{ "commitment": "0x<word>", "felts": ["<decimal>"] }],
  "releaseAt": 1798021269191
}
```

The Epoch route:

```json
{
  "route": "epoch",
  "note": "<hex of the serialized private Note>",
  "collateral": "<hex of the serialized collateral Note>",
  "attachments": [{ "commitment": "0x<word>", "felts": ["<decimal>"] }],
  "order": {
    "sponsor": "0x<address>",
    "witnessType": "address tokenIn,uint256 tokenInAmount,…,string midenNoteId",
    "mandate": { "tokenIn": "0x<address>", "tokenInAmount": "6000000", "…": "…", "midenNoteId": "" }
  },
  "releaseAt": 1798021269191
}
```

`attachments` holds the preimages of the attachments of the public note, in the order of the note storage: two for the burn note, one for the collateral note. `releaseAt` is a time in milliseconds, at most 72 hours after the request. A time in the past means: release now. The wallet adds the random wait. The Worker does not add one.

The Worker checks that all parts of the body agree, and refuses a body that does not match before it stores it.

For `order`, `src/epoch-order.ts` has the exact fields. All values are strings, and the addresses are lowercase. These rules are for the wallet:

- **Use a new random address as the `sponsor` of each order, and not the recipient.** The sponsor signs nothing. Epoch does not reserve a nonce, so two orders with one sponsor can get the same nonce.
- **Give the reclaim height sufficient time.** Count from the tip: the blocks until `releaseAt`, then `midenMinReclaimBlocks` of Epoch, then 600 blocks for the order, then some hundred blocks for the tries of the release. With less, the release fails with `order_expired`.
- The Worker cannot check the recipient of the refund note, because the body does not contain that note. The wallet must store `refund` (see "The Epoch route").

### Statuses

| Status      | Meaning                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `scheduled` | The Worker waits for `releaseAt`, or for the next try                                          |
| `releasing` | A try runs now, or the Worker waits for the commit of a submitted transaction                  |
| `ordering`  | Epoch only. The network committed the collateral note, and the Worker sends the order to Epoch |
| `released`  | Circle: the network committed the burn note. Epoch: Epoch has the order. Final                 |
| `failed`    | The Worker stopped. `failure` gives the reason. Final                                          |
| `cancelled` | The client cancelled before the release. Final                                                 |

On the Epoch route, `released` is not a payment. The wallet asks Epoch for the payout with the sponsor and `orderNonce`. If Epoch does not pay before the reclaim height, the user needs a refund.

`orderNonce` is there after the Worker selected a nonce. It can change, or go away for some time, until the status is final.

| `failure`              | Where the money is              | Meaning                                                                                                                                                                                              |
| ---------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `note_not_found`       | With the user                   | The private note was not on the network in time (see "Timings"). If the wallet sent it later, the user can take it back                                                                              |
| `note_spent`           | With the user                   | The user took the note back                                                                                                                                                                          |
| `transaction_rejected` | Private note                    | The Miden VM or the node refused the transaction 8 times. The user can take the note back                                                                                                            |
| `gave_up`              | Private note                    | The network, the prover or Epoch was not available for too long. The user can take the note back, if it is not spent                                                                                 |
| `no_quote`             | Private note                    | Epoch only. Epoch did not offer the minimum of the order for too long. The price can be too low, or no solver runs: Epoch gives the same answer. The user can take the note back, if it is not spent |
| `order_expired`        | Private note                    | Epoch only. The reclaim height is too near for a new collateral note. The user can take the note back                                                                                                |
| `refund_needed`        | Collateral note                 | Epoch only. The Worker could not confirm that Epoch has the order. The private note is spent, so the user cannot take it back. The user needs a refund from the reclaim height                       |
| `result_unknown`       | Private note or collateral note | Epoch only. The network gave no answer for 24 hours after a submit. The wallet must look for the two notes on the network                                                                            |

After `refund_needed`, look first if the network has the nullifier of the collateral note: the last order can have an unknown result, and then Epoch can still pay.

### Access

A wallet app cannot keep a secret, so the API has no token.

- **Origins.** `ALLOWED_ORIGINS` is a JSON array of exact origins. A request with another `Origin` gets `403 origin_not_allowed`. A request with no `Origin` header is allowed, because the browser sends none with the `GET` of an extension. This stops other web pages. It does not stop a program, which can send any header.
- **Limits per caller IP, in 60 seconds:** 120 `GET`, 10 `PUT` and 10 `DELETE`. Cloudflare counts them per location, so they are approximate.
- **Limit of all callers:** 20 new releases in 10 minutes. The Releaser counts them. A repeated `PUT` or a body that does not match does not count.
- **Funding deadline.** A release whose note does not come is deleted. See "Timings".

An attacker with many IP addresses can use the limit of all callers, and then new releases get `429` for up to 10 minutes. Stored releases continue. The wallet must send the private note only after the `PUT` succeeded.

### Errors

Errors have the shape `{ "error": "<code>", "message": "<text>" }`.

| Code                  | Status | Meaning                                                                                                                           |
| --------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_request`     | 400    | The body is not valid, or its notes do not match                                                                                  |
| `origin_not_allowed`  | 403    | The origin is not in `ALLOWED_ORIGINS`, or a preflight asks for a method or header that the API does not use                      |
| `not_found`           | 404    | The route or the release does not exist                                                                                           |
| `method_not_allowed`  | 405    | See the `Allow` header                                                                                                            |
| `conflict`            | 409    | A different body has this ID                                                                                                      |
| `not_cancellable`     | 409    | The release started or is final                                                                                                   |
| `payload_too_large`   | 413    | The body is larger than 64 KiB                                                                                                    |
| `rate_limited`        | 429    | A limit is reached, the Releaser has no time, or Epoch does not answer the `PUT` of an Epoch release. `Retry-After` is 60 seconds |
| `internal_error`      | 500    | The request failed. The text has no details                                                                                       |
| `service_unavailable` | 503    | `ALLOWED_ORIGINS` or `PAYLOAD_KEY` is missing or not valid                                                                        |

## State machine

1. `scheduled`: the alarm waits. If `releaseAt` is after the funding deadline, the Worker looks for the note at the deadline. The status stays `scheduled`, so the client can cancel during the look.
2. At `releaseAt`, the row changes to `releasing` before the Releaser gets the work. On the Epoch route, the Worker first asks Epoch for its account, its minimum number of blocks and a quote. The status stays `scheduled` during these questions and while Epoch does not take the order.
3. The Releaser reads the network. If our burn note is there, the status is `released`. If our collateral note is there, the status is `ordering`. If the private note is spent without our public note, a second check 10 seconds later gives `failed` with `note_spent`.
4. The Releaser syncs, imports the passthrough account, executes, and proves. Before the submit it asks the Release for permission. The Release writes the expiration block of the proof in the row, then answers. No answer means no submit.
5. After a submit, the alarm checks the network each 5 seconds. Only the ID of our burn note or collateral note is a proof of the release.
6. When the network is more than 2 blocks past the expiration block, and the note is not spent, the old transaction can never commit. Then the status is `scheduled` again, and the next try starts from the beginning.
7. `ordering`: 12 seconds after the commit was seen, the Worker gets a nonce from Epoch, writes it in the row, and then sends the order. Each later try first looks for the order with this nonce and this collateral note:

| Epoch has                                 | Next step                                                                        |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| Our order                                 | `released`                                                                       |
| No order with this nonce                  | Send the order again with the same nonce                                         |
| An order for another note with this nonce | Get a new nonce, write it, and send the order. A nonce that is taken is not used |
| No answer                                 | Wait. The nonce does not change                                                  |

The three invariants of `src/state.ts`:

1. The row holds the expiration block of a transaction before the submit of that transaction.
2. While the status is `scheduled`, no transaction of the release can commit. Thus `DELETE` has one result: it is first and nothing is ever submitted, or the try is first and the answer is `409`.
3. The row holds the nonce of an order before the first submit with it. The nonce changes only when Epoch has the order of another note with it. Thus Epoch cannot have our order two times.

A second try is safe, because the network accepts the note only one time.

### Timings

| Case                                                                      | Wait before the next step               | End                                                                         |
| ------------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------- |
| The note is not there at the funding deadline, 60 minutes after the `PUT` | One more look, 5 minutes later          | `note_not_found` after 65 minutes                                           |
| A look at the funding deadline gets no answer                             | 5 minutes, 4 looks in total             | None. The tries at `releaseAt` decide                                       |
| The note is not there at `releaseAt`                                      | 5, 10, 20, 40, then 60 s                | `note_not_found` after 30 minutes, if it was missing for the last 5 minutes |
| Prover, RPC, Releaser or Epoch not available                              | 15 s, 30 s, 1, 2, 4, 8, then 15 minutes | `gave_up` after 6 hours                                                     |
| Epoch does not offer the minimum                                          | 15 s to 15 minutes, as above            | `no_quote` after 6 hours                                                    |
| Less than the minimum of Epoch and 600 blocks to the reclaim height       | None                                    | `order_expired` immediately                                                 |
| The VM or the node refuses the transaction                                | 15 s to 15 minutes, as above            | `transaction_rejected` after 8 refusals (about 30 minutes)                  |
| The network gives no answer after a submit                                | A check each 15 s                       | `gave_up` after 24 hours. On the Epoch route `result_unknown`               |
| Epoch does not take the order after the commit of the collateral          | 15 s, 30 s, 1, 2, 4, then 5 minutes     | `refund_needed` at the reclaim height, at most 12 hours after the commit    |

The first two rows are only for a release with `releaseAt` more than 60 minutes after the `PUT`. If `releaseAt` comes before the second look, the tries decide.

The other times count from the later of `releaseAt` and the request, but the time of the order counts from the commit of the collateral. Each wait has a random part of up to 20 percent. A payment can follow `gave_up` only after 24 hours with no answer of the network.

The Worker continues with a refused order, because the user cannot get a refund before the reclaim height, and the price can become better. It computes the time of the reclaim height with 3 seconds for each block.

A normal release takes 6 to 10 seconds in the Releaser. In a testnet check, Circle paid 29 seconds after `releaseAt`. The Releaser runs one operation at a time, because the Miden client is single-threaded and the memory limit is 128 MB.

## Privacy limits

| Who                          | What they can see                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The public                   | That the user account made a private note at some time, and later that the passthrough account made a burn or a collateral note, with its amount. A burn shows the Ethereum address. A collateral note shows the hash of the order, and the payout of Epoch on the EVM chain shows the address. The private note has a random tag, and its details and nullifier do not show the link. Time and amount can show it: a short wait, few users, an unusual amount, or a user account with a public balance |
| This Worker and its operator | All of it, from the `PUT` until the body is deleted, but not the refund note or the return note. Also the IP address of the caller. Cloudflare can see the same                                                                                                                                                                                                                                                                                                                                         |
| Epoch                        | The order: the recipient, the sponsor, the amounts and the collateral note. It gets the order some seconds before the release, for the quote, and earlier if the first quote is not sufficient. At the `PUT`, the Worker asks only for the settings. Epoch does not get the private note or the user account from the Worker                                                                                                                                                                            |
| The Miden prover             | All of it, at the release: it gets the private note as a part of the proof input                                                                                                                                                                                                                                                                                                                                                                                                                        |
| The Miden RPC node           | The link. The Worker asks for the private note, its nullifier and the public note in the same try, then submits. The node cannot see which user is behind the IP addresses of Cloudflare, but the network shows the sender of the private note                                                                                                                                                                                                                                                          |

**The funding check tells the RPC node early that a note has a release.** The look at the deadline asks only for the ID of the private note: not for its nullifier or its public note. So 60 minutes after the `PUT`, the node can learn that this note is a private bridge-out, but not where the money goes or when. The look is one request in the normal case and at most 4, and not a poll. A release with `releaseAt` in the first 60 minutes has no look.

Rules of the Worker:

1. It stores the body encrypted (AES-256-GCM, with the release ID as additional data). The key is a Worker secret.
2. It deletes the body when a status is final. It deletes the row 24 hours later. On the Epoch route, the row holds the ID of the collateral note and the nonces of the order, not encrypted. Both are public or known to Epoch.
3. No log, error or status contains a note, an address, an amount, a note ID, a transaction ID or a release ID. Logs are off. `wrangler tail` shows request paths, and a path contains a release ID, so do not use it with real releases.

### Key rotation

SQLite Durable Objects have point-in-time recovery for the last 30 days. Assume that a deleted body stays in it, also after `deleteAll()`. Only the loss of the key makes such a body unreadable.

1. Set `PAYLOAD_KEY_PREVIOUS` to the current key, then set `PAYLOAD_KEY` to a new key. In this order, each stored body always has a key.
2. Wait 5 days. A body lives at most 108 hours: 72 hours until `releaseAt`, 24 hours of tries, and 12 hours for an Epoch order.
3. Delete `PAYLOAD_KEY_PREVIOUS`, and destroy each other copy of the old key.

After step 3, the bodies of before step 1 are unreadable. Without a rotation they can be readable for 30 days. A rotation each week gives at most 12 days. Cloudflare does not show a secret again, so keep the current key in a password manager for step 1, and delete it there in step 3.

Cloudflare makes a new Worker version for each change of a secret and keeps old versions. Its documentation does not say if an old version keeps the old secret value. Delete old versions if this is important.

## WebAssembly

- Workers cannot load a `.wasm` file from a URL, so `vendor-sdk.mjs` makes a copy of the SDK that takes the module and a `fetch` as parameters. Wrangler runs it before each build.
- One instance serves all operations. After a trap, a time limit, or more than 80 MB of memory, the next operation gets a new instance. An abort of the Durable Object is not sufficient, because objects can share the module globals.
- Each request has a limit of 20 seconds (90 seconds for the prover). Each operation has a limit too: 12 seconds for a body check, 45 seconds for a network check, 150 seconds for a try.
- Each operation gets new in-memory databases.

## Variables and secrets

| Name                        | Kind                | Purpose                                                                                                      |
| --------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ALLOWED_ORIGINS`           | variable            | JSON array of exact allowed origins, no wildcard. `[]` refuses each request that has an `Origin` header      |
| `PAYLOAD_KEY`               | secret              | The key of the stored bodies, 64 hex characters                                                              |
| `PAYLOAD_KEY_PREVIOUS`      | secret, optional    | The key before the last rotation. It only decrypts                                                           |
| `LOCAL_PROVER_URL`          | `wrangler dev` only | A loopback HTTP/2 bridge to the prover. The Worker ignores all other hosts                                   |
| `LOCAL_FUNDING_DEADLINE_MS` | `wrangler dev` only | A shorter funding deadline. The time between two looks is one twelfth of it. The Worker ignores a longer one |

The URL of Epoch is a constant in `src/release-object.ts`.

## Run it on this computer

Run all commands in this directory, after `yarn install` in the root of the repository.

```sh
printf 'PAYLOAD_KEY=%s\n' "$(openssl rand -hex 32)" > .dev.vars
npm run dev:prover   # in a second terminal
npm run dev          # http://127.0.0.1:8791
```

The local runtime uses HTTP/1.1, and the Miden prover refuses it. `dev:prover` is a bridge to HTTP/2.

The local Worker refuses each page of a browser. For a local wallet, start it with its origin: `npm run dev -- --var 'ALLOWED_ORIGINS:["chrome-extension://<id>"]'`.

`npm run build` makes `vendor/` and checks the types. `npm test` runs all tests. They use no network.

### Checks against testnet

The scripts use only the Circle route. The Epoch route had one manual run through a local Worker on testnet.

The checks use testnet money from the public faucet. They write the note details to `~/.miden/private-bridge-checks` (`PRIVATE_BRIDGE_DATA` changes it), because a stopped run needs them to get the money back.

```sh
node checks/contract-attacks.mjs                                              # no Worker, no money
export PRIVATE_BRIDGE_URL=http://127.0.0.1:8791
node checks/e2e-cancel.mjs                                                    # cancel, then take the money back
node checks/e2e-release.mjs --amount 2                                        # a real release and payout
node checks/e2e-failures.mjs                                                  # refusals. It needs a run of e2e-cancel
npm run dev -- --port 8792 --var LOCAL_FUNDING_DEADLINE_MS:20000              # in another terminal
PRIVATE_BRIDGE_URL=http://127.0.0.1:8792 node checks/e2e-funding.mjs          # it also needs a run of e2e-cancel
```

## Deploy

There is no deploy workflow. An operator runs these steps in this directory.

```sh
npm run build && npm test
npx wrangler@4.151.3 deploy --var 'ALLOWED_ORIGINS:["chrome-extension://<id>","capacitor://localhost","http://localhost","http://tauri.localhost","tauri://localhost"]'
npx wrangler@4.151.3 secret put PAYLOAD_KEY   # only the first time. Paste the output of: openssl rand -hex 32
curl https://<worker host>/healthz
```

Give `--var` with each deploy: without it, the deploy sets `ALLOWED_ORIGINS` to the `[]` of `wrangler.jsonc`. Until `PAYLOAD_KEY` is set, each `PUT` answers `503`.
