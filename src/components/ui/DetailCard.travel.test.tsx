import React, { useState } from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { DetailCard, DetailDisclosure, DetailRow } from './DetailCard';

jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('components/TokenLogo', () => ({ TokenLogo: () => null }));

const mockReducedMotion = { value: false };
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReducedMotion.value
}));

const Harness: React.FC = () => {
  const [open, setOpen] = useState(false);
  return (
    <DetailCard>
      <DetailDisclosure
        title="Advanced options"
        summary="Private"
        summarySub="In 7 days"
        summaryPlacement="end"
        travel
        open={open}
        onOpenChange={setOpen}
        data-testid="disc"
      >
        <DetailRow label="Transfer type">
          <span data-travel="summary">Private</span>
        </DetailRow>
        <DetailRow label="Expires">
          <span data-travel="summarySub">In 7 days</span>
        </DetailRow>
      </DetailDisclosure>
    </DetailCard>
  );
};

const travellers = () => document.querySelectorAll('[data-traveller]').length;
const toggle = () => fireEvent.click(screen.getByTestId('disc-toggle'));

beforeEach(() => {
  mockReducedMotion.value = false;
});

describe('DetailDisclosure travel', () => {
  it('carries both values into the rows, then leaves only the real rows at rest', async () => {
    render(<Harness />);
    expect(screen.getByTestId('disc-summary')).toHaveTextContent('PrivateIn 7 days');
    expect(screen.queryByText('Transfer type')).not.toBeInTheDocument();

    toggle();
    expect(screen.getByTestId('disc-toggle')).toHaveAttribute('aria-expanded', 'true');
    expect(travellers()).toBe(2);
    expect(screen.getByText('Transfer type')).toBeInTheDocument();

    await waitFor(() => expect(travellers()).toBe(0), { timeout: 3000 });
    expect(screen.getAllByText('Private')).toHaveLength(1);
    expect(screen.getByTestId('disc-summary')).toBeEmptyDOMElement();
    expect(screen.getByTestId('disc-toggle').style.height).toBe('');
  });

  it('turns round when tapped halfway and ends closed, with the summary back', async () => {
    render(<Harness />);
    toggle();
    toggle();

    await waitFor(() => expect(travellers()).toBe(0), { timeout: 3000 });
    expect(screen.queryByText('Transfer type')).not.toBeInTheDocument();
    expect(screen.getByTestId('disc-summary')).toHaveTextContent('PrivateIn 7 days');
  });

  it('opens at once, with nothing travelling, under reduced motion', () => {
    mockReducedMotion.value = true;
    render(<Harness />);
    toggle();

    expect(travellers()).toBe(0);
    expect(screen.getByText('Transfer type')).toBeInTheDocument();
    expect(screen.getByTestId('disc-summary')).toBeEmptyDOMElement();
  });
});
