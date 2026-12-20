import React from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { flushSync } from 'react-dom';

import { FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { sheetMotionVars } from 'lib/animation';
import { isExtension } from 'lib/platform';

import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from './drawer';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

const mockIsIOS = jest.fn(() => false);
const capturedDisablePreventScroll: Array<boolean | undefined> = [];
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isExtension: jest.fn(() => false),
  isMobile: jest.fn(() => true),
  isIOS: () => mockIsIOS()
}));
jest.mock('vaul', () => {
  const actual = jest.requireActual('vaul');
  return {
    ...actual,
    Drawer: {
      ...actual.Drawer,
      Root: (props: Record<string, unknown>) => {
        capturedDisablePreventScroll.push(props.disablePreventScroll as boolean | undefined);
        return actual.Drawer.Root(props);
      }
    }
  };
});

// The real useMobileBackHandler over a recorded registry: every registration with its options and
// its own unregister spy, so a test sees which handler is live.
const mockRegistrations: { handler: () => boolean | void; options: unknown; unregister: jest.Mock }[] = [];
jest.mock('lib/mobile/back-handler', () => ({
  registerMobileBackHandler: (handler: () => boolean | void, options: unknown) => {
    const unregister = jest.fn();
    mockRegistrations.push({ handler, options, unregister });
    return unregister;
  }
}));
const liveBackHandlers = () => mockRegistrations.filter(r => r.unregister.mock.calls.length === 0);

describe('Drawer', () => {
  it('installs the sheet keyframes once the drawer is on screen', () => {
    document.getElementById('miden-sheet-keyframes')?.remove();
    render(
      <Drawer open onOpenChange={() => {}}>
        <DrawerContent>
          <DrawerTitle>Keyframes</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );
    expect(document.head.querySelectorAll('#miden-sheet-keyframes')).toHaveLength(1);
  });

  it('renders the open drawer through the local API and closes from the header button', () => {
    const onOpenChange = jest.fn();

    render(
      <Drawer open onOpenChange={onOpenChange}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Settings</DrawerTitle>
          </DrawerHeader>
          <div>Drawer body</div>
        </DrawerContent>
      </Drawer>
    );

    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByText('Drawer body')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('close'));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('inherits the root theme for a body-portaled Command dialog and keeps Compact as a sheet', () => {
    const picker = (value: 'command' | 'compact') => (
      <FlowPresentationProvider value={value}>
        <div data-testid="picker-host">
          <Drawer open>
            <DrawerContent>
              <DrawerTitle>Pick a token</DrawerTitle>
            </DrawerContent>
          </Drawer>
        </div>
      </FlowPresentationProvider>
    );
    const { rerender } = render(picker('compact'));
    const dialog = screen.getByRole('dialog', { name: 'Pick a token' });
    expect(screen.getByTestId('picker-host')).not.toContainElement(dialog);
    expect(dialog).not.toHaveAttribute('data-command-dialog');

    rerender(picker('command'));
    const commandDialog = screen.getByRole('dialog', { name: 'Pick a token' });
    expect(screen.getByTestId('picker-host')).not.toContainElement(commandDialog);
    expect(commandDialog).toHaveAttribute('data-command-dialog');
    expect(commandDialog).not.toHaveClass('dark');
  });

  describe('in Command', () => {
    const Anchored: React.FC<{
      presentation: 'command' | 'compact';
      onOpenChange?: (open: boolean) => void;
      dismissible?: boolean;
      children?: React.ReactNode;
    }> = ({ presentation, onOpenChange, dismissible, children }) => {
      const anchorRef = React.useRef<HTMLButtonElement>(null);
      return (
        <FlowPresentationProvider value={presentation}>
          <button ref={anchorRef}>Network</button>
          <Drawer open anchorRef={anchorRef} onOpenChange={onOpenChange} dismissible={dismissible} screenKey="net">
            <DrawerContent data-testid="net-panel">
              <DrawerHeader>
                <DrawerTitle>Select network</DrawerTitle>
              </DrawerHeader>
              <div>Ethereum</div>
              {children}
            </DrawerContent>
          </Drawer>
        </FlowPresentationProvider>
      );
    };

    it('opens an anchored drawer as a dropdown under its control, with no sheet or scrim', async () => {
      const Harness: React.FC = () => {
        const anchorRef = React.useRef<HTMLButtonElement>(null);
        const [open, setOpen] = React.useState(false);
        return (
          <FlowPresentationProvider value="command">
            <button ref={anchorRef} onClick={() => setOpen(true)}>
              Network
            </button>
            <Drawer open={open} anchorRef={anchorRef} onOpenChange={setOpen} screenKey="net">
              <DrawerContent data-testid="net-panel">
                <DrawerHeader>
                  <DrawerTitle>Select network</DrawerTitle>
                </DrawerHeader>
                <div>Ethereum</div>
              </DrawerContent>
            </Drawer>
          </FlowPresentationProvider>
        );
      };

      // The anchor ref is null until this closed render commits, so the drawer opens only afterwards.
      render(<Harness />);
      const anchor = screen.getByRole('button', { name: 'Network' });
      // jsdom's window is 1024x768 and its document client box is 0x0. A zero box makes flip and
      // shift pull a zero-size panel onto the 16px margin.
      const clientBox = (element: HTMLElement) => {
        Object.defineProperty(element, 'clientWidth', { configurable: true, get: () => 1024 });
        Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => 768 });
      };
      clientBox(document.documentElement);
      clientBox(document.body);
      const bounds = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement
      ) {
        return this === anchor ? new DOMRect(120, 40, 160, 40) : new DOMRect(0, 0, 0, 0);
      });
      try {
        fireEvent.click(anchor);
        const menu = screen.getByRole('dialog', { name: 'Select network' });
        // The panel's own rect is the zero mock, so the placement is the inline style: the button's
        // bottom plus the 8px anchor gap, and the button's left.
        await waitFor(() => {
          expect(menu.style.top).toBe('88px');
          expect(menu.style.left).toBe('120px');
        });
        expect(menu).toHaveAttribute('data-command-popover');
        expect(menu).not.toHaveClass('dark');
        expect(menu).toHaveAttribute('data-testid', 'net-panel');
        expect(menu).toHaveTextContent('Ethereum');
        expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
        expect(document.querySelector('[data-vaul-overlay]')).toBeNull();
        expect(screen.queryByLabelText('close')).toBeNull();
      } finally {
        bounds.mockRestore();
        Reflect.deleteProperty(document.documentElement, 'clientWidth');
        Reflect.deleteProperty(document.documentElement, 'clientHeight');
        Reflect.deleteProperty(document.body, 'clientWidth');
        Reflect.deleteProperty(document.body, 'clientHeight');
      }
    });

    it('keeps the anchored drawer a sheet in Compact', () => {
      render(<Anchored presentation="compact" />);
      expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull();
      expect(document.querySelector('[data-command-popover]')).toBeNull();
    });

    it('closes the dropdown on Escape, unless the drawer is not dismissible', () => {
      const onOpenChange = jest.fn();
      const { unmount } = render(<Anchored presentation="command" onOpenChange={onOpenChange} />);
      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Select network' }), { key: 'Escape' });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      unmount();

      const held = jest.fn();
      render(<Anchored presentation="command" onOpenChange={held} dismissible={false} />);
      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Select network' }), { key: 'Escape' });
      expect(held).not.toHaveBeenCalled();
    });

    it('keeps an outer dropdown open when Escape closes one opened from inside it', async () => {
      const outer = jest.fn();
      const Inner: React.FC = () => {
        const innerRef = React.useRef<HTMLButtonElement>(null);
        const [open, setOpen] = React.useState(false);
        return (
          <>
            <button ref={innerRef} onClick={() => setOpen(true)}>
              Inner anchor
            </button>
            <Drawer open={open} onOpenChange={setOpen} anchorRef={innerRef}>
              <DrawerContent>
                <DrawerTitle>Inner menu</DrawerTitle>
                <button>Base</button>
              </DrawerContent>
            </Drawer>
          </>
        );
      };
      render(
        <Anchored presentation="command" onOpenChange={outer}>
          <Inner />
        </Anchored>
      );
      fireEvent.click(screen.getByText('Inner anchor'));
      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Inner menu' }), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Inner menu' })).toBeNull());
      expect(outer).not.toHaveBeenCalled();
    });

    it('centres an unanchored drawer as a dialog in Command, and leaves it a bottom sheet in Compact', () => {
      const prompt = (value: 'command' | 'compact') => (
        <FlowPresentationProvider value={value}>
          <Drawer open>
            <DrawerContent>
              <DrawerTitle>Confirm</DrawerTitle>
            </DrawerContent>
          </Drawer>
        </FlowPresentationProvider>
      );
      const { rerender } = render(prompt('command'));
      expect(screen.getByRole('dialog', { name: 'Confirm' })).toHaveAttribute('data-command-dialog');
      rerender(prompt('compact'));
      expect(screen.getByRole('dialog', { name: 'Confirm' })).not.toHaveAttribute('data-command-dialog');
    });
  });

  it('stops taking pointer events once dismissed, so a tap during the close reaches what is underneath', () => {
    // The guard is asserted as an inline style, not a class: Radix sets inline pointer-events on both
    // layers, which only an inline style can outrank, and jsdom applies no Tailwind CSS.
    const { rerender } = render(
      <Drawer open onOpenChange={() => {}}>
        <DrawerContent forceMount>
          <DrawerHeader>
            <DrawerTitle>Pick a token</DrawerTitle>
          </DrawerHeader>
        </DrawerContent>
      </Drawer>
    );

    const openContent = screen.getByRole('dialog', { name: 'Pick a token' });
    expect(openContent.style.pointerEvents).not.toBe('none');

    rerender(
      <Drawer open={false} onOpenChange={() => {}}>
        <DrawerContent forceMount>
          <DrawerHeader>
            <DrawerTitle>Pick a token</DrawerTitle>
          </DrawerHeader>
        </DrawerContent>
      </Drawer>
    );

    const closingContent = screen.getByRole('dialog', { name: 'Pick a token' });
    expect(closingContent.style.pointerEvents).toBe('none');
    expect(closingContent.getAttribute('data-state')).toBe('closed');

    const overlay = document.querySelector('[data-vaul-overlay]') as HTMLElement | null;
    expect(overlay?.style.pointerEvents).toBe('none');
  });

  it('draws the header close as a bare ink X with a 44px hit area, no circle', () => {
    render(
      <Drawer open>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Settings</DrawerTitle>
          </DrawerHeader>
        </DrawerContent>
      </Drawer>
    );

    const close = screen.getByLabelText('close');
    expect(close).toHaveClass('h-11', 'w-11', 'text-ink');
    expect(close.className).not.toContain('bg-fill');
  });

  it('sizes a title in the header at the tab title and ends the header with the rule', () => {
    render(
      <Drawer open>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Address Book</DrawerTitle>
          </DrawerHeader>
        </DrawerContent>
      </Drawer>
    );

    const title = screen.getByRole('heading', { name: 'Address Book' });
    // The header's title slot overrides the title's own section size.
    expect(title.parentElement).toHaveClass('[&>[data-slot=drawer-title]]:text-title-tab');
    const header = title.closest('[data-slot="drawer-header"]')!;
    const rule = header.lastElementChild!;
    expect(rule).toHaveClass('h-1', 'rounded-full', 'bg-fill');
    expect(rule).toHaveAttribute('aria-hidden', 'true');
    // The rule is the header's only separator: no divider border on the header itself.
    expect(header.className).not.toMatch(/\bborder-b\b/);
  });

  it('renders a DrawerTitle outside the header at the section title, left-aligned, on the ink token', () => {
    // An AlertSheet's question: a title with no DrawerHeader around it keeps its own size.
    render(
      <Drawer open>
        <DrawerContent>
          <DrawerTitle>Settings</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );

    const title = screen.getByRole('heading', { name: 'Settings' });
    expect(title).toHaveClass('text-title-section');
    expect(title.className).toContain('text-left');
    expect(title.className).toContain('text-ink');
  });

  it('sets DrawerDescription under the header rule, in the muted caption heading at the page gutter', () => {
    render(
      <Drawer open>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>Settings</DrawerTitle>
          </DrawerHeader>
          <DrawerDescription>What this sheet is for.</DrawerDescription>
        </DrawerContent>
      </Drawer>
    );

    const description = screen.getByText('What this sheet is for.');
    expect(description).toHaveAttribute('data-slot', 'drawer-description');
    expect(description).toHaveClass('px-4', 'pb-2', 'text-caption-heading', 'text-muted');
    expect(description).not.toHaveClass('text-body-sm');
  });

  it('dims the page behind with one plain scrim token and no blur', () => {
    render(
      <Drawer open>
        <DrawerContent>
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    const overlay = document.querySelector('[data-vaul-overlay]')!;
    expect(overlay.className).toContain('bg-scrim');
    expect(overlay.className).not.toMatch(/backdrop-blur/);
    // One value in both themes: no `dark:` variant to override it.
    expect(overlay.className).not.toMatch(/\bdark:/);
  });

  it('runs the sheet and its backdrop on the tab-bar springs, on one timing', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="sheet">
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    for (const el of [screen.getByTestId('sheet'), document.querySelector('[data-vaul-overlay]')!]) {
      const style = (el as HTMLElement).style;
      for (const [name, value] of Object.entries(sheetMotionVars)) {
        expect(style.getPropertyValue(name)).toBe(value);
      }
    }
  });

  // The spring rule's !important duration and easing reach every property the sheet transitions,
  // and keyboard padding must snap (lib/mobile/keyboard-inset.ts).
  it('transitions only its transform, so the keyboard inset snaps', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="sheet">
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    const sheet = screen.getByTestId('sheet');
    expect(sheet).toHaveClass('transition-transform');
    expect(sheet.className).not.toContain('transition-[padding-bottom]');
  });

  it('keeps a sheet’s own inline style beside the motion variables', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="sheet" style={{ zIndex: 99 }}>
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    const sheet = screen.getByTestId('sheet');
    expect(sheet.style.zIndex).toBe('99');
    expect(sheet.style.getPropertyValue('--sheet-open-easing')).toBe(sheetMotionVars['--sheet-open-easing']);
  });

  it('puts the sheet on the page surface', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="sheet">
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    expect(screen.getByTestId('sheet').className).toContain('bg-page');
  });

  it('gives the sheet a 28px top radius', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="sheet">
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    expect(screen.getByTestId('sheet').className).toContain('rounded-t-[28px]');
  });

  it('renders a 36x5 handle on the fill-pressed token when shown', () => {
    render(
      <Drawer open>
        <DrawerContent hideHandle={false} data-testid="sheet">
          <div>Body</div>
        </DrawerContent>
      </Drawer>
    );

    const handle = screen.getByTestId('sheet').querySelector('[data-vaul-handle]');
    expect(handle).not.toBeNull();
    expect(handle!.className).toContain('w-9');
    expect(handle!.className).toContain('h-[5px]');
    expect(handle!.className).toContain('bg-fill-pressed');
  });

  /** Radix attaches its outside-press listener on the next tick. */
  const outsideListenerReady = () => act(() => new Promise(resolve => setTimeout(resolve, 0)));

  it('dismisses on Escape by default', () => {
    const onOpenChange = jest.fn();
    render(
      <Drawer open onOpenChange={onOpenChange}>
        <DrawerContent data-testid="sheet">
          <DrawerTitle>Settings</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );

    fireEvent.keyDown(screen.getByTestId('sheet'), { key: 'Escape' });

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('dismisses on a press outside by default', async () => {
    const onOpenChange = jest.fn();
    render(
      <Drawer open onOpenChange={onOpenChange}>
        <DrawerContent data-testid="sheet">
          <DrawerTitle>Settings</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );
    await outsideListenerReady();

    fireEvent.pointerDown(document.querySelector('[data-vaul-overlay]')!);

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('never closes itself when dismissible is false (the caller owns closing)', async () => {
    const onOpenChange = jest.fn();
    render(
      <Drawer open onOpenChange={onOpenChange} dismissible={false}>
        <DrawerContent data-testid="sheet">
          <DrawerTitle>Settings</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );

    await outsideListenerReady();
    fireEvent.keyDown(screen.getByTestId('sheet'), { key: 'Escape' });
    fireEvent.pointerDown(document.querySelector('[data-vaul-overlay]')!);

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('sheet')).toBeInTheDocument();
  });

  /** A full primary-button press. jsdom has no PointerEvent; a MouseEvent carries the button Radix defers on. */
  const press = (target: Element) => {
    fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    fireEvent.mouseDown(target);
    fireEvent(target, new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0 }));
    fireEvent.mouseUp(target);
    fireEvent.click(target);
  };

  // The swap screen's two pills share one picker: pick a token, then tap a pill before the sheet has slid away.
  describe.each([
    ['through its exit animation', false],
    ['by forceMount', true]
  ])('a sheet reopened by a press made during its own close, kept mounted %s', (_keptMounted, forceMount) => {
    const onOpenChange = jest.fn();

    function Picker() {
      const [open, setOpen] = React.useState(true);
      const change = (next: boolean) => {
        onOpenChange(next);
        setOpen(next);
      };
      return (
        <>
          {/* flushSync: a browser commits the reopen in the microtask checkpoint before Radix's document
              listener runs, where act() would commit it after both and the test would pass on the bug. */}
          <button type="button" onClick={() => flushSync(() => setOpen(true))}>
            Receive pill
          </button>
          <Drawer open={open} onOpenChange={change}>
            <DrawerContent forceMount={forceMount || undefined}>
              <DrawerTitle>Pick a token</DrawerTitle>
              <button type="button" onClick={() => change(false)}>
                SWPA
              </button>
            </DrawerContent>
          </Drawer>
        </>
      );
    }
    const sheet = () => screen.getByRole('dialog', { name: 'Pick a token', hidden: true });

    const reopenDuringClose = async () => {
      render(<Picker />);
      await outsideListenerReady();
      fireEvent.click(screen.getByText('SWPA'));
      // jsdom never ends the slide-out, so the closing sheet stays mounted as it does in a browser.
      expect(sheet().getAttribute('data-state')).toBe('closed');
      press(screen.getByText('Receive pill'));
    };

    it('stays open', async () => {
      await reopenDuringClose();

      expect(sheet().getAttribute('data-state')).toBe('open');
    });

    it('still closes on the next press outside', async () => {
      await reopenDuringClose();
      onOpenChange.mockClear();

      press(screen.getByText('Receive pill'));

      expect(sheet().getAttribute('data-state')).toBe('closed');
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it('closes an open sheet on a press outside while another sheet is closing', async () => {
    const onOpenChangeB = jest.fn();
    function Sheets() {
      const [openA, setOpenA] = React.useState(true);
      const [openB, setOpenB] = React.useState(false);
      return (
        <>
          <Drawer open={openA} onOpenChange={setOpenA}>
            <DrawerContent data-testid="sheet-a">
              <DrawerTitle>Sheet A</DrawerTitle>
              <button
                type="button"
                onClick={() => {
                  setOpenA(false);
                  setOpenB(true);
                }}
              >
                Next
              </button>
            </DrawerContent>
          </Drawer>
          <Drawer
            open={openB}
            onOpenChange={next => {
              onOpenChangeB(next);
              setOpenB(next);
            }}
          >
            <DrawerContent data-testid="sheet-b">
              <DrawerTitle>Sheet B</DrawerTitle>
            </DrawerContent>
          </Drawer>
        </>
      );
    }
    render(<Sheets />);
    await outsideListenerReady();
    fireEvent.click(screen.getByText('Next'));
    await outsideListenerReady();
    expect(screen.getByTestId('sheet-a').getAttribute('data-state')).toBe('closed');

    press(document.body);

    expect(screen.getByTestId('sheet-b').getAttribute('data-state')).toBe('closed');
    expect(onOpenChangeB).toHaveBeenCalledWith(false);
  });

  describe('body styles (extension background scale)', () => {
    let wrapper: HTMLDivElement;

    beforeEach(() => {
      jest.mocked(isExtension).mockReturnValue(true);
      wrapper = document.createElement('div');
      wrapper.setAttribute('data-vaul-drawer-wrapper', '');
      document.body.appendChild(wrapper);
    });

    afterEach(() => {
      // Unmount first: vaul's scale effect writes body styles on the way out too.
      cleanup();
      jest.mocked(isExtension).mockReturnValue(false);
      wrapper.remove();
      document.body.style.cssText = '';
    });

    it('scales the app behind the sheet and paints the body black by default', () => {
      render(
        <Drawer open>
          <DrawerContent>
            <DrawerTitle>Settings</DrawerTitle>
          </DrawerContent>
        </Drawer>
      );

      expect(wrapper.style.transform).toContain('scale(');
      expect(document.body.style.cssText).toContain('black');
    });

    it('does not paint the body black on open with noBodyStyles', () => {
      // Open only: vaul's scale cleanup still resets body.style.background 500ms after close,
      // noBodyStyles or not. What noBodyStyles protects for a sheet beneath is the Safari pin.
      render(
        <Drawer open noBodyStyles>
          <DrawerContent>
            <DrawerTitle>Settings</DrawerTitle>
          </DrawerContent>
        </Drawer>
      );

      expect(wrapper.style.transform).toContain('scale(');
      expect(document.body.style.cssText).not.toContain('black');
    });
  });
});

describe('Drawer mobile back', () => {
  const sheet = (props: Partial<React.ComponentProps<typeof Drawer>> = {}) => (
    <Drawer open={false} onOpenChange={jest.fn()} {...props}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Sheet</DrawerTitle>
        </DrawerHeader>
      </DrawerContent>
    </Drawer>
  );

  beforeEach(() => {
    mockRegistrations.length = 0;
  });

  it('registers nothing while closed, and closes the open sheet ahead of any page handler', () => {
    const onOpenChange = jest.fn();
    const view = render(sheet({ onOpenChange }));
    expect(liveBackHandlers()).toHaveLength(0);

    // The production shape: open and onOpenChange, no dismissible prop.
    view.rerender(sheet({ open: true, onOpenChange }));
    expect(liveBackHandlers()).toHaveLength(1);
    expect(liveBackHandlers()[0]!.options).toEqual({ overlay: true });
    expect(liveBackHandlers()[0]!.handler()).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    view.rerender(sheet({ onOpenChange }));
    expect(liveBackHandlers()).toHaveLength(0);
  });

  it('leaves back to the host for a sheet its host closes, and to the caller for a non-dismissible one', () => {
    render(sheet({ open: true, closeOnBack: false }));
    expect(liveBackHandlers()).toHaveLength(0);
    cleanup();

    render(sheet({ open: true, dismissible: false }));
    expect(liveBackHandlers()).toHaveLength(0);
  });
});

describe('Drawer iOS scroll lock prop', () => {
  it('leaves disablePreventScroll unset so vaul keeps its default true on every platform', () => {
    capturedDisablePreventScroll.length = 0;
    mockIsIOS.mockReturnValue(true);
    const view = render(
      <Drawer open onOpenChange={() => {}}>
        <DrawerContent>
          <DrawerTitle>iOS</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );
    mockIsIOS.mockReturnValue(false);
    view.rerender(
      <Drawer open onOpenChange={() => {}}>
        <DrawerContent>
          <DrawerTitle>Non-iOS</DrawerTitle>
        </DrawerContent>
      </Drawer>
    );
    mockIsIOS.mockReturnValue(false);
    expect(capturedDisablePreventScroll).toEqual([undefined, undefined]);
  });
});
