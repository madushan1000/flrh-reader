// Inbox and per-feed item lists.

import { relativeTime } from '../history.ts';
import {
  addFeed,
  inbox,
  itemsForFeed,
  listFeeds,
  markAllRead,
  refreshDue,
  refreshFeed,
  removeFeed,
  unreadCounts,
} from '../store.ts';
import { put, STORES } from '../db.ts';
import { h, notify, on } from '../ui/dom.ts';
import { itemRow, moveCursor, viewHead } from './shared.ts';
import type { Ctx } from '../app.ts';

export async function renderInbox(ctx: Ctx): Promise<void> {
  const [items, feeds] = await Promise.all([inbox(200), listFeeds()]);
  const titles = new Map(feeds.map((f) => [f.id, f.title]));

  const list = h('ul', { class: 'rows', id: 'item-list' });
  for (const item of items) {
    list.appendChild(itemRow(item, { showFeed: true, feedTitle: titles.get(item.feedId) }));
  }

  const view = h(
    'div',
    { class: 'view' },
    viewHead(
      'Inbox',
      items.length ? null : h('span', { class: 'muted small' }, 'nothing unread'),
    ),
    items.length
      ? list
      : h(
          'p',
          { class: 'empty' },
          feeds.length
            ? 'Nothing unread. New entries appear when feeds refresh.'
            : 'No feeds yet. Add one in Feeds, or open any web page with the open-any-url field.',
        ),
  );

  ctx.main.appendChild(view);
  ctx.onDispose(
    on(document, 'keydown', (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (moveCursor(list, event.key)) event.preventDefault();
    }),
  );
}

export async function renderFeed(ctx: Ctx, feedId: string): Promise<void> {
  const feeds = await listFeeds();
  const feed = feeds.find((f) => f.id === feedId);
  if (!feed) {
    ctx.main.appendChild(h('div', { class: 'view' }, h('p', { class: 'empty' }, 'This feed no longer exists.')));
    return;
  }

  const items = await itemsForFeed(feedId);
  const list = h('ul', { class: 'rows', id: 'item-list' });
  for (const item of items) list.appendChild(itemRow(item));

  const refresh = h('button', { type: 'button', id: 'feed-refresh' }, 'refresh');
  refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    try {
      const added = await refreshFeed(feed);
      notify(added ? `${added} new item${added === 1 ? '' : 's'}` : 'no new items');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      await ctx.refreshChrome();
      await ctx.rerender();
    }
  });

  const markRead = h('button', { type: 'button', id: 'feed-mark-read' }, 'mark all read');
  markRead.addEventListener('click', async () => {
    await markAllRead(feedId);
    await ctx.refreshChrome();
    await ctx.rerender();
  });

  const unsubscribe = h('button', { type: 'button', id: 'feed-delete' }, 'remove feed');
  unsubscribe.addEventListener('click', async () => {
    if (!confirm(`Remove ${feed.title} and its saved items?`)) return;
    await removeFeed(feedId);
    await ctx.refreshChrome();
    ctx.navigate('#/');
  });

  const view = h(
    'div',
    { class: 'view' },
    viewHead(feed.title, refresh, markRead, unsubscribe),
    feed.lastError ? h('p', { class: 'hint' }, `Last refresh failed: ${feed.lastError}`) : null,
    h(
      'p',
      { class: 'hint' },
      ...([
        feed.siteUrl ? h('a', { href: feed.siteUrl, target: '_blank', rel: 'noopener noreferrer' }, 'site') : null,
        h('span', null, `${items.length} item${items.length === 1 ? '' : 's'}`),
        feed.lastFetchedAt ? h('span', null, `fetched ${relativeTime(feed.lastFetchedAt)} ago`) : null,
      ].filter(Boolean) as Node[]),
    ),
    items.length ? list : h('p', { class: 'empty' }, 'No items yet.'),
  );

  ctx.main.appendChild(view);
  ctx.onDispose(
    on(document, 'keydown', (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (moveCursor(list, event.key)) event.preventDefault();
    }),
  );
}

export async function renderFeeds(ctx: Ctx): Promise<void> {
  const [feeds, counts] = await Promise.all([listFeeds(), unreadCounts()]);

  const rows = h('ul', { class: 'rows' });
  for (const feed of feeds) {
    const actions = h('div', { class: 'meta' });
    const edit = h('button', { type: 'button' }, 'rename');
    edit.addEventListener('click', async () => {
      const title = prompt('Feed title', feed.title);
      if (!title) return;
      await put(STORES.feeds, { ...feed, title });
      await ctx.refreshChrome();
      await ctx.rerender();
    });
    const del = h('button', { type: 'button' }, 'remove');
    del.addEventListener('click', async () => {
      if (!confirm(`Remove ${feed.title} and its saved items?`)) return;
      await removeFeed(feed.id);
      await ctx.refreshChrome();
      await ctx.rerender();
    });
    actions.appendChild(edit);
    actions.appendChild(del);

    rows.appendChild(
      h(
        'li',
        { class: 'row' },
        h(
          'div',
          { style: 'padding:0.7rem 0.1rem' },
          h(
            'div',
            { class: 'title' },
            h('a', { href: `#/feed/${feed.id}` }, feed.title),
            h('span', { class: 'count' }, String(counts.get(feed.id) ?? 0)),
          ),
          h(
            'div',
            { class: 'meta' },
            h('span', null, feed.url),
            feed.lastError ? h('span', { style: 'color:#8b1f1f' }, 'error') : null,
          ),
          actions,
        ),
      ),
    );
  }

  const refreshAll = h('button', { type: 'button' }, 'refresh all');
  refreshAll.addEventListener('click', async () => {
    refreshAll.disabled = true;
    const result = await refreshDue(true);
    notify(`${result.added} new item${result.added === 1 ? '' : 's'}${result.failed ? `, ${result.failed} failed` : ''}`);
    await ctx.refreshChrome();
    await ctx.rerender();
  });

  const urlInput = h('input', {
    type: 'text',
    id: 'feed-url',
    placeholder: 'https://example.com/feed.xml — or any site to find its feed',
    spellcheck: false,
    autocomplete: 'off',
  });
  const submit = h('button', { type: 'submit', id: 'add-feed-submit' }, 'add feed');
  const form = h('form', { class: 'form-row', id: 'add-feed-form' }, urlInput, submit);
  const status = h('p', { class: 'status-line', id: 'add-feed-status' });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = urlInput.value.trim();
    if (!value) return;
    submit.disabled = true;
    status.textContent = 'looking for a feed…';
    try {
      const feed = await addFeed(value);
      status.textContent = '';
      urlInput.value = '';
      notify(`Added ${feed.title}`);
      await ctx.refreshChrome();
      await ctx.rerender();
    } catch (err) {
      status.textContent = (err as Error).message;
    } finally {
      submit.disabled = false;
    }
  });

  ctx.main.appendChild(
    h(
      'div',
      { class: 'view' },
      viewHead('Feeds', refreshAll),
      form,
      status,
      feeds.length ? rows : h('p', { class: 'empty' }, 'No feeds yet. Paste a feed or site URL above.'),
    ),
  );
}
