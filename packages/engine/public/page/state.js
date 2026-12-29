/** What the page knows right now: the tabs, the clusters, and what was read from each. */

/**
 * One tab: a command, the cluster it goes to, what came of it, and a manifest if one is open.
 *
 * The one in front has its command in the bar and its cluster in the picker, so `text` and
 * `targetId` are only filled in while a tab is behind another.
 */
let tabCount = 0;
export const APPLY = 'kubectl apply -f -';
export const freshTab = () => ({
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
  /** Set on a tab with a map of a namespace or a collection instead of a command: see `openMap`. */
  map: null,
  /** Set on a tab with what needs attention somewhere: see `openNeeds`. */
  needs: null,
  /** Set on a tab that has two namespaces next to each other: see `openCompare`. */
  compare: null,
  /** What the Response and Receipt panes show. See `blank` for what is in one. */
  result: null,
  /** The manifest: Monaco's model, the text it was last saved as, and where the cursor was. */
  model: null,
  saved: '',
  view: null,
  /**
   * What came of the last check of it: `{ answer, targetId }`, `{ why }` when there was no answer, or
   * `{ values: true }` for the values of a chart, which nothing checks.
   */
  checked: null,
  /** What to call the manifest, and the item it came from when it came from one. */
  label: '',
  editing: null,
});
const firstTab = freshTab();

export const state = {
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
  /** The namespace that command is about, as the engine reads it: `named`, `all` or `unset`. Undefined when a manifest says it. */
  where: { kind: 'unset' },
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
  /** The files among them that could not be read, `{ file, reason }`, and the folder when somebody chose one. */
  unreadable: [],
  folder: undefined,
  /** The last list as it came, to see whether another one is any different. */
  listed: '',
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
  /** What was kept from results, by the name of the variable: `{ value, command, targetId }`. See kept.js. */
  kept: new Map(),
  /** The environment files the Env tab has opened for editing, keyed by id. */
  /** When something was last changed from here, by the cluster it was on. */
  changedAt: new Map(),
  envOpen: {},
  /** What was typed in an environment and not saved yet: `{ rev, pairs }`, by its id. */
  envDrafts: {},
  envExpanded: new Set(),
  /** The clusters whose namespaces are folded away. */
  folded: new Set(),
  /** The `{{names}}` the last parse found, so the environment can refill the row. */
  variables: [],
  /** The inventory the rail is showing, and which object names are ticked for ingest. */
  inventory: null,
  picked: new Map(),
};

export const OUTPUTS = [['', 'output: default'], ['wide', '-o wide'], ['json', '-o json'],
                 ['yaml', '-o yaml'], ['name', '-o name']];

/** What was taken out of an output, for what is no path in a document: `redacted` in trace.ts. */
export const HIDDEN = {
  line: 'a line that could have a password in it',
  token: 'something that looks like a token',
  typed: 'a value that is on the command line',
  pem: 'a certificate or a key',
  diff: 'a difference that could be in a Secret',
  'home-path': 'the path of your home folder',
  'credential-helper': 'the program that signs you in',
};

/** What a fresh install shows, until there is a collection. In no file. */
export const EXAMPLES = [
  { label: 'pods in kube-system', text: 'kubectl get pods -n kube-system' },
  { label: 'describe a node', text: 'kubectl describe node {{node}}' },
  { label: 'recent logs', text: 'kubectl logs {{pod}} -n {{ns}} --tail=20' },
  { label: 'delete a pod, which asks first', text: 'kubectl delete pod {{pod}} -n {{ns}}' },
];

/** Plain words for `redaction.<stream>.withheld`. Not an empty box, and not a category code. */
export const WITHHELD = {
  'secret-context': 'something from a Secret could be in it',
  'bare-values': 'this format leaves out the names, so a password looks like any other value. -o json has the names',
  'oversize': 'there is too much of it to search for credentials',
  'unscannable': 'it looks like a document but could not be read, so it was not searched for credentials',
  // A stream's receipt. Not a failure of any kind: the output was shown as it arrived and never
  // collected, so there was nothing to keep. See `stream.ts`.
  'streamed': 'it was shown as it arrived and never collected',
};
