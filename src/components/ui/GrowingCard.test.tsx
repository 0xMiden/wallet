import React, { useRef, useState } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AnimatePresence } from 'framer-motion';

import { CardStage, GrowingCard, type CarrySource } from './GrowingCard';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

const onShown = jest.fn();
const button = document.createElement('button');

const Host = () => {
  const [open, setOpen] = useState(true);
  const leaveTo = useRef<'button' | 'page'>('button');
  const carryFrom = useRef<CarrySource | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <AnimatePresence>
        {open && (
          <GrowingCard
            button={button}
            buttonIcon={<i />}
            leaveTo={leaveTo}
            onClose={() => setOpen(false)}
            onShown={onShown}
            header={<Dialog.Title>Helper</Dialog.Title>}
            footer={<input aria-label="Message" />}
            stage="start"
            carryFrom={carryFrom}
            data-testid="card"
          >
            <CardStage stage="start">Ask</CardStage>
          </GrowingCard>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
};

/** jsdom has no PointerEvent: a MouseEvent of that type keeps the button and the position. */
const pointer = (type: string, clientY: number) =>
  fireEvent(screen.getByText('Ask'), new MouseEvent(type, { bubbles: true, button: 0, clientY }));

describe('GrowingCard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    HTMLElement.prototype.setPointerCapture = jest.fn();
    render(<Host />);
  });

  it('stands in for the button while it is on screen, and gives it back when it has gone', async () => {
    expect(screen.getByRole('dialog', { name: 'Helper' })).toHaveTextContent('Ask');
    expect(onShown).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId('card'));
    await waitFor(() => expect(screen.queryByTestId('card')).toBeNull(), { timeout: 3000 });
    expect(onShown).toHaveBeenLastCalledWith(false);
  });

  it('closes on Escape', async () => {
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('card')).toBeNull(), { timeout: 3000 });
  });

  it('goes away when it is pulled down past its limit', async () => {
    pointer('pointerdown', 100);
    pointer('pointermove', 120);
    pointer('pointermove', 400);
    pointer('pointerup', 400);
    await waitFor(() => expect(screen.queryByTestId('card')).toBeNull(), { timeout: 3000 });
  });

  it('stays when it is pulled up', () => {
    pointer('pointerdown', 400);
    pointer('pointermove', 380);
    pointer('pointermove', 200);
    pointer('pointerup', 200);
    expect(screen.getByTestId('card')).toHaveAttribute('data-state', 'open');
  });

  it('disables pointer events on closing overlay layers', () => {
    expect(screen.getByTestId('card')).toHaveClass('data-[state=closed]:pointer-events-none');
  });
});
