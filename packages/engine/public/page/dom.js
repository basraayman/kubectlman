/** Small helpers to build the page with. */

/** @type {(id: string) => any} */
export const $ = (id) => document.getElementById(id);
/** @type {(selector: string) => any[]} */
export const $$ = (selector) => [...document.querySelectorAll(selector)];
/** @type {(tag: string, cls?: string | null, text?: string) => any} */
export const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text; // the only way text gets in
  return n;
};
export const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };
/** One of the symbols drawn at the top of index.html. */
export const symbol = (name) => {
  const [svg, use] = ['svg', 'use'].map((tag) => document.createElementNS('http://www.w3.org/2000/svg', tag));
  svg.setAttribute('class', 'sym');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#sym-' + name);
  svg.append(use);
  return svg;
};
/** Most lists are back before anybody has seen that they were read again. One turn of the arrow. */
export const oneTurn = () => new Promise((r) => { setTimeout(r, 600); });
/** Have a refresh button turn while its work goes on. */
export const refreshes = (button, work) => button.addEventListener('click', async () => {
  button.setAttribute('aria-busy', 'true');
  try { await Promise.all([work(), oneTurn()]); } finally { button.setAttribute('aria-busy', 'false'); }
});

/** Save on Enter, and on leaving the box if the text changed. Used for every rename here. */
export function commitOn(input, save) {
  const was = input.value;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  input.addEventListener('blur', () => { if (input.value !== was) save(input.value.trim()); });
}

/** A text in pieces, with these words marked in it. For `append`. */
export const marked = (text, words) => (words.length === 0 ? [text] : text
  .split(new RegExp('(' + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'i'))
  .map((part, i) => (i % 2 ? el('mark', null, part) : part)));

/**
 * A search field above a list of buttons. `look` fills the list, a moment after the last key. Enter opens
 * the first one, and the arrows go through them.
 */
export function searches(field, list, look) {
  let soon;
  field.addEventListener('input', () => { clearTimeout(soon); soon = setTimeout(look, field.value === '' ? 0 : 150); });
  field.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    clearTimeout(soon);
    await look();
    const first = list.querySelector('button');
    if (first && field.value.trim() !== '') first.click();
  });
  for (const n of [field, list]) {
    n.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const stops = [field, ...list.querySelectorAll('button')];
      const next = stops[stops.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { e.preventDefault(); next.focus(); }
    });
  }
}

/** Put this on the clipboard, and answer whether it is there. */
export function copyText(text, beside = document.body.lastElementChild) {
  // Through a selection and not `navigator.clipboard`, which asks for a permission that the
  // desktop window grants to nobody.
  const held = el('textarea');
  held.value = text;
  // Beside the button that was pressed: an open dialog lets nothing outside it be selected.
  beside.after(held);
  held.select();
  const ok = document.execCommand('copy');
  held.remove();
  return ok;
}

/** Make a button copy what `read` answers, and say that it did. */
export function copies(button, read) {
  button.addEventListener('click', () => {
    const ok = copyText(read(), button);
    button.textContent = ok ? 'Copied' : 'Not copied';
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  });
}

export function banner(node, kind, head, detail) {
  clear(node);
  node.className = 'banner' + (kind === 'err' ? ' err' : '');
  node.append(el('b', null, head));
  if (detail) node.append(document.createTextNode(' — ' + detail));
  node.hidden = false;
}
