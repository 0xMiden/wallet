import { isPngDataUrl, MAX_CACHED_SIDEBAR_LOGOS, MAX_TOTAL_LOGO_DATA_URL_CHARS } from './sidebar-home-logos';

const MAX_SERIALIZED_LOGO_DATA_URL_CHARS = MAX_TOTAL_LOGO_DATA_URL_CHARS * 4;

export type SidebarVisual = string | { tag: string; attributes: Record<string, string>; children: SidebarVisual[] };

const TAGS = new Set(
  'div main section header footer nav span p h1 h2 h3 ul li button a time img svg g path use circle rect line polyline polygon'.split(
    ' '
  )
);
const SVG_TAGS = new Set('svg g path use circle rect line polyline polygon'.split(' '));
const ATTRIBUTES = new Set(
  'class data-testid data-home-actions data-tab-layout data-tabbar-footer datetime width height alt viewBox fill stroke stroke-width stroke-linecap stroke-linejoin d x y x1 x2 y1 y2 cx cy r rx points opacity transform'.split(
    ' '
  )
);
const STYLES = ['height', 'width', 'font-size', 'display', 'transform', 'opacity', 'max-width'];
const MAX_ELEMENTS = 1200;
const MAX_DEPTH = 30;
const MAX_TEXT = 4096;

function isLocalImage(value: string, origin: string): boolean {
  if (value.startsWith('#')) return true;
  try {
    return new URL(value, origin).href.startsWith(origin);
  } catch {
    return false;
  }
}

export function captureSidebarVisual(
  root: Element,
  origin: string,
  resolveImageSrc?: (value: string) => string | undefined,
  allowDataUrl?: (dataUrl: string) => boolean
): SidebarVisual | null {
  let elements = 0;
  let totalDataUrlChars = 0;
  let serializedDataUrlChars = 0;
  const seenDataUrls = new Set<string>();
  let exceeded = false;
  function capture(source: Node, depth: number): SidebarVisual | null {
    if (depth > MAX_DEPTH || ++elements > MAX_ELEMENTS) {
      exceeded = true;
      return null;
    }
    if (source.nodeType === Node.TEXT_NODE) return source.textContent?.slice(0, MAX_TEXT) || null;
    if (!(source instanceof Element) || source.hasAttribute('hidden') || !source.checkVisibility()) return null;

    const tag = source.localName;
    if (!TAGS.has(tag)) return null;
    const attributes: Record<string, string> = {};
    for (const { name, value } of source.attributes) {
      if (ATTRIBUTES.has(name)) {
        attributes[name] = value;
      } else if (name === 'href' && tag === 'use' && isLocalImage(value, origin)) {
        attributes[name] = value;
      } else if (name === 'src' && tag === 'img') {
        if (isLocalImage(value, origin)) {
          attributes[name] = value;
        } else if (seenDataUrls.has(value)) {
          if (serializedDataUrlChars + value.length <= MAX_SERIALIZED_LOGO_DATA_URL_CHARS) {
            attributes[name] = value;
            serializedDataUrlChars += value.length;
          }
        } else {
          const alreadyValid = isPngDataUrl(value);
          const candidate = alreadyValid ? value : resolveImageSrc?.(value);
          if (candidate) {
            if (seenDataUrls.has(candidate)) {
              if (serializedDataUrlChars + candidate.length <= MAX_SERIALIZED_LOGO_DATA_URL_CHARS) {
                attributes[name] = candidate;
                serializedDataUrlChars += candidate.length;
              }
            } else if (
              (alreadyValid || isPngDataUrl(candidate)) &&
              (!allowDataUrl || allowDataUrl(candidate)) &&
              seenDataUrls.size < MAX_CACHED_SIDEBAR_LOGOS &&
              totalDataUrlChars + candidate.length <= MAX_TOTAL_LOGO_DATA_URL_CHARS &&
              serializedDataUrlChars + candidate.length <= MAX_SERIALIZED_LOGO_DATA_URL_CHARS
            ) {
              attributes[name] = candidate;
              seenDataUrls.add(candidate);
              totalDataUrlChars += candidate.length;
              serializedDataUrlChars += candidate.length;
            }
          }
        }
      }
    }
    if (source instanceof HTMLElement) {
      const styles = STYLES.flatMap(name => {
        const value = source.style.getPropertyValue(name);
        return /^[\w\s.,%#+()-]+$/.test(value) ? [`${name}:${value}`] : [];
      });
      if (styles.length) attributes.style = styles.join(';');
    }
    const children = Array.from(source.childNodes).flatMap(child => {
      const visual = capture(child, depth + 1);
      return visual === null ? [] : [visual];
    });
    return { tag, attributes, children };
  }
  const visual = capture(root, 0);
  return exceeded ? null : visual;
}

export function renderSidebarVisual(visual: SidebarVisual, origin: string): Node | null {
  let elements = 0;
  let totalDataUrlChars = 0;
  let serializedDataUrlChars = 0;
  const seenDataUrls = new Set<string>();
  function render(source: SidebarVisual, depth: number): Node | null {
    if (depth > MAX_DEPTH || ++elements > MAX_ELEMENTS) return null;
    if (typeof source === 'string') return document.createTextNode(source.slice(0, MAX_TEXT));
    if (!source || !TAGS.has(source.tag) || !source.attributes || !Array.isArray(source.children)) return null;

    const node = SVG_TAGS.has(source.tag)
      ? document.createElementNS('http://www.w3.org/2000/svg', source.tag)
      : document.createElement(source.tag);
    for (const [name, value] of Object.entries(source.attributes)) {
      if (typeof value !== 'string') continue;
      if (name === 'src' && source.tag === 'img') {
        if (value.length <= MAX_TEXT && isLocalImage(value, origin)) {
          node.setAttribute(name, value);
          node.setAttribute('decoding', 'sync');
        } else if (seenDataUrls.has(value)) {
          if (serializedDataUrlChars + value.length <= MAX_SERIALIZED_LOGO_DATA_URL_CHARS) {
            node.setAttribute(name, value);
            node.setAttribute('decoding', 'sync');
            serializedDataUrlChars += value.length;
          }
        } else if (
          isPngDataUrl(value) &&
          seenDataUrls.size < MAX_CACHED_SIDEBAR_LOGOS &&
          totalDataUrlChars + value.length <= MAX_TOTAL_LOGO_DATA_URL_CHARS &&
          serializedDataUrlChars + value.length <= MAX_SERIALIZED_LOGO_DATA_URL_CHARS
        ) {
          node.setAttribute(name, value);
          node.setAttribute('decoding', 'sync');
          seenDataUrls.add(value);
          totalDataUrlChars += value.length;
          serializedDataUrlChars += value.length;
        }
        continue;
      }
      if (value.length > MAX_TEXT) continue;
      if (ATTRIBUTES.has(name) || (name === 'href' && source.tag === 'use' && isLocalImage(value, origin))) {
        node.setAttribute(name, value);
      }
      if (name === 'style' && node instanceof HTMLElement) {
        for (const property of value.split(';')) {
          const [key, content] = property.split(':', 2);
          if (key === undefined || content === undefined) continue;
          if (STYLES.includes(key) && /^[\w\s.,%#+()-]+$/.test(content)) node.style.setProperty(key, content);
        }
      }
    }
    for (const child of source.children) {
      const rendered = render(child, depth + 1);
      if (!rendered) return null;
      node.appendChild(rendered);
    }
    return node;
  }
  return render(visual, 0);
}
