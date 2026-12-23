// Settings: appearance, reading, speech, translation, network, data.

import { all, clearStore, STORES } from '../db.ts';
import { clear as clearHistory } from '../history.ts';
import { loadRegistry } from '../models.ts';
import { DEFAULT_PROXIES, DEFAULT_READER_PROXIES, settings, updateSettings } from '../settings.ts';
import { clearTranslationCache, translator } from '../translate.ts';
import type { Book, Doc, Feed, HistoryEntry, Item } from '../types.ts';
import { h, notify } from '../ui/dom.ts';
import { viewHead } from './shared.ts';
import type { Ctx } from '../app.ts';

const LANG_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

function langLabel(code: string): string {
  if (!code) return 'unknown';
  try {
    return LANG_NAMES?.of(code) ?? code;
  } catch {
    return code;
  }
}

export async function renderSettings(ctx: Ctx): Promise<void> {
  const s = await settings();
  const view = h('div', { class: 'view' });
  view.appendChild(viewHead('Settings'));

  const save = async (patch: Parameters<typeof updateSettings>[0]): Promise<void> => {
    await updateSettings(patch);
    ctx.applyAppearance();
  };

  // ---- appearance -----------------------------------------------------------
  view.appendChild(
    section(
      'Appearance',
      row(
        'Theme',
        (() => {
          const el = select(['system', 'light', 'dark'], s.theme, (v) => save({ theme: v as 'system' }));
          el.id = 'theme-select';
          return el;
        })(),
      ),
      row(
        'Text size',
        range(
          16,
          26,
          1,
          s.fontSize,
          (v) => {
            document.documentElement.style.setProperty('--read-size', `${v}px`);
            void save({ fontSize: v });
          },
          'font-size',
        ),
      ),
      row(
        'Line width',
        range(
          26,
          60,
          2,
          s.lineWidth,
          (v) => {
            document.documentElement.style.setProperty('--measure', `${v}rem`);
            void save({ lineWidth: v });
          },
          'line-width',
        ),
      ),
      row(
        'Serif text',
        checkbox(s.serif, (v) => save({ serif: v })),
      ),
    ),
  );

  // ---- reading --------------------------------------------------------------
  view.appendChild(
    section(
      'Reading',
      row('Mark read when opened', checkbox(s.markReadOnOpen, (v) => save({ markReadOnOpen: v }))),
      row(
        'Refresh feeds every',
        select(
          ['5', '15', '30', '60', '180', '720'],
          String(s.refreshMinutes),
          (v) => save({ refreshMinutes: Number(v) }),
          (v) => `${v} min`,
        ),
      ),
    ),
  );

  // ---- speech ---------------------------------------------------------------
  const allVoices = typeof speechSynthesis !== 'undefined' ? speechSynthesis.getVoices() : [];
  const voices = allVoices
    .slice()
    .sort((a, b) => a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name))
    .slice(0, 300);
  const voiceSelect = h('select', { id: 'voice-select' });
  voiceSelect.appendChild(h('option', { value: '' }, 'automatic (match the language)'));
  for (const voice of voices) {
    voiceSelect.appendChild(h('option', { value: voice.voiceURI }, `${voice.name} — ${voice.lang}`));
  }
  voiceSelect.value = s.ttsVoice;
  voiceSelect.addEventListener('change', () => void save({ ttsVoice: voiceSelect.value }));

  view.appendChild(
    section(
      'Speech',
      row(
        'Rate',
        range(0.6, 1.8, 0.1, s.ttsRate, (v) => save({ ttsRate: v }), 'tts-rate'),
      ),
      row('Voice', voiceSelect),
      h(
        'p',
        { class: 'hint' },
        allVoices.length
          ? `${allVoices.length} system voices available${voices.length < allVoices.length ? ` (showing ${voices.length})` : ''}. Speech always reads the document in its own language.`
          : 'No speech voices are installed yet. The Web Speech API exposes your system voices; install one in your OS to hear anything.',
      ),
    ),
  );

  // ---- translation ----------------------------------------------------------
  const trStatus = h('span', { class: 'status-line', id: 'tr-status' }, '');
  const srcSelect = h('select', { id: 'tr-src' });
  const dstSelect = h('select', { id: 'tr-dst' });
  const fillLangs = (pairs: Map<string, Set<string>>): void => {
    const sources = [...pairs.keys()].sort();
    srcSelect.replaceChildren(h('option', { value: '' }, 'auto-detect'));
    for (const code of sources) srcSelect.appendChild(h('option', { value: code }, langLabel(code)));
    srcSelect.value = s.trSrc;
    const targets = new Set<string>();
    for (const set of pairs.values()) for (const code of set) targets.add(code);
    const sorted = [...targets].sort();
    dstSelect.replaceChildren();
    for (const code of sorted) dstSelect.appendChild(h('option', { value: code }, langLabel(code)));
    if (!sorted.includes(s.trDst)) dstSelect.appendChild(h('option', { value: s.trDst }, langLabel(s.trDst)));
    dstSelect.value = s.trDst;
  };
  if (translator.registry()) {
    fillLangs(translator.pairs());
    trStatus.textContent = 'models: Mozilla Remote Settings, loaded';
  } else {
    const placeholder = h('option', { value: '' }, 'load language list…');
    srcSelect.appendChild(placeholder);
    dstSelect.appendChild(h('option', { value: s.trDst }, langLabel(s.trDst)));
  }

  srcSelect.addEventListener('change', () => void save({ trSrc: srcSelect.value }));
  dstSelect.addEventListener('change', () => void save({ trDst: dstSelect.value }));

  const loadModels = h('button', { type: 'button', id: 'tr-load' }, 'load model list');
  loadModels.addEventListener('click', async () => {
    loadModels.disabled = true;
    trStatus.textContent = 'contacting firefox.settings.services.mozilla.com…';
    try {
      const registry = await loadRegistry(true);
      translator.pairs();
      trStatus.textContent = `${registry.bundles.size} language pairs available from Mozilla`;
      const pairs = new Map<string, Set<string>>();
      for (const bundle of registry.bundles.values()) {
        if (!pairs.has(bundle.from)) pairs.set(bundle.from, new Set());
        pairs.get(bundle.from)!.add(bundle.to);
      }
      fillLangs(pairs);
    } catch (err) {
      trStatus.textContent = `Could not load models: ${(err as Error).message}`;
    } finally {
      loadModels.disabled = false;
    }
  });

  const clearTr = h('button', { type: 'button' }, 'clear translation cache');
  clearTr.addEventListener('click', async () => {
    await clearTranslationCache();
    notify('Translation cache cleared');
  });

  view.appendChild(
    section(
      'Translation',
      row('Source language', srcSelect),
      row('Target language', dstSelect),
      row('Translate automatically', checkbox(s.autoTranslate, (v) => save({ autoTranslate: v }))),
      row('Models', h('div', { class: 'control' }, loadModels, clearTr)),
      trStatus,
      h(
        'p',
        { class: 'hint' },
        'Languages can also be changed in the reader itself; these values are the defaults. Translations run locally with Mozilla’s bergamot-translator WASM. Model files come straight from Mozilla’s translation model service (the same collection Firefox uses) and are cached by the browser. Nothing you read is uploaded.',
      ),
    ),
  );

  // ---- network --------------------------------------------------------------
  const proxyArea = h('textarea', { rows: 4, id: 'proxy-list', spellcheck: false });
  proxyArea.value = s.proxies.join('\n');
  proxyArea.addEventListener('change', () => {
    const lines = proxyArea.value
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    void save({ proxies: lines, preferredProxy: '' });
    notify('Proxy list saved');
  });

  const readerArea = h('textarea', { rows: 2, id: 'reader-proxy-list', spellcheck: false });
  readerArea.value = s.readerProxies.join('\n');
  readerArea.addEventListener('change', () => {
    const lines = readerArea.value
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    void save({ readerProxies: lines, preferredProxy: '' });
    notify('Reader proxy list saved');
  });

  const resetProxies = h('button', { type: 'button' }, 'restore defaults');
  resetProxies.addEventListener('click', async () => {
    proxyArea.value = DEFAULT_PROXIES.join('\n');
    readerArea.value = DEFAULT_READER_PROXIES.join('\n');
    await save({ proxies: DEFAULT_PROXIES, readerProxies: DEFAULT_READER_PROXIES, preferredProxy: '' });
    notify('Proxies reset');
  });

  view.appendChild(
    section(
      'Network',
      h(
        'p',
        { class: 'hint' },
        'A static page cannot read other sites directly, so feeds and pages are fetched either directly (when the site allows it) or through a proxy. One URL per line; {url} is replaced with the target address.',
      ),
      row('Feed and page proxies', proxyArea),
      row('Reader proxies (clean text)', readerArea),
      row('', resetProxies),
      s.preferredProxy ? h('p', { class: 'hint' }, `Last working proxy: ${s.preferredProxy}`) : null,
    ),
  );

  // ---- data -----------------------------------------------------------------
  const [feeds, items, docs, books, history] = await Promise.all([
    all<Feed>(STORES.feeds),
    all<Item>(STORES.items),
    all<Doc>(STORES.docs),
    all<Book>(STORES.books),
    all<HistoryEntry>(STORES.history),
  ]);
  const usage = await storageUsage();

  const wipe = h('button', { type: 'button', id: 'wipe-all' }, 'delete everything');
  wipe.addEventListener('click', async () => {
    if (!confirm('Delete all feeds, articles, books, history and settings from this browser?')) return;
    for (const name of [STORES.feeds, STORES.items, STORES.docs, STORES.books, STORES.history, STORES.kv, STORES.tr]) {
      await clearStore(name);
    }
    localStorage.clear();
    notify('Everything deleted');
    location.hash = '#/';
    location.reload();
  });

  const clearHist = h('button', { type: 'button' }, 'clear history only');
  clearHist.addEventListener('click', async () => {
    await clearHistory();
    notify('History cleared');
    await ctx.rerender();
  });

  view.appendChild(
    section(
      'Data',
      h(
        'p',
        { class: 'hint' },
        `${feeds.length} feeds · ${items.length} items · ${docs.length} saved documents · ${books.length} books · ${history.length} history entries · ${usage}`,
      ),
      row('', h('div', { class: 'control' }, clearHist, wipe)),
    ),
  );

  // ---- shortcuts ------------------------------------------------------------
  view.appendChild(
    section(
      'Keys',
      h('p', { class: 'hint' }, 'Lists: j / k move, Enter opens. Anywhere: Esc goes back. In the reader: t translates, s speaks, o opens the original. Mouse: click a word, drag to select, middle click to clear a translation.'),
    ),
  );

  ctx.main.appendChild(view);
}

function section(title: string, ...children: (Node | null)[]): HTMLElement {
  const box = h('section', { class: 'section' }, h('h2', null, title));
  const grid = h('div', { class: 'form-grid' });
  for (const child of children) if (child) grid.appendChild(child);
  box.appendChild(grid);
  return box;
}

function row(label: string, control: Node): HTMLElement {
  const wrap = h('div', { class: 'control' });
  wrap.appendChild(control);
  return h('div', { style: 'display:contents' }, h('label', null, label), wrap);
}

function select(
  values: string[],
  current: string,
  onChange: (value: string) => void,
  label: (value: string) => string = (v) => v,
): HTMLSelectElement {
  const el = h('select');
  for (const value of values) el.appendChild(h('option', { value }, label(value)));
  el.value = current;
  el.addEventListener('change', () => onChange(el.value));
  return el;
}

function range(
  min: number,
  max: number,
  step: number,
  current: number,
  onChange: (v: number) => void,
  id?: string,
): HTMLElement {
  const input = h('input', { type: 'range', min, max, step, value: String(current), ...(id ? { id } : {}) });
  const out = h('span', { class: 'small muted' }, String(current));
  input.addEventListener('input', () => {
    out.textContent = input.value;
    onChange(Number(input.value));
  });
  return h('div', { class: 'control' }, input, out);
}

function checkbox(current: boolean, onChange: (v: boolean) => void): HTMLElement {
  const input = h('input', { type: 'checkbox' });
  input.checked = current;
  input.addEventListener('change', () => onChange(input.checked));
  return input;
}

async function storageUsage(): Promise<string> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (!estimate?.usage) return '';
    const mb = estimate.usage / 1024 / 1024;
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB used`;
  } catch {
    return '';
  }
}
