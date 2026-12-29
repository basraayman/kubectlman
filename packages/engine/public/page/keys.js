/** The keys that show what can go at the cursor in the Editor, and the pane in Preferences to choose them. */

import { $, clear, el } from './dom.js';
import { prefsStatus, prow, pstate, savePrefs } from './prefs.js';

const MAC = /Mac/.test(navigator.platform);
/** Those that Monaco has for it itself. */
const DEFAULTS = MAC ? ['Ctrl+Space', 'Alt+Escape', 'Meta+I'] : ['Ctrl+Space', 'Ctrl+I'];
const suggestKeys = () => (pstate.prefs && pstate.prefs.suggestKeys) || DEFAULTS;

/** What is pressed, as `Ctrl+Space`. Nothing yet while that is only Ctrl, Shift and the like. */
function pressed(e) {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return null;
  // With ⌥ a Mac makes another character of it, so then the key itself counts.
  const key = /^[!-~]$/.test(e.key) && !e.altKey ? e.key.toUpperCase() : e.code.replace(/^(Key|Digit)/, '');
  return key && [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', key].filter(Boolean).join('+');
}

/** The way a Mac writes its own keys, on a Mac. */
const shown = (keys) => (MAC ? keys.replace('Alt+', '⌥').replace('Shift+', '⇧').replace('Meta+', '⌘') : keys.replace('Meta+', 'Win+')).replace('Escape', 'Esc');

/** Have the editor go by these keys and not by its own. */
export function bindSuggest(editor) {
  window.monaco.editor.addKeybindingRules([{ keybinding: 0, command: '-editor.action.triggerSuggest' }]);
  let before = null;
  editor.getContainerDomNode().addEventListener('keydown', (e) => {
    const keys = pressed(e);
    if (!keys) return;
    // The second half of one of Monaco's own, such as ⌘K ⌘I.
    const isSecond = before === (MAC ? 'Meta+K' : 'Ctrl+K');
    before = keys;
    // With the list open, Monaco shows more about a suggestion on some of them.
    if (isSecond || !suggestKeys().includes(keys) || document.querySelector('.suggest-widget.visible')) return;
    e.preventDefault();
    e.stopPropagation();
    editor.trigger('keys', 'editor.action.triggerSuggest', {});
  }, true);
}

/** Why these keys can't be it. */
function whyNot(keys) {
  if (!/(Ctrl|Alt|Meta)\+|^(Shift\+)?F\d+$/.test(keys)) return `Hold Ctrl${MAC ? ', ⌥ or ⌘' : ' or Alt'} with it, or you can't type ${shown(keys)} any more`;
  // The app's own, and those of every text field and window.
  if (!keys.includes('Alt+') && /\+[TWSKJFCVXAZYQHMR0,=+-]$/.test(keys)) return `${shown(keys)} does something else already`;
  return '';
}

const change = async (to) => { if (await savePrefs(() => ({ suggestKeys: to(suggestKeys()) }))) renderKeys(); };

export function renderKeys() {
  const box = $('prefKeys');
  clear(box);
  for (const keys of suggestKeys()) {
    const row = prow('');
    row.firstChild.append(el('kbd', null, shown(keys)));
    const off = el('button', 'mini rm', 'Remove');
    off.setAttribute('aria-label', 'Remove ' + shown(keys));
    off.addEventListener('click', () => change((all) => all.filter((k) => k !== keys)));
    row.append(off);
    box.append(row);
  }
  if (suggestKeys().length === 0) box.append(el('p', 'hint', 'None. Suggestions still come while you type.'));
  $('defaultKeys').disabled = suggestKeys().join() === DEFAULTS.join();
}

let listening = null;
function stop() {
  if (listening) listening.abort();
  listening = null;
  $('addKeys').textContent = 'Add keys…';
}
$('addKeys').addEventListener('click', () => {
  if (listening) return stop();
  listening = new AbortController();
  $('addKeys').textContent = 'Press them now, or Esc';
  prefsStatus('');
  window.addEventListener('keydown', (e) => {
    // Or Esc closes this window.
    e.preventDefault();
    const keys = pressed(e);
    if (!keys) return;
    stop();
    if (keys === 'Escape') return;
    if (whyNot(keys)) prefsStatus(whyNot(keys), true);
    else change((all) => [...all, keys]);
  }, { capture: true, signal: listening.signal });
});
$('addKeys').addEventListener('blur', stop);
$('defaultKeys').addEventListener('click', () => change(() => null));
