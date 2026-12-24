// App shell, routing and the hash based router.

import { all, STORES } from './db.ts';
import { listFeeds, refreshDue, unreadCounts } from './store.ts';
import { cachedSettings, onSettings, settings } from './settings.ts';
import type { Item } from './types.ts';
import { clear, h, notify, on } from './ui/dom.ts';
import { renderFeed, renderFeeds, renderInbox } from './views/lists.ts';
import { renderHistory } from './views/history.ts';
import { renderBook, renderLibrary } from './views/library.ts';
import { renderReader } from './views/reader.ts';
import { renderSettings } from './views/settings.ts';

export type Ctx = {
  /** Host element for the current view. */
  main: HTMLElement;
  /** The scrolling element (the whole main column). */
  scroller: HTMLElement;
  navigate(hash: string): void;
  refreshChrome(): Promise<void>;
  rerender(): Promise<void>;
  setReading(reading: boolean): void;
  applyAppearance(): void;
  onDispose(fn: () => void): void;
};

type Route =
  | { name: 'inbox' }
  | { name: 'feeds' }
  | { name: 'feed'; id: string }
  | { name: 'item'; id: string }
  | { name: 'web'; url: string }
  | { name: 'library' }
  | { name: 'book'; id: string; chapter: number; resume: boolean }
  | { name: 'history' }
  | { name: 'settings' };

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, '');
  const [path, query] = raw.split('?');
  const params = new URLSearchParams(query ?? '');
  const parts = path.split('/').filter(Boolean).map((p) => decodeURIComponent(p));

  if (parts.length === 0) return { name: 'inbox' };
  switch (parts[0]) {
    case 'feeds':
      return { name: 'feeds' };
    case 'feed':
      return { name: 'feed', id: parts[1] ?? '' };
    case 'item':
      return { name: 'item', id: parts[1] ?? '' };
    case 'web':
      return { name: 'web', url: parts.slice(1).join('/') };
    case 'library':
      return { name: 'library' };
    case 'book':
      return {
        name: 'book',
        id: parts[1] ?? '',
        chapter: Number(params.get('chapter') ?? '0') || 0,
        resume: !params.has('chapter'),
      };
    case 'history':
      return { name: 'history' };
    case 'settings':
      return { name: 'settings' };
    default:
      return { name: 'inbox' };
  }
}

export function applyAppearance(): void {
  const s = cachedSettings();
  const root = document.documentElement;
  root.style.setProperty('--read-size', `${s.fontSize}px`);
  root.style.setProperty('--measure', `${s.lineWidth}rem`);
  if (s.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', s.theme);
  document.body.classList.toggle('serif-off', !s.serif);
}

export async function start(): Promise<void> {
  await settings();
  applyAppearance();
  onSettings(() => applyAppearance());

  const app = document.getElementById('app');
  if (!app) throw new Error('#app is missing from index.html');

  const sidebar = buildSidebar();
  const scroller = h('main', { class: 'main', id: 'main' });
  clear(app);
  app.append(sidebar.element, scroller);

  // Narrow screens hide the sidebar behind this button; it opens as a drawer
  // over the content, so tapping anywhere outside it closes it again.
  const menuToggle = h('button', { type: 'button', class: 'menu-toggle', id: 'menu-toggle', title: 'Menu' }, 'menu');
  menuToggle.addEventListener('click', (event) => {
    event.stopPropagation();
    document.body.classList.toggle('show-sidebar');
  });
  document.body.appendChild(menuToggle);
  document.addEventListener('click', (event) => {
    if (!document.body.classList.contains('show-sidebar')) return;
    const target = event.target as Element | null;
    if (target?.closest('.sidebar, .menu-toggle')) return;
    document.body.classList.remove('show-sidebar');
  });

  let disposers: (() => void)[] = [];
  let renderToken = 0;

  const refreshChrome = async (): Promise<void> => {
    await sidebar.refresh();
    highlightNav(sidebar.element);
  };

  const ctx: Ctx = {
    main: scroller,
    scroller,
    navigate: (hash) => {
      if (location.hash === hash) void render();
      else location.hash = hash;
    },
    refreshChrome,
    rerender: () => render(),
    setReading: (reading) => {
      document.body.classList.toggle('reading', reading);
      document.body.classList.toggle('show-sidebar', false);
    },
    applyAppearance,
    onDispose: (fn) => {
      disposers.push(fn);
    },
  };

  const render = async (): Promise<void> => {
    const token = ++renderToken;
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // a failing cleanup must not block navigation
      }
    }
    disposers = [];

    const route = parseRoute(location.hash);
    const host = h('div', { class: 'view-host' });
    ctx.main = host;
    clear(scroller);
    scroller.appendChild(host);
    scroller.scrollTop = 0;
    ctx.setReading(false);

    const guarded: Ctx = { ...ctx, main: host, onDispose: (fn) => disposers.push(fn) };

    try {
      switch (route.name) {
        case 'inbox':
          await renderInbox(guarded);
          break;
        case 'feeds':
          await renderFeeds(guarded);
          break;
        case 'feed':
          await renderFeed(guarded, route.id);
          break;
        case 'item':
          await renderReader(guarded, { kind: 'item', id: route.id });
          break;
        case 'web':
          await renderReader(guarded, { kind: 'web', url: route.url });
          break;
        case 'library':
          await renderLibrary(guarded);
          break;
        case 'book':
          await renderBook(guarded, route.id, route.chapter, route.resume);
          break;
        case 'history':
          await renderHistory(guarded);
          break;
        case 'settings':
          await renderSettings(guarded);
          break;
      }
    } catch (err) {
      host.replaceChildren(
        h('div', { class: 'view' }, h('p', { class: 'empty' }, `Something went wrong: ${(err as Error).message}`)),
      );
    }

    if (token !== renderToken) {
      host.remove();
      return;
    }
    await refreshChrome();
    document.title = documentTitle(route);
  };

  on(window, 'hashchange', () => void render());

  on(document, 'keydown', (event) => {
    if (event.key !== 'Escape') return;
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    if (!document.body.classList.contains('reading')) return;
    if (history.length > 1) history.back();
    else location.hash = '#/';
  });

  await render();

  // Refresh feeds in the background, then update counts if anything arrived.
  const prefs = await settings();
  if (prefs.refreshMinutes > 0) {
    void refreshDue()
      .then(async (result) => {
        if (result.added > 0) {
          notify(`${result.added} new item${result.added === 1 ? '' : 's'}`);
          await refreshChrome();
          const route = parseRoute(location.hash);
          if (route.name === 'inbox') await render();
        }
      })
      .catch(() => undefined);
  }
}

function documentTitle(route: Route): string {
  switch (route.name) {
    case 'settings':
      return 'settings · reader';
    case 'library':
      return 'library · reader';
    case 'history':
      return 'history · reader';
    case 'feeds':
      return 'feeds · reader';
    default:
      return 'reader';
  }
}

type Sidebar = {
  element: HTMLElement;
  refresh: () => Promise<void>;
};

function buildSidebar(): Sidebar {
  const nav = h('nav');
  const inboxLink = navLink('#/', 'Inbox');
  const inboxCount = h('span', { class: 'count', id: 'inbox-count' }, '');
  inboxLink.appendChild(inboxCount);
  nav.append(inboxLink, navLink('#/feeds', 'Feeds'), navLink('#/library', 'Library'), navLink('#/history', 'History'));

  const urlInput = h('input', {
    type: 'text',
    placeholder: 'open a url…',
    id: 'open-url',
    spellcheck: false,
    autocomplete: 'off',
  });
  const openForm = h('form', { class: 'open-form' }, urlInput);
  openForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = urlInput.value.trim();
    if (!value) return;
    const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    try {
      new URL(withScheme);
    } catch {
      notify('That does not look like a URL.', 'error');
      return;
    }
    urlInput.value = '';
    location.hash = `#/web/${encodeURIComponent(withScheme)}`;
  });

  const feedHeader = h('h2', null, 'Feeds');
  const addFeed = h('button', { type: 'button', title: 'Add a feed' }, 'add');
  addFeed.addEventListener('click', () => {
    location.hash = '#/feeds';
  });
  feedHeader.appendChild(addFeed);

  const feedList = h('ul', { class: 'feed-list', id: 'sidebar-feeds' });
  const foot = h(
    'div',
    { class: 'foot' },
    h('a', { href: '#/settings', id: 'nav-settings' }, 'Settings'),
  );

  const element = h('aside', { class: 'sidebar', id: 'sidebar' }, nav, openForm, feedHeader, feedList, foot);

  const refresh = async (): Promise<void> => {
    const [feeds, counts, items] = await Promise.all([
      listFeeds(),
      unreadCounts(),
      all<Item>(STORES.items),
    ]);
    const total = items.filter((i) => i.status === 'new').length;
    inboxCount.textContent = total ? String(total) : '';

    clear(feedList);
    for (const feed of feeds) {
      const link = h('a', { href: `#/feed/${feed.id}` }, h('span', { class: 'name' }, feed.title));
      const unread = counts.get(feed.id) ?? 0;
      if (unread > 0) link.appendChild(h('span', { class: 'count' }, String(unread)));
      feedList.appendChild(h('li', null, link));
    }
    if (feeds.length === 0) {
      feedList.appendChild(h('li', { class: 'muted small' }, 'no feeds yet'));
    }
    highlightNav(element);
  };

  return { element, refresh };
}

function navLink(href: string, label: string): HTMLAnchorElement {
  return h('a', { href, dataset: { route: href } }, label);
}

function highlightNav(sidebar: HTMLElement): void {
  const current = location.hash || '#/';
  for (const link of Array.from(sidebar.querySelectorAll<HTMLAnchorElement>('nav a, #sidebar-feeds a'))) {
    const href = link.getAttribute('href') ?? '';
    const isActive =
      href === '#/'
        ? current === '#/' || current === ''
        : current === href || current.startsWith(`${href}?`);
    if (isActive) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
