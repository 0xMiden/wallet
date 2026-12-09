import type { Page } from '@playwright/test';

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

export async function installClsObserver(page: Page): Promise<void> {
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
            win.__clsEntries?.push({ t: performance.now(), value: entry.value });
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
  const raw = await page.evaluate(interactionStartMs => {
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

    const blendOver = (
      fg: [number, number, number, number],
      bg: [number, number, number]
    ): [number, number, number] => {
      const a = fg[3];
      return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
    };

    const relLuminance = ([r, g, b]: [number, number, number]): number => {
      const chan = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
    };

    const contrastRatio = (a: [number, number, number], b: [number, number, number]): number => {
      const l1 = relLuminance(a);
      const l2 = relLuminance(b);
      const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
      return (hi + 0.05) / (lo + 0.05);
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
        const bg = parseRgba(getComputedStyle(el).backgroundColor);
        if (bg[3] >= 0.85) return true;
      }
      return false;
    };

    const docDark = document.documentElement.classList.contains('dark');
    const canvasBase: [number, number, number] = docDark ? [18, 18, 22] : [255, 255, 255];

    const getCompositedBg = (x: number, y: number): [number, number, number] => {
      const clampedX = Math.max(0, Math.min(window.innerWidth - 1, x));
      const clampedY = Math.max(0, Math.min(window.innerHeight - 1, y));
      const stack = document.elementsFromPoint(clampedX, clampedY).slice().reverse();
      let acc: [number, number, number] = [...canvasBase];
      for (const el of stack) {
        const st = getComputedStyle(el);
        const bg = parseRgba(st.backgroundColor);
        if (bg[3] > 0.01) {
          acc = blendOver(bg, acc);
        }
      }
      return acc;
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

    // 3. Composited text contrast
    const compositedContrastFailures: ContrastFailure[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const txt = node.textContent?.trim() ?? '';
      if (txt.length < 2) continue;
      const parent = node.parentElement;
      if (!parent || !isVisible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) continue;
      // Ignore disabled controls cleanly if explicitly disabled
      const disabledBtn = parent.closest('button:disabled');
      if (disabledBtn) continue;

      const style = getComputedStyle(parent);
      const fontSize = parseFloat(style.fontSize) || 14;
      const fontWeight = parseFloat(style.fontWeight) || 400;
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      const required = isLarge ? 3.0 : 4.5;

      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (isClippedByAncestor(cx, cy, parent)) continue;
      if (isOccludedAt(cx, cy, parent)) continue;
      const bg = getCompositedBg(cx, cy);
      const fgRgba = parseRgba(style.color);
      const fg = blendOver(fgRgba, bg);
      const ratio = contrastRatio(fg, bg);
      if (ratio < required) {
        compositedContrastFailures.push({
          text: txt.slice(0, 40),
          contrast: Math.round(ratio * 100) / 100,
          required,
          fg: style.color,
          bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`
        });
      }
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
      compositedContrastFailures: compositedContrastFailures.slice(0, 12),
      cardShadowViolations,
      tabularNumsMissingCount,
      sparklineCount,
      untranslatedKeyViolations,
      lensRailAudit,
      initialCls: Math.round(initialCls * 10000) / 10000,
      interactionCls: Math.round(interactionCls * 10000) / 10000
    };
  }, meta.interactionStartMs);

  return {
    screen: meta.screen,
    viewport: meta.viewport,
    theme: meta.theme,
    ...raw
  };
}
