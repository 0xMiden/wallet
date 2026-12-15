// The rebalance sheet: amount, live quote, the transaction steps, and the runner that sends them. The flow lives in
// this module, not in the sheet: the operator can close the sheet while a transaction is pending, and the flow bar
// on the page shows the flow and opens the sheet again.
import { fetchQuote, fetchSwapStatus, postSwap } from './api.js';
import { amountNode, el, setAttr, setLink, setText } from './dom.js';
import { ApiError, SESSION_TEXT, errorText, isSessionError } from './errors.js';
import {
  HASH_RE,
  explorerUrl,
  formatAmount,
  formatBps,
  formatCount,
  formatExact,
  formatFixed,
  formatPoolFee,
  formatUsd,
  nativePriceText,
  parseAmount,
  relaysFor,
  shortHex,
  toBigInt,
  usdCents
} from './format.js';
import { activeStep, initialFlow, nextAction, reduce } from './rebalance-machine.js';
import { mountModal, openModal } from './sheet.js';

const QUOTE_DEBOUNCE_MS = 400;
const POLL_MS = 3000;
/** A quote that pays less than the reference price by more than this is marked, before the Worker's own limit. */
const DEVIATION_MARK_BPS = -100;

/** @typedef {import('./api.js').Overview} Overview */
/** @typedef {import('./api.js').ChainOk} ChainOk */
/** @typedef {import('./api.js').Quote} Quote */
/** @typedef {import('./rebalance-machine.js').FlowState} FlowState */
/** @typedef {import('./rebalance-machine.js').FlowEvent} FlowEvent */
/** @typedef {import('./rebalance-machine.js').StepEntry} StepEntry */

/**
 * @typedef {object} Hooks
 * @property {() => Overview | null} getOverview
 * @property {(error: unknown) => void} onSessionEnd
 * @property {() => void} onActivity A transaction was sent or became final: read the overview and the list again.
 * @property {(target: { chainId: number, token: string } | null) => void} onFlowChange
 */

/** @type {Hooks} */
let hooks = {
  getOverview: () => null,
  onSessionEnd: () => {},
  onActivity: () => {},
  onFlowChange: () => {}
};

/** @type {{ chainId: number, token: string } | null} */
let target = null;
/** @type {FlowState} */
let flow = initialFlow();
/** @type {Quote | null} */
let quote = null;
/** @type {unknown} */
let quoteError = null;
let quoteLoading = false;
/** @type {AbortController | null} */
let quoteAbort = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let debounce = null;
let running = false;
/** True after the operator closed the sheet of a finished flow: the flow bar then hides. */
let dismissed = false;
/** The native balance when the operator confirmed, for the "before" side of the effect. */
/** @type {bigint | null} */
let balanceAtConfirm = null;

/** @type {Record<string, HTMLElement>} */
const $ = {};

/** @param {string} id */
function byId(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`The page has no #${id}.`);
  return node;
}

/** @param {Hooks} next */
export function mountRebalance(next) {
  hooks = next;
  for (const id of [
    'rebalance',
    'rb-title',
    'rb-sub',
    'rb-input',
    'rb-unit',
    'rb-max',
    'rb-note',
    'rb-error',
    'rb-quote',
    'rb-quote-state',
    'rb-timer',
    'rb-timer-fill',
    'q-pay',
    'q-receive',
    'q-receive-usd',
    'q-min',
    'q-rate',
    'q-deviation',
    'q-fee',
    'q-gas',
    'q-gas-usd',
    'q-balance-before',
    'q-balance-after',
    'q-left-before',
    'q-left-after',
    'rb-steps',
    'rb-progress',
    'rb-message',
    'rb-confirm',
    'flow-bar',
    'flow-text',
    'flow-open'
  ]) {
    $[id] = byId(id);
  }
  mountModal(dialogNode(), {
    onClose: onClosed,
    fallbackFocus: () => ($['flow-bar'].hidden ? null : $['flow-open'])
  });
  $['rb-input'].addEventListener('input', onAmountInput);
  $['rb-input'].addEventListener('keydown', event => {
    if (event instanceof KeyboardEvent && event.key === 'Enter') {
      event.preventDefault();
      onConfirm();
    }
  });
  $['rb-max'].addEventListener('click', () => {
    const info = context();
    if (!info) return;
    input().value = formatExact(toBigInt(info.token.balance) ?? 0n, info.token.decimals);
    onAmountInput();
    input().focus();
  });
  $['rb-confirm'].addEventListener('click', onConfirm);
  $['flow-open'].addEventListener('click', () => {
    if (target) open(target.chainId, target.token, $['flow-open']);
  });
  setInterval(tick, 1000);
}

/** @returns {HTMLInputElement} */
function input() {
  const node = $['rb-input'];
  if (!(node instanceof HTMLInputElement)) throw new Error('#rb-input is not an input.');
  return node;
}

/** @returns {HTMLDialogElement} */
function dialogNode() {
  const node = $.rebalance;
  if (!(node instanceof HTMLDialogElement)) throw new Error('#rebalance is not a dialog.');
  return node;
}

/** The chain and the token of the flow, from the latest overview. */
function context() {
  if (!target) return null;
  const overview = hooks.getOverview();
  const chain = overview?.chains.find(item => item.chainId === target?.chainId);
  if (!overview || !chain || chain.status !== 'ok') return null;
  const token = chain.tokens.find(item => item.token.toLowerCase() === target?.token);
  if (!token) return null;
  return { overview, chain, token };
}

/** True while a flow holds the sheet: a transaction is out, or a result waits for the operator. */
export function flowActive() {
  switch (flow.phase) {
    case 'running':
      return true;
    case 'done':
    case 'failed':
      return !dismissed && flow.request !== null;
    default:
      return false;
  }
}

/**
 * Open the sheet for a token. While a flow runs, the sheet always shows that flow.
 * @param {number} chainId
 * @param {string} token
 * @param {HTMLElement} from the control that opened the sheet; focus goes back to it on close
 */
export function open(chainId, token, from) {
  const key = token.toLowerCase();
  const same = target !== null && target.chainId === chainId && target.token === key;
  if (!same && flow.phase !== 'running') {
    target = { chainId, token: key };
    flow = initialFlow();
    quote = null;
    quoteError = null;
    dismissed = false;
    const info = context();
    if (!info) return;
    input().value = formatExact(toBigInt(info.token.balance) ?? 0n, info.token.decimals);
  } else if (same && dismissed && (flow.phase === 'done' || flow.phase === 'session')) {
    // The operator saw the result of a finished flow: a new flow starts for a new amount.
    dismissed = false;
    flow = initialFlow();
    quote = null;
    quoteError = null;
    const info = context();
    if (info) input().value = formatExact(toBigInt(info.token.balance) ?? 0n, info.token.decimals);
  }
  openModal(dialogNode(), from);
  render();
  if (flow.phase === 'edit' || flow.phase === 'failed') {
    const expired = quote !== null && quote.validUntil * 1000 <= Date.now();
    if (quote === null || expired) requestQuote({ now: true });
    input().focus();
    input().select();
  } else {
    $['rb-confirm'].focus();
  }
}

function onClosed() {
  quoteAbort?.abort();
  if (debounce) clearTimeout(debounce);
  // The operator saw the result: the flow bar has nothing more to show.
  if (flow.phase === 'done' || flow.phase === 'failed' || flow.phase === 'session') dismissed = true;
  renderFlowBar();
}

/** @returns {{ ok: true, value: bigint } | { ok: false, text: string }} */
function readAmount() {
  const info = context();
  if (!info) return { ok: false, text: '' };
  const { token, overview } = info;
  const parsed = parseAmount(input().value, token.decimals);
  if (!parsed.ok) {
    switch (parsed.reason) {
      case 'empty':
        return { ok: false, text: '' };
      case 'precision':
        return { ok: false, text: `${token.symbol} has ${token.decimals} decimals. Use fewer digits after the dot.` };
      default:
        return { ok: false, text: 'Enter a number, such as 25.50.' };
    }
  }
  const minimum = BigInt(overview.limits.minSwapUsd) * 10n ** BigInt(token.decimals);
  const balance = toBigInt(token.balance) ?? 0n;
  if (parsed.value < minimum) {
    return { ok: false, text: `The minimum is ${overview.limits.minSwapUsd} ${token.symbol}.` };
  }
  if (parsed.value > balance) {
    return { ok: false, text: `The relayer holds ${exactText(balance, token.decimals)} ${token.symbol}.` };
  }
  return parsed;
}

function onAmountInput() {
  if (flow.phase !== 'edit' && flow.phase !== 'failed') return;
  render();
  requestQuote({ now: false });
}

/** @param {{ now: boolean }} options */
function requestQuote(options) {
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(loadQuote, options.now ? 0 : QUOTE_DEBOUNCE_MS);
}

async function loadQuote() {
  debounce = null;
  const info = context();
  const amount = readAmount();
  quoteAbort?.abort();
  if (!info || !amount.ok || !dialogNode().open) {
    quoteLoading = false;
    if (!amount.ok) {
      quote = null;
      quoteError = null;
    }
    render();
    return;
  }
  const controller = new AbortController();
  quoteAbort = controller;
  quoteLoading = true;
  render();
  try {
    const answer = await fetchQuote(
      { chainId: info.chain.chainId, token: info.token.token, amountIn: amount.value.toString() },
      controller.signal
    );
    if (quoteAbort !== controller) return;
    if (answer.chainId !== info.chain.chainId || answer.token.toLowerCase() !== info.token.token.toLowerCase()) {
      throw new ApiError({ kind: 'shape' });
    }
    quote = answer;
    quoteError = null;
    dispatch({ type: 'quote', steps: answer.steps });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    if (isSessionError(error)) {
      dispatch({ type: 'error', error });
      hooks.onSessionEnd(error);
    }
    quoteError = error;
    quote = null;
  } finally {
    if (quoteAbort === controller) {
      quoteAbort = null;
      quoteLoading = false;
      render();
    }
  }
}

/** The quote matches the amount in the field and is still valid. */
function quoteUsable() {
  const amount = readAmount();
  if (!quote || !amount.ok || quote.amountIn !== amount.value.toString()) return false;
  return quote.validUntil * 1000 > Date.now();
}

function onConfirm() {
  switch (flow.phase) {
    case 'session':
      window.location.reload();
      return;
    case 'done':
      dialogNode().close();
      return;
    case 'running':
      return;
    default:
      break;
  }
  if (!quoteUsable() || !quote || !target || flow.needsQuote) return;
  const info = context();
  balanceAtConfirm = info ? toBigInt(info.chain.native.balance) : null;
  dispatch({
    type: 'confirm',
    request: { chainId: quote.chainId, token: quote.token, amountIn: quote.amountIn, minAmountOut: quote.minAmountOut }
  });
  hooks.onFlowChange(target);
  run();
}

/** @param {FlowEvent} event */
function dispatch(event) {
  flow = reduce(flow, event);
  render();
}

/** @param {number} ms */
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Send and follow the transactions of the flow until it ends or stops. */
async function run() {
  if (running) return;
  running = true;
  let pollFailures = 0;
  try {
    for (;;) {
      const action = nextAction(flow);
      if (action === null || flow.request === null) break;
      if (action.type === 'post') {
        try {
          const answer = await postSwap(flow.request);
          dispatch({ type: 'posted', step: answer.step, job: answer.job });
          hooks.onActivity();
        } catch (error) {
          if (error instanceof ApiError && error.code === 'busy' && error.id) {
            dispatch({ type: 'busy', id: error.id });
          } else {
            dispatch({ type: 'error', error });
            if (isSessionError(error)) hooks.onSessionEnd(error);
          }
        }
        continue;
      }
      // Read the status after a pause. After failed reads, wait longer, up to 30 s.
      await wait(Math.min(POLL_MS * 2 ** pollFailures, 30_000));
      try {
        const answer = await fetchSwapStatus(flow.request.chainId, action.id);
        pollFailures = 0;
        const before = flow;
        dispatch({ type: 'status', job: answer.job });
        if (answer.job.state !== 'pending' && before !== flow) hooks.onActivity();
      } catch (error) {
        if (isSessionError(error)) {
          dispatch({ type: 'error', error });
          hooks.onSessionEnd(error);
          break;
        }
        pollFailures += 1;
        dispatch({ type: 'poll_failed' });
      }
    }
  } finally {
    running = false;
  }
  if (flow.needsQuote) requestQuote({ now: true });
  if (flow.phase === 'done' || flow.phase === 'failed') hooks.onActivity();
  hooks.onFlowChange(null);
  // A flow that ends while the sheet is closed shows its result in the flow bar until the operator opens it.
  dismissed = false;
  render();
}

function tick() {
  if (!dialogNode().open) return;
  renderTimer();
  const editing = flow.phase === 'edit' || flow.phase === 'failed';
  if (editing && quote && !quoteLoading && quote.validUntil * 1000 <= Date.now()) {
    requestQuote({ now: true });
  }
}

/* ------------------------------------------------------------------------------------------------------------------ */
/* Rendering                                                                                                          */
/* ------------------------------------------------------------------------------------------------------------------ */

const STEP_LABEL = {
  reset: (/** @type {string} */ symbol) => `Reset the ${symbol} allowance`,
  approve: (/** @type {string} */ symbol) => `Approve ${symbol} for Uniswap`,
  swap: (/** @type {string} */ symbol, /** @type {string} */ native) => `Swap ${symbol} for ${native}`
};

/** @type {Map<string, { li: HTMLElement, label: HTMLElement, status: HTMLElement, link: HTMLElement }>} */
const stepViews = new Map();

function render() {
  const info = context();
  renderFlowBar();
  if (!info) return;
  const { chain, token, overview } = info;
  const editable = flow.phase === 'edit' || flow.phase === 'failed';

  setText($['rb-sub'], `Sell ${token.symbol} for ${chain.native.symbol} on ${chain.name}`);
  setText($['rb-unit'], token.symbol);
  input().disabled = !editable;
  setAttr($['rb-max'], 'disabled', editable ? null : '');
  const held = exactText(toBigInt(token.balance) ?? 0n, token.decimals);
  setText($['rb-note'], `Available ${held} ${token.symbol}. Minimum ${overview.limits.minSwapUsd} ${token.symbol}.`);

  const amount = readAmount();
  setText($['rb-error'], editable && !amount.ok ? amount.text : '');
  setAttr(input(), 'aria-invalid', editable && !amount.ok && amount.text !== '' ? 'true' : null);

  renderQuote(info, amount);
  renderSteps(token.symbol, chain);
  renderFooter(info);
  renderTimer();
}

/**
 * @param {{ chain: ChainOk, token: ChainOk['tokens'][number], overview: Overview }} info
 * @param {ReturnType<typeof readAmount>} amount
 */
function renderQuote(info, amount) {
  const { chain } = info;
  const box = $['rb-quote'];
  const state = $['rb-quote-state'];
  const editable = flow.phase === 'edit' || flow.phase === 'failed';
  let mode = 'empty';
  if (quote) mode = 'shown';
  else if (quoteLoading) mode = 'loading';
  else if (quoteError) mode = 'error';
  box.dataset.mode = mode;
  box.classList.toggle('is-updating', quoteLoading && quote !== null);
  setAttr(box, 'aria-busy', quoteLoading ? 'true' : null);

  const limits = info.overview.limits;
  switch (mode) {
    case 'error':
      const context = { minSwapUsd: limits.minSwapUsd, maxDeviationBps: limits.maxPriceDeviationBps };
      setText(state, errorText(quoteError, context));
      break;
    case 'loading':
      setText(state, 'Getting a quote');
      break;
    case 'empty':
      setText(state, amount.ok || !editable ? '' : 'Enter an amount to get a quote.');
      break;
    default:
      setText(state, '');
  }
  // A message takes the place of the pay and receive lines, which have the same height.
  box.classList.toggle('has-state', state.textContent !== '');

  const native = chain.native;
  const nativeFmt = (/** @type {bigint} */ value) =>
    formatAmount(value, native.decimals, { significant: 5, maxFraction: 8 });
  const confirmed = flow.phase === 'running' || flow.phase === 'done' || flow.phase === 'failed';
  // After the confirm, a fresh overview already holds the new balance: the "now" side keeps the balance at the confirm.
  const balance = (confirmed ? balanceAtConfirm : null) ?? toBigInt(native.balance) ?? 0n;
  const cost = toBigInt(chain.gas.costPerRelayWei);
  const leftBefore = relaysFor(balance, cost);
  setAmount($['q-balance-before'], nativeFmt(balance), native.symbol);
  setText($['q-left-before'], leftBefore === null ? 'Unknown' : formatCount(leftBefore));

  if (!quote) {
    // No quote: the rows keep their place and show a dash, so the sheet does not jump when a quote arrives.
    for (const id of ['q-pay', 'q-receive', 'q-min', 'q-gas', 'q-balance-after']) setAmount($[id], DASH, '');
    for (const id of ['q-receive-usd', 'q-gas-usd']) setText($[id], '');
    for (const id of ['q-rate', 'q-deviation', 'q-fee', 'q-left-after']) setText($[id], DASH);
    $['q-deviation'].classList.remove('is-worse');
    return;
  }

  const amountIn = toBigInt(quote.amountIn) ?? 0n;
  const amountOut = toBigInt(quote.amountOut) ?? 0n;
  const minOut = toBigInt(quote.minAmountOut) ?? 0n;
  const reference = toBigInt(quote.referenceOut) ?? 0n;

  setAmount($['q-pay'], exactText(amountIn, quote.tokenDecimals), quote.tokenSymbol);
  setAmount($['q-receive'], nativeFmt(amountOut), quote.nativeSymbol);
  setText($['q-receive-usd'], formatUsd(usdCents(amountOut, native.decimals, native.priceUsd), { approximate: true }));
  setAmount($['q-min'], nativeFmt(minOut), quote.nativeSymbol);
  const price = nativePriceText(amountIn, quote.tokenDecimals, amountOut, native.decimals);
  setText($['q-rate'], price === null ? '' : `1 ${quote.nativeSymbol} = ${price} ${quote.tokenSymbol}`);
  setText($['q-deviation'], formatBps(quote.deviationBps));
  $['q-deviation'].classList.toggle('is-worse', quote.deviationBps < DEVIATION_MARK_BPS);
  setAttr($['q-deviation'], 'title', `Reference price gives ${nativeFmt(reference)} ${quote.nativeSymbol}`);
  setText($['q-fee'], formatPoolFee(quote.poolFee));

  const gasFee = quote.gas === null ? null : toBigInt(quote.gas.feeWei);
  if (gasFee === null) {
    setAmount($['q-gas'], 'Not known yet', '');
    setText($['q-gas-usd'], '');
  } else {
    setAmount($['q-gas'], formatAmount(gasFee, native.decimals, { significant: 3, maxFraction: 8 }), native.symbol);
    setText($['q-gas-usd'], formatUsd(usdCents(gasFee, native.decimals, native.priceUsd), { approximate: true }));
  }

  // The effect on the gas runway: the quoted output less the gas of the swap.
  const after = balance + amountOut - (gasFee ?? 0n);
  const leftAfter = relaysFor(after > 0n ? after : 0n, cost);
  setAmount($['q-balance-after'], nativeFmt(after), native.symbol);
  setText($['q-left-after'], leftAfter === null ? 'Unknown' : formatCount(leftAfter));
}

const DASH = '–';

/**
 * The exact amount, grouped, with at least two fraction digits: the operator sees what is sent.
 * @param {bigint} value
 * @param {number} decimals
 */
function exactText(value, decimals) {
  const text = formatFixed(value, decimals, decimals, { trim: true });
  const [head, tail = ''] = text.split('.');
  return decimals >= 2 ? `${head}.${tail.padEnd(2, '0')}` : text;
}

/** @param {HTMLElement} node @param {string} value @param {string} unit */
function setAmount(node, value, unit) {
  if (node.childElementCount !== 2) node.replaceChildren(el('span', { class: 'value' }), el('span', { class: 'unit' }));
  setText(node.children[0], value);
  setText(node.children[1], unit);
}

/**
 * @param {string} symbol
 * @param {ChainOk} chain
 */
function renderSteps(symbol, chain) {
  const list = $['rb-steps'];
  const order = [];
  for (const entry of flow.steps) {
    let view = stepViews.get(entry.step);
    if (!view) {
      const label = el('span', { class: 'step-label' });
      const status = el('span', { class: 'step-status' });
      const link = el('span', { class: 'step-link' });
      const mark = el('span', { class: 'step-mark', 'aria-hidden': 'true' });
      view = { li: el('li', { class: 'step' }, mark, label, status, link), label, status, link };
      stepViews.set(entry.step, view);
    }
    setText(view.label, STEP_LABEL[entry.step](symbol, chain.native.symbol));
    view.li.dataset.status = entry.status;
    setText(view.status, stepStatusText(entry));
    const url = entry.txHash === null ? null : explorerUrl(chain.explorerTxUrl, entry.txHash, HASH_RE);
    if (entry.txHash !== null && HASH_RE.test(entry.txHash)) {
      setLink(view.link, url, shortHex(entry.txHash, 6, 4), entry.txHash);
    } else {
      view.link.replaceChildren();
    }
    order.push(view.li);
  }
  for (const [key, view] of stepViews) {
    if (!order.includes(view.li)) stepViews.delete(key);
  }
  list.replaceChildren(...order);
  setText($['rb-progress'], progressText(symbol, chain));
}

/** @param {StepEntry} entry */
function stepStatusText(entry) {
  switch (entry.status) {
    case 'sending':
      return flow.waitingFor ? 'Waiting' : 'Sending';
    case 'pending':
      return 'Pending';
    case 'done':
      return 'Done';
    case 'skipped':
      return 'Not needed';
    case 'failed':
      return flow.failedJob?.state === 'expired' ? 'Expired' : 'Reverted';
    default:
      return '';
  }
}

/**
 * The one sentence that the live region reads.
 * @param {string} symbol
 * @param {ChainOk} chain
 */
function progressText(symbol, chain) {
  if (flow.phase !== 'running') return '';
  if (flow.waitingFor) return 'An earlier transaction of this token is pending. The flow continues when it is final.';
  const step = activeStep(flow);
  if (!step) return '';
  const label = STEP_LABEL[step.step](symbol, chain.native.symbol);
  const trouble = flow.pollTrouble ? ' Could not read the status; trying again.' : '';
  if (step.status === 'sending') return `${label}: sending.${trouble}`;
  return `${label}: waiting for the transaction to be mined.${trouble}`;
}

/** @param {{ chain: ChainOk, overview: Overview }} info */
function renderFooter(info) {
  const { chain, overview } = info;
  const button = $['rb-confirm'];
  const message = $['rb-message'];
  message.dataset.tone = '';
  let label = 'Rebalance';
  let disabled = false;
  switch (flow.phase) {
    case 'running':
      label = 'Rebalancing';
      disabled = true;
      setText(message, 'You can close this sheet. The rebalance continues, and the page shows its progress.');
      break;
    case 'done': {
      label = 'Done';
      const minOut = flow.request ? toBigInt(flow.request.minAmountOut) : null;
      let received = '';
      if (minOut !== null) {
        const amount = formatAmount(minOut, chain.native.decimals, { significant: 5, maxFraction: 8 });
        received = ` The relayer received at least ${amount} ${chain.native.symbol}.`;
      }
      message.dataset.tone = 'ok';
      renderMessage(`Rebalance done.${received}`, flow.finalJob?.txHash ?? null, chain);
      break;
    }
    case 'failed': {
      message.dataset.tone = 'critical';
      if (flow.failedJob) {
        const what = flow.failedJob.state === 'expired' ? 'expired before it was mined' : 'reverted';
        const text = `The transaction ${what}. Nothing else was sent. Check the quote and try again.`;
        renderMessage(text, flow.failedJob.txHash, chain);
      } else {
        const { minSwapUsd, maxPriceDeviationBps } = overview.limits;
        renderMessage(errorText(flow.error, { minSwapUsd, maxDeviationBps: maxPriceDeviationBps }), null, chain);
      }
      label = 'Try again';
      disabled = !quoteUsable();
      break;
    }
    case 'session':
      message.dataset.tone = 'critical';
      setText(message, SESSION_TEXT);
      label = 'Reload page';
      break;
    default: {
      if (flow.error) {
        message.dataset.tone = 'low';
        setText(message, errorText(flow.error, { minSwapUsd: overview.limits.minSwapUsd }));
      } else {
        setText(message, '');
      }
      disabled = !quoteUsable() || flow.needsQuote;
      if (quote && quoteLoading) label = 'Updating quote';
    }
  }
  setText(button, label);
  setAttr(button, 'aria-disabled', disabled ? 'true' : null);
  button.classList.toggle('is-pending', flow.phase === 'running');
}

/**
 * A message with an optional "See the transaction" link.
 * @param {string} text
 * @param {string | null} txHash
 * @param {ChainOk} chain
 */
function renderMessage(text, txHash, chain) {
  const message = $['rb-message'];
  const url = txHash === null ? null : explorerUrl(chain.explorerTxUrl, txHash, HASH_RE);
  const children = [el('span', null, text)];
  if (url !== null) {
    const attrs = { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'link' };
    children.push(el('a', attrs, 'See the transaction'));
  } else if (txHash !== null && HASH_RE.test(txHash)) {
    children.push(el('span', { class: 'mono sub', title: txHash }, `Transaction ${shortHex(txHash, 6, 4)}`));
  }
  const same = message.textContent === children.map(child => child.textContent).join('');
  if (!same) message.replaceChildren(...children);
}

function renderTimer() {
  const timer = $['rb-timer'];
  const fill = $['rb-timer-fill'];
  const overview = hooks.getOverview();
  const total = overview?.limits.quoteSeconds ?? 30;
  if (!quote || flow.phase === 'running' || flow.phase === 'done') {
    setText(timer, flow.phase === 'running' || flow.phase === 'done' ? 'Confirmed quote' : '');
    fill.style.setProperty('--left', '0');
    return;
  }
  const seconds = Math.max(0, Math.ceil(quote.validUntil - Date.now() / 1000));
  setText(timer, quoteLoading ? 'Updating' : `Refreshes in ${seconds} s`);
  fill.style.setProperty('--left', String(Math.min(1, seconds / total)));
}

function renderFlowBar() {
  const bar = $['flow-bar'];
  if (!bar) return;
  const info = context();
  const visible = info !== null && flowActive() && !dialogNode().open;
  bar.hidden = !visible;
  if (!visible || !info) return;
  const { chain, token } = info;
  bar.dataset.phase = flow.phase;
  let text = '';
  switch (flow.phase) {
    case 'running': {
      const step = activeStep(flow);
      const what = step ? STEP_LABEL[step.step](token.symbol, chain.native.symbol).toLowerCase() : 'a transaction';
      const state = flow.waitingFor ? 'waiting for an earlier transaction' : `${what}, pending`;
      text = `Rebalance on ${chain.name}: ${state}`;
      break;
    }
    case 'done':
      text = `Rebalance on ${chain.name} done`;
      break;
    default:
      text = `Rebalance on ${chain.name} stopped`;
  }
  setText($['flow-text'], text);
}

/** Render again with a new overview: balances and relays left of the sheet follow the page. */
export function refreshRebalance() {
  render();
}
