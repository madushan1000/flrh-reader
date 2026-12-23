// EPUB library.

import { latestForBook } from '../history.ts';
import { getBook, importBook, listBooks, removeBook } from '../store.ts';
import { h, notify } from '../ui/dom.ts';
import { renderReader } from './reader.ts';
import { viewHead } from './shared.ts';
import type { Ctx } from '../app.ts';

export async function renderLibrary(ctx: Ctx): Promise<void> {
  const books = await listBooks();

  const input = h('input', {
    type: 'file',
    accept: '.epub,application/epub+zip',
    multiple: true,
    id: 'epub-input',
    style: 'display:none',
  });

  const addButton = h('button', { type: 'button', id: 'btn-add-epub' }, 'add epub');
  const status = h('span', { class: 'small muted', id: 'library-status' });

  const pick = (): void => input.click();
  addButton.addEventListener('click', pick);

  input.addEventListener('change', async () => {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length === 0) return;
    for (const file of files) {
      addButton.disabled = true;
      status.textContent = `importing ${file.name}…`;
      try {
        const book = await importBook(file, (pct, label) => {
          status.textContent = `${file.name}: ${label} ${pct}%`;
        });
        notify(`Added ${book.title}`);
      } catch (err) {
        notify(`${file.name}: ${(err as Error).message}`, 'error', 6000);
      }
    }
    addButton.disabled = false;
    status.textContent = '';
    await ctx.rerender();
  });

  const grid = h('ul', { class: 'books', id: 'book-grid' });
  const progress = new Map<string, number>();
  for (const book of books) {
    const entry = await latestForBook(book.id);
    if (entry) progress.set(book.id, entry.progress);
  }

  for (const book of books) {
    const remove = h('button', { type: 'button', class: 'small' }, 'remove');
    remove.addEventListener('click', async (event) => {
      event.preventDefault();
      if (!confirm(`Remove ${book.title} from the library?`)) return;
      await removeBook(book.id);
      await ctx.rerender();
    });

    const pct = progress.get(book.id);
    grid.appendChild(
      h(
        'li',
        null,
        h(
          'a',
          { href: `#/book/${book.id}` },
          h(
            'div',
            { class: 'cover' },
            book.cover ? h('img', { src: book.cover, alt: '' }) : book.title.slice(0, 40),
          ),
          h('div', { class: 'book-title' }, book.title),
          h('div', { class: 'book-meta' }, book.author || 'unknown author'),
          h(
            'div',
            { class: 'book-meta' },
            `${book.chapterCount} chapter${book.chapterCount === 1 ? '' : 's'}`,
            pct && pct > 0.02 ? ` · ${Math.round(pct * 100)}%` : '',
          ),
        ),
        remove,
      ),
    );
  }

  ctx.main.appendChild(
    h(
      'div',
      { class: 'view' },
      viewHead('Library', addButton),
      status,
      books.length ? grid : h('p', { class: 'empty' }, 'No books yet. Add an EPUB to read it here, offline.'),
      input,
      h('p', { class: 'hint' }, 'Books are unpacked and stored in this browser only.'),
    ),
  );
}

export async function renderBook(
  ctx: Ctx,
  bookId: string,
  chapter: number,
  resume = false,
): Promise<void> {
  const book = await getBook(bookId);
  if (!book) {
    ctx.main.appendChild(h('div', { class: 'view' }, h('p', { class: 'empty' }, 'Book not found.')));
    return;
  }
  const remembered = resume ? await latestForBook(bookId) : null;
  const wanted = remembered ? remembered.chapter : chapter;
  const index = Math.max(0, Math.min(book.chapterCount - 1, wanted));
  await renderReader(ctx, { kind: 'chapter', bookId, index });
}
