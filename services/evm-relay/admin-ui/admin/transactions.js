// The transaction list of one chain: pending rows first, then the final rows newest first, with cursor paging.
// Rows are keyed by job id and update in place, so a refresh does not move the rows that the operator reads.
// In `deduct` mode the list also shows the fee terms of each relay: estimated, used, taken, and the net.
import { fetchTransactions } from './api.js';
import { rowCharge } from './charges.js';
import { el, reorder, setAttr, setLink, setText } from './dom.js';
import { errorText, isSessionError } from './errors.js';
import {
  ADDRESS_RE,
  HASH_RE,
  explorerUrl,
  formatAmount,
  formatCount,
  formatFixed,
  formatUsd,
  relativeTime,
  shortHex,
  toBigInt
} from './format.js';

const PAGE_SIZE = 25;
const STORAGE_KEY = 'relay-admin-chain';
const STATE_TEXT = { pending: 'Pending', succeeded: 'Succeeded', reverted: 'Reverted', expired: 'Expired' };
const KIND_TEXT = { relay: 'Relay', approve: 'Approve', swap: 'Swap' };
const COLUMNS = [
  { key: 'time', label: 'Time' },
  { key: 'state', label: 'State' },
  { key: 'kind', label: 'Kind' },
  { key: 'to', label: 'To' },
  { key: 'hash', label: 'Transaction' },
  { key: 'est', label: 'Estimated', charge: true, num: true },
  { key: 'used', label: 'Used', num: true },
  { key: 'taken', label: 'Taken', charge: true, num: true },
  { key: 'net', label: 'Net', charge: true, num: true },
  { key: 'operator', label: 'Operator' }
];

/** @typedef {import('./api.js').HistoryRow} HistoryRow */
/** @typedef {import('./api.js').Overview} Overview */
/** @typedef {import('./api.js').Chain} Chain */

/**
 * @typedef {object} ChainHistory
 * @property {HistoryRow[]} pending
 * @property {HistoryRow[]} rows
 * @property {number | null} nextBefore
 * @property {number} pages
 * @property {boolean} loaded
 */

/** @type {Map<number, ChainHistory>} */
const histories = new Map();
/** @type {Map<string, { tr: HTMLElement, update: (row: HistoryRow) => void }>} */
const rowViews = new Map();
/** @type {Map<number, HTMLElement>} */
const tabs = new Map();

const ui = {
  tabList: el('div'),
  region: el('div'),
  table: el('table'),
  body: el('tbody'),
  empty: el('p'),
  more: el('button'),
  status: el('p'),
  caption: el('caption'),
  note: el('p'),
  mounted: false
};

/** @type {Overview | null} */
let overview = null;
/** @type {number | null} */
let selected = null;
let loadingMore = false;
/** @type {AbortController | null} */
let refreshAbort = null;
/** @type {(error: unknown) => void} */
let onSessionEnd = () => {};

/** @param {HTMLElement} container @param {(error: unknown) => void} sessionEnd */
export function mountTransactions(container, sessionEnd) {
  onSessionEnd = sessionEnd;
  ui.tabList = el('div', { class: 'chain-tabs', role: 'tablist', 'aria-label': 'Chain' });
  for (let i = 0; i < 6; i += 1) ui.tabList.append(el('span', { class: 'tab-skeleton', 'aria-hidden': 'true' }));
  ui.caption = el('caption', { class: 'visually-hidden' }, 'Transactions');
  ui.body = el('tbody');
  const headRow = el(
    'tr',
    null,
    ...COLUMNS.map(column =>
      el('th', { scope: 'col', class: columnClass(column) }, column.label)
    )
  );
  ui.table = el('table', { class: 'tx-table' }, ui.caption, el('thead', null, headRow), ui.body);
  ui.region = el('div', { class: 'table-wrap', role: 'tabpanel', tabindex: '0', id: 'tx-panel' }, ui.table);
  ui.empty = el('p', { class: 'empty', hidden: true });
  ui.more = el('button', { type: 'button', class: 'button secondary', hidden: true }, 'Load more');
  ui.status = el('p', { class: 'list-status', role: 'status' });
  ui.note = el(
    'p',
    { class: 'sub charge-note', hidden: true },
    'Net is the fee taken less the gas used, in USD at the current price of the native coin. ' +
      'A relay that did not run paid gas but no fee.'
  );
  container.append(ui.tabList, ui.region, ui.empty, el('div', { class: 'list-foot' }, ui.more, ui.status), ui.note);
  ui.mounted = true;

  for (let i = 0; i < 8; i += 1) ui.body.append(skeletonRow());
  ui.more.addEventListener('click', () => {
    loadMore();
  });
  ui.tabList.addEventListener('keydown', onTabKey);
}

/** @param {{ key: string, charge?: boolean, num?: boolean }} column */
function columnClass(column) {
  return ['col', `col-${column.key}`, column.num ? 'col-num' : '', column.charge ? 'col-charge' : '']
    .filter(Boolean)
    .join(' ');
}

function skeletonRow() {
  const cells = COLUMNS.map(column =>
    el('td', { class: columnClass(column) }, el('span', { class: `skeleton w-${column.key}` }))
  );
  return el('tr', { class: 'is-skeleton', 'aria-hidden': 'true' }, ...cells);
}

/** @param {KeyboardEvent} event */
function onTabKey(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  const buttons = [...tabs.values()];
  const index = buttons.findIndex(button => button === document.activeElement);
  if (index === -1) return;
  event.preventDefault();
  let next = index;
  switch (event.key) {
    case 'ArrowLeft':
      next = (index - 1 + buttons.length) % buttons.length;
      break;
    case 'ArrowRight':
      next = (index + 1) % buttons.length;
      break;
    case 'Home':
      next = 0;
      break;
    default:
      next = buttons.length - 1;
  }
  buttons[next].focus();
  buttons[next].click();
}

/** @param {number} chainId @returns {Chain | null} */
function chainOf(chainId) {
  return overview?.chains.find(chain => chain.chainId === chainId) ?? null;
}

/**
 * Update the chain tabs from an overview, and pick the selected chain on the first call.
 * @param {Overview} next
 */
export function setOverview(next) {
  overview = next;
  if (!ui.mounted) return;
  const order = [];
  for (const chain of next.chains) {
    let tab = tabs.get(chain.chainId);
    if (!tab) {
      const attrs = { type: 'button', role: 'tab', 'aria-controls': 'tx-panel', id: `tab-${chain.chainId}` };
      tab = el('button', attrs, el('span', { class: 'tab-name' }), el('span', { class: 'tab-count' }));
      const chainId = chain.chainId;
      tab.addEventListener('click', () => select(chainId));
      tabs.set(chain.chainId, tab);
    }
    setText(tab.children[0], chain.name);
    const count =
      chain.status === 'ok'
        ? formatCount(chain.stats.relays.succeeded + chain.stats.relays.reverted + chain.stats.relays.expired)
        : '';
    setText(tab.children[1], count);
    setAttr(tab, 'aria-label', chain.status === 'ok' ? `${chain.name}, ${count} relays` : `${chain.name}, not checked`);
    order.push(tab);
  }
  reorder(ui.tabList, order);
  if (selected === null || !chainOf(selected)) {
    const stored = Number(localStorage.getItem(STORAGE_KEY));
    const initial = chainOf(stored) ? stored : (next.chains[0]?.chainId ?? null);
    if (initial !== null) select(initial, { fetch: false });
  }
  markTabs();
  // The fee and the address links depend on the overview: render again with the current rows.
  if (selected !== null) renderRows();
}

function markTabs() {
  for (const [chainId, tab] of tabs) {
    const isSelected = chainId === selected;
    setAttr(tab, 'aria-selected', String(isSelected));
    setAttr(tab, 'tabindex', isSelected ? '0' : '-1');
  }
}

/**
 * @param {number} chainId
 * @param {{ fetch?: boolean }} [options]
 */
function select(chainId, options = {}) {
  if (chainId === selected && options.fetch !== false) return;
  selected = chainId;
  localStorage.setItem(STORAGE_KEY, String(chainId));
  markTabs();
  const chain = chainOf(chainId);
  setAttr(ui.region, 'aria-labelledby', `tab-${chainId}`);
  setText(ui.caption, `Transactions on ${chain?.name ?? 'this chain'}`);
  setText(ui.status, '');
  renderRows();
  if (options.fetch !== false) refreshTransactions();
}

/**
 * Read the first page of the selected chain again and merge it with the rows on screen.
 * @returns {Promise<boolean>} true when the read succeeded
 */
export async function refreshTransactions() {
  if (selected === null) return false;
  const chainId = selected;
  refreshAbort?.abort();
  const controller = new AbortController();
  refreshAbort = controller;
  try {
    const page = await fetchTransactions(chainId, { limit: PAGE_SIZE, before: null, signal: controller.signal });
    if (page.chainId !== chainId) return false;
    const previous = histories.get(chainId);
    if (!previous || previous.pages <= 1) {
      histories.set(chainId, {
        pending: page.pending,
        rows: page.rows,
        nextBefore: page.nextBefore,
        pages: 1,
        loaded: true
      });
    } else {
      // Keep the older pages that the operator loaded, and their cursor.
      const fresh = new Set([...page.pending, ...page.rows].map(row => row.id));
      const older = previous.rows.filter(row => !fresh.has(row.id));
      histories.set(chainId, { ...previous, pending: page.pending, rows: [...page.rows, ...older], loaded: true });
    }
    if (selected === chainId) {
      setText(ui.status, '');
      renderRows();
    }
    return true;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return false;
    if (isSessionError(error)) onSessionEnd(error);
    if (selected === chainId) {
      const known = histories.get(chainId)?.loaded ?? false;
      setText(ui.status, known ? `Could not refresh the transactions. ${errorText(error)}` : errorText(error));
    }
    return false;
  } finally {
    if (refreshAbort === controller) refreshAbort = null;
  }
}

async function loadMore() {
  if (selected === null || loadingMore) return;
  const chainId = selected;
  const history = histories.get(chainId);
  if (!history || history.nextBefore === null) return;
  loadingMore = true;
  ui.more.setAttribute('aria-busy', 'true');
  ui.more.classList.add('is-pending');
  try {
    const page = await fetchTransactions(chainId, { limit: PAGE_SIZE, before: history.nextBefore });
    const current = histories.get(chainId) ?? history;
    const known = new Set([...current.pending, ...current.rows].map(row => row.id));
    histories.set(chainId, {
      ...current,
      rows: [...current.rows, ...page.rows.filter(row => !known.has(row.id))],
      nextBefore: page.nextBefore,
      pages: current.pages + 1
    });
    if (selected === chainId) renderRows();
  } catch (error) {
    if (isSessionError(error)) onSessionEnd(error);
    setText(ui.status, `Could not load more transactions. ${errorText(error)}`);
  } finally {
    loadingMore = false;
    ui.more.removeAttribute('aria-busy');
    ui.more.classList.remove('is-pending');
  }
}

/** True when the list shows the fee columns: `deduct` mode, and the chain has a charged relay. */
function showsCharges(/** @type {HistoryRow[]} */ rows) {
  if (overview === null || overview.mode !== 'deduct' || selected === null) return false;
  const chain = chainOf(selected);
  const charged = chain !== null && chain.status === 'ok' && (chain.stats.charges?.relays ?? 0) > 0;
  return charged || rows.some(row => row.charge !== null);
}

function renderRows() {
  if (!ui.mounted || selected === null) return;
  const history = histories.get(selected);
  const chain = chainOf(selected);
  if (!history) {
    // No data for this chain yet: show the skeleton rows, never an empty state.
    if (!ui.body.querySelector('.is-skeleton')) {
      const skeletons = [];
      for (let i = 0; i < 8; i += 1) skeletons.push(skeletonRow());
      ui.body.replaceChildren(...skeletons);
    }
    ui.empty.hidden = true;
    ui.more.hidden = true;
    ui.region.classList.remove('is-empty');
    return;
  }
  const rows = [...history.pending, ...history.rows];
  const charges = showsCharges(rows);
  ui.table.classList.toggle('has-charges', charges);
  ui.note.hidden = !charges || rows.length === 0;
  const order = rows.map(row => {
    let view = rowViews.get(row.id);
    if (!view) {
      view = rowView();
      rowViews.set(row.id, view);
    }
    view.update(row);
    return view.tr;
  });
  reorder(ui.body, order);
  ui.empty.hidden = rows.length > 0;
  setText(ui.empty, `No transactions on ${chain?.name ?? 'this chain'} yet.`);
  ui.region.classList.toggle('is-empty', rows.length === 0);
  ui.more.hidden = history.nextBefore === null;
}

/** Update the relative times. The app calls this on a slow timer. */
export function tickTimes() {
  const now = Date.now();
  for (const view of rowViews.values()) {
    const time = view.tr.querySelector('time');
    const at = Number(time?.dataset.at);
    if (time && Number.isFinite(at)) setText(time, relativeTime(at, now));
  }
}

/** @param {number} ms */
function absolute(ms) {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

/**
 * The fraction digits of the gas costs of a chain: three significant digits of its cost per relay. One count for the
 * whole column keeps the decimal points in line.
 * @param {Chain} chain
 */
function costDigits(chain) {
  if (chain.status !== 'ok') return 6;
  const cost = toBigInt(chain.gas.costPerRelayWei);
  const decimals = chain.native.decimals;
  if (cost === null || cost === 0n) return Math.min(6, decimals);
  const scale = 10n ** BigInt(decimals);
  if (cost >= scale) return Math.min(4, decimals);
  const zeros = decimals - cost.toString().length;
  return Math.min(zeros + 3, 10, decimals);
}

/** A table cell with the label that the narrow layout shows. @param {{ key: string, label: string }} column */
function cell(column, /** @type {Node[]} */ ...children) {
  return el('td', { class: columnClass(column), 'data-label': column.label }, ...children);
}

/**
 * An amount with its unit in a quieter weight, and an optional second line.
 */
function amountCell() {
  const value = el('span', { class: 'value' });
  const unit = el('span', { class: 'unit' });
  const sub = el('span', { class: 'sub' });
  const node = el('span', { class: 'amount' }, value, unit);
  return {
    nodes: [node, sub],
    /** @param {string} amount @param {string} symbol @param {string} [second] */
    set(amount, symbol, second = '') {
      setText(value, amount);
      setText(unit, symbol);
      setText(sub, second);
      sub.hidden = second === '';
    }
  };
}

function rowView() {
  const time = el('time');
  const kind = el('span', { class: 'kind' });
  const detail = el('span', { class: 'sub detail' });
  const state = el('span', { class: 'state' });
  const attempts = el('span', { class: 'sub' });
  const to = el('span');
  const hash = el('span');
  const estimated = amountCell();
  const used = amountCell();
  const taken = amountCell();
  const net = el('span', { class: 'num net' });
  const operator = el('span', { class: 'operator' });
  const cells = {
    time: cell(COLUMNS[0], time),
    state: cell(COLUMNS[1], state, attempts),
    kind: cell(COLUMNS[2], kind, detail),
    to: cell(COLUMNS[3], to),
    hash: cell(COLUMNS[4], hash),
    est: cell(COLUMNS[5], ...estimated.nodes),
    used: cell(COLUMNS[6], ...used.nodes),
    taken: cell(COLUMNS[7], ...taken.nodes),
    net: cell(COLUMNS[8], net),
    operator: cell(COLUMNS[9], operator)
  };
  const tr = el('tr', null, ...Object.values(cells));

  /** @param {HistoryRow} row */
  function update(row) {
    const chain = selected === null ? null : chainOf(selected);
    const at = row.finishedAt ?? row.createdAt;
    time.dataset.at = String(at);
    setAttr(time, 'datetime', new Date(at).toISOString());
    const titleText =
      row.finishedAt === null
        ? `Sent ${absolute(row.createdAt)}`
        : `Sent ${absolute(row.createdAt)}, final ${absolute(row.finishedAt)}`;
    setAttr(time, 'title', titleText);
    setText(time, relativeTime(at, Date.now()));

    setText(kind, KIND_TEXT[row.kind]);
    setText(detail, detailText(row, chain));
    detail.hidden = detail.textContent === '';

    setText(state, STATE_TEXT[row.state]);
    state.dataset.state = row.state;
    tr.dataset.state = row.state;
    setText(attempts, row.attempts > 1 ? `${row.attempts} attempts` : '');
    attempts.hidden = row.attempts <= 1;

    const addressUrl = explorerUrl(chain?.explorerAddressUrl, row.evmAddress, ADDRESS_RE);
    setLink(to, addressUrl, shortHex(row.evmAddress), row.evmAddress);
    setLink(hash, explorerUrl(chain?.explorerTxUrl, row.txHash, HASH_RE), shortHex(row.txHash, 6, 4), row.txHash);

    if (chain === null || chain.status !== 'ok') {
      used.set('', '');
      estimated.set('', '');
      taken.set('', '');
      setText(net, '');
      markEmpty(cells, row);
      return;
    }
    const native = chain.native;
    const digits = costDigits(chain);
    const nativeText = (/** @type {bigint} */ wei) => formatFixed(wei, native.decimals, digits);

    const usedWei = toBigInt(row.feeWei);
    const usedGas = toBigInt(row.gasUsed);
    if (usedWei === null) used.set('', '');
    else used.set(nativeText(usedWei), native.symbol, usedGas === null ? '' : `${formatCount(usedGas)} gas`);

    const charge = rowCharge(row, native, chain.tokens);
    if (charge === null) {
      estimated.set('', '');
      taken.set('', '');
      setText(net, '');
      net.classList.remove('is-negative');
    } else {
      const estimatedGas = `${formatCount(BigInt(charge.estimatedGas))} gas`;
      estimated.set(nativeText(charge.estimatedCostWei), native.symbol, estimatedGas);
      if (charge.wasTaken) {
        taken.set(charge.taken.value, charge.taken.unit);
        setAttr(cells.taken, 'title', null);
      } else {
        taken.set('None', '', `quoted ${charge.taken.value} ${charge.taken.unit}`);
        setAttr(cells.taken, 'title', 'The batch did not run, so its fee call did not run either.');
      }
      setText(net, formatUsd(charge.net, { signed: true }));
      net.classList.toggle('is-negative', charge.net !== null && charge.net < 0n);
    }
    setText(operator, row.operator ?? '');
    setAttr(operator, 'title', row.operator);
    markEmpty(cells, row);
  }

  return { tr, update };
}

/**
 * Mark the cells with no value, so the narrow layout can hide them with their label.
 * @param {Record<string, HTMLElement>} cells
 * @param {HistoryRow} row
 */
function markEmpty(cells, row) {
  for (const node of Object.values(cells)) {
    node.classList.toggle('is-blank', (node.textContent ?? '').trim() === '');
  }
  cells.operator.classList.toggle('is-blank', row.operator === null);
}

/**
 * @param {HistoryRow} row
 * @param {Chain | null} chain
 */
function detailText(row, chain) {
  if (row.detail === null || chain === null || chain.status !== 'ok') return '';
  const token = chain.tokens.find(item => item.token.toLowerCase() === row.detail?.token.toLowerCase());
  const amountIn = toBigInt(row.detail.amountIn) ?? 0n;
  const sold = token
    ? `${formatAmount(amountIn, token.decimals, { significant: 6, maxFraction: 2, minFraction: 2 })} ${token.symbol}`
    : `${row.detail.amountIn} units of ${shortHex(row.detail.token)}`;
  if (row.kind === 'approve') return sold;
  const minOut = toBigInt(row.detail.minAmountOut);
  if (minOut === null) return sold;
  const native = chain.native;
  const received = formatAmount(minOut, native.decimals, { significant: 4, maxFraction: 6 });
  return `${sold} for at least ${received} ${native.symbol}`;
}
