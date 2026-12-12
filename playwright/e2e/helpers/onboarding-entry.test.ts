import type { BrowserContext, Page } from '@playwright/test';

import { IMPORTED_WALLET_PASSWORD, importWallet } from './import-wallet';
import { openImportTypeScreen } from './onboarding-entry';

jest.mock('@playwright/test', () => ({
  expect: () => ({ toHaveURL: async () => {}, toBeVisible: async () => {} })
}));
jest.mock('./onboarding-confirmation', () => ({ passImportConfirmation: jest.fn() }));
jest.mock('./telemetry-consent', () => ({ dismissTelemetryConsent: jest.fn() }));

type Welcome = 'invite-only' | 'test-network' | 'invite-only before 1.17.10';

function fakePage(welcome: Welcome) {
  const clicks: string[] = [];
  const visible = new Set([
    'onboarding-welcome',
    welcome === 'invite-only before 1.17.10' ? 'onboarding-no-code' : '#import-link'
  ]);
  type Fake = { ids: string[] };
  function locator(...ids: string[]): Fake {
    const self = {
      ids,
      waitFor: async () => {
        if (!ids.some(id => visible.has(id))) throw new Error(`${ids.join(' or ')} not visible`);
      },
      isVisible: async () => ids.some(id => visible.has(id)),
      or: (other: Fake) => locator(...ids, ...other.ids),
      first: () => self,
      click: async () => {
        const id = ids[0] ?? '';
        if (!visible.has(id)) throw new Error(`${id} not visible`);
        clicks.push(id);
        if (id === '#import-link')
          visible.add(welcome === 'test-network' ? 'onboarding-network-notice-acknowledge' : 'import-select-type');
        if (id === 'onboarding-no-code') visible.add('no-code-sheet-recover');
        if (id === 'no-code-sheet-recover') visible.add('import-select-type');
        if (id === 'onboarding-network-notice-acknowledge') {
          visible.delete('onboarding-network-notice-acknowledge');
          visible.add('import-select-type');
        }
      }
    };
    return self;
  }
  return { clicks, visible, page: { getByTestId: locator, locator } as unknown as Page };
}

it('opens recovery from invite-only Welcome without a network notice', async () => {
  const { clicks, page } = fakePage('invite-only');
  await openImportTypeScreen(page);
  expect(clicks).toEqual(['#import-link']);
});

it('keeps the existing test-network recovery and explicit notice acknowledgement', async () => {
  const { clicks, page } = fakePage('test-network');
  await openImportTypeScreen(page);
  expect(clicks).toEqual(['#import-link', 'onboarding-network-notice-acknowledge']);
});

it('recovers through the no-code sheet on a release whose Welcome shows only the code options', async () => {
  const { clicks, page } = fakePage('invite-only before 1.17.10');
  await openImportTypeScreen(page);
  expect(clicks).toEqual(['onboarding-no-code', 'no-code-sheet-recover']);
});

function importPage(close: jest.Mock, fill: jest.Mock) {
  const { page, visible } = fakePage('invite-only');
  visible.add('import-type-seed-phrase');
  visible.add('import-seed-phrase');
  visible.add('import-recovery-method');
  visible.add('reused-phrase-acknowledge');
  const paste = jest.fn().mockResolvedValue(undefined);
  const fills: [selector: string, value: string][] = [];
  const fillFor = (selector: string) => (value: string) => {
    fills.push([selector, value]);
    return fill(value);
  };
  const baseLocator = page.locator;
  const contextClose = jest.fn();
  const otherPage = { close: jest.fn() };
  Object.assign(page, {
    goto: jest.fn(),
    locator: (selector: string) =>
      selector.startsWith('#seed-phrase-input-')
        ? {
            waitFor: jest.fn(),
            evaluate: (callback: unknown, value: string) => paste(selector, callback, value),
            fill: fillFor(selector)
          }
        : selector.startsWith('input[placeholder')
          ? { first: () => ({ fill: fillFor(selector) }) }
          : baseLocator(selector),
    getByRole: () => ({ click: jest.fn() }),
    getByText: () => ({ click: jest.fn() }),
    close
  });
  return {
    context: {
      newPage: jest.fn().mockResolvedValue(page),
      pages: () => [otherPage, page],
      close: contextClose
    } as unknown as BrowserContext,
    paste,
    fills,
    contextClose,
    otherPage
  };
}

it('closes only the import page when recovery fails after paste', async () => {
  const importError = new Error('import-step-failed');
  const cleanupError = new Error('close-failed');
  const dummy = ['dummy-word-one', 'dummy-word-two'];

  for (const close of [jest.fn().mockResolvedValue(undefined), jest.fn().mockRejectedValue(cleanupError)]) {
    const fill = jest.fn().mockRejectedValue(importError);
    const { context, paste, contextClose, otherPage } = importPage(close, fill);

    await expect(importWallet(context, 'test-extension', dummy)).rejects.toBe(importError);
    expect(paste).toHaveBeenCalledWith('#seed-phrase-input-0', expect.any(Function), dummy.join(' '));
    expect(fill.mock.calls).toEqual([[IMPORTED_WALLET_PASSWORD]]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(contextClose).not.toHaveBeenCalled();
    expect(otherPage.close).not.toHaveBeenCalled();
  }
});

it('pastes all recovery words in order and fills only the password fields', async () => {
  const dummy = Array.from({ length: 12 }, (_, index) => `dummyword${index + 1}`);
  const { context, fills, paste } = importPage(jest.fn(), jest.fn().mockResolvedValue(undefined));

  const firstInput = document.createElement('input');
  firstInput.id = 'seed-phrase-input-0';
  const onPaste = jest.fn<void, [ClipboardEvent]>();
  firstInput.addEventListener('paste', onPaste);
  paste.mockImplementationOnce((_selector, callback: (input: HTMLInputElement, phrase: string) => void, phrase) =>
    callback(firstInput, phrase)
  );

  const clipboardGlobals = {
    DataTransfer: class {
      private readonly data = new Map<string, string>();

      get types() {
        return Array.from(this.data.keys());
      }

      setData(type: string, value: string) {
        this.data.set(type, value);
      }

      getData(type: string) {
        return this.data.get(type) ?? '';
      }
    },
    ClipboardEvent: class extends Event {
      readonly clipboardData: ClipboardEventInit['clipboardData'];

      constructor(type: string, init: ClipboardEventInit) {
        super(type, init);
        this.clipboardData = init.clipboardData;
      }
    }
  };
  const installed = Object.entries(clipboardGlobals).filter(([name]) => !Reflect.has(globalThis, name));
  for (const [name, value] of installed) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  try {
    await importWallet(context, 'test-extension', dummy);
  } finally {
    for (const [name] of installed) Reflect.deleteProperty(globalThis, name);
  }

  expect(fills).toEqual([
    ['input[placeholder="Enter password"]', IMPORTED_WALLET_PASSWORD],
    ['input[placeholder="Enter password again"]', IMPORTED_WALLET_PASSWORD]
  ]);
  expect(paste).toHaveBeenCalledTimes(1);
  expect(paste).toHaveBeenCalledWith('#seed-phrase-input-0', expect.any(Function), dummy.join(' '));
  expect(onPaste).toHaveBeenCalledTimes(1);
  const event = onPaste.mock.calls[0]?.[0];
  expect(event?.target).toBe(firstInput);
  expect(Array.from(event?.clipboardData?.types ?? [])).toEqual(['text/plain']);
  expect(event?.clipboardData?.getData('text/plain')).toBe(dummy.join(' '));
});

it('reports an import page close failure after onboarding succeeds', async () => {
  const cleanupError = new Error('close-failed');
  const close = jest.fn().mockRejectedValue(cleanupError);
  const { context } = importPage(close, jest.fn().mockResolvedValue(undefined));

  await expect(importWallet(context, 'test-extension', ['dummy-word'])).rejects.toBe(cleanupError);
  expect(close).toHaveBeenCalledTimes(1);
});
