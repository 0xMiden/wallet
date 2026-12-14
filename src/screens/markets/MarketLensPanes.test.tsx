import React from 'react';

import { act, render, screen } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';

import { MarketLensPanes, type MarketLensPaneDescriptor } from './MarketLensPanes';

describe('MarketLensPanes', () => {
  it('mounts visited lenses lazily, retains state, pauses inactive panes, and updates inert attribute', () => {
    const activeByLens: Record<string, boolean> = {};
    const Probe: React.FC<{ id: string }> = ({ id }) => {
      activeByLens[id] = React.useContext(PageActiveContext);
      return <div data-testid={`probe-${id}`}>{id}</div>;
    };

    const panes: readonly MarketLensPaneDescriptor[] = [
      { id: 'pulse', render: () => <Probe id="pulse" /> },
      { id: 'spot', render: () => <Probe id="spot" /> },
      { id: 'perps', render: () => <Probe id="perps" /> }
    ];

    const { rerender, container } = render(
      <PageActiveContext.Provider value={true}>
        <MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />
      </PageActiveContext.Provider>
    );

    expect(screen.getByTestId('probe-pulse')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-spot')).not.toBeInTheDocument();
    expect(activeByLens.pulse).toBe(true);

    const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
    expect(pulsePane.style.display).toBe('');
    expect(pulsePane.style.visibility).toBe('');
    expect(pulsePane.hasAttribute('inert')).toBe(false);

    rerender(
      <PageActiveContext.Provider value={true}>
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={false} />
      </PageActiveContext.Provider>
    );

    expect(screen.getByTestId('probe-pulse')).toBeInTheDocument();
    expect(screen.getByTestId('probe-spot')).toBeInTheDocument();
    expect(activeByLens.pulse).toBe(false);
    expect(activeByLens.spot).toBe(true);

    const spotPane = container.querySelector('[data-markets-pane="spot"]') as HTMLElement;
    expect(pulsePane.style.display).toBe('none');
    expect(pulsePane.style.visibility).toBe('hidden');
    expect(pulsePane.hasAttribute('inert')).toBe(true);
    expect(spotPane.style.display).toBe('');
    expect(spotPane.style.visibility).toBe('');
    expect(spotPane.hasAttribute('inert')).toBe(false);

    rerender(
      <PageActiveContext.Provider value={true}>
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={true} />
      </PageActiveContext.Provider>
    );

    expect(activeByLens.spot).toBe(false);
    expect(spotPane.style.display).toBe('none');
    expect(spotPane.hasAttribute('inert')).toBe(true);
  });

  it('preserves pane scrollTop and falls back to ancestor .overflow-y-auto without matching self', () => {
    const panes: readonly MarketLensPaneDescriptor[] = [
      { id: 'pulse', render: () => <div data-testid="pulse-body">pulse</div> },
      { id: 'spot', render: () => <div data-testid="spot-body">spot</div> }
    ];

    const { rerender, container } = render(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />
      </div>
    );

    const parentScroller = screen.getByTestId('parent-scroller');
    const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
    // Neither pane satisfies scrollHeight > clientHeight + 1, so both resolve to the parent scroller.
    Object.defineProperty(pulsePane, 'scrollHeight', { value: 100, configurable: true });
    Object.defineProperty(pulsePane, 'clientHeight', { value: 600, configurable: true });
    parentScroller.scrollTop = 240;
    pulsePane.scrollTop = 240;

    // Focus an element inside pulse so switching lenses blurs offscreen focus.
    const focusTarget = document.createElement('button');
    pulsePane.appendChild(focusTarget);
    act(() => {
      focusTarget.focus();
    });
    expect(document.activeElement).toBe(focusTarget);

    rerender(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={false} />
      </div>
    );

    expect(document.activeElement).not.toBe(focusTarget);

    // On parent-scrolled desktop layouts where a pane does not own its own scrollbox, parent is resolved.
    const spotPane = container.querySelector('[data-markets-pane="spot"]') as HTMLElement;
    Object.defineProperty(spotPane, 'scrollHeight', { value: 100, configurable: true });
    Object.defineProperty(spotPane, 'clientHeight', { value: 600, configurable: true });
    parentScroller.scrollTop = 180;

    rerender(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />
      </div>
    );
    expect(pulsePane.scrollTop).toBe(240);
    expect(parentScroller.scrollTop).toBe(240);

    rerender(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={false} />
      </div>
    );
    expect(parentScroller.scrollTop).toBe(180);

    parentScroller.scrollTop = 420;
    rerender(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={false} scrollResetCount={1} />
      </div>
    );
    expect(parentScroller.scrollTop).toBe(0);
    rerender(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} scrollResetCount={1} />
      </div>
    );
    expect(parentScroller.scrollTop).toBe(240);
    rerender(
      <div data-testid="parent-scroller" className="overflow-y-auto">
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={false} scrollResetCount={1} />
      </div>
    );
    expect(parentScroller.scrollTop).toBe(0);
  });

  it('prunes visited lens panes when removed from panes descriptor list and mounts fresh if re-added', () => {
    let mountCount = 0;
    const PerpsProbe: React.FC = () => {
      React.useEffect(() => {
        mountCount += 1;
      }, []);
      return <div data-testid="perps-pane-probe">perps</div>;
    };

    const fullPanes: readonly MarketLensPaneDescriptor[] = [
      { id: 'pulse', render: () => <div data-testid="pulse-pane-probe">pulse</div> },
      { id: 'perps', render: () => <PerpsProbe /> }
    ];
    const reducedPanes: readonly MarketLensPaneDescriptor[] = [fullPanes[0]!];

    const { rerender, container } = render(
      <MarketLensPanes panes={fullPanes} activeLens="perps" searchActive={false} />
    );
    expect(screen.getByTestId('perps-pane-probe')).toBeInTheDocument();
    expect(mountCount).toBe(1);

    // Turning Perps off-tab retains it while still in `panes`, then prunes when removed from `panes`.
    rerender(<MarketLensPanes panes={fullPanes} activeLens="pulse" searchActive={false} />);
    expect(container.querySelector('[data-markets-pane="perps"]')).not.toBeNull();

    rerender(<MarketLensPanes panes={reducedPanes} activeLens="pulse" searchActive={false} />);
    expect(container.querySelector('[data-markets-pane="perps"]')).toBeNull();
    expect(screen.queryByTestId('perps-pane-probe')).not.toBeInTheDocument();

    rerender(<MarketLensPanes panes={fullPanes} activeLens="perps" searchActive={false} />);
    expect(mountCount).toBe(2);
  });

  it('preserves active pane scrollTop when panes prop reference updates on live data changes', () => {
    const makePanes = (price: number): readonly MarketLensPaneDescriptor[] => [
      { id: 'pulse', render: () => <div data-testid="pulse-body">{price}</div> },
      { id: 'spot', render: () => <div data-testid="spot-body">{price}</div> }
    ];

    const { rerender, container } = render(
      <MarketLensPanes panes={makePanes(100)} activeLens="pulse" searchActive={false} />
    );
    const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
    Object.defineProperty(pulsePane, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(pulsePane, 'clientHeight', { value: 600, configurable: true });
    pulsePane.scrollTop = 310;

    // Live quote update creates a fresh panes array while activeLens and searchActive stay unchanged
    rerender(<MarketLensPanes panes={makePanes(101)} activeLens="pulse" searchActive={false} />);
    expect(pulsePane.scrollTop).toBe(310);

    // Switching away and returning still preserves scroll across further live panes array updates
    rerender(<MarketLensPanes panes={makePanes(102)} activeLens="spot" searchActive={false} />);
    rerender(<MarketLensPanes panes={makePanes(103)} activeLens="pulse" searchActive={false} />);
    expect(pulsePane.scrollTop).toBe(310);

    pulsePane.scrollTop = 445;
    rerender(<MarketLensPanes panes={makePanes(104)} activeLens="pulse" searchActive={false} />);
    expect(pulsePane.scrollTop).toBe(445);
  });

  it('hides host container only after saving active scrollTop when searchActive becomes true', () => {
    const panes: readonly MarketLensPaneDescriptor[] = [
      { id: 'pulse', render: () => <div data-testid="pulse-body">pulse</div> },
      { id: 'spot', render: () => <div data-testid="spot-body">spot</div> }
    ];

    const { rerender, container } = render(<MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />);
    const rootEl = container.firstElementChild as HTMLElement;
    const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
    Object.defineProperty(pulsePane, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(pulsePane, 'clientHeight', { value: 600, configurable: true });
    pulsePane.scrollTop = 275;

    rerender(<MarketLensPanes panes={panes} activeLens="pulse" searchActive={true} />);
    expect(rootEl.style.display).toBe('none');

    // Simulate zeroed scroll while container was hidden during search, then verify restore on close
    pulsePane.scrollTop = 0;
    rerender(<MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />);
    expect(rootEl.style.display).toBe('');
    expect(pulsePane.scrollTop).toBe(275);
  });

  it('caches inactive visited pane nodes and avoids invoking inactive renderers across sibling updates', () => {
    let pulseRenders = 0;
    let perpsRenders = 0;
    const PulseSpy: React.FC<{ tick: number }> = ({ tick }) => {
      pulseRenders += 1;
      return <div data-testid="pulse-spy">{tick}</div>;
    };
    const PerpsSpy: React.FC<{ marker: string }> = ({ marker }) => {
      perpsRenders += 1;
      return <div data-testid="perps-spy">{marker}</div>;
    };
    const perpsRenderInitial = jest.fn(() => <PerpsSpy marker="v1" />);
    const perpsRenderLater = jest.fn(() => <PerpsSpy marker="v2" />);

    const { rerender } = render(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: () => <PulseSpy tick={1} /> },
          { id: 'perps', render: perpsRenderInitial }
        ]}
        activeLens="perps"
        searchActive={false}
      />
    );
    expect(perpsRenderInitial).toHaveBeenCalledTimes(1);
    expect(perpsRenders).toBe(1);
    expect(screen.getByTestId('perps-spy')).toHaveTextContent('v1');

    // Switch active lens to pulse: perps becomes visited-inactive
    rerender(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: () => <PulseSpy tick={1} /> },
          { id: 'perps', render: perpsRenderInitial }
        ]}
        activeLens="pulse"
        searchActive={false}
      />
    );
    expect(pulseRenders).toBe(1);
    expect(perpsRenderInitial).toHaveBeenCalledTimes(1);
    expect(perpsRenders).toBe(1);

    // Update active pulse pane with a fresh perps renderer returning a brand-new JSX element:
    // inactive perps pane retains its cached node without invoking perpsRenderLater or re-rendering PerpsSpy
    rerender(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: () => <PulseSpy tick={2} /> },
          { id: 'perps', render: perpsRenderLater }
        ]}
        activeLens="pulse"
        searchActive={false}
      />
    );
    expect(pulseRenders).toBe(2);
    expect(perpsRenderLater).not.toHaveBeenCalled();
    expect(perpsRenders).toBe(1);
    expect(screen.getByTestId('perps-spy')).toHaveTextContent('v1');
  });

  it('defers mounting unvisited panes while searchActive is true and preserves previously visited panes', () => {
    const pulseRender = jest.fn(() => <div data-testid="pulse-pane">pulse</div>);
    const perpsRender = jest.fn(() => <div data-testid="perps-pane">perps</div>);
    const predictionsRender = jest.fn(() => <div data-testid="predictions-pane">predictions</div>);

    const searchFirst = render(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: pulseRender },
          { id: 'perps', render: perpsRender }
        ]}
        activeLens="perps"
        searchActive={true}
      />
    );
    expect(perpsRender).not.toHaveBeenCalled();
    expect(screen.queryByTestId('perps-pane')).not.toBeInTheDocument();
    searchFirst.unmount();

    const { rerender } = render(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: pulseRender },
          { id: 'perps', render: perpsRender },
          { id: 'predictions', render: predictionsRender }
        ]}
        activeLens="pulse"
        searchActive={false}
      />
    );
    expect(pulseRender).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('pulse-pane')).toBeInTheDocument();

    rerender(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: pulseRender },
          { id: 'perps', render: perpsRender },
          { id: 'predictions', render: predictionsRender }
        ]}
        activeLens="perps"
        searchActive={true}
      />
    );
    expect(perpsRender).not.toHaveBeenCalled();
    expect(screen.queryByTestId('perps-pane')).not.toBeInTheDocument();
    expect(screen.getByTestId('pulse-pane')).toBeInTheDocument();

    rerender(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: pulseRender },
          { id: 'perps', render: perpsRender },
          { id: 'predictions', render: predictionsRender }
        ]}
        activeLens="predictions"
        searchActive={true}
      />
    );
    expect(predictionsRender).not.toHaveBeenCalled();
    expect(screen.queryByTestId('predictions-pane')).not.toBeInTheDocument();

    rerender(
      <MarketLensPanes
        panes={[
          { id: 'pulse', render: pulseRender },
          { id: 'perps', render: perpsRender },
          { id: 'predictions', render: predictionsRender }
        ]}
        activeLens="predictions"
        searchActive={false}
      />
    );
    expect(predictionsRender).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('predictions-pane')).toBeInTheDocument();
    expect(screen.getByTestId('pulse-pane')).toBeInTheDocument();
  });

  it('inherits ancestor visibility: hidden when an outer tab pane becomes inactive', () => {
    const panes: readonly MarketLensPaneDescriptor[] = [
      { id: 'pulse', render: () => <div data-testid="pulse-body">pulse</div> },
      { id: 'spot', render: () => <div data-testid="spot-body">spot</div> }
    ];

    const { rerender, container } = render(
      <div data-testid="tab-pane" style={{ visibility: 'visible' }}>
        <MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />
      </div>
    );

    const pulsePane = container.querySelector('[data-markets-pane="pulse"]') as HTMLElement;
    expect(pulsePane.style.visibility).toBe('');
    expect(window.getComputedStyle(pulsePane).visibility).toBe('visible');

    rerender(
      <div data-testid="tab-pane" style={{ visibility: 'visible' }}>
        <MarketLensPanes panes={panes} activeLens="spot" searchActive={false} />
      </div>
    );
    expect(pulsePane.style.visibility).toBe('hidden');

    rerender(
      <div data-testid="tab-pane" style={{ visibility: 'hidden' }}>
        <MarketLensPanes panes={panes} activeLens="pulse" searchActive={false} />
      </div>
    );
    const spotPane = container.querySelector('[data-markets-pane="spot"]') as HTMLElement;
    expect(spotPane.style.visibility).toBe('hidden');
    expect(pulsePane.style.visibility).toBe('');
    expect(window.getComputedStyle(pulsePane).visibility).toBe('hidden');
  });
});
