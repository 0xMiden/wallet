import React from 'react';

import { render, waitFor } from '@testing-library/react';

import { useAlertsCoordinator } from 'lib/alerts/useAlertsCoordinator';
import { AlertsRuntimeBridge } from 'screens/alerts/AlertsRuntimeBridge';

jest.mock('lib/alerts/useAlertsCoordinator', () => ({
  useAlertsCoordinator: jest.fn()
}));

const mockInitDesktop = jest.fn();
jest.mock('lib/desktop/notifications', () => ({
  initDesktopAlertsBridge: (...args: unknown[]) => mockInitDesktop(...args)
}));

const mockInitNative = jest.fn();
const mockMarkNavReady = jest.fn();
jest.mock('lib/mobile/native-notifications', () => ({
  initNativeNotifications: (...args: unknown[]) => mockInitNative(...args),
  markMobileNavigationReady: (...args: unknown[]) => mockMarkNavReady(...args)
}));

const mockIsDesktop = jest.fn(() => false);
const mockIsMobile = jest.fn(() => false);
const mockIsExtension = jest.fn(() => false);
const mockRegisterExtensionAlertsBridge = jest.fn();
jest.mock('lib/platform', () => ({
  isDesktop: () => mockIsDesktop(),
  isMobile: () => mockIsMobile(),
  isExtension: () => mockIsExtension()
}));
jest.mock('lib/extension/alerts-poller', () => ({
  registerExtensionAlertsBridge: () => mockRegisterExtensionAlertsBridge()
}));

describe('AlertsRuntimeBridge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsDesktop.mockReturnValue(false);
    mockIsMobile.mockReturnValue(false);
    mockIsExtension.mockReturnValue(false);
    mockInitDesktop.mockResolvedValue(undefined);
    mockInitNative.mockResolvedValue(undefined);
  });

  it('always mounts coordinator on extension/web without desktop or mobile init', () => {
    const { container } = render(<AlertsRuntimeBridge />);
    expect(container.firstChild).toBeNull();
    expect(useAlertsCoordinator).toHaveBeenCalledTimes(1);
    expect(mockInitDesktop).not.toHaveBeenCalled();
    expect(mockMarkNavReady).not.toHaveBeenCalled();
  });

  it('initializes desktop alerts bridge on desktop and swallows rejections', async () => {
    mockIsDesktop.mockReturnValue(true);
    mockInitDesktop.mockRejectedValue(new Error('bridge error'));
    render(<AlertsRuntimeBridge />);
    await waitFor(() => expect(mockInitDesktop).toHaveBeenCalledTimes(1));
  });

  it('marks navigation ready and initializes native notifications on mobile', async () => {
    mockIsMobile.mockReturnValue(true);
    mockInitNative.mockRejectedValue(new Error('native init failed'));
    render(<AlertsRuntimeBridge />);
    await waitFor(() => {
      expect(mockMarkNavReady).toHaveBeenCalledTimes(1);
      expect(mockInitNative).toHaveBeenCalledTimes(1);
    });
  });

  it('registers extension alerts bridge on browser extensions', () => {
    mockIsExtension.mockReturnValue(true);
    render(<AlertsRuntimeBridge />);
    expect(mockRegisterExtensionAlertsBridge).toHaveBeenCalledTimes(1);
  });

  it('registers extension alerts bridge before coordinator effects run', () => {
    const events: string[] = [];
    mockIsExtension.mockReturnValue(true);
    mockRegisterExtensionAlertsBridge.mockImplementationOnce(() => {
      events.push('bridge');
    });
    jest.mocked(useAlertsCoordinator).mockImplementationOnce(() => {
      React.useEffect(() => {
        events.push('coordinator');
      }, []);
    });
    render(<AlertsRuntimeBridge />);
    expect(events).toEqual(['bridge', 'coordinator']);
  });
});
