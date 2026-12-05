export type SidebarVisual = string | { tag: string; attributes: Record<string, string>; children: SidebarVisual[] };

const TAGS = new Set('div main section header footer nav span p h1 h2 h3 ul li button a time img svg g path use circle rect line polyline polygon'.split(' '));
const SVG_TAGS = new Set('svg g path use circle rect line polyline polygon'.split(' '));
const ATTRIBUTES = new Set('class data-testid data-home-actions data-tab-layout data-tabbar-footer datetime width height alt viewBox fill stroke stroke-width stroke-linecap stroke-linejoin d x y x1 x2 y1 y2 cx cy r rx points opacity transform'.split(' '));
const STYLES = ['height', 'width', 'font-size', 'display', 'transform', 'opacity', 'max-width'];
const MAX_ELEMENTS = 420;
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

export function captureSidebarVisual(root: Element, origin: string): SidebarVisual | null {
  let elements = 0;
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
      if (ATTRIBUTES.has(name) || ((name === 'src' || name === 'href') && isLocalImage(value, origin))) {
        attributes[name] = value;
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
  function render(source: SidebarVisual, depth: number): Node | null {
    if (depth > MAX_DEPTH || ++elements > MAX_ELEMENTS) return null;
    if (typeof source === 'string') return document.createTextNode(source.slice(0, MAX_TEXT));
    if (!source || !TAGS.has(source.tag) || !source.attributes || !Array.isArray(source.children)) return null;

    const node = SVG_TAGS.has(source.tag)
      ? document.createElementNS('http://www.w3.org/2000/svg', source.tag)
      : document.createElement(source.tag);
    for (const [name, value] of Object.entries(source.attributes)) {
      if (typeof value !== 'string' || value.length > MAX_TEXT) continue;
      if (
        ATTRIBUTES.has(name) ||
        (name === 'src' && source.tag === 'img' && isLocalImage(value, origin)) ||
        (name === 'href' && source.tag === 'use' && isLocalImage(value, origin))
      ) {
        node.setAttribute(name, value);
      }
      if (name === 'style' && node instanceof HTMLElement) {
        for (const property of value.split(';')) {
          const [key, content] = property.split(':', 2);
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


const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function serializeSidebarVisual(visual: SidebarVisual, origin: string): string | null {
  let elements = 0;
  function serialize(source: SidebarVisual, depth: number): string | null {
    if (depth > MAX_DEPTH || ++elements > MAX_ELEMENTS) return null;
    if (typeof source === 'string') return escapeHtml(source.slice(0, MAX_TEXT));
    if (!source || !TAGS.has(source.tag) || !source.attributes || !Array.isArray(source.children)) return null;

    const attributes = [];
    for (const [name, value] of Object.entries(source.attributes)) {
      if (typeof value !== 'string' || value.length > MAX_TEXT) continue;
      if (name === 'style' && !SVG_TAGS.has(source.tag)) {
        const styles = value.split(';').filter(property => {
          const [key, content] = property.split(':', 2);
          return STYLES.includes(key) && /^[\w\s.,%#+()-]+$/.test(content);
        });
        if (styles.length) attributes.push('style="' + escapeHtml(styles.join(';')) + '"');
      } else if (
        ATTRIBUTES.has(name) ||
        (name === 'src' && source.tag === 'img' && isLocalImage(value, origin)) ||
        (name === 'href' && source.tag === 'use' && isLocalImage(value, origin))
      ) {
        attributes.push(name + '="' + escapeHtml(value) + '"');
      }
    }
    const opening = '<' + [source.tag, ...attributes].join(' ') + '>';
    if (source.tag === 'img') return opening;

    const children = [];
    for (const child of source.children) {
      const content = serialize(child, depth + 1);
      if (content === null) return null;
      children.push(content);
    }
    return opening + children.join('') + '</' + source.tag + '>';
  }
  return serialize(visual, 0);
}
