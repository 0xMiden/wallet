import type { Page } from '@playwright/test';
import sharp from 'sharp';

export interface ContrastFailure {
  text: string;
  contrast: number;
  required: number;
  fg: string;
  bg: string;
}

export interface TouchTargetViolation {
  tag: string;
  testId: string;
  label: string;
  width: number;
  height: number;
}

export interface ButtonTruncationViolation {
  text: string;
  testId: string;
  scrollWidth: number;
  clientWidth: number;
}

export interface LensRailAudit {
  present: boolean;
  railHeight: number;
  headerRuleY: number | null;
  railScrollOverflowPx: number;
  activeBubbleCenterOffsetPx: number | null;
  tabCount: number;
  activeTabAriaSelected: number;
  singleRaisedPillCount: number;
  pillBounds: Array<{ testId: string; text: string; left: number; width: number; height: number }>;
  maxShiftPxAcrossLenses?: number;
}

export interface ScreenAuditReport {
  screen: string;
  viewport: { width: number; height: number };
  theme: 'light' | 'dark';
  horizontalOverflowPx: number;
  aboveFoldActionableCount: number;
  touchTargetViolations: TouchTargetViolation[];
  buttonTruncationViolations: ButtonTruncationViolation[];
  compositedContrastFailures: ContrastFailure[];
  cardShadowViolations: number;
  tabularNumsMissingCount: number;
  sparklineCount: number;
  untranslatedKeyViolations: string[];
  lensRailAudit: LensRailAudit;
  initialCls: number;
  interactionCls: number;
}

const MAX_CONTRAST_SCREENSHOT_EDGE = 1800;
const CONTRAST_MARKER = 'data-markets-audit-contrast';

interface ContrastSample {
  text: string;
  required: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface ViewportShot {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

function relLuminance([r, g, b]: [number, number, number]): number {
  const chan = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = relLuminance(a);
  const l2 = relLuminance(b);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function rgbAt(shot: ViewportShot, x: number, y: number): [number, number, number] {
  const offset = (y * shot.width + x) * shot.channels;
  return [shot.data[offset] ?? 0, shot.data[offset + 1] ?? 0, shot.data[offset + 2] ?? 0];
}

async function captureCssViewport(page: Page, style?: string): Promise<ViewportShot> {
  const viewport = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  const width = Math.min(MAX_CONTRAST_SCREENSHOT_EDGE, viewport.width);
  const height = Math.min(MAX_CONTRAST_SCREENSHOT_EDGE, viewport.height);
  const buffer = await page.screenshot({
    scale: 'css',
    animations: 'disabled',
    caret: 'hide',
    clip: width < viewport.width || height < viewport.height ? { x: 0, y: 0, width, height } : undefined,
    style
  });
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function contrastFailuresFromShots(
  backdrop: ViewportShot,
  glyph: ViewportShot,
  samples: ContrastSample[]
): ContrastFailure[] {
  const width = Math.min(backdrop.width, glyph.width);
  const height = Math.min(backdrop.height, glyph.height);
  const delta = new Uint32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const back = (y * backdrop.width + x) * backdrop.channels;
      const ink = (y * glyph.width + x) * glyph.channels;
      const red = (glyph.data[ink] ?? 0) - (backdrop.data[back] ?? 0);
      const green = (glyph.data[ink + 1] ?? 0) - (backdrop.data[back + 1] ?? 0);
      const blue = (glyph.data[ink + 2] ?? 0) - (backdrop.data[back + 2] ?? 0);
      delta[y * width + x] = red * red + green * green + blue * blue;
    }
  }

  const failures: ContrastFailure[] = [];
  for (const sample of samples) {
    const left = Math.max(0, Math.floor(sample.left));
    const top = Math.max(0, Math.floor(sample.top));
    const right = Math.min(width, Math.ceil(sample.right));
    const bottom = Math.min(height, Math.ceil(sample.bottom));
    if (right <= left || bottom <= top) continue;

    // The strongest painted pixel is less affected by antialiasing. Break ties
    // toward the glyph interior. No painted difference means the fill matches the backdrop.
    let bestX = -1;
    let bestY = -1;
    let bestNeighbors = -1;
    let bestDelta = -1;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const pixelDelta = delta[y * width + x];
        if (!pixelDelta) continue;
        let neighbors = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            if (delta[ny * width + nx]) neighbors += 1;
          }
        }
        if (pixelDelta > bestDelta || (pixelDelta === bestDelta && neighbors > bestNeighbors)) {
          bestNeighbors = neighbors;
          bestDelta = pixelDelta;
          bestX = x;
          bestY = y;
        }
      }
    }

    const fg = bestX >= 0 ? rgbAt(glyph, bestX, bestY) : rgbAt(backdrop, left, top);
    const bg = bestX >= 0 ? rgbAt(backdrop, bestX, bestY) : fg;
    const ratio = contrastRatio(fg, bg);
    if (ratio < sample.required) {
      failures.push({
        text: sample.text,
        contrast: Math.round(ratio * 100) / 100,
        required: sample.required,
        fg: `rgb(${fg[0]},${fg[1]},${fg[2]})`,
        bg: `rgb(${bg[0]},${bg[1]},${bg[2]})`
      });
    }
  }
  return failures;
}

async function measurePaintedContrast(page: Page, samples: ContrastSample[]): Promise<ContrastFailure[]> {
  if (samples.length === 0) return [];
  try {
    const backdrop = await captureCssViewport(
      page,
      '[' + CONTRAST_MARKER + '] { color: transparent !important; -webkit-text-fill-color: transparent !important; }'
    );
    const glyph = await captureCssViewport(page);
    return contrastFailuresFromShots(backdrop, glyph, samples).slice(0, 12);
  } finally {
    await page.evaluate(marker => {
      for (const node of document.querySelectorAll('[' + marker + ']')) node.removeAttribute(marker);
    }, CONTRAST_MARKER);
  }
}

export async function installClsObserver(page: {
  addInitScript: (script: () => void) => Promise<unknown>;
}): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as {
      __clsEntries?: Array<{ t: number; value: number }>;
    };
    win.__clsEntries = [];
    try {
      const obs = new PerformanceObserver(list => {
        for (const entry of list.getEntries() as Array<
          PerformanceEntry & { value?: number; hadRecentInput?: boolean }
        >) {
          if (!entry.hadRecentInput && typeof entry.value === 'number') {
            win.__clsEntries?.push({ t: entry.startTime, value: entry.value });
          }
        }
      });
      obs.observe({ type: 'layout-shift', buffered: true });
    } catch {
      // ignore if unsupported
    }
  });
}

export async function markClsPhase(page: Page): Promise<number> {
  return page.evaluate(() => performance.now());
}

export async function collectScreenAudit(
  page: Page,
  meta: {
    screen: string;
    viewport: { width: number; height: number };
    theme: 'light' | 'dark';
    interactionStartMs?: number;
  }
): Promise<ScreenAuditReport> {
  // Keep the measured text bounds aligned with both screenshots as drawers settle.
  await page.evaluate(async () => {
    const transitions = document.getAnimations().filter(animation => {
      const endTime = animation.effect?.getComputedTiming().endTime;
      return (
        (animation.pending || animation.playState === 'running') &&
        typeof endTime === 'number' &&
        Number.isFinite(endTime)
      );
    });
    await Promise.allSettled(transitions.map(animation => animation.finished));
  });

  const { contrastSamples, ...raw } = await page.evaluate(({ interactionStartMs, contrastMarker }) => {
    const isVisible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)' || el.closest('.sr-only')) {
        return false;
      }
      if (el.closest('[inert], [aria-hidden="true"]')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0.5 && rect.height > 0.5;
    };

    const colorCache = new Map<string, [number, number, number, number]>();
    const colorCanvas = document.createElement('canvas');
    colorCanvas.width = 1;
    colorCanvas.height = 1;
    const colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true });

    const parseRgba = (str: string): [number, number, number, number] => {
      const m = str.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i);
      if (m) {
        const r = Number(m[1]);
        const g = Number(m[2]);
        const b = Number(m[3]);
        let a = 1;
        if (m[4] !== undefined) {
          a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        }
        return [r, g, b, Number.isFinite(a) ? a : 1];
      }
      if (!str || str === 'transparent' || !colorCtx) return [0, 0, 0, 0];
      const cached = colorCache.get(str);
      if (cached) return cached;
      colorCtx.clearRect(0, 0, 1, 1);
      colorCtx.fillStyle = '#000000';
      colorCtx.fillStyle = str;
      colorCtx.fillRect(0, 0, 1, 1);
      const data = colorCtx.getImageData(0, 0, 1, 1).data;
      const rgba: [number, number, number, number] = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
      colorCache.set(str, rgba);
      return rgba;
    };

    const isCssVisible = (el: Element): boolean => {
      if (el.closest('[inert]')) return false;
      let cur: Element | null = el;
      while (cur) {
        const style = getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        cur = cur.parentElement;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0.5 && rect.height > 0.5;
    };

    const isClippedByAncestor = (x: number, y: number, target: Element): boolean => {
      let cur: Element | null = target;
      while (cur && cur !== document.documentElement) {
        const st = getComputedStyle(cur);
        if (/hidden|auto|scroll|clip/.test(st.overflowX) || /hidden|auto|scroll|clip/.test(st.overflowY)) {
          const r = cur.getBoundingClientRect();
          if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };

    const isOccludedAt = (x: number, y: number, target: Element): boolean => {
      const clampedX = Math.max(0, Math.min(window.innerWidth - 1, x));
      const clampedY = Math.max(0, Math.min(window.innerHeight - 1, y));
      const stack = document.elementsFromPoint(clampedX, clampedY);
      for (const el of stack) {
        if (el === target || el.contains(target) || target.contains(el)) return false;
        const footerNav = el.closest('[data-tabbar-footer="true"] nav');
        if (footerNav && !footerNav.contains(target)) return true;
        const bg = parseRgba(getComputedStyle(el).backgroundColor);
        if (bg[3] >= 0.85) return true;
      }
      return false;
    };

    // 1. Horizontal overflow
    const horizontalOverflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));

    // 2. Strict 44px touch target audit (zero exemptions)
    const touchTargetViolations: TouchTargetViolation[] = [];
    for (const el of Array.from(document.querySelectorAll('button, [role="tab"], [role="radio"], a[href]'))) {
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top > window.innerHeight || rect.bottom < 0) continue;
      if (rect.width < 43.5 || rect.height < 43.5) {
        touchTargetViolations.push({
          tag: el.tagName.toLowerCase(),
          testId: el.getAttribute('data-testid') ?? '',
          label: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10
        });
      }
    }

    // 3. Composited text contrast candidates. Clip and occlusion run before either shot.
    const contrastSamples: Array<{
      text: string;
      required: number;
      left: number;
      top: number;
      right: number;
      bottom: number;
    }> = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let textNode: Node | null;
    while ((textNode = walker.nextNode())) {
      const txt = textNode.textContent?.trim() ?? '';
      if (txt.length < 2) continue;
      const parent = textNode.parentElement;
      if (!parent || !isVisible(parent) || !isCssVisible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(textNode);
      const rect = range.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
        continue;
      }
      // Ignore disabled controls cleanly if explicitly disabled
      const disabledBtn = parent.closest('button:disabled');
      if (disabledBtn) continue;

      const style = getComputedStyle(parent);
      const fontSize = parseFloat(style.fontSize) || 14;
      const fontWeight = parseFloat(style.fontWeight) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      // design-system.md ("Segmented control"): white 14px bold on #E77537 is the accepted 3.0:1 exception.
      const selectedBrandPill =
        fontSize >= 14 &&
        fontWeight >= 700 &&
        Boolean(
          parent
            .closest('button[role="radio"][aria-checked="true"].text-accent-brand-on')
            ?.closest('[role="radiogroup"]')
            ?.querySelector('.bg-accent-primary')
        );
      const required = isLarge || selectedBrandPill ? 3.0 : 4.5;

      // Center gates clipping and occlusion only. Contrast uses a painted glyph pixel.
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (isClippedByAncestor(cx, cy, parent)) continue;
      if (isOccludedAt(cx, cy, parent)) continue;
      parent.setAttribute(contrastMarker, '');
      contrastSamples.push({
        text: txt.slice(0, 40),
        required,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom
      });
    }

    // 4. Above-the-fold actionable count
    const bottomNav = document.querySelector('[data-tabbar-footer], [data-testid="bottom-nav"]');
    const foldLimit = bottomNav
      ? Math.min(window.innerHeight, bottomNav.getBoundingClientRect().top)
      : window.innerHeight;
    const marketRows = Array.from(
      document.querySelectorAll(
        '[data-testid^="pulse-mover-"], [data-testid^="pulse-market-card-"], [data-testid^="pulse-watchlist-"], [data-testid^="markets-spot-row-"], [data-testid^="perps-market-row-"], [data-testid^="predictions-market-card-"], [data-testid^="predictions-group-card-"], [data-testid^="related-market-"], [data-testid^="home-watchlist-card-"]'
      )
    );
    const seenRowKeys = new Set<Element>();
    let aboveFoldActionableCount = 0;
    for (const row of marketRows) {
      if (seenRowKeys.has(row) || !isVisible(row)) continue;
      seenRowKeys.add(row);
      const r = row.getBoundingClientRect();
      const midY = r.top + r.height / 2;
      if (midY > 0 && midY < foldLimit) aboveFoldActionableCount += 1;
    }

    // 5. Flat cards shadow check
    let cardShadowViolations = 0;
    for (const card of Array.from(document.querySelectorAll('[data-slot="card"], [data-slot="card-button"]'))) {
      if (!isVisible(card)) continue;
      const sh = getComputedStyle(card).boxShadow;
      if (sh && sh !== 'none') cardShadowViolations += 1;
    }

    // 6. tabular-nums check on numeric financial cells
    let tabularNumsMissingCount = 0;
    const pricePattern = /^(?:[$€£¥+-]?\d[\d,]*(?:\.\d+)?%?|\d[\d,]*(?:\.\d+)?¢|[+-]\d+(?:\.\d+)?%\/1h)$/;
    for (const el of Array.from(document.querySelectorAll('span, div, strong'))) {
      if (el.children.length > 0 || !isVisible(el)) continue;
      const text = (el.textContent ?? '').trim();
      if (!pricePattern.test(text)) continue;
      const fvn = getComputedStyle(el).fontVariantNumeric;
      if (!fvn.includes('tabular-nums')) {
        tabularNumsMissingCount += 1;
      }
    }

    // 7. Sparklines / chart canvases
    let sparklineCount = Array.from(document.querySelectorAll('canvas')).filter(isCssVisible).length;
    for (const svg of Array.from(document.querySelectorAll('svg'))) {
      if (!isCssVisible(svg)) continue;
      const r = svg.getBoundingClientRect();
      if (r.width >= 36 && r.height >= 8 && svg.querySelector('path, polyline, rect.recharts-rectangle')) {
        sparklineCount += 1;
      }
    }

    // 8. Untranslated i18n keys
    const untranslatedKeyViolations: string[] = [];
    const rawKeyRegex = /^(markets|perps|predictions|command|tokenDetail)[A-Z][A-Za-z0-9]{3,}$/;
    for (const el of Array.from(document.querySelectorAll('span, div, p, button, h1, h2, h3'))) {
      if (el.children.length > 0 || !isVisible(el)) continue;
      const text = (el.textContent ?? '').trim();
      if (rawKeyRegex.test(text) || /^category:/.test(text) || /_decision$/.test(text)) {
        untranslatedKeyViolations.push(text);
      }
    }

    // 9. Lens rail audit
    const rail = document.querySelector('[data-testid="markets-lens-rail"]') as HTMLElement | null;
    const railScroller = ((rail?.querySelector('[role="radiogroup"]') as HTMLElement | null) ??
      rail) as HTMLElement | null;
    const rule = document.querySelector('[data-testid="header-rule"]') as HTMLElement | null;
    const lensTabs = rail ? Array.from(rail.querySelectorAll('[role="radio"], [role="tab"]')) : [];
    const pillEls = rail
      ? Array.from(rail.querySelectorAll('.bg-lens-raised')).filter(el => {
          const host = el.parentElement as HTMLElement | null;
          return host && !host.hidden && el.getBoundingClientRect().width > 10;
        })
      : [];
    const activeTabs = lensTabs.filter(
      t => t.getAttribute('aria-checked') === 'true' || t.getAttribute('aria-selected') === 'true'
    );
    const activeTabRect = activeTabs[0]?.getBoundingClientRect();
    const activeBubbleRect = pillEls[0]?.getBoundingClientRect();
    const activeBubbleCenterOffsetPx =
      activeTabRect && activeBubbleRect
        ? Math.round(
            Math.abs(
              (activeBubbleRect.left + activeBubbleRect.right) / 2 - (activeTabRect.left + activeTabRect.right) / 2
            ) * 100
          ) / 100
        : null;
    const pillBounds = lensTabs.map(tab => {
      const r = tab.getBoundingClientRect();
      return {
        testId: tab.getAttribute('data-testid') ?? '',
        text: (tab.textContent ?? '').trim(),
        left: Math.round(r.left * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10
      };
    });

    const lensRailAudit: LensRailAudit = {
      present: Boolean(rail),
      railHeight: rail ? Math.round(rail.getBoundingClientRect().height * 10) / 10 : 0,
      headerRuleY: rule ? Math.round(rule.getBoundingClientRect().y * 10) / 10 : null,
      railScrollOverflowPx: railScroller
        ? Math.max(0, Math.round(railScroller.scrollWidth - railScroller.clientWidth))
        : 0,
      activeBubbleCenterOffsetPx,
      tabCount: lensTabs.length,
      activeTabAriaSelected: activeTabs.length,
      singleRaisedPillCount: pillEls.length,
      pillBounds
    };

    // 10b. Primary button truncation guard (no ellipsis on CTA labels)
    const buttonTruncationViolations: ButtonTruncationViolation[] = [];
    for (const btn of Array.from(document.querySelectorAll('button[data-slot="button"]'))) {
      if (!isVisible(btn)) continue;
      const testId = btn.getAttribute('data-testid') ?? '';
      const candidates = [btn, ...Array.from(btn.querySelectorAll('span'))];
      for (const node of candidates) {
        if (!isCssVisible(node)) continue;
        if (node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1) {
          buttonTruncationViolations.push({
            text: (node.textContent ?? '').trim().slice(0, 40),
            testId,
            scrollWidth: node.scrollWidth,
            clientWidth: node.clientWidth
          });
          break;
        }
      }
    }

    // 11. Split CLS
    const entries = (
      (window as unknown as { __clsEntries?: Array<{ t: number; value: number }> }).__clsEntries ?? []
    ).slice();
    const cutoff = typeof interactionStartMs === 'number' ? interactionStartMs : Infinity;
    const initialCls = entries.filter(e => e.t <= cutoff).reduce((sum, e) => sum + e.value, 0);
    const interactionCls = entries.filter(e => e.t > cutoff).reduce((sum, e) => sum + e.value, 0);

    return {
      horizontalOverflowPx,
      aboveFoldActionableCount,
      touchTargetViolations,
      buttonTruncationViolations,
      contrastSamples,
      cardShadowViolations,
      tabularNumsMissingCount,
      sparklineCount,
      untranslatedKeyViolations,
      lensRailAudit,
      initialCls: Math.round(initialCls * 10000) / 10000,
      interactionCls: Math.round(interactionCls * 10000) / 10000
    };
  }, { interactionStartMs: meta.interactionStartMs, contrastMarker: CONTRAST_MARKER });

  const compositedContrastFailures = await measurePaintedContrast(page, contrastSamples);

  return {
    screen: meta.screen,
    viewport: meta.viewport,
    theme: meta.theme,
    ...raw,
    compositedContrastFailures
  };
}
