import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { useUpdateActionState } from './use-update-action-state';

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'updateNotificationActionFailed' ? `Visible ${key}` : key)
  })
}));

jest.mock('lib/telemetry/user-visible-error', () => ({
  ...jest.requireActual('lib/telemetry/user-visible-error'),
  reportUserVisibleError: jest.fn()
}));

const Harness: React.FC<{
  active?: boolean;
  actionLabelKey?: string;
  execute: () => Promise<void>;
}> = ({ active = true, actionLabelKey, execute }) => {
  const { actionState, isLoading, isFailure, buttonLabel, runAction } = useUpdateActionState({
    active,
    actionLabelKey
  });
  return (
    <div>
      <span data-testid="state">{actionState}</span>
      <span data-testid="loading">{String(isLoading)}</span>
      <span data-testid="failure">{String(isFailure)}</span>
      <button type="button" onClick={() => void runAction(execute)}>
        {buttonLabel}
      </button>
    </div>
  );
};

describe('useUpdateActionState', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('tracks idle -> loading -> idle transitions cleanly', async () => {
    let finish!: () => void;
    const execute = jest.fn(() => new Promise<void>(resolve => (finish = resolve)));
    render(<Harness actionLabelKey="updateNotificationActionChrome" execute={execute} />);

    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionChrome' }));
    expect(screen.getByTestId('state')).toHaveTextContent('loading');
    expect(screen.getByTestId('loading')).toHaveTextContent('true');
    expect(screen.getByRole('button', { name: 'updateNotificationActionInProgress' })).toBeInTheDocument();

    await act(async () => {
      finish();
    });
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('idle'));
    expect(screen.getByRole('button', { name: 'updateNotificationActionChrome' })).toBeInTheDocument();
  });

  it('reports dwell-gated failure and recovers to idle after retry', async () => {
    const execute = jest.fn().mockRejectedValueOnce(new Error('failed')).mockResolvedValueOnce(undefined);
    render(<Harness actionLabelKey="updateNotificationActionChrome" execute={execute} />);

    jest.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionChrome' }));
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('failure'));
    expect(screen.getByTestId('failure')).toHaveTextContent('true');
    expect(screen.getByRole('button', { name: 'retry' })).toBeInTheDocument();

    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(jest.mocked(reportUserVisibleError)).toHaveBeenCalledWith('updateNotificationActionFailed', 'inline');
    jest.useRealTimers();

    fireEvent.click(screen.getByRole('button', { name: 'retry' }));
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('idle'));
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('resets state and ignores stale rejections when deactivated mid-flight', async () => {
    let rejectRun!: (reason?: unknown) => void;
    const execute = jest.fn(() => new Promise<void>((_resolve, reject) => (rejectRun = reject)));
    const view = render(<Harness active={true} actionLabelKey="updateNotificationActionChrome" execute={execute} />);

    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionChrome' }));
    expect(screen.getByTestId('state')).toHaveTextContent('loading');

    view.rerender(<Harness active={false} actionLabelKey="updateNotificationActionChrome" execute={execute} />);
    expect(screen.getByTestId('state')).toHaveTextContent('idle');

    jest.useFakeTimers();
    await act(async () => {
      rejectRun(new Error('stale rejection'));
    });

    view.rerender(<Harness active={true} actionLabelKey="updateNotificationActionChrome" execute={execute} />);
    expect(screen.getByTestId('state')).toHaveTextContent('idle');
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(jest.mocked(reportUserVisibleError)).not.toHaveBeenCalled();
  });

  it('resets failure state and stops error reporting when actionLabelKey becomes undefined', async () => {
    const execute = jest.fn().mockRejectedValueOnce(new Error('failed'));
    const view = render(<Harness active={true} actionLabelKey="updateNotificationActionChrome" execute={execute} />);

    jest.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'updateNotificationActionChrome' }));
    await waitFor(() => expect(screen.getByTestId('state')).toHaveTextContent('failure'));

    view.rerender(<Harness active={true} actionLabelKey={undefined} execute={execute} />);
    expect(screen.getByTestId('state')).toHaveTextContent('idle');
    expect(screen.getByTestId('failure')).toHaveTextContent('false');

    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(jest.mocked(reportUserVisibleError)).not.toHaveBeenCalled();
  });
});
