// The reading view: feed items, arbitrary web pages (Firefox-reader-mode style
// extraction) and EPUB chapters share one renderer.

import { detectLang } from '../extract.ts';
import { forgetArchive, resolveArchiveAssets } from '../epub.ts';
import { formatDate, forDoc, saveProgress, touch } from '../history.ts';
import { WordTranslator } from '../reading/words.ts';
import { settings, updateSettings } from '../settings.ts';
import {
  chapterDocId,
  fetchPageDoc,
  getBook,
  getDoc,
  getItem,
  listFeeds,
  openItemDoc,
  setItemStatus,
} from '../store.ts';
import { translateParagraph, translator, type ProgressFn } from '../translate.ts';
import { Speaker, voicesForLang } from '../tts.ts';
import type { Book, Doc, Item } from '../types.ts';
import { h, notify, on } from '../ui/dom.ts';
import type { Ctx } from '../app.ts';

export type ReaderTarget =
  | { kind: 'item'; id: string }
  | { kind: 'web'; url: string }
  | { kind: 'chapter'; bookId: string; index: number };

const LANG_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' });
  } catch {
    return null;
  }
})();

function langLabel(code: string): string {
  if (!code) return 'auto';
  try {
    const name = LANG_NAMES?.of(code);
    return name ? name : code;
  } catch {
    return code;
  }
}

export async function renderReader(ctx: Ctx, target: ReaderTarget): Promise<void> {
  ctx.setReading(true);
  const prefs = await settings();

  const progressBar = h('div', { class: 'reader-progress', id: 'read-progress' });
  document.body.appendChild(progressBar);
  ctx.onDispose(() => progressBar.remove());

  const shell = h('div');
  ctx.main.appendChild(shell);

  const bar = h('div', { class: 'reader-bar', id: 'reader-bar' });
  bar.appendChild(h('a', { class: 'back', href: backHref(target), id: 'reader-back' }, '← back'));
  bar.appendChild(h('span', { class: 'spacer' }));
  const actions = h('div', { class: 'actions' });
  bar.appendChild(actions);
  shell.appendChild(bar);

  const placeholder = h('div', { class: 'view' }, h('p', { class: 'empty' }, 'loading…'));
  shell.appendChild(placeholder);

  let doc: Doc;
  let item: Item | undefined;
  let book: Book | undefined;
  let source = '';

  try {
    if (target.kind === 'item') {
      item = await getItem(target.id);
      if (!item) throw new Error('This item is no longer saved.');
      const feeds = await listFeeds();
      source = feeds.find((f) => f.id === item!.feedId)?.title ?? '';
      doc = await openItemDoc(item);
      if (prefs.markReadOnOpen && item.status === 'new') {
        await setItemStatus(item, 'read');
        void ctx.refreshChrome();
      }
    } else if (target.kind === 'web') {
      source = new URL(target.url).host.replace(/^www\./, '');
      doc = await fetchPageDoc(target.url);
    } else {
      book = await getBook(target.bookId);
      if (!book) throw new Error('This book is no longer in the library.');
      const chapter = await getDoc(chapterDocId(target.bookId, target.index));
      if (!chapter) throw new Error('Chapter not found.');
      doc = chapter;
      source = book.title;
    }
  } catch (err) {
    placeholder.replaceChildren(
      h('p', { class: 'empty' }, `Could not open this document: ${(err as Error).message}`),
      h(
        'p',
        { class: 'hint' },
        'If this is a web page, it may be blocking the request. Try a different proxy in Settings.',
      ),
    );
    return;
  }

  placeholder.remove();

  const article = h('article', {
    class: 'doc',
    dataset: { docId: doc.id, lang: doc.lang || '' },
  });
  if (doc.lang) article.setAttribute('lang', doc.lang);

  article.appendChild(
    h(
      'header',
      { class: 'doc-head' },
      h('h1', null, doc.title),
      h(
        'div',
        { class: 'byline' },
        doc.byline ? h('span', null, doc.byline) : null,
        doc.siteName ? h('span', null, doc.siteName) : null,
        doc.publishedAt ? h('span', null, formatDate(doc.publishedAt)) : null,
        doc.wordCount ? h('span', null, `${doc.wordCount} words`) : null,
      ),
    ),
  );

  const body = h('div', { class: 'doc-body' });
  body.innerHTML = doc.html;
  // EPUB chapters repeat their title as a heading; the header already shows it.
  const firstHeading = body.querySelector('h1, h2');
  if (firstHeading && (firstHeading.textContent ?? '').trim().toLowerCase() === doc.title.trim().toLowerCase()) {
    firstHeading.remove();
  }
  article.appendChild(body);
  shell.appendChild(article);

  if (book) await wireBookAssets(book, body);

  const chapterNav = book
    ? buildChapterNav(book, target as { kind: 'chapter'; bookId: string; index: number })
    : null;
  if (chapterNav) shell.appendChild(chapterNav);

  // ---- languages ------------------------------------------------------------

  let trSource = doc.lang || prefs.trSrc || detectLang(doc.text);
  let trTarget = prefs.trDst || 'en';

  const status = h('span', { class: 'small muted', id: 'reader-status' });
  let statusTimer: number | null = null;
  function setStatus(text: string, ms = 0): void {
    status.textContent = text;
    if (statusTimer !== null) clearTimeout(statusTimer);
    if (ms > 0) statusTimer = window.setTimeout(() => (status.textContent = ''), ms);
  }
  ctx.onDispose(() => {
    if (statusTimer !== null) clearTimeout(statusTimer);
  });

  const progressReporter = (): ProgressFn => (info) => {
    if (info.stage === 'download' && info.total) {
      const pct = Math.round(((info.loaded ?? 0) / info.total) * 100);
      setStatus(`downloading ${info.pair ?? 'model'} ${pct}%`);
    } else if (info.stage === 'registry') {
      setStatus('loading model list…');
    } else if (info.stage === 'translate') {
      setStatus('translating…');
    }
  };

  const sourceSelect = h('select', { id: 'tr-source', title: 'Language of this text' });
  const targetSelect = h('select', { id: 'tr-target', title: 'Translate into' });

  const fillLanguageOptions = (): void => {
    const pairs = translator.pairs();
    const sources = new Set<string>([...pairs.keys()]);
    if (trSource) sources.add(trSource);
    const targets = new Set<string>(['en']);
    for (const set of pairs.values()) for (const code of set) targets.add(code);
    if (trTarget) targets.add(trTarget);

    const sourceList = Array.from(sources).filter(Boolean).sort();
    const targetList = Array.from(targets).filter(Boolean).sort();

    sourceSelect.replaceChildren(h('option', { value: '' }, 'lang: auto'));
    for (const code of sourceList) {
      sourceSelect.appendChild(h('option', { value: code }, langLabel(code)));
    }
    sourceSelect.value = trSource;

    targetSelect.replaceChildren();
    for (const code of targetList) {
      targetSelect.appendChild(h('option', { value: code }, langLabel(code)));
    }
    targetSelect.value = trTarget;
  };
  fillLanguageOptions();

  // The model list is 400 kB of JSON from Mozilla; fetch it in the background so
  // the pickers fill in without blocking the article.
  void translator
    .warmRegistry()
    .then(() => fillLanguageOptions())
    .catch(() => undefined);

  // ---- translation ----------------------------------------------------------

  let translatingAll = false;

  const words = new WordTranslator({
    container: body,
    scroller: ctx.scroller,
    translate: async (text) => {
      if (!trSource) throw new Error('Pick the language of this text first.');
      if (trSource === trTarget) throw new Error('Source and target language are the same.');
      try {
        return await translateParagraph(text, trSource, trTarget, progressReporter());
      } finally {
        // translate-all keeps its own progress text until the loop ends.
        if (!translatingAll) setStatus('');
      }
    },
    onError: (err) => notify(err.message, 'error', 6000),
  });
  words.attach();
  ctx.onDispose(() => words.detach());

  const retranslate = (): void => {
    if (words.translationCount > 0) void words.retranslate();
  };

  sourceSelect.addEventListener('change', () => {
    trSource = sourceSelect.value;
    void updateSettings({ trSrc: trSource });
    fillVoiceOptions();
    void speaker.setLanguage(trSource || 'en');
    retranslate();
  });

  targetSelect.addEventListener('change', () => {
    trTarget = targetSelect.value;
    void updateSettings({ trDst: trTarget });
    retranslate();
  });

  const translateButton = h(
    'button',
    { type: 'button', id: 'btn-translate', title: 'Translate the whole text' },
    'translate',
  );
  const runTranslateAll = async (): Promise<void> => {
    if (!trSource) {
      notify('Pick the language of this text first.', 'error', 6000);
      return;
    }
    if (trSource === trTarget) {
      notify('Source and target language are the same.', 'error');
      return;
    }
    translatingAll = true;
    translateButton.classList.add('active');
    setStatus('translating…');
    try {
      await words.translateAll((done, total) => setStatus(`translating ${done}/${total}`));
      setStatus('translation done', 2500);
    } catch (err) {
      notify((err as Error).message, 'error', 6000);
      setStatus('');
    } finally {
      translatingAll = false;
      translateButton.classList.remove('active');
    }
  };

  translateButton.addEventListener('click', () => {
    if (translatingAll) {
      translatingAll = false;
      setStatus('translation stopped', 2000);
      return;
    }
    void runTranslateAll();
  });

  const clearButton = h(
    'button',
    { type: 'button', id: 'btn-translate-clear', title: 'Remove all translations' },
    'clear',
  );
  clearButton.addEventListener('click', () => {
    words.clearAll();
    setStatus('', 0);
  });

  // ---- text to speech -------------------------------------------------------

  const speaker = new Speaker(
    body,
    { lang: trSource || 'en', rate: prefs.ttsRate, voiceUri: prefs.ttsVoice },
    (state, index, total) => {
      speakButton.textContent = state === 'speaking' ? 'pause' : state === 'paused' ? 'resume' : 'speak';
      speakButton.classList.toggle('active', state !== 'idle');
      stopButton.style.display = state === 'idle' ? 'none' : '';
      if (state !== 'idle' && total > 0) setStatus(`speaking ${index + 1}/${total}`);
      else setStatus('');
    },
  );
  ctx.onDispose(() => speaker.stop());

  const speakButton = h(
    'button',
    { type: 'button', id: 'btn-speak', title: 'Read aloud in the original language' },
    'speak',
  );
  const stopButton = h('button', { type: 'button', id: 'btn-speak-stop', style: 'display:none' }, 'stop');

  const voiceSelect = h('select', { id: 'voice-select', title: 'Voice used for reading aloud' });

  function fillVoiceOptions(): void {
    const installed = typeof speechSynthesis !== 'undefined' ? speechSynthesis.getVoices() : [];
    const matching = trSource ? voicesForLang(installed, trSource) : installed.slice(0, 20);
    const previous = voiceSelect.value || prefs.ttsVoice;
    voiceSelect.replaceChildren(h('option', { value: '' }, 'voice: auto'));
    for (const voice of matching) {
      voiceSelect.appendChild(h('option', { value: voice.voiceURI }, `${voice.name} (${voice.lang})`));
    }
    if (previous && matching.some((v) => v.voiceURI === previous)) voiceSelect.value = previous;
    voiceSelect.disabled = matching.length === 0 && installed.length > 0;
    voiceSelect.title = matching.length
      ? `Voices for ${langLabel(trSource)}`
      : `No installed voice for ${langLabel(trSource)}`;
  }

  fillVoiceOptions();
  if (typeof speechSynthesis !== 'undefined') {
    // Voices arrive asynchronously in most browsers.
    speechSynthesis.addEventListener('voiceschanged', fillVoiceOptions, { once: false });
  }

  voiceSelect.addEventListener('change', () => {
    void updateSettings({ ttsVoice: voiceSelect.value });
    void speaker.setVoice(voiceSelect.value);
  });

  speakButton.addEventListener('click', async () => {
    if (!speaker.supported) {
      notify('This browser does not support the Web Speech API.', 'error');
      return;
    }
    if (speaker.currentState === 'speaking') {
      speaker.pause();
      return;
    }
    if (speaker.currentState === 'paused') {
      speaker.resume();
      return;
    }
    if (!trSource) {
      notify('Cannot pick a voice without a known language.', 'error');
      return;
    }
    const voices = voicesForLang(speechSynthesis.getVoices(), trSource);
    if (voices.length === 0) {
      notify(`No installed voice for "${langLabel(trSource)}". Install one in your OS speech settings.`, 'error', 6000);
    }
    try {
      await speaker.start();
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  });
  stopButton.addEventListener('click', () => speaker.stop());

  // ---- bar contents ---------------------------------------------------------

  actions.appendChild(h('span', { class: 'lang-group' }, sourceSelect, '→', targetSelect));
  actions.appendChild(translateButton);
  actions.appendChild(clearButton);
  actions.appendChild(speakButton);
  actions.appendChild(stopButton);
  actions.appendChild(voiceSelect);

  if (doc.url) {
    actions.appendChild(
      h('a', { class: 'back', href: doc.url, target: '_blank', rel: 'noopener noreferrer', id: 'btn-original' }, 'original'),
    );
  }

  if (item) {
    const archive = h('button', { type: 'button', id: 'btn-archive' }, 'archive');
    archive.addEventListener('click', async () => {
      await setItemStatus(item!, 'archived');
      void ctx.refreshChrome();
      ctx.navigate('#/');
    });
    actions.appendChild(archive);
  }

  if (target.kind === 'chapter' && book) {
    actions.appendChild(h('span', { class: 'small muted' }, `${target.index + 1}/${book.chapterCount}`));
  }

  actions.appendChild(status);

  ctx.onDispose(
    on(document, 'keydown', (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (event.key === 't') {
        event.preventDefault();
        void runTranslateAll();
      } else if (event.key === 's') {
        event.preventDefault();
        speakButton.click();
      } else if (event.key === 'o' && doc.url) {
        event.preventDefault();
        window.open(doc.url, '_blank', 'noopener');
      }
    }),
  );

  // Annotations are absolutely positioned from measured offsets, so a resize
  // needs a re-measure.
  let resizeTimer: number | null = null;
  ctx.onDispose(
    on(window, 'resize', () => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        words.refreshLayout();
      }, 150);
    }),
  );
  ctx.onDispose(() => {
    if (resizeTimer !== null) clearTimeout(resizeTimer);
  });

  // ---- history & progress ---------------------------------------------------

  const prior = await forDoc(doc.id);
  await touch(doc, source);

  let lastTick = performance.now();
  let readMs = 0;
  let saveTimer: number | null = null;

  const currentProgress = (): number => {
    const el = ctx.scroller;
    const total = el.scrollHeight - el.clientHeight;
    if (total <= 0) return 1;
    return Math.max(0, Math.min(1, el.scrollTop / total));
  };

  const flush = async (): Promise<void> => {
    const now = performance.now();
    readMs += Math.min(now - lastTick, 60_000);
    lastTick = now;
    const progress = currentProgress();
    progressBar.style.width = `${Math.round(progress * 100)}%`;
    await saveProgress(doc.id, progress, { readMsDelta: readMs });
    readMs = 0;
  };

  const scheduleSave = (): void => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      void flush();
    }, 1500);
  };

  ctx.onDispose(
    on(ctx.scroller, 'scroll', () => {
      progressBar.style.width = `${Math.round(currentProgress() * 100)}%`;
      scheduleSave();
    }),
  );
  ctx.onDispose(
    on(window, 'beforeunload', () => {
      void flush();
    }),
  );
  ctx.onDispose(() => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    void flush();
  });

  // Restore the previous position once layout settles.
  if (prior && prior.progress > 0.02 && prior.progress < 0.98) {
    const restore = (): void => {
      const total = ctx.scroller.scrollHeight - ctx.scroller.clientHeight;
      if (total > 0) ctx.scroller.scrollTop = prior.progress * total;
    };
    requestAnimationFrame(restore);
    setTimeout(restore, 250);
  }

  if (prefs.autoTranslate) void runTranslateAll();

  ctx.onDispose(() => {
    if (book) forgetArchive(book.id);
  });
}

function backHref(target: ReaderTarget): string {
  if (target.kind === 'chapter') return '#/library';
  return '#/';
}

async function wireBookAssets(book: Book, body: HTMLElement): Promise<void> {
  const nodes = Array.from(body.querySelectorAll<HTMLElement>('[data-zpath]'));
  if (nodes.length === 0) return;
  const paths = Array.from(new Set(nodes.map((el) => el.dataset.zpath ?? ''))).filter(Boolean);
  try {
    const map = await resolveArchiveAssets(book.id, book.file, paths);
    for (const el of nodes) {
      const path = el.dataset.zpath ?? '';
      const url = map.get(path);
      if (!url) continue;
      if (el.localName === 'img' || el.localName === 'source' || el.localName === 'video' || el.localName === 'audio') {
        el.setAttribute('src', url);
      } else if (el.localName === 'image') {
        el.setAttribute('href', url);
      }
      el.removeAttribute('data-zpath');
    }
  } catch {
    // Missing assets only mean a broken image; the text still reads fine.
  }
}

function buildChapterNav(
  book: Book,
  target: { kind: 'chapter'; bookId: string; index: number },
): HTMLElement {
  const nav = h('nav', { class: 'chapter-nav' });
  const prev = target.index > 0 ? book.chapters[target.index - 1] : null;
  const next = target.index < book.chapterCount - 1 ? book.chapters[target.index + 1] : null;

  nav.appendChild(
    prev
      ? h('a', { href: `#/book/${book.id}?chapter=${target.index - 1}`, id: 'chapter-prev' }, `← ${prev.title}`)
      : h('span'),
  );
  nav.appendChild(
    next
      ? h('a', { href: `#/book/${book.id}?chapter=${target.index + 1}`, id: 'chapter-next' }, `${next.title} →`)
      : h('span'),
  );
  return nav;
}
