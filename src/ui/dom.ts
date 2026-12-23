// Tiny DOM helpers - enough structure to keep views readable without a framework.

type Child = Node | string | number | null | undefined | false;

type Props = {
  class?: string;
  id?: string;
  title?: string;
  href?: string;
  type?: string;
  lang?: string;
  rel?: string;
  target?: string;
  value?: string;
  placeholder?: string;
  textContent?: string;
  html?: string;
  disabled?: boolean;
  dir?: string;
  role?: string;
  spellcheck?: boolean;
  autocomplete?: string;
  accept?: string;
  multiple?: boolean;
  checked?: boolean;
  rows?: number;
  max?: string | number;
  min?: string | number;
  step?: string | number;
  name?: string;
  for?: string;
  dataset?: Record<string, string>;
  style?: string;
  src?: string;
  alt?: string;
  [attr: string]: unknown;
};

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key === 'class') (el as Element).className = String(value);
      else if (key === 'textContent') el.textContent = String(value);
      else if (key === 'html') el.innerHTML = String(value);
      else if (key === 'dataset') {
        for (const [k, v] of Object.entries(value as Record<string, string>)) el.dataset[k] = v;
      } else if (key === 'disabled' || key === 'checked' || key === 'multiple') {
        (el as HTMLInputElement)[key as 'disabled'] = Boolean(value);
      } else if (key in el) {
        (el as unknown as Record<string, unknown>)[key] = value;
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  append(el, children);
  return el;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function on<K extends keyof HTMLElementEventMap>(
  el: EventTarget,
  type: K | string,
  handler: (event: HTMLElementEventMap[K]) => void,
  opts?: AddEventListenerOptions,
): () => void {
  const fn = handler as EventListener;
  el.addEventListener(type, fn, opts);
  return () => el.removeEventListener(type, fn, opts);
}

export function button(label: string, onClick: () => void, props: Props = {}): HTMLButtonElement {
  const el = h('button', { type: 'button', ...props }, label);
  el.addEventListener('click', (event) => {
    event.preventDefault();
    onClick();
  });
  return el;
}

export function link(text: string, href: string, props: Props = {}): HTMLAnchorElement {
  return h('a', { href, ...props }, text);
}

let toastTimer: number | null = null;

export function notify(message: string, kind: 'info' | 'error' = 'info', ms = 4000): void {
  let host = document.getElementById('toast');
  if (!host) {
    host = h('div', { id: 'toast', role: 'status' });
    document.body.appendChild(host);
  }
  host.textContent = message;
  host.className = `toast toast-${kind} visible`;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    host!.className = `toast toast-${kind}`;
  }, ms);
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}
