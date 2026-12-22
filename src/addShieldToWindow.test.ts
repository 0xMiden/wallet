const mockInstallShieldWindowProvider = jest.fn();

jest.mock('./lib/adapter/shieldWindowProvider', () => ({
  __esModule: true,
  installShieldWindowProvider: (...args: unknown[]) => mockInstallShieldWindowProvider(...args)
}));

let errorSpy: jest.SpyInstance;

function load(): void {
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('./addShieldToWindow');
}

beforeEach(() => {
  mockInstallShieldWindowProvider.mockReset();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('addShieldToWindow entry module', () => {
  it('installs the Shield EIP-6963 provider without overriding window.ethereum', () => {
    load();
    expect(mockInstallShieldWindowProvider).toHaveBeenCalledTimes(1);
    expect(mockInstallShieldWindowProvider).toHaveBeenCalledWith({ setWindowEthereumIfOptedIn: false });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('swallows and logs errors thrown during installation', () => {
    const boom = new Error('shield install failed');
    mockInstallShieldWindowProvider.mockImplementationOnce(() => {
      throw boom;
    });
    expect(() => load()).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith(boom);
  });
});
