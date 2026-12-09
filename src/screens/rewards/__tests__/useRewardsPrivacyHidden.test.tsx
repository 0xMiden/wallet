import React from 'react';

import { act, render, screen } from '@testing-library/react';

import { fetchFromStorage, onStorageChanged } from 'lib/miden/front/storage';

import { useRewardsPrivacyHidden } from '../useRewardsPrivacyHidden';

jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(),
  onStorageChanged: jest.fn()
}));

function Harness() {
  const hidden = useRewardsPrivacyHidden();
  return <div data-testid="privacy-val">{String(hidden)}</div>;
}

describe('useRewardsPrivacyHidden', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads initial value non-suspendingly and subscribes to storage changes', async () => {
    let listener: ((val: boolean) => void) | undefined;
    const unsubscribe = jest.fn();
    jest.mocked(fetchFromStorage).mockResolvedValueOnce(true);
    jest.mocked(onStorageChanged).mockImplementationOnce((_key, cb) => {
      listener = cb as (val: boolean) => void;
      return unsubscribe;
    });

    const { unmount } = render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('true');

    act(() => {
      listener?.(false);
    });
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully to false if storage throws', () => {
    jest.mocked(fetchFromStorage).mockImplementationOnce(() => {
      throw new Error('storage down');
    });
    jest.mocked(onStorageChanged).mockImplementationOnce(() => {
      throw new Error('listener down');
    });

    render(<Harness />);
    expect(screen.getByTestId('privacy-val')).toHaveTextContent('false');
  });
});
