import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { usePredictionsStore } from 'lib/predictions/store';
import { navigate } from 'lib/woozie';

import { PredictionsExploreCard } from '../PredictionsExploreCard';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
jest.mock('lib/woozie', () => ({ navigate: jest.fn() }));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

describe('PredictionsExploreCard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    act(() => {
      usePredictionsStore.setState({ markets: [] });
    });
  });

  it('renders Explore card and navigates to /predictions on click', () => {
    render(<PredictionsExploreCard closeOnly={false} />);
    const card = screen.getByTestId('predictions-explore-card');
    expect(card).toHaveTextContent('predictions');
    expect(card).toHaveTextContent('predictionsExploreLiveBadge');
    expect(card).toHaveTextContent('predictionsExploreSubtitleShort');
    fireEvent.click(card);
    expect(navigate).toHaveBeenCalledWith('/predictions');
  });

  it('shows Close-Only badge when closeOnly=true', () => {
    render(<PredictionsExploreCard closeOnly />);
    expect(screen.getByTestId('predictions-explore-card')).toHaveTextContent('predictionsCloseOnlyBadge');
  });
});
