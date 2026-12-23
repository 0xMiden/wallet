import React from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { PageActiveContext } from 'app/layouts/page-active';

import { PrivateBridgeStory } from './PrivateBridgeStory';
import { canvasCalls, installBrowser } from './test-utils';

let mockReduce = false;
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduce
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: jest.requireActual('./test-utils').translate })
}));
jest.mock('lib/mobile/haptics', () => ({ hapticLight: jest.fn() }));

const onDone = jest.fn();
const story = (active = true) => (
  <PageActiveContext.Provider value={active}>
    <PrivateBridgeStory address="0xB0B0…FFEE" onDone={onDone} />
  </PageActiveContext.Provider>
);
const next = () => screen.getByTestId('private-bridge-story-next');
const caption = () => screen.getByRole('heading').textContent;
const wait = (ms: number) => act(() => new Promise(resolve => setTimeout(resolve, ms)));

beforeEach(() => {
  mockReduce = false;
  jest.clearAllMocks();
  installBrowser();
});

describe('PrivateBridgeStory', () => {
  it('goes through the four scenes, and the last button opens the wait step', () => {
    render(story());
    expect(caption()).toBe('A bridge leaves crumbs');
    fireEvent.click(next());
    expect(caption()).toBe('A private one goes in a loaf');
    fireEvent.click(screen.getByRole('button', { name: 'Next scene' }));
    fireEvent.click(next());
    expect(caption()).toBe('It comes out of the crowd');
    expect(screen.queryByTestId('private-bridge-skip')).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.click(next());
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('goes back one scene', () => {
    render(story());
    fireEvent.click(next());
    fireEvent.click(screen.getByRole('button', { name: 'Previous scene' }));
    expect(caption()).toBe('A bridge leaves crumbs');
  });

  it('can be skipped at once', () => {
    render(story());
    fireEvent.click(screen.getByTestId('private-bridge-skip'));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('pauses and plays', () => {
    render(story());
    fireEvent.click(screen.getByRole('button', { name: 'Pause the story' }));
    fireEvent.click(screen.getByRole('button', { name: 'Play the story' }));
    expect(screen.getByRole('button', { name: 'Pause the story' })).toBeInTheDocument();
  });

  it('draws only while the page is active', async () => {
    const { rerender } = render(story());
    await waitFor(() => expect(canvasCalls.frames).toBeGreaterThan(2));
    rerender(story(false));
    const stopped = canvasCalls.frames;
    await wait(100);
    expect(canvasCalls.frames).toBe(stopped);
    rerender(story());
    await waitFor(() => expect(canvasCalls.frames).toBeGreaterThan(stopped));
  });

  it('shows four still pictures with reduced motion', async () => {
    mockReduce = true;
    const { container } = render(story());
    expect(screen.getAllByRole('heading')).toHaveLength(4);
    expect(container.querySelectorAll('canvas')).toHaveLength(4);
    await wait(100);
    const drawn = canvasCalls.frames;
    await wait(100);
    expect(canvasCalls.frames).toBe(drawn);
    fireEvent.click(next());
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
