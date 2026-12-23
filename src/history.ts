// Reading history: what was opened, how far it was read, and for how long.
// Stored locally in IndexedDB, keyed by document id so re-reads merge.

import { all, clearStore, del, get, put, STORES } from './db.ts';
import type { Doc, HistoryEntry } from './types.ts';

const FINISHED_AT = 0.92;

export async function touch(doc: Doc, source?: string): Promise<HistoryEntry> {
  const existing = await get<HistoryEntry>(STORES.history, doc.id);
  const now = Date.now();
  const entry: HistoryEntry = existing
    ? { ...existing, lastAt: now, title: doc.title || existing.title, source: source || existing.source }
    : {
        id: doc.id,
        kind: doc.kind,
        title: doc.title,
        source,
        url: doc.url,
        lang: doc.lang,
        firstAt: now,
        lastAt: now,
        progress: 0,
        wordCount: doc.wordCount,
        readMs: 0,
        finished: false,
      };
  await put(STORES.history, entry);
  return entry;
}

export async function saveProgress(
  docId: string,
  progress: number,
  opts: { readMsDelta?: number; finished?: boolean } = {},
): Promise<void> {
  const existing = await get<HistoryEntry>(STORES.history, docId);
  if (!existing) return;
  const clamped = Math.max(0, Math.min(1, progress));
  const readMs = existing.readMs + Math.max(0, Math.round(opts.readMsDelta ?? 0));
  const finished = opts.finished ?? existing.finished ?? clamped >= FINISHED_AT;
  const next: HistoryEntry = {
    ...existing,
    lastAt: Date.now(),
    progress: Math.max(existing.progress, clamped),
    readMs,
    finished: finished || clamped >= FINISHED_AT,
  };
  if (
    next.progress !== existing.progress ||
    next.readMs !== existing.readMs ||
    next.finished !== existing.finished
  ) {
    await put(STORES.history, next);
  }
}

export async function list(limit = 300): Promise<HistoryEntry[]> {
  const rows = await all<HistoryEntry>(STORES.history);
  return rows.sort((a, b) => b.lastAt - a.lastAt).slice(0, limit);
}

export async function forDoc(docId: string): Promise<HistoryEntry | undefined> {
  return get<HistoryEntry>(STORES.history, docId);
}

/** Most recently read chapter of a book, for resuming. */
export async function latestForBook(bookId: string): Promise<{ chapter: number; progress: number } | null> {
  const rows = await all<HistoryEntry>(STORES.history);
  const prefix = `c:${bookId}:`;
  let best: HistoryEntry | null = null;
  for (const row of rows) {
    if (!row.id.startsWith(prefix)) continue;
    if (!best || row.lastAt > best.lastAt) best = row;
  }
  if (!best) return null;
  const chapter = Number(best.id.slice(prefix.length));
  return { chapter: Number.isFinite(chapter) ? chapter : 0, progress: best.progress };
}

/** Remove one entry from the reading history. */
export async function forget(id: string): Promise<void> {
  await del(STORES.history, id);
}

export async function clear(): Promise<void> {
  await clearStore(STORES.history);
}

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return '<1 min';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

export function formatDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

export function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  return formatDate(ts);
}
