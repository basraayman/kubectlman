import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';

export type Target = { id: string; context: string; namespace: string; server: string };
export type TargetWarning = {
  context: string;
  kind: 'relative-command' | 'interactive' | 'no-server' | 'userinfo-stripped';
  detail: string;
};

/** A whole file that could not be used. `reason` is a fixed category, never parser text. */
export type FileError = { file: string; reason: string; line?: number; col?: number };

/**
 * A usable context whose user authenticates with an `exec` credential plugin, and the command it
 * names. Reported per context so consent can be asked for before the first run rather than
 * discovered as a failure during one.
 *
 * `command` is **verbatim from the kubeconfig** — commonly a bare `aws` — so the user recognises
 * their own file. Turning it into the absolute path a grant names is `resolvePluginCommand`'s job,
 * because that needs the PATH the child will get and this function reads files and nothing else.
 *
 * Carries no credential by construction: the command and the interactive flag, and nothing from
 * `args`, `env` or any sibling key. Deliberately NOT placed on `Target`, which is embedded in
 * every receipt and every history entry; a helper path is not something to write into run history
 * on every run just to answer a question asked once.
 */
export type CredentialPluginNeed = { context: string; command: string; interactive: boolean };

/**
 * Everything `readTargets` learned from a kubeconfig list: what can be targeted, and what could
 * not be, with the reason. Named so that a route or a UI can state the whole of it rather than
 * only the targets — a context that was refused is reported, never dropped silently.
 *
 * It carries NO credentials, by construction: see the field allowlist in `readTargets`.
 */
export type TargetsReport = {
  targets: Target[];
  warnings: TargetWarning[];
  refusedContexts: string[];
  fileErrors: FileError[];
  /**
   * One entry per usable context that needs a credential plugin. A refused context is absent: its
   * helper is never run, so a grant for it would buy nothing and inviting one would mislead.
   */
  credentialPlugins: CredentialPluginNeed[];
  /**
   * The context kubectl would use with no `--context`: the first file to set `current-context`
   * wins, as kubectl reads the list. Absent when none does, or when the one named is not a target
   * here, so a page never starts on a guess.
   */
  current?: string;
  /** The file each cluster came from, by its id, for those out of a file that was added. */
  files?: Record<string, string>;
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The only user-entry facts we keep: never args, env, tokens or key material. */
type ExecFacts = { command: string | undefined; interactive: boolean };

type Merged = {
  contexts: Map<string, { cluster?: string; user?: string; namespace?: string }>;
  clusters: Map<string, { server?: string }>;
  users: Map<string, { exec?: ExecFacts }>;
};

/** Add a named entry only if no earlier file already defined that name (kubectl: first wins). */
function addFirstWins<T>(
  into: Map<string, T>,
  list: unknown,
  pick: (entry: Obj) => T,
  key: string,
): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!isObj(item)) continue;
    const name = str(item.name);
    if (name === undefined || into.has(name)) continue;
    const inner = isObj(item[key]) ? item[key] : {};
    into.set(name, pick(inner));
  }
}

function pickExec(user: Obj): { exec?: ExecFacts } {
  if (!isObj(user.exec)) return {};
  return {
    exec: {
      command: str(user.exec.command),
      interactive: user.exec.interactiveMode === 'Always',
    },
  };
}

/**
 * Never propagate or embed a parser error's message: YAMLParseError.message
 * contains a code frame of the source, which can include exec args, env values
 * and tokens. Only the numeric position is taken from it.
 */
async function readOne(
  file: string,
): Promise<{ doc?: Obj; error?: FileError }> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    return { error: { file, reason: 'unreadable file' } };
  }
  // parseDocument never throws on syntax errors (and `logLevel: 'silent'`
  // keeps warnings off stderr); errors are inspected as data instead.
  let parsed: ReturnType<typeof parseDocument>;
  try {
    parsed = parseDocument(text, { logLevel: 'silent' });
  } catch {
    return { error: { file, reason: 'malformed YAML' } };
  }
  const first = parsed.errors[0];
  if (first !== undefined) {
    const error: FileError = { file, reason: 'malformed YAML' };
    const pos = first.linePos?.[0];
    if (typeof pos?.line === 'number') error.line = pos.line;
    if (typeof pos?.col === 'number') error.col = pos.col;
    return { error };
  }
  const doc: unknown = parsed.toJS();
  return isObj(doc) ? { doc } : {};
}

/** Drop any username/password from an http(s)-style server URL. Non-URLs pass through. */
function stripUserinfo(server: string): { server: string; stripped: boolean } {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return { server, stripped: false };
  }
  if (url.username === '' && url.password === '') return { server, stripped: false };
  const rest = (url.pathname === '/' ? '' : url.pathname) + url.search + url.hash;
  return { server: `${url.protocol}//${url.host}${rest}`, stripped: true };
}

/**
 * A command that names a location (contains a separator) but is not absolute
 * resolves against the working directory, e.g. a helper checked in beside a
 * cloned kubeconfig. Bare names carry no separator and are resolved and gated
 * at execution time, not here.
 */
function isRelativePath(command: string): boolean {
  return /[\\/]/.test(command) && !path.isAbsolute(command);
}

/**
 * Derive the targets a kubeconfig list offers. Reads only context names and
 * their cluster/namespace/user references, cluster servers, and each user's
 * exec command and interactiveMode. Pure file reading: no network, no
 * subprocess, and no credential field is copied into the result.
 */
export async function readTargets(kubeconfigPaths: string[]): Promise<TargetsReport> {
  const fileErrors: FileError[] = [];
  const merged: Merged = { contexts: new Map(), clusters: new Map(), users: new Map() };
  let current: string | undefined;
  for (const file of kubeconfigPaths) {
    const { doc, error } = await readOne(file);
    if (error !== undefined) fileErrors.push(error);
    if (doc === undefined) continue;
    current ??= str(doc['current-context']);
    addFirstWins(
      merged.contexts,
      doc.contexts,
      (c) => ({ cluster: str(c.cluster), user: str(c.user), namespace: str(c.namespace) }),
      'context',
    );
    addFirstWins(merged.clusters, doc.clusters, (c) => ({ server: str(c.server) }), 'cluster');
    addFirstWins(merged.users, doc.users, pickExec, 'user');
  }

  const targets: Target[] = [];
  const warnings: TargetWarning[] = [];
  const refusedContexts: string[] = [];
  const credentialPlugins: CredentialPluginNeed[] = [];

  for (const [name, ctx] of merged.contexts) {
    const exec = ctx.user === undefined ? undefined : merged.users.get(ctx.user)?.exec;
    if (exec?.command !== undefined && isRelativePath(exec.command)) {
      refusedContexts.push(name);
      warnings.push({
        context: name,
        kind: 'relative-command',
        detail: `credential helper "${exec.command}" is a relative path; refusing this context`,
      });
      continue;
    }
    const clusterEntry = ctx.cluster === undefined ? undefined : merged.clusters.get(ctx.cluster);
    const server = clusterEntry?.server;
    if (server === undefined) {
      // A context we cannot target is reported, never dropped silently. No
      // interactive warning here: it would describe a helper we will never run.
      refusedContexts.push(name);
      const detail =
        clusterEntry === undefined
          ? `context names cluster "${ctx.cluster ?? ''}" which no kubeconfig file defines`
          : `cluster "${ctx.cluster}" is defined but has no server`;
      warnings.push({ context: name, kind: 'no-server', detail });
      continue;
    }
    if (exec?.interactive) {
      warnings.push({
        context: name,
        kind: 'interactive',
        detail: 'credential helper may prompt the user (interactiveMode: Always)',
      });
    }
    const clean = stripUserinfo(server);
    if (clean.stripped) {
      warnings.push({
        context: name,
        kind: 'userinfo-stripped',
        detail: 'credentials embedded in the server URL were removed from the displayed server',
      });
    }
    // After every `continue` above, so this names only contexts whose helper can actually run.
    if (exec?.command !== undefined) {
      credentialPlugins.push({ context: name, command: exec.command, interactive: exec.interactive });
    }
    targets.push({ id: name, context: name, namespace: ctx.namespace ?? 'default', server: clean.server });
  }
  return {
    targets, warnings, refusedContexts, fileErrors, credentialPlugins,
    ...(targets.some((t) => t.id === current) && { current }),
  };
}

/** The spellings of one cluster's name, shortest first. Those of an added file end in its path. */
function spellings(context: string, file?: string): string[] {
  const own = ofContext(context);
  return file === undefined ? own : [...own, `${own[0]!} (${file.replace(/^.*[\\/]/, '')})`, `${own[0]!} (${file})`];
}

/** The spellings of one context name, shortest first and always ending in the name itself. */
function ofContext(context: string): string[] {
  // What `aws eks update-kubeconfig` writes. Every context in an account starts with the same
  // forty characters, so a list of them cut to a sidebar's width is a list of identical rows.
  const eks = /^arn:aws[a-z-]*:eks:([^:]+):(\d+):cluster\/(.+)$/.exec(context);
  if (eks) return [eks[3]!, `${eks[3]!} (${eks[1]!})`, `${eks[3]!} (${eks[1]!}, ${eks[2]!})`, context];
  // What `gcloud container clusters get-credentials` writes. Neither a project id nor a location
  // can contain an underscore, so the split has one reading.
  const gke = /^gke_([^_]+)_([^_]+)_(.+)$/.exec(context);
  if (gke) return [gke[3]!, `${gke[3]!} (${gke[2]!})`, `${gke[3]!} (${gke[1]!}, ${gke[2]!})`, context];
  return [context];
}

/**
 * What to call each cluster on screen, keyed by its id.
 *
 * For reading only. A run names its target by id, and the full name stays one hover away, because
 * two clusters called `app` are exactly the pair somebody must not confuse: names that collide get
 * longer until they do not. The last spelling is unique: a context's own name, or its file.
 */
export function displayNames(targets: readonly { id: string; context: string; file?: string }[]): Record<string, string> {
  const all = targets.map(({ id, context, file }) => ({ id, spellings: spellings(context, file), at: 0 }));
  for (;;) {
    const seen = new Map<string, typeof all>();
    for (const c of all) seen.set(c.spellings[c.at]!, [...(seen.get(c.spellings[c.at]!) ?? []), c]);
    const clashing = [...seen.values()].filter((g) => g.length > 1).flat()
      .filter((c) => c.at < c.spellings.length - 1);
    if (clashing.length === 0) return Object.fromEntries(all.map((c) => [c.id, c.spellings[c.at]!]));
    for (const c of clashing) c.at++;
  }
}
