import React from 'react';

import { act, render, screen } from '@testing-library/react';

import { reportUserVisibleError } from 'lib/telemetry/user-visible-error';

import { ScanQrDrawer } from './ScanQrDrawer';

/**
 * ScanQrDrawer is the extension-only webcam QR scanner. It opens the camera via
 * `getUserMedia`, decodes frames with the native `BarcodeDetector`, and must
 * tear the camera down completely on close/success/unmount. jsdom ships neither
 * `mediaDevices` nor `BarcodeDetector`, so we install controllable stand-ins and
 * drive the async request -> decode -> teardown pipeline deterministically.
 */

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// i18n: identity translator so copy renders as raw keys (matches sibling tests).
jest.mock('lib/telemetry/user-visible-error', () => ({ reportUserVisibleError: jest.fn() }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

// Drawer — passthrough stub so children (video + state copy) sit directly in the
// DOM without vaul portals. Mirrors RecallCalendarDrawer.test.tsx.
let mockDrawerAnchor: unknown;
jest.mock('lib/ui/drawer', () => ({
  Drawer: ({ children, anchorRef }: { children: React.ReactNode; anchorRef?: unknown }) => {
    mockDrawerAnchor = anchorRef;
    return <div data-testid="drawer">{children}</div>;
  },
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div data-testid="drawer-content">{children}</div>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <div data-testid="drawer-header">{children}</div>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <div data-testid="drawer-title">{children}</div>
}));

// Loader — trivial stub so we don't drag in the icon barrel.
jest.mock('components/Loader', () => ({
  Loader: () => <span data-testid="loader" />
}));

// A syntactically valid Miden testnet address (real ./format validates it).
const VALID_ADDRESS = 'mtst1aplqzwh6s4gvcyzsvx726y6xvsgt5qv5qruqqypuyph';

type WindowWithDetector = { BarcodeDetector?: unknown };

const getUserMediaMock = jest.fn();
const detectMock = jest.fn();

/** Build a MediaStream stand-in with jest-spied tracks. */
const makeStream = (trackCount = 2) => {
  const tracks = Array.from({ length: trackCount }, () => ({ stop: jest.fn() }));
  return { stream: { getTracks: () => tracks } as unknown as MediaStream, tracks };
};

const domError = (name: string): Error => {
  const error = new Error(name);
  error.name = name;
  return error;
};

/** Flush the getUserMedia -> decode -> teardown microtask chain. */
const flushAsync = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
};

const noopProps = () => ({
  onOpenChange: jest.fn(),
  onDetected: jest.fn(),
  onError: jest.fn()
});

let origRaf: typeof window.requestAnimationFrame;
let origCancelRaf: typeof window.cancelAnimationFrame;

beforeEach(() => {
  getUserMediaMock.mockReset();
  detectMock.mockReset();

  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: getUserMediaMock },
    configurable: true
  });

  (window as unknown as WindowWithDetector).BarcodeDetector = class {
    detect = detectMock;
  };

  // Neutralize the rAF re-scan loop: the FIRST decode runs immediately after the
  // stream attaches, so a no-op rAF keeps each test to a single deterministic
  // decode without a runaway animation loop.
  origRaf = window.requestAnimationFrame;
  origCancelRaf = window.cancelAnimationFrame;
  window.requestAnimationFrame = jest.fn().mockReturnValue(1) as unknown as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = jest.fn() as unknown as typeof window.cancelAnimationFrame;
});

afterEach(() => {
  window.requestAnimationFrame = origRaf;
  window.cancelAnimationFrame = origCancelRaf;
  delete (window as unknown as WindowWithDetector).BarcodeDetector;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('ScanQrDrawer', () => {
  it('returns a key pair unchanged and stops the camera in raw mode', async () => {
    const { stream, tracks } = makeStream();
    getUserMediaMock.mockResolvedValue(stream);
    const payload = `${'ab'.repeat(32)}:${'cd'.repeat(32)}`;
    detectMock.mockResolvedValue([{ rawValue: payload }]);
    const onDetected = jest.fn();
    const onOpenChange = jest.fn();
    await act(async () => {
      render(<ScanQrDrawer open rawPayload onDetected={onDetected} onOpenChange={onOpenChange} onError={jest.fn()} />);
    });
    expect(onDetected).toHaveBeenCalledWith(payload);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    tracks.forEach(track => expect(track.stop).toHaveBeenCalled());
  });
  it('requests the environment-facing camera and shows the video when open', async () => {
    const { stream } = makeStream();
    getUserMediaMock.mockResolvedValue(stream);
    detectMock.mockResolvedValue([]); // no code yet -> keep scanning

    render(<ScanQrDrawer open {...noopProps()} />);
    await flushAsync();

    expect(getUserMediaMock).toHaveBeenCalledWith({ video: { facingMode: 'environment' } });
    expect(screen.getByTestId('scan-qr-video')).toBeInTheDocument();
  });

  // `black` is ink, white in dark theme, so the frame shown before the stream covers it must be pure black.
  it('paints the camera frame pure black while the camera is still being requested', async () => {
    getUserMediaMock.mockReturnValue(new Promise(() => {}));

    render(<ScanQrDrawer open {...noopProps()} />);
    await flushAsync();

    expect(screen.getByText('requestingCamera')).toBeInTheDocument();
    const frame = screen.getByTestId('scan-qr-video').parentElement;
    expect(frame).toHaveClass('bg-pure-black');
    expect(frame).not.toHaveClass('bg-black');
  });

  it('does not request the camera while closed', async () => {
    render(<ScanQrDrawer open={false} {...noopProps()} />);
    await flushAsync();
    expect(getUserMediaMock).not.toHaveBeenCalled();
  });

  it('shows the permission-denied state and reports the error on NotAllowedError', async () => {
    getUserMediaMock.mockRejectedValue(domError('NotAllowedError'));
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    expect(screen.getByTestId('scan-qr-permission-denied')).toBeInTheDocument();
    expect(props.onError).toHaveBeenCalledWith('cameraPermissionDenied');
  });

  it('renders the permission-denied state as an EmptyState whose Close shuts the drawer', async () => {
    getUserMediaMock.mockRejectedValue(domError('NotAllowedError'));
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    const state = screen.getByTestId('scan-qr-permission-denied');
    expect(state.firstElementChild).toHaveClass('rounded-2xl', 'bg-fill');
    expect(screen.getByRole('heading', { name: 'cameraPermissionDenied' })).toBeInTheDocument();

    act(() => {
      screen.getByRole('button', { name: 'close' }).click();
    });
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('shows the no-camera state on NotFoundError', async () => {
    getUserMediaMock.mockRejectedValue(domError('NotFoundError'));
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    expect(screen.getByTestId('scan-qr-no-camera')).toBeInTheDocument();
  });

  it('falls back to the no-camera state for a non-Error / unknown getUserMedia rejection', async () => {
    getUserMediaMock.mockRejectedValue('camera exploded'); // non-Error rejection
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    expect(screen.getByTestId('scan-qr-no-camera')).toBeInTheDocument();
    expect(props.onError).not.toHaveBeenCalled();
  });

  it('reports a detected address once, closes the drawer, and stops every camera track', async () => {
    const { stream, tracks } = makeStream(2);
    getUserMediaMock.mockResolvedValue(stream);
    detectMock.mockResolvedValue([{ rawValue: VALID_ADDRESS }]);
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    expect(props.onDetected).toHaveBeenCalledTimes(1);
    expect(props.onDetected).toHaveBeenCalledWith(VALID_ADDRESS);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    tracks.forEach(track => expect(track.stop).toHaveBeenCalledTimes(1));
  });

  it('keeps scanning (no close) when a QR decodes to a non-Miden value', async () => {
    const { stream } = makeStream();
    getUserMediaMock.mockResolvedValue(stream);
    detectMock.mockResolvedValue([{ rawValue: 'not-an-address' }]);
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    expect(props.onDetected).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalled();
    // Still scanning -> the video stays mounted.
    expect(screen.getByTestId('scan-qr-video')).toBeInTheDocument();
  });

  it('tears down a camera stream that resolves after the drawer has closed', async () => {
    const { stream, tracks } = makeStream(2);
    let resolveGum: (value: MediaStream) => void = () => {};
    getUserMediaMock.mockReturnValue(new Promise(resolve => (resolveGum = resolve)));
    const props = noopProps();

    const { rerender } = render(<ScanQrDrawer open {...props} />);
    // Close before the camera grant arrives.
    rerender(<ScanQrDrawer open={false} {...props} />);

    await act(async () => {
      resolveGum(stream);
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    // The late stream is stopped immediately; scanning never starts.
    tracks.forEach(track => expect(track.stop).toHaveBeenCalledTimes(1));
    expect(props.onDetected).not.toHaveBeenCalled();
  });

  it('drives the loop via requestVideoFrameCallback when available and cancels it on teardown', async () => {
    // rVFC invokes its callback (advancing one frame) then hands back a handle.
    const rvfc = jest.fn((cb: () => void) => {
      cb();
      return 7;
    });
    const cancelRvfc = jest.fn();
    (HTMLVideoElement.prototype as unknown as Record<string, unknown>).requestVideoFrameCallback = rvfc;
    (HTMLVideoElement.prototype as unknown as Record<string, unknown>).cancelVideoFrameCallback = cancelRvfc;
    try {
      const { stream } = makeStream();
      getUserMediaMock.mockResolvedValue(stream);
      detectMock
        .mockResolvedValueOnce([{ rawValue: 'not-an-address' }]) // frame 1 -> schedules via rVFC
        .mockResolvedValueOnce([{ rawValue: VALID_ADDRESS }]); // frame 2 -> success
      const props = noopProps();

      render(<ScanQrDrawer open {...props} />);
      await flushAsync();

      // The video-frame scheduler was used in preference to rAF, and the pending
      // frame handle is cancelled when the camera tears down on success.
      expect(rvfc).toHaveBeenCalled();
      expect(cancelRvfc).toHaveBeenCalledWith(7);
      expect(props.onDetected).toHaveBeenCalledWith(VALID_ADDRESS);
    } finally {
      delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).requestVideoFrameCallback;
      delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).cancelVideoFrameCallback;
    }
  });

  it('keeps scanning when the environment cannot attach the stream to the video element', async () => {
    // Simulate a browser without a settable `srcObject` (the attach is guarded).
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      configurable: true,
      get() {
        return null;
      },
      set() {
        throw new Error('srcObject unsupported');
      }
    });
    try {
      const { stream } = makeStream();
      getUserMediaMock.mockResolvedValue(stream);
      detectMock.mockResolvedValue([]); // no code yet
      const props = noopProps();

      render(<ScanQrDrawer open {...props} />);
      await flushAsync();

      // The failed attach is swallowed; scanning still starts.
      expect(screen.getByTestId('scan-qr-video')).toBeInTheDocument();
      expect(props.onError).not.toHaveBeenCalled();
    } finally {
      delete (HTMLMediaElement.prototype as unknown as Record<string, unknown>).srcObject;
    }
  });

  it('rescans subsequent frames until a valid address appears', async () => {
    const { stream } = makeStream();
    getUserMediaMock.mockResolvedValue(stream);
    detectMock
      .mockResolvedValueOnce([{ rawValue: 'not-an-address' }]) // frame 1: keep scanning
      .mockResolvedValueOnce([{ rawValue: VALID_ADDRESS }]); // frame 2: success
    // Let rAF actually advance one frame so the loop reaches frame 2.
    (window.requestAnimationFrame as jest.Mock).mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const props = noopProps();

    render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    expect(detectMock).toHaveBeenCalledTimes(2);
    expect(props.onDetected).toHaveBeenCalledWith(VALID_ADDRESS);
  });

  it('stops all tracks on close and never sets state after unmount', async () => {
    const { stream, tracks } = makeStream(2);
    getUserMediaMock.mockResolvedValue(stream);
    // A deferred decode still in flight when the drawer closes.
    let resolveDetect: (value: Array<{ rawValue: string }>) => void = () => {};
    detectMock.mockReturnValue(new Promise(resolve => (resolveDetect = resolve)));
    const props = noopProps();

    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const { rerender } = render(<ScanQrDrawer open {...props} />);
    await flushAsync();

    // Close: teardown must cancel the loop and stop the camera.
    rerender(<ScanQrDrawer open={false} {...props} />);
    tracks.forEach(track => expect(track.stop).toHaveBeenCalledTimes(1));

    // The in-flight decode resolves AFTER teardown: the cancelled guard must
    // swallow it without a stray onDetected or a setState-after-unmount warning.
    await act(async () => {
      resolveDetect([{ rawValue: VALID_ADDRESS }]);
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(props.onDetected).not.toHaveBeenCalled();
    const reactWarnings = consoleError.mock.calls.filter(([msg]) =>
      typeof msg === 'string' ? /not wrapped in act|unmounted component|memory leak/.test(msg) : false
    );
    expect(reactWarnings).toHaveLength(0);

    consoleError.mockRestore();
  });
});

describe('ScanQrDrawer user-visible errors', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    jest.mocked(reportUserVisibleError).mockClear();
  });

  afterEach(() => jest.useRealTimers());

  const expectReport = async (id: string) => {
    await act(async () => jest.advanceTimersByTimeAsync(999));
    expect(reportUserVisibleError).not.toHaveBeenCalled();
    await act(async () => jest.advanceTimersByTimeAsync(1));
    expect(jest.mocked(reportUserVisibleError).mock.calls).toEqual([[id, 'inline']]);
    await act(async () => jest.advanceTimersByTimeAsync(1000));
    expect(reportUserVisibleError).toHaveBeenCalledTimes(1);
  };

  it('reports cameraPermissionDenied while its closeable permission failure remains visible', async () => {
    getUserMediaMock.mockRejectedValueOnce(domError('NotAllowedError'));
    const props = noopProps();
    await act(async () => {
      render(<ScanQrDrawer open {...props} />);
    });

    expect(screen.getByRole('heading', { name: 'cameraPermissionDenied' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'close' })).toBeEnabled();
    await expectReport('cameraPermissionDenied');
  });

  it('reports noCameraFound without forwarding the failed camera request', async () => {
    getUserMediaMock.mockRejectedValueOnce(new Error('Camera URL https://camera.invalid/private?amount=123.45'));
    await act(async () => {
      render(<ScanQrDrawer open {...noopProps()} />);
    });

    expect(screen.getByRole('heading', { name: 'noCameraFound' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'close' })).toBeEnabled();
    await expectReport('noCameraFound');
  });

  it('reports invalidMidenAddress while an invalid QR remains visible and scanning continues', async () => {
    const { stream } = makeStream();
    getUserMediaMock.mockResolvedValueOnce(stream);
    detectMock.mockResolvedValueOnce([{ rawValue: 'https://qr.invalid/private?amount=123.45' }]);
    const props = noopProps();
    await act(async () => {
      render(<ScanQrDrawer open {...props} />);
    });

    expect(screen.getByText('invalidMidenAddress')).toBeVisible();
    expect(screen.getByTestId('scan-qr-video')).toBeInTheDocument();
    expect(props.onDetected).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalled();
    await expectReport('invalidMidenAddress');
  });
});

it('hands its anchor to the drawer, so Command opens it as a dropdown under the control', () => {
  const anchorRef = React.createRef<HTMLElement>();
  render(<ScanQrDrawer open={false} {...noopProps()} anchorRef={anchorRef} />);
  expect(mockDrawerAnchor).toBe(anchorRef);
});
