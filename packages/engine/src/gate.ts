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
import {
  clusterArity, copyDirection, filePathSites, flagValueAt, GLOBAL_FLAG_ARITY, isFlag, isRelativeFilePath, isRemotePath,
  KUBECTL_VERBS, localPathSites, locateCommandName, locateVerb, longFlagName, shortFlagTakesValue,
  shorthandLetters, unknownFlag,
} from './command.js';
import { namesOneFile } from './paths.js';

/**
 * Whether a command's output can carry Secret material, per stream. Not optional, and not a
 * default: `redactText` cannot infer it, because a `-o jsonpath='{.data.password}'` stream is
 * bare Secret values with no structure to recognise, so the caller's knowledge of the argv is
 * the only defence. Per stream because `--v>=6` puts response bodies on stderr while stdout
 * stays benign, and one bit would withhold the whole of `get pods --v=8`.
 *
 * True means "do not retain this stream": the runner passes it to `redactText` as
 * `secretContext`, which withholds the stream from the trace. It never means "do not show it".
 *
 * `bare` is there when stdout is only marked for its format: see `bareValueOutput`. It is for saying why,
 * and what to use instead. It decides nothing.
 */
export type SecretExposure = { readonly stdout: boolean; readonly stderr: boolean; readonly bare?: true };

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
 *
 * `alpha` is here because nobody can say what is in it. It is a staging area whose contents
 * change between kubectl releases — empty on v1.38.0, and a command kubectl lists NOWHERE, so the
 * generator confirms it by probe. Rejecting is the one answer that stays true across versions: a
 * confirmation would have to describe a command this app has never seen.
 */
const REJECTED_VERBS: ReadonlyMap<string, string> = new Map([
  ['alpha', 'kubectl alpha stages unreleased commands and holds something different in every release, so this app classifies none of them'],
  ['config', 'kubectl config rewrites the kubeconfig this app depends on'],
  ['kuberc', 'kubectl kuberc rewrites the credential-plugin policy this app depends on'],
  ['proxy', 'the app runs its own proxy chain; a caller-launched proxy would open a second, unauthenticated loopback listener'],
  ['plugin', 'kubectl plugin runs a third-party binary, outside the verified-binary boundary'],
  ['kubectl', 'kubectl is the help alias, not a verb; the argv must not include the binary name'],
  ['edit', 'kubectl edit opens in the editor of the app, so send it from its window. Anywhere else, patch, replace and apply do the same job'],
]);

/**
 * Reads cluster or local state and writes nothing.
 *
 * `help` and `options` are kubectl's own built-ins and print text and nothing else. They went
 * missing from the command list while that list was hand-written, and the consequence was not the
 * decision — the fallback already confirmed them — but that a plugin GRANT named `help` allowed
 * them, which is the one property the built-in fallback exists to prevent. They are inert, so
 * nothing came of it; a grant covering a built-in is the kind of thing that must not be reachable
 * at all, not the kind that is fine because today's built-in is harmless.
 */
const READ_VERBS: ReadonlySet<string> = new Set([
  'api-resources', 'api-versions', 'cluster-info', 'completion', 'describe', 'diff', 'events',
  'explain', 'get', 'help', 'kustomize', 'logs', 'options', 'top', 'version',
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

/** Verbs that act on a live workload. The first three may ask for a terminal: see `asksForTerminal`. */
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
  '--server', '--proxy-url', '--cluster', '--kubeconfig', '--context', '--user',
  // Supply credentials directly.
  '--token', '--username', '--password', '--client-certificate', '--client-key',
  // Weaken or redirect server verification.
  '--insecure-skip-tls-verify', '--tls-server-name', '--certificate-authority',
  // Impersonate.
  '--as', '--as-group', '--as-uid', '--as-user-extra',
  // Write files from any verb, read verbs included. The log ones are from before v1.26.
  '--profile', '--profile-output', '--cache-dir', '--log-file', '--log-dir',
  // App-owned.
  '--kuberc', '--request-timeout',
]);

/** Denied one-letter spellings. `-s` is kubectl's shorthand for `--server`. */
const DENIED_SHORTHANDS: ReadonlySet<string> = new Set(['s']);

/**
 * kubectl's global flags that are NOT denied outright, by arity — every global flag a subcommand
 * scan can legitimately meet. Most of what `kubectl options` lists is in DENIED_FLAGS above and
 * is rejected before any scan below runs; a test pins that no global flag of either kind can hide
 * a subcommand.
 *
 * DERIVED from the generated flag table and this file's own denial list, not written out. Written
 * out, these were a third copy of kubectl's global flags, and the test that swept "all 29 global
 * flags" read from a fourth. Subtracting one hand-written set from another leaves nothing for a
 * missing flag to be caught by.
 */
const notDenied = (flag: string): boolean =>
  !DENIED_FLAGS.has(flag) && !(flag.length === 2 && DENIED_SHORTHANDS.has(flag[1]!));
const globalsOfArity = (want: 'value' | 'bool'): ReadonlySet<string> =>
  new Set(
    [...GLOBAL_FLAG_ARITY]
      .filter(([flag, arity]) => arity === want && flag.startsWith('--') && notDenied(flag))
      .map(([flag]) => flag),
  );
const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = globalsOfArity('value');
const GLOBAL_BOOL_FLAGS: ReadonlySet<string> = globalsOfArity('bool');
/**
 * The one-letter spellings of the global flags, `-s` included although it never arrives: it is
 * denied before any scan reaches this, and leaving it in keeps the set a statement about kubectl
 * rather than about this file's policy.
 */
const GLOBAL_SHORTHANDS: ReadonlySet<string> = new Set(
  [...GLOBAL_FLAG_ARITY.keys()].filter((f) => !f.startsWith('--') && f.length === 2).map((f) => f[1]!),
);

/**
 * Flags that take the resource from a file or a kustomization instead of naming a kind, so the
 * gate cannot see whether it is a Secret: `get -f secret.yaml -o yaml` prints live Secret data.
 */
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

/**
 * The first denied flag anywhere in the argv, in either spelling, or undefined. The whole argv is
 * scanned, both sides of the verb, because the worst capabilities are global flags on a read verb
 * and a global flag may precede the verb. Words after a `--` separator are scanned too: kubectl's
 * own parser stops there, so this over-refuses rather than under-refuses — the safe direction,
 * and a credential flag inside an `exec` payload is worth refusing on its own account.
 *
 * `verb` is the DISPATCHED command name, which is why this now runs after the name is located
 * rather than before. Reading a shorthand cluster needs it: in `kubectl logs -ps web-1`, `-p` is
 * `--previous` — a boolean on `logs` — so the cluster continues and `-s` is `--server`, and a
 * walker that stopped at `-p` because some OTHER command defines it as value-taking would have
 * handed a caller-chosen API server straight through. `-ojson` is the mirror image: on `get`, `-o`
 * takes the glued value and there is no `s` in the cluster at all.
 */
function deniedFlag(argv: readonly string[], verb?: string): string | undefined {
  for (const word of argv) {
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const name = withDashes(longFlagName(word));
      if (DENIED_FLAGS.has(name)) return name;
    } else {
      for (const ch of shorthandLetters(word, verb)) {
        if (DENIED_SHORTHANDS.has(ch)) return `-${ch}`;
      }
    }
  }
  return undefined;
}

/** kubectl reads `--as_group` as `--as-group`. */
const withDashes = (flag: string): string => flag.replaceAll('_', '-');

/**
 * The first flag of kubectl's written with an underscore. Every table here and in the command model has
 * the one with dashes, so the other would be a flag nobody knows. None of kubectl's own has one.
 */
function underscored(argv: readonly string[]): string | undefined {
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).filter((w) => w.startsWith('--')).map(longFlagName).find((name) => name.includes('_'));
}

/**
 * The interactive-session flag the command carries, or undefined. Scanned from index 0, because
 * kubectl parses flags on both sides of the verb and issues a byte-identical request for
 * `-it exec web-1 -- sh` as for the post-verb spelling. Scanning stops at `--`: after it the
 * words belong to the program inside the container, where `ls -t` is a sort order and not a
 * terminal request.
 *
 * Presence decides, in any spelling. `--tty=false` therefore counts as well: parsing Go's
 * boolean spellings (`0`, `f`, `F`, `FALSE`…) to tell a disabled flag from an enabled one is
 * more machinery than the case is worth, and the reason names the flag it saw, so it stays true.
 */
function terminalFlag(argv: readonly string[], verb?: string): string | undefined {
  return terminalFlags(argv, verb)[0];
}

function terminalFlags(argv: readonly string[], verb?: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') break;
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const name = longFlagName(word);
      if (TTY_FLAGS.has(name)) found.push(name);
    } else {
      for (const ch of shorthandLetters(word, verb)) {
        if (TTY_SHORTHANDS.has(ch)) found.push(`-${ch}`);
      }
    }
  }
  return found;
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
  const at = locateVerb(tail, argv[verbIndex]);
  if (at.kind === 'verb') {
    // An EMPTY word is not a resource kind. `get '' secrets -o yaml` read the kind as `''`, which
    // names no Secret, so it allowed — and the only thing between that and a dump of every Secret
    // was kubectl erroring on the empty type before issuing a request. The gate does not get to
    // rest its answer on another program's error text.
    return tail[at.index] === '' ? 'unknown' : tail[at.index]!;
  }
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
export function rawPaths(argv: readonly string[]): string[] {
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
 * The file-or-kustomization flag the command carries, or undefined. Scanned from index 0, not
 * from the verb: `kubectl -f secret.yaml get` really does read the file, and a post-verb scan
 * missed it precisely because `-f` IS in the arity table, so the verb resolved cleanly past it.
 *
 * A flag only names a file if the dispatched command says it takes one. On `logs`, `-f` is
 * `--follow` and `-p` is `--previous`: booleans that name nothing, and reading them as filenames
 * withheld the output of the single most common command this app will ever run.
 */
function fileFlag(argv: readonly string[]): string | undefined {
  return filePathSites(argv)[0]?.flag;
}

/**
 * The first local path in the argv that is RELATIVE, named for a reason a person reads, or
 * undefined.
 *
 * A relative path means "from where the reader is standing", and the reader is a child of this
 * service — started wherever `npm start` ran, which is nobody's project directory. The branch
 * disagreed with itself here: `kubeconfig.ts` refuses a relative exec `command` for exactly this
 * reason, while a run handed `-f ./deploy.yaml` straight to kubectl and read whatever file of
 * that name happened to sit beside the service.
 *
 * The ruling is that a caller which knows where it is standing resolves the path (the CLI sends
 * its `cwd`, and the service resolves against it before this runs), and a caller which does not —
 * a browser has no working directory at all — is told so. Refusing is the only honest answer
 * left: reading a different file of the same name is the one outcome nobody can detect.
 *
 * `localPathSites`, not `filePathSites`: three paths sat outside the file-flag view and resolved
 * against the service's directory all the same — `cp ./local pod:/remote`, whose entire purpose
 * is local paths, `cluster-info dump --output-directory=./out`, and `kustomize ./overlay` with
 * the directory `kustomize` defaults to when none is named. Making an exception of any of them
 * would rebuild the inconsistency the file-flag fix removed.
 */
function relativeLocalPath(argv: readonly string[], platform: NodeJS.Platform): string | undefined {
  return localPathSites(argv).find((s) => isRelativeFilePath(s.value, platform))?.what;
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
 * Whether a resource after the first is a Secret: `get cm/app secret/db`. Only as `type/name`, because
 * otherwise these are names. After a flag nobody knows the next word counts as well.
 */
function namesSecretLater(argv: readonly string[], verbIndex: number): boolean {
  let plain = false;
  for (let i = verbIndex + 1; i < argv.length; i++) {
    const word = argv[i]!;
    if (!plain && word === '--') plain = true;
    else if (!plain && isFlag(word)) i += clusterArity(word, argv[verbIndex]) === 'value' ? 1 : 0;
    else if (word.includes('/') && namesSecrets(word)) return true;
  }
  return false;
}

/**
 * What a `kustomize` does besides printing what one folder makes, or undefined. With a flag of its own it
 * can start helm or a program that is named on the line, write a file, or read outside that folder.
 */
function kustomizeAlso(argv: readonly string[], verbIndex: number, platform: NodeJS.Platform): string | undefined {
  for (let i = verbIndex + 1; i < argv.length; i++) {
    const word = argv[i]!;
    if (!isFlag(word)) {
      if (word !== '--' && !namesOneFile(word, platform)) return FETCHES;
      continue;
    }
    const name = word.startsWith('--') ? longFlagName(word) : word.slice(0, 2);
    if (!GLOBAL_FLAG_ARITY.has(name)) return `with ${name} it can start other programs, write files or read outside that folder`;
    if (clusterArity(word, 'kustomize') === 'value') i += 1;
  }
  return undefined;
}
const FETCHES = 'it fetches a file from an address on the internet, which tells whoever runs that what was asked';

/** A flag with a template in a file: `-o jsonpath-file=…`. Its name says so. */
const templateFile = (argv: readonly string[], verb: string): boolean =>
  argv.some((_, i) => flagValueAt(argv, i, '--output', 'o', verb)?.split('=')[0]!.includes('file') === true);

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
 *
 * The walk is done with the DISPATCHED verb's own flag arity, which is the arity kubectl parses
 * these words with once cobra has resolved the command — so this asks the question it means to
 * ask. It could not ask it before: `command.ts` held verb-INDEPENDENT tables, so the walk skewed
 * from the verb's real flags and the guard's soundness rested on that skew being small. Three
 * instances were recorded. All three come out right here, and each needs a different half of the
 * answer, which is why nothing narrower works:
 *
 *   `-f web-1 logs`       `-f` is `--follow`, a BOOLEAN, on logs, so `web-1` really is stranded
 *                         as the pod name -> confirm. A root-only view also gets this one, by
 *                         knowing nothing about `-f`.
 *   `--raw /openapi/v3 get`  `--raw` takes a value on `get`, so nothing is stranded and the raw
 *                         allowlist decides -> allow, matching the `--raw=` spelling. A root-only
 *                         view calls `--raw` unknown and refuses it, which is the inconsistency
 *                         that was recorded.
 *   `-nprod get pods`     a glued shorthand is self-contained, so nothing is stranded -> allow,
 *                         matching `get pods -nprod`. Needs the cluster read letter by letter.
 *
 * And the Critical it exists for stays closed: in `-A secrets get -o yaml`, cobra eats `secrets`
 * and resolves `get`, but `-A` is a boolean to `get`, so `secrets` is the resource argument, the
 * two locators land on different words, and the dump is refused.
 */
function strandedPositional(argv: readonly string[], nameIndex: number): boolean {
  const at = locateVerb(argv, argv[nameIndex]);
  return at.kind !== 'verb' || at.index !== nameIndex;
}

/* ------------------------------------------------------------------ secret exposure */

/**
 * Per verb: can THIS VERB'S OWN output carry Secret material, with nothing in the argv saying
 * so? `[stdout, stderr]`. The flag-driven exposure (`-o jsonpath`, `-f`, `--raw`, a Secret
 * resource argument, `--v>=6`) is added on top of this in `secretExposure`.
 *
 * Every command in `kubectl --help` (v1.38.0) is listed, and a test pins this table against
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
 *   kustomize    renders local manifests, `secretGenerator` output included, from a directory
 *                the gate never saw and no `-f`/`-k` names.
 *
 * Stated limit: `logs` is false. An application that prints its own credentials puts them in a
 * log stream, and the gate cannot see that; marking every log stream would leave the trace with
 * nothing in it, which is the cost that is not worth paying for a guess.
 */
const VERB_OUTPUT: Readonly<Record<string, readonly [stdout: boolean, stderr: boolean]>> = {
  // Unknown surface, so exposed on both streams, exactly as the other refused verbs are treated.
  'alpha': [true, true],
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
  // What tar says. The file goes to a file, also with `-`, which makes one called `-`. Measured.
  'cp': [false, false],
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
  // Text about commands, from the binary itself. No cluster is contacted and no object is printed.
  'help': [false, false],
  'options': [false, false],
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
 * Verbs whose stdout is API schema documentation rather than object data: `explain`'s argument is
 * a resource TYPE, never a live object — `kubectl explain secret` prints the Secret schema and not
 * one Secret. So the Secret-resource rule below does not apply to it, instead of marking every
 * `explain secret` as Secret output.
 */
const DOCUMENTATION_VERBS: ReadonlySet<string> = new Set(['explain']);

/**
 * The flags a documentation verb may carry while its stdout is still schema text, as an
 * ALLOWLIST. kubectl's own global flags are added to it below, since none of them changes what a
 * command prints on stdout (`--v` writes to stderr, and `verboseStderr` already marks that).
 *
 * This list is the whole of the fix for the one path in the redaction layer that returns INPUT
 * rather than a marker. `redactText`'s `documentation` option skips every document reducer, and
 * five separate leaks in this project came from exactly that shape. On v1.36.1 it was airtight
 * ONLY because kubectl refuses `-f`, `--filename`, `--raw` and `--template` on `explain` and
 * accepts no `-o` but `plaintext`/`plaintext-openapiv2` — so the thing holding it shut was
 * another program's flag validation. `kindAfterVerb` above says, about the resource position,
 * that the gate does not get to rest its answer on another program's error text; this keeps the
 * same promise about the output position, by stating the premise as something the argv must
 * satisfy rather than something `explain` is assumed to guarantee.
 *
 * An allowlist rather than a denylist of the four, for the reason `storable()` is one: a flag a
 * later kubectl adds has to be considered before it is exempted, and until then it fails closed.
 * `gate.test.ts` pins this against `KUBECTL_FLAG_TABLE.commands.explain` key by key, so
 * regenerating the table for a kubectl whose `explain` grew a flag turns a test red.
 */
const DOCUMENTATION_FLAGS: ReadonlySet<string> = new Set(['--api-version', '--max-depth', '--recursive', '-R']);

/**
 * The only `-o` values `explain` accepts, verified against v1.38.0: `-o json` is answered
 * "unrecognized format: json", `-o plaintext` exits 0. This cannot be pinned against the flag
 * table, which carries flag names and arity and has nothing to say about a flag's VALUES — which
 * is the second reason the assertions alone would not have been enough.
 */
const DOCUMENTATION_FORMATS: ReadonlySet<string> = new Set(['plaintext', 'plaintext-openapiv2']);

/** The `-o`/`--output` value at `i`, when that is the flag there, as a documentation format. */
function documentationFormat(argv: readonly string[], i: number, verb: string): boolean {
  const value = flagValueAt(argv, i, '--output', 'o', verb);
  return value !== undefined && DOCUMENTATION_FORMATS.has(value.trim().toLowerCase());
}

/** How the reason ends when what makes a command worth a question is that it reads Secrets. */
export const READS_SECRETS = 'on Secrets returns credentials';

/**
 * True when this argv's stdout is API schema documentation and nothing in it could be otherwise:
 * a documentation verb, carrying only flags the list above accounts for.
 *
 * Exported because `run.ts` is the caller that sets `redactText`'s `documentation` option, and it
 * must not re-derive the answer from the verb alone — which is what it did, and which is the gap.
 * Flag knowledge lives on this side of that call, with the table.
 *
 * Fails closed on everything it cannot read: a flag of unknown arity, an unreadable shorthand
 * cluster, an `--output` with no value, and a `--` separator (nothing past it is explain's, and
 * `explain secret -- junk` is not a command kubectl runs). Each of those costs one odd spelling
 * being withheld from the trace while the bytes are still on the user's screen.
 */
export function documentationOutput(argv: readonly string[]): boolean {
  const at = locateCommandName(argv);
  if (at.kind === 'none') return false;
  const verb = argv[at.index]!;
  if (!DOCUMENTATION_VERBS.has(verb)) return false;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') return false;
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const name = longFlagName(word);
      if (name === '--output') {
        if (!documentationFormat(argv, i, verb)) return false;
      } else if (!DOCUMENTATION_FLAGS.has(name) && !GLOBAL_VALUE_FLAGS.has(name) && !GLOBAL_BOOL_FLAGS.has(name)) {
        return false;
      }
      continue;
    }
    const letters = shorthandLetters(word, verb);
    if (letters.length === 0) return false;
    for (const ch of letters) {
      if (ch === 'o') {
        if (!documentationFormat(argv, i, verb)) return false;
      } else if (!DOCUMENTATION_FLAGS.has(`-${ch}`) && !GLOBAL_SHORTHANDS.has(ch)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Output formats the redactor can reduce, because the text is a document with field names in
 * it. Every other format — `jsonpath`, `jsonpath-file`, `jsonpath-as-json`, `go-template`,
 * `go-template-file`, `custom-columns`, `custom-columns-file`, `--template`, and any format
 * this list has not met — prints bare values with no structure, so there is nothing for the
 * redactor to recognise and caller context is the only defence. Unknown formats count as bare.
 */
const STRUCTURED_FORMATS: ReadonlySet<string> = new Set(['json', 'yaml', 'wide', 'name', 'table', '']);

/** True when the command's stdout is bare values rather than a document. Scans past `--` too. */
function bareValueOutput(argv: readonly string[], verb?: string): boolean {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (!isFlag(word)) continue;
    // `--template` is go-template's other spelling and carries the template itself.
    if (longFlagName(word) === '--template') return true;
    const value = flagValueAt(argv, i, '--output', 'o', verb);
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

function verboseStderr(argv: readonly string[], verb?: string): boolean {
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (!isFlag(word)) continue;
    // Checked before the value read: `--vmodule` is not a spelling of `--v`.
    if (longFlagName(word) === '--vmodule') return true;
    const value = flagValueAt(argv, i, '--v', 'v', verb);
    if (value === undefined) continue;
    const level = Number(value.trim());
    if (!Number.isFinite(level) || level >= VERBOSE_STDERR_AT) return true;
  }
  return false;
}

/**
 * The first long flag named `name`, in any spelling, or undefined. The scan `attachFlag` and
 * `addressFlag` share. Stops at `--`, after which the words are not kubectl flags.
 */
function longFlagPresent(argv: readonly string[], name: string): string | undefined {
  for (const word of argv) {
    if (word === '--') return undefined;
    if (isFlag(word) && word.startsWith('--') && longFlagName(word) === name) return name;
  }
  return undefined;
}

/**
 * `--attach` in any spelling, which `run` and `debug` define. Presence decides, as with `terminalFlag`
 * and for the same reason: telling Go's `--attach=0`/`f`/`FALSE` from an enabled one is more
 * machinery than the case is worth. Stops at `--`, after which the words are the container's.
 */
function attachFlag(argv: readonly string[]): string | undefined {
  return longFlagPresent(argv, '--attach');
}

/**
 * `--address` in any spelling, which only `port-forward` defines. The same scan as `attachFlag`,
 * for the same reasons: presence decides, and the scan stops at `--`, after which the words are
 * not kubectl flags.
 */
function addressFlag(argv: readonly string[]): string | undefined {
  return longFlagPresent(argv, '--address');
}

/**
 * Whether the command wants a terminal with somebody at it: `exec`, `attach` and `debug` with `-i` or
 * `-t`, and `run` with either. `run` and `debug` with `--attach` as well: that is `attach` by another name.
 *
 * Without one kubectl waits on a pipe nobody writes to. So this is asked again where commands are
 * started, `prepareExec`, and the answer there is no unless the caller brought a terminal.
 */
export function asksForTerminal(argv: readonly string[]): boolean {
  const at = locateCommandName(argv);
  if (at.kind === 'none') return false;
  const verb = argv[at.index]!;
  if (verb !== 'run' && (verb === 'port-forward' || !SESSION_VERBS.has(verb))) return false;
  return terminalFlag(argv, verb) !== undefined || attachFlag(argv) !== undefined;
}

export const NEEDS_TERMINAL = 'this needs a terminal, and only the app’s own window has one.'
  + ' Leave out -i and -t to run a single command, or use it there.';

/** `-i` and nothing else of the kind: it reads what is sent to it, and that need not be somebody typing. */
export function takesInput(argv: readonly string[]): boolean {
  const at = locateCommandName(argv);
  const flags = at.kind === 'none' ? [] : terminalFlags(argv, argv[at.index]!);
  return flags.length > 0 && flags.every((f) => f === '-i' || f === '--stdin') && attachFlag(argv) === undefined;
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
 * `secret/db configured` is all these say, until a flag asks for the object or `view-last-applied`
 * does. The flag is looked for in every spelling, `--template` included.
 */
function printsNames(argv: readonly string[], verb: string): boolean {
  return ['apply', 'create', 'replace', 'delete'].includes(verb)
    && !argv.some((word, i) => word.endsWith('-last-applied') || flagValueAt(argv, i, '--output', 'o', verb) !== undefined
      || (isFlag(word) && longFlagName(word) === '--template'));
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
  const attaching = verb === 'run' && (terminalFlag(argv, verb) ?? attachFlag(argv)) !== undefined;
  const stderr = own[1] || attaching || verboseStderr(argv, verb);
  if (own[0]) return { stdout: true, stderr };
  // A documentation verb's stdout is retained only while it really is documentation. An explain
  // the allowlist cannot account for is WITHHELD rather than exempted: `VERB_OUTPUT.explain` is a
  // statement about schema text, so once the argv is not a schema read it describes nothing, and
  // the rules below were written for verbs that print objects.
  if (DOCUMENTATION_VERBS.has(verb)) return { stdout: !documentationOutput(argv), stderr };

  // `cluster-info dump` writes every namespace's state, and a subcommand the gate cannot read
  // is not a plain cluster-info either.
  const dumping = verb === 'cluster-info' && subcommandAfterVerb(argv, at.index) !== 'none';
  // `kubectl create token <sa>` writes a raw service-account JWT to stdout — kubectl's own help
  // calls it "Request a service account token" — and a bare JWT has no structure to recognise.
  // An unreadable subcommand cannot be shown not to be that one.
  // With `-f` there is no subcommand, unless the word is there after all.
  const sub = verb === 'create' ? subcommandAfterVerb(argv, at.index) : 'none';
  const minting = sub === 'token' || (sub === 'unknown' && (fileFlag(argv) === undefined || argv.includes('token')));
  const kind = kindAfterVerb(argv, at.index);
  const holds = attaching
    || dumping
    || minting
    // The resource comes from a file or kustomization nobody read: `apply -f secret.yaml -o yaml`
    // echoes the Secret's data, and `-f` is the only argv signal there. `fileFlag` is verb-aware
    // because `-f` is not a filename on `logs` — it is `--follow`, and reading it as one withheld
    // every streamed log.
    //
    // `diff` is exempt, and only `diff`. `-f`/`-k` is the ONLY way to invoke it, so this rule
    // withheld 100% of diff output and left `redactDiff` — which withholds a diff section unless
    // its header names a non-Secret kind and nothing in it matches /secret/i — unreachable. Dead
    // code in a redaction layer is worse than exercised code, because nothing keeps it honest,
    // and FILE_READ_VERBS above already delegates the diff hazard to redaction at capture. Every
    // other rule here still applies to diff: `-o`, a template, `--raw`, `--v`, a Secret argument.
    || (verb !== 'diff' && fileFlag(argv) !== undefined && !printsNames(argv, verb))
    || rawTouchesSecrets(argv)
    // On GKE, who you are comes with what looks like a token. The redactor finds it in `whoami`'s table,
    // not in JSON. `-o` is no flag of `auth` itself, so anything that could spell it counts.
    || (verb === 'auth' && subcommandAfterVerb(argv, at.index) !== 'can-i' && argv.some((w) => /^--(output|template)\b|^-[^-]*o/.test(w)))
    // A Secret resource argument, for ANY verb: `create secret generic … -o yaml` and
    // `patch secret db … -o yaml` echo the object they wrote, data included.
    || (kind !== 'none' && (kind === 'unknown' || namesSecrets(kind)))
    || namesSecretLater(argv, at.index)
    // A word kubectl hands to the verb as a resource argument hides what is being read.
    || strandedPositional(argv, at.index);
  const bare = !holds && bareValueOutput(argv, verb);
  return { stdout: holds || bare, stderr, ...(bare && { bare }) };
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
export function classify(argv: readonly string[], grants: Grants, platform: NodeJS.Platform = process.platform): Classification {
  return attach(decide(argv, grants, platform), secretExposure(argv));
}

/**
 * The same for an assistant, which also asks before it reads a file on this computer. Whoever types a
 * path meant that file; an assistant may be doing what a line in a log told it to. And kubectl prints
 * what is in a file it cannot read as a manifest.
 */
export function classifyForAssistant(argv: readonly string[], grants: Grants, platform: NodeJS.Platform = process.platform): Classification {
  const c = classify(argv, grants, platform);
  if (c.decision !== 'allow') return c;
  const at = locateCommandName(argv);
  const verb = at.kind === 'name' ? argv[at.index]! : '';
  if (verb === 'kustomize' || filePathSites(argv).some((s) => s.value !== '-') || templateFile(argv, verb)) {
    return attach(confirm('it reads a file on this computer'), c.touchesSecrets);
  }
  return at.kind === 'name' && verb === 'auth' && subcommandAfterVerb(argv, at.index) === 'whoami'
    ? attach(confirm('it says who you are to the cluster, such as the address of your account'), c.touchesSecrets) : c;
}

/** Frozen, like the decisions: a caller must not be able to re-decide anyone else's answer. */
function attach(d: Decision, touchesSecrets: SecretExposure): Classification {
  return Object.freeze({ ...d, touchesSecrets: Object.freeze(touchesSecrets) }) as Classification;
}

function decide(argv: readonly string[], grants: Grants, platform: NodeJS.Platform): Decision {
  // The word cobra will dispatch on, which a flag before the verb can move: see
  // locateCommandName. Classifying locateVerb's answer here let `--force events delete --all`
  // allow, because `--force` is a boolean to the verb and a word-eater to root.
  //
  // Resolved FIRST, because the denied-flag scan needs it to read a shorthand cluster the way the
  // dispatched command's own parser reads one. An argv with no command name never reaches that
  // scan, which costs nothing: it cannot run either way, and "no verb" is the truer reason.
  const at = locateCommandName(argv);
  if (at.kind === 'none') return reject('the command has no verb, so there is nothing to classify');
  const verb = argv[at.index]!;

  // Not echoed into the reason: a word of this shape is the one thing here that may be arbitrary.
  if (!COMMAND_NAME.test(verb)) {
    return reject('the verb is not a valid kubectl command or plugin name');
  }

  const denied = deniedFlag(argv, verb);
  if (denied !== undefined) {
    return reject(`${denied} is rejected for every caller; the app supplies the target and its credentials`);
  }

  const odd = KUBECTL_VERBS.has(verb) ? underscored(argv) : undefined;
  if (odd !== undefined) return reject(`kubectl writes ${odd} as ${withDashes(odd)}`);

  const relative = relativeLocalPath(argv, platform);
  if (relative !== undefined) {
    return reject(
      `${relative} needs an absolute path: a relative one would be read from the service's own`
      + ' working directory, not from yours. The CLI resolves these for you; a caller with no'
      + ' working directory must send the full path.',
    );
  }

  const never = REJECTED_VERBS.get(verb);
  if (never !== undefined) return reject(never);

  const decided = classifyVerb(argv, at.index, verb, grants, platform);
  // Every allow passes one last gate. Guarding the decision rather than each resource rule keeps
  // the position closed for the next rule that depends on what is being read, instead of closing
  // one spelling of it: moving the classification point to the dispatched word (which was right)
  // left the eaten positional outside every region the gate inspects.
  if (decided.decision === 'allow' && strandedPositional(argv, at.index)) {
    return confirm('a word before the verb becomes a resource argument, so what is being read cannot be known');
  }
  if (decided.decision === 'allow' && filePathSites(argv).some((s) => isRemotePath(s.value))) return confirm(FETCHES);
  const unknown = decided.decision === 'allow' && KUBECTL_VERBS.has(verb) ? unknownFlag(argv, verb) : undefined;
  if (unknown !== undefined) return confirm(`this app does not know ${unknown}, so it cannot tell what that does`);
  return decided;
}

/** The verb's own policy. Only reached for a verb that is not rejected outright. */
function classifyVerb(
  argv: readonly string[],
  verbIndex: number,
  verb: string,
  grants: Grants,
  platform: NodeJS.Platform,
): Decision {
  if (SESSION_VERBS.has(verb)) {
    // The listening socket is this app's to place, and it places it on loopback. `--address`
    // would move it onto an interface the machine also serves the network from, which is not a
    // forward a local workbench starts: refused, not confirmed.
    if (verb === 'port-forward' && terminalFlag(argv, verb) !== undefined) {
      return reject('port-forward has no -i or -t');
    }
    if (verb === 'port-forward' && addressFlag(argv) !== undefined) {
      return reject('port-forward is loopback-only; --address would bind it somewhere other than this machine');
    }
    return confirm(`kubectl ${verb} acts directly on a live workload`);
  }

  if (verb === 'run' && asksForTerminal(argv)) {
    return confirm('kubectl run starts a new pod and opens a session in it');
  }

  if (verb === 'auth') {
    // These only ask the server a question; `auth reconcile` writes RBAC.
    return ['can-i', 'whoami'].includes(subcommandAfterVerb(argv, verbIndex))
      ? ALLOW
      : confirm('only kubectl auth can-i and whoami are read-only; the other auth subcommands write RBAC');
  }

  if (verb === 'rollout' && ['status', 'history'].includes(subcommandAfterVerb(argv, verbIndex))) {
    // `fileFlag` cannot answer here: `-f` belongs to rollout's subcommands and the table holds
    // rollout's own flags. So anything that could spell one asks, a glued `-nfoo` included.
    const file = argv.some((w) => /^--(filename|kustomize)\b/.test(w) || /^-[^-]*[fk]/.test(w));
    return !file
      ? ALLOW
      : confirm('the resource comes from a file, so what is being read cannot be known');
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
      if (kind !== 'none' && (namesSecrets(kind) || namesSecretLater(argv, verbIndex))) {
        return confirm(`kubectl ${verb} ${READS_SECRETS}`);
      }
    }
    if (verb === 'wait' && argv.some((_, i) => flagValueAt(argv, i, '--for', undefined, verb)?.startsWith('jsonpath') === true)) {
      const kind = kindAfterVerb(argv, verbIndex);
      if (kind === 'unknown' || (kind !== 'none' && namesSecrets(kind)) || namesSecretLater(argv, verbIndex)) {
        return confirm('waiting for a value in a Secret tells whether that is what is in it');
      }
    }
    if (verb === 'kustomize') {
      const also = kustomizeAlso(argv, verbIndex, platform);
      if (also !== undefined) return confirm(also);
    }
    return ALLOW;
  }

  // kubectl splits at the first colon, so what is left of `C:\x` is a pod called C.
  if (verb === 'cp' && platform === 'win32' && argv.some((w) => /^[a-z]:[\\/]/i.test(w))) {
    return reject('kubectl cp takes no path with a drive letter: it reads what is before the colon as the name of a pod');
  }
  if (verb === 'cp' && argv.includes('-')) {
    return reject('kubectl cp cannot read or write a stream: - would be a file with that name. Give it a path');
  }
  const way = copyDirection(argv);
  if (way !== undefined) {
    return confirm(way === 'to'
      ? 'kubectl cp copies from this machine into the container, and replaces what has that name there'
      : 'kubectl cp copies out of the container to this machine, and replaces what has that name here');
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
 * One unambiguous string for a list of words. Length-prefixed, so no two different arrays encode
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
 * An approval bound to exactly these words and this launch: an HMAC-SHA256 over them, keyed by the
 * service's launch token. Approval cannot transfer between commands, and does not survive a
 * relaunch, because the key does not. Which words those are, `whatIsAsked` in run.ts says.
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
