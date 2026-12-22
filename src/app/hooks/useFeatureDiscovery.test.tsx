import React from 'react';

import { act, fireEvent, render } from '@testing-library/react';

import { request } from 'lib/miden/front';

import { useFeatureDiscovery } from './useFeatureDiscovery';

jest.mock('app/env', () => ({
  useAppEnv: () => ({ popup: false, sidePanel: false })
}));

jest.mock('lib/platform', () => ({
  isMobile: () => false
}));

jest.mock('lib/miden/front', () => ({
  request: jest.fn()
}));

jest.mock('lib/telemetry/run', () => ({
  touchRun: () => 'run-discovery-test'
}));

function Probe({ unavailable }: { unavailable?: 'activity' | 'me' | readonly ('activity' | 'me')[] }) {
  const discovery = useFeatureDiscovery<HTMLDivElement>('bottom_nav', true, unavailable);
  return (
    <div ref={discovery.ref} data-testid="probe">
      <button type="button" onClick={() => discovery.select('activity')}>
        activity
      </button>
      <button type="button" onClick={() => discovery.select('me')}>
        me
      </button>
      <button type="button" onClick={() => discovery.select('explore')}>
        explore
      </button>
    </div>
  );
}

describe('useFeatureDiscovery', () => {
  const originalObserver = window.IntersectionObserver;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    fireEvent(document, new Event('visibilitychange'));
  });

  afterEach(() => {
    window.IntersectionObserver = originalObserver;
    jest.useRealTimers();
    fireEvent(window, new Event('pagehide'));
  });

  it('filters multiple unavailable features across exposure and select without reinstalling observers on identical arrays', () => {
    const disconnect = jest.fn();
    let observeCount = 0;
    const callbacks: IntersectionObserverCallback[] = [];
    window.IntersectionObserver = jest.fn(cb => {
      callbacks.push(cb);
      return {
        observe: () => {
          observeCount += 1;
        },
        disconnect
      };
    }) as unknown as typeof IntersectionObserver;

    const { getByText, rerender } = render(<Probe unavailable={['activity', 'me']} />);
    expect(observeCount).toBe(1);

    // Passing a fresh array instance with identical values keeps the observer intact.
    rerender(<Probe unavailable={['me', 'activity']} />);
    expect(disconnect).not.toHaveBeenCalled();

    fireEvent.click(getByText('activity'));
    fireEvent.click(getByText('me'));
    fireEvent.click(getByText('explore'));

    const selected = jest
      .mocked(request)
      .mock.calls.map(([msg]) => ('event' in msg ? msg.event : null))
      .filter(Boolean);
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ feature: 'explore', discoveryAction: 'selected' });

    act(() => {
      callbacks[0]?.(
        [{ isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
      jest.advanceTimersByTime(1000);
    });

    const exposed = jest
      .mocked(request)
      .mock.calls.map(([msg]) => ('event' in msg ? msg.event : null))
      .filter((ev): ev is Extract<NonNullable<typeof ev>, { phase: 'discovery' }> =>
        Boolean(ev && ev.phase === 'discovery' && ev.discoveryAction === 'exposed')
      )
      .map(ev => ev.feature);
    expect(exposed).toEqual(['overview', 'explore']);
  });

  it('supports single string and undefined unavailable filters', () => {
    const callbacks: IntersectionObserverCallback[] = [];
    window.IntersectionObserver = jest.fn(cb => {
      callbacks.push(cb);
      return { observe: jest.fn(), disconnect: jest.fn() };
    }) as unknown as typeof IntersectionObserver;

    const { getByText, rerender } = render(<Probe unavailable="activity" />);
    fireEvent.click(getByText('activity'));
    fireEvent.click(getByText('me'));
    expect(jest.mocked(request)).toHaveBeenCalledTimes(1);

    rerender(<Probe unavailable={undefined} />);
    fireEvent.click(getByText('activity'));
    expect(jest.mocked(request)).toHaveBeenCalledTimes(2);
  });
});
