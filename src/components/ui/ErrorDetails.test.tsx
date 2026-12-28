import React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ErrorDetails } from './ErrorDetails';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

const mockClipboardWrite = jest.fn();
jest.mock('@capacitor/clipboard', () => ({
  Clipboard: { write: (...args: unknown[]) => mockClipboardWrite(...args) }
}));

describe('ErrorDetails', () => {
  it('puts a caller-supplied test id on its wrapper', () => {
    render(<ErrorDetails details="Error: request timeout" data-testid="failure-details" />);
    fireEvent.click(screen.getByRole('button', { name: 'showFullError' }));

    // The toggle contains itself, so only the revealed text proves the id is on the wrapper.
    const wrapper = screen.getByTestId('failure-details');
    expect(wrapper).toContainElement(screen.getByRole('button', { name: 'hideFullError' }));
    expect(wrapper).toContainElement(screen.getByText('Error: request timeout'));
  });

  it('hides the details until the toggle is pressed, and hides them again', () => {
    render(<ErrorDetails details="Error: request timeout" />);

    const toggle = screen.getByRole('button', { name: 'showFullError' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Error: request timeout')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    const shown = screen.getByText('Error: request timeout');
    expect(screen.getByRole('button', { name: 'hideFullError' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'hideFullError' })).toHaveAttribute('aria-controls', shown.id);

    fireEvent.click(screen.getByRole('button', { name: 'hideFullError' }));
    expect(screen.queryByText('Error: request timeout')).not.toBeInTheDocument();
  });

  it('wraps a long unbreakable token instead of widening its box', () => {
    const token = `0x${'ab'.repeat(100)}`;
    render(<ErrorDetails details={token} />);
    fireEvent.click(screen.getByRole('button', { name: 'showFullError' }));

    // `anywhere`, not `break-word`: only it lowers min-content width, which a fit-content box sizes to.
    expect(screen.getByText(token)).toHaveClass('wrap-anywhere', 'select-text');
  });

  it.each([[undefined], ['']])('renders nothing for details %p', details => {
    const { container } = render(<ErrorDetails details={details} />);
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    [undefined, undefined],
    ['', ''],
    [undefined, '']
  ])('renders nothing with details %p and report %p', (details, report) => {
    const { container } = render(<ErrorDetails details={details} report={report} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ErrorDetails copy action', () => {
  beforeEach(() => {
    mockClipboardWrite.mockReset().mockResolvedValue(undefined);
  });

  it('copies the report when one is given', async () => {
    const report = 'Miden Wallet error report\nError: x';
    render(<ErrorDetails details="Error: request timeout" report={report} />);

    fireEvent.click(screen.getByTestId('error-details-copy'));

    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledTimes(1));
    expect(mockClipboardWrite).toHaveBeenCalledWith({ string: report });
  });

  it('copies the details when no report is given', async () => {
    render(<ErrorDetails details="Error: request timeout" />);

    fireEvent.click(screen.getByTestId('error-details-copy'));

    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledWith({ string: 'Error: request timeout' }));
  });

  it('renders the copy action alone for a report with no details', () => {
    render(<ErrorDetails report="Miden Wallet error report" />);

    expect(screen.getByTestId('error-details-copy')).toHaveTextContent('copyErrorDetails');
    expect(screen.queryByRole('button', { name: 'showFullError' })).not.toBeInTheDocument();
  });

  it('says copied after a successful copy', async () => {
    render(<ErrorDetails details="Error: request timeout" />);

    fireEvent.click(screen.getByTestId('error-details-copy'));

    await waitFor(() => expect(screen.getByTestId('error-details-copy')).toHaveTextContent('copied'));
  });

  it('says the copy failed after a failed copy', async () => {
    mockClipboardWrite.mockRejectedValueOnce(new Error('denied'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<ErrorDetails details="Error: request timeout" />);

      fireEvent.click(screen.getByTestId('error-details-copy'));

      await waitFor(() => expect(screen.getByTestId('error-details-copy')).toHaveTextContent('copyErrorDetailsFailed'));
    } finally {
      consoleError.mockRestore();
    }
  });
});
