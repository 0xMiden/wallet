import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import fs from 'fs';
import path from 'path';

import { PageHeader } from './PageHeader';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));
jest.mock('app/icons/v2', () => ({
  Icon: ({ name, size, className, fill }: { name: string; size?: string; className?: string; fill?: string }) => (
    <svg data-testid={`icon-${name}`} data-size={size} data-fill={fill} className={className} />
  ),
  IconName: { ArrowLeft: 'arrow-left', ChevronLeft: 'chevron-left', Close: 'close' }
}));

it('puts back, title, actions and close in one 60px row', () => {
  const onBack = jest.fn();
  const onClose = jest.fn();
  render(<PageHeader title="Address Book" onBack={onBack} onClose={onClose} actions={<span>edit</span>} />);

  const header = screen.getByRole('banner');
  expect(header).toHaveClass('min-h-15');
  // At least 60px, and taller for a second title line (two 36px lines), so a long title never runs
  // onto the rule below.
  expect(header).not.toHaveClass('h-15');
  // The inset rule under the title, a sibling of the row so the row keeps its height.
  expect(header.nextElementSibling).toHaveClass('h-1', 'rounded-full', 'bg-fill');
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Address Book');
  expect(header).toHaveTextContent('edit');

  expect(screen.getByTestId('page-back')).toHaveClass('border', 'border-hairline', 'rounded-full');
  expect(screen.getByTestId('page-back')).not.toHaveClass('bg-fill');
  expect(screen.getByTestId('page-back')).toHaveClass('h-11', 'w-11');

  fireEvent.click(screen.getByTestId('page-back'));
  fireEvent.click(screen.getByTestId('page-close'));
  expect(onBack).toHaveBeenCalled();
  expect(onClose).toHaveBeenCalled();
});

it("insets the rule with the row: the caller's margin holds both", () => {
  render(<PageHeader className="px-4" title="Keys" onBack={jest.fn()} />);
  const header = screen.getByRole('banner');
  const rule = header.nextElementSibling;
  expect(rule).toHaveClass('h-1', 'rounded-full', 'bg-fill');
  expect(rule!.closest('.px-4')).not.toBeNull();
  expect(header).not.toHaveClass('px-4');
});

it('draws back as a 24px back-glyph arrow in an outlined circle and close as a 24px ink glyph', () => {
  const source = fs.readFileSync(path.join(__dirname, 'PageHeader.tsx'), 'utf8');
  expect(source).toContain('appearance="back"');
  expect(source).not.toContain('className="text-back-glyph"');

  render(<PageHeader title="New contact" onBack={jest.fn()} onClose={jest.fn()} />);

  // The `back` appearance paints `text-back-glyph`; the glyph inherits it through `currentColor`.
  const backButton = screen.getByTestId('page-back');
  expect(backButton).toHaveClass('text-back-glyph');
  const back = screen.getByTestId('icon-arrow-left');
  expect(backButton).toContainElement(back);
  expect(back).toHaveAttribute('data-fill', 'currentColor');
  expect(back).toHaveAttribute('data-size', 'md');

  const closeButton = screen.getByTestId('page-close');
  expect(closeButton).toHaveClass('text-ink');
  const close = screen.getByTestId('icon-close');
  expect(close).toHaveAttribute('data-fill', 'currentColor');
  expect(close).toHaveAttribute('data-size', 'md');
});

it('renders no heading without a title', () => {
  render(<PageHeader onBack={jest.fn()} />);
  expect(screen.queryByRole('heading')).not.toBeInTheDocument();
});

it('focuses the title on mount when asked, so the new page is announced', () => {
  render(<PageHeader title="Language" focusTitleOnMount />);
  expect(document.activeElement).toBe(screen.getByRole('heading'));
});

it('stacks a subtitle under the title, one line each, so the row keeps its height', () => {
  render(<PageHeader title="Dummy Lending" subtitle="USDC on Ethereum" onBack={jest.fn()} />);

  const heading = screen.getByRole('heading', { level: 1 });
  expect(heading).toHaveTextContent(/^Dummy Lending$/);
  expect(heading).toHaveClass('truncate', 'text-title-tab');
  const subtitle = screen.getByText('USDC on Ethereum');
  expect(subtitle).toHaveClass('truncate', 'text-caption-heading', 'text-muted');
  expect(subtitle.parentElement).toBe(heading.parentElement);
});

it('keeps the two-line clamped title when there is no subtitle', () => {
  render(<PageHeader title="Language" />);

  expect(screen.getByRole('heading')).toHaveClass('line-clamp-2');
});

it('keeps the focused title the same element when a subtitle arrives or leaves', () => {
  const { rerender } = render(<PageHeader title="Dummy Lending" focusTitleOnMount />);
  const heading = screen.getByRole('heading', { level: 1 });
  expect(document.activeElement).toBe(heading);

  rerender(<PageHeader title="Dummy Lending" subtitle="USDC on Ethereum" focusTitleOnMount />);
  expect(document.activeElement).toBe(heading);
  expect(screen.getByRole('heading', { level: 1 })).toBe(heading);

  rerender(<PageHeader title="Dummy Lending" focusTitleOnMount />);
  expect(document.activeElement).toBe(heading);
  expect(heading).toHaveClass('line-clamp-2');
});

it('disables the back button and suppresses onBack when backDisabled is true', () => {
  const onBack = jest.fn();
  const { rerender } = render(<PageHeader title="Spending" onBack={onBack} backDisabled />);

  expect(screen.getByTestId('page-back')).toBeDisabled();
  fireEvent.click(screen.getByTestId('page-back'));
  expect(onBack).not.toHaveBeenCalled();

  rerender(<PageHeader title="Spending" onBack={onBack} backDisabled={false} />);
  expect(screen.getByTestId('page-back')).toBeEnabled();
  fireEvent.click(screen.getByTestId('page-back'));
  expect(onBack).toHaveBeenCalledTimes(1);
});

it('gives back and close the same width, so a centred title sits on the centre line', () => {
  render(<PageHeader title="Review" align="center" onBack={jest.fn()} onClose={jest.fn()} />);
  expect(screen.getByTestId('page-back')).toHaveClass('w-11');
  expect(screen.getByTestId('page-close').parentElement).toHaveClass('w-11');
  expect(screen.getByRole('heading', { level: 1 })).toHaveClass('line-clamp-2');
});
