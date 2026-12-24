# flrh-reader

A minimal, backend-free reading app for RSS feeds, arbitrary web pages and EPUB
books. Everything runs in the browser and is stored locally; the only network
traffic is the content you asked for and Mozilla's translation models when you
use translation.

Static files, no server: it builds to `dist/` and runs happily from GitHub Pages.

## What it does

- **RSS / Atom / JSON feeds** — add by feed URL or by site URL (the feed is
  discovered from `<link rel="alternate">`). Feeds refresh on open, and entries
  are kept locally with unread state.
- **Reader mode for sites without feeds** — any URL can be opened as a
  Firefox-reader-mode style document: content extracted with Mozilla's
  Readability, then site chrome removed in two passes (elements that cannot be
  article content are deleted before extraction; link farms, share bars and
  teaser lists are pruned after it). Images and links are absolutised.
- **EPUB** — drop an EPUB into the library; chapters are sanitised, in-archive
  images are resolved from the zip, and reading resumes on the last chapter.
- **Reading history** — every article, page and chapter is recorded with
  progress, time spent and last-read time, and the reader restores your position.
  Each entry has a `×` that deletes the entry together with its saved copy.
- **Local translation, word by word** — like FLRH: click a word to get its
  translation written above the line, click it again to take it back out, select
  a phrase to translate all of it, middle click to drop a whole translation.
  Mozilla's bergamot-translator WASM and Mozilla's own models, on your machine.
- **Text to speech** — Web Speech API, always in the document's own language.
- **No flashy UI** — a thin sidebar, one column of text, no chrome while reading.

## Data stays local

Everything lives in IndexedDB (`flrh-reader`): feeds, items, extracted
documents, books, chapters, history and settings. Nothing is uploaded. Use
Settings → Data to see how much space it takes or to delete all of it.

## Translation

- Translator: [bergamot-translator](https://github.com/browsermt/bergamot-translator)
  WASM, vendored from the `@browsermt/bergamot-translator` npm package by
  `scripts/sync-bergamot.mjs` on every `dev`/`build`, so it is served from your
  own origin.
- Models: downloaded straight from Mozilla, from the same Remote Settings
  collection Firefox uses, not from a third-party mirror:
  - records: `firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records`
  - files: `firefox-settings-attachments.cdn.mozilla.net/<attachment>`
  - models themselves are the trained artefacts of
    [mozilla/translations](https://github.com/mozilla/translations) and
    [mozilla/firefox-translations-models](https://github.com/mozilla/firefox-translations-models)
- `src/models.ts` evaluates the collection's `filter_expression` values for a
  desktop release client, then picks the newest stable version of each language
  pair that ships a model, a lexical shortlist and a vocabulary.
- Direct pairs are used when they exist, otherwise translation pivots through
  English. Model files are fetched once and cached by the browser (the CDN sends
  `immutable`), translated strings are cached in IndexedDB.

### How the word translation works

`src/reading/words.ts` is a port of FLRH's interaction model:

- blocks are split into word spans, and the spans are bucketed into **visual
  rows** by their measured top, not by the inline element they happen to sit in
- an annotated row reserves its annotation space by growing every word of that
  row with the same `padding-top`, so a row that a link, `<em>` or `<strong>`
  breaks into fragments still moves as one row instead of staircasing down the
  paragraph
- clicking a word creates a group; groups merge with already translated
  neighbours, so a click never breaks a phrase apart
- clicking a translated word removes it from its group, then re-translates the
  runs on either side of the gap
- clicking an annotation removes just that translation
- selecting text and releasing the mouse translates the selection, one group per
  paragraph, and drops the native highlight; words of an existing translation
  that the selection does not cover are rebuilt as their own groups, so catching
  a word with the mouse splits the sentence instead of deleting it
- middle clicking a translated word or annotation drops the whole group
- `clear` releases every reserved annotation row and cancels translations still
  in flight, so nothing arrives after you have cleared
- annotations are set in the accent colour at 0.88em, shrunk further, label by
  label, when one does not fit the width of the text column - never below 0.7em,
  where clipping with the full text in the title is the better trade
- a group that spans several rows has its translation split between them in
  proportion to the words it holds in each, each part anchored at the first word
  of its group on that row; labels that would collide are packed into a second
  annotation row and the whole row grows to match
- a label never spills out of the column, so the reading measure is not broken by
  a long translation

The source and target language are picked in the reader bar (`lang: auto` follows
the document's own language). The target list only offers models Mozilla
publishes for that source, labelled with the model version (`English · v1.0`) or
`via en` when the pair has to pivot through English, and changing it
re-translates the annotations already on screen.

Text to speech reads the original text only, starting at the first sentence in
view rather than the top of the article. The voice list lives in the reader bar
and is filtered to voices matching the document language; Settings keeps the
rate, not the voice.

## Saved copies

An extracted page is stored in `docs` and reopened from there, which is instant
and works offline, but also means a copy saved by an older extraction keeps
looking the way it did when it was saved. Two ways out:

- `refetch` in the reader bar (or `r`) throws the saved copy away and fetches the
  page again, in place
- `×` on a History row deletes the entry and its saved copy, so the next visit
  extracts from scratch

## Fetching other sites from a static page

GitHub Pages cannot proxy anything, so cross-origin reads are attempted in this
order (see `src/net.ts`):

1. a direct `fetch` (works for CORS-enabled feeds and same-origin content),
2. the proxy that last worked, then the configured raw proxies
   (`https://api.allorigins.win/raw?url={url}` by default, plus
   `corsproxy.io` and `api.codetabs.com`),
3. for pages only, "reader" proxies (`https://r.jina.ai/` by default), asked for
   **rendered HTML** with `X-Return-Format: html`. That is the only way a static
   page can read a site that builds its body with JavaScript.

When a fetched page is an empty shell (markup but almost no text) and extraction
found less than 60 words, the reader retries it through a reader proxy and keeps
whichever extraction found more of the article. A markdown answer is still
accepted: it is converted to HTML and run through the same Readability pass.

Public proxies come and go. Settings → Network lets you list your own; the app
remembers the one that answered last and tries it first. If everything fails the
reader says so instead of showing a blank page.

## The reader bar

One row, one fixed height, divided into four groups by hairlines:

```
←  site name │ German → English · v1.0  translate  clear │ speak  voice │ refetch  original  status
```

The left group takes the slack (and never shrinks below the back arrow). Only
the voice name, the language pair and the status text are allowed to narrow;
every button keeps its width, so nothing is clipped mid-glyph. Below 1080px the
"original" link goes and below 960px the site name and status go. Below 700px
one row no longer holds the controls, so the bar becomes two fixed rows -
back │ language pair, translate, clear above speak, voice │ refetch - and a
phone keeps every control on screen. Below 400px the arrow between the
languages goes, which buys the language names the room to spell themselves out.
Each band is a fixed layout, so the bar never reflows while you read.

## Keys and mouse

Lists: `j` / `k` move, `Enter` opens. Anywhere: `Esc` goes back. In the reader:
`t` translates everything, `s` speaks, `o` opens the original page, `r` fetches
the page again.

Translation with the mouse: click a word, drag to select a phrase, click a
translated word to drop it from its group, click an annotation to remove it,
middle click to clear a whole translation.

On a phone the same gestures are taps: tap a word to translate it, tap the
translation to drop it, and use "clear" in the bar to drop all of them.

A narrow screen has no sidebar, so the page heading carries the way into it at
the top left: a menu icon, a breadcrumb separator, then the section you are in
("Inbox", "Feeds", "Test Feed"). Tapping the icon opens the sections as a drawer
over the page. The heading sticks to the top, so it stays reachable down a long
list, and the drawer closes on a tap anywhere outside it. Reading drops the
heading entirely; the reader bar's back arrow is the way out.

## Development

```bash
npm install
npm run dev      # http://localhost:5173
npm test         # headless Firefox end-to-end suite
npm run build    # type-check + static build into dist/
npm run serve    # serve dist/ on the LAN, e.g. http://192.168.0.21:8080/
```

`npm run serve` binds `0.0.0.0:8080` (`--port`, `--host`) and prints the LAN
addresses, which is handy for trying the reader on a phone.

The first load is ~41 kB of gzipped JavaScript. Readability (11 kB gzip), marked
(20 kB gzip) and JSZip (28 kB gzip) are split into chunks that are only fetched
when a page is extracted, a reader proxy is used, or an EPUB is opened.

`dist/` is 5.4 MB, and 5.1 MB of that is one file:
`bergamot/bergamot-translator-worker.wasm`, the translation engine. It is not on
the critical path — it is fetched the first time you translate something and then
kept by the browser's HTTP cache and the service's `immutable` headers. It gzips
to 1.7 MB, so a build that stores it pre-compressed and inflates it in the worker
would cut that first download by two thirds.

The test suite drives the Firefox installed on the system through Puppeteer
(`/usr/lib64/firefox/firefox` by default, override with `FIREFOX_BIN`). It serves
the production build and the fixtures from one origin, so feeds, pages and EPUBs
are fetched without any proxy.

```bash
npm run build && npm test
TEST_TRANSLATION=1 npm test   # also downloads Mozilla models and translates a word
```

Word translation, the language and voice pickers and the extraction filters are
tested offline: the suite replaces the model service and the translation worker
with deterministic fakes, so only `TEST_TRANSLATION` needs the network.

Fixtures live in `tests/fixtures/`; `tests/make-epub.mjs` generates `book.epub`.

## Layout

```
src/
  app.ts        shell, routing, keyboard
  store.ts      feeds, items, documents, books (application layer)
  db.ts         IndexedDB wrapper
  net.ts        direct + proxy fetching
  feed.ts       RSS / Atom / JSON Feed parsing, feed discovery
  extract.ts    Readability extraction, language guess, reader-markdown path
  article-clean.ts  site chrome stripping and link-farm pruning
  reading/words.ts  FLRH style word level translation and annotations
  sanitize.ts   DOMPurify configuration, URL absolutisation
  epub.ts       EPUB parsing and in-archive asset resolution
  models.ts     Mozilla model registry (Remote Settings)
  translate.ts  worker client, model loading, translation cache
  tts.ts        Web Speech playback with sentence highlighting
  history.ts    progress, time spent, per-book resume
  views/        inbox, feeds, reader, library, history, settings
public/bergamot generated by scripts/sync-bergamot.mjs (wasm worker)
tests/          server, fixtures, EPUB generator, end-to-end suite
```

## Deploying to GitHub Pages

Assets are referenced relatively and routing is hash based, so any path works —
a project page (`user.github.io/flrh-reader/`) or a custom domain.

With GitHub Actions, push to `main` and the included workflow builds `dist/` and
publishes it. Manually:

```bash
npm run build
npx gh-pages -d dist    # or: git subtree push --prefix dist origin gh-pages
```

## Licence

Application code: AGPL-3.0. The vendored bergamot-translator WASM worker keeps
its own MPL-2.0 licence (see `public/bergamot/LICENSE`); the translation models
are published by Mozilla.
