const mockProxy = { check: jest.fn(), performUpdate: jest.fn(), openPlayStore: jest.fn(), openAppStore: jest.fn() };
const mockRegisterPlugin = jest.fn<typeof mockProxy, unknown[]>(() => mockProxy);

jest.mock('@capacitor/core', () => ({
  registerPlugin: (...args: unknown[]) => mockRegisterPlugin(...args)
}));

describe('getNativeUpdateAvailabilityPlugin', () => {
  it('registers UpdateAvailability once and reuses the proxy', () => {
    const { getNativeUpdateAvailabilityPlugin } = require('./native-plugin');

    const first = getNativeUpdateAvailabilityPlugin();
    const second = getNativeUpdateAvailabilityPlugin();

    expect(first).toBe(mockProxy);
    expect(second).toBe(first);
    expect(mockRegisterPlugin).toHaveBeenCalledTimes(1);
    expect(mockRegisterPlugin).toHaveBeenCalledWith('UpdateAvailability');
  });
});
