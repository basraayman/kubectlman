/**
 * Values out of one result, for `{{name}}` in the next command. A test that says `set as` finds one each
 * time its command runs, and somebody can point at one or select it. On the screen that has the words
 * that Postman has for it. They are in no file, and gone when the window closes.
 */

import { api, whyFailed } from './api.js';
import { refreshCapabilities } from './capabilities.js';
import { targetName } from './clusters.js';
import { $, clear, copyText, el } from './dom.js';
import { dressVars } from './environments.js';
import { announce } from './log.js';
import { openMenu } from './menu.js';
import { hiddenIn } from './result.js';
import { state } from './state.js';
import { renderTabs } from './tabs.js';
import { setsVariable, paintTests } from './tests.js';

/** Which command found it, and where. */
export const foundBy = ({ command, targetId }) => command + (targetId === null ? '' : ' on ' + targetName(targetId));

/** What goes along with a command: what was kept, and over that what somebody typed for it. */
export const varsOf = (tab) => ({ ...Object.fromEntries([...state.kept].map(([name, { value }]) => [name, value])), ...tab.vars });

/** What a result leaves for the next command: `Kept` in the engine's tests.ts. Null for what was not in there. */
export function takeKept(kept, command, targetId) {
  for (const [name, value] of Object.entries(kept || {})) state.kept.set(name, { value, command, targetId });
  if (kept) paintKept();
}

export function forgetKept(names) {
  for (const name of names) state.kept.delete(name);
  paintKept();
}

/** The list above the environments, which these go before. */
function paintKept() {
  const box = $('keptValues');
  clear(box);
  box.hidden = state.kept.size === 0;
  box.append(el('div', 'label', 'From results'));
  for (const [name, kept] of [...state.kept].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const row = el('div', 'row varrow');
    row.title = (kept.value === null ? '' : kept.value + '\n') + 'from ' + foundBy(kept);
    const drop = el('button', 'icon rm', '×');
    drop.title = 'Forget this value';
    drop.setAttribute('aria-label', 'Forget ' + name);
    drop.addEventListener('click', () => { forgetKept([name]); refreshCapabilities(); });
    row.append(el('span', 'varname', name), el('span', 'varvalue mono', kept.value ?? 'not in the last result'), drop);
    box.append(row);
  }
  dressVars();
}

/* ------------------------------------------------------------------ keeping one by hand */

/** What can be kept of this text, or of the place in it. The engine says: null after saying why not. */
async function toKeep(what, res) {
  const no = (why) => { announce('err', 'that cannot be a variable', why); return null; };
  // Nothing here can tell which of the words on the screen were the hidden ones.
  if (res.raw) {
    return no(hiddenIn(res.receipt, 'stdout').withheld === 'bare-values'
      ? 'this output is hidden. Use -o json, and right-click the value' : 'hidden values are on the screen. Press Hide first');
  }
  const r = await api('POST', '/v1/to-keep', what);
  return r.status === 200 ? r.body : no(whyFailed(r));
}

/** Ask what to call it. `rule` is the test that finds it again the next time, for one that has that. */
export async function askToKeep({ value, name = '', rule = null }, res) {
  const dialog = $('keepDialog');
  $('keepValue').textContent = value;
  $('keepName').value = name;
  $('keepEach').checked = false;
  $('keepEachRow').hidden = rule === null;
  dialog.returnValue = '';
  dialog.showModal();
  $('keepName').select();
  await new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });
  if (dialog.returnValue !== 'set') return;
  const called = $('keepName').value;
  if (rule !== null && $('keepEach').checked) {
    res.tab.tests = [...res.tab.tests.filter((t) => !setsVariable(t) || t.value !== called), { ...rule, op: 'set as', value: called }];
    paintTests();
    renderTabs();
  }
  const kept = { value, command: res.command, targetId: res.targetId };
  state.kept.set(called, kept);
  paintKept();
  // It can be the namespace of the command in the bar.
  refreshCapabilities();
  // Without the value: the Log has no output in it.
  announce('', '{{' + called + '}} is set', 'from ' + foundBy(kept));
}
$('keepCancel').addEventListener('click', () => $('keepDialog').close(''));
$('keepForm').addEventListener('submit', (e) => { e.preventDefault(); $('keepDialog').close('set'); });

/** The value at the cursor of the viewer, which is where somebody pressed the right button. */
export async function keepPointed(editor) {
  const { result } = state.tab;
  const model = editor.getModel();
  const it = await toKeep({ text: model.getValue(), offset: model.getOffsetAt(editor.getPosition()) }, result);
  if (it) askToKeep({ ...it, rule: { of: 'json', path: it.path } }, result);
}

/** On selected words in the output. Without any, and everywhere else, the menu is the browser's own. */
$('pane-response').addEventListener('contextmenu', (e) => {
  const text = String(document.getSelection());
  if (text.trim() === '' || !(e.target instanceof Element) || !e.target.closest('#stdout, #stderr, #rows')) return;
  e.preventDefault();
  const { result } = state.tab;
  const all = text.trim() === $('stdout').textContent.trim();
  openMenu(null, [
    ['Copy', () => copyText(text)],
    ['Set as variable…', async () => {
      const it = await toKeep({ text }, result);
      if (it) askToKeep({ ...it, rule: all ? { of: 'output' } : null }, result);
    }],
  ], { x: e.clientX, y: e.clientY });
});
