// Functions in this file are serialized and executed inside the page.
// They must be fully self-contained: no imports, no outer variables.

export interface SnapshotOptions {
  max: number;
  text: number;
  prefix: string;
  /** Only the part of the page around this text, "dialog" for the open dialog, "page" for the whole page. */
  within?: string;
  /** No field value at all: a secret was filled in this page. */
  hideValues?: boolean;
  /** Optional document-local membership index. Never used for shadow trees. */
  index?: {
    read(selector: string): { candidates: NodeListOf<HTMLElement>; hosts: NodeListOf<Element> };
    recipes?: string;
  };
}

export interface SnapshotResult {
  title: string;
  url: string;
  heads: string[];
  lines: string[];
  body: string;
  more: boolean;
  /** What the listing was limited to, said to the agent (an open dialog, the part around a text). */
  scope?: string;
}

export function snapshotScript(opts: SnapshotOptions): SnapshotResult {
  const sel =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],' +
    '[contenteditable=""],[contenteditable=true],[onclick]';
  const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  // Only remember the recipe for an ordinary link/button, never its text, ref or field state.
  // The private handle holds a bounded string indexed by output position. It retains no extra
  // nodes and is only a hint: even a forged hit must pass the same DOM checks as a cold read.
  const index = !opts.hideValues && Object.hasOwn(opts, 'index') ? opts.index : undefined;
  const recipeLimit = 512;
  const previous = index && Object.hasOwn(index, 'recipes') ? index.recipes ?? '' : '';
  let recipes = '';
  let nextRecipe = '-';
  const nameOf = (el: HTMLElement) => {
    nextRecipe = '-';
    const input = el as HTMLInputElement;
    const primary =
      el.getAttribute('aria-label') ||
      input.labels?.[0]?.innerText ||
      el.getAttribute('placeholder') ||
      el.getAttribute('title') ||
      el.getAttribute('alt');
    if (primary) return clean(primary).slice(0, 70);
    const text = el.tagName === 'INPUT' || el.tagName === 'SELECT' ? '' : el.innerText;
    if (text) {
      if (el.tagName === 'BUTTON') nextRecipe = 'b';
      if (el.tagName === 'A') nextRecipe = 'a';
      return clean(text).slice(0, 70);
    }
    return clean(
      el.getAttribute('name') ||
        // What the accessible name also counts: the elements it points to, a picture's alt, an icon's title.
        [...(el.getAttribute('aria-labelledby') || '').split(/\s+/)].map((id) => (id && document.getElementById(id)?.textContent) || '').join(' ') ||
        el.querySelector('img[alt]')?.getAttribute('alt') ||
        el.querySelector('svg title')?.textContent ||
        '',
    ).slice(0, 70);
  };
  // No name of its own (an icon button, a box drawn in a frame): the nearest short visible text around it, said to be a
  // guess. Text of other clickable elements is skipped: it names them, not this one.
  const guessName = (el: HTMLElement) => {
    const tip = clean(el.getAttribute('data-tooltip') || el.getAttribute('data-tooltip-text') ||
      [...(el.getAttribute('aria-describedby') || '').split(/\s+/)].map((id) => (id && document.getElementById(id)?.textContent) || '').join(' '));
    if (tip) return tip.slice(0, 70);
    let node: Element | null = el;
    for (let depth = 0; node && node !== document.body && depth < 4; depth++, node = node.parentElement) {
      for (const dir of ['previousElementSibling', 'nextElementSibling'] as const) {
        let near = node[dir];
        for (let k = 0; near && k < 3; k++, near = near[dir]) {
          if (near.matches(sel) || near.querySelector(sel)) continue;
          const words = clean((near as HTMLElement).innerText);
          if (words && words.length <= 60) return words;
        }
      }
    }
    return '';
  };
  const all: HTMLElement[] = [];
  const walk = (root: Document | ShadowRoot) => {
    const indexed = root === document ? index?.read(sel) : undefined;
    (indexed?.candidates ?? root.querySelectorAll<HTMLElement>(sel)).forEach((e) => all.push(e));
    (indexed?.hosts ?? root.querySelectorAll('*')).forEach((e) => {
      if (e.shadowRoot) walk(e.shadowRoot);
    });
  };
  // The part of the page to list. An open modal dialog by itself (the page behind it cannot be used anyway),
  // unless the agent asks for the whole page; or the part around a text the agent names.
  const DIALOGS = 'dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]';
  const isModal = (d: Element) => d.getAttribute('aria-modal') === 'true' || (() => { try { return d.matches(':modal'); } catch { return false; } })();
  const wanted = clean(opts.within).toLowerCase();
  let roots: Element[] | null = null;
  let scope = '';
  if (wanted !== 'page') {
    const open = [...document.querySelectorAll(DIALOGS)].filter(visible);
    const top = wanted === 'dialog' ? open.at(-1) : !wanted ? open.filter(isModal).at(-1) : undefined;
    if (top) {
      roots = [top];
      const title = clean(top.getAttribute('aria-label') || top.querySelector('h1,h2,h3,[role=heading]')?.textContent).slice(0, 60);
      scope = `Dialog open${title ? ` "${title}"` : ''}: only its elements are listed${wanted === 'dialog' ? '' : ' (within: "page" lists the whole page)'}.`;
    } else if (wanted === 'dialog') {
      scope = 'No dialog is open: the whole page is listed.';
    } else if (wanted) {
      // Each place the text shows, widened to the smallest block that also holds something to click or fill.
      const found: Element[] = [];
      const texts = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
      for (let t = texts.nextNode(); t && found.length < 20; t = texts.nextNode()) {
        if (!(t.textContent || '').toLowerCase().includes(wanted)) continue;
        let block = t.parentElement;
        while (block && block !== document.body && !block.querySelector(sel)) block = block.parentElement;
        if (block && !found.some((f) => f.contains(block!))) found.push(block);
      }
      roots = found;
      scope = found.length ? `Only the part of the page around "${opts.within}" is listed (${found.length} place${found.length > 1 ? 's' : ''}).` : `"${opts.within}" is not on the page: nothing listed.`;
    }
  }
  if (!roots) {
    walk(document);
  } else {
    // A scoped read needs only descendants of its matching roots. A nested
    // match can precede its ancestor, so restore document order and deduplicate.
    const scoped = new Set<HTMLElement>();
    for (const root of roots) {
      if (root.matches(sel)) scoped.add(root as HTMLElement);
      for (const item of root.querySelectorAll<HTMLElement>(sel)) scoped.add(item);
    }
    for (const item of scoped) all.push(item);
    if (roots.length > 1) all.sort((left, right) =>
      left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_PRECEDING ? 1 : -1);
  }
  const w = window as unknown as { __flN?: number };
  let n = w.__flN || 0;
  const lines: string[] = [];
  let more = false;
  for (const el of all) {
    // Keep the conservative truncation guard for an unscoped page. Elements
    // outside a requested row or dialog cannot truncate the scoped result.
    if (lines.length >= opts.max) { more = true; break; }
    if (!visible(el)) continue;
    const knownRef = el.dataset.fl;
    if (!knownRef) el.dataset.fl = 'e' + ++n;
    const input = el as HTMLInputElement;
    if (knownRef && lines.length < previous.length) {
      const recipe = previous[lines.length];
      // Check all namespaces: getAttribute also sees namespaced attributes without a prefix.
      // Labels and rendered text can change outside the subtree or without any mutations.
      if (((recipe === 'b' && el.tagName === 'BUTTON') || (recipe === 'a' && el.tagName === 'A')) &&
          !Element.prototype.matches.call(el, '[*|role],[*|aria-label],[*|placeholder],[*|title],[*|alt]') && !input.labels?.[0]) {
        const text = clean(el.innerText).slice(0, 70);
        if (text) {
          lines.push(`[${opts.prefix}${knownRef}] ${recipe === 'b' ? 'button' : 'link'} "${text}"${input.disabled ? ' (disabled)' : ''}`);
          recipes += recipe;
          continue;
        }
      }
    }
    const tag = el.tagName.toLowerCase();
    const explicitRole = el.getAttribute('role');
    const role = explicitRole || (tag === 'a' ? 'link' : tag === 'input' ? input.type || 'text' : tag);
    const name = nameOf(el);
    if (index && lines.length < recipeLimit) recipes += explicitRole === null ? nextRecipe : '-';
    const guessed = name ? '' : guessName(el);
    let line = `[${opts.prefix}${el.dataset.fl}] ${role} "${name || guessed}"${guessed ? ' (name guessed from nearby text: use its ref)' : ''}`;
    if (tag === 'input' || tag === 'textarea') {
      if (input.type === 'checkbox' || input.type === 'radio') line += input.checked ? ' (checked)' : ' (unchecked)';
      // A field Rocketwright filled with a password or code never shows its value, even turned into plain text.
      else if (!opts.hideValues && input.type !== 'password' && !el.hasAttribute('data-fl-secret') && input.value) line += ` = "${clean(input.value).slice(0, 40)}"`;
    }
    const select = el as HTMLSelectElement;
    if (tag === 'select' && !opts.hideValues && !el.hasAttribute('data-fl-secret') && select.selectedOptions[0]) line += ` = "${clean(select.selectedOptions[0].text).slice(0, 40)}"`;
    if (input.disabled) line += ' (disabled)';
    lines.push(line);
  }
  w.__flN = n;
  if (index && recipes !== previous) Object.defineProperty(index, 'recipes', { value: recipes, configurable: true });
  const heads: string[] = [];
  for (const heading of document.querySelectorAll<HTMLElement>('h1,h2,h3')) {
    if (!visible(heading)) continue;
    heads.push('# ' + clean(heading.innerText).slice(0, 80));
    if (heads.length === 8) break;
  }
  const body = opts.text > 0
    ? clean(roots ? roots.map((r) => (r as HTMLElement).innerText || '').join(' / ') : document.body?.innerText).slice(0, opts.text)
    : '';
  return { title: document.title, url: location.href, heads, lines, body, more, ...(scope ? { scope } : {}) };
}

export interface TargetDescriptor {
  tag: string;
  role: string | null;
  name: string;
  id: string | null;
  nameAttr: string | null;
  type: string | null;
  placeholder: string | null;
  testid: string | null;
  href: string | null;
  text: string;
  css: string;
  frameUrl?: string;
}

export function describeScript(el: Element): TargetDescriptor {
  const h = el as HTMLElement;
  const input = el as HTMLInputElement;
  const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const tag = el.tagName.toLowerCase();
  const implicit: Record<string, string | null> = {
    a: el.hasAttribute('href') ? 'link' : null,
    button: 'button',
    select: 'combobox',
    textarea: 'textbox',
    summary: 'button',
  };
  let role: string | null = el.getAttribute('role') || implicit[tag] || null;
  if (!role && tag === 'input') {
    const map: Record<string, string | null> = {
      checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button',
      search: 'searchbox', range: 'slider', number: 'spinbutton', password: null,
    };
    const t = input.type || 'text';
    role = t in map ? (map[t] ?? null) : 'textbox';
  }
  const label = el.getAttribute('aria-label') || (input.labels && input.labels[0] && input.labels[0].innerText) || '';
  const own =
    tag === 'input'
      ? input.value && ['submit', 'button'].includes(input.type)
        ? input.value
        : el.getAttribute('placeholder')
      : h.innerText;
  const name = clean(label || own || el.getAttribute('title') || el.getAttribute('alt'));
  const cssPath = (start: Element) => {
    const parts: string[] = [];
    let node: Element | null = start;
    while (node && parts.length < 5) {
      if (node.id && !/\d{3,}|[a-f0-9]{8,}|:/.test(node.id)) {
        parts.unshift(`[id="${node.id}"]`);
        break;
      }
      let p = node.tagName.toLowerCase();
      const parent: Element | null = node.parentElement;
      if (parent) {
        const tagName = node.tagName;
        const same = [...parent.children].filter((c) => c.tagName === tagName);
        if (same.length > 1) p += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(p);
      node = parent;
    }
    return parts.join(' > ');
  };
  return {
    tag,
    role,
    name,
    id: el.id || null,
    nameAttr: el.getAttribute('name'),
    type: el.getAttribute('type'),
    placeholder: el.getAttribute('placeholder'),
    testid: el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa'),
    href: tag === 'a' ? el.getAttribute('href') : null,
    text: clean(h.innerText),
    css: cssPath(el),
  };
}

/**
 * Resolves as soon as the page is visually settled: immediately if nothing changes within `idle` ms,
 * otherwise once the DOM has been quiet for `quiet` ms, and never later than `max` ms.
 */
export function domQuietScript(args: { idle: number; quiet: number; max: number }): Promise<void> {
  return new Promise((resolve) => {
    let timer = setTimeout(done, args.idle);
    const cap = setTimeout(done, args.max);
    const obs = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(done, args.quiet);
    });
    obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    function done() {
      obs.disconnect();
      clearTimeout(timer);
      clearTimeout(cap);
      resolve();
    }
  });
}

/** Starts counting the page's changes (domAgeScript reads them). A new call starts a new count. */
export function domWatchScript(): void {
  const w = window as unknown as { __rwDom?: { obs: MutationObserver; n: number; last: number } };
  w.__rwDom?.obs.disconnect();
  const state = { obs: null as unknown as MutationObserver, n: 0, last: performance.now() };
  state.obs = new MutationObserver(() => { state.n++; state.last = performance.now(); });
  state.obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  w.__rwDom = state;
}

/** Since domWatchScript: whether the page changed, and for how long it has not (ms). Stops counting with stop. */
export function domAgeScript(stop: boolean): { changed: boolean; age: number } {
  const w = window as unknown as { __rwDom?: { obs: MutationObserver; n: number; last: number } };
  const s = w.__rwDom;
  if (!s) return { changed: true, age: Infinity };
  const out = { changed: s.n > 0, age: performance.now() - s.last };
  if (stop) { s.obs.disconnect(); delete w.__rwDom; }
  return out;
}

/** Runs a request from inside the page: same origin, same cookies, same session as the site itself. */
export async function fetchScript(args: {
  method: string;
  url: string;
  body?: string;
  headers?: Record<string, string>;
  max: number;
  /** Do not follow a redirect: report it instead. */
  manualRedirect?: boolean;
}): Promise<{ status: number; contentType: string; body: string; redirectedTo?: string }> {
  const r = await fetch(args.url, {
    method: args.method,
    headers: args.headers,
    body: args.body,
    credentials: 'include',
    ...(args.manualRedirect ? { redirect: 'manual' as const } : {}),
  });
  if (r.type === 'opaqueredirect') return { status: 0, contentType: '', body: '', redirectedTo: '' };
  const text = await r.text();
  return {
    status: r.status,
    contentType: r.headers.get('content-type') || '',
    body: text.slice(0, args.max),
    ...(r.redirected ? { redirectedTo: r.url } : {}),
  };
}

/** Answers the next alert / confirm / prompt of the page itself, then restores the native functions. */
export function dialogOverrideScript(policy: { accept: boolean; value?: string }): void {
  const w = window as unknown as Record<'alert' | 'confirm' | 'prompt', (...args: unknown[]) => unknown>;
  const native = { alert: w.alert, confirm: w.confirm, prompt: w.prompt };
  const restore = () => Object.assign(w, native);
  w.alert = () => { restore(); };
  w.confirm = () => { restore(); return policy.accept; };
  w.prompt = (_message: unknown, initial: unknown) => {
    restore();
    return policy.accept ? (policy.value ?? (typeof initial === 'string' ? initial : '')) : null;
  };
}
