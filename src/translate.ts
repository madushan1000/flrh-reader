// Local machine translation.
//
// The translator runs in a worker built on Mozilla's bergamot-translator WASM
// (vendored into public/bergamot by scripts/sync-bergamot.mjs) and uses the
// translation models Mozilla publishes through Remote Settings. Nothing is sent
// off the device: only the model files are downloaded, and only once.

import { clearStore, get, hash, put, STORES } from './db.ts';
import {
  loadRegistry,
  routePairs,
  type ModelBundle,
  type ModelFile,
  type ModelRegistry,
} from './models.ts';

export type TrStage = 'registry' | 'download' | 'translate';

export type ProgressFn = (info: {
  stage: TrStage;
  pair?: string;
  loaded?: number;
  total?: number;
}) => void;

type Pending = { resolve: (value: unknown) => void; reject: (err: Error) => void };

const WORKER_SCRIPT = 'bergamot/translator-worker.js';

class Translator {
  private worker: Worker | null = null;
  private booting: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private loadedPairs = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private registryCache: ModelRegistry | null = null;

  registry(): ModelRegistry | null {
    return this.registryCache;
  }

  isReady(): boolean {
    return this.worker !== null;
  }

  /** Load the model list without starting the worker (for language pickers). */
  async warmRegistry(): Promise<Map<string, Set<string>>> {
    if (!this.registryCache) this.registryCache = await loadRegistry();
    return this.pairs();
  }

  /** Language pairs offered by Mozilla's model collection. */
  pairs(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const bundle of this.registryCache?.bundles.values() ?? []) {
      if (!out.has(bundle.from)) out.set(bundle.from, new Set());
      out.get(bundle.from)!.add(bundle.to);
    }
    return out;
  }

  async boot(onProgress?: ProgressFn): Promise<void> {
    if (this.booting) return this.booting;
    this.booting = this.start(onProgress).catch((err: Error) => {
      this.booting = null;
      this.shutdown();
      throw err;
    });
    return this.booting;
  }

  private async start(onProgress?: ProgressFn): Promise<void> {
    if (!this.registryCache) {
      onProgress?.({ stage: 'registry' });
      this.registryCache = await loadRegistry();
    }
    if (this.worker) return;

    const url = new URL(WORKER_SCRIPT, document.baseURI).toString();
    const worker = new Worker(url);
    this.worker = worker;
    worker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof data?.id !== 'number') return;
      const pending = this.pending.get(data.id);
      if (!pending) return;
      this.pending.delete(data.id);
      if (data.error) pending.reject(new Error(data.error.message ?? 'translation failed'));
      else pending.resolve(data.result);
    });
    worker.addEventListener('error', (event: ErrorEvent) => {
      const err = new Error(event.message || 'translator worker crashed');
      for (const [, pending] of this.pending) pending.reject(err);
      this.pending.clear();
      this.shutdown();
    });

    await this.call('initialize', {});
  }

  private call(name: string, ...args: unknown[]): Promise<unknown> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('translator worker is not running'));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ id, name, args });
    });
  }

  private async ensureBundle(bundle: ModelBundle, onProgress?: ProgressFn): Promise<void> {
    const key = `${bundle.from}>${bundle.to}`;
    if (this.loadedPairs.has(key)) return;

    const files: ModelFile[] = [bundle.model, bundle.lex, ...bundle.vocabs];
    if (bundle.qualityModel) files.push(bundle.qualityModel);
    const total = files.reduce((sum, f) => sum + f.size, 0);
    let loaded = 0;

    const fetchOne = async (file: ModelFile): Promise<ArrayBuffer> => {
      const buffer = await download(file.url, file.size, (bytes) => {
        onProgress?.({ stage: 'download', pair: key, loaded: loaded + bytes, total });
      });
      loaded += buffer.byteLength;
      onProgress?.({ stage: 'download', pair: key, loaded, total });
      return buffer;
    };

    onProgress?.({ stage: 'download', pair: key, loaded: 0, total });
    const [model, shortlist, ...rest] = await Promise.all(files.map(fetchOne));
    const vocabs = rest.slice(0, bundle.vocabs.length);
    const qualityModel = bundle.qualityModel ? rest[rest.length - 1] : undefined;

    await this.call(
      'loadTranslationModel',
      { from: bundle.from, to: bundle.to },
      { model, shortlist, vocabs, ...(qualityModel ? { qualityModel } : {}) },
    );
    this.loadedPairs.add(key);
  }

  async translate(src: string, dst: string, text: string, onProgress?: ProgressFn): Promise<string> {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    if (!src || !dst || src === dst) return clean;

    const key = hash(`${src}|${dst}|${clean}`);
    const cached = await get<{ k: string; v: string }>(STORES.tr, key);
    if (cached) return cached.v;

    await this.boot(onProgress);
    if (!this.registryCache) throw new Error('model registry unavailable');

    const route = routePairs(this.registryCache, src, dst);
    if (!route) throw new Error(`No Mozilla model available for ${src} to ${dst}.`);

    for (const bundle of route) await this.ensureBundle(bundle, onProgress);

    onProgress?.({ stage: 'translate', pair: `${src}>${dst}` });
    const run = this.queue.then(() =>
      this.call('translate', {
        models: route.map((b) => ({ from: b.from, to: b.to })),
        texts: [{ text: clean, html: false, qualityScores: false }],
      }),
    );
    this.queue = run.catch(() => undefined);
    const result = (await run) as { target: { text: string } }[];

    const out = result?.[0]?.target?.text ?? '';
    await put(STORES.tr, { k: key, v: out, at: Date.now() });
    return out;
  }

  shutdown(): void {
    this.worker?.terminate();
    this.worker = null;
    this.loadedPairs.clear();
    this.pending.clear();
  }
}

async function download(
  url: string,
  expectedSize: number,
  onProgress?: (bytes: number) => void,
): Promise<ArrayBuffer> {
  const res = await fetch(url, { cache: 'force-cache' });
  if (!res.ok) throw new Error(`model download failed: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || expectedSize;
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    onProgress?.(buffer.byteLength);
    return buffer;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      onProgress?.(received);
    }
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (total && received !== total) {
    // Do not corrupt the model silently.
    throw new Error(`model download truncated (${received}/${total} bytes)`);
  }
  return out.buffer;
}

export const translator = new Translator();

export function splitSentences(text: string, lang?: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const seg = new Intl.Segmenter(lang || undefined, { granularity: 'sentence' });
    return Array.from(seg.segment(clean), (s) => s.segment)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return clean.match(/[^.!?\u2026]+[.!?\u2026]+[\s]*|[^.!?\u2026]+$/g) ?? [clean];
}

/** Split a paragraph into pieces the translator handles comfortably. */
export function chunkParagraph(text: string, max = 900): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let current = '';
  for (const sentence of splitSentences(text)) {
    if (current && current.length + sentence.length > max) {
      chunks.push(current.trim());
      current = '';
    }
    current += ` ${sentence}`;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.length ? chunks : [text];
}

/** Translate a paragraph, chunking long ones and joining the result. */
export async function translateParagraph(
  text: string,
  src: string,
  dst: string,
  onProgress?: ProgressFn,
): Promise<string> {
  if (!src) throw new Error('Source language is unknown for this document.');
  const out: string[] = [];
  for (const part of chunkParagraph(text)) {
    out.push(await translator.translate(src, dst, part, onProgress));
  }
  return out.join(' ');
}

export async function clearTranslationCache(): Promise<void> {
  await clearStore(STORES.tr);
}
