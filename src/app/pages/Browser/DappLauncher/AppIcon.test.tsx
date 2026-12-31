import React from 'react';

import { fireEvent, render } from '@testing-library/react';

import { tintForAddress } from 'components/contacts/ContactAvatar';

import { _resetAppIconColorCacheForTest, AppIcon, appInitial, appTint } from './AppIcon';

const slot = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-slot="app-icon"]');

function mockCanvasPixel(pixel: [number, number, number, number] | Error | null) {
  const clearRect = jest.fn();
  const drawImage = jest.fn();
  const getImageData = jest.fn(() => {
    if (pixel instanceof Error) throw pixel;
    const data = new Uint8ClampedArray(pixel ?? [0, 0, 0, 0]);
    return { data } as ImageData;
  });
  const spy = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    if (pixel === null) return null;
    return { clearRect, drawImage, getImageData } as unknown as CanvasRenderingContext2D;
  });
  return { spy, clearRect, drawImage, getImageData };
}

function setNaturalSize(img: HTMLImageElement, width: number, height: number) {
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: width });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: height });
}

describe('appTint', () => {
  it('is stable per host, whatever the path or trailing slash', () => {
    expect(appTint('https://faucet.testnet.miden.io/')).toBe(appTint('https://faucet.testnet.miden.io'));
    expect(appTint('https://www.faucet.testnet.miden.io/mint')).toBe(appTint('https://faucet.testnet.miden.io'));
    expect(appTint('https://faucet.testnet.miden.io/')).toBe(tintForAddress('faucet.testnet.miden.io'));
  });

  it('gives the two faucets different tints from the contact avatar palette', () => {
    expect(appTint('https://faucet.testnet.miden.io/')).toBe('#D9885A');
    expect(appTint('https://faucets.forkchoice.xyz/')).toBe('#7E7E96');
  });

  it('hashes a string that is not a URL as given', () => {
    expect(appTint('not a url')).toBe(tintForAddress('not a url'));
  });
});

describe('appInitial', () => {
  it('uses the name, or the host when there is none', () => {
    expect(appInitial('faucet', 'https://x.example')).toBe('F');
    expect(appInitial('  ', 'https://www.zoro.example')).toBe('Z');
  });
});

describe('AppIcon', () => {
  beforeEach(() => {
    _resetAppIconColorCacheForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('draws the initial on the url tint without an icon, the same color on every render', () => {
    const first = render(<AppIcon url="https://faucets.forkchoice.xyz/" name="Forkchoice" />);
    const second = render(<AppIcon url="https://faucets.forkchoice.xyz/" name="Forkchoice" />);
    const [a, b] = [slot(first.container), slot(second.container)];
    expect(a).toHaveAttribute('data-letter', 'true');
    expect(a).toHaveTextContent('F');
    expect(a).toHaveStyle({ backgroundColor: '#7E7E96' });
    expect(b?.style.backgroundColor).toBe(a?.style.backgroundColor);
  });

  it('puts an image on the surface opposite to the one it sits on', () => {
    const onFill = render(<AppIcon url="https://a.example" name="A" icon="a.png" surface="fill" />);
    expect(slot(onFill.container)).toHaveClass('bg-page', 'rounded-xl');
    const onPage = render(<AppIcon url="https://a.example" name="A" icon="a.png" surface="page" />);
    expect(slot(onPage.container)).toHaveClass('bg-fill');
  });

  it('falls back to the initial when the image fails to load', () => {
    const { container } = render(<AppIcon url="https://a.example" name="Apple" icon="broken.png" />);
    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    if (img) fireEvent.error(img);
    expect(slot(container)).toHaveAttribute('data-letter', 'true');
    expect(slot(container)).toHaveTextContent('A');
  });

  it('uses a single img tag with anonymous CORS, no-referrer, and no scale-[100] background layer', () => {
    const { container } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/icon.png" />
    );
    expect(container.querySelector('[style*="background-image"]')).toBeNull();
    expect(container.querySelector('[class*="scale-[100]"]')).toBeNull();
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toHaveAttribute('crossorigin', 'anonymous');
    expect(imgs[0]).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('samples opaque center pixel on load and caches it across re-renders', () => {
    const { drawImage, getImageData } = mockCanvasPixel([12, 34, 56, 255]);
    const url = 'https://raw.githubusercontent.com/org/repo/opaque.png';
    const { container, rerender } = render(<AppIcon url="https://a.example" name="Apple" icon={url} />);
    const img = container.querySelector('img')!;
    setNaturalSize(img, 256, 128);
    fireEvent.load(img);

    expect(drawImage).toHaveBeenCalledWith(img, 128, 64, 1, 1, 0, 0, 1, 1);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });

    rerender(<AppIcon url="https://a.example" name="Apple" icon={url} size="hero" />);
    fireEvent.load(container.querySelector('img')!);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });
  });

  it('samples semi-transparent center pixel as rgba', () => {
    mockCanvasPixel([10, 20, 30, 128]);
    const { container } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/semi.png" />
    );
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);
    fireEvent.load(img);

    expect(slot(container)?.style.backgroundColor).toBe('rgba(10, 20, 30, 0.502)');
  });

  it('leaves tile background unset when the center pixel is fully transparent', () => {
    mockCanvasPixel([255, 0, 0, 0]);
    const { container } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/clear.png" />
    );
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);
    fireEvent.load(img);

    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(slot(container)).toHaveClass('bg-fill');
  });

  it('handles tainted cross-origin canvas errors gracefully', () => {
    mockCanvasPixel(new Error('SecurityError'));
    const { container } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/tainted.png" />
    );
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);
    expect(() => fireEvent.load(img)).not.toThrow();
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(slot(container)).toHaveClass('bg-fill');
  });

  it('degrades gracefully when 2d canvas context is unavailable', () => {
    mockCanvasPixel(null);
    const { container } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/noctx.png" />
    );
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);
    expect(() => fireEvent.load(img)).not.toThrow();
    expect(slot(container)?.style.backgroundColor).toBe('');
  });

  it('clears sampled color on error, falls back to appTint, and recovers when the icon URL changes', () => {
    mockCanvasPixel([12, 34, 56, 255]);
    const { container, rerender } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/one.png" />
    );
    const imgs = container.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    setNaturalSize(imgs[0]!, 64, 64);
    fireEvent.load(imgs[0]!);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });

    fireEvent.error(imgs[0]!);
    expect(slot(container)).toHaveAttribute('data-letter', 'true');
    expect(slot(container)).toHaveStyle({ backgroundColor: appTint('https://a.example') });

    rerender(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/two.png" />
    );
    expect(slot(container)).not.toHaveAttribute('data-letter');
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(slot(container)?.style.backgroundColor).toBe('');
  });

  it('syncs cached sampled color to sibling icons mounted before the first load', () => {
    const { getImageData } = mockCanvasPixel([12, 34, 56, 255]);
    const url = 'https://raw.githubusercontent.com/org/repo/sibling.png';
    const { container } = render(
      <>
        <AppIcon url="https://a.example" name="Apple" icon={url} />
        <AppIcon url="https://a.example" name="Apple" icon={url} size="hero" />
      </>
    );
    const imgs = container.querySelectorAll('img');
    const tiles = container.querySelectorAll<HTMLElement>('[data-slot="app-icon"]');
    expect(imgs).toHaveLength(2);
    expect(tiles).toHaveLength(2);

    setNaturalSize(imgs[0]!, 64, 64);
    setNaturalSize(imgs[1]!, 64, 64);
    fireEvent.load(imgs[0]!);
    fireEvent.load(imgs[1]!);

    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(tiles[0]).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });
    expect(tiles[1]).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });
  });
});
