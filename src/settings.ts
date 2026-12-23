import { get, put, STORES } from './db.ts';

export type Settings = {
  /** Raw passthrough proxies ("{url}" is replaced with the encoded target). */
  proxies: string[];
  /** Reader proxies that return clean text/markdown when a page blocks the raw ones. */
  readerProxies: string[];
  /** The proxy that last worked, tried first next time. */
  preferredProxy: string;
  trSrc: string;
  trDst: string;
  autoTranslate: boolean;
  fontSize: number;
  lineWidth: number;
  theme: 'system' | 'light' | 'dark';
  serif: boolean;
  refreshMinutes: number;
  markReadOnOpen: boolean;
  ttsRate: number;
  ttsVoice: string;
};

export const DEFAULT_PROXIES = [
  'https://api.allorigins.win/raw?url={url}',
  'https://corsproxy.io/?url={url}',
  'https://api.codetabs.com/v1/proxy?quest={url}',
];

export const DEFAULT_READER_PROXIES = ['https://r.jina.ai/{url}'];

export const DEFAULTS: Settings = {
  proxies: DEFAULT_PROXIES,
  readerProxies: DEFAULT_READER_PROXIES,
  preferredProxy: '',
  trSrc: '',
  trDst: 'en',
  autoTranslate: false,
  fontSize: 19,
  lineWidth: 34,
  theme: 'system',
  serif: true,
  refreshMinutes: 30,
  markReadOnOpen: true,
  ttsRate: 1,
  ttsVoice: '',
};

let cache: Settings | null = null;
const listeners = new Set<(s: Settings) => void>();

export async function settings(): Promise<Settings> {
  if (cache) return cache;
  const row = await get<{ k: string; v: Partial<Settings> }>(STORES.kv, 'settings');
  cache = { ...DEFAULTS, ...(row?.v ?? {}) };
  return cache;
}

export function cachedSettings(): Settings {
  return cache ?? DEFAULTS;
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await settings()), ...patch };
  cache = next;
  await put(STORES.kv, { k: 'settings', v: next });
  for (const fn of listeners) fn(next);
  return next;
}

export function onSettings(fn: (s: Settings) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
