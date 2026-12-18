# Conventions of the operator dashboard (admin-app)

Read this file before you change the dashboard. It tells you where code goes, which parts to use, and what a feature
must do before it is complete. All text is ASD-STE100 Simplified Technical English.

## 1. Layout and ownership

```
admin-app/
  index.html            The page. Loads public/theme.js (blocking) and src/main.tsx.
  primitives.html       Development only: every primitive and building block (ADMIN_PRIMITIVES=1).
  public/               Files with fixed names. The build copies them as they are.
    theme.js            Sets the theme class before the first paint. Classic script, no module.
    signin.html         The sign-in page. Static, no React.     } The only files that the Worker serves with
    signin.js           Its script (error sentence, theme).     } no session (PUBLIC_FILES of src/admin/google.ts).
    style.css           Its hand-written style. No font file.   } Keep them hand-written.
  src/
    main.tsx            Entry. Fonts, index.css, <Providers>, <App>.
    providers.tsx       Theme, Framer Motion config, tooltips, overview store, dialogs, toaster.
    App.tsx             The tabs, the sections of each tab panel and the dialogs. The foundation owns it.
    index.css           Tailwind, the theme tokens, the scroll-lock rule.
    components/ui/      shadcn/ui primitives. Change only to fix a bug for all users of a primitive.
    components/         Shared building blocks (section 4). Ask before you add one; do not fork one.
    lib/                Data and state: api, errors, format, overview store, dialogs, theme, the tab in the URL hash
                        (page-hash, page-location), gas mode words (gas-mode), shared rules (control-model,
                        rebalance-token, bridge-sources). No JSX in api/format.
    lib/__tests__/      Jest tests of lib/.
    lib/__fixtures__/   JSON answers of the Worker for tests.
    dev/                The primitives page. Never imported by src/main.tsx.
    features/<name>/    One folder per feature. The feature engineer owns it.
```

Feature folders and their owners:

| Folder                    | Exports                                                        | Mounted in App.tsx                                                                                                        |
| ------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `features/attention/`     | `AttentionSection`, `AttentionTabCount`                        | Overview tab, first; the count on the Overview tab                                                                        |
| `features/summary/`       | `SummarySection`                                               | Overview tab                                                                                                              |
| `features/chains/`        | `ChainsSection`                                                | Overview tab                                                                                                              |
| `features/transactions/`  | `TransactionsSection`                                          | Transactions tab                                                                                                          |
| `features/configuration/` | `GasModeCard`, `ChainsConfigCard`, `GasModeDialog`, `RpcSheet` | Configuration tab; the dialog and the sheet once                                                                          |
| `features/alerts/`        | `AlertsBell`, `AlertsCard`, `useSenderReturn`                  | the bell in the header (`AppShell actions`); the card on the Configuration tab after the gas mode; the hook once in `App` |
| `features/change-log/`    | `ChangeLogCard`                                                | Configuration tab, last                                                                                                   |
| `features/rebalance/`     | `RebalanceSheet` (+ flow bar)                                  | once, as a dialog; the flow bar on every tab                                                                              |
| `features/bridge/`        | `BridgeSheet` (+ flow bar), `useBridgeFlowTarget`              | once, as a dialog, right after `RebalanceSheet`; the flow bar on every tab (above the rebalance bar when both show)       |
| `features/controls/`      | `PauseDialog`, `TargetsSheet`                                  | once, as dialogs                                                                                                          |

Rules:

- A feature exports its parts only from `features/<name>/index.ts`. Do not import a file inside another feature.
  To open the dialog of another feature, use `useDialogs()` (section 6). A rule that two features need goes in
  `lib/` (for example `rebalanceToken` in `lib/rebalance-token.ts`, `pauseActionView` in `lib/control-model.ts`,
  `bridgeSource` in `lib/bridge-sources.ts`). App.tsx passes values from one feature to another as props (the flow
  targets of the rebalance and of the gas bridge to `ChainsSection`).
- A feature keeps its own model files (pure functions) in its folder, for example `features/controls/targets-model.ts`,
  with tests in `features/<name>/__tests__/`.
- Do not edit `App.tsx` to add a section. Ask the foundation owner. The dialogs are mounted once, outside the tab
  panels, so every tab can open them.

### Tabs and the URL hash

The page has three tabs: Overview, Transactions, Configuration. The URL hash is the only state of the tab
(`lib/page-hash.ts`, tested):

- `#overview`, `#transactions`, `#configuration` select the tab. No hash, or a hash that names no tab: Overview.
- `#<tab>/<chain id>` also names a chain: Overview scrolls to its card, Transactions selects its list, Configuration
  scrolls to its row. The element has `data-chain-target="<id>"` and `tabIndex={-1}`; `useChainTarget` scrolls to it,
  focuses it and marks it (`data-marked`) for 2.4 s. A chain id that is not a positive integer is ignored.
- `openTab(tab, chainId?)` (`lib/page-location.ts`) sets the hash, so a reload keeps the tab and Back goes to the tab
  before. `usePageLocation()` reads it. The tab list uses manual activation: an arrow key moves the focus only.
- Make a link to a tab with `pageHash(tab, chainId)`, as the chain card "Configure" link does.

What each panel does while another tab is selected:

| Panel         | While not selected                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| Overview      | Unmounted. It sends no request of its own (the overview store reads for every tab).                       |
| Transactions  | Mounted and hidden: it keeps its rows, its pages and its chain. It sends no request; it reads when shown. |
| Configuration | Unmounted. Only its change log card sends requests, and only while the tab is open.                       |

On every tab: the header, the page notices (session ended, stale data, the gas mode outage) and the flow bars of the
rebalance and of the gas bridge. The attention list is on Overview only; while another tab is selected, the Overview
tab shows the count of its lines (`AttentionTabCount`, the tone of the worst line).

## 2. Import paths

- In `src/` (not tests): use the alias `@/`, for example `import { Button } from '@/components/ui/button'`.
- In `src/lib/` files that tests import, and in all tests: use relative paths (`../api`). The root Jest config has no
  `@/` mapper. A test can import a component that uses `@/` only after a mapper is added; ask first.
- Import types with `import type` (the tsconfig has `verbatimModuleSyntax`).
- Icons: `lucide-react` (v1). Use the `...Icon` names (`PauseIcon`). `Loader2` does not exist in v1: use `Spinner`.

## 3. Primitives (`src/components/ui/`)

shadcn/ui new-york, Tailwind v4, CSS variables, `data-slot` on each part. Adapted for the CSP and React 18 (see the
deviation list at the end). Usage is as in the shadcn documentation unless this table says otherwise.

| File                | Exports and props                                                                                                                                                                                                                           | Use it for                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `button.tsx`        | `Button` `variant`: default, destructive, outline, secondary, ghost, link. `size`: default, sm, lg, icon, icon-sm, icon-lg. `asChild`. Forwards a ref. `aria-disabled` looks disabled but keeps focus.                                      | Every button and button-link.                          |
| `card.tsx`          | `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardAction`, `CardContent`, `CardFooter`                                                                                                                                             | Every boxed area.                                      |
| `badge.tsx`         | `Badge` `variant`: default, secondary, destructive, outline. Forwards a ref.                                                                                                                                                                | A tag. For a status, use `StatusBadge`.                |
| `alert.tsx`         | `Alert` `variant`: default, destructive, warning, info, success. `AlertTitle`, `AlertDescription`.                                                                                                                                          | A notice in the page or in a dialog.                   |
| `dialog.tsx`        | `Dialog` and parts. `DialogContent` `showCloseButton`.                                                                                                                                                                                      | A short task.                                          |
| `alert-dialog.tsx`  | `AlertDialog` and parts.                                                                                                                                                                                                                    | A confirmation. Prefer `ConfirmDialog`.                |
| `sheet.tsx`         | `Sheet` and parts. `SheetContent` `side`: right (default), left, top, bottom.                                                                                                                                                               | A long task (rebalance, targets).                      |
| `dropdown-menu.tsx` | `DropdownMenu` and parts, `DropdownMenuRadioGroup`, `DropdownMenuCheckboxItem`, `DropdownMenuItem` `variant="destructive"`.                                                                                                                 | Menus.                                                 |
| `tabs.tsx`          | `Tabs`, `TabsList` (`variant`: default, line; forwards a ref), `TabsTrigger` (forwards a ref), `TabsContent`                                                                                                                                | The page tabs (line); the chain tabs (default).        |
| `table.tsx`         | `Table` (scrolls on x), `TableHeader`, `TableBody`, `TableFooter`, `TableRow`, `TableHead`, `TableCell`, `TableCaption`                                                                                                                     | Static tables. For data, use `DataTable`.              |
| `tooltip.tsx`       | `Tooltip`, `TooltipTrigger`, `TooltipContent`. The provider is in `providers.tsx` (300 ms delay).                                                                                                                                           | Extra words. Never the only place of a fact.           |
| `separator.tsx`     | `Separator` `orientation`                                                                                                                                                                                                                   | A rule.                                                |
| `skeleton.tsx`      | `Skeleton`                                                                                                                                                                                                                                  | Loading state with the shape of the data.              |
| `progress.tsx`      | `Progress` `value` (0 to 100). Give an `aria-label`.                                                                                                                                                                                        | A bar of a known part.                                 |
| `input.tsx`         | `Input`. Forwards a ref. `aria-invalid` gives the error style.                                                                                                                                                                              | Text and amount fields (add `numeric`).                |
| `label.tsx`         | `Label`                                                                                                                                                                                                                                     | A label of each field.                                 |
| `native-select.tsx` | `NativeSelect`, `NativeSelectOption`, `NativeSelectOptGroup`. Forwards a ref.                                                                                                                                                               | A select. Radix Select is not CSP-safe.                |
| `switch.tsx`        | `Switch` (`checked`, `onCheckedChange`). Forwards a ref.                                                                                                                                                                                    | An on/off setting (allow a contract).                  |
| `checkbox.tsx`      | `Checkbox` (`checked`, `onCheckedChange`). Forwards a ref.                                                                                                                                                                                  | A choice in a list.                                    |
| `empty.tsx`         | `Empty`, `EmptyHeader`, `EmptyMedia` (`variant="icon"`), `EmptyTitle`, `EmptyDescription`, `EmptyContent`                                                                                                                                   | Empty and failed states.                               |
| `spinner.tsx`       | `Spinner` (an svg). Give `aria-label`, or `aria-hidden` next to text.                                                                                                                                                                       | Progress of a button or a read.                        |
| `kbd.tsx`           | `Kbd`, `KbdGroup`                                                                                                                                                                                                                           | A key name.                                            |
| `toaster.tsx`       | `toast(title, options)`, `toast.success`, `.info`, `.warning`, `.error`, `.dismiss(id?)`. Options: `description`, `duration` (ms, Infinity keeps it), `id` (replace in place), `action: { label, onClick }`. `<Toaster />` is mounted once. | A result that the operator did not wait for on screen. |

No `scroll-area` and no Radix `select`: both add an inline `<style>`, which the CSP refuses.

## 4. Building blocks (`src/components/`)

| Component                                                                                                                         | Props                                                                                                                                                                                                                                                                                                                                     | Usage                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `AppShell`                                                                                                                        | `nav` (the tab list, in the sticky header), `actions` (feature controls in the header, before the theme menu), `children`                                                                                                                                                                                                                 | The frame. Only App.tsx uses it.                                                                                   |
| `PageSection`                                                                                                                     | `title`, `description?`, `actions?`, `id?`, `hideTitle?`, `children`                                                                                                                                                                                                                                                                      | `<PageSection title="Chains" description="...">…</PageSection>`                                                    |
| `StatCard`                                                                                                                        | `label`, `value?`, `unit?`, `hint?`, `status?: { tone, text }` (on the label line; it wraps under a long label), `loading?`                                                                                                                                                                                                               | `<StatCard label="Pending relays" value="12" />`                                                                   |
| `StatList`, `Stat`                                                                                                                | `Stat`: `label`, `value`, `unit?`, `hint?`, `tone?`, `loading?`                                                                                                                                                                                                                                                                           | `<StatList><Stat label="Relays left" value="38" tone="warning" /></StatList>`                                      |
| `StatusBadge`                                                                                                                     | `tone`: neutral, success, warning, critical, info. `icon?` (a lucide icon). `children` = the words.                                                                                                                                                                                                                                       | `<StatusBadge tone="critical">Critical</StatusBadge>`                                                              |
| `AddressText`                                                                                                                     | `value`, `explorerBase?` (explorerAddressUrl or explorerTxUrl), `head?` 6, `tail?` 4, `copy?`, `copyLabel?`, `full?`                                                                                                                                                                                                                      | `<AddressText value={relayer} explorerBase={chain.explorerAddressUrl} copy />`                                     |
| `AmountText`                                                                                                                      | `value` (bigint or decimal string of base units), `decimals`, `symbol?`, `options?` (AmountOptions)                                                                                                                                                                                                                                       | `<AmountText value={balance} decimals={18} symbol="ETH" />`                                                        |
| `RelativeTime`                                                                                                                    | `at` (ms), `intervalMs?` 15000, `prefix?`, `title?` (the tooltip; default the absolute time)                                                                                                                                                                                                                                              | `<RelativeTime at={row.createdAt} />`                                                                              |
| `TimeTooltip`                                                                                                                     | `at` (ms), `text` (a relative time that the caller computed), `title?`, `className?`                                                                                                                                                                                                                                                      | A list that computes the times of all rows with one timer.                                                         |
| `CopyButton`                                                                                                                      | `value`, `label?`                                                                                                                                                                                                                                                                                                                         | `<CopyButton value={hash} label="Copy the hash" />`                                                                |
| `InlineError`                                                                                                                     | `children` (nothing when empty), `id?`                                                                                                                                                                                                                                                                                                    | `<InlineError id="amount-error">{error}</InlineError>`                                                             |
| `ConfirmDialog`                                                                                                                   | `open`, `onOpenChange`, `title`, `description?` (a node), `children?`, `confirmLabel` (it can change: "Pause", "Saving", "Try again"), `busyLabel?`, `cancelLabel?`, `tone?` (default, destructive), `busy?`, `disabled?`, `error?`, `onConfirm`, `initialFocus?` (cancel, confirm), `contentProps?` (from `useDialogSlot`), `className?` | The pause and gas mode dialogs. While `busy` it cannot close. `disabled`: the action keeps focus but does nothing. |
| `DialogMessage`                                                                                                                   | `tone` (ok, critical, low, muted), `text`                                                                                                                                                                                                                                                                                                 | The state line of a confirm dialog ("Saved", the refusal).                                                         |
| `DataTable`                                                                                                                       | `columns` (TanStack `ColumnDef`), `data`, `getRowId`, `caption`, `loading?`, `skeletonRows?` 8, `skeletonRowClassName?` (the height of a skeleton row), `empty?`, `rowClassName?`. Column `meta`: `numeric`, `className`, `skeletonClassName`                                                                                             | The transaction list. Paging stays in the feature ("Load more").                                                   |
| `PageNav`                                                                                                                         | `badges?` (a node per tab)                                                                                                                                                                                                                                                                                                                | The page tab list. Only App.tsx uses it.                                                                           |
| `ThemeToggle`, `UserMenu`, `AppHeader`, `EnvironmentStrip`, `ProductMark`, `PageNotices`, `FirstLoadFailure`, `SessionEndedState` | —                                                                                                                                                                                                                                                                                                                                         | The foundation uses them. Below 1024 px the environment facts move from the header to `EnvironmentStrip`.          |

## 5. Tokens, type and spacing

Colours (Tailwind names; each has light and dark values in `src/index.css`):

| Token                           | Use                                                           |
| ------------------------------- | ------------------------------------------------------------- |
| `background`, `foreground`      | The page and its text.                                        |
| `card`, `card-foreground`       | Cards.                                                        |
| `popover`, `popover-foreground` | Menus, tooltips, toasts.                                      |
| `muted`, `muted-foreground`     | Quiet fills; labels, hints, units (contrast 4.7:1 or more).   |
| `primary`, `primary-foreground` | The main action of an area. One per area.                     |
| `secondary`, `accent`           | Hover and quiet buttons.                                      |
| `destructive`                   | Critical state, failed, and actions that take something away. |
| `success`, `success-foreground` | Healthy, confirmed.                                           |
| `warning`, `warning-foreground` | Act soon: low gas, stale data.                                |
| `info`, `info-foreground`       | In progress: pending, running.                                |
| `border`, `input`, `ring`       | Lines, field borders, focus ring.                             |
| `chart-1` … `chart-5`           | Series of charts only.                                        |

Each status colour has 4.5:1 or more as text on the background and the card, in both themes (measured). On a
status background use the tone at 10 % (`bg-warning/10`) with `text-foreground`, as `StatusBadge` does.
Do not use a literal colour (`text-red-600`, a hex value). If a token is missing, ask for it.

Type:

- Text font: Geist Variable (`font-sans`). Numbers, addresses, hashes, ids: Geist Mono Variable with tabular figures:
  the `numeric` class (or `font-mono tabular-nums`). Right-align numbers in tables (`meta.numeric`).
- Sizes: page section title `text-base font-semibold`; card title `font-semibold` (CardTitle); body `text-sm`;
  labels and hints `text-xs text-muted-foreground`; KPI value `text-2xl font-semibold numeric`.

Spacing (Tailwind steps of 4 px):

- Page column: `max-w-7xl`, `px-4 sm:px-6 lg:px-8`, `gap-8` between sections (AppShell does it).
- In a section: `gap-4` between cards. In a card: the Card parts give `gap-6` and `px-6`; use `gap-3` or `gap-4` in
  CardContent.
- Radius: `rounded-md` for controls, `rounded-xl` for cards (the primitives do it). Base radius 0.625rem.
- Grids: KPIs `grid-cols-2 xl:grid-cols-4`; chain cards `md:grid-cols-2 xl:grid-cols-3`.

Status tone rules:

- `critical`: gas critical, a failed or reverted transaction, a refused write. `warning`: gas low, a stale read, an
  expired job. `success`: healthy, confirmed. `info`: pending, running. `neutral`: not checked, paused by an operator,
  no data.
- A status is always Badge + icon + words. Colour is never the only signal.
- One tone per fact. Do not colour a whole card; put a StatusBadge in `CardAction`.

Motion: Framer Motion for anything more than a hover or a Radix open/close (`tw-animate-css` classes of the
primitives are fine). Keep it short (150 to 250 ms) and only to show a change. `MotionConfig reducedMotion="user"` is
set. Add `motion-reduce:animate-none` to a CSS animation such as `animate-spin`. Do not use `AnimatePresence`
`mode="popLayout"`: it adds a `<style>` element (CSP).

## 6. Data and state

`src/lib/api.ts`: one function per route, and a reader per answer. Types: `Overview`, `Chain` (`ChainOk` |
`ChainUnavailable`, tell them apart with `chain.status`), `ChainControl`, `TargetsView`, `HistoryRow`,
`TransactionsPage`, `Quote`, `SwapResult`, `SwapStatus`, `BridgeQuote`, `BridgeResult`, `BridgeStatus`,
`ControlResponse`, `GasModeView`, `GasModeWrite`, `RpcView`, `RpcResponse`, `AuditEntry`, `AuditPage`, `AlertsView`,
`AlertsSender` and the request types. Requests: `fetchOverview`, `fetchTransactions(chainId, { limit, before, signal? })`,
`fetchQuote`, `postSwap`, `fetchSwapStatus`, `fetchBridgeQuote`, `postBridge`, `fetchBridgeStatus(depositAddress)`,
`postPause`, `postTargets`, `postGasMode({ mode })`, `postRpc({ chainId, url })`,
`fetchAudit({ limit, cursor, signal? })`, `postAlerts({ enabled })`, `postDisconnectSender()`, `postTestEmail()`,
`postLogout`. `SENDER_LOGIN_PATH` is a link, not a request. Each request throws an `ApiError` (`lib/errors.ts`).
Never parse an answer in a feature: add a reader to api.ts with a test.

The RPC endpoint: `Chain.rpc` is an `RpcView` (`host`, `source`, `hasDeploy`, `change`), or null from a Worker older
than the setting. The URL of an endpoint is a secret: the Worker sends only its host, and the page must never put a
typed URL in a toast, an error text, a log, the hash, storage or a kept draft (`rpc-sheet.tsx` has the rules).

The gas bridge: the source is always ETH on Ethereum (`BRIDGE_SOURCE_CHAIN_ID`, chain 1); the relayer is always the
recipient. `ChainOk.gasBridge` (false from an older Worker) and `limits.maxBridgeUsd` (null from an older Worker) gate
it. A `bridge` row of the transaction list carries its detail in `HistoryRow.bridge`, never in `detail`.

The change log: a write that the change log records (pause, targets, gas mode, RPC endpoint, a rebalance transaction,
a gas bridge)
answers `logged`. Call `writeDone(text, answer.logged)` (`lib/write-toast.ts`) after it succeeds: it shows the success
toast, the warning when `logged` is exactly false, and tells the change log card to read again
(`announceWrite`/`subscribeWrites` of `lib/write-log.ts`). The change log also records a connect and a disconnect of
the alert sender (their answers have no `logged`): they call `announceWrite()` only. The alerts switch of one operator
and a test email are not changes: they call neither.

The email alerts: `Overview.alerts` is an `AlertsView` (`available`, `enabled`, `thresholdRelays`, `email`, `sender`,
`senderSupported`), or null from a Worker older than the alerts (no bell, no card).

The gas mode: `Overview.gasMode` is a `GasModeView` (`effective`, `deploy`, `source`, `change`, `deductAvailable`,
`deductProblem`), or null from a Worker older than the setting (the card is then read only). `postGasMode` sends
`sponsor`, `deduct`, or `null` (go back to the deploy config). A dashboard value of `deduct` while `deductProblem` is
set stops every quote and relay; `gasModeOutage(view)` (`lib/gas-mode.ts`) gives the page notice for it.

`src/lib/errors.ts`: `ApiError` (`kind`, `status`, `code`, `detail`, `retryAfter`, `id`), `errorText(error, context?)`
gives the sentence for the operator, `isSessionError(error)`. On a session error, call `endSession()` (below).

`src/lib/format.ts`: `formatAmount`, `formatExact`, `formatFixed`, `parseAmount`, `formatUsd`, `usdCents`,
`formatBps`, `formatPoolFee`, `nativePriceText`, `relaysFor`, `formatCount`, `relativeTime`, `absoluteTime`,
`shortHex`, `explorerUrl`, `meterPosition`, `toBigInt`, `MINUS`. Amounts are bigint; never a float.

`src/lib/overview-store.tsx` (one store per page):

| Hook                                 | Returns                                                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useOverviewState()`                 | `{ phase, overview, receivedAt, failedSince, failureText, refreshing, sessionEnded, signingOut, signOutError }`. `phase`: loading, ready, failed, session-ended. |
| `useOverview()`                      | `Overview` or null.                                                                                                                                              |
| `useChain(chainId)`                  | One `Chain` or null.                                                                                                                                             |
| `useOverviewActions()`               | `{ refresh, applyControl(chainId, control), applyGasMode(view), applyRpc(chainId, rpc), applyAlerts(view), endSession, signOut }`. Stable object.                |
| `useRefreshTask(task)`               | Runs `task` with each overview read (the transaction list). The task catches its own errors.                                                                     |
| `useNow(intervalMs)`                 | The time, new every interval.                                                                                                                                    |
| `useUpdatedText()`, `useStaleText()` | The header and stale texts.                                                                                                                                      |

The store reads at load, then 30 s after each read while the tab is visible, reads at once when the tab is visible
again, and stops for good on a session error or sign-out. After a pause or targets write succeeds, call
`applyControl(chainId, response.control)`; after a gas mode write, `applyGasMode(response.gasMode)`; after an RPC
endpoint write, `applyRpc(response.chainId, response.rpc)` (null removes the chain); after an alerts write,
`applyAlerts(response)`. The answer shows at once and stays over an older overview for 15 s (`lib/control-merge.ts`),
unless the overview has a later change. Each of them but `applyAlerts` reads the overview again.

`src/lib/dialogs.tsx`:

- `useDialogs()` → `{ openRebalance(chainId, { token?, opener? }), openBridge(toChainId, { opener? }),
openTargets(chainId, { opener? }),
openPause(chainId, { opener? }), openGasMode(mode, { opener? }), openRpc(chainId, { opener? }), close(), current }`.
  `openRpc(null)` opens the sheet to add a chain. `mode` is `sponsor`,
  `deduct`, or null (reset to the deploy config). `opener` defaults to the focused element. Pass
  `event.currentTarget` from a click.
- `useDialogSlot(kind, { canClose?, fallbackFocus?, onOpenAutoFocus? })` → `{ request, shown, close, rootProps,
contentProps }`. The owner of a dialog spreads `rootProps` on `<Sheet>`/`<Dialog>` and `contentProps` on the
  content. It gives these rules: the focus goes back to the opener (or the fallback, default
  `#main`), a held Enter or Space does not press a button, and Escape, a click outside and close do nothing while
  `canClose()` is false. Give the first focus with `onOpenAutoFocus` (call `preventDefault()` and focus), not with a
  prop on the content: `contentProps` would replace it. Render from `shown` so the close animation keeps its data.

`src/lib/theme.tsx`: `useTheme()` → `{ mode, resolved, setMode }`. Key `relay-admin-theme`, the same in `theme.js`
and `signin.js`.

## 7. CSP rules

The Worker sends this policy with every page file:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self';
font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

- No inline `<script>`, no `<style>` element, no `style=""` in HTML, no remote font or image, no `eval`.
- React `style={{ … }}` is allowed (it sets `element.style`). Framer Motion is allowed.
- A library that adds a `<style>` element is not allowed: Radix Select, Radix ScrollArea, sonner, `vaul`,
  `react-remove-scroll-bar` (shimmed: `react-style-singleton` is aliased to `src/lib/csp/style-singleton.ts`).
- Images: `data:` or files of the build. Icons: lucide (inline svg).
- `<form>` submit is blocked (`form-action 'none'`): handle `onSubmit` with `preventDefault()`.

How to check: build with `yarn admin:build:primitives`, run the mock (`node dev/admin-mock.mjs`, which serves the build
in `admin-dist/`), open the page and the primitives page with each dialog, menu and toast open, and look for console
errors "violates the following Content Security Policy". A Playwright check can listen for the
`securitypolicyviolation` event.

## 8. Copy

- ASD-STE100 Simplified Technical English: short sentences, one instruction per sentence, active voice.
- Sentence case everywhere ("Gas balance", not "Gas Balance"). No emoji, no exclamation mark.
- Say what happened and what to do: "Could not save the targets. Try again."
- Units after numbers with a space: "38 relays", "4 min ago", "0.012 ETH". Use the real minus `MINUS` from format.ts.
- Error sentences come from `errorText`. Do not show a raw error message.

## 9. Tests and commands

Run in `services/evm-relay`:

| Command                       | What it does                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `yarn admin:dev`              | Vite on http://127.0.0.1:5174/admin/. Run `yarn admin-mock` first (port 8791): Vite sends `/admin/api`, `/admin/auth` and `/__mock` to it. |
| `yarn admin:build`            | The production build into `admin-dist/admin/`.                                                                                             |
| `yarn admin:build:primitives` | The same, with `primitives.html`. Never deploy it.                                                                                         |
| `yarn admin:typecheck`        | `tsc` for the app and `vite.config.ts`. `yarn build` runs it too.                                                                          |
| `yarn admin:test`             | Jest, only `services/evm-relay/admin-app`.                                                                                                 |
| `node dev/admin-mock.mjs`     | The mock serves the build in `admin-dist/` (with the CSP) on 8791.                                                                         |

Tests: `src/**/__tests__/*.test.ts(x)`, run by the root Jest config (jsdom, `@swc/jest`). Import `describe`, `test`,
`expect`, `jest` from `@jest/globals`. Put shared JSON in `__fixtures__/` (not in `__tests__/`: Jest runs every file
there). Run only your folder: `npx jest --config ../../jest.config.ts --rootDir ../.. services/evm-relay/admin-app/src/features/<name>`.

Mock switches: add `?mock=<switch>` to the page URL, before the hash. Join switches with commas
(`?mock=sponsor,zero_gas#configuration`). Groups:

- Data: `healthy`, `zero_gas`, `sponsor` (deploy mode Sponsor, no charges), `no_chains`, `all_unavailable`,
  `no_stable`, `overview_slow` (first read after 4 s), `refresh_fail` (stale data), `unauthorized` (session ended).
- Gas mode: `gasmode_set` (a dashboard value), `gasmode_down` (the outage), `deduct_unavailable`, `gasmode_old` (no
  `gasMode` field), `gasmode_fail`, `gasmode_refuse`, `gasmode_slow`.
- Transactions: `tx_fail`, `tx_slow`.
- Rebalance: `quote_changed`, `busy`, `price_check_failed`, `quote_error=<code>` (also `network` and `shape`),
  `status_fail`, `session_on_swap`, `revert`, `slow`.
- Gas bridge: `bridge_old` (no fields, routes 404), `bridge_off`, `bridge_no_source`, `bridge_error=<code>` (also
  `network` and `shape`), `bridge_post_error=<code>` (also `network`), `bridge_quote_changed`, `bridge_revert`,
  `bridge_unknown`, `bridge_refund`, `bridge_fail`, `bridge_status_fail`.
- Writes: `control_fail`, `control_refuse`, `control_slow`, `control_timeout` (no answer), `control_lost` (applied, no
  answer), `session_on_write`, `control_null`, `control_absent`, `control_old`.
- RPC endpoints: `rpc_old` (no `rpc` field, route 404), `rpc_fail`, `rpc_busy`, `rpc_slow`, `rpc_refuse`; a host with
  `wrongchain` (400) or `down` (502). `control_timeout`, `control_lost` and `session_on_write` apply too.
- Change log: `audit_old` (404), `audit_empty`, `audit_fail`, `audit_more_fail` (Load more fails), `audit_slow`,
  `not_logged` (writes answer `logged: false`).
- Email alerts: `alerts_old` (no `alerts` field), `alerts_off`, `alerts_fail`, `alerts_unavailable` and `sender_none`
  (no sender), `sender_unsupported`, `sender_denied`, `sender_mismatch`, `test_fail`, `test_limit`. "Connect my Google account"
  comes back at once with `?sender=connected` (a page load with `sender` keeps the state of the mock).
- Sign-in: `auth_access`, `auth_absent` (no Sign out), `logout_fail`; the sign-in page
  `/admin/signin?error=denied|state|failed|domain`.

The full list is at the top of `dev/admin-mock.mjs`.

## 10. Feature acceptance checklist

A feature is complete when all of these are true:

- [ ] Loading: a Skeleton with the shape of the data (no spinner page).
- [ ] Empty: an `Empty` with one sentence that says why, and an action when there is one.
- [ ] Error: the `errorText` sentence next to the failed part (`InlineError` or an `Alert`); data already on screen
      stays.
- [ ] Session ended: a session error calls `endSession()`; no request runs after it (`?mock=unauthorized`).
- [ ] Keyboard: every action works with Tab, Enter, Space and Escape. The focus ring shows. The focus goes back to
      the opener after a dialog closes.
- [ ] Accessible names: icon buttons have `aria-label`; status is Badge + icon + words; tables have a caption.
- [ ] Both themes: check light, dark and system.
- [ ] 390 px wide: no horizontal page scroll (a table can scroll in its card). Also 768, 1024 and 1440.
- [ ] No stray scrollbar: check with classic scrollbars (Chromium `--disable-features=OverlayScrollbar`). An element
      with `overflow-x-auto` also scrolls on y; give it `overflow-y-hidden` when its content can be 1 px taller.
- [ ] No console error and no CSP violation, with every dialog, menu and toast of the feature open.
- [ ] Reduced motion: nothing moves more than a fade.
- [ ] Copy follows section 8.
- [ ] Logic in pure functions with Jest tests; `yarn admin:typecheck`, `yarn admin:test` and `yarn admin:build` pass.
- [ ] No `any`, no `as`, no `void` before a call, `switch` for more than two branches, Prettier (120 columns).
