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
 * The gate FAILS CLOSED. An argv it cannot understand is refused, not waved through: an
 * ambiguous verb position, a verb that is not a command name, an unrecognised `--raw` path.
 * A confirmation nobody needed is visible and can be complained about; a destructive command
 * that ran without asking is neither.
 *
 * It uses `locateVerb` from the command model and keeps no verb-finding rule of its own. The
 * verb is not `argv[0]`: `kubectl --namespace prod delete ns x` has flags before it.
 */

import crypto from 'node:crypto';
import { KUBECTL_VERBS, locateVerb, shortFlagTakesValue } from './command.js';

export type Classification =
  | { decision: 'allow' }
  | { decision: 'confirm'; reason: string }
  | { decision: 'reject'; reason: string };

/** Trust the user granted explicitly, once per krew plugin. Never covers a built-in verb. */
export type Grants = { plugins: readonly string[] };

const ALLOW: Classification = { decision: 'allow' };
const confirm = (reason: string): Classification => ({ decision: 'confirm', reason });
const reject = (reason: string): Classification => ({ decision: 'reject', reason });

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
 * The interactive-session flag the command carries, or undefined. Scanning stops at `--`:
 * after it the words belong to the program inside the container, where `ls -t` is a sort order
 * and not a terminal request.
 *
 * Presence decides, in any spelling. `--tty=false` is therefore refused as well: parsing Go's
 * boolean spellings (`0`, `f`, `F`, `FALSE`…) to tell a disabled flag from an enabled one is
 * more machinery than the case is worth, and the reason names the flag it saw, so it stays true.
 */
function terminalFlag(argv: readonly string[], verbIndex: number): string | undefined {
  for (let i = verbIndex + 1; i < argv.length; i++) {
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
 * The word in the position after the verb — a subcommand (`auth can-i`) or a resource kind
 * (`get secret`) — found with the same rule that locates the verb, so there is one
 * implementation of "the first word not consumed as a flag's value" and not two.
 * `unknown` means a flag of unknown arity hides it, which every caller must fail closed on.
 */
function wordAfterVerb(argv: readonly string[], verbIndex: number): string | 'none' | 'unknown' {
  const tail = argv.slice(verbIndex + 1);
  const at = locateVerb(tail);
  if (at.kind === 'verb') return tail[at.index]!;
  return at.kind === 'none' ? 'none' : 'unknown';
}

/** The `--raw` path, `''` when the flag carries no path, or undefined when it is absent. */
function rawPath(argv: readonly string[], verbIndex: number): string | undefined {
  for (let i = verbIndex + 1; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') return undefined;
    if (!word.startsWith('--raw')) continue;
    if (word === '--raw') return argv[i + 1] ?? '';
    if (word.startsWith('--raw=')) return word.slice('--raw='.length);
  }
  return undefined;
}

/** True when the resource argument names Secrets, in any of kubectl's spellings. */
function namesSecrets(kind: string): boolean {
  return kind
    .toLowerCase()
    .split(',')
    .some((one) => {
      const type = one.split('/')[0]!;
      return type === 'secret' || type === 'secrets'
        || type.startsWith('secret.') || type.startsWith('secrets.');
    });
}

/**
 * How a `--raw` read is classified: by an allowlist of paths, with Secrets called out. The path
 * itself is never quoted into the reason — it is caller-controlled text that a dialog would
 * render, and the dialog already shows the command it came from.
 */
function classifyRaw(path: string): Classification {
  const route = path.split('?')[0]!;
  if (route.includes('/secrets')) {
    return confirm('--raw reads a path under /secrets, which returns Secret data');
  }
  if (route.split('/').includes('..')) {
    return confirm('the --raw path walks out of its prefix, so where it would read cannot be known');
  }
  if (RAW_ALLOWED.has(route) || RAW_ALLOWED_PREFIXES.some((p) => route.startsWith(p))) {
    return ALLOW;
  }
  return confirm('the --raw path is not one of the endpoints that read without asking');
}

/**
 * Decide what the frozen argv needs. `grants` names krew plugins the user has trusted once and
 * for all; a grant never covers a built-in verb, a denied flag, or an argv the gate cannot read.
 */
export function classify(argv: readonly string[], grants: Grants): Classification {
  const denied = deniedFlag(argv);
  if (denied !== undefined) {
    return reject(`${denied} is rejected for every caller; the app supplies the target and its credentials`);
  }

  const at = locateVerb(argv);
  if (at.kind === 'none') return reject('the command has no verb, so there is nothing to classify');
  if (at.kind === 'ambiguous') {
    return reject(
      'a flag of unknown arity means the verb cannot be determined, so the command is refused rather than guessed',
    );
  }
  const verb = argv[at.index]!;

  // Not echoed into the reason: a word of this shape is the one thing here that may be arbitrary.
  if (!COMMAND_NAME.test(verb)) {
    return reject('the verb is not a valid kubectl command or plugin name');
  }

  const never = REJECTED_VERBS.get(verb);
  if (never !== undefined) return reject(never);

  if (SESSION_VERBS.has(verb)) {
    const tty = terminalFlag(argv, at.index);
    if (tty !== undefined) {
      return reject(
        `${tty} asks for a terminal, and interactive sessions are not supported in this milestone`,
      );
    }
    return confirm(`kubectl ${verb} acts directly on a live workload`);
  }

  if (verb === 'auth') {
    // `auth can-i` only asks the server a question; `auth reconcile` writes RBAC.
    return wordAfterVerb(argv, at.index) === 'can-i'
      ? ALLOW
      : confirm('only kubectl auth can-i is read-only; the other auth subcommands write RBAC');
  }

  if (READ_VERBS.has(verb) || WRITES_NOTHING.has(verb)) {
    if (verb === 'cluster-info' && wordAfterVerb(argv, at.index) === 'dump') {
      return confirm('kubectl cluster-info dump emits broad cluster state and can write it to disk');
    }
    const raw = rawPath(argv, at.index);
    if (raw !== undefined) {
      // kubectl ignores resource arguments when `--raw` is given, so the path is the whole read.
      return raw === '' ? confirm('--raw carries no path, so what it would read cannot be known') : classifyRaw(raw);
    }
    if (verb === 'get' || verb === 'describe') {
      const kind = wordAfterVerb(argv, at.index);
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
 * An approval bound to this exact argv and this launch: an HMAC-SHA256 over the argv array
 * keyed by the service's launch token. Approval cannot transfer between commands, and does not
 * survive a relaunch, because the key does not.
 */
export function approvalToken(argv: readonly string[], secret: string): string {
  return crypto.createHmac('sha256', secret).update(encodeArgv(argv)).digest('hex');
}

/** Constant-time check that `token` approves exactly this argv under this launch secret. */
export function checkApproval(argv: readonly string[], token: string, secret: string): boolean {
  // Hashed first so that a token of the wrong length compares in constant time too.
  const given = crypto.createHash('sha256').update(token).digest();
  const want = crypto.createHash('sha256').update(approvalToken(argv, secret)).digest();
  return crypto.timingSafeEqual(given, want);
}
