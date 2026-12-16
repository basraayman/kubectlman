import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { bearerMatches, isAllowedHost, isAllowedOrigin } from './auth.js';
import type { Binary, ResolvedPath } from './binaries.js';
import {
  findVariables, freeze, InterpolationError, interpolate, locateCommandName, locateVerb,
  parseCommand, ParseError, renderCommand, resolveLocalPaths, type Flag, type Parsed,
  type Structured,
} from './command.js';
import type { ReleaseList } from './download.js';
import type { Grants } from './gate.js';
import {
  grantConsent, resolveGrantRequest, type DroppedGrant, type PluginReport,
} from './grants.js';
import type { Target, TargetsReport } from './kubeconfig.js';
import { namesOneFile, resolvePublicDir } from './paths.js';
import { parsePrefs, type Prefs } from './prefs.js';
import { provenanceOf, RefusedError, runCommand, type Receipt } from './run.js';
import { checkSkew, type BinarySelection } from './skew.js';
import {
  appendRun, clearRuns, DEFAULT_LIST, listRuns, MAX_KEEP, MAX_LIST, readRun,
} from './store.js';

/**
 * What `POST /v1/run` needs in order to run anything. Supplied by whoever starts the service, so
 * that the route resolves a target, a binary, a PATH and a kuberc from ONE place and never
 * re-resolves any of them once a command has been classified.
 */
export interface RunDeps {
  targets(): Promise<Target[]> | Target[];
  /**
   * The kubectl this target runs with, resolved PER RUN and not captured at launch.
   *
   * `undefined` means there is no kubectl to run at all, and the route answers 503 with a reason
   * rather than 500. It is resolved per run because `POST /v1/binaries/install` can produce the
   * first kubectl on a machine that had none: a service that decided at launch that runs were
   * impossible would stay that way until a restart, which would make the install button look
   * broken at precisely the moment it had just worked.
   */
  binaryFor(target: Target): Promise<BinarySelection> | BinarySelection;
  resolvedPath(): Promise<ResolvedPath> | ResolvedPath;
  /**
   * The managed kuberc for THIS run, which is why it takes the target. The credential-plugin
   * allowlist it carries names only the plugin this target needs, and only if it is granted — a
   * run against docker-desktop gets DenyAll even when `aws` is granted for an EKS context. A
   * kuberc written once at launch would instead hand every run the union of the user's decisions.
   */
  kubercPath(target: Target): Promise<string> | string;
  /** The user's kubeconfig file(s). Read by the proxy's layer A, never by the command's child. */
  kubeconfigPaths(): Promise<readonly string[]> | readonly string[];
  grants?(): Promise<Grants> | Grants;
  /** The parent environment the child environment is built from. Defaults to `process.env`. */
  env?(): NodeJS.ProcessEnv;
  /** The ceiling for one run, and the default when a request asks for none. */
  timeoutMs: number;
  /** Seam for tests; defaults to `runCommand`. */
  run?: typeof runCommand;
}

/**
 * What the read-only views answer with. Separate from `RunDeps` because a service that cannot run
 * a command can still say what the kubeconfig offers and which kubectl it found — and because
 * nothing here executes anything, so the two capabilities are configured independently.
 *
 * `targets()` returns `readTargets`' whole report rather than its targets, so a refused context
 * reaches the page with its reason instead of vanishing. Whoever supplies it must derive
 * `RunDeps.targets` from the SAME call, or the list a user picks from and the list a run resolves
 * against can drift.
 */
export interface ViewDeps {
  targets(): Promise<TargetsReport> | TargetsReport;
  binaries(): Promise<BinariesReport> | BinariesReport;
}

/**
 * The credential-plugin surface: what the kubeconfig needs, what is granted, and the two ways to
 * change that. Separate from `ViewDeps` because it both reads and writes, and because a service
 * can usefully answer what the kubeconfig offers without being able to change a grant.
 *
 * Granting takes the command as the report shows it and resolves the path itself: see
 * `resolveGrantRequest` for why the path is never taken from the caller.
 */
export interface PluginDeps {
  report(): Promise<PluginReport & { dropped: DroppedGrant[] }> | (PluginReport & { dropped: DroppedGrant[] });
  grant(command: string): Promise<void> | void;
  revoke(command: string): Promise<boolean> | boolean;
}

/**
 * Reading and replacing the stored preferences. A thin seam over `prefs.ts`, here rather than in
 * `ViewDeps` because it writes, and because the directory it writes to is whoever started the
 * service's business and not this module's.
 */
export interface PrefsDeps {
  read(): Promise<Prefs> | Prefs;
  write(prefs: Prefs): Promise<void> | void;
  /**
   * Where this app keeps things, for the preferences window to show. Home paths, which is why it
   * is served only to the local page behind the bearer -- the same terms a receipt's `env` and
   * `path` are already on.
   */
  locations(): { dataDir: string; historyDir: string; binariesDir: string };
}

/** How long `POST /v1/targets/:id/skew` gives `kubectl version`. */
const SKEW_TIMEOUT_MS = 15_000;

/**
 * The server's `gitVersion` out of `kubectl version -o json`, or `undefined` when there is none —
 * which is what an unreachable cluster produces, since kubectl still prints the CLIENT version and
 * exits non-zero. Validated as a string rather than trusted: this is parsed output.
 */
function serverGitVersion(stdout: string): string | undefined {
  try {
    const v = (JSON.parse(stdout) as { serverVersion?: { gitVersion?: unknown } }).serverVersion?.gitVersion;
    return typeof v === 'string' && v !== '' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** `discoverBinaries`' output, the PATH it was found on, and the one a run would use. */
export type BinariesReport = {
  binaries: Binary[];
  resolved: ResolvedPath;
  /** Path of the binary `RunDeps.binaryFor` would return, when there is one. */
  selected?: string;
};

/**
 * Downloading and removing a kubectl. Separate from `ViewDeps` because **these are the only
 * routes in the service that touch the network or write a binary to disk**, and a service can
 * usefully list what it found without being able to install anything: omit this and the three
 * routes answer 503, which is exactly what 0.1.0 did.
 *
 * `install` takes a version and nothing else. It is deliberately not given a URL, a path, an os
 * or an arch — the host platform is resolved server-side and the version is matched against an
 * allowlist, because it becomes both a URL segment and a path segment.
 */
export interface BinaryDeps {
  /** What dl.k8s.io offers for this host. The one outbound call this service makes. */
  releases(): Promise<ReleaseList>;
  /** Download, verify and install one release. Throws with a reason; installs nothing on failure. */
  install(version: string): Promise<Binary>;
  /** Remove one installed release. False when it was not installed. */
  remove(version: string): Promise<boolean>;
}

export interface ServiceOptions {
  tokenPath: string;
  bindHost: '127.0.0.1';
  /** Port to listen on; 0 or omitted lets the OS choose. */
  port?: number;
  /** Omit to serve a service that cannot run commands: `POST /v1/run` then answers 503. */
  run?: RunDeps;
  /** Omit to serve a service with no views: the two read-only routes then answer 503. */
  view?: ViewDeps;
  /** Omit and the credential-plugin routes answer 503: nothing can be granted or listed. */
  plugins?: PluginDeps;
  /**
   * Omit and the three kubectl-download routes answer 503. A service configured without this
   * cannot reach the network at all, which is what every release up to 0.1.0 shipped.
   */
  binaries?: BinaryDeps;
  /** Omit and the two preferences routes answer 503: nothing is stored and nothing is read. */
  prefs?: PrefsDeps;
  /**
   * Where run history is kept (see `historyDir()`). Omit and nothing is recorded and the history
   * routes answer 503: there is deliberately no default, because any default would be a path
   * this module chose.
   */
  historyDir?: string;
}

type Body = {
  /** The command text, with `{{variables}}` still in it. */
  text: string;
  vars: Record<string, string>;
  targetId?: string;
  approval?: string;
  timeoutMs?: number;
  /**
   * The caller's own working directory, for resolving the relative file paths it wrote. Only a
   * caller that HAS one sends it; a browser has none, and the gate refuses a relative path rather
   * than resolving it against this service's directory, which is nobody's project.
   */
  cwd?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The refusal text, in one place so the route and its tests cannot disagree about it. */
export const CWD_REFUSAL =
  'cwd must be an absolute path that names one directory (on Windows, with a drive letter or a UNC share)';

/**
 * Whether a caller's working directory may be used as the base for resolving its relative file
 * paths.
 *
 * **`namesOneFile`, not `path.isAbsolute`** — the third instance of this repository's recurring
 * Windows trap, and the one the first two fixes missed because it is the BASE rather than the
 * value. `isRelativeFilePath` was already corrected to ask the right question of `-f deploy.yaml`;
 * the directory that value is resolved AGAINST was still only checked for being rooted. Measured:
 * `path.win32.isAbsolute('\project')` is true, and `path.win32.resolve('\project',
 * 'deploy.yaml')` is `\project\deploy.yaml` — **still drive-less**. kubectl then reads it
 * against ITS OWN current drive, which is a different file of the same name, and that is precisely
 * the outcome `isRelativeFilePath` exists to prevent.
 *
 * `platform` is a parameter for the same reason it is one on `isRelativeFilePath`: the Windows
 * branch has to be testable from a POSIX machine. Without it, a test of this through the route
 * passes on macOS whichever predicate is used — and the Windows CI leg skips the whole
 * `POST /v1/run` suite, so nothing anywhere would have caught a regression.
 */
export function isUsableCwd(
  cwd: unknown,
  platform: NodeJS.Platform = process.platform,
): cwd is string {
  return typeof cwd === 'string' && namesOneFile(cwd, platform);
}

/** Validate the request body by hand: it arrives from a client and nothing here may be assumed. */
function readBody(raw: unknown): { body: Body } | { error: string } {
  if (!isRecord(raw)) return { error: 'the body must be a JSON object' };
  const { text, vars, targetId, approval, timeoutMs, cwd } = raw;
  if (typeof text !== 'string' || text.trim() === '') return { error: 'text must be a non-empty command string' };
  if (vars !== undefined && !isRecord(vars)) return { error: 'vars must be an object' };
  const entries = Object.entries(vars ?? {});
  if (entries.some(([, v]) => typeof v !== 'string')) return { error: 'every variable value must be a string' };
  if (targetId !== undefined && typeof targetId !== 'string') return { error: 'targetId must be a string' };
  if (approval !== undefined && typeof approval !== 'string') return { error: 'approval must be a string' };
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return { error: 'timeoutMs must be a positive number of milliseconds' };
  }
  // Refused rather than ignored: a caller that sends a directory this service cannot read as one
  // means its paths to be resolved, and resolving them against the wrong base is the failure this
  // whole seam exists to prevent. See `isUsableCwd` for why the predicate is what it is.
  if (cwd !== undefined && !isUsableCwd(cwd)) return { error: CWD_REFUSAL };
  return {
    body: {
      text,
      vars: Object.fromEntries(entries) as Record<string, string>,
      ...(targetId !== undefined && { targetId }),
      ...(approval !== undefined && { approval }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(cwd !== undefined && { cwd }),
    },
  };
}

/* -------------------------------------------------------------------------- the served page */

/**
 * The page's own files, as an allowlist rather than a directory walk: no URL ever becomes part of
 * a filesystem path, so there is no traversal to get wrong. Read per request on purpose — the
 * point of a page with no build step is that editing it and reloading is the whole edit cycle.
 */
const PAGE: ReadonlyMap<string, { file: string; type: string }> = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
]);

const publicDir = resolvePublicDir(import.meta.url);
const pageFile = (name: string): string => fs.readFileSync(path.join(publicDir, name), 'utf8');

/**
 * Headers for every byte of the page. The page fetches its own CSS and JS as text and inserts
 * them as inline elements, because a browser cannot put a bearer on a `<link>` or a
 * `<script src>`; so `'unsafe-inline'` is not avoidable here. What the policy still buys is the
 * part that matters for a workbench that renders command output: with `default-src 'none'` and
 * `connect-src 'self'`, nothing the page displays can fetch, frame or beacon to another origin.
 */
const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; " +
    "style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; " +
    "frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/* ------------------------------------------------------------ the structured/literal binding */

/** What the page is told about one command text. Everything here comes from `command.ts`. */
type CommandView = {
  /** The text analysed: echoed for `text`, the canonical rendering for `structured`. */
  text: string;
  parsed: Parsed;
  /** `{{names}}` the text still contains, in order. */
  variables: string[];
  /** The frozen argv (`kubectl` dropped), or null with `freezeError` when the text is not one. */
  argv: string[] | null;
  freezeError?: string;
  /** Where `locateVerb` puts the verb: the word a reader of the argv would call the verb. */
  verb:
    | { kind: 'verb'; index: number; word: string }
    | { kind: 'ambiguous'; candidates: string[] }
    | { kind: 'none' };
  /**
   * Where `locateCommandName` puts the word cobra actually dispatches on, which is not always the
   * one above — and the one the gate classifies. A page that showed only the first is a page that
   * can disagree with what runs.
   */
  dispatched: { kind: 'name'; index: number; word: string } | { kind: 'none' };
};

function viewOf(text: string): CommandView {
  const parsed = parseCommand(text);
  let argv: string[] | null = null;
  let variables: string[] = [];
  let freezeError: string | undefined;
  try {
    argv = freeze(text);
    // Inside the same try as `freeze`: `findVariables` scans the text too, so unbalanced quoting
    // throws out of it as well. A half-typed quote is the normal state of a line being typed, and
    // it must answer "not a command line yet", not 500.
    variables = findVariables(text);
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    freezeError = e.message;
  }
  const words = argv ?? [];
  // The command NAME is resolved first and the verb position is then read with that command's own
  // flag arity, which is the arity kubectl parses these words with. This is the pattern the gate
  // uses (see `strandedPositional`), so the page agrees with the classifier rather than with a
  // simpler rule: `logs -f web-1` needs `-f` read as `logs`'s boolean, and
  // `--force events delete --all` needs it read as `delete`'s, because that is what runs.
  const name = locateCommandName(words);
  const located = name.kind === 'name' ? locateVerb(words, words[name.index]) : locateVerb(words);
  return {
    text,
    parsed,
    variables,
    argv,
    ...(freezeError !== undefined && { freezeError }),
    verb:
      located.kind === 'verb'
        ? { kind: 'verb', index: located.index, word: words[located.index]! }
        : located.kind === 'ambiguous'
          ? { kind: 'ambiguous', candidates: located.candidates.map((i) => words[i]!) }
          : { kind: 'none' },
    dispatched:
      name.kind === 'name'
        ? { kind: 'name', index: name.index, word: words[name.index]! }
        : { kind: 'none' },
  };
}

const isString = (v: unknown): v is string => typeof v === 'string';

/** Validate a `Structured` arriving from a client. Field by field: nothing here may be assumed. */
function readStructured(raw: unknown): { value: Structured } | { error: string } {
  if (!isRecord(raw)) return { error: 'structured must be an object' };
  const { verb, kind, name, namespace, flags } = raw;
  if (!isString(verb)) return { error: 'structured.verb must be a string' };
  for (const [k, v] of [['kind', kind], ['name', name], ['namespace', namespace]] as const) {
    if (v !== undefined && !isString(v)) return { error: `structured.${k} must be a string` };
  }
  const list: Flag[] = [];
  if (flags !== undefined) {
    if (!Array.isArray(flags)) return { error: 'structured.flags must be an array' };
    for (const f of flags) {
      if (!isRecord(f) || !isString(f.name)) return { error: 'every flag needs a name' };
      if (f.value !== undefined && !isString(f.value)) return { error: 'a flag value must be a string' };
      if (typeof f.enabled !== 'boolean') return { error: 'every flag needs an enabled boolean' };
      list.push({ name: f.name, ...(f.value !== undefined && { value: f.value }), enabled: f.enabled });
    }
  }
  return {
    value: {
      verb,
      ...(kind !== undefined && { kind: kind as string }),
      ...(name !== undefined && { name: name as string }),
      ...(namespace !== undefined && { namespace: namespace as string }),
      flags: list,
    },
  };
}

export function createService(opts: ServiceOptions): FastifyInstance {
  const token = fs.readFileSync(opts.tokenPath, 'utf8').trim();
  const app = Fastify();

  // Read from the listening server so that listening on port 0 works.
  const boundPort = (): number => {
    const addr = app.server.address();
    return addr !== null && typeof addr === 'object' ? addr.port : -1;
  };

  /**
   * The path of an origin-form request target, with the query and any fragment dropped. Not
   * decoded: this is only ever compared against a literal, and decoding would make `/%2F` equal.
   */
  const pathOf = (url: string | undefined): string => (url ?? '').split(/[?#]/)[0]!;

  app.addHook('onRequest', async (req, reply) => {
    if (!bearerMatches(req.headers.authorization, token)) {
      /**
       * The ONE response in this service that a request without the bearer is answered with in
       * something other than JSON — and it is still a 401, and it is still not the page.
       *
       * A browser cannot put a header on a top-level navigation, and the fragment that carries
       * the token is by definition never sent to a server; so the first `GET /` of a launch
       * always arrives with no bearer. The body here is the authentication challenge: it holds
       * no markup of the app, no cluster name, no binary, nothing but the few lines that read
       * `#token=` out of the address bar and ask for `/` again with `Authorization: Bearer`.
       * The app itself — its markup, its CSS, its JS — is served only to that second request.
       *
       * Host is checked before the HTML body is chosen (the status would be 401 either way), so
       * a rebound name gets the same JSON as every other unauthenticated request.
       *
       * The PATH is compared, not the whole request target. `req.url` carries the query string,
       * so an exact match on `/` answered `/?r=2#token=…` — the shape of a bookmarked or reloaded
       * launch URL — with the JSON 401 and no way to go on, which is a first-run dead end for
       * anyone who keeps the link. Only `/` itself gets the challenge; `/anything` does not.
       */
      if (req.method === 'GET' && pathOf(req.url) === '/' && isAllowedHost(req.headers.host, boundPort())) {
        return reply.code(401).headers(PAGE_HEADERS).type('text/html; charset=utf-8')
          .send(pageFile('bootstrap.html'));
      }
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!isAllowedHost(req.headers.host, boundPort())) {
      return reply.code(403).send({ error: 'forbidden host' });
    }
    if (!isAllowedOrigin(req.headers.origin, boundPort())) {
      return reply.code(403).send({ error: 'forbidden origin' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  // The page. Behind the same hook as everything else: see the comment in it.
  for (const [url, { file, type }] of PAGE) {
    app.get(url, async (_req, reply) =>
      reply.headers(PAGE_HEADERS).type(type).send(pageFile(file)));
  }

  /**
   * What the kubeconfig offers: context names, namespaces and server URLs, and NOTHING a
   * credential could be reconstructed from — no `users` block, no exec command, no args, no env.
   *
   * `credentialPlugins` is projected OUT here rather than passed through. `readTargets` now
   * reports the exec command each context needs, because consent cannot be asked for without it,
   * but the target tree is not where that belongs: it is read on every page load and by anything
   * listing targets, and it had the property that no part of the `users` block reached it. That
   * property is kept, and the one field consent needs is served by `GET /v1/plugins` instead,
   * which exists for that purpose and says what granting means.
   */
  app.get('/v1/targets', async (_req, reply) => {
    const view = opts.view;
    if (view === undefined) return reply.code(503).send({ error: 'views-not-configured' });
    const { credentialPlugins: _omitted, ...rest } = await view.targets();
    return reply.code(200).send(rest);
  });

  /**
   * The credential plugins this kubeconfig needs, what each one resolves to, whether it is
   * granted, and -- for each -- exactly what granting it would mean. This is the one route that
   * serves a field from the kubeconfig's `users` block, and it exists because consent cannot be
   * asked for without naming the binary being consented to.
   */
  app.get('/v1/plugins', async (_req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const report = await plugins.report();
    return reply.code(200).send({
      ...report,
      // The policy a target with no granted plugin gets, named so a client never has to infer it.
      policy: 'DenyAll',
      plugins: report.plugins.map((p) => ({ ...p, consent: grantConsent(p) })),
    });
  });

  /**
   * Grant one credential plugin. The body names it as the report showed it; the absolute path
   * written into the allowlist is derived here from the kubeconfig and this app's own PATH.
   *
   * There is no confirmation step on the wire. The bearer token IS the authorisation -- it is the
   * same token an approval is keyed by -- and a dialog in the engine could not tell a person from
   * a script anyway. Asking a human is the client's job: see `kubectlman plugins grant`, which
   * refuses without a terminal unless --yes is given.
   */
  app.post('/v1/plugins/grant', async (req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const raw = req.body;
    const command = isRecord(raw) ? raw.command : undefined;
    if (typeof command !== 'string' || command === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'command must be a non-empty string' });
    }
    const report = await plugins.report();
    const wanted = resolveGrantRequest(command, report);
    if ('refused' in wanted) {
      return reply.code(wanted.refused === 'unknown' ? 404 : 409).send({
        error: wanted.refused === 'unknown' ? 'unknown-plugin' : 'unresolvable-plugin',
        reason: wanted.refused === 'unknown'
          ? 'no context in your kubeconfig needs that credential plugin, so there is nothing to grant'
          : 'that command could not be resolved to a file on this machine, so there is nothing to grant',
      });
    }
    await plugins.grant(wanted.command);
    return reply.code(200).send({ granted: wanted.command, consent: grantConsent(wanted.status) });
  });

  /** Revoke one grant, by the absolute path it was granted as. */
  app.post('/v1/plugins/revoke', async (req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const raw = req.body;
    const command = isRecord(raw) ? raw.command : undefined;
    if (typeof command !== 'string' || command === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'command must be a non-empty string' });
    }
    // Unlike granting, this takes the caller's string as given: a grant whose context has left the
    // kubeconfig must still be revocable, and removing something is the safe direction.
    return reply.code(200).send({ revoked: await plugins.revoke(command) });
  });

  /** Which kubectl binaries were found, with the version each one reported. */
  app.get('/v1/binaries', async (_req, reply) => {
    const view = opts.view;
    if (view === undefined) return reply.code(503).send({ error: 'views-not-configured' });
    return reply.code(200).send(await view.binaries());
  });

  /* ------------------------------------------------------- downloading a kubectl */

  /**
   * What this app will offer to install, and — stated in the same answer — **exactly what it
   * verifies**, because this is the route a client builds an install button from.
   *
   * `verification` is not decoration. Signature verification is blocked upstream (see
   * `sigstore-limitation.test.ts`), so an installed binary is checked against a checksum served
   * from the same origin as the binary: that detects corruption and truncation, and does not
   * detect a compromised origin. A UI that renders this verbatim cannot accidentally claim more.
   */
  app.get('/v1/releases', async (_req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    try {
      return reply.code(200).send({
        ...(await binaries.releases()),
        verification: {
          digest: 'sha256 published beside the binary on dl.k8s.io',
          signature: 'unavailable',
          summary:
            'Downloads are checked against the SHA-256 published beside them. That checksum comes'
            + ' from the same origin as the binary, so it detects a corrupted or truncated'
            + ' download and does not detect a compromised origin. Signature verification is not'
            + ' performed: Kubernetes publishes detached cosign artifacts with no Rekor bundle,'
            + ' which the sigstore library cannot verify safely.',
        },
      });
    } catch (e) {
      // A network failure is not a server fault; say which host could not be reached, not a stack.
      return reply.code(502).send({ error: 'release-list-unavailable', reason: (e as Error).message });
    }
  });

  /**
   * Install one kubectl release. **The only route in this service that touches the network**, and
   * the only one that writes an executable to disk, so it is explicit by construction: a POST
   * naming a version, never a side effect of listing or selecting.
   *
   * `latest` resolves to the `stable.txt` channel and the resolved version is echoed back, so a
   * client never has to guess what it got. It is NOT `latest.txt`, which tracks pre-releases —
   * measured at `v1.39.0-alpha.0`, which `installRelease`'s own allowlist would then refuse.
   *
   * A failure installs nothing: `installRelease` stages into a private temp directory inside the
   * cache and atomically renames, and removes the staging directory on every path out.
   */
  app.post('/v1/binaries/install', async (req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    const raw = req.body;
    const asked = isRecord(raw) ? raw.version : undefined;
    if (typeof asked !== 'string' || asked === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'version must be a non-empty string' });
    }
    let version = asked;
    if (asked === 'latest' || asked === 'stable') {
      try {
        version = (await binaries.releases()).stable;
      } catch (e) {
        return reply.code(502).send({ error: 'release-list-unavailable', reason: (e as Error).message });
      }
    }
    if (!/^v\d+\.\d+\.\d+$/.test(version)) {
      return reply.code(400).send({
        error: 'bad-version',
        reason: `'${asked}' is not a kubectl release version: give vMAJOR.MINOR.PATCH, or 'latest'`,
      });
    }
    let binary: Binary;
    try {
      binary = await binaries.install(version);
    } catch (e) {
      // 502, not 500: what failed is the download or its verification, not this service.
      return reply.code(502).send({ error: 'install-failed', version, reason: (e as Error).message });
    }
    // The same words the receipt will use for this binary, from the same function. See
    // `provenanceOf`: one answer to "what is known about these bytes", not two.
    return reply.code(200).send({ installed: binary, requested: asked, provenance: provenanceOf(binary) });
  });

  /**
   * Remove one installed release. Takes the version, never a path: the cache directory is this
   * service's own and a caller has no business naming a file inside it.
   */
  app.post('/v1/binaries/remove', async (req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    const raw = req.body;
    const version = isRecord(raw) ? raw.version : undefined;
    if (typeof version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(version)) {
      return reply.code(400).send({ error: 'bad-version', reason: 'version must be vMAJOR.MINOR.PATCH' });
    }
    try {
      return reply.code(200).send({ removed: await binaries.remove(version), version });
    } catch (e) {
      return reply.code(409).send({ error: 'remove-failed', version, reason: (e as Error).message });
    }
  });

  /* ------------------------------------------------------------------ preferences */

  /** The stored preferences. Holds no credential; it is served to the page like the rest. */
  app.get('/v1/prefs', async (_req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    return reply.code(200).send(await prefs.read());
  });

  /**
   * Replace the preferences. A whole document, validated field by field by `parsePrefs` — so a
   * client that sends an unknown field, a theme this app does not offer, a `keep` outside the
   * store's range or a malformed per-target choice gets a document with those parts dropped
   * rather than a 400, and the answer is **what was actually stored**. A client that cares can
   * compare; one that does not cannot drift from the file.
   *
   * PUT rather than PATCH deliberately: a per-target choice can be REMOVED (back to `latest`),
   * and a merge semantics would make deletion unexpressible without a sentinel.
   */
  app.put('/v1/prefs', async (req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    }
    const stored = parsePrefs(req.body);
    await prefs.write(stored);
    return reply.code(200).send(stored);
  });

  /**
   * Whether this target's kubectl is within kubectl's supported skew of its server.
   *
   * The server version is learned by **running `kubectl version -o json` through the ordinary run
   * pipeline** — the gate, the capture proxy, the managed kuberc and redaction all apply, and
   * `version` is already on the read allowlist. That is the design's own rule: kubectl is the only
   * interface to a cluster, and this route does not get an exception from it.
   *
   * It **warns and offers; it never installs**. `verdict.fix` names a minor; acting on it is a
   * separate, explicit POST to the install route.
   *
   *   200 a verdict, or `verdict: null` when the server version could not be read
   *   503 there is no kubectl to ask with, or runs are not configured
   *
   * It takes no body. A client must therefore send **no** `Content-Type: application/json`, or
   * send `{}`: Fastify refuses an empty body against that content type in its own parser, before
   * any handler runs, and the 400 it produces mentions neither this route nor the real problem.
   * The page's `api()` only sets the header when there is a body, so it is already correct.
   */
  app.post('/v1/targets/:id/skew', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const id = (req.params as { id: string }).id;
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });

    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }
    const argv = ['version', '-o', 'json'];
    let receipt: Receipt;
    try {
      receipt = await (deps.run ?? runCommand)({
        argv,
        target,
        binary: selection.binary,
        selection,
        resolved: await deps.resolvedPath(),
        kubercPath: await deps.kubercPath(target),
        kubeconfigPaths: await deps.kubeconfigPaths(),
        secret: token,
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs: Math.min(SKEW_TIMEOUT_MS, deps.timeoutMs),
        command: 'kubectl version -o json',
        ...(deps.env !== undefined && { env: deps.env() }),
      });
    } catch (e) {
      if (e instanceof RefusedError) return reply.code(403).send({ error: e.kind, reason: e.reason });
      throw e;
    }
    /*
     * `display.stdout` and not `stdout`: the retained copy has been through the document
     * reducers, and what is parsed here must be the bytes kubectl wrote. This never leaves the
     * engine -- only the two version strings and a verdict built from them do -- and `version -o
     * json` carries no credential: it is the client's build info and the server's build info.
     */
    const server = serverGitVersion(receipt.display.stdout);
    const verdict = server === undefined ? undefined : checkSkew(selection.binary.version, server);
    return reply.code(200).send({
      targetId: id,
      client: selection.binary.version,
      binary: selection.binary.path,
      selection,
      verdict: verdict ?? null,
      ...(server === undefined && {
        reason: receipt.exitCode === 0
          ? 'kubectl answered, but its output carried no server version: the cluster may be unreachable'
          : `kubectl exited ${String(receipt.exitCode)} without reaching the server`,
      }),
      exitCode: receipt.exitCode,
      calls: receipt.calls.length,
    });
  });

  /**
   * Parse a command line into fields, or render fields into a command line — whichever the body
   * asks for, with the answer always describing the resulting TEXT. Pure: it reads no file, runs
   * nothing, and resolves no target.
   *
   * It exists because the two-way binding in the page must agree with what the engine will
   * actually execute, and the only way to guarantee that without a bundler is for the page to ask
   * the engine. A second parser in JavaScript would be a second answer to "what is the verb".
   */
  app.post('/v1/command', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    if (raw.structured !== undefined) {
      const s = readStructured(raw.structured);
      if ('error' in s) return reply.code(400).send({ error: 'bad-request', reason: s.error });
      let text: string;
      try {
        text = renderCommand(s.value);
      } catch (e) {
        // renderCommand refuses a field that would not survive the round trip (empty, or starting
        // with a dash, or a name with no kind). That is a message for the field, not a protocol
        // error the page can do nothing with.
        if (!(e instanceof TypeError)) throw e;
        return reply.code(400).send({ error: 'bad-structure', reason: e.message });
      }
      return reply.code(200).send(viewOf(text));
    }
    if (!isString(raw.text)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'give either text (a string) or structured (an object)' });
    }
    return reply.code(200).send(viewOf(raw.text));
  });

  /**
   * Run a command. The order here is the whole point: interpolate, then freeze, then classify —
   * so a `{{variable}}` that resolves to `delete` is refused as an interpolation, before
   * anything can be approved, and never reaches a confirmation dialog as a read.
   *
   *   403 the command is refused: the gate rejected it, a variable landed in a verb or flag
   *       name, or the binary no longer matches the digest it was installed with
   *   409 a human must confirm. The reply carries the frozen argv, because the approval is an
   *       HMAC over exactly those words — computed by the holder of the launch token, which is
   *       whoever can read the token file. The token is never echoed back.
   *   400 the body is not a kubectl command, or names no target when several exist
   *   404 the named target is not one the kubeconfig offers
   *   503 the service was started without the ability to run anything
   */
  app.post('/v1/run', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });

    const parsed = readBody(req.body);
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-request', reason: parsed.error });
    const { text, vars, targetId, approval, cwd } = parsed.body;

    let resolvedText: string;
    try {
      resolvedText = interpolate(text, vars);
    } catch (e) {
      // InterpolationError is a refusal (a variable in a verb or flag-name position); a
      // ParseError is text that is not a command line at all, which is a malformed request.
      if (e instanceof InterpolationError) return reply.code(403).send({ error: 'interpolation', reason: e.message });
      if (e instanceof ParseError) return reply.code(400).send({ error: 'bad-command', reason: e.message });
      throw e;
    }

    let argv: string[];
    try {
      argv = freeze(resolvedText);
    } catch (e) {
      if (e instanceof ParseError) return reply.code(400).send({ error: 'bad-command', reason: e.message });
      throw e;
    }

    /*
     * Relative file paths become absolute HERE, after freeze and before classify, so that the
     * words the gate reads, the words an approval is an HMAC over, and the words kubectl runs are
     * all the same words. The caller sees them in the 409's argv, which is the point: a
     * confirmation dialog that said `-f ./deploy.yaml` was naming a file nobody could identify.
     *
     * A caller with no working directory sends none and the gate refuses the relative path. That
     * is the ruling, and the resolution sits on this side of the wire rather than in the CLI
     * because getting it right needs the dispatched command's flag arity: on `logs`, `-f` is
     * `--follow` and the word after it is the pod, so a resolver without the table would rewrite
     * the pod name of the most common command this app runs.
     */
    if (cwd !== undefined) argv = resolveLocalPaths(argv, cwd);

    const targets = await deps.targets();
    const target = targetId === undefined
      ? (targets.length === 1 ? targets[0] : undefined)
      : targets.find((t) => t.id === targetId);
    if (target === undefined) {
      return targetId === undefined
        ? reply.code(400).send({ error: 'target-required', reason: `name one of the ${targets.length} targets to run against` })
        : reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    }

    // The service's own bound wins: a caller cannot ask for a longer one.
    const timeoutMs = Math.min(parsed.body.timeoutMs ?? deps.timeoutMs, deps.timeoutMs);
    // Resolved here, after the target and before anything is executed. A machine with no kubectl
    // gets a reason it can act on, not a 500 -- and it stops being true the moment one is
    // installed, with no restart.
    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      // The reason is `resolveBinary`'s own sentence, which names the missing version or path.
      // A generic "no kubectl" would be useless to a user who pinned one deliberately.
      return reply.code(503).send({
        error: 'no-kubectl',
        unmet: selection.unmet,
        choice: selection.choice,
        reason: selection.reason,
      });
    }
    const binary = selection.binary;
    const run = deps.run ?? runCommand;
    let receipt: Receipt;
    try {
      receipt = await run({
        argv,
        target,
        binary,
        selection,
        resolved: await deps.resolvedPath(),
        kubercPath: await deps.kubercPath(target),
        kubeconfigPaths: await deps.kubeconfigPaths(),
        // The approval is an HMAC keyed by the launch token, which is also the bearer: the
        // holder of the token file computes it, so no endpoint hands one out.
        secret: token,
        ...(approval !== undefined && { approval }),
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs,
        command: resolvedText,
        ...(deps.env !== undefined && { env: deps.env() }),
      });
    } catch (e) {
      if (e instanceof RefusedError) {
        return e.kind === 'confirmation-required'
          ? reply.code(409).send({ error: e.kind, reason: e.reason, argv: [...e.argv] })
          : reply.code(403).send({ error: e.kind, reason: e.reason });
      }
      throw e;
    }
    if (opts.historyDir !== undefined) {
      // The run has happened; failing to remember it must not hide its result.
      // The user's own `keep`, read now rather than at startup, so lowering it in the preferences
      // window prunes on the next run. A service with no prefs configured keeps the store default.
      const keep = opts.prefs === undefined ? undefined : (await opts.prefs.read()).keep;
      await appendRun(opts.historyDir, receipt, new Date(), keep).catch((e: unknown) => {
        app.log.warn({ err: e }, 'run history could not be written');
      });
    }
    return reply.code(200).send(receipt);
  });

  /** Recent runs, newest first. Summaries only: no env, no PATH, no output. */
  app.get('/v1/runs', async (req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    const raw = Number((req.query as { limit?: string }).limit);
    const limit = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LIST;
    return reply.code(200).send({ runs: await listRuns(opts.historyDir, limit) });
  });

  /**
   * Where data lives and how much of it there is: the read-only half of the preferences window's
   * storage pane. Separate from `GET /v1/prefs` so that what is STORED and what is DERIVED are
   * not mixed into one document a `PUT` would then have to reject half of.
   */
  app.get('/v1/storage', async (_req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    const { keep } = await prefs.read();
    return reply.code(200).send({
      ...prefs.locations(),
      keep,
      maxKeep: MAX_KEEP,
      runs: opts.historyDir === undefined ? null : (await listRuns(opts.historyDir, MAX_LIST)).length,
      historyConfigured: opts.historyDir !== undefined,
    });
  });

  /**
   * Delete every stored run. Explicit, and a POST: this is the "clear history" control in the
   * preferences window, and it is not something a prefetch or a stray GET may do.
   */
  app.post('/v1/runs/clear', async (_req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    return reply.code(200).send({ cleared: await clearRuns(opts.historyDir) });
  });

  /** One stored run. It carries the receipt's env and PATH (home paths): local UI only. */
  app.get('/v1/runs/:id', async (req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    try {
      return reply.code(200).send(await readRun(opts.historyDir, (req.params as { id: string }).id));
    } catch {
      return reply.code(404).send({ error: 'unknown-run' });
    }
  });

  return app;
}

export async function start(opts: ServiceOptions): Promise<{
  /** The address the socket actually bound, as reported by the OS. */
  address: string;
  port: number;
  url: string;
  close(): Promise<void>;
}> {
  const app = createService(opts);
  await app.listen({ host: opts.bindHost, port: opts.port ?? 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr !== 'object') throw new Error('service is not listening on a TCP port');
  return {
    address: addr.address,
    port: addr.port,
    url: `http://${opts.bindHost}:${addr.port}`,
    close: () => app.close(),
  };
}
