// The chain list: one block per served chain, laid out on one shared grid so the numbers of all chains line up like
// table columns on a wide screen. Each block is built once and then updated in place.
import { chargeTotals } from './charges.js';
import { changeText, targetsLine } from './control-model.js';
import { amountNode, el, reorder, setAttr, setText } from './dom.js';
import { formatAmount, formatCount, formatUsd, meterPosition, toBigInt, usdCents } from './format.js';

/** @typedef {import('./api.js').Overview} Overview */
/** @typedef {import('./api.js').Chain} Chain */
/** @typedef {import('./api.js').ChainOk} ChainOk */
/** @typedef {Overview['limits']} Limits */

const LEVEL_TEXT = { ok: 'OK', low: 'Low', critical: 'Critical' };
const HEADS = [
  'Chain',
  'Gas balance',
  'Relays left',
  'Cost per relay',
  'Stablecoins',
  'Relays succeeded',
  'Last 24 h',
  'Pending',
  'Gas spent'
];
const REASON_TEXT = {
  native_is_stable: 'Gas is paid in USDC here',
  no_uniswap: 'No Uniswap deployment',
  no_stable_token: 'No stablecoin to sell'
};

/**
 * @typedef {object} ChainView
 * @property {HTMLElement} root
 * @property {'ok' | 'unavailable'} status
 * @property {(chain: ChainOk, limits: Limits) => void} update
 */

/** @type {Map<number, ChainView>} */
const views = new Map();
/** @type {HTMLElement | null} */
let list = null;
/** @type {HTMLElement | null} */
let note = null;
/** @type {{ chainId: number, token: string } | null} */
let busyFlow = null;

/**
 * A labelled cell. The label is visible on narrow screens; on wide screens the column head names the cell, and the
 * label stays for screen readers.
 * @param {string} className
 * @param {string} label
 * @param {...(Node | null)} children
 */
function cell(className, label, ...children) {
  return el('div', { class: `cell ${className}` }, el('span', { class: 'cell-label' }, label), ...children);
}

/** @param {number} chainId @param {string} name */
function nameCell(chainId, name) {
  const heading = el('h3', { id: `chain-${chainId}-name`, class: 'chain-name' }, name);
  const level = el('span', { class: 'level' });
  const paused = el('span', { class: 'paused-badge', hidden: true }, 'Paused');
  const states = el('span', { class: 'states' }, level, paused);
  return { node: el('div', { class: 'cell c-name' }, heading, states), heading, level, paused };
}

/**
 * The run-time controls of a chain: the targets line, and the Targets and Pause actions. An older Worker sends no
 * control: the cell hides. A Worker that could not read the control sends null: the cell says so.
 * @param {number} chainId
 * @param {ReturnType<typeof nameCell>} head
 */
function controlCell(chainId, head) {
  const line = el('span', { class: 'ctl-line' });
  const source = el('span', { class: 'ctl-source' }, 'set here');
  const targets = el('button', { type: 'button', class: 'text-button', 'data-control': 'targets' }, 'Targets');
  const pause = el('button', { type: 'button', class: 'text-button', 'data-control': 'pause' });
  const actions = el('span', { class: 'ctl-actions' }, targets, pause);
  const text = el('span', { class: 'ctl-text' }, line, source);
  const node = el('div', { class: 'cell c-control', hidden: true }, text, actions);
  for (const button of [targets, pause]) button.dataset.chain = String(chainId);
  return {
    node,
    /** @param {Chain} chain */
    update(chain) {
      const control = chain.control;
      node.hidden = chain.controlAbsent;
      head.paused.hidden = control === null || !control.paused;
      if (control !== null && control.paused) {
        const change = control.pausedChange;
        setAttr(head.paused, 'title', change === null ? 'Paused' : `Paused by ${changeText(change, Date.now())}`);
      }
      if (control === null) {
        setText(line, 'Could not read the controls');
        source.hidden = true;
        actions.hidden = true;
        node.dataset.state = 'unread';
        return;
      }
      const summary = targetsLine(control.targets);
      setText(line, summary.text);
      source.hidden = !summary.setHere;
      actions.hidden = false;
      node.dataset.state = control.paused ? 'paused' : 'running';
      setAttr(targets, 'aria-label', `Edit the targets of ${chain.name}`);
      setText(pause, control.paused ? 'Resume' : 'Pause');
      setAttr(pause, 'aria-label', `${control.paused ? 'Resume' : 'Pause'} deposits on ${chain.name}`);
    }
  };
}

/**
 * @param {number} chainId
 * @param {string} name
 * @returns {ChainView}
 */
function unavailableView(chainId, name) {
  const head = nameCell(chainId, name);
  const controls = controlCell(chainId, head);
  setText(head.level, 'Not checked');
  head.level.dataset.level = 'unknown';
  const root = el(
    'article',
    { class: 'chain is-unavailable', 'aria-labelledby': `chain-${chainId}-name`, 'data-chain': String(chainId) },
    head.node,
    el(
      'div',
      { class: 'cell c-unavailable' },
      el('span', null, 'Could not check'),
      el('span', { class: 'sub' }, 'The RPC or the sender of this chain did not answer.')
    ),
    controls.node
  );
  return {
    root,
    status: 'unavailable',
    update(chain) {
      setText(head.heading, chain.name);
      controls.update(chain);
    }
  };
}

/**
 * @param {number} chainId
 * @param {string} name
 * @returns {ChainView}
 */
function okView(chainId, name) {
  const head = nameCell(chainId, name);
  const controls = controlCell(chainId, head);
  const gas = amountNode('amount big');
  const gasUsd = el('span', { class: 'sub' });
  const left = el('span', { class: 'big num' });
  const fill = el('span', { class: 'meter-fill' });
  const meter = el('span', { class: 'meter', 'aria-hidden': 'true' }, fill);
  const cost = amountNode();
  const costSource = el('span', { class: 'sub' });
  const tokens = el('ul', { class: 'tokens' });
  const reason = el('span', { class: 'sub reason' });
  const relays = el('span', { class: 'num' });
  const outcomes = el('span', { class: 'sub' });
  const day = el('span', { class: 'num' });
  const pending = el('span', { class: 'num pending-count' });
  const spent = amountNode();
  const spentUsd = el('span', { class: 'sub' });
  const charges = el('div', { class: 'cell c-charges', hidden: true });
  let chargesKey = '';
  /** @type {Map<string, { li: HTMLElement, amount: ReturnType<typeof amountNode>, action: HTMLElement }>} */
  const tokenRows = new Map();

  const root = el(
    'article',
    { class: 'chain', 'aria-labelledby': `chain-${chainId}-name`, 'data-chain': String(chainId) },
    head.node,
    cell('c-gas', 'Gas balance', gas.node, gasUsd),
    cell('c-left', 'Relays left', el('span', { class: 'left-line' }, left, meter)),
    cell('c-cost', 'Cost per relay', cost.node, costSource),
    cell('c-tokens', 'Stablecoins', tokens, reason),
    cell('c-relays', 'Relays succeeded', relays, outcomes),
    cell('c-day', 'Last 24 h', day),
    cell('c-pending', 'Pending', pending),
    cell('c-spent', 'Gas spent', spent.node, spentUsd),
    controls.node,
    charges
  );

  return {
    root,
    status: 'ok',
    update(chain, limits) {
      const { native, gas: status, stats } = chain;
      setText(head.heading, chain.name);
      setText(head.level, LEVEL_TEXT[status.level]);
      head.level.dataset.level = status.level;
      root.dataset.level = status.level;

      const balance = toBigInt(native.balance) ?? 0n;
      gas.set(formatAmount(balance, native.decimals, { significant: 5, maxFraction: 6 }), native.symbol);
      setText(gasUsd, formatUsd(usdCents(balance, native.decimals, native.priceUsd), { approximate: true }));

      if (status.relaysLeft === null) {
        setText(left, 'Unknown');
        left.classList.add('muted');
        fill.style.setProperty('--pos', '0');
      } else {
        setText(left, formatCount(status.relaysLeft));
        left.classList.remove('muted');
        fill.style.setProperty('--pos', String(meterPosition(status.relaysLeft, limits.lowRelaysLeft)));
      }
      meter.dataset.level = status.level;

      const costWei = toBigInt(status.costPerRelayWei);
      if (costWei === null) {
        cost.set('Unknown', '');
        setText(costSource, '');
      } else {
        cost.set(formatAmount(costWei, native.decimals, { significant: 3, maxFraction: 8 }), native.symbol);
        setText(costSource, status.costSource === 'history' ? 'Mean of recent relays' : 'Estimate at current fee');
      }

      updateTokens(chain, limits);
      setText(reason, chain.swap.available ? '' : REASON_TEXT[chain.swap.reason] ?? '');

      setText(relays, formatCount(stats.relays.succeeded));
      setText(outcomes, `${formatCount(stats.relays.reverted)} reverted, ${formatCount(stats.relays.expired)} expired`);
      setText(day, formatCount(stats.relaysLast24h));
      setText(pending, formatCount(stats.pending));
      pending.classList.toggle('has-pending', stats.pending > 0);
      const spentWei = toBigInt(stats.gasSpentWei) ?? 0n;
      spent.set(formatAmount(spentWei, native.decimals, { significant: 4, maxFraction: 6 }), native.symbol);
      setText(spentUsd, formatUsd(usdCents(spentWei, native.decimals, native.priceUsd), { approximate: true }));
      controls.update(chain);
      updateCharges(chain);
    }
  };

  /**
   * The fee totals of the chain in `deduct` mode: estimated, taken, used, and the net in USD.
   * @param {ChainOk} chain
   */
  function updateCharges(chain) {
    const totals = chargeTotals(chain.stats.charges, chain.native, chain.tokens);
    if (totals === null) {
      charges.hidden = true;
      chargesKey = '';
      return;
    }
    const native = chain.native;
    const nativeText = (/** @type {bigint} */ wei) =>
      formatAmount(wei, native.decimals, { significant: 4, maxFraction: 8 });
    const key = JSON.stringify([
      totals.relays,
      nativeText(totals.estimatedCostWei),
      nativeText(totals.usedCostWei),
      totals.taken.map(item => [item.value, item.unit]),
      String(totals.net),
      native.symbol
    ]);
    charges.hidden = false;
    if (key === chargesKey) return;
    chargesKey = key;
    const figure = (/** @type {string} */ label, /** @type {Node[]} */ values, /** @type {string} */ className) =>
      el('div', { class: `charge ${className}` }, el('dt', null, label), el('dd', null, ...values));
    const amountOf = (/** @type {string} */ value, /** @type {string} */ unit) => {
      const node = amountNode();
      node.set(value, unit);
      return node.node;
    };
    /** @type {Node[]} */
    const takenNodes = [];
    for (const item of totals.taken) {
      if (takenNodes.length > 0) takenNodes.push(el('span', { class: 'muted' }, '+'));
      takenNodes.push(amountOf(item.value, item.unit));
    }
    if (takenNodes.length === 0) takenNodes.push(el('span', { class: 'muted' }, 'None'));
    const netText = totals.net === null ? 'No price' : formatUsd(totals.net, { signed: true });
    const net = el('span', { class: 'num net' }, netText);
    if (totals.net !== null && totals.net < 0n) net.classList.add('is-negative');
    charges.replaceChildren(
      el('span', { class: 'charges-title' }, `Fees of ${formatCount(totals.relays)} charged relays`),
      el(
        'dl',
        { class: 'charges' },
        figure('Estimated', [amountOf(nativeText(totals.estimatedCostWei), native.symbol)], 'c-est'),
        figure('Taken', takenNodes, 'c-taken'),
        figure('Used', [amountOf(nativeText(totals.usedCostWei), native.symbol)], 'c-used'),
        figure('Net', [net], 'c-net')
      )
    );
  }

  /** @param {ChainOk} chain @param {Limits} limits */
  function updateTokens(chain, limits) {
    const order = [];
    for (const token of chain.tokens) {
      const key = token.token.toLowerCase();
      let row = tokenRows.get(key);
      if (!row) {
        const amount = amountNode();
        const action = el('span', { class: 'token-action' });
        row = { li: el('li', null, amount.node, action), amount, action };
        tokenRows.set(key, row);
      }
      const balance = toBigInt(token.balance) ?? 0n;
      row.amount.set(
        formatAmount(balance, token.decimals, { significant: 6, maxFraction: 2, minFraction: token.stable ? 2 : 0 }),
        token.symbol
      );
      updateAction(row.action, chain, token, limits);
      order.push(row.li);
    }
    for (const [key, row] of tokenRows) {
      if (!order.includes(row.li)) tokenRows.delete(key);
    }
    reorder(tokens, order);
    tokens.hidden = order.length === 0;
  }
}

/**
 * The Rebalance button of a token, or a short muted note when the token cannot be sold now.
 * @param {HTMLElement} holder
 * @param {ChainOk} chain
 * @param {ChainOk['tokens'][number]} token
 * @param {Limits} limits
 */
function updateAction(holder, chain, token, limits) {
  if (!chain.swap.available || !token.stable) {
    holder.replaceChildren();
    return;
  }
  if (!token.swappable) {
    let note = holder.firstElementChild;
    if (!note || note.tagName !== 'SPAN') {
      note = el('span', { class: 'sub' });
      holder.replaceChildren(note);
    }
    setText(note, `Under ${limits.minSwapUsd} USD`);
    return;
  }
  let button = holder.firstElementChild;
  if (!button || button.tagName !== 'BUTTON') {
    button = el('button', { type: 'button', class: 'text-button', 'data-rebalance': '' });
    holder.replaceChildren(button);
  }
  button.dataset.chain = String(chain.chainId);
  button.dataset.token = token.token;
  // While a rebalance runs, every Rebalance button opens the sheet of that flow, so no button needs a disabled state.
  const key = token.token.toLowerCase();
  const isFlow = busyFlow !== null && busyFlow.chainId === chain.chainId && busyFlow.token === key;
  setText(button, isFlow ? 'In progress' : 'Rebalance');
  setAttr(button, 'aria-label', `${isFlow ? 'Show the rebalance of' : 'Rebalance'} ${token.symbol} on ${chain.name}`);
}

/**
 * @typedef {object} ChainHandlers
 * @property {(chainId: number, token: string, opener: HTMLElement) => void} onRebalance
 * @property {(chainId: number, opener: HTMLElement) => void} onTargets
 * @property {(chainId: number, opener: HTMLElement) => void} onPause
 */

/**
 * Build the chain list in `container`, with a column head and one skeleton block for each expected chain.
 * @param {HTMLElement} container
 * @param {ChainHandlers} handlers
 */
export function mountChains(container, handlers) {
  const head = el(
    'div',
    { class: 'chains-head', 'aria-hidden': 'true' },
    ...HEADS.map((label, i) => el('span', { class: `head-${i}` }, label))
  );
  list = el('div', { class: 'chains-list' });
  for (let i = 0; i < 6; i += 1) list.append(skeletonChain());
  note = el(
    'p',
    { class: 'sub chains-note', hidden: true },
    'Fee totals in USD use the current price of each native coin, not its price at the time of each relay.'
  );
  container.replaceChildren(head, list, note);
  container.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const control = target.closest('button[data-control]');
    if (control instanceof HTMLElement) {
      const chainId = Number(control.dataset.chain);
      switch (control.dataset.control) {
        case 'targets':
          handlers.onTargets(chainId, control);
          break;
        case 'pause':
          handlers.onPause(chainId, control);
          break;
        default:
          break;
      }
      return;
    }
    const button = target.closest('button[data-rebalance]');
    if (!(button instanceof HTMLElement) || button.getAttribute('aria-disabled') === 'true') return;
    const chainId = Number(button.dataset.chain);
    const token = button.dataset.token ?? '';
    handlers.onRebalance(chainId, token, button);
  });
}

function skeletonChain() {
  const bar = (/** @type {string} */ size) => el('span', { class: `skeleton ${size}` });
  return el(
    'div',
    { class: 'chain is-skeleton', 'aria-hidden': 'true' },
    el('div', { class: 'cell c-name' }, bar('w-name'), bar('w-level')),
    el('div', { class: 'cell c-gas' }, bar('w-big'), bar('w-sub')),
    el('div', { class: 'cell c-left' }, bar('w-big')),
    el('div', { class: 'cell c-cost' }, bar('w-num'), bar('w-sub')),
    el('div', { class: 'cell c-tokens' }, bar('w-token')),
    el('div', { class: 'cell c-relays' }, bar('w-num'), bar('w-sub')),
    el('div', { class: 'cell c-day' }, bar('w-short')),
    el('div', { class: 'cell c-pending' }, bar('w-short')),
    el('div', { class: 'cell c-spent' }, bar('w-num'), bar('w-sub'))
  );
}

/**
 * Show the chains of an overview. Blocks of known chains update in place.
 * @param {Overview} overview
 */
export function renderChains(overview) {
  if (!list) return;
  const order = [];
  for (const chain of overview.chains) {
    let view = views.get(chain.chainId);
    if (!view || view.status !== chain.status) {
      const fresh =
        chain.status === 'ok' ? okView(chain.chainId, chain.name) : unavailableView(chain.chainId, chain.name);
      if (view) view.root.replaceWith(fresh.root);
      view = fresh;
      views.set(chain.chainId, view);
    }
    view.update(chain, overview.limits);
    order.push(view.root);
  }
  for (const [chainId, view] of views) {
    if (!order.includes(view.root)) views.delete(chainId);
  }
  reorder(list, order);
  if (note) {
    note.hidden = !overview.chains.some(chain => chain.status === 'ok' && (chain.stats.charges?.relays ?? 0) > 0);
  }
}

/**
 * Mark the token of the running rebalance; the other Rebalance buttons wait until it ends.
 * @param {{ chainId: number, token: string } | null} flow
 * @param {Overview | null} overview
 */
export function setBusyFlow(flow, overview) {
  busyFlow = flow === null ? null : { chainId: flow.chainId, token: flow.token.toLowerCase() };
  if (overview) renderChains(overview);
}
