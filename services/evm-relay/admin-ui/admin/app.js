// The operator dashboard of the EVM relay. The Worker serves this page at /admin/ behind Cloudflare Access; the page
// never handles login. It reads the overview and the transaction list of one chain every 30 s while the tab is
// visible, and keeps the last data on screen when a read fails.
import { fetchOverview } from './api.js';
import { mountChains, renderChains, setBusyFlow } from './chains.js';
import { mergeControl, pausedText } from './control-model.js';
import { copyText, el, reorder, setAttr, setText } from './dom.js';
import { errorText, isSessionError, SESSION_TEXT } from './errors.js';
import { formatCount, relativeTime, shortHex } from './format.js';
import { mountPause, openPause, refreshPause } from './pause.js';
import { mountRebalance, open as openRebalance, refreshRebalance } from './rebalance.js';
import { mountTargets, openTargets, refreshTargets } from './targets.js';
import { mountTransactions, refreshTransactions, setOverview, tickTimes } from './transactions.js';

const REFRESH_MS = 30_000;

/** @typedef {import('./api.js').Overview} Overview */
/** @typedef {import('./api.js').Chain} Chain */
/** @typedef {import('./api.js').ChainControl} ChainControl */

/** @type {Overview | null} */
let overview = null;
/** @type {Map<number, { control: ChainControl, receivedAt: number }>} the answer of the latest write of each chain */
const written = new Map();
/** The local time of the last overview that the page read. */
let receivedAt = 0;
/** @type {ReturnType<typeof setTimeout> | null} */
let timer = null;
/** @type {Promise<void> | null} */
let inflight = null;
let again = false;
let sessionEnded = false;
let failedSince = 0;
let staleReason = '';

/** @param {string} id */
function node(id) {
  const found = document.getElementById(id);
  if (!found) throw new Error(`The page has no #${id}.`);
  return found;
}

function start() {
  mountChains(node('chains'), {
    onRebalance: (chainId, token, opener) => openRebalance(chainId, token, opener),
    onTargets: (chainId, opener) => openTargets(chainId, opener),
    onPause: (chainId, opener) => openPause(chainId, opener)
  });
  mountTransactions(node('transactions'), onSessionEnd);
  const controlHooks = {
    getOverview: () => overview,
    onSessionEnd,
    onControl,
    onActivity: () => {
      refresh();
    },
    announce: (/** @type {string} */ text) => {
      // Clear first, so the same text twice is read twice.
      setText(node('control-live'), '');
      setTimeout(() => setText(node('control-live'), text), 50);
    }
  };
  mountPause(controlHooks);
  mountTargets(controlHooks);
  mountRebalance({
    getOverview: () => overview,
    onSessionEnd,
    onActivity: () => {
      refresh();
    },
    onFlowChange: target => setBusyFlow(target, overview)
  });

  node('refresh').addEventListener('click', () => {
    refresh();
  });
  node('copy').addEventListener('click', onCopy);
  node('session-reload').addEventListener('click', () => window.location.reload());
  node('attention-list').addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const resume = target.closest('button[data-pause]');
    if (resume instanceof HTMLElement) {
      openPause(Number(resume.dataset.chain), resume);
      return;
    }
    const button = target.closest('button[data-rebalance]');
    if (!(button instanceof HTMLElement) || button.getAttribute('aria-disabled') === 'true') return;
    openRebalance(Number(button.dataset.chain), button.dataset.token ?? '', button);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refresh();
    } else if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
  setInterval(tickClock, 1000);
  setInterval(() => {
    tickTimes();
    // The "4 min ago" of the controls.
    if (overview) renderAttention(overview);
    refreshPause();
    refreshTargets();
  }, 15_000);
  refresh();
}

/**
 * A control write succeeded: show its answer on the chain now, then read the overview again.
 * @param {number} chainId
 * @param {ChainControl} control
 */
function onControl(chainId, control) {
  written.set(chainId, { control, receivedAt: Date.now() });
  if (overview) {
    const next = {
      ...overview,
      chains: overview.chains.map(chain => (chain.chainId === chainId ? { ...chain, control } : chain))
    };
    overview = next;
    renderAttention(next);
    renderChains(next);
    setOverview(next);
    refreshPause();
    refreshTargets();
  }
  refresh();
}

/**
 * The overview with the answers of recent writes over the controls that an isolate did not read yet.
 * @param {Overview} next
 * @returns {Overview}
 */
function withWritten(next) {
  const now = Date.now();
  return {
    ...next,
    chains: next.chains.map(chain => {
      const own = written.get(chain.chainId) ?? null;
      if (own === null || chain.controlAbsent) return chain;
      return { ...chain, control: mergeControl(chain.control, own, now) };
    })
  };
}

/** Read the overview and the list. Calls that arrive during a read run one more read after it. */
function refresh() {
  if (sessionEnded) return Promise.resolve();
  if (inflight) {
    again = true;
    return inflight;
  }
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const button = node('refresh');
  setAttr(button, 'aria-busy', 'true');
  button.classList.add('is-pending');
  inflight = (async () => {
    try {
      const first = overview === null;
      const [overviewResult] = await Promise.allSettled([
        fetchOverview(),
        // On the first load, the list waits for the overview, which names the chains.
        first ? Promise.resolve(false) : refreshTransactions()
      ]);
      if (overviewResult.status === 'fulfilled') {
        applyOverview(overviewResult.value);
        if (first) await refreshTransactions();
      } else {
        onRefreshFailed(overviewResult.reason);
      }
    } finally {
      button.removeAttribute('aria-busy');
      button.classList.remove('is-pending');
      inflight = null;
      if (again) {
        again = false;
        refresh();
      } else {
        schedule();
      }
    }
  })();
  return inflight;
}

function schedule() {
  if (sessionEnded || document.visibilityState !== 'visible') return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    refresh();
  }, REFRESH_MS);
}

/** @param {Overview} read */
function applyOverview(read) {
  const next = withWritten(read);
  overview = next;
  receivedAt = Date.now();
  failedSince = 0;
  document.body.classList.remove('is-loading', 'is-stale');
  setText(node('stale-text'), '');
  renderHeader(next);
  renderAttention(next);
  renderChains(next);
  setOverview(next);
  refreshRebalance();
  refreshPause();
  refreshTargets();
  tickClock();
}

/** @param {unknown} error */
function onRefreshFailed(error) {
  if (isSessionError(error)) {
    onSessionEnd(error);
    return;
  }
  if (failedSince === 0) failedSince = Date.now();
  staleReason = errorText(error);
  document.body.classList.add('is-stale');
  renderStale();
}

/** The stale notice. The clock calls it each second, so the age of the shown data stays current. */
function renderStale() {
  if (sessionEnded || failedSince === 0) return;
  const text =
    overview === null
      ? `Could not load the dashboard. ${staleReason} The page tries again every 30 s.`
      : `Could not refresh. Last update: ${relativeTime(receivedAt, Date.now())}. ${staleReason}`;
  setText(node('stale-text'), text);
}

/** @param {unknown} _error */
function onSessionEnd(_error) {
  if (sessionEnded) return;
  sessionEnded = true;
  if (timer) clearTimeout(timer);
  timer = null;
  document.body.classList.add('is-stale');
  setText(node('stale-text'), SESSION_TEXT);
  node('session-reload').hidden = false;
}

function tickClock() {
  const updated = node('updated');
  if (receivedAt === 0) {
    setText(updated, overview === null && failedSince === 0 ? 'Loading' : 'Not updated');
    return;
  }
  setText(updated, `Updated ${relativeTime(receivedAt, Date.now())}`);
  const absolute = new Date(receivedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  setAttr(updated, 'title', absolute);
  renderStale();
}

/** @param {string} mode */
function modeText(mode) {
  switch (mode) {
    case 'deduct':
      return 'Deduct';
    case 'sponsor':
      return 'Sponsor';
    default:
      return mode;
  }
}

/** @param {Overview} data */
function renderHeader(data) {
  const relayer = node('relayer');
  setText(relayer, shortHex(data.relayer, 6, 4));
  setAttr(relayer, 'title', data.relayer);
  setAttr(node('copy'), 'aria-label', `Copy the relayer address ${data.relayer}`);
  setText(node('mode'), modeText(data.mode));
  const revision = node('revision');
  setText(revision, data.revision.slice(0, 7) || 'Unknown');
  setAttr(revision, 'title', data.revision);
  setText(node('operator'), data.operator);
  node('facts').classList.remove('is-skeleton');
}

async function onCopy() {
  if (!overview) return;
  const button = node('copy');
  const copied = await copyText(overview.relayer);
  setText(button, copied ? 'Copied' : 'Copy failed');
  setTimeout(() => setText(button, 'Copy'), 1500);
}

/** @type {Map<string, HTMLElement>} */
const attentionRows = new Map();

/**
 * One line for each chain that needs an operator: gas critical, paused, gas low, or not checked. Critical first.
 * @param {Overview} data
 */
function renderAttention(data) {
  /** @type {{ key: string, rank: number, left: number, chain: Chain, text: string, level: string }[]} */
  const items = [];
  const now = Date.now();
  for (const chain of data.chains) {
    if (chain.control !== null && chain.control.paused) {
      const text = pausedText(chain.control, now);
      items.push({ key: `p${chain.chainId}`, rank: 1, left: 0, chain, text, level: 'paused' });
    }
    if (chain.status !== 'ok') {
      const text = 'could not check the balance';
      items.push({ key: `u${chain.chainId}`, rank: 3, left: 0, chain, text, level: 'unknown' });
      continue;
    }
    const { level, relaysLeft } = chain.gas;
    if (level === 'ok') continue;
    const rank = level === 'critical' ? 0 : 2;
    const text = runwayText(relaysLeft, level);
    items.push({ key: `g${chain.chainId}`, rank, left: relaysLeft ?? 0, chain, text, level });
  }
  // Critical first, then paused, then low, then the chains that could not be checked; the shortest runway first in
  // each group.
  items.sort((a, b) => a.rank - b.rank || a.left - b.left);

  const list = node('attention-list');
  const order = items.map(item => {
    let row = attentionRows.get(item.key);
    if (!row) {
      row = el(
        'li',
        null,
        el('span', { class: 'mark', 'aria-hidden': 'true' }),
        el('span', { class: 'att-line' }, el('span', { class: 'att-chain' }), el('span', { class: 'att-text' })),
        el('span', { class: 'att-action' })
      );
      attentionRows.set(item.key, row);
    }
    row.dataset.level = item.level;
    setText(row.querySelector('.att-chain') ?? row, `${item.chain.name}: `);
    setText(row.querySelector('.att-text') ?? row, item.text);
    if (item.level === 'paused') renderResumeAction(row.querySelector('.att-action'), item.chain);
    else renderAttentionAction(row.querySelector('.att-action'), item.chain);
    return row;
  });
  for (const [key, row] of attentionRows) {
    if (!order.includes(row)) attentionRows.delete(key);
  }
  reorder(list, order);
  node('attention').hidden = order.length === 0;
}

/**
 * @param {number | null} relaysLeft
 * @param {string} level
 */
function runwayText(relaysLeft, level) {
  if (relaysLeft === null) return level === 'critical' ? 'gas is critical' : 'gas is low';
  if (relaysLeft === 0) return 'not enough gas for one relay';
  return `about ${formatCount(relaysLeft)} relay${relaysLeft === 1 ? '' : 's'} left`;
}

/**
 * The Resume shortcut of the attention line of a paused chain. It opens the confirm dialog; it does not resume.
 * @param {Element | null} holder
 * @param {Chain} chain
 */
function renderResumeAction(holder, chain) {
  if (!holder) return;
  let button = holder.firstElementChild;
  if (!(button instanceof HTMLButtonElement) || !button.hasAttribute('data-pause')) {
    button = el('button', { type: 'button', class: 'text-button', 'data-pause': '' }, 'Resume');
    holder.replaceChildren(button);
  }
  if (!(button instanceof HTMLElement)) return;
  button.dataset.chain = String(chain.chainId);
  setAttr(button, 'aria-label', `Resume deposits on ${chain.name}`);
}

/**
 * The Rebalance shortcut of an attention line: the largest swappable token of the chain.
 * @param {Element | null} holder
 * @param {Chain} chain
 */
function renderAttentionAction(holder, chain) {
  if (!holder) return;
  if (chain.status !== 'ok' || !chain.swap.available) {
    holder.replaceChildren();
    return;
  }
  const candidates = chain.tokens.filter(token => token.swappable);
  if (candidates.length === 0) {
    holder.replaceChildren();
    return;
  }
  // Compare in whole units: every candidate is a USD stablecoin, so the largest balance is the most gas.
  const best = candidates.reduce((a, b) =>
    BigInt(b.balance) * 10n ** BigInt(a.decimals) > BigInt(a.balance) * 10n ** BigInt(b.decimals) ? b : a
  );
  let button = holder.firstElementChild;
  if (!(button instanceof HTMLButtonElement)) {
    button = el('button', { type: 'button', class: 'text-button', 'data-rebalance': '' });
    holder.replaceChildren(button);
  }
  if (!(button instanceof HTMLElement)) return;
  button.dataset.chain = String(chain.chainId);
  button.dataset.token = best.token;
  // While a rebalance runs, the sheet shows that flow, so this button needs no disabled state.
  setText(button, `Rebalance ${best.symbol}`);
  setAttr(button, 'aria-label', `Rebalance ${best.symbol} on ${chain.name}`);
}

start();
