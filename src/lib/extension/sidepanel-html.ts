const HEAD_TAG = '<head>';
const ENTRY_SCRIPT_RE = /<script\b(?=[^>]*\stype="module")[^>]*\ssrc="([^"]+)"[^>]*>\s*<\/script>/;
const MAIN_STYLESHEET_RE = /<link\b(?=[^>]*\srel="stylesheet")[^>]*\shref="\/static\/styles\/main\.css"[^>]*>/;

export function transformChromeSidepanelHtml(html: string): string {
  if (!html.includes(HEAD_TAG)) {
    throw new Error('Chrome sidebar head tag missing');
  }
  if (!ENTRY_SCRIPT_RE.test(html)) {
    throw new Error('Chrome sidebar entry script missing');
  }
  if (!MAIN_STYLESHEET_RE.test(html)) {
    throw new Error('Chrome sidebar main stylesheet link missing');
  }
  return html
    .replace(
      HEAD_TAG,
      `${HEAD_TAG}\n    <link rel="preload" href="/sidebar-cached-home.css" as="style">` +
        '\n    <link rel="preload" href="/static/styles/main.css" as="style">' +
        '\n    <link rel="preload" href="/sidebar-cache-start.js" as="script">' +
        '\n    <link rel="preload" href="/globals.js" as="script">' +
        '\n    <script src="/sidebar-cache-start.js"></script>'
    )
    .replace(ENTRY_SCRIPT_RE, '<script src="/globals.js" data-sidebar-entry="$1"></script>')
    .replace(
      MAIN_STYLESHEET_RE,
      '<link rel="stylesheet" href="/sidebar-cached-home.css">\n    <link rel="stylesheet" href="/static/styles/main.css" media="print" data-sidebar-full-css>'
    );
}
