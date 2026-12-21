/** @jest-environment jsdom */
import {
  MAX_CACHED_SIDEBAR_LOGOS,
  MAX_LOGO_DATA_URL_LENGTH,
  MAX_TOTAL_LOGO_DATA_URL_CHARS
} from './sidebar-home-logos';
import { captureSidebarVisual, renderSidebarVisual, type SidebarVisual } from './sidebar-home-visual';

const mockPngSpy = jest.fn();
jest.mock('./sidebar-home-logos', () => {
  const actual = jest.requireActual<typeof import('./sidebar-home-logos')>('./sidebar-home-logos');
  return {
    ...actual,
    isPngDataUrl: (value: string) => {
      mockPngSpy(value);
      return actual.isPngDataUrl(value);
    }
  };
});

const origin = 'chrome-extension://wallet/';
const verifiedPngUrl = 'https://raw.githubusercontent.com/0xMiden/token-list/main/logos/mtst1aaa/logo.png';
const validDataUrl = `data:image/png;base64,${'A'.repeat(5000)}`;

beforeEach(() => {
  Element.prototype.checkVisibility = jest.fn(() => true);
});

it('preserves the display structure and asset markers of the original Home', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<time>01:02:03</time><div data-home-actions="true">Home</div><section data-testid="asset-list"><span>USDCX</span></section>';
  const visual = captureSidebarVisual(root, origin);
  expect(visual).not.toBeNull();
  const rendered = renderSidebarVisual(visual!, origin);
  expect(rendered?.textContent).toBe('01:02:03HomeUSDCX');
  expect((rendered as Element).querySelector('[data-testid="asset-list"]')?.textContent).toBe('USDCX');
});

it('does not restore executable HTML, outbound images or event handlers', () => {
  const root = document.createElement('div');
  root.innerHTML =
    '<script>throw new Error()</script><input value="private"><img src="https://example.test/token" onerror="alert(1)">' +
    '<svg><use href="/icons.svg#coin"></use></svg>';
  const visual = captureSidebarVisual(root, origin);
  const rendered = renderSidebarVisual(visual!, origin) as Element;

  expect(rendered.querySelector('script,input,[onerror],[src]')).toBeNull();
  expect(rendered.querySelector('use')?.getAttribute('href')).toBe('/icons.svg#coin');
});

it('captures and renders validated PNG data URLs above MAX_TEXT on img[src] only', () => {
  const root = document.createElement('div');
  root.innerHTML =
    `<img id="resolved" src="${verifiedPngUrl}">` +
    `<img id="inline" src="${validDataUrl}">` +
    '<img id="svg" src="data:image/svg+xml;base64,PHN2Zz4=">' +
    '<img id="local" src="/misc/token-logos/default.svg">' +
    `<svg><use href="${validDataUrl}"></use></svg>`;

  const visual = captureSidebarVisual(root, origin, url => (url === verifiedPngUrl ? validDataUrl : undefined));
  const rendered = renderSidebarVisual(visual!, origin) as Element;
  const imgs = Array.from(rendered.querySelectorAll('img'));

  expect(imgs.map(img => img.getAttribute('src'))).toEqual([
    validDataUrl,
    validDataUrl,
    null,
    '/misc/token-logos/default.svg'
  ]);
  expect(rendered.querySelector('use')?.getAttribute('href')).toBeNull();
  expect(Array.from(rendered.querySelectorAll('img')).map(img => img.getAttribute('decoding'))).toEqual([
    'sync',
    'sync',
    null,
    'sync'
  ]);
});

it('captures multi-asset home snapshots above the previous 420-element limit', () => {
  const root = document.createElement('div');
  root.innerHTML = Array.from({ length: 500 }, () => '<span>x</span>').join('');
  const visual = captureSidebarVisual(root, origin);
  expect(visual).not.toBeNull();
  expect(renderSidebarVisual(visual!, origin)).not.toBeNull();
});

it('enforces single-logo and total PNG data URL budgets during capture and render', () => {
  const makeBigValid = (ch: string) => `data:image/png;base64,${ch.repeat(80_000)}`;
  const distinctValid = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(makeBigValid);
  const oversized = `data:image/png;base64,${'Z'.repeat(MAX_LOGO_DATA_URL_LENGTH)}`;
  const countThatFits = Math.floor(MAX_TOTAL_LOGO_DATA_URL_CHARS / distinctValid[0]!.length);
  const expected = distinctValid.slice(0, countThatFits);

  const root = document.createElement('div');
  root.innerHTML = `<img src="${oversized}">` + distinctValid.map(src => `<img src="${src}">`).join('');

  const visual = captureSidebarVisual(root, origin) as Exclude<SidebarVisual, string>;
  const capturedSrcs = visual.children.flatMap(child =>
    typeof child !== 'string' && child.attributes.src ? [child.attributes.src] : []
  );
  expect(capturedSrcs).toEqual(expected);

  const rendered = renderSidebarVisual(visual, origin) as Element;
  const renderedSrcs = Array.from(rendered.querySelectorAll('img[src]')).map(img => img.getAttribute('src'));
  expect(renderedSrcs).toEqual(expected);

  // Also enforce both single-logo and total budgets in renderSidebarVisual when fed a crafted visual directly.
  const crafted = {
    tag: 'div',
    attributes: {},
    children: [
      { tag: 'img', attributes: { src: oversized }, children: [] },
      ...distinctValid.map(src => ({ tag: 'img', attributes: { src }, children: [] }))
    ]
  };
  const craftedRendered = renderSidebarVisual(crafted, origin) as Element;
  expect(Array.from(craftedRendered.querySelectorAll('img[src]')).map(img => img.getAttribute('src'))).toEqual(
    expected
  );
});

it('charges identical repeated PNG data URLs once against the total budget during capture and render', () => {
  const bigValid = `data:image/png;base64,${'Q'.repeat(80_000)}`;
  const count = Math.floor(MAX_TOTAL_LOGO_DATA_URL_CHARS / bigValid.length) + 2;
  const root = document.createElement('div');
  root.innerHTML = Array.from({ length: count }, () => `<img src="${bigValid}">`).join('');

  const visual = captureSidebarVisual(root, origin) as Exclude<SidebarVisual, string>;
  expect(
    visual.children.flatMap(child => (typeof child !== 'string' && child.attributes.src ? [child.attributes.src] : []))
  ).toHaveLength(count);

  const rendered = renderSidebarVisual(visual, origin) as Element;
  expect(rendered.querySelectorAll('img[src]')).toHaveLength(count);
});

it('rejects data URLs on non-img elements during renderSidebarVisual', () => {
  const rendered = renderSidebarVisual(
    {
      tag: 'div',
      attributes: { src: validDataUrl },
      children: [
        { tag: 'use', attributes: { href: validDataUrl }, children: [] },
        { tag: 'img', attributes: { src: 'data:image/svg+xml;base64,PHN2Zz4=' }, children: [] }
      ]
    },
    origin
  ) as Element;

  expect(rendered.getAttribute('src')).toBeNull();
  expect(rendered.querySelector('use')?.getAttribute('href')).toBeNull();
  expect(rendered.querySelector('img')?.getAttribute('src')).toBeNull();
});

it('filters inline PNG data URLs when allowDataUrl is supplied', () => {
  const disallowed = `data:image/png;base64,${'B'.repeat(5000)}`;
  const root = document.createElement('div');
  root.innerHTML = `<img src="${validDataUrl}"><img src="${disallowed}">`;

  const visual = captureSidebarVisual(root, origin, undefined, value => value === validDataUrl);
  const rendered = renderSidebarVisual(visual!, origin) as Element;
  expect(Array.from(rendered.querySelectorAll('img')).map(img => img.getAttribute('src'))).toEqual([
    validDataUrl,
    null
  ]);
});

it('caps serialized repeated PNG data URLs and distinct PNG data URL count during capture and render', () => {
  const bigValid = `data:image/png;base64,${'R'.repeat(80_000)}`;
  const maxSerialized = MAX_TOTAL_LOGO_DATA_URL_CHARS * 4;
  const expectedRepeats = Math.floor(maxSerialized / bigValid.length);
  const root = document.createElement('div');
  root.innerHTML = Array.from({ length: 30 }, () => `<img src="${bigValid}">`).join('');

  const visual = captureSidebarVisual(root, origin) as Exclude<SidebarVisual, string>;
  expect(
    visual.children.flatMap(child => (typeof child !== 'string' && child.attributes.src ? [child.attributes.src] : []))
  ).toHaveLength(expectedRepeats);

  const craftedRepeats = {
    tag: 'div',
    attributes: {},
    children: Array.from({ length: 30 }, () => ({ tag: 'img', attributes: { src: bigValid }, children: [] }))
  };
  const renderedRepeats = renderSidebarVisual(craftedRepeats, origin) as Element;
  expect(renderedRepeats.querySelectorAll('img[src]')).toHaveLength(expectedRepeats);

  const distinctSmall = Array.from(
    { length: MAX_CACHED_SIDEBAR_LOGOS + 2 },
    (_, i) => `data:image/png;base64,${'A'.repeat(16 + i)}`
  );
  const distinctRoot = document.createElement('div');
  distinctRoot.innerHTML = distinctSmall.map(src => `<img src="${src}">`).join('');
  const distinctVisual = captureSidebarVisual(distinctRoot, origin) as Exclude<SidebarVisual, string>;
  expect(
    distinctVisual.children.flatMap(child =>
      typeof child !== 'string' && child.attributes.src ? [child.attributes.src] : []
    )
  ).toHaveLength(MAX_CACHED_SIDEBAR_LOGOS);

  const craftedDistinct = {
    tag: 'div',
    attributes: {},
    children: distinctSmall.map(src => ({ tag: 'img', attributes: { src }, children: [] }))
  };
  expect((renderSidebarVisual(craftedDistinct, origin) as Element).querySelectorAll('img[src]')).toHaveLength(
    MAX_CACHED_SIDEBAR_LOGOS
  );

  // Short-circuit seenDataUrls before re-running isPngDataUrl or allowDataUrl on repeated occurrences.
  const allowSpy = jest.fn(() => true);
  mockPngSpy.mockClear();
  const inlineDupRoot = document.createElement('div');
  inlineDupRoot.innerHTML = `<img src="${validDataUrl}"><img src="${validDataUrl}"><img src="${validDataUrl}">`;
  captureSidebarVisual(inlineDupRoot, origin, undefined, allowSpy);
  expect(allowSpy).toHaveBeenCalledTimes(1);
  expect(mockPngSpy).toHaveBeenCalledTimes(1);

  allowSpy.mockClear();
  mockPngSpy.mockClear();
  const resolvedDupRoot = document.createElement('div');
  resolvedDupRoot.innerHTML = `<img src="${verifiedPngUrl}"><img src="${verifiedPngUrl}">`;
  const resolvedVisual = captureSidebarVisual(
    resolvedDupRoot,
    origin,
    url => (url === verifiedPngUrl ? validDataUrl : undefined),
    allowSpy
  )!;
  expect(allowSpy).toHaveBeenCalledTimes(1);
  // Once for inline check on img1, once for candidate check on img1, once for inline check on img2 (candidate short-circuits).
  expect(mockPngSpy).toHaveBeenCalledTimes(3);

  mockPngSpy.mockClear();
  renderSidebarVisual(resolvedVisual, origin);
  expect(mockPngSpy).toHaveBeenCalledTimes(1);
});
