import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import SearchInputDefault, { SearchInput } from './SearchInput';

// SearchInput now pulls in i18n (for the clear button's aria-label) and the icon
// set (for the clear icon), so both are stubbed. `t` echoes the key back.
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <svg data-testid={`icon-${name}`} />,
  IconName: { CloseCircleFill: 'close-circle-fill', Search: 'search' }
}));

const getInput = () => screen.getByRole('textbox') as HTMLInputElement;

describe('SearchInput — exports & defaults', () => {
  it('exposes the same component as the default and named export', () => {
    expect(SearchInputDefault).toBe(SearchInput);
  });

  it('renders a text input wired to the value prop', () => {
    render(<SearchInput value="hello" onChange={jest.fn()} />);

    const input = getInput();
    expect(input.tagName).toBe('INPUT');
    expect(input.getAttribute('type')).toBe('text');
    expect(input.value).toBe('hello');
  });

  it('uses the default "Search" placeholder and mirrors it into aria-label', () => {
    render(<SearchInput value="" onChange={jest.fn()} />);

    const input = getInput();
    expect(input.getAttribute('placeholder')).toBe('Search');
    expect(input.getAttribute('aria-label')).toBe('Search');
    // aria-label default also makes the input queryable by that accessible name.
    expect(screen.getByLabelText('Search')).toBe(input);
  });

  it('honours a custom placeholder for both placeholder and aria-label', () => {
    render(<SearchInput value="" onChange={jest.fn()} placeholder="Find a token" />);

    const input = getInput();
    expect(input.getAttribute('placeholder')).toBe('Find a token');
    expect(input.getAttribute('aria-label')).toBe('Find a token');
  });
});

describe('SearchInput — container & input classes', () => {
  it('draws one bar at both sizes: a surface with a hairline edge and a search glyph', () => {
    const { container, rerender } = render(<SearchInput value="" onChange={jest.fn()} />);
    const wrapper = container.firstChild as HTMLElement;

    // No fill: the page under a hairline edge, which turns accent (drawn inside) while typing.
    expect(wrapper).toHaveClass('bg-page', 'border', 'border-hairline');
    expect(wrapper.className).not.toContain('bg-fill');
    expect(wrapper).toHaveClass('focus-within:border-accent-primary', 'focus-within:ring-inset');
    expect(wrapper.className).toContain('rounded-full');
    expect(wrapper.className).toContain('h-11');
    expect(screen.getByTestId('icon-search')).toBeInTheDocument();

    rerender(<SearchInput value="" onChange={jest.fn()} size="sm" />);
    expect(wrapper.className).toContain('h-9');
    expect(wrapper.className).toContain('bg-page');
  });

  it('appends a caller-supplied className onto the base container classes', () => {
    const { container } = render(<SearchInput value="" onChange={jest.fn()} className="my-extra-class" />);
    const wrapper = container.firstChild as HTMLElement;

    expect(wrapper.className).toContain('my-extra-class');
    expect(wrapper.className).toContain('bg-page');
  });

  it('keeps typed text at 16px and left-aligned, so iOS does not zoom on focus', () => {
    render(<SearchInput value="" onChange={jest.fn()} />);
    const input = getInput();

    expect(input).toHaveClass('text-body');
    expect(input.className).not.toContain('text-center');
    expect(input.className).toContain('outline-none');
  });

  it('forwards data-testid to the input when provided', () => {
    render(<SearchInput value="" onChange={jest.fn()} data-testid="token-search" />);

    const input = screen.getByTestId('token-search');
    expect(input.tagName).toBe('INPUT');
    expect(input).toBe(getInput());
  });

  it('omits data-testid on the input when not provided', () => {
    render(<SearchInput value="" onChange={jest.fn()} />);

    expect(getInput().hasAttribute('data-testid')).toBe(false);
  });
});

describe('SearchInput — onChange behaviour', () => {
  it('calls onChange with the new input value on every change', () => {
    const onChange = jest.fn();
    render(<SearchInput value="" onChange={onChange} />);

    fireEvent.change(getInput(), { target: { value: 'abc' } });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('abc');
  });
});

describe('SearchInput — autoFocus', () => {
  it('renders without autoFocus by default', () => {
    render(<SearchInput value="" onChange={jest.fn()} />);
    // jsdom does not focus non-autoFocus inputs on mount.
    expect(document.activeElement).not.toBe(getInput());
  });

  it('focuses the input on mount when autoFocus is set', () => {
    render(<SearchInput value="" onChange={jest.fn()} autoFocus />);
    expect(document.activeElement).toBe(getInput());
  });
});

describe('SearchInput — inputMode variants', () => {
  it('leaves inputMode/autocapitalize/autocorrect/spellcheck unset when inputMode is undefined', () => {
    render(<SearchInput value="" onChange={jest.fn()} />);

    const input = getInput();
    expect(input.getAttribute('inputmode')).toBeNull();
    expect(input.getAttribute('autocapitalize')).toBeNull();
    expect(input.getAttribute('autocorrect')).toBeNull();
    // spellCheck undefined leaves the DOM property at its default (true) with no explicit attribute.
    expect(input.getAttribute('spellcheck')).not.toBe('false');
  });

  it('sets inputMode="text" without the URL-specific hardening attributes', () => {
    render(<SearchInput value="" onChange={jest.fn()} inputMode="text" />);

    const input = getInput();
    expect(input.getAttribute('inputmode')).toBe('text');
    expect(input.getAttribute('autocapitalize')).toBeNull();
    expect(input.getAttribute('autocorrect')).toBeNull();
    expect(input.getAttribute('spellcheck')).not.toBe('false');
  });

  it('sets inputMode="search" without the URL-specific hardening attributes', () => {
    render(<SearchInput value="" onChange={jest.fn()} inputMode="search" />);

    const input = getInput();
    expect(input.getAttribute('inputmode')).toBe('search');
    expect(input.getAttribute('autocapitalize')).toBeNull();
    expect(input.getAttribute('autocorrect')).toBeNull();
  });

  it('disables autocapitalize/autocorrect/spellcheck for inputMode="url"', () => {
    render(<SearchInput value="" onChange={jest.fn()} inputMode="url" />);

    const input = getInput();
    expect(input.getAttribute('inputmode')).toBe('url');
    expect(input.getAttribute('autocapitalize')).toBe('none');
    expect(input.getAttribute('autocorrect')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
  });
});

describe('SearchInput — Enter/onSubmit handling', () => {
  it('does not attach a keydown handler when onSubmit is omitted (Enter is a no-op)', () => {
    render(<SearchInput value="q" onChange={jest.fn()} />);

    // No handler wired: pressing Enter must not throw and preventDefault stays unset.
    const event = fireEvent.keyDown(getInput(), { key: 'Enter' });
    expect(event).toBe(true); // not prevented (fireEvent returns false only when defaultPrevented)
  });

  it('calls onSubmit and prevents default when Enter is pressed', () => {
    const onSubmit = jest.fn();
    render(<SearchInput value="q" onChange={jest.fn()} onSubmit={onSubmit} />);

    const notPrevented = fireEvent.keyDown(getInput(), { key: 'Enter' });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    // preventDefault was called, so fireEvent reports the event as prevented (returns false).
    expect(notPrevented).toBe(false);
  });

  it('leaves Escape to the input method while composing', () => {
    const onEscape = jest.fn();
    render(<SearchInput value="q" onChange={jest.fn()} onEscape={onEscape} />);

    expect(fireEvent.keyDown(getInput(), { key: 'Escape', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(getInput(), { key: 'Escape', keyCode: 229 })).toBe(true);
    expect(onEscape).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(getInput(), { key: 'Escape' })).toBe(false);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('skips the IME commit but still submits a Gboard Enter key', () => {
    const onSubmit = jest.fn();
    render(<SearchInput value="q" onChange={jest.fn()} onSubmit={onSubmit} />);

    expect(fireEvent.keyDown(getInput(), { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(getInput(), { key: 'Enter', keyCode: 13, isComposing: true })).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('ignores non-Enter keys while onSubmit is provided', () => {
    const onSubmit = jest.fn();
    render(<SearchInput value="q" onChange={jest.fn()} onSubmit={onSubmit} />);

    const notPrevented = fireEvent.keyDown(getInput(), { key: 'a' });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true); // default not prevented for non-Enter keys
  });
});

describe('SearchInput — mobile enter key (regression)', () => {
  it('labels the return key Done when there is no submit action', () => {
    render(<SearchInput value="" onChange={jest.fn()} />);
    expect(getInput().getAttribute('enterkeyhint')).toBe('done');
  });

  it('labels the return key Search when an onSubmit is wired', () => {
    render(<SearchInput value="" onChange={jest.fn()} onSubmit={jest.fn()} />);
    expect(getInput().getAttribute('enterkeyhint')).toBe('search');
  });

  it('labels the return key Go in url mode with an onSubmit', () => {
    render(<SearchInput value="" onChange={jest.fn()} onSubmit={jest.fn()} inputMode="url" />);
    expect(getInput().getAttribute('enterkeyhint')).toBe('go');
  });
});

describe('SearchInput — clear button & placeholder hint (#503)', () => {
  it('shows the clear (X) button only when there is a value, and clears the input on click', () => {
    const onChange = jest.fn();
    const { rerender } = render(<SearchInput value="" onChange={onChange} placeholder="Search" />);
    expect(screen.queryByLabelText('clear')).toBeNull(); // nothing to clear yet

    rerender(<SearchInput value="usdc" onChange={onChange} placeholder="Search" />);
    const clearBtn = screen.getByLabelText('clear');
    expect(clearBtn).toBeInTheDocument();

    fireEvent.click(clearBtn);
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('refocuses the input after clearing so the user can keep typing', () => {
    render(<SearchInput value="usdc" onChange={jest.fn()} placeholder="Search" />);
    fireEvent.click(screen.getByLabelText('clear'));
    expect(document.activeElement).toBe(getInput());
  });

  it('reserves right padding for the clear button only when there is a value', () => {
    const { rerender } = render(<SearchInput value="" onChange={jest.fn()} />);
    expect(getInput().className).toContain('pr-4');
    expect(getInput().className).not.toContain('pr-11');

    rerender(<SearchInput value="x" onChange={jest.fn()} />);
    expect(getInput().className).toContain('pr-11');
    expect(getInput().className).not.toContain('pr-4');
  });

  it("styles the placeholder as a muted hint at the typed text's weight", () => {
    render(<SearchInput value="" onChange={jest.fn()} placeholder="Search for tokens" />);
    const input = getInput();
    expect(input).toHaveClass('placeholder:text-muted');
    // must NOT match the bold weight of a real value
    expect(input.className).not.toContain('placeholder:font-bold');
  });

  it('hides the placeholder while the field is focused, and keeps its text for when focus leaves', () => {
    render(<SearchInput value="" onChange={jest.fn()} placeholder="Search for tokens" />);
    const input = getInput();
    expect(input).toHaveClass('placeholder:text-muted', 'focus:placeholder:text-transparent');

    fireEvent.focus(input);
    expect(input).toHaveAttribute('placeholder', 'Search for tokens');
    fireEvent.blur(input);
    expect(input).toHaveAttribute('placeholder', 'Search for tokens');
  });

  it('draws its clear action with the shared 44px button, the glyph where the 32px one had it', () => {
    render(<SearchInput value="usdc" onChange={jest.fn()} />);
    expect(screen.getByLabelText('clear')).toHaveClass(
      'h-11',
      'w-11',
      'absolute',
      'right-0',
      'top-1/2',
      '-translate-y-1/2'
    );
  });
});

describe('SearchInput — Escape', () => {
  it('calls onEscape on Escape, and not on other keys', () => {
    const onEscape = jest.fn();
    render(<SearchInput value="abc" onChange={jest.fn()} onEscape={onEscape} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'a' });
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('still submits on Enter alongside onEscape', () => {
    const onSubmit = jest.fn();
    const onEscape = jest.fn();
    render(<SearchInput value="abc" onChange={jest.fn()} onSubmit={onSubmit} onEscape={onEscape} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onEscape).not.toHaveBeenCalled();
  });

  it('forwards external inputRef stably across rerenders', () => {
    const ref: React.MutableRefObject<HTMLInputElement | null> = { current: null };
    const { rerender } = render(<SearchInput value="" onChange={jest.fn()} inputRef={ref} />);
    const firstNode = ref.current;
    expect(firstNode).toBe(screen.getByRole('textbox'));

    rerender(<SearchInput value="eth" onChange={jest.fn()} inputRef={ref} />);
    expect(ref.current).toBe(firstNode);
    expect(getInput()).toBe(firstNode);
    expect(firstNode?.isConnected).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /clear/i }));
    expect(document.activeElement).toBe(firstNode);
  });
});
