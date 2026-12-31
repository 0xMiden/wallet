import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { PasscodeScreen } from './PasscodeScreen';

jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

jest.mock('app/icons/v2', () => ({
  Icon: ({ name }: { name: string }) => <span data-testid="icon" data-name={name} />,
  IconName: { Backspace: 'backspace', FaceId: 'face-id' }
}));

jest.mock('lib/mobile/haptics', () => ({
  hapticLight: jest.fn(),
  hapticError: jest.fn()
}));

const noop = () => undefined;

const renderScreen = (props: Partial<React.ComponentProps<typeof PasscodeScreen>> = {}) =>
  render(
    <PasscodeScreen
      data-testid="some-passcode"
      title="title"
      message="message"
      filled={0}
      length={6}
      onDigit={noop}
      onDelete={noop}
      {...props}
    />
  );

describe('PasscodeScreen', () => {
  it('groups the prompt and the keypad, splitting the free height 1:2 above and below', () => {
    renderScreen();

    const layout = screen.getByTestId('passcode-screen-layout');
    expect(layout).toHaveClass('min-h-full', 'flex', 'flex-col');
    // Prompt and keypad sit together as one group: the leftover height splits 1:2 above and below.
    const dock = screen.getByTestId('passcode-keypad-dock');
    expect(dock.previousElementSibling).toBe(screen.getByTestId('passcode-header'));
    expect(layout.lastElementChild).toBe(screen.getByTestId('passcode-bottom-space'));
    expect(dock).toHaveClass('shrink-0', 'pt-12');
    expect(screen.getByTestId('passcode-top-space')).toHaveClass('flex-[1]');
    expect(screen.getByTestId('passcode-bottom-space')).toHaveClass('flex-[2]');
    expect(dock).toContainElement(screen.getByTestId('numpad'));
    // Without an action the layout keeps 20px of bottom padding under the flex space.
    expect(layout).toHaveClass('pb-[calc(1.25rem+var(--wallet-control-safe-bottom,0px))]');
    // The header block holds the title, the message and the dots, above the keypad.
    const header = screen.getByTestId('passcode-header');
    expect(header).toContainElement(screen.getByRole('heading', { name: 'title' }));
    expect(header).toContainElement(screen.getByTestId('passcode-dots'));
  });

  it('tightens the gap above the keypad on a short viewport so everything fits without scrolling', () => {
    renderScreen();

    expect(screen.getByTestId('passcode-keypad-dock')).toHaveClass('[@media(max-height:720px)]:pt-8');
  });

  it('draws the art over the title only when given one, and leaves it out on a screen too short for it', () => {
    const { container, unmount } = renderScreen();
    expect(container.querySelector('img')).toBeNull();
    unmount();

    renderScreen({ art: '/art.webp' });
    const art = screen.getByTestId('passcode-header').firstElementChild;
    expect(art).toHaveAttribute('src', '/art.webp');
    expect(art).toHaveAttribute('alt', '');
    expect(art).toHaveClass('h-30', '[@media(max-height:760px)]:hidden');
  });

  it('puts the root test id on the page', () => {
    renderScreen();

    expect(screen.getByTestId('some-passcode')).toHaveClass('h-full', 'bg-page');
  });

  it('shows the message muted, or in negative-ink when it is an error', () => {
    const { rerender } = renderScreen();
    expect(screen.getByRole('status')).toHaveTextContent('message');
    expect(screen.getByRole('status')).toHaveClass('text-muted');

    rerender(
      <PasscodeScreen
        title="title"
        message="wrong"
        isError
        filled={0}
        length={6}
        errorKey={1}
        onDigit={noop}
        onDelete={noop}
      />
    );
    expect(screen.getByRole('status')).toHaveTextContent('wrong');
    expect(screen.getByRole('status')).toHaveClass('text-negative-ink');
    expect(screen.getByTestId('passcode-dots')).toHaveAttribute('data-shake', 'true');
  });

  it('fills one dot per entered digit', () => {
    renderScreen({ filled: 4 });

    const filled = screen.getAllByTestId('passcode-dot').filter(dot => dot.getAttribute('data-filled') === 'true');
    expect(filled).toHaveLength(4);
  });

  it('renders the action centred under the keypad, after it in DOM order', () => {
    renderScreen({ action: <button type="button">forgot</button> });

    const forgot = screen.getByRole('button', { name: 'forgot' });
    const header = screen.getByTestId('passcode-screen-layout').firstElementChild as HTMLElement;
    expect(header).not.toContainElement(forgot);
    const dock = screen.getByTestId('passcode-keypad-dock');
    const slot = screen.getByTestId('passcode-screen-action');
    // The keypad, then the action: the dock's last child, centred, 16px under the last key row.
    // 8px put an action that LEAVES the unlock screen where a thumb aimed at 0 lands; jsdom has no
    // layout engine, so the spacing is pinned by the class that sets it.
    expect(dock.lastElementChild).toBe(slot);
    expect(dock.firstElementChild).toBe(screen.getByTestId('numpad'));
    expect(slot).toContainElement(forgot);
    expect(slot).toHaveClass('flex', 'justify-center', 'mt-4');
    expect(
      screen.getByTestId('numpad').compareDocumentPosition(forgot) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('takes the room for the action from the padding under the keypad', () => {
    const { rerender } = renderScreen();
    expect(screen.getByTestId('passcode-screen-layout')).toHaveClass(
      'pb-[calc(1.25rem+var(--wallet-control-safe-bottom,0px))]'
    );

    rerender(
      <PasscodeScreen
        title="title"
        message="message"
        filled={0}
        length={6}
        onDigit={noop}
        onDelete={noop}
        action={<button type="button">forgot</button>}
      />
    );
    const layout = screen.getByTestId('passcode-screen-layout');
    expect(layout).toHaveClass('pb-[calc(0.5rem+var(--wallet-control-safe-bottom,0px))]');
    expect(layout).not.toHaveClass('pb-[calc(1.25rem+var(--wallet-control-safe-bottom,0px))]');
    expect(screen.getByTestId('passcode-keypad-dock')).toHaveClass('pt-12');
  });

  it('forwards keypad presses and the biometric key', () => {
    const onDigit = jest.fn();
    const onDelete = jest.fn();
    const onBiometric = jest.fn();
    renderScreen({ onDigit, onDelete, onBiometric });

    fireEvent.click(screen.getByTestId('numpad-7'));
    fireEvent.click(screen.getByTestId('numpad-delete'));
    fireEvent.click(screen.getByTestId('numpad-biometric'));
    expect(onDigit).toHaveBeenCalledWith('7');
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onBiometric).toHaveBeenCalledTimes(1);
  });
});

// This is the one caller suite that renders the real Numpad, so it is where the refusal props are
// proven to reach the keys rather than a stub.
describe('refused keys', () => {
  it('forwards each refusal prop to the keys it guards', () => {
    const { rerender } = render(
      <PasscodeScreen
        title="t"
        message="m"
        filled={0}
        length={6}
        onDigit={jest.fn()}
        onDelete={jest.fn()}
        onBiometric={jest.fn()}
        disabled
      />
    );

    expect(screen.getByTestId('numpad-1')).toBeDisabled();
    expect(screen.getByTestId('numpad-delete')).toBeDisabled();
    expect(screen.getByTestId('numpad-biometric')).not.toBeDisabled();

    rerender(
      <PasscodeScreen
        title="t"
        message="m"
        filled={0}
        length={6}
        onDigit={jest.fn()}
        onDelete={jest.fn()}
        onBiometric={jest.fn()}
        biometricDisabled
      />
    );

    expect(screen.getByTestId('numpad-biometric')).toBeDisabled();
    expect(screen.getByTestId('numpad-1')).not.toBeDisabled();
  });
});

describe('user-visible error reporting', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  it('reports its displayed error once on the passcode surface after the dwell', () => {
    render(
      <PasscodeScreen
        errorId="usdcxFaucetUnavailable"
        isError
        title="Unlock"
        message="Failed"
        filled={0}
        length={6}
        onDigit={noop}
        onDelete={noop}
      />
    );
    act(() => jest.advanceTimersByTime(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(1));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
    expect(reportUserVisibleError).toHaveBeenCalledWith('usdcxFaucetUnavailable', 'passcode');
    act(() => jest.advanceTimersByTime(5000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null])('does not report an error without an identifier: %p', errorId => {
    render(
      <PasscodeScreen
        errorId={errorId}
        isError
        title="Unlock"
        message="Failed"
        filled={0}
        length={6}
        onDigit={noop}
        onDelete={noop}
      />
    );
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('does not report when it is not showing an error', () => {
    render(
      <PasscodeScreen
        errorId="usdcxFaucetUnavailable"
        title="Unlock"
        message="Enter passcode"
        filled={0}
        length={6}
        onDigit={noop}
        onDelete={noop}
      />
    );
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });

  it('cancels reporting when the error clears within the dwell', () => {
    const { rerender } = render(
      <PasscodeScreen
        errorId="usdcxFaucetUnavailable"
        isError
        title="Unlock"
        message="Failed"
        filled={0}
        length={6}
        onDigit={noop}
        onDelete={noop}
      />
    );
    act(() => jest.advanceTimersByTime(999));
    rerender(
      <PasscodeScreen
        errorId="usdcxFaucetUnavailable"
        title="Unlock"
        message="Enter passcode"
        filled={0}
        length={6}
        onDigit={noop}
        onDelete={noop}
      />
    );
    act(() => jest.advanceTimersByTime(1000));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
  });
});
