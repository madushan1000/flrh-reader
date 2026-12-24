// Shared helpers for the list-style views (inbox, feed, history).

import { htmlToText } from '../sanitize.ts';
import type { Item } from '../types.ts';
import { h } from '../ui/dom.ts';
import { relativeTime } from '../history.ts';

export function summarise(html: string | undefined, max = 220): string {
  if (!html) return '';
  const text = htmlToText(html).replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

export function itemRow(item: Item, opts: { feedTitle?: string; showFeed?: boolean; progress?: number } = {}): HTMLLIElement {
  const classes = ['row'];
  if (item.status !== 'new') classes.push('read');
  const row = h('li', { class: classes.join(' '), dataset: { id: item.id } });
  const title = h('div', { class: 'title' });
  if (item.status === 'new') title.appendChild(h('span', { class: 'dot' }));
  title.appendChild(h('span', null, item.title));

  const meta = h('div', { class: 'meta' });
  if (opts.showFeed && opts.feedTitle) meta.appendChild(h('span', null, opts.feedTitle));
  meta.appendChild(h('span', null, relativeTime(item.publishedAt)));
  if (item.author) meta.appendChild(h('span', null, item.author));

  row.appendChild(
    h('a', { href: `#/item/${item.id}` }, title, meta, summarise(item.summaryHtml) ? h('div', { class: 'summary' }, summarise(item.summaryHtml)) : null),
  );

  if (opts.progress !== undefined && opts.progress > 0) {
    const pct = Math.round(Math.min(1, opts.progress) * 100);
    row.querySelector('a')?.appendChild(
      h('div', { class: 'progress-track', title: `${pct}% read` }, h('span', { class: '', dataset: { progress: String(pct) } })),
    );
    const span = row.querySelector<HTMLElement>('.progress-track span');
    if (span) span.style.width = `${pct}%`;
  }
  return row;
}

/**
 * Keyboard navigation for a list of rows: j/k to move, Enter to open.
 * Returns false when the key was not handled.
 */
export function moveCursor(container: HTMLElement, key: string): boolean {
  const rows = Array.from(container.querySelectorAll<HTMLElement>('.row'));
  if (rows.length === 0) return false;
  const current = rows.findIndex((r) => r.classList.contains('focused'));
  let next = current;
  if (key === 'j' || key === 'ArrowDown') next = Math.min(rows.length - 1, current + 1);
  else if (key === 'k' || key === 'ArrowUp') next = Math.max(0, current === -1 ? 0 : current - 1);
  else if (key === 'Enter') {
    const link = rows[Math.max(0, current)]?.querySelector('a');
    if (link instanceof HTMLAnchorElement) {
      link.click();
      return true;
    }
    return false;
  } else return false;

  rows.forEach((r) => r.classList.remove('focused'));
  const row = rows[next];
  row.classList.add('focused');
  row.scrollIntoView({ block: 'nearest' });
  return true;
}

/** Three lines, drawn rather than typed: the way into the sections. */
function menuIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const y of [4, 8, 12]) {
    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', `M2.5 ${y}h11`);
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.4');
    line.setAttribute('stroke-linecap', 'round');
    svg.appendChild(line);
  }
  return svg;
}

/**
 * The section heading. A narrow screen has no sidebar, so the heading carries
 * the way into it: an icon and the section name at the top left, which stay put
 * while the list scrolls.
 */
export function viewHead(title: string, ...actions: (Node | null)[]): HTMLElement {
  const menu = h(
    'button',
    {
      type: 'button',
      class: 'menu-toggle',
      id: 'menu-toggle',
      title: 'Sections',
      'aria-label': 'Sections',
      'aria-expanded': 'false',
    },
    menuIcon(),
  );
  const bar = h('div', { class: 'view-head' }, menu, h('h1', null, title));
  const box = h('div', { class: 'actions' });
  for (const action of actions) if (action) box.appendChild(action);
  if (box.childNodes.length) bar.appendChild(box);
  return bar;
}
