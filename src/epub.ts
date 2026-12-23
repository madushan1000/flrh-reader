// Minimal EPUB 3 / EPUB 2 reader on top of JSZip.
//
// Chapters are sanitised and stored as plain HTML. Assets inside the archive are
// referenced as `data-zpath` and turned into blob URLs when a chapter is shown,
// so the same stored HTML can be re-rendered after a reload.

import { sanitizeHtml, htmlToText } from './sanitize.ts';

// JSZip is ~96 kB and only needed when a book is opened or imported, so it is
// kept out of the initial download.
type ZipInstance = import('jszip');
type ZipFactory = { loadAsync(data: Blob | ArrayBuffer | Uint8Array): Promise<ZipInstance> };

async function loadZip(): Promise<ZipFactory> {
  const module = (await import('jszip')) as unknown as { default: ZipFactory };
  return module.default;
}

export type ParsedEpub = {
  title: string;
  author: string;
  lang: string;
  cover?: Blob;
  chapters: {
    index: number;
    title: string;
    href: string;
    html: string;
    text: string;
    wordCount: number;
  }[];
};

function dirOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx + 1);
}

/** Join + normalise a zip path. */
export function resolveZipPath(baseDir: string, href: string): string {
  const clean = decodeURIComponent(href.split('#')[0].split('?')[0]);
  const parts = (baseDir + clean).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function words(text: string): number {
  const m = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return m ? m.length : 0;
}

function textOf(el: Element | null): string {
  return (el?.textContent ?? '').trim();
}

export async function readEpub(file: Blob, onProgress?: (pct: number, label: string) => void): Promise<ParsedEpub> {
  const JSZip = await loadZip();
  const zip = await JSZip.loadAsync(file);
  onProgress?.(5, 'reading container');

  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) throw new Error('Not an EPUB: missing META-INF/container.xml');
  const containerDoc = new DOMParser().parseFromString(await containerFile.async('text'), 'application/xml');
  const rootfile = containerDoc.querySelector('rootfile');
  const opfPath = rootfile?.getAttribute('full-path');
  if (!opfPath) throw new Error('Not an EPUB: missing rootfile path');

  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error(`Not an EPUB: missing ${opfPath}`);
  const opf = new DOMParser().parseFromString(await opfFile.async('text'), 'application/xml');
  const opfDir = dirOf(opfPath);
  onProgress?.(12, 'reading package');

  const meta = (name: string): string => {
    const el = Array.from(opf.getElementsByTagName('*')).find((e) => e.localName === name);
    return textOf(el ?? null);
  };

  const manifest = new Map<string, { href: string; type: string; properties: string }>();
  for (const item of Array.from(opf.getElementsByTagName('*'))) {
    if (item.localName !== 'item') continue;
    const id = item.getAttribute('id') ?? '';
    const href = item.getAttribute('href') ?? '';
    if (!id || !href) continue;
    manifest.set(id, {
      href: resolveZipPath(opfDir, href),
      type: item.getAttribute('media-type') ?? '',
      properties: item.getAttribute('properties') ?? '',
    });
  }

  // Table of contents: EPUB3 nav document first, then EPUB2 NCX.
  const tocTitles = new Map<string, string>();
  const navItem = Array.from(manifest.values()).find((i) => i.properties.split(/\s+/).includes('nav'));
  const ncxId = Array.from(opf.getElementsByTagName('*')).find((e) => e.localName === 'spine')?.getAttribute('toc');
  const ncxItem = ncxId ? manifest.get(ncxId) : undefined;

  const readToc = async (path: string, selector: string): Promise<void> => {
    const f = zip.file(path);
    if (!f) return;
    const doc = new DOMParser().parseFromString(await f.async('text'), 'text/html');
    for (const entry of Array.from(doc.querySelectorAll(selector))) {
      const href = entry.getAttribute('href') ?? entry.getAttribute('src') ?? '';
      const label = (entry.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!href || !label) continue;
      const resolved = resolveZipPath(dirOf(path), href);
      if (!tocTitles.has(resolved)) tocTitles.set(resolved, label);
    }
  };
  if (navItem) {
    await readToc(navItem.href, 'nav a[href]');
    if (tocTitles.size === 0) await readToc(navItem.href, 'a[href]');
  }
  if (ncxItem) await readToc(ncxItem.href, 'navPoint > navLabel, navPoint > content');

  const spine = Array.from(opf.getElementsByTagName('*'))
    .filter((e) => e.localName === 'itemref')
    .map((e) => e.getAttribute('idref') ?? '')
    .filter(Boolean);

  const chapters: ParsedEpub['chapters'] = [];
  let i = 0;
  for (const idref of spine) {
    const item = manifest.get(idref);
    i++;
    if (!item) continue;
    if (!/xhtml|html|xml/.test(item.type) && !/\.x?html?$/i.test(item.href)) continue;
    const f = zip.file(item.href);
    if (!f) continue;
    const raw = await f.async('text');
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    const body = doc.body;
    if (!body) continue;

    // Rewrite in-archive assets to deferred blob references.
    const chapterDir = dirOf(item.href);
    for (const el of Array.from(body.querySelectorAll<HTMLElement>('[src], [poster], image, [href]'))) {
      if (el.localName === 'a') continue;
      const attr = el.getAttribute('src') ? 'src' : el.getAttribute('poster') ? 'poster' : null;
      if (!attr) continue;
      const value = el.getAttribute(attr) ?? '';
      if (/^(data:|https?:|mailto:)/i.test(value)) continue;
      const resolved = resolveZipPath(chapterDir, value);
      el.removeAttribute(attr);
      el.setAttribute('data-zpath', resolved);
    }
    for (const a of Array.from(body.querySelectorAll('a[href]'))) {
      const href = a.getAttribute('href') ?? '';
      if (/^(https?:|mailto:)/i.test(href)) continue;
      if (href.includes('://')) {
        a.removeAttribute('href');
        continue;
      }
      // Keep intra-book links as chapter paths so navigation works.
      const resolved = resolveZipPath(chapterDir, href);
      a.setAttribute('data-zlink', resolved);
      a.removeAttribute('href');
    }

    const headingText =
      textOf(body.querySelector('h1, h2, h3')) || textOf(doc.querySelector('title')) || '';
    const html = sanitizeHtml(body.innerHTML, '');
    const plain = htmlToText(html);
    if (plain.trim().length < 2 && !body.querySelector('img, figure, table')) continue;

    chapters.push({
      index: chapters.length,
      title: tocTitles.get(item.href) || headingText || `Chapter ${chapters.length + 1}`,
      href: item.href,
      html,
      text: plain,
      wordCount: words(plain),
    });
    onProgress?.(15 + Math.round((70 * i) / Math.max(1, spine.length)), 'parsing chapters');
  }

  if (chapters.length === 0) throw new Error('No readable chapters found in this EPUB.');

  const coverItem =
    Array.from(manifest.values()).find((m) => m.properties.split(/\s+/).includes('cover-image')) ??
    (() => {
      const coverId = Array.from(opf.getElementsByTagName('*'))
        .filter((e) => e.localName === 'meta' && (e.getAttribute('name') ?? '') === 'cover')
        .map((e) => e.getAttribute('content') ?? '')[0];
      return coverId ? manifest.get(coverId) : undefined;
    })();

  let cover: Blob | undefined;
  if (coverItem) {
    const f = zip.file(coverItem.href);
    if (f) cover = await f.async('blob');
  }

  onProgress?.(100, 'done');

  return {
    title: meta('title') || 'Untitled',
    author: meta('creator'),
    lang: meta('language').split(/[-_]/)[0] || '',
    cover,
    chapters,
  };
}

/** Cached zip handles so chapter assets can be resolved without re-inflating. */
const assetCaches = new Map<string, Map<string, string>>();

export async function resolveArchiveAssets(
  cacheKey: string,
  file: Blob,
  paths: string[],
): Promise<Map<string, string>> {
  let cache = assetCaches.get(cacheKey);
  if (!cache) {
    cache = new Map();
    assetCaches.set(cacheKey, cache);
  }
  const missing = paths.filter((p) => !cache!.has(p));
  if (missing.length === 0) return cache;

  const JSZip = await loadZip();
  const zip = await JSZip.loadAsync(file);
  const jobs = missing.map(async (path) => {
    const entry = zip.file(path);
    if (!entry) return;
    const blob = await entry.async('blob');
    const withType = blob.type ? blob : new Blob([blob], { type: guessType(path) });
    cache!.set(path, URL.createObjectURL(withType));
  });
  await Promise.all(jobs);
  return cache;
}

export function guessType(path: string): string {
  const ext = path.toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    mp4: 'video/mp4',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    css: 'text/css',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function forgetArchive(cacheKey: string): void {
  const cache = assetCaches.get(cacheKey);
  if (!cache) return;
  for (const url of cache.values()) URL.revokeObjectURL(url);
  assetCaches.delete(cacheKey);
}
