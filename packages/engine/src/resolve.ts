/** From what a request asks for to a command that is ready to run, and what is remembered of it. */

import crypto from 'node:crypto';
import os from 'node:os';
import type { FastifyReply } from 'fastify';
import { hasPlugin, type Binary } from './binaries.js';
import {
  commandMeant, editAsGet, expandHome, filePathSites, findVariables, freeze, interpolate, InterpolationError,
  isRemotePath, KUBECTL_VERBS, locateCommandName, namespaceOf, ParseError, readsManifest, resolveLocalPaths, splitLine,
  unknownFlag, withKubectl, type Line, type NamespaceScope,
} from './command.js';
import type { Discovery } from './discovery.js';
import { classify, rawPaths, type Grants } from './gate.js';
import { helmNamespace, readHelm, readsValues } from './helm.js';
import { isRecord } from './json.js';
import type { Target } from './kubeconfig.js';
import type { By, Log } from './log.js';
import { objectsToSend, tooLarge } from './manifest.js';
import type { RunDeps, ServiceOptions } from './options.js';
import { namesOneFile } from './paths.js';
import { isHelm, isKubectl, isOurs, pipelineOf, pipelineText, weigh, type Pipeline } from './pipeline.js';
import type { Receipt, RunRequest } from './run.js';
import type { BinarySelection } from './skew.js';
import { appendRun, type RunOrigin } from './store.js';
import { checkResult, parseTests, type Checked, type Checks, type Kept, type TestResult } from './tests.js';
import { isItemId, isWorkspaceId, readEnvironment, WorkspaceError } from './workspace.js';

type Body = {
  /** The command text, with `{{variables}}` still in it. */
  text: string;
  /** What somebody typed, and what was kept from earlier results. Null for what was not in there: see `Kept`. */
  vars: Kept;
  targetId?: string;
  approval?: string;
  timeoutMs?: number;
  /** The caller's own name for this run, so that it can stop it: `POST /v1/run/:id/cancel`. */
  runId?: string;
  /** What goes in on standard input. Only for a command that has `-f -`, and then not optional. */
  manifest?: string;
  /**
   * A stored environment to fill the `{{variables}}` from. Resolved HERE rather than by the
   * caller, for two reasons: the receipt then records which environment a run used, and the CLI
   * gets environments without a second copy of the merge. `vars` wins over it, so a value typed
   * in the request bar overrides the stored one.
   */
  environment?: string;
  /** Which saved request this run came from, recorded on the receipt. See `RunOrigin`. */
  origin?: RunOrigin;
  /**
   * The caller's own working directory, for resolving the relative file paths it wrote. Only a
   * caller that HAS one sends it; a browser has none, and the gate refuses a relative path rather
   * than resolving it against this service's directory, which is nobody's project.
   */
  cwd?: string;
};

/**
 * What a command waiting for a confirmation is about to touch, sent with the 409 that asks.
 *
 * Worked out here, from the argv that will run, because the page has no parser: it used to print
 * the context's default namespace under every command, `delete pod web -n kube-system` included.
 */
type Where = {
  targetId: string;
  context: string;
  server: string;
  /** Empty only when `from` is `everywhere`. */
  namespaces: string[];
  /** Whether the command named it, the manifest did, or the context's default applies. */
  from: 'command' | 'context' | 'everywhere' | 'manifest';
  /** What a manifest would write. A namespace is where it lands if its kind has one at all. */
  objects?: { kind: string; name: string; namespace: string }[];
};

export function whereOf(target: Target, scope: NamespaceScope, manifest?: string): Where {
  const at = { targetId: target.id, context: target.context, server: target.server };
  if (manifest !== undefined) {
    const otherwise = scope.kind === 'named' ? scope.name : target.namespace;
    const objects = objectsToSend(manifest).map((o) => ({ ...o, namespace: o.namespace || otherwise }));
    return { ...at, namespaces: [...new Set(objects.map((o) => o.namespace))], from: 'manifest', objects };
  }
  if (scope.kind === 'all') return { ...at, namespaces: [], from: 'everywhere' };
  if (scope.kind === 'named') return { ...at, namespaces: [scope.name], from: 'command' };
  return { ...at, namespaces: [target.namespace], from: 'context' };
}

/**
 * What a question says about where it is for. For a line with more than one kubectl that is the first
 * one that asks, and the line itself comes along as text: `argv` has marks in it that nobody can read.
 */
export function asked(target: Target, argv: readonly string[], pipe: Pipeline | undefined, manifest?: string): { where: Where; act?: string; command?: string } {
  const asks = pipe?.steps.filter(isOurs).find((s) => weigh({ steps: [s] }, { plugins: [] }).decision !== 'allow');
  const step = asks ?? pipe?.steps.find(isOurs);
  const words = step?.argv ?? argv;
  const command = pipe && { command: pipelineText(pipe) };
  if (step !== undefined && isHelm(step)) {
    const { name } = readHelm(words);
    const alone = pipe!.steps.length === 1 && pipe!.output === undefined;
    const act = ['install', 'upgrade', 'rollback', 'uninstall'].includes(name) ? name : /^(?:get|status)/.test(name) ? 'look' : undefined;
    return { where: whereOf(target, helmNamespace(words)), ...(alone && act !== undefined && { act }), ...command };
  }
  const at = locateCommandName(words);
  const verb = at.kind === 'name' ? words[at.index] : undefined;
  // A line with a pipe can ask for more than what its kubectl does, so it gets the general question. So does a
  // read with a flag nobody knows or a file from the internet, because then showing is not all it does.
  const shows = (verb === 'get' || verb === 'describe') && unknownFlag(words, verb) === undefined && !filePathSites(words).some((s) => isRemotePath(s.value));
  const act = pipe !== undefined ? undefined : verb === 'delete' ? 'delete' : shows ? 'look' : undefined;
  return { where: whereOf(target, scopeOfPath(words) ?? namespaceOf(words), manifest), ...(act && { act }), ...command };
}

/** `get --raw /api/v1/namespaces/shop/pods` is about shop, whatever the context or `-n` says. */
function scopeOfPath(argv: readonly string[]): NamespaceScope | undefined {
  const path = rawPaths(argv).at(-1);
  if (path === undefined) return undefined;
  const name = /\/namespaces\/([^/]+)/.exec(path.split('?')[0]!)?.[1];
  return name === undefined ? { kind: 'all' } : { kind: 'named', name };
}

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

const RUN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Validate the request body by hand: it arrives from a client and nothing here may be assumed. */
function readBody(raw: unknown): { body: Body } | { error: string } {
  if (!isRecord(raw)) return { error: 'the body must be a JSON object' };
  const { text, vars, targetId, approval, timeoutMs, cwd } = raw;
  if (typeof text !== 'string' || text.trim() === '') return { error: 'text must be a non-empty command string' };
  if (vars !== undefined && !isRecord(vars)) return { error: 'vars must be an object' };
  const entries = Object.entries(vars ?? {});
  if (entries.some(([, v]) => v !== null && typeof v !== 'string')) return { error: 'every variable value must be a string' };
  if (targetId !== undefined && typeof targetId !== 'string') return { error: 'targetId must be a string' };
  if (approval !== undefined && typeof approval !== 'string') return { error: 'approval must be a string' };
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return { error: 'timeoutMs must be a positive number of milliseconds' };
  }
  // Refused rather than ignored: a caller that sends a directory this service cannot read as one
  // means its paths to be resolved, and resolving them against the wrong base is the failure this
  // whole seam exists to prevent. See `isUsableCwd` for why the predicate is what it is.
  if (cwd !== undefined && !isUsableCwd(cwd)) return { error: CWD_REFUSAL };
  const { environment, origin, runId, manifest } = raw;
  if (manifest !== undefined && typeof manifest !== 'string') return { error: 'the manifest must be a string' };
  const no = manifest === undefined ? undefined : tooLarge(manifest, 'sent');
  if (no !== undefined) return { error: no };
  if (runId !== undefined && (typeof runId !== 'string' || !RUN_ID.test(runId))) {
    return { error: 'runId must be a UUID' };
  }
  // The id names a FILE, so it is checked against the one predicate that decides that question.
  if (environment !== undefined && (typeof environment !== 'string' || !isWorkspaceId(environment))) {
    return { error: 'environment must be the id of a stored environment' };
  }
  const read = readOrigin(origin);
  if ('error' in read) return { error: read.error };
  return {
    body: {
      text,
      vars: Object.fromEntries(entries) as Kept,
      ...(targetId !== undefined && { targetId }),
      ...(approval !== undefined && { approval }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(cwd !== undefined && { cwd }),
      ...(environment !== undefined && { environment }),
      ...(runId !== undefined && { runId }),
      ...(manifest !== undefined && { manifest }),
      ...(read.value !== undefined && { origin: read.value }),
    },
  };
}

/**
 * Where a run came from, as a caller states it.
 *
 * `collectionId` names a file and is held to `isWorkspaceId`; `requestId` is a key inside one and
 * is held to `isItemId`, which is looser because an ingest id is `apiVersion/kind/namespace/name`.
 * Both are refused rather than dropped: a caller that asked for its run to be findable and was
 * silently given a run that is not would have nothing to show for it.
 */
export function readOrigin(raw: unknown): { value?: RunOrigin } | { error: string } {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { error: 'origin must be an object naming a collection and a request' };
  const { collectionId, requestId, assistant } = raw;
  if (assistant !== undefined && assistant !== true) return { error: 'origin.assistant is true or left out' };
  const by: Pick<RunOrigin, 'assistant'> = assistant === true ? { assistant } : {};
  if (assistant && collectionId === undefined && requestId === undefined) return { value: by };
  if (typeof collectionId !== 'string' || !isWorkspaceId(collectionId)) {
    return { error: 'origin.collectionId must be the id of a stored collection' };
  }
  if (!isItemId(requestId)) return { error: 'origin.requestId must be the id of an item in it' };
  return { value: { collectionId, requestId, ...by } };
}

/**
 * Everything the two run routes do before they diverge: validate the body, merge the named
 * environment UNDER the request's own variables, interpolate, freeze, make the caller's relative
 * paths absolute, resolve the target and the kubectl, and read the grants.
 *
 * One copy, because two would be two orderings to keep in step. A streaming route that had its
 * own would be a route where the environment merge, the interpolation refusal or the path
 * resolution could go missing and nothing would fail -- and `interpolate` before `freeze` is the
 * step that stops a `{{variable}}` becoming a verb, which is not a step to have two of.
 *
 * Returns either what the caller needs or the reply to send, which is the shape that keeps every
 * refusal's status and wording identical on both routes.
 */
type ResolvedRun = {
  /** The frozen, interpolated, path-resolved argv. Nothing re-resolves it after this. */
  argv: string[];
  /** The whole line, when it is more than one kubectl. `argv` is then the first one in it. */
  pipe?: Pipeline;
  /** The gate asked about it, so it may have changed something. */
  changes: boolean;
  cwd?: string;
  /** The command text the argv came from, for `display.command`. */
  resolvedText: string;
  target: Target;
  selection: BinarySelection;
  binary: Binary;
  helm?: Binary;
  timeoutMs: number;
  grants: Grants;
  approval?: string;
  origin?: RunOrigin;
  runId?: string;
  /** What goes in on standard input, for a command that has `-f -`. */
  manifest?: string;
  /** The tests that came with it, ready for its result. Absent when none did. */
  check?: (ran: Checked) => Checks;
};

/** Whom a command is for that came in from outside the engine. */
export const forWhom = (origin: RunOrigin | undefined): By => (origin?.assistant === true ? 'assistant' : 'you');

export function createRuns(opts: ServiceOptions, token: string, discovery: Discovery, log: Log) {
  const { sessionRequest } = discovery;

  async function resolveRun(
    body: unknown, deps: RunDeps, reply: FastifyReply, instead?: typeof editAsGet,
  ): Promise<{ value: ResolvedRun } | { refused: FastifyReply }> {
    const parsed = readBody(body);
    if ('error' in parsed) return { refused: reply.code(400).send({ error: 'bad-request', reason: parsed.error }) };
    const { vars, targetId, approval, cwd, environment } = parsed.body;
    // Before anything runs: finding out after a delete that its test had no path is too late.
    const raw = (body as { tests?: unknown }).tests;
    const tests = parseTests(raw);
    if ('error' in tests) return { refused: reply.code(400).send({ error: 'bad-test', reason: tests.error }) };
    const text = withKubectl(parsed.body.text);

    /*
     * The environment is read BEFORE interpolation and merged UNDER the request's own variables,
     * and that is the whole of what an environment does to a run. Everything after this line is
     * the pipeline that already existed: interpolate, freeze, classify, approve, execute that
     * exact array. A stored value is a VALUE — `interpolate` refuses one that would land in the
     * binary, the verb, the word cobra dispatches on or a flag name, and quotes the rest so it
     * stays one word — so a file on disk cannot change what command runs or which flags it
     * carries. That property is asserted end to end in workspace.test.ts.
     *
     * A named environment that is not there is a 404 rather than an empty set of values: running
     * with `{{ns}}` left standing would send kubectl a literal `{{ns}}` as a namespace, which is
     * a confusing failure for a request whose environment was renamed.
     */
    let stored: Record<string, string> = {};
    if (environment !== undefined) {
      const where = opts.workspace;
      if (where === undefined) return { refused: reply.code(503).send({ error: 'workspace-not-configured' }) };
      try {
        stored = (await readEnvironment(where.environmentsDir, environment)).environment.values;
      } catch (e) {
        if (!(e instanceof WorkspaceError)) throw e;
        return { refused: reply.code(e.kind === 'not-found' ? 404 : 400).send({
          error: e.kind === 'not-found' ? 'unknown-environment' : 'bad-environment',
          reason: e.message,
        }) };
      }
    }
    // One that is null was to come out of an earlier result, and was not in there. It has no value then: with that
    // of the environment, the command would be about something else than the one before it.
    const resolvedVars = Object.fromEntries(Object.entries({ ...stored, ...vars }).filter((one): one is [string, string] => one[1] !== null));
    const origin: RunOrigin | undefined = parsed.body.origin === undefined && environment === undefined
      ? undefined
      : { ...parsed.body.origin, ...(environment !== undefined && { environmentId: environment }) };

    let resolvedText: string;
    let unfilled: string[];
    let line: Line | undefined;
    try {
      line = splitLine(text);
      if (line !== undefined && instead !== undefined) throw new ParseError('kubectl edit opens in the editor here, so there is nothing to pipe');
      if (line !== undefined && origin?.assistant === true && (line.parts.length > 1 || line.rest !== '')) {
        throw new ParseError('an assistant gets one command at a time, without pipes or files. Use -l, -o jsonpath or --tail to get less');
      }
      resolvedText = line === undefined ? interpolate(text, resolvedVars) : text;
      unfilled = findVariables(text).filter((name) => !Object.hasOwn(resolvedVars, name));
    } catch (e) {
      // InterpolationError is a refusal (a variable in a verb or flag-name position); a
      // ParseError is text that is not a command line at all, which is a malformed request.
      if (e instanceof InterpolationError) return { refused: reply.code(403).send({ error: 'interpolation', reason: e.message }) };
      if (e instanceof ParseError) return { refused: reply.code(400).send({ error: 'bad-command', reason: e.message }) };
      throw e;
    }

    if (unfilled.length > 0) {
      const names = unfilled.map((name) => `{{${name}}}`).join(', ');
      return { refused: reply.code(400).send({
        error: 'unfilled', names: unfilled, reason: `${names} ${unfilled.length === 1 ? 'has' : 'have'} no value, so nothing was run`,
      }) };
    }

    let argv: string[];
    let pipe: Pipeline | undefined;
    try {
      if (line === undefined) argv = freeze(resolvedText);
      else {
        pipe = await pipelineOf(line, {
          vars: resolvedVars, home: os.homedir(), path: (await deps.resolvedPath()).path, ...(cwd !== undefined && { cwd }),
        });
        resolvedText = pipelineText(pipe);
        argv = (pipe.steps.find(isKubectl) ?? pipe.steps.find(isOurs)!).argv;
      }
    } catch (e) {
      if (e instanceof InterpolationError) return { refused: reply.code(403).send({ error: 'interpolation', reason: e.message }) };
      if (e instanceof ParseError) return { refused: reply.code(400).send({ error: 'bad-command', reason: e.message }) };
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
    if (instead !== undefined) {
      const other = instead(argv);
      if ('refused' in other) return { refused: reply.code(400).send({ error: 'bad-command', reason: other.refused }) };
      argv = other.argv;
    }
    for (const words of pipe === undefined ? [argv] : pipe.steps.filter(isKubectl).map((step) => step.argv)) {
      const at = locateCommandName(words);
      const word = at.kind === 'name' ? words[at.index]! : '';
      // A word that cannot be the name of a command is refused by the gate, which says what is wrong with it.
      if (!/^[a-z0-9][\w.-]*$/i.test(word) || KUBECTL_VERBS.has(word) || await hasPlugin(word, (await deps.resolvedPath()).path)) continue;
      const meant = commandMeant(word);
      return { refused: reply.code(400).send({
        error: 'bad-command',
        reason: `kubectl has no command "${word}", and there is no plugin of that name here.${meant === undefined ? '' : ` Did you mean "${meant}"?`}`,
      }) };
    }
    const { manifest } = parsed.body;
    const [first] = pipe?.steps ?? [{ name: 'kubectl', argv }];
    const wants = pipe?.input === undefined && (isHelm(first!) ? readsValues(first!.argv) : isKubectl(first!) && readsManifest(first!.argv));
    if (wants !== (manifest !== undefined && manifest.trim() !== '')) {
      return { refused: reply.code(400).send({
        error: 'bad-manifest',
        reason: manifest === undefined || manifest.trim() === ''
          ? 'this command reads a manifest from its input, and none came with it'
          : 'this command does not read a manifest from its input, and one came with it',
      }) };
    }
    if (pipe === undefined) argv = expandHome(argv, os.homedir());
    if (pipe === undefined && cwd !== undefined) argv = resolveLocalPaths(argv, cwd);

    const targets = await deps.targets();
    const target = targetId === undefined
      ? (targets.length === 1 ? targets[0] : undefined)
      : targets.find((t) => t.id === targetId);
    if (target === undefined) {
      return {
        refused: targetId === undefined
          ? reply.code(400).send({ error: 'target-required', reason: targets.length === 0 ? 'there is no cluster to run this on: add a kubeconfig first' : `name one of the ${targets.length} targets to run against` })
          : reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' }),
      };
    }

    const grants = deps.grants === undefined ? { plugins: [] } : await deps.grants();
    // The service's own bound wins: a caller cannot ask for a longer one.
    const changes = (pipe === undefined ? classify(argv, grants) : weigh(pipe, grants)).decision !== 'allow';
    const ceiling = !changes ? deps.timeoutMs : deps.changeTimeoutMs ?? deps.timeoutMs;
    const timeoutMs = Math.min(parsed.body.timeoutMs ?? ceiling, ceiling);
    // Resolved here, after the target and before anything is executed. A machine with no kubectl
    // gets a reason it can act on, not a 500 -- and it stops being true the moment one is
    // installed, with no restart.
    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      // The reason is `resolveBinary`'s own sentence, which names the missing version or path.
      // A generic "no kubectl" would be useless to a user who pinned one deliberately.
      return { refused: reply.code(503).send({
        error: 'no-kubectl',
        unmet: selection.unmet,
        choice: selection.choice,
        reason: selection.reason,
      }) };
    }
    const helm = pipe?.steps.some(isHelm) ? await deps.helm?.() : undefined;
    if (helm === undefined && pipe?.steps.some(isHelm)) {
      return { refused: reply.code(503).send({ error: 'no-helm', reason: 'the app has no Helm yet. It can download one: Preferences, kubectl & Helm' }) };
    }
    return {
      value: {
        argv,
        changes,
        ...(helm !== undefined && { helm }),
        ...(pipe !== undefined && { pipe }),
        ...(cwd !== undefined && { cwd }),
        resolvedText,
        target,
        selection,
        binary: selection.binary,
        timeoutMs,
        grants,
        ...(approval !== undefined && { approval }),
        ...(origin !== undefined && { origin }),
        ...(parsed.body.runId !== undefined && { runId: parsed.body.runId }),
        ...(manifest !== undefined && { manifest }),
        ...(raw !== undefined && { check: (ran: Checked) => checkResult(tests.value, ran, resolvedVars) }),
      },
    };
  }

  /**
   * The runs in flight at `POST /v1/run`, by the id their caller gave them or one made up here.
   * Held so that a run can be stopped, and so that closing the service does not leave a kubectl
   * behind it or wait out a ten-minute ceiling for one.
   */
  const running = new Map<string, { stop: AbortController; done: Promise<void> }>();

  /** What a run needs, from what `resolveRun` found. */
  const requestOf = async (deps: RunDeps, r: ResolvedRun): Promise<RunRequest> => ({
    ...await sessionRequest(deps, r.target, r.binary, false),
    argv: r.argv,
    ...(r.helm !== undefined && { helm: r.helm }),
    selection: r.selection,
    // The approval is an HMAC keyed by the launch token, which is also the bearer: the holder of
    // the token file computes it, so no endpoint hands one out.
    secret: token,
    ...(r.approval !== undefined && { approval: r.approval }),
    grants: r.grants,
    ...(r.origin?.assistant === true && { assistant: true }),
    timeoutMs: r.timeoutMs,
    command: r.resolvedText,
    ...(r.manifest !== undefined && { stdin: r.manifest }),
    ...(r.pipe !== undefined && { pipe: r.pipe }),
    ...(r.cwd !== undefined && { cwd: r.cwd }),
    ...(deps.env !== undefined && { env: deps.env() }),
  });

  /** Keep a command where `cancel` finds it, until it is `over`. Undefined with the answer already sent. */
  function hold(runId = crypto.randomUUID() as string, reply: FastifyReply): { stop: AbortController; over(): void } | undefined {
    if (running.has(runId)) {
      void reply.code(400).send({ error: 'bad-request', reason: 'a run with that runId is already in flight' });
      return undefined;
    }
    const stop = new AbortController();
    let ended!: () => void;
    running.set(runId, { stop, done: new Promise((resolve) => { ended = resolve; }) });
    return { stop, over: () => { running.delete(runId); ended(); } };
  }

  /**
   * Write one run to history, from whichever route produced it. Failing to remember a run must
   * never hide its result, which is why every call site swallows the error into the log.
   */
  const remember = async (receipt: Receipt, origin?: RunOrigin, tests?: TestResult[]): Promise<void> => {
    if (opts.historyDir === undefined) return;
    // The user's own `keep`, read now rather than at startup, so lowering it in the preferences
    // window prunes on the next run. A service with no prefs configured keeps the store default.
    const keep = opts.prefs === undefined ? undefined : (await opts.prefs.read()).keep;
    await appendRun(opts.historyDir, receipt, new Date(), keep, origin, tests).catch((e: Error) => log.trouble('this run is not in History', e));
  };

  return {
    hold,
    remember,
    requestOf,
    resolveRun,
    running,
  };
}

export type Runs = ReturnType<typeof createRuns>;
