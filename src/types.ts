// Shared data shapes. Everything lives in IndexedDB; nothing leaves the browser.

export type Feed = {
  id: string;
  url: string;
  title: string;
  siteUrl?: string;
  description?: string;
  addedAt: number;
  lastFetchedAt?: number;
  lastError?: string;
  lang?: string;
  view: 'articles' | 'titles';
};

export type Item = {
  id: string;
  feedId: string;
  guid: string;
  title: string;
  url: string;
  author?: string;
  publishedAt: number;
  summaryHtml?: string;
  status: 'new' | 'read' | 'archived';
  fetchedAt: number;
};

export type DocKind = 'item' | 'page' | 'chapter';

/** A rendered reading document: extracted article, saved web page or EPUB chapter. */
export type Doc = {
  id: string;
  kind: DocKind;
  title: string;
  byline?: string;
  siteName?: string;
  url?: string;
  lang: string;
  html: string;
  text: string;
  wordCount: number;
  publishedAt?: number;
  fetchedAt: number;
  bookId?: string;
  chapterIndex?: number;
  /** Original href inside the EPUB, used to resolve relative assets. */
  epubHref?: string;
};

export type Book = {
  id: string;
  title: string;
  author?: string;
  lang: string;
  addedAt: number;
  chapterCount: number;
  cover?: string;
  file: Blob;
  /** Sanitized chapter list: title + inner href inside the zip. */
  chapters: { title: string; href: string }[];
};

export type HistoryEntry = {
  id: string;
  kind: DocKind;
  title: string;
  source?: string;
  url?: string;
  lang: string;
  firstAt: number;
  lastAt: number;
  progress: number;
  wordCount: number;
  readMs: number;
  finished: boolean;
};

export type DocRef = {
  kind: DocKind;
  /** Feed item id, page URL, or `bookId/chapterIndex`. */
  ref: string;
};
