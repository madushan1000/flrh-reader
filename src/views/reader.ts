// The reading view: feed items, arbitrary web pages (Firefox-reader-mode style
// extraction) and EPUB chapters share one renderer.

import { detectLang } from '../extract.ts';
import { forgetArchive, resolveArchiveAssets } from '../epub.ts';
import { formatDate, forDoc, saveProgress, touch } from '../history.ts';
import { settings } from '../settings.ts';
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
import { translateParagraph, type ProgressFn } from '../translate.ts';
import { Speaker, voicesForLang } from '../tts.ts';
import type { Book, Doc, Item } from '../types.ts';
import { h, notify, on } from '../ui/dom.ts';
import type { Ctx } from '../app.ts';

export type ReaderTarget =
  | { kind: 'item'; id: string }
  | { kind: 'web'; url: string }
  | { kind: 'chapter'; bookId: string; index: number };

const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, figcaption, td, dd';

export async function renderReader(ctx: Ctx, target: ReaderTarget): Promise<void> {
  ctx.setReading(true);
  const prefs = await settings();

  const progressBar = h('div', { class: 'reader-progress', id: 'read-progress' });
  document.body.appendChild(progressBar);
  ctx.onDispose(() => progressBar.remove());

  const shell = h('div');
  ctx.main.appendChild(shell);

  const bar = h('div', { class: 'reader-bar', id: 'reader-bar' });
  const back = h(
    'a',
    { class: 'back', href: backHref(target), id: 'reader-back' },
    '← back',
  );
  bar.appendChild(back);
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
      h('p', { class: 'hint' }, 'If this is a web page, it may be blocking the request. Try a different proxy in Settings.'),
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
  article.appendChild(body);
  shell.appendChild(article);

  if (book) await wireBookAssets(book, body);

  const chapterNav = book
    ? buildChapterNav(book, target as { kind: 'chapter'; bookId: string; index: number })
    : null;
  if (chapterNav) shell.appendChild(chapterNav);

  // ---- language, translation ------------------------------------------------

  const sourceLang = doc.lang || prefs.trSrc || detectLang(doc.text);

  const blocks = collectBlocks(body);
  for (const block of blocks) block.classList.add('translatable');

  const ensureLangs = (): boolean => {
    if (!sourceLang) {
      notify('Source language unknown. Set it in Settings → Translation.', 'error', 6000);
      return false;
    }
    if (!prefs.trDst) {
      notify('Choose a target language in Settings → Translation.', 'error');
      return false;
    }
    if (sourceLang === prefs.trDst) {
      notify('Source and target languages are the same.', 'error');
      return false;
    }
    return true;
  };

  let translating = false;

  const translationFor = (block: HTMLElement): HTMLElement | null => {
    const next = block.nextElementSibling;
    return next instanceof HTMLElement && next.classList.contains('translation') ? next : null;
  };

  const translateBlock = async (block: HTMLElement): Promise<void> => {
    const existing = translationFor(block);
    if (existing) {
      existing.remove();
      return;
    }
    if (!ensureLangs()) return;
    const text = (block.textContent ?? '').trim();
    if (text.length < 2) return;

    block.classList.add('translating');
    const target = h('div', { class: 'translation loading' }, 'translating…');
    block.after(target);
    try {
      const out = await translateParagraph(text, sourceLang, prefs.trDst, progressReporter());
      target.classList.remove('loading');
      target.textContent = out;
    } catch (err) {
      target.remove();
      notify((err as Error).message, 'error', 6000);
    } finally {
      block.classList.remove('translating');
      if (!translating) setStatus('');
    }
  };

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

  const status = h('span', { class: 'small muted', id: 'reader-status' });
  function setStatus(text: string, ms = 0): void {
    status.textContent = text;
    if (ms > 0) setTimeout(() => (status.textContent = ''), ms);
  }

  on(body, 'click', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('a')) return;
    const existing = target.closest<HTMLElement>('.translation');
    if (existing) {
      existing.remove();
      return;
    }
    const block = target.closest<HTMLElement>('.translatable');
    if (block) void translateBlock(block);
  });

  const translateAll = async (): Promise<void> => {
    if (translating) {
      translating = false;
      setStatus('');
      return;
    }
    if (!ensureLangs()) return;
    translating = true;
    let done = 0;
    let cancelled = false;
    for (const block of blocks) {
      if (!translating) {
        cancelled = true;
        break;
      }
      setStatus(`translating ${done}/${blocks.length}`);
      if (!translationFor(block)) {
        try {
          await translateBlock(block);
        } catch {
          break;
        }
      }
      done++;
    }
    translating = false;
    setStatus(cancelled ? 'translation stopped' : 'translation done', 2500);
  };

  const translateButton = h('button', { type: 'button', id: 'btn-translate', title: 'Translate every paragraph' }, 'translate');
  translateButton.addEventListener('click', () => {
    translateButton.classList.toggle('active');
    void translateAll();
  });

  // ---- text to speech -------------------------------------------------------

  const speaker = new Speaker(
    body,
    { lang: sourceLang || 'en', rate: prefs.ttsRate, voiceUri: prefs.ttsVoice },
    (state, index, total) => {
      speakButton.textContent = state === 'speaking' ? 'pause' : state === 'paused' ? 'resume' : 'speak';
      speakButton.classList.toggle('active', state !== 'idle');
      stopButton.style.display = state === 'idle' ? 'none' : '';
      if (state !== 'idle' && total > 0) setStatus(`speaking ${index + 1}/${total}`);
      else setStatus('');
    },
  );

  const speakButton = h('button', { type: 'button', id: 'btn-speak', title: 'Read aloud in the original language' }, 'speak');
  const stopButton = h('button', { type: 'button', id: 'btn-speak-stop', style: 'display:none' }, 'stop');
  ctx.onDispose(() => speaker.stop());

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
    if (!sourceLang) {
      notify('Cannot pick a voice without a known language.', 'error');
      return;
    }
    const voices = voicesForLang(speechSynthesis.getVoices(), sourceLang);
    if (voices.length === 0) {
      notify(`No installed voice for "${sourceLang}". Install one in your OS speech settings.`, 'error', 6000);
    }
    try {
      await speaker.start();
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  });
  stopButton.addEventListener('click', () => speaker.stop());

  // ---- bar contents ---------------------------------------------------------

  if (doc.url) {
    actions.appendChild(
      h('a', { class: 'back', href: doc.url, target: '_blank', rel: 'noopener noreferrer', id: 'btn-original' }, 'original'),
    );
  }
  actions.appendChild(translateButton);
  actions.appendChild(speakButton);
  actions.appendChild(stopButton);
  actions.appendChild(status);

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
    const label = h('span', { class: 'small muted' }, `${target.index + 1}/${book.chapterCount}`);
    actions.appendChild(label);
  }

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

  if (prefs.autoTranslate) {
    translateButton.classList.add('active');
    void translateAll();
  }

  ctx.onDispose(() => {
    if (book) forgetArchive(book.id);
  });
}

function backHref(target: ReaderTarget): string {
  if (target.kind === 'item') return '#/';
  if (target.kind === 'web') return '#/';
  return '#/library';
}

function collectBlocks(body: HTMLElement): HTMLElement[] {
  const all = Array.from(body.querySelectorAll<HTMLElement>(BLOCK_SELECTOR));
  return all.filter((el) => {
    const text = (el.textContent ?? '').trim();
    if (text.length < 2 || !/[\p{L}]/u.test(text)) return false;
    for (let parent = el.parentElement; parent && parent !== body; parent = parent.parentElement) {
      if (parent.matches(BLOCK_SELECTOR)) return false;
    }
    return true;
  });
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
