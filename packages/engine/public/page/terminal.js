/*
  A terminal.

  For a command that asks for one: `exec -it` and its kind. xterm.js draws it, and it belongs to
  its result, so it stays with its tab. What comes out of it is a stream like any other; what is
  typed goes back by `POST /v1/streams/:id/input`.

  `{ xterm, fit, host, typed, sending, size }`: `host` is the element it lives in, `typed` what has
  not been sent yet, `size` what the command was started with.
*/

import { api, token } from './api.js';
import { $, el } from './dom.js';
import { onScreen, paintOutput } from './result.js';
import { state } from './state.js';

let xtermLoading = null;
function loadXterm() {
  xtermLoading = xtermLoading || (async () => {
    const [css, js] = await Promise.all(['css', 'js'].map(async (kind) => {
      const r = await fetch('/vendor/xterm/xterm.' + kind, { headers: { Authorization: 'Bearer ' + token } });
      if (r.ok) return r.text();
      throw new Error((await r.json()).reason || 'the service answered ' + r.status);
    }));
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    const script = document.createElement('script');
    script.textContent = js;
    document.body.append(script);
  })();
  xtermLoading.catch(() => { xtermLoading = null; });
  return xtermLoading;
}

export function terminalTheme() {
  const style = getComputedStyle(document.documentElement);
  const colour = (name) => style.getPropertyValue(name).trim();
  return {
    background: colour('--bg1'), foreground: colour('--text'), cursor: colour('--accent'),
    cursorAccent: colour('--bg1'), selectionBackground: colour('--bg3'), selectionForeground: colour('--text'),
  };
}

/** A screen, and what keeps it the size of its place. */
export async function newTerminal(more) {
  await loadXterm();
  const xterm = new window.Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
    fontSize: 12,
    cursorBlink: true,
    scrollback: 5000,
    theme: terminalTheme(),
    // Sixteen colours chosen for a dark screen also have to read on a light one.
    minimumContrastRatio: 4.5,
    // Whatever runs in there can print a link that says one thing and opens another.
    linkHandler: { activate() {} },
    disableStdin: true,
    ...more,
  });
  const fit = new window.FitAddon.FitAddon();
  xterm.loadAddon(fit);
  return { xterm, fit };
}

/** Give a result a terminal; answers its size. */
export async function openTerminal(res) {
  const { xterm, fit } = await newTerminal();
  const host = el('div');
  res.term = { xterm, fit, host, typed: '', sending: false };
  paintOutput(res);
  xterm.open(host);
  fitTerminal();
  xterm.attachCustomKeyEventHandler((e) => {
    // Over: the keyboard belongs to the page again, Tab included.
    if (!res.live) return false;
    // The browser's own copy and paste, which are ⌘C and ⌘V on a Mac and these everywhere else.
    const key = e.key.toLowerCase();
    return /Mac/.test(navigator.platform) || !e.ctrlKey || !(key === 'v' || (key === 'c' && xterm.hasSelection()));
  });
  return (res.term.size = sizeOf(xterm));
}

const sizeOf = ({ cols, rows }) => ({ cols, rows });

/**
 * Pass on the size a screen has, whenever that is not what the other side thinks it is. One at a
 * time, because of two at once the old one can arrive last.
 */
export function keepSize(xterm, at, going, known) {
  let before = Promise.resolve();
  const tell = () => {
    const size = sizeOf(xterm);
    before = before.then(async () => { if (going()) await api('POST', at + '/size', size); });
  };
  xterm.onResize(tell);
  if (!known || known.cols !== xterm.cols || known.rows !== xterm.rows) tell();
}

export function connectTerminal(res) {
  const { term } = res;
  const { xterm } = term;
  const at = '/v1/streams/' + encodeURIComponent(res.live.id);
  xterm.options.disableStdin = false;
  xterm.onData((data) => { term.typed += data; sendTyped(term, at, () => res.live); });
  keepSize(xterm, at, () => res.live, term.size);
  if (onScreen(res)) xterm.focus();
}

/** One request at a time, or two keys could arrive in the other order. */
export async function sendTyped(term, at, going) {
  if (term.sending) return;
  term.sending = true;
  while (term.typed !== '' && going()) {
    // A paste can be larger than a request may be. Never cut in the middle of a character.
    let cut = 65536;
    if (/[\uD800-\uDBFF]/.test(term.typed[cut - 1] || '')) cut -= 1;
    const data = term.typed.slice(0, cut);
    term.typed = term.typed.slice(cut);
    await api('POST', at + '/input', { data });
  }
  term.sending = false;
}

/** The command is gone. What it left on the screen stays until the next one. */
export function disconnectTerminal(res) {
  const { xterm } = res.term;
  xterm.options.disableStdin = true;
  xterm.options.cursorBlink = false;
  xterm.write('\x1b[?25l');
}

/** Let go of a result's terminal, unless something still runs in it: then its end does this. */
export function shutTerminal(res) {
  if (!res || !res.term || res.running) return;
  res.term.xterm.dispose();
  res.term.host.remove();
  res.term = null;
}

export function paintTerminal(res) {
  const box = $('terminal');
  box.hidden = res.term === null;
  if (box.hidden || box.firstChild === res.term.host) return;
  box.replaceChildren(res.term.host);
}

function fitTerminal() {
  const res = state.tab.result;
  if (res && res.term && res.term.xterm.element) res.term.fit.fit();
}
let fitting = 0;
// A divider being dragged is a hundred sizes, and the program in there draws itself for each.
new ResizeObserver(() => { clearTimeout(fitting); fitting = setTimeout(fitTerminal, 80); }).observe($('terminal'));

/** What a terminal holds, a line it wrapped being one line. */
export function screenOf(term) {
  if (term.xterm.hasSelection()) return term.xterm.getSelection();
  const { active } = term.xterm.buffer;
  let text = '';
  for (let i = 0; i < active.length; i++) {
    const next = active.getLine(i + 1);
    const wraps = Boolean(next && next.isWrapped);
    text += active.getLine(i).translateToString(!wraps) + (wraps ? '' : '\n');
  }
  return text.trimEnd() + '\n';
}
