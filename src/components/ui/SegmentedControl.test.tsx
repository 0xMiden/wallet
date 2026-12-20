import React, { useState } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { PageActiveContext, TabActiveContext } from 'app/layouts/page-active';
import { springs, tabBarSwap } from 'lib/animation';
import { hapticSelection } from 'lib/mobile/haptics';

import { SegmentedControl, SegmentedControlItem, SegmentedControlProps } from './SegmentedControl';

let mockReduce = false;
let mockExtension = true;

// framer-motion: motion.* render as plain elements that surface what framer would receive — the
// bubble's shared layoutId and transition, the press scale, the content's pop target and the row's
// `layoutScroll` — and route `onAnimationComplete` to transitionend so a test can finish the pop.
jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  const make = (tag: string) =>
    ReactActual.forwardRef(
      (
        {
          layout,
          layoutId,
          layoutScroll,
          transition,
          initial,
          animate,
          exit,
          whileTap,
          onAnimationComplete,
          children,
          ...props
        }: Record<string, unknown> & { children?: React.ReactNode },
        ref: React.Ref<HTMLElement>
      ) =>
        ReactActual.createElement(
          tag,
          {
            ref,
            'data-layout-id': layoutId,
            'data-layout-scroll': layoutScroll === undefined ? undefined : String(layoutScroll),
            'data-transition': JSON.stringify(transition),
            'data-animate': JSON.stringify(animate),
            'data-while-tap': JSON.stringify(whileTap),
            onTransitionEnd: onAnimationComplete,
            ...props
          },
          children
        )
    );
  return {
    ...jest.requireActual('framer-motion'),
    motion: { div: make('div'), span: make('span'), button: make('button') },
    useReducedMotion: () => mockReduce
  };
});

jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn() }));
jest.mock('lib/platform', () => ({ ...jest.requireActual('lib/platform'), isExtension: () => mockExtension }));

const mockHapticSelection = jest.mocked(hapticSelection);

type Filter = 'all' | 'pending' | 'sent' | 'received';

const items: SegmentedControlItem<Filter>[] = [
  { id: 'all', label: 'All', 'data-testid': 'filter-all' },
  { id: 'pending', label: 'Pending' },
  { id: 'sent', label: 'Sent' },
  { id: 'received', label: 'Received' }
];

const renderControl = (props: Partial<SegmentedControlProps<Filter>> = {}) =>
  render(<SegmentedControl items={items} value="all" onChange={jest.fn()} aria-label="Filters" {...props} />);

/** A controlled owner, so selection follows the control's own onChange like a real caller. */
const Owner: React.FC<{ initial?: Filter; list?: SegmentedControlItem<Filter>[]; onChange?: (id: Filter) => void }> = ({
  initial = 'all',
  list = items,
  onChange
}) => {
  const [value, setValue] = useState<Filter>(initial);
  return (
    <SegmentedControl
      items={list}
      value={value}
      onChange={id => {
        onChange?.(id);
        setValue(id);
      }}
      aria-label="Filters"
    />
  );
};

const getRadio = (name: string) => screen.getByRole('radio', { name });
const bubbleIn = (item: HTMLElement) => item.querySelector<HTMLElement>('[data-slot="motion-highlight"]');
const popOf = (item: HTMLElement) => item.querySelector<HTMLElement>('[data-pop]')!;

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

function pointer(target: HTMLElement, type: string, x: number, y = 20, pointerType = 'mouse', button = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button, buttons: 1 });
  Object.defineProperties(event, {
    pointerType: { value: pointerType },
    pointerId: { value: 1 },
    isPrimary: { value: true }
  });
  fireEvent(target, event);
  return event;
}

describe('SegmentedControl — extension mouse scrolling', () => {
  function scrollingRow(props: Partial<SegmentedControlProps<Filter>> = {}) {
    const owner = props.layout ? renderControl(props) : render(<Owner />);
    const row = screen.getByRole('radiogroup');
    Object.defineProperties(row, { clientWidth: { value: 200 }, scrollWidth: { value: 450 } });
    row.setPointerCapture = jest.fn();
    row.hasPointerCapture = jest.fn(() => true);
    row.releasePointerCapture = jest.fn();
    return Object.assign(row, { unmountControl: owner.unmount });
  }

  it('scrolls on a horizontal mouse drag without selecting its release target, then allows a fresh click', () => {
    const row = scrollingRow();
    pointer(getRadio('Pending'), 'pointerdown', 180);
    const move = pointer(row, 'pointermove', 100);
    expect(row.scrollLeft).toBe(80);
    expect(move.defaultPrevented).toBe(true);
    pointer(row, 'pointerup', 100);
    fireEvent.click(getRadio('Sent'), { detail: 1 });
    expect(getRadio('All')).toHaveAttribute('aria-checked', 'true');
    expect(mockHapticSelection).not.toHaveBeenCalled();
    pointer(getRadio('Sent'), 'pointerdown', 100);
    pointer(getRadio('Sent'), 'pointerup', 100);
    fireEvent.click(getRadio('Sent'), { detail: 1 });
    expect(getRadio('Sent')).toHaveAttribute('aria-checked', 'true');
  });

  it('preserves small click movements and keyboard activation after a drag', () => {
    const row = scrollingRow();
    pointer(getRadio('Pending'), 'pointerdown', 180);
    pointer(row, 'pointermove', 177);
    pointer(getRadio('Pending'), 'pointerup', 177);
    fireEvent.click(getRadio('Pending'), { detail: 1 });
    expect(getRadio('Pending')).toHaveAttribute('aria-checked', 'true');
    pointer(row, 'pointerdown', 180);
    pointer(row, 'pointermove', 80);
    pointer(row, 'pointerup', 80);
    fireEvent.click(getRadio('Sent'), { detail: 0 });
    expect(getRadio('Sent')).toHaveAttribute('aria-checked', 'true');
  });

  it.each(['touch', 'pen'])('leaves %s scrolling to the browser', pointerType => {
    const row = scrollingRow();
    pointer(row, 'pointerdown', 180, 20, pointerType);
    expect(pointer(row, 'pointermove', 80, 20, pointerType).defaultPrevented).toBe(false);
    expect(row.scrollLeft).toBe(0);
    expect(row.setPointerCapture).not.toHaveBeenCalled();
  });

  it('leaves vertical gestures and secondary buttons alone', () => {
    const row = scrollingRow();
    pointer(row, 'pointerdown', 180);
    expect(pointer(row, 'pointermove', 178, 60).defaultPrevented).toBe(false);
    pointer(row, 'pointermove', 80, 60);
    expect(row.scrollLeft).toBe(0);
    pointer(row, 'pointerdown', 180, 20, 'mouse', 2);
    pointer(row, 'pointermove', 80);
    expect(row.scrollLeft).toBe(0);
  });

  it.each(['pointercancel', 'lostpointercapture'])('cleans up %s and allows the next click', type => {
    const row = scrollingRow();
    pointer(row, 'pointerdown', 180);
    pointer(row, 'pointermove', 100);
    pointer(row, type, 100);
    pointer(row, 'pointermove', 40);
    expect(row.scrollLeft).toBe(80);
    pointer(getRadio('Pending'), 'pointerdown', 100);
    pointer(getRadio('Pending'), 'pointerup', 100);
    fireEvent.click(getRadio('Pending'), { detail: 1 });
    expect(getRadio('Pending')).toHaveAttribute('aria-checked', 'true');
  });

  it('does not begin a drag after the pointer has left the row or released its button', () => {
    const row = scrollingRow();
    pointer(row, 'pointerdown', 180);
    pointer(row, 'pointerout', 180);
    pointer(row, 'pointermove', 80);
    expect(row.scrollLeft).toBe(0);
    pointer(row, 'pointerdown', 180);
    const move = new MouseEvent('pointermove', { bubbles: true, buttons: 0, clientX: 80 });
    Object.defineProperty(move, 'pointerId', { value: 1 });
    fireEvent(row, move);
    expect(row.scrollLeft).toBe(0);
  });

  it('releases capture when unmounted during a drag', () => {
    const row = scrollingRow();
    pointer(row, 'pointerdown', 180);
    pointer(row, 'pointermove', 100);
    row.unmountControl();
    expect(row.releasePointerCapture).toHaveBeenCalledWith(1);
  });

  it('leaves fill rows and non-extension surfaces unchanged', () => {
    const fill = scrollingRow({ layout: 'fill' });
    pointer(fill, 'pointerdown', 180);
    expect(pointer(fill, 'pointermove', 80).defaultPrevented).toBe(false);
    expect(fill.scrollLeft).toBe(0);
    fill.unmountControl();
    mockExtension = false;
    const native = scrollingRow();
    pointer(native, 'pointerdown', 180);
    expect(pointer(native, 'pointermove', 80).defaultPrevented).toBe(false);
    expect(native.scrollLeft).toBe(0);
    expect(native).not.toHaveClass('select-none');
  });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockReduce = false;
  mockExtension = true;
  HTMLElement.prototype.scrollIntoView = jest.fn();
});

afterEach(() => {
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
});

describe('SegmentedControl — structure and semantics', () => {
  it('is a labelled radiogroup of radios by default, aria-checked on the selected one only', () => {
    renderControl({ value: 'sent' });

    const group = screen.getByRole('radiogroup', { name: 'Filters' });
    expect(group).toHaveAttribute('aria-orientation', 'horizontal');
    expect(screen.getAllByRole('radio')).toHaveLength(4);
    expect(getRadio('Sent')).toHaveAttribute('aria-checked', 'true');
    expect(getRadio('All')).toHaveAttribute('aria-checked', 'false');
    expect(getRadio('Sent')).not.toHaveAttribute('aria-selected');
    screen.getAllByRole('radio').forEach(radio => expect(radio).toHaveAttribute('type', 'button'));
  });

  it('draws the badge and the rainbow ring only on the item that asks for them', () => {
    renderControl({
      items: [
        { id: 'all', label: 'All' },
        { id: 'pending', label: 'Pending', badge: 'BETA', ring: 'rainbow' }
      ]
    });

    // The badge is outside the button, on the edge of the pill, so the name of the button states it.
    const marked = getRadio('Pending BETA');
    const wrapper = marked.parentElement;
    const ring = wrapper?.querySelector('[data-testid="segmented-control-rainbow-ring"]');
    expect(ring).toHaveAttribute('aria-hidden', 'true');
    expect(ring).toHaveClass('pointer-events-none', 'absolute', 'inset-0');
    // The ring and the badge are siblings of the button: they take the size of the pill, not of its text.
    expect(marked.querySelector('[data-testid="segmented-control-rainbow-ring"]')).toBeNull();
    const badge = wrapper?.querySelector('[data-testid="segmented-control-badge"]');
    expect(badge).toHaveTextContent('BETA');
    expect(badge).toHaveAttribute('aria-hidden', 'true');
    expect(marked).not.toHaveTextContent('BETA');

    expect(screen.getAllByTestId('segmented-control-rainbow-ring')).toHaveLength(1);
    expect(screen.getAllByTestId('segmented-control-badge')).toHaveLength(1);
    expect(getRadio('All')).not.toHaveAttribute('aria-label');
  });

  it('keeps item and control test ids', () => {
    renderControl({ 'data-testid': 'filters' });

    expect(screen.getByTestId('filters')).toHaveAttribute('role', 'radiogroup');
    expect(screen.getByTestId('filter-all')).toBe(getRadio('All'));
  });

  it('sits on no strip: the row has no background, only layout classes from the caller', () => {
    renderControl({ className: 'px-4' });

    const group = screen.getByRole('radiogroup');
    expect(group.className).not.toMatch(/(^|\s)bg-/);
    expect(group).toHaveClass('px-4', 'flex', 'py-1');
  });
});

describe('SegmentedControl — the raised bubble', () => {
  it('draws the bubble only in the selected item, raised and sinking while pressed', () => {
    renderControl({ value: 'pending' });

    const selected = getRadio('Pending');
    const bubble = bubbleIn(selected)!;
    // The bottom nav's bubble in everything but its fill — the shadow, the pressed shadow and the
    // `-inset-px` that reaches past the item's padding box to cover the outline it carries when
    // it is not selected - filled with the solid brand accent.
    expect(bubble).toHaveClass('-inset-px', 'rounded-full', 'bg-accent-primary', 'shadow-raised');
    expect(bubble).not.toHaveClass('bg-raised');
    expect(bubble).toHaveClass('group-active:shadow-raised-pressed');
    expect(selected).toHaveClass('group', 'rounded-full', 'text-accent-brand-on');
    expect(selected).not.toHaveClass('overflow-hidden');

    expect(bubbleIn(getRadio('All'))).toBeNull();
  });

  it('moves one shared bubble when the value changes, scoped per control', () => {
    const { rerender } = renderControl({ value: 'all' });
    const layoutId = bubbleIn(getRadio('All'))!.getAttribute('data-layout-id');

    rerender(<SegmentedControl items={items} value="sent" onChange={jest.fn()} aria-label="Filters" />);

    expect(bubbleIn(getRadio('All'))).toBeNull();
    expect(bubbleIn(getRadio('Sent'))!.getAttribute('data-layout-id')).toBe(layoutId);
    expect(document.querySelectorAll('[data-slot="motion-highlight"]')).toHaveLength(1);
  });

  it('gives two mounted controls their own bubbles', () => {
    render(
      <>
        <SegmentedControl items={items} value="all" onChange={jest.fn()} />
        <SegmentedControl items={items} value="all" onChange={jest.fn()} />
      </>
    );

    const [first, second] = screen.getAllByRole('radio', { name: 'All' });
    expect(bubbleIn(first!)!.getAttribute('data-layout-id')).not.toBe(
      bubbleIn(second!)!.getAttribute('data-layout-id')
    );
  });
});

describe('SegmentedControl — motion', () => {
  it('slides the bubble on the tab-switch spring and dips a pressed item', () => {
    renderControl();

    expect(JSON.parse(bubbleIn(getRadio('All'))!.getAttribute('data-transition')!)).toEqual(springs.tabSwitch);
    expect(JSON.parse(getRadio('Sent').getAttribute('data-while-tap')!)).toEqual({
      scale: 0.92,
      transition: springs.snappy
    });
  });

  it('pops the content of the item that becomes selected, then brings it back to rest', () => {
    const { rerender } = renderControl({ value: 'all' });
    expect(popOf(getRadio('All'))).toHaveAttribute('data-pop', 'rest');

    rerender(<SegmentedControl items={items} value="received" onChange={jest.fn()} aria-label="Filters" />);
    const content = popOf(getRadio('Received'));
    expect(content).toHaveAttribute('data-pop', 'pop');
    expect(JSON.parse(content.getAttribute('data-animate')!)).toEqual({ scale: 1.12 });

    act(() => {
      fireEvent.transitionEnd(content);
    });
    expect(popOf(getRadio('Received'))).toHaveAttribute('data-pop', 'rest');
  });

  it('under reduced motion: the bubble moves instantly, nothing pops, a press does not scale', () => {
    mockReduce = true;
    const { rerender } = renderControl({ value: 'all' });

    expect(JSON.parse(bubbleIn(getRadio('All'))!.getAttribute('data-transition')!)).toEqual({ duration: 0.001 });
    expect(getRadio('Sent')).not.toHaveAttribute('data-while-tap');

    rerender(<SegmentedControl items={items} value="sent" onChange={jest.fn()} aria-label="Filters" />);
    expect(popOf(getRadio('Sent'))).toHaveAttribute('data-pop', 'rest');
  });
});

describe('SegmentedControl — selection and haptics', () => {
  it('is controlled: a tap reports the id and the selection follows only the value', () => {
    const onChange = jest.fn();
    renderControl({ onChange });

    fireEvent.click(getRadio('Sent'));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('sent');
    expect(getRadio('All')).toHaveAttribute('aria-checked', 'true');
    expect(bubbleIn(getRadio('Sent'))).toBeNull();
  });

  it('buzzes once per real change and never on a re-tap', () => {
    const onChange = jest.fn();
    render(<Owner onChange={onChange} />);

    fireEvent.click(getRadio('Sent'));
    expect(mockHapticSelection).toHaveBeenCalledTimes(1);
    expect(getRadio('Sent')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(getRadio('Sent'));
    fireEvent.click(getRadio('Sent'));
    expect(mockHapticSelection).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('stays silent when the owner moves the value itself', () => {
    const { rerender } = renderControl({ value: 'all' });

    rerender(<SegmentedControl items={items} value="pending" onChange={jest.fn()} />);

    expect(mockHapticSelection).not.toHaveBeenCalled();
  });

  it('does not select a disabled item', () => {
    const onChange = jest.fn();
    const list: SegmentedControlItem<Filter>[] = [
      ...items.slice(0, 3),
      { id: 'received', label: 'Received', disabled: true }
    ];
    render(<SegmentedControl items={list} value="all" onChange={onChange} />);

    expect(getRadio('Received')).toBeDisabled();
    expect(getRadio('Received')).not.toHaveAttribute('data-while-tap');
    fireEvent.click(getRadio('Received'));
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('SegmentedControl — keyboard', () => {
  it('puts only the selected item in the tab order', () => {
    renderControl({ value: 'sent' });

    expect(getRadio('Sent')).toHaveAttribute('tabindex', '0');
    expect(getRadio('All')).toHaveAttribute('tabindex', '-1');
    expect(getRadio('Received')).toHaveAttribute('tabindex', '-1');
  });

  it('falls back to the first enabled item when the selected one is disabled', () => {
    const list: SegmentedControlItem<Filter>[] = [{ id: 'all', label: 'All', disabled: true }, ...items.slice(1)];
    render(<SegmentedControl items={list} value="all" onChange={jest.fn()} />);

    expect(getRadio('Pending')).toHaveAttribute('tabindex', '0');
  });

  // A value the items do not hold: a stored setting from another build, or a list that shrank. The
  // row must stay reachable by Tab, with nothing selected.
  it('keeps the first item tabbable when the value matches no item', () => {
    render(<SegmentedControl items={items.slice(0, 3)} value={'received' as Filter} onChange={jest.fn()} />);

    expect(getRadio('All')).toHaveAttribute('tabindex', '0');
    expect(screen.getAllByRole('radio').every(radio => radio.getAttribute('aria-checked') === 'false')).toBe(true);
    expect(document.querySelector('[data-slot="motion-highlight"]')).toBeNull();
  });

  // #1086: a disabled item is not the answer while another can be chosen, so the radio, the bubble
  // and the tab stop all leave it.
  it('reports no selection when the value names a disabled item', () => {
    const list = items.map(item => (item.id === 'pending' ? { ...item, disabled: true } : item));
    render(<SegmentedControl items={list} value="pending" onChange={jest.fn()} aria-label="Filters" />);

    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(document.querySelector('[data-slot="motion-highlight"]')).toBeNull();
    expect(getRadio('All')).toHaveAttribute('tabindex', '0');
  });

  // Both callers that disable items disable every one (read-only Developer Settings, a swap being
  // submitted): the control is disabled as a whole and still shows its value.
  it('keeps showing the value when every item is disabled', () => {
    const list = items.map(item => ({ ...item, disabled: true }));
    render(<SegmentedControl items={list} value="sent" onChange={jest.fn()} aria-label="Filters" />);

    expect(getRadio('Sent')).toHaveAttribute('aria-checked', 'true');
    expect(bubbleIn(getRadio('Sent'))).not.toBeNull();
    screen.getAllByRole('radio').forEach(radio => expect(radio).toHaveAttribute('tabindex', '-1'));
  });

  // #1086: with nothing focused and no choosable item selected, either arrow lands on the FIRST
  // enabled item, and any other key still falls through.
  it('starts either arrow walk at the first enabled item when the value names none', () => {
    const list = items.map(item => (item.id === 'received' ? { ...item, disabled: true } : item));
    const onChange = jest.fn();
    render(<SegmentedControl items={list} value="received" onChange={onChange} aria-label="Filters" />);
    const group = screen.getByRole('radiogroup');

    expect(fireEvent.keyDown(group, { key: 'a' })).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('all');

    getRadio('All').blur();
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('all');
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('moves focus and selection with the arrows, wrapping, with one haptic per move', () => {
    const onChange = jest.fn();
    render(<Owner onChange={onChange} />);
    getRadio('All').focus();

    fireEvent.keyDown(getRadio('All'), { key: 'ArrowRight' });
    expect(getRadio('Pending')).toHaveFocus();
    expect(getRadio('Pending')).toHaveAttribute('aria-checked', 'true');

    fireEvent.keyDown(getRadio('Pending'), { key: 'ArrowLeft' });
    fireEvent.keyDown(getRadio('All'), { key: 'ArrowLeft' });
    expect(getRadio('Received')).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith('received');

    fireEvent.keyDown(getRadio('Received'), { key: 'ArrowDown' });
    expect(getRadio('All')).toHaveFocus();
    expect(mockHapticSelection).toHaveBeenCalledTimes(4);
  });

  it('jumps with Home and End and skips disabled items', () => {
    const list: SegmentedControlItem<Filter>[] = [
      ...items.slice(0, 3),
      { id: 'received', label: 'Received', disabled: true }
    ];
    render(<Owner list={list} />);
    getRadio('All').focus();

    fireEvent.keyDown(getRadio('All'), { key: 'End' });
    expect(getRadio('Sent')).toHaveFocus();
    expect(getRadio('Sent')).toHaveAttribute('aria-checked', 'true');

    // Home from the far end, so the key has somewhere to move: pressed on the item it would land on
    // anyway, the assertion holds with the Home branch deleted.
    fireEvent.keyDown(getRadio('Sent'), { key: 'Home' });
    expect(getRadio('All')).toHaveFocus();
    expect(getRadio('All')).toHaveAttribute('aria-checked', 'true');
  });

  it('ignores other keys and shows a focus ring', () => {
    const onChange = jest.fn();
    renderControl({ onChange });

    fireEvent.keyDown(getRadio('All'), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(getRadio('All')).toHaveClass('focus-visible:ring-2');
  });
});

describe('SegmentedControl — layouts', () => {
  it('scroll (default): natural-width items in a sideways-scrolling row framer knows scrolls', () => {
    renderControl();

    const group = screen.getByRole('radiogroup');
    expect(group).toHaveClass('flex', 'overflow-x-auto', 'no-scrollbar');
    expect(group).toHaveAttribute('data-layout-scroll', 'true');
    expect(getRadio('All')).toHaveClass('shrink-0');
    expect(getRadio('All')).not.toHaveClass('flex-1');
  });

  it('fill: a full-width grid of equal columns, no scrolling', () => {
    renderControl({ layout: 'fill' });

    const group = screen.getByRole('radiogroup');
    expect(group).toHaveClass('grid', 'w-full', 'grid-flow-col', 'auto-cols-fr');
    expect(group).not.toHaveClass('flex');
    expect(group).not.toHaveClass('overflow-x-auto');
    expect(group).toHaveAttribute('data-layout-scroll', 'false');
  });

  it('fill: items take their grid column, not a flex share', () => {
    renderControl({ layout: 'fill' });

    expect(getRadio('All')).toHaveClass('min-w-0');
    expect(getRadio('All')).not.toHaveClass('flex-1');
  });

  it('sizes: sm is 32px, md (default) is 40px', () => {
    const { unmount } = renderControl({ size: 'sm' });
    expect(getRadio('All')).toHaveClass('h-8', 'px-3');
    unmount();

    renderControl();
    expect(getRadio('All')).toHaveClass('h-10', 'px-4');
  });

  it('reveals a clipped initial selection by scrolling only its own row', () => {
    const width = jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    const contentWidth = jest.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(600);
    const bounds = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      return this.getAttribute('role') === 'radio' ? new DOMRect(450, 0, 100, 40) : new DOMRect(0, 0, 300, 48);
    });
    try {
      renderControl({ value: 'received' });
      expect(screen.getByRole('radiogroup').scrollLeft).toBe(250);
      expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
      expect(hapticSelection).not.toHaveBeenCalled();
    } finally {
      width.mockRestore();
      contentWidth.mockRestore();
      bounds.mockRestore();
    }
  });

  it('scrolls the selected item into view on a change, but never scrolls ancestors on mount', () => {
    const { rerender } = renderControl({ value: 'all' });
    // Mounting a page is not a selection change, and this call would scroll the page, not the row.
    expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();

    const scrollSpy = jest.mocked(HTMLElement.prototype.scrollIntoView);
    scrollSpy.mockClear();
    rerender(<SegmentedControl items={items} value="received" onChange={jest.fn()} />);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(getRadio('Received'));

    mockReduce = true;
    rerender(<SegmentedControl items={items} value="sent" onChange={jest.fn()} />);
    expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
  });

  // A stored setting from another build, or a list that loads after the value: nothing is selected at
  // mount, so the user's FIRST real selection is a move and has to be kept in view. A latch that
  // armed itself on the first render WITH a match swallowed exactly this one.
  it('scrolls the first real selection when it mounted with a value matching no item', () => {
    const { rerender } = render(<SegmentedControl items={items} value={'nope' as Filter} onChange={jest.fn()} />);
    expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();

    rerender(<SegmentedControl items={items} value="received" onChange={jest.fn()} />);

    const scrollSpy = jest.mocked(HTMLElement.prototype.scrollIntoView);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.contexts[0]).toBe(getRadio('Received'));
  });

  // `reduceMotion` is a dep of the same effect, so a flip re-runs it with the selection unchanged.
  // Nothing moved, so nothing scrolls.
  it('does not scroll when only the reduced-motion preference changes', () => {
    const { rerender } = renderControl({ value: 'received' });
    expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();

    mockReduce = true;
    rerender(<SegmentedControl items={items} value="received" onChange={jest.fn()} aria-label="Filters" />);

    expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('does not scroll in the fill layout', () => {
    renderControl({ layout: 'fill' });

    expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('SegmentedControl selection', () => {
  const pillItems = [
    { id: 'all', label: 'All' },
    { id: 'sent', label: 'Sent' }
  ];

  it('outlines every item and puts the selected one under the solid accent bubble', () => {
    render(<SegmentedControl items={pillItems} value="all" onChange={() => undefined} />);
    const all = screen.getByRole('radio', { name: 'All' });
    const sent = screen.getByRole('radio', { name: 'Sent' });

    // Unselected: an outlined pill on the page, `ink` label.
    expect(sent).toHaveClass('border', 'border-hairline', 'bg-page', 'text-ink');
    expect(sent.querySelector('[data-slot="motion-highlight"]')).toBeNull();

    // Selected: the same border, transparent, so the width never shifts, and the bubble over it.
    expect(all).toHaveClass('border', 'border-transparent');
    expect(all).not.toHaveClass('border-hairline');
    expect(all.querySelector('[data-slot="motion-highlight"]')).toHaveClass('bg-accent-primary', 'shadow-raised');

    // The solid accent carries the app buttons' `on` label, crossfading in on the bubble's own clock.
    expect(all).toHaveClass('text-accent-brand-on');
    expect(all).not.toHaveClass('text-accent-tint-ink');
    expect(all.className).toContain('transition-colors');
    expect(all.className).toContain('motion-reduce:transition-none');

    // 8px between outlined pills: two hairlines 4px apart read as one seam.
    expect(screen.getByRole('radiogroup')).toHaveClass('gap-2');
  });

  it('keeps the accent tint and its ink label for bubble="tint"', () => {
    render(<SegmentedControl items={pillItems} value="all" onChange={() => undefined} bubble="tint" />);
    const all = screen.getByRole('radio', { name: 'All' });

    expect(bubbleIn(all)).toHaveClass('bg-accent-tint', 'shadow-raised');
    expect(bubbleIn(all)).not.toHaveClass('bg-accent-primary');
    expect(all).toHaveClass('text-accent-tint-ink');
    expect(all).not.toHaveClass('text-accent-brand-on');
  });

  it("puts the solid bubble in the flow's own colour, with its on label, when given an accent", () => {
    render(<SegmentedControl items={pillItems} value="all" onChange={() => undefined} accent="send" />);
    const all = screen.getByRole('radio', { name: 'All' });

    expect(bubbleIn(all)).toHaveClass('bg-accent-send', 'shadow-raised');
    expect(bubbleIn(all)).not.toHaveClass('bg-accent-primary');
    expect(all).toHaveClass('text-accent-send-on');
  });

  it('slides the selection above the other pills', () => {
    render(<SegmentedControl items={pillItems} value="all" onChange={() => undefined} />);
    const all = screen.getByRole('radio', { name: 'All' });
    // Later pills paint an opaque `page` fill, so the moving bubble must sit above them.
    expect(all.querySelector('[data-slot="motion-highlight"]')).toHaveStyle({ zIndex: '1' });
  });
});

// TabLayout keeps a visited tab's pane mounted, hidden, and a link that sets Activity's filter (the
// pending-transfers prompt) hands the control its new value only in the commit that shows the pane
// again (#1194).
describe('SegmentedControl - shown again after its pane was hidden', () => {
  const control = (shown: boolean, value: Filter) => (
    <TabActiveContext.Provider value={shown}>
      <SegmentedControl items={items} value={value} onChange={jest.fn()} aria-label="Filters" />
    </TabActiveContext.Provider>
  );

  it('takes its new value at once: no slide, no pop, no smooth scroll', () => {
    const { rerender } = render(control(true, 'all'));
    rerender(control(false, 'all'));
    const scrollSpy = jest.mocked(HTMLElement.prototype.scrollIntoView);
    scrollSpy.mockClear();
    rerender(control(true, 'pending'));

    const pending = getRadio('Pending');
    expect(JSON.parse(bubbleIn(pending)!.getAttribute('data-transition')!)).toEqual(tabBarSwap);
    expect(popOf(pending)).toHaveAttribute('data-pop', 'rest');
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
    // The labels and the outline take their new colours at once, instead of cross-fading.
    for (const name of ['All', 'Pending']) {
      expect(getRadio(name)).toHaveClass('transition-none');
      expect(getRadio(name)).not.toHaveClass('transition-colors');
    }
    expect(JSON.parse(getRadio('Sent').getAttribute('data-while-tap')!)).toEqual({
      scale: 0.92,
      transition: springs.snappy
    });
  });

  it('animates the next change while it stays shown', () => {
    const { rerender } = render(control(true, 'all'));
    rerender(control(false, 'all'));
    rerender(control(true, 'pending'));
    const scrollSpy = jest.mocked(HTMLElement.prototype.scrollIntoView);
    scrollSpy.mockClear();
    rerender(control(true, 'sent'));

    const sent = getRadio('Sent');
    expect(sent).not.toHaveClass('transition-none');
    expect(JSON.parse(bubbleIn(sent)!.getAttribute('data-transition')!)).toEqual(springs.tabSwitch);
    expect(popOf(sent)).toHaveAttribute('data-pop', 'pop');
    expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  });

  it('animates a change that lands as a slide page uncovers it, with its tab shown throughout', () => {
    const page = (active: boolean, value: Filter) => (
      <PageActiveContext.Provider value={active}>
        <SegmentedControl items={items} value={value} onChange={jest.fn()} aria-label="Filters" />
      </PageActiveContext.Provider>
    );
    const { rerender } = render(page(true, 'all'));
    rerender(page(false, 'all'));
    rerender(page(true, 'received'));

    const received = getRadio('Received');
    expect(JSON.parse(bubbleIn(received)!.getAttribute('data-transition')!)).toEqual(springs.tabSwitch);
    expect(popOf(received)).toHaveAttribute('data-pop', 'pop');
  });
});
