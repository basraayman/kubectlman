/**
 * What is wrong with the manifest in front: a list in the panel, and a count in the bar.
 *
 * "None" is only for a manifest that something looked at. The schemas are the cluster's own, and there
 * can be no cluster, or one that does not answer. That is no sign that a field is right.
 */

import { targetName } from './clusters.js';
import { $, clear, el } from './dom.js';
import { ed, openEditor } from './editor.js';
import { state } from './state.js';
import { showTab } from './tabs.js';

/** What to say of a tab whose last check gave this: a word for in the bar, and the sentence above the list. */
function sayOf(checked) {
  if (checked === null) return ['', 'There is no manifest in this tab.'];
  if (checked.values) return ['', 'This tab has values for a chart, and nothing checks those.'];
  if (checked.why) return ['not checked', 'This manifest could not be checked: ' + checked.why];
  const { diagnostics, documents, local, notes, truncated } = checked.answer;
  const good = documents.filter((d) => d.status === 'cluster').length;
  const found = diagnostics.length > 0 && String(diagnostics.length) + (truncated ? '+' : '');
  if (documents.length === 0) return [found || '', found ? 'Nothing else is checked until this can be read.' : 'There is nothing in it yet.'];
  if (local) return [found || 'not checked', 'No cluster is picked, so there are no schemas to check this against.'];
  const cluster = targetName(checked.targetId);
  if (good === documents.length) return [found || 'none', 'Checked against the schemas of ' + cluster + '.'];
  const why = [...documents.filter((d) => d.status !== 'cluster').map((d) => (d.kind || 'A document') + ': ' + d.reason), ...notes].join('. ');
  return good === 0 ? [found || 'not checked', 'Not checked against a schema. ' + why]
    : [found || 'not all checked', good + ' of ' + documents.length + ' documents ' + (good === 1 ? 'is' : 'are')
      + ' checked against the schemas of ' + cluster + '. ' + why];
}

/** For the tab in front, after another one came forward and after a check. */
export function paintProblems() {
  const { checked } = state.tab;
  const [count, about] = sayOf(checked);
  const list = checked && checked.answer ? checked.answer.diagnostics : [];
  $('problemCount').textContent = count;
  $('problemCount').className = list.length === 0 ? '' : list.some((d) => d.severity === 'error') ? 'error' : 'warning';
  $('problemsAbout').textContent = about;
  const box = $('problems');
  clear(box);
  for (const d of list) {
    const row = el('button', 'problem ' + d.severity);
    row.append(el('span', 'pline', 'line ' + String(state.tab.model.getPositionAt(d.start).lineNumber)), el('span', 'pmsg', d.message));
    row.addEventListener('click', () => goTo(state.tab.model.getPositionAt(d.start)));
    box.append(row);
  }
}

/** Put the cursor there, in the manifest in front. */
export async function goTo(at) {
  showTab('editor');
  await openEditor();
  ed.editor.revealPositionInCenter(at);
  ed.editor.setPosition(at);
  ed.editor.focus();
}
