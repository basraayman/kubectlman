/**
 * Enhance: grouped by transform, accepted or rejected per group, whole-file diff underneath.
 *
 * The groups come from what the TRANSFORMS REPORT -- each one says what it changed and why --
 * and not from a text diff of the result. Monaco renders the file view below; the grouping is
 * this layer above it. Every pass is a re-parse and a re-emit in the engine: there is no parser
 * in this page and none of this is a text edit.
 */

import { api, whyFailed } from './api.js';
import { $, banner, clear, el } from './dom.js';
import { ed, monacoTheme, scheduleCheck } from './editor.js';
import { announce } from './log.js';
import { state } from './state.js';

const enh = { base: '', groups: [], on: new Set(), text: '', diff: null, models: null };

async function askEnhance(apply) {
  const r = await api('POST', '/v1/manifest/enhance', {
    text: enh.base,
    apply,
    ...(state.targetId !== null ? { targetId: state.targetId } : {}),
  });
  if (r.status !== 200) {
    announce('err', 'this manifest could not be enhanced', whyFailed(r));
    return null;
  }
  return r.body;
}

async function openEnhance() {
  if (!ed.editor) return;
  const model = ed.editor.getModel();
  /** Another tab may have come in front while the engine was asked. This is about the one it was opened on. */
  const here = () => ed.editor.getModel() === model;
  enh.base = model.getValue();
  $('enhanceNote').hidden = true;
  // With nothing applied: the groups and their counts, and a text identical to the base. One
  // round trip answers "what could be done", and ticking a box asks what that would produce.
  const first = await askEnhance([]);
  if (!first || !here()) return;
  enh.groups = first.groups;
  enh.on = new Set(first.groups.filter((g) => g.defaultOn && g.count > 0).map((g) => g.id));
  $('enhancePanel').hidden = false;
  $('pane-editor').classList.add('enhancing');
  renderEnhanceGroups();
  // The diff of what the DEFAULT set does, not of nothing: the panel opens with boxes already
  // ticked, and a diff showing no change beside them would be a lie about what Apply would do.
  const shown = enh.on.size === 0 ? first : await askEnhance([...enh.on]);
  if (here()) await refreshDiff(shown || first);
}

export function closeEnhance() {
  $('enhancePanel').hidden = true;
  $('pane-editor').classList.remove('enhancing');
  if (enh.diff) { enh.diff.dispose(); enh.diff = null; }
  if (enh.models) { enh.models.original.dispose(); enh.models.modified.dispose(); enh.models = null; }
}

function renderEnhanceGroups() {
  const box = $('enhanceGroups');
  clear(box);
  for (const g of [...enh.groups.filter((x) => x.count > 0), ...enh.groups.filter((x) => x.count === 0)]) {
    const row = el('label', 'group-row' + (g.count === 0 ? ' empty' : ''));
    const tick = el('input');
    tick.type = 'checkbox';
    tick.checked = enh.on.has(g.id);
    tick.disabled = g.count === 0;
    tick.addEventListener('change', async () => {
      if (tick.checked) enh.on.add(g.id); else enh.on.delete(g.id);
      /*
        The transforms run in a fixed order and each one sees what the one before it left, so a
        group's count and line total only mean anything for the set that is actually ticked.
        Asking again is the honest answer, and it costs nothing: the engine re-parses text it
        already has, with no cluster read.
      */
      const answer = await askEnhance([...enh.on]);
      if (answer && !$('enhancePanel').hidden) await refreshDiff(answer);
    });
    row.append(tick);
    const text = el('span', 'group-text');
    text.append(el('b', null, g.title));
    text.append(el('span', 'kind', g.count === 0
      ? (g.reason || 'nothing to change')
      : g.count + (g.truncated ? '+' : '') + ' change' + (g.count === 1 ? '' : 's')
        + ' · ' + g.lines + ' line' + (g.lines === 1 ? '' : 's')));
    if (g.count > 0) text.append(el('span', 'group-detail', g.detail));
    // The first few, by path, so a group is not a number somebody has to take on trust.
    if (g.changes.length > 0) {
      const list = el('div', 'group-changes mono');
      for (const c of g.changes.slice(0, 6)) list.append(el('div', null, c.path + ' — ' + c.what));
      if (g.count > g.changes.length) list.append(el('div', 'kind', 'and ' + (g.count - g.changes.length) + ' more'));
      text.append(list);
    }
    row.append(text);
    box.append(row);
  }
}

/**
 * The file view, from Monaco's own diff editor.
 *
 * Monaco computes a diff in a web worker when it has one and ON THE MAIN THREAD when it does
 * not, which is this app: measured in Chromium against the vendored bundle, `getLineChanges()`
 * answers and the decorations render, with Monaco's own "falling back to the main thread"
 * warning in the console and no worker request. A manifest is kilobytes, so the cost of that
 * fallback is not one anybody can feel.
 */
async function refreshDiff(answer) {
  enh.text = answer.text;
  const applied = answer.applied.length === 0 ? 'nothing ticked' : 'applying ' + answer.applied.join(', ');
  $('enhanceSummary').textContent = applied
    + (answer.reformatted ? ' · this file does not round-trip byte for byte; the whole of it is re-emitted' : '');
  if (answer.notes.length > 0) banner($('enhanceNote'), '', 'about this document', answer.notes.join(' · '));
  else $('enhanceNote').hidden = true;
  const m = window.monaco;
  if (!enh.diff) {
    enh.diff = m.editor.createDiffEditor($('diffHost'), {
      theme: monacoTheme(),
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      // Inline: the panel is as wide as the editor above it, and a manifest's lines are long.
      renderSideBySide: false,
      renderOverviewRuler: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      fontSize: 13,
    });
  }
  if (!enh.models) {
    enh.models = {
      original: m.editor.createModel(enh.base, 'yaml'),
      modified: m.editor.createModel(answer.text, 'yaml'),
    };
    enh.diff.setModel(enh.models);
  } else {
    // setValue, not a new model: a new pair every tick would leak one model per click.
    enh.models.modified.setValue(answer.text);
  }
}

$('enhance').addEventListener('click', () => openEnhance());
$('enhanceClose').addEventListener('click', () => closeEnhance());
$('enhanceApply').addEventListener('click', () => {
  if (!ed.editor) return;
  // Through the editor's own edit stack, so one Undo takes the whole thing back off.
  const model = ed.editor.getModel();
  ed.editor.executeEdits('enhance', [{ range: model.getFullModelRange(), text: enh.text }]);
  ed.editor.pushUndoStop();
  closeEnhance();
  scheduleCheck(0);
});
