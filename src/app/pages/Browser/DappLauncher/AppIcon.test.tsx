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
    expect(slot(container)?.querySelector('span[aria-hidden="true"]')).toBeNull();

    rerender(<AppIcon url="https://a.example" name="Apple" icon={url} size="hero" />);
    fireEvent.load(container.querySelector('img')!);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });
    expect(slot(container)?.querySelector('span[aria-hidden="true"]')).toBeNull();
  });

  it('composites semi-transparent center pixel over bg-fill/bg-page without remounting img', () => {
    mockCanvasPixel([10, 20, 30, 128]);
    const { container } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/semi.png" />
    );
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);
    fireEvent.load(img);

    const tile = slot(container);
    const overlay = tile?.querySelector<HTMLElement>('span[aria-hidden="true"]');
    expect(tile).toHaveClass('bg-fill');
    expect(tile?.style.backgroundColor).toBe('');
    expect(overlay).not.toBeNull();
    expect(overlay).toHaveClass('pointer-events-none', 'absolute', 'inset-0');
    expect(overlay?.style.backgroundColor).toBe('rgba(10, 20, 30, 0.502)');
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(container.querySelector('img')).toBe(img);
    expect(container.querySelector('[style*="background-image"]')).toBeNull();

    const onFill = render(
      <AppIcon
        url="https://a.example"
        name="Apple"
        icon="https://raw.githubusercontent.com/org/repo/semi.png"
        surface="fill"
      />
    );
    expect(slot(onFill.container)).toHaveClass('bg-page');
    expect(slot(onFill.container)?.style.backgroundColor).toBe('');
    expect(slot(onFill.container)?.querySelector<HTMLElement>('span[aria-hidden="true"]')?.style.backgroundColor).toBe(
      'rgba(10, 20, 30, 0.502)'
    );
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
    expect(slot(container)?.querySelector('span[aria-hidden="true"]')).toBeNull();
  });

  it('handles tainted cross-origin canvas errors, caches null for tainted URL, and recovers on a fresh canvas', () => {
    const taintedCanvases = new WeakSet<HTMLCanvasElement>();
    const createdCanvases: HTMLCanvasElement[] = [];
    let currentPixel: [number, number, number, number] | Error = Object.assign(new Error('tainted'), {
      name: 'SecurityError'
    });
    if (typeof DOMException === 'function') {
      currentPixel = new DOMException('tainted', 'SecurityError');
    }
    const getImageDataCalls: HTMLCanvasElement[] = [];
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      if (!createdCanvases.includes(this)) createdCanvases.push(this);
      const canvas = this;
      return {
        clearRect: jest.fn(),
        drawImage: jest.fn(),
        getImageData: jest.fn(() => {
          getImageDataCalls.push(canvas);
          if (taintedCanvases.has(canvas)) {
            throw new DOMException('already tainted', 'SecurityError');
          }
          if (currentPixel instanceof Error || currentPixel instanceof DOMException) {
            taintedCanvases.add(canvas);
            throw currentPixel;
          }
          return { data: new Uint8ClampedArray(currentPixel) } as ImageData;
        })
      } as unknown as CanvasRenderingContext2D;
    });

    const taintedUrl = 'https://raw.githubusercontent.com/org/repo/tainted.png';
    const cleanUrl = 'https://raw.githubusercontent.com/org/repo/clean-after-taint.png';
    const { container, rerender } = render(<AppIcon url="https://a.example" name="Apple" icon={taintedUrl} />);
    const taintedImg = container.querySelector('img')!;
    setNaturalSize(taintedImg, 64, 64);
    expect(() => fireEvent.load(taintedImg)).not.toThrow();
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(slot(container)).toHaveClass('bg-fill');
    expect(getImageDataCalls).toHaveLength(1);

    // Tainted URL outcome is deterministic and cached as null.
    fireEvent.load(taintedImg);
    expect(getImageDataCalls).toHaveLength(1);

    // Subsequent clean icon gets a fresh origin-clean canvas.
    currentPixel = [12, 34, 56, 255];
    rerender(<AppIcon url="https://a.example" name="Apple" icon={cleanUrl} />);
    const cleanImg = container.querySelector('img')!;
    setNaturalSize(cleanImg, 64, 64);
    fireEvent.load(cleanImg);
    expect(createdCanvases.length).toBeGreaterThanOrEqual(2);
    expect(getImageDataCalls).toHaveLength(2);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(12, 34, 56)' });
  });

  it('degrades gracefully when 2d canvas context is unavailable and does not cache the transient failure', () => {
    const spy = mockCanvasPixel(null).spy;
    const url = 'https://raw.githubusercontent.com/org/repo/noctx.png';
    const { container } = render(<AppIcon url="https://a.example" name="Apple" icon={url} />);
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);
    expect(() => fireEvent.load(img)).not.toThrow();
    expect(slot(container)?.style.backgroundColor).toBe('');

    spy.mockRestore();
    const { getImageData } = mockCanvasPixel([20, 40, 60, 255]);
    fireEvent.load(img);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(20, 40, 60)' });
  });

  it('resets a lost cached 2d context and retries once on a fresh context', () => {
    let firstCtxLost = false;
    let calls = 0;
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      calls += 1;
      const isFirst = calls === 1;
      return {
        isContextLost: () => (isFirst ? firstCtxLost : false),
        clearRect: jest.fn(),
        drawImage: jest.fn(),
        getImageData: jest.fn(() => ({
          data: new Uint8ClampedArray(isFirst ? [1, 2, 3, 255] : [77, 88, 99, 255])
        }))
      } as unknown as CanvasRenderingContext2D;
    });

    const { container, rerender } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/healthy.png" />
    );
    const firstImg = container.querySelector('img')!;
    setNaturalSize(firstImg, 64, 64);
    fireEvent.load(firstImg);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(1, 2, 3)' });

    firstCtxLost = true;
    rerender(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/after-loss.png" />
    );
    const secondImg = container.querySelector('img')!;
    setNaturalSize(secondImg, 64, 64);
    fireEvent.load(secondImg);
    expect(calls).toBe(2);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(77, 88, 99)' });
  });

  it('does not cache null when context stays lost or is lost mid-draw', () => {
    let ctxIndex = 0;
    let mode: 'lost' | 'mid-draw' | 'healthy' = 'lost';
    const clearRect = jest.fn();
    const drawImage = jest.fn();
    const getImageData = jest.fn(() => {
      if (mode === 'mid-draw') {
        return { data: new Uint8ClampedArray([0, 0, 0, 0]) } as ImageData;
      }
      return { data: new Uint8ClampedArray([11, 22, 33, 255]) } as ImageData;
    });
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      ctxIndex += 1;
      let lost = mode === 'lost';
      return {
        isContextLost: () => lost,
        clearRect,
        drawImage,
        getImageData: () => {
          if (mode === 'mid-draw') lost = true;
          return getImageData();
        }
      } as unknown as CanvasRenderingContext2D;
    });

    const url = 'https://raw.githubusercontent.com/org/repo/mid-draw-loss.png';
    const { container } = render(<AppIcon url="https://a.example" name="Apple" icon={url} />);
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);

    fireEvent.load(img);
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(ctxIndex).toBe(1);
    expect(clearRect).not.toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
    expect(getImageData).not.toHaveBeenCalled();

    mode = 'mid-draw';
    fireEvent.load(img);
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(ctxIndex).toBe(2);
    expect(getImageData).toHaveBeenCalledTimes(1);

    mode = 'healthy';
    fireEvent.load(img);
    expect(ctxIndex).toBe(3);
    expect(getImageData).toHaveBeenCalledTimes(2);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(11, 22, 33)' });
  });

  it('does not cache non-SecurityError throws or short ImageData payloads', () => {
    let nextResult: [number, number, number, number] | number[] | Error = new DOMException(
      'transient',
      'InvalidStateError'
    );
    let getImageDataCalls = 0;
    const createdCanvases = new Set<HTMLCanvasElement>();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      createdCanvases.add(this);
      return {
        clearRect: jest.fn(),
        drawImage: jest.fn(),
        getImageData: jest.fn(() => {
          getImageDataCalls += 1;
          if (nextResult instanceof Error || nextResult instanceof DOMException) throw nextResult;
          return { data: new Uint8ClampedArray(nextResult) } as ImageData;
        })
      } as unknown as CanvasRenderingContext2D;
    });

    const url = 'https://raw.githubusercontent.com/org/repo/transient.png';
    const { container } = render(<AppIcon url="https://a.example" name="Apple" icon={url} />);
    const img = container.querySelector('img')!;
    setNaturalSize(img, 64, 64);

    fireEvent.load(img);
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(createdCanvases.size).toBe(1);

    nextResult = [];
    fireEvent.load(img);
    expect(createdCanvases.size).toBe(2);
    expect(slot(container)?.style.backgroundColor).toBe('');

    nextResult = [44, 55, 66, 255];
    fireEvent.load(img);
    expect(getImageDataCalls).toBe(3);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(44, 55, 66)' });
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

  it('keys img by icon URL so stale load or error events cannot poison a new URL', () => {
    const { getImageData } = mockCanvasPixel([12, 34, 56, 255]);
    const { container, rerender } = render(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/one.png" />
    );
    const firstImg = container.querySelector('img')!;
    setNaturalSize(firstImg, 64, 64);

    rerender(
      <AppIcon url="https://a.example" name="Apple" icon="https://raw.githubusercontent.com/org/repo/two.png" />
    );
    const secondImg = container.querySelector('img')!;
    expect(secondImg).not.toBe(firstImg);
    expect(firstImg).not.toBeInTheDocument();

    fireEvent.load(firstImg);
    fireEvent.error(firstImg);
    expect(getImageData).not.toHaveBeenCalled();
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(slot(container)).not.toHaveAttribute('data-letter');
  });

  it('clears the reused 1x1 canvas before each draw so prior opaque pixels do not bleed into transparent icons', () => {
    const pixelBySrc = new Map<string, [number, number, number, number]>([
      ['https://raw.githubusercontent.com/org/repo/opaque-first.png', [100, 150, 200, 255]],
      ['https://raw.githubusercontent.com/org/repo/transparent-next.png', [0, 0, 0, 0]]
    ]);
    let buffer: [number, number, number, number] = [0, 0, 0, 0];
    const clearRect = jest.fn(() => {
      buffer = [0, 0, 0, 0];
    });
    const drawImage = jest.fn((img: HTMLImageElement) => {
      const next = pixelBySrc.get(img.getAttribute('src') ?? '') ?? [0, 0, 0, 0];
      if (next[3] > 0) buffer = next;
    });
    const getImageData = jest.fn(() => ({ data: new Uint8ClampedArray(buffer) }) as ImageData);
    jest
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation(() => ({ clearRect, drawImage, getImageData }) as unknown as CanvasRenderingContext2D);

    const { container, rerender } = render(
      <AppIcon
        url="https://a.example"
        name="Apple"
        icon="https://raw.githubusercontent.com/org/repo/opaque-first.png"
      />
    );
    const firstImg = container.querySelector('img')!;
    setNaturalSize(firstImg, 64, 64);
    fireEvent.load(firstImg);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(100, 150, 200)' });

    rerender(
      <AppIcon
        url="https://a.example"
        name="Apple"
        icon="https://raw.githubusercontent.com/org/repo/transparent-next.png"
      />
    );
    const secondImg = container.querySelector('img')!;
    setNaturalSize(secondImg, 64, 64);
    fireEvent.load(secondImg);

    expect(clearRect).toHaveBeenNthCalledWith(1, 0, 0, 1, 1);
    expect(clearRect).toHaveBeenNthCalledWith(2, 0, 0, 1, 1);
    expect(clearRect.mock.invocationCallOrder[0]!).toBeLessThan(drawImage.mock.invocationCallOrder[0]!);
    expect(clearRect.mock.invocationCallOrder[1]!).toBeLessThan(drawImage.mock.invocationCallOrder[1]!);
    expect(slot(container)?.style.backgroundColor).toBe('');
    expect(slot(container)).toHaveClass('bg-fill');
  });

  it('evicts the oldest cached icon color after 256 entries in FIFO order', () => {
    const { getImageData } = mockCanvasPixel([12, 34, 56, 255]);
    const urlFor = (index: number) => `https://raw.githubusercontent.com/org/repo/icon-${index}.png`;

    const { container, rerender } = render(<AppIcon url="https://a.example" name="Apple" icon={urlFor(0)} />);
    for (let i = 0; i <= 256; i += 1) {
      rerender(<AppIcon url="https://a.example" name="Apple" icon={urlFor(i)} />);
      const img = container.querySelector('img')!;
      setNaturalSize(img, 64, 64);
      fireEvent.load(img);
    }
    expect(getImageData).toHaveBeenCalledTimes(257);

    // Entries 1 and 256 remain cached.
    for (const cachedIndex of [1, 256]) {
      rerender(<AppIcon url="https://a.example" name="Apple" icon={urlFor(cachedIndex)} />);
      const img = container.querySelector('img')!;
      setNaturalSize(img, 64, 64);
      fireEvent.load(img);
    }
    expect(getImageData).toHaveBeenCalledTimes(257);

    // Entry 0 was evicted when entry 256 was inserted and must be resampled.
    rerender(<AppIcon url="https://a.example" name="Apple" icon={urlFor(0)} />);
    const evictedImg = container.querySelector('img')!;
    setNaturalSize(evictedImg, 64, 64);
    fireEvent.load(evictedImg);
    expect(getImageData).toHaveBeenCalledTimes(258);
  });

  it('skips sampling and caching when image natural dimensions are 0x0', () => {
    const { getImageData } = mockCanvasPixel([15, 25, 35, 255]);
    const url = 'https://raw.githubusercontent.com/org/repo/zero-dims.png';
    const { container } = render(<AppIcon url="https://a.example" name="Apple" icon={url} />);
    const img = container.querySelector('img')!;

    setNaturalSize(img, 0, 0);
    fireEvent.load(img);
    expect(getImageData).not.toHaveBeenCalled();
    expect(slot(container)?.style.backgroundColor).toBe('');

    setNaturalSize(img, 64, 64);
    fireEvent.load(img);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(slot(container)).toHaveStyle({ backgroundColor: 'rgb(15, 25, 35)' });
  });
});
