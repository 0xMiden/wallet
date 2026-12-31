import { flyCarried, ghostOf, hideCarriedIn, landCarried, snapshotCarried } from './carry';

const box = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);

function screenWith(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

const layer = () => document.querySelector('[data-carry-layer]');

describe('carry', () => {
  let finish: Array<() => void>;

  beforeEach(() => {
    finish = [];
    Range.prototype.getBoundingClientRect = () => box(20, 40, 60, 16);
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(box(16, 30, 200, 24));
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: () => ({ finished: new Promise<void>(resolve => finish.push(resolve)), cancel: jest.fn() })
    });
    document.head.innerHTML = '<style>span, textarea { font-size: 16px; }</style>';
  });

  afterEach(() => {
    landCarried();
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    jest.restoreAllMocks();
    Reflect.deleteProperty(HTMLElement.prototype, 'animate');
    Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
  });

  it('flies a shared value on a copy and shows the real one again once it lands', async () => {
    const from = screenWith('<span data-carry="amount">0.5</span>');
    const to = screenWith('<span data-carry="amount" data-carry-lead>0.5 MDN</span>');
    const real = to.querySelector('span');

    flyCarried(snapshotCarried(from), to);

    expect(layer()).toHaveAttribute('aria-hidden', 'true');
    expect(layer()).toHaveTextContent('0.5 MDN');
    // Hidden by opacity: WebKit leaves a clipped element blank when its visibility comes back.
    expect(real?.style.opacity).toBe('0');
    expect(real?.style.visibility).toBe('');

    finish.forEach(done => done());
    await new Promise(resolve => setTimeout(resolve));

    expect(layer()).toBeNull();
    expect(real?.style.opacity).toBe('');
  });

  it('carries the short form of a value out of the field that holds the long one', () => {
    const from = screenWith('<textarea data-carry="recipient"></textarea>');
    const field = from.querySelector('textarea');
    if (field) field.value = 'mm1longaddress';
    const to = screenWith('<span data-carry="recipient">mm1…ress</span>');

    flyCarried(snapshotCarried(from), to);

    expect(layer()).toHaveTextContent('mm1…ress');
  });

  it('flies a logo as a copy of its larger picture, and only between two that match', () => {
    const logo = (src: string) =>
      screenWith(`<span data-carry="pay-logo" style="margin-left: -12px"><img src="${src}" alt=""></span>`);
    const to = logo('/sol.png');

    flyCarried(snapshotCarried(logo('/usdc.png')), to);
    expect(layer()).toBeNull();

    flyCarried(snapshotCarried(logo('/sol.png')), to);
    expect(layer()?.querySelector('img')).toHaveAttribute('src', '/sol.png');
    expect(layer()?.querySelector('[data-carry]')).toBeNull();
    expect(to.querySelector<HTMLElement>('[data-carry]')?.style.opacity).toBe('0');
    landCarried();
    expect(to.querySelector<HTMLElement>('[data-carry]')?.style.opacity).toBe('');
  });

  it('keeps the size a picture has on the page, not the size of its image file', () => {
    const icon = () =>
      screenWith('<span class="size-full" data-carry="transaction-icon"><img src="/guardian.webp" alt=""></span>');
    const to = icon();
    const end = to.querySelector<HTMLElement>('[data-carry]');
    if (!end) throw new Error('no picture');
    Object.defineProperty(end, 'offsetWidth', { value: 72 });
    Object.defineProperty(end, 'offsetHeight', { value: 72 });

    flyCarried(snapshotCarried(icon()), to);

    expect(layer()?.querySelector<HTMLElement>('.size-full')).toHaveStyle({ width: '72px', height: '72px' });
  });

  it('flies a drawn icon only between two that name the same value', () => {
    const icon = (value: string) =>
      screenWith(`<div data-carry="transaction-icon" data-carry-value="${value}"><svg></svg></div>`);
    const to = icon('tx-1');

    flyCarried(snapshotCarried(icon('tx-2')), to);
    expect(layer()).toBeNull();
    // With no value to compare, two drawings are not known to be the same one.
    flyCarried(
      snapshotCarried(screenWith('<div data-carry="transaction-icon"><svg></svg></div>')),
      screenWith('<div data-carry="transaction-icon"><svg></svg></div>')
    );
    expect(layer()).toBeNull();

    flyCarried(snapshotCarried(icon('tx-1')), to);
    expect(layer()?.querySelector('svg')).not.toBeNull();
  });

  it("changes a number's own colour to the other side's on the way", () => {
    const played: Array<{ text: string | null; keyframes: Keyframe[] }> = [];
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value(this: HTMLElement, keyframes: Keyframe[]) {
        played.push({ text: this.textContent, keyframes });
        return { finished: new Promise<void>(() => {}), cancel: jest.fn() };
      }
    });
    const from = screenWith(
      '<span data-carry="amount" data-carry-value="tx-1"><span data-carry-tint style="color: rgb(200, 0, 0)">-0.5</span> MDN</span>'
    );
    const to = screenWith(
      '<p data-carry="amount" data-carry-value="tx-1" style="color: rgb(0, 0, 0); font-size: 32px">0.5 MDN</p>'
    );

    flyCarried(snapshotCarried(from), to);

    expect(layer()).toHaveTextContent('0.5 MDN');
    expect(played.find(({ keyframes }) => keyframes[0]?.color)).toEqual({
      text: '0.5',
      keyframes: [{ color: 'rgb(200, 0, 0)' }, { color: 'rgb(0, 0, 0)' }]
    });
  });

  it('draws the values in flight above the fading picture of the screen they left', () => {
    const from = screenWith('<span data-carry="amount">0.5</span>');
    const to = screenWith('<span data-carry="amount">0.5</span>');
    const ghost = ghostOf(from);
    if (!ghost) throw new Error('no picture was taken');

    flyCarried(snapshotCarried(from), to, ghost);

    expect(ghost.style.zIndex).toBe('0');
    expect(layer()?.firstElementChild).toBe(ghost);
    expect(layer()?.lastElementChild).toHaveTextContent('0.5');
  });

  it('carries grouped and space-grouped amounts matching the canonical carry value', () => {
    const from = screenWith('<span data-carry="amount" data-carry-value="1250">1,250</span>');
    const to = screenWith('<span data-carry="amount" data-carry-lead data-carry-value="1250">1250 MDN</span>');

    flyCarried(snapshotCarried(from), to);

    expect(layer()).toHaveTextContent('1250 MDN');
    landCarried();

    const fromSpaced = screenWith('<span data-carry="amount" data-carry-value="1250.50">1 250.50</span>');
    const toSpaced = screenWith(
      '<span data-carry="amount" data-carry-lead data-carry-value="1250.5">1 250.5 MDN</span>'
    );

    flyCarried(snapshotCarried(fromSpaced), toSpaced);

    expect(layer()).toHaveTextContent('1 250.5 MDN');
    landCarried();

    const fromMulti = screenWith('<span data-carry="amount" data-carry-value="100">100</span>');
    const toMulti = screenWith('<span data-carry="amount" data-carry-lead data-carry-value="100">100 Test USDC</span>');

    flyCarried(snapshotCarried(fromMulti), toMulti);

    expect(layer()).toHaveTextContent('100 Test USDC');
    expect(layer()?.lastElementChild?.firstChild?.textContent).toBe('100');
    expect(layer()?.lastElementChild?.firstElementChild?.textContent).toBe(' Test USDC');
  });

  it('never carries a value that reads differently on the next screen', () => {
    const from = screenWith('<span data-carry="amount">12.00</span>');
    const to = screenWith('<span data-carry="amount" data-carry-lead>0.5 MDN</span>');

    flyCarried(snapshotCarried(from), to);

    expect(layer()).toBeNull();
    expect(to.querySelector('span')?.style.opacity).toBe('');
  });

  it('puts everything back when another flight cuts in', () => {
    const from = screenWith('<span data-carry="amount">0.5</span>');
    const to = screenWith('<span data-carry="amount">0.5</span>');

    flyCarried(snapshotCarried(from), to);
    landCarried();

    expect(layer()).toBeNull();
    expect(from.querySelector('span')?.style.opacity).toBe('');
    expect(to.querySelector('span')?.style.opacity).toBe('');
  });

  it('detaches KeyframeEffect when carried animations finish or cancel', async () => {
    const effects: Array<{ effect: unknown }> = [];
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: () => {
        const anim = {
          effect: { kind: 'keyframe' },
          finished: new Promise<void>(resolve => finish.push(resolve)),
          cancel: jest.fn()
        };
        effects.push(anim);
        return anim;
      }
    });
    const from = screenWith('<span data-carry="amount">0.5</span>');
    const to = screenWith('<span data-carry="amount">0.5</span>');

    flyCarried(snapshotCarried(from), to);
    finish.forEach(done => done());
    await new Promise(resolve => setTimeout(resolve));

    expect(effects.length).toBeGreaterThan(0);
    expect(effects.every(a => a.effect === null)).toBe(true);
  });

  it('uses snapshot dimensions when the source picture disconnects before flyCarried', () => {
    const from = screenWith(
      '<span class="size-full" data-carry="transaction-icon"><img src="/guardian.webp" alt=""></span>'
    );
    const start = from.querySelector<HTMLElement>('[data-carry]');
    if (!start) throw new Error('no picture');
    Object.defineProperty(start, 'offsetWidth', { configurable: true, value: 64 });
    Object.defineProperty(start, 'offsetHeight', { configurable: true, value: 48 });
    const snapshot = snapshotCarried(from);
    // Simulate disconnect/shrink on the source element after snapshot.
    from.remove();
    Object.defineProperty(start, 'offsetWidth', { configurable: true, value: 0 });
    Object.defineProperty(start, 'offsetHeight', { configurable: true, value: 0 });

    const to = screenWith(
      '<span class="size-full" data-carry="transaction-icon"><img src="/guardian.webp" alt=""></span>'
    );
    const end = to.querySelector<HTMLElement>('[data-carry]');
    if (!end) throw new Error('no end');
    jest.spyOn(end, 'getBoundingClientRect').mockReturnValue(box(16, 30, 24, 24));
    jest.spyOn(start, 'getBoundingClientRect').mockReturnValue(box(16, 30, 64, 48));

    flyCarried(snapshot, to);

    expect(layer()?.querySelector<HTMLElement>('.size-full')).toHaveStyle({ width: '64px', height: '48px' });
  });

  it('pictures a leaving screen inertly, without the value and button that carry on', () => {
    const from = screenWith(
      '<span data-testid="value" data-carry="amount">0.5</span><span data-carry="fiat">$1</span><p>note</p><div data-flow-footer><button>Go</button></div>'
    );
    const ghost = ghostOf(from);
    if (!ghost) throw new Error('no picture was taken');
    hideCarriedIn(ghost, snapshotCarried(from), snapshotCarried(screenWith('<span data-carry="amount">0.5</span>')));

    expect(ghost).toHaveAttribute('inert');
    expect(ghost.querySelector('[data-testid]')).toBeNull();
    expect(ghost.querySelector<HTMLElement>('[data-carry]')?.style.visibility).toBe('hidden');
    // The next screen shows no such value, so it fades with the rest.
    expect(ghost.querySelector<HTMLElement>('[data-carry="fiat"]')?.style.visibility).toBe('');
    expect(ghost.querySelector<HTMLElement>('[data-flow-footer]')?.style.visibility).toBe('hidden');
    expect(ghost.querySelector('p')?.style.visibility).toBe('');
  });
});
