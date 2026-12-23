// Fetching third party content from a static page.
//
// GitHub Pages cannot proxy anything, so cross-origin reads are attempted
// directly first (works for CORS-enabled feeds and same-origin tests) and then
// through a chain of user-configurable public proxies. The proxy that worked is
// remembered so later requests skip the failing ones.

import { settings, updateSettings } from './settings.ts';

export class FetchError extends Error {
  attempts: { via: string; error: string }[];
  constructor(url: string, attempts: { via: string; error: string }[]) {
    super(`Could not fetch ${url}. Tried ${attempts.length} route(s).`);
    this.name = 'FetchError';
    this.attempts = attempts;
  }
}

export type Fetched = {
  url: string;
  finalUrl: string;
  text: string;
  contentType: string;
  via: string;
};

const TIMEOUT_MS = 25_000;

async function timedFetch(url: string, init?: RequestInit): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, redirect: 'follow', credentials: 'omit' });
  } finally {
    clearTimeout(timer);
  }
}

function expandTemplate(template: string, url: string): string {
  return template.replace(/\{rawurl\}/g, url).replace(/\{url\}/g, encodeURIComponent(url));
}

function proxyName(template: string): string {
  try {
    return new URL(template.replace(/\{url\}|\{rawurl\}/g, 'https://example.com')).host;
  } catch {
    return template;
  }
}

/**
 * Fetch a URL as text. Order: direct, remembered proxy, configured proxies,
 * then configured reader proxies (only useful for HTML pages).
 */
export async function fetchText(url: string, opts: { reader?: boolean } = {}): Promise<Fetched> {
  const s = await settings();
  const attempts: { via: string; error: string }[] = [];

  // 1. Direct request.
  try {
    const res = await timedFetch(url, { headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html, */*' } });
    if (res.ok) {
      const text = await res.text();
      if (text.length > 0) {
        return {
          url,
          finalUrl: res.url || url,
          text,
          contentType: res.headers.get('content-type') ?? '',
          via: 'direct',
        };
      }
      attempts.push({ via: 'direct', error: 'empty response' });
    } else {
      attempts.push({ via: 'direct', error: `HTTP ${res.status}` });
    }
  } catch (err) {
    attempts.push({ via: 'direct', error: String((err as Error).message ?? err) });
  }

  const templates = dedupe([
    s.preferredProxy,
    ...s.proxies,
    ...(opts.reader ? s.readerProxies : []),
  ]).filter(Boolean);

  for (const template of templates) {
    const via = proxyName(template);
    const target = expandTemplate(template, url);
    try {
      const res = await timedFetch(target, { headers: { accept: '*/*' } });
      if (!res.ok) {
        attempts.push({ via, error: `HTTP ${res.status}` });
        continue;
      }
      const text = await res.text();
      if (!text.trim()) {
        attempts.push({ via, error: 'empty response' });
        continue;
      }
      if (s.preferredProxy !== template) await updateSettings({ preferredProxy: template });
      return {
        url,
        finalUrl: url,
        text,
        contentType: res.headers.get('content-type') ?? '',
        via,
      };
    } catch (err) {
      attempts.push({ via, error: String((err as Error).message ?? err) });
    }
  }

  throw new FetchError(url, attempts);
}

function dedupe(list: string[]): string[] {
  const out: string[] = [];
  for (const v of list) if (v && !out.includes(v)) out.push(v);
  return out;
}

/** Resolve a possibly relative URL against a base, returning '' when invalid. */
export function absoluteUrl(href: string, base?: string): string {
  try {
    return new URL(href, base || undefined).toString();
  } catch {
    return '';
  }
}

