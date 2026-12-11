import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { WorkbenchLayout, type WorkbenchLayoutProps } from './WorkbenchLayout';

it('keeps one composition with a disclosure below it and optional footer', () => {
  const onBack = jest.fn();
  const onMinimize = jest.fn();
  render(
    <WorkbenchLayout
      title="Send"
      composition={<div>Recipient</div>}
      summary={<div>Fee details</div>}
      footer={<button>Review</button>}
      onBack={onBack}
      onMinimize={onMinimize}
    >
      <div>Transfer amount</div>
    </WorkbenchLayout>
  );
  expect(screen.getByRole('heading', { name: 'Send' })).toBeInTheDocument();
  expect(screen.getByText('Transfer amount')).toBeInTheDocument();
  expect(screen.getByText('Recipient')).toBeInTheDocument();
  expect(screen.getByText('Fee details')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Review' }).closest('footer')).toHaveAttribute(
    'data-testid',
    'command-footer'
  );
  expect(screen.getByText('Fee details').closest('details')).toHaveAttribute('data-testid', 'command-details');
  expect(
    screen.getByText('Transfer amount').compareDocumentPosition(screen.getByTestId('command-details')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /back/i }));
  fireEvent.click(screen.getByRole('button', { name: /minimize/i }));
  expect(onBack).toHaveBeenCalledTimes(1);
  expect(onMinimize).toHaveBeenCalledTimes(1);
});

it('drops direct header nodes and still mounts outlet hosts', () => {
  const headerCenterOutlet = jest.fn();
  const headerActionsOutlet = jest.fn();
  const props = {
    title: 'Send',
    headerCenter: <div>direct-header</div>,
    headerActions: <div>direct-actions</div>,
    headerCenterOutlet,
    headerActionsOutlet,
    hasHeaderCenter: true,
    children: <div>Transfer amount</div>
  } as WorkbenchLayoutProps;
  render(<WorkbenchLayout {...props} />);
  const workbench = screen.getByTestId('command-workbench');
  const centerHost = workbench.querySelector('.order-last');
  const actionsHost = workbench.querySelector('.gap-2');
  expect(screen.queryByText('direct-header')).not.toBeInTheDocument();
  expect(screen.queryByText('direct-actions')).not.toBeInTheDocument();
  expect(centerHost).toBeInTheDocument();
  expect(actionsHost).toBeInTheDocument();
  expect(headerCenterOutlet).toHaveBeenCalledWith(centerHost);
  expect(headerActionsOutlet).toHaveBeenCalledWith(actionsHost);
  expect(screen.getByRole('heading', { name: 'Send' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Send' })).toHaveClass('lg:flex-none');
});
