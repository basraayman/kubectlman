/**
 * The gate: what runs without asking, what a human must confirm, and what never runs.
 *
 * Everything upstream composes a command; everything downstream executes it. The input is a
 * frozen argv — the output of `freeze`, which already omits `kubectl` — and classification
 * happens after interpolation, so a `{{variable}}` can never smuggle a verb past this point.
 *
 * Pure logic: no filesystem, no network, no subprocess. Three operations:
 *
 *   classify       frozen argv -> allow | confirm (with a reason) | reject (with a reason)
 *   approvalToken  frozen argv + the launch secret -> an HMAC bound to that exact argv
 *   checkApproval  the same, verified in constant time
 *
 * The gate FAILS CLOSED. An argv it cannot understand is refused, not waved through: a verb that
 * is not a command name, a subcommand hidden behind a flag, an unrecognised `--raw` path. A
 * confirmation nobody needed is visible and can be complained about; a destructive command that
 * ran without asking is neither.
 *
 * It keeps no argv-parsing rule of its own: `locateCommandName` and `locateVerb` both come from
 * the command model, and each position gets the one that matches how kubectl parses it. The verb
 * is not `argv[0]` — `kubectl --namespace prod delete ns x` has flags before it — and it is not
 * always the first non-flag word either: see locateCommandName.
 */

import crypto from 'node:crypto';
import { KUBECTL_VERBS, locateCommandName, locateVerb, shortFlagTakesValue } from './command.js';

/**
 * Whether a command's output can carry Secret material, per stream. Not optional, and not a
 * default: `redactText` cannot infer it, because a `-o jsonpath='{.data.password}'` stream is
 * bare Secret values with no structure to recognise, so the caller's knowledge of the argv is
 * the only defence. Per stream because `--v>=6` puts response bodies on stderr while stdout
 * stays benign, and one bit would withhold the whole of `get pods --v=8`.
 *
 * True means "do not retain this stream": the runner passes it to `redactText` as
 * `secretContext`, which withholds the stream from the trace. It never means "do not show it".
 */
export type SecretExposure = { readonly stdout: boolean; readonly stderr: boolean };

/** What the gate decided, before the exposure bits are attached. */
type Decision =
  | { decision: 'allow' }
  | { decision: 'confirm'; reason: string }
  | { decision: 'reject'; reason: string };

export type Classification = Decision & { touchesSecrets: SecretExposure };

/** Trust the user granted explicitly, once per krew plugin. Never covers a built-in verb. */
export type Grants = { plugins: readonly string[] };

/** Frozen: it is returned from every allow, so a caller mutating it would re-decide the rest. */
const ALLOW: Decision = Object.freeze({ decision: 'allow' });
const confirm = (reason: string): Decision => ({ decision: 'confirm', reason });
const reject = (reason: string): Decision => ({ decision: 'reject', reason });

/**
 * Rejected outright for this milestone, with the reason the user sees. `config` and `kuberc`
 * rewrite the kubeconfig and the credential-plugin policy the app itself depends on, so
 * permitting them would let the app dismantle its own protection — a confirmation dialog is the
 * wrong instrument for "this disables your safety control". `edit` is here for the reason the
 * interactive forms of `exec` and friends are refused: it is the same hang on the same pipe.
 */
const REJECTED_VERBS: ReadonlyMap<string, string> = new Map([
  ['config', 'kubectl config rewrites the kubeconfig this app depends on'],
  ['kuberc', 'kubectl kuberc rewrites the credential-plugin policy this app depends on'],
  ['proxy', 'the app runs its own proxy chain; a caller-launched proxy would open a second, unauthenticated loopback listener'],
  ['plugin', 'kubectl plugin runs a third-party binary, outside the verified-binary boundary'],
  ['kubectl', 'kubectl is the help alias, not a verb; the argv must not include the binary name'],
  ['edit', 'kubectl edit needs an editor on a terminal, and interactive editing is not supported in this milestone; patch, replace and apply do the same job'],
]);

/** Reads cluster or local state and writes nothing. */
const READ_VERBS: ReadonlySet<string> = new Set([
  'api-resources', 'api-versions', 'cluster-info', 'completion', 'describe', 'diff', 'events',
  'explain', 'get', 'kustomize', 'logs', 'top', 'version',
]);

/**
 * Writes nothing either, without being a read. `wait` is here because the assertions feature
 * compiles to `kubectl wait`: gating it would gate the test suite itself.
 */
const WRITES_NOTHING: ReadonlySet<string> = new Set(['wait']);

/** Changes cluster state. The dialog downstream states the effect; this only says "ask". */
const DESTRUCTIVE_VERBS: ReadonlySet<string> = new Set([
  'annotate', 'apply', 'autoscale', 'certificate', 'cordon', 'cp', 'create', 'delete', 'drain',
  'expose', 'label', 'patch', 'replace', 'rollout', 'run', 'scale', 'set', 'taint', 'uncordon',
]);

/**
 * Verbs that want a terminal. `kubectl exec pod -- ls` is fine non-interactively, but with
 * `-i`/`-t` the child waits forever on a pipe nothing is attached to, so the interactive form
 * is refused honestly instead of hanging until the execution timeout fires.
 */
const SESSION_VERBS: ReadonlySet<string> = new Set(['exec', 'attach', 'debug', 'port-forward']);

/**
 * Rejected for every caller, GUI included: the app supplies the server, context, credentials,
 * timeout and kuberc from the selected target. Impersonation returns later as a first-class
 * field with its own confirmation, never as a free-text flag.
 *
 * The app's own `--request-timeout` and `--kuberc` are appended downstream, AFTER
 * classification; a caller-supplied one would override or collide with them.
 */
const DENIED_FLAGS: ReadonlySet<string> = new Set([
  // Redirect the connection, or the identity it connects as.
  '--server', '--cluster', '--kubeconfig', '--context', '--user',
  // Supply credentials directly.
  '--token', '--username', '--password', '--client-certificate', '--client-key',
  // Weaken or redirect server verification.
  '--insecure-skip-tls-verify', '--tls-server-name', '--certificate-authority',
  // Impersonate.
  '--as', '--as-group', '--as-uid', '--as-user-extra',
  // Write files from any verb, read verbs included.
  '--profile', '--profile-output',
  // App-owned.
  '--kuberc', '--request-timeout',
]);

/** Denied one-letter spellings. `-s` is kubectl's shorthand for `--server`. */
const DENIED_SHORTHANDS: ReadonlySet<string> = new Set(['s']);

/**
 * kubectl's global flags that are NOT denied outright, by arity — every global flag a subcommand
 * scan can legitimately meet. The other 21 of the 29 in `kubectl options` are in DENIED_FLAGS
 * and are rejected before any scan below runs; a test pins that no global flag of either kind
 * can hide a subcommand. `--help`/`-h` is cobra's, on every command, and takes no value.
 */
const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cache-dir', '--log-flush-frequency', '--namespace', '--v', '--vmodule',
]);
const GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--disable-compression', '--match-server-version', '--warnings-as-errors', '--help',
]);
/** The one-letter spellings of those global flags (`-s` included, though it never arrives). */
const GLOBAL_SHORTHANDS: ReadonlySet<string> = new Set(['n', 's', 'v', 'h']);

/**
 * Flags that take the resource from a file or a kustomization instead of naming a kind, so the
 * gate cannot see whether it is a Secret: `get -f secret.yaml -o yaml` prints live Secret data.
 */
const FILE_FLAGS: ReadonlySet<string> = new Set(['-f', '--filename', '-k', '--kustomize']);
/**
 * The verbs where a file flag is an EVASION of a rule that has a non-evasive spelling:
 * `get secret` and `describe secret` are caught by name, so closing the `-f` path costs nothing
 * and every legitimate use survives.
 *
 * `diff` is deliberately absent. `-f`/`-k` is the only way to call it, so confirming on them
 * would confirm every diff and delete a feature the spec names first-class. diff is a dry run
 * that mutates nothing; its hazard is disclosure to the screen of a user who already holds the
 * credentials, and the boundaries that matter — the stored trace and the MCP response — are
 * redacted at capture (Task 7), which owns that hazard properly. Please do not "fix" this back.
 */
const FILE_READ_VERBS: ReadonlySet<string> = new Set(['get', 'describe']);

/** Interactive-session flags, in both spellings. */
const TTY_FLAGS: ReadonlySet<string> = new Set(['--stdin', '--tty']);
const TTY_SHORTHANDS: ReadonlySet<string> = new Set(['i', 't']);

/**
 * `--raw` is a passthrough to the API server, so a resource-kind rule cannot see what it
 * fetches: `--raw /api/v1/namespaces/kube-system/secrets` returns a SecretList from a `get`.
 * Only these discovery and health endpoints read without a confirmation; everything else asks.
 */
const RAW_ALLOWED: ReadonlySet<string> = new Set([
  '/api', '/apis', '/healthz', '/livez', '/readyz', '/version', '/openapi/v2', '/openapi/v3',
]);
/** Prefixes whose whole subtree is allowed (the per-group-version OpenAPI schemas). */
const RAW_ALLOWED_PREFIXES: readonly string[] = ['/openapi/v3/'];

/** A kubectl command or krew plugin name. Rules out a path, and an empty word. */
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** The name part of a long flag word: `--as=root` -> `--as`. */
function longFlagName(word: string): string {
  const eq = word.indexOf('=');
  return eq === -1 ? word : word.slice(0, eq);
}

/**
 * The one-letter flags a cluster of shorthands actually sets. kubectl reads a cluster letter by
 * letter and treats the remainder as the value of the first letter that takes one, so `-As x`
 * sets both `-A` and `-s`, while in `-nsecrets` the `s` is part of the namespace, not `--server`.
 */
function shorthandLetters(word: string): string[] {
  const letters: string[] = [];
  for (const ch of word.slice(1)) {
    if (ch === '=') break;
    letters.push(ch);
    if (shortFlagTakesValue(ch)) break;
  }
  return letters;
}

/** True when the word is a flag rather than a positional argument or the `--` separator. */
function isFlag(word: string): boolean {
  return word.startsWith('-') && word !== '-' && word !== '--';
}

/**
 * The first denied flag anywhere in the argv, in either spelling, or undefined. Scanned before
 * the verb is located, because the worst capabilities are global flags on a read verb and a
 * global flag may precede the verb. Words after a `--` separator are scanned too: kubectl's own
 * parser stops there, so this over-refuses rather than under-refuses — the safe direction, and
 * a credential flag inside an `exec` payload is worth refusing on its own account.
 */
function deniedFlag(argv: readonly string[]): string | undefined {
  for (const word of argv) {
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const name = longFlagName(word);
      if (DENIED_FLAGS.has(name)) return name;
    } else {
      for (const ch of shorthandLetters(word)) {
        if (DENIED_SHORTHANDS.has(ch)) return `-${ch}`;
      }
    }
  }
  return undefined;
}

/**
 * The interactive-session flag the command carries, or undefined. Scanned from index 0, because
 * kubectl parses flags on both sides of the verb and issues a byte-identical request for
 * `-it exec web-1 -- sh` as for the post-verb spelling. Scanning stops at `--`: after it the
 * words belong to the program inside the container, where `ls -t` is a sort order and not a
 * terminal request.
 *
 * Presence decides, in any spelling. `--tty=false` is therefore refused as well: parsing Go's
 * boolean spellings (`0`, `f`, `F`, `FALSE`…) to tell a disabled flag from an enabled one is
 * more machinery than the case is worth, and the reason names the flag it saw, so it stays true.
 */
function terminalFlag(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') return undefined;
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const name = longFlagName(word);
      if (TTY_FLAGS.has(name)) return name;
    } else {
      for (const ch of shorthandLetters(word)) {
        if (TTY_SHORTHANDS.has(ch)) return `-${ch}`;
      }
    }
  }
  return undefined;
}

/**
 * The resource kind after the verb (`get secret`), found with the same rule that locates the
 * verb, so there is one implementation of "the first word not consumed as a flag's value" and
 * not two. Correct here because the verb is already resolved by the time kubectl parses these:
 * the arity table it consults holds the verb's own flags. `unknown` means a flag of unknown
 * arity hides the kind, which the caller must fail closed on.
 */
function kindAfterVerb(argv: readonly string[], verbIndex: number): string | 'none' | 'unknown' {
  const tail = argv.slice(verbIndex + 1);
  const at = locateVerb(tail);
  if (at.kind === 'verb') return tail[at.index]!;
  return at.kind === 'none' ? 'none' : 'unknown';
}

/**
 * The subcommand after the verb (`auth can-i`), `none`, or `unknown` when a flag the gate cannot
 * account for hides it.
 *
 * NOT the same rule as the kind position, and deliberately stricter. cobra resolves a subcommand
 * before the verb's own flags exist, against a flag set holding only kubectl's global flags, and
 * it eats the word after a flag it does not know — so `kubectl auth -R can-i reconcile -f x`
 * routes to `auth reconcile`, not to `auth can-i`. Only a global flag of known arity is skipped
 * here. `-n prod` stays readable, which is exactly why cobra reads that one correctly too.
 *
 * Scans only after the verb, which is the same region bug the other scans had — a word-eating
 * flag before the verb could hide a subcommand from it. Live only for a verb that defines its own
 * boolean flags, which neither `auth` nor `cluster-info` does, and such an argv has a positional
 * before the verb, which `classify` refuses to allow on its own account.
 */
function subcommandAfterVerb(argv: readonly string[], verbIndex: number): string | 'none' | 'unknown' {
  let i = verbIndex + 1;
  while (i < argv.length) {
    const word = argv[i]!;
    if (word === '--') return 'unknown'; // what follows is positional by a rule cobra owns
    if (!isFlag(word)) return word;
    if (word.startsWith('--')) {
      const name = longFlagName(word);
      const known = GLOBAL_VALUE_FLAGS.has(name) || GLOBAL_BOOL_FLAGS.has(name);
      if (!known) return 'unknown';
      // `--flag=value` is self-contained; otherwise a value flag takes the next word.
      i += name !== word || GLOBAL_BOOL_FLAGS.has(name) ? 1 : 2;
    } else {
      const letters = shorthandLetters(word);
      if (letters.length === 0) return 'unknown';
      for (const ch of letters) if (!GLOBAL_SHORTHANDS.has(ch)) return 'unknown';
      const last = letters[letters.length - 1]!;
      // A glued value (`-nprod`, `-n=prod`) is self-contained; a bare `-n` takes the next word.
      const glued = word.length - 1 > letters.length;
      i += shortFlagTakesValue(last) && !glued ? 2 : 1;
    }
  }
  return 'none';
}

/**
 * Every `--raw` value in the argv, in order; `''` for a `--raw` carrying no path. Two reasons
 * this scans the whole argv from index 0, like deniedFlag: kubectl parses flags on BOTH sides of
 * the verb, so `--raw=/version --raw=<secrets> get` put the flags where a post-verb scan never
 * looked; and kubectl keeps the LAST of several, so reading only the first inspected `/version`
 * while the API server was sent the SecretList. The caller refuses more than one outright.
 */
function rawPaths(argv: readonly string[]): string[] {
  const paths: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') break;
    if (word === '--raw') paths.push(argv[i + 1] ?? '');
    else if (word.startsWith('--raw=')) paths.push(word.slice('--raw='.length));
  }
  return paths;
}

/**
 * The file-or-kustomization flag the command carries, or undefined. Scanned from index 0 for the
 * same reason: `kubectl -f secret.yaml get` really does read the file, and a post-verb scan
 * missed it precisely because `-f` IS in the arity table, so the verb resolved cleanly past it.
 */
function fileFlag(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') return undefined;
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const name = longFlagName(word);
      if (FILE_FLAGS.has(name)) return name;
    } else {
      for (const ch of shorthandLetters(word)) {
        if (FILE_FLAGS.has(`-${ch}`)) return `-${ch}`;
      }
    }
  }
  return undefined;
}

/** True when the resource argument names Secrets, in any of kubectl's spellings. */
function namesSecrets(kind: string): boolean {
  return kind
    .toLowerCase()
    .split(',')
    .some((one) => {
      const type = one.trim().split('/')[0]!.trim();
      return type === 'secret' || type === 'secrets'
        || type.startsWith('secret.') || type.startsWith('secrets.');
    });
}

/**
 * How a `--raw` read is classified: by an allowlist of paths, with Secrets called out. The path
 * itself is never quoted into the reason — it is caller-controlled text that a dialog would
 * render, and the dialog already shows the command it came from.
 */
function classifyRaw(path: string): Decision {
  const route = path.split('?')[0]!;
  if (route.includes('/secrets')) {
    return confirm('--raw reads a path under /secrets, which returns Secret data');
  }
  // `/openapi/v3/` is the one unbounded prefix, and the check is on the literal text, so an
  // escape or an empty segment could ride it to somewhere the server resolves differently.
  if (route.split('/').includes('..') || route.includes('%') || route.includes('//')) {
    return confirm('the --raw path is encoded or walks out of its prefix, so where it would read cannot be known');
  }
  if (RAW_ALLOWED.has(route) || RAW_ALLOWED_PREFIXES.some((p) => route.startsWith(p))) {
    return ALLOW;
  }
  return confirm('the --raw path is not one of the endpoints that read without asking');
}

/**
 * True when the verb's own parser would see an argument BEFORE the word cobra dispatches on.
 *
 * The two locators answer different questions, and the gap between them is exactly this hazard.
 * `locateVerb` walks with the verb's flag arity and stops at the first word that is neither a
 * flag nor a flag's value; `locateCommandName` walks with root's and stops at the word cobra
 * dispatches on. When they land on the same word, nothing is stranded. When they differ, the
 * words in between reach the verb as arguments: in `-A secrets get -o yaml`, cobra eats
 * `secrets` and resolves `get`, but `-A` is a BOOLEAN to get, so `secrets` is not a flag value —
 * it is the resource, and the command dumps every Secret in every namespace.
 *
 * Asking it this way rather than "is any word before the name a non-flag" matters: the latter is
 * true of `-n prod get pods`, where `prod` is the namespace's value and nothing is stranded at
 * all. An ambiguous or absent verb counts as stranded, which is the fail-closed answer.
 */
function strandedPositional(argv: readonly string[], nameIndex: number): boolean {
  const at = locateVerb(argv);
  return at.kind !== 'verb' || at.index !== nameIndex;
}

/* ------------------------------------------------------------------ secret exposure */

/**
 * Per verb: can THIS VERB'S OWN output carry Secret material, with nothing in the argv saying
 * so? `[stdout, stderr]`. The flag-driven exposure (`-o jsonpath`, `-f`, `--raw`, a Secret
 * resource argument, `--v>=6`) is added on top of this in `secretExposure`.
 *
 * Every command in `kubectl --help` (v1.36.1) is listed, and a test pins this table against
 * `KUBECTL_VERBS` key by key: a verb added to the command model must state its answer here
 * rather than inherit a default. The default for a verb NOT in the table is both-true, because
 * that is a krew plugin — `kubectl view-secret` is a real one, and a third-party binary's
 * output cannot be reasoned about at all.
 *
 * Notes on the true entries, which are the ones worth arguing about:
 *   config       the densest credential command there is; `config view` and `config view --raw`
 *                print the whole kubeconfig, tokens and client keys included. Rejected outright
 *                this milestone, and marked anyway so that is not what is protecting anyone.
 *   kuberc       rewrites the credential-plugin policy and prints it back.
 *   kubectl      the help alias; it is refused, and an argv naming it is not understood.
 *   plugin, proxy  a third-party binary, and an unauthenticated API listener.
 *   edit         dumps the live object into an editor buffer; refused for other reasons.
 *   exec, attach, debug, port-forward  both streams belong to the workload, which may print a
 *                mounted service-account token or `env` on either one.
 *   cp           `kubectl cp pod:/var/run/secrets/... -` writes container files to stdout.
 *   kustomize    renders local manifests, `secretGenerator` output included, from a directory
 *                the gate never saw and no `-f`/`-k` names.
 *
 * Stated limit: `logs` is false. An application that prints its own credentials puts them in a
 * log stream, and the gate cannot see that; marking every log stream would leave the trace with
 * nothing in it, which is the cost that is not worth paying for a guess.
 */
const VERB_OUTPUT: Readonly<Record<string, readonly [stdout: boolean, stderr: boolean]>> = {
  'annotate': [false, false],
  'api-resources': [false, false],
  'api-versions': [false, false],
  'apply': [false, false],
  'attach': [true, true],
  'auth': [false, false],
  'autoscale': [false, false],
  'certificate': [false, false],
  'cluster-info': [false, false],
  'completion': [false, false],
  'config': [true, true],
  'cordon': [false, false],
  'cp': [true, false],
  'create': [false, false],
  'debug': [true, true],
  'delete': [false, false],
  'describe': [false, false],
  'diff': [false, false],
  'drain': [false, false],
  'edit': [true, true],
  'events': [false, false],
  'exec': [true, true],
  'explain': [false, false],
  'expose': [false, false],
  'get': [false, false],
  'kubectl': [true, true],
  'kuberc': [true, true],
  'kustomize': [true, false],
  'label': [false, false],
  'logs': [false, false],
  'patch': [false, false],
  'plugin': [true, true],
  'port-forward': [true, true],
  'proxy': [true, true],
  'replace': [false, false],
  'rollout': [false, false],
  'run': [false, false],
  'scale': [false, false],
  'set': [false, false],
  'taint': [false, false],
  'top': [false, false],
  'uncordon': [false, false],
  'version': [false, false],
  'wait': [false, false],
};

/** Nothing about this argv is understood, so neither stream can be shown to be safe. */
const EXPOSED: SecretExposure = { stdout: true, stderr: true };
/** A krew plugin: a third-party binary whose output cannot be reasoned about. */
const EXPOSED_PLUGIN: readonly [boolean, boolean] = [true, true];

/**
 * Verbs whose stdout is API schema documentation rather than object data, which no flag of
 * theirs can change: `explain` has no `--raw`, no `-f` and no template output (its `-o` takes
 * `plaintext` or `plaintext-openapiv2`), and its argument is a resource TYPE, never a live
 * object — `kubectl explain secret` prints the Secret schema and not one Secret. So the flag
 * rules below are skipped for it, instead of marking every `explain secret` as Secret output.
 */
const DOCUMENTATION_VERBS: ReadonlySet<string> = new Set(['explain']);

/**
 * Output formats the redactor can reduce, because the text is a document with field names in
 * it. Every other format — `jsonpath`, `jsonpath-file`, `jsonpath-as-json`, `go-template`,
 * `go-template-file`, `custom-columns`, `custom-columns-file`, `--template`, and any format
 * this list has not met — prints bare values with no structure, so there is nothing for the
 * redactor to recognise and caller context is the only defence. Unknown formats count as bare.
 */
const STRUCTURED_FORMATS: ReadonlySet<string> = new Set(['json', 'yaml', 'wide', 'name', 'table', '']);

/**
 * The value glued to the end of a shorthand cluster (`-ojson`, `-o=json`, `-Av9`), or undefined
 * when the cluster carries none and the value is the next word. Counted from the letters, not
 * searched for: `-ojson` contains a second `o` inside `json`, and looking for the last one read
 * the format as `n`.
 */
function gluedValue(word: string, letterCount: number): string | undefined {
  const glued = word.slice(1 + letterCount).replace(/^=/, '');
  return glued === '' ? undefined : glued;
}

/** The value of `-o`/`--output` in any spelling, or `undefined` when the word is not one. */
function outputValue(argv: readonly string[], i: number): string | undefined {
  const word = argv[i]!;
  const name = longFlagName(word);
  if (name === '--output' || name === '-o') {
    return word.includes('=') ? word.slice(word.indexOf('=') + 1) : argv[i + 1];
  }
  if (word.startsWith('--')) return undefined;
  const letters = shorthandLetters(word);
  // `-o` takes a value, so shorthandLetters stops at it: it can only be the last letter.
  if (letters[letters.length - 1] !== 'o') return undefined;
  return gluedValue(word, letters.length) ?? argv[i + 1];
}

/** True when the command's stdout is bare values rather than a document. Scans past `--` too. */
function bareValueOutput(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (!isFlag(word)) continue;
    // `--template` is go-template's other spelling and carries the template itself.
    if (longFlagName(word) === '--template') return true;
    const value = outputValue(argv, i);
    if (value === undefined) continue;
    if (!STRUCTURED_FORMATS.has(value.split('=')[0]!.trim().toLowerCase())) return true;
  }
  return false;
}

/**
 * klog verbosity high enough to put wire data on stderr. 6 logs request URLs, 7 logs request
 * headers and 8 logs response bodies, so 6 is the conservative threshold rather than 8.
 * `--vmodule` sets per-file levels this cannot evaluate, and a level that will not parse is
 * unreadable: both count as high. Scans the whole argv, `--` included, which over-withholds
 * only a trace's stderr for a `-v 9` meant for a program inside a container.
 */
const VERBOSE_STDERR_AT = 6;

function verboseStderr(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (!isFlag(word)) continue;
    const name = longFlagName(word);
    if (name === '--vmodule') return true;
    let value: string | undefined;
    if (name === '--v' || name === '-v') {
      value = word.includes('=') ? word.slice(word.indexOf('=') + 1) : argv[i + 1];
    } else if (!word.startsWith('--')) {
      const letters = shorthandLetters(word);
      if (letters[letters.length - 1] !== 'v') continue;
      value = gluedValue(word, letters.length) ?? argv[i + 1];
    }
    if (value === undefined) continue;
    const level = Number(value.trim());
    if (!Number.isFinite(level) || level >= VERBOSE_STDERR_AT) return true;
  }
  return false;
}

/**
 * `--attach` in any spelling, which only `run` defines. Presence decides, as with `terminalFlag`
 * and for the same reason: telling Go's `--attach=0`/`f`/`FALSE` from an enabled one is more
 * machinery than the case is worth. Stops at `--`, after which the words are the container's.
 */
function attachFlag(argv: readonly string[]): boolean {
  for (const word of argv) {
    if (word === '--') return false;
    if (isFlag(word) && word.startsWith('--') && longFlagName(word) === '--attach') return true;
  }
  return false;
}

/** True when `--raw` reads anything beyond the endpoints that are known to carry no object data. */
function rawTouchesSecrets(argv: readonly string[]): boolean {
  const raws = rawPaths(argv);
  if (raws.length === 0) return false;
  if (raws.length !== 1) return true; // kubectl reads the last; which one that is, is the hazard
  const path = raws[0]!;
  return path === '' || classifyRaw(path).decision !== 'allow';
}

/**
 * Whether this argv's output may carry Secret material, per stream. Computed across every
 * branch the gate has, because `namesSecrets` alone misses `--raw /…/secrets/…`, `-f
 * secret.yaml`, a template format and a krew plugin, all of which the gate decides elsewhere.
 */
function secretExposure(argv: readonly string[]): SecretExposure {
  const at = locateCommandName(argv);
  if (at.kind === 'none') return EXPOSED;
  const verb = argv[at.index]!;
  if (!COMMAND_NAME.test(verb)) return EXPOSED;

  const own = VERB_OUTPUT[verb] ?? EXPOSED_PLUGIN;
  // `kubectl run -i` attaches: kubectl's own help says --attach defaults to TRUE when --stdin is
  // set, so from here it is `attach` by another name, and both streams become the workload's.
  // `run` is not in SESSION_VERBS, so nothing refuses the -i either (noted in the report).
  const attaching = verb === 'run' && (terminalFlag(argv) !== undefined || attachFlag(argv));
  const stderr = own[1] || attaching || verboseStderr(argv);
  if (own[0]) return { stdout: true, stderr };
  if (DOCUMENTATION_VERBS.has(verb)) return { stdout: false, stderr };

  // `cluster-info dump` writes every namespace's state, and a subcommand the gate cannot read
  // is not a plain cluster-info either.
  const dumping = verb === 'cluster-info' && subcommandAfterVerb(argv, at.index) !== 'none';
  // `kubectl create token <sa>` writes a raw service-account JWT to stdout — kubectl's own help
  // calls it "Request a service account token" — and a bare JWT has no structure to recognise.
  // An unreadable subcommand cannot be shown not to be that one.
  const minting = verb === 'create' && ['token', 'unknown'].includes(subcommandAfterVerb(argv, at.index));
  const kind = kindAfterVerb(argv, at.index);
  const stdout = attaching
    || dumping
    || minting
    || bareValueOutput(argv)
    // The resource comes from a file or kustomization nobody read: `apply -f secret.yaml -o yaml`
    // echoes the Secret's data, and `-f` is the only argv signal there.
    //
    // `diff` is exempt, and only `diff`. `-f`/`-k` is the ONLY way to invoke it, so this rule
    // withheld 100% of diff output and left `redactDiff` — which withholds a diff section unless
    // its header names a non-Secret kind and nothing in it matches /secret/i — unreachable. Dead
    // code in a redaction layer is worse than exercised code, because nothing keeps it honest,
    // and FILE_READ_VERBS above already delegates the diff hazard to redaction at capture. Every
    // other rule here still applies to diff: `-o`, a template, `--raw`, `--v`, a Secret argument.
    || (verb !== 'diff' && fileFlag(argv) !== undefined)
    || rawTouchesSecrets(argv)
    // A Secret resource argument, for ANY verb: `create secret generic … -o yaml` and
    // `patch secret db … -o yaml` echo the object they wrote, data included.
    || (kind !== 'none' && (kind === 'unknown' || namesSecrets(kind)))
    // A word kubectl hands to the verb as a resource argument hides what is being read.
    || strandedPositional(argv, at.index);
  return { stdout, stderr };
}

/**
 * Decide what the frozen argv needs, and say whether its output may carry Secret material.
 * `grants` names krew plugins the user has trusted once and for all; a grant never covers a
 * built-in verb, a denied flag, or an argv the gate cannot read.
 *
 * `touchesSecrets` is computed from the argv alone, independently of the decision, so it is
 * right for a reject too: a verb this milestone refuses outright (`config view --raw`) must
 * still be marked, or un-rejecting it later would silently start retaining credentials.
 */
export function classify(argv: readonly string[], grants: Grants): Classification {
  return attach(decide(argv, grants), secretExposure(argv));
}

/** Frozen, like the decisions: a caller must not be able to re-decide anyone else's answer. */
function attach(d: Decision, touchesSecrets: SecretExposure): Classification {
  return Object.freeze({ ...d, touchesSecrets: Object.freeze(touchesSecrets) }) as Classification;
}

function decide(argv: readonly string[], grants: Grants): Decision {
  const denied = deniedFlag(argv);
  if (denied !== undefined) {
    return reject(`${denied} is rejected for every caller; the app supplies the target and its credentials`);
  }

  // The word cobra will dispatch on, which a flag before the verb can move: see
  // locateCommandName. Classifying locateVerb's answer here let `--force events delete --all`
  // allow, because `--force` is a boolean to the verb and a word-eater to root.
  const at = locateCommandName(argv);
  if (at.kind === 'none') return reject('the command has no verb, so there is nothing to classify');
  const verb = argv[at.index]!;

  // Not echoed into the reason: a word of this shape is the one thing here that may be arbitrary.
  if (!COMMAND_NAME.test(verb)) {
    return reject('the verb is not a valid kubectl command or plugin name');
  }

  const never = REJECTED_VERBS.get(verb);
  if (never !== undefined) return reject(never);

  const decided = classifyVerb(argv, at.index, verb, grants);
  // Every allow passes one last gate. Guarding the decision rather than each resource rule keeps
  // the position closed for the next rule that depends on what is being read, instead of closing
  // one spelling of it: moving the classification point to the dispatched word (which was right)
  // left the eaten positional outside every region the gate inspects.
  if (decided.decision === 'allow' && strandedPositional(argv, at.index)) {
    return confirm('a word before the verb becomes a resource argument, so what is being read cannot be known');
  }
  return decided;
}

/** The verb's own policy. Only reached for a verb that is not rejected outright. */
function classifyVerb(
  argv: readonly string[],
  verbIndex: number,
  verb: string,
  grants: Grants,
): Decision {
  if (SESSION_VERBS.has(verb)) {
    const tty = terminalFlag(argv);
    if (tty !== undefined) {
      return reject(
        `${tty} asks for a terminal, and interactive sessions are not supported in this milestone`,
      );
    }
    return confirm(`kubectl ${verb} acts directly on a live workload`);
  }

  if (verb === 'auth') {
    // `auth can-i` only asks the server a question; `auth reconcile` writes RBAC.
    return subcommandAfterVerb(argv, verbIndex) === 'can-i'
      ? ALLOW
      : confirm('only kubectl auth can-i is read-only; the other auth subcommands write RBAC');
  }

  if (READ_VERBS.has(verb) || WRITES_NOTHING.has(verb)) {
    // Plain `cluster-info` is the only form that reads: `dump` emits every namespace's logs and
    // writes them where `--output-directory` says. Inverted on purpose, so that a subcommand the
    // gate cannot read confirms instead of falling through to the allow below.
    if (verb === 'cluster-info' && subcommandAfterVerb(argv, verbIndex) !== 'none') {
      return confirm('only plain kubectl cluster-info is a read; cluster-info dump emits broad cluster state and can write it to disk');
    }
    const raws = rawPaths(argv);
    if (raws.length > 1) {
      return reject('--raw is given more than once and kubectl would read the last one; nothing legitimate needs two');
    }
    if (raws.length === 1) {
      // kubectl ignores resource arguments when `--raw` is given, so the path is the whole read.
      const path = raws[0]!;
      return path === '' ? confirm('--raw carries no path, so what it would read cannot be known') : classifyRaw(path);
    }
    if (FILE_READ_VERBS.has(verb) && fileFlag(argv) !== undefined) {
      return confirm('the resource comes from a file, so whether it names Secrets cannot be known');
    }
    if (verb === 'get' || verb === 'describe') {
      const kind = kindAfterVerb(argv, verbIndex);
      if (kind === 'unknown') {
        return confirm('a flag of unknown arity hides which resource is being read, which may be Secrets');
      }
      if (kind !== 'none' && namesSecrets(kind)) {
        return confirm(`kubectl ${verb} on Secrets returns credentials`);
      }
    }
    return ALLOW;
  }

  if (DESTRUCTIVE_VERBS.has(verb)) return confirm(`kubectl ${verb} can change cluster state`);

  if (KUBECTL_VERBS.has(verb)) {
    // A test pins that no verb reaches this. It exists so that a built-in added to the command
    // model but not to the tables above confirms, instead of being treated as a plugin — which
    // a grant could then allow.
    return confirm(`kubectl ${verb} is a kubectl command this milestone has not classified`);
  }

  if (grants.plugins.includes(verb)) return ALLOW;
  // Safe to quote: COMMAND_NAME above has already restricted the verb to a command-name shape.
  return confirm(
    `${verb} is not a known kubectl command, so it would run the plugin binary kubectl-${verb}`,
  );
}

/** Domain separation: this key is the launch token, which is also used as a bearer. */
const APPROVAL_CONTEXT = 'kubectlman/approval/v1';

/**
 * One unambiguous string for an argv array. Length-prefixed, so no two different arrays encode
 * alike: `['a','b']`, `['ab']` and `['a b']` must never share an approval.
 */
function encodeArgv(argv: readonly string[]): string {
  let out = APPROVAL_CONTEXT;
  for (const word of argv) out += `\n${Buffer.byteLength(word, 'utf8')}:${word}`;
  return out;
}

/**
 * The launch token is 32 random bytes as hex. Anything much shorter is not a launch token, and
 * an empty one would make every approval forgeable — silently, which is the part that matters.
 */
const MIN_SECRET_LENGTH = 16;

function requireSecret(secret: string): string {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new TypeError('an approval needs the launch secret; this one is missing or too short');
  }
  return secret;
}

/**
 * An approval bound to this exact argv and this launch: an HMAC-SHA256 over the argv array
 * keyed by the service's launch token. Approval cannot transfer between commands, and does not
 * survive a relaunch, because the key does not.
 */
export function approvalToken(argv: readonly string[], secret: string): string {
  return crypto.createHmac('sha256', requireSecret(secret)).update(encodeArgv(argv)).digest('hex');
}

/**
 * Constant-time check that `token` approves exactly this argv under this launch secret. Any
 * token that is not a string is false, not a throw: the value arrives from a request body, and
 * failing closed must not depend on every caller remembering to wrap this in a try.
 */
export function checkApproval(argv: readonly string[], token: string, secret: string): boolean {
  // approvalToken checks the secret, so a missing launch secret still throws here.
  const want = crypto.createHash('sha256').update(approvalToken(argv, secret)).digest();
  if (typeof token !== 'string') return false;
  // Hashed too, so that a token of the wrong length compares in constant time rather than throwing.
  const given = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(given, want);
}
