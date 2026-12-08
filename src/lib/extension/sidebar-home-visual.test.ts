/** @jest-environment jsdom */
import { captureSidebarVisual, renderSidebarVisual } from './sidebar-home-visual';

const origin = 'chrome-extension://wallet/';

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
