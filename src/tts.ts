// Read-along text to speech through the Web Speech API.
//
// Only the original language of a document is ever spoken: the utterance lang
// is set from the document language and no translated text is read out.

export type SpeakerState = 'idle' | 'speaking' | 'paused';

export type SpeakerOptions = {
  lang: string;
  rate: number;
  voiceUri: string;
  /** Scroll container, used to start reading near what the reader can see. */
  scroller?: HTMLElement;
};

const HIGHLIGHT_CLASS = 'tts-current';

export class Speaker {
  private container: HTMLElement;
  private opts: SpeakerOptions;
  private sentences: { el: HTMLElement; text: string }[] = [];
  private index = 0;
  private state: SpeakerState = 'idle';
  private generation = 0;
  private onChange: (state: SpeakerState, index: number, total: number) => void;
  private voicesReady: Promise<SpeechSynthesisVoice[]>;
  private voices: SpeechSynthesisVoice[] = [];
  private voice: SpeechSynthesisVoice | null = null;

  constructor(container: HTMLElement, opts: SpeakerOptions, onChange: (s: SpeakerState, i: number, total: number) => void) {
    this.container = container;
    this.opts = opts;
    this.onChange = onChange;
    this.voicesReady = loadVoices().then((voices) => {
      this.voices = voices;
      return voices;
    });
  }

  get language(): string {
    return this.opts.lang;
  }

  /** Switch the reading language, discarding sentence spans of the old one. */
  async setLanguage(lang: string): Promise<void> {
    if (lang === this.opts.lang) return;
    this.reset();
    this.opts.lang = lang || 'en';
    this.voice = await this.pickVoice();
  }

  /** Switch to a specific system voice ('' means "match the language"). */
  async setVoice(voiceUri: string): Promise<void> {
    this.opts.voiceUri = voiceUri;
    this.reset();
    this.voice = await this.pickVoice();
  }

  private async pickVoice(): Promise<SpeechSynthesisVoice | null> {
    const voices = this.voices.length > 0 ? this.voices : await this.voicesReady;
    if (this.opts.voiceUri) {
      const explicit = voices.find((v) => v.voiceURI === this.opts.voiceUri || v.name === this.opts.voiceUri);
      if (explicit) return explicit;
    }
    return voicesForLang(voices, this.opts.lang)[0] ?? null;
  }

  /** Stop and unwrap the sentence spans added for highlighting. */
  reset(): void {
    this.stop();
    for (const el of Array.from(this.container.querySelectorAll<HTMLElement>('.tts-sentence'))) {
      el.replaceWith(...Array.from(el.childNodes));
    }
    this.container.normalize();
    this.sentences = [];
    this.index = 0;
  }

  get supported(): boolean {
    return typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined';
  }

  get currentState(): SpeakerState {
    return this.state;
  }

  async start(): Promise<void> {
    if (!this.supported) throw new Error('This browser has no Web Speech API support.');
    this.stop();
    await this.prepare();
    if (this.sentences.length === 0) throw new Error('Nothing to read.');
    this.index = this.firstVisible();
    this.generation++;
    this.speakFrom(this.generation, this.index);
  }

  /**
   * Index of the first sentence the reader can actually see. Speaking always
   * used to start at the top of the article, which is wrong for anyone who
   * scrolled down before pressing play.
   */
  private firstVisible(): number {
    const scroller = this.opts.scroller;
    if (!scroller) return 0;
    const top = scroller.getBoundingClientRect().top;
    for (let i = 0; i < this.sentences.length; i++) {
      if (this.sentences[i].el.getBoundingClientRect().bottom > top + 8) return i;
    }
    return 0;
  }

  pause(): void {
    if (this.state !== 'speaking') return;
    speechSynthesis.pause();
    this.setState('paused');
  }

  resume(): void {
    if (this.state !== 'paused') return;
    speechSynthesis.resume();
    this.setState('speaking');
  }

  stop(): void {
    this.generation++;
    if (this.supported) speechSynthesis.cancel();
    this.clearHighlight();
    this.setState('idle');
  }

  private setState(state: SpeakerState): void {
    this.state = state;
    this.onChange(state, this.index, this.sentences.length);
  }

  /** Wrap sentences in spans so the current one can be highlighted. */
  private async prepare(): Promise<void> {
    if (this.sentences.length > 0) return;
    this.voice = await this.pickVoice();

    const blocks = Array.from(
      this.container.querySelectorAll<HTMLElement>('p, li, blockquote, figcaption, h1, h2, h3, h4, h5, h6, td, dd'),
    );
    for (const block of blocks) {
      const nodes = this.textNodes(block);
      if (nodes.length === 0) continue;
      const full = nodes.map((node) => node.nodeValue ?? '').join('');
      if (!full.trim()) continue;

      const segments = sentenceSegments(full, this.opts.lang);
      // Backwards: wrapping a later sentence cannot shift the offsets of an
      // earlier one, so each range stays valid without recomputing everything.
      const collected: { order: number; entry: { el: HTMLElement; text: string } }[] = [];
      for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i];
        const text = segment.text.trim();
        if (!text) continue;
        const span = this.wrapRange(block, segment.index, segment.index + segment.text.length);
        if (span) collected.push({ order: i, entry: { el: span, text } });
      }
      collected.sort((a, b) => a.order - b.order);
      for (const item of collected) this.sentences.push(item.entry);
    }
  }

  /** Text nodes of a block that should be read aloud. */
  private textNodes(block: HTMLElement): Text[] {
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = (node as Text).parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        // Whitespace matters here: the word layer splits text into one node per
        // word, so joining only non-empty nodes would run words together.
        if (parent.closest('.tr-annotation, .tts-sentence, script, style, pre > code')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const out: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) out.push(node as Text);
    return out;
  }

  /** Wrap the characters [start, end) of a block's text in a sentence span. */
  private wrapRange(block: HTMLElement, start: number, end: number): HTMLElement | null {
    const nodes = this.textNodes(block);
    if (nodes.length === 0) return null;

    let offset = 0;
    let startNode: Text | null = null;
    let endNode: Text | null = null;
    let startOffset = 0;
    let endOffset = 0;

    for (const node of nodes) {
      const length = node.nodeValue?.length ?? 0;
      if (!startNode && start >= offset && start < offset + length) {
        startNode = node;
        startOffset = start - offset;
      }
      if (endNode === null && end > offset && end <= offset + length) {
        endNode = node;
        endOffset = end - offset;
      }
      offset += length;
      if (startNode && endNode) break;
    }
    if (!startNode || !endNode) return null;

    if (startNode === endNode) {
      const length = startNode.nodeValue?.length ?? 0;
      if (startOffset > 0) startNode = startNode.splitText(startOffset);
      if (endOffset < length) startNode.splitText(endOffset - startOffset);
      endNode = startNode;
    } else {
      const endLength = endNode.nodeValue?.length ?? 0;
      if (endOffset < endLength) endNode.splitText(endOffset);
      if (startOffset > 0) startNode = startNode.splitText(startOffset);
    }

    const range = document.createRange();
    range.setStartBefore(startNode);
    range.setEndAfter(endNode);
    const span = document.createElement('span');
    span.className = 'tts-sentence';
    span.appendChild(range.extractContents());
    range.insertNode(span);
    return span;
  }

  private speakFrom(gen: number, start: number): void {
    if (gen !== this.generation) return;
    const item = this.sentences[start];
    if (!item) {
      this.stop();
      return;
    }
    this.index = start;
    this.clearHighlight();
    item.el.classList.add(HIGHLIGHT_CLASS);
    item.el.scrollIntoView({ block: 'center', behavior: 'smooth' });

    const utterance = new SpeechSynthesisUtterance(item.text);
    utterance.lang = this.opts.lang || 'en';
    utterance.rate = this.opts.rate;
    if (this.voice) {
      try {
        utterance.voice = this.voice;
      } catch {
        // A voice that vanished between listing and speaking must not stop playback.
        this.voice = null;
      }
    }
    utterance.onend = () => {
      if (gen !== this.generation) return;
      this.speakFrom(gen, start + 1);
    };
    utterance.onerror = () => {
      if (gen !== this.generation) return;
      this.stop();
    };
    this.setState('speaking');
    speechSynthesis.speak(utterance);
  }

  private clearHighlight(): void {
    this.container.querySelectorAll(`.${HIGHLIGHT_CLASS}`).forEach((el) => el.classList.remove(HIGHLIGHT_CLASS));
  }
}

/** Split text into sentences, keeping character offsets. */
function sentenceSegments(text: string, lang?: string): { index: number; text: string }[] {
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const segmenter = new Intl.Segmenter(lang || undefined, { granularity: 'sentence' });
    return Array.from(segmenter.segment(text), (segment) => ({
      index: segment.index,
      text: segment.segment,
    }));
  }
  const fallback = /[^.!?\u2026]+[.!?\u2026]+[\s]*|[^.!?\u2026]+$/g;
  return Array.from(text.matchAll(fallback), (match) => ({
    index: match.index ?? 0,
    text: match[0],
  }));
}

function loadVoices(): Promise<SpeechSynthesisVoice[]> {
  if (typeof speechSynthesis === 'undefined') return Promise.resolve([]);
  const existing = speechSynthesis.getVoices();
  if (existing.length > 0) return Promise.resolve(existing);
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve(speechSynthesis.getVoices());
    };
    speechSynthesis.addEventListener('voiceschanged', finish, { once: true });
    setTimeout(finish, 1500);
  });
}

export function voicesForLang(voices: SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice[] {
  const base = lang.split(/[-_]/)[0].toLowerCase();
  return voices.filter((v) => {
    const vlang = v.lang.toLowerCase().replace('_', '-');
    return vlang === lang.toLowerCase() || vlang.split('-')[0] === base;
  });
}

