import React from 'react';

import { fireEvent, render, renderHook, screen, within } from '@testing-library/react';

import {
  CommandWorkbenchSlotsProvider,
  FlowPresentationProvider,
  useCommandWorkbenchHeaderSlots,
  useCommandWorkbenchSlotsState,
  useFlowPresentation
} from './FlowPresentation';
import { WorkbenchLayout } from './WorkbenchLayout';

function Probe() {
  return <output>{useFlowPresentation()}</output>;
}

it('defaults to compact, opting in only the provider subtree', () => {
  render(
    <>
      <Probe />
      <FlowPresentationProvider value="command">
        <Probe />
      </FlowPresentationProvider>
    </>
  );
  expect(screen.getAllByText('compact')).toHaveLength(1);
  expect(screen.getAllByText('command')).toHaveLength(1);
});

function ActiveHeaderOwner({ children }: { children: React.ReactNode }) {
  const { slotContextValue } = useCommandWorkbenchSlotsState();
  return <CommandWorkbenchSlotsProvider value={slotContextValue}>{children}</CommandWorkbenchSlotsProvider>;
}

it('returns the header node without a portaled flag', () => {
  const outside = renderHook(() => useCommandWorkbenchHeaderSlots(<span>Lens</span>, <span>Go</span>));
  expect(outside.result.current).not.toHaveProperty('portaled');
  expect(outside.result.current).toHaveProperty('node');

  const active = renderHook(() => useCommandWorkbenchHeaderSlots(<span>Lens</span>, <span>Go</span>), {
    wrapper: ActiveHeaderOwner
  });
  expect(active.result.current).not.toHaveProperty('portaled');
  expect(active.result.current).toHaveProperty('node');
  expect(active.result.current.node).not.toBeNull();
});

it('puts the current header owner in the real workbench outlets and restores the earlier owner on removal', () => {
  const onAction = jest.fn();
  function HeaderOwner({ name }: { name: string }) {
    const presentation = useFlowPresentation();
    const { node } = useCommandWorkbenchHeaderSlots(
      <span>
        {name} {presentation} center
      </span>,
      <button type="button" onClick={() => onAction(name)}>
        {name} action
      </button>
    );
    return <div data-testid={`owner-${name}`}>{node}</div>;
  }

  function Workbench({ secondOwner }: { secondOwner: boolean }) {
    const slots = useCommandWorkbenchSlotsState();
    return (
      <FlowPresentationProvider value="command">
        <CommandWorkbenchSlotsProvider value={slots.slotContextValue}>
          <WorkbenchLayout
            title="Markets"
            headerCenterOutlet={slots.setHeaderCenterHost}
            headerActionsOutlet={slots.setHeaderActionsHost}
            hasHeaderCenter={slots.headerOwner?.headerCenter}
          >
            <HeaderOwner name="Primary" />
            {secondOwner && <HeaderOwner name="Secondary" />}
          </WorkbenchLayout>
        </CommandWorkbenchSlotsProvider>
      </FlowPresentationProvider>
    );
  }

  const { container, rerender } = render(<Workbench secondOwner={false} />);
  const header = within(container.querySelector('header')!);
  expect(header.getByText('Primary command center')).toBeInTheDocument();
  expect(within(screen.getByTestId('owner-Primary')).queryByText('Primary command center')).not.toBeInTheDocument();
  fireEvent.click(header.getByRole('button', { name: 'Primary action' }));
  expect(onAction).toHaveBeenLastCalledWith('Primary');

  rerender(<Workbench secondOwner />);
  expect(header.getByText('Secondary command center')).toBeInTheDocument();
  expect(header.queryByText('Primary command center')).not.toBeInTheDocument();

  rerender(<Workbench secondOwner={false} />);
  expect(header.getByText('Primary command center')).toBeInTheDocument();
  expect(header.queryByText('Secondary command center')).not.toBeInTheDocument();

  rerender(<HeaderOwner name="Inline" />);
  expect(within(screen.getByTestId('owner-Inline')).getByText('Inline compact center')).toBeInTheDocument();
});
