// The sign-in provider of the overview, the result of a sign-out, the error
// sentences of the sign-in page, and the action after the session ended. Run: yarn admin:test.
import { describe, expect, test } from '@jest/globals';

import { THEME_KEY as SIGNIN_THEME_KEY, signInErrorText, themeClass } from '../../../public/signin.js';
import { overviewBody } from '../__fixtures__/overview';
import { logoutOutcome, readAuth, readOverview } from '../api';
import { SESSION_TEXT, SIGN_IN_LABEL, SIGN_IN_PATH } from '../errors';
import { THEME_KEY } from '../theme';

describe('auth', () => {
  test('readAuth: google and access; a missing field is access', () => {
    expect(readAuth({ provider: 'google' })).toEqual({ provider: 'google' });
    expect(readAuth({ provider: 'access' })).toEqual({ provider: 'access' });
    expect(readAuth(undefined)).toEqual({ provider: 'access' });
  });

  test('readAuth refuses a field that is there with a bad value', () => {
    const bad = [null, 'google', [], {}, { provider: 'okta' }, { provider: 'Google' }, { provider: null }, 1];
    for (const value of bad) expect(() => readAuth(value)).toThrow();
  });

  test('readOverview reads auth; a Worker older than Google sign-in has no auth field', () => {
    expect(readOverview(overviewBody({ chains: false, auth: { provider: 'google' } })).auth.provider).toBe('google');
    expect(readOverview(overviewBody({ chains: false, auth: { provider: 'access' } })).auth.provider).toBe('access');
    expect(readOverview(overviewBody({ chains: false })).auth.provider).toBe('access');
    expect(() => readOverview(overviewBody({ chains: false, auth: { provider: 'other' } }))).toThrow();
    expect(() => readOverview(overviewBody({ chains: false, auth: null }))).toThrow();
  });

  test('logoutOutcome: 204, an ended session and a redirect sign out; all else failed', () => {
    expect(logoutOutcome({ status: 204, type: 'basic' })).toBe('signed_out');
    expect(logoutOutcome({ status: 401, type: 'basic' })).toBe('signed_out');
    expect(logoutOutcome({ status: 403, type: 'basic' })).toBe('signed_out');
    // A response of `redirect: 'manual'` has status 0 and the type opaqueredirect.
    expect(logoutOutcome({ status: 0, type: 'opaqueredirect' })).toBe('signed_out');
    for (const status of [200, 400, 404, 429, 500, 503]) {
      expect(logoutOutcome({ status, type: 'basic' })).toBe('failed');
    }
  });

  test('after the session ended, the action starts a new sign-in at the dashboard', () => {
    expect(SIGN_IN_PATH).toBe('/admin/');
    expect(SIGN_IN_LABEL).toBe('Sign in again');
    expect(SESSION_TEXT).toBe('Your session ended. Sign in again to continue.');
    expect(SESSION_TEXT).not.toContain('Reload');
  });
});

describe('sign-in page', () => {
  test('signInErrorText maps each known code to its sentence', () => {
    expect(signInErrorText('?error=domain')).toBe(
      'This Google account is not allowed. Sign in with your team Google account.'
    );
    expect(signInErrorText('?error=state')).toBe('The sign-in took too long or did not start here. Try again.');
    expect(signInErrorText('?error=denied')).toBe('The sign-in was cancelled.');
    expect(signInErrorText('?error=failed')).toBe('Google did not confirm the sign-in. Try again.');
    // With no leading `?`, and with other parameters.
    expect(signInErrorText('error=denied')).toBe('The sign-in was cancelled.');
    expect(signInErrorText('?x=1&error=failed')).toBe('Google did not confirm the sign-in. Try again.');
  });

  test('signInErrorText ignores every other value', () => {
    const ignored = [
      '',
      '?',
      '?error=',
      '?error=DOMAIN',
      '?error=domain%20',
      '?error=%3Cb%3Ehi%3C%2Fb%3E',
      '?error=toString',
      '?error=__proto__',
      '?code=domain',
      '?mock=signin_domain'
    ];
    for (const search of ignored) expect(signInErrorText(search)).toBeNull();
  });

  test('the sign-in sentences: sentence case, no exclamation mark, no text of the URL', () => {
    for (const code of ['domain', 'state', 'denied', 'failed']) {
      const text = signInErrorText(`?error=${code}`);
      expect(text).not.toBeNull();
      expect(text).not.toContain('!');
      expect(text).not.toContain(code);
      expect(text).toMatch(/^[A-Z].*\.$/);
    }
  });

  test('the sign-in page reads the theme key of the dashboard', () => {
    expect(SIGNIN_THEME_KEY).toBe(THEME_KEY);
    expect(themeClass('light')).toBe('light');
    expect(themeClass('dark')).toBe('dark');
    expect(themeClass('system')).toBeNull();
    expect(themeClass(null)).toBeNull();
    expect(themeClass('Dark')).toBeNull();
  });
});
