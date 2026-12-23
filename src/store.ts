// Application service layer: feeds, items, documents and books.
// Views stay thin and call into here.

import { all, allBy, del, get, hash, put, putMany, STORES, uid } from './db.ts';
import { readEpub } from './epub.ts';
import {
  detectLang,
  extractFromHtml,
  extractFromReaderMarkdown,
  looksLikeReaderMarkdown,
} from './extract.ts';
import { discoverFeedUrl, isFeedDocument, parseFeed, type ParsedFeed } from './feed.ts';
import { fetchText } from './net.ts';
import { settings } from './settings.ts';
import { htmlToText } from './sanitize.ts';
import type { Book, Doc, Feed, Item } from './types.ts';

export function itemDocId(itemId: string): string {
  return `i:${itemId}`;
}

export function pageDocId(url: string): string {
  return `p:${hash(url)}`;
}

export function chapterDocId(bookId: string, index: number): string {
  return `c:${bookId}:${index}`;
}

export async function listFeeds(): Promise<Feed[]> {
  const feeds = await all<Feed>(STORES.feeds);
  return feeds.sort((a, b) => a.title.localeCompare(b.title));
}

export async function unreadCounts(): Promise<Map<string, number>> {
  const items = await allBy<Item>(STORES.items, 'status', 'new');
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.feedId, (counts.get(item.feedId) ?? 0) + 1);
  return counts;
}

export async function itemsForFeed(feedId: string): Promise<Item[]> {
  const items = await allBy<Item>(STORES.items, 'feedId', feedId);
  return items.filter((i) => i.status !== 'archived').sort((a, b) => b.publishedAt - a.publishedAt);
}

/** Unread items first, then recently read ones; archived items stay hidden. */
export async function inbox(limit = 150): Promise<Item[]> {
  const items = (await all<Item>(STORES.items)).filter((i) => i.status !== 'archived');
  const byDate = (a: Item, b: Item): number => b.publishedAt - a.publishedAt;
  const unread = items.filter((i) => i.status === 'new').sort(byDate);
  const read = items.filter((i) => i.status === 'read').sort(byDate);
  return [...unread, ...read].slice(0, limit);
}

export async function getItem(id: string): Promise<Item | undefined> {
  return get<Item>(STORES.items, id);
}

export async function setItemStatus(item: Item, status: Item['status']): Promise<void> {
  await put(STORES.items, { ...item, status });
}

/**
 * Add a feed from any URL: a feed URL works directly, a site URL is scanned for
 * an alternate feed link.
 */
export async function addFeed(input: string): Promise<Feed> {
  const url = input.trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('Enter a feed or site URL starting with http(s)://');

  const fetched = await fetchText(url);
  let feedUrl = url;
  let parsed: ParsedFeed;

  if (isFeedDocument(fetched.text)) {
    parsed = parseFeed(fetched.text, url);
  } else {
    const discovered = discoverFeedUrl(fetched.text, url);
    if (!discovered) throw new Error('No RSS or Atom feed found at that address.');
    feedUrl = discovered;
    const feedFetched = await fetchText(discovered);
    if (!isFeedDocument(feedFetched.text)) throw new Error('The discovered feed could not be parsed.');
    parsed = parseFeed(feedFetched.text, discovered);
  }

  const existing = (await all<Feed>(STORES.feeds)).find((f) => f.url === feedUrl);
  if (existing) throw new Error('That feed is already in your list.');

  const feed: Feed = {
    id: uid('f'),
    url: feedUrl,
    title: parsed.title || feedUrl,
    siteUrl: parsed.siteUrl,
    description: parsed.description,
    addedAt: Date.now(),
    lastFetchedAt: Date.now(),
    lang: parsed.lang,
    view: 'articles',
  };
  await put(STORES.feeds, feed);
  await storeItems(feed, parsed);
  return feed;
}

async function storeItems(feed: Feed, parsed: ParsedFeed): Promise<number> {
  const known = new Set((await allBy<Item>(STORES.items, 'feedId', feed.id)).map((i) => i.guid));
  const now = Date.now();
  const fresh: Item[] = [];
  for (const entry of parsed.items) {
    if (known.has(entry.guid)) continue;
    known.add(entry.guid);
    fresh.push({
      id: uid('i'),
      feedId: feed.id,
      guid: entry.guid,
      title: entry.title,
      url: entry.url,
      author: entry.author,
      publishedAt: entry.publishedAt,
      summaryHtml: entry.summaryHtml,
      status: 'new',
      fetchedAt: now,
    });
  }
  await putMany(STORES.items, fresh);
  return fresh.length;
}

export async function refreshFeed(feed: Feed): Promise<number> {
  try {
    const fetched = await fetchText(feed.url);
    const parsed = parseFeed(fetched.text, feed.url);
    const added = await storeItems(feed, parsed);
    await put(STORES.feeds, {
      ...feed,
      title: parsed.title || feed.title,
      siteUrl: parsed.siteUrl || feed.siteUrl,
      description: parsed.description || feed.description,
      lang: feed.lang || parsed.lang,
      lastFetchedAt: Date.now(),
      lastError: '',
    });
    return added;
  } catch (err) {
    await put(STORES.feeds, { ...feed, lastFetchedAt: Date.now(), lastError: (err as Error).message });
    throw err;
  }
}

/** Refresh feeds whose last fetch is older than the configured interval. */
export async function refreshDue(force = false): Promise<{ added: number; failed: number }> {
  const s = await settings();
  const feeds = await listFeeds();
  const cutoff = Date.now() - s.refreshMinutes * 60_000;
  let added = 0;
  let failed = 0;
  for (const feed of feeds) {
    if (!force && feed.lastFetchedAt && feed.lastFetchedAt > cutoff) continue;
    try {
      added += await refreshFeed(feed);
    } catch {
      failed++;
    }
  }
  return { added, failed };
}

export async function removeFeed(feedId: string): Promise<void> {
  await del(STORES.feeds, feedId);
  for (const item of await allBy<Item>(STORES.items, 'feedId', feedId)) {
    await del(STORES.items, item.id);
    await del(STORES.docs, itemDocId(item.id));
  }
}

export async function markAllRead(feedId: string): Promise<void> {
  for (const item of await allBy<Item>(STORES.items, 'feedId', feedId)) {
    if (item.status === 'new') await put(STORES.items, { ...item, status: 'read' });
  }
}

export async function getDoc(id: string): Promise<Doc | undefined> {
  return get<Doc>(STORES.docs, id);
}

export async function saveDoc(doc: Doc): Promise<Doc> {
  await put(STORES.docs, doc);
  return doc;
}

/** Open a feed item: use its embedded content when it is substantial, else the page. */
export async function openItemDoc(item: Item, opts: { force?: boolean } = {}): Promise<Doc> {
  const id = itemDocId(item.id);
  if (!opts.force) {
    const cached = await getDoc(id);
    if (cached) return cached;
  }

  const embedded = item.summaryHtml ?? '';
  const embeddedText = htmlToText(embedded);
  let doc: Doc;

  if (embeddedText.length > 500) {
    doc = {
      id,
      kind: 'item',
      title: item.title,
      byline: item.author ?? '',
      siteName: '',
      url: item.url,
      lang: '',
      html: embedded,
      text: embeddedText,
      wordCount: embeddedText.split(/\s+/).filter(Boolean).length,
      publishedAt: item.publishedAt,
      fetchedAt: Date.now(),
    };
  } else {
    try {
      doc = await fetchDocForUrl(item.url, { id, kind: 'item' });
      doc.title = item.title || doc.title;
    } catch (err) {
      if (!embedded.trim()) throw err;
      doc = {
        id,
        kind: 'item',
        title: item.title,
        byline: item.author ?? '',
        siteName: '',
        url: item.url,
        lang: '',
        html: `<p class="muted">Could not load the full article (${(err as Error).message}).</p>${embedded}`,
        text: embeddedText,
        wordCount: 0,
        publishedAt: item.publishedAt,
        fetchedAt: Date.now(),
      };
    }
  }
  if (!doc.lang) doc.lang = detectLang(doc.text);
  return saveDoc(doc);
}

/**
 * Drop a cached document. Nothing else removes extracted pages, so a page that
 * was stored by an older extraction would otherwise stay broken forever.
 */
export async function forgetDoc(docId: string): Promise<void> {
  await del(STORES.docs, docId);
}

export async function fetchPageDoc(url: string, opts: { force?: boolean } = {}): Promise<Doc> {
  const id = pageDocId(url);
  if (!opts.force) {
    const cached = await getDoc(id);
    if (cached) return cached;
  }
  const doc = await fetchDocForUrl(url, { id, kind: 'page' });
  return saveDoc(doc);
}

const MIN_WORDS = 60;

async function extractFrom(html: string, url: string) {
  return looksLikeReaderMarkdown(html)
    ? extractFromReaderMarkdown(html, url)
    : extractFromHtml(html, url);
}

/**
 * True when the raw HTML is an empty shell: the markup is there but almost no
 * text, which means the body is built by JavaScript and a raw fetch can never
 * see it. Sites like that need a reader proxy, which renders the page.
 *
 * Menu text does not count, or a site with a large navigation would look
 * contentful while its article is still being rendered client-side.
 */
function looksScripted(html: string): boolean {
  if (!/<(html|body)[\s>]/i.test(html)) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (!doc.body) return false;
  for (const el of Array.from(doc.body.querySelectorAll('nav, header, footer, aside, script, style, form'))) {
    el.parentNode?.removeChild(el);
  }
  const words = (doc.body.textContent ?? '').split(/\s+/).filter(Boolean).length;
  return words < 100;
}

async function fetchDocForUrl(url: string, base: { id: string; kind: Doc['kind'] }): Promise<Doc> {
  const fetched = await fetchText(url, { reader: true });
  let extracted = await extractFrom(fetched.text, url);

  // Ask a reader proxy to render the page, and keep whichever extraction
  // actually found an article.
  if (extracted.wordCount < MIN_WORDS && looksScripted(fetched.text)) {
    try {
      const rendered = await fetchText(url, { readersOnly: true });
      const retried = await extractFrom(rendered.text, url);
      if (retried.wordCount > extracted.wordCount) extracted = retried;
    } catch {
      // No reader proxy available; the thin extraction is all we have.
    }
  }
  return {
    id: base.id,
    kind: base.kind,
    title: extracted.title,
    byline: extracted.byline,
    siteName: extracted.siteName,
    url,
    lang: extracted.lang,
    html: extracted.html,
    text: extracted.text,
    wordCount: extracted.wordCount,
    fetchedAt: Date.now(),
  };
}

export async function listBooks(): Promise<Book[]> {
  const books = await all<Book>(STORES.books);
  return books.sort((a, b) => b.addedAt - a.addedAt);
}

export async function getBook(id: string): Promise<Book | undefined> {
  return get<Book>(STORES.books, id);
}

export async function importBook(file: Blob, onProgress?: (pct: number, label: string) => void): Promise<Book> {
  const parsed = await readEpub(file, onProgress);
  const bookId = uid('b');
  let cover: string | undefined;
  if (parsed.cover) cover = await blobToDataUrl(parsed.cover);

  const book: Book = {
    id: bookId,
    title: parsed.title,
    author: parsed.author,
    lang: parsed.lang,
    addedAt: Date.now(),
    chapterCount: parsed.chapters.length,
    cover,
    file,
    chapters: parsed.chapters.map((c) => ({ title: c.title, href: c.href })),
  };
  await put(STORES.books, book);

  const docs: Doc[] = parsed.chapters.map((chapter) => ({
    id: chapterDocId(bookId, chapter.index),
    kind: 'chapter',
    title: chapter.title,
    lang: parsed.lang,
    html: chapter.html,
    text: chapter.text,
    wordCount: chapter.wordCount,
    fetchedAt: Date.now(),
    bookId,
    chapterIndex: chapter.index,
    epubHref: chapter.href,
  }));
  await putMany(STORES.docs, docs);
  return book;
}

export async function removeBook(bookId: string): Promise<void> {
  const book = await getBook(bookId);
  await del(STORES.books, bookId);
  if (book) {
    for (let i = 0; i < book.chapterCount; i++) await del(STORES.docs, chapterDocId(bookId, i));
  }
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
