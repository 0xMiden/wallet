import { evaluateHardUpdateBreakpoint, getCurrentWalletVersion } from './hard-breakpoint';

describe('evaluateHardUpdateBreakpoint', () => {
  it('returns null when currentVersion is missing or invalid', () => {
    expect(evaluateHardUpdateBreakpoint(undefined, ['1.18.0'])).toBeNull();
    expect(evaluateHardUpdateBreakpoint('', ['1.18.0'])).toBeNull();
    expect(evaluateHardUpdateBreakpoint('dev', ['1.18.0'])).toBeNull();
  });

  it('returns null when hardBreakpoints is missing or empty', () => {
    expect(evaluateHardUpdateBreakpoint('1.18.3', undefined)).toBeNull();
    expect(evaluateHardUpdateBreakpoint('1.18.3', [])).toBeNull();
  });

  it('returns null when currentVersion meets or exceeds every breakpoint', () => {
    expect(evaluateHardUpdateBreakpoint('1.18.3', ['1.17.0', '1.18.3'])).toBeNull();
    expect(evaluateHardUpdateBreakpoint('1.19.0', ['1.18.0', '1.18.9'])).toBeNull();
  });

  it('returns the highest matching breakpoint strictly newer than currentVersion', () => {
    expect(evaluateHardUpdateBreakpoint('1.18.2', ['1.18.0', '1.18.5', '1.20.0', '1.19.1'])).toEqual({
      currentVersion: '1.18.2',
      requiredVersion: '1.20.0'
    });
  });

  it('ignores invalid breakpoint entries', () => {
    expect(evaluateHardUpdateBreakpoint('1.18.2', ['invalid', '1.18.0'])).toBeNull();
    expect(evaluateHardUpdateBreakpoint('1.18.2', ['invalid', '1.19.0'])).toEqual({
      currentVersion: '1.18.2',
      requiredVersion: '1.19.0'
    });
  });
});

describe('getCurrentWalletVersion', () => {
  const originalVersion = process.env.VERSION;
  const originalE2E = process.env.MIDEN_E2E_TEST;

  afterEach(() => {
    process.env.VERSION = originalVersion;
    process.env.MIDEN_E2E_TEST = originalE2E;
    delete window.__MIDEN_E2E_UPDATE__;
    window.sessionStorage.clear();
  });

  it('reads process.env.VERSION when valid and returns undefined when invalid', () => {
    process.env.MIDEN_E2E_TEST = 'false';
    process.env.VERSION = '1.18.3';
    expect(getCurrentWalletVersion()).toBe('1.18.3');

    process.env.VERSION = 'invalid';
    expect(getCurrentWalletVersion()).toBeUndefined();

    delete process.env.VERSION;
    expect(getCurrentWalletVersion()).toBeUndefined();
  });

  it('uses the E2E injection only when MIDEN_E2E_TEST is true', () => {
    process.env.VERSION = '1.18.3';
    process.env.MIDEN_E2E_TEST = 'false';
    window.__MIDEN_E2E_UPDATE__ = {
      platform: 'chrome',
      currentVersion: '1.15.0',
      availableVersion: '1.19.0'
    };
    expect(getCurrentWalletVersion()).toBe('1.18.3');

    process.env.MIDEN_E2E_TEST = 'true';
    expect(getCurrentWalletVersion()).toBe('1.15.0');

    delete window.__MIDEN_E2E_UPDATE__;
    window.sessionStorage.setItem(
      '__miden_e2e_update__',
      JSON.stringify({ platform: 'android', currentVersion: '1.14.0', availableVersion: '1.19.0' })
    );
    expect(getCurrentWalletVersion()).toBe('1.14.0');

    window.sessionStorage.setItem('__miden_e2e_update__', 'not-json');
    expect(getCurrentWalletVersion()).toBe('1.18.3');

    window.__MIDEN_E2E_UPDATE__ = {
      platform: 'chrome',
      currentVersion: 'bad',
      availableVersion: '1.19.0'
    };
    expect(getCurrentWalletVersion()).toBe('1.18.3');

    delete window.__MIDEN_E2E_UPDATE__;
    window.sessionStorage.clear();
    expect(getCurrentWalletVersion()).toBe('1.18.3');
  });
});
