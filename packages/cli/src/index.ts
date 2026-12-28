#!/usr/bin/env node
/**
 * kubectlman: a thin client for the running service. It holds no kubectl logic of its own — the
 * service parses, gates, runs and records; this prints what came back.
 *
 * Streams: the child's stdout goes to this process's stdout and its stderr to stderr, so
 * `kubectlman run -- kubectl get pods -o json | jq` pipes only kubectl's output. The receipt and
 * every notice from this program go to stderr.
 *
 * Exit codes (kubectl itself uses 1 for nearly every failure, so these avoid the low numbers):
 *   0..N  the child's own exit code, when it ran      124  the child hit its time limit
 *   128+n the child died of signal n                   64  usage error
 *   69    the service is not reachable                 70  the service answered something unexpected
 *   77    the service refused the command              78  you were asked to confirm and did not
 * `test` answers 0 when everything passed, 1 when something did not and 64 when there was nothing to check.
 *
 * The installers carry this as one file with a Node of its own: see scripts/build-cli.mjs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const EXIT = { usage: 64, unreachable: 69, unexpected: 70, refused: 77, declined: 78, timedOut: 124 } as const;

/* ------------------------------------------------------------------------------ small helpers */

/** Same layout as the engine's `dataDir` (packages/engine/src/paths.ts); a test pins the two together. */
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const override = env.KUBECTLMAN_DATA?.trim();
  if (override) {
    const rooted =
      platform === 'win32'
        ? /^[A-Za-z]:[\\/]/.test(override) || /^[\\/][\\/][^\\/]/.test(override)
        : path.posix.isAbsolute(override);
    if (!rooted) {
      throw new Error(
        `KUBECTLMAN_DATA must be an absolute path naming one directory, not ${JSON.stringify(override)}.`,
      );
    }
    return override;
  }
  switch (platform) {
    case 'darwin': return path.join(home, 'Library', 'Application Support', 'kubectlman');
    case 'win32': return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'kubectlman');
    default: return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'kubectlman');
  }
}

/**
 * The approval the engine asks for: HMAC-SHA256 over what it says that has to be about, keyed by the
 * launch token. The encoding MUST match `encodeArgv` in packages/engine/src/gate.ts; a test pins it.
 */
export function approvalFor(asked: readonly string[], token: string): string {
  let encoded = 'kubectlman/approval/v1';
  for (const word of asked) encoded += `\n${Buffer.byteLength(word, 'utf8')}:${word}`;
  return crypto.createHmac('sha256', token).update(encoded).digest('hex');
}

/** Words after `--` back into the one text the service parses. A lone word is taken as the text. */
export function commandText(words: readonly string[]): string {
  if (words.length === 1) return words[0]!;
  return words.map((w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", `'\\''`)}'`)).join(' ');
}

const SIGNALS = os.constants.signals;

export function exitCodeOf(r: { exitCode: number | null; signal: string | null; timedOut: boolean }): number {
  if (r.timedOut) return EXIT.timedOut;
  if (r.exitCode !== null) return r.exitCode;
  const n = r.signal === null ? undefined : (SIGNALS as Record<string, number>)[r.signal];
  return n === undefined ? EXIT.unexpected : 128 + n;
}

/* ------------------------------------------------------------------------------------ the shell */

export type Io = {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  /**
   * Where this process is standing. Sent with a run so the service can resolve the relative file
   * paths the user typed against it: without one, `-f ./deploy.yaml` named a file beside the
   * SERVICE, wherever `npm start` happened to run, and the service refuses a relative path rather
   * than read a different file of the same name.
   */
  cwd: string;
  /** Whether a person can answer a question: stdin is a terminal. */
  interactive: boolean;
  /** Ask one line on the terminal. Only called when `interactive`. */
  ask(question: string): Promise<string>;
  fetch: typeof request;
  readFile(file: string): string;
  version: string;
  /** Talk to an assistant on stdin and stdout until it hangs up: the engine's `mcp.ts`. */
  assist(): Promise<void>;
};

type Answer = { status: number; text(): Promise<string> };

/**
 * What this uses of `fetch`, without the five minutes that one gives an answer. A delete the engine
 * waits ten for would otherwise end here as "is the app running?" while it was still going on.
 */
export function request(
  url: string, { method = 'GET', headers = {}, body, signal }: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, ...(signal && { signal }) }, (res) => {
      const got: Buffer[] = [];
      res.on('data', (d: Buffer) => got.push(d)).on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: async () => Buffer.concat(got).toString('utf8') }));
    });
    req.on('error', reject).end(body);
  });
}

type Reply = { status: number; body: any };

class Unreachable extends Error {}

/** What a subcommand with a function of its own needs. */
type Deps = {
  call(method: string, url: string, body?: unknown): Promise<Reply>;
  err(s: string): void;
  values: { yes?: boolean | undefined; target?: string | undefined; env?: string | undefined };
  io: Io;
};

const USAGE = `usage: kubectlman <command>

  targets                         list the contexts the service offers
  run [options] -- <command>      run one kubectl or helm command and print its receipt
  runs [--limit N]                recent runs, newest first
  show <id>                       one stored run
  test [options] [collection]     run a collection's commands and check their results;
                                  without a name, list the collections
  plugins                         credential plugins your kubeconfig needs, and which are granted
  plugins grant <command>          let that binary run with your cluster credentials
  plugins revoke <command>         stop it running
  mcp                             serve an assistant such as Claude, which starts this itself

plugins grant options:
  --yes           grant without being asked (required when there is no terminal)

run options:
  --target <id>   which target to run against (required when there is more than one)
  --explain       also print the resolved PATH and where it came from, and the binary's provenance
  --yes           approve a confirmation without asking (the frozen command is still printed)
  --raw           print the child's own bytes instead of the retained (redacted) streams
  --timeout <ms>  ask for a shorter limit than the service's own

test options:
  --target <id>   as for run
  --env <name>    the environment that fills in the {{variables}}
  --yes           approve every command that needs confirming
  It ends with 0 when all of them passed, 1 when one did not and 64 when there was nothing to check.

global options: --port <n>   (or KUBECTLMAN_PORT; default: the port file the service writes)
`;

export async function main(args: string[], io: Io): Promise<number> {
  const err = (s: string) => void io.stderr.write(s.endsWith('\n') ? s : `${s}\n`);
  const sep = args.indexOf('--');
  const before = sep === -1 ? args : args.slice(0, sep);
  const after = sep === -1 ? [] : args.slice(sep + 1);

  let parsed;
  try {
    parsed = parseArgs({
      args: before,
      allowPositionals: true,
      options: {
        target: { type: 'string' }, explain: { type: 'boolean' }, yes: { type: 'boolean' }, raw: { type: 'boolean' },
        timeout: { type: 'string' }, port: { type: 'string' }, limit: { type: 'string' }, env: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
      },
    });
  } catch (e) {
    err(`kubectlman: ${(e as Error).message}\n${USAGE}`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (values.version) {
    io.stdout.write(`${io.version}\n`);
    return 0;
  }
  if (values.help || cmd === undefined) {
    (values.help ? io.stdout : io.stderr).write(USAGE);
    return values.help ? 0 : EXIT.usage;
  }
  const usage = (m: string) => { err(`kubectlman: ${m}`); return EXIT.usage; };
  if (!['targets', 'run', 'runs', 'show', 'test', 'plugins', 'mcp'].includes(cmd)) return usage(`unknown command '${cmd}'`);
  if (cmd === 'run') {
    if (sep === -1 || after.length === 0) return usage("run needs a command after '--', e.g. kubectlman run -- kubectl get pods");
    if (rest.length > 0) return usage(`unexpected '${rest[0]}' before '--'`);
  } else if (sep !== -1) return usage(`'--' only belongs to run`);
  if (cmd === 'show' && rest.length !== 1) return usage('show needs one run id');
  if (cmd === 'test' && rest.length > 1) return usage(`unexpected '${rest[1]}'; put quotes around a name with spaces in it`);
  if (cmd === 'plugins') {
    const [sub, ...args] = rest;
    if (sub !== undefined && !['grant', 'revoke'].includes(sub)) {
      return usage(`unknown plugins subcommand '${sub}' (try: plugins, plugins grant <command>, plugins revoke <command>)`);
    }
    if (sub !== undefined && args.length !== 1) {
      return usage(`plugins ${sub} needs exactly one command, as \`kubectlman plugins\` shows it`);
    }
  }
  if (['targets', 'runs', 'mcp'].includes(cmd) && rest.length > 0) return usage(`unexpected '${rest[0]}'`);
  if (cmd === 'mcp') {
    // Before looking for the app: an assistant is started whenever its user starts it.
    await io.assist();
    return 0;
  }
  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    timeoutMs = Number(values.timeout);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return usage('--timeout must be a positive number of milliseconds');
  }
  let limit: number | undefined;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit <= 0) return usage('--limit must be a positive integer');
  }

  // Where the service is, and the token that opens it: both read from files the service wrote,
  // never from argv, which every process on the machine can see in `ps`.
  const dir = dataDir(io.env, io.platform, io.home);
  const readOr = (f: string): string | undefined => {
    try { return io.readFile(path.join(dir, f)).trim(); } catch { return undefined; }
  };
  const port = Number(values.port ?? io.env.KUBECTLMAN_PORT ?? readOr('port'));
  const token = readOr('token');
  if (!Number.isInteger(port) || port <= 0 || token === undefined || token === '') {
    err(`kubectlman: the service does not look like it is running (no ${token === undefined ? 'token' : 'port'} found in ${dir}).\n`
      + '  Open kubectlman first, or give --port / KUBECTLMAN_PORT.');
    return EXIT.unreachable;
  }
  const base = `http://127.0.0.1:${port}`;
  /** How much of what each sign-in program says is on the screen already. */
  const shown = new Map<string, number>();
  const showSignIns = async (): Promise<void> => {
    const r = await call('GET', '/v1/sign-ins').catch(() => undefined);
    for (const s of r?.body.signIns ?? []) {
      if (!shown.has(s.id)) {
        err(`kubectlman: ${s.program} is signing you in to ${s.targetId}.${s.terminal ? ' Answer it in the kubectlman window:'
          : s.said === '' ? ' It may have opened a window for you.' : ' This is what it says:'}`);
      }
      io.stderr.write(s.said.slice(shown.get(s.id) ?? 0));
      shown.set(s.id, s.said.length);
    }
  };
  const call = async (method: string, url: string, body?: unknown): Promise<Reply> => {
    let res: Answer;
    // The app signs in before it runs anything, and that can take a person.
    const watching = url === '/v1/run' ? setInterval(() => void showSignIns(), 2000) : undefined;
    try {
      res = await io.fetch(base + url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        // Past the engine's own ceilings, 15 minutes to sign in and 10 for a command that changes
        // something, so it is the engine that gives up on a slow delete, with a receipt, and not this.
        signal: AbortSignal.timeout(26 * 60_000),
      });
    } catch (e) {
      throw new Unreachable((e as Error).message);
    } finally {
      clearInterval(watching);
    }
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = { error: 'not-json', reason: text.slice(0, 200) }; }
    return { status: res.status, body: json };
  };
  const unexpected = (r: Reply) => {
    err(`kubectlman: the service answered ${r.status}: ${r.body?.error ?? 'unknown'}${r.body?.reason ? ` — ${r.body.reason}` : ''}`);
    return r.status === 401 ? EXIT.unreachable : EXIT.unexpected;
  };

  try {
    if (cmd === 'targets') {
      const r = await call('GET', '/v1/targets');
      if (r.status !== 200) return unexpected(r);
      for (const t of r.body.targets) io.stdout.write(`${t.id}\t${t.context}\t${t.namespace}\t${t.server}\n`);
      for (const w of r.body.warnings ?? []) err(`warning: ${w.context}: ${w.kind}: ${w.detail}`);
      for (const c of r.body.refusedContexts ?? []) err(`refused context: ${c}`);
      for (const f of r.body.fileErrors ?? []) err(`unreadable kubeconfig: ${f.file}: ${f.reason}`);
      return 0;
    }
    if (cmd === 'runs') {
      const r = await call('GET', `/v1/runs${limit === undefined ? '' : `?limit=${limit}`}`);
      if (r.status !== 200) return unexpected(r);
      for (const s of r.body.runs) {
        io.stdout.write(`${s.id}\t${s.at}\texit ${s.exitCode ?? '-'}${s.timedOut ? ' (timed out)' : ''}\t${s.durationMs} ms\t${s.callCount} calls\t${s.targetId}\t${s.command}\n`);
      }
      return 0;
    }
    if (cmd === 'show') {
      const r = await call('GET', `/v1/runs/${encodeURIComponent(rest[0]!)}`);
      if (r.status === 404) { err(`kubectlman: no stored run '${rest[0]}'`); return EXIT.usage; }
      if (r.status !== 200) return unexpected(r);
      printReceipt(r.body, { explain: values.explain === true, raw: false, id: r.body.id, at: r.body.at }, io);
      return 0;
    }

    if (cmd === 'plugins') return await plugins(rest, { call, err, values, io });
    if (cmd === 'test') return await test(rest[0], { call, err, values, io, token });

    // run
    const text = commandText(after);
    const send = (approval?: string) => call('POST', '/v1/run', {
      text,
      cwd: io.cwd,
      ...(values.target !== undefined && { targetId: values.target }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(approval !== undefined && { approval }),
    });
    let r = await send();
    if (r.status === 409) {
      if (!await approve(r, { err, values, io })) return EXIT.declined;
      r = await send(approvalFor(r.body.approve, token));
      if (r.status === 409) { err('kubectlman: the service still wants confirmation after approval; nothing was run.'); return EXIT.refused; }
    }
    if (r.status === 403) {
      err(`kubectlman: refused: ${r.body.reason ?? r.body.error}. Nothing was run.`);
      return EXIT.refused;
    }
    if (r.status === 400 || r.status === 404) {
      err(`kubectlman: ${r.body.reason ?? r.body.error}${r.body.error === 'target-required' ? ' (see `kubectlman targets`, then --target <id>)' : ''}`);
      return EXIT.usage;
    }
    if (r.status !== 200) return unexpected(r);
    printReceipt(r.body, { explain: values.explain === true, raw: values.raw === true }, io);
    return exitCodeOf(r.body);
  } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    err(`kubectlman: cannot reach the service at ${base}: ${e.message}\n  Is kubectlman open?`);
    return EXIT.unreachable;
  }
}

/** Put a command that needs a yes in front of somebody. */
async function approve(r: Reply, { err, values, io }: Pick<Deps, 'err' | 'values' | 'io'>): Promise<boolean> {
  // The argv the ENGINE froze, not what was typed: the approval binds to those words.
  err('kubectlman: this command needs confirmation.');
  err(`  why:     ${r.body.reason}`);
  err(`  will run: ${r.body.command ?? `kubectl ${commandText(r.body.argv)}`}`);
  if (values.yes === true) {
    err('  --yes given: approving the command above without asking.');
    return true;
  }
  if (!io.interactive) {
    err('kubectlman: refusing to confirm: there is no terminal to ask on. Nothing was run.\n'
      + '  Run it from a terminal, or pass --yes to approve exactly the command shown above.');
    return false;
  }
  // Ctrl-C, Ctrl-D or a closed terminal reject the question: that is a "no", not a crash.
  const answer = (await io.ask('  run it? type "yes" to confirm: ').catch(() => '')).trim().toLowerCase();
  if (answer !== 'yes') err('kubectlman: declined. Nothing was run.');
  return answer === 'yes';
}

/* ----------------------------------------------------------------------------- testing a collection */

type Named = { id: string; name: string };

/** By id, or by name as a person writes it. */
const find = <T extends Named>(list: T[], wanted: string): T | undefined =>
  list.find((x) => x.id === wanted) ?? list.find((x) => x.name.toLowerCase() === wanted.toLowerCase());

/** Run a collection's commands from top to bottom, whatever happens on the way, and say how each went. */
async function test(wanted: string | undefined, d: Deps & { token: string }): Promise<number> {
  const { call, err, values, io } = d;
  const say = (line: string) => void io.stdout.write(`${line}\n`);

  const listed = await call('GET', '/v1/collections?limit=200');
  if (listed.status !== 200) return unexpectedReply(listed, err);
  const all: (Named & { requests: number })[] = listed.body.collections;
  if (wanted === undefined) {
    for (const c of all) say(`${c.id}\t${c.name}\t${c.requests} command${c.requests === 1 ? '' : 's'}`);
    return 0;
  }
  const chosen = find(all, wanted);
  if (chosen === undefined) {
    err(`kubectlman: no collection called '${wanted}'. \`kubectlman test\` lists them.`);
    return EXIT.usage;
  }
  let environment: string | undefined;
  if (values.env !== undefined) {
    const envs = await call('GET', '/v1/environments?limit=200');
    if (envs.status !== 200) return unexpectedReply(envs, err);
    environment = find<Named>(envs.body.environments, values.env)?.id;
    if (environment === undefined) {
      err(`kubectlman: no environment called '${values.env}'. There is: ${envs.body.environments.map((e: Named) => e.name).join(', ') || 'none'}.`);
      return EXIT.usage;
    }
  }
  const file = await call('GET', `/v1/collections/${encodeURIComponent(chosen.id)}`);
  if (file.status !== 200) return unexpectedReply(file, err);
  const commands: { id: string; name: string; folder: string; text: string; tests?: { op: string; value: string }[] }[] = file.body.collection.items
    .filter((i: { type: string }) => i.type === 'request')
    // As the sidebar has them: folders by name, and the order of the file within one. The slash counts
    // as the lowest character, or `web-old` would come between `web` and `web/checks`.
    .map((item: { folder: string }) => ({ item, key: item.folder.replaceAll('/', '\0') }))
    .sort((a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }: { item: unknown }) => item);
  if (commands.length === 0) {
    err(`kubectlman: ${chosen.name} has no commands in it.`);
    return EXIT.usage;
  }

  const count = { passed: 0, failed: 0, skipped: 0 };
  /** What one command found for the next. Null for what it was to find and did not: see `Kept` in the engine's tests.ts. */
  const kept: Record<string, string | null> = {};
  for (const c of commands) {
    const vars = { ...kept };
    for (const t of c.tests ?? []) if (t.op === 'set as') kept[t.value] = null;
    const name = c.folder === '' ? c.name : `${c.folder}/${c.name}`;
    const view = await call('POST', '/v1/command', { text: c.text });
    if (view.body.terminal === true || view.body.endless === true) {
      count.skipped += 1;
      say(`skip  ${name}  ${view.body.terminal === true ? 'it needs a terminal' : 'it runs until somebody stops it'}`);
      continue;
    }
    const send = (approval?: string) => call('POST', '/v1/run', {
      text: c.text, vars, cwd: io.cwd, tests: c.tests ?? [], origin: { collectionId: chosen.id, requestId: c.id },
      ...(values.target !== undefined && { targetId: values.target }),
      ...(environment !== undefined && { environment }),
      ...(approval !== undefined && { approval }),
    });
    let r = await send();
    if (r.status === 409 && await approve(r, d)) r = await send(approvalFor(r.body.approve, d.token));
    if (r.body.error === 'target-required' || r.body.error === 'unknown-target') {
      err(`kubectlman: ${r.body.reason} (see \`kubectlman targets\`, then --target <id>)`);
      return EXIT.usage;
    }
    if (r.status !== 200) {
      count.failed += 1;
      say(`FAIL  ${name}  not run: ${r.status === 409 ? 'it needs a yes' : r.body.reason ?? r.body.error}`);
      continue;
    }
    Object.assign(kept, r.body.kept);
    const tests: { name: string; ok: boolean; why?: string }[] = r.body.tests;
    const wrong = tests.filter((t) => !t.ok);
    count[wrong.length === 0 ? 'passed' : 'failed'] += 1;
    say(`${wrong.length === 0 ? 'ok  ' : 'FAIL'}  ${name}  ${r.body.durationMs} ms`);
    for (const t of wrong) say(`      ${t.name}: ${t.why}`);
    if (wrong.length > 0 && r.body.exitCode !== 0) {
      for (const line of r.body.stderr.trim().split('\n').slice(0, 3).filter(Boolean)) say(`      ${line}`);
    }
  }
  say('');
  say(Object.entries(count).filter(([what, n]) => n > 0 || (what === 'passed' && count.failed > 0)).map(([what, n]) => `${n} ${what}`).join(', '));
  // Whoever runs this from a script goes by the exit code, and nothing was checked here.
  if (count.passed + count.failed === 0) { err(`kubectlman: ${chosen.name} has nothing in it that this can check.`); return EXIT.usage; }
  return count.failed === 0 ? 0 : 1;
}

/* --------------------------------------------------------------------------- credential plugins */


/**
 * `kubectlman plugins`, and the two commands that change a grant.
 *
 * The consent text is NOT written here. It comes from the service, so that the page and the CLI
 * cannot drift apart about what granting does, and so that the sentences stay next to the
 * measurements that justify them. This function decides only *whether to ask*.
 *
 * Granting is the one thing in this program that hands a third-party binary the user's cluster
 * credentials, so it follows the same rule as a confirmed command: with a terminal, a person types
 * `yes`; without one, nothing happens unless `--yes` was passed deliberately. A script cannot
 * grant a plugin by forgetting to look.
 *
 * Revoking asks nothing. Taking a permission away is the safe direction, and a confirmation step
 * on it would only make people slower to use it.
 */
async function plugins(rest: string[], d: Deps): Promise<number> {
  const [sub, command] = rest;

  if (sub === 'revoke') {
    const r = await d.call('POST', '/v1/plugins/revoke', { command });
    if (r.status !== 200) return unexpectedReply(r, d.err);
    d.err(r.body.revoked === true
      ? `revoked: ${command} will not run again unless you grant it.`
      : `${command} was not granted, so there was nothing to revoke.`);
    return 0;
  }

  const list = await d.call('GET', '/v1/plugins');
  if (list.status !== 200) return unexpectedReply(list, d.err);
  const found: PluginLine[] = list.body.plugins ?? [];

  if (sub === undefined) {
    d.io.stdout.write(
      `policy   ${list.body.policy ?? 'DenyAll'}  (no credential plugin runs unless it is listed below as granted)\n`,
    );
    if (found.length === 0) {
      d.io.stdout.write('\nNo context in your kubeconfig authenticates with a credential plugin.\n');
    }
    for (const p of found) {
      const state = p.granted ? 'granted' : p.resolved === undefined ? 'not granted (and not on this machine)' : 'not granted';
      d.io.stdout.write(`\n${p.command}\n`);
      d.io.stdout.write(`  resolves to  ${p.resolved ?? '(nothing on this PATH)'}\n`);
      d.io.stdout.write(`  state        ${state}\n`);
      d.io.stdout.write(`  contexts     ${p.contexts.join(', ')}\n`);
      if (!p.granted) {
        for (const line of p.consent ?? []) d.io.stdout.write(`  ${line}\n`);
        if (p.resolved !== undefined) {
          d.io.stdout.write(`  grant it with: kubectlman plugins grant ${p.command}\n`);
        }
      }
    }
    for (const g of list.body.unusedGrants ?? []) {
      d.io.stdout.write(`\n${g}\n  state        granted, but no context in your kubeconfig needs it\n`);
    }
    for (const dr of list.body.dropped ?? []) {
      d.err(`warning: the granted command ${JSON.stringify(dr.command)} is being ignored:`
        + ' it is not an absolute, normalised path, and kubectl refuses a kuberc that contains one.');
    }
    return 0;
  }

  // grant
  const match = found.find((p) => p.command === command || p.resolved === command);
  if (match === undefined) {
    d.err(`kubectlman: no context in your kubeconfig needs a credential plugin called ${JSON.stringify(command)}.`
      + ' Run `kubectlman plugins` to see what it does need. Nothing was granted.');
    return EXIT.usage;
  }
  if (match.resolved === undefined) {
    d.err(`kubectlman: ${JSON.stringify(command)} is needed by ${match.contexts.join(', ')}, but it is not`
      + ' on the PATH this service resolved, so there is no file to grant. Install it, or put it on your PATH,'
      + ' and run `kubectlman plugins` again. Nothing was granted.');
    return EXIT.usage;
  }
  if (match.granted) {
    d.err(`${match.resolved} is already granted.`);
    return 0;
  }

  // The text comes before the question. Consent to something unread is not consent.
  d.err(`kubectlman: granting a credential plugin for ${match.contexts.join(', ')}.`);
  for (const line of match.consent ?? []) d.err(`  ${line}`);
  if (d.values.yes === true) {
    d.err('  --yes given: granting the plugin above.');
  } else if (!d.io.interactive) {
    d.err('kubectlman: refusing to grant: there is no terminal to ask on. Nothing was granted.\n'
      + '  Run it from a terminal, or pass --yes to grant exactly the plugin described above.');
    return EXIT.declined;
  } else {
    // Ctrl-C, Ctrl-D or a closed terminal reject the question: that is a "no", not a crash.
    const answer = (await d.io.ask('  grant it? type "yes" to confirm: ').catch(() => '')).trim().toLowerCase();
    if (answer !== 'yes') { d.err('kubectlman: declined. Nothing was granted.'); return EXIT.declined; }
  }

  // Sent as the report showed it: the service derives the absolute path itself, from the same
  // kubeconfig and the same PATH, so the path written into the allowlist never comes from here.
  const r = await d.call('POST', '/v1/plugins/grant', { command: match.command });
  if (r.status !== 200) return unexpectedReply(r, d.err);
  d.err(`granted: ${r.body.granted}`);
  return 0;
}

type PluginLine = {
  command: string;
  resolved?: string;
  granted: boolean;
  contexts: string[];
  consent?: string[];
};

function unexpectedReply(r: Reply, err: (s: string) => void): number {
  err(`kubectlman: the service answered ${r.status}: ${r.body?.error ?? 'unknown'}${r.body?.reason ? ` \u2014 ${r.body.reason}` : ''}`);
  return r.status === 401 ? EXIT.unreachable : EXIT.unexpected;
}

/* ----------------------------------------------------------------------------------- the receipt */

type PrintOpts = { explain: boolean; raw: boolean; id?: string; at?: string };

function printReceipt(r: any, o: PrintOpts, io: Io): void {
  const e: string[] = [];
  if (o.id !== undefined) e.push(`run      ${o.id}  ${o.at}`);
  // Resolved command first: what ran, not what was typed.
  e.push(`command  ${r.command}`);
  if (r.display?.argv !== undefined && o.raw) e.push(`argv     ${r.display.argv.join(' ')}`);
  e.push(`target   ${r.target.id}  (context ${r.target.context}, namespace ${r.target.namespace}, ${r.target.server})`);
  e.push(`binary   ${r.binary.path}  ${r.binary.version}  (${r.provenance.source})`);
  if (o.explain) {
    e.push(`path     ${r.path.join(path.delimiter)}`);
    e.push(`         resolved from: ${r.pathSource}`);
    e.push(`         ${r.provenance.summary}`);
    e.push(`argv     ${r.argv.join(' ')}`);
  }
  const how = r.timedOut ? 'timed out' : r.exitCode !== null ? `exit ${r.exitCode}` : `killed by ${r.signal}`;
  e.push(`result   ${how}  ${r.durationMs} ms${r.truncated ? '  (output truncated at the buffer limit)' : ''}`);
  e.push(`calls    ${r.calls.length}`);
  for (const c of r.calls) e.push(`  ${c.verb.padEnd(6)} ${String(c.status).padEnd(3)} ${String(c.ms).padStart(5)} ms  ${c.path}`);
  io.stderr.write(`${e.join('\n')}\n`);
  const said = r.display?.signInFailure;
  if (said !== undefined) {
    io.stderr.write(`kubectlman: the program that signs you in failed${o.raw ? `. It says:\n${said}\n` : ' (re-run with --raw to read what it says)\n'}`);
  }

  for (const stream of ['stdout', 'stderr'] as const) {
    const w = r.redaction?.[stream]?.withheld as string | undefined;
    const out = stream === 'stdout' ? io.stdout : io.stderr;
    if (o.raw && r.display !== undefined) {
      out.write(r.display[stream]);
      continue;
    }
    if (w !== undefined) {
      // Not empty: withheld. The engine's own text is the marker, and says why.
      io.stderr.write(`kubectlman: ${stream} WITHHELD (${w}): ${r[stream].trim()}\n`
        + "  (re-run with --raw to see the child's own bytes)\n");
      continue;
    }
    if ((r.redaction?.[stream]?.redacted?.length ?? 0) > 0) {
      io.stderr.write(`kubectlman: ${stream}: ${r.redaction[stream].redacted.length} value(s) redacted in what is printed here\n`);
    }
    out.write(r[stream]);
  }
}

/* ---------------------------------------------------------------------------------- the process */

export async function run(version: string): Promise<void> {
  const { createInterface } = await import('node:readline/promises');
  const code = await main(process.argv.slice(2), {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    cwd: process.cwd(),
    interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
    ask: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try { return await rl.question(q); } finally { rl.close(); }
    },
    fetch: request,
    readFile: (f) => fs.readFileSync(f, 'utf8'),
    version,
    assist: async () => {
      // The engine's built file, beside this one's. Not there to be looked at before a build.
      // @ts-ignore
      const { serveAssistant } = await import('../../engine/dist/mcp.js');
      await serveAssistant(process.stdin, process.stdout, version);
      process.exit(0);
    },
  });
  process.exitCode = code;
}

const isMain = process.argv[1] !== undefined && (() => {
  try { return fs.realpathSync(process.argv[1]!) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) void run((JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version);
