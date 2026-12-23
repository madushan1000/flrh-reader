// Feed parsing: RSS 2.0, RSS 1.0 (RDF), Atom and JSON Feed.
// Everything is lenient - real feeds are frequently malformed.

import { absoluteUrl } from './net.ts';
import { sanitizeHtml, htmlToText } from './sanitize.ts';

export type ParsedItem = {
  guid: string;
  title: string;
  url: string;
  author?: string;
  publishedAt: number;
  summaryHtml?: string;
};

export type ParsedFeed = {
  title: string;
  siteUrl: string;
  description: string;
  lang: string;
  items: ParsedItem[];
};

function childByName(el: Element | null, names: string[]): Element | null {
  if (!el) return null;
  for (const name of names) {
    for (const child of Array.from(el.children)) {
      if (child.localName === name || child.nodeName === name) return child;
    }
  }
  return null;
}

function textOf(el: Element | null): string {
  return (el?.textContent ?? '').trim();
}

function firstText(el: Element | null, names: string[]): string {
  return textOf(childByName(el, names));
}

function deepText(el: Element | null, names: string[]): string {
  if (!el) return '';
  for (const name of names) {
    const found = Array.from(el.getElementsByTagName('*')).find(
      (c) => c.localName === name || c.nodeName === name,
    );
    if (found) return textOf(found);
  }
  return '';
}

function parseDate(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return Date.now();
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : Date.now();
}

function atomLink(el: Element): string {
  const links = Array.from(el.children).filter((c) => c.localName === 'link');
  const alternate = links.find((l) => {
    const rel = (l.getAttribute('rel') ?? 'alternate').toLowerCase();
    return rel === 'alternate' || rel === '';
  });
  const chosen = alternate ?? links[0];
  return (chosen?.getAttribute('href') ?? chosen?.textContent ?? '').trim();
}

function looksLikeJsonFeed(text: string): boolean {
  const head = text.slice(0, 400).trimStart();
  const probe = text.slice(0, 2000);
  return head.startsWith('{') && /"version"\s*:/.test(probe) && /"items"\s*:/.test(probe);
}

export function parseFeed(raw: string, baseUrl: string): ParsedFeed {
  const text = raw.replace(/^\uFEFF/, '');
  if (looksLikeJsonFeed(text)) return parseJsonFeed(text, baseUrl);

  const xml = new DOMParser().parseFromString(text, 'application/xml');
  if (!xml.querySelector('parsererror')) {
    const parsed = tryParse(xml, baseUrl);
    if (parsed) return parsed;
  }
  // Some feeds are served as tag soup; retry with the HTML parser.
  const html = new DOMParser().parseFromString(text, 'text/html');
  const parsed = tryParse(html, baseUrl);
  if (parsed) return parsed;
  throw new Error('Not a feed: no <rss>, <channel> or <feed> element found.');
}

function tryParse(doc: Document, baseUrl: string): ParsedFeed | null {
  const atom = doc.querySelector('feed');
  if (atom && !doc.querySelector('channel')) return parseAtom(atom, doc, baseUrl);
  const channel = doc.querySelector('channel');
  if (channel) return parseRss(doc, channel, baseUrl);
  return null;
}

function parseAtom(atom: Element, doc: Document, baseUrl: string): ParsedFeed {
  const entries = Array.from(atom.children).filter((c) => c.localName === 'entry');
  return {
    title: firstText(atom, ['title']) || baseUrl,
    siteUrl: absoluteUrl(atomLink(atom), baseUrl) || baseUrl,
    description: firstText(atom, ['subtitle', 'tagline']),
    lang: (atom.getAttribute('xml:lang') ?? doc.documentElement.getAttribute('lang') ?? '').trim(),
    items: entries.map((entry, i) => {
      const contentEl = childByName(entry, ['content', 'summary']);
      const rawHtml = (contentEl?.textContent ?? '').trim();
      const link =
        absoluteUrl(atomLink(entry), baseUrl) ||
        absoluteUrl(firstText(entry, ['id']), baseUrl) ||
        baseUrl;
      const title = htmlToText(firstText(entry, ['title'])) || link || `Entry ${i + 1}`;
      return {
        guid: firstText(entry, ['id']) || link || `atom-${i}-${title}`,
        title,
        url: link,
        author: firstText(entry, ['author']) || deepText(entry, ['name']) || undefined,
        publishedAt: parseDate(firstText(entry, ['published', 'updated', 'issued', 'created'])),
        summaryHtml: rawHtml ? sanitizeHtml(rawHtml, link) : undefined,
      } satisfies ParsedItem;
    }),
  };
}

function parseRss(doc: Document, channel: Element, baseUrl: string): ParsedFeed {
  const itemsEls = Array.from(doc.getElementsByTagName('*')).filter((el) => el.localName === 'item');
  return {
    title: htmlToText(firstText(channel, ['title'])) || baseUrl,
    siteUrl: absoluteUrl(firstText(channel, ['link']), baseUrl) || baseUrl,
    description: htmlToText(firstText(channel, ['description', 'subtitle'])),
    lang: (firstText(channel, ['language']) || doc.documentElement.getAttribute('lang') || '').trim(),
    items: itemsEls.map((item, i) => {
      const link =
        absoluteUrl(firstText(item, ['link']), baseUrl) || firstText(item, ['guid', 'id']) || baseUrl;
      const rawHtml =
        deepText(item, ['encoded']) || firstText(item, ['content', 'summary', 'description']);
      const title = htmlToText(firstText(item, ['title'])) || link || `Item ${i + 1}`;
      const author = htmlToText(
        firstText(item, ['author']) || deepText(item, ['creator']) || '',
      );
      return {
        guid: firstText(item, ['guid', 'id']) || link || `rss-${i}-${title}`,
        title,
        url: link,
        author: author || undefined,
        publishedAt: parseDate(firstText(item, ['pubDate', 'published', 'updated', 'date'])),
        summaryHtml: rawHtml ? sanitizeHtml(rawHtml, link) : undefined,
      } satisfies ParsedItem;
    }),
  };
}

function parseJsonFeed(text: string, baseUrl: string): ParsedFeed {
  const json = JSON.parse(text) as {
    title?: string;
    home_page_url?: string;
    description?: string;
    language?: string;
    items?: {
      id?: string;
      url?: string;
      title?: string;
      content_html?: string;
      content_text?: string;
      summary?: string;
      date_published?: string;
      authors?: { name?: string }[];
    }[];
  };
  const items = (json.items ?? []).map((it, i) => {
    const url = absoluteUrl(it.url ?? '', baseUrl) || baseUrl;
    const rawHtml = it.content_html ?? it.summary ?? it.content_text ?? '';
    const fromHtml = it.content_html ? rawHtml : htmlToText(rawHtml).replace(/\n/g, ' ');
    return {
      guid: it.id || url || `json-${i}`,
      title: htmlToText(it.title ?? '') || url || `Item ${i + 1}`,
      url,
      author: it.authors?.[0]?.name,
      publishedAt: parseDate(it.date_published ?? ''),
      summaryHtml: fromHtml ? sanitizeHtml(it.content_html ? fromHtml : `<p>${fromHtml}</p>`, url) : undefined,
    } satisfies ParsedItem;
  });
  return {
    title: json.title ?? baseUrl,
    siteUrl: json.home_page_url ?? baseUrl,
    description: json.description ?? '',
    lang: json.language ?? '',
    items,
  };
}

/** True when the payload is plausibly a feed document. */
export function isFeedDocument(text: string): boolean {
  const probe = text.slice(0, 4000).trimStart();
  if (looksLikeJsonFeed(text)) return true;
  return /<rss[\s>]|<feed[\s>]|<rdf:RDF/i.test(probe);
}

/** Find an alternate feed link in an HTML page. */
export function discoverFeedUrl(text: string, pageUrl: string): string | null {
  const doc = new DOMParser().parseFromString(text, 'text/html');
  for (const link of Array.from(doc.querySelectorAll('link[href]'))) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase();
    const type = (link.getAttribute('type') ?? '').toLowerCase();
    if (!rel.includes('alternate')) continue;
    if (type.includes('rss') || type.includes('atom') || type.includes('xml') || type.includes('feed+json')) {
      return absoluteUrl(link.getAttribute('href') ?? '', pageUrl) || null;
    }
  }
  for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? '';
    if (/\.(rss|atom|xml)$/i.test(href) || /\/(feed|rss)\/?$/i.test(href)) {
      return absoluteUrl(href, pageUrl) || null;
    }
  }
  return null;
}
