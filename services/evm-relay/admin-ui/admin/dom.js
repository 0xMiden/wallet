// Small DOM helpers. Every value goes in as text; no helper here reads or writes HTML.

/**
 * @param {string} tag
 * @param {Record<string, string | boolean> | null} [attrs] `class` sets className; `true` sets an empty attribute.
 * @param {...(Node | string | null | undefined | false)} children
 * @returns {HTMLElement}
 */
export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === false) continue;
    node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * Set the text of a node only when it changed, so a refresh does not touch the DOM that the operator reads.
 * @param {Element} node
 * @param {string} value
 */
export function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

/**
 * @param {Element} node
 * @param {string} name
 * @param {string | null} value null removes the attribute
 */
export function setAttr(node, name, value) {
  if (value === null) {
    if (node.hasAttribute(name)) node.removeAttribute(name);
    return;
  }
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

/**
 * An amount with its unit in a quieter weight: `<span class="amount">0.412<span class="unit">ETH</span></span>`.
 * @param {string} [className]
 */
export function amountNode(className = 'amount') {
  const value = el('span', { class: 'value' });
  const unit = el('span', { class: 'unit' });
  const node = el('span', { class: className }, value, unit);
  return {
    node,
    /** @param {string} amount @param {string} symbol */
    set(amount, symbol) {
      setText(value, amount);
      setText(unit, symbol);
    }
  };
}

/**
 * A link to the explorer, or plain text when no safe URL exists. The node stays the same element type while its
 * URL stays null or non-null, so an update does not move focus.
 * @param {HTMLElement} holder
 * @param {string | null} url
 * @param {string} label
 * @param {string} title the full value, for the tooltip and the accessible name
 */
export function setLink(holder, url, label, title) {
  let node = holder.firstElementChild;
  const wantLink = url !== null;
  if (!node || (node.tagName === 'A') !== wantLink) {
    node = wantLink
      ? el('a', { target: '_blank', rel: 'noopener noreferrer', class: 'mono link' })
      : el('span', { class: 'mono' });
    holder.replaceChildren(node);
  }
  if (url !== null) setAttr(node, 'href', url);
  setAttr(node, 'title', title);
  setText(node, label);
}

/**
 * Reorder `parent`'s children to `nodes` with the fewest moves. A node already in place is not moved, so focus and
 * hover inside it stay.
 * @param {Element} parent
 * @param {Element[]} nodes
 */
export function reorder(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.children]) {
    if (!wanted.has(child)) child.remove();
  }
  let cursor = parent.firstElementChild;
  for (const node of nodes) {
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
      continue;
    }
    parent.insertBefore(node, cursor);
  }
}

/** @param {string} value */
export async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

/** True when the operator asked for less motion. */
export function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
