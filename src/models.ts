// Mozilla translation models, straight from Mozilla's own Remote Settings
// service - the same collection Firefox itself downloads models from.
//
//   records:  https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records
//   files:    https://firefox-settings-attachments.cdn.mozilla.net/<attachment location>
//
// Both answer with Access-Control-Allow-Origin: *, so a static page can read
// them without any proxy. Models are the trained artefacts of
// https://github.com/mozilla/translations.

export type RemoteRecord = {
  id: string;
  name: string;
  fromLang: string;
  toLang: string;
  fileType: 'model' | 'lex' | 'vocab' | 'srcvocab' | 'trgvocab' | 'qualityModel';
  version: string;
  filter_expression?: string;
  attachment: {
    hash: string;
    size: number;
    filename: string;
    location: string;
    mimetype: string;
  };
};

export type ModelFile = { url: string; size: number; hash: string };

export type ModelBundle = {
  from: string;
  to: string;
  version: string;
  model: ModelFile;
  lex: ModelFile;
  vocabs: ModelFile[];
  qualityModel?: ModelFile;
};

export type ModelRegistry = {
  /** key: `${from}>${to}` */
  bundles: Map<string, ModelBundle>;
  fetchedAt: number;
};

export const MODELS_RECORDS_URL =
  'https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records';
const MODELS_CDN_URL = 'https://firefox-settings-attachments.cdn.mozilla.net/';

const CACHE_KEY = 'model-registry-v1';

/** Client attributes used to evaluate Remote Settings filter expressions. */
function clientEnv(): Record<string, string> {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua)
    ? 'Android'
    : /Windows/i.test(ua)
      ? 'Windows'
      : /Mac OS X|Macintosh/i.test(ua)
        ? 'Darwin'
        : /Linux|X11/i.test(ua)
          ? 'Linux'
          : 'Unknown';
  return {
    'appinfo.OS': os,
    'appinfo.version': '128.0',
    'appinfo.platform': 'gecko',
    channel: 'release',
    locale: navigator.language || 'en-US',
  };
}

/**
 * Remote Settings filter expressions are tiny boolean expressions over
 * `env.*` string comparisons, e.g.
 *   "env.appinfo.OS == 'Android' "
 *   "env.channel == 'default' || env.channel == 'nightly'"
 *   "env.appinfo.OS != 'Android' || env.channel != 'release'"
 * Only the comparison forms are supported; anything unrecognised evaluates to
 * true so a record is never dropped because of an unparsed expression.
 */
export function matchesFilter(expression: string | undefined, env: Record<string, string>): boolean {
  const expr = (expression ?? '').trim();
  if (!expr) return true;

  const orParts = expr.split('||');
  return orParts.some((orPart) => {
    const andParts = orPart.split('&&');
    return andParts.every((andPart) => {
      const m = /^\s*env\.([\w.]+)\s*(==|!=)\s*['"]([^'"]*)['"]\s*$/.exec(andPart);
      if (!m) return true;
      const [, key, op, value] = m;
      const actual = env[key];
      if (actual === undefined) return true;
      return op === '==' ? actual === value : actual !== value;
    });
  });
}

function versionParts(version: string): { numbers: number[]; prerelease: boolean } {
  const prerelease = /[a-z]/i.test(version);
  const numbers = version
    .replace(/[a-z]\d*$/i, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  return { numbers, prerelease };
}

/** Higher is newer. Stable releases sort above their alpha/beta variants. */
export function compareVersions(a: string, b: string): number {
  const va = versionParts(a);
  const vb = versionParts(b);
  for (let i = 0; i < Math.max(va.numbers.length, vb.numbers.length); i++) {
    const diff = (va.numbers[i] ?? 0) - (vb.numbers[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (va.prerelease !== vb.prerelease) return va.prerelease ? -1 : 1;
  return 0;
}

/** Build one bundle per language pair from the raw record list. */
export function buildRegistry(records: RemoteRecord[], cdn = MODELS_CDN_URL): ModelRegistry {
  const env = clientEnv();
  const accepted = records.filter((r) => matchesFilter(r.filter_expression, env));

  type Group = { version: string; files: Map<string, RemoteRecord> };
  const groups = new Map<string, Group[]>();

  const push = (pair: string, version: string, record: RemoteRecord): void => {
    const list = groups.get(pair) ?? [];
    groups.set(pair, list);
    let group = list.find((g) => g.version === version);
    if (!group) {
      group = { version, files: new Map() };
      list.push(group);
    }
    // Keep the most recently modified record per file type.
    const existing = group.files.get(record.fileType);
    if (!existing || existing.attachment.hash !== record.attachment.hash) {
      group.files.set(record.fileType, record);
    }
  };

  for (const record of accepted) {
    push(`${record.fromLang}>${record.toLang}`, record.version, record);
  }

  const toFile = (record: RemoteRecord): ModelFile => ({
    url: new URL(record.attachment.location, cdn).toString(),
    size: record.attachment.size,
    hash: record.attachment.hash,
  });

  const bundles = new Map<string, ModelBundle>();
  for (const [pair, list] of groups) {
    const candidates = [...list].sort((a, b) => compareVersions(b.version, a.version));
    for (const group of candidates) {
      const model = group.files.get('model');
      const lex = group.files.get('lex');
      const single = group.files.get('vocab');
      const src = group.files.get('srcvocab');
      const trg = group.files.get('trgvocab');
      if (!model || !lex) continue;
      if (!single && !(src && trg)) continue;
      const [from, to] = pair.split('>');
      bundles.set(pair, {
        from,
        to,
        version: group.version,
        model: toFile(model),
        lex: toFile(lex),
        vocabs: single ? [toFile(single)] : [toFile(src!), toFile(trg!)],
        ...(group.files.get('qualityModel')
          ? { qualityModel: toFile(group.files.get('qualityModel')!) }
          : {}),
      });
      break;
    }
  }

  return { bundles, fetchedAt: Date.now() };
}

/** Look up a pair, tolerating `zh` vs `zh-Hans` style tags. */
export function findBundle(registry: ModelRegistry, from: string, to: string): ModelBundle | undefined {
  const normalise = (lang: string): string[] => {
    if (lang === 'zh') return ['zh', 'zh-Hans', 'zh-Hant'];
    return [lang];
  };
  for (const f of normalise(from)) {
    for (const t of normalise(to)) {
      const direct = registry.bundles.get(`${f}>${t}`);
      if (direct) return direct;
    }
  }
  return undefined;
}

/** Router through English when a direct pair does not exist. */
export function routePairs(registry: ModelRegistry, from: string, to: string): ModelBundle[] | null {
  const direct = findBundle(registry, from, to);
  if (direct) return [direct];
  const toEnglish = findBundle(registry, from, 'en');
  const fromEnglish = findBundle(registry, 'en', to);
  if (toEnglish && fromEnglish) return [toEnglish, fromEnglish];
  return null;
}

export async function loadRegistry(force = false): Promise<ModelRegistry> {
  if (!force) {
    const cached = readCache();
    if (cached) return cached;
  }
  const res = await fetch(MODELS_RECORDS_URL, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Mozilla model records: HTTP ${res.status}`);
  const payload = (await res.json()) as { data: RemoteRecord[] };
  const registry = buildRegistry(payload.data ?? []);
  writeCache(registry);
  return registry;
}

function readCache(): ModelRegistry | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { fetchedAt: number; bundles: [string, ModelBundle][] };
    if (!parsed.fetchedAt || Date.now() - parsed.fetchedAt > 24 * 3600_000) return null;
    return { fetchedAt: parsed.fetchedAt, bundles: new Map(parsed.bundles) };
  } catch {
    return null;
  }
}

function writeCache(registry: ModelRegistry): void {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ fetchedAt: registry.fetchedAt, bundles: [...registry.bundles.entries()] }),
    );
  } catch {
    // Cache is a nicety; a full quota must not break translation.
  }
}

