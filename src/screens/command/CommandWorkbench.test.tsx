import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { CommandFlowBackProvider, FlowPresentationProvider } from 'components/flow/FlowPresentation';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { HistoryAction, navigate } from 'lib/woozie';

import { CommandWorkbench } from './CommandWorkbench';

let mockPathname = '/markets';
let mockHistoryPosition = 0;
const mockGoBack = jest.fn();

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
jest.mock('components/flow/WorkbenchLayout', () => ({
  WorkbenchLayout: ({ title, onBack, children }: { title: string; onBack?: () => void; children: React.ReactNode }) => (
    <div>
      <h1>{title}</h1>
      {onBack && (
        <button type="button" data-testid="workbench-back" onClick={onBack}>
          Back
        </button>
      )}
      {children}
    </div>
  )
}));
jest.mock('lib/woozie', () => ({
  ...jest.requireActual<typeof import('lib/woozie')>('lib/woozie'),
  useLocation: () => ({ pathname: mockPathname, search: '' }),
  createLocationState: () => ({ href: mockPathname, historyPosition: mockHistoryPosition }),
  goBack: (...args: unknown[]) => mockGoBack(...args),
  navigate: jest.fn()
}));

describe('CommandWorkbench back resolution', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHistoryPosition = 0;
  });

  it('hides Back on root Markets routes via useLocation().pathname and falls back to /markets on subpages', () => {
    mockPathname = '/markets';
    const { rerender } = render(
      <CommandWorkbench route={{ kind: 'flow', action: 'markets' }} container={null}>
        <div>Root</div>
      </CommandWorkbench>
    );
    expect(screen.queryByTestId('workbench-back')).not.toBeInTheDocument();

    mockPathname = '/perps/market/BTC';
    rerender(
      <CommandWorkbench route={{ kind: 'flow', action: 'perps' }} container={null}>
        <div>Subpage</div>
      </CommandWorkbench>
    );
    const backBtn = screen.getByTestId('workbench-back');
    fireEvent.click(backBtn);
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/markets', HistoryAction.Replace);
  });

  it('falls back to / on non-Markets workbench flows when historyPosition is 0', () => {
    mockPathname = '/send';
    render(
      <CommandWorkbench route={{ kind: 'flow', action: 'send' }} container={null}>
        <div>Send</div>
      </CommandWorkbench>
    );
    fireEvent.click(screen.getByTestId('workbench-back'));
    expect(navigate).toHaveBeenCalledWith('/', HistoryAction.Replace);
  });

  it.each([
    ['/perps/market/BTC', '/markets/perps'],
    ['/predictions/event/101', '/markets/predictions']
  ])('uses the registered subpage fallback for cold-open %s', (pathname, fallback) => {
    mockPathname = pathname;
    const Subpage = () => (
      <SubPageLayout title="Subpage" onBack={useBackWithFallback(fallback)}>
        <div>Details</div>
      </SubPageLayout>
    );
    render(
      <FlowPresentationProvider value="command">
        <CommandFlowBackProvider>
          <CommandWorkbench route={{ kind: 'flow', action: 'markets' }} container={null}>
            <Subpage />
          </CommandWorkbench>
        </CommandFlowBackProvider>
      </FlowPresentationProvider>
    );
    fireEvent.click(screen.getByTestId('workbench-back'));
    expect(navigate).toHaveBeenCalledWith(fallback, HistoryAction.Replace);
  });
});
