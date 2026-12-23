import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { reducedMotionTransition, springs } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';

import { InfoHint, InfoHintTrigger } from './InfoHint';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

jest.mock('app/icons/v2', () => ({
  IconName: { Information: 'information' },
  Icon: ({ name }: { name: string }) => <svg data-testid="icon" data-name={name} />
}));

// framer-motion's presence machinery is not what this component is about: swap it for a plain
// div that surfaces the transition, and render children unconditionally inside AnimatePresence
// so an exit never leaves a bubble behind in the DOM.
let mockReduceMotion = false;
jest.mock('framer-motion', () => ({
  __esModule: true,
  useReducedMotion: () => mockReduceMotion,
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  motion: {
    div: ({ children, transition, ...rest }: any) => (
      <div data-transition={JSON.stringify(transition ?? null)} {...rest}>
        {children}
      </div>
    )
  }
}));

const renderHint = (body = 'The exact fee depends on the transaction.') =>
  render(
    <InfoHint label="More information about Max network fee" data-testid="fee-hint">
      {body}
    </InfoHint>
  );

const trigger = () => screen.getByTestId('fee-hint');

describe('InfoHint', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReduceMotion = false;
  });

  it('renders a labelled button with the info glyph and no bubble until it is asked for', () => {
    renderHint();

    expect(trigger()).toHaveAttribute('aria-label', 'More information about Max network fee');
    expect(trigger().tagName).toBe('BUTTON');
    expect(screen.getByTestId('icon')).toHaveAttribute('data-name', 'information');
    expect(screen.queryByText(/exact fee/)).not.toBeInTheDocument();
  });

  it('takes a 44px hit area around its 24px circle without growing the row', () => {
    renderHint();

    expect(trigger()).toHaveClass('size-6', 'relative', 'rounded-full', 'focus-visible:ring-2');
    expect(trigger()).toHaveClass(
      'before:absolute',
      'before:size-11',
      'before:left-1/2',
      'before:top-1/2',
      'before:-translate-x-1/2',
      'before:-translate-y-1/2'
    );
  });

  it('opens the bubble on tap, with a haptic', () => {
    renderHint();

    fireEvent.click(trigger());

    expect(screen.getByText('The exact fee depends on the transaction.')).toBeInTheDocument();
    expect(hapticLight).toHaveBeenCalledTimes(1);
  });

  it('describes the trigger by the open bubble, so the note is read with its own row', () => {
    renderHint();

    fireEvent.click(trigger());

    const describedBy = trigger().getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toHaveTextContent('The exact fee depends');
  });

  it('closes again on a second tap of the trigger', () => {
    renderHint();

    fireEvent.click(trigger());
    fireEvent.click(trigger());

    expect(screen.queryByText(/exact fee/)).not.toBeInTheDocument();
  });

  it('closes on Escape', () => {
    renderHint();

    fireEvent.click(trigger());
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByText(/exact fee/)).not.toBeInTheDocument();
  });

  it('closes on a tap outside the bubble', () => {
    renderHint();

    fireEvent.click(trigger());
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);

    expect(screen.queryByText(/exact fee/)).not.toBeInTheDocument();
  });

  it('springs the bubble in on the tab-bar spring', () => {
    renderHint();

    fireEvent.click(trigger());

    const bubble = screen.getByText(/exact fee/);
    expect(JSON.parse(bubble.getAttribute('data-transition') as string)).toEqual(springs.tabSwitch);
  });

  it('appears instantly when the user asks for reduced motion', () => {
    mockReduceMotion = true;
    renderHint();

    fireEvent.click(trigger());

    const transition = JSON.parse(screen.getByText(/exact fee/).getAttribute('data-transition') as string);
    expect(transition).toEqual(reducedMotionTransition);
  });

  it('wears the same bubble as a popover panel: 12px semibold, with the soft pointer cleared from corners', () => {
    const { BubblePointer, bubblePointer } = require('./BubblePointer') as typeof import('./BubblePointer');
    const pointerRef = React.createRef<SVGSVGElement>();
    const middleware = bubblePointer(pointerRef);
    expect(middleware.name).toBe('arrow');
    expect((middleware.options as unknown[])[0]).toEqual({ element: pointerRef, padding: 16 });

    const { container } = render(<BubblePointer placement="top" data={{ arrow: { x: 24, centerOffset: 0 } }} />);
    const flipped = container.querySelector('[data-slot=pointer]');
    expect(flipped).toHaveClass('top-full', 'rotate-180');
    expect(flipped).toHaveStyle({ left: '24px' });

    renderHint();
    fireEvent.click(trigger());
    const panel = screen.getByRole('tooltip').firstElementChild;
    expect(panel).toHaveClass('rounded-2xl', 'border-hairline', 'bg-page', 'p-3', 'text-bubble');
    expect(panel?.querySelector('[data-slot=pointer]')).toHaveClass('bottom-full');
  });

  it('stops click propagation into enclosing clickable parents', () => {
    const parentClick = jest.fn();
    render(
      <div onClick={parentClick}>
        <InfoHint label="More information about Max network fee" data-testid="fee-hint">
          The exact fee depends on the transaction.
        </InfoHint>
      </div>
    );

    fireEvent.click(trigger());
    expect(screen.getByText('The exact fee depends on the transaction.')).toBeInTheDocument();
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
  });
});

describe('InfoHintTrigger', () => {
  // InfoHint anchors its bubble to the button through this ref, and a sheet's caller passes its own
  // aria state and tap handler, so both have to land on the button itself.
  it('forwards its ref and props to the button', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const onClick = jest.fn();
    render(<InfoHintTrigger ref={ref} label="About Test iETH" aria-expanded={false} onClick={onClick} />);

    const button = screen.getByRole('button', { name: 'About Test iETH' });
    expect(ref.current).toBe(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('stops click propagation into enclosing clickable parents', () => {
    const parentClick = jest.fn();
    const triggerClick = jest.fn();
    render(
      <div onClick={parentClick}>
        <InfoHintTrigger label="More info" onClick={triggerClick} />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'More info' }));
    expect(triggerClick).toHaveBeenCalledTimes(1);
    expect(hapticLight).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
  });
});
