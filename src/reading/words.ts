// Word level translation, modelled on FLRH.
//
// The page is split into word spans, the words are grouped into visual lines,
// and a translated group is rendered as an annotation above the line it belongs
// to - the way FLRH writes translations above the text.
//
// Interactions (all copied from FLRH):
//   click a word            translate that word (merging with translated neighbours)
//   click a translated word take it back out of its group, re-translating the rest
//   select text + release   translate everything selected, grouped per paragraph
//   middle click            remove the whole group under the cursor
//
// Groups spanning several lines get the translated sentence distributed across
// those lines, proportionally to how many words of the group each line holds.

import { uid } from '../db.ts';

const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}'’.\-]*|[^\p{L}\p{N}\s]+|\s+/gu;
const SKIP_TAGS = new Set(['A', 'CODE', 'PRE', 'SUP', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT']);

export type WordTranslatorOptions = {
  /** Element holding the article body. */
  container: HTMLElement;
  /** Element that scrolls, used for lazy spanification. */
  scroller?: HTMLElement;
  translate: (text: string) => Promise<string>;
  onError?: (error: Error) => void;
};

type Group = { id: string; words: HTMLElement[]; text: string; translation: string };
type Annotation = { anchor: HTMLElement; text: string };

export class WordTranslator {
  private container: HTMLElement;
  private scroller?: HTMLElement;
  private translate: (text: string) => Promise<string>;
  private onError?: (error: Error) => void;

  private blocks = new Map<HTMLElement, HTMLElement[]>();
  private wordBlock = new WeakMap<HTMLElement, HTMLElement>();
  private wordGroup = new WeakMap<HTMLElement, string>();
  private groups = new Map<string, Group>();
  private annotations = new Map<HTMLElement, Map<string, Annotation>>();
  private observer: IntersectionObserver | null = null;
  private listening = false;
  private busy = false;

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
      if (el.closest('.tr-line, .tr-annotation')) return false;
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

  /** Split a block into word spans and wrap them into visual lines. */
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
    if (parents.size === 0) {
      this.blocks.set(block, []);
      return;
    }

    for (const parent of parents) this.tokenize(parent);
    const words = Array.from(block.querySelectorAll<HTMLElement>('.tr-w'));
    this.blocks.set(block, words);
    for (const word of words) this.wordBlock.set(word, block);
    for (const parent of parents) this.buildLines(parent);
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

  /** Wrap runs of words that share a visual line. */
  private buildLines(parent: HTMLElement): void {
    if (parent.dataset.trLines === '1') return;
    parent.dataset.trLines = '1';

    const nodes = Array.from(parent.childNodes);
    let run: Node[] = [];
    let runTop = Number.NaN;

    const flush = (): void => {
      const hasWord = run.some((n) => n.nodeType === 1 && (n as Element).classList.contains('tr-w'));
      if (hasWord) {
        const range = document.createRange();
        range.setStartBefore(run[0]);
        range.setEndAfter(run[run.length - 1]);
        const line = document.createElement('span');
        line.className = 'tr-line';
        line.appendChild(range.extractContents());
        range.insertNode(line);
      }
      run = [];
    };

    for (const node of nodes) {
      if (node.nodeType === 1 && (node as Element).classList.contains('tr-line')) continue;
      const isWord = node.nodeType === 1 && (node as Element).classList.contains('tr-w');
      if (isWord) {
        const top = (node as HTMLElement).getBoundingClientRect().top;
        if (Number.isNaN(runTop)) {
          runTop = top;
        } else if (Math.abs(top - runTop) > 2) {
          flush();
          runTop = top;
        }
      }
      run.push(node);
    }
    flush();
  }

  // ---------------------------------------------------------------- groups

  private blockOf(word: HTMLElement): HTMLElement | null {
    return this.wordBlock.get(word) ?? null;
  }

  private lineOf(word: HTMLElement): HTMLElement | null {
    return word.closest<HTMLElement>('.tr-line');
  }

  private groupOf(word: HTMLElement): string | null {
    return this.wordGroup.get(word) ?? null;
  }

  private setGroup(word: HTMLElement, id: string | null): void {
    if (id) {
      this.wordGroup.set(word, id);
      word.classList.add('tr-grouped');
    } else {
      this.wordGroup.delete(word);
      word.classList.remove('tr-grouped');
    }
  }

  private groupWords(members: HTMLElement[]): string {
    if (members.length === 0) return '';
    const range = document.createRange();
    range.setStartBefore(members[0]);
    range.setEndAfter(members[members.length - 1]);
    return range.toString().replace(/\s+/g, ' ').trim();
  }

  /** Contiguous runs of one group, one per paragraph. */
  private splitRuns(words: HTMLElement[]): HTMLElement[][] {
    const runs: HTMLElement[][] = [];
    let current: HTMLElement[] = [];
    let lastBlock: HTMLElement | null = null;
    for (const word of words) {
      const block = this.blockOf(word);
      if (current.length > 0 && block !== lastBlock) {
        runs.push(current);
        current = [];
      }
      current.push(word);
      lastBlock = block;
    }
    if (current.length > 0) runs.push(current);
    return runs;
  }

  private async buildGroup(members: HTMLElement[]): Promise<void> {
    if (members.length === 0) return;
    // Drop any previous grouping of these words.
    const previous = new Set<string>();
    for (const word of members) {
      const id = this.groupOf(word);
      if (id) previous.add(id);
    }
    for (const id of previous) this.removeGroup(id);

    const id = uid('g');
    for (const word of members) this.setGroup(word, id);
    await this.translateGroup(id, members);
  }

  private async translateGroup(id: string, members: HTMLElement[]): Promise<void> {
    const text = this.groupWords(members);
    if (!text) return;
    let translation: string;
    try {
      translation = await this.translate(text);
    } catch (err) {
      for (const word of members) this.setGroup(word, null);
      this.onError?.(err as Error);
      return;
    }
    this.groups.set(id, { id, words: members, text, translation });
    this.layoutGroup(id, members, translation);
  }

  /** Spread a translation over the lines the group covers, by word count. */
  private layoutGroup(id: string, members: HTMLElement[], translation: string): void {
    const byLine = new Map<HTMLElement, HTMLElement[]>();
    for (const word of members) {
      const line = this.lineOf(word);
      if (!line) continue;
      const list = byLine.get(line) ?? [];
      list.push(word);
      byLine.set(line, list);
    }
    if (byLine.size === 0) return;

    const lines = Array.from(byLine.keys());
    const words = translation.split(/\s+/).filter(Boolean);
    const totalWeight = members.length;
    let cursor = 0;

    lines.forEach((line, index) => {
      const share = byLine.get(line)!.length;
      const isLast = index === lines.length - 1;
      const remaining = words.length - cursor;
      const count = isLast
        ? remaining
        : Math.min(Math.ceil((words.length * share) / totalWeight), remaining);
      const text = words.slice(cursor, cursor + count).join(' ');
      cursor += Math.max(count, 0);
      if (text) this.setAnnotation(line, id, byLine.get(line)![0], text);
    });
  }

  private setAnnotation(line: HTMLElement, groupId: string, anchor: HTMLElement, text: string): void {
    const lineAnnotations = this.annotations.get(line) ?? new Map<string, Annotation>();
    lineAnnotations.set(groupId, { anchor, text });
    this.annotations.set(line, lineAnnotations);
    this.relayoutLine(line);
  }

  private relayoutLine(line: HTMLElement): void {
    for (const el of Array.from(line.querySelectorAll(':scope > .tr-annotation'))) el.remove();
    const entries = this.annotations.get(line);
    if (!entries || entries.size === 0) {
      this.annotations.delete(line);
      line.style.removeProperty('--tr-rows');
      return;
    }

    // Stable order: left to right, then by group id.
    const measured = Array.from(entries.entries()).map(([groupId, annotation]) => ({
      groupId,
      ...annotation,
      left: Math.max(
        0,
        annotation.anchor.getBoundingClientRect().left - line.getBoundingClientRect().left,
      ),
    }));
    measured.sort((a, b) => a.left - b.left || a.groupId.localeCompare(b.groupId));

    line.style.setProperty('--tr-rows', String(measured.length));
    measured.forEach((entry, index) => {
      const el = document.createElement('span');
      el.className = 'tr-annotation';
      el.dataset.group = entry.groupId;
      el.style.left = `${Math.round(entry.left)}px`;
      el.style.setProperty('--tr-i', String(index));
      const inner = document.createElement('span');
      inner.className = 'tr-annotation-text';
      inner.textContent = entry.text;
      el.appendChild(inner);
      line.appendChild(el);
    });
  }

  private removeGroup(id: string): void {
    const group = this.groups.get(id);
    if (group) {
      for (const word of group.words) {
        if (this.groupOf(word) === id) this.setGroup(word, null);
      }
      this.groups.delete(id);
    }
    const touched = new Set<HTMLElement>();
    for (const [line, entries] of this.annotations) {
      if (entries.delete(id)) touched.add(line);
    }
    for (const line of touched) this.relayoutLine(line);
  }

  private wordAt(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof Element)) return null;
    return target.closest<HTMLElement>('.tr-w');
  }

  // ---------------------------------------------------------------- events

  private onClick = (event: MouseEvent): void => {
    if (event.detail > 1) return; // double click is text selection
    const target = event.target as Element | null;
    if (target?.closest('a[href]')) return; // links keep working
    const word = this.wordAt(event.target);
    if (!word) return;
    event.stopPropagation();
    void this.toggleWord(word);
  };

  private onAuxClick = (event: MouseEvent): void => {
    if (event.button !== 1) return; // middle click only
    const target = event.target as Element | null;
    const word = this.wordAt(event.target);
    const annotation = target?.closest<HTMLElement>('.tr-annotation');
    const id = word ? this.groupOf(word) : annotation?.dataset.group ?? null;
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
      if (range.intersectsNode(word)) words.push(word);
    }
    selection.removeAllRanges();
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
    if (!existing) {
      // Merge with translated neighbours so a click never splits a phrase.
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
    const group = this.groups.get(existing);
    const remaining = (group?.words ?? []).filter((w) => w !== word);
    this.setGroup(word, null);
    this.removeGroup(existing);
    for (const run of this.splitRuns(remaining)) await this.buildGroup(run);
  }

  // ---------------------------------------------------------------- public

  /** Translate every paragraph of the document. */
  async translateAll(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const blocks = this.candidateBlocks();
      for (const block of blocks) this.spanify(block);
      let done = 0;
      for (const block of blocks) {
        const words = this.blocks.get(block) ?? [];
        if (words.length === 0) continue;
        await this.buildGroup(words);
        done++;
        onProgress?.(done, blocks.length);
      }
    } finally {
      this.busy = false;
    }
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

  clearAll(): void {
    for (const id of Array.from(this.groups.keys())) this.removeGroup(id);
  }

  get translationCount(): number {
    return this.groups.size;
  }

  /** Recompute annotation positions, e.g. after a resize. */
  refreshLayout(): void {
    for (const line of Array.from(this.annotations.keys())) this.relayoutLine(line);
  }

  /** Restore plain text, removing spans and annotations. */
  detach(): void {
    this.unlisten();
    this.observer?.disconnect();
    this.observer = null;
    this.clearAll();
    for (const el of Array.from(this.container.querySelectorAll('.tr-annotation'))) el.remove();
    for (const line of Array.from(this.container.querySelectorAll<HTMLElement>('.tr-line'))) {
      line.replaceWith(...Array.from(line.childNodes));
    }
    for (const el of Array.from(this.container.querySelectorAll<HTMLElement>('.tr-w'))) {
      el.replaceWith(document.createTextNode(el.textContent ?? ''));
    }
    for (const el of Array.from(this.container.querySelectorAll<HTMLElement>('[data-tr-lines]'))) {
      delete el.dataset.trLines;
    }
    this.container.normalize();
    this.blocks.clear();
    this.annotations.clear();
  }
}
