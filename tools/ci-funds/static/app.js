// CI funds page. Reads data.json (scripts/ci-funds/build-data.mjs), then refreshes the EVM balances live from the
// public nodes named in it. Every text goes in through textContent.

// A gas balance under this is low while no recorded run spent from it yet.
const LOW_NATIVE = { testnet: 0.01, mainnet: 0.002 };
// The runs-left estimate averages the spend of this many of the latest runs that read the balance.
const RUNS_LEFT_WINDOW = 10;
// A balance with fewer runs left than this is low.
const LOW_RUNS_LEFT = 5;
const ETH_PRICE_URL = 'https://api.coinbase.com/v2/prices/ETH-USD/spot';
const FETCH_TIMEOUT_MS = 15_000;

export const state = {
  data: undefined,
  ethUsd: null,
  network: 'mainnet',
  showEmpty: false,
  workflow: '',
  /** @type {Map<string, Map<string, string>>} */
  live: new Map()
};

/**
 * @param {string} tag
 * @param {Record<string, string> | null} [attrs]
 * @param {...(Node | string | null | undefined | false)} children
 */
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, value);
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/** Base units to a decimal string, at most 6 decimals, trailing zeros dropped. */
function formatUnits(amount, decimals) {
  if (decimals === null || decimals === undefined) return `${amount} base units`;
  const value = BigInt(amount);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  let fraction = (abs % scale).toString().padStart(decimals, '0').slice(0, 6).replace(/0+$/, '');
  if (fraction === '' && abs % scale !== 0n && whole === 0n) fraction = '000001';
  const text = `${whole.toLocaleString('en-US')}${fraction ? `.${fraction}` : ''}`;
  return negative ? `−${text}` : text;
}

function toNumber(amount, decimals) {
  if (decimals === null || decimals === undefined) return null;
  return Number(BigInt(amount)) / 10 ** decimals;
}

function usdOf(amount, decimals, usd) {
  const units = toNumber(amount, decimals);
  if (units === null) return null;
  switch (usd) {
    case 'stable':
      return units;
    case 'ETH':
      return state.ethUsd === null ? null : units * state.ethUsd;
    default:
      return null;
  }
}

function formatUsd(value, signed = false) {
  if (value === null) return '–';
  const text = Math.abs(value).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 2
  });
  if (!signed || Math.abs(value) < 0.005) return text;
  return value < 0 ? `−${text}` : `+${text}`;
}

function formatTime(iso) {
  if (!iso) return 'never';
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function formatDuration(startIso, endIso) {
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '–';
  const minutes = Math.round(ms / 60000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function chainOf(network, chainId) {
  return state.data.chains[network]?.find(chain => chain.chainId === chainId);
}

/** @param {unknown} value */
export function safeHttpsUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

export function explorerLink(account, balance) {
  if (account.kind === 'miden') return safeHttpsUrl(account.explorer);
  const chain = chainOf(account.network, balance.chainId);
  return chain && account.address ? safeHttpsUrl(`${chain.explorer}/address/${account.address}`) : null;
}

/** The key build-data.mjs records in a run row's `read` list for one balance. */
function balanceKey(source, chainId, asset) {
  return `${source}|${chainId ?? 'miden'}|${asset}`;
}

export function effectiveAmount(account, balance) {
  const liveBalances = state.live.get(account.source);
  return liveBalances?.get(balanceKey(account.source, balance.chainId, balance.asset)) ?? balance.amount;
}

/**
 * The mean spend per run of one balance, in base units, over the latest RUNS_LEFT_WINDOW runs that read it. A run that
 * read the balance and did not change it counts as a run that spent nothing; a gain (a top-up) counts as no spend.
 * Undefined when no recorded run read the balance.
 */
function meanSpend(key) {
  const spends = [];
  for (const run of state.data.runs) {
    const change = run.changes.find(item => balanceKey(item.source, item.chainId, item.asset) === key);
    if (!change && !(run.read ?? []).includes(key)) continue;
    const delta = change ? BigInt(change.delta) : 0n;
    spends.push(delta < 0n ? -delta : 0n);
    if (spends.length === RUNS_LEFT_WINDOW) break;
  }
  if (spends.length === 0) return undefined;
  return { total: spends.reduce((sum, spend) => sum + spend, 0n), runs: spends.length };
}

/**
 * How many more runs one balance pays for at its mean spend. `runs` is null while no run read it, Infinity when the
 * runs that did spent none of it.
 */
function runsLeft(account, balance, amount = balance.amount) {
  const spend = meanSpend(balanceKey(account.source, balance.chainId, balance.asset));
  if (!spend) return { runs: null, sample: 0 };
  if (spend.total === 0n) return { runs: Infinity, sample: spend.runs };
  return { runs: Number((BigInt(amount) * BigInt(spend.runs)) / spend.total), sample: spend.runs };
}

function formatRunsLeft(left) {
  if (left.runs === null) return '–';
  if (left.runs === Infinity) return '∞';
  return left.runs.toLocaleString('en-US');
}

/** Low means fewer than LOW_RUNS_LEFT runs left; with no run history, a gas balance under LOW_NATIVE. */
function isLow(account, balance, left, amount = balance.amount) {
  if (left.runs !== null) return left.runs < LOW_RUNS_LEFT;
  const units = toNumber(amount, balance.decimals);
  return balance.asset === 'native' && units !== null && units > 0 && units < LOW_NATIVE[account.network];
}

export function accountTotalUsd(account, effectiveBalances) {
  let total = 0;
  let priced = false;
  let hasNonZero = false;
  for (const balance of effectiveBalances) {
    if (balance.amount !== '0') hasNonZero = true;
    const usd = usdOf(balance.amount, balance.decimals, balance.usd);
    if (usd === null) continue;
    total += usd;
    if (balance.amount !== '0') priced = true;
  }
  if (priced) return total;
  if (!hasNonZero && (account.errors?.length ?? 0) === 0) return 0;
  return null;
}

function renderMeta() {
  const meta = document.getElementById('meta');
  meta.replaceChildren(
    el('div', null, `Balances read ${formatTime(state.data.inventory.takenAt)}`),
    el('div', null, `Page built ${formatTime(state.data.generatedAt)}`),
    el('div', null, state.ethUsd === null ? 'ETH price unavailable' : `ETH ${formatUsd(state.ethUsd)} (Coinbase spot)`)
  );
}

export function renderAccounts() {
  const container = document.getElementById('accounts');
  const accounts = state.data.inventory.accounts.filter(account => account.network === state.network);
  if (accounts.length === 0) {
    container.replaceChildren(el('p', { class: 'empty' }, 'No CI funds source is set for this network.'));
    return;
  }
  container.replaceChildren(
    ...accounts.map(account => {
      const effectiveBalances = account.balances.map(balance => ({
        ...balance,
        amount: effectiveAmount(account, balance)
      }));
      const rows = effectiveBalances.filter(balance => state.showEmpty || balance.amount !== '0');
      const total = accountTotalUsd(account, effectiveBalances);
      const isLive = state.live.has(account.source);
      const body = rows.map(balance => {
        const left = runsLeft(account, balance, balance.amount);
        const low = isLow(account, balance, left, balance.amount);
        const link = explorerLink(account, balance);
        return el(
          'tr',
          low ? { class: 'low-row' } : null,
          el(
            'td',
            null,
            link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, balance.chain) : balance.chain
          ),
          el('td', null, balance.symbol, low ? ' (low)' : ''),
          el('td', { class: 'num' }, formatUnits(balance.amount, balance.decimals)),
          el('td', { class: 'num muted' }, formatUsd(usdOf(balance.amount, balance.decimals, balance.usd))),
          el(
            'td',
            {
              class: 'num',
              title:
                left.sample === 0
                  ? 'No recorded run read this balance yet.'
                  : `Mean spend of the last ${left.sample} run${left.sample === 1 ? '' : 's'} that read it.`
            },
            formatRunsLeft(left)
          )
        );
      });
      return el(
        'article',
        { class: 'card' },
        el(
          'div',
          { class: 'card-head' },
          el('h3', null, account.label),
          el('span', { class: 'total' }, formatUsd(total))
        ),
        el('div', { class: 'address' }, account.address ?? 'address not derived'),
        el(
          'div',
          { class: 'chips' },
          el('span', { class: 'chip' }, account.env),
          ...account.workflows.map(workflow => el('span', { class: 'chip' }, workflow)),
          isLive ? el('span', { class: 'chip live' }, 'live') : el('span', { class: 'chip' }, 'from snapshot')
        ),
        body.length
          ? el(
              'table',
              null,
              el(
                'thead',
                null,
                el(
                  'tr',
                  null,
                  el('th', null, 'Chain'),
                  el('th', null, 'Token'),
                  el('th', { class: 'num' }, 'Amount'),
                  el('th', { class: 'num' }, 'USD'),
                  el('th', { class: 'num' }, 'Runs left')
                )
              ),
              el('tbody', null, ...body)
            )
          : account.errors.length === 0
            ? el('p', { class: 'muted small' }, 'Holds nothing.')
            : null,
        account.errors.length
          ? el('ul', { class: 'errors' }, ...account.errors.map(error => el('li', null, error)))
          : null
      );
    })
  );
}

function runsForNetwork() {
  return state.data.runs.filter(run => run.networks.includes(state.network));
}

function runNetUsd(run) {
  let total = 0;
  let priced = false;
  for (const change of run.changes) {
    if (change.network !== state.network) continue;
    const usd = usdOf(change.delta, change.decimals, change.usd);
    if (usd === null) continue;
    total += usd;
    priced = true;
  }
  if (priced) return total;
  const networkChanges = run.changes.filter(change => change.network === state.network);
  if (networkChanges.length === 0 && (run.read?.length ?? 0) > 0 && (run.unread?.length ?? 0) === 0) return 0;
  return null;
}

function renderWorkflowFilter() {
  const select = document.getElementById('workflow-filter');
  const workflows = [...new Set(runsForNetwork().map(run => run.workflow))].sort();
  if (!workflows.includes(state.workflow)) state.workflow = '';
  select.replaceChildren(
    el('option', { value: '' }, 'All'),
    ...workflows.map(workflow => {
      const option = el('option', { value: workflow }, workflow);
      if (workflow === state.workflow) option.selected = true;
      return option;
    })
  );
}

function renderTotals(runs) {
  const now = Date.now();
  const windows = [
    { label: 'Last 7 days', days: 7 },
    { label: 'Last 30 days', days: 30 }
  ];
  const cards = windows.map(({ label, days }) => {
    const inWindow = runs.filter(run => now - new Date(run.endedAt).getTime() <= days * 86400000);
    const windowUsd = inWindow.map(runNetUsd).filter(value => value !== null);
    const total = windowUsd.length ? windowUsd.reduce((sum, value) => sum + value, 0) : null;
    return el(
      'div',
      { class: 'card' },
      el('div', { class: 'muted small' }, `${label} · ${inWindow.length} runs`),
      el('div', { class: `value ${total !== null && total < 0 ? 'neg' : ''}` }, formatUsd(total, true))
    );
  });
  const measured = runs.map(runNetUsd).filter(value => value !== null);
  if (measured.length) {
    const mean = measured.reduce((sum, value) => sum + value, 0) / measured.length;
    cards.push(
      el(
        'div',
        { class: 'card' },
        el('div', { class: 'muted small' }, `Mean per run · ${measured.length} runs`),
        el('div', { class: `value ${mean < 0 ? 'neg' : ''}` }, formatUsd(mean, true))
      )
    );
  }
  document.getElementById('totals').replaceChildren(...cards);
}

export function renderRuns() {
  renderWorkflowFilter();
  const runs = runsForNetwork().filter(run => !state.workflow || run.workflow === state.workflow);
  renderTotals(runs);
  const tbody = document.querySelector('#runs tbody');
  if (runs.length === 0) {
    tbody.replaceChildren(
      el(
        'tr',
        null,
        el('td', { colspan: '6', class: 'empty' }, 'No run on this network has recorded its balances yet.')
      )
    );
    return;
  }
  tbody.replaceChildren(
    ...runs.map(run => {
      const changes = run.changes.filter(change => change.network === state.network);
      const net = runNetUsd(run);
      const status = run.status ?? 'unknown';
      const runLink = safeHttpsUrl(run.url);
      const runTitle = `${run.workflow} #${run.runNumber ?? run.runId}`;
      return el(
        'tr',
        null,
        el('td', null, formatTime(run.endedAt)),
        el(
          'td',
          null,
          runLink ? el('a', { href: runLink, target: '_blank', rel: 'noopener noreferrer' }, runTitle) : runTitle,
          el('div', { class: 'muted small' }, run.jobLabel ? `${run.job} · ${run.jobLabel}` : run.job)
        ),
        el('td', { class: `status-${status}` }, status),
        el('td', null, formatDuration(run.startedAt, run.endedAt)),
        el(
          'td',
          null,
          changes.length
            ? el(
                'div',
                null,
                ...changes.map(change =>
                  el(
                    'div',
                    { class: 'change' },
                    el(
                      'span',
                      { class: change.delta.startsWith('-') ? 'neg' : 'pos' },
                      `${change.delta.startsWith('-') ? '' : '+'}${formatUnits(change.delta, change.decimals)} ${change.symbol}`
                    ),
                    el('span', { class: 'muted' }, ` · ${change.chain} · ${change.label}`)
                  )
                )
              )
            : el('span', { class: 'muted' }, 'No change'),
          run.unread.length ? el('ul', { class: 'errors' }, ...run.unread.map(text => el('li', null, text))) : null
        ),
        el('td', { class: `num ${net !== null && net < 0 ? 'neg' : ''}` }, formatUsd(net, true))
      );
    })
  );
}

function render() {
  renderMeta();
  renderAccounts();
  renderRuns();
}

function timeoutSignal() {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
    : undefined;
}

async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: timeoutSignal()
  });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error || typeof body.result !== 'string' || body.result === '0x') {
    throw new Error(body.error?.message ?? 'no result');
  }
  return BigInt(body.result).toString();
}

/** eth_getBalance or ERC-20 balanceOf for every EVM balance of every account, straight from the public nodes. */
export async function refreshLive() {
  const button = document.getElementById('refresh');
  button.disabled = true;
  button.textContent = 'Refreshing…';
  try {
    if (!state.data?.inventory?.accounts) return;
    const reads = [];
    for (const account of state.data.inventory.accounts) {
      if (account.kind !== 'evm' || !account.address) continue;
      const owner = account.address.toLowerCase().replace(/^0x/, '');
      const results = account.balances.map(async balance => {
        const chain = chainOf(account.network, balance.chainId);
        if (!chain) return null;
        const amount =
          balance.asset === 'native'
            ? await rpc(chain.rpc, 'eth_getBalance', [account.address, 'latest'])
            : await rpc(chain.rpc, 'eth_call', [
                { to: balance.asset, data: `0x70a08231${owner.padStart(64, '0')}` },
                'latest'
              ]);
        return { key: balanceKey(account.source, balance.chainId, balance.asset), amount };
      });
      reads.push(
        Promise.allSettled(results).then(settled => {
          if (settled.length && settled.every(result => result.status === 'fulfilled' && result.value !== null)) {
            const liveBalances = new Map();
            for (const result of settled) liveBalances.set(result.value.key, result.value.amount);
            state.live.set(account.source, liveBalances);
          } else {
            state.live.delete(account.source);
          }
        })
      );
    }
    await Promise.all(reads);
  } finally {
    button.disabled = false;
    button.textContent = 'Refresh live balances';
    render();
  }
}

async function loadEthPrice() {
  try {
    const response = await fetch(ETH_PRICE_URL, { signal: timeoutSignal() });
    if (!response.ok) {
      state.ethUsd = null;
      return;
    }
    const body = await response.json();
    const amount = Number(body?.data?.amount);
    state.ethUsd = Number.isFinite(amount) && amount > 0 ? amount : null;
  } catch {
    state.ethUsd = null;
  }
}

export async function main() {
  void loadEthPrice().then(() => {
    if (state.data) render();
  });

  try {
    const response = await fetch('data.json', { cache: 'no-cache', signal: timeoutSignal() });
    if (!response.ok) {
      document
        .querySelector('main')
        .replaceChildren(el('p', { class: 'empty' }, 'The CI funds data is not published yet.'));
      return;
    }
    state.data = await response.json();
  } catch {
    document.querySelector('main').replaceChildren(el('p', { class: 'empty' }, 'Could not load CI funds data.'));
    return;
  }

  for (const tab of document.querySelectorAll('.tabs button')) {
    tab.addEventListener('click', () => {
      state.network = tab.dataset.network;
      for (const other of document.querySelectorAll('.tabs button')) {
        other.setAttribute('aria-selected', String(other === tab));
      }
      render();
    });
  }
  document.getElementById('show-empty').addEventListener('change', event => {
    state.showEmpty = event.target.checked;
    renderAccounts();
  });
  document.getElementById('workflow-filter').addEventListener('change', event => {
    state.workflow = event.target.value;
    renderRuns();
  });
  document.getElementById('refresh').addEventListener('click', refreshLive);

  render();
  refreshLive();
}

if (typeof document !== 'undefined') main();
