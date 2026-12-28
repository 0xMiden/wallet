import React, { useState } from 'react';

import { createEvent, fireEvent, render, screen, within } from '@testing-library/react';

import { tabBarMotion } from 'lib/animation';
import { hapticSelection } from 'lib/mobile/haptics';

import ChoiceCardGroupDefault, { ChoiceCardGroup, ChoiceCardGroupProps, ChoiceCardItem } from './ChoiceCard';

let mockReduce = false;

// motion.* render as plain elements that surface what framer would receive: the press target and
// the check's pop target, with `onAnimationComplete` routed to transitionend.
jest.mock('framer-motion', () => {
  const ReactActual = jest.requireActual('react');
  const make = (tag: string) =>
    ReactActual.forwardRef(
      (
        {
          transition,
          animate,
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
    motion: { div: make('div'), span: make('span'), button: make('button'), path: make('path') },
    useReducedMotion: () => mockReduce
  };
});

jest.mock('lib/mobile/haptics', () => ({ hapticSelection: jest.fn() }));

const mockHapticSelection = jest.mocked(hapticSelection);

type Choice = 'oz' | 'gateway' | 'kodax' | 'none';

const items: ChoiceCardItem<Choice>[] = [
  {
    id: 'oz',
    title: 'OpenZeppelin',
    subtitle: 'Operated by OpenZeppelin · US-EAST',
    leading: <svg data-testid="logo-oz" />,
    badge: <span data-testid="badge-current">Current</span>,
    'data-testid': 'choice-oz',
    data: { 'data-guardian-endpoint': 'https://oz.example' }
  },
  { id: 'gateway', title: 'Gateway', subtitle: 'Operated by Gateway · EU' },
  {
    id: 'kodax',
    title: 'Kodax',
    disabled: true,
    'aria-label': 'Kodax, offline',
    leading: <svg data-testid="logo-kodax" />
  },
  { id: 'none', title: 'No guardian' }
];

const Owner: React.FC<{ initial?: Choice | null; onChange?: (id: Choice) => void }> = ({
  initial = 'oz',
  onChange
}) => {
  const [value, setValue] = useState<Choice | null>(initial);
  return (
    <ChoiceCardGroup
      items={items}
      value={value}
      onChange={id => {
        setValue(id);
        onChange?.(id);
      }}
      aria-label="Guardians"
    />
  );
};

const renderGroup = (props: Partial<ChoiceCardGroupProps<Choice>> = {}) =>
  render(<ChoiceCardGroup items={items} value="oz" onChange={jest.fn()} aria-label="Guardians" {...props} />);

const radio = (name: string) => screen.getByRole('radio', { name });

beforeEach(() => {
  mockReduce = false;
  mockHapticSelection.mockClear();
});

describe('ChoiceCardGroup', () => {
  it('exports the group as the default export', () => {
    expect(ChoiceCardGroupDefault).toBe(ChoiceCardGroup);
  });

  it('renders a labelled radiogroup of flat fill cards without a layout border', () => {
    renderGroup();
    const group = screen.getByRole('radiogroup', { name: 'Guardians' });
    expect(group).toHaveClass('grid', 'auto-rows-fr', 'gap-3');
    const card = screen.getByTestId('choice-oz');
    expect(card).toHaveClass('rounded-2xl', 'bg-fill');
    expect(card).not.toHaveClass('border');
  });

  it('renders labelled sections in one radiogroup and navigates across them', () => {
    const currentItem: ChoiceCardItem<Choice> = { id: 'oz', title: 'OpenZeppelin' };
    const otherItem: ChoiceCardItem<Choice> = { id: 'gateway', title: 'Gateway' };
    const SectionedOwner: React.FC = () => {
      const [value, setValue] = useState<Choice | null>('oz');
      return (
        <ChoiceCardGroup
          sections={[
            { label: 'Current', items: [currentItem] },
            { label: 'Other', items: [otherItem] }
          ]}
          value={value}
          onChange={setValue}
          aria-label="Guardians"
        />
      );
    };
    const { container } = render(<SectionedOwner />);
    const group = screen.getByRole('radiogroup', { name: 'Guardians' });
    const current = within(group).getByRole('group', { name: 'Current' });
    const other = within(group).getByRole('group', { name: 'Other' });

    expect(within(current).getByRole('heading', { name: 'Current' })).toBeInTheDocument();
    expect(within(other).getByRole('heading', { name: 'Other' })).toBeInTheDocument();
    expect(within(current).getByRole('radio', { name: 'OpenZeppelin' })).toBeInTheDocument();
    expect(within(other).getByRole('radio', { name: 'Gateway' })).toBeInTheDocument();
    expect(group).toHaveClass('flex', 'flex-col', 'gap-5');
    expect(container.querySelector('.h-px.bg-hairline[aria-hidden="true"]')).toBeInTheDocument();

    const currentRadio = within(current).getByRole('radio', { name: 'OpenZeppelin' });
    const otherRadio = within(other).getByRole('radio', { name: 'Gateway' });
    fireEvent.keyDown(currentRadio, { key: 'ArrowDown' });
    expect(otherRadio).toHaveFocus();
    expect(otherRadio).toHaveAttribute('aria-checked', 'true');
  });

  it('draws the title, subtitle, leading visual, badge and forwards data attributes', () => {
    renderGroup();
    const card = screen.getByTestId('choice-oz');
    expect(card).toHaveTextContent('OpenZeppelin');
    expect(card).toHaveTextContent('Operated by OpenZeppelin · US-EAST');
    expect(screen.getByTestId('logo-oz').parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('badge-current')).toBeInTheDocument();
    expect(card).toHaveAttribute('data-guardian-endpoint', 'https://oz.example');
  });

  it('names a card by its title and describes it by its badge and subtitle', () => {
    renderGroup();
    expect(screen.getByTestId('choice-oz')).toHaveAccessibleName('OpenZeppelin');
    expect(screen.getByTestId('choice-oz')).toHaveAccessibleDescription('Current Operated by OpenZeppelin · US-EAST');
    expect(radio('Kodax, offline')).toBeInTheDocument();
  });

  it('marks the chosen card with a continuous border and a separate inset keyboard focus outline', () => {
    renderGroup();
    const oz = radio('OpenZeppelin');
    expect(oz).toHaveAttribute('aria-checked', 'true');
    expect(oz).toHaveAttribute('data-state', 'checked');
    expect(oz).toHaveClass('before:border-2', 'before:border-accent-primary');
    expect(oz).toHaveClass(
      'focus-visible:outline-solid',
      'focus-visible:outline-2',
      'focus-visible:-outline-offset-[5px]'
    );
    expect(oz.querySelector('svg:not([data-testid])')).not.toBeNull();

    const gateway = radio('Gateway');
    expect(gateway).toHaveAttribute('aria-checked', 'false');
    expect(gateway).not.toHaveClass('before:border-accent-primary');
    expect(gateway).toHaveClass('focus-visible:-outline-offset-[5px]');
  });

  it('selects on tap with one selection haptic, and a tap on the chosen card is silent', () => {
    const onChange = jest.fn();
    render(<Owner onChange={onChange} />);

    fireEvent.click(radio('Gateway'));
    expect(onChange).toHaveBeenCalledWith('gateway');
    expect(mockHapticSelection).toHaveBeenCalledTimes(1);
    expect(radio('Gateway')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(radio('Gateway'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(mockHapticSelection).toHaveBeenCalledTimes(1);
  });

  // #1083: a tap on the card already chosen must still record it as the user's pick,
  // through the dedicated callback rather than onChange (which stays "once per real change").
  it('calls onReselect, not onChange or the haptic, for a tap on the chosen card', () => {
    const onChange = jest.fn();
    const onReselect = jest.fn();
    renderGroup({ onChange, onReselect });

    fireEvent.click(radio('OpenZeppelin'));

    expect(onReselect).toHaveBeenCalledWith('oz');
    expect(onReselect).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(mockHapticSelection).not.toHaveBeenCalled();
  });

  it('disables an option: out of reach, dimmed, and never selected', () => {
    const onChange = jest.fn();
    renderGroup({ onChange });
    const kodax = radio('Kodax, offline');
    expect(kodax).toBeDisabled();
    fireEvent.click(kodax);
    expect(onChange).not.toHaveBeenCalled();
    expect(kodax).not.toHaveAttribute('data-while-tap');
    // "dimmed" is a third of this case's own title, and the classes that implement it were
    // assertable by nothing: both could be deleted with the whole suite green.
    expect(screen.getByTestId('logo-kodax').parentElement).toHaveClass('group-disabled:opacity-50');
    expect(within(kodax).getByText('Kodax')).toHaveClass('group-disabled:text-muted');
  });

  // C-03: a disabled option can never be the answer, so it must not report itself as one.
  it('reports no selection when the value names a disabled option', () => {
    renderGroup({ value: 'kodax' });
    expect(screen.queryByRole('radio', { checked: true })).toBeNull();
    expect(radio('Kodax, offline')).toHaveAttribute('data-state', 'unchecked');
    // The tab stop falls to the first option the user can actually choose.
    expect(radio('OpenZeppelin')).toHaveAttribute('tabindex', '0');
  });

  // C-05: `data` is the caller's escape hatch, not a way to rewrite what the group reports.
  it('does not let a caller forge the selection state through data', () => {
    render(
      <ChoiceCardGroup
        items={[
          { id: 'oz', title: 'Oz', data: { 'data-state': 'checked' } },
          { id: 'gateway', title: 'Gateway' }
        ]}
        value="gateway"
        onChange={jest.fn()}
        aria-label="Guardians"
      />
    );
    expect(radio('Oz')).toHaveAttribute('data-state', 'unchecked');
    expect(radio('Gateway')).toHaveAttribute('data-state', 'checked');
  });

  // C-05: and a caller that supplies its testid only through `data` keeps it.
  it('keeps a testid that arrives through data', () => {
    render(
      <ChoiceCardGroup
        items={[{ id: 'oz', title: 'Oz', data: { 'data-testid': 'from-data' } }]}
        value="oz"
        onChange={jest.fn()}
        aria-label="Guardians"
      />
    );
    expect(screen.getByTestId('from-data')).not.toBeNull();
  });

  // C-09: the positional focus lookup is only safe while the options ARE the grid's children.
  it("renders the options as the group's own children, one per item, in order", () => {
    const { container } = renderGroup();
    const group = container.querySelector('[role="radiogroup"]')!;
    expect([...group.children]).toEqual(screen.getAllByRole('radio'));
  });

  it('keeps only the chosen card in the tab order', () => {
    renderGroup({ value: 'gateway' });
    expect(radio('Gateway')).toHaveAttribute('tabindex', '0');
    expect(radio('OpenZeppelin')).toHaveAttribute('tabindex', '-1');
    expect(radio('No guardian')).toHaveAttribute('tabindex', '-1');
  });

  it('puts the first choosable card in the tab order when nothing is chosen', () => {
    renderGroup({ value: null });
    expect(radio('OpenZeppelin')).toHaveAttribute('tabindex', '0');
    screen.getAllByRole('radio').forEach(r => expect(r).toHaveAttribute('aria-checked', 'false'));
  });

  it('moves focus and the choice together with the arrow keys, skipping disabled options', () => {
    const onChange = jest.fn();
    render(<Owner onChange={onChange} />);
    const group = screen.getByRole('radiogroup');

    radio('OpenZeppelin').focus();
    fireEvent.keyDown(group, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenLastCalledWith('gateway');
    expect(radio('Gateway')).toHaveFocus();

    fireEvent.keyDown(group, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenLastCalledWith('none');
    expect(radio('No guardian')).toHaveFocus();

    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('oz');

    fireEvent.keyDown(group, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith('none');

    fireEvent.keyDown(group, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('oz');

    fireEvent.keyDown(group, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('none');
    expect(mockHapticSelection).toHaveBeenCalledTimes(6);
  });

  // The opt-in for a group whose choice acts at once; without it (the case above) arrows still select.
  it('moves focus alone with arrowKeys="focus", leaving the choice to a tap or Enter', () => {
    const onChange = jest.fn();
    const onReselect = jest.fn();
    renderGroup({ onChange, onReselect, arrowKeys: 'focus' });
    const group = screen.getByRole('radiogroup');

    radio('OpenZeppelin').focus();
    fireEvent.keyDown(group, { key: 'ArrowDown' });
    expect(radio('Gateway')).toHaveFocus();
    fireEvent.keyDown(group, { key: 'End' });
    expect(radio('No guardian')).toHaveFocus();
    fireEvent.keyDown(group, { key: 'Home' });
    expect(radio('OpenZeppelin')).toHaveFocus();
    expect(onChange).not.toHaveBeenCalled();
    expect(onReselect).not.toHaveBeenCalled();
    expect(mockHapticSelection).not.toHaveBeenCalled();
    expect(radio('OpenZeppelin')).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(radio('Gateway'));
    expect(onChange).toHaveBeenCalledWith('gateway');
  });

  // #1083: Home landing back on the already-chosen first card is activation too, the same as a
  // tap, and must go through onReselect rather than being swallowed.
  it('calls onReselect, not onChange or the haptic, for Home on the chosen first card', () => {
    const onChange = jest.fn();
    const onReselect = jest.fn();
    renderGroup({ onChange, onReselect });

    radio('OpenZeppelin').focus();
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'Home' });

    expect(onReselect).toHaveBeenCalledWith('oz');
    expect(onReselect).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(mockHapticSelection).not.toHaveBeenCalled();
  });

  it('ignores other keys', () => {
    const onChange = jest.fn();
    render(<Owner onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'a' });
    expect(onChange).not.toHaveBeenCalled();
  });

  // The case above starts with a chosen option, so it never reaches the "no origin" path - where an
  // unhandled key used to select the first option and swallow the event.
  it('ignores other keys when nothing is chosen either', () => {
    const onChange = jest.fn();
    renderGroup({ value: null, onChange });
    const event = createEvent.keyDown(screen.getByRole('radiogroup'), { key: 'a' });
    fireEvent(screen.getByRole('radiogroup'), event);
    expect(onChange).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  // G6b-01: with no origin, BOTH walks start at the first enabled option - ArrowUp must not wrap to
  // the last one, which is what a naive mirror of the ArrowDown fallback would do.
  it('starts either walk at the first enabled option when nothing is chosen', () => {
    const onChange = jest.fn();
    renderGroup({ value: null, onChange });

    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowDown' });
    expect(onChange).toHaveBeenNthCalledWith(1, 'oz');

    radio('OpenZeppelin').blur();
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowUp' });
    expect(onChange).toHaveBeenNthCalledWith(2, 'oz');
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('dips a pressed card on the tab-bar press and pops the check when a card becomes chosen', () => {
    render(<Owner />);
    expect(radio('Gateway')).toHaveAttribute(
      'data-while-tap',
      JSON.stringify({ scale: tabBarMotion.pressScale, transition: tabBarMotion.press })
    );

    const check = (name: string) => radio(name).querySelector('[data-pop]');
    expect(check('OpenZeppelin')).toHaveAttribute('data-pop', 'rest');

    fireEvent.click(radio('Gateway'));
    expect(check('Gateway')).toHaveAttribute('data-pop', 'pop');
    expect(JSON.parse(check('Gateway')!.getAttribute('data-animate')!)).toEqual({ scale: tabBarMotion.iconPopScale });

    fireEvent.transitionEnd(check('Gateway')!);
    expect(check('Gateway')).toHaveAttribute('data-pop', 'rest');
  });

  it('under reduced motion a press does not scale and nothing pops', () => {
    mockReduce = true;
    render(<Owner />);
    expect(radio('Gateway')).not.toHaveAttribute('data-while-tap');
    fireEvent.click(radio('Gateway'));
    const check = radio('Gateway').querySelector('[data-pop]');
    expect(check).toHaveAttribute('data-pop', 'rest');
    expect(JSON.parse(check!.getAttribute('data-animate')!)).toEqual({ scale: 1 });
  });
});

describe('ChoiceCardGroup tiles', () => {
  const items = [
    { id: 'private', title: 'Private', subtitle: 'Hidden', leading: <svg data-testid="lock" /> },
    { id: 'public', title: 'Public', subtitle: 'Visible', leading: <svg data-testid="globe" /> }
  ];

  it("lays two white tiles side by side and fills only the chosen one's icon circle with the flow colour", () => {
    const onChange = jest.fn();
    render(
      <ChoiceCardGroup
        layout="tiles"
        accent="send"
        aria-label="Type"
        items={items}
        value="private"
        onChange={onChange}
      />
    );

    const group = screen.getByRole('radiogroup', { name: 'Type' });
    expect(group).toHaveClass('grid-cols-2');
    expect(group).toHaveAttribute('aria-orientation', 'horizontal');
    const chosen = screen.getByRole('radio', { name: 'Private' });
    expect(chosen).toHaveClass('bg-page', 'before:border-accent-send');
    expect(chosen).not.toHaveClass('bg-fill');
    expect(chosen).toHaveAccessibleDescription('Hidden');
    expect(screen.getByTestId('lock').parentElement).toHaveClass('bg-accent-send', 'text-accent-send-on');
    expect(screen.getByTestId('globe').parentElement).toHaveClass('border-hairline', 'text-ink');

    fireEvent.keyDown(chosen, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('public');
  });
});
