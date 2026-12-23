import React, { useState } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { hapticSelection } from 'lib/mobile/haptics';

import { PrivateBridgeWaitStep } from './PrivateBridgeWaitStep';
import { chartX, CROWD, installBrowser, pointer } from './test-utils';

let mockReduce = false;
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduce
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: jest.requireActual('./test-utils').translate })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn(), hapticSelection: jest.fn() }));

const NOW = new Date(2026, 11, 23, 17, 27).getTime();
const onContinue = jest.fn();
const onHowItWorks = jest.fn();

const Step: React.FC<{ start?: number; intro?: boolean }> = ({ start = 24, intro }) => {
  const [hours, setHours] = useState(start);
  return (
    <PrivateBridgeWaitStep
      crowd={CROWD}
      hours={hours}
      onHoursChange={setHours}
      now={NOW}
      intro={intro}
      onBack={jest.fn()}
      onHowItWorks={onHowItWorks}
      onContinue={() => onContinue(hours)}
    />
  );
};

const slider = () => screen.getByRole('slider');
const chart = () => screen.getByTestId('private-bridge-chart');
const selected = () => Number(slider().getAttribute('aria-valuenow'));
const level = () => screen.getByTestId('private-bridge-level').getAttribute('data-level');

beforeEach(() => {
  mockReduce = false;
  jest.clearAllMocks();
  installBrowser();
});

describe('PrivateBridgeWaitStep', () => {
  it('shows the wait, the crowd and the level, and says them on the slider', () => {
    render(<Step />);
    expect(screen.getByTestId('private-bridge-wait-hours')).toHaveTextContent('24 hours');
    expect(screen.getByTestId('private-bridge-wait-crowd')).toHaveTextContent('up to154');
    expect(screen.getByText('33 on a quiet day')).toBeInTheDocument();
    expect(level()).toBe('strong');
    const text = slider().getAttribute('aria-valuetext');
    expect(text).toContain('24 hours. Arrives tomorrow, about');
    expect(text).toContain('Privacy: Strong. Up to 154. 33 on a quiet day');
  });

  it.each([
    ['ArrowRight', 25],
    ['ArrowUp', 25],
    ['ArrowLeft', 23],
    ['ArrowDown', 23],
    ['PageUp', 30],
    ['PageDown', 18],
    ['Home', 1],
    ['End', 72]
  ])('moves with %s to %i hours', (key, hours) => {
    render(<Step />);
    fireEvent.keyDown(slider(), { key });
    expect(selected()).toBe(hours);
  });

  it('stays inside 1 to 72 hours and leaves other keys alone', () => {
    render(<Step start={72} />);
    fireEvent.keyDown(slider(), { key: 'PageUp' });
    expect(selected()).toBe(72);
    expect(fireEvent.keyDown(slider(), { key: 'Tab' })).toBe(true);
  });

  it('drags the loaf, and the numbers follow it', async () => {
    render(<Step />);
    pointer(slider(), 'pointerdown', chartX(24));
    pointer(chart(), 'pointermove', chartX(27));
    expect(selected()).toBe(27);
    pointer(chart(), 'pointermove', chartX(8));
    pointer(chart(), 'pointerup', chartX(8));
    expect(selected()).toBe(8);
    await waitFor(() => expect(screen.getByTestId('private-bridge-wait-hours')).toHaveTextContent(/^8 hours$/));
    expect(level()).toBe('good');
  });

  it('gives a tick at a marked hour and at a new level, and no tick between them', () => {
    render(<Step start={30} />);
    fireEvent.keyDown(slider(), { key: 'ArrowRight' });
    expect(hapticSelection).not.toHaveBeenCalled();
    fireEvent.keyDown(slider(), { key: 'Home' });
    expect(hapticSelection).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(slider(), { key: 'End' });
    expect(hapticSelection).toHaveBeenCalledTimes(2);
  });

  it('does not take a touch on the chart until it moves to the side', () => {
    render(<Step />);
    pointer(chart(), 'pointerdown', chartX(40), 'touch');
    pointer(chart(), 'pointermove', chartX(40) + 3, 'touch');
    expect(selected()).toBe(24);
    pointer(chart(), 'pointermove', chartX(44), 'touch');
    expect(selected()).toBe(44);
  });

  it('jumps to a tapped hour', () => {
    render(<Step />);
    pointer(chart(), 'pointerdown', chartX(40), 'touch');
    pointer(chart(), 'pointerup', chartX(40), 'touch');
    expect(selected()).toBe(40);
  });

  it('restores the wait when the system takes the touch', () => {
    render(<Step />);
    pointer(slider(), 'pointerdown', chartX(24), 'touch');
    pointer(chart(), 'pointermove', chartX(35), 'touch');
    expect(selected()).toBe(35);
    pointer(chart(), 'pointercancel', chartX(35), 'touch');
    expect(selected()).toBe(24);
  });

  it('keeps the selected wait while the opening move runs', async () => {
    render(<Step intro />);
    expect(screen.getByTestId('private-bridge-wait-hours')).toHaveTextContent('1 hour');
    fireEvent.click(screen.getByTestId('private-bridge-wait-continue'));
    expect(onContinue).toHaveBeenCalledWith(24);
    await waitFor(() => expect(screen.getByTestId('private-bridge-wait-hours')).toHaveTextContent('24 hours'), {
      timeout: 4000
    });
  });

  it('has no opening move with reduced motion', () => {
    mockReduce = true;
    render(<Step intro />);
    expect(screen.getByTestId('private-bridge-wait-hours')).toHaveTextContent('24 hours');
  });

  it('opens the story again', () => {
    render(<Step />);
    fireEvent.click(screen.getByRole('button', { name: 'How it works' }));
    expect(onHowItWorks).toHaveBeenCalled();
  });
});
