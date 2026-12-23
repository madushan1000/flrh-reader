// Read-along text to speech through the Web Speech API.
//
// Only the original language of a document is ever spoken: the utterance lang
// is set from the document language and no translated text is read out.

import { splitSentences } from './translate.ts';

export type SpeakerState = 'idle' | 'speaking' | 'paused';

export type SpeakerOptions = {
  lang: string;
  rate: number;
  voiceUri: string;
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

  constructor(container: HTMLElement, opts: SpeakerOptions, onChange: (s: SpeakerState, i: number, total: number) => void) {
    this.container = container;
    this.opts = opts;
    this.onChange = onChange;
    this.voicesReady = loadVoices();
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
    this.index = 0;
    this.generation++;
    this.speakFrom(this.generation, 0);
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
    const voices = await this.voicesReady;
    this.voice = pickVoice(voices, this.opts.lang, this.opts.voiceUri);

    const walker = document.createTreeWalker(this.container, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const text = node.nodeValue ?? '';
        if (!text.trim()) return NodeFilter.FILTER_REJECT;
        const parent = (node as Text).parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest('.translation, script, style, pre > code')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) textNodes.push(node as Text);

    for (const node of textNodes) {
      const text = node.nodeValue ?? '';
      if (!text.trim()) continue;
      const fragment = document.createDocumentFragment();
      for (const sentence of splitSentences(text, this.opts.lang)) {
        const trimmed = sentence.trim();
        if (!trimmed) continue;
        const span = document.createElement('span');
        span.className = 'tts-sentence';
        span.textContent = trimmed + ' ';
        fragment.appendChild(span);
        this.sentences.push({ el: span, text: trimmed });
      }
      node.parentNode?.replaceChild(fragment, node);
    }
  }

  private voice: SpeechSynthesisVoice | null = null;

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

function pickVoice(voices: SpeechSynthesisVoice[], lang: string, wanted: string): SpeechSynthesisVoice | null {
  if (wanted) {
    const explicit = voices.find((v) => v.voiceURI === wanted || v.name === wanted);
    if (explicit) return explicit;
  }
  const matching = voicesForLang(voices, lang);
  return matching[0] ?? null;
}
