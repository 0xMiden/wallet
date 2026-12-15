// The modal dialogs of the page: the side sheets (rebalance, targets) and the confirm dialog (pause). One place for
// the backdrop click, the close buttons, Escape, the focus that goes back to the opener, and the guard against a
// held key that would press a button of the dialog that it just opened.

/** @type {WeakMap<HTMLDialogElement, HTMLElement | null>} */
const openers = new WeakMap();

/**
 * @typedef {object} ModalOptions
 * @property {() => void} [onClose] runs after the dialog closed, before the focus moves
 * @property {() => HTMLElement | null} [fallbackFocus] the focus target when the opener is not on the page now
 * @property {() => boolean} [canClose] false while the dialog must stay open (a write is out)
 */

/**
 * @param {HTMLDialogElement} dialog
 * @param {ModalOptions} [options]
 */
export function mountModal(dialog, options = {}) {
  const canClose = () => (options.canClose ? options.canClose() : true);
  dialog.addEventListener('click', event => {
    // A click on the backdrop lands on the dialog itself: the inner block fills the dialog.
    if (event.target === dialog && canClose()) dialog.close();
  });
  for (const button of dialog.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => {
      if (canClose()) dialog.close();
    });
  }
  dialog.addEventListener('cancel', event => {
    if (!canClose()) event.preventDefault();
  });
  dialog.addEventListener('keydown', event => {
    // A key that the operator holds down repeats. A repeat must not press a button of the dialog.
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    options.onClose?.();
    const opener = openers.get(dialog) ?? null;
    const back = opener && opener.isConnected ? opener : options.fallbackFocus?.() ?? null;
    back?.focus();
  });
}

/**
 * Open the dialog as a modal. Focus goes back to `opener` when it closes.
 * @param {HTMLDialogElement} dialog
 * @param {HTMLElement | null} opener
 */
export function openModal(dialog, opener) {
  openers.set(dialog, opener);
  if (!dialog.open) dialog.showModal();
}

/**
 * Find a dialog of the page.
 * @param {string} id
 * @returns {HTMLDialogElement}
 */
export function dialogById(id) {
  const node = document.getElementById(id);
  if (!(node instanceof HTMLDialogElement)) throw new Error(`#${id} is not a dialog.`);
  return node;
}
