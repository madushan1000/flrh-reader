// Reading history.

import { clear, formatDuration, list as historyList, relativeTime } from '../history.ts';
import { h, notify, on } from '../ui/dom.ts';
import { moveCursor, viewHead } from './shared.ts';
import type { Ctx } from '../app.ts';

export async function renderHistory(ctx: Ctx): Promise<void> {
  const entries = await historyList(400);

  const listEl = h('ul', { class: 'rows', id: 'history-list' });
  for (const entry of entries) {
    const href =
      entry.kind === 'chapter'
        ? `#/book/${entry.id.split(':')[1]}?chapter=${entry.id.split(':')[2]}`
        : entry.kind === 'item'
          ? `#/item/${entry.id.slice(2)}`
          : entry.url
            ? `#/web/${encodeURIComponent(entry.url)}`
            : '#/';

    const pct = Math.round(entry.progress * 100);
    const track = h('div', { class: 'progress-track', title: `${pct}% read` });
    const span = h('span');
    span.style.width = `${pct}%`;
    track.appendChild(span);

    listEl.appendChild(
      h(
        'li',
        { class: `row${entry.finished ? ' read' : ''}`, dataset: { id: entry.id } },
        h(
          'a',
          { href },
          h('div', { class: 'title' }, h('span', null, entry.title)),
          h(
            'div',
            { class: 'meta' },
            entry.source ? h('span', null, entry.source) : null,
            h('span', null, relativeTime(entry.lastAt)),
            h('span', null, `${pct}%`),
            entry.readMs > 30_000 ? h('span', null, formatDuration(entry.readMs)) : null,
            entry.kind === 'chapter' ? h('span', null, 'epub') : null,
          ),
          track,
        ),
      ),
    );
  }

  const clearButton = h('button', { type: 'button', id: 'history-clear' }, 'clear history');
  clearButton.addEventListener('click', async () => {
    if (!confirm('Delete all reading history? Saved articles and books stay.')) return;
    await clear();
    notify('History cleared');
    await ctx.refreshChrome();
    await ctx.rerender();
  });

  ctx.main.appendChild(
    h(
      'div',
      { class: 'view' },
      viewHead('History', entries.length ? clearButton : null),
      entries.length
        ? listEl
        : h('p', { class: 'empty' }, 'Nothing read yet. Opened articles, pages and chapters appear here.'),
    ),
  );

  ctx.onDispose(
    on(document, 'keydown', (event) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (moveCursor(listEl, event.key)) event.preventDefault();
    }),
  );
}
