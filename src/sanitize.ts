// HTML sanitisation for untrusted article, feed and EPUB markup.
// DOMPurify does the heavy lifting; we then absolutise URLs so relative links
// and images from compressed feeds keep working, and drop presentational
// attributes so third-party styling cannot leak into the reader.

import DOMPurify from 'dompurify';

const ALLOWED_TAGS = [
  'a', 'abbr', 'address', 'article', 'audio', 'b', 'bdi', 'bdo', 'blockquote', 'br',
  'caption', 'cite', 'code', 'col', 'colgroup', 'data', 'dd', 'del', 'details', 'dfn', 'div',
  'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hgroup', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'ol', 'p',
  'picture', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'source', 'span',
  'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time',
  'tr', 'u', 'ul', 'var', 'video', 'wbr',
];

const ALLOWED_ATTR = [
  'href', 'src', 'srcset', 'alt', 'title', 'lang', 'dir', 'datetime', 'cite', 'colspan',
  'rowspan', 'controls', 'poster', 'sizes', 'type', 'start', 'reversed', 'value', 'id', 'name',
  'data-zpath', 'data-lang',
];

export function sanitizeHtml(dirty: string, base?: string): string {
  const clean = DOMPurify.sanitize(dirty, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: true,
    ADD_ATTR: ['target'],
    KEEP_CONTENT: true,
    FORBID_TAGS: [
      'style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'select',
      'textarea', 'link', 'meta', 'nav', 'header', 'footer', 'aside', 'svg', 'canvas', 'noscript',
    ],
  }) as string;

  return absolutise(clean, base);
}

/** Rewrite relative URLs to absolute ones and make links open outside the reader. */
function absolutise(html: string, base?: string): string {
  if (!html) return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const root = tpl.content;

  const resolve = (value: string | null): string | null => {
    if (!value) return value;
    const v = value.trim();
    if (/^(data:|blob:|mailto:|tel:|javascript:|#)/i.test(v)) return value;
    try {
      const abs = new URL(v, base || document.baseURI);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return value;
      return abs.toString();
    } catch {
      return value;
    }
  };

  root.querySelectorAll<HTMLElement>('[src]').forEach((el) => {
    const abs = resolve(el.getAttribute('src'));
    if (abs) el.setAttribute('src', abs);
  });
  root.querySelectorAll<HTMLElement>('[poster]').forEach((el) => {
    const abs = resolve(el.getAttribute('poster'));
    if (abs) el.setAttribute('poster', abs);
  });
  root.querySelectorAll<HTMLElement>('[srcset]').forEach((el) => {
    const value = el.getAttribute('srcset') ?? '';
    const next = value
      .split(',')
      .map((part) => {
        const [u, ...rest] = part.trim().split(/\s+/);
        const abs = resolve(u);
        return [abs ?? u, ...rest].join(' ');
      })
      .join(', ');
    el.setAttribute('srcset', next);
  });
  root.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
    const abs = resolve(a.getAttribute('href'));
    if (abs) a.setAttribute('href', abs);
    if (/^https?:/i.test(a.getAttribute('href') ?? '')) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });

  return tpl.innerHTML;
}

/** Plain text of an HTML fragment, whitespace-collapsed. */
export function htmlToText(html: string): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const text = tpl.content.textContent ?? '';
  return text.replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Escape text for safe interpolation into HTML. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
