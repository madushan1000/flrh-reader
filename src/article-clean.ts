// Removing site chrome from fetched pages.
//
// Readability is good at finding the article, but every site has a different
// definition of "chrome", and some of it survives extraction (navigation link
// lists, share bars, cookie banners, related-post teasers, comment forms). This
// module does two passes:
//
//   stripChrome()       before Readability - delete elements that can never be
//                       article content, so the algorithm is not tempted
//   pruneExtractedContent()  after Readability - drop link farms and leftovers
//                       from the extracted HTML itself
//
// Both are conservative: anything holding a large share of the page text or an
// <article> element is never removed, however suspicious its class name looks.

const CHROME_TAGS = [
  'nav', 'header', 'footer', 'aside', 'form', 'button', 'input', 'select', 'textarea',
  'iframe', 'noscript', 'svg', 'canvas', 'dialog', 'menu', 'template', 'object', 'embed',
];

const CHROME_ROLES = [
  'navigation', 'banner', 'contentinfo', 'complementary', 'search', 'menu', 'menubar',
  'dialog', 'alertdialog', 'tablist', 'toolbar', 'alert',
];

/** Class or id fragments that mean "this is not the article". */
const JUNK_ATTR = new RegExp(
  '(^|[-_])(?:' +
    [
      'nav', 'navbar', 'navigation', 'menu', 'menubar', 'sidebar', 'side', 'breadcrumb',
      'breadcrumbs', 'share', 'sharing', 'sharer', 'social', 'comment', 'comments', 'disqus',
      'cookie', 'cookies', 'consent', 'gdpr', 'banner', 'promo', 'promotion', 'newsletter',
      'subscribe', 'subscription', 'signup', 'related', 'recommend', 'recommended', 'advert',
      'advertisement', 'ad', 'ads', 'adslot', 'sponsor', 'sponsored', 'pagination', 'pager',
      'toolbar', 'masthead', 'popup', 'modal', 'overlay', 'skyscraper', 'outbrain', 'taboola',
      'trending', 'mostread', 'most-read', 'widget', 'footer', 'header', 'skiplink',
      'navbox', 'vertical-navbox', 'catlinks', 'editsection', 'mw-jump', 'mw-editsection',
      'skip-link', 'sr-only', 'screen-reader', 'visually-hidden', 'noprint', 'printonly',
    ].join('|') +
    ')([-_]|$)',
  'i',
);

function attrMatches(el: Element): boolean {
  const signature = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`.trim();
  return signature.length > 0 && JUNK_ATTR.test(signature);
}

function textLength(el: Element): number {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

function hasMedia(el: Element): boolean {
  return el.querySelector('img, video, audio, picture, table') !== null;
}

/** Share of an element's text that sits inside links. */
function linkRatio(el: Element): number {
  const text = textLength(el);
  if (text === 0) return 1;
  let linkText = 0;
  for (const a of Array.from(el.querySelectorAll('a'))) {
    linkText += (a.textContent ?? '').replace(/\s+/g, ' ').trim().length;
  }
  return linkText / text;
}

/** True when an element plausibly holds the page's main content. */
function looksLikeMainContent(el: Element, bodyTextLength: number): boolean {
  if (el.querySelector('article') !== null) return true;
  if (el.matches('article, main, [role="main"], [itemprop="articleBody"]')) return true;
  return bodyTextLength > 0 && textLength(el) > bodyTextLength * 0.6;
}

/**
 * Inside an article, <header>/<footer>/<aside> often hold real text (a standfirst,
 * a caption, a summary) - some sites wrap the article lede in
 * <header class="article-header">. Those are only dropped when they are short.
 */
function isArticlePart(el: Element): boolean {
  return el.closest('article, main, [role="main"]') !== null;
}

/** Chrome-ish tags that may legitimately appear inside an article. */
const SOFT_CHROME_TAGS = new Set(['header', 'footer', 'aside']);

/**
 * Delete site chrome from a parsed page in place, before Readability runs.
 * Elements that hold the bulk of the page text are left alone.
 */
export function stripChrome(doc: Document): void {
  const body = doc.body;
  if (!body) return;
  const bodyTextLength = textLength(body);

  for (const tag of CHROME_TAGS) {
    for (const el of Array.from(body.getElementsByTagName(tag))) {
      if (looksLikeMainContent(el, bodyTextLength)) continue;
      if (SOFT_CHROME_TAGS.has(tag) && isArticlePart(el) && textLength(el) > 60) continue;
      el.remove();
    }
  }

  for (const role of CHROME_ROLES) {
    for (const el of Array.from(body.querySelectorAll(`[role="${role}"]`))) {
      if (looksLikeMainContent(el, bodyTextLength)) continue;
      el.remove();
    }
  }

  for (const el of Array.from(body.querySelectorAll('[aria-hidden="true"], [hidden]'))) {
    if (looksLikeMainContent(el, bodyTextLength)) continue;
    el.remove();
  }

  // Attribute based junk: navigation wrappers, share bars, cookie banners...
  for (const el of Array.from(body.querySelectorAll('[class], [id]'))) {
    if (!el.isConnected || !attrMatches(el)) continue;
    if (looksLikeMainContent(el, bodyTextLength)) continue;
    const length = textLength(el);
    const links = el.querySelectorAll('a').length;
    // Inside an article a "…-header"/"…-footer" class usually wraps real text
    // (standfirst, lede, caption). Sites put a few topic links in there too, so
    // link count alone is not enough: drop it only when it is mostly links.
    if (isArticlePart(el) && length > 60 && linkRatio(el) < 0.5) continue;
    if (length < 600 || links >= 3) el.remove();
  }

  // Elements left empty by the removals above only add noise to extraction.
  for (const el of Array.from(body.querySelectorAll('div, section, span, p, ul, ol, li'))) {
    if (!el.isConnected) continue;
    if (textLength(el) === 0 && !hasMedia(el)) el.remove();
  }
}

/**
 * Clean an extracted article: drop leftover chrome, link farms, empty nodes and
 * trailing related/share blocks.
 */
export function pruneExtractedContent(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;

  // The fragment is detached, so nodes are never "connected": detach by parent.
  const remove = (el: Element): void => {
    el.parentNode?.removeChild(el);
  };

  // Structural chrome that survived extraction.
  for (const tag of CHROME_TAGS) {
    for (const el of Array.from(root.querySelectorAll(tag))) {
      if (SOFT_CHROME_TAGS.has(tag) && textLength(el) > 60) {
        // Keep the text, drop the element: a header in the extracted HTML only
        // wraps content Readability already considered part of the article.
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      remove(el);
    }
  }
  for (const role of CHROME_ROLES) {
    for (const el of Array.from(root.querySelectorAll(`[role="${role}"]`))) remove(el);
  }

  const candidates = Array.from(root.querySelectorAll('div, section, ul, ol, dl, table, p, blockquote, span'))
    // Deepest first, so a parent is judged with its junk children already gone.
    .reverse();

  for (const el of candidates) {
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    const links = Array.from(el.querySelectorAll('a'));
    const linkText = links.reduce((sum, a) => sum + (a.textContent ?? '').trim().length, 0);
    const media = hasMedia(el);

    if (text.length === 0 && !media) {
      remove(el);
      continue;
    }
    if (text.length === 0) continue;

    const linkRatio = linkText / text.length;
    const junkNamed = el.matches('[class], [id]') && attrMatches(el);

    // A list that is nearly all link text is a menu or a teaser grid, pictures or
    // not: the images are the thumbnails of other articles.
    if (el.matches('ul, ol') && links.length >= 3 && linkRatio > 0.7) {
      remove(el);
      continue;
    }
    // A list of links is navigation, not prose.
    if (!media && links.length >= 2 && linkRatio > 0.6 && text.length < 400) {
      remove(el);
      continue;
    }
    // Several bare links with almost no prose: a tag list or a menu.
    if (!media && links.length >= 4 && text.length < 160 && linkRatio > 0.5) {
      remove(el);
      continue;
    }
    // Explicitly named junk that is not substantial.
    if (junkNamed && !media && text.length < 300) {
      remove(el);
      continue;
    }
    // A paragraph that is nothing but a link to somewhere else.
    if (el.matches('p') && !media && links.length === 1 && linkRatio > 0.9 && text.length < 120) {
      remove(el);
      continue;
    }
  }

  // A gallery item that is only an image keeps the image but loses the bullet.
  for (const li of Array.from(root.querySelectorAll('li'))) {
    if (textLength(li) > 0 || !hasMedia(li)) continue;
    li.replaceWith(...Array.from(li.childNodes));
  }

  // Collapse wrappers that no longer hold anything useful.
  for (const el of Array.from(root.querySelectorAll('div, section'))) {
    if (el.children.length === 0) remove(el);
  }

  const out = document.createElement('div');
  out.append(root);
  return out.innerHTML.replace(/\s*\n\s*/g, '\n').trim();
}
