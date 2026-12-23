// Word level translation, modelled on FLRH.
//
// The article body is split into word spans, and the words are bucketed into
// visual rows by their measured top. A translated group reserves one annotation
// row above the text it belongs to: every word of a row gets the same
// `padding-top`, so a row that is split across inline elements (a link, an
// <em>, a footnote span) still moves as one - that is what keeps annotations
// from staircasing down the paragraph.
//
// Interactions (the ones FLRH has):
//   click a word            translate it, absorbing translated neighbours
//   click a translated word take it out of its group, re-translating the rest
//   select text + release   translate everything selected, grouped per paragraph
//   click an annotation     remove that group
//   middle click a word     remove the whole group under the cursor
//
// A group that covers several visual rows has its translation split between
// them in proportion to how many of its words each row holds, so the target
// sentence keeps its reading order across line breaks.

import { uid } from '../db.ts';

const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’.\-]*|[^\p{L}\p{N}\s]+|\s+/gu;
const SKIP_TAGS = new Set(['A', 'CODE', 'PRE', 'SUP', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT']);

/** Two words further apart than this vertically are on different rows. */
const ROW_TOLERANCE = 3;
/** Smallest horizontal clearance between two annotations on the same row. */
const ANNOTATION_GAP = 12;
/** A drag that ends on a word also fires a click; ignore it this soon after. */
const CLICK_AFTER_SELECTION_MS = 300;
/**
 * A label is allowed to shrink so that it fits the width of the text column,
 * but only this far: below it the gloss stops being comfortable to read, and
 * clipping (with the full text in the title) is the better trade.
 */
const MIN_LABEL_SCALE = 0.8;

export type WordTranslatorOptions = {
  /** Element holding the article body. */
  container: HTMLElement;
  /** Element that scrolls, used for lazy spanification. */
  scroller?: HTMLElement;
  translate: (text: string) => Promise<string>;
  onError?: (error: Error) => void;
};

type Group = { id: string; words: HTMLElement[]; text: string; translation: string };
type Row = { words: HTMLElement[]; top: number };
type Entry = { groupId: string; anchor: HTMLElement; text: string };

export class WordTranslator {
  private container: HTMLElement;
  private scroller?: HTMLElement;
  private translate: (text: string) => Promise<string>;
  private onError?: (error: Error) => void;

  private blocks = new Map<HTMLElement, HTMLElement[]>();
  private wordBlock = new WeakMap<HTMLElement, HTMLElement>();
  private wordGroup = new WeakMap<HTMLElement, string>();
  private groups = new Map<string, Group>();
  /** Annotations currently in the DOM, by group id. */
  private rendered = new Map<string, HTMLElement[]>();
  private observer: IntersectionObserver | null = null;
  /** When a selection was last translated, to ignore the click that follows. */
  private selectionAt = 0;
  private listening = false;
  private busy = false;
  private stopped = false;
  /** Bumped by clearAll: translations that started before a clear are dropped. */
  private generation = 0;

  constructor(options: WordTranslatorOptions) {
    this.container = options.container;
    this.scroller = options.scroller;
    this.translate = options.translate;
    this.onError = options.onError;
  }

  // ---------------------------------------------------------------- spanify

  /** Candidate blocks: prose elements that hold real text. */
  private candidateBlocks(): HTMLElement[] {
    const selector = 'p, li, blockquote, figcaption, h1, h2, h3, h4, h5, h6, td, dd, dt';
    return Array.from(this.container.querySelectorAll<HTMLElement>(selector)).filter((el) => {
      if (el.closest('.tr-annotation')) return false;
      for (let parent = el.parentElement; parent && parent !== this.container; parent = parent.parentElement) {
        if (parent.matches(selector)) return false;
      }
      const text = (el.textContent ?? '').trim();
      return text.length > 1 && /[\p{L}]/u.test(text);
    });
  }

  /** Start spanifying blocks as they come near the viewport. */
  attach(): void {
    if (typeof IntersectionObserver === 'function') {
      this.observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            this.observer?.unobserve(entry.target);
            this.spanify(entry.target as HTMLElement);
          }
        },
        { root: this.scroller ?? null, rootMargin: '250% 0px' },
      );
      for (const block of this.candidateBlocks()) this.observer.observe(block);
    } else {
      for (const block of this.candidateBlocks()) this.spanify(block);
    }
    this.listen();
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    this.container.addEventListener('click', this.onClick);
    this.container.addEventListener('auxclick', this.onAuxClick);
    document.addEventListener('mouseup', this.onMouseUp);
  }

  private unlisten(): void {
    if (!this.listening) return;
    this.listening = false;
    this.container.removeEventListener('click', this.onClick);
    this.container.removeEventListener('auxclick', this.onAuxClick);
    document.removeEventListener('mouseup', this.onMouseUp);
  }

  /** Split a block into word spans. Rows are computed from geometry later. */
  spanify(block: HTMLElement): void {
    if (this.blocks.has(block)) return;

    const parents = new Set<HTMLElement>();
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if ((node.nodeValue ?? '').trim() === '') return NodeFilter.FILTER_REJECT;
        if (parent.closest('.tr-annotation')) return NodeFilter.FILTER_REJECT;
        for (let up: Element | null = parent; up && up !== block; up = up.parentElement) {
          if (SKIP_TAGS.has(up.tagName)) return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = (node as Text).parentElement;
      if (parent) parents.add(parent);
    }

    for (const parent of parents) this.tokenize(parent);
    const words = Array.from(block.querySelectorAll<HTMLElement>('.tr-w'));
    this.blocks.set(block, words);
    for (const word of words) this.wordBlock.set(word, block);
  }

  private tokenize(parent: HTMLElement): void {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      const text = node.nodeValue ?? '';
      if (!text.trim()) continue;
      const fragment = document.createDocumentFragment();
      for (const match of text.matchAll(WORD_RE)) {
        const token = match[0];
        if (/^\s+$/u.test(token)) {
          fragment.appendChild(document.createTextNode(token));
        } else if (/^[\p{L}\p{N}]/u.test(token)) {
          const span = document.createElement('span');
          span.className = 'tr-w';
          span.textContent = token;
          fragment.appendChild(span);
        } else {
          fragment.appendChild(document.createTextNode(token));
        }
      }
      parent.replaceChild(fragment, node);
    }
  }

  // ---------------------------------------------------------------- rows

  /** Bucket a block's words into the visual rows they are painted on. */
  private rowsOf(block: HTMLElement): Row[] {
    const words = (this.blocks.get(block) ?? []).filter((word) => word.isConnected);
    const rows: Row[] = [];
    let current: Row | null = null;
    for (const word of words) {
      const top = word.getBoundingClientRect().top;
      if (!current || Math.abs(top - current.top) > ROW_TOLERANCE) {
        current = { words: [], top };
        rows.push(current);
      }
      current.words.push(word);
    }
    return rows;
  }

  /** Set the number of annotation rows reserved above a visual row. */
  private setRowPadding(row: Row, count: number): void {
    for (const word of row.words) {
      if (count > 0) {
        word.classList.add('tr-padded');
        word.style.setProperty('--tr-rows', String(count));
      } else {
        word.classList.remove('tr-padded');
        word.style.removeProperty('--tr-rows');
      }
    }
  }

  // ---------------------------------------------------------------- groups

  private blockOf(word: HTMLElement): HTMLElement | null {
    return this.wordBlock.get(word) ?? null;
  }

  private groupOf(word: HTMLElement): string | null {
    return this.wordGroup.get(word) ?? null;
  }

  private setGroup(word: HTMLElement, id: string | null): void {
    if (id) {
      this.wordGroup.set(word, id);
      word.classList.add('tr-grouped');
      word.dataset.group = id;
    } else {
      this.wordGroup.delete(word);
      word.classList.remove('tr-grouped');
      delete word.dataset.group;
    }
  }

  private groupWords(members: HTMLElement[]): string {
    if (members.length === 0) return '';
    const range = document.createRange();
    range.setStartBefore(members[0]);
    range.setEndAfter(members[members.length - 1]);
    // Annotations live inside their anchor word, so reading the range straight
    // would feed previous translations back into the translator.
    const fragment = range.cloneContents();
    for (const el of Array.from(fragment.querySelectorAll('.tr-annotation'))) el.remove();
    return (fragment.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  /** Contiguous runs of words: a gap or a paragraph change starts a new run. */
  private splitRuns(words: HTMLElement[]): HTMLElement[][] {
    const runs: HTMLElement[][] = [];
    let current: HTMLElement[] = [];
    let lastBlock: HTMLElement | null = null;
    let lastIndex = Number.NaN;
    for (const word of words) {
      const block = this.blockOf(word);
      const index = block ? (this.blocks.get(block) ?? []).indexOf(word) : -1;
      const broken = block !== lastBlock || index !== lastIndex + 1;
      if (current.length > 0 && broken) {
        runs.push(current);
        current = [];
      }
      current.push(word);
      lastBlock = block;
      lastIndex = index;
    }
    if (current.length > 0) runs.push(current);
    return runs;
  }

  private async buildGroup(members: HTMLElement[]): Promise<void> {
    if (members.length === 0) return;

    // Words of an existing group that this selection does not cover must keep
    // their translation: take over the group, then rebuild what is left as its
    // own runs instead of dropping it.
    const selected = new Set(members);
    const previous = new Set<string>();
    for (const word of members) {
      const id = this.groupOf(word);
      if (id) previous.add(id);
    }
    const displaced: HTMLElement[][] = [];
    for (const id of previous) {
      const remaining = this.wordsOfGroup(id).filter((word) => !selected.has(word));
      displaced.push(...this.splitRuns(remaining));
    }
    for (const id of previous) this.removeGroup(id);

    const id = uid('g');
    for (const word of members) this.setGroup(word, id);
    await this.translateGroup(id, members);

    for (const run of displaced) await this.buildGroup(run);
  }

  /** The words currently carrying a group id, in document order. */
  private wordsOfGroup(id: string): HTMLElement[] {
    return Array.from(this.container.querySelectorAll<HTMLElement>(`.tr-w[data-group="${id}"]`));
  }

  private async translateGroup(id: string, members: HTMLElement[]): Promise<void> {
    const text = this.groupWords(members);
    if (!text) return;
    const generation = this.generation;
    let translation: string;
    try {
      translation = await this.translate(text);
    } catch (err) {
      // Another action may already have re-grouped these words.
      if (!members.every((word) => this.groupOf(word) === id)) return;
      for (const word of members) {
        if (this.groupOf(word) === id) this.setGroup(word, null);
      }
      this.onError?.(err as Error);
      return;
    }
    // Cleared, or the words were regrouped, while we were waiting.
    if (generation !== this.generation) {
      for (const word of members) {
        if (this.groupOf(word) === id) this.setGroup(word, null);
      }
      return;
    }
    if (!members.every((word) => this.groupOf(word) === id)) return;
    this.groups.set(id, { id, words: members, text, translation });
    this.renderBlocksOf(members);
  }

  // ---------------------------------------------------------------- layout

  private renderBlocksOf(words: HTMLElement[]): void {
    const blocks = new Set<HTMLElement>();
    for (const word of words) {
      const block = this.blockOf(word);
      if (block) blocks.add(block);
    }
    for (const block of blocks) this.renderBlock(block);
  }

  /**
   * Lay out every annotation of one block.
   *
   * Annotations are anchored at the first word of their group on each visual
   * row, and packed greedily into as many annotation rows as the row needs, so
   * two labels never sit on top of each other and every word of the row gets
   * the same reserved space.
   */
  private renderBlock(block: HTMLElement): void {
    // Drop this block's labels only: other blocks keep theirs.
    for (const [id, els] of Array.from(this.rendered)) {
      const keep = els.filter((el) => !block.contains(el));
      for (const el of els) if (block.contains(el)) el.remove();
      if (keep.length > 0) this.rendered.set(id, keep);
      else this.rendered.delete(id);
    }

    const rows = this.rowsOf(block);
    if (rows.length === 0) return;

    // Release every row first. A row that lost its last label has to go back to
    // its normal height, or clearing a translation leaves the gaps behind - and
    // the rows that do keep labels get theirs set again below.
    for (const row of rows) this.setRowPadding(row, 0);

    // Group id -> entries, one per (group, row) pair with the words it holds.
    const entriesByRow = new Map<Row, Entry[]>();
    const groupsInBlock = new Set<string>();
    for (const word of this.blocks.get(block) ?? []) {
      const id = this.groupOf(word);
      if (id) groupsInBlock.add(id);
    }

    for (const id of groupsInBlock) {
      const group = this.groups.get(id);
      if (!group) continue;
      const members = group.words.filter((word) => word.isConnected && this.groupOf(word) === id);
      if (members.length === 0) continue;

      const rowOfWord = new Map<HTMLElement, Row>();
      for (const row of rows) for (const word of row.words) rowOfWord.set(word, row);

      const words = group.translation.split(/\s+/).filter(Boolean);
      let cursor = 0;
      const touchedRows: Row[] = [];
      const counts = new Map<Row, number>();
      for (const word of members) {
        const row = rowOfWord.get(word);
        if (!row) continue;
        counts.set(row, (counts.get(row) ?? 0) + 1);
        if (!touchedRows.includes(row)) touchedRows.push(row);
      }

      touchedRows.forEach((row, index) => {
        const share = counts.get(row) ?? 0;
        const isLast = index === touchedRows.length - 1;
        const remaining = words.length - cursor;
        const count = isLast
          ? remaining
          : Math.min(Math.ceil((words.length * share) / members.length), remaining);
        const text = words.slice(cursor, cursor + count).join(' ');
        cursor += Math.max(count, 0);
        if (!text) return;
        const anchor = row.words.find((word) => members.includes(word));
        if (!anchor) return;
        const list = entriesByRow.get(row) ?? [];
        list.push({ groupId: id, anchor, text });
        entriesByRow.set(row, list);
      });
    }

    for (const [row, entries] of entriesByRow) this.renderRow(row, entries);
  }

  private renderRow(row: Row, entries: Entry[]): void {
    // Place labels left to right so packing follows reading order.
    const ordered = entries
      .map((entry) => ({ ...entry, left: entry.anchor.getBoundingClientRect().left }))
      .sort((a, b) => a.left - b.left);

    // Measure once, then assign each label to the first annotation row where it
    // does not collide with what is already there.
    const rowEnds: number[] = [];

    for (const item of ordered) {
      const element = document.createElement('span');
      element.className = 'tr-annotation';
      element.dataset.group = item.groupId;
      element.textContent = item.text;
      item.anchor.appendChild(element);
      this.rendered.set(item.groupId, [...(this.rendered.get(item.groupId) ?? []), element]);

      // The label has to live inside the text column, not spill out of it. When
      // it is wider than the room left on its line, shrink it just enough to
      // fit, down to a readable floor; only past that floor does it get clipped.
      const limit = this.container.getBoundingClientRect().right - item.left - 4;
      const width = this.fitLabel(element, limit);
      if (limit > 0 && width > limit + 1) element.style.maxWidth = `${Math.round(limit)}px`;

      let index = rowEnds.findIndex((end) => item.left >= end + ANNOTATION_GAP);
      if (index === -1) index = rowEnds.length;
      // A clipped label only occupies the room it was given.
      rowEnds[index] = item.left + (limit > 0 ? Math.min(width, limit) : width);

      element.style.setProperty('--tr-i', String(index));
      element.title = item.text;
    }

    const rowsNeeded = Math.max(1, rowEnds.length);
    this.setRowPadding(row, rowsNeeded);
  }

  /**
   * Shrink a label until it fits `limit` pixels, and report the width it ended
   * up with. Sizes come from the label's own base size, so the scale is relative
   * to whatever the stylesheet asks for.
   */
  private fitLabel(element: HTMLElement, limit: number): number {
    const natural = element.getBoundingClientRect().width;
    if (limit <= 0 || natural <= limit) return natural;

    const base = parseFloat(getComputedStyle(element).fontSize) || 16;
    const scaled = Math.max(base * MIN_LABEL_SCALE, (base * limit) / natural);
    element.style.fontSize = `${Math.round(scaled * 100) / 100}px`;
    return element.getBoundingClientRect().width;
  }

  private removeGroup(id: string): void {
    const group = this.groups.get(id);
    if (group) {
      for (const word of group.words) {
        if (this.groupOf(word) === id) this.setGroup(word, null);
      }
      this.groups.delete(id);
    }
    for (const el of this.rendered.get(id) ?? []) el.remove();
    this.rendered.delete(id);
    if (group) this.renderBlocksOf(group.words);
  }

  private wordAt(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof Element)) return null;
    return target.closest<HTMLElement>('.tr-w');
  }

  // ---------------------------------------------------------------- events

  private onClick = (event: MouseEvent): void => {
    if (event.detail > 1) return; // double click selects text
    // A drag that ends on a word also fires a click; the selection it just
    // translated must not then be toggled straight back out again.
    if (Date.now() - this.selectionAt < CLICK_AFTER_SELECTION_MS) return;
    const target = event.target as Element | null;
    if (!target) return;

    // Clicking a translation removes just that group.
    const annotation = target.closest<HTMLElement>('.tr-annotation');
    if (annotation) {
      const id = annotation.dataset.group;
      if (id) {
        event.preventDefault();
        event.stopPropagation();
        this.removeGroup(id);
      }
      return;
    }

    if (target.closest('a[href]')) return; // links keep working
    const word = this.wordAt(event.target);
    if (!word) return;
    event.stopPropagation();
    void this.toggleWord(word);
  };

  private onAuxClick = (event: MouseEvent): void => {
    if (event.button !== 1) return; // middle click only
    const word = this.wordAt(event.target);
    const annotation = (event.target as Element | null)?.closest<HTMLElement>('.tr-annotation');
    const id = word ? this.groupOf(word) : (annotation?.dataset.group ?? null);
    if (!id) return;
    event.preventDefault();
    this.removeGroup(id);
  };

  private onMouseUp = (): void => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (!this.container.contains(range.commonAncestorContainer)) return;
    this.translateSelection(range, selection);
  };

  /** Translate everything currently selected, one group per paragraph. */
  private translateSelection(range: Range, selection: Selection): void {
    const words: HTMLElement[] = [];
    for (const word of this.container.querySelectorAll<HTMLElement>('.tr-w')) {
      if (range.intersectsNode(word) && !word.closest('.tr-annotation')) words.push(word);
    }
    // Drop the native highlight; the annotation marks the group from now on.
    selection.removeAllRanges();
    this.selectionAt = Date.now();
    if (words.length === 0) return;

    const byBlock = new Map<HTMLElement, HTMLElement[]>();
    for (const word of words) {
      const block = this.blockOf(word);
      if (!block) continue;
      const list = byBlock.get(block) ?? [];
      list.push(word);
      byBlock.set(block, list);
    }
    for (const members of byBlock.values()) void this.buildGroup(members);
  }

  private async toggleWord(word: HTMLElement): Promise<void> {
    const existing = this.groupOf(word);
    // A group that is still being translated has no words recorded yet;
    // touching it would throw the pending translation away for nothing.
    if (existing && !this.groups.has(existing)) return;
    if (!existing) {
      // Absorb translated neighbours so a click never splits a phrase.
      const block = this.blockOf(word);
      const words = block ? this.blocks.get(block) ?? [] : [word];
      const index = words.indexOf(word);
      const members = [word];
      if (index !== -1) {
        for (let i = index - 1; i >= 0 && this.groupOf(words[i]); i--) members.unshift(words[i]);
        for (let i = index + 1; i < words.length && this.groupOf(words[i]); i++) members.push(words[i]);
      }
      await this.buildGroup(members);
      return;
    }

    // Remove this word from its group and re-translate the remaining sides.
    const remaining = this.wordsOfGroup(existing).filter((w) => w !== word);
    this.setGroup(word, null);
    this.removeGroup(existing);
    for (const run of this.splitRuns(remaining)) await this.buildGroup(run);
  }

  // ---------------------------------------------------------------- public

  /** Translate every paragraph of the document. */
  async translateAll(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.stopped = false;
    try {
      const blocks = this.candidateBlocks();
      for (const block of blocks) this.spanify(block);
      let done = 0;
      for (const block of blocks) {
        const words = this.blocks.get(block) ?? [];
        if (words.length === 0) continue;
        if (this.stopped) break;
        await this.buildGroup(words);
        done++;
        onProgress?.(done, blocks.length);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Stop a running translate-all after the current paragraph. */
  stopTranslateAll(): void {
    this.stopped = true;
  }

  /** Re-run every existing group, e.g. after the target language changed. */
  async retranslate(): Promise<void> {
    const groups = Array.from(this.groups.values());
    for (const group of groups) {
      const members = group.words.filter((word) => this.groupOf(word) === group.id);
      this.removeGroup(group.id);
      if (members.length > 0) await this.buildGroup(members);
    }
  }

  /**
   * Remove every translation, and stop the ones still being translated: a
   * translate-all that keeps delivering paragraphs after "clear" would put the
   * labels straight back.
   */
  clearAll(): void {
    this.generation++;
    this.stopTranslateAll();
    for (const id of Array.from(this.groups.keys())) this.removeGroup(id);
  }

  get translationCount(): number {
    return this.groups.size;
  }

  /** Recompute rows and annotation positions, e.g. after a resize. */
  refreshLayout(): void {
    const blocks = new Set<HTMLElement>();
    for (const group of this.groups.values()) {
      for (const word of group.words) {
        const block = this.blockOf(word);
        if (block) blocks.add(block);
      }
    }
    for (const block of blocks) this.renderBlock(block);
  }

  /** Restore plain text, removing spans and annotations. */
  detach(): void {
    this.unlisten();
    this.observer?.disconnect();
    this.observer = null;
    this.clearAll();
    for (const el of Array.from(this.container.querySelectorAll('.tr-annotation'))) el.remove();
    for (const el of Array.from(this.container.querySelectorAll<HTMLElement>('.tr-w'))) {
      el.replaceWith(document.createTextNode(el.textContent ?? ''));
    }
    this.container.normalize();
    this.blocks.clear();
    this.rendered.clear();
  }
}
