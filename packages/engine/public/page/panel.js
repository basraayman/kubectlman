/**
 * The panel at the bottom, and the buttons in the bar under it. It opens for whoever asks and never by
 * itself: until then the bar has a count of the problems, and of what went wrong.
 */

import { $, $$ } from './dom.js';
import { savePanels } from './layout.js';
import { paintLog } from './log.js';

/** What it shows, or null while it is shut, and what the key brings back then. */
let open = null;
let last = 'log';

export const openPanel = () => open;

export function showPanel(name) {
  open = name;
  last = name || last;
  for (const id of ['panel', 'splitPanel']) $(id).hidden = name === null;
  for (const b of $$('#panel [data-panel]')) b.classList.toggle('on', b.dataset.panel === name);
  for (const b of $$('.foot [data-panel]')) b.setAttribute('aria-expanded', String(b.dataset.panel === name));
  $('problemsPane').hidden = name !== 'problems';
  $('log').hidden = name !== 'log';
  $('logTools').hidden = name !== 'log';
  if (name === 'log') paintLog();
}

/** The same, for somebody who will want to find it like that the next time. */
export function choosePanel(name) {
  showPanel(name);
  savePanels();
}

for (const b of $$('#panel [data-panel]')) b.addEventListener('click', () => choosePanel(b.dataset.panel));
for (const b of $$('.foot [data-panel]')) b.addEventListener('click', () => choosePanel(b.dataset.panel === open ? null : b.dataset.panel));
$('panelClose').addEventListener('click', () => choosePanel(null));
// The key VS Code has for it.
document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'j' || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
  // Also when there is nothing to do: see the keys of the tabs.
  e.preventDefault();
  if (!document.querySelector('dialog[open]')) choosePanel(open === null ? last : null);
});
