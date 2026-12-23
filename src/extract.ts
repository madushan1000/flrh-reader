// Firefox-reader-mode style extraction: Readability for HTML, plus a markdown
// path for reader proxies that return clean text instead of markup.

import { escapeHtml, htmlToText, sanitizeHtml } from './sanitize.ts';

// Readability (~34 kB) and marked (~65 kB) are only needed when a page is
// actually fetched, so both are loaded on demand rather than on first paint.
const loadReadability = () => import('@mozilla/readability').then((m) => m.Readability);
const loadMarked = () => import('marked').then((m) => m.marked);

/** The slice of Readability's output this module uses. */
type ReadabilityArticle = {
  title?: string | null;
  byline?: string | null;
  content?: string | null;
  textContent?: string | null;
  siteName?: string | null;
  lang?: string | null;
};

export type Extracted = {
  title: string;
  byline: string;
  siteName: string;
  lang: string;
  html: string;
  text: string;
  wordCount: number;
};

function countWords(text: string): number {
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return words ? words.length : 0;
}

/** Very small language guesser: enough to pick a TTS voice and a source language. */
export function detectLang(text: string): string {
  const sample = text.slice(0, 4000).toLowerCase();
  if (!sample.trim()) return '';
  if (/[\u3040-\u30ff]/.test(sample)) return 'ja';
  if (/[\uac00-\ud7af]/.test(sample)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(sample)) return 'zh';
  if (/[\u0400-\u04ff]/.test(sample)) return 'ru';
  if (/[\u0600-\u06ff]/.test(sample)) return 'ar';
  if (/[\u0d80-\u0dff]/.test(sample)) return 'si';

  const markers: Record<string, string[]> = {
    de: ['der', 'die', 'und', 'nicht', 'ist', 'ein', 'eine', 'mit', 'sich', 'auch'],
    en: ['the', 'and', 'of', 'to', 'is', 'that', 'for', 'with', 'this', 'are'],
    fr: ['les', 'des', 'est', 'une', 'pour', 'dans', 'que', 'pas', 'sur', 'avec'],
    es: ['los', 'las', 'una', 'para', 'con', 'que', 'por', 'como', 'más', 'pero'],
    it: ['gli', 'della', 'che', 'non', 'una', 'per', 'con', 'sono', 'come', 'anche'],
    pt: ['que', 'não', 'uma', 'para', 'com', 'como', 'mais', 'dos', 'das', 'por'],
    nl: ['het', 'een', 'van', 'niet', 'dat', 'met', 'zijn', 'voor', 'ook', 'maar'],
    sv: ['och', 'att', 'det', 'som', 'för', 'med', 'inte', 'har', 'den', 'är'],
  };

  const words = sample.split(/[^\p{L}]+/u).filter(Boolean);
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);

  let best = '';
  let bestScore = 0;
  for (const [lang, list] of Object.entries(markers)) {
    let score = 0;
    for (const marker of list) score += counts.get(marker) ?? 0;
    if (score > bestScore) {
      bestScore = score;
      best = lang;
    }
  }
  return bestScore >= 3 ? best : '';
}

/** "Article — Site" -> "Article" when the site name is known. */
function cleanTitle(title: string, siteName: string): string {
  const value = title.trim();
  if (!siteName) return value;
  for (const sep of [' — ', ' – ', ' - ', ' | ', ' · ', ' :: ']) {
    const suffix = `${sep}${siteName}`.toLowerCase();
    if (value.toLowerCase().endsWith(suffix)) {
      return value.slice(0, value.length - suffix.length).trim();
    }
    const prefix = `${siteName}${sep}`.toLowerCase();
    if (value.toLowerCase().startsWith(prefix)) {
      return value.slice(prefix.length).trim();
    }
  }
  return value;
}

function normaliseLang(value: string | null | undefined): string {
  const raw = (value ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return raw && /^[a-z]{2,3}$/.test(raw) ? raw : '';
}

export async function extractFromHtml(html: string, url: string): Promise<Extracted> {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const declaredLang = normaliseLang(doc.documentElement.getAttribute('lang'));

  // Readability resolves relative URLs through the document base URI.
  if (!doc.querySelector('base')) {
    const base = doc.createElement('base');
    base.setAttribute('href', url);
    doc.head?.insertBefore(base, doc.head.firstChild);
  }
  const og = (prop: string): string =>
    doc.querySelector(`meta[property="${prop}"], meta[name="${prop}"]`)?.getAttribute('content') ?? '';

  let article: ReadabilityArticle | null = null;
  try {
    const Readability = await loadReadability();
    article = new Readability(doc).parse();
  } catch {
    article = null;
  }

  if (!article || !article.content || (article.textContent ?? '').trim().length < 40) {
    return fallbackExtraction(doc, url, declaredLang, og);
  }

  const cleaned = sanitizeHtml(article.content, url);
  const text = (article.textContent ?? htmlToText(cleaned)).replace(/\n{3,}/g, '\n\n').trim();
  const siteName = (article.siteName || og('og:site_name') || hostname(url)).trim();
  const title = cleanTitle(article.title || og('og:title') || doc.title || url, siteName);

  return {
    title,
    byline: (article.byline || og('article:author') || '').trim(),
    siteName,
    lang: normaliseLang(article.lang) || declaredLang || detectLang(text),
    html: cleaned,
    text,
    wordCount: countWords(text),
  };
}

function fallbackExtraction(doc: Document, url: string, declaredLang: string, og: (p: string) => string): Extracted {
  const body = doc.body;
  const text = (body?.textContent ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const paragraphs = text
    .split(/\n{1,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join('\n');
  const cleaned = sanitizeHtml(paragraphs || '<p></p>', url);
  const siteName = og('og:site_name') || hostname(url);
  const title = cleanTitle(og('og:title') || doc.title || url, siteName);
  const flat = htmlToText(cleaned);
  return {
    title,
    byline: og('article:author'),
    siteName,
    lang: declaredLang || detectLang(flat),
    html: cleaned,
    text: flat,
    wordCount: countWords(flat),
  };
}

/** Reader proxies such as r.jina.ai return `Title: ...` + markdown. */
export function looksLikeReaderMarkdown(text: string): boolean {
  const head = text.slice(0, 500).trim();
  return /^Title:\s/m.test(head) || /Markdown Content:/i.test(text.slice(0, 2000));
}

export async function extractFromReaderMarkdown(text: string, url: string): Promise<Extracted> {
  const body = text.replace(/^Title:.*?\n\s*\n/i, '').replace(/^URL Source:.*?\n/i, '');
  const md = body.split(/Markdown Content:\s*\n/i).pop() ?? body;
  const titleMatch = /^Title:\s*(.+)$/m.exec(text);
  const marked = await loadMarked();
  const html = marked.parse(md, { async: false }) as string;
  const cleaned = sanitizeHtml(html, url);
  const flat = htmlToText(cleaned);
  return {
    title: (titleMatch?.[1] ?? '').trim() || url,
    byline: '',
    siteName: hostname(url),
    lang: detectLang(flat),
    html: cleaned,
    text: flat,
    wordCount: countWords(flat),
  };
}

function hostname(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}
