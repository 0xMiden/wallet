import type { TestInfo } from '@playwright/test';

import { HarnessFault } from './dapp-cells';
import type { CommandServer, CommandResult } from './dapp-command-server';
import type { MobileSurface, NativeKeyboardControls, NativeKeyboardLayout, NativeRect } from './dapp-mobile-device';

const INPUT_LABEL = 'Keyboard input';
const INPUT_VALUE = 'Native typing 1837';
const KEYBOARD_STABILITY_MS = 1_000;
const KEYBOARD_WAIT_ATTEMPTS = 12;
const PAGE_STATE_TIMEOUT_MS = 15_000;
const TYPED_VALUE_WAIT_MS = 30_000;
const IOS_KEY_DELIVERY_WAIT_MS = 12_000;
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type NativeKeyboardDevice = NativeKeyboardControls;
type PageCommandSender = Pick<CommandServer, 'send'>;
type ScreenshotWallet = { screenshot(options: { path: string }): Promise<void> };

export interface NativeKeyboardJourneyInput {
  surface: MobileSurface;
  device: NativeKeyboardDevice;
  page: PageCommandSender;
  wallet: ScreenshotWallet;
  testInfo: Pick<TestInfo, 'outputPath' | 'attach'>;
}

const hasArea = (frame: NativeRect | null): frame is NativeRect =>
  frame !== null && frame.width > 0 && frame.height > 0;

const sameRect = (a: NativeRect | null, b: NativeRect | null): boolean =>
  a !== null && b !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function fieldInsideWebView(field: NativeRect, webView: NativeRect): boolean {
  return (
    field.x >= webView.x &&
    field.y >= webView.y &&
    field.x + field.width <= webView.x + webView.width &&
    field.y + field.height <= webView.y + webView.height
  );
}

function assertFieldAboveKeyboard(layout: NativeKeyboardLayout): void {
  const { fieldFrame: field, webViewFrame: webView, keyboardTop } = layout;
  if (!hasArea(field) || webView === null || keyboardTop === null) {
    throw new HarnessFault(`native keyboard geometry is incomplete: ${JSON.stringify(layout)}`);
  }
  if (!fieldInsideWebView(field, webView) || field.y + field.height > keyboardTop) {
    throw new HarnessFault(`the focused input is not fully visible above the keyboard: ${JSON.stringify(layout)}`);
  }
}

function formState(result: CommandResult): {
  activeField: unknown;
  inputValue: unknown;
  viewport: unknown;
  visibility: unknown;
} {
  if (result.status !== 'ok') {
    throw new HarnessFault(
      result.status === 'error'
        ? `the dApp page state command failed: ${result.error.name}: ${result.error.message}`
        : 'the dApp page state command timed out'
    );
  }
  const value = result.value;
  const form = typeof value === 'object' && value !== null ? Reflect.get(value, 'form') : undefined;
  const viewport = typeof value === 'object' && value !== null ? Reflect.get(value, 'viewport') : undefined;
  return {
    activeField: typeof form === 'object' && form !== null ? Reflect.get(form, 'activeField') : undefined,
    inputValue: typeof form === 'object' && form !== null ? Reflect.get(form, 'inputValue') : undefined,
    viewport,
    visibility: typeof value === 'object' && value !== null ? Reflect.get(value, 'visibility') : undefined
  };
}

/**
 * The Android in-app browser covers the dApp until it fences a paint at the WebView's new size, so each keyboard
 * resize hides the field from accessibility for a moment. The wait is bounded: a cover that stays is a failure.
 * `hiddenReason` makes a hidden keyboard fail at once instead of being waited for.
 */
async function waitForExposedField(
  { device, page, surface }: NativeKeyboardJourneyInput,
  hiddenReason?: string
): Promise<NativeKeyboardLayout> {
  let latest: NativeKeyboardLayout | undefined;
  let hiddenReactivationAvailable = surface === 'ios' && hiddenReason === undefined;
  let visibleReactivationsRemaining = surface === 'ios' && hiddenReason === undefined ? 2 : 0;
  let previousFieldFrame: NativeRect | null = null;
  let activeField: unknown;
  for (let attempt = 0; attempt < KEYBOARD_WAIT_ATTEMPTS; attempt += 1) {
    latest = await device.keyboardLayout('A', INPUT_LABEL);
    if (!latest.keyboardVisible && hiddenReason !== undefined) {
      throw new HarnessFault(`${hiddenReason}: ${JSON.stringify(latest)}`);
    }
    if (latest.keyboardVisible && latest.fieldFrame !== null) {
      assertFieldAboveKeyboard(latest);
      if (surface === 'android') return latest;
    }
    if (
      surface === 'ios' &&
      hasArea(latest.fieldFrame) &&
      hasArea(latest.webViewFrame) &&
      fieldInsideWebView(latest.fieldFrame, latest.webViewFrame) &&
      (latest.keyboardVisible || (hiddenReactivationAvailable && attempt > 0 && attempt < KEYBOARD_WAIT_ATTEMPTS - 1))
    ) {
      const state = await page.send('A', 'one', '__state', {}, PAGE_STATE_TIMEOUT_MS);
      if (state.status === 'ok') {
        const form = formState(state);
        activeField = form.activeField;
        if (form.visibility === 'visible' && activeField === INPUT_LABEL && latest.keyboardVisible) return latest;
        if (activeField !== INPUT_LABEL && form.visibility === 'visible') {
          if (!latest.keyboardVisible && hiddenReactivationAvailable) {
            // A native tap can land on the adjacent field before WebKit settles the viewport.
            hiddenReactivationAvailable = false;
            await device.tapAccessibilityLabel('A', INPUT_LABEL);
          } else if (
            latest.keyboardVisible &&
            visibleReactivationsRemaining > 0 &&
            attempt < KEYBOARD_WAIT_ATTEMPTS - 1 &&
            (visibleReactivationsRemaining === 2 ||
              (attempt >= 2 && (sameRect(latest.fieldFrame, previousFieldFrame) || attempt >= 4)))
          ) {
            visibleReactivationsRemaining -= 1;
            await device.tapAccessibilityLabel('A', INPUT_LABEL);
          }
        }
      }
      if (!latest.keyboardVisible) hiddenReactivationAvailable = false;
    }
    previousFieldFrame = latest.fieldFrame;
    await sleep(250);
  }
  if (latest?.fieldFrame === null) {
    throw new HarnessFault(`native accessibility did not expose the ${INPUT_LABEL} field: ${JSON.stringify(latest)}`);
  }
  if (latest?.keyboardVisible) {
    throw new HarnessFault(
      `the dApp input did not own keyboard focus: ${JSON.stringify({ activeField, expectedField: INPUT_LABEL })}`
    );
  }
  throw new HarnessFault(`the keyboard did not become visible: ${JSON.stringify(latest)}`);
}

async function waitForTypedValue(
  page: PageCommandSender,
  expectedValue = INPUT_VALUE,
  timeoutMs = TYPED_VALUE_WAIT_MS,
  previousValue?: string
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = formState(await page.send('A', 'one', '__state', {}, PAGE_STATE_TIMEOUT_MS));
    if (state.activeField === INPUT_LABEL && state.inputValue === expectedValue) return true;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      if (previousValue !== undefined && state.activeField === INPUT_LABEL && state.inputValue === previousValue) {
        return false;
      }
      throw new HarnessFault(
        `native typing did not reach the focused dApp input: ${JSON.stringify({ ...state, expectedValue })}`
      );
    }
    await sleep(Math.min(500, remainingMs));
  }
}

async function waitForKeyboardDismissed(device: NativeKeyboardDevice): Promise<NativeKeyboardLayout> {
  let latest: NativeKeyboardLayout | undefined;
  for (let attempt = 0; attempt < KEYBOARD_WAIT_ATTEMPTS; attempt += 1) {
    latest = await device.keyboardLayout('A', INPUT_LABEL);
    // An unreadable or empty tree also reports no keyboard, so a complete read is what proves the dismissal.
    if (!latest.keyboardVisible && hasArea(latest.webViewFrame) && hasArea(latest.fieldFrame)) return latest;
    await sleep(250);
  }
  throw new HarnessFault(
    `the keyboard was not confirmed dismissed by a complete read after dismissal: ${JSON.stringify(latest)}`
  );
}

async function attachFailureScreenshot(input: NativeKeyboardJourneyInput): Promise<string | null> {
  const screenshotPath = input.testInfo.outputPath(`dapp-keyboard-${input.surface}-failure.png`);
  try {
    await input.wallet.screenshot({ path: screenshotPath });
    await input.testInfo.attach(`dApp keyboard ${input.surface} failure`, {
      path: screenshotPath,
      contentType: 'image/png'
    });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function runNativeKeyboardJourney(input: NativeKeyboardJourneyInput): Promise<void> {
  let tapped = false;
  let dismissed = false;
  let latest: NativeKeyboardLayout | undefined;
  try {
    await input.device.tapAccessibilityLabel('A', INPUT_LABEL);
    tapped = true;
    latest = await waitForExposedField(input);
    await sleep(KEYBOARD_STABILITY_MS);
    latest = await waitForExposedField(input, 'the keyboard did not remain visible during the stability wait');

    if (input.surface === 'ios') {
      // The HID command can return before WebKit delivers the key to the field.
      let deliveredPrefix = '';
      await input.device.typeText('A', INPUT_VALUE, async (prefix, options) => {
        const timeoutMs = options?.immediate === true ? 0 : IOS_KEY_DELIVERY_WAIT_MS;
        const delivered = await waitForTypedValue(input.page, prefix, timeoutMs, deliveredPrefix);
        if (delivered) deliveredPrefix = prefix;
        return delivered;
      });
    } else {
      await input.device.typeText('A', INPUT_VALUE);
    }
    await waitForTypedValue(input.page);
    latest = await waitForExposedField(input, 'the keyboard became hidden while typing');

    const focusedPath = input.testInfo.outputPath(`dapp-keyboard-${input.surface}-focused.png`);
    await input.wallet.screenshot({ path: focusedPath });
    await input.testInfo.attach(`dApp keyboard ${input.surface} focused`, {
      path: focusedPath,
      contentType: 'image/png'
    });

    await input.device.dismissKeyboard('A');
    latest = await waitForKeyboardDismissed(input.device);
    dismissed = true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const screenshotError = await attachFailureScreenshot(input);
    if (tapped && !dismissed) await input.device.dismissKeyboard('A').catch(() => undefined);
    const diagnostics = latest === undefined ? '' : ` Native layout: ${JSON.stringify(latest)}.`;
    const screenshot = screenshotError === null ? '' : ` Screenshot capture failed: ${screenshotError}.`;
    throw new HarnessFault(`native keyboard journey failed on ${input.surface}: ${reason}.${diagnostics}${screenshot}`);
  }
}
