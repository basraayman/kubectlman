/*
  Monaco, and the engine's schema pipeline behind it.

  THREE THINGS ABOUT HOW IT IS LOADED. It is fetched with the bearer and inserted inline, for the
  same reason the page's own files are fetched: a browser cannot put a header on a `<script src>`,
  and nothing here is served without one. It is loaded LAZILY, on the first visit to this tab,
  because it is 3.9 MB and most sessions never open it. And it runs with NO WEB WORKERS -- the
  page's CSP allows none, a worker URL could not carry the token anyway, and the features that
  would ask for one are turned off below. Completion and validation come from the engine over HTTP,
  which is the design rather than a way around the restriction: the schemas are the cluster's own
  and the engine is what holds them.

  THERE IS NO PARSER IN THIS PAGE, the same rule the command bar keeps. Every suggestion, every
  diagnostic and every schema status comes from POST /v1/manifest, so what the editor says and
  what the engine would check cannot drift apart.
*/

import { api, token, whyFailed } from './api.js';
import { note } from './clusters.js';
import { fNamespace, literal, readNow } from './command-bar.js';
import { $, banner, clear, el } from './dom.js';
import { tabsOf } from './saving.js';
import { APPLY, state } from './state.js';
import { activate, openTab, renderTabs, showTab } from './tabs.js';

/**
  Put a manifest in the editor. `collectionId` is where Save writes it back to; without one the
  editor holds a document that came from nowhere and Save is off, which is the case for a
  manifest opened straight off an ingest before it was filed.
*/
export async function openManifest(item, collectionId) {
  const there = collectionId && tabsOf(collectionId, item.id)[0];
  if (there) { activate(there); showTab('editor'); return; }
  const tab = openTab({
    pane: 'editor', text: APPLY,
    label: item.name,
    editing: collectionId ? { collectionId, itemId: item.id, name: item.name } : null,
  });
  if (!await fill(tab, item.text)) return;
  if (item.notes.length > 0) banner($('schemaNote'), '', 'ingested from ' + item.apiVersion, item.notes.join(' · '));
}

/** Put a text in the editor of a tab that was just opened. True when that tab is still in front. */
export async function fill(tab, text) {
  await openEditor();
  if (!ed.editor) return false;
  tab.model.setValue(text);
  // Read back rather than taken from the item: the model may have changed the line endings.
  tab.saved = tab.model.getValue();
  renderTabs();
  if (tab !== state.tab) return false;
  ed.editor.setPosition({ lineNumber: 1, column: 1 });
  ed.editor.focus();
  return true;
}

export const ed = {
  /** The Monaco editor instance, once there is one. */
  editor: null,
  /** The load promise, so two clicks on the tab do not fetch 3.9 MB twice. */
  loading: null,
  /** The text a save last said something about, while that is still in the note above the editor. */
  said: null,
  /** The create promise, so two callers do not build two editors on the one host. */
  opening: null,
  /** Engine notes already shown, so a debounced check does not stack the same sentence. */
  notes: new Set(),
};

const STARTER = [
  '# A manifest. Suggestions and problems come from this cluster\'s own schemas,',
  '# fetched one API group at a time and cached under the hash the server gave.',
  'apiVersion: v1',
  'kind: ConfigMap',
  'metadata:',
  '  name: example',
  'data:',
  '  greeting: hello',
  '',
].join('\n');

/** The namespaces this page has already read, for the live tier of completion. */
function knownNamespaces() {
  const t = state.targets.find((x) => x.id === state.targetId);
  if (!t) return undefined;
  return state.namespaces[t.id];
}

export async function loadMonaco() {
  if (ed.loading) return ed.loading;
  ed.loading = (async () => {
    const headers = { Authorization: 'Bearer ' + token };
    const grab = async (p) => {
      const r = await fetch(p, { headers });
      if (!r.ok) {
        let why = 'the service answered ' + r.status;
        try { why = (JSON.parse(await r.text()).reason) || why; } catch { /* not JSON */ }
        throw new Error(why);
      }
      return r.text();
    };
    const [css, js] = await Promise.all([
      grab('/vendor/monaco/monaco.css'), grab('/vendor/monaco/monaco.js'),
    ]);
    const style = document.createElement('style');
    style.textContent = css;
    document.head.append(style);
    const script = document.createElement('script');
    script.textContent = js;
    document.body.append(script);
    if (!window.monaco) throw new Error('its script stopped halfway');
  })();
  return ed.loading;
}

export function monacoTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'vs' : 'vs-dark';
}

/*
  ONE editor, however many callers ask for one. Monaco is fetched lazily on the first visit to
  this tab, and `showTab('editor')` and a click on an ingested manifest both ask -- so without a
  single promise to await, two `create` calls race on the same host, Monaco reports "Element
  already has context attribute", and the second editor's value lands in the first one's model.
*/
export async function openEditor() {
  ed.opening = ed.opening || openEditorOnce();
  await ed.opening;
  showModel();
}

async function openEditorOnce() {
  const host = $('editorHost');
  try {
    await loadMonaco();
  } catch (e) {
    banner($('schemaNote'), 'err', 'the editor could not be loaded', e.message);
    return;
  }
  ed.editor = window.monaco.editor.create(host, {
    model: null,
    theme: monacoTheme(),
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    tabSize: 2,
    insertSpaces: true,
    renderWhitespace: 'selection',
    fontSize: 13,
    // The two features that would ask for a web worker, off. Word-based suggestions would also
    // offer words out of the document being edited, which in a manifest means offering a value
    // from somebody's stringData block as a completion.
    wordBasedSuggestions: 'off',
    links: false,
  });
  window.monaco.languages.registerCompletionItemProvider('yaml', {
    // `:` and `-` so that typing a key's colon or opening a sequence item asks again, and ` `
    // because a value position begins after the space the colon is followed by.
    triggerCharacters: [':', '-', ' '],
    provideCompletionItems: provideCompletions,
  });
  window.monaco.languages.registerHoverProvider('yaml', { provideHover });
  ed.editor.onDidChangeModelContent(() => { renderTabs(); scheduleCheck(); });
}

/** What the Editor starts with when Helm reads it: `-f -`. */
const VALUES = '# Values for the chart, as in a values.yaml. They go with the command.\n';

/** The Editor holds a manifest, or for a Helm command with `-f -` the values of a chart. */
export function dressEditor() {
  const values = state.helm && state.manifest;
  const pane = $('pane-editor');
  if (values === pane.classList.contains('values')) return;
  pane.classList.toggle('values', values);
  $('editorTitle').textContent = values ? 'Values for Helm' : 'Manifest';
  const { model } = state.tab;
  if (model && [STARTER, VALUES].includes(model.getValue())) {
    model.setValue(values ? VALUES : STARTER);
    state.tab.saved = model.getValue();
  }
  scheduleCheck(0);
}
const holdsValues = () => $('pane-editor').classList.contains('values');

/** Put the front tab's manifest in the editor, starting one if it has none. */
function showModel() {
  if (!ed.editor) return;
  const { tab } = state;
  if (tab.model === null) {
    tab.model = window.monaco.editor.createModel(holdsValues() ? VALUES : STARTER, 'yaml');
    tab.model.updateOptions({ tabSize: 2, insertSpaces: true });
    tab.saved = tab.model.getValue();
  }
  if (ed.editor.getModel() === tab.model) return;
  ed.editor.setModel(tab.model);
  if (tab.view) ed.editor.restoreViewState(tab.view);
  $('completionNote').hidden = true;
  ed.said = null;
  scheduleCheck(0);
}

/** Monaco's offset, which is what POST /v1/manifest takes. */
const offsetOf = (model, position) => model.getOffsetAt(position);

async function provideCompletions(model, position) {
  if (holdsValues()) return { suggestions: [] };
  const offset = offsetOf(model, position);
  const r = await api('POST', '/v1/manifest', manifestBody(model.getValue(), offset));
  if (r.status !== 200 || !r.body || !r.body.completion) return { suggestions: [] };
  const c = r.body.completion;
  /*
    An empty list that means "there are none here" and an empty list that means "nobody asked
    the cluster" are different answers, and Monaco renders both as "No suggestions". So the
    engine's own reason is shown instead -- on its own line, not in the schema banner, which is
    about the document and would otherwise flip back and forth as someone types.
  */
  if (c.items.length === 0 && c.status !== 'cluster' && c.reason !== '') {
    banner($('completionNote'), '', 'no suggestions here', c.reason);
  } else {
    $('completionNote').hidden = true;
  }
  const start = model.getPositionAt(c.wordStart);
  const kinds = window.monaco.languages.CompletionItemKind;
  return {
    suggestions: c.items.map((i) => ({
      label: i.label,
      kind: i.kind === 'key' ? kinds.Property : kinds.Value,
      // The engine's own words for where this came from. A suggestion sourced from the cluster
      // and one sourced from anywhere else must not look the same, so the source is on the row.
      detail: i.detail + (i.source === 'live' ? ' · live' : ''),
      documentation: i.documentation || undefined,
      insertText: i.insert,
      sortText: (i.required ? '0' : '1') + i.label,
      range: {
        startLineNumber: start.lineNumber,
        startColumn: start.column,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      },
    })),
  };
}

/**
 * What the API server's own schema says about the field under the pointer.
 *
 * The hover is asked for SEPARATELY from completion and from the debounced check, because
 * Monaco asks for the three at different moments and at different places. `hover: null` means
 * "asked, nothing to say here"; an absent key would mean "never asked", and the page must not
 * render one as the other.
 */
async function provideHover(model, position) {
  if (holdsValues()) return null;
  const r = await api('POST', '/v1/manifest', manifestBody(model.getValue(), undefined, model.getOffsetAt(position)));
  if (r.status !== 200 || !r.body || !r.body.hover) return null;
  const h = r.body.hover;
  const head = [code(h.path || 'document')];
  if (h.type) head.push(md(h.type));
  if (h.required) head.push('**required**');
  const parts = [head.join(' · ')];
  if (h.documentation) parts.push(md(h.documentation));
  if (h.enum && h.enum.length > 0) parts.push('one of: ' + h.enum.map(code).join(', '));
  // Where this came from, in the engine's words, when it did not come from the cluster.
  if (h.status !== 'cluster' && h.reason) parts.push('_' + md(h.reason) + '_');
  const from = model.getPositionAt(h.start);
  const to = model.getPositionAt(h.end);
  return {
    range: new window.monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column),
    contents: [{ value: parts.join('\n\n') }],
  };
}

/*
  Monaco renders hover contents as MARKDOWN, and every string in one of ours is server text: a
  field description written by whoever wrote the CRD. Rule 2 of this file says command output
  reaches the DOM as text and never as markup, and a schema description is no different, so the
  markdown punctuation is escaped and what the API server wrote renders as what it wrote.
*/
const md = (s) => String(s).replace(/([\\`*_{}[\]()#+\-.!|~<>])/g, '\\$1');
/** The same, for a code span: a backtick inside one would end it, and so would an empty line. */
const code = (s) => '`' + String(s).replace(/`/g, '').replace(/\s+/g, ' ') + '`';

export function manifestBody(text, offset, hoverOffset) {
  const namespaces = knownNamespaces();
  const ns = fNamespace.value.trim();
  return {
    text,
    ...(state.targetId !== null ? { targetId: state.targetId } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(hoverOffset !== undefined ? { hoverOffset } : {}),
    ...(namespaces ? { namespaces } : {}),
    /*
      Where a reference resolves when the DOCUMENT names no namespace. The engine prefers the
      document's own -- it has the parser; this page does not -- and falls back to this, which
      is the namespace the command bar is working in.
    */
    ...(/^[a-z0-9-]{1,63}$/.test(ns) ? { namespace: ns } : {}),
  };
}

let checkTimer = 0;
export function scheduleCheck(ms) {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(checkManifest, ms === undefined ? 250 : ms);
}

/*
  Two checks can be in flight at once -- a cold one that has to fetch 1.5 MB of schema takes
  about 130 ms against a loopback cluster and a warm one takes 9 ms -- so the older answer can
  land second and put stale markers on a document that has moved on. The sequence number is
  what makes the newest answer the one that wins.
*/
let checkSeq = 0;
async function checkManifest() {
  const model = ed.editor && ed.editor.getModel();
  if (!model) return;
  const mine = ++checkSeq;
  if (holdsValues()) {
    window.monaco.editor.setModelMarkers(model, 'kubectlman', []);
    return;
  }
  const r = await api('POST', '/v1/manifest', manifestBody(model.getValue()));
  if (mine !== checkSeq || model !== ed.editor.getModel()) return;
  const said = ed.said === model.getValue();
  if (r.status !== 200) {
    if (!said) banner($('schemaNote'), 'err', 'this manifest could not be checked', whyFailed(r));
    window.monaco.editor.setModelMarkers(model, 'kubectlman', []);
    return;
  }
  setMarkers(model, r.body);
  renderSchemaNote(r.body, said);
  renderProblems(r.body);
  followManifest(r.body.applyWith);
}

/** A large object needs other words to apply it. A command that somebody chose stays. */
function followManifest(line) {
  const { tab } = state;
  if (line === tab.applyWith) return;
  if (tab.opened === tab.applyWith) tab.opened = line;
  if (literal.value === tab.applyWith) {
    literal.value = line;
    renderTabs();
    readNow();
  }
  tab.applyWith = line;
}

const SEVERITY = () => window.monaco.MarkerSeverity;

function setMarkers(model, answer) {
  const markers = answer.diagnostics.map((d) => {
    const from = model.getPositionAt(d.start);
    const to = model.getPositionAt(d.end);
    return {
      severity: d.severity === 'error' ? SEVERITY().Error : SEVERITY().Warning,
      message: d.message,
      startLineNumber: from.lineNumber,
      startColumn: from.column,
      endLineNumber: to.lineNumber,
      endColumn: to.column,
    };
  });
  window.monaco.editor.setModelMarkers(model, 'kubectlman', markers);
}

/**
 * Where the suggestions came from, which is the one thing a user must not have to guess.
 *
 * A suggestion from the cluster is a fact about that cluster; the absence of one is not a
 * statement that a field is wrong. The four statuses say which of those applies, in the
 * engine's words, per document.
 */
function renderSchemaNote(answer, said) {
  const docs = answer.documents || [];
  const checked = docs.filter((d) => d.status === 'cluster');
  const other = docs.filter((d) => d.status !== 'cluster');
  const head = checked.length === 0
      ? 'not checked against any schema'
      : checked.length + ' of ' + docs.length + ' documents checked against this cluster';
  const why = other.map((d) => (d.kind || 'a document') + ': ' + d.reason).join(' · ');
  // Only when something was NOT checked. What was is on the Problems line, where the answer is.
  if (!said) {
    if (other.length === 0) $('schemaNote').hidden = true;
    else banner($('schemaNote'), '', head, why);
  }
  // Each note ONCE. This runs on a debounced keystroke, so appending unconditionally would
  // stack the same sentence about an unreadable schema document a hundred times in a minute.
  for (const n of answer.notes || []) {
    if (ed.notes.has(n)) continue;
    ed.notes.add(n);
    $('treeNotes').append(note('warn', 'schema', n));
  }
}

function renderProblems(answer) {
  const box = $('problems');
  clear(box);
  const list = answer.diagnostics || [];
  $('problemCount').textContent = list.length === 0
    ? (answer.local ? 'nothing the parser could object to; no schema was consulted'
      : 'none' + ((answer.documents || []).length > 0 ? ', checked against this cluster’s own schemas' : ''))
    : list.length + (answer.truncated ? '+ (more than this were found)' : '');
  for (const d of list) {
    const row = el('div', 'problem ' + d.severity);
    row.append(el('span', 'ppath mono', d.path || 'document'));
    row.append(el('span', 'pmsg', d.message));
    row.addEventListener('click', () => {
      if (!ed.editor) return;
      const at = ed.editor.getModel().getPositionAt(d.start);
      ed.editor.revealPositionInCenter(at);
      ed.editor.setPosition(at);
      ed.editor.focus();
    });
    box.append(row);
  }
}
