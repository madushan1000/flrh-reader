// End-to-end browser tests, driven headlessly through the installed Firefox.
//
//   npm run build && npm test
//
// The suite serves the production build from dist/ together with tests/fixtures,
// so feeds, pages and EPUBs are fetched from the same origin and no CORS proxy is
// involved. Set TEST_TRANSLATION=1 to also exercise real model download and
// translation against Mozilla's model service (slow, needs network).

import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import puppeteer from 'puppeteer';
import { createEpubFixture } from './make-epub.mjs';
import { createStaticServer, listen } from './server.mjs';

/** Prefer an explicit FIREFOX_BIN, then the usual Linux install locations. */
function findFirefox() {
  if (process.env.FIREFOX_BIN) return process.env.FIREFOX_BIN;
  const candidates = [
    '/usr/lib64/firefox/firefox',
    '/usr/lib/firefox/firefox',
    '/usr/bin/firefox',
    '/snap/bin/firefox',
    '/Applications/Firefox.app/Contents/MacOS/firefox',
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next one
    }
  }
  throw new Error('Firefox not found. Set FIREFOX_BIN to the firefox binary and retry.');
}

const FIREFOX = findFirefox();
const TEST_TRANSLATION = process.env.TEST_TRANSLATION === '1';
const TIMEOUT = 30_000;

let base = '';
let BASE = '';
let failures = 0;
const results = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function assertIncludes(haystack, needle, message) {
  if (!String(haystack).includes(needle)) {
    throw new Error(`${message}: ${JSON.stringify(String(haystack).slice(0, 300))} does not include ${JSON.stringify(needle)}`);
  }
}

// ---------------------------------------------------------------- page helpers

async function open(page, hash) {
  await page.goto(`${base}/${hash}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#main .view, #main .reader-bar, #main .doc', { timeout: TIMEOUT });
}

async function waitFor(page, selector, timeout = TIMEOUT) {
  await page.waitForSelector(selector, { timeout });
  return page.$(selector);
}

async function textOf(page, selector) {
  return page.$eval(selector, (el) => el.textContent ?? '');
}

async function textsOf(page, selector) {
  return page.$$eval(selector, (els) => els.map((el) => el.textContent ?? ''));
}

async function count(page, selector) {
  return page.$$eval(selector, (els) => els.length);
}

async function click(page, selector) {
  await page.waitForSelector(selector, { timeout: TIMEOUT });
  await page.click(selector);
}

async function fill(page, selector, value) {
  await page.waitForSelector(selector, { timeout: TIMEOUT });
  await page.$eval(
    selector,
    (el, v) => {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    value,
  );
}

async function submitFeed(page, url) {
  await open(page, '#/feeds');
  await fill(page, '#feed-url', url);
  await page.click('#add-feed-submit');
  await page.waitForFunction(() => (document.getElementById('add-feed-status')?.textContent ?? '') !== 'looking for a feed…', {
    timeout: TIMEOUT,
  });
  const status = await textOf(page, '#add-feed-status');
  if (status.trim()) throw new Error(`adding ${url} failed: ${status}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openItem(page, title) {
  await open(page, '#/');
  const handle = await page.evaluateHandle((wanted) => {
    const links = Array.from(document.querySelectorAll('#item-list .row a'));
    return links.find((a) => (a.textContent ?? '').includes(wanted)) ?? null;
  }, title);
  const element = handle.asElement();
  assert(element, `no inbox row containing ${JSON.stringify(title)}`);
  await element.click();
  await page.waitForSelector('#main .doc', { timeout: TIMEOUT });
}

async function uploadEpub(page, path) {
  const bytes = await readFile(path);
  await page.evaluate((b64) => {
    const binary = atob(b64);
    const buffer = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) buffer[i] = binary.charCodeAt(i);
    const file = new File([buffer], 'book.epub', { type: 'application/epub+zip' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.getElementById('epub-input');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, bytes.toString('base64'));
  await page.waitForSelector('#book-grid li', { timeout: TIMEOUT });
}


/**
 * Replace the Mozilla model service, its attachment CDN and the translation
 * worker with deterministic fakes, so word translation can be tested offline and
 * in milliseconds. Every "translation" is the source text prefixed with the
 * target language: "[fr] Der Fuchs ...".
 */
async function installTranslationStub(page) {
  await page.evaluate(() => {
    const record = (from, to, fileType, name, location) => ({
      id: `${from}${to}-${fileType}`,
      name,
      fromLang: from,
      toLang: to,
      fileType,
      version: '1.0',
      filter_expression: '',
      attachment: { hash: `${from}${to}${fileType}`, size: 8, filename: name, location, mimetype: 'application/octet-stream' },
    });

    const records = [];
    for (const [from, to] of [['de', 'en'], ['en', 'fr']]) {
      records.push(record(from, to, 'model', `model.${from}${to}.intgemm.alphas.bin`, `${from}${to}/model.bin`));
      records.push(record(from, to, 'lex', `lex.50.50.${from}${to}.s2t.bin`, `${from}${to}/lex.bin`));
      records.push(record(from, to, 'vocab', `vocab.${from}${to}.spm`, `${from}${to}/vocab.spm`));
    }

    const realFetch = window.fetch.bind(window);
    window.__translateCalls = [];
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('firefox.settings.services.mozilla.com')) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: records }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
      if (url.includes('firefox-settings-attachments.cdn.mozilla.net')) {
        return Promise.resolve(new Response(new Uint8Array(8), { status: 200 }));
      }
      return realFetch(input, init);
    };

    window.Worker = class StubWorker {
      constructor() {
        this.onmessage = null;
      }
      addEventListener(type, fn) {
        if (type === 'message') this.onmessage = fn;
      }
      removeEventListener() {}
      terminate() {}
      postMessage(message) {
        const { id, name, args } = message;
        let result = null;
        if (name === 'translate') {
          const payload = args[0];
          const to = payload.models[payload.models.length - 1].to;
          for (const text of payload.texts) window.__translateCalls.push({ to, text: text.text });
          result = payload.texts.map((text) => ({ target: { text: `[${to}] ${text.text}` } }));
        }
        setTimeout(() => this.onmessage?.({ data: { id, result } }), 5);
      }
    };
  });
}

/** Open a German fixture article with the stub already installed. */
async function openStubbedArticle(page, hash = '#/web/' + encodeURIComponent(BASE + '/fixtures/article.html')) {
  await open(page, '#/');
  await installTranslationStub(page);
  await page.evaluate((target) => {
    location.hash = target;
  }, hash);
  await page.waitForSelector('.doc-body .tr-w', { timeout: TIMEOUT });
}

/**
 * Read and rewrite the cached document store. Nothing else can express "the
 * saved copy is stale" in a test.
 */
async function listCachedPageDocs(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('flrh-reader');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('docs', 'readonly');
          const keys = tx.objectStore('docs').getAllKeys();
          keys.onsuccess = () => resolve(keys.result.map(String));
          keys.onerror = () => resolve([]);
        };
        req.onerror = () => resolve([]);
      }),
  );
}

async function replaceCachedDoc(page, id, html) {
  return page.evaluate(
    ([docId, newHtml]) =>
      new Promise((resolve) => {
        const req = indexedDB.open('flrh-reader');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('docs', 'readwrite');
          const store = tx.objectStore('docs');
          const get = store.get(docId);
          get.onsuccess = () => {
            const value = get.result;
            if (!value) {
              resolve(false);
              return;
            }
            const put = store.put({ ...value, html: newHtml, text: 'stale copy', wordCount: 2 });
            put.onsuccess = () => resolve(true);
            put.onerror = () => resolve(false);
          };
          get.onerror = () => resolve(false);
        };
        req.onerror = () => resolve(false);
      }),
    [id, html],
  );
}

async function annotationTexts(page) {
  return page.$$eval('.tr-annotation', (els) => els.map((el) => el.textContent ?? ''));
}

// ---------------------------------------------------------------- the tests

const tests = [];
const test = (name, run, opts = {}) => tests.push({ name, run, ...opts });

test('boots with an empty inbox and no page errors', async (page) => {
  await open(page, '#/');
  assert(await page.$('#sidebar'), 'sidebar missing');
  assert(await page.$('#main'), 'main missing');
  assertIncludes(await textOf(page, '#main'), 'No feeds yet', 'empty inbox copy');
  assertEqual((await textOf(page, '#inbox-count')).trim(), '', 'inbox count is empty');
});

test('adds an RSS feed by URL and lists its items', async (page) => {
  await submitFeed(page, `${base}/fixtures/feed.xml`);
  await open(page, '#/');
  const titles = await textsOf(page, '#item-list .row .title');
  assertEqual(titles.length, 3, 'item count');
  assertIncludes(titles.join('|'), 'Embedded post', 'first item title');
  assertEqual((await textOf(page, '#inbox-count')).trim(), '3', 'unread badge');
  assertIncludes(await textOf(page, '#sidebar-feeds'), 'Test Feed', 'sidebar feed title');
});

test('discovers a feed from a site URL (Atom)', async (page) => {
  await submitFeed(page, `${base}/fixtures/site2.html`);
  assertIncludes(await textOf(page, '#sidebar-feeds'), 'Atom Test', 'discovered atom feed');
  await open(page, '#/');
  assertEqual(await count(page, '#item-list .row'), 2, 'atom item count');
});

test('rejects a duplicate feed with a message', async (page) => {
  await submitFeed(page, `${base}/fixtures/feed.xml`);
  await open(page, '#/feeds');
  await fill(page, '#feed-url', `${base}/fixtures/feed.xml`);
  await page.click('#add-feed-submit');
  await page.waitForFunction(() => /already/i.test(document.getElementById('add-feed-status')?.textContent ?? ''), {
    timeout: TIMEOUT,
  });
});

test('reads an item with content from the feed and marks it read', async (page) => {
  // The inbox keeps read items (dimmed) so going back after reading is stable.
  await submitFeed(page, `${base}/fixtures/feed.xml`);
  await openItem(page, 'Embedded post');
  assertIncludes(await textOf(page, '.doc h1'), 'Embedded post', 'reader title');
  const paragraphs = await count(page, '.doc-body p');
  assert(paragraphs >= 3, `expected at least 3 paragraphs, got ${paragraphs}`);
  assertIncludes(await textOf(page, '.doc-body'), 'Der schnelle braune Fuchs', 'body text');

  await open(page, '#/');
  const state = await page.$$eval('#item-list .row', (rows) =>
    rows.map((row) => [row.querySelector('.title')?.textContent ?? '', row.className]),
  );
  const opened = state.find(([title]) => title.includes('Embedded post'));
  assert(opened, 'opened item is still listed');
  assertIncludes(opened[1], 'read', 'item marked read after opening');
  assertEqual((await textOf(page, '#inbox-count')).trim(), '2', 'unread count drops after reading one item');
  // Unread entries stay above read ones.
  assert(!state[0][1].includes('read'), 'unread item listed first');
});

test('extracts a web page and drops navigation and ads', async (page) => {
  await submitFeed(page, `${base}/fixtures/feed.xml`);
  await openItem(page, 'Fetched post');
  assertIncludes(await textOf(page, '.doc h1'), 'Fetched post', 'feed title wins over the page title');
  const body = await textOf(page, '.doc-body');
  assertIncludes(body, 'Fuchs springt über den faulen Hund', 'article text kept');
  assert(!body.includes('WERBUNG'), 'ad banner not stripped');
  assert(!body.includes('Meistgelesen'), 'related sidebar not stripped');
  assert(!body.includes('Impressum'), 'footer not stripped');
});

test('reads any web page directly from a URL, in reader mode', async (page) => {
  const target = encodeURIComponent(`${base}/fixtures/article.html`);
  await open(page, `#/web/${target}`);
  await waitFor(page, '.doc');
  assertIncludes(await textOf(page, '.doc h1'), 'Der Fuchs und der Hund', 'title');
  assertEqual(await page.$eval('.doc', (el) => el.getAttribute('lang')), 'de', 'document language');
  assertEqual((await page.$$('.doc-body p')).length > 3, true, 'paragraphs extracted');
  const image = await page.$eval('.doc-body img', (el) => el.getAttribute('src')).catch(() => null);
  assert(image && image.startsWith('http'), `image URL absolutised, got ${image}`);
});

test('speaks the original language through the Web Speech API', async (page) => {
  const target = encodeURIComponent(`${base}/fixtures/article.html`);
  await open(page, `#/web/${target}`);
  await waitFor(page, '#btn-speak');

  await page.evaluate(() => {
    const spoken = [];
    window.__spoken = spoken;
    // No voices in a headless browser: the utterance language is what matters.
    speechSynthesis.getVoices = () => [];
    speechSynthesis.speak = (utterance) => spoken.push({ text: utterance.text, lang: utterance.lang });
    speechSynthesis.cancel = () => {};
    speechSynthesis.pause = () => {};
    speechSynthesis.resume = () => {};
  });

  await click(page, '#btn-speak');
  await page.waitForFunction(() => (window.__spoken ?? []).length > 0, { timeout: TIMEOUT });

  const spoken = await page.evaluate(() => window.__spoken);
  assertEqual(spoken[0].lang, 'de', 'utterance language is the document language');
  assertIncludes(spoken[0].text, 'Fuchs', 'first sentence is read from the original text');
  assertEqual((await textOf(page, '#btn-speak')).trim(), 'pause', 'button switches to pause');

  await click(page, '#btn-speak');
  assertEqual((await textOf(page, '#btn-speak')).trim(), 'resume', 'button switches to resume');

  await click(page, '#btn-speak-stop');
  assertEqual((await textOf(page, '#btn-speak')).trim(), 'speak', 'stop returns to speak');
});

test('imports an EPUB, renders a chapter and resolves its image', async (page) => {
  await open(page, '#/library');
  await uploadEpub(page, EPUB_PATH);
  assertIncludes(await textOf(page, '#book-grid'), 'Test Buch', 'book title in library');

  await click(page, '#book-grid li a');
  await page.waitForSelector('.doc', { timeout: TIMEOUT });
  assertIncludes(await textOf(page, '.doc h1'), 'Kapitel Eins', 'first chapter heading');
  assertIncludes(await textOf(page, '.doc-body'), 'Der schnelle braune Fuchs', 'chapter text');
  assert(!(await page.$eval('.doc', (el) => el.innerHTML)).includes('window.evil'), 'chapter script stripped');

  const src = await page.$eval('.doc-body img', (el) => el.getAttribute('src'));
  assert(src && src.startsWith('blob:'), `chapter image resolved to a blob URL, got ${src}`);

  await click(page, '#chapter-next');
  await page.waitForFunction(() => (document.querySelector('.doc h1')?.textContent ?? '').includes('Kapitel Zwei'), {
    timeout: TIMEOUT,
  });
  assert(await page.$('#chapter-prev'), 'previous chapter link present');
});

test('records reading history with progress and restores the position', async (page) => {
  await submitFeed(page, `${base}/fixtures/feed.xml`);
  await openItem(page, 'Embedded post');

  await page.evaluate(() => {
    const main = document.getElementById('main');
    main.scrollTop = Math.round(main.scrollHeight / 3);
    main.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await sleep(2500);

  await open(page, '#/history');
  await waitFor(page, '#history-list .row');
  const row = await textOf(page, '#history-list .row');
  assertIncludes(row, 'Embedded post', 'history entry title');
  const percent = await page.$eval('#history-list .row .meta', (el) => el.textContent ?? '');
  const pct = Number(/(\d+)%/.exec(percent)?.[1] ?? '0');
  assert(pct > 10 && pct < 95, `progress recorded somewhere in the middle, got ${percent}`);
  assert(!row.includes('NaN'), 'no NaN in history row');

  await click(page, '#history-list .row a');
  await page.waitForSelector('.doc', { timeout: TIMEOUT });
  await sleep(600);
  const scrollTop = await page.$eval('#main', (el) => el.scrollTop);
  assert(scrollTop > 40, `reading position restored, got scrollTop ${scrollTop}`);
});

test('persists settings locally across reloads', async (page) => {
  await open(page, '#/settings');
  await waitFor(page, '#font-size');
  await page.$eval('#font-size', (el) => {
    el.value = '23';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(300);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#main .view', { timeout: TIMEOUT });
  const size = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--read-size').trim());
  assertEqual(size, '23px', 'font size survives a reload');
});

if (TEST_TRANSLATION) {
  test(
    'translates a paragraph with Mozilla models, locally',
    async (page) => {
      const target = encodeURIComponent(`${base}/fixtures/article.html`);
      await open(page, `#/web/${target}`);
      await waitFor(page, '.doc-body .tr-w');

      const word = await page.evaluateHandle(() =>
        Array.from(document.querySelectorAll('.doc-body .tr-w')).find((el) => (el.textContent ?? '').includes('Fuchs')),
      );
      await word.asElement().click();

      await page.waitForSelector('.tr-annotation', { timeout: 240_000 });
      const translated = (await textOf(page, '.tr-annotation')).trim();
      const source = (await page.evaluate((el) => el.textContent, word)).trim();
      assert(translated.length > 1, `translation too short: ${JSON.stringify(translated)}`);
      assert(translated !== source, 'translation differs from the source');
      assert(!/[äöüßÄÖÜ]/.test(translated), `translation looks like German: ${translated}`);
    },
    { timeout: 300_000 },
  );
}


test('strips navigation, cookie banners and related links from a page', async (page) => {
  await open(page, `#/web/${encodeURIComponent(`${BASE}/fixtures/junk.html`)}`);
  await waitFor(page, '.doc-body');
  const body = await textOf(page, '.doc-body');
  assertIncludes(body, 'Der schnelle braune Fuchs', 'article text kept');
  for (const junk of [
    'Website verwendet Cookies',
    'Akzeptieren',
    'Startseite',
    'Breadcrumbs',
    'Teilen:',
    'Facebook',
    'Verwandte Artikel',
    'Zehn Fakten',
    'Newsletter abonnieren',
    'Kommentare',
    'Meistgelesen',
    'Impressum',
    'Datenschutz',
    'Alle Rechte vorbehalten',
  ]) {
    assert(!body.includes(junk), `page chrome kept: ${junk}`);
  }
  assertIncludes(await textOf(page, '.doc h1'), 'Der Fuchs und der Hund', 'title without the site suffix');
});

test('translates a single word on click, flrh style', async (page) => {
  await openStubbedArticle(page);
  const word = await page.evaluateHandle(() =>
    Array.from(document.querySelectorAll('.doc-body .tr-w')).find((el) => (el.textContent ?? '').includes('Fuchs')),
  );
  await word.asElement().click();
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });

  const annotations = await annotationTexts(page);
  assertEqual(annotations.length, 1, 'one annotation above the line');
  assertIncludes(annotations[0], '[en]', 'translated into the target language');
  assertIncludes(annotations[0], 'Fuchs', 'the clicked word was translated');

  const grouped = await count(page, '.doc-body .tr-w.tr-grouped');
  assert(grouped >= 1, 'the translated word is marked as grouped');
});

test('clicking a translated word takes it back out again', async (page) => {
  await openStubbedArticle(page);
  const handle = await page.evaluateHandle(() =>
    Array.from(document.querySelectorAll('.doc-body .tr-w')).find((el) => (el.textContent ?? '').includes('Fuchs')),
  );
  const word = handle.asElement();
  await word.click();
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });

  await word.click();
  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length === 0, {
    timeout: TIMEOUT,
  });
  assertEqual(await count(page, '.doc-body .tr-w.tr-grouped'), 0, 'no word left in a group');
});

test('translates a dragged selection and clears it with a middle click', async (page) => {
  await openStubbedArticle(page);

  await page.evaluate(() => {
    const words = Array.from(document.querySelectorAll('.doc-body .tr-w')).slice(0, 10);
    const range = document.createRange();
    range.setStartBefore(words[0]);
    range.setEndAfter(words[words.length - 1]);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });

  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
  const annotations = await annotationTexts(page);
  assert(annotations.length >= 1, 'selection produced annotations');
  const joined = annotations.join(' ');
  assertIncludes(joined, 'Fuchs', 'the selected words were translated');

  const calls = await page.evaluate(() => window.__translateCalls.map((call) => call.text));
  assert(calls.length >= 1, `translation went through the model API (${calls.length} calls)`);
  assert(calls.some((text) => text.includes('schnelle')), 'selection text reached the translator');
  assert(
    calls.some((text) => text.includes('Fuchs') && text.includes('springt')),
    'the whole selected phrase was sent, not just the first word',
  );

  await page.evaluate(() => {
    const word = document.querySelector('.doc-body .tr-w.tr-grouped');
    word.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  });
  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length === 0, {
    timeout: TIMEOUT,
  });
});

test('reader pickers follow the document language', async (page) => {
  await page.evaluateOnNewDocument(() => {
    window.__installedVoices = [
      { name: 'Deutsch', lang: 'de-DE', voiceURI: 'voice-de' },
      { name: 'English', lang: 'en-US', voiceURI: 'voice-en' },
    ];
    const original = speechSynthesis.getVoices.bind(speechSynthesis);
    speechSynthesis.getVoices = () => window.__installedVoices;
    void original;
  });

  await open(page, `#/web/${encodeURIComponent(`${BASE}/fixtures/article.html`)}`);
  await waitFor(page, '#voice-select');

  assertEqual(await page.$eval('#tr-source', (el) => el.value), 'de', 'source language detected from the page');
  const voiceOptions = await page.$$eval('#voice-select option', (els) =>
    els.map((el) => ({ value: el.value, label: el.textContent ?? '' })),
  );
  assertIncludes(
    voiceOptions.map((o) => o.label).join(' | '),
    'Deutsch',
    'a German voice is offered',
  );
  assert(
    !voiceOptions.some((o) => o.label.includes('English')),
    'English voices are hidden for a German document',
  );

  const targetLabel = await page.$eval('#tr-target', (el) => el.selectedOptions[0]?.textContent ?? '');
  assertIncludes(targetLabel, 'English', 'default target language');
});

test('changing the target language re-translates existing annotations', async (page) => {
  await openStubbedArticle(page);
  const handle = await page.evaluateHandle(() =>
    Array.from(document.querySelectorAll('.doc-body .tr-w')).find((el) => (el.textContent ?? '').includes('Fuchs')),
  );
  await handle.asElement().click();
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
  assertIncludes((await annotationTexts(page))[0], '[en]', 'first translation is into English');

  await page.select('#tr-target', 'fr');
  await page.waitForFunction(
    () => (document.querySelector('.tr-annotation')?.textContent ?? '').startsWith('[fr]'),
    { timeout: TIMEOUT },
  );
  assertIncludes((await annotationTexts(page))[0], '[fr]', 're-translated into French via English');
});

test('keeps the lede when the page wraps it in an article header', async (page) => {
  await open(page, `#/web/${encodeURIComponent(`${BASE}/fixtures/lede.html`)}`);
  await waitFor(page, '.doc-body');
  const body = await textOf(page, '.doc-body');
  assertIncludes(body, 'Infolge des Nvidia-Skandals', 'the lede survives extraction');
  assertIncludes(body, 'Europäische Kommission', 'the body text is there too');
  for (const junk of ['Rundfunk', 'Meistgelesen', 'Impressum', 'Audio herunterladen']) {
    assert(!body.includes(junk), `page chrome removed: ${JSON.stringify(junk)} still in ${JSON.stringify(body.slice(0, 200))}`);
  }
});

test('annotations share one reserved row per visual line', async (page) => {
  // The paragraph is split across <a>, <em> and <strong>, so a naive per-inline
  // fragment layout stairs the annotations down the page.
  await openStubbedArticle(page, '#/web/' + encodeURIComponent(BASE + '/fixtures/inline.html'));
  await click(page, '#btn-translate');
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });

  const layout = await page.evaluate(() => {
    const rows = new Map();
    for (const el of document.querySelectorAll('.tr-annotation')) {
      const anchor = el.parentElement;
      const key = Math.round(anchor.getBoundingClientRect().top);
      const entry = rows.get(key) ?? { paddings: new Set(), texts: [] };
      entry.paddings.add(anchor.style.getPropertyValue('--tr-rows'));
      entry.texts.push(el.textContent);
      rows.set(key, entry);
    }
    const overlaps = [];
    const boxes = Array.from(document.querySelectorAll('.tr-annotation')).map((el) => ({
      rect: el.getBoundingClientRect(),
      text: el.textContent,
    }));
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].rect;
        const b = boxes[j].rect;
        if (a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1) {
          overlaps.push([boxes[i].text, boxes[j].text]);
        }
      }
    }
    return {
      rows: [...rows.values()].map((entry) => ({ paddings: [...entry.paddings], count: entry.texts.length })),
      overlaps,
      count: boxes.length,
    };
  });

  assert(layout.count >= 3, `expected several annotations, got ${layout.count}`);
  for (const row of layout.rows) {
    assertEqual(row.paddings.length, 1, `one padding value per visual row, got ${JSON.stringify(row.paddings)}`);
  }
  assertEqual(layout.overlaps.length, 0, `annotations overlap: ${JSON.stringify(layout.overlaps)}`);
});

test('clearing translations releases the reserved space', async (page) => {
  await openStubbedArticle(page);
  const measure = () =>
    page.evaluate(() => {
      const paragraphs = Array.from(document.querySelectorAll('.doc-body p'));
      const words = Array.from(document.querySelectorAll('.tr-w'));
      return {
        heights: paragraphs.map((p) => Math.round(p.getBoundingClientRect().height)),
        padded: words.filter((w) => w.classList.contains('tr-padded')).length,
        rows: words.filter((w) => w.style.getPropertyValue('--tr-rows')).length,
      };
    });

  const before = await measure();
  let stage = 'translate';
  try {
    await click(page, '#btn-translate');
    await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
    stage = 'padding';
    await page.waitForFunction(() => document.querySelectorAll('.tr-w.tr-padded').length > 0, { timeout: TIMEOUT });
  } catch (err) {
    const dump = await page.evaluate(() => ({
      annotations: document.querySelectorAll('.tr-annotation').length,
      padded: document.querySelectorAll('.tr-w.tr-padded').length,
      status: document.getElementById('reader-status')?.textContent,
      busy: document.getElementById('btn-translate')?.className,
      workers: document.querySelectorAll('.doc-body').length,
    }));
    throw new Error(`${stage}: ${err.message} :: ${JSON.stringify(dump)}`);
  }
  const translated = await measure();
  assert(translated.padded > 0, 'annotated rows reserve space');
  assert(
    translated.heights.some((h, i) => h > before.heights[i]),
    `translating makes the text taller: ${JSON.stringify(translated.heights)} vs ${JSON.stringify(before.heights)}`,
  );

  await click(page, '#btn-translate-clear');
  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length === 0, { timeout: TIMEOUT });
  // Give the render pass a frame to release the padding it reserved.
  await page.waitForFunction(() => document.querySelectorAll('.tr-w.tr-padded').length === 0, { timeout: TIMEOUT });

  const after = await measure();
  assertEqual(after.padded, 0, 'no word keeps a reserved annotation row');
  assertEqual(after.rows, 0, 'no word keeps a --tr-rows value');
  assertEqual(
    JSON.stringify(after.heights),
    JSON.stringify(before.heights),
    'the text is back to its original height',
  );
});

test('clearing while translations are in flight leaves nothing behind', async (page) => {
  await openStubbedArticle(page);
  await click(page, '#btn-translate');
  // Clear on the first label, while translate-all still has paragraphs to go.
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
  await click(page, '#btn-translate-clear');

  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length === 0, { timeout: TIMEOUT });
  const settled = await page.evaluate(() => ({
    annotations: document.querySelectorAll('.tr-annotation').length,
    padded: document.querySelectorAll('.tr-w.tr-padded').length,
    status: document.getElementById('reader-status')?.textContent,
  }));
  // Later paragraphs used to keep arriving after the clear.
  await sleep(700);
  const later = await page.evaluate(() => document.querySelectorAll('.tr-annotation').length);
  assertEqual(settled.annotations, 0, 'nothing left right after clearing');
  assertEqual(settled.padded, 0, 'no reserved space right after clearing');
  assertEqual(later, 0, 'no translation arrives after clearing');
  assertEqual(settled.status, '', 'the status does not claim the run finished');
});

test('translations shrink to fit the column instead of being clipped', async (page) => {
  await openStubbedArticle(page);
  await click(page, '#btn-translate');
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length > 2, { timeout: TIMEOUT });

  const measured = await page.evaluate(() => {
    const column = document.querySelector('.doc-body').getBoundingClientRect();
    return Array.from(document.querySelectorAll('.tr-annotation')).map((el) => {
      const rect = el.getBoundingClientRect();
      // Labels scale against the text they gloss, which may be a caption.
      const glossedPx = parseFloat(getComputedStyle(el.parentElement).fontSize) || 16;
      return {
        text: el.textContent ?? '',
        sizeEm: parseFloat(getComputedStyle(el).fontSize) / glossedPx,
        overflowRight: rect.right - column.right,
        clipped: el.scrollWidth > el.clientWidth + 1,
      };
    });
  });

  assert(measured.length >= 3, `expected several labels, got ${measured.length}`);
  for (const label of measured) {
    assert(
      label.overflowRight <= 1,
      `label runs ${Math.round(label.overflowRight)}px past the column: ${JSON.stringify(label.text)}`,
    );
    assert(!label.clipped, `label is clipped: ${JSON.stringify(label.text)}`);
    // Readable, but smaller than the body text it glosses.
    assert(label.sizeEm >= 0.7, `label shrank to ${label.sizeEm.toFixed(2)}em: ${JSON.stringify(label.text)}`);
    assert(label.sizeEm <= 0.9, `label is ${label.sizeEm.toFixed(2)}em, as large as the body: ${JSON.stringify(label.text)}`);
  }
});

test('a drag inside a translation keeps the rest of it', async (page) => {
  await openStubbedArticle(page);
  await click(page, '#btn-translate');
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
  // Let translate-all finish, or the snapshot races the remaining paragraphs.
  await page.waitForFunction(
    () => !document.getElementById('btn-translate')?.classList.contains('active'),
    { timeout: TIMEOUT },
  );

  const snapshot = () =>
    page.evaluate(() => ({
      annotations: document.querySelectorAll('.tr-annotation').length,
      grouped: document.querySelectorAll('.tr-w.tr-grouped').length,
    }));
  const before = await snapshot();

  // A small drag over a translated word, the way a reader catches one: the
  // selection must be split out of the sentence, not delete the sentence.
  const box = await page.evaluate(() => {
    const word = document.querySelectorAll('.doc-body .tr-w')[3];
    const rect = word.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(box.x - 8, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x + 8, box.y, { steps: 4 });
  await page.mouse.up();
  await sleep(900);

  const after = await snapshot();
  assertEqual(after.grouped, before.grouped, 'no word lost its translation');
  assert(
    after.annotations >= before.annotations,
    `labels were kept or added: ${before.annotations} -> ${after.annotations}`,
  );
});

test('the reader bar keeps its geometry while translating', async (page) => {
  await openStubbedArticle(page);
  const before = await page.$eval('#reader-bar', (el) => {
    const rect = el.getBoundingClientRect();
    return { height: Math.round(rect.height), width: Math.round(rect.width) };
  });

  await click(page, '#btn-translate');
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });
  const statusText = await textOf(page, '#reader-status');
  assert(statusText.length >= 0, 'status element exists');

  await click(page, '#btn-speak').catch(() => {});
  await sleep(300);

  const after = await page.$eval('#reader-bar', (el) => {
    const rect = el.getBoundingClientRect();
    return { height: Math.round(rect.height), width: Math.round(rect.width) };
  });
  assertEqual(after.height, before.height, 'bar height is unchanged');
  assertEqual(after.width, before.width, 'bar width is unchanged');

  // Nothing in the bar may be cut off at either edge, and the back arrow has to
  // stay reachable however tight the row gets.
  const bar = await page.evaluate(() => {
    const barEl = document.getElementById('reader-bar');
    const barRect = barEl.getBoundingClientRect();
    const picker = document.getElementById('tr-source').getBoundingClientRect();
    const back = document.getElementById('reader-back').getBoundingClientRect();
    return {
      overflow: barEl.scrollWidth - barEl.clientWidth,
      clippedLeft: Math.round(barRect.left - picker.left),
      clippedRight: Math.round(picker.right - barRect.right),
      backWidth: Math.round(back.width),
      innerWidth: window.innerWidth,
      barWidth: Math.round(barRect.width),
    };
  });
  assert(bar.overflow <= 1, `bar contents fit, overflow ${bar.overflow}px (viewport ${bar.innerWidth}, bar ${bar.barWidth})`);
  assert(bar.clippedLeft <= 1, `the source picker is clipped on the left by ${bar.clippedLeft}px`);
  assert(bar.clippedRight <= 1, `the source picker is clipped on the right by ${bar.clippedRight}px`);
  assert(bar.backWidth >= 16, `the back control collapsed to ${bar.backWidth}px`);
});

// A phone has half the room and no hover, so the bar holds every control in
// two rows and a tap has to translate where a click would on a desktop.
test('a phone keeps every control and translates on tap', async (page) => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await openStubbedArticle(page);

  const bar = await page.evaluate(() => {
    const el = document.getElementById('reader-bar');
    const rect = el.getBoundingClientRect();
    const ids = [
      'reader-back',
      'tr-source',
      'tr-target',
      'btn-translate',
      'btn-translate-clear',
      'btn-speak',
      'voice-select',
      'btn-refetch',
    ];
    const offscreen = ids.filter((id) => {
      const node = document.getElementById(id);
      if (!node) return true;
      const box = node.getBoundingClientRect();
      return box.width < 8 || box.left < rect.left - 1 || box.right > rect.right + 1;
    });
    const menu = document.getElementById('menu-toggle');
    return {
      height: Math.round(rect.height),
      overflow: el.scrollWidth - el.clientWidth,
      offscreen,
      sideways: document.documentElement.scrollWidth - window.innerWidth,
      menu: menu ? getComputedStyle(menu).display : 'none',
    };
  });
  assert(bar.overflow <= 1, `the bar fits the phone, overflow ${bar.overflow}px`);
  assertEqual(bar.offscreen.join(', '), '', 'every control stays inside the bar');
  assert(bar.height >= 60, `the bar uses two rows on a phone, ${bar.height}px tall`);
  assert(bar.sideways <= 0, `the page does not scroll sideways (${bar.sideways}px)`);
  assertEqual(bar.menu, 'none', 'the floating menu button stays off the reading column');

  const word = await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll('.doc-body .tr-w')).find(
      (el) => (el.textContent ?? '').trim().length > 4,
    );
    const rect = target.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.touchscreen.tap(word.x, word.y);
  await page.waitForSelector('.tr-annotation', { timeout: TIMEOUT });

  const insideColumn = await page.evaluate(() => {
    const column = document.querySelector('.doc-body').getBoundingClientRect();
    return Array.from(document.querySelectorAll('.tr-annotation')).every(
      (el) => el.getBoundingClientRect().right <= column.right + 1,
    );
  });
  assert(insideColumn, 'a tapped translation stays inside the narrow column');

  // The clear button is the only way to drop the lot on a phone, so it has to
  // be reachable and to release the space it took.
  await click(page, '#btn-translate');
  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length > 2, { timeout: TIMEOUT });
  assert((await count(page, '.tr-w.tr-padded')) > 0, 'the article translated on a phone');
  await click(page, '#btn-translate-clear');
  await page.waitForFunction(() => document.querySelectorAll('.tr-annotation').length === 0, { timeout: TIMEOUT });
  assertEqual(await count(page, '.tr-w.tr-padded'), 0, 'clearing gives the reserved rows back');
});

// The bottom-right button covered the text, so the way into the sidebar is a
// trail at the top left of the page heading now.
test('the phone menu sits at the top left and closes its drawer on a tap', async (page) => {
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await open(page, '#/');

  const trail = await page.evaluate(() => {
    const button = document.getElementById('menu-toggle');
    const box = button.getBoundingClientRect();
    const head = button.closest('.view-head');
    return {
      x: Math.round(box.left),
      y: Math.round(box.top),
      bottomGap: Math.round(window.innerHeight - box.bottom),
      inHeading: Boolean(head),
      headingPosition: head ? getComputedStyle(head).position : '',
      width: Math.round(box.width),
      height: Math.round(box.height),
      word: button.textContent.trim(),
      lines: button.querySelector('svg')?.children.length ?? 0,
      label: button.getAttribute('aria-label'),
      next: button.nextElementSibling?.textContent ?? '',
    };
  });
  assert(trail.inHeading, 'the menu lives in the page heading');
  assert(trail.x < 40 && trail.y < 80, `the menu sits at the top left (${trail.x}, ${trail.y})`);
  assert(trail.bottomGap > 400, `the menu is not pinned to the bottom (${trail.bottomGap}px above it)`);
  assertEqual(trail.headingPosition, 'sticky', 'the heading stays at the top while the list scrolls');
  assertEqual(trail.word, '', 'the menu is an icon, not a word');
  assertEqual(trail.lines, 3, 'the icon is the three lines a menu is drawn as');
  assertEqual(trail.label, 'Sections', 'the icon keeps a name for screen readers');
  assert(trail.width >= 24 && trail.height >= 24, `the icon is big enough to tap (${trail.width}x${trail.height})`);
  assertEqual(trail.next, 'Inbox', 'the heading names the section you are in');

  await click(page, '#menu-toggle');
  await sleep(200);
  assert(await page.evaluate(() => document.body.classList.contains('show-sidebar')), 'the drawer opens');

  await page.touchscreen.tap(350, 700);
  await sleep(200);
  assert(
    await page.evaluate(() => !document.body.classList.contains('show-sidebar')),
    'a tap outside the drawer closes it',
  );

  // No trail where the sidebar is already on screen, and none over the text
  // while reading.
  await page.setViewport({ width: 1000, height: 800 });
  await sleep(200);
  const wide = await page.evaluate(() => ({
    menu: getComputedStyle(document.getElementById('menu-toggle')).display,
    sidebar: getComputedStyle(document.getElementById('sidebar')).display,
  }));
  assertEqual(wide.menu, 'none', 'a wide screen keeps the trail hidden');
  assertEqual(wide.sidebar, 'flex', 'a wide screen shows the sidebar instead');

  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await open(page, '#/web/' + encodeURIComponent(`${base}/fixtures/article.html`));
  await page.waitForSelector('.doc-body', { timeout: TIMEOUT });
  assertEqual(
    await count(page, '#menu-toggle'),
    0,
    'the reader has no menu trail over its text',
  );
});

test('deletes a saved page from history, cached copy included', async (page) => {
  const target = encodeURIComponent(`${base}/fixtures/article.html`);
  await open(page, `#/web/${target}`);
  await waitFor(page, '.doc-body');

  const cachedBefore = await listCachedPageDocs(page);
  const pageDocs = cachedBefore.filter((key) => key.startsWith('p:'));
  assert(pageDocs.length === 1, `one cached page doc before deleting, got ${JSON.stringify(cachedBefore)}`);

  await open(page, '#/history');
  await waitFor(page, '#history-list .row');
  const rowsBefore = await page.$$eval('#history-list .row', (rows) => rows.length);
  assertEqual(rowsBefore, 1, 'the page is in history');

  await page.evaluate(() => {
    window.confirm = () => true;
  });
  await click(page, '#history-list .row-delete');

  await page.waitForFunction(() => document.querySelectorAll('#history-list .row').length === 0, {
    timeout: TIMEOUT,
  });
  const cachedAfter = await listCachedPageDocs(page);
  assertEqual(cachedAfter.filter((key) => key.startsWith('p:')).length, 0, 'the cached copy is gone');

  // And the page can be opened again from scratch.
  await open(page, `#/web/${target}`);
  await waitFor(page, '.doc-body');
  assertIncludes(await textOf(page, '.doc-body'), 'Der schnelle braune Fuchs', 'the page re-extracts after deletion');
});

test('refetches a stale saved page without leaving the reader', async (page) => {
  const target = encodeURIComponent(`${base}/fixtures/article.html`);
  await open(page, `#/web/${target}`);
  await waitFor(page, '.doc-body');
  const [docId] = (await listCachedPageDocs(page)).filter((key) => key.startsWith('p:'));
  assert(docId, 'the page was cached');

  assertEqual(await replaceCachedDoc(page, docId, '<p>stale copy</p>'), true, 'the saved copy was replaced');

  // Reloading shows the stale copy, which is exactly the trap this fixes.
  // (A hash-only navigation to the URL already on screen does not re-render.)
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitFor(page, '.doc-body');
  assertIncludes(await textOf(page, '.doc-body'), 'stale copy', 'the cached copy is what the reader shows');

  await click(page, '#btn-refetch');
  await page.waitForFunction(
    () => (document.querySelector('.doc-body')?.textContent ?? '').includes('Der schnelle braune Fuchs'),
    { timeout: TIMEOUT },
  );
  const body = await textOf(page, '.doc-body');
  assert(!body.includes('stale copy'), 'the stale copy was replaced by a fresh fetch');
});

// ---------------------------------------------------------------- runner

const EPUB_PATH = join(process.cwd(), 'tests', 'fixtures', 'book.epub');

async function main() {
  await createEpubFixture(EPUB_PATH);

  const server = createStaticServer({});
  const port = await listen(server);
  base = `http://127.0.0.1:${port}`;
  BASE = base;
  console.log(`serving dist/ and fixtures at ${base}`);

  const env = { ...process.env };
  delete env.LD_LIBRARY_PATH;
  delete env.LD_PRELOAD;

  const browser = await puppeteer.launch({
    browser: 'firefox',
    executablePath: FIREFOX,
    headless: true,
    env,
    args: ['--no-remote'],
    protocolTimeout: 600_000,
  });
  console.log(`browser: ${await browser.version()}`);

  let contexts = true;
  try {
    const probe = await browser.createBrowserContext();
    await probe.close();
  } catch {
    contexts = false;
  }

  for (const entry of tests) {
    const started = Date.now();
    let page;
    let context = null;
    const errors = [];
    try {
      if (contexts) {
        context = await browser.createBrowserContext();
        page = await context.newPage();
      } else {
        page = await browser.newPage();
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              localStorage.clear();
              const request = indexedDB.deleteDatabase('flrh-reader');
              request.onsuccess = request.onerror = request.onblocked = () => resolve();
            }),
        );
        await page.goto(base, { waitUntil: 'domcontentloaded' });
      }

      page.on('pageerror', (err) => errors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
      });
      page.setDefaultTimeout(entry.timeout ?? TIMEOUT);

      await entry.run(page);
      assert(errors.length === 0, `page errors: ${errors.join(' | ')}`);
      results.push({ name: entry.name, ok: true, ms: Date.now() - started });
      console.log(`  ok   ${entry.name} (${Date.now() - started} ms)`);
    } catch (err) {
      failures++;
      results.push({ name: entry.name, ok: false, error: err.message });
      console.log(`  FAIL ${entry.name}\n       ${err.message.split('\n')[0]}`);
    } finally {
      if (context) await context.close().catch(() => undefined);
      else if (page) await page.close().catch(() => undefined);
    }
  }

  await browser.close();
  server.close();

  console.log(`\n${results.length - failures}/${results.length} passed`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
