/*
  The workbench page. No framework, no bundler, no build step: this file is served as it is.

  Three rules it keeps everywhere:

    1. The token lives in this closure and nowhere else — never localStorage, never
       sessionStorage, never a cookie, never a query string. It arrives in the URL fragment,
       which the browser does not send to a server.
    2. Command output is untrusted text. It reaches the DOM through textContent or an input's
       value, never through innerHTML, and never as an attribute a browser would fetch.
    3. The structured row and the literal line are bound through the ENGINE's parser
       (POST /v1/command -> parseCommand / renderCommand / locateVerb), so what the fields say
       and what the engine will execute cannot drift apart. There is no parser in this file.
*/

(() => {
  'use strict';

  /* ------------------------------------------------------------------ the token and the API */

  const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';

  /** Whether the last request reached the service. Only used to report the change once. */
  let reachable = true;

  async function api(method, url, body) {
    const headers = { Authorization: 'Bearer ' + token };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      /*
        The service is not answering. Every caller already shows its own banner, but those are
        per-action, small, and sit inside whichever pane you were using -- while the header went on
        naming a kubectl version and the status line went on saying "in sync", so a page whose
        engine had stopped looked healthy and simply had dead buttons. Reported once, here, where
        every request passes, and sticky until something succeeds.
      */
      if (reachable) {
        reachable = false;
        setSync('bad', 'the service is not answering: it may have stopped. Restart it, then reload this page.');
      }
      /*
        The reason, not the browser's word for it. Callers surface `reason` in their own banners,
        and "Failed to fetch" is what a browser says, not something a person can act on. Every one
        of those banners now says the same actionable thing, and the browser's text is kept on the
        end for anyone reading a bug report.
      */
      return {
        status: 0,
        body: {
          error: 'unreachable',
          reason: 'the service is not answering: it may have stopped. Restart it, then reload this page. ('
            + String(e && e.message) + ')',
        },
      };
    }
    // It answered, whatever it answered: a 404 still means the service is there.
    if (!reachable) {
      reachable = true;
      setSync('ok', 'the service is answering again');
      // Put the real status back. `fromLiteral` and not `load`: load() focuses the command line,
      // and a service coming back should not snatch the cursor out of whatever you were typing in.
      fromLiteral();
    }
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed, text };
  }

  /* ------------------------------------------------------------------ tiny DOM helpers */

  /*
    Why a request failed, in the service's own words where it has any.

    A 413 has none: the body limit is the HTTP server's and it answers before any route of ours
    runs, so nothing on the other end has looked at the manifest to say what is wrong with it.
    That is the one status this page has to explain for itself.
  */
  const whyFailed = (r) => (r.body && r.body.reason)
    || (r.status === 413 ? 'this manifest is larger than the service will accept in one request' : '')
    || 'the service answered ' + r.status;

  /** What kubectl says is wrong. If it can't reach the cluster, it logs that five times before it says so. */
  const complaint = (stderr) => stderr.split('\n').filter((line) => line.trim() !== '' && !/^[IWEF]\d{4} /.test(line));

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text; // the only way text gets in
    return n;
  };
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };
  /** One of the symbols drawn at the top of index.html. */
  const symbol = (name) => {
    const [svg, use] = ['svg', 'use'].map((tag) => document.createElementNS('http://www.w3.org/2000/svg', tag));
    svg.setAttribute('class', 'sym');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#sym-' + name);
    svg.append(use);
    return svg;
  };
  /** Most lists are back before anybody has seen that they were read again. One turn of the arrow. */
  const oneTurn = () => new Promise((r) => { setTimeout(r, 600); });
  /** Have a refresh button turn while its work goes on. */
  const refreshes = (button, work) => button.addEventListener('click', async () => {
    button.setAttribute('aria-busy', 'true');
    try { await Promise.all([work(), oneTurn()]); } finally { button.setAttribute('aria-busy', 'false'); }
  });

  /* ------------------------------------------------------------------ state */

  /**
   * One tab: a command, the cluster it goes to, what came of it, and a manifest if one is open.
   *
   * The one in front has its command in the bar and its cluster in the picker, so `text` and
   * `targetId` are only filled in while a tab is behind another.
   */
  let tabCount = 0;
  const APPLY = 'kubectl apply -f -';
  const freshTab = () => ({
    id: ++tabCount,
    text: '',
    /** The text it was opened with. While they are the same, nothing has been typed here. */
    opened: '',
    /** What goes with its manifest until somebody picks another command. The engine says what applies it. */
    applyWith: APPLY,
    targetId: null,
    vars: {},
    pane: 'response',
    /** What has to be true of its result: `{ of, path, op, value }`, as `testsIn` cleans them. */
    tests: [],
    /** The saved request in the bar: `{ collectionId, requestId, name, text, tests }`, as the file has it. */
    request: null,
    /** Set on a tab that edits a live object: `{ targetId, kind, name, namespace, note }`. See `openLive`. */
    live: null,
    /** Set on a tab that runs a whole collection instead of one command: see `openRunner`. */
    runner: null,
    /** What the Response and Receipt panes show. See `blank` for what is in one. */
    result: null,
    /** The manifest: Monaco's model, the text it was last saved as, and where the cursor was. */
    model: null,
    saved: '',
    view: null,
    /** What to call the manifest, and the item it came from when it came from one. */
    label: '',
    editing: null,
  });
  const firstTab = freshTab();

  const state = {
    tabs: [firstTab],
    /** The tab in front. */
    tab: firstTab,
    targets: [],
    /** Whether the engine has said which clusters there are. Until then, none is not an answer. */
    targetsKnown: false,
    /** The pipes and redirects on the line, which the fields leave as they are. */
    rest: '',
    /** Every command there is to pick, as `GET /v1/commands` lists them. */
    commands: [],
    /** Whether the command on the line reads a manifest, which is then what is in the editor. */
    manifest: false,
    /** The cluster a command goes to. Null means none is picked, and nothing is sent until one is. */
    targetId: null,
    /** What to call each target on screen, and the context kubectl would use. Both the engine's. */
    names: {},
    current: null,
    /** The kubeconfig of each cluster that came out of a file somebody added. */
    files: {},
    /** The clusters that let nobody in, the last time one was asked anything, and what the sign-in program said about it. */
    notSignedIn: new Map(),
    /** The programs that are signing somebody in right now, oldest first: `sign-in` in `GET /v1/events`. */
    signingIn: [],
    /** The sign-in programs this kubeconfig needs, as `GET /v1/plugins` reports them. */
    plugins: { plugins: [], unusedGrants: [] },
    /** Namespaces learned per context by running `kubectl get ns -o name`. */
    namespaces: {},
    /** Flags the last successful parse found, so re-rendering the fields keeps them. */
    flags: [],
    structured: false,
    /** Every type the chosen cluster serves, from the last answer that named them. */
    types: [],
    /**
     * Whether the text in the bar runs at `POST /v1/stream` rather than at `POST /v1/run`. The
     * ENGINE's answer, out of `POST /v1/command`: there is no second rule for it in this file,
     * because `-f` is a follow on `logs` and a filename on `get` and this page has no parser.
     */
    streams: false,
    /**
     * The word the engine dispatches on, from the same view: null when the text is not a command
     * line. Used for the one place the page needs the verb -- the Send button's word for a
     * forward. Not a second rule for what streams; `streams` above is that answer.
     */
    dispatched: null,
    /**
     * The last capability answer, per `targetId\u0000namespace\u0000kind`. The ENGINE caches the
     * cluster reads; this only keeps the page from re-asking on every keystroke in the kind field.
     */
    caps: {},
    /** The capabilities of the kind currently in the bar, or null when none are known. */
    verbs: null,
    /**
     * The collection files, as `GET /v1/collections` summarises them. `null` means this service
     * was started without a collection directory, which is a different thing from having none.
     */
    collections: [],
    /**
     * Which slice of the collection directory is on screen, and how many files there are.
     *
     * The page is taken in the LISTING and not here: the engine parses every file it lists, so
     * drawing fewer rows out of a listing that read a thousand files would save nothing. `total`
     * comes back with every page and costs one readdir.
     */
    page: { offset: 0, limit: 50, total: 0 },
    /** The full file for each collection the rail has opened, keyed by id: `{ rev, collection }`. */
    open: {},
    expanded: new Set(),
    /** The item being dragged, while one is: `{ collectionId, itemId }`. */
    dragging: null,
    /** The item whose grip should hold focus after a re-render, so a keyboard move can continue. */
    focusGrip: null,
    /** Which folders somebody opened or closed, by `folderKey`. The others are as they start. */
    folders: new Map(),
    /** Environment summaries, the active one, and its values (for the placeholders). */
    environments: [],
    environmentId: null,
    envValues: {},
    /** The environment files the Env tab has opened for editing, keyed by id. */
    envOpen: {},
    envExpanded: new Set(),
    /** The `{{names}}` the last parse found, so the environment can refill the row. */
    variables: [],
    /** The inventory the rail is showing, and which object names are ticked for ingest. */
    inventory: null,
    picked: new Map(),
  };

  const OUTPUTS = [['', 'output: default'], ['wide', '-o wide'], ['json', '-o json'],
                   ['yaml', '-o yaml'], ['name', '-o name']];

  /** What was taken out of an output, for what is no path in a document: `redacted` in trace.ts. */
  const HIDDEN = {
    line: 'a line that could have a password in it',
    token: 'something that looks like a token',
    typed: 'a value that is on the command line',
    pem: 'a certificate or a key',
    diff: 'a difference that could be in a Secret',
    'home-path': 'the path of your home folder',
    'credential-helper': 'the program that signs you in',
  };

  /** What a fresh install shows, until there is a collection. In no file. */
  const EXAMPLES = [
    { label: 'pods in kube-system', text: 'kubectl get pods -n kube-system' },
    { label: 'describe a node', text: 'kubectl describe node {{node}}' },
    { label: 'recent logs', text: 'kubectl logs {{pod}} -n {{ns}} --tail=20' },
    { label: 'delete a pod, which asks first', text: 'kubectl delete pod {{pod}} -n {{ns}}' },
  ];

  /** Plain words for `redaction.<stream>.withheld`. Not an empty box, and not a category code. */
  const WITHHELD = {
    'secret-context': 'something from a Secret could be in it',
    'oversize': 'there is too much of it to search for credentials',
    'unscannable': 'it looks like a document but could not be read, so it was not searched for credentials',
    // A stream's receipt. Not a failure of any kind: the output was shown as it arrived and never
    // collected, so there was nothing to keep. See `stream.ts`.
    'streamed': 'it was shown as it arrived and never collected',
  };

  /* ------------------------------------------------------------------ the command bar */

  const fVerb = $('fVerb'), fKind = $('fKind'), fName = $('fName');
  const fNamespace = $('fNamespace'), fOutput = $('fOutput');
  const literal = $('literal'), sync = $('sync'), syncText = $('syncText');
  const fieldsRow = $('fieldsRow'), extraFlags = $('extraFlags');

  for (const [v, label] of OUTPUTS) fOutput.append(new Option(label, v));

  const FIELDS = [fVerb, fKind, fName, fNamespace, fOutput];
  /** True while one side of the binding is writing the other, so the write does not echo back. */
  let binding = false;

  const isOutputFlag = (f) => f.name === '-o' || f.name === '--output';

  function currentStructured() {
    const s = { verb: fVerb.value, flags: state.flags.filter((f) => !isOutputFlag(f)) };
    const kind = fKind.value.trim(), name = fName.value.trim(), ns = fNamespace.value.trim();
    if (kind) s.kind = kind;
    if (name) s.name = name;
    if (ns) s.namespace = ns;
    if (fOutput.value) s.flags = s.flags.concat([{ name: '-o', value: fOutput.value, enabled: true }]);
    return s;
  }

  /**
   * Show an output format the dropdown does not list (`-o jsonpath=…`, `-o custom-columns=…`)
   * rather than losing it: a select cannot hold a value it has no option for, and the next render
   * from the fields would quietly drop the flag.
   */
  function setOutput(value) {
    const known = Array.from(fOutput.options).some((o) => o.value === value);
    if (!known) {
      let custom = fOutput.querySelector('option[data-custom]');
      if (!custom) {
        custom = new Option('', '');
        custom.dataset.custom = '1';
        fOutput.append(custom);
      }
      custom.value = value;
      custom.text = '-o ' + value;
    }
    fOutput.value = value;
  }

  function setSync(kind, text) {
    sync.dataset.state = kind;
    sync.className = 'sync' + (kind === 'ok' ? '' : ' ' + kind) + (text === '' ? ' quiet' : '');
    syncText.textContent = text;
  }

  const isHelm = (word) => word.startsWith('helm ');

  /** The fields for what the command takes: a resource and a name, or for Helm a release and a chart. */
  function dressFields(word) {
    const helm = isHelm(word);
    if (helm !== state.helm) fVerb.after(helm ? fName : fKind);
    state.helm = helm;
    const { takes, output } = (helm && commandNamed(word)) || { takes: ['release', 'chart'], output: true };
    const other = takes.find((t) => t !== 'release');
    fName.hidden = helm && !takes.includes('release');
    fKind.hidden = helm && other === undefined;
    fOutput.hidden = helm && !output;
    fName.placeholder = fName.title = helm ? 'release' : 'name';
    fKind.placeholder = fKind.title = helm ? other || '' : 'resource';
    fName.setAttribute('list', helm ? '' : 'names');
    fKind.setAttribute('list', helm ? '' : 'kinds');
    for (const o of fOutput.options) o.hidden = helm && ['wide', 'name'].includes(o.value);
  }

  /** Another command takes other things, so what is in the fields goes, but for what both are about. */
  function emptyFields(verb) {
    const both = state.helm && isHelm(verb) && !fName.hidden;
    if (!both) fName.value = '';
    fKind.value = '';
    fOutput.value = '';
    state.flags = [];
  }

  /** Apply one `/v1/command` answer to the page. `fields` false when the fields caused it. */
  function applyView(view, fields) {
    const before = state.structured + ' ' + fKind.value + ' ' + fNamespace.value;
    dressFields(view.dispatched.kind === 'name' ? view.dispatched.word : '');
    state.structured = view.parsed.kind === 'structured';
    fieldsRow.classList.toggle('off', !state.structured);
    for (const f of FIELDS) f.disabled = f !== fVerb && !state.structured;
    state.manifest = view.manifest === true;

    if (state.structured) {
      const s = view.parsed.value;
      state.flags = s.flags || [];
      if (fields) {
        binding = true;
        setVerbOptions(s.verb);
        fKind.value = s.kind || '';
        fName.value = s.name || '';
        fNamespace.value = s.namespace || '';
        const out = state.flags.find(isOutputFlag);
        setOutput(out && out.value ? out.value : '');
        binding = false;
      }
      clear(extraFlags);
      for (const f of state.flags) {
        if (isOutputFlag(f)) continue;
        extraFlags.append(el('span', 'chip', f.name + (f.value !== undefined ? '=' + f.value : '')));
      }
      if (literal.value.trim() === '') setSync('ok', 'type a command, or fill in the fields');
      else if (view.needs) setSync('warn', 'needs ' + view.needs);
      else setSync('ok', '');
    } else {
      clear(extraFlags);
      const word = view.dispatched.kind === 'name' ? view.dispatched.word : '';
      binding = true;
      if (word !== '') setVerbOptions(word);
      binding = false;
      const known = commandNamed(word);
      let why = 'the fields cannot show this one, because ' + view.parsed.reason + '. It runs as typed.';
      // Where the word that looks like the command is not the one kubectl takes.
      if (view.dispatched.kind === 'name' && view.verb.kind === 'verb' && view.verb.word !== view.dispatched.word) {
        why += ' kubectl reads it as "' + view.dispatched.word + '".';
      } else if (view.verb.kind === 'ambiguous') {
        why += ' The command could be any of ' + view.verb.candidates.join(', ') + '.';
      }
      if (view.freezeError) setSync('bad', 'not a command line: ' + view.freezeError);
      else if (view.manifest) setSync('ok', 'sends what is in the Editor tab');
      else if (known && !known.fields) setSync('ok', view.argv.length > 1 ? '' : 'for example: ' + known.example);
      else setSync('warn', why);
    }
    // The line under the bar is about the resource in the fields, so typing another one has to ask
    // again just as picking one does, and with no fields there is nothing for it to be about.
    if (!state.structured || state.helm) capsBox.hidden = true;
    if (state.helm && state.verbs !== null) {
      state.verbs = null;
      setVerbOptions(view.dispatched.word);
    }
    if (!state.structured || state.helm) { /* nothing to ask a cluster about */ } else if (fields && before !== state.structured + ' ' + fKind.value + ' ' + fNamespace.value) {
      refreshCapabilities();
      renderTree();
    } else if (fields) describeSelectedVerb(state.caps[capsKey(fKind.value.trim())] || null);
    renderVars(view.variables);
    state.rest = view.rest || '';
    state.streams = view.streams === true;
    state.endless = view.endless === true;
    state.terminal = view.terminal === true;
    // The dispatched word, for the Send button's one verb question. The transport answer above
    // is the engine's; this is the word cobra dispatches on, out of the same view.
    state.dispatched = view.dispatched.kind === 'name' ? view.dispatched.word : null;
    setSendMode();
    dressEditor();
  }

  /**
   * What the Send button says. A command whose output arrives over time is a different act from
   * one that finishes: it runs until you stop it, and the button should say so before it is
   * pressed rather than after. A forward is a different act from a follow, and the verb word
   * decides which of the two it wears -- from the engine's view, as the transport is.
   */
  function setSendMode() {
    const button = $('send');
    const endless = state.endless && (state.dispatched === 'port-forward' ? 'Forward' : 'Follow');
    button.textContent = state.terminal ? 'Connect' : endless || 'Send';
    button.title = state.terminal ? 'Open a terminal on this'
      : endless ? 'Run this and show its output as it arrives, until you stop it' : '';
  }

  async function fromFields() {
    clearTimeout(fieldTimer);
    fieldTimer = 0;
    if (binding) return;
    const r = await api('POST', '/v1/command', { structured: currentStructured(), rest: state.rest });
    if (r.status !== 200) {
      setSync('bad', (r.body && r.body.reason) || 'the fields cannot be rendered');
      return;
    }
    binding = true;
    literal.value = r.body.text;
    binding = false;
    renderTabs();
    applyView(r.body, false);
  }

  /**
   * The engine's own marker for a value it did not keep (trace.ts WITHHELD). History stores
   * commands with credential values replaced by it; sending one back would transmit the word
   * itself, silently creating something other than what the user meant to repeat. Detected by
   * the marker, not by guessing which flags carry credentials, so a new credential flag is
   * covered without a change here. Checked on every change to the line, so retyping the value
   * lifts the block, and again in send() as the last word.
   */
  const MARKER = '[redacted]';
  function checkUnstored() {
    const hit = literal.value.includes(MARKER);
    literal.classList.toggle('unstored-field', hit);
    $('send').disabled = hit || Boolean(state.tab.result && state.tab.result.running);
    const n = $('unstored');
    n.hidden = !hit;
    n.textContent = hit
      ? 'This command contains ' + MARKER + ': a value that was deliberately not stored in history. '
        + 'Replace it with the real value before sending; Send is blocked until you do.'
      : '';
    return hit;
  }
  literal.addEventListener('input', checkUnstored);

  let literalTimer = 0;
  function fromLiteral() {
    if (binding) return;
    renderTabs();
    clearTimeout(literalTimer);
    literalTimer = setTimeout(readNow, 130);
  }

  /** What an empty line is: fields to fill in, and nothing to run. */
  const EMPTY_VIEW = {
    parsed: { kind: 'structured', value: { verb: 'get', flags: [] } }, dispatched: { kind: 'none' }, variables: [],
  };

  /** The reading under way, if one is. */
  let reading = null;
  function readNow() {
    clearTimeout(literalTimer);
    literalTimer = 0;
    reading = readLiteral();
    return reading;
  }

  async function readLiteral() {
    const text = literal.value;
    if (text.trim() === '') { applyView(EMPTY_VIEW, true); return; }
    const r = await api('POST', '/v1/command', { text });
    // The line has moved on, by typing or by another tab, and somebody else is reading it.
    if (text !== literal.value) return;
    if (r.status !== 200) {
      setSync('bad', (r.body && r.body.reason) || 'the command line could not be read');
      return;
    }
    applyView(r.body, true);
  }

  /** Typing in a field re-renders the line, but not once per keystroke. */
  let fieldTimer = 0;
  function fromFieldsSoon() {
    clearTimeout(fieldTimer);
    fieldTimer = setTimeout(fromFields, 130);
  }

  /**
   * Finish what the pauses above were waiting for. Which route a command takes is the engine's
   * answer about the text, and Enter comes faster than that: `logs -f` went out as a command that
   * would end.
   */
  async function settle() {
    if (fieldTimer) await fromFields();
    if (literalTimer) readNow();
    await reading;
  }

  for (const f of FIELDS) if (f !== fVerb) f.addEventListener('change', fromFields);
  /** The rest of a command that has no fields is typed, so its first words go on the line. */
  fVerb.addEventListener('change', async () => {
    const picked = commandNamed(fVerb.value);
    if (state.helm || isHelm(fVerb.value)) emptyFields(fVerb.value);
    if (!picked || picked.fields) { await fromFields(); return; }
    literal.value = picked.manifest ? picked.example : (isHelm(picked.verb) ? '' : 'kubectl ') + picked.verb + ' ';
    renderTabs();
    await readNow();
    if (picked.manifest) showTab('editor');
    else literal.focus();
  });
  for (const f of [fKind, fName, fNamespace]) f.addEventListener('input', fromFieldsSoon);
  literal.addEventListener('input', fromLiteral);
  // The resource and the namespace both change the answer -- `auth can-i --list` is per namespace.
  // Debounced in `refreshCapabilities`, and the engine caches the cluster reads behind it.
  for (const f of [fKind, fNamespace]) f.addEventListener('input', refreshCapabilities);
  for (const f of [fKind, fNamespace]) f.addEventListener('change', refreshCapabilities);
  fVerb.addEventListener('change', () => describeSelectedVerb(state.caps[capsKey(fKind.value.trim())] || null));
  literal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) { e.preventDefault(); send(); }
  });

  /* ------------------------------------------------------------------ request tabs */

  const textIn = (tab) => (tab === state.tab ? literal.value : tab.text);
  const requestChanged = (tab) => (tab.request === null ? tab.tests.length > 0
    : textIn(tab) !== tab.request.text || !sameTests(tab.tests, tab.request.tests));
  const manifestChanged = (tab) => tab.model !== null && tab.model.getValue() !== tab.saved;
  /** Holds something that is in no file. A command that was never saved is not that: it is in History. Its tests are not. */
  const dirty = (tab) => requestChanged(tab) || manifestChanged(tab);

  const nameOf = (tab) => (tab.runner && 'Run ' + tab.runner.name) || (tab.request && tab.request.name) || (tab.editing && tab.editing.name)
    || (tab.label && (textIn(tab) === tab.opened || / -f -( |$)/.test(textIn(tab))) && tab.label)
    || textIn(tab).trim().replace(/^(\$ )?(kubectl|k)\s+/, '') || 'New command';

  const isRunning = (tab) => Boolean((tab.result && tab.result.running) || (tab.runner && tab.runner.busy));

  function renderTabs() {
    const strip = $('tabStrip');
    clear(strip);
    for (const tab of state.tabs) {
      const box = el('div', 'reqtab' + (tab === state.tab ? ' on' : '') + (dirty(tab) ? ' dirty' : '')
        + (isRunning(tab) ? ' running' : ''));
      const name = el('button', 'reqname', nameOf(tab));
      name.setAttribute('role', 'tab');
      name.setAttribute('aria-selected', String(tab === state.tab));
      name.title = nameOf(tab) + (dirty(tab) ? '\nhas changes that are not saved' : '');
      name.addEventListener('click', () => activate(tab));
      const shut = el('button', 'icon reqclose', '×');
      shut.title = 'Close this tab (⌘W or Ctrl+W)';
      shut.setAttribute('aria-label', 'Close ' + nameOf(tab));
      shut.addEventListener('click', () => closeTab(tab));
      box.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab); } });
      box.append(name, shut);
      strip.append(box);
    }
    const save = $('saveRequest');
    save.disabled = literal.value.trim() === '' || (state.tab.request !== null && !requestChanged(state.tab));
    const editor = document.querySelector('[data-tab="editor"]');
    editor.textContent = manifestChanged(state.tab) ? 'Editor •' : 'Editor';
    editor.title = manifestChanged(state.tab) ? 'Has changes that are not saved' : '';
  }

  /** Put what only the page holds back into the tab that is about to go behind. */
  function leave() {
    const tab = state.tab;
    tab.text = literal.value;
    tab.targetId = state.targetId;
    if (ed.editor && tab.model) tab.view = ed.editor.saveViewState();
    closeEnhance();
  }

  function comeForward(tab) {
    state.tab = tab;
    literal.value = tab.text;
    document.querySelector('.work').classList.toggle('collection', tab.runner !== null);
    // One whose cluster is gone from the list has none, and Send asks which. Never another one instead.
    if (tab.targetId !== null && tab.targetId !== state.targetId) {
      selectTarget(state.targets.some((t) => t.id === tab.targetId) ? tab.targetId : null, false);
    }
    checkUnstored();
    readNow();
    renderRequestScope();
    showTab(tab.pane);
    paintTests();
    paintTab();
    if (tab.runner) paintRunner(tab);
    paintLive();
    renderTabs();
    const front = $('tabStrip').querySelector('.on');
    if (front) front.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (tab.pane === 'response' && tab.result && tab.result.term && tab.result.live) tab.result.term.xterm.focus();
  }

  function activate(tab) {
    if (tab === state.tab) return;
    leave();
    comeForward(tab);
  }

  /**
   * Open something in a tab: in the one in front while nothing has been done there, and in a new
   * one beside it otherwise. `isNew` asks for a new one whatever is in front.
   */
  function openTab(what, isNew) {
    const old = state.tab;
    const tab = {
      ...freshTab(), targetId: state.targetId, vars: { ...old.vars }, ...what, opened: what.text || '',
    };
    // A result out of History can be opened from there again, so it does not hold a tab open.
    const untouched = !dirty(old) && !old.runner && literal.value === old.opened && (old.result === null || old.result.at !== null);
    leave();
    const at = state.tabs.indexOf(old);
    if (untouched && !isNew) {
      state.tabs.splice(at, 1, tab);
      drop(old);
    } else state.tabs.splice(at + 1, 0, tab);
    comeForward(tab);
    return tab;
  }

  function newTab() {
    openTab({}, true);
    literal.focus();
  }

  /** Let go of what Monaco holds for a tab that is gone. It must not be the one on screen. */
  function drop(tab) {
    const { model } = tab;
    tab.model = null;
    shutTerminal(tab.result);
    if (model && ed.editor && ed.editor.getModel() === model) ed.editor.setModel(null);
    if (model) model.dispose();
  }

  async function closeTab(tab) {
    if (isRunning(tab) && !confirm(nameOf(tab) + ' is still running. Stop it and close this tab?')) return;
    if (dirty(tab)) {
      activate(tab);
      if (!await maySaveFirst(tab)) return;
    }
    if (isRunning(tab)) { if (tab.runner) stopRunner(tab.runner); else stopRun(tab.result); }
    const at = state.tabs.indexOf(tab);
    if (at === -1) return;
    state.tabs.splice(at, 1);
    if (state.tabs.length === 0) state.tabs.push({ ...freshTab(), targetId: state.targetId });
    if (tab === state.tab) {
      leave();
      comeForward(state.tabs[Math.min(at, state.tabs.length - 1)]);
    } else renderTabs();
    drop(tab);
  }

  $('newTab').addEventListener('click', newTab);
  // Postman's own keys. In a browser it keeps ⌘T and ⌘W for itself, and the buttons are there.
  document.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    if (!(e.metaKey || e.ctrlKey) || e.altKey || !(key === 's' || ((key === 't' || key === 'w') && !e.shiftKey))) return;
    // Taken even when there is nothing to do: the desktop menu presses any it sees go unused again.
    e.preventDefault();
    if (document.querySelector('dialog[open]')) return;
    if (key === 's' && state.tab.live && state.tab.pane === 'editor') saveLive();
    else if (key === 's') (state.tab.pane === 'editor' ? saveManifest : saveRequest)(e.shiftKey);
    else if (key === 't') newTab();
    else closeTab(state.tab);
  });

  /* ------------------------------------------------------------------ what the cluster offers

     Working backward: the verbs in the dropdown are the ones this cluster serves on the selected
     resource and this user is permitted to use, rather than a list kept in this file. Three rules
     this section keeps, each one of the design's anti-goals turned into code:

       1. Nothing is offered that cannot be run. A verb RBAC refuses is DISABLED and says why --
          not hidden, because "why can't I delete this" is the question the feature exists to
          answer, and not selectable either.
       2. A destructive verb never renders like a read. The marker beside it is the GATE'S own
          verdict, carried on the capability; this file does not decide what is destructive.
       3. An admin is not shown four hundred rows. A wildcard reports as `unrestricted` and the
          line simply says RBAC is not narrowing anything.
  */

  const capsBox = $('caps'), capWhat = $('capWhat'), capWhy = $('capWhy');

  /** One line under the bar. Both halves are text nodes; neither is ever markup. */
  function setCaps(what, why, kind) {
    capsBox.hidden = !state.structured || (what === '' && why === '');
    capsBox.className = 'caps' + (kind ? ' ' + kind : '');
    capWhat.textContent = what;
    capWhy.textContent = why;
  }

  /** A namespace Kubernetes would accept, which is what the two cluster questions may carry. */
  const NS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
  const ONE_VARIABLE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/;

  /**
   * The namespace to ASK this cluster about, which is not always the one in the field.
   *
   * A saved request carries `{{ns}}`, and a template is not a namespace: sent as one it is a 400
   * that reads "namespace must be a DNS label" over a request that is perfectly good. So a field
   * holding one variable is read through the active environment, and anything still not a DNS
   * label sends no namespace at all, which the engine answers for the target's own.
   *
   * This resolves for a QUESTION and never for a command. What a run interpolates is the engine's
   * own `interpolate`, and nothing here touches it: both routes this feeds revalidate the
   * namespace, and every command either of them builds goes through the gate like any other.
   */
  function namespaceToAsk() {
    const raw = fNamespace.value.trim();
    if (NS_LABEL.test(raw)) return raw;
    const named = ONE_VARIABLE.exec(raw);
    const value = named === null ? undefined : state.envValues[named[1]];
    return value !== undefined && NS_LABEL.test(value) ? value : '';
  }

  // Keyed by what is ASKED, not by what is typed: with an environment selected, `{{ns}}` and the
  // namespace it resolves to are one question and must not be cached as two.
  const capsKey = (kind) => [state.targetId, namespaceToAsk(), kind].join('\u0000');

  /**
   * Ask the engine what is possible here. `type` empty asks only for the catalogue, which is what
   * fills the resource suggestions; with a type it also returns that type's capabilities.
   *
   * Everything in the answer is output from a server: it reaches the DOM through textContent and
   * an option's text, like command output, and nothing of it is ever a URL or an attribute.
   */
  async function askCapabilities(kind, refresh = false) {
    // Asking a cluster that cannot be signed in to is three failures that all say the same thing,
    // and the notice above the results already says it better.
    if (state.targetId === null || signInNeeded(state.targetId)) { setCaps('', ''); return null; }
    const key = capsKey(kind);
    if (!refresh && state.caps[key] !== undefined) return state.caps[key];
    const ns = namespaceToAsk();
    const body = { ...(ns ? { namespace: ns } : {}), ...(kind ? { type: kind } : {}), refresh };
    const asked = state.targetId;
    const r = await api('POST', `/v1/targets/${encodeURIComponent(asked)}/capabilities`, body);
    if (r.status === 200) heardOfSignIn(asked, r.body);
    if (r.status !== 200) {
      // A reason, never a blank. 503 is the ordinary "no kubectl yet" case and says so.
      const why = (r.body && r.body.reason) || 'the service answered ' + r.status;
      // NOT cached. A failure is a moment, not an answer: 503 "no kubectl" stops being true the
      // moment one is installed, and a cached null would keep the bar empty until the page was
      // reloaded. The next look asks again.
      setCaps('what you can do here could not be worked out', why, 'warn');
      return null;
    }
    // An answer that names no types is a cluster that could not be asked, not one with nothing on
    // it. The engine does not keep those either: see `keepSnapshot`.
    if ((r.body.types || []).length > 0) { state.caps[key] = r.body; state.types = r.body.types; }
    return r.body;
  }

  /** Which question the name list answers, and when it was asked. */
  let namesFor = { key: '', at: 0 };

  /** The objects there are, for the name box: asked when somebody goes to type in it. */
  async function offerNames() {
    const kind = fKind.value.trim();
    const ns = namespaceToAsk();
    const key = [state.targetId, ns, kind].join('\u0000');
    if (state.targetId === null || signInNeeded(state.targetId) || state.notSignedIn.has(state.targetId) || !typeNamed(kind)) return;
    if (key === namesFor.key && Date.now() - namesFor.at < 30000) return;
    namesFor = { key, at: Date.now() };
    clear($('names'));
    const r = await api('POST', clusterUrl('inventory'), { types: [kind], ...(ns && { namespace: ns }) });
    if (r.status !== 200 || key !== namesFor.key) return;
    for (const o of r.body.objects.slice(0, 500)) $('names').append(new Option(o.name, o.name));
  }
  fName.addEventListener('focus', offerNames);

  /* ------------------------------------------------------------------ signing in

     A cloud cluster's kubeconfig names a program that fetches a credential. The engine runs none
     of them until it is allowed, and until then every command against that cluster fails with a
     message about an allowlist that nobody here has heard of. So: say it before the first command,
     in the words of the decision, and put the decision one click away.
  */

  /** The program this target needs and does not have permission to run yet, or undefined. */
  const signInNeeded = (id) =>
    state.plugins.plugins.find((p) => !p.granted && p.contexts.includes(id));

  $('signInAgain').addEventListener('click', async () => {
    state.notSignedIn.delete(state.targetId);
    renderSignIn();
    await askCapabilities(fKind.value.trim(), true);
    refreshCapabilities();
  });

  async function loadPlugins() {
    const r = await api('GET', '/v1/plugins');
    if (r.status === 200) state.plugins = r.body;
    renderSignIn();
  }

  /**
   * What an answer says about signing in: the program for it failed, the cluster refused it, or let
   * it in. One from the engine's memory says nothing, because the token can have run out since.
   */
  function heardOfSignIn(id, body) {
    const said = body.signInFailure || (body.display && body.display.signInFailure);
    if (body.signInRefused || said) state.notSignedIn.set(id, said || '');
    else if (body.cached === false || body.exitCode === 0
      || (Array.isArray(body.calls) && body.calls.some((c) => c.status >= 200 && c.status < 500))) state.notSignedIn.delete(id);
    renderSignIn();
  }

  /** What the engine has to tell without being asked, for as long as this page is open. */
  async function listen() {
    for (;;) {
      try {
        const answer = await fetch('/v1/events', { headers: { Authorization: 'Bearer ' + token } });
        if (answer.status === 200) await eachFrame(answer, heard);
      } catch { /* The engine is gone, and `api` says that. */ }
      // What is still going on is told again at the start of the next answer.
      state.signingIn = [];
      renderSignIn();
      await new Promise((r) => { setTimeout(r, 1000); });
    }
  }

  function heard(frame) {
    if (frame.type === 'sign-in') state.signingIn.push(frame.signIn);
    if (frame.type === 'sign-in-ended') {
      state.signingIn = state.signingIn.filter((s) => s.id !== frame.id);
      if (frame.failure) state.notSignedIn.set(frame.targetId, frame.failure); else state.notSignedIn.delete(frame.targetId);
    }
    if (frame.type === 'sign-in-said') {
      const s = state.signingIn.find((one) => one.id === frame.id);
      Object.assign(s, { said: s.said + frame.text, links: frame.links });
      if (asking && asking.id === s.id) asking.xterm.write(frame.text);
    }
    renderSignIn();
  }

  /** The screen of the program that is being shown: `{ id, xterm, fit, host }`. */
  let asking = null;

  /** Its question, for as long as it has one. */
  async function paintAsking(s) {
    const box = $('signInTerminal');
    box.hidden = !s || (s.said === '' && !s.terminal);
    if (asking && (!s || asking.id !== s.id)) {
      asking.xterm.dispose();
      asking.host.remove();
      asking = null;
    }
    if (box.hidden || asking) return;
    const mine = asking = { id: s.id, xterm: { dispose() {}, write() {} }, host: el('div') };
    Object.assign(mine, await newTerminal({ disableStdin: !s.terminal, convertEol: true }));
    // It can be over by the time there is something to draw it with.
    if (asking !== mine) { mine.xterm.dispose(); return; }
    box.append(mine.host);
    mine.xterm.open(mine.host);
    mine.xterm.write(s.said);
    const at = signInAt(s);
    mine.typed = '';
    mine.xterm.onData((data) => { mine.typed += data; sendTyped(mine, at, () => asking === mine); });
    mine.xterm.onResize((size) => api('POST', at + '/size', size));
    mine.fit.fit();
    // Not out from under somebody's fingers: what they type may go on after the question comes.
    if (s.terminal && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) mine.xterm.focus();
  }

  const signInAt = (s) => '/v1/sign-ins/' + encodeURIComponent(s.id);
  $('signInStop').addEventListener('click', () => api('POST', signInAt(state.signingIn[0]) + '/stop'));

  function renderSigningIn(s) {
    const text = $('signInText');
    clear(text);
    text.append(el('b', null, s.program + ' is signing you in to ' + targetName(s.targetId)));
    text.append(document.createTextNode((s.assistant ? ', for a command of your assistant' : '')
      + (s.terminal ? '. Answer it here.' : s.said ? '. This is what it says.' : '. It may have opened a window for you.')));
    for (const link of s.links.slice(0, 3)) {
      const open = el('button', null, 'Open ' + new URL(link).host);
      open.title = link;
      open.addEventListener('click', async () => {
        const r = await api('POST', signInAt(s) + '/open', { link });
        if (r.status !== 204) setStatus('the browser would not open: ' + whyFailed(r), false);
      });
      $('signInLinks').append(open);
    }
  }

  function renderSignIn() {
    const [now] = state.signingIn;
    const need = signInNeeded(state.targetId);
    // What the program said, or nothing at all when it was the cluster that said no.
    const said = need === undefined && !now ? state.notSignedIn.get(state.targetId) : undefined;
    $('signIn').hidden = !now && need === undefined && said === undefined;
    $('signInSaid').hidden = !said;
    $('signInSaid').textContent = said || '';
    $('signInStop').hidden = !now;
    $('signInAgain').hidden = now !== undefined || need !== undefined;
    clear($('signInLinks'));
    paintAsking(now);
    if ($('signIn').hidden) return;
    if (now) {
      $('signInAllow').hidden = true;
      renderSigningIn(now);
      return;
    }
    const text = $('signInText');
    clear(text);
    if (said) {
      const program = state.plugins.plugins.find((p) => p.contexts.includes(state.targetId));
      text.append(el('b', null, (program ? program.command : 'Your sign-in program') + ' could not sign you in to ' + targetName(state.targetId)));
      $('signInAllow').hidden = true;
      return;
    }
    if (need === undefined) {
      const file = state.files[state.targetId];
      text.append(el('b', null, targetName(state.targetId) + ' does not accept your sign-in'));
      text.append(document.createTextNode('. It has expired or is wrong. '
        + (file ? 'Put a new version of ' + file + ' in its place' : 'Sign in again the way you usually do') + ', then try again.'));
      $('signInAllow').hidden = true;
      return;
    }
    text.append(el('b', null, targetName(state.targetId) + ' signs in with ' + need.command));
    text.append(document.createTextNode(need.resolved === undefined
      ? ', which is in none of the folders on your PATH. Install it, then refresh the clusters. If you have it already, add its folder to your PATH and start kubectlman again.'
      : '. It needs your permission to run before anything can reach this cluster.'));
    $('signInAllow').hidden = need.resolved === undefined;
  }

  /** What to do once a sign-in is allowed: null, or a function that repeats what needed it. */
  let afterSignIn = null;

  /** Ask. The sentences are the engine's: what allowing this does is not this page's to phrase. */
  function askSignIn(plugin, then) {
    afterSignIn = then || null;
    $('signInTitle').textContent = 'Allow ' + plugin.command + ' to sign you in?';
    const list = $('signInConsent');
    clear(list);
    for (const line of plugin.consent || []) list.append(el('li', null, line));
    $('signInConfirm').dataset.command = plugin.resolved;
    $('signInDialog').showModal();
  }

  $('signInAllow').addEventListener('click', () => {
    const need = signInNeeded(state.targetId);
    if (need) askSignIn(need);
  });
  $('signInCancel').addEventListener('click', () => $('signInDialog').close());
  $('signInConfirm').addEventListener('click', async () => {
    const then = afterSignIn;
    $('signInDialog').close();
    await changeSignIn('grant', $('signInConfirm').dataset.command);
    if (then) then();
  });

  /** Allow or revoke one, then ask everything that depended on the answer again. */
  async function changeSignIn(act, command) {
    const r = await api('POST', '/v1/plugins/' + act, { command });
    if (r.status !== 200) {
      setStatus('that could not be changed: ' + whyFailed(r), false);
      return;
    }
    await loadPlugins();
    renderSignInPane();
    readClusterAnew();
  }

  /** Forget everything the last cluster answered, or this one before it could, and ask again. */
  function readClusterAnew() {
    state.caps = {};
    state.types = [];
    state.verbs = null;
    // Above all not what was ticked: ingesting it would ask this cluster for the other one's objects.
    state.inventory = null;
    state.picked = new Map();
    $('clusterNote').hidden = true;
    renderInventory();
    if (!$('cluster').hidden && state.targetId !== null) browseCluster();
    refreshCapabilities();
  }

  function renderSignInPane() {
    const box = $('prefPlugins');
    clear(box);
    const { plugins, unusedGrants } = state.plugins;
    if (plugins.length === 0 && unusedGrants.length === 0) {
      box.append(el('p', 'hint', 'No context in your kubeconfig signs in with one.'));
    }
    const revoke = (command) => {
      const b = el('button', 'mini rm', 'Revoke');
      b.addEventListener('click', () => changeSignIn('revoke', command));
      return b;
    };
    for (const p of plugins) {
      const row = prow(p.command + ' · ' + (p.granted ? 'allowed' : 'not allowed'),
        (p.resolved || 'not found on this machine') + ' · for ' + p.contexts.map(targetName).join(', '));
      if (p.granted) row.append(revoke(p.resolved));
      else if (p.resolved !== undefined) {
        const b = el('button', 'mini go', 'Allow…');
        b.addEventListener('click', () => askSignIn(p));
        row.append(b);
      }
      box.append(row);
    }
    // Still in force although nothing names it, so it is listed: a permission nobody can see is
    // one nobody can take back.
    for (const command of unusedGrants) {
      const row = prow(command + ' · allowed', 'no context in your kubeconfig uses it any more');
      row.append(revoke(command));
      box.append(row);
    }
  }

  /** The resource suggestions, from the types this cluster actually serves. */
  function renderKinds(types) {
    const list = $('kinds');
    clear(list);
    for (const t of types) {
      const o = new Option('', t.name);
      // The label carries the Kind and the group, which is what tells a reader that
      // `virtualmachines` is kubevirt.io's and not something they misremembered.
      o.label = t.kind + (t.group ? ' · ' + t.group : '') + (t.namespaced ? '' : ' · cluster-scoped');
      list.append(o);
    }
  }

  /** `delete…`, with the dots of anything that asks before it does something, and what RBAC says when that is not yes. */
  function verbLabel(c) {
    const bits = [];
    if (c.permission === 'denied') bits.push('RBAC denies');
    else if (c.names.length > 0) bits.push('only ' + c.names.join(', '));
    if (c.effect === 'reject') bits.push('not supported here');
    if (c.existence === 'unconfirmed') bits.push('unconfirmed');
    return [c.verb + (c.effect === 'confirm' ? '…' : ''), ...bits].join(' · ');
  }

  /** Whether picking this verb could produce a command that runs at all. */
  const runnable = (c) => c.effect !== 'reject' && c.permission !== 'denied';

  /** One of the commands the engine lists, by its word or, for `rollout`, by the first of its two. */
  const commandNamed = (word) => state.commands.find((c) => c.verb === word)
    || (word !== '' && state.commands.find((c) => c.verb.startsWith(word + ' '))) || undefined;

  async function loadCommands() {
    const r = await api('GET', '/v1/commands');
    if (r.status !== 200) return;
    state.commands = r.body.commands;
    if (literal.value.trim() === '') setVerbOptions();
    else readNow();
  }

  /**
   * Replace the verb dropdown. `keep` is the verb to re-select if it is still on offer.
   *
   * Every command is in it, whatever is on the line. With a resource in the fields, the ones that
   * act on one are those the cluster offers there, and which ask or are not allowed is what the
   * cluster said. Without one, or with a cluster that cannot be asked, it is all of them.
   */
  function setVerbOptions(keep) {
    const caps = state.verbs;
    const previous = fVerb.value;
    clear(fVerb);
    const type = caps !== null && caps.length > 0 ? caps[0].type : null;
    const group = (label, commands) => {
      const box = el('optgroup');
      box.label = label;
      for (const c of commands) {
        const here = type !== null && c.fields ? caps.find((x) => x.verb === c.verb) : undefined;
        if (type !== null && c.fields && !isHelm(c.verb) && !here && !(c.only || []).includes(type)) continue;
        const o = new Option(here ? verbLabel(here) : c.verb + (c.asks ? '…' : ''), c.verb);
        if (here) { o.disabled = !runnable(here); o.title = here.reason; }
        box.append(o);
      }
      if (box.children.length > 0) fVerb.append(box);
    };
    const kubectl = state.commands.filter((c) => !isHelm(c.verb));
    group('With a resource', kubectl.filter((c) => c.fields));
    group('With the manifest in the Editor', kubectl.filter((c) => c.manifest));
    group('Type the rest yourself', kubectl.filter((c) => !c.fields && !c.manifest));
    group('Helm', state.commands.filter((c) => isHelm(c.verb)));
    const wanted = keep !== undefined ? keep : previous;
    const options = Array.from(fVerb.options);
    const hit = options.find((o) => o.value === wanted);
    if (hit !== undefined) {
      fVerb.value = wanted;
    } else if (wanted) {
      // A verb the cluster does not offer still has to be shown, or the field would silently
      // disagree with the command line directly beneath it -- which is the one thing the two-way
      // binding exists to prevent.
      const o = new Option(wanted + (type !== null && state.structured ? ' · not offered on this resource' : ''), wanted);
      fVerb.append(o);
      fVerb.value = wanted;
    } else {
      fVerb.value = (options.find((o) => !o.disabled) || options[0] || {}).value || '';
    }
  }

  /** The sentence under the bar for the verb that is selected now. */
  function describeSelectedVerb(answer) {
    if (answer === null || state.helm) return;
    if ((answer.types || []).length === 0) {
      // Why is above the results already, when it is about signing in.
      if (state.notSignedIn.has(state.targetId)) setCaps('', '');
      else setCaps('this cluster could not be asked what it offers', (answer.notes || [])[0] || '', 'warn');
      return;
    }
    if (answer.type === null || answer.type === undefined) {
      const name = fKind.value.trim();
      // `all` is a category and `pods,svc` is two types. Neither is one the cluster fails to serve.
      const one = name !== 'all' && !name.includes(',');
      setCaps(name && one ? 'this cluster serves no resource called "' + name + '"' : '', '', 'warn');
      return;
    }
    const chosen = (state.verbs || []).find((c) => c.verb === fVerb.value);
    setCaps(answer.type.kind, chosen ? chosen.reason : '',
      chosen && !runnable(chosen) ? 'warn' : '');
  }

  /**
   * Partial discovery, and anything else the pass could not establish. These go in the left rail
   * beside the kubeconfig's own warnings, because they are facts about the cluster rather than
   * about the command being written.
   */
  function renderCapabilityNotes(answer) {
    if (answer === null) return;
    clear($('discoveryNotes'));
    for (const n of answer.notes || []) $('discoveryNotes').append(note('warn', 'discovery', n));
  }

  /** Re-ask for the kind in the bar, then rebuild the dropdown around it. */
  let capsTimer = 0;
  function refreshCapabilities() {
    clearTimeout(capsTimer);
    capsTimer = setTimeout(async () => {
      const about = () => (state.helm ? '' : fKind.value.trim());
      const kind = about();
      const answer = await askCapabilities(kind);
      if (kind !== about()) return; // typed on: a later question answers for this one
      if (answer === null) { state.verbs = null; return; }
      renderKinds(answer.types || []);
      renderCapabilityNotes(answer);
      state.verbs = kind ? (answer.capabilities || []) : null;
      binding = true;
      setVerbOptions(fVerb.value);
      binding = false;
      describeSelectedVerb(answer);
    }, 200);
  }

  /* ------------------------------------------------------------------ variables */

  /**
   * One input per `{{name}}` in the command.
   *
   * A name the active environment supplies shows that value as the PLACEHOLDER and leaves the box
   * empty, because an empty box means "use the environment's" and a filled one overrides it for
   * this run. That is the same precedence `POST /v1/run` applies, and it applies it there rather
   * than here: the page sends the overrides and the environment's id, never a merged set, so what
   * the receipt says the run used cannot drift from what filled it.
   */
  function renderVars(names) {
    state.variables = names;
    const row = $('varsRow');
    clear(row);
    row.hidden = names.length === 0;
    for (const name of names) {
      const wrap = el('span', 'var');
      wrap.append(el('label', null, '{{' + name + '}}'));
      const input = el('input');
      input.dataset.name = name;
      input.value = state.tab.vars[name] || '';
      input.spellcheck = false;
      if (Object.hasOwn(state.envValues, name)) {
        input.placeholder = state.envValues[name];
        input.title = 'from the ' + activeEnvironmentName() + ' environment; type to override it for this run';
      } else if (state.environmentId !== null) {
        input.placeholder = 'not in ' + activeEnvironmentName();
      }
      input.addEventListener('input', () => {
        // An emptied box is not an empty value: it is "no override", so the stored one applies.
        if (input.value === '') delete state.tab.vars[name];
        else state.tab.vars[name] = input.value;
      });
      wrap.append(input);
      row.append(wrap);
    }
  }

  const activeEnvironmentName = () => {
    const found = (state.environments || []).find((e) => e.id === state.environmentId);
    return found ? found.name : 'the selected';
  };

  /** Save on Enter, and on leaving the box if the text changed. Used for every rename here. */
  function commitOn(input, save) {
    const was = input.value;
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    input.addEventListener('blur', () => { if (input.value !== was) save(input.value.trim()); });
  }

  /* ------------------------------------------------------------------ left rail */

  async function loadTargets() {
    const notes = $('treeNotes');
    clear(notes);
    const r = await api('GET', '/v1/targets');
    if (r.status !== 200) {
      notes.append(note('bad', 'targets', 'the service answered ' + r.status +
        ((r.body && r.body.error) ? ' (' + r.body.error + ')' : '')));
      return;
    }
    state.targets = r.body.targets || [];
    state.targetsKnown = true;
    state.names = r.body.names || {};
    state.files = r.body.files || {};
    state.current = r.body.current || null;
    if (!state.targets.some((t) => t.id === state.targetId)) state.targetId = targetToStartOn();
    renderTree();
    renderTargetPicker();
    for (const w of r.body.warnings || []) notes.append(note('warn', w.context, w.kind + ': ' + w.detail));
    for (const f of r.body.fileErrors || []) notes.append(note('bad', f.file, f.reason));
  }

  /** The list again, after something may have changed it. The cluster in use may be gone from it. */
  async function readTargets() {
    const was = state.targetId;
    await Promise.all([loadTargets(), loadPlugins()]);
    if (state.targetId !== was) readClusterAnew();
  }

  /**
   * The one picked last, else the one kubectl itself would use, else the only one there is.
   *
   * Never "the first in the file": a kubeconfig is in no particular order, and the first of
   * several is as likely as any to be the one nobody meant. With nothing to go on it is null, and
   * the picker asks.
   */
  function targetToStartOn() {
    const usable = (id) => state.targets.some((t) => t.id === id);
    if (pstate.prefs && usable(pstate.prefs.target)) return pstate.prefs.target;
    if (usable(state.current)) return state.current;
    return state.targets.length === 1 ? state.targets[0].id : null;
  }

  const targetName = (id) => state.names[id] || id;

  function note(kind, head, detail) {
    const n = el('div', 'note' + (kind === 'bad' ? ' bad' : ''));
    n.append(el('b', null, head + ' — '));
    n.append(document.createTextNode(detail));
    return n;
  }

  /** The clusters whose namespaces are being asked for. */
  const askingNamespaces = new Set();

  function renderTree() {
    const tree = $('tree');
    // Drawn again while its namespaces are read, which must not take the keyboard away from it.
    const held = tree.contains(document.activeElement) ? document.activeElement.dataset.namespacesOf : undefined;
    clear(tree);
    if (state.targets.length === 0) {
      if (!state.targetsKnown) return;
      tree.append(el('div', 'hint', 'No clusters yet.'));
      const add = el('button', 'ghost', 'Add a kubeconfig…');
      add.addEventListener('click', () => { showPane('clusters'); openPrefs(); });
      tree.append(add);
      return;
    }
    for (const t of state.targets) {
      const group = el('div', 'group');
      const ctx = el('button', 'node ctx' + (t.id === state.targetId ? ' on' : ''));
      ctx.title = t.context;
      ctx.append(el('span', 'tw', '▾'));
      ctx.append(el('span', 'ctxname', targetName(t.id)));
      ctx.addEventListener('click', () => selectTarget(t.id));
      const read = el('button', 'icon refresh nsread', 'namespaces');
      read.append(symbol('refresh'));
      read.title = 'Refresh the namespaces of ' + targetName(t.id);
      read.dataset.namespacesOf = t.id;
      read.setAttribute('aria-busy', String(askingNamespaces.has(t.id)));
      read.addEventListener('click', async () => {
        askingNamespaces.add(t.id);
        selectTarget(t.id);
        renderTree();
        try { await Promise.all([listNamespaces(t), oneTurn()]); } finally { askingNamespaces.delete(t.id); renderTree(); }
      });
      const row = el('div', 'ctxrow' + (t.id === state.targetId ? ' on' : ''));
      row.append(ctx, read);
      group.append(row);
      group.append(el('div', 'server', t.server));
      const known = state.namespaces[t.id] || [t.namespace];
      for (const ns of known) {
        const here = t.id === state.targetId && ns === (fNamespace.value.trim() || t.namespace);
        const leaf = el('button', 'node child' + (here ? ' on' : ''));
        leaf.append(el('span', null, ns));
        if (ns === t.namespace) leaf.append(el('span', 'kind', 'default'));
        leaf.addEventListener('click', () => {
          selectTarget(t.id);
          if (!fNamespace.disabled) { fNamespace.value = ns; fromFields(); }
          else { setSync('warn', 'the command line is not modelled by the fields; set -n there'); }
          renderTree();
        });
        group.append(leaf);
      }
      tree.append(group);
      if (held === t.id) read.focus();
    }
  }

  /**
   * The namespaces under a context, by running the command the user could have typed. The names
   * are filtered to the shape Kubernetes allows before they become option values — that is tidying,
   * not a defence: every one of them reaches the DOM as text, never as markup.
   */
  async function listNamespaces(t) {
    const r = await api('POST', '/v1/run', { text: 'kubectl get ns -o name', vars: {}, targetId: t.id });
    for (const said of [...$('treeNotes').children]) if (said.dataset.namespacesOf === t.id) said.remove();
    const cannot = (why) => {
      const said = note('warn', targetName(t.id), why);
      said.dataset.namespacesOf = t.id;
      $('treeNotes').append(said);
    };
    if (r.status !== 200) return cannot('could not list namespaces (' + r.status + ')');
    heardOfSignIn(t.id, r.body);
    if (r.body.exitCode !== 0) {
      // What is wrong with the sign-in is told above the command already.
      if (!signInNeeded(t.id) && !state.notSignedIn.has(t.id)) {
        cannot(/\(Forbidden\)/.test(r.body.stderr) ? 'your account may not list the namespaces. Type the one you use after -n'
          : complaint(r.body.stderr)[0] || 'could not list namespaces');
      }
      return;
    }
    const names = String(r.body.stdout || '')
      .split('\n')
      .map((line) => line.trim().replace(/^namespace\//, ''))
      .filter((n) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(n));
    if (names.length > 0) state.namespaces[t.id] = names;
    renderTree();
    renderNamespaceList();
  }

  function renderNamespaceList() {
    const list = $('namespaces');
    clear(list);
    const seen = new Set();
    for (const t of state.targets) {
      for (const ns of (state.namespaces[t.id] || [t.namespace])) {
        if (seen.has(ns)) continue;
        seen.add(ns);
        list.append(new Option(ns, ns));
      }
    }
  }

  /** `remember` false for a tab coming forward: that is not somebody choosing where to start next time. */
  function selectTarget(id, remember = true) {
    const changed = state.targetId !== id;
    state.targetId = id;
    renderTargetPicker();
    renderTree();
    renderSignIn();
    if (changed && remember && pstate.prefs) savePrefs({ ...pstate.prefs, target: id });
    // A different cluster serves different types and answers can-i differently, so nothing the
    // page learned about the last one carries over. The engine's own cache is keyed by target
    // too; this clears the page's copy so it asks again.
    if (!changed) return;
    readClusterAnew();
  }

  function renderTargetPicker() {
    const pick = $('targetPick');
    clear(pick);
    if (state.targetId === null && state.targets.length > 0) {
      const ask = new Option('pick a cluster…', '');
      ask.disabled = true;
      pick.append(ask);
    }
    for (const t of state.targets) {
      const o = new Option(targetName(t.id) + ' · ' + t.namespace, t.id);
      o.title = t.context;
      pick.append(o);
    }
    pick.value = state.targetId === null ? '' : state.targetId;
    const chosen = state.targets.find((t) => t.id === state.targetId);
    pick.title = chosen ? chosen.context + ' · ' + chosen.server : 'The cluster this command goes to';
  }

  $('targetPick').addEventListener('change', (e) => selectTarget(e.target.value));
  refreshes($('refreshTargets'), async () => {
    await readTargets();
    renderSignIn();
  });

  /* ------------------------------------------------------------------ collections, on disk */

  /*
    The rail reads the collection FILES. Every field in one is untrusted text, the same as command
    output: a collection can be downloaded from anywhere, and the engine admits a wider set of
    characters in a name than anything this page should hand to a parser. So every field reaches
    the DOM through textContent, an input's value or `title`, and nothing here builds markup.

    Two examples stay in the page, unsaved and labelled as such, so a fresh install has something
    to click. Everything else is a file.
  */

  const collUrl = (id) => '/v1/collections/' + encodeURIComponent(id);

  /* ------------------------------------------------------------------ the overflow menu */

  /*
    One menu, for every row that has more than one thing you can do to it.

    It is appended to the BODY and positioned from the anchor's own rectangle, not nested in the
    row: the rail is a scrolling box with `overflow: auto`, and a menu inside one is clipped at its
    edge -- which at a 180px rail is most of the menu. Positioned, it can also be wider than the
    rail it came from, which is the point of having it at a narrow width at all.
  */
  let openMenuNode = null;

  function closeMenu() {
    if (!openMenuNode) return;
    const { node, anchor } = openMenuNode;
    openMenuNode = null;
    node.remove();
    if (anchor.isConnected) anchor.setAttribute('aria-expanded', 'false');
  }

  /** Open this menu under this button, or close it when it is the one already open. */
  function openMenu(button, items) {
    const mine = openMenuNode && openMenuNode.anchor === button;
    closeMenu();
    if (mine) return;
    const menu = el('div', 'menu');
    menu.setAttribute('role', 'menu');
    const buttons = items.map(([text, run, cls]) => {
      const b = el('button', cls || null, text);
      b.setAttribute('role', 'menuitem');
      b.addEventListener('click', () => { closeMenu(); button.focus(); run(); });
      menu.append(b);
      return b;
    });
    menu.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); closeMenu(); button.focus(); return; }
      if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
      ev.preventDefault();
      const at = buttons.indexOf(document.activeElement);
      const next = ev.key === 'ArrowDown' ? at + 1 : at - 1;
      buttons[(next + buttons.length) % buttons.length].focus();
    });
    /*
      Measured, then placed. The menu's width is its content's, so computing a position from a
      guess at it put the last 20px off the right edge; and a row near the bottom of a long
      tree -- which is every row once the rail is scrolled -- opened a menu below the window.
      So: append it, read what the browser made of it, and clamp both axes to the viewport.
    */
    menu.style.visibility = 'hidden';
    document.body.append(menu);
    const box = button.getBoundingClientRect();
    const size = menu.getBoundingClientRect();
    const below = box.bottom + 2;
    menu.style.top = Math.round(below + size.height <= window.innerHeight - 4
      ? below
      : Math.max(4, box.top - size.height - 2)) + 'px';
    menu.style.left = Math.round(
      Math.min(Math.max(4, button.classList.contains('more') ? box.right - size.width : box.left), window.innerWidth - size.width - 4),
    ) + 'px';
    menu.style.visibility = '';
    button.setAttribute('aria-expanded', 'true');
    openMenuNode = { node: menu, anchor: button };
    buttons[0].focus();
  }

  /**
   * A `⋯` button that opens a menu of actions.
   *
   * `items` is `[label, run, cls?]`. Every entry is a real button in a `role="menu"`, so the
   * keyboard reaches all of them: arrows move, Enter runs, Escape closes and puts focus back on
   * the control that opened it. A menu of divs would look the same and be unreachable.
   */
  function overflow(label, items) {
    const button = el('button', 'icon more', '⋯');
    button.title = 'More';
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', (e) => { e.stopPropagation(); openMenu(button, items); });
    return button;
  }

  // Anywhere else, and any scroll or resize, closes it: a menu positioned from a rectangle is in
  // the wrong place the moment that rectangle moves.
  document.addEventListener('click', (e) => {
    if (openMenuNode && !openMenuNode.node.contains(e.target)) closeMenu();
  });
  document.addEventListener('focusin', (e) => {
    if (openMenuNode && !openMenuNode.node.contains(e.target) && e.target !== openMenuNode.anchor) closeMenu();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  window.addEventListener('resize', closeMenu);
  window.addEventListener('scroll', closeMenu, true);

  async function loadCollections(onlyIfNew) {
    const { offset, limit, around } = state.page;
    const r = await api('GET', '/v1/collections?offset=' + offset + '&limit=' + limit
      + (around ? '&around=' + encodeURIComponent(around) : ''));
    if (r.status === 503) { state.collections = null; renderCollections(); return; }
    if (r.status !== 200) {
      banner($('collectionNote'), 'err', 'the collections could not be read', whyFailed(r));
      return;
    }
    if (onlyIfNew) {
      // The revisions are in the list, so a file that changed shows here, and the copy of it is old.
      if (JSON.stringify(state.collections) !== JSON.stringify(r.body.collections)) await reopenCollections();
      return;
    }
    state.collections = r.body.collections || [];
    // What the engine ACTUALLY applied, not what was asked for: it clamps both, and a rail paging
    // against numbers it only thinks it sent would skip or repeat a collection at every step.
    state.page = { offset: r.body.offset, limit: r.body.limit, total: r.body.total };
    // A page past the end answers empty, which happens when the last collection on it was
    // deleted. Step back rather than showing nothing with files still on disk.
    if (state.collections.length === 0 && state.page.offset > 0) {
      state.page.offset = Math.max(0, state.page.offset - state.page.limit);
      return loadCollections();
    }
    $('collectionNote').hidden = true;
    renderCollections();
  }

  /** Move to another page of the directory. The rail's open rows are per id, so they survive. */
  async function turnPage(by) {
    const next = state.page.offset + by * state.page.limit;
    if (next < 0 || next >= state.page.total) return;
    state.page.offset = next;
    await loadCollections();
  }

  /**
    How much of the directory is on screen, and whether there is more.
    
    Always the count and never only the arrows: the whole reason this is a page is that the
    directory can hold more than the rail has read, and a sidebar that silently shows the first
    fifty of a thousand is the thing it replaced.
  */
  function renderPager() {
    const pager = $('collectionPager');
    const { offset, limit, total } = state.page;
    const shown = (state.collections || []).length;
    pager.hidden = state.collections === null || total <= shown;
    if (pager.hidden) return;
    $('collectionCount').textContent = shown === 0
      ? '0 of ' + total
      : (offset + 1) + '\u2013' + (offset + shown) + ' of ' + total;
    $('collectionPrev').disabled = offset === 0;
    $('collectionNext').disabled = offset + limit >= total;
  }

  /** The whole file, cached per id so expanding one twice does not re-read it. */
  async function openCollectionFile(id, force) {
    if (state.open[id] && !force) return state.open[id];
    const r = await api('GET', collUrl(id));
    if (r.status !== 200) {
      banner($('collectionNote'), 'err', 'this collection could not be read', whyFailed(r));
      return null;
    }
    state.open[id] = { rev: r.body.rev, collection: r.body.collection };
    return state.open[id];
  }

  /**
   * Replace a collection file, carrying the revision it was read at.
   *
   * A 409 means somebody edited the file while this page held an older copy. The page re-reads
   * rather than retrying: retrying with the new revision is exactly the overwrite the revision
   * exists to prevent. It says so and leaves the edit to be made again.
   *
   * On success it re-reads too, because the engine generates the id of an item that arrived
   * without one, and the page needs those ids to record a run against a request.
   */
  async function saveCollection(id, collection, what) {
    const known = state.open[id] || (state.collections || []).find((c) => c.id === id);
    const r = await api('PUT', collUrl(id), { rev: known ? known.rev : '', collection });
    if (r.status === 409) {
      await openCollectionFile(id, true);
      await loadCollections();
      // AFTER the reload, not before: `loadCollections` clears this banner on success, so saying
      // it first said nothing at all. Found by editing a collection in an editor and then saving
      // from the page, which is the one case the revision exists for.
      banner($('collectionNote'), 'err', 'this collection changed on disk',
        'it has been re-read, so ' + what + ' was not saved. Make the change again.');
      return false;
    }
    if (r.status !== 200) {
      banner($('collectionNote'), 'err', what + ' was not saved', whyFailed(r));
      return false;
    }
    $('collectionNote').hidden = true;
    await openCollectionFile(id, true);
    await loadCollections();
    return true;
  }

  function renderCollections() {
    const box = $('collectionTree');
    clear(box);
    if ((state.collections || []).length === 0) {
      const group = el('div', 'group');
      group.append(el('div', 'label', 'Examples'));
      for (const item of EXAMPLES) {
        const b = el('button', 'node leaf');
        b.append(el('span', null, item.label));
        b.title = item.text;
        b.addEventListener('click', () => openTab({ text: item.text }));
        group.append(b);
      }
      box.append(group);
    }
    if (state.collections === null) {
      box.append(el('p', 'hint', 'This service was started without a collection directory, so nothing can be saved.'));
      renderPager();
      return;
    }
    for (const c of state.collections) box.append(collectionGroup(c));
    renderPager();
    // A keyboard move rebuilds this subtree, so focus has to be put back on the grip that was
    // driving it or the next arrow key goes nowhere. Last, after every row exists.
    if (state.focusGrip) {
      const grip = box.querySelector('[data-grip="' + cssEscape(state.focusGrip) + '"]');
      state.focusGrip = null;
      if (grip) grip.focus();
    }
  }

  /*
    An item id in a selector. An id is looser than a filename id on purpose -- an ingested one is
    `apiVersion/kind/namespace/name` -- so it carries slashes and dots, and a selector built by
    concatenation would be a different selector. `CSS.escape` is the browser's own answer; the
    fallback is for nothing in particular and costs one line.
  */
  const cssEscape = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/[^\w-]/g, '\\$&'));

  function collectionGroup(summary) {
    const group = el('div', 'group');
    const row = el('div', 'row collhead');
    const open = state.expanded.has(summary.id);
    const arrow = el('button', 'icon', open ? '▾' : '▸');
    arrow.title = summary.requests + ' request(s), ' + summary.manifests + ' manifest(s)';
    arrow.addEventListener('click', () => toggleCollection(summary.id));
    const name = el('input', 'collname');
    name.value = summary.name;
    name.spellcheck = false;
    name.title = summary.source
      ? 'pulled from ' + summary.source.context + ' at ' + summary.source.at
      : 'click to rename this collection';
    commitOn(name, async (value) => {
      const file = await openCollectionFile(summary.id);
      if (file && value !== '') await saveCollection(summary.id, { ...file.collection, name: value }, 'the new name');
    });
    /*
      One overflow, not a strip of glyphs. Everything in this menu acts on THIS collection, so it
      belongs to its row; and the rail can be dragged to 180px, where four controls beside an
      editable name do not fit. The twisty and the name stay, because they are the row.
    */
    const more = overflow('Actions for the collection ' + summary.name, [
      ...(summary.requests > 0 ? [['Run all its commands', () => openRunner(summary)]] : []),
      ['Save the command in the bar', () => addCurrentCommand(summary.id)],
      ['Export as a file', () => exportCollection(summary)],
      ['Delete this collection', () => removeCollection(summary), 'rm'],
    ]);
    row.append(arrow, name, more);
    group.append(row);
    if (open) group.append(itemsOf(summary.id));
    return group;
  }

  async function toggleCollection(id) {
    if (state.expanded.has(id)) state.expanded.delete(id);
    else { state.expanded.add(id); await openCollectionFile(id); }
    renderCollections();
  }

  /**
   * The items, in their folders. An ingest makes one per namespace, and one in that per type.
   *
   * The folder headers are drop targets and so is every row, which is why the top level gets a
   * header too: without one there is nowhere to drop an item that should leave a folder. The
   * order within a folder is the order in the FILE, and the order of the folders themselves is
   * alphabetical, so a move writes one line of diff rather than reshuffling the file.
   */
  function itemsOf(id) {
    const box = el('div', 'objects');
    const file = state.open[id];
    if (!file) { box.append(el('p', 'hint', 'Reading…')); return box; }
    if (file.collection.items.length === 0) {
      box.append(el('p', 'hint', 'Nothing in it yet.'));
      const add = el('button', 'ghost', 'Save the command in the bar');
      add.addEventListener('click', () => addCurrentCommand(id));
      box.append(add);
      return box;
    }
    const root = foldersIn(file.collection);
    if (root.items.length > 0 && root.folders.length > 0) {
      box.append(folderGroup(id, file, { path: '', name: 'top level', items: root.items, folders: [] }, true));
    } else {
      for (const item of root.items) box.append(itemRow(id, file, item));
    }
    for (const f of root.folders) box.append(folderGroup(id, file, f, root.folders.length === 1 && root.items.length === 0));
    return box;
  }

  /** A collection as folders in folders. `web/checks` is `checks` in `web`. */
  function foldersIn(collection) {
    const root = { path: '', items: [], folders: [] };
    for (const item of collection.items) {
      let at = root;
      for (const name of (item.folder || '').split('/').filter(Boolean)) {
        let next = at.folders.find((f) => f.name === name);
        if (!next) {
          next = { path: at.path === '' ? name : at.path + '/' + name, name, items: [], folders: [] };
          at.folders.push(next);
        }
        at = next;
      }
      at.items.push(item);
    }
    const sort = (f) => { f.folders.sort((a, b) => (a.name < b.name ? -1 : 1)); f.folders.forEach(sort); };
    sort(root);
    return root;
  }

  /** What is in a folder and in the folders in it, in the order they are drawn. */
  const allIn = (folder) => [...folder.items, ...folder.folders.flatMap(allIn)];

  /** The items in the order the rail draws them. */
  const displayOrder = (collection) => allIn(foldersIn(collection));

  const folderKey = (id, path) => id + '\n' + path;

  /** Open a folder, and the ones it is in, so that what was just put there can be seen. */
  function openFolder(id, path) {
    const names = path.split('/');
    names.forEach((_, i) => state.folders.set(folderKey(id, names.slice(0, i + 1).join('/')), true));
  }

  /**
   * One folder: its row, and what is in it when it is open. Dropping on the row files an item there,
   * at the end. Opening one draws only that folder, so the list stays where it was scrolled to.
   */
  function folderGroup(id, file, folder, startsOpen) {
    const group = el('div');
    const row = el('button', 'node folder');
    const arrow = el('span', 'tw');
    row.append(arrow, el('span', null, folder.name), el('span', 'kind', String(allIn(folder).length)));
    const inside = el('div', 'infolder');
    const isOpen = () => state.folders.get(folderKey(id, folder.path)) ?? startsOpen;
    const paint = () => {
      arrow.textContent = isOpen() ? '▾' : '▸';
      row.setAttribute('aria-expanded', String(isOpen()));
      clear(inside);
      if (!isOpen()) return;
      for (const item of folder.items) inside.append(itemRow(id, file, item));
      // Nothing else to pick from is no choice, so it is not a click either.
      for (const f of folder.folders) inside.append(folderGroup(id, file, f, folder.folders.length === 1 && folder.items.length === 0));
    };
    row.addEventListener('click', () => { state.folders.set(folderKey(id, folder.path), !isOpen()); paint(); });
    dropTarget(row, id, () => ({ folder: folder.path }));
    paint();
    group.append(row, inside);
    return group;
  }

  function itemRow(id, file, item) {
    const row = el('div', 'row itemrow');
    /*
      The grip. A drag that can only be done with a pointer is a reorder a keyboard cannot do at
      all, which is the same reason the panel dividers answer arrow keys. Both paths end in
      `moveItem`, so what a drop does and what a keypress does cannot drift apart.
    */
    const grip = el('button', 'icon grip', '⠿');
    grip.dataset.grip = item.id;
    grip.setAttribute('aria-label', 'Move ' + item.name);
    grip.setAttribute('aria-describedby', 'moveHint');
    grip.title = 'Drag to move. Or focus and use the arrow keys.';
    grip.addEventListener('keydown', (e) => stepItem(e, id, item));
    const b = el('button', 'node leaf');
    if (item.type === 'manifest') {
      // An ingest files by namespace and type. In those folders all the room is for the name.
      const filed = (item.folder || '').startsWith((item.namespace || 'cluster-wide') + '/');
      if (!filed) b.append(el('span', 'kind', item.kind));
      b.append(el('span', null, item.namespace && !filed ? item.namespace + '/' + item.name : item.name));
      b.title = item.apiVersion + ' ' + item.kind + ' ' + item.name + (item.namespace ? ' in ' + item.namespace : '')
        + (file.collection.source ? '\nfrom ' + file.collection.source.context + ' at ' + file.collection.source.at : '')
        + (item.applied.length ? '\nenhanced: ' + item.applied.join(', ') : '');
      b.addEventListener('click', () => openManifest(item, id));
    } else {
      b.append(el('span', null, item.name));
      b.title = item.text;
      b.addEventListener('click', () => loadRequest(id, item));
    }
    const more = overflow('Actions for ' + item.name, [
      ['Rename…', () => renameItem(id, item)],
      ['Duplicate', () => addItem(id, { ...item, id: undefined, name: item.name + ' copy' }, 'the copy', item.id)],
      ['Delete…', async () => {
        if (!confirm('Remove "' + item.name + '" from ' + file.collection.name + '?')) return;
        const kept = file.collection.items.filter((i) => i.id !== item.id);
        if (await saveCollection(id, { ...file.collection, items: kept }, 'the removal')) forgetSaved(id, item.id);
        renderCollections();
      }, 'rm'],
    ]);
    row.append(grip, b, more);

    // The whole row drags, so the grip is an affordance rather than the only place that works.
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      state.dragging = { collectionId: id, itemId: item.id };
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      // Something has to be set or Firefox will not start a drag at all. It is the item's NAME
      // and not its id: a drop reads `state.dragging`, never the transfer, so what lands in
      // another window's text field is a label and not a key into this collection.
      e.dataTransfer.setData('text/plain', item.name);
    });
    row.addEventListener('dragend', () => {
      state.dragging = null;
      for (const n of document.querySelectorAll('.dragover')) n.classList.remove('dragover');
      row.classList.remove('dragging');
    });
    // Dropping on a row puts the item before it, in that row's folder.
    dropTarget(row, id, () => ({ folder: item.folder || '', before: item.id }));
    return row;
  }

  /**
   * Make a node accept a dropped item.
   *
   * `where()` is called at DROP time rather than at wiring time, so it reads the row as it is then
   * rather than as it was when the tree was drawn. The collection has to match: a move between
   * two collections is two file writes with nothing atomic between them, so one that half
   * succeeded would leave the item in both files or in neither, and it is refused with a reason
   * rather than offered and then regretted.
   */
  function dropTarget(node, id, where) {
    node.addEventListener('dragover', (e) => {
      if (!state.dragging) return;
      e.preventDefault();
      if (state.dragging.collectionId === id) {
        e.dataTransfer.dropEffect = 'move';
        node.classList.add('dragover');
        return;
      }
      /*
        A foreign collection. `dropEffect = 'none'` is the right pointer -- it says no before the
        button comes up -- but a browser then fires no `drop` event at all, so the refusal below
        never runs and the drag simply does nothing. Measured, by dragging between two open
        collections and watching no banner appear. So the reason is said HERE, once per drag.
      */
      e.dataTransfer.dropEffect = 'none';
      if (state.dragging.warned) return;
      state.dragging.warned = true;
      banner($('collectionNote'), 'err', 'an item cannot be dragged to another collection',
        'that would be two file writes with nothing atomic between them, so a half-finished move would leave the item in both files or in neither. Save it there and remove it here.');
    });
    node.addEventListener('dragleave', () => node.classList.remove('dragover'));
    node.addEventListener('drop', async (e) => {
      e.preventDefault();
      node.classList.remove('dragover');
      const held = state.dragging;
      state.dragging = null;
      if (!held) return;
      if (held.collectionId !== id) {
        banner($('collectionNote'), 'err', 'an item cannot be dragged to another collection',
          'that would be two file writes with nothing atomic between them. Save it there and remove it here.');
        return;
      }
      const target = where();
      if (target.before === held.itemId) return; // Dropped on itself.
      await moveItem(id, { itemId: held.itemId, ...target });
    });
  }

  /**
   * One step of a keyboard move: up, down, or to either end.
   *
   * Crossing into another folder lands at the near edge of it -- down puts the item at the top of
   * the folder below, up puts it at the bottom of the one above -- so every folder is reachable by
   * holding one key, which is the whole point of having this at all.
   */
  async function stepItem(e, id, item) {
    const keys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const file = state.open[id];
    if (!file) return;
    const list = displayOrder(file.collection);
    const at = list.findIndex((i) => i.id === item.id);
    if (at === -1) return;
    const folder = item.folder || '';
    let move = null;
    if (e.key === 'Home') move = { folder: list[0].folder || '', before: list[0].id };
    else if (e.key === 'End') move = { folder: list[list.length - 1].folder || '' };
    else if (e.key === 'ArrowUp' && at > 0) {
      const up = list[at - 1];
      move = (up.folder || '') === folder ? { folder, before: up.id } : { folder: up.folder || '' };
    } else if (e.key === 'ArrowDown' && at < list.length - 1) {
      const down = list[at + 1];
      const after = list[at + 2];
      move = (down.folder || '') === folder
        ? { folder, ...(after ? { before: after.id } : {}) }
        : { folder: down.folder || '', before: down.id };
    }
    if (!move) return;
    state.focusGrip = item.id;
    await moveItem(id, { itemId: item.id, ...move });
  }

  /**
   * Ask the engine to move an item, and show what came back.
   *
   * The move is DESCRIBED -- this item, before that one -- and the engine applies it to the file
   * as it stands, so a stale revision is not a refusal: `reapplied` says the file had changed
   * under this window and the move landed anyway. That is the whole reason this is not a `PUT` of
   * the whole collection, which must refuse a stale revision because it cannot tell which part of
   * the document the caller meant.
   *
   * The re-read is forced. `state.expanded` only says a row is open; the items come from
   * `state.open`, and a move that updated the summary and not the file would redraw the tree from
   * the order it had before -- the same split that left an ingested collection reading "Reading…".
   */
  async function moveItem(id, move) {
    const file = state.open[id];
    if (!file) return false;
    const r = await api('POST', collUrl(id) + '/move', { rev: file.rev, ...move });
    if (r.status !== 200) {
      banner($('collectionNote'), 'err', 'this item was not moved', whyFailed(r));
      await openCollectionFile(id, true);
      renderCollections();
      return false;
    }
    await openCollectionFile(id, true);
    if (move.folder !== undefined) openFolder(id, move.folder);
    // This renders, which is where the grip gets focus back. Nothing may redraw the tree after it
    // or a keyboard move loses its place after every step.
    await loadCollections();
    if (r.body.reapplied) {
      banner($('collectionNote'), '', 'this collection had changed on disk',
        'the move was applied to the file as it now stands, so nothing of the other edit was lost');
    }
    return true;
  }

  /** Put a saved request in the bar, and remember which one it is so its runs can be found. */
  function loadRequest(collectionId, item, targetId) {
    const there = state.tabs.find((t) => t.request && t.request.collectionId === collectionId && t.request.requestId === item.id);
    if (there) { activate(there); return; }
    openTab({
      text: item.text, tests: testsIn(item.tests), request: savedAs(collectionId, item), ...(targetId !== undefined && { targetId }),
    });
  }

  const savedAs = (collectionId, item) =>
    ({ collectionId, requestId: item.id, name: item.name, text: item.text, tests: testsIn(item.tests) });

  /** The tabs this item is open in, or everything of this collection when no item is named. */
  function tabsOf(collectionId, itemId) {
    const is = (at, id) => at && at.collectionId === collectionId && (itemId === undefined || id === itemId);
    return state.tabs.filter((t) => is(t.request, t.request && t.request.requestId) || is(t.editing, t.editing && t.editing.itemId));
  }

  /** What was saved there is not any more. The tab keeps its text and belongs to no file. */
  function forgetSaved(collectionId, itemId) {
    for (const t of tabsOf(collectionId, itemId)) {
      if (t.editing) t.label = t.editing.name;
      t.request = null;
      t.editing = null;
    }
    renderTabs();
    renderRequestScope();
  }

  const commandName = (text) => text.trim().replace(/^kubectl\s+/, '').slice(0, 80);

  async function addCurrentCommand(id) {
    const text = literal.value.trim();
    if (text === '') return;
    const item = await addItem(id, { type: 'request', name: commandName(text), text, folder: '', tests: testsIn(state.tab.tests) }, 'this command');
    if (item) ownRequest(state.tab, id, item);
  }

  /** Add one item to a collection, after another one or at the end, and answer it as it was stored. */
  async function addItem(id, item, what, after) {
    const file = await openCollectionFile(id, true);
    if (!file) return null;
    const items = [...file.collection.items];
    const at = after === undefined ? items.length : items.findIndex((i) => i.id === after) + 1;
    items.splice(at, 0, item);
    state.expanded.add(id);
    openFolder(id, item.folder || '');
    if (!await saveCollection(id, { ...file.collection, items }, what)) return null;
    renderCollections();
    return state.open[id].collection.items[at];
  }

  /** Change one item in its file. Re-reads it first: another window may have written it since. */
  async function changeItem(id, itemId, change, what) {
    const file = await openCollectionFile(id, true);
    if (!file) return false;
    if (!file.collection.items.some((i) => i.id === itemId)) {
      banner($('collectionNote'), 'err', what + ' was not saved',
        'that item is no longer in the collection. Save again to put it somewhere.');
      forgetSaved(id, itemId);
      return false;
    }
    const items = file.collection.items.map((i) => (i.id === itemId ? { ...i, ...change } : i));
    if (!await saveCollection(id, { ...file.collection, items }, what)) return false;
    renderCollections();
    return true;
  }

  function ownRequest(tab, collectionId, item) {
    tab.request = savedAs(collectionId, item);
    renderTabs();
    renderRequestScope();
  }

  /** Save the command in the bar: back where it came from, or somewhere new when `elsewhere`. */
  async function saveRequest(elsewhere) {
    const tab = state.tab;
    const text = literal.value;
    const tests = testsIn(tab.tests);
    if (text.trim() === '') return false;
    if (tab.request && !elsewhere) {
      const { collectionId, requestId } = tab.request;
      if (!await changeItem(collectionId, requestId, { text, tests }, 'the change')) return false;
      Object.assign(tab.request, { text, tests });
      renderTabs();
      return true;
    }
    const made = await askAndAdd('Save this command', tab.request ? tab.request.name + ' copy' : commandName(text),
      (name) => ({ type: 'request', name, text, folder: '', tests }));
    if (made) ownRequest(tab, made.collectionId, made.item);
    return made !== null;
  }
  // `kubectl apply -f -` on its own says nothing. What there is to keep is the manifest.
  $('saveRequest').addEventListener('click', () => (state.manifest ? saveManifest() : saveRequest()));

  /** Ask for a name and a collection, and put the item there. Null when somebody thought better of it. */
  async function askAndAdd(title, suggested, itemNamed) {
    const answer = await askWhere(title, suggested, true);
    if (!answer) return null;
    const item = itemNamed(answer.name);
    if (answer.collectionId !== '') {
      const stored = await addItem(answer.collectionId, item, answer.name);
      return stored && { collectionId: answer.collectionId, item: stored };
    }
    const r = await api('POST', '/v1/collections', { collection: { schema: 1, name: answer.collectionName, items: [item] } });
    if (r.status !== 201) {
      banner($('collectionNote'), 'err', answer.name + ' was not saved', whyFailed(r));
      return null;
    }
    state.expanded.add(r.body.id);
    await showCollection(r.body.id);
    const file = await openCollectionFile(r.body.id);
    renderCollections();
    return file && { collectionId: r.body.id, item: file.collection.items[0] };
  }

  /** The Save dialog, or with `where` false the same one asking only for a name. */
  async function askWhere(title, suggested, where) {
    const pick = $('saveCollection');
    $('saveTitle').textContent = title;
    $('saveName').value = suggested;
    $('saveCollectionRow').hidden = !where;
    if (where) {
      const r = await api('GET', '/v1/collections?limit=200');
      const list = (r.status === 200 && r.body.collections) || [];
      clear(pick);
      for (const c of list) pick.append(new Option(c.name, c.id));
      pick.append(new Option('a new collection…', ''));
      // The one last looked in is the likeliest, and the first in the list is nobody's choice.
      const near = list.find((c) => state.expanded.has(c.id)) || list[0];
      pick.value = near ? near.id : '';
      $('saveCollectionName').value = 'My commands';
    }
    const newRow = () => {
      $('saveCollectionNameRow').hidden = !where || pick.value !== '';
      $('saveCollectionName').required = !$('saveCollectionNameRow').hidden;
    };
    pick.onchange = newRow;
    newRow();
    const dialog = $('saveDialog');
    dialog.returnValue = '';
    dialog.showModal();
    $('saveName').select();
    await new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });
    if (dialog.returnValue !== 'save') return null;
    return { name: $('saveName').value.trim(), collectionId: pick.value, collectionName: $('saveCollectionName').value.trim() };
  }
  $('saveCancel').addEventListener('click', () => $('saveDialog').close(''));
  $('saveForm').addEventListener('submit', (e) => { e.preventDefault(); $('saveDialog').close('save'); });

  async function renameItem(id, item) {
    const answer = await askWhere('Rename ' + item.name, item.name, false);
    if (!answer || answer.name === '' || answer.name === item.name) return;
    if (!await changeItem(id, item.id, { name: answer.name }, 'the new name')) return;
    for (const t of tabsOf(id, item.id)) (t.request || t.editing).name = answer.name;
    renderTabs();
  }

  async function newCollection() {
    const r = await api('POST', '/v1/collections', { name: 'Collection ' + new Date().toISOString().slice(0, 10) });
    if (r.status !== 201) {
      banner($('collectionNote'), 'err', 'the collection could not be created', whyFailed(r));
      return;
    }
    state.expanded.add(r.body.id);
    await openCollectionFile(r.body.id);
    await showCollection(r.body.id);
  }

  /** Bring one collection onto the screen, whatever page of the directory it is on. */
  async function showCollection(id) {
    state.page.around = id;
    await loadCollections();
    delete state.page.around;
  }

  /* ------------------------------------------------------------------ out of the app and back */

  /*
    Export and import, which are how a collection reaches somebody else.

    The file goes OUT as the bytes on disk, so what a colleague receives is byte for byte the file
    in your repository, comments and all. It comes back IN through the parser and is written in
    this app's own format, so no field this version does not model ends up in the collection
    directory. Neither direction touches run history: a receipt carries cluster output and is
    never in one of these files. What an exported collection DOES carry is whatever an ingest
    pulled out of a cluster, which is cluster data -- README.md says so where somebody will read
    it before sending one.
  */

  /**
   * Hand the file to the browser's downloader.
   *
   * A link with `download` and a `blob:` URL, not a navigation: every byte of this app is behind a
   * bearer token that a browser cannot put on an `<a href>`, so the bytes are fetched here with
   * the token and handed over as a blob. The page's CSP is `default-src 'none'`, which governs
   * what the page may FETCH; a download started by a link the page created is not a fetch, and
   * this was checked in a real browser rather than assumed.
   */
  async function exportCollection(summary) {
    const r = await api('GET', collUrl(summary.id) + '/file');
    if (r.status !== 200) {
      banner($('collectionNote'), 'err', 'this collection could not be exported', whyFailed(r));
      return;
    }
    const url = URL.createObjectURL(new Blob([r.text], { type: 'application/yaml' }));
    const a = el('a');
    a.href = url;
    // The ID, never the display name: an id has been through `isWorkspaceId`, and a name can hold
    // a quote, a slash or a dot-dot. The engine sends the same filename in content-disposition.
    a.download = summary.id + '.yaml';
    document.body.append(a);
    a.click();
    a.remove();
    // Revoked on the next turn of the loop: the click has already handed the blob to the
    // downloader by then, and holding the URL keeps the whole file in memory.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    banner($('collectionNote'), '', 'exported ' + summary.id + '.yaml',
      'the file as it is on disk. It carries whatever this collection holds, which for an ingested one is objects pulled from a cluster.');
  }

  /**
   * Take a collection file the browser handed over.
   *
   * The size is checked HERE as well as in the engine, because the engine's refusal for a body
   * over its limit is the HTTP server's and arrives as a 413 with nothing in it to show. A file
   * picked by mistake -- a 400 MB tarball renamed, a log -- should say what is wrong with it
   * rather than failing at the socket.
   *
   * The filename's stem is offered as the id, so a file exported from this app comes back under
   * the id it left with and a re-import of something you already have is a refusal by id rather
   * than a second copy you cannot tell from the first. A stem that is not an id is not an error
   * anybody can act on -- an operating system appended " (1)", or the file was renamed -- so the
   * import is retried without one. What an id may be is the ENGINE's answer, never a second
   * opinion in this file: the page reads `bad-id` off the refusal and does not test the stem.
   */
  /** What a collection file may be, as the engine has it. */
  const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

  async function importCollectionFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      banner($('collectionNote'), 'err', 'this file is too large to be a collection',
        file.size + ' bytes; a collection holds ' + MAX_IMPORT_BYTES);
      return;
    }
    let text;
    try {
      text = await file.text();
    } catch (e) {
      banner($('collectionNote'), 'err', 'this file could not be read', String(e && e.message));
      return;
    }
    const stem = file.name.replace(/\.ya?ml$/i, '');
    let r = await api('POST', '/v1/collections/import', { text, id: stem });
    if (r.status === 400 && r.body && r.body.error === 'bad-id') {
      r = await api('POST', '/v1/collections/import', { text });
    }
    if (r.status === 409) {
      /*
        The one outcome that must not be an overwrite, and must not be a dead end either. Nothing
        has been written at this point: the engine created the file with O_EXCL and it already
        existed. Asking is the way forward, and the same prompt the delete button uses.
      */
      const copy = confirm('You already have a collection stored as ' + stem
        + '. Nothing has been overwritten. Import this file as a second collection?');
      if (!copy) { banner($('collectionNote'), '', 'nothing was imported', 'the collection you have was left as it is'); return; }
      r = await api('POST', '/v1/collections/import', { text });
    }
    if (r.status !== 201) {
      banner($('collectionNote'), 'err', 'this file was not imported', whyFailed(r));
      return;
    }
    state.expanded.add(r.body.id);
    await showCollection(r.body.id);
    await openCollectionFile(r.body.id);
    renderCollections();
    banner($('collectionNote'), '', 'imported ' + r.body.name,
      r.body.requests + ' request(s), ' + r.body.manifests + ' manifest(s)'
      + (r.body.rewritten
        ? '. This file was rewritten in this app\u2019s own format, so comments and any field this version does not model are not in it.'
        : '.'));
  }

  async function removeCollection(summary) {
    if (!confirm('Delete the collection "' + summary.name + '"? Its file is removed from disk.')) return;
    const r = await api('DELETE', collUrl(summary.id));
    if (r.status !== 200) {
      banner($('collectionNote'), 'err', 'this collection was not deleted', whyFailed(r));
      return;
    }
    delete state.open[summary.id];
    state.expanded.delete(summary.id);
    forgetSaved(summary.id);
    await loadCollections();
  }

  $('newCollection').addEventListener('click', () => newCollection());
  $('importCollection').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    // Cleared before the import, so choosing the same file twice fires `change` both times --
    // which is exactly what somebody does after being told the id is taken.
    e.target.value = '';
    await importCollectionFile(file);
  });
  $('collectionPrev').addEventListener('click', () => turnPage(-1));
  $('collectionNext').addEventListener('click', () => turnPage(1));
  /**
   * Re-read every collection file, including the ones whose rows are open.
   *
   * `state.expanded` says a row is open and `state.open` holds what is drawn in it. What is drawn
   * stays until the new files are in: dropping it first left "Reading…" where the items were, and
   * the list back at its top. The files of closed rows are dropped, and read when one is opened.
   */
  async function reopenCollections() {
    for (const id of Object.keys(state.open)) if (!state.expanded.has(id)) delete state.open[id];
    await loadCollections();
    for (const id of [...state.expanded]) await openCollectionFile(id, true);
    renderCollections();
  }

  /* ------------------------------------------------------------------ environments */

  const envUrl = (id) => '/v1/environments/' + encodeURIComponent(id);

  async function loadEnvironments() {
    // Which one was selected last time, from preferences. Read before the list so that a reload
    // comes back to the environment the user was working in rather than to none.
    if (state.environmentId === null && pstate.prefs && typeof pstate.prefs.environment === 'string') {
      state.environmentId = pstate.prefs.environment;
    }
    const r = await api('GET', '/v1/environments?limit=200');
    if (r.status === 503) { state.environments = null; renderEnvironments(); renderEnvPicker(); return; }
    if (r.status !== 200) {
      banner($('environmentNote'), 'err', 'the environments could not be read', whyFailed(r));
      return;
    }
    state.environments = r.body.environments || [];
    // The picker needs every environment, not a page of them, so this asks for the engine's whole
    // ceiling in one go and says plainly when there are more files than that. A dropdown missing
    // the environment somebody wants is not a dropdown.
    if (r.body.total > state.environments.length) {
      banner($('environmentNote'), '', r.body.total + ' environment file(s) are on disk',
        'this list and the picker read ' + state.environments.length + ' of them');
    } else {
      $('environmentNote').hidden = true;
    }
    // An environment deleted under the page must not stay selected: the run would 404.
    if (state.environmentId !== null && !state.environments.some((e) => e.id === state.environmentId)) {
      state.environmentId = null;
      // And forget it, so the next reload does not come back to a file that is gone.
      if (pstate.prefs && pstate.prefs.environment !== null) {
        await savePrefs({ ...pstate.prefs, environment: null });
      }
    }
    renderEnvironments();
    renderEnvPicker();
    await loadActiveEnvironment();
  }

  /** The active environment's values, for the placeholders. Never merged into what is sent. */
  async function loadActiveEnvironment() {
    state.envValues = {};
    if (state.environmentId !== null) {
      const r = await api('GET', envUrl(state.environmentId));
      if (r.status === 200) state.envValues = r.body.environment.values || {};
    }
    renderVars(state.variables);
  }

  function renderEnvPicker() {
    const pick = $('envPick');
    clear(pick);
    pick.append(new Option('no environment', ''));
    for (const e of state.environments || []) pick.append(new Option(e.name, e.id));
    pick.value = state.environmentId === null ? '' : state.environmentId;
    pick.disabled = state.environments === null;
  }

  $('envPick').addEventListener('change', async (e) => {
    state.environmentId = e.target.value === '' ? null : e.target.value;
    if (pstate.prefs) await savePrefs({ ...pstate.prefs, environment: state.environmentId });
    await loadActiveEnvironment();
    // A different environment can mean a different namespace, and what this cluster lets you do
    // is answered per namespace, so the question is asked again rather than answered from before.
    refreshCapabilities();
  });

  function renderEnvironments() {
    const box = $('environmentTree');
    clear(box);
    if (state.environments === null) {
      box.append(el('p', 'hint', 'This service was started without an environment directory.'));
      return;
    }
    if (state.environments.length === 0) {
      box.append(el('p', 'hint', 'No environments yet. One holds the values the {{name}} in a request resolve to.'));
    }
    for (const e of state.environments) box.append(environmentGroup(e));
  }

  function environmentGroup(summary) {
    const group = el('div', 'group');
    const row = el('div', 'row collhead');
    const open = state.envExpanded.has(summary.id);
    const arrow = el('button', 'icon', open ? '▾' : '▸');
    arrow.title = summary.variables.length + ' variable(s): ' + (summary.variables.join(', ') || 'none');
    arrow.addEventListener('click', () => toggleEnvironment(summary.id));
    const name = el('input', 'collname');
    name.value = summary.name;
    name.spellcheck = false;
    commitOn(name, async (value) => {
      const file = await openEnvironmentFile(summary.id);
      if (file && value !== '') await saveEnvironment(summary.id, { ...file.environment, name: value }, 'the new name');
    });
    const del = el('button', 'icon rm', '×');
    del.title = 'Delete this environment file';
    del.addEventListener('click', () => removeEnvironment(summary));
    row.append(arrow, name, del);
    group.append(row);
    if (open) group.append(valuesOf(summary.id));
    return group;
  }

  async function openEnvironmentFile(id, force) {
    if (state.envOpen[id] && !force) return state.envOpen[id];
    const r = await api('GET', envUrl(id));
    if (r.status !== 200) {
      banner($('environmentNote'), 'err', 'this environment could not be read', whyFailed(r));
      return null;
    }
    state.envOpen[id] = { rev: r.body.rev, environment: r.body.environment };
    return state.envOpen[id];
  }

  /**
   * The variable rows.
   *
   * Edited as a LIST of pairs rather than an object, so a half-typed name does not collide with
   * another and a blank row can exist while it is being filled. The list becomes an object on
   * save, and a row with no name is dropped there rather than sent as an empty one.
   */
  function valuesOf(id) {
    const box = el('div', 'objects');
    const file = state.envOpen[id];
    if (!file) { box.append(el('p', 'hint', 'Reading…')); return box; }
    const pairs = Object.entries(file.environment.values);
    const draft = pairs.map(([k, v]) => [k, v]);
    const rows = el('div');
    const paint = () => {
      clear(rows);
      draft.forEach((pair, i) => {
        const row = el('div', 'row varrow');
        const k = el('input', 'varname');
        k.value = pair[0];
        k.placeholder = 'name';
        k.spellcheck = false;
        k.addEventListener('input', () => { draft[i][0] = k.value.trim(); });
        const v = el('input', 'varvalue');
        v.value = pair[1];
        v.placeholder = 'value';
        v.spellcheck = false;
        v.addEventListener('input', () => { draft[i][1] = v.value; });
        const del = el('button', 'icon rm', '×');
        del.addEventListener('click', () => { draft.splice(i, 1); paint(); });
        row.append(k, v, del);
        rows.append(row);
      });
    };
    paint();
    box.append(rows);
    const bar = el('div', 'row clusterbar');
    const add = el('button', null, 'Add a variable');
    add.addEventListener('click', () => { draft.push(['', '']); paint(); });
    const save = el('button', null, 'Save');
    save.addEventListener('click', async () => {
      const values = {};
      for (const [k, v] of draft) if (k !== '') values[k] = v;
      const ok = await saveEnvironment(id, { ...file.environment, values }, 'these values');
      if (ok && state.environmentId === id) await loadActiveEnvironment();
    });
    bar.append(add, save);
    box.append(bar);
    return box;
  }

  async function saveEnvironment(id, environment, what) {
    const known = state.envOpen[id] || (state.environments || []).find((e) => e.id === id);
    const r = await api('PUT', envUrl(id), { rev: known ? known.rev : '', environment });
    if (r.status === 409) {
      await openEnvironmentFile(id, true);
      await loadEnvironments();
      // After the reload: see the same branch in `saveCollection`.
      banner($('environmentNote'), 'err', 'this environment changed on disk',
        'it has been re-read, so ' + what + ' was not saved. Make the change again.');
      return false;
    }
    if (r.status !== 200) {
      banner($('environmentNote'), 'err', what + ' was not saved', whyFailed(r));
      return false;
    }
    $('environmentNote').hidden = true;
    await openEnvironmentFile(id, true);
    await loadEnvironments();
    return true;
  }

  async function toggleEnvironment(id) {
    if (state.envExpanded.has(id)) state.envExpanded.delete(id);
    else { state.envExpanded.add(id); await openEnvironmentFile(id); }
    renderEnvironments();
  }

  async function removeEnvironment(summary) {
    if (!confirm('Delete the environment "' + summary.name + '"? Its file is removed from disk.')) return;
    const r = await api('DELETE', envUrl(summary.id));
    if (r.status !== 200) {
      banner($('environmentNote'), 'err', 'this environment was not deleted', whyFailed(r));
      return;
    }
    delete state.envOpen[summary.id];
    state.envExpanded.delete(summary.id);
    await loadEnvironments();
  }

  $('newEnvironment').addEventListener('click', async () => {
    const r = await api('POST', '/v1/environments', { name: 'Environment ' + new Date().toISOString().slice(0, 10) });
    if (r.status !== 201) {
      banner($('environmentNote'), 'err', 'the environment could not be created', whyFailed(r));
      return;
    }
    state.envExpanded.add(r.body.id);
    await loadEnvironments();
  });
  /**
   * Re-read every environment file, open rows included. As `reopenCollections` does it, and for the
   * same reason.
   */
  async function reopenEnvironments() {
    for (const id of Object.keys(state.envOpen)) if (!state.envExpanded.has(id)) delete state.envOpen[id];
    await loadEnvironments();
    for (const id of [...state.envExpanded]) await openEnvironmentFile(id, true);
    renderEnvironments();
  }

  /**
    Put a manifest in the editor. `collectionId` is where Save writes it back to; without one the
    editor holds a document that came from nowhere and Save is off, which is the case for a
    manifest opened straight off an ingest before it was filed.
  */
  async function openManifest(item, collectionId) {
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
  async function fill(tab, text) {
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

  /* ------------------------------------------------------------------ the cluster browser */

  /*
    What this cluster is running, as a collection you can fill from it.

    Three steps, and the split is the point: the TYPES come from capability discovery, which the
    page has already paid for; the NAMES are `-o name`, kilobytes; the OBJECTS themselves are
    megabytes and are fetched only for what somebody ticked. Nothing here decides what may be
    read -- the engine filters the types to the ones RBAC permits and the gate will read, and
    every one of these requests is a kubectl command that goes through the gate like any other.
  */

  const clusterUrl = (what) => '/v1/targets/' + encodeURIComponent(state.targetId) + '/' + what;

  /**
   * Where the rail browses: the cluster tab's own field if it names a namespace -- literal, no
   * `{{variable}}` -- else whatever the command bar resolves to. See `loadInventory`.
   */
  function browseScope() {
    const raw = $('fBrowseNamespace').value.trim();
    return raw || namespaceToAsk();
  }

  async function loadInventory(types) {
    if (state.targetId === null) {
      banner($('clusterNote'), '', 'no cluster selected', 'pick one under Clusters, above');
      return null;
    }
    const need = signInNeeded(state.targetId);
    if (need) {
      banner($('clusterNote'), '', 'nothing to browse yet', 'allow the sign-in first: this cluster needs ' + need.command);
      return null;
    }
    // Where the rail browses, in order: the cluster tab's own field if it names one (literal, no
    // `{{variable}}`), else the command bar's field (which reads a `{{variable}}` through the
    // active environment -- see `namespaceToAsk`), else nothing, and the engine answers with the
    // target's own namespace. The engine revalidates whatever it is sent.
    const ns = browseScope();
    const where = ns ? { namespace: ns } : {};
    const r = await api('POST', clusterUrl('inventory'), { ...where, ...(types ? { types } : {}) });
    if (r.status !== 200) {
      const why = (r.body && r.body.reason) || 'the service answered ' + r.status;
      banner($('clusterNote'), 'err', 'this cluster could not be browsed', why);
      return null;
    }
    if (r.body.notes.length > 0) banner($('clusterNote'), '', 'about this cluster', r.body.notes.join(' · '));
    else $('clusterNote').hidden = true;
    return r.body;
  }

  /** The last read of what there is. Leaving the namespace field starts one, so a click in the list waits for it. */
  let browsing = Promise.resolve();
  let reads = 0;
  const browseCluster = () => (browsing = readInventory());

  async function readInventory() {
    const asked = state.targetId;
    const mine = ++reads;
    const got = await loadInventory();
    if (!got || asked !== state.targetId || mine !== reads) return;
    state.inventory = got;
    state.picked = new Map();
    renderInventory();
    if (got.types.length === 0 && got.notes.length === 0) {
      banner($('clusterNote'), '', 'nothing to browse here', 'your account may not list anything in the namespace ' + got.namespace + '. Type one it can use above');
    }
  }

  /**
   * The one place a picked object becomes the key `state.picked` holds and the value ingest sends.
   * The individual tick, the group button and the global button all go through here, so the three
   * paths cannot drift into three spellings of the same object.
   */
  function pickedEntry(type, o) {
    const spelled = type.group ? type.name + '.' + type.group : type.name;
    return {
      key: (o.group ? o.resource + '.' + o.group : o.resource) + '/' + o.namespace + '/' + o.name,
      value: { resource: spelled, name: o.name, ...(o.namespace ? { namespace: o.namespace } : {}) },
    };
  }

  function renderInventory() {
    const box = $('clusterTypes');
    clear(box);
    updatePicked();
    if (!state.inventory) return;
    // Not a type the cluster has: Helm keeps its releases in Secrets.
    const releases = el('button', 'node', 'Helm releases');
    releases.title = 'List what Helm installed';
    releases.addEventListener('click', () => {
      const namespace = $('fBrowseNamespace').value.trim();
      runOnRow({ targetId: state.targetId }, {
        verb: 'helm list', flags: namespace ? [] : [{ name: '--all-namespaces', enabled: true }], ...(namespace && { namespace }),
      });
    });
    box.append(releases);
    for (const t of state.inventory.types) {
      const group = el('div', 'group');
      group.type = t;
      // A header cannot hold a button inside a button, so the row holds both controls as siblings.
      const headRow = el('div', 'group-head');
      const head = el('button', 'node');
      head.append(el('span', null, '▸ ' + t.name));
      if (!t.ingestable) {
        // The reason, not a hidden row: a type left out silently reads as "this cluster has none".
        head.append(el('span', 'withheld', 'withheld'));
        head.disabled = true;
      }
      head.title = t.reason;
      head.addEventListener('click', async () => expandType(await asDrawnNow(t)));
      const all = el('button', 'mini');
      all.textContent = 'Select all';
      all.title = 'select or unselect every name in this group';
      all.disabled = !t.ingestable;
      all.addEventListener('click', async (e) => {
        e.stopPropagation();
        selectAllGroup(await asDrawnNow(t));
      });
      headRow.append(head, all);
      group.append(headRow);
      box.append(group);
    }
  }

  /** The row of a type once the list has been read. It is gone if that was for a namespace without it. */
  async function asDrawnNow(type) {
    await browsing;
    return [...$('clusterTypes').children].find((g) => g.type && g.type.name === type.name && g.type.group === type.group);
  }

  async function expandType(group) {
    if (!group) return;
    const { type } = group;
    const head = group.querySelector('.group-head .node');
    const already = group.querySelector('.objects');
    if (already) { already.remove(); head.firstChild.textContent = '▸ ' + type.name; return; }
    head.firstChild.textContent = '▾ ' + type.name;
    const spelled = type.group ? type.name + '.' + type.group : type.name;
    const got = await loadInventory([spelled]);
    if (!got) return;
    const list = el('div', 'objects');
    if (got.objects.length === 0) list.append(el('p', 'hint', 'No ' + type.name + ' here.'));
    for (const o of got.objects) {
      const row = el('label', 'node leaf pick');
      const tick = el('input');
      tick.type = 'checkbox';
      row.obj = o;
      const { key, value } = pickedEntry(type, o);
      tick.checked = state.picked.has(key);
      tick.addEventListener('change', () => {
        if (tick.checked) state.picked.set(key, value);
        else state.picked.delete(key);
        updatePicked();
      });
      row.append(tick);
      row.append(el('span', null, o.name));
      if (o.namespace) row.append(el('span', 'kind', o.namespace));
      list.append(row);
    }
    group.append(list);
  }

  async function selectAllGroup(group) {
    if (!group) return;
    const { type } = group;
    if (!group.querySelector('.objects')) await expandType(group);
    const rows = [...group.querySelectorAll('.objects .pick')];
    const allChecked = rows.every((row) => row.querySelector('input').checked);
    for (const row of rows) {
      const tick = row.querySelector('input');
      tick.checked = !allChecked;
      const { key, value } = pickedEntry(type, row.obj);
      if (tick.checked) state.picked.set(key, value);
      else state.picked.delete(key);
    }
    updatePicked();
  }

  /** Every name currently rendered, in the groups the browse has expanded. */
  function loadedRows() {
    const rows = [];
    for (const group of $('clusterTypes').children) {
      const list = group.querySelector('.objects');
      if (!list) continue;
      rows.push(...list.querySelectorAll('.pick'));
    }
    return rows;
  }

  function allLoadedPicked() {
    const rows = loadedRows().filter((row) => !row.obj.made);
    if (rows.length === 0) return false;
    return rows.every((row) => {
      const group = row.closest('.group');
      return state.picked.has(pickedEntry(group.type, row.obj).key);
    });
  }

  /**
   * Everything somebody made. What the cluster makes itself, such as the pods of a Deployment, comes
   * back by itself, and applying a copy of it only gets in the way. It can still be ticked by hand.
   */
  async function selectAllNames() {
    await browsing;
    if (!state.inventory) return;
    if (allLoadedPicked()) {
      state.picked.clear();
      renderInventory();
      return;
    }
    const groups = [...$('clusterTypes').children].filter((group) => group.type.ingestable && !group.type.made);
    await Promise.all(groups.filter((group) => !group.querySelector('.objects')).map(expandType));
    for (const group of groups) {
      for (const row of group.querySelectorAll('.objects .pick')) {
        if (row.obj.made) continue;
        row.querySelector('input').checked = true;
        const { key, value } = pickedEntry(group.type, row.obj);
        state.picked.set(key, value);
      }
    }
    updatePicked('without what the cluster makes itself, such as pods');
  }

  function updatePicked(about = '') {
    $('ingestCount').textContent = String(state.picked.size);
    $('ingestSelected').disabled = state.picked.size === 0;
    const limit = pstate.prefs && typeof pstate.prefs.ingestLimitEffective === 'number' ? pstate.prefs.ingestLimitEffective : null;
    // Not before anything is ticked: a number with nothing beside it says nothing.
    const room = limit === null || state.picked.size === 0 ? ''
      : state.picked.size > limit ? `${String(state.picked.size - limit)} will be left out: the ingest limit is ${String(limit)}` : `limit ${String(limit)}`;
    const hint = $('ingestLimitHint');
    hint.textContent = [about, room].filter(Boolean).join(' · ');
    hint.hidden = hint.textContent === '';
    const all = $('selectAllBtn');
    all.textContent = allLoadedPicked() ? 'Untick all' : 'Select all';
    all.disabled = !state.inventory;
  }

  /**
   * Pull what was ticked and land it as a collection.
   *
   * The objects come back already stripped of what the cluster put on them -- `status`, `uid`,
   * `resourceVersion`, `creationTimestamp`, `managedFields` -- because that is part of the ingest
   * and not something to do afterwards. Formatting is NOT applied: it is a group in the Enhance
   * panel and it starts off, which is what the design asks for.
   */
  async function ingestPicked() {
    if (state.picked.size === 0 || state.targetId === null) return;
    const btn = $('ingestSelected');
    const types = state.inventory ? state.inventory.types : [];
    updatePicked('reading ' + (state.picked.size === 1 ? 'it' : String(state.picked.size) + ' objects') + ' from the cluster…');
    btn.disabled = true;
    try {
      const r = await api('POST', clusterUrl('ingest'), { objects: [...state.picked.values()] });
      if (r.status !== 200) {
        const why = (r.body && r.body.reason) || 'the service answered ' + r.status;
        banner($('clusterNote'), 'err', 'these objects could not be ingested', why);
        return;
      }
      const about = (box) => { if (r.body.notes.length > 0) banner(box, '', 'about this ingest', r.body.notes.join(' · ')); };
      $('clusterNote').hidden = true;
      if (r.body.items.length === 0) { about($('clusterNote')); return; }
      /*
        Straight to a file. The whole collection goes in one POST rather than being created and
        then replaced, so what the cluster answered is on disk before the editor opens. Each item
        goes in a folder for its namespace and, in that, one for its type, called what Browse
        calls it.
      */
      const typeOf = (i) => {
        const group = i.apiVersion.includes('/') ? i.apiVersion.split('/')[0] : '';
        const type = types.find((t) => t.kind === i.kind && t.group === group);
        return type ? type.name : i.kind;
      };
      const collection = {
        schema: 1,
        name: r.body.name,
        source: r.body.source,
        items: r.body.items.map((i) => ({
          type: 'manifest',
          id: i.id,
          name: i.name,
          folder: (i.namespace || 'cluster-wide') + '/' + typeOf(i),
          apiVersion: i.apiVersion,
          kind: i.kind,
          namespace: i.namespace,
          applied: i.applied,
          reformatted: i.reformatted,
          notes: i.notes,
          text: i.text,
        })),
      };
      const saved = await api('POST', '/v1/collections', { collection });
      state.picked = new Map();
      renderInventory();
      if (saved.status === 201) {
        state.expanded.add(saved.body.id);
        // The page the new collection is ON, not whichever page the rail was showing: the rail
        // reads a window of the directory and a create is invisible outside its own window.
        await showCollection(saved.body.id);
        /*
          Read the file too. `state.expanded` only says the row is open; the items come from
          `state.open`, which `openCollectionFile` fills and which only `toggleCollection` used to
          populate. Marking it expanded without reading it left the new collection showing
          "Reading…" for as long as the page stayed up -- the one collection whose contents the
          user had just watched arrive.
        */
        await openCollectionFile(saved.body.id);
        renderCollections();
        showRail('collections');
        about($('collectionNote'));
      } else {
        // Said out loud, because the editor is about to open the manifest either way and a
        // collection the user believes is saved and is not is the worst of the three outcomes.
        banner($('clusterNote'), 'err', 'these objects were pulled but not saved', whyFailed(saved));
      }
      // With the collection it was just filed under, so Save works straight away. The ingest
      // response and the stored item share an id, which is what makes this the same item.
      openManifest(r.body.items[0], saved.status === 201 ? saved.body.id : undefined);
    } finally {
      updatePicked();
    }
  }

  // Through the arrow above the list, which turns while it is being read.
  $('clusterRefresh').addEventListener('click', () => $('refreshRail').click());
  $('fBrowseNamespace').addEventListener('change', () => $('refreshRail').click());
  $('selectAllBtn').addEventListener('click', () => selectAllNames());
  $('ingestSelected').addEventListener('click', () => ingestPicked());

  /* ------------------------------------------------------------------ history */

  /**
   * Every field of an entry is untrusted (it is command text from a file on disk): it reaches the
   * DOM through textContent and `title` only. Clicking loads the stored command into the bar; it
   * does not run it.
   */
  /** Show the "this request only" box when a saved request is in the bar, and reload the list. */
  function renderRequestScope() {
    const scope = $('historyScope');
    scope.hidden = state.tab.request === null;
    if (state.tab.request === null) $('historyThisRequest').checked = false;
    if (!$('history').hidden) loadHistory();
  }

  $('historyThisRequest').addEventListener('change', () => loadHistory());

  /** A time today, a date and a time before that. */
  function when(at) {
    const d = new Date(at);
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return time;
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
  }

  /** '' for a run that worked, `failed`, or the words for one that was ended from outside. */
  function howItEnded(run) {
    if (run.cancelled) return 'stopped';
    if (run.stream && run.stream.reason !== 'completed') return ENDED[run.stream.reason] || run.stream.reason;
    if (run.timedOut) return 'gave up waiting';
    if (run.nothingArrived) return 'nothing copied';
    return (run.tests ? testCount(run).failed === 0 : run.exitCode === 0) ? '' : 'failed';
  }

  /** From a run, which has each answer, or its line in History, which has the numbers. */
  const testCount = ({ tests }) => (Array.isArray(tests)
    ? { passed: tests.filter((t) => t.ok).length, failed: tests.filter((t) => !t.ok).length } : tests);

  /** `1 of 3 tests failed`, `3 tests passed`, or '' for a run that had none. */
  function testsSaid(run) {
    if (!run.tests) return '';
    const { passed, failed } = testCount(run);
    const all = passed + failed;
    const tests = all === 1 ? ' test ' : ' tests ';
    return failed > 0 ? failed + ' of ' + all + tests + 'failed' : all + tests + 'passed';
  }

  /** The list as it was last answered, to tell whether there is anything new in it. */
  let historyShown = '';

  async function loadHistory(onlyIfNew) {
    const box = $('historyList');
    const only = state.tab.request !== null && $('historyThisRequest').checked;
    const url = '/v1/runs?limit=100' + (only
      ? '&collection=' + encodeURIComponent(state.tab.request.collectionId)
        + '&request=' + encodeURIComponent(state.tab.request.requestId)
      : '');
    const r = await api('GET', url);
    const answer = JSON.stringify(r.body);
    if (onlyIfNew && answer === historyShown) return;
    historyShown = answer;
    clear(box);
    if (r.status !== 200) {
      box.append(el('p', 'hint', r.status === 503 ? 'History is not enabled on this service.' : 'History: the service answered ' + r.status));
      return;
    }
    const runs = r.body.runs || [];
    if (runs.length === 0) {
      box.append(el('p', 'hint', only
        ? 'This request has not been run yet.'
        : 'Nothing yet. Send a command and it appears here.'));
    }
    for (const run of runs) {
      const b = el('button', 'node hist');
      const how = howItEnded(run);
      const mark = how === '' ? ['hist-ok', '●'] : how === 'failed' ? ['hist-bad', '✕'] : ['hist-off', '■'];
      b.append(el('span', mark[0], mark[1]));
      b.append(el('span', 'hist-cmd', run.command.replace(/^kubectl\s+/, '')));
      // The port a forward bound, out of the listing's own summary: the stream block travels in
      // it, so the row still says it a day later. No line, no field, and no claim.
      const forwards = (run.stream && run.stream.forwards) || [];
      b.append(el('span', 'hist-meta', [
        targetName(run.targetId), when(run.at), how === 'failed' ? 'exit ' + String(run.exitCode) : how,
        testsSaid(run),
        forwards.length > 0 ? 'forwarded ' + forwards.map((f) => f.local + ' -> ' + f.remote).join(', ') : '',
        run.origin && run.origin.requestId ? 'saved' : '',
        run.origin && run.origin.assistant ? 'by an assistant' : '',
      ].filter(Boolean).join(' · ')));
      b.title = run.command + '\n' + run.targetId + ' · exit ' + String(run.exitCode) + ' · ' + run.durationMs + ' ms · ' + run.at
        + (run.origin && run.origin.environmentId ? '\nenvironment ' + run.origin.environmentId : '');
      b.addEventListener('click', () => openRun(run));
      box.append(b);
    }
  }

  /** One run as it was: its command back in the bar, and what it printed below. Runs nothing. */
  async function openRun(run) {
    // With its cluster, or the same words would run somewhere else than the row says.
    const known = state.targets.some((t) => t.id === run.targetId);
    const tab = openTab({ text: run.command, ...(known && { targetId: run.targetId }) });
    const res = blank(run.command, run.targetId, tab);
    const r = await api('GET', '/v1/runs/' + encodeURIComponent(run.id));
    if (r.status !== 200) { showFailure(r, res); return; }
    if (!known) res.note = ['warn', 'This ran somewhere else', run.targetId + ' is not in your kubeconfig now'];
    showReceipt({ ...r.body, at: run.at }, res);
  }

  /**
   * One re-read for the rail, acting on whichever tab is open.
   *
   * It was a glyph in each pane's own bar. The rail can now be dragged down to 180px, and a bar
   * holding "New collection", "Import" and a refresh glyph does not fit there -- so the control
   * that is not specific to a collection moved up to the rail's heading, which is where the
   * Cluster panel above already keeps its own.
   */
  async function refreshRail() {
    if (!$('collections').hidden) return reopenCollections();
    if (!$('environments').hidden) return reopenEnvironments();
    if (!$('cluster').hidden) return browseCluster();
    if (!$('history').hidden) return loadHistory();
  }
  refreshes($('refreshRail'), refreshRail);
  // An assistant or the CLI adds to these while somebody is looking at that instead. Rows that did
  // not change stay: the click that brought this window back may be on one of them.
  window.addEventListener('focus', () => {
    if (!$('history').hidden) loadHistory(true);
    loadCollections(true);
  });

  function showRail(which) {
    for (const t of document.querySelectorAll('.railtab')) t.classList.toggle('on', t.dataset.rail === which);
    $('collections').hidden = which !== 'collections';
    $('environments').hidden = which !== 'environments';
    $('cluster').hidden = which !== 'cluster';
    $('history').hidden = which !== 'history';
    if (which === 'history') loadHistory();
    if (which === 'cluster' && !state.inventory && state.targetId !== null) browseCluster();
  }
  for (const t of document.querySelectorAll('.railtab')) {
    t.addEventListener('click', () => showRail(t.dataset.rail));
  }

  /* ------------------------------------------------------------------ binaries */

  async function loadBinaries() {
    const line = $('binaryLine');
    const r = await api('GET', '/v1/binaries');
    clear(line);
    line.title = 'Open the kubectl preferences';
    if (r.status !== 200) {
      line.append(el('span', 'flag', 'binaries: the service answered ' + r.status));
      return;
    }
    const list = r.body.binaries || [];
    const chosen = list.find((b) => b.path === r.body.selected) || list[0];
    if (!chosen) {
      line.append(el('span', 'flag', 'no kubectl found on ' + (r.body.resolved.path || []).length + ' PATH entries'));
      return;
    }
    const bits = ['kubectl ' + chosen.version, chosen.path,
      chosen.managed ? 'managed · signature ' + (chosen.signature || 'not-recorded') : 'found on PATH, never verified',
      'PATH from ' + r.body.resolved.source];
    if (list.length > 1) bits.push('+' + (list.length - 1) + ' more');
    line.textContent = 'kubectl ' + chosen.version;
    line.title = bits.slice(1).join('\n');
  }

  /* ------------------------------------------------------------------ sending */

  /** `900 ms`, `4.2 s`, `3 min 5 s`. */
  function took(ms) {
    if (ms < 1000) return ms + ' ms';
    if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
    return Math.floor(ms / 60000) + ' min ' + Math.round((ms % 60000) / 1000) + ' s';
  }

  /* ------------------------------------------------------------------ the result on screen */

  /**
   * One command and what came of it. A run writes into the one it started, and `paint` puts the
   * one being looked at on the screen, so output can never land under another command's name.
   *
   *   stdout, stderr   what a stream has printed so far; a finished run's text is in `receipt`
   *   raw              show the receipt's own bytes where something in them was hidden
   *   facts            fills the Receipt tab
   *   note             a line of our own above the output: `[kind, head, detail]`
   *   running          while kubectl is: `{ since, tick, say, note, id }`. `id` stops a run
   *   live             while it streams: `{ id }`, which stops a stream
   *   tests, tested    how its tests went, from the engine, and the tests that were sent
   *   term             the terminal it runs in, for a command that asked for one: see `openTerminal`
   *   tab, filter      the tab it belongs to, and what its filter box holds
   */
  const blank = (command, targetId, tab = state.tab) => ({
    tab, filter: '', command, targetId, at: null, stdout: '', stderr: '', raw: false, receipt: null, facts: null, note: null,
    shape: null, status: { text: '', ok: null }, running: null, live: null, term: null,
    tests: null, tested: [],
  });

  /** Name the command the pane is showing, or about to show. */
  function paintHead(res) {
    $('resultHead').hidden = false;
    const line = $('ranLine');
    clear(line);
    line.append(el('span', 'rancmd', res.command));
    const where = [res.targetId ? 'on ' + targetName(res.targetId) : '', res.at ? when(res.at) : ''].filter(Boolean).join(' · ');
    if (where) line.append(' ', el('span', 'ranon', where));
  }

  /** What one stream of this result says, or '' when it was kept back. */
  function textOf(res, name) {
    const r = res.receipt;
    if (!r) return res[name];
    if (res.raw && r.display) return r.display[name];
    return hiddenIn(r, name).withheld ? '' : r[name];
  }

  const hiddenIn = (receipt, name) => (receipt.redaction && receipt.redaction[name]) || { redacted: [] };

  /**
   * The line above one stream when something in it looked like a credential. The bytes are one
   * press away and are not a mode: the next result starts hidden again.
   */
  function paintHidden(res, name) {
    const node = $(name + 'Note');
    node.hidden = true;
    if (name === 'stdout' && res.note) banner(node, ...res.note);
    if (name === 'stdout' && res.noHelm) {
      const get = el('button', 'send', 'Download Helm');
      get.addEventListener('click', async () => {
        if (!(await getHelm(get, (why) => { res.note = ['err', 'Helm could not be downloaded', why]; if (onScreen(res)) paint(res); }))) return;
        if (onScreen(res) && literal.value === res.command) send();
      });
      node.append(get);
    }
    if (!res.receipt || (res.receipt.stream && name === 'stdout')) return;
    const { withheld, redacted = [] } = hiddenIn(res.receipt, name);
    if (!withheld && redacted.length === 0) return;
    const shown = res.receipt.display;
    if (res.raw) banner(node, '', 'Showing hidden values', 'on your screen only, not stored');
    else {
      banner(node, '', withheld ? 'This output is hidden' : 'Values are hidden here',
        (withheld ? WITHHELD[withheld] || withheld : redacted.map((what) => HIDDEN[what] || what).join(', ')) + (shown ? '' : '; it was not kept'));
    }
    if (!shown) return;
    const b = el('button', 'ghost', res.raw ? 'Hide' : 'Show');
    b.addEventListener('click', () => { res.raw = !res.raw; paint(res); });
    node.append(b);
  }

  const onScreen = (res) => res.tab === state.tab && res === state.tab.result;

  /** The tab that has come to the front, whether or not anything has been run in it. */
  function paintTab() {
    const res = state.tab.result;
    const running = Boolean(res && res.running);
    $('filter').value = res ? res.filter : '';
    if (res) paint(res);
    else {
      for (const id of ['resultHead', 'rows', 'viewer', 'stdout', 'terminal', 'stderrPart', 'stdoutNote', 'stderrNote']) $(id).hidden = true;
      $('nothing').hidden = false;
      $('nothing').textContent = 'Send a command, and what kubectl answers appears here.';
      $('pane-response').classList.remove('running');
      clearReceipt();
      paintStatus('', null);
      paintTestAnswers();
      checkUnstored();
    }
    for (const id of ['rows', 'stdout']) $(id).scrollTop = running ? $(id).scrollHeight : 0;
  }

  function clearReceipt() {
    for (const id of ['rArgv', 'rFacts', 'rRedaction', 'rProvenance', 'rCalls']) clear($(id));
  }

  function paint(res) {
    renderTabs();
    if (!onScreen(res)) return;
    paintHead(res);
    paintStatus();
    $('pane-response').classList.toggle('running', Boolean(res.running));
    paintHidden(res, 'stdout');
    paintHidden(res, 'stderr');
    paintOutput(res);
    paintTestAnswers();
    clearReceipt();
    if (res.facts) res.facts();
    checkUnstored();
  }

  /* What a line of a log starts with when it goes on with the entry above it: a stack trace, or
     JSON over several lines. One space is not enough, because that is how ` INFO` lines up. */
  const GOES_ON = /^(?:\t| {2}|[}\]]|\r?\n)/;

  /** A log in entries, each with the line endings it came with. */
  function entriesIn(text) {
    const entries = [];
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
      if (entries.length > 0 && GOES_ON.test(line)) entries[entries.length - 1] += line;
      else entries.push(line);
    }
    return entries;
  }

  /*
    Where programs write how bad it is: a field in JSON, klog's letter (`E1217 02:54:35.5`), a field
    as `level=error`, a word in capitals before the message, or one in brackets or with a colon. The
    first that is there decides, so an error a message only talks about marks nothing.
  */
  const BEFORE_LEVEL = '^\\s*(?:(?:\\[[^\\]]*\\]|[^\\s\\d]*\\d\\S*)\\s+){0,6}';
  const LEVEL_WORDS = 'ERR|ERROR|FATAL|CRIT|CRITICAL|PANIC|SEVERE|ALERT|EMERG|WARN|WARNING';
  const LEVEL_AT = [
    /"(?:level|lvl|severity)"\s*:\s*"?(\w+)/i,
    /(?:^|\s)([IWEF])\d{4} \d\d:\d\d:\d\d\./,
    /(?:^|\s)(?:level|lvl|severity)="?(\w+)/i,
    new RegExp(BEFORE_LEVEL + '(' + LEVEL_WORDS + ')(?![\\w-])'),
    new RegExp(BEFORE_LEVEL + '(?:[[<(](' + LEVEL_WORDS + ')[\\]>)]|(' + LEVEL_WORDS + '):)', 'i'),
  ];
  function levelOf(entry) {
    for (const at of LEVEL_AT) {
      const m = at.exec(entry);
      if (!m) continue;
      const word = m[1] || m[2];
      // 40, 50 and 60 are what pino and bunyan write.
      return /^(?:w|warn|warning|40)$/i.test(word) ? 'warn'
        : /^(?:e|f|err|error|fatal|crit|critical|panic|severe|alert|emerg|50|60)$/i.test(word) ? 'bad' : '';
    }
    return '';
  }

  /** The log on the screen: its last entry, shown or not, how many it has, and how many the filter lets by. */
  let log = null;

  /**
   * Put more of a log on the screen, and touch only its end. What arrives stops anywhere, so the
   * last entry is taken off and read again with the new text behind it.
   */
  function addToLog(text) {
    const want = $('filter').value.toLowerCase();
    const wanted = (entry) => entry.toLowerCase().includes(want);
    const box = $('stdout').firstElementChild;
    if (log.last !== '') {
      log.all -= 1;
      if (wanted(log.last)) { log.found -= 1; box.lastElementChild.remove(); }
    }
    const entries = entriesIn(log.last + text);
    const rows = document.createDocumentFragment();
    for (const entry of entries.filter(wanted)) rows.append(el('div', ('entry ' + levelOf(entry)).trim(), entry));
    log = { last: entries.at(-1) || '', all: log.all + entries.length, found: log.found + rows.childElementCount };
    box.append(rows);
    $('filterCount').textContent = want === '' ? '' : log.found + ' of ' + log.all;
  }

  const isLog = (res) => res.shape !== null && res.shape.format === 'log';

  /** The output itself, as whichever of the four it is best read as. */
  function paintOutput(res) {
    const text = textOf(res, 'stdout');
    const err = textOf(res, 'stderr');
    const want = $('filter').value.toLowerCase();
    const matching = (all) => (want === '' ? all : all.split('\n').filter((l) => l.toLowerCase().includes(want)).join('\n'));
    const table = !res.running && res.shape && res.shape.format === 'table' ? readTable(text) : null;
    const document_ = !res.running && text !== '' && res.shape && ['json', 'yaml'].includes(res.shape.format);

    log = isLog(res) ? { last: '', all: 0, found: 0 } : null;
    $('stdout').textContent = log ? '' : matching(text);
    if (log) {
      $('stdout').append(el('div', 'entries'));
      addToLog(text);
    }
    $('stdout').classList.toggle('log', log !== null);
    $('wrapChoice').hidden = !log || text === '';
    $('stderr').textContent = err;
    $('rows').hidden = !table;
    $('viewer').hidden = true;
    $('stdout').hidden = text === '' || Boolean(table);
    paintTerminal(res);
    if (table) paintTable(res, table, want); else clear($('rows'));
    if (document_) showDocument(res, text); else if (viewer !== null) viewer.getModel().setValue('');
    $('filter').hidden = Boolean(document_) || res.term !== null;
    $('findIn').hidden = true;
    if (!table && !log) {
      const lines = text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;
      $('filterCount').textContent = want === '' ? '' : matching(text.replace(/\n$/, '')).split('\n').filter(Boolean).length + ' of ' + lines;
    }
    $('stderrPart').hidden = err === '' && $('stderrNote').hidden;
    $('stderrPart').classList.toggle('alone', text === '');

    const nothing = $('nothing');
    nothing.hidden = res.term !== null || text !== '' || !$('stderrPart').hidden || !$('stdoutNote').hidden;
    const streamed = res.receipt && res.receipt.stream;
    nothing.textContent = res.running ? 'Waiting for output…'
      : streamed ? 'This output was shown as it arrived and not kept: ' + streamed.lines + (streamed.lines === 1 ? ' line.' : ' lines.')
        : res.receipt && res.receipt.wrote ? wentInto(res.receipt.wrote) + '.'
        : res.receipt && res.receipt.nothingArrived ? 'kubectl reported no error, but nothing arrived. Is the file there in the container?'
        : res.receipt && res.receipt.exitCode === 0 && /\bkubectl\s+diff\b[^|]*$/.test(res.command) ? 'There are no differences.'
        : res.receipt && (res.receipt.pipe || []).length > 1 ? 'There was no output.'
        : res.receipt || res.facts ? programOf(res.receipt) + ' printed nothing.' : 'Nothing has run.';
  }

  const programOf = (receipt) => (receipt && receipt.pipe && receipt.pipe[0].name === 'helm' ? 'Helm' : 'kubectl');

  const wentInto = (wrote) => wrote.bytes.toLocaleString('en-US') + (wrote.bytes === 1 ? ' byte' : ' bytes') + ' went into ' + wrote.path;

  /**
   * kubectl's own columns, read from where its header puts them, or null when the text does not
   * line up under one. Several blocks, because `get pods,svc` prints a table for each.
   */
  function readTable(text) {
    const blocks = [];
    let block = null;
    // Helm fills its columns up with spaces and then puts a tab.
    for (const line of text.replaceAll('\t', '  ').split('\n')) {
      if (line.trim() === '') { block = null; continue; }
      if (block === null) {
        // Columns are at least two spaces apart; a single space is inside a heading (`LAST SEEN`).
        const columns = [...line.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ name: m[0], at: m.index }));
        if (!columns.every((c) => /^[A-Z]/.test(c.name))) return null;
        block = { columns, rows: [] };
        blocks.push(block);
        continue;
      }
      const { columns } = block;
      if (columns.some((c) => c.at > 0 && c.at <= line.length && line[c.at - 1] !== ' ')) return null;
      block.rows.push(columns.map((c, i) => line.slice(c.at, columns[i + 1] ? columns[i + 1].at : undefined).trim()));
    }
    return blocks.length === 0 ? null : blocks;
  }

  /** How a cell stands out: something that is wrong, something that is not done yet, or a sentence. */
  function lookOf(column, cell, cells) {
    if (column === 'STATUS' || column === 'TYPE') {
      if (/Err|BackOff|Fail|Evicted|OOMKilled|Unknown|NotReady|Invalid|Lost|CannotRun|Deadline/.test(cell)) return 'bad';
      if (cell === 'failed') return 'bad';
      if (/^(pending-|uninstalling|Warning|Pending|Terminating|ContainerCreating|PodInitializing|Init:)|SchedulingDisabled/.test(cell)) return 'warn';
    }
    const [ready, all] = column === 'READY' ? cell.split('/').map(Number) : [];
    if (ready < all && !cells.includes('Completed')) return 'warn';
    return cell.length > 60 ? 'long' : null;
  }

  function paintTable(res, blocks, want) {
    const box = $('rows');
    clear(box);
    let all = 0;
    let shown = 0;
    for (const { columns, rows } of blocks) {
      const table = el('table');
      const head = el('tr');
      for (const c of columns) head.append(el('th', null, c.name));
      const top = el('thead');
      top.append(head);
      const body = el('tbody');
      const nameAt = columns.findIndex((c) => c.name === (res.shape.helm === 'revisions' ? 'REVISION' : 'NAME'));
      const spaceAt = columns.findIndex((c) => c.name === 'NAMESPACE');
      for (const cells of rows) {
        const tr = el('tr');
        cells.forEach((cell, i) => {
          const td = el('td', i === nameAt ? null : lookOf(columns[i].name, cell, cells), i === nameAt ? null : cell);
          if (i === nameAt) td.append(rowName(res, cell, spaceAt === -1 ? res.shape.namespace : cells[spaceAt]));
          tr.append(td);
        });
        all += 1;
        tr.hidden = want !== '' && !cells.some((c) => c.toLowerCase().includes(want));
        if (!tr.hidden) shown += 1;
        body.append(tr);
      }
      table.append(top, body);
      box.append(table);
    }
    $('filterCount').textContent = want === '' ? '' : shown + ' of ' + all;
  }

  /** The kinds `kubectl logs` and `kubectl exec` can find a pod for, in every spelling, so it needs no answer from a cluster. */
  const HAS_PODS = /^(po|pods?|deploy|deployments?|sts|statefulsets?|ds|daemonsets?|rs|replicasets?|jobs?)(\.|$)/;

  /** What the cluster calls this kind, whichever of its spellings was used. */
  function typeNamed(word) {
    const [name, group] = [word.split('.')[0], word.split('.').slice(1).join('.')];
    return state.types.find((t) => (group === '' || t.group === group)
      && (t.name === name || t.singular === name || t.kind.toLowerCase() === name || t.shortNames.includes(name)));
  }

  /** What can be done with a release, with one of its revisions, or with a chart. */
  function helmMenu(res, cell, namespace) {
    const { helm } = res.shape;
    const release = helm === 'releases' ? cell : res.shape.release;
    const of = (verb, more) => ({ verb: 'helm ' + verb, name: release, flags: [], ...(namespace && { namespace }), ...more });
    const at = { flags: [{ name: '--revision', value: cell, enabled: true }] };
    const run = (verb, more) => runOnRow(res, of(verb, more));
    if (helm === 'charts') {
      const chart = (verb) => ({ verb: 'helm ' + verb, kind: cell, flags: [] });
      return [
        ['Its values', () => runOnRow(res, chart('show values'))],
        ['Readme', () => runOnRow(res, chart('show readme'))],
        ['Install…', () => startFromRow(res, chart('install'), fName)],
      ];
    }
    if (helm === 'revisions') {
      return [
        ['Values', () => run('get values', at)],
        ['Manifest', () => run('get manifest', at)],
        ['Roll back to this…', () => run('rollback', { kind: cell })],
      ];
    }
    return [
      ['Status', () => run('status')],
      ['History', () => run('history')],
      ['Values', () => run('get values')],
      ['Manifest', () => run('get manifest')],
      ['Compare with the cluster', async () => {
        const diff = await lineFor({ verb: 'diff', flags: [{ name: '-f', value: '-', enabled: true }], ...(namespace && { namespace }) });
        if (diff !== null) runOnRow(res, of('get manifest'), ' | ' + diff);
      }],
      ['Upgrade…', () => startFromRow(res, of('upgrade'), fKind)],
      ['Uninstall…', () => run('uninstall'), 'rm'],
    ];
  }

  /** An object's name, and what can be done to it. */
  function rowName(res, cell, namespace) {
    if (res.shape.helm) {
      const named = el('button', 'rowname', cell);
      named.setAttribute('aria-haspopup', 'menu');
      named.addEventListener('click', (e) => { e.stopPropagation(); openMenu(named, helmMenu(res, cell, namespace)); });
      return named;
    }
    const slash = cell.indexOf('/');
    const kind = slash === -1 ? res.shape.kind : cell.slice(0, slash);
    const name = cell.slice(slash + 1);
    const button = el('button', 'rowname', cell);
    if (!kind) { button.disabled = true; return button; }
    const act = (verb, flags, rest) => runOnRow(res, { verb, kind, name, namespace, flags: flags || [] }, rest);
    button.setAttribute('aria-haspopup', 'menu');
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      openMenu(button, [
        ['Describe', () => act('describe')],
        ...(HAS_PODS.test(kind) ? [
          ['Logs', () => act('logs')],
          ['Shell', () => act('exec', ['-i', '-t'].map((flag) => ({ name: flag, enabled: true })), ' -- sh')],
        ] : []),
        ['YAML', () => act('get', [{ name: '-o', value: 'yaml', enabled: true }])],
        ['Edit', () => act('edit')],
        ['Clean copy', () => copyRow(res, kind, name, namespace)],
        ['Delete…', () => act('delete'), 'rm'],
      ]);
    });
    return button;
  }

  /** These fields as a command line, or null after saying why not. */
  async function lineFor(structured) {
    const r = await api('POST', '/v1/command', { structured });
    if (r.status === 200) return r.body.text;
    setStatus('that could not be built: ' + whyFailed(r), false);
    return null;
  }

  /** Put the command for one row in the bar, on the cluster the row came from, and send it. */
  async function runOnRow(res, structured, rest = '') {
    const text = await lineFor(structured);
    if (text === null) return;
    openTab({ text: text + rest, targetId: res.targetId });
    send();
  }

  /** The same for one that still needs something, which is typed in this field. */
  async function startFromRow(res, structured, field) {
    const text = await lineFor(structured);
    if (text === null) return;
    openTab({ text, targetId: res.targetId });
    await settle();
    field.focus();
  }

  /** One object into the editor, cleaned the way an ingest cleans it. In no file until it is saved. */
  async function copyRow(res, kind, name, namespace) {
    if (res.targetId !== state.targetId) selectTarget(res.targetId);
    if (!typeNamed(kind)) await askCapabilities('');
    const type = typeNamed(kind);
    if (!type) { setStatus('that could not be opened: this cluster did not say what ' + kind + ' is', false); return; }
    const r = await api('POST', '/v1/targets/' + encodeURIComponent(res.targetId) + '/ingest', {
      objects: [{ resource: type.name, group: type.group, name, ...(namespace && { namespace }) }],
    });
    const item = r.status === 200 ? r.body.items[0] : undefined;
    if (!item) {
      setStatus('that could not be opened: ' + (r.status === 200 ? r.body.notes.join(' · ') : whyFailed(r)), false);
      return;
    }
    openManifest(item);
  }

  /** The read-only Monaco a document is shown in, made when the first one arrives. */
  let viewer = null;

  /** JSON or YAML in colour. The text is already up as it is, and stays up if this fails. */
  async function showDocument(res, text) {
    try { await loadMonaco(); } catch { return; }
    if (!onScreen(res) || textOf(res, 'stdout') !== text) return;
    $('viewer').hidden = false;
    $('stdout').hidden = true;
    $('findIn').hidden = false;
    if (viewer === null) {
      viewer = window.monaco.editor.create($('viewer'), {
        readOnly: true, language: 'yaml', theme: monacoTheme(), automaticLayout: true, minimap: { enabled: false },
        scrollBeyondLastLine: false, fontSize: 12.5, links: false, wordBasedSuggestions: 'off',
      });
    }
    viewer.getModel().setValue(text);
  }

  $('filter').addEventListener('input', () => {
    const res = state.tab.result;
    if (!res) return;
    res.filter = $('filter').value;
    paintOutput(res);
  });
  $('findIn').addEventListener('click', () => { viewer.focus(); viewer.getAction('actions.find').run(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'f' || !(e.metaKey || e.ctrlKey) || $('pane-response').hidden || !state.tab.result) return;
    if (e.target.closest && e.target.closest('.monaco-editor')) return; // it has its own
    e.preventDefault();
    if ($('filter').hidden) $('findIn').click();
    else { $('filter').focus(); $('filter').select(); }
  });

  /** Make a button copy what `read` answers, and say that it did. */
  function copies(button, read) {
    button.addEventListener('click', () => {
      // Through a selection and not `navigator.clipboard`, which asks for a permission that the
      // desktop window grants to nobody.
      const held = el('textarea');
      held.value = read();
      // Beside the button: an open dialog lets nothing outside it be selected.
      button.after(held);
      held.select();
      const ok = document.execCommand('copy');
      held.remove();
      button.textContent = ok ? 'Copied' : 'Not copied';
      setTimeout(() => { button.textContent = 'Copy'; }, 1500);
    });
  }

  const applyWrap = () => $('stdout').classList.toggle('oneline', !$('wrapLogs').checked);
  $('wrapLogs').addEventListener('change', () => {
    applyWrap();
    if (pstate.prefs) savePrefs({ ...pstate.prefs, wrapLogs: $('wrapLogs').checked });
  });

  copies($('copyOut'), () => (state.tab.result.term ? screenOf(state.tab.result.term)
    : textOf(state.tab.result, 'stdout') || textOf(state.tab.result, 'stderr')));

  /** Make this its tab's result, and turn that tab to it. */
  function show(res) {
    if (res.tab.result !== res) shutTerminal(res.tab.result);
    res.tab.result = res;
    // Somebody who sent it from its tests is waiting for what they say.
    if (res.tab.pane !== 'tests') res.tab.pane = 'response';
    if (res.tab === state.tab) { showTab(res.tab.pane); paintTab(); }
    renderTabs();
  }

  /**
   * A command has gone out: take the last result away, name this one, and start the clock.
   *
   * The old output used to stay until the new arrived, so for as long as a slow command ran the
   * page showed one command's result under another's name.
   */
  function beginRun(doing) {
    const res = blank(literal.value, state.targetId);
    const since = performance.now();
    const run = { since, id: null, note: null };
    run.say = () => {
      const s = Math.floor((performance.now() - since) / 1000);
      setStatus((run.note || doing) + (s > 0 ? ' ' + s + ' s' : '…'), null, res);
      run.note = null;
    };
    run.tick = setInterval(run.say, 1000);
    res.running = run;
    run.say();
    show(res);
    // Not for the first moment: most commands are back before anyone could have pressed it, and a
    // button that flashes past on every Send is worse than none.
    setTimeout(() => { if (onScreen(res)) paintStatus(); }, 400);
    return res;
  }

  function endRun(res) {
    if (!res.running) return;
    clearInterval(res.running.tick);
    res.running = null;
    res.live = null;
    $('stopFollow').disabled = false;
    paint(res);
  }

  const originOf = (tab) => ({ collectionId: tab.request.collectionId, requestId: tab.request.requestId });

  /** `reveal` after a yes to showing it: the question was about what would be hidden here. */
  const send = async (approval, reveal = false) => {
    const { tab } = state;
    await settle();
    if (tab !== state.tab) return;
    const last = tab.result;
    if (last && last.running) {
      last.running.note = 'still running: stop it first, or wait.';
      last.running.say();
      return;
    }
    if (literal.value.trim() === '') { literal.focus(); return; }
    // A browser has six connections for one address. Each of these holds one, and so does `listen`.
    const busy = state.tabs.filter(isRunning).length;
    if (busy >= 4 && !/ Electron\//.test(navigator.userAgent)) {
      setStatus(busy + ' commands are running, and a browser has no room for more. Stop one first.', false);
      return;
    }
    if (checkUnstored()) return;
    if (state.targetId === null && state.targets.length > 0) {
      setStatus('pick a cluster to send this to', false);
      $('targetPick').focus();
      return;
    }
    let manifest = null;
    if (state.manifest) {
      await openEditor();
      if (tab !== state.tab || !tab.model) return;
      manifest = tab.model.getValue();
    }
    // Which transport, from the engine's own answer about this text. Decided here, once, so that
    // everything below it is about one route or the other and never about both.
    if (state.streams || state.terminal) return startFollow(approval, manifest);
    const res = beginRun('running');
    const mayChange = approval !== undefined && !state.endless;
    const runId = crypto.randomUUID();
    res.running.id = runId;
    const body = { text: literal.value, vars: state.tab.vars, runId };
    if (state.targetId !== null) body.targetId = state.targetId;
    // The environment's ID, never its values: the engine merges them under `vars` just before
    // interpolation, which is the one place a variable is checked for what it may become.
    if (state.environmentId !== null) body.environment = state.environmentId;
    // Which saved request this is, so the run is findable from the collection. Nothing of the run
    // is written back into the collection file.
    if (tab.request !== null) body.origin = originOf(tab);
    addTests(body, res);
    if (manifest !== null) body.manifest = manifest;
    if (approval) body.approval = approval;
    const r = await api('POST', state.dispatched === 'edit' ? '/v1/edit' : '/v1/run', body);
    endRun(res);

    if (r.status === 200) {
      if (r.body.cancelled && mayChange) res.note = notUndone(r.body);
      res.raw = reveal;
      showReceipt(r.body, res);
      heardOfSignIn(res.targetId, r.body);
      if (r.body.editing) openLive(r.body);
      loadHistory();
      const need = tab === state.tab && signInNeeded(state.targetId);
      if (r.body.exitCode !== 0 && need && need.resolved !== undefined) askSignIn(need, () => send());
      /*
       * A command that ran may have changed what the cluster serves or what this user may do --
       * a CRD applied, a RoleBinding bound. The ENGINE already drops its own cached answer for
       * anything the gate did not call a plain read; this drops the page's copy of it, which is
       * only a debounce cache, so the next look asks again. Dropped unconditionally here rather
       * than mirroring the gate's decision in this file: there must not be a second opinion
       * about what counts as a read, and re-asking costs four requests the engine may well
       * answer from its own cache.
       */
      state.caps = {};
      refreshCapabilities();
      return;
    }
    if (r.status === 409) { openConfirm(r.body, 'run', tab, body); return; }
    showFailure(r, res);
  };
  $('send').addEventListener('click', () => send());

  /** One line about a result, or about the page when there is none to be about. */
  function setStatus(text, ok, res) {
    const at = res || state.tab.result;
    if (at) at.status = { text, ok };
    if (!at || onScreen(at)) paintStatus(text, ok);
  }

  function paintStatus(text, ok) {
    const res = state.tab.result;
    const say = res ? res.status : { text, ok };
    const s = $('runStatus');
    clear(s);
    s.append(el('span', say.ok === null ? '' : say.ok ? 'good' : 'bad', say.text));
    $('stopFollow').hidden = !(res && res.running && performance.now() - res.running.since >= 400);
  }

  function showFailure(r, into) {
    const res = into || blank(literal.value, state.targetId);
    const b = r.body || {};
    const reason = b.reason || b.error || ('the service answered ' + r.status);
    res.note = ['err', labelFor(r.status, b.error), reason];
    res.noHelm = b.error === 'no-helm';
    if (res.noHelm) res.note = ['', labelFor(r.status, b.error), 'the app can get it from get.helm.sh'];
    res.status = {
      text: b.error === 'cancelled' ? 'stopped before it started'
        : b.error === 'unfilled' ? 'fill in ' + b.names.map((n) => '{{' + n + '}}').join(', ') : 'not run',
      ok: false,
    };
    // The reason is a line above the output, except for a test that is not finished: see `paintTestAnswers`.
    res.tab.pane = b.error === 'bad-test' ? 'tests' : 'response';
    res.facts = () => {
      for (const w of b.argv || []) $('rArgv').append(el('span', 'word', w));
      fact($('rFacts'), 'status', String(r.status), 'plain');
      fact($('rFacts'), 'error', String(b.error || '—'), 'bad');
      fact($('rFacts'), 'reason', reason, 'plain');
    };
    show(res);
    if (b.error === 'unfilled' && onScreen(res)) {
      const box = Array.from($('varsRow').querySelectorAll('input')).find((i) => i.dataset.name === b.names[0]);
      if (box) box.focus();
    }
  }

  function labelFor(status, error) {
    if (status === 403 && error === 'interpolation') return 'refused: a variable landed in a verb or flag name';
    if (error === 'cancelled') return 'stopped';
    if (error === 'no-helm') return 'Helm is not here yet';
    if (status === 403) return 'not allowed here';
    if (error === 'unfilled') return 'a value is missing';
    if (error === 'bad-test') return 'a test is not finished';
    if (status === 400) return 'this could not be run';
    if (status === 404) return 'no such cluster';
    if (status === 503) return 'this service was started without the ability to run commands';
    if (status === 0) return 'the service did not answer';
    return 'the run did not happen';
  }

  function banner(node, kind, head, detail) {
    clear(node);
    node.className = 'banner' + (kind === 'err' ? ' err' : '');
    node.append(el('b', null, head));
    if (detail) node.append(document.createTextNode(' — ' + detail));
    node.hidden = false;
  }

  /* ------------------------------------------------------------------ the confirm dialog */

  const closed = (dialog) => new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });

  /**
   * Ask about the command in this tab, and answer with the approval for exactly the words shown, or
   * null for a no. Escape is a no.
   *
   * A `warning` is there only when the engine's 409 carried one, and the engine's words are used
   * verbatim. A server dry-run's warning is the whole reason this dialog is the point of use: it
   * is shown every time, because the approval is per argv and per launch and there is no
   * preference anywhere that remembers the answer.
   */
  async function askApproval(body, kind, tab, sent) {
    const dialog = $('confirmDialog');
    // A collection that is running can come with a question while another is being answered.
    while (dialog.open) await closed(dialog);
    if (!state.tabs.includes(tab)) return null;
    activate(tab);
    const argv = body.argv || [];
    $('confirmReason').textContent = body.reason || 'this command needs confirmation';
    const warn = $('confirmWarning');
    clear(warn);
    const caution = body.warning;
    warn.hidden = !caution;
    if (caution) {
      warn.append(el('li', 'whead', caution.head));
      for (const point of caution.points || []) warn.append(el('li', null, point));
    }
    const box = $('confirmArgv');
    clear(box);
    // A line with a pipe in it reads as a line. Its words have marks in them for the approval.
    if (body.command) box.append(el('span', 'word', body.command));
    else for (const w of ['kubectl', ...argv]) box.append(el('span', 'word' + (box.firstChild ? '' : ' binaryname'), w));
    const [title, yes, rehearsed] = ASKED[body.act] || ASKED[kind];
    $('confirmPreview').hidden = !rehearsed || !sent;
    $('confirmPreview').onclick = () => showChanges(sent);
    $('confirmTitle').textContent = title;
    $('confirmRun').textContent = yes;
    // Red is for what cannot be taken back.
    $('confirmRun').className = ['delete', 'uninstall'].includes(body.act) ? 'danger' : 'send';
    renderWhere(body.where);
    dialog.returnValue = '';
    dialog.showModal();
    await closed(dialog);
    hideChanges();
    return dialog.returnValue === 'run' ? approvalFor(argv) : null;
  }

  /** The changes under the question that is open, while there are any. */
  const changes = { of: null, editor: null, models: null };

  function hideChanges() {
    changes.of = null;
    if (changes.models) {
      changes.editor.setModel(null);
      for (const model of Object.values(changes.models)) model.dispose();
      changes.models = null;
    }
    $('confirmDialog').classList.remove('wide');
    $('previewPart').hidden = true;
    $('previewHost').hidden = true;
  }

  /** Ask the engine what a Helm command would change, and show that under the question. */
  async function showChanges(sent) {
    const button = $('confirmPreview');
    const list = $('previewList');
    const { text, vars, targetId, environment, manifest } = sent;
    changes.of = sent;
    button.disabled = true;
    clear(list);
    fact(list, 'changes', 'asking the cluster…', 'plain');
    $('previewPart').hidden = false;
    const r = await api('POST', '/v1/helm/preview', { text, vars, targetId, environment, manifest });
    button.disabled = false;
    if (changes.of !== sent) return;
    clear(list);
    if (r.status !== 200) { fact(list, 'not known', whyFailed(r), 'bad'); return; }
    button.hidden = true;
    const { objects } = r.body;
    for (const [what, label] of [['changed', 'changes'], ['added', 'adds'], ['removed', 'removes'], ['runs', 'runs']]) {
      const names = objects.filter((o) => o.what === what).map((o) => o.kind + ' ' + o.name);
      if (names.length > 0) fact(list, label, names.slice(0, 12).join(', ') + (names.length > 12 ? ' and ' + (names.length - 12) + ' more' : ''), what === 'removed' ? 'bad' : 'plain');
    }
    if (objects.length === 0) fact(list, 'changes', 'none of its objects', 'plain');
    if (objects.every((o) => o.what === 'runs')) return;
    try { await loadMonaco(); } catch { return; }
    if (changes.of !== sent) return;
    $('confirmDialog').classList.add('wide');
    $('previewHost').hidden = false;
    const m = window.monaco.editor;
    changes.editor = changes.editor || m.createDiffEditor($('previewHost'), {
      theme: monacoTheme(), automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: false, renderOverviewRuler: false,
      minimap: { enabled: false }, scrollBeyondLastLine: false, fontSize: 12.5,
    });
    // With nothing on one side there is nothing to compare: the other one is shown as it is.
    const { before, after } = r.body;
    changes.models = { original: m.createModel(before || after, 'yaml'), modified: m.createModel(after || before, 'yaml') };
    changes.editor.updateOptions({ hideUnchangedRegions: { enabled: before !== '' && after !== '' } });
    changes.editor.setModel(changes.models);
  }
  $('confirmCancel').addEventListener('click', () => $('confirmDialog').close(''));
  $('confirmRun').addEventListener('click', () => $('confirmDialog').close('run'));

  /** What the dialog asks and what its button says: by what the engine says the command does, else by the route it goes to. */
  const ASKED = {
    delete: ['Delete this?', 'Delete'],
    look: ['Show this?', 'Show it'],
    run: ['Run this command?', 'Run it'],
    'dry-run': ['Send this for a dry run?', 'Send it'],
    apply: ['Apply this to the cluster?', 'Apply'],
    replace: ['Save this to the cluster?', 'Save'],
    // Of these it can be shown first what they would change.
    install: ['Install this?', 'Install', true],
    upgrade: ['Upgrade this release?', 'Upgrade', true],
    rollback: ['Roll this release back?', 'Roll back', true],
    uninstall: ['Uninstall this release?', 'Uninstall', true],
  };
  /** How each is sent again with a yes. */
  const AGAIN = {
    run: (approval, act) => send(approval, act === 'look'),
    'dry-run': (approval) => dryRun(approval),
    apply: (approval) => applyManifest(approval),
  };

  async function openConfirm(body, kind, tab, sent) {
    if (tab === state.tab) setStatus('waiting for confirmation', null);
    const approval = await askApproval(body, kind, tab, sent);
    if (approval) AGAIN[kind](approval, body.act);
    else setStatus('not run · confirmation declined', false);
  }

  /** The cluster, the namespace and the objects, out of the engine's answer. */
  function renderWhere(where) {
    const box = $('confirmWhere');
    clear(box);
    box.hidden = !where;
    if (!where) return;
    fact(box, 'cluster', targetName(where.targetId) + ' · ' + where.server);
    fact(box, 'namespace', where.from === 'everywhere' ? 'every namespace' : where.namespaces.join(', ')
      + (where.from === 'context' ? ' — the command names none, so this context\'s own applies' : ''),
      where.from === 'everywhere' ? 'bad' : undefined);
    const objects = where.objects || [];
    if (objects.length > 0) {
      const shown = objects.slice(0, 12).map((o) => o.kind + ' ' + (o.name || '(unnamed)'));
      if (objects.length > shown.length) shown.push('and ' + (objects.length - shown.length) + ' more');
      fact(box, objects.length === 1 ? 'object' : 'objects', shown.join(', '));
    }
  }

  /**
   * The approval the engine asks for: HMAC-SHA256 over this exact argv, keyed by the launch token.
   * The page is a holder of that token, which is the whole design — the service never hands an
   * approval out. The encoding below MUST stay identical to `encodeArgv` in
   * packages/engine/src/gate.ts (context string, then one `\n<bytes>:<word>` per word). If it ever
   * drifts, the engine answers 409 again and nothing runs unapproved.
   */
  async function approvalFor(argv) {
    const enc = new TextEncoder();
    let encoded = 'kubectlman/approval/v1';
    for (const word of argv) encoded += '\n' + enc.encode(word).length + ':' + word;
    const key = await crypto.subtle.importKey(
      'raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(encoded));
    return Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /* ------------------------------------------------------------------ response and receipt */

  function showReceipt(receipt, res = blank('', null)) {
    res.receipt = receipt;
    res.command = receipt.display ? receipt.display.command : receipt.command;
    res.targetId = receipt.target.id;
    res.at = receipt.at || null;
    res.shape = receipt.shape || null;
    res.tests = receipt.tests || null;
    const after = took(receipt.durationMs);
    const tested = testsSaid(receipt);
    res.status = howItEnded(receipt) === 'stopped' ? { text: 'stopped after ' + after, ok: null }
      : receipt.timedOut ? { text: 'gave up after ' + after + ': no answer from the cluster', ok: false }
        : {
            text: 'exit ' + String(receipt.exitCode) + ' · ' + after + (receipt.truncated ? ' · output cut short' : '')
              + (receipt.nothingArrived ? ' · nothing copied' : '')
              + (tested ? ' · ' + tested : ''),
            ok: howItEnded(receipt) === '' ? true : receipt.stream && receipt.stream.reason !== 'completed' ? null : false,
          };
    res.facts = () => renderReceipt(receipt);
    show(res);
  }

  /* ------------------------------------------------------------------ tests on a command */

  /** What a test can be about, and what it can say about each: `TEST_KINDS` in the engine's tests.ts. */
  let testKinds = {};

  /** As they are sent and saved: only what each one uses, in one order, so that two can be compared. */
  const testsIn = (tests) => (tests || []).map(({ of, path, op, value }) => ({
    of, ...(of === 'json' && { path: path || '' }), op, ...(!op.endsWith('exist') && op !== 'exists' && { value: value || '' }),
  }));
  const sameTests = (a, b) => JSON.stringify(testsIn(a)) === JSON.stringify(testsIn(b));

  function addTests(body, res) {
    res.tested = testsIn(res.tab.tests);
    if (res.tested.length > 0) body.tests = res.tested;
  }

  $('addTest').addEventListener('click', () => {
    state.tab.tests.push({ of: 'output', op: 'contains', value: '' });
    paintTests();
    renderTabs();
    $('testList').querySelectorAll('.t-of')[state.tab.tests.length - 1].focus();
  });

  /** The rows, from the tab. Only when the rows themselves change: it takes the cursor out of the one being typed in. */
  function paintTests() {
    const box = $('testList');
    clear(box);
    if (Object.keys(testKinds).length === 0) return;
    for (const test of state.tab.tests) box.append(testRow(test));
    paintTestAnswers();
  }

  function testRow(test) {
    const row = el('div', 'testrow');
    const changed = () => { paintTestAnswers(); renderTabs(); };
    const pick = (cls, label, options, value, then) => {
      const select = el('select', 'pill ' + cls);
      select.setAttribute('aria-label', label);
      for (const [v, text] of options) select.append(new Option(text, v));
      select.value = value;
      select.addEventListener('change', () => { then(select.value); paintTests(); changed(); });
      return select;
    };
    const field = (key, cls, label, placeholder) => {
      const input = el('input', 'fld ' + cls);
      Object.assign(input, { value: test[key] || '', placeholder, spellcheck: false, autocomplete: 'off' });
      input.setAttribute('aria-label', label);
      input.addEventListener('input', () => { test[key] = input.value; changed(); });
      return input;
    };
    const { ops } = testKinds[test.of];
    row.append(el('span', 'testmark'));
    row.append(pick('t-of', 'What to look at', Object.entries(testKinds).map(([k, v]) => [k, v.label]), test.of, (of) => {
      test.of = of;
      if (!testKinds[of].ops.includes(test.op)) test.op = testKinds[of].ops[0];
    }));
    if (test.of === 'json') row.append(field('path', 't-path', 'Path of the value', '.status.phase'));
    row.append(pick('t-op', 'How to compare it', ops.map((o) => [o, o]), test.op, (op) => { test.op = op; }));
    if (testsIn([test])[0].value !== undefined) row.append(field('value', 't-value', 'What to compare it with', test.op.startsWith('is') ? 'nothing' : ''));
    const remove = el('button', 'icon t-remove', '×');
    remove.title = 'Remove this test';
    remove.setAttribute('aria-label', 'Remove this test');
    remove.addEventListener('click', () => {
      state.tab.tests.splice(state.tab.tests.indexOf(test), 1);
      paintTests();
      renderTabs();
    });
    row.append(remove, el('div', 'why'));
    return row;
  }

  /** What the last run says about each row. A row that has changed since has no answer yet. */
  function paintTestAnswers() {
    const { tab } = state;
    const box = $('testList');
    const { tests, tested, note } = tab.result || { tests: null, tested: [], note: null };
    const answers = tests || [];
    for (const old of box.querySelectorAll('.testres')) old.remove();
    box.querySelectorAll('.testrow').forEach((row, i) => {
      const asked = i < tested.length && sameTests([tested[i]], [tab.tests[i]]);
      answerOn(row, asked ? answers[i] : undefined);
    });
    // The rest: the exit code nobody wrote a test for, or all of them on a run out of History.
    for (const answer of answers.slice(tested.length)) {
      const line = el('div', 'testres');
      line.append(el('span', 'testmark'), el('span', null, answer.name), el('div', 'why'));
      answerOn(line, answer);
      box.append(line);
    }
    const unfinished = tab.result && tab.pane === 'tests' && !tests && !tab.result.running && note;
    $('testNote').hidden = !unfinished;
    if (unfinished) banner($('testNote'), ...note);
    const label = document.querySelector('[data-tab="tests"]');
    const count = tests && testCount({ tests });
    label.textContent = 'Tests' + (count ? ' ' + count.passed + '/' + (count.passed + count.failed) : tab.tests.length ? ' ' + tab.tests.length : '');
    label.classList.toggle('failed', Boolean(count && count.failed > 0));
  }

  function answerOn(row, answer) {
    const mark = row.querySelector('.testmark');
    mark.className = 'testmark' + (answer ? (answer.ok ? ' hist-ok' : ' hist-bad') : '');
    mark.textContent = answer ? (answer.ok ? '●' : '✕') : '';
    mark.title = answer ? (answer.ok ? 'passed' : 'failed') : '';
    row.querySelector('.why').textContent = answer && !answer.ok ? answer.why : '';
    row.querySelector('.why').hidden = !answer || answer.ok;
  }

  /* ------------------------------------------------------------------ running a collection

     Each command is a run like any other, with its own question when it changes something and its
     own line in History. It has a tab, so that the list is still there after looking at one of them.

     `tab.runner` is `{ collectionId, name, targetId, rows, busy, stopping }`, and a row is
     `{ item, how, said, receipt, runId }`. `how` is '' until it has had its turn.
  */

  const rowsFor = (collection) => displayOrder(collection).filter((item) => item.type === 'request')
    .map((item) => ({ item, how: '', said: [], receipt: null, runId: null }));

  async function openRunner({ id }) {
    const there = state.tabs.find((t) => t.runner && t.runner.collectionId === id);
    if (there) { activate(there); if (there.runner.busy) return; }
    const file = await openCollectionFile(id, true);
    if (!file) return;
    const runner = { collectionId: id, name: file.collection.name, targetId: null, rows: rowsFor(file.collection), busy: false, stopping: false };
    if (there) { there.runner = runner; paintRunner(there); } else openTab({ runner, pane: 'runner' });
  }

  async function runCollection(tab) {
    const run = tab.runner;
    $('runnerNote').hidden = true;
    if (state.targetId === null && state.targets.length > 0) {
      banner($('runnerNote'), 'err', 'Pick a cluster to run this on');
      $('targetPick').focus();
      return;
    }
    const file = await openCollectionFile(run.collectionId, true);
    if (!file || run.busy) return;
    Object.assign(run, {
      name: file.collection.name, rows: rowsFor(file.collection), targetId: state.targetId, busy: true, stopping: false,
    });
    const environment = state.environmentId;
    for (const row of run.rows) {
      if (run.stopping) break;
      row.how = 'running';
      paintRunner(tab);
      await runRow(tab, row, environment);
      loadHistory();
    }
    run.busy = false;
    paintRunner(tab);
    state.caps = {};
    refreshCapabilities();
  }

  async function runRow(tab, row, environment) {
    const run = tab.runner;
    const end = (how, ...said) => Object.assign(row, { how, said });
    const { body: view } = await api('POST', '/v1/command', { text: row.item.text });
    if (view.terminal) return end('skipped', 'it needs a terminal');
    if (view.endless) return end('skipped', 'it runs until somebody stops it');
    if (run.stopping) return end('');
    row.runId = crypto.randomUUID();
    const body = {
      text: row.item.text, runId: row.runId, tests: testsIn(row.item.tests),
      origin: { collectionId: run.collectionId, requestId: row.item.id },
      ...(run.targetId !== null && { targetId: run.targetId }), ...(environment !== null && { environment }),
    };
    let r = await api('POST', '/v1/run', body);
    if (r.status === 409) {
      const approval = await askApproval(r.body, 'run', tab, body);
      if (!approval) return end('failed', 'not run: you said no');
      r = await api('POST', '/v1/run', { ...body, approval });
    }
    if (r.status !== 200) return end('failed', 'not run: ' + whyFailed(r));
    row.receipt = r.body;
    if (r.body.cancelled) return end('stopped', 'stopped');
    const wrong = r.body.tests.filter((t) => !t.ok);
    if (wrong.length === 0) return end('passed');
    const errors = r.body.exitCode === 0 ? [] : complaint(r.body.stderr).slice(0, 3);
    return end('failed', ...wrong.map((t) => t.name + ': ' + t.why), ...errors);
  }

  function stopRunner(run) {
    run.stopping = true;
    const now = run.rows.find((row) => row.how === 'running');
    if (now && now.runId) api('POST', '/v1/run/' + now.runId + '/cancel');
  }

  $('runnerGo').addEventListener('click', () => {
    const { tab } = state;
    if (tab.runner.busy) stopRunner(tab.runner); else runCollection(tab);
  });

  const RUN_MARKS = { passed: ['hist-ok', '●'], failed: ['hist-bad', '✕'], running: ['hist-off', '…'], stopped: ['hist-off', '■'], skipped: ['hist-off', '–'] };

  function paintRunner(tab) {
    renderTabs();
    if (tab !== state.tab) return;
    const run = tab.runner;
    const { rows } = run;
    $('runnerTitle').textContent = run.name + ' · ' + rows.length + (rows.length === 1 ? ' command' : ' commands');
    $('runnerCount').textContent = ['passed', 'failed', 'skipped'].map((how) => [rows.filter((row) => row.how === how).length, how])
      .filter(([n]) => n > 0).map((part) => part.join(' ')).join(' · ');
    $('runnerGo').textContent = run.busy ? 'Stop' : 'Run';
    const box = $('runnerList');
    clear(box);
    for (const row of rows) {
      const { item, how, said, receipt } = row;
      const line = el('div', 'runrow');
      const [cls, mark] = RUN_MARKS[how] || ['', ''];
      const name = el('button', 'rowname', (item.folder ? item.folder + '/' : '') + item.name);
      name.title = receipt ? 'See what it said' : 'Open this command';
      name.addEventListener('click', () => openRunRow(run, row));
      line.append(el('span', 'testmark ' + cls, mark), name, el('span', 'runcmd mono', item.text));
      if (receipt) line.append(el('span', 'runtook', took(receipt.durationMs)));
      for (const why of said) line.append(el('div', 'why' + (how === 'failed' ? '' : ' plain'), why));
      box.append(line);
    }
  }

  /** One of them in a tab of its own, with what came of it. */
  function openRunRow(run, { item, receipt }) {
    loadRequest(run.collectionId, item, run.targetId === null ? undefined : run.targetId);
    if (!receipt || isRunning(state.tab)) return;
    showReceipt(receipt, { ...blank(item.text, run.targetId), tested: testsIn(item.tests) });
  }

  /* ------------------------------------------------------------------ streams: a log followed, a port forwarded

     A command whose output arrives over time runs at `POST /v1/stream`, which answers a chunked
     NDJSON body: one JSON frame per line, read here with `fetch` and `response.body.getReader()`.
     The `ended` frame carries the receipt's end facts -- why it ended, the counts, what the
     redactors removed, and the port a forward bound -- so the page can say so without the
     receipt, which stays in run history.

     Three things about this that are not accidents.

       1. It is `fetch`, so the bearer travels in the `Authorization` header exactly as it does for
          every other request in this file. `EventSource` cannot set a header, which would have put
          the token in a query string -- the one place this app deliberately never puts it, because
          a query string reaches access logs and the launch fragment does not.
       2. Output reaches the DOM through `textContent`, appended. It is a command's output and
          nothing in it is markup, which is the same rule the finished-run view keeps.
       3. Closing this page closes the socket, and the engine reads that as the stream ending. So
          there is nothing to clean up on unload: the one mechanism covers a closed tab, a reload
          and a browser that quit, none of which run code here.
  */

  /** Plain words for a stream's `reason`. The engine's name, said in a sentence. */
  const ENDED = {
    completed: 'ended on its own',
    stopped: 'stopped',
    disconnected: 'ended because the page went away',
    'service-stopped': 'ended because the engine stopped',
    deadline: 'ended at the one-hour limit',
  };

  async function startFollow(approval, manifest) {
    const { tab } = state;
    // Before the request and not after it answers: in between, a second click would start a second
    // stream against the same page.
    const res = beginRun(state.dispatched === 'port-forward' ? 'forwarding' : state.endless ? 'following' : 'running');
    res.running.id = crypto.randomUUID();
    const mayChange = approval !== undefined && !state.endless;
    // As kubectl wrote it: this is the user's own screen, and nothing of a stream is stored. It
    // has to be asked for, because the route answers a caller that says nothing with a redacted one.
    const body = { text: literal.value, vars: state.tab.vars, output: 'verbatim', runId: res.running.id };
    if (state.targetId !== null) body.targetId = state.targetId;
    if (state.environmentId !== null) body.environment = state.environmentId;
    if (tab.request !== null) body.origin = originOf(tab);
    addTests(body, res);
    if (manifest !== null) body.manifest = manifest;
    if (approval) body.approval = approval;

    let answer;
    try {
      if (state.terminal) body.terminal = await openTerminal(res);
      answer = await fetch('/v1/stream', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      endRun(res);
      shutTerminal(res);
      showFailure({ status: 0, body: { error: 'unreachable', reason: String(e && e.message) } }, res);
      return;
    }
    if (answer.status !== 200) {
      // Every refusal arrives before the first frame, as an ordinary JSON body.
      let parsed = {};
      try { parsed = await answer.json(); } catch { /* not JSON: the status is the whole answer */ }
      endRun(res);
      shutTerminal(res);
      paint(res);
      if (answer.status === 409) openConfirm(parsed, 'run', tab);
      else showFailure({ status: answer.status, body: parsed }, res);
      return;
    }

    res.live = { id: null };
    const ended = await readFrames(answer, res);
    if (mayChange && ended && ended.reason !== 'completed') { res.note = notUndone(null); paint(res); }
  }

  /* ------------------------------------------------------------------ a terminal

     For a command that asks for one: `exec -it` and its kind. xterm.js draws it, and it belongs to
     its result, so it stays with its tab. What comes out of it is a stream like any other; what is
     typed goes back by `POST /v1/streams/:id/input`.

     `{ xterm, fit, host, typed, sending }`: `host` is the element it lives in, `typed` what has not
     been sent yet.
  */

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

  function terminalTheme() {
    const style = getComputedStyle(document.documentElement);
    const colour = (name) => style.getPropertyValue(name).trim();
    return {
      background: colour('--bg1'), foreground: colour('--text'), cursor: colour('--accent'),
      cursorAccent: colour('--bg1'), selectionBackground: colour('--bg3'), selectionForeground: colour('--text'),
    };
  }

  /** A screen, and what keeps it the size of its place. */
  async function newTerminal(more) {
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
  async function openTerminal(res) {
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
    return { cols: xterm.cols, rows: xterm.rows };
  }

  function connectTerminal(res) {
    const { term } = res;
    const { xterm } = term;
    const at = '/v1/streams/' + encodeURIComponent(res.live.id);
    xterm.options.disableStdin = false;
    xterm.onData((data) => { term.typed += data; sendTyped(term, at, () => res.live); });
    xterm.onResize((size) => { if (res.live) api('POST', at + '/size', size); });
    if (onScreen(res)) xterm.focus();
  }

  /** One request at a time, or two keys could arrive in the other order. */
  async function sendTyped(term, at, going) {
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
  function disconnectTerminal(res) {
    const { xterm } = res.term;
    xterm.options.disableStdin = true;
    xterm.options.cursorBlink = false;
    xterm.write('\x1b[?25l');
  }

  /** Let go of a result's terminal, unless something still runs in it: then its end does this. */
  function shutTerminal(res) {
    if (!res || !res.term || res.running) return;
    res.term.xterm.dispose();
    res.term.host.remove();
    res.term = null;
  }

  function paintTerminal(res) {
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
  function screenOf(term) {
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

  /** kubectl reports it as an OCI runtime error, five colons deep. */
  function missingProgram(screen) {
    const m = /exec: "([^"]+)": (?:executable file not found|stat .*no such file)/.exec(screen);
    return m && ['warn', 'there is no "' + m[1] + '" in this container',
      'many images hold only their own program. kubectl debug -it <pod> --image=busybox --target=<container> adds a container with a shell to the pod'];
  }

  /** Only for a command that was approved: nothing else can have changed anything. */
  const notUndone = (receipt) => ['warn', 'stopped, not undone',
    programOf(receipt) + ' is gone, and anything it had already asked the cluster to do still happens'];

  /**
   * Read an NDJSON body to its end. Split on newlines, because a read boundary falls wherever the
   * network put it and half a line is not a frame.
   */
  async function eachFrame(answer, take) {
    const reader = answer.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const step = await reader.read();
      if (step.value !== undefined) buffer += decoder.decode(step.value, { stream: true });
      for (let cut = buffer.indexOf('\n'); cut !== -1; cut = buffer.indexOf('\n')) {
        const frame = JSON.parse(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 1);
        await take(frame);
      }
      if (step.done) return;
    }
  }

  /** Put what a stream sends into its result, until it ends; answers the `ended` frame. */
  async function readFrames(answer, res) {
    let started = null;
    let ended = null;
    try {
      await eachFrame(answer, async (frame) => {
        if (frame.type === 'started') {
          started = frame;
          res.live.id = frame.id;
          res.command = frame.command;
          // Only this one: a table that is still growing is text.
          if (frame.shape && frame.shape.format === 'log') res.shape = frame.shape;
          if (onScreen(res)) paintHead(res);
          if (res.term) connectTerminal(res);
          if (res.running.stopping) stopRun(res);
        } else if (frame.type === 'out' && res.term) {
          // Not before it is on the screen: a page that reads ahead of itself has nowhere to put it.
          await new Promise((done) => { res.term.xterm.write(frame.text, done); });
        } else if (frame.type === 'out') {
          res[frame.stream] += frame.text;
          if (onScreen(res)) showFrame(res, frame);
        } else if (frame.type === 'ended') {
          ended = frame;
          endFollow(started, frame, res);
          endRun(res);
          heardOfSignIn(res.targetId, frame);
        }
      });
    } catch (e) {
      // The body stopped arriving: the engine went away, or this page aborted it. Either way the
      // stream is over and the controls have to come back.
      setStatus('the stream stopped: ' + String(e && e.message), false, res);
    } finally {
      endRun(res);
      if (res.term) disconnectTerminal(res);
      if (!state.tabs.includes(res.tab)) shutTerminal(res);
      loadHistory();
    }
    return ended;
  }

  /**
   * One frame onto the screen. Appended where it can be, because repainting the whole of a long
   * log for every line of it is what makes a page stop answering.
   */
  function showFrame(res, frame) {
    const pane = $(frame.stream);
    const atEnd = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
    if (frame.stream === 'stdout' && log && !pane.hidden) addToLog(frame.text);
    else if (!pane.hasChildNodes() || pane.hidden || $('filter').value !== '') paintOutput(res);
    else pane.append(frame.text);
    // Only for somebody reading the end: a line they scrolled up to must stay under their eyes.
    if (atEnd) pane.scrollTop = pane.scrollHeight;
  }

  /**
   * Only a stream that ended BY ITSELF is judged by its exit code. Measured against kubectl
   * v1.36.1: a `logs -f` that is sent SIGTERM handles the signal and exits 1, so a follow the user
   * stopped on purpose was being reported in red as a failure. The code is still shown, because it
   * is a fact about the run; what the colour says is whether the command went wrong, and a stop, a
   * closed page, a stopped engine and the ceiling are none of them that.
   */
  function endFollow(started, ended, res) {
    const inTerminal = Boolean(started && started.terminal);
    // A shell leaves with the code of the last thing typed in it, which says nothing about the shell.
    const ok = ended.reason !== 'completed' || (inTerminal && ended.exitCode !== 0) ? null : howItEnded({ ...ended, stream: ended }) === '';
    // The port a forward bound, when kubectl printed its line: the frame's fact, on the line the
    // stream ends with. No line, no field, and no claim -- a stream that printed nothing says
    // nothing about a port.
    const ports = (ended.forwards || []).map((f) => f.local + ' -> ' + f.remote).join(', ');
    const after = took(ended.durationMs);
    res.tests = ended.tests || null;
    const tested = testsSaid(ended);
    setStatus((ended.reason === 'completed' ? 'exit ' + String(ended.exitCode) + ' · ' + after
      : (ENDED[ended.reason] || ended.reason) + ' after ' + after)
      + (inTerminal ? '' : ' · ' + ended.lines + (ended.lines === 1 ? ' line' : ' lines'))
      + (ports ? ' · forwarded ' + ports : '') + (tested ? ' · ' + tested : ''), ok, res);
    if (inTerminal && ended.exitCode !== 0) res.note = missingProgram(screenOf(res.term));
    res.facts = () => showStreamReceipt(started, ended);
  }

  /**
   * The Receipt tab for a stream. The facts this page actually holds, and a line saying where the
   * rest is: the receipt itself is in run history, because nothing of a stream is sent back here
   * a second time.
   */
  function showStreamReceipt(started, ended) {
    const argv = $('rArgv');
    argv.append(el('span', 'word binaryname', 'kubectl'));
    for (const w of (started && started.argv) || []) argv.append(el('span', 'word', w));
    const inTerminal = Boolean(started && started.terminal);
    fact($('rFacts'), 'transport', inTerminal ? 'a terminal' : 'streamed, one line at a time', 'plain');
    fact($('rFacts'), 'ended', ENDED[ended.reason] || ended.reason, ended.reason === 'completed' ? 'plain' : 'warn');
    fact($('rFacts'), 'exit code', String(ended.exitCode), ended.exitCode === 0 ? 'good' : 'bad');
    if (ended.signal) fact($('rFacts'), 'signal', String(ended.signal), 'warn');
    fact($('rFacts'), 'duration', ended.durationMs + ' ms', 'plain');
    if (!inTerminal) fact($('rFacts'), 'lines', String(ended.lines), 'plain');
    // The same fact the ending line carries, and only when the frame carried one: the Receipt
    // tab claims no port kubectl never printed.
    if ((ended.forwards || []).length > 0) {
      fact($('rFacts'), 'forwarded', ended.forwards.map((f) => f.local + ' -> ' + f.remote).join(', '), 'plain');
    }
    fact($('rFacts'), 'stdout', ended.stdoutBytes + ' bytes', 'plain');
    fact($('rFacts'), 'stderr', ended.stderrBytes + ' bytes', 'plain');
    if (started && started.pid) fact($('rFacts'), 'pid', String(started.pid), 'plain');
    if (inTerminal) fact($('rRedaction'), 'terminal', 'what you typed and what was on it: not stored', 'plain');
    else for (const name of ['stdout', 'stderr']) {
      const removed = (ended.redacted && ended.redacted[name]) || [];
      fact($('rRedaction'), name,
        removed.length === 0
          ? 'nothing that looks like a credential'
          : 'shown on your screen, not stored: ' + removed.join(', '),
        removed.length === 0 ? 'plain' : 'warn');
    }
    fact($('rProvenance'), 'the full receipt', 'in run history: no output, the counts, and why it ended', 'plain');
  }

  $('stopFollow').addEventListener('click', () => stopRun(state.tab.result));

  async function stopRun(res) {
    const run = res && res.running;
    if (!run) return;
    // When a stream is about to start, this is too late for the one way and too early for the other.
    run.stopping = true;
    if (res.live && !res.live.id) return;
    if (onScreen(res)) $('stopFollow').disabled = true;
    if (!res.live) {
      run.note = 'stopping';
      // The run's own request answers with the receipt. A 404 means it finished first, and that
      // request is about to say so.
      await api('POST', '/v1/run/' + run.id + '/cancel');
      return;
    }
    // By id, through the engine, so the stream ends the way every other stop does: the child is
    // signalled, the receipt is written, and the body finishes. Aborting the fetch from here would
    // end it too, as `disconnected`, which is a worse thing to read in history a day later.
    const r = await api('POST', '/v1/streams/' + encodeURIComponent(res.live.id) + '/stop');
    $('stopFollow').disabled = false;
    if (r.status !== 200) setStatus('the stream would not stop: ' + (r.body.reason || r.status), false, res);
  }

  function fact(into, key, value, cls) {
    into.append(el('div', 'k', key));
    into.append(el('div', 'v' + (cls ? ' ' + cls : ''), value));
  }

  function renderReceipt(r) {
    const argv = $('rArgv');
    argv.append(el('span', 'word binaryname', r.binary ? r.binary.path : 'kubectl'));
    for (const w of r.argv || []) {
      // The app's own spliced flags are marked, so "what ran" is not confused with "what I typed".
      const own = w.startsWith('--request-timeout=') || w.startsWith('--kuberc=');
      argv.append(el('span', 'word' + (own ? ' app' : ''), w));
    }

    const f = $('rFacts');
    fact(f, 'command', r.command);
    fact(f, 'exit code', String(r.exitCode), r.exitCode === 0 ? 'good' : 'bad');
    for (const p of r.pipe && r.pipe.length > 1 ? r.pipe : []) fact(f, p.name, p.signal ? 'ended by ' + p.signal : 'exit ' + String(p.exitCode), 'plain');
    if (r.wrote) fact(f, 'file', wentInto(r.wrote), 'plain');
    fact(f, 'duration', r.durationMs + ' ms');
    if (r.signal) fact(f, 'signal', String(r.signal), 'bad');
    if (r.timedOut) fact(f, 'timed out', 'the deadline stopped it', 'bad');
    if (r.truncated) fact(f, 'truncated', 'the output outgrew the buffer', 'warn');
    fact(f, 'cluster', r.target.context + ' · ' + r.target.namespace);
    fact(f, 'server', r.target.server);
    fact(f, 'binary', (r.binary ? r.binary.path + ' (' + r.binary.version + ')' : '—'));
    fact(f, 'PATH source', String(r.pathSource) + ' · ' + (r.path || []).length + ' entries');
    if (r.pid !== undefined) fact(f, 'pid', String(r.pid));

    const red = $('rRedaction');
    for (const name of ['stdout', 'stderr']) {
      const s = (r.redaction && r.redaction[name]) || { redacted: [] };
      const words = s.withheld
        ? 'not stored: ' + (WITHHELD[s.withheld] || s.withheld)
        : ((s.redacted || []).length > 0
            ? 'stored, without ' + s.redacted.map((what) => HIDDEN[what] || what).join(', ')
            : 'stored in full');
      fact(red, name, words, s.withheld ? 'warn' : 'plain');
    }

    const p = $('rProvenance');
    if (r.provenance) {
      fact(p, 'source', r.provenance.source, r.provenance.source === 'managed' ? 'good' : 'warn');
      fact(p, 'digest', r.provenance.digest, r.provenance.digest === 'rechecked' ? 'good' : 'warn');
      fact(p, 'signature', r.provenance.signature,
        r.provenance.signature === 'ok' ? 'good' : 'warn');
      fact(p, 'in words', r.provenance.summary, 'plain');
    }

    const calls = $('rCalls');
    const list = r.calls || [];
    if (list.length === 0) {
      calls.append(el('div', 'hint', 'This command made no call through the capture proxy.'));
    }
    for (const c of list) {
      const row = el('div', 'call');
      row.append(el('span', 'st' + (c.status >= 400 || c.status === 0 ? ' bad' : ''), String(c.status)));
      row.append(el('span', 'p', c.verb + ' ' + c.path));
      row.append(el('span', 'ms', c.ms + ' ms'));
      calls.append(row);
      /*
        The API server's own Warning headers for this call. This is how it reports a deprecated
        API, and how Pod Security, validating webhooks and field validation report back — so it is
        the one place a receipt can say that a command touched something on its way out.

        Text the SERVER chose, so it goes in through textContent like every other untrusted byte.
        It is already redacted engine-side; nothing here re-scrubs it and nothing renders markup.
      */
      for (const w of c.warnings || []) {
        const note = el('div', 'call-warn');
        note.append(el('span', 'wtag', 'warning'));
        note.append(el('span', 'wtext', w));
        calls.append(note);
      }
    }
  }

  /* ------------------------------------------------------------------ the manifest editor */

  /*
    Monaco, and the engine's schema pipeline behind it.

    THREE THINGS ABOUT HOW IT IS LOADED. It is fetched with the bearer and inserted inline, for the
    same reason app.js is: a browser cannot put a header on a `<script src>`, and nothing here is
    served without one. It is loaded LAZILY, on the first visit to this tab, because it is 3.9 MB
    and most sessions never open it. And it runs with NO WEB WORKERS -- the page's CSP has no
    `worker-src`, a worker URL could not carry the token anyway, and the features that would ask
    for one are turned off below. Completion and validation come from the engine over HTTP, which
    is the design rather than a way around the restriction: the schemas are the cluster's own and
    the engine is what holds them.

    THERE IS NO PARSER IN THIS FILE, the same rule the command bar keeps. Every suggestion, every
    diagnostic and every schema status comes from POST /v1/manifest, so what the editor says and
    what the engine would check cannot drift apart.
  */

  const ed = {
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

  async function loadMonaco() {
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

  function monacoTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'vs' : 'vs-dark';
  }

  /*
    ONE editor, however many callers ask for one. Monaco is fetched lazily on the first visit to
    this tab, and `showTab('editor')` and a click on an ingested manifest both ask -- so without a
    single promise to await, two `create` calls race on the same host, Monaco reports "Element
    already has context attribute", and the second editor's value lands in the first one's model.
  */
  async function openEditor() {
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
  function dressEditor() {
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

  function manifestBody(text, offset, hoverOffset) {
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
  function scheduleCheck(ms) {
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

  /* ------------------------------------------------------------------ enhance */

  /**
   * Enhance: grouped by transform, accepted or rejected per group, whole-file diff underneath.
   *
   * The groups come from what the TRANSFORMS REPORT -- each one says what it changed and why --
   * and not from a text diff of the result. Monaco renders the file view below; the grouping is
   * this layer above it. Every pass is a re-parse and a re-emit in the engine: there is no parser
   * in this file and none of this is a text edit.
   */
  const enh = { base: '', groups: [], on: new Set(), text: '', diff: null, models: null };

  async function askEnhance(apply) {
    const r = await api('POST', '/v1/manifest/enhance', {
      text: enh.base,
      apply,
      ...(state.targetId !== null ? { targetId: state.targetId } : {}),
    });
    if (r.status !== 200) {
      banner($('enhanceNote'), 'err', 'this manifest could not be enhanced', whyFailed(r));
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

  function closeEnhance() {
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

  /*
    Cluster validation. The one thing in this tab that touches a live cluster, and the engine
    treats it as the write-shaped command it is: the first request is REFUSED with a 409 carrying
    the engine's own warning, which this renders in the confirmation dialog before anything runs.
    The approval is an HMAC over exactly those words, computed here, for this launch only -- so
    there is nothing to remember and nothing to switch off, and the gate asks again every time.
  */
  async function dryRun(approval) {
    const { tab } = state;
    if (!ed.editor || state.targetId === null) return;
    if (tab.result && tab.result.running) { setStatus('still running: stop it first, or wait.', null); return; }
    const btn = $('dryRun');
    btn.disabled = true;
    try {
      const url = tab.live
        ? '/v1/targets/' + encodeURIComponent(tab.live.targetId) + '/manifest/replace-dry-run'
        : '/v1/targets/' + encodeURIComponent(state.targetId) + '/manifest/dry-run';
      const r = await api('POST', url, {
        text: ed.editor.getModel().getValue(),
        ...(approval ? { approval } : {}),
      });
      if (r.status === 409) { openConfirm(r.body, 'dry-run', tab); return; }
      const res = blank('', state.targetId, tab);
      if (r.status !== 200) { showFailure(r, res); return; }
      showReceipt(r.body, res);
      renderNamespaceList();
    } finally {
      btn.disabled = false;
    }
  }
  $('dryRun').addEventListener('click', () => dryRun());

  /**
    Apply the editor's text to the cluster. Its own route, not a flag on the dry-run one, and the
    gate asks before it runs: `apply` is a confirm-first verb and the approval is an HMAC over the
    exact argv, so a confirmation given to a dry run cannot be replayed into a write.
  */
  async function applyManifest(approval) {
    const { tab } = state;
    if (!ed.editor || state.targetId === null) return;
    if (tab.result && tab.result.running) { setStatus('still running: stop it first, or wait.', null); return; }
    const btn = $('applyManifest');
    btn.disabled = true;
    try {
      const url = '/v1/targets/' + encodeURIComponent(state.targetId) + '/manifest/apply';
      const r = await api('POST', url, {
        text: ed.editor.getModel().getValue(),
        ...(approval ? { approval } : {}),
      });
      if (r.status === 409) { openConfirm(r.body, 'apply', tab); return; }
      const res = blank('', state.targetId, tab);
      if (r.status !== 200) { showFailure(r, res); return; }
      showReceipt(r.body, res);
      renderNamespaceList();
      // As after any other command: see `send`.
      state.caps = {};
      refreshCapabilities();
    } finally {
      btn.disabled = false;
    }
  }
  $('applyManifest').addEventListener('click', () => applyManifest());

  /*
    kubectl edit. The engine reads the object, this editor stands in for vi, and `replace` puts it
    back on the cluster it came from, whichever one is picked by then. Not `apply`: that leaves a
    field you took out where it was, unless an earlier apply put it there.
  */
  function openLive({ editing, target, display }) {
    fill(openTab({ pane: 'editor', label: editing.name, targetId: target.id, live: { ...editing, targetId: target.id, note: null } }), display.stdout);
  }

  function paintLive() {
    const { live } = state.tab;
    // What a collection keeps is cleaned first. This is the object itself, and it goes back as it is.
    for (const id of ['applyManifest', 'saveItem', 'enhance']) $(id).hidden = live !== null;
    $('saveLive').hidden = live === null;
    $('liveNote').hidden = live === null;
    if (live) {
      banner($('liveNote'), ...(live.note || ['', live.kind + ' ' + live.name + (live.namespace ? ' in ' + live.namespace : ''),
        'the live object on ' + targetName(live.targetId) + '. Save to the cluster puts your changes back.']));
    }
  }

  /** True when there is nothing left to save. */
  async function saveLive() {
    const { tab } = state;
    const say = (...note) => { tab.live.note = note; paintLive(); };
    if (!manifestChanged(tab)) { say('', 'Nothing was changed', 'so there is nothing to save.'); return true; }
    const text = tab.model.getValue();
    const url = '/v1/targets/' + encodeURIComponent(tab.live.targetId) + '/manifest/replace';
    $('saveLive').disabled = true;
    try {
      let r = await api('POST', url, { text });
      if (r.status === 409) {
        const approval = await askApproval(r.body, 'replace', tab);
        if (!approval) { say('', 'Not saved', 'Your changes are still here.'); return false; }
        r = await api('POST', url, { text, approval });
      }
      if (r.status !== 200) { say('err', 'Not saved', whyFailed(r)); return false; }
      loadHistory();
      const { exitCode, display } = r.body;
      if (exitCode !== 0) {
        say('err', 'Not saved', /object has been modified/.test(display.stderr)
          ? 'Somebody changed it after you opened it. Your text is still here: open the object again, and put your change in that one.'
          : display.stderr.trim() || howItEnded(r.body));
        return false;
      }
      tab.saved = text;
      // What the cluster made of it, with the version that the next change has to name.
      if (tab.model && tab.model.getValue() === text) {
        const view = tab === state.tab ? ed.editor.saveViewState() : null;
        tab.model.setValue(display.stdout);
        tab.saved = tab.model.getValue();
        if (view) ed.editor.restoreViewState(view);
      }
      say('', 'Saved to ' + targetName(tab.live.targetId), 'This is the object as it is there now.');
      renderTabs();
      return true;
    } finally {
      $('saveLive').disabled = false;
    }
  }
  $('saveLive').addEventListener('click', () => saveLive());

  /** Ask about what is in no file before its tab goes. Whether it may go, after saving if asked to. */
  async function maySaveFirst(tab) {
    const dialog = $('unsavedDialog');
    $('unsavedTitle').textContent = 'Save your changes to ' + nameOf(tab) + '?';
    dialog.returnValue = '';
    dialog.showModal();
    // Escape closes it with no answer, which is Cancel.
    await new Promise((resolve) => { dialog.addEventListener('close', resolve, { once: true }); });
    if (dialog.returnValue === 'discard') return true;
    return dialog.returnValue === 'save'
      && (!manifestChanged(tab) || await (tab.live ? saveLive() : saveManifest()))
      && (!requestChanged(tab) || await saveRequest());
  }
  $('unsavedCancel').addEventListener('click', () => $('unsavedDialog').close(''));
  $('unsavedDiscard').addEventListener('click', () => $('unsavedDialog').close('discard'));
  $('unsavedSave').addEventListener('click', () => $('unsavedDialog').close('save'));

  // The browser asks in its own words. The desktop window has none, so it asks in `main.ts`.
  window.addEventListener('beforeunload', (e) => { if (state.tabs.some(dirty)) e.preventDefault(); });

  /**
   * What came of saving `text`. It stays until the text is another one: a check of it can still be
   * under way, and used to put its own answer over this as soon as it had one.
   */
  function sayOfSave(text, kind, head, detail) {
    ed.said = text;
    banner($('schemaNote'), kind, head, detail);
  }

  /** Save the manifest in the editor: back where it came from, or somewhere new when `elsewhere`. */
  async function saveManifest(elsewhere) {
    const { tab } = state;
    if (!tab.model) return false;
    // The text that is sent, not what the editor holds by the time it is written.
    const text = tab.model.getValue();
    if (tab.editing && !elsewhere) {
      if (!await changeItem(tab.editing.collectionId, tab.editing.itemId, { text }, 'the change')) return false;
    } else {
      // What it is, from the engine: there is no YAML parser in this page.
      const r = await api('POST', '/v1/manifest', manifestBody(text));
      const about = r.status === 200 && r.body.documents[0];
      if (!about || !about.kind || !about.apiVersion) {
        sayOfSave(text, 'err', 'this manifest was not saved', 'a saved manifest needs an apiVersion and a kind');
        return false;
      }
      const made = await askAndAdd('Save this manifest', tab.label || about.name || about.kind, (name) => ({
        type: 'manifest', name, folder: '', apiVersion: about.apiVersion, kind: about.kind, namespace: about.namespace || '',
        applied: [], reformatted: false, notes: [], text,
      }));
      if (!made) return false;
      tab.editing = { collectionId: made.collectionId, itemId: made.item.id, name: made.item.name };
    }
    tab.saved = text;
    renderTabs();
    sayOfSave(text, '', 'saved to ' + tab.editing.name, 'The collection file now holds this text.');
    return true;
  }
  $('saveItem').addEventListener('click', () => saveManifest());

  /* ------------------------------------------------------------------ tabs and boot */

  function showTab(name) {
    state.tab.pane = name;
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('on', t.dataset.tab === name);
    for (const pane of ['response', 'tests', 'editor', 'receipt', 'runner']) $('pane-' + pane).hidden = pane !== name;
    // Lazily, on the first visit: Monaco is 3.9 MB and most sessions never open this tab.
    if (name === 'editor') openEditor();
  }
  for (const t of document.querySelectorAll('.tab')) {
    t.addEventListener('click', () => {
      showTab(t.dataset.tab);
      // What Send would do with the manifest, where there is no command yet. Not a change of the tab.
      const { tab } = state;
      if (t.dataset.tab !== 'editor' || tab.live || literal.value.trim() !== '') return;
      if (tab.opened === '') tab.opened = tab.applyWith;
      literal.value = tab.applyWith;
      renderTabs();
      readNow();
    });
  }

  /* ------------------------------------------------------------------ preferences */

  /*
    A dialog in this page, not a second native window: the desktop shell has no preload by design,
    so there is no bridge a native window could use to tell the page to open a panel. One
    implementation, both front ends, and that property kept.

    Every string that reaches the DOM here goes through textContent or an input's value, exactly
    as command output does -- a kubectl path and a cluster context name are no more trustworthy
    than a log line.
  */

  const prefsDialog = $('prefsDialog');
  const media = window.matchMedia('(prefers-color-scheme: light)');

  /** The stored document, plus what the engine says is installed and available. */
  const pstate = { prefs: null, releases: null, binaries: null, storage: null, verdicts: {} };

  /* ------------------------------------------------------------------- panel sizes */

  /**
    The two dividers. Sizes live in `prefs.json`, through `PUT /v1/prefs`, and in no browser-side
    store: this page writes to none of the four the browser offers, and a test in `service.test.ts`
    asserts that by searching these bytes for their names — which is why they are not spelled here
    either. The engine is the only thing that remembers, which is also why `applyPanels` runs when
    the preferences arrive rather than at boot.

    The rail's width is stored in CSS pixels, the cluster panel's height as a percentage of the
    rail. A width is what the pointer gives you directly; a height stored in pixels would keep its
    absolute size when the window got shorter, until it pushed the collections tree off the bottom.
  */
  const RAIL_MIN = 180, RAIL_MAX = 560, RAIL_DEFAULT = 264;
  const CLUSTER_MIN = 12, CLUSTER_MAX = 88, CLUSTER_DEFAULT = 55;

  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  function setRailWidth(px) {
    const v = clamp(Math.round(px), RAIL_MIN, RAIL_MAX);
    document.documentElement.style.setProperty('--rail-w', v + 'px');
    const h = $('splitShell');
    if (h) h.setAttribute('aria-valuenow', String(v));
    return v;
  }

  /** CLUSTER_DEFAULT is not a height somebody chose: it is as tall as the clusters need, up to that. */
  function setClusterHeight(pct) {
    const v = clamp(Math.round(pct * 10) / 10, CLUSTER_MIN, CLUSTER_MAX);
    if (v === CLUSTER_DEFAULT) document.documentElement.style.removeProperty('--cluster-h');
    else document.documentElement.style.setProperty('--cluster-h', v + '%');
    const h = $('splitRail');
    if (h) h.setAttribute('aria-valuenow', String(Math.round(v)));
    return v;
  }

  /**
    Write the sizes back, at most once every 400 ms. A pointermove fires per frame, so saving on
    each one would be ~60 PUTs a second for one drag. The trailing call is the one that counts:
    whatever the last frame set is what lands.
  */
  let saveTimer = null;
  function savePanels() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      if (!pstate.prefs) return; // Preferences have not arrived; there is nothing to merge into.
      const panels = { rail: currentRail(), cluster: currentCluster() };
      await savePrefs({ ...pstate.prefs, panels });
    }, 400);
  }

  /** What the page is showing right now, read back from the custom properties. */
  const readVar = (name, fallback) => {
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
    return Number.isFinite(v) ? v : fallback;
  };
  const currentRail = () => readVar('--rail-w', RAIL_DEFAULT);
  const currentCluster = () => readVar('--cluster-h', CLUSTER_DEFAULT);

  /**
    One divider. `setPointerCapture` is what makes a drag survive leaving the 7px handle: without
    it the first fast flick off the handle ends the drag, which is how hand-rolled splitters come
    to feel broken. The captured element keeps receiving moves wherever the pointer goes, so there
    is no window-level listener to add and remove.
  */
  function wireSplit(id, onMove, onReset, cursor) {
    const handle = $(id);
    if (!handle) return;
    let active = false;

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return; // A right-click is not a drag.
      active = true;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      document.body.classList.add('resizing');
      document.body.style.setProperty('--resize-cursor', cursor);
      e.preventDefault();
    });

    handle.addEventListener('pointermove', (e) => { if (active) onMove(e); });

    const end = (e) => {
      if (!active) return;
      active = false;
      try { handle.releasePointerCapture(e.pointerId); } catch { /* already gone */ }
      handle.classList.remove('dragging');
      document.body.classList.remove('resizing');
      document.body.style.removeProperty('--resize-cursor');
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);

    // Double-click puts it back. Cheaper to discover than any preference window.
    handle.addEventListener('dblclick', onReset);

    // The handle is focusable, so it has to be operable from the keyboard: a pointer-only
    // splitter is one a person using a keyboard cannot move at all.
    handle.addEventListener('keydown', (e) => {
      const horizontal = handle.getAttribute('aria-orientation') === 'horizontal';
      const less = horizontal ? 'ArrowUp' : 'ArrowLeft';
      const more = horizontal ? 'ArrowDown' : 'ArrowRight';
      if (e.key !== less && e.key !== more && e.key !== 'Home') return;
      e.preventDefault();
      if (e.key === 'Home') { onReset(); return; }
      onMove(null, e.key === more ? 1 : -1);
    });
  }

  /**
    Apply the stored sizes. Called when the preferences arrive rather than at boot, because the
    page may not read web storage at all (see the note on `panels` in prefs.ts) and the engine is
    the only thing that remembers. The dividers are draggable before this lands.
  */
  function applyPanels(prefs) {
    if (!prefs || !prefs.panels) return;
    setRailWidth(prefs.panels.rail);
    setClusterHeight(prefs.panels.cluster);
  }

  /** Make both dividers draggable. The sizes themselves arrive with the preferences. */
  function restoreSplits() {
    const rail = $('splitShell'), railSec = document.querySelector('.rail');

    wireSplit('splitShell', (e, step) => {
      // A drag reads the pointer's absolute x, so the edge lands under the pointer and does not
      // drift. A keypress has no pointer, so it steps from where the rail is now.
      const next = e
        ? e.clientX - (rail ? rail.getBoundingClientRect().width / 2 : 0)
        : (railSec ? railSec.getBoundingClientRect().width : RAIL_DEFAULT) + step * 16;
      setRailWidth(next); savePanels();
    }, () => { setRailWidth(RAIL_DEFAULT); savePanels(); }, 'col-resize');

    wireSplit('splitRail', (e, step) => {
      if (!railSec) return;
      const box = railSec.getBoundingClientRect();
      if (box.height === 0) return; // Hidden; a percentage of nothing is not a size.
      const cur = (document.querySelector('.rail-sec.cluster')?.getBoundingClientRect().height || 0);
      const next = e
        ? ((e.clientY - box.top) / box.height) * 100
        : ((cur + step * 24) / box.height) * 100;
      setClusterHeight(next); savePanels();
    }, () => { setClusterHeight(CLUSTER_DEFAULT); savePanels(); }, 'row-resize');
  }

  /**
    `data-theme` always holds a CONCRETE light or dark. The stored preference may be `system`,
    which is resolved here and re-resolved when the OS flips, so the light palette lives in one
    CSS block instead of being duplicated inside a prefers-color-scheme query.
  */
  function applyTheme(appearance) {
    const resolved = appearance === 'system' ? (media.matches ? 'light' : 'dark') : appearance;
    document.documentElement.setAttribute('data-theme', resolved);
    // Monaco carries its own theme and does not read `data-theme`, so a page that re-themed
    // around a dark editor would be two half-themes rather than one.
    if (ed.editor) window.monaco.editor.setTheme(monacoTheme());
    for (const tab of state.tabs) if (tab.result && tab.result.term) tab.result.term.xterm.options.theme = terminalTheme();
  }
  media.addEventListener('change', () => {
    if (pstate.prefs && pstate.prefs.appearance === 'system') applyTheme('system');
  });

  function prefsStatus(text, bad) {
    const n = $('prefsStatus');
    n.textContent = text || '';
    n.classList.toggle('bad', !!bad);
  }

  /** Replace the whole document. The engine answers with what it actually stored; that wins. */
  async function savePrefs(next) {
    prefsStatus('saving…');
    const r = await api('PUT', '/v1/prefs', next);
    if (r.status !== 200) {
      prefsStatus('could not save: ' + ((r.body && r.body.reason) || r.status), true);
      return false;
    }
    pstate.prefs = r.body;
    applyTheme(r.body.appearance);
    // The readout beside Ingest derives from the stored prefs, and a write can change it.
    updatePicked();
    prefsStatus('saved');
    setTimeout(() => prefsStatus(''), 1500);
    return true;
  }

  async function loadPrefs() {
    const r = await api('GET', '/v1/prefs');
    if (r.status === 200) {
      pstate.prefs = r.body;
      applyTheme(r.body.appearance);
      applyPanels(r.body);
      $('wrapLogs').checked = r.body.wrapLogs !== false;
      applyWrap();
      // The same readout at boot and every time the dialog opens: it must not wait for a tick.
      updatePicked();
    } else {
      // No preferences on this service: the page still works, on the dark default.
      applyTheme('dark');
    }
  }

  const prow = (label, sub) => {
    const row = el('div', 'prow');
    const grow = el('span', 'grow', label);
    if (sub !== undefined) grow.append(el('span', 'sub', sub));
    row.append(grow);
    return row;
  };

  /** Build the kubectl pane: a choice per target, what is installed, what can be installed. */
  function renderKubectlPane() {
    const prefs = pstate.prefs || { kubectl: {} };
    const list = (pstate.binaries && pstate.binaries.binaries) || [];
    const installed = list.filter((b) => b.managed);

    const targets = $('prefTargets');
    clear(targets);
    if (state.targets.length === 0) targets.append(el('p', 'hint', 'No clusters yet. Add a kubeconfig under Clusters.'));
    for (const t of state.targets) {
      const choice = prefs.kubectl[t.id] || { kind: 'latest' };
      const row = prow(targetName(t.id), t.namespace + ' · ' + t.server);
      const sel = el('select');
      sel.append(new Option('latest (newest installed)', 'latest'));
      for (const b of installed) sel.append(new Option('pin ' + b.version, 'version:' + b.version));
      for (const b of list.filter((x) => !x.managed)) {
        sel.append(new Option('pin ' + b.version + ' — ' + b.path, 'path:' + b.path));
      }
      const current = choice.kind === 'latest' ? 'latest'
        : choice.kind === 'version' ? 'version:' + choice.version : 'path:' + choice.path;
      // A pin to something no longer present must still be visible as the pin it is, not silently
      // snap to 'latest' -- that would be the page telling the user their choice had changed.
      if (!Array.from(sel.options).some((o) => o.value === current)) {
        const missing = new Option(
          (choice.kind === 'version' ? choice.version : choice.path) + ' — not installed', current);
        sel.append(missing);
      }
      sel.value = current;
      sel.addEventListener('change', async () => {
        const v = sel.value;
        const next = v === 'latest' ? { kind: 'latest' }
          : v.startsWith('version:') ? { kind: 'version', version: v.slice(8) }
          : { kind: 'path', path: v.slice(5) };
        // The preferences as they are now: this list was drawn before whatever was changed since.
        const now = pstate.prefs;
        if (await savePrefs({ ...now, kubectl: { ...now.kubectl, [t.id]: next } })) await refreshPrefsPanes();
      });
      row.append(sel);
      const check = el('button', 'mini', 'Check versions');
      check.addEventListener('click', () => checkSkew(t.id, check));
      row.append(check);
      targets.append(row);
      const v = pstate.verdicts[t.id];
      if (v !== undefined) {
        const note = el('div', 'verdict' + (v.ok === false ? ' bad' : v.ok === true ? ' good' : ''), v.text);
        targets.append(note);
        if (v.fix) {
          const fixRow = el('div', 'prow');
          fixRow.append(el('span', 'grow', 'Install the latest ' + v.fix + ' to fix it'));
          const go = el('button', 'mini go', 'Install ' + v.fix);
          go.addEventListener('click', () => installVersion(v.fixVersion, go));
          fixRow.append(go);
          targets.append(fixRow);
        }
      }
    }

    const inst = $('prefInstalled');
    clear(inst);
    if (installed.length === 0) {
      inst.append(el('p', 'hint', 'Nothing installed yet. This app has not downloaded a kubectl.'));
    }
    for (const b of installed) {
      const row = prow(b.version, b.path + ' · signature ' + (b.signature || 'not-recorded'));
      const rm = el('button', 'mini rm', 'Remove');
      rm.addEventListener('click', () => removeVersion(b.version, rm));
      row.append(rm);
      inst.append(row);
    }

    const rel = $('prefReleases');
    clear(rel);
    const releases = pstate.releases;
    if (releases === null) {
      rel.append(el('p', 'hint', 'Loading…'));
      return;
    }
    if (releases.error) {
      rel.append(el('p', 'hint', 'Could not reach the release server: ' + releases.error));
      return;
    }
    $('prefVerification').textContent = releases.verification ? releases.verification.summary : '';
    for (const c of releases.channels || []) {
      const have = installed.some((b) => b.version === c.version);
      const row = prow(c.version, c.version === releases.stable ? 'latest stable' : 'newest ' + c.minor);
      const go = el('button', 'mini' + (have ? '' : ' go'), have ? 'Installed' : 'Install');
      go.disabled = have;
      if (!have) go.addEventListener('click', () => installVersion(c.version, go));
      row.append(go);
      rel.append(row);
    }
  }

  function renderHelmPane() {
    const box = $('prefHelm');
    clear(box);
    const here = pstate.helm;
    const row = here ? prow(here.version, here.path + ' · signature ' + here.signature) : prow('Not here yet', 'A Helm command offers it too');
    const get = el('button', here ? 'mini' : 'mini go', here ? 'Get the newest' : 'Download');
    get.addEventListener('click', async () => {
      if (await getHelm(get, (why) => prefsStatus('Helm could not be downloaded: ' + why, true))) prefsStatus('Helm ' + pstate.helm.version + ' is here');
      renderHelmPane();
    });
    row.append(get);
    if (here) {
      const rm = el('button', 'mini rm', 'Remove');
      rm.addEventListener('click', async () => {
        const r = await api('POST', '/v1/helm/remove');
        if (r.status === 200) pstate.helm = r.body.installed;
        else prefsStatus('could not remove: ' + whyFailed(r), true);
        renderHelmPane();
      });
      row.append(rm);
    }
    box.append(row);
  }

  /** Download Helm because somebody pressed this button. Answers whether it is here now. */
  async function getHelm(button, failed) {
    button.disabled = true;
    button.textContent = 'Downloading…';
    const r = await api('POST', '/v1/helm/install');
    if (r.status !== 200) { failed(whyFailed(r)); return false; }
    pstate.helm = r.body.installed;
    return true;
  }

  async function installVersion(version, button) {
    const was = button.textContent;
    button.disabled = true;
    button.textContent = 'Installing…';
    prefsStatus('downloading kubectl ' + version + '…');
    const r = await api('POST', '/v1/binaries/install', { version });
    button.textContent = was;
    if (r.status !== 200) {
      button.disabled = false;
      prefsStatus('install failed: ' + ((r.body && r.body.reason) || r.status), true);
      return;
    }
    // What was actually checked, in the engine's own words. Never "verified".
    prefsStatus('installed ' + r.body.installed.version + ' — ' + r.body.provenance.summary);
    await refreshPrefsPanes();
  }

  async function removeVersion(version, button) {
    button.disabled = true;
    const r = await api('POST', '/v1/binaries/remove', { version });
    if (r.status !== 200) {
      button.disabled = false;
      prefsStatus('could not remove: ' + ((r.body && r.body.reason) || r.status), true);
      return;
    }
    prefsStatus(r.body.removed ? 'removed ' + version : version + ' was not installed');
    await refreshPrefsPanes();
  }

  async function checkSkew(targetId, button) {
    const was = button.textContent;
    button.disabled = true;
    button.textContent = 'Checking…';
    // No body and no content-type: the engine refuses an empty JSON body before the route runs.
    const r = await api('POST', '/v1/targets/' + encodeURIComponent(targetId) + '/skew');
    button.disabled = false;
    button.textContent = was;
    if (r.status !== 200) {
      pstate.verdicts[targetId] = { ok: false, text: (r.body && r.body.reason) || ('the service answered ' + r.status) };
    } else if (r.body.verdict === null) {
      pstate.verdicts[targetId] = { ok: null, text: r.body.reason || 'the server version could not be read' };
    } else {
      const v = r.body.verdict;
      pstate.verdicts[targetId] = {
        ok: v.supported,
        text: v.message,
        // Offered, never acted on: the owner's decision is warn, do not act.
        ...(v.fix ? { fix: v.fix.minor, fixVersion: fixVersionFor(v.fix.minor) } : {}),
      };
    }
    renderKubectlPane();
  }

  /** The release in the channel the verdict names, if the listing has it. */
  function fixVersionFor(minor) {
    const c = ((pstate.releases && pstate.releases.channels) || []).find((x) => x.minor === minor);
    return c ? c.version : null;
  }

  /**
   * The ingest-limit row of the Storage pane. Built here rather than shipped in the HTML because
   * it reads `pstate.prefs`, which arrives after the dialog opens -- the kubectl pane rebuilds
   * the same way. A service with no prefs leaves `pstate.prefs` null, and the control then shows
   * the default: 'all' checked, the number input disabled, there being no document to read.
   */
  let ingestRow = null;
  function ingestLimitRow() {
    if (ingestRow) return ingestRow;
    const head = el('h3', undefined, 'Ingest limit');
    const row = prow('How many objects one ingest pulls',
      "'all' means every object, up to the ceiling of 2000.");
    const box = el('label');
    const all = el('input');
    all.type = 'checkbox';
    all.id = 'prefIngestAll';
    box.append(all, el('span', undefined, ' all'));
    const num = el('input');
    num.type = 'number';
    num.id = 'prefIngestLimit';
    num.min = '1';
    num.step = '1';
    const save = async () => {
      num.disabled = all.checked;
      if (all.checked) {
        if (await savePrefs({ ...pstate.prefs, ingestLimit: 'all' })) await refreshPrefsPanes();
        return;
      }
      const n = Number(num.value);
      if (!Number.isInteger(n) || n < 1) {
        return prefsStatus('the ingest limit must be a whole number of at least 1', true);
      }
      if (await savePrefs({ ...pstate.prefs, ingestLimit: n })) await refreshPrefsPanes();
    };
    all.addEventListener('change', save);
    num.addEventListener('change', save);
    row.append(box, num);
    $('prefPaths').after(head, row);
    ingestRow = { all, num };
    return ingestRow;
  }

  function renderStoragePane() {
    const st = pstate.storage;
    const paths = $('prefPaths');
    clear(paths);
    const { all, num } = ingestLimitRow();
    const limit = pstate.prefs ? pstate.prefs.ingestLimit : 'all';
    all.checked = limit === 'all';
    num.disabled = all.checked;
    if (typeof limit === 'number') num.value = String(limit);
    if (st === null) {
      paths.append(el('p', 'hint', 'Loading…'));
      return;
    }
    for (const [label, value] of [['Application data', st.dataDir], ['Run history', st.historyDir],
      ['Collections', st.collectionsDir || 'not enabled on this service'],
      ['Environments', st.environmentsDir || 'not enabled on this service'],
      ['Downloaded kubectl', st.binariesDir]]) {
      paths.append(prow(label, value));
    }
    $('prefKeep').max = String(st.maxKeep);
    $('prefKeep').value = String(st.keep);
    $('prefRunCount').textContent = st.historyConfigured
      ? (st.runs === 0 ? 'Nothing stored.' : st.runs + ' run(s) stored on this machine.')
      : 'History is not enabled on this service.';
    $('prefClear').disabled = !st.historyConfigured || st.runs === 0;
  }

  async function refreshPrefsPanes() {
    const [b, s, h] = await Promise.all([api('GET', '/v1/binaries'), api('GET', '/v1/storage'), api('GET', '/v1/helm')]);
    pstate.helm = h.status === 200 ? h.body.installed : null;
    pstate.binaries = b.status === 200 ? b.body : { binaries: [] };
    pstate.storage = s.status === 200 ? s.body : null;
    renderKubectlPane();
    renderHelmPane();
    renderSignInPane();
    renderStoragePane();
    renderKubeconfigs();
    // The header line names the binary a run would use, which an install or a pin just changed.
    loadBinaries();
  }

  async function openPrefs() {
    prefsStatus('');
    pstate.releases = null;
    prefsDialog.showModal();
    await loadPrefs();
    for (const r of $('prefTheme').querySelectorAll('input')) {
      r.checked = r.value === (pstate.prefs ? pstate.prefs.appearance : 'dark');
    }
    $('checkUpdates').checked = Boolean(pstate.prefs && pstate.prefs.checkUpdates);
    await refreshPrefsPanes();
    const own = await api('GET', '/v1/version');
    if (own.status === 200) $('appVersion').textContent = 'kubectlman ' + own.body.version;
    followUpdate();
    const add = await api('GET', '/v1/assistant');
    if (add.status === 200) {
      $('assistantClaude').value = add.body.claudeCode;
      $('assistantConfig').value = add.body.config;
    }
    // Last, and separately: this is the one call here that leaves the machine, so the rest of the
    // window is usable while it is in flight or if it never answers.
    const rel = await api('GET', '/v1/releases');
    pstate.releases = rel.status === 200
      ? rel.body
      : { error: (rel.body && rel.body.reason) || ('the service answered ' + rel.status) };
    renderKubectlPane();
  }

  const refusal = (r) => (r.body && r.body.reason) || 'the service answered ' + r.status;

  /** What the engine knows of a newer version. It keeps downloading while this window is closed. */
  function paintUpdate({ update, download }) {
    const newer = Boolean(update && update.newer);
    const state = download ? download.state : '';
    $('newVersion').hidden = !newer;
    $('newVersion').textContent = newer ? 'Version ' + update.latest + ' is out' : '';
    $('checkUpdate').hidden = newer;
    $('getUpdate').hidden = !newer || !update.installer || state === 'running';
    $('getUpdate').textContent = state === 'ready' ? download.openLabel
      : newer && update.installer ? 'Download (' + Math.round(update.installer.size / 1e6) + ' MB)' : '';
    $('getUpdate').dataset.does = state === 'ready' ? 'open' : 'download';
    $('updateProgress').hidden = state !== 'running';
    if (state === 'running') { $('updateProgress').max = download.size; $('updateProgress').value = download.received; }
    // An address to copy and not a link: this window opens nothing, on purpose.
    $('updateUrl').hidden = !newer || state === 'running' || state === 'ready';
    if (!update) return;
    $('updateUrl').value = update.url;
    say($('updateAnswer'), !newer ? 'This is the newest version.'
      : state === 'running' ? 'Downloading ' + download.version + '…'
        : state === 'ready' ? update.installer.name + ' is in your Downloads folder. ' + download.next
          : state === 'failed' ? download.version + ' was not downloaded: ' + download.reason
            : update.latest + ' is out, and this is ' + update.current + '. What is new in it:');
  }
  /** Only when it is something else: a screen reader reads it out each time it is set. */
  const say = (node, text) => { if (node.textContent !== text) node.textContent = text; };

  let nextLook = 0;
  async function followUpdate() {
    const r = await api('GET', '/v1/update');
    if (r.status !== 200) return;
    paintUpdate(r.body);
    if (r.body.download && r.body.download.state === 'running' && prefsDialog.open) {
      clearTimeout(nextLook);
      nextLook = setTimeout(followUpdate, 500);
    }
  }

  async function checkForUpdate() {
    $('checkUpdate').disabled = true;
    $('updateAnswer').textContent = 'Asking github.com…';
    const r = await api('POST', '/v1/update', {});
    $('checkUpdate').disabled = false;
    if (r.status === 200) paintUpdate({ update: r.body });
    else $('updateAnswer').textContent = refusal(r);
  }
  /** At the start. A window opened again, or loaded again, goes by what the engine already knows. */
  async function lookForUpdate() {
    const r = await api('GET', '/v1/update');
    if (r.status !== 200) return;
    if (r.body.update) paintUpdate(r.body);
    else if (pstate.prefs && pstate.prefs.checkUpdates) await checkForUpdate();
  }

  $('checkUpdate').addEventListener('click', checkForUpdate);
  $('newVersion').addEventListener('click', () => { showPane('about'); openPrefs(); });
  $('checkUpdates').addEventListener('change', () => savePrefs({ ...pstate.prefs, checkUpdates: $('checkUpdates').checked }));
  $('getUpdate').addEventListener('click', async () => {
    const does = $('getUpdate').dataset.does;
    const r = await api('POST', '/v1/update/' + does, {});
    if (r.status >= 400) $('updateAnswer').textContent = refusal(r);
    else if (does === 'download') followUpdate();
  });
  for (const id of ['updateUrl', 'assistantClaude', 'assistantConfig']) $(id).addEventListener('focus', () => $(id).select());
  copies($('copyAssistantClaude'), () => $('assistantClaude').value);
  copies($('copyAssistantConfig'), () => $('assistantConfig').value);

  /** Which kubeconfig files there are, and what is wrong with one that gives no clusters. */
  async function renderKubeconfigs() {
    const r = await api('GET', '/v1/kubeconfigs');
    if (r.status !== 200) return;
    const box = $('prefKubeconfigs');
    clear(box);
    const row = ({ file, clusters, problem }, own) => {
      const it = prow(file.replace(/^.*[\\/]/, ''), file);
      it.firstChild.append(el('span', 'sub' + (problem && own ? ' bad' : ''),
        (problem || clusters + (clusters === 1 ? ' cluster' : ' clusters')) + (own ? '' : ' · what kubectl itself uses')));
      return it;
    };
    for (const f of r.body.usual) box.append(row(f, false));
    for (const f of r.body.added) {
      const it = row(f, true);
      const out = el('button', 'mini rm', 'Remove');
      out.title = 'Stop using this file. The file itself stays.';
      out.addEventListener('click', () => changeKubeconfigs('/remove', { file: f.file }));
      it.append(out);
      box.append(it);
    }
    $('chooseKubeconfig').hidden = !r.body.canChoose;
  }

  /** Add one or take one out, and then everything that depended on which clusters there are. */
  async function changeKubeconfigs(what, body) {
    prefsStatus('');
    const r = await api('POST', '/v1/kubeconfigs' + what, body);
    if (r.status !== 200) { prefsStatus(refusal(r), true); return false; }
    if (r.body.cancelled) return false;
    await readTargets();
    await refreshPrefsPanes();
    return true;
  }

  async function addTyped() {
    if (await changeKubeconfigs('', { file: $('kubeconfigPath').value })) $('kubeconfigPath').value = '';
  }
  $('addKubeconfig').addEventListener('click', addTyped);
  $('kubeconfigPath').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTyped(); } });
  $('chooseKubeconfig').addEventListener('click', () => changeKubeconfigs('/choose', {}));

  $('openPrefs').addEventListener('click', openPrefs);
  $('binaryLine').addEventListener('click', openPrefs);
  $('prefsClose').addEventListener('click', () => prefsDialog.close());
  document.addEventListener('keydown', (e) => {
    if (e.key === ',' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (!prefsDialog.open) openPrefs();
    }
  });
  function showPane(name) {
    for (const t of document.querySelectorAll('.ptab')) {
      t.classList.toggle('on', t.dataset.ptab === name);
      $('ppane-' + t.dataset.ptab).hidden = t.dataset.ptab !== name;
    }
  }
  for (const t of document.querySelectorAll('.ptab')) t.addEventListener('click', () => showPane(t.dataset.ptab));
  for (const r of $('prefTheme').querySelectorAll('input')) {
    r.addEventListener('change', () => {
      if (r.checked) savePrefs({ ...pstate.prefs, appearance: r.value });
    });
  }
  $('prefKeepSave').addEventListener('click', async () => {
    const n = Number($('prefKeep').value);
    if (!Number.isFinite(n) || n < 1) return prefsStatus('runs kept must be at least 1', true);
    if (await savePrefs({ ...pstate.prefs, keep: n })) await refreshPrefsPanes();
  });
  $('prefClear').addEventListener('click', async () => {
    $('prefClear').disabled = true;
    const r = await api('POST', '/v1/runs/clear', {});
    if (r.status !== 200) {
      prefsStatus('could not clear history: ' + r.status, true);
      $('prefClear').disabled = false;
      return;
    }
    prefsStatus('cleared ' + r.body.cleared + ' run(s)');
    await refreshPrefsPanes();
    loadHistory();
  });

  /* ------------------------------------------------------------------ boot */

  // Makes the dividers draggable. The sizes themselves come from the preferences, which
  // `loadPrefs` applies when they arrive: the page is not allowed to read web storage.
  restoreSplits();

  renderCollections();
  loadCollections();
  listen();
  // The remembered environment and the remembered target are both in the preferences, so both
  // wait for them.
  loadPrefs().then(() => {
    loadEnvironments();
    lookForUpdate();
    Promise.all([loadTargets(), loadPlugins()]).then(() => {
      renderSignIn();
      renderNamespaceList();
      refreshCapabilities();
    });
  });
  loadHistory();
  loadCommands();
  api('GET', '/v1/test-kinds').then((r) => { if (r.status === 200) { testKinds = r.body; paintTests(); } });
  openTab({ text: 'kubectl get pods -n kube-system' });
  loadBinaries();
  if (!token) setSync('bad', 'no token in the URL fragment: nothing can be sent');
})();
