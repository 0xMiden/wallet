import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { IconName } from 'app/icons/v2';
import { durations, easings, reducedMotionTransition } from 'lib/animation';
import { navigate } from 'lib/woozie';

import TabHeaderDefault, { TabHeader, TabHeaderAction } from './TabHeader';

// TabHeader no longer navigates anywhere — the settings gear moved to the
// bottom nav. The spy stays so the regression tests below can prove the header
// never routes on its own.
jest.mock('lib/woozie', () => ({
  navigate: jest.fn()
}));

const mockNavigate = navigate as jest.Mock;

// SearchInput (rendered once `search.open` is true) reads `t('clear')` for its
// clear button — stub react-i18next so that doesn't warn about a missing
// instance, same as every other test that renders it.
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// `AnimatePresence` renders its children directly (no deferred-exit bookkeeping
// to await — jsdom has no real paint/animation-frame clock to drive that
// against). `motion.*` becomes the plain tag it wraps, forwarding a ref and
// every DOM prop, while capturing the animation-only props (`initial`,
// `animate`, `exit`, `transition`) into `motionCaptures` keyed by the
// element's own `data-testid` so a test can inspect what TabHeader asked for
// without a real animation clock. Same shape as the `framer-motion` mock in
// `src/components/Navigator.test.tsx`.
const motionCaptures: Record<
  string,
  { initial?: unknown; animate?: unknown; exit?: unknown; transition?: unknown; onAnimationComplete?: () => void }
> = {};
let mockReduceMotion = false;
let mockMobile = false;
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isMobile: () => mockMobile }));

jest.mock('framer-motion', () => {
  const react = require('react');
  return {
    AnimatePresence: ({ children }: { children?: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    motion: new Proxy(
      {},
      {
        get: (_target: unknown, tag: string) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          react.forwardRef(
            ({ children, initial, animate, exit, transition, onAnimationComplete, ...rest }: any, ref: unknown) => {
              const key = rest['data-testid'] ?? tag;
              motionCaptures[key] = { initial, animate, exit, transition, onAnimationComplete };
              return react.createElement(tag, { ...rest, ref }, children);
            }
          )
      }
    ),
    useReducedMotion: () => mockReduceMotion
  };
});

beforeEach(() => {
  for (const key of Object.keys(motionCaptures)) delete motionCaptures[key];
  mockReduceMotion = false;
  mockMobile = false;
});

describe('TabHeader — exports', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('exposes the same component as the default and named export', () => {
    expect(TabHeaderDefault).toBe(TabHeader);
  });
});

describe('TabHeader — structure & title', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders the title inside a single h1 heading with the heading typography classes', () => {
    render(<TabHeader title="Activity" />);

    const heading = screen.getByRole('heading', { level: 1, name: 'Activity' });
    expect(heading.tagName).toBe('H1');
    expect(heading.textContent).toBe('Activity');
    expect(heading).toHaveClass('text-title-tab', 'text-ink');
    expect(heading.className).toContain('text-ink');
    expect(heading.className).not.toContain('dark:text-pure-white');
  });

  it('renders the outer element as a <header> with the shared layout classes', () => {
    const { container } = render(<TabHeader title="Explore" />);

    const header = container.querySelector('header');
    expect(header).not.toBeNull();
    expect(header!.className).toContain('shrink-0');
    expect(header!.className).toContain('flex');
    expect(header!.className).toContain('items-center');
    expect(header!.className).toContain('justify-between');
  });

  it('reflects whatever title string it is given', () => {
    render(<TabHeader title="A Very Custom Title" />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('A Very Custom Title');
  });
});

describe('TabHeader — no built-in settings affordance', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders no buttons at all when no actions are supplied', () => {
    // Settings is a bottom-nav destination now; a gear here would duplicate it
    // on exactly the screens (Activity, Explore) that show that tab.
    render(<TabHeader title="Activity" />);

    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('renders no settings-labelled control', () => {
    render(<TabHeader title="Activity" />);

    expect(screen.queryByRole('button', { name: /settings/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /settings/i })).toBeNull();
  });

  it('omits the actions container entirely when actions is undefined', () => {
    const { container } = render(<TabHeader title="Activity" />);

    // Only the title's slot remains inside the header — no empty flex row left behind.
    const header = container.querySelector('header')!;
    expect(header.children).toHaveLength(1);
    expect(header.children[0]).toBe(screen.getByRole('heading', { level: 1 }).parentElement);
  });

  it('never navigates on render', () => {
    render(<TabHeader title="Activity" />);

    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('TabHeader — actions slot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders a caller-supplied action', () => {
    render(
      <TabHeader
        title="Activity"
        actions={
          <button type="button" data-testid="extra-action">
            Extra
          </button>
        }
      />
    );

    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByTestId('extra-action')).toBeTruthy();
  });

  it('accepts multiple action nodes', () => {
    render(
      <TabHeader
        title="Activity"
        actions={
          <>
            <button type="button">One</button>
            <button type="button">Two</button>
          </>
        }
      />
    );

    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'One' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Two' })).toBeTruthy();
  });

  it('wraps actions in the spaced flex container', () => {
    const { container } = render(
      <TabHeader
        title="Activity"
        actions={
          <button type="button" data-testid="extra-action">
            Extra
          </button>
        }
      />
    );

    const header = container.querySelector('header')!;
    const wrapper = header.children[1]!;
    expect(wrapper.className).toContain('flex');
    expect(wrapper.className).toContain('items-center');
    expect(wrapper.className).toContain('gap-2');
    expect(wrapper.contains(screen.getByTestId('extra-action'))).toBe(true);
  });

  it('clicking a caller-supplied action runs only that handler and does not navigate', () => {
    const onExtra = jest.fn();
    render(
      <TabHeader
        title="Activity"
        actions={
          <button type="button" data-testid="extra-action" onClick={onExtra}>
            Extra
          </button>
        }
      />
    );

    fireEvent.click(screen.getByTestId('extra-action'));

    expect(onExtra).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('TabHeaderAction', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders a 24px icon on the app's 44px fill circle, flat, inside the 56px row", () => {
    render(<TabHeaderAction label="Search" icon={IconName.Search} onClick={jest.fn()} />);

    const button = screen.getByRole('button', { name: 'Search' });
    // The 44px `filled` circle, the same size and fill as `back`, with this glyph remaining ink.
    expect(button.className).toContain('w-11');
    expect(button.className).toContain('h-11');
    expect(button.className).toContain('bg-fill');
    expect(button.className).toContain('rounded-full');
    // Flat: the raised bubble means "selected" now, and a plain action must not claim it.
    expect(button.className).not.toMatch(/shadow-raised|bg-raised/);
    // No negative margin: a visible circle sits inside the page margin, unlike the bare glyph.
    expect(button.className).not.toMatch(/-mx-/);

    const icon = button.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('class')).toContain('w-6');
    expect(icon!.getAttribute('class')).toContain('h-6');
  });

  it('is an ink glyph on fill by default and fills with the accent when active', () => {
    const { rerender } = render(<TabHeaderAction label="Search" icon={IconName.Search} onClick={jest.fn()} />);

    expect(screen.getByRole('button', { name: 'Search' }).className).toContain('text-ink');

    rerender(<TabHeaderAction label="Search" icon={IconName.Search} active onClick={jest.fn()} />);

    // The held state is the selected pill's pair: white on `accent`, legal at 3:1 for a glyph.
    const button = screen.getByRole('button', { name: 'Search' });
    expect(button.className).toContain('bg-accent-primary');
    expect(button.className).toContain('text-pure-white');
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps its accessible label and fires the click + haptic handler', () => {
    const onClick = jest.fn();
    render(<TabHeaderAction label="Search" icon={IconName.Search} onClick={onClick} />);

    const button = screen.getByRole('button', { name: 'Search' });
    expect(button.getAttribute('aria-label')).toBe('Search');

    fireEvent.click(button);

    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('TabHeader — search swap animation', () => {
  const search = {
    open: true,
    value: '',
    onChange: jest.fn(),
    onToggle: jest.fn(),
    toggleLabel: 'Search activity',
    placeholder: 'Search'
  };

  it('keeps the header at its fixed height whichever side is showing', () => {
    const { container, rerender } = render(<TabHeader title="Activity" />);
    const closed = container.querySelector('header')!.className;

    rerender(<TabHeader title="Activity" search={search} />);
    const open = container.querySelector('header')!.className;

    // Byte-identical, so the row cannot be one height closed and another open.
    expect(open).toBe(closed);
    expect(open).toContain('h-14');
  });

  it('gives the title and the search one 44px slot, and the row no padding to grow by', () => {
    const { container, rerender } = render(<TabHeader title="Activity" />);

    // No vertical padding: in a column flex parent a padded row's automatic minimum size is its
    // content's, so the 44px icon action used to push the row past its own height. With none, the
    // row's height is the only thing that sets the row's height.
    const header = container.querySelector('header')!;
    expect(header.className).not.toMatch(/\b(py|pt|pb)-/);
    const slot = screen.getByTestId('tab-header-title').parentElement!;
    expect(slot).toHaveClass('relative', 'h-11');
    expect(screen.getByTestId('tab-header-title')).toHaveClass('absolute', 'inset-y-1');

    rerender(<TabHeader title="Activity" search={search} />);
    expect(screen.getByTestId('tab-header-search').parentElement).toBe(slot);
    expect(screen.getByTestId('tab-header-search')).toHaveClass('absolute', 'inset-y-0');
  });

  it('opens the search field under the title, which stays mounted but hidden, and closes it again', () => {
    const { rerender } = render(<TabHeader title="Activity" search={{ ...search, open: false }} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeInTheDocument();
    expect(screen.queryByTestId('tab-header-search')).toBeNull();

    rerender(<TabHeader title="Activity" search={{ ...search, open: true }} />);
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.getByTestId('tab-header-title')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('tab-header-search')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Search')).toBeInTheDocument();

    rerender(<TabHeader title="Activity" search={{ ...search, open: false }} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeInTheDocument();
    expect(screen.queryByTestId('tab-header-search')).toBeNull();
  });

  it('passes submit, Escape, the URL keyboard and a test id through to the field', () => {
    const onSubmit = jest.fn();
    const onEscape = jest.fn();
    render(
      <TabHeader
        title="Explore"
        search={{ ...search, value: 'miden.xyz', onSubmit, onEscape, inputMode: 'url', 'data-testid': 'field' }}
      />
    );
    const input = screen.getByTestId('field');
    expect(input).toHaveAttribute('inputmode', 'url');
    expect(input).toHaveAttribute('enterkeyhint', 'go');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('forwards a test id to a header action', () => {
    render(
      <TabHeader
        title="Explore"
        actions={<TabHeaderAction label="Search" icon={IconName.Search} onClick={jest.fn()} data-testid="toggle" />}
      />
    );
    expect(screen.getByTestId('toggle')).toHaveAccessibleName('Search');
  });

  it('still autofocuses the search field when it opens', () => {
    render(<TabHeader title="Activity" search={search} />);

    expect(screen.getByPlaceholderText('Search')).toHaveFocus();
  });

  it('on a phone raises the keyboard once the field has arrived', () => {
    mockMobile = true;
    render(<TabHeader title="Activity" search={search} />);
    expect(screen.getByPlaceholderText('Search')).not.toHaveFocus();
    act(() => motionCaptures['tab-header-search']!.onAnimationComplete?.());
    // Read again: this file's motion mock is a new component on every render.
    expect(screen.getByPlaceholderText('Search')).toHaveFocus();
  });

  it('opens the button into the field: the pill slides across, and the input only fades in where it sits', () => {
    render(<TabHeader title="Activity" search={search} />);

    expect(screen.getByTestId('tab-header-search-pill').style.transform).toBe('translateX(0px)');

    // A focused field that starts off to one side makes the browser scroll its container to it.
    const field = motionCaptures['tab-header-search']!;
    expect(field.initial).toEqual({ opacity: 0 });
    expect(field.animate).toEqual({ opacity: 1 });
    expect(field.exit).toEqual({
      opacity: 0,
      transition: { duration: durations.exit, ease: easings.easeOutCubic }
    });

    expect(motionCaptures['tab-header-title']!.animate).toEqual({ opacity: 0, transform: 'translateX(-12px)' });
  });

  describe('the pill on its way across', () => {
    const played: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    beforeEach(() => {
      played.length = 0;
      // The pill is drawn 300px further right while it is the button.
      jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        const closed = this instanceof HTMLElement && this.style.transform.includes('100%');
        return new DOMRect(closed ? 300 : 0, 0, 344, 44);
      });
      Object.defineProperty(HTMLElement.prototype, 'animate', {
        configurable: true,
        value: (keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
          played.push({ keyframes, options });
          return { cancel: jest.fn() };
        }
      });
    });
    afterEach(() => {
      jest.restoreAllMocks();
      Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    });

    it('slides from where it is drawn on the settle spring, by transform alone, and not on mount', () => {
      const { rerender } = render(<TabHeader title="Activity" search={{ ...search, open: false }} />);
      expect(played).toHaveLength(0);

      rerender(<TabHeader title="Activity" search={search} />);
      expect(played).toHaveLength(1);
      const { keyframes, options } = played[0]!;
      expect(keyframes[0]).toEqual({ offset: 0, transform: 'translateX(0px) translateX(300px)' });
      expect(keyframes.at(-1)).toEqual({ offset: 1, transform: 'translateX(0px) translateX(0px)' });
      expect(options).toMatchObject({ easing: 'linear' });
    });

    it('is put in place at once under reduced motion', () => {
      mockReduceMotion = true;
      const { rerender } = render(<TabHeader title="Activity" search={{ ...search, open: false }} />);
      rerender(<TabHeader title="Activity" search={search} />);
      expect(played).toHaveLength(0);
    });
  });

  it('folds the field back into the button and brings the title back', () => {
    render(<TabHeader title="Activity" search={{ ...search, open: false }} />);

    expect(screen.getByTestId('tab-header-search-pill').style.transform).toBe('translateX(calc(100% - 22px))');
    expect(motionCaptures['tab-header-title']!.animate).toEqual({ opacity: 1, transform: 'translateX(0px)' });
  });

  it('is one button, open or closed, that says which and draws no second magnifier or clear button', () => {
    const onToggle = jest.fn();
    const { container, rerender } = render(
      <TabHeader title="Activity" search={{ ...search, open: false, onToggle, toggleTestId: 'toggle' }} />
    );
    const toggle = screen.getByRole('button', { name: 'Search activity' });
    expect(toggle).toHaveAttribute('data-testid', 'toggle');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    const glyphs = container.querySelectorAll('svg').length;
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <TabHeader title="Activity" search={{ ...search, open: true, value: 'zzz', onToggle, toggleTestId: 'toggle' }} />
    );
    expect(screen.getAllByRole('button')).toEqual([toggle]);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelectorAll('svg')).toHaveLength(glyphs);
  });

  it('collapses every part of the swap to an instant transition under reduced motion', () => {
    mockReduceMotion = true;
    render(<TabHeader title="Activity" search={search} />);

    expect(motionCaptures['tab-header-title']!.transition).toEqual({
      ...reducedMotionTransition,
      opacity: reducedMotionTransition
    });
    expect(motionCaptures['tab-header-search']!.transition).toEqual(reducedMotionTransition);
    expect(motionCaptures['tab-header-search']!.exit).toEqual({ opacity: 0, transition: reducedMotionTransition });
  });

  it("the search action's active-color swap animates via the shared color-transition utility, not a snap", () => {
    render(<TabHeaderAction label="Search" icon={IconName.Search} active onClick={jest.fn()} />);

    const button = screen.getByRole('button', { name: 'Search' });
    expect(button.className).toContain('transition-colors');
    expect(button.className).toMatch(/duration-\d/);
  });
});

describe('TabHeader divider', () => {
  it('draws none of its own: the rule under a tab root belongs to TabRootHeader', () => {
    const { container } = render(<TabHeader title="Activity" />);

    const header = container.querySelector('header')!;
    expect(header.className).not.toMatch(/border/);
    expect(container.querySelector('.h-1')).toBeNull();
    // One row, nothing after it — a page cannot end up with a divider of its own choosing.
    expect(header.nextElementSibling).toBeNull();
  });

  it('is the 56px row that leaves the 4px rule room inside the home action bar budget', () => {
    const { container } = render(<TabHeader title="Activity" />);

    expect(container.querySelector('header')).toHaveClass('h-14', 'shrink-0');
  });
});

describe('TabHeader — optional back button and mount focus', () => {
  it('renders a back button before the title when onBack is provided and focuses heading on mount when requested', () => {
    const onBack = jest.fn();
    render(<TabHeader title="Activity" onBack={onBack} backTestId="activity-back" focusTitleOnMount />);

    const backBtn = screen.getByTestId('activity-back');
    expect(backBtn).toHaveAttribute('aria-label', 'back');
    fireEvent.click(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);

    const heading = screen.getByTestId('tab-header-title');
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement).toBe(heading);
  });
});
