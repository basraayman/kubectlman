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
import { fNamespace, literal, readNow } from './command-bar.js';
import { $, banner } from './dom.js';
import { bindSuggest } from './keys.js';
import { jot } from './log.js';
import { paintProblems } from './problems.js';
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
  await fill(tab, item.text);
  if (item.notes.length > 0) jot('about ' + item.kind + ' ' + item.name, item.notes.join('\n'));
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
  /** The create promise, so two callers do not build two editors on the one host. */
  opening: null,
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
    banner($('editorNote'), 'err', 'the editor could not be loaded', e.message);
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
    // Or the list of suggestions ends where the editor does.
    fixedOverflowWidgets: true,
    // The two features that would ask for a web worker, off. Word-based suggestions would also
    // offer words out of the document being edited, which in a manifest means offering a value
    // from somebody's stringData block as a completion.
    wordBasedSuggestions: 'off',
    links: false,
    // To Monaco a field is a string until its colon is there, and it suggests nothing in strings.
    quickSuggestions: { other: true, comments: false, strings: true },
  });
  bindSuggest(ed.editor);
  window.monaco.languages.registerCompletionItemProvider('yaml', {
    // `:` and `-` so that typing a key's colon or opening a sequence item asks again, and ` `
    // because a value position begins after the space the colon is followed by.
    triggerCharacters: [':', '-', ' '],
    provideCompletionItems: provideCompletions,
  });
  window.monaco.languages.registerHoverProvider('yaml', { provideHover });
  ed.editor.onDidChangeModelContent((e) => { renderTabs(); scheduleCheck(); suggestUnder(e); });
}

/** Enter after a field that has more in it: say what. Monaco doesn't take Enter as a reason to suggest. */
function suggestUnder({ changes: [change], changes, isUndoing, isRedoing, isFlush }) {
  if (isUndoing || isRedoing || isFlush || changes.length !== 1 || !/^\r?\n *$/.test(change.text)) return;
  if (!/^[^#]*:\s*$/.test(ed.editor.getModel().getLineContent(change.range.startLineNumber))) return;
  // Once the cursor is there. `auto` shows nothing when there is nothing.
  setTimeout(() => ed.editor.trigger('enter', 'editor.action.triggerSuggest', { auto: true }));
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
    engine's own reason is said too, but once: Monaco asks at every colon.
  */
  if (c.items.length === 0 && c.status !== 'cluster' && c.reason !== '') jot('no suggestions here', c.reason, '');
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
      // Kubernetes ends what it says about a field that only the cluster fills in with this.
      sortText: (i.required ? '0' : / Read-only\.( |$)/.test(i.documentation) ? '2' : '1') + i.label,
      // Monaco leaves out what doesn't look like the word that was typed.
      ...(c.instead && { filterText: c.word }),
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
  const { tab } = state;
  const { model } = tab;
  if (!model) return;
  const mine = ++checkSeq;
  const { targetId } = state;
  const r = holdsValues() ? null : await api('POST', '/v1/manifest', manifestBody(model.getValue()));
  if (mine !== checkSeq || tab !== state.tab || model !== tab.model) return;
  tab.checked = r === null ? { values: true } : r.status === 200 ? { answer: r.body, targetId } : { why: whyFailed(r) };
  setMarkers(model, tab.checked.answer ? r.body.diagnostics : []);
  paintProblems();
  if (tab.checked.answer) followManifest(r.body.applyWith);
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

function setMarkers(model, diagnostics) {
  const markers = diagnostics.map((d) => {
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
