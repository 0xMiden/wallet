import React, { useRef } from 'react';

import { render, screen, waitFor } from '@testing-library/react';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';

import { Popover } from './Popover';

jest.mock('lib/woozie', () => ({ useLocation: () => ({ pathname: '/bridge', hash: '' }) }));
jest.mock('lib/mobile/back-handler', () => ({ registerMobileBackHandler: () => jest.fn() }));

const VIEWPORT = { width: 1280, height: 900 };
/** A token list taller than either side of the anchor. */
const CONTENT_HEIGHT = 640;

function Harness({ anchorTop }: { anchorTop: number }) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <FlowPresentationProvider value="command">
      <button ref={anchorRef} type="button" data-top={anchorTop}>
        token
      </button>
      <Popover
        open
        onClose={() => undefined}
        anchorRef={anchorRef}
        align="start"
        aria-label="tokens"
        data-testid="menu"
      >
        <p>rows</p>
      </Popover>
    </FlowPresentationProvider>
  );
}

const panelTop = () => parseFloat(screen.getByTestId('menu').style.top);

describe('Popover placement in Command (#2439)', () => {
  beforeEach(() => {
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: VIEWPORT.width });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: VIEWPORT.height });
    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = Number(this.dataset.top ?? 0);
      const height = this.dataset.top === undefined ? 0 : 44;
      return { top, bottom: top + height, left: 300, right: 400, width: 100, height, x: 300, y: top } as DOMRect;
    });
    // The panel's laid-out height: its content, capped by the max-height placement gives it.
    jest.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid !== 'menu') return 0;
      const cap = parseFloat(this.style.maxHeight);
      return Number.isFinite(cap) ? Math.min(CONTENT_HEIGHT, cap) : CONTENT_HEIGHT;
    });
    jest.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'menu' ? 352 : 0;
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('opens below the control when a usable list fits there, even with more room above', async () => {
    // 900 - 16 margin - 8 gap - 484 = 392px below, 444px above.
    render(<Harness anchorTop={440} />);
    await waitFor(() => expect(panelTop()).toBe(440 + 44 + 8));
    expect(parseFloat(screen.getByTestId('menu').style.maxHeight)).toBe(392);
  });

  it('opens above only when the room below is too small for a usable list', async () => {
    render(<Harness anchorTop={760} />);
    await waitFor(() => expect(panelTop()).toBeLessThan(760));
  });
});
