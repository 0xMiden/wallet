const NATIVE_WALLET_ORIGIN = /^(?:capacitor|tauri):\/\/localhost$/;
const CHROME_WALLET_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const FIREFOX_WALLET_ORIGIN = /^moz-extension:\/\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isExactWalletOrigin(value) {
  if (value.includes('*')) return false;

  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  if (url.protocol === 'https:') return value === url.origin;
  if (url.protocol === 'http:') {
    return value === url.origin && (url.hostname === 'localhost' || url.hostname === 'tauri.localhost');
  }

  return (
    value === url.href &&
    (NATIVE_WALLET_ORIGIN.test(value) || CHROME_WALLET_ORIGIN.test(value) || FIREFOX_WALLET_ORIGIN.test(value))
  );
}
