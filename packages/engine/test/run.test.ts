import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { issueToken } from '../src/auth.js';
import type { Binary, ResolvedPath } from '../src/binaries.js';
import { freeze } from '../src/command.js';
import { CWD_REFUSAL } from '../src/resolve.js';
import { redactArgv, redactText } from '../src/trace.js';
import { approvalToken } from '../src/gate.js';
import { parseCatalogue } from '../src/capabilities.js';
import { parseSchemaSet } from '../src/schema.js';
import type { Target } from '../src/kubeconfig.js';
import { sha256Hex } from '../src/verify.js';
import { defaultPrefs, type Prefs } from '../src/prefs.js';
import type { Child } from '../src/pty.js';
import { RefusedError, runCommand, storable, whatIsAsked, type Receipt, type RunRequest } from '../src/run.js';
import type { PrefsDeps, RunDeps } from '../src/options.js';
import { createService } from '../src/service.js';
import { asked as askedByAll, node, nodes, plain, podsOf, shop, workload } from './shop.js';
import { ASKED } from '../src/map/nodes.js';

/**
 * Every `execFile` and `spawn` this module makes, so the tests can assert that a shell is never
 * involved and that a refused command reaches neither.
 */
const { execCalls, spawnCalls } = vi.hoisted(() => ({
  execCalls: [] as { file: string; args: unknown; options: Record<string, unknown> }[],
  spawnCalls: [] as { file: string; args: unknown; pid?: number }[],
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (file: string, args: unknown, options: unknown, cb: unknown) => {
      execCalls.push({ file, args, options: (options ?? {}) as Record<string, unknown> });
      return (actual.execFile as unknown as (...a: unknown[]) => unknown)(file, args, options, cb);
    },
    spawn: (file: string, args: unknown, options: unknown) => {
      const child = (actual.spawn as unknown as (...a: unknown[]) => { pid?: number })(file, args, options);
      spawnCalls.push({ file, args, pid: child.pid });
      return child;
    },
  };
});

const PW = 'aHVudGVyMg==';
const SECRET = '9f'.repeat(32);
const target: Target = { id: 'prod', context: 'prod-ctx', namespace: 'default', server: 'https://example.invalid' };

/** A yes to this command on that cluster, with what goes into it. */
const yesTo = (argv: string[], key: string = SECRET, stdin?: string): string =>
  approvalToken(whatIsAsked({ argv, target, ...(stdin !== undefined && { stdin }) }), key);

let dir: string;
let upstream: http.Server;
let upstreamPort: number;
let upstreamSeen: string[];
let userKubeconfig: string;
let kubercPath: string;
let resolved: ResolvedPath;

/** What the fake kubectl does when it is run. */
/** More than the app reads of one answer, and a command that does not end by itself. */
const TOO_MUCH = 8 * 1024 * 1024 + 1;
const NEVER = -1;

type Plan = {
  upstreamPort?: number;
  /** Paths to fetch through the capture proxy before printing anything. */
  calls?: string[];
  stdout?: string;
  stderr?: string;
  /**
   * Different answers for different argvs, for a caller that runs several commands: each entry is
   * a substring of the argv joined with spaces and the output to print when it matches, checked
   * in order. Capability discovery needs this — one pass asks four questions and a stand-in that
   * gave the same answer to all four would be testing nothing about which answer went where.
   * `stdout` above remains the answer when nothing matches.
   */
  answers?: [match: string, stdout: string | typeof TOO_MUCH, exit?: number | typeof NEVER, stderr?: string][];
  /** Bytes of 'a' to write to stdout, for the size cap. */
  fillBytes?: number;
  exit?: number;
  /** Hang this long before printing anything; the run must not wait for it. */
  sleepMs?: number;
  /** A command with this in it says nothing until there is a file called `go`. */
  holds?: string;
  /**
   * Read standard input to the end and record it, which is what `apply -f -` does. Only a plan
   * that asks for it reads stdin at all, so every other test keeps the behaviour it had: the
   * runner closes an unused stdin and a child that never reads one is unaffected.
   */
  readStdin?: boolean;
  /** A file to write, for a command whose result is one. */
  writes?: string;
  /** What `kubectl proxy` writes to stderr, where a sign-in program has its say as well. */
  proxySays?: string;
};

const controlPath = () => path.join(dir, 'plan.json');
const argvLogPath = () => path.join(dir, 'argv.log');
/** What the stand-in read on standard input, for the one argv shape that reads any. */
const stdinLogPath = () => path.join(dir, 'stdin.log');

/**
 * A kubectl stand-in: `proxy` announces a port and hangs (layer A), anything else follows the
 * plan. It logs the argv and the environment it was given, which is how the tests see what the
 * runner actually executed. Driven by a control file rather than the environment, because the
 * runner builds the child environment from scratch and nothing of the test's would survive.
 */
async function fakeKubectl(plan: Plan): Promise<Binary> {
  if (process.execPath.includes(' ')) throw new Error('this test needs a node path without spaces');
  await fs.writeFile(controlPath(), JSON.stringify({ upstreamPort, ...plan }));
  const bin = path.join(dir, 'kubectl');
  await fs.writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(controlPath())}, 'utf8'));
const argv = process.argv.slice(2);
if (argv[0] === 'proxy') {
  if (plan.proxySays) process.stderr.write(plan.proxySays);
  console.log('Starting to serve on 127.0.0.1:' + plan.upstreamPort);
  setInterval(() => {}, 1 << 30);
  return;
}
const kubeconfig = fs.readFileSync(process.env.KUBECONFIG, 'utf8');
fs.appendFileSync(${JSON.stringify(argvLogPath())}, JSON.stringify({ argv, env: process.env, kubeconfig, pid: process.pid, cwd: process.cwd() }) + '\\n');
const server = /server:\\s*(\\S+)/.exec(kubeconfig)[1];
const get = (p) => new Promise((resolve) => {
  http.get(server + p, (res) => { res.resume(); res.on('end', resolve); }).on('error', resolve);
});
(async () => {
  if (plan.readStdin) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    fs.appendFileSync(${JSON.stringify(stdinLogPath())}, Buffer.concat(chunks).toString('utf8'));
  }
  if (plan.sleepMs) await new Promise((r) => setTimeout(r, plan.sleepMs));
  if (plan.holds && argv.join(' ').includes(plan.holds)) while (!fs.existsSync(${JSON.stringify(path.join(dir, 'go'))})) await new Promise((r) => setTimeout(r, 10));
  for (const p of plan.calls || []) await get(p);
  const hit = (plan.answers || []).find(([match]) => argv.join(' ').includes(match));
  if (hit) {
    if (hit[2] === ${String(NEVER)}) { setInterval(() => {}, 1 << 30); return; }
    process.stdout.write(typeof hit[1] === 'number' ? 'a'.repeat(hit[1]) : hit[1]);
    if (hit[3]) process.stderr.write(hit[3]);
    process.exitCode = hit[2] || 0;
    return;
  }
  if (plan.writes) fs.writeFileSync(plan.writes, 'copied');
  if (plan.stdout) process.stdout.write(plan.stdout);
  if (plan.fillBytes) process.stdout.write('a'.repeat(plan.fillBytes));
  if (plan.stderr) process.stderr.write(plan.stderr);
  // Not process.exit(): it discards whatever of a megabyte-sized write is still queued on the pipe.
  process.exitCode = plan.exit || 0;
})();
`, { mode: 0o755 });
  return { path: bin, version: 'v1.36.1', managed: false };
}

type Ran = { argv: string[]; env: Record<string, string>; kubeconfig: string; pid: number; cwd: string };

/** What the fake kubectl was run with, one entry per run (the proxy child does not log). */
async function ranWith(): Promise<Ran[]> {
  try {
    return (await fs.readFile(argvLogPath(), 'utf8'))
      .split('\n').filter(Boolean)
      .map((l) => JSON.parse(l) as Ran);
  } catch {
    return [];
  }
}

function request(binary: Binary, over: Partial<RunRequest> = {}): RunRequest {
  return {
    argv: ['get', 'pods'],
    target,
    binary,
    resolved,
    kubercPath,
    kubeconfigPaths: [userKubeconfig],
    secret: SECRET,
    timeoutMs: 5000,
    env: { HOME: os.homedir(), PATH: resolved.path.join(path.delimiter) },
    ...over,
  };
}

/** A run for which the sign-in program was started, and failed. */
const UNSIGNED = {
  calls: ['/api?unsigned'], exit: 1,
  proxySays: 'Token for my-sso has expired. Please run: aws sso login\nE1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: getting credentials: exec: executable aws failed with exit code 255\n',
} satisfies Plan;

const run = async (plan: Plan, over: Partial<RunRequest> = {}): Promise<Receipt> =>
  runCommand(request(await fakeKubectl(plan), over));

const isRunning = (pid: number | undefined): boolean => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A kill is asynchronous: give the process a moment to actually go. */
async function waitUntilGone(pid: number | undefined, ms = 3000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 25) {
    if (!isRunning(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isRunning(pid);
}

/**
 * The part of an argv kubectl actually parses as flags: everything before the first `--`. A
 * `toContain` over the whole array passes just as well when the flag was handed to the program
 * inside a container instead of to kubectl.
 */
const flagRegion = (argv: readonly string[]): string[] => {
  const separator = argv.indexOf('--');
  return [...(separator === -1 ? argv : argv.slice(0, separator))];
};

beforeEach(async () => {
  execCalls.length = 0;
  spawnCalls.length = 0;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runtest-'));
  upstreamSeen = [];
  upstream = http.createServer((req, res) => {
    upstreamSeen.push(req.url ?? '');
    if (/refused/.test(req.url ?? '')) res.statusCode = 401;
    if (/unsigned/.test(req.url ?? '')) res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    // `/typed` has a value in it that a command line had as well.
    const items = /typed/.test(req.url ?? '') ? [{ metadata: { name: 'web-1', annotations: { pw: 'hunter2hunter2' } } }] : [];
    res.end(JSON.stringify({ kind: 'PodList', apiVersion: 'v1', items }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
  userKubeconfig = path.join(dir, 'user-kubeconfig');
  await fs.writeFile(userKubeconfig, 'apiVersion: v1\nkind: Config\nusers:\n- name: u\n  user:\n    token: topsecrettoken\n');
  kubercPath = path.join(dir, 'kuberc');
  await fs.writeFile(kubercPath, 'apiVersion: kubectl.config.k8s.io/v1beta1\nkind: Preference\ncredentialPluginPolicy: DenyAll\n');
  resolved = { path: [dir, '/usr/bin', '/bin'], source: 'login-shell', shell: '/bin/zsh' };
});

afterEach(async () => {
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  await fs.rm(dir, { recursive: true, force: true });
});

// The fake kubectl is a shebang script, which Windows cannot execute.
describe.skipIf(process.platform === 'win32')('runCommand', () => {
  it('returns a receipt whose argv, binary path, target and resolved PATH are all present', async () => {
    const r = await run({ stdout: 'NAME   READY\nweb-1  1/1\n' });
    expect(r.argv[0]).toBe('get');
    expect(r.argv.at(-1)).toBe('pods');
    expect(r.binary.path).toBe(path.join(dir, 'kubectl'));
    expect(r.target).toEqual(target);
    expect(r.path).toEqual([dir, '/usr/bin', '/bin']);
    expect(r.pathSource).toBe('login-shell');
    expect(r.command).toBe('kubectl get pods');
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(r.display.stdout).toContain('web-1');
    // Provenance must not overstate what was checked: this binary was found, never verified.
    expect(r.provenance).toMatchObject({ source: 'path', digest: 'not-recorded', signature: 'not-recorded' });
    expect(r.provenance.summary).toMatch(/never verified/i);
  });

  it('says when the cluster did not accept the sign-in, from its answer and not from the words of kubectl', async () => {
    expect((await run({ calls: ['/api?refused'], exit: 1 })).signInRefused).toBe(true);
    expect((await run({ stderr: 'error: You must be logged in to the server (Unauthorized)', exit: 1 })).signInRefused).toBeUndefined();
    // An application behind the cluster has a sign-in of its own, which is not this one.
    expect((await run({ calls: ['/api/v1/namespaces/a/services/b/proxy/refused'] })).signInRefused).toBeUndefined();
  });

  it('says what the sign-in program said when it failed, on the screen and nowhere else', async () => {
    const r = await run(UNSIGNED);
    expect(r.display.signInFailure).toBe('Token for my-sso has expired. Please run: aws sso login');
    expect(JSON.stringify({ ...r, display: undefined })).not.toContain('my-sso');
    expect(JSON.stringify(storable(r))).not.toContain('my-sso');
    expect((await run({ calls: ['/api'], proxySays: UNSIGNED.proxySays })).display).not.toHaveProperty('signInFailure');
  });

  it('says why the cluster was not there, unless something did answer', async () => {
    const proxySays = 'E1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: dial tcp 10.0.0.1:6443: connect: connection refused\n';
    const r = await run({ calls: ['/api?unsigned'], exit: 1, proxySays });
    expect(r.unreachable).toBe('dial tcp 10.0.0.1:6443: connect: connection refused');
    expect(r.display).not.toHaveProperty('signInFailure');
    expect(await run({ calls: ['/api', '/api?unsigned'], exit: 1, proxySays })).not.toHaveProperty('unreachable');
    expect(await run({ calls: ['/api'] })).not.toHaveProperty('unreachable');
  });

  it('leaves out of that what it leaves out everywhere else', async () => {
    const said = (await run({
      calls: ['/api?unsigned'], exit: 1,
      proxySays: `E1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: open ${os.homedir()}/ca.crt: no such file or directory\n`,
    })).unreachable;
    expect(said).toMatch(/ca\.crt: no such file/);
    expect(said).not.toContain(os.homedir());
  });

  it('calls a home folder that, and not the program that signs in', async () => {
    expect((await run({ stderr: `see ${os.homedir()}/log`, exit: 1 })).redaction.stderr.redacted).toEqual(['home-path']);
  });

  it('always passes an explicit --request-timeout where kubectl parses flags', async () => {
    const r = await run({}, { timeoutMs: 5000 });
    expect(flagRegion(r.argv)).toContain('--request-timeout=5s');
    const [ran] = await ranWith();
    expect(flagRegion(ran!.argv)).toContain('--request-timeout=5s');
  });

  it('passes the managed kuberc in the argv and never in the environment', async () => {
    const r = await run({});
    expect(flagRegion(r.argv)).toContain(`--kuberc=${kubercPath}`);
    const [ran] = await ranWith();
    expect(flagRegion(ran!.argv)).toContain(`--kuberc=${kubercPath}`);
    expect(ran!.env.KUBERC).toBeUndefined();
    expect(ran!.env.KUBECTL_KUBERC).toBeUndefined();
    expect(Object.keys(ran!.env).filter((k) => k.startsWith('KUBECTL'))).toEqual([]);
  });

  it('puts its own flags right after the command name, never past a user’s `--`', async () => {
    // Appending past the separator made --request-timeout and --kuberc inert — so kubectl
    // discovered ~/.kube/kuberc, whose aliases rewrite the very argv the gate classified — and
    // handed both words to the program inside the container.
    const argv = ['exec', 'web-1', '--', 'printenv'];
    const r = await run({ stdout: 'ok\n' }, { argv, approval: yesTo(argv), timeoutMs: 5000 });
    expect(r.argv).toEqual(['exec', '--request-timeout=5s', `--kuberc=${kubercPath}`, 'web-1', '--', 'printenv']);
    const [ran] = await ranWith();
    expect(ran!.argv).toEqual(r.argv);
    // Nothing of the app's was handed to the container's program.
    expect(r.argv.slice(r.argv.indexOf('--'))).toEqual(['--', 'printenv']);
    // And the receipt's command is still the user's command, separator included.
    expect(freeze(r.command)).toEqual(argv);
  });

  it('puts them after the command name when there is no `--` either', async () => {
    const r = await run({}, { argv: ['get', 'pods', '-o', 'yaml'], timeoutMs: 5000 });
    expect(r.argv).toEqual(['get', '--request-timeout=5s', `--kuberc=${kubercPath}`, 'pods', '-o', 'yaml']);
  });

  it('puts its flags after a plugin’s own words, so the plugin’s $1 is still its argument', async () => {
    const argv = ['view-secret', 'db'];
    const r = await run({ stdout: 'ok\n' }, {
      argv, grants: { plugins: ['view-secret'] }, approval: yesTo(argv), timeoutMs: 5000,
    });
    expect(r.argv).toEqual(['view-secret', 'db', '--request-timeout=5s', `--kuberc=${kubercPath}`]);
    const [ran] = await ranWith();
    expect(ran!.argv).toEqual(r.argv);
  });

  it('is not eaten by a value flag that sits last in the flag region', async () => {
    // The case that moved the splice: a flag taking a value with nothing after it swallows
    // whatever comes next, so landing immediately before the `--` made --request-timeout the
    // value of the user's flag. Verified on v1.36.1: `diff -k --request-timeout=notaduration`
    // reads a DIRECTORY of that name, while `diff --request-timeout=notaduration -k` reports
    // `flag needs an argument: 'k' in -k` — kubectl's own error about the user's own words.
    const argv = ['exec', 'web-1', '-c', '--', 'sh'];
    const r = await run({ stdout: 'ok\n' }, { argv, approval: yesTo(argv), timeoutMs: 5000 });
    expect(r.argv).toEqual(['exec', '--request-timeout=5s', `--kuberc=${kubercPath}`, 'web-1', '-c', '--', 'sh']);
    // Neither app flag is the word after a flag that takes a value.
    expect(r.argv[r.argv.indexOf('-c') + 1]).not.toMatch(/^--(request-timeout|kuberc)=/);
    const [ran] = await ranWith();
    expect(ran!.argv).toEqual(r.argv);
  });

  it('hands the child a kubeconfig with no credentials in it, not the user’s own', async () => {
    const r = await run({});
    const [ran] = await ranWith();
    expect(ran!.env.KUBECONFIG).not.toBe(userKubeconfig);
    expect(r.env.KUBECONFIG).toBe(ran!.env.KUBECONFIG);
    // The file the child actually read, as it read it: the session deletes it on stop.
    expect(ran!.kubeconfig).toContain('http://127.0.0.1:');
    expect(ran!.kubeconfig).not.toContain('topsecrettoken');
    expect(ran!.kubeconfig).not.toMatch(/token|client-key|exec|password/);
  });

  it('kills the child and reports timedOut, and the child does not outlive the deadline', async () => {
    const started = Date.now();
    const r = await run({ sleepMs: 600_000, stdout: 'never' }, { timeoutMs: 1000 });
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(5000);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(isRunning(r.pid)).toBe(false);
    expect(r.exitCode).not.toBe(0);
  }, 20_000);

  it('stops when it is told to, keeps what was printed, and says it was stopped', async () => {
    const stop = new AbortController();
    const running = run({ sleepMs: 600_000, stdout: 'never' }, { timeoutMs: 60_000, signal: stop.signal });
    await vi.waitFor(async () => { expect(await ranWith()).toHaveLength(1); }, { timeout: 15_000 });
    const started = Date.now();
    stop.abort();
    const r = await running;
    expect([r.cancelled, r.timedOut]).toEqual([true, false]);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(isRunning(r.pid)).toBe(false);
    expect(storable(r).cancelled).toBe(true);
  }, 20_000);

  it('runs nothing when it was stopped before it started', async () => {
    const stop = new AbortController();
    stop.abort();
    const err = await run({}, { signal: stop.signal }).then(() => undefined, (e: Error) => e);
    expect((err as RefusedError).kind).toBe('cancelled');
    expect(await ranWith()).toEqual([]);
  });

  it('never invokes a shell', async () => {
    await run({});
    const call = execCalls.find((c) => c.file.endsWith('kubectl'));
    expect(call).toBeDefined();
    expect(path.isAbsolute(call!.file)).toBe(true);
    expect(Array.isArray(call!.args)).toBe(true);
    expect(call!.options.shell).toBeUndefined();
    expect(call!.options.killSignal).toBe('SIGKILL');
    for (const c of [...execCalls, ...spawnCalls]) expect(Array.isArray(c.args)).toBe(true);
  });

  it('refuses a verb needing confirmation when no approval is present, and spawns nothing', async () => {
    const err = await run({}, { argv: ['delete', 'ns', 'prod'] }).then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as RefusedError).kind).toBe('confirmation-required');
    expect((err as RefusedError).reason).toMatch(/change cluster state/);
    expect(execCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  });

  it('runs after a matching approval token', async () => {
    const argv = ['delete', 'ns', 'prod'];
    const r = await run({ stdout: 'namespace "prod" deleted\n' }, { argv, approval: yesTo(argv) });
    expect(r.exitCode).toBe(0);
    expect(r.display.stdout).toContain('deleted');
  });

  it('treats a malformed approval, or a secret too short to be a launch token, as a denial', async () => {
    const argv = ['delete', 'ns', 'prod'];
    const good = yesTo(argv);
    const cases: Partial<RunRequest>[] = [
      { argv, approval: '' },
      { argv, approval: 'not-a-token' },
      { argv, approval: good.slice(0, -1) },
      { argv, approval: yesTo(['delete', 'ns', 'staging']) },
      { argv, approval: undefined as unknown as string },
      { argv, approval: 42 as unknown as string },
      // A launch secret this short cannot be one, and checkApproval throws on it: a thrown
      // TypeError is not an authorization decision, so it must still land on the denial branch.
      { argv, approval: good, secret: 'short' },
    ];
    for (const over of cases) {
      const err = await run({}, over).then(() => 'RAN', (e: Error) => e);
      expect(err).toBeInstanceOf(RefusedError);
      expect((err as RefusedError).kind).toBe('confirmation-required');
    }
    expect(execCalls).toHaveLength(0);
  });

  it('rejects a denied flag and spawns nothing', async () => {
    const err = await run({}, { argv: ['get', 'pods', '--kubeconfig', '/tmp/x'] })
      .then(() => undefined, (e: Error) => e);
    expect((err as RefusedError).kind).toBe('rejected');
    expect(execCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  });

  it('says exactly what was checked, in every provenance a run can have', async () => {
    /*
     * Asserted as EXACT strings, because the regex these assertions replaced did not forbid what
     * it was written to forbid: `not.toMatch(/\bverified publisher|signature (is )?(ok|valid)/i)`
     * passes for a summary reading "signature verified at install time" — the precise
     * overstatement it existed to catch. A summary is one sentence a UI shows verbatim about how
     * much trust a binary has earned; an approximate test of it is worse than none, because it
     * reads as cover.
     *
     * Driven through `runCommand` so the MAPPING is pinned too: which binary shape earns which
     * sentence, not only that the four sentences exist somewhere.
     */
    const binary = await fakeKubectl({});
    const digest = sha256Hex(await fs.readFile(binary.path));
    const summaryOf = async (b: Binary): Promise<string> =>
      (await runCommand(request(b))).provenance.summary;

    expect(await summaryOf({ ...binary, managed: false }))
      .toBe('found on PATH and never verified by this app');

    expect(await summaryOf({ ...binary, managed: false, unverifiable: 'digest-mismatch' }))
      .toBe("found in this app's download cache with no usable install record (digest-mismatch),"
        + ' so nothing about it was verified by this app and its digest could not be re-checked');

    expect(await summaryOf({ ...binary, managed: true, sha256: digest, signature: 'unavailable' }))
      .toBe('installed by this app and re-checked against the SHA-256 published beside it; the'
        + ' signature was not verified, so this detects corruption of the download, not a'
        + ' compromised origin');

    // The ONE summary allowed to say a signature was verified, and the only one that claims
    // anything about the origin rather than about corruption.
    expect(await summaryOf({ ...binary, managed: true, sha256: digest, signature: 'ok' }))
      .toBe('installed by this app, re-checked against its recorded digest before running, and its'
        + ' signature was verified at install time');
  });

  it('runs a cache binary with no install record, and says plainly that nothing was verified', async () => {
    // Before the install record existed, such a binary was discovered as `managed` with no
    // digest, `assertStillVerified` refused it, and every run answered 403. It must run — and the
    // provenance must not read like either a verified install or an ordinary PATH find.
    const binary = await fakeKubectl({});
    const r = await runCommand(request({ ...binary, managed: false, unverifiable: 'no-install-record' }));
    expect(r.exitCode).toBe(0);
    expect(r.provenance).toEqual({
      source: 'unverifiable',
      digest: 'not-recorded',
      signature: 'not-recorded',
      summary:
        "found in this app's download cache with no usable install record (no-install-record),"
        + ' so nothing about it was verified by this app and its digest could not be re-checked',
    });
  });

  it('refuses to execute a managed binary that changed after it was verified', async () => {
    const binary = await fakeKubectl({});
    const managed: Binary = {
      ...binary,
      managed: true,
      sha256: sha256Hex(await fs.readFile(binary.path)),
      signature: 'unavailable',
    };
    // It passes while untouched...
    const ok = await runCommand(request(managed));
    expect(ok.exitCode).toBe(0);
    expect(ok.provenance).toEqual({
      source: 'managed',
      digest: 'rechecked',
      signature: 'unavailable',
      summary:
        'installed by this app and re-checked against the SHA-256 published beside it; the'
        + ' signature was not verified, so this detects corruption of the download, not a'
        + ' compromised origin',
    });
    // ...and not after a swap.
    execCalls.length = 0;
    spawnCalls.length = 0;
    await fs.writeFile(managed.path, `#!${process.execPath}\nconsole.log('swapped');\n`, { mode: 0o755 });
    const err = await runCommand(request(managed)).then(() => undefined, (e: Error) => e);
    expect((err as RefusedError).kind).toBe('unverified');
    expect(err!.message).toMatch(/digest/i);
    expect(execCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  });

  it('includes the wire calls the command produced', async () => {
    const r = await run({ calls: ['/api/v1/namespaces/default/pods', '/version'], stdout: 'ok\n' });
    expect(r.calls.map((c) => c.path)).toEqual(['/api/v1/namespaces/default/pods', '/version']);
    expect(r.calls[0]!.status).toBe(200);
    expect(new Set(r.calls.map((c) => c.id)).size).toBe(2);
    expect(upstreamSeen).toEqual(['/api/v1/namespaces/default/pods', '/version']);
  });

  /**
   * The argv layer A was started with. The stand-in's `proxy` branch does not log to the argv
   * log — that log carries the command child only — so the proxy invocation is read from the
   * spawn the harness recorded, the same place the stop() test below reads it from.
   */
  const proxySpawnArgs = (): string[] => {
    const proxy = spawnCalls.find((c) => (c.args as string[])[0] === 'proxy');
    expect(proxy).toBeDefined();
    return proxy!.args as string[];
  };

  it('opens layer A with the exec subresource re-opened for an exec-classified run', async () => {
    // exec is a confirm verb, so the run carries an approval, as every confirm-classified run
    // here does. The stand-in prints the plan's output whatever the argv, so the command's own
    // result is not what is checked: the flags the proxy child was started with are.
    const argv = ['exec', 'pod', '--', 'echo', 'hi'];
    await run({ stdout: 'hi\n' }, { argv, approval: yesTo(argv) });
    expect(proxySpawnArgs().filter((a) => a.startsWith('--reject-paths')))
      .toEqual(['--reject-paths=^/api/.*/pods/.*/attach,^/api/.*/nodes/.*/proxy/run']);
  });

  it('opens exec, and only exec, for a cp, which copies by running tar in the container', async () => {
    const argv = ['cp', 'pod:/tmp/a', '/tmp/a'];
    await run({}, { argv, approval: yesTo(argv) });
    expect(proxySpawnArgs().filter((a) => a.startsWith('--reject-paths'))).toEqual(['--reject-paths=^/api/.*/pods/.*/attach,^/api/.*/nodes/.*/proxy/run']);
  });

  // kubectl v1.36.1 ends with 0 for a file that is not in the container, and mostly says nothing.
  it('says so when a cp that ended well brought nothing', async () => {
    const to = path.join(dir, 'copy.txt');
    const cp = async (plan: Plan, argv = ['cp', 'pod:/tmp/a', to]) =>
      (await run(plan, { argv, approval: yesTo(argv) })).nothingArrived;
    expect(await cp({})).toBe(true);
    expect(await cp({ writes: to })).toBeUndefined();
    // The one from before is still there, which is not the same as a new one.
    expect(await cp({})).toBe(true);
    expect(await cp({ writes: to })).toBeUndefined();
    // Not a second verdict on a run that already failed, nor on one that goes the other way.
    expect(await cp({ exit: 1 })).toBeUndefined();
    expect(await cp({}, ['cp', to, 'pod:/tmp/a'])).toBeUndefined();
    // What is new inside a folder that was there already cannot be told from outside it.
    expect(await cp({}, ['cp', 'pod:/tmp', dir])).toBeUndefined();
  });

  it('refuses a command that asks for a terminal before anything is started, approved or not', async () => {
    const argv = ['exec', '-it', 'pod', '--', 'sh'];
    await expect(run({}, { argv, approval: yesTo(argv) })).rejects.toThrow(/needs a terminal/);
    expect(spawnCalls.filter((c) => (c.args as string[])[0] === 'proxy')).toEqual([]);
  });

  it('opens attach, and only attach, for a plain attach', async () => {
    const argv = ['attach', 'pod'];
    await run({}, { argv, approval: yesTo(argv) });
    expect(proxySpawnArgs().filter((a) => a.startsWith('--reject-paths'))).toEqual(['--reject-paths=^/api/.*/pods/.*/exec,^/api/.*/nodes/.*/proxy/run']);
  });

  it('leaves layer A on kubectl’s default reject list for every other run', async () => {
    await run({}); // the harness's default argv is `get pods`, an ordinary read
    expect(proxySpawnArgs().filter((a) => a.startsWith('--reject-paths'))).toEqual([]);
  });

  // The word is not the verb: an object may be called anything.
  it.each([
    [['get', 'pods', 'exec']],
    [['logs', 'exec', '-c', 'exec']],
    [['-n', 'exec', 'describe', 'pod', 'web']],
    [['delete', 'pod', 'exec']],
    [['delete', 'pod', 'cp']],
    [['port-forward', 'pod/exec', '8080:80']],
  ])('does not open it for %j', async (argv) => {
    await run({}, { argv, approval: yesTo(argv) });
    expect(proxySpawnArgs().filter((a) => a.startsWith('--reject-paths'))).toEqual([]);
  });

  it('says when it stopped a child that outgrew the output buffer, and does not call that a timeout', async () => {
    const r = await run({ fillBytes: 9 * 1024 * 1024 });
    expect(r.truncated).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.display.stdout.length).toBeGreaterThan(1024 * 1024);
  }, 20_000);

  it('shows a command that re-freezes to exactly the argv it ran', async () => {
    const argv = ['get', 'secret', 'db', '-o', 'jsonpath={.data.password}'];
    const r = await run({ stdout: 'x\n' }, { argv, approval: yesTo(argv) });
    expect(freeze(r.command)).toEqual(argv);
    expect(r.command).toBe("kubectl get secret db -o 'jsonpath={.data.password}'");
  });

  it('stops the proxy session it started, so no kubectl proxy is left behind', async () => {
    const r = await run({});
    expect(r.calls).toEqual([]);
    const proxy = spawnCalls.find((c) => (c.args as string[])[0] === 'proxy');
    expect(proxy).toBeDefined();
    // Layer A is a kubectl invocation too: it carries the managed kuberc.
    expect(proxy!.args as string[]).toContain(`--kuberc=${kubercPath}`);
    // The fake proxy holds an interval open forever, so it is still running unless stop() ran.
    expect(proxy!.pid).toBeGreaterThan(0);
    expect(await waitUntilGone(proxy!.pid)).toBe(true);
  });

  it('reuses a session it was given, starts no second proxy, and does not stop someone else’s', async () => {
    const kubeconfigPath = path.join(dir, 'reused-kubeconfig');
    await fs.writeFile(kubeconfigPath, `apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster:\n    server: http://127.0.0.1:${upstreamPort}\n`);
    let stopped = false;
    const session = {
      capturePort: upstreamPort,
      kubeconfigPath,
      sessionSecret: 'reused-session-secret',
      calls: () => [{ id: 'a', verb: 'GET', path: '/version', status: 200, ms: 1, redacted: [] }],
      signInFailure: () => undefined,
      unreachable: () => undefined,
      stop: async () => {
        stopped = true;
      },
    };
    // kubectl names the address it was given, which is this app's own.
    const r = await run({ stderr: `Get "http://127.0.0.1:${upstreamPort}/reused-session-secret/api?timeout=32s": net/http: request canceled` }, { session });
    expect(r.stderr).toBe(`Get "${target.server}/api?timeout=32s": net/http: request canceled`);
    expect(r.redaction.stderr.redacted).toEqual([]);
    expect(stopped).toBe(false);
    expect(r.calls).toEqual(session.calls());
    expect(spawnCalls).toHaveLength(0);
  });
});

describe.skipIf(process.platform === 'win32')('what the receipt retains', () => {
  const secretYaml = `apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\n  namespace: default\ntype: Opaque\ndata:\n  password: ${PW}\n`;

  it('withholds the stream of a command that reads Secrets, and still hands the caller the bytes', async () => {
    const r = await run({ stdout: secretYaml }, { argv: ['get', 'secret', 'db', '-o', 'yaml'], approval: yesTo(['get', 'secret', 'db', '-o', 'yaml']) });
    // Stored and sent onward: the marker and the reason, never the bytes.
    expect(r.stdout).not.toContain(PW);
    expect(r.redaction.stdout.withheld).toBe('secret-context');
    expect(JSON.stringify(storable(r))).not.toContain(PW);
    // Shown: the user already holds these credentials, and the body is the deliverable.
    expect(r.display.stdout).toBe(secretYaml);
  });

  it('withholds values without their names, and says that it is the format', async () => {
    const r = await run({ stdout: 'hunter2\n' }, { argv: ['get', 'pods', '-o', 'jsonpath={.items[0].spec.x}'] });
    expect(r.redaction.stdout.withheld).toBe('bare-values');
    expect(r.stdout).toMatch(/Use -o json/);
    expect(JSON.stringify(storable(r))).not.toContain('hunter2');
    expect(r.display.stdout).toBe('hunter2\n');
  });

  it('reduces a Secret in a stream the gate did not have to withhold whole', async () => {
    // `get pods -o yaml` is not Secret context, so the structural reduction is what has to work.
    const r = await run({ stdout: secretYaml }, { argv: ['get', 'pods', '-o', 'yaml'] });
    expect(r.redaction.stdout.withheld).toBeUndefined();
    expect(r.stdout).not.toContain(PW);
    expect(r.stdout).toContain('name: db');
    expect(r.redaction.stdout.redacted).toContain('data');
    expect(r.display.stdout).toBe(secretYaml);
  });

  it('distinguishes the three withheld reasons, so a caller cannot treat Secret context as benign', async () => {
    const over = await run({ fillBytes: 5 * 1024 * 1024 }, { argv: ['get', 'pods'] });
    expect(over.redaction.stdout.withheld).toBe('oversize');
    expect(over.stdout).toMatch(/over the \d+ byte cap/);
    expect(over.display.stdout.length).toBe(5 * 1024 * 1024);

    const unscannable = await run({ stdout: 'kind: ConfigMap\ndata:\n  a: "1"\n  a: "2"\n' }, { argv: ['get', 'pods'] });
    expect(unscannable.redaction.stdout.withheld).toBe('unscannable');

    const secret = await run({ stdout: secretYaml }, { argv: ['get', 'secrets'], approval: yesTo(['get', 'secrets']) });
    expect(secret.redaction.stdout.withheld).toBe('secret-context');

    expect(new Set([over, unscannable, secret].map((r) => r.redaction.stdout.withheld)).size).toBe(3);
  }, 20_000);

  it('withholds a verbose stderr without withholding a benign stdout', async () => {
    const r = await run(
      { stdout: 'NAME   READY\nweb-1  1/1\n', stderr: `I1215 10:00:00.000000 1 round_trippers.go:553] GET https://x/api/v1/secrets 200 OK\n${secretYaml}` },
      { argv: ['get', 'pods', '--v=8'] },
    );
    expect(r.stdout).toContain('web-1');
    expect(r.redaction.stdout.withheld).toBeUndefined();
    expect(r.stderr).not.toContain(PW);
    expect(r.redaction.stderr.withheld).toBe('secret-context');
    expect(r.display.stderr).toContain(PW);
  });

  it('keeps kubectl explain in the trace: the caller states that its output is schema, not objects', async () => {
    const explain = [
      'KIND:       Secret',
      'VERSION:    v1',
      '',
      'DESCRIPTION:',
      '    Secret holds secret data of a certain type.',
      '',
      'FIELDS:',
      '  data\t<map[string]string>',
      '    Data contains the secret data.',
      '',
    ].join('\n');
    const r = await run({ stdout: explain }, { argv: ['explain', 'secret'] });
    expect(r.redaction.stdout.withheld).toBeUndefined();
    expect(r.stdout).toContain('Data contains the secret data.');
    expect(r.stdout).toContain('FIELDS:');
  });

  it('does not hand an explain the gate cannot account for to the documentation passthrough', async () => {
    /*
     * The documentation option is the one path in the redaction layer that returns INPUT rather
     * than a marker, so the argv has to earn it. `explain --raw=/api` reached `allow` with
     * `touchesSecrets.stdout === false`, which set it — and the only thing stopping a SecretList
     * from coming back byte for byte was kubectl answering `unknown flag: --raw`. A short base64
     * value is below the opaque-token floor and single-case, so the scrub that still runs on the
     * documentation path cannot see it: nothing but the document reducers ever could.
     *
     * A flag `explain` does not have asks by now, so these run with a yes.
     */
    const secretList = JSON.stringify({
      kind: 'SecretList',
      apiVersion: 'v1',
      items: [{ kind: 'Secret', apiVersion: 'v1', metadata: { name: 'db' }, data: { password: PW } }],
    }, null, 2);
    for (const argv of [
      ['explain', '--raw=/api'],
      ['explain', 'pods', '-o', 'go-template={{.}}'],
      ['explain', '-f', '/abs/secret.yaml'],
    ]) {
      const r = await run({ stdout: secretList }, { argv, approval: yesTo(argv) });
      expect([argv.join(' '), r.stdout.includes(PW)]).toEqual([argv.join(' '), false]);
      expect([argv.join(' '), r.redaction.stdout.withheld]).toEqual([argv.join(' '), 'secret-context']);
      // The user's own screen still gets the bytes: this is a retention boundary, not a filter.
      expect([argv.join(' '), r.display.stdout.includes(PW)]).toEqual([argv.join(' '), true]);
    }
  });

  it('removes what only the user’s own kubeconfig could have named, with no KUBECONFIG exported', async () => {
    // Every assertion here is on a string that ONLY the kubeconfig can supply, by exact match:
    // `topsecrettoken` matches no error shape, is under the 32-character opaque-token floor and
    // is single-case, so the literal rule is the only thing that can remove it. Reading the
    // literals from the parent environment instead of the kubeconfig list made this layer inert
    // in exactly the default case: one ~/.kube/config and nothing exported.
    await fs.writeFile(userKubeconfig, [
      'apiVersion: v1', 'kind: Config', 'users:', '- name: u', '  user:',
      '    token: topsecrettoken',
      '    exec:', '      command: /opt/aws-acct-123456789/login', '',
    ].join('\n'));
    const r = await run(
      { stderr: 'getting credentials: topsecrettoken was rejected by /opt/aws-acct-123456789/login\n', exit: 1 },
      // Note the request's env carries no KUBECONFIG at all: `request()` sets HOME and PATH only.
      { argv: ['get', 'pods'] },
    );
    expect(r.exitCode).toBe(1);
    expect(r.stderr).not.toContain('topsecrettoken');
    expect(r.stderr).not.toContain('acct-123456789');
    expect(r.stderr).toContain('getting credentials');
    expect(r.redaction.stderr.redacted).toContain('credential-helper');
    expect(r.display.stderr).toContain('topsecrettoken');
  });

  it('lets redactDiff own a file-sourced Secret diff, body withheld and headers kept', async () => {
    // `-f`/`-k` is the only way to invoke diff, so marking it Secret context withheld every diff
    // and left redactDiff unreachable. The structural rule has to do the work instead.
    const diff = [
      'diff -u -N /tmp/LIVE-1/v1.Secret.default.db /tmp/MERGED-2/v1.Secret.default.db',
      '--- /tmp/LIVE-1/v1.Secret.default.db\t2026-12-15 10:00:00',
      '+++ /tmp/MERGED-2/v1.Secret.default.db\t2026-12-15 10:00:01',
      '@@ -1,6 +1,6 @@',
      ' apiVersion: v1',
      ' data:',
      `-  password: ${PW}`,
      '+  password: bmV3cGFzcw==',
      ' kind: Secret',
      '',
    ].join('\n');
    const argv = ['diff', '-f', '/work/secret.yaml'];
    const r = await run({ stdout: diff }, { argv, approval: yesTo(argv) });
    expect(r.redaction.stdout.withheld).toBeUndefined();
    expect(r.stdout).not.toContain(PW);
    expect(r.stdout).not.toContain('bmV3cGFzcw==');
    expect(r.stdout).toContain('v1.Secret.default.db');
    expect(r.redaction.stdout.redacted).toContain('diff');
    expect(r.display.stdout).toContain(PW);
  });

  it('still withholds a diff whose own flags make it bare values', async () => {
    const argv = ['diff', '-f', '/work/secret.yaml', '-o', 'jsonpath={.data.password}'];
    const r = await run({ stdout: PW }, { argv, approval: yesTo(argv) });
    expect(r.redaction.stdout.withheld).toBe('secret-context');
    expect(r.stdout).not.toContain(PW);
  });

  it('withholds a service-account token minted on stdout, which no scrub would catch', async () => {
    // A JWT short enough or single-case enough to slip the opaque-token rule.
    const jwt = 'eyjhbgcioijsuzi1niisimtpzci6imtleji';
    const argv = ['create', 'token', 'builder'];
    const r = await run({ stdout: `${jwt}\n` }, { argv, approval: yesTo(argv) });
    expect(r.redaction.stdout.withheld).toBe('secret-context');
    expect(r.stdout).not.toContain(jwt);
    expect(r.display.stdout).toContain(jwt);
  });

  it('keeps an ordinary error message readable', async () => {
    const r = await run({ stderr: 'Error from server (NotFound): pods "web-1" not found\n', exit: 1 }, { argv: ['get', 'pods', 'web-1'] });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('Error from server (NotFound)');
    expect(r.redaction.stderr.withheld).toBeUndefined();
  });

  it('remembers a credential the user typed as a key and a marker, and still runs the real one', async () => {
    const argv = ['create', 'secret', 'generic', 'db', '--from-literal=password=hunter2', '--from-literal', 'user=admin'];
    const r = await run({ stdout: 'secret/db created\n' }, { argv, approval: yesTo(argv) });

    // Stored and sent onward: the keys readable, the values gone.
    expect(r.argv).toContain('--from-literal=password=[redacted]');
    expect(r.argv).toContain('user=[redacted]');
    // The marker's brackets are shell globs, so the rendering quotes them: noisier than the
    // user's own line, and it still freezes back to exactly the argv stored beside it.
    expect(freeze(r.command)).toEqual(r.argv.filter((w) => !w.startsWith('--request-timeout') && !w.startsWith('--kuberc')));
    expect(r.command).toContain('password=[redacted]');
    expect(JSON.stringify(storable(r))).not.toMatch(/hunter2|admin/);

    // On the user's screen: verbatim, both the words and their own command text.
    expect(r.display.argv).toContain('--from-literal=password=hunter2');
    expect(r.display.command).toContain('hunter2');

    // And the child was handed the real value, not the marker: redaction is about what is
    // remembered, never about what runs.
    const ran = await ranWith();
    expect(ran[0]?.argv).toContain('--from-literal=password=hunter2');
    expect(ran[0]?.argv.join(' ')).not.toContain('[redacted]');
  });

  it('redacts the command text through the argv, so the two can never disagree', async () => {
    const argv = ['create', 'secret', 'docker-registry', 'reg', '--docker-server=registry.example.com', '--docker-password=hunter2'];
    const r = await run({ stdout: 'secret/reg created\n' }, {
      argv,
      command: "kubectl create secret docker-registry reg --docker-server=registry.example.com --docker-password='hunter2'",
      approval: yesTo(argv),
    });
    expect(r.command).not.toContain('hunter2');
    expect(r.command).toContain('--docker-server=registry.example.com');
    expect(freeze(r.command)).toEqual(redactArgv(argv));
    expect(r.display.command).toContain("'hunter2'");
  });

  it('leaves a value flag next to its own value, and keeps its flags out of the way', async () => {
    const argv = ['diff', '-k', '/work/overlay', '--', 'extra'];
    const r = await run({ stdout: '' }, { argv, timeoutMs: 5000 });
    expect(r.display.argv).toEqual([
      'diff', '--request-timeout=5s', `--kuberc=${kubercPath}`, '-k', '/work/overlay', '--', 'extra',
    ]);
    expect(r.display.argv[r.display.argv.indexOf('-k') + 1]).toBe('/work/overlay');
    expect(flagRegion(r.display.argv)).toContain('--request-timeout=5s');
    const ran = await ranWith();
    expect(flagRegion(ran[0]?.argv ?? [])).toContain(`--kuberc=${kubercPath}`);
  });

  it('storable() cleans a receipt it did not assemble, command text included', async () => {
    // The receipt is already redacted by construction; this is the hand-assembled case, where
    // redacting only the argv left the command text carrying the credential beside a clean argv.
    const r = await run({ stdout: 'ok\n' });
    const forged: Receipt = {
      ...r,
      command: 'kubectl create secret generic db --from-literal=password=hunter2',
      argv: ['create', 'secret', 'generic', 'db', '--from-literal=password=hunter2'],
    };
    const s = storable(forged);
    expect(s.command).not.toContain('hunter2');
    expect(s.command).toContain('password=[redacted]');
    expect(s.argv).not.toContain('--from-literal=password=hunter2');
    expect(JSON.stringify(s)).not.toContain('hunter2');
    // Text this app did not write may not freeze at all; there is then nothing that can be shown
    // credential-free, so the argv's own rendering stands in rather than the text passing through.
    const unfreezable = storable({ ...forged, command: 'helm install --set pw=hunter2' });
    expect(unfreezable.command).not.toContain('hunter2');
  });

  it('storable() drops the bytes that must not be stored and keeps everything else', async () => {
    const r = await run({ stdout: 'hello\n' });
    const s = storable(r) as Record<string, unknown>;
    expect(s.display).toBeUndefined();
    expect(s.argv).toEqual(r.argv);
    expect(s.stdout).toBe(r.stdout);
    expect(s.command).toBe(r.command);
    expect(Object.keys(r).filter((k) => k !== 'display').sort()).toEqual(Object.keys(s).sort());
  });
});

/**
 * Review Focus 3, against the real binary rather than a stand-in. kubectl's `--request-timeout`
 * defaults to `0`, meaning no timeout, and `https://10.255.255.1:6443` was measured blocking past
 * 120 seconds without one. Both of the app's bounds are live here: kubectl's own, which normally
 * produces the clean error, and the SIGKILL behind it. Which one fires depends on the network
 * (a router answering ICMP unreachable makes the connection fail fast instead of hanging), so the
 * assertion is the claim that matters either way: it comes back quickly and the child is gone.
 */
const realKubectl = await (async (): Promise<string | undefined> => {
  if (process.platform === 'win32') return undefined;
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, 'kubectl');
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return undefined;
})();

describe.skipIf(realKubectl === undefined)('against an unreachable API server, with a real kubectl', () => {
  it('bounds the run and leaves no child behind', async () => {
    const blackholed: Target = { id: 'blackholed', context: 'blackholed', namespace: 'default', server: 'https://10.255.255.1:6443' };
    await fs.writeFile(userKubeconfig, [
      'apiVersion: v1', 'kind: Config', 'current-context: blackholed',
      'clusters:', '- name: blackholed',
      '  cluster:', '    server: https://10.255.255.1:6443', '    insecure-skip-tls-verify: true',
      // A user entry with no credentials at all makes kubectl prompt for a username on a terminal.
      'users:', '- name: none', '  user:', '    token: not-a-real-token',
      'contexts:', '- name: blackholed',
      '  context:', '    cluster: blackholed', '    user: none', '    namespace: default', '',
    ].join('\n'));
    const started = Date.now();
    const r = await runCommand(request(
      { path: realKubectl!, version: 'unknown', managed: false },
      { argv: ['get', 'pods'], target: blackholed, timeoutMs: 1000 },
    ));
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(15_000);
    expect(r.durationMs).toBeLessThan(10_000);
    expect(isRunning(r.pid)).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.argv).toContain('--request-timeout=1s');
    // Either bound is a pass; silently taking two minutes is not.
    expect(r.timedOut || /timeout|timed out|unable to connect|refused|unreachable|no route/i.test(r.display.stderr)).toBe(true);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('POST /v1/run', () => {
  let app: FastifyInstance;
  let token: string;
  let deps: RunDeps;
  const host = () => `127.0.0.1:${(app.server.address() as net.AddressInfo).port}`;

  const post = (payload: unknown, auth = token) =>
    app.inject({
      method: 'POST',
      url: '/v1/run',
      headers: { host: host(), authorization: `Bearer ${auth}` },
      payload: payload as object,
    });

  async function serve(over: Partial<RunDeps> = {}, prefs?: PrefsDeps, openLink?: (link: string) => Promise<void>): Promise<void> {
    const binary = await fakeKubectl({ stdout: 'NAME   READY\nweb-1  1/1\n' });
    const tokenPath = path.join(dir, 'token');
    token = await issueToken(tokenPath);
    deps = {
      targets: () => [target],
      binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'the only kubectl in this test' }),
      resolvedPath: () => resolved,
      kubercPath: () => kubercPath,
      kubeconfigPaths: () => [userKubeconfig],
      env: () => ({ HOME: os.homedir(), PATH: resolved.path.join(path.delimiter) }),
      timeoutMs: 5000,
      ...over,
    };
    app = createService({ tokenPath, bindHost: '127.0.0.1', run: deps, ...(prefs !== undefined && { prefs }), ...(openLink !== undefined && { openLink }) });
    await app.listen({ host: '127.0.0.1', port: 0 });
  }

  afterEach(async () => {
    await app?.close();
  });

  /**
   * The capability is resolved per run, not at launch, so that installing the first kubectl on a
   * machine that had none starts working without a restart. A 503 naming the cause is what the
   * page turns into an install prompt; a 500 would not be.
   */
  it('answers 503 with a reason, not 500, when there is no kubectl for the target', async () => {
    await serve({
      binaryFor: () => ({
        choice: { kind: 'version', version: 'v1.34.13' },
        unmet: 'version-not-installed',
        reason: 'this target is pinned to kubectl v1.34.13, which is not installed. Nothing else was substituted.',
      }),
    });
    const res = await post({ text: 'kubectl get pods' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: 'no-kubectl', unmet: 'version-not-installed' });
    // The resolver's own sentence, not a generic one: a user who pinned deliberately needs to be
    // told WHICH version is missing.
    expect(res.json().reason).toMatch(/pinned to kubectl v1\.34\.13, which is not installed/);
    expect(res.json().choice).toEqual({ kind: 'version', version: 'v1.34.13' });
  });

  it('asks for the binary again on every run, so a newly installed one is picked up', async () => {
    let current: Binary | undefined;
    await serve({
      binaryFor: () => (current === undefined
        ? { choice: { kind: 'latest' }, unmet: 'none-at-all', reason: 'nothing installed yet' }
        : { choice: { kind: 'latest' }, binary: current, reason: 'the newest install' }),
    });
    expect((await post({ text: 'kubectl get pods' })).statusCode).toBe(503);
    current = await fakeKubectl({ stdout: 'NAME\n' });
    expect((await post({ text: 'kubectl get pods' })).statusCode).toBe(200);
  });

  it('signs in first, whichever button it was, and knows what the app wants by itself', async () => {
    const seen: unknown[] = [];
    await serve({
      signInProgram: async () => 'aws',
      run: async (req) => {
        seen.push([req.argv[0], req.signIn?.program, req.signIn?.forApp]);
        throw new RefusedError('rejected', 'far enough', req.argv);
      },
    });
    const text = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n';
    const send = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: { host: host(), authorization: `Bearer ${token}` }, payload });
    await send('/v1/run', { text: 'kubectl get pods' });
    await send(`/v1/targets/${target.id}/manifest/dry-run`, { text });
    await send(`/v1/targets/${target.id}/manifest/apply`, { text });
    await send(`/v1/targets/${target.id}/skew`, {});
    expect(seen).toEqual([['get', 'aws', false], ['apply', 'aws', false], ['apply', 'aws', false], ['version', 'aws', true]]);
  });

  it('tells whoever listens what a sign-in program says, and opens a link only if that program gave it', async () => {
    // Something that runs, for as long as the program is supposed to.
    const program = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    const opened: string[] = [];
    const link = 'https://login.example.com/device';
    await serve({
      signInProgram: async () => 'aws',
      run: async (req) => {
        let say = (_: string): void => {};
        const got = await req.signIn!.by.through({ targetId: target.id, program: 'aws' }, async () => ({
          child: Object.assign(new EventEmitter(), { pid: process.pid, exitCode: 0, signalCode: null, kill: () => true }) as unknown as Child,
          listen: (fn: typeof say) => { say = fn; },
          signIn: () => { setTimeout(() => say(`Open ${link} and enter ABCD-1234.\n`), 50); return new Promise<undefined>(() => {}); },
        }));
        throw new RefusedError('rejected', JSON.stringify(got), req.argv);
      },
    }, undefined, async (to) => { opened.push(to); });
    try {
      const events = await fetch(`http://${host()}/v1/events`, { headers: { authorization: `Bearer ${token}` } });
      const answered = post({ text: 'kubectl get pods' });
      const reader = events.body!.getReader();
      const frames: { type: string; signIn: { id: string }; failure?: string }[] = [];
      const next = async () => {
        while (frames.length === 0) {
          const lines = new TextDecoder().decode((await reader.read()).value).split('\n').filter(Boolean).map((l) => JSON.parse(l) as typeof frames[0]);
          frames.push(...lines.filter((f) => f.type !== 'log'));
        }
        return frames.shift()!;
      };
      const frame = await next();
      expect(frame).toMatchObject({ type: 'sign-in', signIn: { targetId: target.id, program: 'aws', links: [link] } });
      const at = `/v1/sign-ins/${frame.signIn.id}`;
      const ask = async (url: string, payload: object, auth = token) =>
        (await app.inject({ method: 'POST', url, headers: { host: host(), authorization: `Bearer ${auth}` }, payload })).statusCode;
      expect(await ask(`${at}/open`, { link: 'https://evil.example.com/' })).toBe(400);
      expect(await ask(`${at}/open`, { link: `${link}/../other` })).toBe(400);
      expect(await ask(`${at}/open`, { link }, 'not-the-token')).toBe(401);
      expect(opened).toEqual([]);
      expect(await ask(`${at}/open`, { link })).toBe(204);
      expect(opened).toEqual([link]);
      expect(await ask(`${at}/input`, { data: 7 })).toBe(400);
      expect(await ask(`${at}/size`, { cols: 0, rows: 10 })).toBe(400);
      expect(await ask('/v1/sign-ins/another/stop', {})).toBe(404);
      expect(await ask(`${at}/stop`, {})).toBe(200);
      expect((await answered).json().reason).toBe('{"failure":"You cancelled it."}');
      expect(await next()).toMatchObject({ type: 'sign-in-ended', failure: 'You cancelled it.' });
      await reader.cancel();
    } finally { program.kill(); }
  }, 15_000);

  /* ------------------------------------------------- the skew check */

  describe('POST /v1/targets/:id/skew', () => {
    const skew = (id: string = target.id) => app.inject({
      method: 'POST', url: `/v1/targets/${id}/skew`,
      headers: { host: host(), authorization: `Bearer ${token}` },
    });

    /**
     * Serve with a stand-in that answers `version -o json`. The CLIENT version comes from the
     * Binary record -- what discovery wrote down -- and the SERVER version from the command's own
     * output, which is the split the real route has. `binary` is assigned after `serve` because
     * `fakeKubectl` rewrites the one stand-in and its plan; `binaryFor` is called per request, so
     * the late assignment is what every request sees.
     */
    const serveVersion = async (clientVersion: string, server?: string): Promise<void> => {
      let binary!: Binary;
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }) });
      binary = {
        ...(await fakeKubectl({
          stdout: JSON.stringify({
            clientVersion: { gitVersion: clientVersion },
            ...(server !== undefined && { serverVersion: { gitVersion: server } }),
          }),
        })),
        version: clientVersion,
      };
    };

    it('runs kubectl version through the ordinary pipeline and reports the verdict', async () => {
      await serveVersion('v1.34.13', 'v1.36.1');
      const r = await skew();
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.client).toBe('v1.34.13');
      expect(b.verdict).toMatchObject({ supported: false, serverMinor: '1.36', fix: { minor: '1.36' } });
      expect(b.verdict.message).toMatch(/Installing the latest 1\.36 would fix it/);
      // Through the real pipeline: the capture proxy saw the exchange.
      expect(b.exitCode).toBe(0);
    });

    it('asks kubectl for the version in json and adds the app flags, like any other run', async () => {
      await serveVersion('v1.36.1', 'v1.36.1');
      await skew();
      const logged = (await fs.readFile(argvLogPath(), 'utf8')).trim().split('\n')
        .map((l) => JSON.parse(l) as { argv: string[] }).filter((e) => e.argv[0] === 'version');
      expect(logged).toHaveLength(1);
      const argv = logged[0]!.argv;
      // The app's own flags are spliced in after the command name, so the three asked-for words
      // are present and in order rather than contiguous.
      expect(argv[0]).toBe('version');
      expect(argv.filter((a) => a === '-o' || a === 'json')).toEqual(['-o', 'json']);
      expect(argv.some((a) => a.startsWith('--kuberc='))).toBe(true);
      expect(argv.some((a) => a.startsWith('--request-timeout='))).toBe(true);
    });

    it('calls a one-minor gap supported and offers no fix', async () => {
      await serveVersion('v1.37.4', 'v1.36.1');
      const v = (await skew()).json().verdict;
      expect(v).toMatchObject({ supported: true, delta: 1 });
      expect(v.fix).toBeUndefined();
    });

    it('answers verdict: null with a reason when the server version could not be read', async () => {
      // kubectl still prints the CLIENT version and exits when a cluster is unreachable.
      await serveVersion('v1.36.1', undefined);
      const b = (await skew()).json();
      expect(b.verdict).toBeNull();
      expect(b.reason).toMatch(/carried no server version|without reaching the server/);
    });

    it('answers 404 for a target the kubeconfig does not offer', async () => {
      await serveVersion('v1.36.1', 'v1.36.1');
      expect((await skew('nope')).statusCode).toBe(404);
    });

    it('answers 503 naming the unmet pin when there is no kubectl to ask with', async () => {
      await serve({
        binaryFor: () => ({
          choice: { kind: 'version', version: 'v1.34.13' },
          unmet: 'version-not-installed',
          reason: 'this target is pinned to kubectl v1.34.13, which is not installed',
        }),
      });
      const r = await skew();
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({ error: 'no-kubectl', unmet: 'version-not-installed' });
      expect(r.json().reason).toMatch(/v1\.34\.13/);
    });

    it('answers 401 without the bearer, like every other route', async () => {
      await serveVersion('v1.36.1', 'v1.36.1');
      const r = await app.inject({ method: 'POST', url: '/v1/targets/t/skew', headers: { host: host() } });
      expect(r.statusCode).toBe(401);
    });

    /** It warns. It does not act -- the owner's decision, as a test. */
    it('writes nothing and installs nothing, however bad the verdict is', async () => {
      await serveVersion('v1.20.0', 'v1.36.1');
      // One warm-up call, so the files a run creates on its first pass (its own argv log) exist
      // before the comparison; what is being asserted is that the SKEW CHECK adds nothing, not
      // that running kubectl writes nothing.
      await skew();
      const before = (await fs.readdir(dir)).sort();
      expect((await skew()).json().verdict.supported).toBe(false);
      expect((await fs.readdir(dir)).sort()).toEqual(before);
    });
  });

  /* ------------------------------------------------- capability discovery */

  describe('a line with pipes and redirects', () => {
    const PATHS = { resolvedPath: () => ({ path: ['/usr/bin', '/bin'], source: 'process' as const }) };
    const out = () => path.join(dir, 'out.txt');
    beforeEach(async () => { await fs.rm(out(), { force: true }); });
    const yes = async (body: { text: string } & Record<string, unknown>) => {
      const asked = await post(body);
      expect([body.text, asked.statusCode]).toEqual([body.text, 409]);
      return { asked: asked.json(), r: await post({ ...body, approval: approvalToken(asked.json().approve, token) }) };
    };

    it('runs every program of it, and says how each ended', async () => {
      await serve(PATHS);
      const r = (await post({ text: 'kubectl get pods | grep web | wc -l' })).json();
      expect([r.exitCode, r.display.stdout.trim(), r.stdout.trim()]).toEqual([0, '1', '1']);
      expect(r.command).toBe('kubectl get pods | grep web | wc -l');
      expect(r.pipe).toEqual([{ name: 'kubectl', exitCode: 0, signal: null }, { name: 'grep', exitCode: 0, signal: null }, { name: 'wc', exitCode: 0, signal: null }]);
      expect(r.shape).toBeUndefined();
      expect((await ranWith())[0]!.argv).toEqual(expect.arrayContaining(['get', 'pods']));
    });

    it('writes a file after a yes to that file, and asks again when it is there by then', async () => {
      await serve(PATHS);
      const body = { text: `kubectl get pods > ${out()}` };
      const { asked, r } = await yes(body);
      expect(asked).toMatchObject({ command: expect.stringContaining('> '), reason: expect.stringMatching(/makes the file .*out\.txt/), where: { targetId: target.id } });
      expect(r.json()).toMatchObject({ exitCode: 0, display: { stdout: '' }, wrote: { bytes: 24 } });
      expect(await fs.readFile(out(), 'utf8')).toContain('web-1');
      const again = await post({ ...body, approval: approvalToken(asked.approve, token) });
      expect([again.statusCode, again.json().reason]).toEqual([409, expect.stringMatching(/replaces the file/)]);
    });

    it('asks before another program, and before a kubectl anywhere in it that changes something', async () => {
      await serve(PATHS);
      expect((await post({ text: 'kubectl get pods | xargs echo' })).json().reason).toMatch(/runs xargs/);
      const piped = await post({ text: 'kubectl get pods -n a | kubectl delete -n b -f -' });
      expect([piped.statusCode, piped.json().where]).toEqual([409, expect.objectContaining({ namespaces: ['b'], from: 'command' })]);
      expect(await ranWith()).toEqual([]);
      expect((await yes({ text: 'kubectl get pods | xargs echo' })).r.json().display.stdout).toMatch(/web-1/);
    });

    it('does not start any of it when one part is refused', async () => {
      await serve(PATHS);
      for (const [text, status, why] of [
        ['kubectl get pods | kubectl config view', 403, /config/], ['kubectl get pods | kubectl get pods --token=x', 403, /--token/],
        ['kubectl get pods | nosuchthing', 400, /no program called/], ['kubectl get pods && ls', 400, /"&&"/], ['kubectl get pods > out.txt', 400, /which folder/],
        ['kubectl exec -it web -- sh | grep x', 403, /terminal/], ['kubectl get pods | {{p}}', 403, /command name/],
      ] as const) {
        const r = await post({ text, vars: { p: 'sh' } });
        expect([text, r.statusCode, r.json().reason]).toEqual([text, status, expect.stringMatching(why)]);
      }
      const r = await post({ text: 'kubectl get pods | grep x', origin: { assistant: true } });
      expect([r.statusCode, r.json().reason]).toEqual([400, expect.stringMatching(/assistant/)]);
      expect(await ranWith()).toEqual([]);
    });

    it('keeps nothing in the history that kubectl printed as a credential, however it was cut up', async () => {
      const secret = 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\ndata:\n  password: aHVudGVyMg==\n';
      await serve(PATHS);
      await fakeKubectl({ stdout: secret });
      // Not a command that says Secret, so only what it printed can tell.
      const r = (await post({ text: 'kubectl get thing db -o yaml | grep pass | cut -d: -f2' })).json();
      expect(r.display.stdout).toContain('aHVudGVyMg==');
      expect(r.stdout).not.toContain('aHVudGVyMg');
      expect(r.redaction.stdout.withheld).toBe('secret-context');
      expect((await post({ text: 'kubectl get thing db -o yaml | grep name' })).json().stdout).toBe('  name: db\n');
    });

    it('keeps no credential in the history that a program read from a file', async () => {
      await serve(PATHS);
      const file = path.join(dir, 'other-config');
      await fs.writeFile(file, 'apiVersion: v1\nkind: Config\nusers:\n- name: me\n  user:\n    token: c2VjcmV0LXRva2Vu\n    client-key-data: S0VZREFUQQ==\n    password: hunter2hunter2\n');
      for (const text of [`kubectl get pods | cat - ${file}`, `kubectl get pods | grep -h : - ${file}`, `kubectl get pods | grep -h data ${file}`, `kubectl get pods | grep -h data ${file} | cut -d: -f2`]) {
        const r = (await post({ text })).json();
        expect([text, r.exitCode, r.display.stdout.includes('S0VZREFUQQ')]).toEqual([text, 0, true]);
        for (const value of ['c2VjcmV0LXRva2Vu', 'S0VZREFUQQ', 'hunter2hunter2']) expect([text, r.stdout.includes(value)]).toEqual([text, false]);
      }
    });

    it('keeps the lines that are fine as they are', async () => {
      await serve(PATHS);
      await fakeKubectl({ stdout: 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - image: x\n    name: one\n  - image: y\n    name: two\n' });
      expect((await post({ text: 'kubectl get pods -o yaml | grep image' })).json().stdout).toBe('  - image: x\n  - image: y\n');
      expect((await post({ text: 'kubectl get pods -o jsonpath={.items} | grep image' })).json().redaction.stdout.withheld).toBe('bare-values');
    });
  });

  describe('a Helm command', () => {
    const PATHS = { resolvedPath: () => ({ path: ['/usr/bin', '/bin'], source: 'process' as const }) };
    /** The stand-in for kubectl does for helm as well: it says what it was started with. */
    const serveHelm = async (plan: Plan = {}, over: Partial<RunDeps> = {}): Promise<void> => {
      await serve({ ...PATHS, helm: async () => ({ path: path.join(dir, 'kubectl'), version: 'v4.3.3', managed: false }), ...over });
      await fakeKubectl({ stdout: 'NAME\tNAMESPACE\nweb \tshop     \n', ...plan });
    };
    const LIST = { text: 'helm list -A' };

    it('runs as Helm, through the same way to the cluster, and says so', async () => {
      await serveHelm();
      const r = (await post(LIST)).json();
      expect(r).toMatchObject({ exitCode: 0, command: 'helm list -A', argv: ['list', '-A'], binary: { version: 'v4.3.3' }, shape: { format: 'table', helm: 'releases' }, target: { id: target.id } });
      expect(r.display.stdout).toContain('web');
      const [ran] = await ranWith();
      expect(ran!.argv).toEqual(['list', '-A']);
      expect(ran!.env).toMatchObject({ HELM_NO_PLUGINS: '1', KUBECONFIG: expect.any(String) });
      expect(ran!.kubeconfig).toMatch(/server: http:\/\/127\.0\.0\.1/);
    });

    it('says what to do when there is no Helm yet', async () => {
      await serve(PATHS);
      expect(await post(LIST)).toMatchObject({ statusCode: 503 });
      expect((await post(LIST)).json()).toMatchObject({ error: 'no-helm', reason: expect.stringMatching(/Preferences/) });
      expect((await post({ text: 'kubectl get pods' })).statusCode).toBe(200);
    });

    it('asks, about the release and the namespace it is in', async () => {
      await serveHelm();
      const asked = await post({ text: 'helm uninstall web -n shop' });
      expect([asked.statusCode, asked.json()]).toMatchObject([409, {
        act: 'uninstall', command: 'helm uninstall web -n shop', reason: expect.stringMatching(/helm uninstall/), where: { namespaces: ['shop'], from: 'command' },
      }]);
      expect(await ranWith()).toEqual([]);
      const r = await post({ text: 'helm uninstall web -n shop', approval: approvalToken(asked.json().approve, token) });
      expect(r.json()).toMatchObject({ exitCode: 0, argv: ['uninstall', 'web', '-n', 'shop'] });
      expect((await post({ text: 'helm get values web' })).json()).toMatchObject({ act: 'look', where: { namespaces: ['default'], from: 'context' } });
      expect((await post({ text: 'helm uninstall web > /dev/null' })).json().act).toBeUndefined();
    });

    it('refuses its own way to a cluster, and what no Helm would take', async () => {
      await serveHelm();
      for (const [text, status, why] of [
        ['helm list --kube-token=x', 403, /--kube-token/], ['helm list --kube-context other', 403, /--kube-context/], ['helm secrets view x', 400, /no command/], ['helm install web ./chart', 400, /folder/],
        ['helm {{p}} web', 403, /variable/],
      ] as const) {
        const got = await post({ text, vars: { p: 'list' } });
        expect([text, got.statusCode, got.json().reason]).toEqual([text, status, expect.stringMatching(why)]);
      }
      expect(await ranWith()).toEqual([]);
    });

    it('gets its values from the Editor when it asks for them there', async () => {
      await serveHelm({ readStdin: true });
      const text = 'helm template web x/y -f -';
      expect((await post({ text })).json()).toMatchObject({ error: 'bad-manifest' });
      expect((await post({ text, manifest: 'replicaCount: 7\n' })).json()).toMatchObject({ exitCode: 0, stdinBytes: 16 });
      expect(await fs.readFile(stdinLogPath(), 'utf8')).toBe('replicaCount: 7\n');
      // Its question is not about objects: values are none.
      expect((await post({ text: 'helm upgrade web x/y -f -', manifest: 'kind: Secret\nmetadata: {name: x}\n' })).json().where.objects).toBeUndefined();
    });

    it('keeps no value in the history that was typed or printed', async () => {
      await serveHelm({ stdout: 'USER-SUPPLIED VALUES:\nauth:\n  pw: hunter2hunter2\n', calls: ['/api/v1/typed'] });
      const yes = async (text: string) => post({ text, approval: approvalToken((await post({ text })).json().approve, token) });
      const values = (await yes('helm get values web')).json();
      expect([values.display.stdout.includes('hunter2'), values.stdout.includes('hunter2')]).toEqual([true, false]);
      const { display, ...kept } = (await yes('helm upgrade web x/y --set auth.pw=hunter2hunter2')).json();
      expect(display.command).toContain('hunter2');
      // Nor by what came of it: the chart can put it in an object that is no Secret.
      expect(kept.calls[0].responseBody.items[0].metadata).toEqual({ name: 'web-1', annotations: { pw: '[redacted]' } });
      expect(JSON.stringify(kept)).not.toContain('hunter2');
      expect(kept.command).toBe("helm upgrade web x/y --set 'auth.pw=[redacted]'");
    });

    it('keeps a password in its notes to the screen', async () => {
      await serveHelm({ stdout: 'STATUS: deployed\nNOTES:\nSign in at http://web\nPassword: hunter2hunter2\n  replicas: 2\n  export P=$(kubectl get secret db -o jsonpath="{.data.pw}")\n' });
      const r = (await post({ text: 'helm status web' })).json();
      expect(r.display.stdout).toContain('hunter2');
      expect(r.stdout).not.toContain('hunter2');
      expect(r.stdout).toMatch(/Sign in at http:\/\/web\n.*\n {2}replicas: 2\n.*\{\.data\.pw\}/);
    });

    it('does not find a chart in a folder nobody named', async () => {
      await serveHelm();
      await post({ text: 'helm template web charts/web' });
      expect((await ranWith()).at(-1)!.cwd).toBe(await fs.realpath(dir)); // where Helm itself is
      if (process.platform === 'win32') return;
      await fs.mkdir(path.join(dir, 'work'));
      await post({ text: 'helm template web charts/web', cwd: path.join(dir, 'work') });
      expect((await ranWith()).at(-1)!.cwd).toBe(await fs.realpath(path.join(dir, 'work')));
    });

    it('runs for an assistant too, one at a time', async () => {
      await serveHelm();
      const origin = { assistant: true };
      expect((await post({ ...LIST, origin })).statusCode).toBe(200);
      expect((await post({ text: 'helm list | wc -l', origin })).json().reason).toMatch(/one/);
      expect((await post({ text: `helm template web ${dir}`, origin })).json().reason).toMatch(/file on this computer/);
      expect((await post({ text: `helm template web ${dir}` })).statusCode).toBe(200);
    });

    it('gets the time to write down that it was stopped', async () => {
      await serveHelm();
      await fs.writeFile(path.join(dir, 'helm'), `#!${process.execPath}\nprocess.on('SIGTERM', () => { console.log('cancelled'); process.exit(1); });\nconsole.log('busy');\nrequire('node:fs').writeFileSync(${JSON.stringify(path.join(dir, 'busy'))}, '');\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
      deps.helm = async () => ({ path: path.join(dir, 'helm'), version: 'v4.3.3', managed: false });
      const runId = crypto.randomUUID();
      const run = post({ ...LIST, runId });
      await vi.waitFor(() => fs.stat(path.join(dir, 'busy')), { timeout: 20_000 });
      const stopped = await app.inject({ method: 'POST', url: `/v1/run/${runId}/cancel`, headers: { host: host(), authorization: `Bearer ${token}` } });
      expect(stopped.statusCode).toBe(200);
      expect((await run).json()).toMatchObject({ cancelled: true, display: { stdout: 'busy\ncancelled\n' } });
    });

    describe('POST /v1/helm/preview', () => {
      const preview = async (body: object) => app.inject({ method: 'POST', url: '/v1/helm/preview', headers: { host: host(), authorization: `Bearer ${token}` }, payload: body });
      const doc = (kind: string, name: string, rest: string) => `---\n# Source: x\napiVersion: v1\nkind: ${kind}\nmetadata:\n  name: ${name}\n${rest}`;
      const OLD = doc('ConfigMap', 'app', 'data:\n  a: "1"\n') + doc('Secret', 'db', 'data:\n  pw: aHVudGVyMg==\n  same: c2FtZXNhbWU=\n') + doc('Service', 'gone', 'spec: {}\n');
      const NEW = doc('ConfigMap', 'app', 'data:\n  a: "2"\n') + doc('Secret', 'db', 'data:\n  pw: Y2hhbmdlZHB3\n  same: c2FtZXNhbWU=\n') + doc('Deployment', 'web', 'spec: {}\n');
      const hook = (name: string, when: string) => doc('Job', name, `  annotations:\n    "helm.sh/hook": ${when}\nspec: {}\n`);
      const HOOKS = hook('migrate', 'pre-upgrade,pre-rollback') + hook('bye', 'post-delete') + hook('try-it', 'test');
      const plan = { answers: [['get manifest', OLD], ['get hooks', HOOKS], ['upgrade', JSON.stringify({ manifest: NEW, hooks: HOOKS.split('---\n').slice(1).map((manifest) => ({ manifest })) })]] as [string, string][] };

      it('says what an upgrade would change, without a question and without what is in a Secret', async () => {
        await serveHelm(plan);
        const r = await preview({ text: 'helm upgrade web x/y -n shop --set a=2' });
        expect(r.statusCode).toBe(200);
        const { before, after, objects } = r.json();
        expect(objects).toEqual([
          { kind: 'ConfigMap', name: 'app', what: 'changed' }, { kind: 'Secret', name: 'db', what: 'changed' }, { kind: 'Deployment', name: 'web', what: 'added' }, { kind: 'Service', name: 'gone', what: 'removed' },
          { kind: 'Job', name: 'migrate', what: 'runs' },
        ]);
        expect(before).toContain('a: "1"');
        expect(after).toContain('a: "2"');
        for (const value of ['aHVudGVyMg', 'Y2hhbmdlZHB3', 'c2FtZXNhbWU']) expect([value, (before + after).includes(value)]).toEqual([value, false]);
        expect(after).toMatch(/pw: .*changed/);
        const ran = (await ranWith()).map((c) => c.argv.join(' ')).sort();
        expect(ran).toEqual(['get manifest --namespace=shop -- web', 'upgrade --namespace=shop --set=a=2 --dry-run=server --output=json -- web x/y']);
      });

      it('says what a rollback and an uninstall would', async () => {
        await serveHelm(plan);
        expect((await preview({ text: 'helm rollback web 1' })).json()).toMatchObject({ objects: [{ kind: 'Job', name: 'migrate', what: 'runs' }] });
        expect((await ranWith()).map((c) => c.argv.join(' '))).toContain('get hooks --revision=1 -- web');
        expect((await preview({ text: 'helm rollback web 1 --no-hooks' })).json()).toMatchObject({ objects: [] });
        expect((await preview({ text: 'helm uninstall web' })).json().objects).toEqual([
          { kind: 'ConfigMap', name: 'app', what: 'removed' }, { kind: 'Secret', name: 'db', what: 'removed' }, { kind: 'Service', name: 'gone', what: 'removed' }, { kind: 'Job', name: 'bye', what: 'runs' }]);
        expect((await preview({ text: 'helm rollback web' })).json()).toMatchObject({ error: 'bad-command', reason: expect.stringMatching(/revision/) });
      });

      it('reads past where Helm got a chart, which it says first when that was a registry', async () => {
        await serveHelm({ answers: [['--dry-run=server', `Pulled: x.example/web:1.0.0\nDigest: sha256:0a1b\n${JSON.stringify({ manifest: NEW })}`]] });
        const r = await preview({ text: 'helm install web oci://x.example/web' });
        expect(r.json()).toMatchObject({ objects: [{ kind: 'ConfigMap' }, { kind: 'Secret' }, { kind: 'Deployment' }] });
      });

      it('takes a new release for one that has nothing yet, and says why anything else went wrong', async () => {
        await serveHelm({ stderr: 'Error: release: not found', exit: 1, answers: [['--dry-run=server', JSON.stringify({ manifest: NEW })]] });
        for (const text of ['helm install web x/y', 'helm upgrade web x/y --install'])
          expect([text, (await preview({ text })).json().objects.map((o: { what: string }) => o.what)]).toEqual([text, ['added', 'added', 'added']]);
        await fakeKubectl({ stderr: 'Error: chart "x/y" not found', exit: 1 });
        expect((await preview({ text: 'helm upgrade web x/y' })).json()).toMatchObject({ error: 'preview-failed', reason: expect.stringMatching(/not found/) });
        await fakeKubectl({ stdout: '{"manifest": "cut o' });
        expect((await preview({ text: 'helm install web x/y' })).json()).toMatchObject({ error: 'preview-failed', reason: expect.stringMatching(/too much/) });
        expect((await preview({ text: 'helm list' })).json()).toMatchObject({ error: 'bad-command' });
        expect((await preview({ text: 'kubectl get pods' })).json()).toMatchObject({ error: 'bad-command' });
        expect((await preview({ text: 'helm upgrade web x/y --kube-token=x' })).statusCode).toBe(403);
      });
    });
  });

  describe('a command that reads a manifest', () => {
    const POD = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n  namespace: shop\n';

    it('gets the text that came with it on standard input, after a yes to the objects in it', async () => {
      await serve();
      await fakeKubectl({ readStdin: true, stdout: 'pod/web created\n' });
      const body = { text: 'kubectl create -f -', manifest: POD };
      const asked = await post(body);
      expect(asked.statusCode).toBe(409);
      expect(asked.json().where).toMatchObject({ namespaces: ['shop'], from: 'manifest', objects: [{ kind: 'Pod', name: 'web' }] });
      const r = await post({ ...body, approval: approvalToken(asked.json().approve, token) });
      expect([r.statusCode, r.json().stdinBytes]).toEqual([200, POD.length]);
      expect(await fs.readFile(stdinLogPath(), 'utf8')).toBe(POD);
    });

    it('names the namespace on the command line, and every object in a list', async () => {
      await serve();
      const bare = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n';
      const where = async (text: string, manifest: string) => (await post({ text, manifest })).json().where;
      expect(await where('kubectl apply -n prod -f -', bare)).toMatchObject({ namespaces: ['prod'], objects: [{ name: 'web', namespace: 'prod' }] });
      expect(await where('kubectl apply -f -', bare)).toMatchObject({ namespaces: [target.namespace] });
      const list = 'apiVersion: v1\nkind: List\nitems:\n- apiVersion: v1\n  kind: Pod\n  metadata: {name: a, namespace: prod}\n'
        + '- {apiVersion: v1, kind: PodList, items: [{kind: Pod, metadata: {name: b}}]}\n';
      expect(await where('kubectl apply -f -', list)).toMatchObject({
        namespaces: ['prod', target.namespace], objects: [{ kind: 'Pod', name: 'a', namespace: 'prod' }, { kind: 'Pod', name: 'b', namespace: target.namespace }],
      });
      const many = Array.from({ length: 250 }, (_, i) => bare.replace('web', `p${String(i)}`)).join('---\n');
      expect((await where('kubectl apply -f -', many)).objects).toHaveLength(250);
    });

    it('comes with the same warning as the button that does the same', async () => {
      await serve();
      expect((await post({ text: 'kubectl apply -f -', manifest: POD })).json().warning.head).toMatch(/writes to the cluster/);
      expect((await post({ text: 'kubectl apply --dry-run=server -f -', manifest: POD })).json().warning.head).toMatch(/not a read/);
      expect((await post({ text: 'kubectl delete pod web' })).json().warning).toBeUndefined();
    });

    it('gets what was piped into it instead, when something was', async () => {
      await serve({ resolvedPath: () => ({ path: ['/usr/bin', '/bin'], source: 'process' }) });
      await fakeKubectl({ readStdin: true, stdout: 'pod/web created\n' });
      const body = { text: `echo 'kind: Pod' | kubectl create -f -` };
      const asked = await post(body);
      expect(asked.statusCode).toBe(409);
      expect((await post({ ...body, approval: approvalToken(asked.json().approve, token) })).json().exitCode).toBe(0);
      expect(await fs.readFile(stdinLogPath(), 'utf8')).toBe('kind: Pod\n');
      expect((await post({ ...body, manifest: POD })).statusCode).toBe(400);
      const both = await post({ text: 'kubectl create -f - | wc -l', manifest: POD });
      expect(both.json().where).toMatchObject({ from: 'manifest' });
    });

    it('is not started without one, and no other command gets one', async () => {
      await serve();
      for (const body of [{ text: 'kubectl diff -f -' }, { text: 'kubectl diff -f -', manifest: ' ' }, { text: 'kubectl get pods', manifest: POD }, { text: 'kubectl diff -f -', manifest: 7 }]) {
        const r = await post(body);
        expect([body, r.statusCode, r.json().reason]).toEqual([body, 400, expect.stringMatching(/manifest/)]);
      }
      expect(await ranWith()).toEqual([]);
    });
  });

  describe('POST /v1/targets/:id/capabilities', () => {
    const caps = (payload?: unknown, id: string = target.id) => app.inject({
      method: 'POST',
      url: `/v1/targets/${id}/capabilities`,
      headers: { host: host(), authorization: `Bearer ${token}` },
      ...(payload !== undefined && { payload: payload as object }),
    });

    const CATALOGUE = JSON.stringify({
      kind: 'APIResourceList',
      resources: [
        {
          name: 'pods', singularName: 'pod', namespaced: true, version: 'v1', kind: 'Pod',
          verbs: ['create', 'delete', 'get', 'list', 'patch', 'update', 'watch'], shortNames: ['po'],
        },
        {
          name: 'deployments', singularName: 'deployment', namespaced: true, group: 'apps',
          version: 'v1', kind: 'Deployment', verbs: ['get', 'list', 'patch', 'update'],
        },
      ],
    });
    const APIS = JSON.stringify({ kind: 'APIGroupList', groups: [{ name: 'apps' }] });
    const CAN_I = 'Resources   Non-Resource URLs   Resource Names   Verbs\n'
      + 'pods        []                  []               [get list]\n'
      + 'pods/log    []                  []               [get]\n';
    const OPENAPI_CORE = JSON.stringify({
      paths: {
        '/api/v1/namespaces/{namespace}/pods': {},
        '/api/v1/namespaces/{namespace}/pods/{name}': {},
        '/api/v1/namespaces/{namespace}/pods/{name}/log': {},
        '/api/v1/namespaces/{namespace}/pods/{name}/exec': {},
      },
    });

    /** The four answers one discovery pass asks for, each matched on its own argv. */
    const ANSWERS: NonNullable<Plan['answers']> = [
      ['api-resources', CATALOGUE],
      ['--raw /openapi/v3/api/v1', OPENAPI_CORE],
      ['--raw /apis', APIS],
      ['can-i', CAN_I],
    ];

    /** Reassignable, so a test can change which kubectl this target resolves to mid-flight. */
    let capsBinary!: Binary;
    const serveCaps = async (answers = ANSWERS, plan: Plan = {}): Promise<void> => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary: capsBinary, reason: 'r' }) });
      capsBinary = await fakeKubectl({ answers, stdout: '', ...plan });
    };

    it('asks the cluster the three questions, through the ordinary pipeline', async () => {
      await serveCaps();
      const r = await caps();
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.types.map((t: { name: string }) => t.name)).toEqual(['pods', 'deployments']);
      expect(b.permissions.kind).toBe('rules');
      expect(b.cached).toBe(false);
      // Each question went out as its own kubectl run, with the app's flags spliced in.
      const verbs = (await ranWith()).map((e) => e.argv.filter((a) => !a.startsWith('--kuberc=') && !a.startsWith('--request-timeout=')));
      expect(verbs).toContainEqual(['api-resources', '-o', 'json']);
      expect(verbs).toContainEqual(['get', '--raw', '/apis']);
      expect(verbs).toContainEqual(['auth', 'can-i', '--list', '-n', 'default']);
    });

    /**
     * A failure is a moment and not an answer. Kept for the cache's ten minutes, a VPN that was
     * down or a sign-in that was not allowed yet would go on reading as "this cluster serves
     * nothing" long after it stopped being true.
     */
    it('asks again after a pass that learned nothing', async () => {
      await serveCaps([['api-resources', 'not json'], ...ANSWERS.slice(1)]);
      expect((await caps()).json().types).toEqual([]);
      capsBinary = await fakeKubectl({ answers: ANSWERS, stdout: '' });
      const second = (await caps()).json();
      expect([second.cached, second.types.length]).toEqual([false, 2]);
    });

    it('does not keep the subresources it asked for before something was changed', async () => {
      await serveCaps(ANSWERS, { holds: '--raw /openapi/v3/api/v1' });
      const asked = async (): Promise<number> => (await ranWith()).filter((e) => e.argv.includes('/openapi/v3/api/v1')).length;
      const old = caps({ type: 'pods' });
      await vi.waitFor(async () => { expect(await asked()).toBe(1); }, { timeout: 15_000 });
      const text = 'kubectl delete pod web-1';
      await app.inject({
        method: 'POST', url: '/v1/run', headers: { host: host(), authorization: `Bearer ${token}` },
        payload: { text, vars: {}, targetId: target.id, approval: yesTo(freeze(text), token) },
      });
      await fs.writeFile(path.join(dir, 'go'), '');
      expect((await old).json().subresources).toEqual(['exec', 'log']);
      await caps({ type: 'pods' });
      expect(await asked()).toBe(2);
    });

    /**
     * The three reads share ONE proxy session. `kubectl proxy` is the stand-in's `proxy` branch,
     * so counting how many were started counts sessions. Three sessions would cost three startups
     * and, on a context with a credential plugin, three helper invocations.
     */
    it('runs the whole pass on one proxy session', async () => {
      await serveCaps();
      await caps();
      const children = await fs.readFile(argvLogPath(), 'utf8');
      // The proxy child does not log, so this counts the WORK commands; the assertion that there
      // was one session is that the proxy's port is the same in every generated kubeconfig.
      const servers = new Set((await ranWith()).map((e) => /server:\s*(\S+)/.exec(e.kubeconfig)?.[1]));
      expect(children.length).toBeGreaterThan(0);
      expect(servers.size).toBe(1);
    });

    /**
     * The read that is parsed must be kubectl's OWN bytes, not the retained copy.
     *
     * The retained copy has been through the document reducers, and those WITHHOLD an object by
     * its kind -- which on a real catalogue means the `secrets` and `tokenreviews` entries are
     * dropped from the list of types the cluster serves. Measured on docker-desktop: 67 types in,
     * 65 out, no error either time.
     *
     * So the failure this pins is not a crash. It is `kubectl get secrets` reported as a type
     * this cluster does not serve, on the one resource where "may I read this?" is the question
     * people most want answered, with nothing on screen to say an answer went missing.
     */
    it('parses what kubectl wrote, not the copy the redactor reduced', async () => {
      const withSecrets = JSON.stringify({
        kind: 'APIResourceList',
        resources: [
          {
            name: 'secrets', singularName: 'secret', namespaced: true, version: 'v1',
            kind: 'Secret', verbs: ['get', 'list', 'delete'],
          },
          {
            name: 'pods', singularName: 'pod', namespaced: true, version: 'v1', kind: 'Pod',
            verbs: ['get', 'list'],
          },
        ],
      });
      // The premise, asserted rather than assumed: the reducers really do drop it.
      const reduced = redactText(withSecrets, { literals: [], secretContext: false });
      expect(reduced.text).not.toBe(withSecrets);
      expect(parseCatalogue(reduced.text)!.types.map((t) => t.name)).not.toContain('secrets');

      await serveCaps([['api-resources', withSecrets], ['--raw /apis', APIS], ['can-i', CAN_I],
        ['--raw /openapi/v3/api/v1', OPENAPI_CORE]]);
      const b = (await caps({ type: 'secrets' })).json();
      expect(b.types.map((t: { name: string }) => t.name)).toContain('secrets');
      expect(b.type).toMatchObject({ name: 'secrets', kind: 'Secret' });
    });

    it('joins the three into capabilities for a type it was asked about', async () => {
      await serveCaps();
      const b = (await caps({ type: 'pods' })).json();
      expect(b.type.kind).toBe('Pod');
      expect(b.subresources).toEqual(['exec', 'log']);
      const byVerb = new Map(b.capabilities.map((c: { verb: string }) => [c.verb, c]));
      expect(byVerb.get('get')).toMatchObject({ permission: 'permitted', existence: 'served', effect: 'allow' });
      expect(byVerb.get('logs')).toMatchObject({ permission: 'permitted', existence: 'served' });
      // The server serves pods/exec and RBAC does not grant it: served, and refused.
      expect(byVerb.get('exec')).toMatchObject({ permission: 'denied', existence: 'served' });
      // Not served at all, so not offered in any form.
      expect(byVerb.has('scale')).toBe(false);
      expect(byVerb.get('delete')).toMatchObject({ permission: 'denied', effect: 'confirm' });
    });

    it('answers with the type as null for a type this cluster does not serve', async () => {
      await serveCaps();
      const b = (await caps({ type: 'virtualmachines' })).json();
      expect(b.type).toBeNull();
      expect(b.capabilities).toEqual([]);
    });

    /** A short name is a spelling kubectl accepts, so it is a spelling this accepts. */
    it('finds a type by its short name', async () => {
      await serveCaps();
      expect((await caps({ type: 'po' })).json().type.kind).toBe('Pod');
    });

    /* ----------------------------------------- partial discovery */

    /**
     * The measured case: an unreachable APIService makes `api-resources` omit a group silently,
     * exit 0 and print nothing. Comparing it against `/apis` is the only signal there is, and a
     * silently incomplete list is the anti-goal.
     */
    it('names a group the server advertises that produced no resources', async () => {
      await serveCaps([
        ['api-resources', CATALOGUE],
        ['--raw /apis', JSON.stringify({ groups: [{ name: 'apps' }, { name: 'down.example.com' }] })],
        ['can-i', CAN_I],
      ]);
      const b = (await caps()).json();
      expect(b.missingGroups).toEqual(['down.example.com']);
      expect(b.notes.join(' ')).toContain('down.example.com');
      expect(b.notes.join(' ')).toMatch(/unavailable/);
    });

    /* ----------------------------------------- degrading, not failing */

    it('still answers when one of the three reads fails, and says which', async () => {
      await serveCaps([
        ['api-resources', CATALOGUE],
        ['--raw /apis', APIS],
        ['can-i', 'error: the server rejected the request\n', 1],
      ]);
      const b = (await caps()).json();
      expect(b.types).toHaveLength(2);
      expect(b.permissions.kind).toBe('unknown');
      expect(b.notes.join(' ')).toContain('can-i');
    });

    /** An unreadable permission list is never a yes. */
    it('reports every capability as unknown, not permitted, when RBAC could not be read', async () => {
      await serveCaps([
        ['api-resources', CATALOGUE],
        ['--raw /openapi/v3/api/v1', OPENAPI_CORE],
        ['--raw /apis', APIS],
        ['can-i', 'Unauthorized\n', 1],
      ]);
      const b = (await caps({ type: 'pods' })).json();
      for (const c of b.capabilities) expect(c.permission).toBe('unknown');
    });

    /** GKE, EKS and AKS can decide themselves who may do what, and then RBAC's list says next to nothing. */
    it('does not say no to anybody whose rights the cluster cannot list', async () => {
      const says = 'Warning: the list may be incomplete: webhook authorizer does not support user rule resolution\n';
      await serveCaps([
        ...ANSWERS.filter(([words]) => words !== 'can-i'),
        ['can-i', 'Resources   Non-Resource URLs   Resource Names   Verbs\nselfsubjectreviews.authentication.k8s.io   []   []   [create]\n', 0, says],
      ]);
      const b = (await caps({ type: 'pods' })).json();
      expect([...new Set(b.capabilities.map((c: { permission: string }) => c.permission))]).toEqual(['unknown']);
      expect(b.notes).toEqual([]);
    });

    it('says so when the catalogue itself could not be read, rather than answering with nothing', async () => {
      await serveCaps([
        ['api-resources', 'error: unable to retrieve the list of server APIs\n', 1],
        ['--raw /apis', APIS],
        ['can-i', CAN_I],
      ]);
      const b = (await caps()).json();
      expect(b.types).toEqual([]);
      expect(b.notes.join(' ')).toContain('api-resources');
    });

    it('says once that the sign-in was not accepted, and not what each question ran into', async () => {
      await serveCaps([['api-resources', '', 1], ['--raw /apis', '', 1], ['can-i', '', 1]], { calls: ['/api?refused'] });
      const b = (await caps()).json();
      expect(b.signInRefused).toBe(true);
      expect(b.notes).toEqual(['The cluster did not accept your sign-in']);
    });

    it('says once that nobody is signed in, with what the sign-in program said about it', async () => {
      await serveCaps([['api-resources', '', 1], ['--raw /apis', '', 1], ['can-i', '', 1]], UNSIGNED);
      const b = (await caps()).json();
      expect(b.signInFailure).toBe('Token for my-sso has expired. Please run: aws sso login');
      expect(b.notes).toEqual(['You are not signed in to this cluster']);
    });

    it('reports a subresource as unconfirmed when the schema could not be read', async () => {
      await serveCaps([
        ['api-resources', CATALOGUE],
        ['--raw /openapi/v3', 'error: not found\n', 1],
        ['--raw /apis', APIS],
        ['can-i', CAN_I],
      ]);
      const b = (await caps({ type: 'pods' })).json();
      expect(b.subresources).toBeNull();
      const logs = b.capabilities.find((c: { verb: string }) => c.verb === 'logs');
      expect(logs).toMatchObject({ existence: 'unconfirmed', permission: 'permitted' });
      expect(b.notes.join(' ')).toContain('/openapi/v3/api/v1');
    });

    /* ----------------------------------------- the cache */

    it('reuses the answer, and asks again when told to refresh', async () => {
      await serveCaps();
      expect((await caps()).json().cached).toBe(false);
      const after = (await ranWith()).length;
      expect((await caps()).json().cached).toBe(true);
      expect((await ranWith()).length).toBe(after); // nothing ran
      expect((await caps({ refresh: true })).json().cached).toBe(false);
      expect((await ranWith()).length).toBeGreaterThan(after);
    });

    /**
     * A per-target kubectl can be changed in the preferences window while the app is open, and a
     * different kubectl can report a different catalogue — the aggregated discovery a v1.30 client
     * negotiates is not the one a v1.36 client does. A cached answer is this target's answer only
     * while the same binary would produce it.
     */
    it('asks again when the target resolves to a different kubectl', async () => {
      await serveCaps();
      await caps();
      expect((await caps()).json().cached).toBe(true);
      const second = path.join(dir, 'kubectl-two');
      await fs.copyFile(capsBinary.path, second);
      await fs.chmod(second, 0o755);
      capsBinary = { ...capsBinary, path: second };
      const r = await caps();
      expect(r.statusCode).toBe(200);
      expect(r.json().cached).toBe(false);
      expect(r.json().binary).toBe(second);
    });

    it('caches per namespace, because can-i --list is per namespace', async () => {
      await serveCaps();
      await caps();
      expect((await caps({ namespace: 'kube-system' })).json().cached).toBe(false);
      expect((await caps({ namespace: 'kube-system' })).json().cached).toBe(true);
      const asked = (await ranWith()).filter((e) => e.argv.includes('can-i')).map((e) => e.argv.at(-1));
      expect(asked).toEqual(['default', 'kube-system']);
    });

    /**
     * A command the gate did not call a plain read may have installed a CRD or bound a RoleBinding.
     * The TTL cannot see that; this can, because every such command goes through this service.
     */
    it('drops it after a manifest was applied from the editor, and not after a try', async () => {
      await serveCaps();
      const send = async (action: string) => {
        const url = `/v1/targets/${target.id}/manifest/${action}`;
        const go = (payload: object) => app.inject({ method: 'POST', url, headers: { host: host(), authorization: `Bearer ${token}` }, payload });
        const body = { text: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n  resourceVersion: "1"\n' };
        expect((await go({ ...body, approval: approvalToken((await go(body)).json().approve, token) })).statusCode).toBe(200);
      };
      for (const [action, cached] of [['dry-run', true], ['apply', false], ['replace-dry-run', true], ['replace', false]] as const) {
        await caps();
        await send(action);
        expect([action, (await caps()).json().cached]).toEqual([action, cached]);
      }
    });

    it('drops the cached answer after a command the gate did not call a read', async () => {
      await serveCaps();
      await caps();
      expect((await caps()).json().cached).toBe(true);
      // A read changes nothing.
      expect((await post({ text: 'kubectl get pods' })).statusCode).toBe(200);
      expect((await caps()).json().cached).toBe(true);
      // A write does. It is refused without an approval, and the refusal is enough: what matters
      // is that a command needing confirmation, once it HAS run, drops the answer -- so run one.
      const argv = (await post({ text: 'kubectl delete pod web-1' })).json().argv;
      const r = await post({
        text: 'kubectl delete pod web-1',
        approval: yesTo(argv, token),
      });
      expect(r.statusCode).toBe(200);
      expect((await caps()).json().cached).toBe(false);
    });

    /* ----------------------------------------- refusals */

    it('refuses a namespace that is not a namespace, before running anything', async () => {
      await serveCaps();
      for (const bad of ['Default', '-x', 'a/b', '', 'x'.repeat(70), '--token=abc']) {
        const r = await caps({ namespace: bad });
        expect(r.statusCode).toBe(400);
        expect(r.json().error).toBe('bad-namespace');
      }
      expect(await ranWith()).toEqual([]);
    });

    it('answers 404 for a target the kubeconfig does not offer', async () => {
      await serveCaps();
      expect((await caps({}, 'nope')).statusCode).toBe(404);
    });

    it('answers 503 naming the unmet pin when there is no kubectl to ask with', async () => {
      await serve({
        binaryFor: () => ({
          choice: { kind: 'version', version: 'v1.34.13' },
          unmet: 'version-not-installed',
          reason: 'this target is pinned to kubectl v1.34.13, which is not installed',
        }),
      });
      const r = await caps();
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({ error: 'no-kubectl', unmet: 'version-not-installed' });
    });

    it('answers 401 without the bearer, like every other route', async () => {
      await serveCaps();
      const r = await app.inject({
        method: 'POST', url: `/v1/targets/${target.id}/capabilities`, headers: { host: host() },
      });
      expect(r.statusCode).toBe(401);
    });

    /** Discovery is four reads. It must not write, install or change a thing. */
    it('writes nothing and installs nothing', async () => {
      await serveCaps();
      await caps({ type: 'pods' }); // warm-up, so the files a run creates already exist
      const before = (await fs.readdir(dir)).sort();
      await caps({ type: 'pods', refresh: true });
      expect((await fs.readdir(dir)).sort()).toEqual(before);
    });
  });

  it('puts the selection on the receipt, so a run says which kubectl and why that one', async () => {
    await serve();
    const res = await post({ text: 'kubectl get pods' });
    expect(res.statusCode).toBe(200);
    expect(res.json().selection).toEqual({
      choice: { kind: 'latest' }, binary: res.json().binary, reason: 'the only kubectl in this test',
    });
  });

  it('runs an allowed command and answers with the receipt', async () => {
    await serve();
    const res = await post({ text: 'kubectl get pods -n {{ns}}', vars: { ns: 'prod' } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Receipt;
    expect(body.command).toBe('kubectl get pods -n prod');
    expect(body.argv.slice(-3)).toEqual(['pods', '-n', 'prod']);
    expect(body.exitCode).toBe(0);
    expect(body.display.stdout).toContain('web-1');
  });

  it('says what the output is, for the page that has to draw it', async () => {
    await serve();
    expect((await post({ text: 'kubectl get pods -n shop' })).json().shape).toEqual({ format: 'table', kind: 'pods', namespace: 'shop', watch: true });
    // Neither of these with -w behind it would do the same.
    expect((await post({ text: 'kubectl get pods,svc' })).json().shape).toEqual({ format: 'table' });
    if (process.platform !== 'win32') expect((await post({ text: 'kubectl get pods | head -5' })).json().shape).toEqual({ format: 'table', kind: 'pods' });
    expect((await post({ text: 'kubectl get pods -o yaml' })).json().shape).toEqual({ format: 'yaml' });
    expect((await post({ text: 'kubectl logs web' })).json().shape).toEqual({ format: 'log' });
    expect((await post({ text: 'kubectl describe pod web -n shop' })).json().shape).toEqual({ format: 'text', one: { kind: 'pod', name: 'web', namespace: 'shop' } });
    expect((await post({ text: 'kubectl describe pods' })).json().shape).toBeUndefined();
  });

  it('leaves what describe says about an ordinary object as it is, also behind a pipe', async () => {
    const said = 'Name:  web\nContainers:\n  app:\n    Image:  busybox:1.36\n';
    await serve();
    await fakeKubectl({ stdout: said });
    const whole = (await post({ text: 'kubectl describe pod web' })).json();
    expect([whole.stdout, whole.redaction.stdout.redacted]).toEqual([said, []]);
    if (process.platform === 'win32') return; // no grep there
    const some = (await post({ text: 'kubectl describe pod web | grep Image' })).json();
    expect([some.stdout, some.redaction.stdout.redacted]).toEqual(['    Image:  busybox:1.36\n', []]);
  });

  it('says that there is no such command, and which one was probably meant', async () => {
    await serve();
    for (const [typed, meant] of [
      ['lst pods', 'get'], ['list pods', 'get'], ['ls', 'get'], ['gte pods', 'get'], ['desribe pod web', 'describe'],
      ['remove pod web', 'delete'], ['rm pod web', 'delete'], ['aply -f -', 'apply'],
    ] as const) {
      const r = await post({ text: `kubectl ${typed}`, ...(typed.endsWith('-f -') && { manifest: 'kind: Pod' }) });
      expect([typed, r.statusCode, r.json().error]).toEqual([typed, 400, 'bad-command']);
      expect(r.json().reason).toBe(`kubectl has no command "${typed.split(' ')[0]}", and there is no plugin of that name here. Did you mean "${meant}"?`);
    }
    expect((await post({ text: 'kubectl zzyzx' })).json().reason).toBe('kubectl has no command "zzyzx", and there is no plugin of that name here.');
    expect(await ranWith()).toEqual([]);
  });

  it('asks about a plugin that is there, under every name kubectl would find it by', async () => {
    const bin = path.join(dir, 'plugins');
    await fs.mkdir(bin);
    for (const name of ['kubectl-neat', 'kubectl-view_secret', 'kubectl-who-can']) await fs.writeFile(path.join(bin, name), '', { mode: 0o755 });
    await serve({ resolvedPath: () => ({ ...resolved, path: [...resolved.path, 'not/absolute', path.join(dir, 'gone'), bin] }) });
    for (const text of ['kubectl neat', 'kubectl view-secret db', 'kubectl who can get pods']) {
      const r = await post({ text });
      expect([text, r.statusCode, r.json().reason]).toEqual([text, 409, expect.stringMatching(/would run the plugin/)]);
    }
  });

  it('runs a command typed without kubectl, and records it with', async () => {
    await serve();
    const res = await post({ text: '$ k get pods' });
    expect([res.statusCode, res.json().command]).toEqual([200, 'kubectl get pods']);
  });

  /** It used to reach kubectl as the namespace `{{ns}}`, and the error was about DNS labels. */
  it('refuses a variable nobody filled in, and names it', async () => {
    await serve();
    const res = await post({ text: 'kubectl get pods {{pod}} -n {{ns}}', vars: { pod: 'web' } });
    expect([res.statusCode, res.json().error, res.json().names]).toEqual([400, 'unfilled', ['ns']]);
    expect(res.json().reason).toMatch(/\{\{ns\}\}/);
    expect(execCalls).toHaveLength(0);
  });

  /** The dialog said the context's own namespace for every command, whatever the command said. */
  it('names the namespace the command will really act in', async () => {
    await serve();
    const where = async (text: string, vars = {}): Promise<unknown> => {
      const { namespaces, from } = (await post({ text, vars })).json().where;
      return [namespaces, from];
    };
    expect(await where('kubectl delete pod web -n kube-system')).toEqual([['kube-system'], 'command']);
    expect(await where('kubectl delete pod web -n {{ns}}', { ns: 'shop' })).toEqual([['shop'], 'command']);
    expect(await where('kubectl delete pods --all -A')).toEqual([[], 'everywhere']);
    expect(await where('kubectl delete pod web')).toEqual([[target.namespace], 'context']);
    // A path says it itself, and one without a namespace is about all of them.
    expect(await where('kubectl get --raw /api/v1/namespaces/shop/secrets')).toEqual([['shop'], 'command']);
    expect(await where('kubectl get --raw=/api/v1/namespaces/shop/secrets/db?x=/namespaces/no')).toEqual([['shop'], 'command']);
    expect(await where('kubectl get --raw /api/v1/secrets -n shop')).toEqual([[], 'everywhere']);
  });

  it('says that there is no cluster, and not which one of none', async () => {
    await serve({ targets: () => Promise.resolve([]) });
    const res = await post({ text: 'kubectl get pods' });
    expect(res.json()).toEqual({ error: 'target-required', reason: 'there is no cluster to run this on: add a kubeconfig first' });
  });

  it('answers 409 for a verb needing confirmation and no approval, naming the argv to approve', async () => {
    await serve();
    const res = await post({ text: 'kubectl delete ns prod' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'confirmation-required', argv: ['delete', 'ns', 'prod'] });
    expect(res.json().reason).toMatch(/change cluster state/);
    expect(res.json().where).toEqual({
      targetId: target.id, context: target.context, server: target.server, namespaces: [target.namespace], from: 'context',
    });
    // The approval itself is never handed out: the holder of the launch token computes it.
    expect(JSON.stringify(res.json())).not.toContain(yesTo(['delete', 'ns', 'prod'], token));
    expect(execCalls).toHaveLength(0);
  });

  it('says it is about showing something only when that is all there is to ask', async () => {
    await serve();
    for (const [text, act] of [
      ['get secret db', 'look'], ['describe secret db', 'look'], ['get --raw /api/v1/secrets', 'look'], ['delete ns prod', 'delete'], ['delete ns prod --brand-new', 'delete'],
      // Nobody knows what the flag does, and the address gets to hear of it.
      ['get pods --brand-new', undefined], ['get secret db --brand-new', undefined], ['get -f https://example.test/x.yaml', undefined],
    ] as const) {
      const r = await post({ text: 'kubectl ' + text });
      expect([text, r.statusCode, r.json().act]).toEqual([text, 409, act]);
    }
  });

  /** The question names a cluster and its address. A yes to it was good for any other one too. */
  it.each([
    ['another address behind the same name', { server: 'https://other.invalid' }],
    ['another cluster', { id: 'staging', context: 'staging-ctx' }],
    ['another namespace that the cluster starts in', { namespace: 'kube-system' }],
  ])('does not take a yes along to %s', async (_, changed) => {
    let now = target;
    await serve({ targets: () => [now] });
    const text = 'kubectl delete pod web';
    const approval = approvalToken((await post({ text })).json().approve, token);
    now = { ...target, ...changed };
    const r = await post({ text, approval });
    expect([r.statusCode, r.json().where]).toEqual([409, expect.objectContaining({ targetId: now.id, server: now.server, namespaces: [now.namespace] })]);
    expect(await ranWith()).toEqual([]);
    now = target;
    expect((await post({ text, approval })).statusCode).toBe(200);
  });

  it('does not take a yes along to another manifest', async () => {
    await serve();
    const [one, other] = ['first', 'second'].map((name) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n`);
    const text = 'kubectl apply -f -';
    const approval = approvalToken((await post({ text, manifest: one })).json().approve, token);
    const r = await post({ text, manifest: other, approval });
    expect([r.statusCode, r.json().where.objects.map((o: { name: string }) => o.name)]).toEqual([409, ['second']]);
    expect(await ranWith()).toEqual([]);
    expect((await post({ text, manifest: one, approval })).statusCode).toBe(200);
  });

  it('runs after a matching approval token', async () => {
    await serve();
    const res = await post({ text: 'kubectl delete ns prod', approval: yesTo(['delete', 'ns', 'prod'], token) });
    expect(res.statusCode).toBe(200);
    expect(res.json().exitCode).toBe(0);
  });

  /**
   * A read that takes thirty seconds has gone wrong. A delete that does has met a finalizer or a
   * grace period, which is an ordinary Tuesday, and killing kubectl there reports a failure for a
   * change the cluster is still making.
   */
  it('gives a command that changes something longer than a read', async () => {
    let binary!: Binary;
    await serve({
      binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }), timeoutMs: 1000, changeTimeoutMs: 60_000,
    });
    binary = await fakeKubectl({ sleepMs: 2500, stdout: 'done\n' });
    const [read, change] = await Promise.all([
      post({ text: 'kubectl get pods' }),
      post({ text: 'kubectl delete ns prod', approval: yesTo(['delete', 'ns', 'prod'], token) }),
    ]);
    expect(read.json().timedOut).toBe(true);
    expect([change.json().timedOut, change.json().exitCode]).toEqual([false, 0]);
    expect(change.json().argv).toContain('--request-timeout=60s');
  }, 20_000);

  it('stops a run by the id its caller gave it', async () => {
    let binary!: Binary;
    await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }), timeoutMs: 60_000 });
    binary = await fakeKubectl({ sleepMs: 600_000, stdout: 'never' });
    const runId = crypto.randomUUID();
    const running = post({ text: 'kubectl get pods', runId });
    const cancel = (id: string) => app.inject({
      method: 'POST', url: `/v1/run/${id}/cancel`, headers: { host: host(), authorization: `Bearer ${token}` },
    });
    for (let i = 0; i < 100 && (await ranWith()).length === 0; i++) await new Promise((r) => { setTimeout(r, 30); });
    expect((await cancel(runId)).statusCode).toBe(200);
    expect((await running).json()).toMatchObject({ cancelled: true, timedOut: false });
    // Gone once it has ended: an id is good for one run.
    expect((await cancel(runId)).statusCode).toBe(404);
  }, 20_000);

  it('refuses a run id that is not one, or that is already in use', async () => {
    let binary!: Binary;
    await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }), timeoutMs: 60_000 });
    expect((await post({ text: 'kubectl get pods', runId: '../x' })).statusCode).toBe(400);
    binary = await fakeKubectl({ sleepMs: 1500, stdout: 'x' });
    const runId = crypto.randomUUID();
    const both = await Promise.all([post({ text: 'kubectl get pods', runId }), post({ text: 'kubectl get pods', runId })]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  }, 20_000);

  /** Closing the window must not leave a kubectl running, nor wait ten minutes for one. */
  it('ends what is running when the service closes', async () => {
    let binary!: Binary;
    await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }), timeoutMs: 60_000 });
    binary = await fakeKubectl({ sleepMs: 600_000, stdout: 'never' });
    const running = post({ text: 'kubectl get pods' }).catch(() => undefined);
    for (let i = 0; i < 100 && (await ranWith()).length === 0; i++) await new Promise((r) => { setTimeout(r, 30); });
    const pid = (await ranWith())[0]!.pid;
    const started = Date.now();
    await app.close();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(isRunning(pid)).toBe(false);
    await running;
  }, 20_000);

  it('resolves the caller’s relative file paths against the cwd it sends', async () => {
    await serve();
    // `diff -f` is the one file-flag command that runs without confirmation, so the whole path
    // from request to argv is visible in one 200.
    const res = await post({ text: 'kubectl diff -f ./deploy.yaml', cwd: '/work/app' });
    expect(res.statusCode).toBe(200);
    expect(res.json().argv).toContain('/work/app/deploy.yaml');
    expect(res.json().argv).not.toContain('./deploy.yaml');
    // The text the user typed is kept verbatim; the argv is what ran.
    expect(res.json().command).toBe('kubectl diff -f /work/app/deploy.yaml');
    expect(res.json().display.command).toBe('kubectl diff -f ./deploy.yaml');
  });

  it('refuses a relative file path from a caller that sends no cwd, and says why', async () => {
    await serve();
    const res = await post({ text: 'kubectl diff -f ./deploy.yaml' });
    expect(res.statusCode).toBe(403);
    expect(res.json().reason).toMatch(/absolute path/);
    expect(res.json().reason).toMatch(/working directory/);
    expect(execCalls).toHaveLength(0);
    // An absolute one from the same caller runs: this refuses a spelling, not a feature.
    expect((await post({ text: 'kubectl diff -f /work/app/deploy.yaml' })).statusCode).toBe(200);
  });

  it('resolves a local path that no file flag names, and refuses it when it cannot', async () => {
    await serve();
    // `cp`'s entire purpose is local paths, and it resolved against the SERVICE's directory.
    const res = await post({ text: 'kubectl cp ./local pod:/remote', cwd: '/work/app' });
    expect(res.statusCode).toBe(409);
    expect(res.json().argv).toEqual(['cp', '/work/app/local', 'pod:/remote']);
    // The page has no folder to stand in, but the home folder is the same for everybody here.
    const home = await post({ text: 'kubectl cp pod:/tmp/a ~/Downloads/a' });
    expect([home.statusCode, home.json().argv]).toEqual([409, ['cp', 'pod:/tmp/a', path.join(os.homedir(), 'Downloads/a')]]);
    // Bare `kubectl kustomize` renders the directory the process stands in, so the caller's is
    // spliced in where kubectl would have defaulted to its own.
    const bare = await post({ text: 'kubectl kustomize', cwd: '/work/app' });
    expect(bare.statusCode).toBe(200);
    expect(bare.json().argv).toContain('/work/app');
    // And with no cwd to resolve against, each is refused rather than pointed somewhere else.
    for (const text of ['kubectl cp ./local pod:/remote', 'kubectl kustomize', 'kubectl kustomize ./overlay']) {
      const no = await post({ text });
      expect([text, no.statusCode]).toEqual([text, 403]);
      expect([text, no.json().reason]).toEqual([text, expect.stringContaining('absolute path')]);
    }
  });


  it('refuses a cwd that is not an absolute path rather than resolving against something else', async () => {
    await serve();
    for (const cwd of ['work/app', './work', '', 42, null]) {
      const res = await post({ text: 'kubectl diff -f ./deploy.yaml', cwd });
      expect([JSON.stringify(cwd), res.statusCode, res.json().reason])
        .toEqual([JSON.stringify(cwd), 400, CWD_REFUSAL]);
    }
    expect(execCalls).toHaveLength(0);
  });


  it('binds the approval to the RESOLVED words, which are the ones a person is shown', async () => {
    await serve();
    // The 409's argv carries the absolute path, so the dialog names a file the reader can
    // identify — and an approval computed over what was TYPED does not match it.
    const res = await post({ text: 'kubectl apply -f ./deploy.yaml', cwd: '/work/app' });
    expect(res.statusCode).toBe(409);
    expect(res.json().argv).toEqual(['apply', '-f', '/work/app/deploy.yaml']);
    const stale = await post({
      text: 'kubectl apply -f ./deploy.yaml',
      cwd: '/work/app',
      approval: yesTo(['apply', '-f', './deploy.yaml'], token),
    });
    expect(stale.statusCode).toBe(409);
    const good = await post({
      text: 'kubectl apply -f ./deploy.yaml',
      cwd: '/work/app',
      approval: yesTo(['apply', '-f', '/work/app/deploy.yaml'], token),
    });
    expect(good.statusCode).toBe(200);
  });

  it('answers 403 for a denied flag and does not spawn anything', async () => {
    await serve();
    const res = await post({ text: 'kubectl get pods --token abc' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'rejected' });
    expect(execCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  });

  it('classifies after interpolation, not before', async () => {
    await serve();
    // The template looks like a read; the variable makes it a delete.
    const res = await post({ text: 'kubectl {{action}} ns prod', vars: { action: 'delete' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'interpolation' });
    expect(execCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  });

  it('answers 400 for a body that is not a kubectl command', async () => {
    await serve();
    for (const payload of [{}, { text: '' }, { text: 42 }, { text: 'ls -la' }, { text: "kubectl get 'pods" }, { text: 'kubectl get pods', vars: { n: 1 } }]) {
      const res = await post(payload);
      expect([JSON.stringify(payload), res.statusCode]).toEqual([JSON.stringify(payload), 400]);
    }
    expect(execCalls).toHaveLength(0);
  });

  it('answers 404 when the named target is not one of the kubeconfig’s', async () => {
    await serve();
    const res = await post({ text: 'kubectl get pods', targetId: 'nope' });
    expect(res.statusCode).toBe(404);
    expect(execCalls).toHaveLength(0);
  });

  it('answers 400 rather than guessing when several targets exist and none was named', async () => {
    await serve({ targets: () => [target, { ...target, id: 'staging' }] });
    expect((await post({ text: 'kubectl get pods' })).statusCode).toBe(400);
    expect((await post({ text: 'kubectl get pods', targetId: 'staging' })).statusCode).toBe(200);
  });

  it('answers 503 when the service was started without the ability to run', async () => {
    const tokenPath = path.join(dir, 'token');
    token = await issueToken(tokenPath);
    app = createService({ tokenPath, bindHost: '127.0.0.1' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    expect((await post({ text: 'kubectl get pods' })).statusCode).toBe(503);
  });

  it('still answers 401 without the bearer token', async () => {
    await serve();
    expect((await post({ text: 'kubectl get pods' }, 'wrong')).statusCode).toBe(401);
    expect(execCalls).toHaveLength(0);
  });

  it('bounds the run with its own timeout, never a caller’s larger one', async () => {
    await serve({ timeoutMs: 2000 });
    const res = await post({ text: 'kubectl get pods', timeoutMs: 600_000 });
    expect(res.statusCode).toBe(200);
    expect(res.json().argv).toContain('--request-timeout=2s');
  });

  /* ------------------------------------------------- the manifest editor's schema pipeline */

  describe('POST /v1/manifest, against a cluster', () => {
    /** `/openapi/v3`, as the server writes it: group-versions, bare groups and an OIDC document. */
    const INDEX = JSON.stringify({
      paths: {
        'api/v1': { serverRelativeURL: '/openapi/v3/api/v1?hash=AAAA1111' },
        apis: { serverRelativeURL: '/openapi/v3/apis?hash=BBBB' },
        'apis/apps': { serverRelativeURL: '/openapi/v3/apis/apps?hash=CCCC' },
        'apis/apps/v1': { serverRelativeURL: '/openapi/v3/apis/apps/v1?hash=DDDD2222' },
      },
    });

    /** The real shapes: `allOf`-wrapped `$ref`, an array-valued group-version-kind, an enum. */
    const coreDoc = (configMapData: boolean) => JSON.stringify({
      components: {
        schemas: {
          'io.k8s.api.core.v1.ConfigMap': {
            type: 'object',
            properties: {
              apiVersion: { type: 'string' },
              kind: { type: 'string' },
              metadata: { allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
              ...(configMapData && { data: { type: 'object', additionalProperties: { type: 'string' } } }),
              immutable: { type: 'boolean' },
            },
            'x-kubernetes-group-version-kind': [{ group: '', kind: 'ConfigMap', version: 'v1' }],
          },
          'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta': {
            type: 'object',
            properties: { name: { type: 'string' }, namespace: { type: 'string' } },
          },
        },
      },
    });

    const APPS_DOC = JSON.stringify({
      components: {
        schemas: {
          'io.k8s.api.apps.v1.Deployment': {
            type: 'object',
            properties: {
              apiVersion: { type: 'string' },
              kind: { type: 'string' },
              spec: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.apps.v1.DeploymentSpec' }] },
            },
            'x-kubernetes-group-version-kind': [{ group: 'apps', kind: 'Deployment', version: 'v1' }],
          },
          'io.k8s.api.apps.v1.DeploymentSpec': {
            type: 'object',
            required: ['selector'],
            properties: { replicas: { type: 'integer', format: 'int32' } },
          },
        },
      },
    });

    const answers = (core = coreDoc(true)): [string, string, number?][] => [
      ['--raw /openapi/v3/apis/apps/v1', APPS_DOC],
      ['--raw /openapi/v3/api/v1', core],
      ['--raw /openapi/v3', INDEX],
    ];

    let schemaBinary!: Binary;
    const serveSchemas = async (list = answers(), plan: Plan = {}): Promise<void> => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary: schemaBinary, reason: 'r' }) });
      schemaBinary = await fakeKubectl({ answers: list, stdout: '', ...plan });
    };

    const manifest = (payload: unknown) => app.inject({
      method: 'POST',
      url: '/v1/manifest',
      headers: { host: host(), authorization: `Bearer ${token}` },
      payload: payload as object,
    });

    const CONFIGMAP = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\ndata:\n  a: "1"\n';

    it('fetches the index and the one group-version the manifest names, and nothing else', async () => {
      await serveSchemas();
      const r = await manifest({ text: CONFIGMAP, targetId: target.id });
      expect(r.statusCode).toBe(200);
      expect(r.json().documents[0]).toMatchObject({ kind: 'ConfigMap', status: 'cluster' });
      expect(r.json().local).toBe(false);
      const raws = (await ranWith())
        .map((e) => e.argv[e.argv.indexOf('--raw') + 1])
        .filter((a): a is string => a !== undefined);
      expect(raws).toEqual(['/openapi/v3', '/openapi/v3/api/v1']);
      // apps/v1 is in the index and was NOT fetched: 694 KiB nobody asked for.
      expect(raws).not.toContain('/openapi/v3/apis/apps/v1');
    });

    it('builds the path itself and never sends the server\'s hash in the request', async () => {
      await serveSchemas();
      await manifest({ text: CONFIGMAP, targetId: target.id });
      // A `?hash=` on the request invites a layer in between to answer 304 with an empty body,
      // which is measurably what a warm discovery cache does. The hash is a cache KEY here.
      for (const e of await ranWith()) expect(e.argv.join(' ')).not.toContain('hash=');
    });

    /**
     * One `kubectl proxy` for the whole pass, not one per document. A session costs a process
     * startup and, on a context with a credential plugin, one helper invocation -- which is the
     * difference between a feature people use and one they turn off. The proxy child does not
     * log its argv, so the evidence is that every read in the pass was pointed at the same port.
     */
    it('runs the index fetch and the schema fetch on one proxy session', async () => {
      await serveSchemas();
      await manifest({
        text: `${CONFIGMAP}---\napiVersion: apps/v1\nkind: Deployment\nspec:\n  selector: {}\n`,
        targetId: target.id,
      });
      const ran = await ranWith();
      expect(ran.length).toBe(3); // the index, api/v1, apis/apps/v1
      expect(new Set(ran.map((e) => /server:\s*(\S+)/.exec(e.kubeconfig)?.[1])).size).toBe(1);
    });

    it('reuses a cached schema set rather than fetching the document again', async () => {
      await serveSchemas();
      await manifest({ text: CONFIGMAP, targetId: target.id });
      const first = (await ranWith()).length;
      await manifest({ text: CONFIGMAP, targetId: target.id });
      expect((await ranWith()).length).toBe(first);
    });

    it('fetches a second group-version only when a document names it', async () => {
      await serveSchemas();
      await manifest({ text: CONFIGMAP, targetId: target.id });
      const r = await manifest({
        text: `${CONFIGMAP}---\napiVersion: apps/v1\nkind: Deployment\nspec:\n  replicas: 2\n  selector: {}\n`,
        targetId: target.id,
      });
      expect(r.json().documents.map((d: { status: string }) => d.status)).toEqual(['cluster', 'cluster']);
      const raws = (await ranWith()).map((e) => e.argv[e.argv.indexOf('--raw') + 1]);
      expect(raws.filter((a) => a === '/openapi/v3/apis/apps/v1')).toHaveLength(1);
    });

    it('checks a manifest against the cluster\'s own schema and finds what is wrong with it', async () => {
      await serveSchemas();
      const r = await manifest({
        text: 'apiVersion: apps/v1\nkind: Deployment\nspec:\n  replicas: two\n',
        targetId: target.id,
      });
      const said = r.json().diagnostics.map((d: { message: string }) => d.message);
      expect(said).toContain('spec.replicas is an integer in the apps/v1 schema for Deployment, and this is a string');
      expect(said).toContain('spec requires selector, which is not set');
    });

    it('completes a key from the cluster\'s own schema', async () => {
      await serveSchemas();
      const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  ';
      const b = (await manifest({ text, offset: text.length, targetId: target.id })).json();
      expect(b.completion.items.map((i: { label: string }) => i.label)).toEqual(['name', 'namespace']);
      expect(b.completion.status).toBe('cluster');
    });

    it('offers the group-versions the index listed for apiVersion', async () => {
      await serveSchemas();
      const text = 'apiVersion: v1\nkind: ConfigMap\n';
      await manifest({ text, targetId: target.id });
      const b = (await manifest({ text: 'apiVersion: ', offset: 12, targetId: target.id })).json();
      expect(b.completion.items.map((i: { label: string }) => i.label)).toEqual(['apps/v1', 'v1']);
    });

    it('offers the namespaces the caller already read, marked live, and never reads them itself', async () => {
      await serveSchemas();
      const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  namespace: ';
      const before = (await ranWith()).length;
      const b = (await manifest({
        text, offset: text.length, targetId: target.id, namespaces: ['default', 'kube-system'],
      })).json();
      expect(b.completion.items.map((i: { label: string; source: string }) => [i.label, i.source]))
        .toEqual([['default', 'live'], ['kube-system', 'live']]);
      // Two documents at most, and not one `get namespaces`: a completion must not read the
      // cluster on a keystroke.
      for (const e of (await ranWith()).slice(before)) expect(e.argv.join(' ')).toContain('--raw');
    });

    it('says the cluster serves no such group-version rather than asking for one', async () => {
      await serveSchemas();
      const r = await manifest({ text: 'apiVersion: nope.io/v1\nkind: Thing\n', targetId: target.id });
      expect(r.json().documents[0].status).toBe('no-schema');
      expect(r.json().notes.join(' ')).toContain('no API group-version called nope.io/v1');
      const raws = (await ranWith()).map((e) => e.argv[e.argv.indexOf('--raw') + 1]);
      expect(raws).toEqual(['/openapi/v3']);
    });

    /**
     * A GROUP-VERSION TYPED BY A HUMAN MUST NOT WALK OUT OF `/openapi/v3/`.
     *
     * The gate allows that whole subtree, so `apiVersion: foo/../..` would be allowed by the gate
     * and resolved by the server somewhere else entirely. Three fences stand in the way and this
     * asserts the outcome of all three: no request at all.
     */
    it('refuses an apiVersion that would escape the allowed prefix', async () => {
      await serveSchemas();
      for (const bad of ['foo/../..', '../v1', 'apps/../../api/v1/namespaces/kube-system/secrets',
        'a//v1', '%2e%2e/v1', 'APPS/v1']) {
        const before = (await ranWith()).length;
        const r = await manifest({ text: `apiVersion: ${bad}\nkind: Thing\n`, targetId: target.id });
        expect([bad, r.statusCode]).toEqual([bad, 200]);
        // Only the index may have been fetched; nothing carrying the typed text was requested.
        const asked = (await ranWith()).slice(before)
          .map((e) => e.argv[e.argv.indexOf('--raw') + 1]);
        expect([bad, asked.filter((a) => a !== '/openapi/v3')]).toEqual([bad, []]);
      }
    });

    /**
     * THE SAME TRAP THE CAPABILITY WORK HIT, ONE LEVEL UP: the route must parse the bytes kubectl
     * wrote, not the retained copy.
     *
     * Measured on the real `/openapi/v3/api/v1` (1591579 bytes, 251 schemas): the retained copy
     * loses `data` from ConfigMap and `data` and `stringData` from Secret, and reduces three
     * group-version-kinds to a bare kind. Nothing crashes. `data:` on a ConfigMap -- the only
     * field anybody writes on one -- is simply reported as a field the cluster does not have.
     */
    it('parses what kubectl wrote, not the copy the redactor reduced', async () => {
      const whole = coreDoc(true);
      // The premise, asserted rather than assumed.
      const reduced = redactText(whole, { literals: [], secretContext: false });
      expect(reduced.redacted).toContain('data');
      expect(parseSchemaSet(reduced.text)!.schemas.get('io.k8s.api.core.v1.ConfigMap')!.properties.has('data'))
        .toBe(false);

      await serveSchemas(answers(whole));
      const r = await manifest({ text: CONFIGMAP, targetId: target.id });
      expect(r.json().diagnostics).toEqual([]);

      // And the shape of the failure, so the test says what it is protecting against: reading the
      // reduced copy reports the one field a ConfigMap is made of as a field that does not exist.
      await serveSchemas(answers(coreDoc(false)));
      const without = await manifest({ text: CONFIGMAP, targetId: target.id, refresh: true });
      expect(without.json().diagnostics.map((d: { message: string }) => d.message))
        .toEqual(['the v1 schema for ConfigMap describes no field data']);
    });

    it('answers 404 for a target the kubeconfig does not offer', async () => {
      await serveSchemas();
      expect((await manifest({ text: CONFIGMAP, targetId: 'nope' })).statusCode).toBe(404);
    });

    /* ----------------------------------------------- hover */

    describe('hover', () => {
      it('describes the field under a position, in the server\'s own prose', async () => {
        await serveSchemas();
        const text = 'apiVersion: v1\nkind: ConfigMap\nimmutable: true\n';
        const b = (await manifest({ text, hoverOffset: text.indexOf('immutable') + 2, targetId: target.id })).json();
        expect(b.hover).toMatchObject({ path: 'immutable', type: 'boolean', status: 'cluster' });
        expect(text.slice(b.hover.start, b.hover.end)).toBe('immutable');
      });

      it('is asked for separately from completion, and neither forces the other', async () => {
        await serveSchemas();
        const text = 'apiVersion: v1\nkind: ConfigMap\nimmutable: true\n';
        expect((await manifest({ text, targetId: target.id })).json().hover).toBeUndefined();
        const both = (await manifest({
          text, offset: text.length, hoverOffset: text.indexOf('immutable') + 2, targetId: target.id,
        })).json();
        expect(both.hover.path).toBe('immutable');
        expect(both.completion).toBeDefined();
      });

      it('answers null where there is nothing to say, rather than leaving the field out', async () => {
        await serveSchemas();
        // `null` and an absent key are different answers, and the page renders them differently.
        const b = (await manifest({ text: '\n', hoverOffset: 0, targetId: target.id })).json();
        expect(b.hover).toBe(null);
      });

      it('refuses a hover position that is not one', async () => {
        await serveSchemas();
        for (const bad of [-1, 1.5, 'x', null]) {
          expect([bad, (await manifest({ text: CONFIGMAP, hoverOffset: bad })).statusCode]).toEqual([bad, 400]);
        }
      });
    });

    /* ----------------------------------------------- the general live tier */

    /**
     * The live tier the design asked for and the last pass did not build: not namespaces alone but
     * every field the schema says refers to a cluster object.
     *
     * The cost it was called off for was a cluster read per keystroke. What is built instead reads
     * when MONACO ASKS -- a completion request, not a key press -- and caches per target,
     * namespace and kind, with the same invalidation capability discovery already has. These tests
     * are mostly about the reads that do NOT happen.
     */
    describe('the live value tier', () => {
      const ENV_POD = [
        'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: web', '  namespace: shop',
        'spec:', '  containers:', '  - name: c', '    env:', '    - name: E', '      valueFrom:',
        '        configMapKeyRef:', '          name: ',
      ].join('\n');

      /** The reference chain, spelled as the API server spells it: `allOf`-wrapped refs throughout. */
      const LIVE_CORE = JSON.stringify({
        components: {
          schemas: {
            'io.k8s.api.core.v1.Pod': {
              type: 'object',
              properties: {
                apiVersion: { type: 'string' },
                kind: { type: 'string' },
                metadata: { allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
                spec: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.PodSpec' }] },
              },
              'x-kubernetes-group-version-kind': [{ group: '', kind: 'Pod', version: 'v1' }],
            },
            'io.k8s.api.core.v1.PodSpec': {
              type: 'object',
              properties: {
                containers: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.Container' }] } },
                volumes: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.Volume' }] } },
                hostNetwork: { type: 'boolean' },
              },
            },
            'io.k8s.api.core.v1.Container': {
              type: 'object',
              properties: {
                name: { type: 'string' },
                env: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.EnvVar' }] } },
              },
            },
            'io.k8s.api.core.v1.EnvVar': {
              type: 'object',
              properties: {
                name: { type: 'string' },
                valueFrom: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.EnvVarSource' }] },
              },
            },
            'io.k8s.api.core.v1.EnvVarSource': {
              type: 'object',
              properties: {
                configMapKeyRef: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.ConfigMapKeySelector' }] },
              },
            },
            'io.k8s.api.core.v1.ConfigMapKeySelector': {
              type: 'object',
              properties: { key: { type: 'string' }, name: { type: 'string' } },
            },
            'io.k8s.api.core.v1.Volume': {
              type: 'object',
              properties: {
                name: { type: 'string' },
                secret: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.SecretVolumeSource' }] },
              },
            },
            'io.k8s.api.core.v1.SecretVolumeSource': {
              type: 'object',
              properties: { secretName: { type: 'string' } },
            },
            'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta': {
              type: 'object',
              properties: { name: { type: 'string' }, namespace: { type: 'string' } },
            },
          },
        },
      });

      const LIVE_CATALOGUE = JSON.stringify({
        kind: 'APIResourceList',
        resources: [
          {
            name: 'configmaps', singularName: 'configmap', namespaced: true, version: 'v1',
            kind: 'ConfigMap', verbs: ['get', 'list', 'create', 'delete'], shortNames: ['cm'],
          },
          {
            name: 'secrets', singularName: 'secret', namespaced: true, version: 'v1',
            kind: 'Secret', verbs: ['get', 'list', 'create', 'delete'],
          },
          { name: 'pods', singularName: 'pod', namespaced: true, version: 'v1', kind: 'Pod', verbs: ['get', 'list'] },
        ],
      });
      const LIVE_APIS = JSON.stringify({ kind: 'APIGroupList', groups: [{ name: 'apps' }] });
      const ADMIN = 'Resources   Non-Resource URLs   Resource Names   Verbs\n'
        + '*.*         []                  []               [*]\n';
      /** A Role that may read Pods and nothing else: no ConfigMap list, so none are offered. */
      const SCOPED = 'Resources   Non-Resource URLs   Resource Names   Verbs\n'
        + 'pods        []                  []               [get list]\n';

      /** Discovery's three reads, the schema documents, and `get configmaps -o name`. */
      const liveAnswers = (names = 'configmap/a\nconfigmap/b\n'): [string, string, number?][] => [
        ['api-resources', LIVE_CATALOGUE],
        ['--raw /apis', LIVE_APIS],
        ['can-i', ADMIN],
        ['configmaps', names],
        ['--raw /openapi/v3/apis/apps/v1', APPS_DOC],
        ['--raw /openapi/v3/api/v1', LIVE_CORE],
        ['--raw /openapi/v3', INDEX],
      ];

      it('lists the ConfigMaps on the cluster where the schema says one goes', async () => {
        await serveSchemas(liveAnswers());
        // No `namespace` in the body: the document says `shop` and that is where the reference is.
        const b = (await manifest({ text: ENV_POD, offset: ENV_POD.length, targetId: target.id })).json();
        expect(b.completion.items.map((i: { label: string; source: string }) => [i.label, i.source]))
          .toEqual([['a', 'live'], ['b', 'live']]);
        expect(b.completion.reason).toContain('ConfigMap');
        const got = (await ranWith()).map((e) => e.argv.join(' ')).filter((a) => a.includes('configmaps -n'));
        expect(got).toHaveLength(1);
        // In the namespace the DOCUMENT names, which is the one the reference is in.
        expect(got[0]).toContain('-n shop');
      });

      it('reads once and answers from the cache after that', async () => {
        await serveSchemas(liveAnswers());
        await manifest({ text: ENV_POD, offset: ENV_POD.length, targetId: target.id });
        const first = (await ranWith()).filter((e) => e.argv.join(' ').includes('configmaps -n')).length;
        await manifest({ text: ENV_POD, offset: ENV_POD.length, targetId: target.id });
        await manifest({ text: `${ENV_POD}a`, offset: ENV_POD.length + 1, targetId: target.id });
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('configmaps -n')).length).toBe(first);
      });

      /**
       * The invalidation capability discovery already has, applied to the same answers. A TTL
       * cannot see a ConfigMap being created; this service can, because the command went through it.
       */
      const asked = async (what: string): Promise<number> => (await ranWith()).filter((e) => e.argv.join(' ').includes(what)).length;
      const change = async (): Promise<void> => {
        const text = 'kubectl delete configmap a -n shop';
        const r = await app.inject({
          method: 'POST', url: '/v1/run',
          headers: { host: host(), authorization: `Bearer ${token}` },
          payload: { text, vars: {}, targetId: target.id, approval: yesTo(freeze(text), token) },
        });
        expect(r.statusCode).toBe(200);
      };

      it('asks again after a command the gate did not call a read', async () => {
        await serveSchemas(liveAnswers());
        await manifest({ text: ENV_POD, offset: ENV_POD.length, targetId: target.id });
        const before = await asked('configmaps -n');
        await change();
        await manifest({ text: ENV_POD, offset: ENV_POD.length, targetId: target.id });
        expect(await asked('configmaps -n')).toBeGreaterThan(before);
      });

      // Kept, it would hide a type that was just added for as long as such an answer is good for.
      it.each(['can-i --list', '--raw /openapi/v3 ', 'configmaps -n'])('does not keep what it asked before that command and heard after it: %s', async (what) => {
        await serveSchemas(liveAnswers(), { holds: what.trim() });
        const complete = () => manifest({ text: ENV_POD, offset: ENV_POD.length, targetId: target.id });
        const old = complete();
        await vi.waitFor(async () => { expect(await asked(what.trim())).toBe(1); }, { timeout: 15_000 });
        await change();
        await fs.writeFile(path.join(dir, 'go'), '');
        expect((await old).statusCode).toBe(200);
        const before = await asked(what.trim());
        await complete();
        expect(await asked(what.trim())).toBeGreaterThan(before);
      });

      /** Completion asks when Monaco asks. A check with no offset is not a completion request. */
      it('reads nothing when nobody asked for a completion', async () => {
        await serveSchemas(liveAnswers());
        await manifest({ text: ENV_POD, targetId: target.id });
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('configmaps -n'))).toEqual([]);
      });

      /** A document that names no namespace resolves in the one the caller is working in. */
      it('falls back to the namespace the caller gave when the document names none', async () => {
        await serveSchemas(liveAnswers());
        const text = ENV_POD.replace('  namespace: shop\n', '');
        await manifest({ text, offset: text.length, targetId: target.id, namespace: 'other' });
        const got = (await ranWith()).map((e) => e.argv.join(' ')).filter((a) => a.includes('configmaps -n'));
        expect(got).toHaveLength(1);
        expect(got[0]).toContain('-n other');
      });

      /**
       * The screen in front of the whole tier. Deriving a reference needs the catalogue, so without
       * this the FIRST completion anywhere in a document would cost a capability pass to find out
       * the cursor was on a boolean. The position and the schema answer that on their own.
       */
      it('asks the cluster nothing at a position where no object name can go', async () => {
        await serveSchemas(liveAnswers());
        const text = 'apiVersion: v1\nkind: Pod\nspec:\n  hostNetwork: ';
        await manifest({ text, offset: text.length, targetId: target.id });
        expect((await ranWith()).filter((e) => e.argv[0] === 'api-resources')).toEqual([]);
      });

      it('reads nothing at a position that refers to nothing', async () => {
        await serveSchemas(liveAnswers());
        const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ';
        await manifest({ text, offset: text.length, targetId: target.id });
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('-o name'))).toEqual([]);
      });

      it('tells an empty cluster apart from an unread one', async () => {
        await serveSchemas(liveAnswers('No resources found in shop namespace.\n'));
        const b = (await manifest({
          text: ENV_POD, offset: ENV_POD.length, targetId: target.id,
        })).json();
        expect(b.completion.items).toEqual([]);
        expect(b.completion.reason).toContain('no ConfigMap');
      });

      /** The gate is the authority, and a refusal is reported rather than routed around. */
      it('reports a read the gate refused and offers nothing', async () => {
        const text = [
          'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: web',
          'spec:', '  volumes:', '  - name: v', '    secret:', '      secretName: ',
        ].join('\n');
        await serveSchemas(liveAnswers());
        const b = (await manifest({ text, offset: text.length, targetId: target.id })).json();
        expect(b.completion.items).toEqual([]);
        expect(b.notes.join(' ')).toContain('Secret');
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('get secrets'))).toEqual([]);
      });

      it('does not offer a type this user may not list', async () => {
        await serveSchemas([['can-i', SCOPED], ...liveAnswers()]);
        const b = (await manifest({
          text: ENV_POD, offset: ENV_POD.length, targetId: target.id,
        })).json();
        expect(b.completion.items).toEqual([]);
        expect(b.notes.join(' ')).toContain('list');
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('configmaps -n'))).toEqual([]);
      });

      it('refuses a namespace that is not one', async () => {
        await serveSchemas(liveAnswers());
        expect((await manifest({ text: ENV_POD, offset: 1, targetId: target.id, namespace: '../kube-system' })).statusCode)
          .toBe(400);
      });
    });
  });

  /* ------------------------------------------------- ingest and enhance */

  /**
   * INGEST: a collection filled from what the cluster is actually running.
   *
   * Two routes, and the split is the point. `inventory` answers from the capability snapshot the
   * app already holds and reads object NAMES, which is kilobytes; `ingest` reads the objects
   * themselves, which is megabytes, and only for what somebody picked. Both go through the gate
   * like every other command, and the inventory does not offer a type the gate would refuse or
   * RBAC would deny.
   */
  describe('POST /v1/targets/:id/inventory, /ingest, /why, /behind, /map, /attention and /compare', () => {
    const CATALOGUE = JSON.stringify({
      kind: 'APIResourceList',
      resources: [
        {
          name: 'configmaps', singularName: 'configmap', namespaced: true, version: 'v1',
          kind: 'ConfigMap', verbs: ['get', 'list', 'create', 'delete'], shortNames: ['cm'],
        },
        {
          name: 'deployments', singularName: 'deployment', namespaced: true, group: 'apps',
          version: 'v1', kind: 'Deployment', verbs: ['get', 'list', 'create'],
        },
        {
          name: 'secrets', singularName: 'secret', namespaced: true, version: 'v1', kind: 'Secret',
          verbs: ['get', 'list'],
        },
        { name: 'bindings', singularName: 'binding', namespaced: true, version: 'v1', kind: 'Binding', verbs: ['create'] },
      ],
    });
    const APIS = JSON.stringify({ kind: 'APIGroupList', groups: [{ name: 'apps' }] });
    const ADMIN = 'Resources   Non-Resource URLs   Resource Names   Verbs\n'
      + '*.*         []                  []               [*]\n';

    /** A Deployment as the cluster hands one back: status, uid, resourceVersion, managedFields. */
    const LIVE = JSON.stringify({
      apiVersion: 'v1',
      kind: 'List',
      items: [{
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: {
          name: 'web',
          namespace: 'shop',
          uid: 'df50086d-5f75-40db-9559-76d12c42c820',
          resourceVersion: '1057287',
          generation: 1,
          creationTimestamp: '2026-11-12T12:41:58Z',
          managedFields: [{ manager: 'kubectl-client-side-apply', operation: 'Update' }],
          annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"apiVersion":"apps/v1"}' },
        },
        spec: { replicas: 2, selector: { matchLabels: { app: 'web' } } },
        status: { replicas: 2, readyReplicas: 2 },
      }],
    });

    const ANSWERS: [string, string, number?][] = [
      ['api-resources', CATALOGUE],
      ['--raw /apis', APIS],
      ['can-i', ADMIN],
      ['-o name', 'configmap/settings\ndeployment.apps/web\n'],
      ['-o json', LIVE],
    ];

    let invBinary!: Binary;
    const serveInv = async (answers: Plan['answers'] = ANSWERS, prefs?: PrefsDeps, over: Partial<RunDeps> = {}): Promise<void> => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary: invBinary, reason: 'r' }), ...over }, prefs);
      invBinary = await fakeKubectl({ answers, stdout: '' });
    };

    /** Preferences as these tests need them: everything default except the ingest limit. */
    const prefsAt = (ingestLimit: Prefs['ingestLimit']): PrefsDeps => ({
      read: () => ({ ...defaultPrefs(), ingestLimit }),
      write: () => undefined,
      locations: () => ({ dataDir: dir, historyDir: dir, binariesDir: dir }),
    });

    const post = (path: string, payload: unknown, id: string = target.id) => app.inject({
      method: 'POST',
      url: `/v1/targets/${id}/${path}`,
      headers: { host: host(), authorization: `Bearer ${token}` },
      payload: payload as object,
    });

    describe('inventory', () => {
      it('lists what this cluster serves and this user may read, from the snapshot it already has', async () => {
        await serveInv();
        const b = (await post('inventory', {})).json();
        expect(b.types.map((t: { name: string }) => t.name)).toEqual(['deployments', 'configmaps', 'secrets']);
        expect(b.types.find((t: { name: string }) => t.name === 'secrets').ingestable).toBe(false);
        expect(b.types.find((t: { name: string }) => t.name === 'configmaps').ingestable).toBe(true);
        // `bindings` is create-only: there is no collection to browse.
        expect(b.types.map((t: { name: string }) => t.name)).not.toContain('bindings');
        // And nothing was read beyond the discovery pass.
        expect((await ranWith()).filter((e) => e.argv.includes('-o') && e.argv.includes('name'))).toEqual([]);
      });

      it('reads object names, not objects, and in one command for every type asked for', async () => {
        await serveInv();
        const b = (await post('inventory', { namespace: 'shop', types: ['configmaps', 'deployments'] })).json();
        expect(b.objects).toEqual([
          { resource: 'configmap', group: '', name: 'settings', kind: 'ConfigMap', namespace: 'shop', made: false },
          { resource: 'deployment', group: 'apps', name: 'web', kind: 'Deployment', namespace: 'shop', made: false },
        ]);
        expect(b).not.toHaveProperty('problem');
        const gets = (await ranWith()).map((e) => e.argv.join(' ')).filter((a) => a.includes('-o name'));
        expect(gets).toHaveLength(1);
        expect(gets[0]).toContain('configmaps,deployments.apps');
      });

      it('refuses to list a type the gate will not read, and never asks', async () => {
        await serveInv();
        const b = (await post('inventory', { namespace: 'shop', types: ['secrets'] })).json();
        expect(b.objects).toEqual([]);
        expect(b.notes.join(' ')).toContain('Secret');
        expect((await ranWith()).filter((e) => e.argv.includes('secrets'))).toEqual([]);
      });

      /**
       * The gate would refuse `get configmaps,secrets` AS ONE COMMAND, and the ConfigMaps would go
       * down with the Secrets. Filtering first is what keeps the rest of the request working.
       */
      it('leaves out a type the gate will not read without losing the others with it', async () => {
        await serveInv();
        const b = (await post('inventory', { namespace: 'shop', types: ['configmaps', 'secrets'] })).json();
        expect(b.objects.map((o: { name: string }) => o.name)).toContain('settings');
        expect(b.notes.join(' ')).toContain('Secret');
        const gets = (await ranWith()).map((e) => e.argv.join(' ')).filter((a) => a.includes('-o name'));
        expect(gets).toHaveLength(1);
        expect(gets[0]).not.toContain('secrets');
      });

      it('refuses a type this cluster does not serve', async () => {
        await serveInv();
        const b = (await post('inventory', { namespace: 'shop', types: ['virtualmachines'] })).json();
        expect(b.objects).toEqual([]);
        expect(b.notes.join(' ')).toContain('virtualmachines');
      });

      it('refuses a body that is not one', async () => {
        await serveInv();
        for (const bad of [{ namespace: '../x' }, { types: 'configmaps' }, { types: [7] }, { types: ['a'.repeat(300)] }]) {
          expect([JSON.stringify(bad), (await post('inventory', bad)).statusCode])
            .toEqual([JSON.stringify(bad), 400]);
        }
        expect((await post('inventory', {}, 'nope')).statusCode).toBe(404);
      });
    });

    /** Why something isn't ready is in `why.test.ts`. Here it is about what is read for that, and of what. */
    describe('why', () => {
      const PODS = JSON.stringify({ kind: 'APIResourceList', resources: [
        ...JSON.parse(CATALOGUE).resources,
        { name: 'pods', singularName: 'pod', namespaced: true, version: 'v1', kind: 'Pod', verbs: ['get', 'list'], shortNames: ['po'] },
        { name: 'nodes', singularName: 'node', namespaced: false, version: 'v1', kind: 'Node', verbs: ['get', 'list'], shortNames: ['no'] },
        { name: 'events', singularName: 'event', namespaced: true, version: 'v1', kind: 'Event', verbs: ['get', 'list'], shortNames: ['ev'] },
      ] });
      const discovery: [string, string, number?, string?][] = [['api-resources', PODS], ['--raw /apis', APIS], ['can-i', ADMIN]];
      const list = (items: object[]): string => JSON.stringify({ apiVersion: 'v1', kind: 'List', items });
      const pod = (name: string, state: object, namespace = 'shop', message?: string) => ({
        apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace, creationTimestamp: '2026-01-01T00:00:00Z' }, spec: { nodeName: 'n', containers: [{ name: 'app' }] },
        status: { phase: 'Pending', containerStatuses: [{ name: 'app', image: 'nginx:9', ready: false, state, ...(message && { lastState: { terminated: { exitCode: 1, message } } }) }] },
      });
      const NO_IMAGE = { waiting: { reason: 'ErrImagePull', message: 'a: not found' } };
      const CREATING = { waiting: { reason: 'ContainerCreating' } };
      const STUCK = { state: 'stuck', words: 'cannot get the image nginx:9: not found' };
      const mount = (name: string, namespace = 'shop') => ({
        kind: 'Event', type: 'Warning', reason: 'FailedMount', message: `no volume for ${name}`, lastTimestamp: '2026-01-01T00:05:00Z', involvedObject: { kind: 'Pod', name, namespace },
      });
      const of = (resource: string, name: string, namespace = 'shop') => ({ resource, name, namespace });
      const reads = async (): Promise<string[]> => (await ranWith())
        .map((e) => e.argv.filter((a) => !/^--(kuberc|request-timeout)=/.test(a)).join(' ')).filter((a) => a.includes('-o json') && !a.startsWith('api-resources'));

      it('answers for every object that was asked about, in that order, and knows it by every name kubectl does', async () => {
        await serveInv([...discovery, [' events ', list([mount('b')])], [' pods/', list([pod('b', CREATING), pod('a', NO_IMAGE)])]]);
        const r = await post('why', { objects: [of('po', 'a'), of('pod', 'gone'), of('pods', 'b')] });
        expect([r.statusCode, r.json()]).toEqual([200, { why: [STUCK, null, { state: 'stuck', words: 'no volume for b' }] }]);
        expect((await reads()).sort()).toEqual(['get events -n shop -o json', 'get pods/a pods/gone pods/b -n shop --ignore-not-found -o json']);
      });

      it('reads the pods of what makes pods, by its own selector', async () => {
        const web = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' }, spec: { selector: {
          matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['a', 'b'] }, { key: 'canary', operator: 'DoesNotExist' }, { key: 'x', operator: 'NotIn', values: ['1'] }, { key: 'y', operator: 'Exists' }],
        } }, status: {} };
        await serveInv([...discovery, [' events ', list([])], [' deployments.apps/web', list([web])], ['--selector=', list([pod('web-1', NO_IMAGE)])]]);
        expect((await post('why', { objects: [of('deployment.apps', 'web')] })).json().why).toEqual([{ state: 'stuck', words: '1 of 1 pod is not ready. web-1 cannot get the image nginx:9: not found' }]);
        expect(await reads()).toContain('get pods -n shop --selector=app=web,tier in (a,b),!canary,x notin (1),y -o json');
      });

      it('goes on without the events when those are not yours to read', async () => {
        await serveInv([...discovery, [' events ', '', 1, 'Error from server (Forbidden): events is forbidden'], [' pods/', list([pod('a', NO_IMAGE), pod('b', CREATING)])]]);
        expect((await post('why', { objects: [of('pods', 'a'), of('pods', 'b')] })).json().why).toEqual([STUCK, { state: 'starting', words: 'gets its image and volumes' }]);
      });

      it('asks for no events about what is in no namespace, and keeps two namespaces apart', async () => {
        const node = { apiVersion: 'v1', kind: 'Node', metadata: { name: 'n1' }, status: { conditions: [{ type: 'Ready', status: 'Unknown', lastTransitionTime: new Date(Date.now() - 600_000).toISOString() }] } };
        await serveInv([...discovery, [' nodes/', list([node])],
          [' events -n dev', list([mount('a', 'dev')])], [' events ', list([mount('a')])],
          ['-n dev', list([pod('a', CREATING, 'dev')])], ['-n shop', list([pod('a', NO_IMAGE)])]]);
        const b = (await post('why', { objects: [of('no', 'n1'), of('pods', 'a', 'dev'), of('pods', 'a')] })).json();
        expect(b.why).toEqual([{ state: 'stuck', words: 'nothing has been heard from it for 10m' }, { state: 'stuck', words: 'no volume for a' }, STUCK]);
        expect((await reads()).sort()).toEqual(['get events -n dev -o json', 'get events -n shop -o json', 'get nodes/n1 --ignore-not-found -o json', 'get pods/a -n dev --ignore-not-found -o json', 'get pods/a -n shop --ignore-not-found -o json']);
      });

      it('takes only the warnings when a namespace has more events than it reads at once', async () => {
        await serveInv([...discovery, ['type=Warning', list([mount('a')])], [' events ', TOO_MUCH], [' pods/', list([pod('a', CREATING)])]]);
        expect((await post('why', { objects: [of('pods', 'a')] })).json()).toEqual({ why: [{ state: 'stuck', words: 'no volume for a' }] });
      });

      it('takes out a token, because a program writes what it wants when it stops, and leaves a taint whole', async () => {
        const secret = Buffer.from('a token of forty bytes, give or take one').toString('base64');
        await serveInv([...discovery, [' events ', list([])], [' pods/', list([pod('a', { waiting: { reason: 'CrashLoopBackOff' } }, 'shop', `cannot log in with ${secret} on node {gpu: true}`)])]]);
        const { words } = (await post('why', { objects: [of('pods', 'a')] })).json().why[0];
        expect(words).toBe('stops with exit code 1: cannot log in with [redacted] on node {gpu: true}');
      });

      it('never reads a Secret, and refuses what is not an object', async () => {
        await serveInv([...discovery, ['', list([])]]);
        expect((await post('why', { objects: [of('secrets', 'db'), of('nothing', 'x')] })).json().why).toEqual([null, null]);
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('secrets'))).toEqual([]);
        for (const bad of [{}, { objects: [] }, { objects: [{ resource: '--raw', name: 'x' }] }, { objects: [of('pods', '../x')] }, { objects: [of('pods', 'a', '-A')] }]) {
          expect([JSON.stringify(bad), (await post('why', bad)).statusCode]).toEqual([JSON.stringify(bad), 400]);
        }
        expect((await post('why', { objects: [of('pods', 'a')] }, 'nope')).statusCode).toBe(404);
      });

      /** What that is for each kind is in `behind.test.ts`. */
      describe('and what is behind one', () => {
        const web = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' }, spec: {
          selector: { matchLabels: { app: 'web' } }, template: { spec: { containers: [{ name: 'app', env: [{ name: 'TOKEN', value: 'hunter2' }], ports: [{ containerPort: 61234 }, { containerPort: 80 }] }] } },
        } };

        it('is its pods, and its ports with one on this computer for each', async () => {
          await serveInv([...discovery, [' deployments.apps/web', list([web])]]);
          const { ports, ...rest } = (await post('behind', of('deployment', 'web'))).json();
          expect(rest).toEqual({ selector: 'app=web' });
          expect(ports.map((p: { port: number }) => p.port)).toEqual([61234, 80]);
          // Something may be using one of these here. Never the same one twice, and never one for root alone.
          expect(new Set(ports.map((p: { local: number }) => p.local)).size).toBe(2);
          for (const { local } of ports) expect(local).toBeGreaterThan(1023);
          expect(await reads()).toEqual(['get deployments.apps/web -n shop -o json']);
        });

        it('says what kubectl said when it cannot be read, and never reads a Secret', async () => {
          await serveInv([...discovery, [' pods/', '', 1, 'Error from server (Forbidden): pods "a" is forbidden']]);
          const r = await post('behind', of('pods', 'a'));
          expect([r.statusCode, r.json().reason]).toEqual([404, expect.stringMatching(/pods "a" is forbidden/)]);
          for (const none of [of('secrets', 'db'), of('nothing', 'x')]) expect((await post('behind', none)).statusCode).toBe(404);
          expect((await ranWith()).filter((e) => e.argv.join(' ').includes('secrets'))).toEqual([]);
          for (const bad of [{}, of('--raw', 'x'), of('pods', '../x'), of('pods', 'a', '-A')]) {
            expect([JSON.stringify(bad), (await post('behind', bad)).statusCode]).toEqual([JSON.stringify(bad), 400]);
          }
          expect((await post('behind', of('pods', 'a'), 'nope')).statusCode).toBe(404);
        });
      });
    });

    /** What a map says is in `map.test.ts`. Here it is about what is read for it. */
    const TYPES: [name: string, group: string, kind: string][] = [
      ['pods', '', 'Pod'], ['deployments', 'apps', 'Deployment'], ['statefulsets', 'apps', 'StatefulSet'], ['daemonsets', 'apps', 'DaemonSet'], ['cronjobs', 'batch', 'CronJob'], ['jobs', 'batch', 'Job'], ['services', '', 'Service'],
      ['ingresses', 'networking.k8s.io', 'Ingress'], ['networkpolicies', 'networking.k8s.io', 'NetworkPolicy'], ['configmaps', '', 'ConfigMap'], ['secrets', '', 'Secret'],
      ['persistentvolumeclaims', '', 'PersistentVolumeClaim'], ['horizontalpodautoscalers', 'autoscaling', 'HorizontalPodAutoscaler'], ['poddisruptionbudgets', 'policy', 'PodDisruptionBudget'],
      ['events', '', 'Event'], ['namespaces', '', 'Namespace'], ['nodes', '', 'Node'], ['persistentvolumes', '', 'PersistentVolume'],
    ];
    const APART = ['Namespace', 'Node', 'PersistentVolume'];
    // Every namespace has two of these by itself, and a ServiceAccount is only on a map when something uses it.
    const COUNT = shop.length - 3;
    const SERVED = JSON.stringify({ kind: 'APIResourceList', resources: TYPES.map(([name, group, kind]) => ({ name, group, kind, version: 'v1', namespaced: !APART.includes(kind), verbs: ['get', 'list'] })) });
    const list = (items: unknown[]): string => JSON.stringify({ apiVersion: 'v1', kind: 'List', items });
    const secret = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'db-login', namespace: 'shop' }, data: { password: 'aHVudGVyMg==' } };
    const about = (can = ADMIN): [string, string, number?, string?][] => [['api-resources', SERVED], ['--raw /apis', APIS], ['can-i', can]];
    const reads = async (): Promise<string[]> => (await ranWith())
      .map((e) => e.argv.filter((a) => !/^--(kuberc|request-timeout)=/.test(a)).join(' ')).filter((a) => a.includes('-o json') && !a.startsWith('api-resources'));
    const call = (b: { lines: { from: string; to: string; is?: string }[] }, to: string) => b.lines.find((l) => l.from === 'Deployment/web' && l.to === `Service/${to}`);

    describe('map', () => {
      it('is what is in a namespace and how it belongs together, without reading a Secret', async () => {
        const space = (name: string): unknown => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } });
        await serveInv([...about(), [' ', list([...shop, secret, space('staging'), space('shop')])]]);
        const r = await post('map', { namespace: 'shop' });
        expect(r.statusCode).toBe(200);
        const b = r.json();
        expect(b).toMatchObject({ namespace: 'shop', live: true, unread: [], namespaces: ['shop', 'staging'] });
        expect(Date.parse(b.readAt)).toBeGreaterThan(Date.now() - 60_000);
        expect(call(b, 'cart')).toMatchObject({ label: 'HTTP 80' });
        // Each command answers with everything here, and an object is still in it once.
        expect(b.count).toBe(COUNT);
        const asked = await reads();
        expect(asked.join(' ')).not.toMatch(/secret/);
        expect(asked.flatMap((a) => a.split(' ')[1]!.split(',')).sort()).toEqual(TYPES.filter(([, , kind]) => !['Secret', 'Node', 'PersistentVolume'].includes(kind)).map(([name, group]) => (group === '' ? name : `${name}.${group}`)).sort());
        for (const a of asked) expect(a).toMatch(/^get namespaces -o json$|^get \S+ -n shop -o json$/);
        expect(asked.length).toBeLessThan(6);
        expect(r.body).not.toContain('aHVudGVyMg');
      });

      it('has the nodes when somebody asks where it runs, with how full they are', async () => {
        await serveInv([...about(), ['custom-columns', askedByAll], [' ', list([...shop, ...nodes])]]);
        const without = (await post('map', { namespace: 'shop' })).json();
        expect(without).not.toHaveProperty('placement');
        expect((await ranWith()).filter((e) => /nodes|-A/.test(e.argv.join(' ')))).toEqual([]);

        const b = (await post('map', { namespace: 'shop', nodes: true })).json();
        expect(b).toMatchObject({ count: without.count, unread: [] });
        expect(b.placement.nodes[0]).toMatchObject({ name: 'worker-1', zone: 'eu-west-1a', cpu: 1500 / 1930 });
        expect(b.placement.waits[0].why[0].words).toBe('has one already and is too full');
        const [asked] = (await ranWith()).filter((e) => e.argv.includes('-A'));
        expect(asked!.argv.filter((a) => !/^--(kuberc|request-timeout)=/.test(a))).toEqual(ASKED);
        expect(await reads()).toContain('get nodes -o json');
        // Nobody waits for a disk, and then there is nothing to know about one.
        expect((await reads()).join(' ')).not.toMatch(/persistentvolumes( |\/)/);
      });

      it('looks where a disk is when a pod that waits has one', async () => {
        const db = workload('StatefulSet', 'db', { cpu: '100m', memory: '1Mi', files: { '/data': { claim: 'files' } } });
        const bound = plain('PersistentVolumeClaim', 'files', { spec: { volumeName: 'pv-1' }, status: { phase: 'Bound' } });
        const volume = { apiVersion: 'v1', kind: 'PersistentVolume', metadata: { name: 'pv-1' }, spec: { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'topology.kubernetes.io/zone', operator: 'In', values: ['east'] }] }] } } } };
        await serveInv([...about(), ['persistentvolumes/pv-1', JSON.stringify(volume)], ['custom-columns', ''], [' ', list([db, ...podsOf(db, [undefined]), bound, node('a', 'west')])]]);
        const b = (await post('map', { namespace: 'shop', nodes: true })).json();
        expect(b.placement.waits[0]).toMatchObject({ help: 'One more node in east.', why: [{ words: "can't reach its disk" }] });
        expect(await reads()).toContain('get persistentvolumes/pv-1 --ignore-not-found -o json');
        // One that nobody may see is no news: it only made the reason better.
        await fakeKubectl({ answers: [...about(), ['persistentvolumes/pv-1', '', 1, 'Error from server (Forbidden): no'], ['custom-columns', ''], [' ', list([db, ...podsOf(db, [undefined]), bound, node('a', 'west')])]], stdout: '' });
        expect((await post('map', { namespace: 'shop', nodes: true })).json()).toMatchObject({ unread: [], placement: { waits: [{ why: [] }] } });
      });

      it('says what you may not see of the nodes, and shows what it does know', async () => {
        const but = (...no: string[]): string => 'Resources  Non-Resource URLs  Resource Names  Verbs\n' + TYPES.filter(([name]) => !no.includes(name)).map(([name, group]) => `${name}${group === '' ? '' : `.${group}`}  []  []  [get list]\n`).join('');
        await serveInv([...about(but('nodes')), [' ', list(shop)]]);
        const b = (await post('map', { namespace: 'shop', nodes: true })).json();
        expect(b.unread).toEqual(["You may not list the nodes, so this map only has their names."]);
        expect(b.placement.nodes[0]).toEqual({ id: 'Node/db-1', name: 'db-1', on: [{ id: 'StatefulSet/postgres', pods: ['postgres-0'] }], says: 'postgres runs on db-1.' });
        expect((await ranWith()).filter((e) => e.argv.includes('-A'))).toEqual([]);

        await serveInv([...about(), ['custom-columns', '', 1, 'Error from server (Forbidden): pods is forbidden: User "me" cannot list resource "pods" in API group "" at the cluster scope'], [' ', list([...shop, ...nodes])]]);
        const alone = (await post('map', { namespace: 'shop', nodes: true })).json();
        expect(alone.unread).toEqual(["You may not list the pods of other namespaces, so this map can't tell how full the nodes are."]);
        expect([alone.placement.nodes[0].zone, alone.placement.nodes[0].cpu]).toEqual(['eu-west-1a', undefined]);
        // What was cut off is only a part of it.
        await serveInv([...about(), ['custom-columns', TOO_MUCH], [' ', list([...shop, ...nodes])]]);
        const some = (await post('map', { namespace: 'shop', nodes: true })).json();
        expect([some.unread, some.placement.nodes[0].cpu]).toEqual([[expect.stringMatching(/^`kubectl get pods -A .*…` answered more than this app reads at once/)], undefined]);
      });

      it('says what you may not see, and does not say that it is not there', async () => {
        const can = 'Resources  Non-Resource URLs  Resource Names  Verbs\n' + ['pods', 'deployments.apps', 'configmaps', 'secrets', 'events'].map((t) => `${t}  []  []  [get list]\n`).join('');
        await serveInv([...about(can), [' ', list(shop)]]);
        const b = (await post('map', { namespace: 'shop' })).json();
        expect(b.unread).toEqual(["You may not list StatefulSets, DaemonSets, CronJobs, Jobs, Services, Ingresses, NetworkPolicies, PersistentVolumeClaims, HorizontalPodAutoscalers and PodDisruptionBudgets here, so they aren't on this map."]);
        expect(b.notes.map((n: { id: string }) => n.id)).toEqual(['Deployment/checkout', 'Secret/db-login', 'ConfigMap/old-banner']);
        expect(b.namespaces).toEqual([]);
        expect((await reads()).join(' ')).not.toMatch(/services|namespaces|ingresses/);
      });

      it('goes on without what could not be read, with why', async () => {
        await serveInv([...about(), ['services', list(shop.filter((o) => o.kind === 'NetworkPolicy')), 1, 'Error from server (Timeout): the server did not answer'], [' ', list(shop)]]);
        const b = (await post('map', { namespace: 'shop' })).json();
        expect(b.unread).toEqual([expect.stringMatching(/the server did not answer/)]);
        expect(b.things.some((t: { id: string }) => t.id === 'NetworkPolicy/cart-in')).toBe(true);
        // It is on the map because `web` names it, and that is all there is to say about it.
        expect(b.things.find((t: { id: string }) => t.id === 'Service/cart')).toEqual({ id: 'Service/cart', kind: 'Service', name: 'cart', says: 'Something here names the Service cart.' });
        expect(JSON.stringify(b.notes)).not.toMatch(/isn't there|finds/);
      });

      it('reads less at a time when it is more than the app reads at once', async () => {
        await serveInv([...about(), ['pods,', TOO_MUCH], ['deployments.apps,', TOO_MUCH], ['type=Warning', list([])], [' events ', TOO_MUCH], [' ', list(shop)]]);
        const b = (await post('map', { namespace: 'shop' })).json();
        expect(b.unread).toEqual([]);
        expect(b.count).toBe(COUNT);
        expect(await reads()).toEqual(expect.arrayContaining(['get events -n shop --field-selector=type=Warning -o json', 'get deployments.apps -n shop -o json']));
      });

      it('says so when one type alone is too much, and does not take its pods for gone', async () => {
        await serveInv([...about(), ['pods', TOO_MUCH], [' ', list(shop)]]);
        const b = (await post('map', { namespace: 'shop' })).json();
        expect(b.unread).toEqual([expect.stringMatching(/^`kubectl get pods -n shop -o json` answered more than this app reads at once/)]);
        expect(b.notes.filter((n: { is: string }) => n.is === "a pod isn't ready")).toEqual([]);
      });

      it('says who did not let it in, also when it was fine before', async () => {
        const nothing: [string, string, number] = ['', '', 1];
        await serveInv([...about(), [' ', list(shop)]]);
        expect((await post('map', { namespace: 'shop' })).json()).not.toHaveProperty('signInFailure');
        // What there is in this cluster is known by now, and the token runs out after that.
        await fakeKubectl({ ...UNSIGNED, answers: [nothing] });
        expect((await post('map', { namespace: 'shop' })).json()).toMatchObject({ count: 0, unread: ['You are not signed in to this cluster'], signInFailure: 'Token for my-sso has expired. Please run: aws sso login' });
        await fakeKubectl({ calls: ['/api?refused'], answers: [nothing] });
        expect((await post('map', { namespace: 'shop' })).json()).toMatchObject({ count: 0, unread: ['The cluster did not accept your sign-in'], signInRefused: true });
        // And when nothing is known yet.
        await serveInv([nothing]);
        await fakeKubectl({ ...UNSIGNED, answers: [nothing] });
        expect((await post('map', { namespace: 'shop' })).json()).toMatchObject({ count: 0, unread: ['You are not signed in to this cluster'], signInFailure: expect.stringMatching(/^Token for my-sso/) });
      });

      it('is for whoever asked, which the Log and the question about a sign-in go by', async () => {
        const seen = new Set<string>();
        await serveInv([...about(), [' ', list(shop)]], undefined, { signInProgram: async () => 'aws', run: (req) => { seen.add(`assistant ${String(req.assistant)}, for the app ${String(req.signIn?.forApp)}`); return runCommand(req); } });
        expect((await post('map', { namespace: 'shop', origin: { assistant: true } })).json().count).toBe(COUNT);
        expect([...seen]).toEqual(['assistant true, for the app false']);
        seen.clear();
        await post('map', { namespace: 'shop' });
        expect([...seen]).toEqual(['assistant undefined, for the app true']);
      });

      it('has only the reason when the cluster does not answer', async () => {
        await serveInv([['', '', 1, 'Unable to connect to the server: dial tcp: no route to host']]);
        const r = await post('map', { namespace: 'shop' });
        expect([r.statusCode, r.json().things, r.json().lines]).toEqual([200, [], []]);
        expect(r.json().unread.join(' ')).toMatch(/no route to host/);
        expect(await reads()).toEqual([]);
      });

      it('takes the namespace of the context when there is none, and refuses what is not one', async () => {
        await serveInv([...about(), [' ', list([])]]);
        expect((await post('map', {})).json().namespace).toBe(target.namespace);
        for (const bad of [{ namespace: '-A' }, { namespace: '../x' }, { namespace: 7 }]) {
          expect([JSON.stringify(bad), (await post('map', bad)).statusCode]).toEqual([JSON.stringify(bad), 400]);
        }
        expect((await post('map', {}, 'nope')).statusCode).toBe(404);
      });
    });

    describe('attention', () => {
      const FORBIDDEN = 'Error from server (Forbidden): configmaps is forbidden: User "me" cannot list resource "configmaps" in API group "" at the cluster scope';
      const inSpace = (namespace: string): Record<string, unknown>[] => shop.map((o) => ({ ...o, metadata: { ...(o.metadata as object), namespace } }));
      const spaces = ['shop', 'staging'].map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
      const said = (rows: { state: string; name: string; namespace?: string }[]) => rows.map((r) => `${r.state} ${r.name}${r.namespace === undefined ? '' : ` in ${r.namespace}`}`);

      it('is what is wrong in a namespace, out of the same commands as its map', async () => {
        await serveInv([...about(), [' ', list([...shop, secret, ...spaces])]]);
        await post('map', { namespace: 'shop' });
        const forMap = await reads();
        const r = await post('attention', { namespace: 'shop' });
        expect(r.statusCode).toBe(200);
        const b = r.json();
        expect(b).toMatchObject({ namespace: 'shop', count: COUNT, unread: [], namespaces: ['shop', 'staging'], quiet: [] });
        expect(Date.parse(b.readAt)).toBeGreaterThan(Date.now() - 60_000);
        expect(said(b.now)).toEqual(['Stuck checkout in shop', 'Broken cart in shop', 'Broken search in shop']);
        expect(b.risks.at(-1)).toMatchObject({ state: 'Unused', name: 'old-banner' });
        expect((await reads()).slice(forMap.length).sort()).toEqual(forMap.sort());
        expect(r.body).not.toContain('aHVudGVyMg');
      });

      it('is all of the cluster at once, with its nodes', async () => {
        const lost = { ...node('worker-9'), status: { conditions: [{ type: 'Ready', status: 'False', message: 'container runtime is down', lastTransitionTime: '2026-12-01T00:00:00Z' }] } };
        await serveInv([...about(), [' ', list([...inSpace('shop'), ...inSpace('staging'), ...spaces, lost])]]);
        const b = (await post('attention', { everywhere: true })).json();
        expect(b).not.toHaveProperty('namespace');
        expect(b).toMatchObject({ unread: [], namespaces: ['shop', 'staging'] });
        expect(said(b.now)).toEqual(['Stuck worker-9', 'Stuck checkout in shop', 'Stuck checkout in staging', 'Broken cart in shop', 'Broken search in shop', 'Broken cart in staging', 'Broken search in staging']);
        for (const a of await reads()) expect(a).toMatch(/^get (namespaces|nodes) -o json$|^get \S+ -A -o json$/);
      });

      it('reads one namespace after the other when all of them are more than the app reads at once', async () => {
        await serveInv([...about(), ['pods -A', TOO_MUCH], ['pods,', TOO_MUCH], ['pods -n shop', list(inSpace('shop').filter((o) => o.kind === 'Pod'))], ['pods -n staging', list(inSpace('staging').filter((o) => o.kind === 'Pod'))],
          [' ', list([...inSpace('shop'), ...inSpace('staging'), ...spaces].filter((o) => (o as { kind?: string }).kind !== 'Pod'))]]);
        const b = (await post('attention', { everywhere: true })).json();
        expect(b.unread).toEqual([]);
        expect(said(b.now)).toEqual(expect.arrayContaining(['Stuck checkout in shop', 'Stuck checkout in staging']));
        // Every pod is known, so what nothing uses is too.
        expect(said(b.risks)).toContain('Unused old-banner in staging');
      });

      it('says once that you may not see all of a cluster', async () => {
        await serveInv([...about(), ['configmaps', '', 1, FORBIDDEN], ['services', '', 1, FORBIDDEN.replaceAll('configmaps', 'services')], [' ', list([...inSpace('shop'), ...spaces])]]);
        const b = (await post('attention', { everywhere: true })).json();
        expect(b.unread).toEqual(['You may not read everything in all namespaces, so some of it is missing here. Pick one namespace to see what you may read there.']);
        expect(said(b.now)).toContain('Stuck checkout in shop');
      });

      it('says what it did not look at, also when that is everything', async () => {
        const can = (...types: string[]): string => 'Resources  Non-Resource URLs  Resource Names  Verbs\n' + types.map((t) => `${t}  []  []  [get list]\n`).join('');
        await serveInv([...about(can('pods', 'deployments.apps')), [' ', list(shop)]]);
        const b = (await post('attention', { namespace: 'shop' })).json();
        expect(b.unread).toEqual([expect.stringMatching(/^You may not list StatefulSets, .* and ConfigMaps here, so nothing is said about those\.$/)]);
        expect(said(b.risks).filter((words) => words.startsWith('Unused'))).toEqual([]);
        const before = await reads();
        await serveInv([...about(can('leases.coordination.k8s.io')), [' ', list(shop)]]);
        for (const route of ['map', 'attention']) expect([route, (await post(route, { namespace: 'shop' })).json().unread]).toEqual([route, [expect.stringMatching(/^You may not list Pods, Deployments/)]]);
        expect(await reads()).toEqual(before);
      });

      it('says who did not let it in, and nothing else', async () => {
        await serveInv([...about(), [' ', list(shop)]]);
        await post('attention', { namespace: 'shop' });
        await fakeKubectl({ ...UNSIGNED, answers: [['', '', 1]] });
        for (const where of [{ namespace: 'shop' }, { everywhere: true }]) {
          expect((await post('attention', where)).json()).toMatchObject({ now: [], risks: [], count: 0, unread: ['You are not signed in to this cluster'], signInFailure: 'Token for my-sso has expired. Please run: aws sso login' });
        }
      });

      it('takes the namespace of the context when there is none, and refuses what is not one', async () => {
        await serveInv([...about(), [' ', list([])]]);
        expect((await post('attention', {})).json()).toMatchObject({ namespace: target.namespace, now: [], risks: [], unread: [] });
        for (const bad of [{ namespace: '-A' }, { namespace: 7 }]) expect([JSON.stringify(bad), (await post('attention', bad)).statusCode]).toEqual([JSON.stringify(bad), 400]);
        expect((await post('attention', {}, 'nope')).statusCode).toBe(404);
      });
    });

    describe('compare', () => {
      const compare = (left: unknown, right: unknown) => app.inject({ method: 'POST', url: '/v1/compare', headers: { host: host(), authorization: `Bearer ${token}` }, payload: { left, right } });
      const here = (namespace: unknown, targetId: unknown = target.id) => ({ targetId, namespace });
      const there = shop.filter((o) => (o.metadata as { name: string }).name !== 'old-banner').map((o) => {
        const copy = structuredClone(o) as { kind: string; metadata: { name: string; namespace?: string }; spec?: { replicas?: number } };
        copy.metadata.namespace = 'staging';
        if (copy.kind === 'Deployment' && copy.metadata.name === 'cart') copy.spec!.replicas = 7;
        return copy;
      });

      it('reads both, and has what differs and what is the same', async () => {
        await serveInv([...about(), ['-n staging', list(there)], [' ', list([...shop, secret])]]);
        const r = await compare(here('shop'), here('staging')), b = r.json();
        expect(r.statusCode).toBe(200);
        expect(b.things).toEqual([
          { kind: 'Deployment', name: 'cart', on: 'both', settings: [{ name: 'replicas', left: expect.stringMatching(/^\d$/), right: '7' }] },
          { kind: 'ConfigMap', name: 'old-banner', on: 'left', settings: [] },
        ]);
        expect(b.same).toContainEqual({ kind: 'Deployment', name: 'checkout' });
        expect(b).toMatchObject({ isRead: true, skipped: [], left: { targetId: target.id, namespace: 'shop', unread: [] }, right: { namespace: 'staging', unread: [] } });
        for (const a of await reads()) expect(a).toMatch(/^get namespaces -o json$|^get \S+ -n (shop|staging) -o json$/);
        expect(r.body).not.toContain('aHVudGVyMg');
      });

      it('says nothing about what it could read on one side only', async () => {
        await serveInv([...about(), ['configmaps -n staging', '', 1, 'Error from server (Forbidden): configmaps is forbidden'], ['-n staging', list(there)], [' ', list(shop)]]);
        const b = (await compare(here('shop'), here('staging'))).json();
        expect(b.things.map((t: { name: string }) => t.name)).toEqual(['cart']);
        expect(b.skipped).toEqual(['ConfigMaps']);
        expect([b.left.unread, b.right.unread.length]).toEqual([[], 1]);
      });

      it('says it once when you may not list some of them on one side', async () => {
        const can = 'Resources  Non-Resource URLs  Resource Names  Verbs\n' + ['deployments.apps', 'services'].map((t) => `${t}  []  []  [get list]\n`).join('');
        await serveInv([['--list -n staging', can], ...about(), ['-n staging', list(there)], [' ', list(shop)]]);
        const b = (await compare(here('shop'), here('staging'))).json();
        expect([b.isRead, b.skipped]).toEqual([true, []]);
        expect([b.left.unread, b.right.unread]).toEqual([[], [expect.stringMatching(/^You may not list Pods, StatefulSets, .* there, so those aren't compared\.$/)]]);
      });

      it('has nothing to compare when one side could not be read, instead of everything that is only on the other', async () => {
        await serveInv([...about(), ['-n staging', '', 1, 'Unable to connect to the server: dial tcp: no route to host'], [' ', list(shop)]]);
        const b = (await compare(here('shop'), here('staging'))).json();
        expect(b).toMatchObject({ things: [], same: [], isRead: false });
        expect(b.right.unread.join()).toMatch(/no route to host/);
      });

      it('says it when there is no such namespace, and not that it lacks everything', async () => {
        const spaces = ['shop', 'staging'].map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
        await serveInv([...about(), ['-n gone', list([])], [' ', list([...shop, ...spaces])]]);
        const b = (await compare(here('shop'), here('gone'))).json();
        expect(b).toMatchObject({ things: [], same: [], isRead: false, left: { unread: [] }, right: { unread: ['There is no namespace gone there.'], namespaces: ['shop', 'staging'] } });
      });

      it('says which of them did not let it in', async () => {
        await serveInv([...about(), [' ', list(shop)]]);
        await post('map', { namespace: 'shop' });
        await fakeKubectl({ ...UNSIGNED, answers: [['', '', 1]] });
        const b = (await compare(here('shop'), here('staging'))).json();
        for (const side of [b.left, b.right]) expect(side).toMatchObject({ unread: ['You are not signed in to this cluster'], signInFailure: expect.stringContaining('aws sso login') });
      });

      it('refuses what is no cluster or no namespace', async () => {
        await serveInv([...about(), [' ', list([])]]);
        expect((await compare(here('shop'), here('-A'))).statusCode).toBe(400);
        for (const bad of [here('shop', 'nope'), here('shop', 7), undefined, 'x']) expect([JSON.stringify(bad), (await compare(here('shop'), bad)).statusCode]).toEqual([JSON.stringify(bad), 404]);
      });
    });

    describe('ingest', () => {
      const ref = { resource: 'deployments', name: 'web', namespace: 'shop' };

      it('pulls the object and strips what the cluster added, so it can be applied again', async () => {
        await serveInv();
        const b = (await post('ingest', { objects: [ref] })).json();
        expect(b.items).toHaveLength(1);
        const text = b.items[0].text as string;
        expect(text).toContain('kind: Deployment');
        expect(text).toContain('name: web');
        expect(text).toContain('replicas: 2');
        for (const gone of ['uid:', 'resourceVersion', 'managedFields', 'creationTimestamp',
          'last-applied-configuration', 'status:']) {
          expect([gone, text.includes(gone)]).toEqual([gone, false]);
        }
      });

      it('goes by what you may read where the objects are, not in the namespace the context starts in', async () => {
        const nothing = 'Resources   Non-Resource URLs   Resource Names   Verbs\n';
        await serveInv([['can-i --list -n shop', ADMIN], ['can-i', nothing], ...ANSWERS.filter(([words]) => words !== 'can-i')]);
        const b = (await post('ingest', { objects: [ref] })).json();
        expect(b.notes.join(' ')).not.toContain('is not a type');
        expect(b.items.map((i: { name: string }) => i.name)).toEqual(['web']);
      });

      it('says once that a type is not yours to read, however many of its objects you ticked', async () => {
        await serveInv();
        const objects = ['a', 'b', 'c'].map((name) => ({ resource: 'virtualmachines', name, namespace: 'shop' }));
        const b = (await post('ingest', { objects })).json();
        expect(b.notes).toEqual(['virtualmachines is not a type this cluster serves and lets you read']);
      });

      it('calls the collection what the clusters list calls the cluster', async () => {
        const gke = { ...target, context: 'gke_my-project-123456_europe-west4_shop' };
        await serve({ targets: () => [gke, { ...target, id: 'other' }], binaryFor: () => ({ choice: { kind: 'latest' }, binary: invBinary, reason: 'r' }) });
        invBinary = await fakeKubectl({ answers: ANSWERS, stdout: '' });
        const b = (await post('ingest', { objects: [ref] })).json();
        expect(b.name).toMatch(/^shop · \d{4}-/);
        expect(b.source.context).toBe(gke.context);
      });

      it('says which transforms it applied and what each one did', async () => {
        await serveInv();
        const b = (await post('ingest', { objects: [ref] })).json();
        expect(b.items[0].applied).toContain('strip');
        // Formatting is NOT applied on the way in: the diff a reviewer sees must not be a reindent.
        expect(b.items[0].applied).not.toContain('format');
        const strip = b.items[0].groups.find((g: { id: string }) => g.id === 'strip');
        expect(strip.changes.map((c: { path: string }) => c.path)).toContain('metadata.uid');
      });

      it('records where every object came from, which is what a collection is', async () => {
        await serveInv();
        const b = (await post('ingest', { objects: [ref] })).json();
        expect(b.source).toMatchObject({ targetId: target.id, context: target.context });
        expect(typeof b.source.at).toBe('string');
        expect(b.items[0]).toMatchObject({ apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', namespace: 'shop' });
      });

      /*
       * Two ingests in one day used to come back as the same name, down to the character:
       * `docker-desktop · 2026-12-17` and `docker-desktop · 2026-12-17`. The id in the filename
       * told them apart and nothing on the screen did, so three of them in a sidebar were three
       * identical rows. The clock time is what a person reads to know which is the later one.
       */
      it('names two ingests of one cluster apart, down to the second', async () => {
        await serveInv();
        const first = (await post('ingest', { objects: [ref] })).json().name as string;
        expect(first.startsWith(`${target.context} · `)).toBe(true);
        expect(first).toMatch(/ \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        await new Promise((done) => setTimeout(done, 1100));
        const second = (await post('ingest', { objects: [ref] })).json().name as string;
        expect(second).not.toBe(first);
      });

      it('reads every object of one namespace in one command', async () => {
        await serveInv();
        await post('ingest', {
          objects: [ref, { resource: 'configmaps', name: 'settings', namespace: 'shop' }],
        });
        const gets = (await ranWith()).map((e) => e.argv.join(' '))
          .filter((a) => a.startsWith('get ') && a.includes('-o json'));
        expect(gets).toHaveLength(1);
        expect(gets[0]).toContain('deployments.apps/web');
        expect(gets[0]).toContain('configmaps/settings');
      });

      it('will not ingest a Secret, and says why rather than failing quietly', async () => {
        await serveInv();
        const b = (await post('ingest', { objects: [{ resource: 'secrets', name: 'db', namespace: 'shop' }] })).json();
        expect(b.items).toEqual([]);
        expect(b.notes.join(' ')).toContain('Secret');
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('secrets'))).toEqual([]);
      });

      it('ingests what it may read and leaves out what it may not, rather than refusing the lot', async () => {
        await serveInv();
        const b = (await post('ingest', {
          objects: [
            { resource: 'deployments', name: 'web', namespace: 'shop' },
            { resource: 'secrets', name: 'db', namespace: 'shop' },
          ],
        })).json();
        expect(b.items.map((i: { kind: string }) => i.kind)).toEqual(['Deployment']);
        expect(b.notes.join(' ')).toContain('Secret');
        expect((await ranWith()).filter((e) => e.argv.join(' ').includes('secrets'))).toEqual([]);
      });

      it('keeps what did come when one of them is gone by now', async () => {
        await serveInv(ANSWERS.map(([m, out]) => (m === '-o json' ? [m, out, 1] : [m, out])));
        const b = (await post('ingest', { objects: [{ resource: 'deployments', name: 'web', namespace: 'shop' }, { resource: 'configmaps', name: 'gone', namespace: 'shop' }] })).json();
        expect(b.items.map((i: { name: string }) => i.name)).toEqual(['web']);
        expect(b.notes.join(' ')).toMatch(/exited 1/);
      });

      it('lists the types it may read when one of them is refused', async () => {
        await serveInv(ANSWERS.map(([m, out]) => (m === '-o name' ? [m, out, 1] : [m, out])));
        const b = (await post('inventory', { types: ['configmaps', 'deployments.apps'], namespace: 'shop' })).json();
        expect(b.objects.map((o: { name: string }) => o.name)).toEqual(['settings', 'web']);
        // Apart from what else there is to say, or an empty list would look like there is nothing.
        expect(b.problem).toMatch(/exited 1/);
        expect(b.notes).toContain(b.problem);
      });

      it('refuses a reference that is not one, and builds every argument itself', async () => {
        await serveInv();
        for (const bad of [
          {}, { objects: [] }, { objects: 'x' }, { objects: [{ resource: 'configmaps' }] },
          { objects: [{ resource: 'configmaps', name: '../../etc/passwd' }] },
          { objects: [{ resource: '--raw', name: 'x' }] },
          { objects: [{ resource: 'configmaps', name: 'a', namespace: '-n' }] },
        ]) {
          expect([JSON.stringify(bad), (await post('ingest', bad)).statusCode])
            .toEqual([JSON.stringify(bad), 400]);
        }
      });

      const maps = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: `c${String(from + i)}`, namespace: 'shop' } }));
      const list = (items: object[]): string => JSON.stringify({ apiVersion: 'v1', kind: 'List', items });
      const ticked = (objects: { metadata: { name: string } }[]) => objects.map((o) => ({ resource: 'configmaps', name: o.metadata.name, namespace: 'shop' }));
      const upToJson = ANSWERS.slice(0, 3);
      /** What is said about the objects. This stand-in has no schemas, which is a note of its own. */
      const said = (b: { notes: string[] }): string[] => b.notes.filter((n) => !n.includes('schema index'));
      const reads = async (): Promise<string[]> => (await ranWith())
        .map((e) => e.argv.filter((a) => !/^--(kuberc|request-timeout)=/.test(a)).join(' '))
        .filter((a) => a.startsWith('get ') && a.includes('-o json'));

      /**
       * kubectl asks for named objects one after the other. On GKE, 160 of them took 30 seconds and
       * the list they are in 0.3.
       */
      it('reads the whole type when many of it are ticked, and keeps those', async () => {
        await serveInv([...upToJson, ['-o json', list(maps(0, 60))]]);
        const r = await post('ingest', { objects: ticked(maps(0, 51)) });
        expect(r.statusCode).toBe(200);
        expect(r.json().items.map((i: { name: string }) => i.name)).toEqual(maps(0, 51).map((o) => o.metadata.name));
        expect(said(r.json())).toEqual([]);
        expect(await reads()).toEqual(['get configmaps -n shop -o json']);
      });

      it.each<[string, NonNullable<RunDeps['run']>]>([
        ['was stopped', runCommand],
        ['was done by then, and says all is well', async (request) => {
          const receipt = await runCommand(request);
          return receipt.truncated ? { ...receipt, exitCode: 0, signal: null } : receipt;
        }],
      ])('asks for less when one answer is too big, and loses nothing: kubectl %s', async (_, run) => {
        const web = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web', namespace: 'shop' } };
        await serveInv([
          ...upToJson,
          [' configmaps,deployments.apps ', TOO_MUCH], [' configmaps ', TOO_MUCH],
          [' configmaps/', list(maps(0, 25))], [' deployments.apps', list([web])],
        ], undefined, { run });
        const b = (await post('ingest', { objects: [...ticked(maps(0, 25)), ref] })).json();
        expect(said(b)).toEqual([]);
        expect(b.items.map((i: { name: string }) => i.name)).toEqual([...maps(0, 25).map((o) => o.metadata.name), 'web']);
      });

      it('says how many of the ticked objects it did not get', async () => {
        await serveInv([...upToJson, ['-o json', list(maps(0, 30))]]);
        const b = (await post('ingest', { objects: ticked(maps(0, 35)) })).json();
        expect(b.items).toHaveLength(30);
        expect(said(b)).toEqual(['5 of 35 objects could not be read']);
      });

      it('says in a few words that the cluster took too long', async () => {
        await serveInv([...upToJson, ['-o json', '', NEVER]], undefined, { timeoutMs: 1500 });
        const b = (await post('ingest', { objects: ticked(maps(1000, 1020)) })).json();
        expect(b.items).toEqual([]);
        expect(b.notes[0]).toBe('20 of 20 objects could not be read');
        expect(b.notes[1]).toMatch(/^`kubectl get configmaps\/c1000 .*…` took longer than 1.5 seconds$/);
        expect(b.notes[1].length).toBeLessThan(180);
      });

      /**
       * The preference can lower the ceiling, never raise it. Truncation is honest: the answer
       * carries the limit that was applied and the number of objects it left out, in numbers.
       */
      it('truncates to the preference and says what it left out', async () => {
        const TWO = JSON.stringify({
          apiVersion: 'v1',
          kind: 'List',
          items: [
            { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c0', namespace: 'shop' }, data: { a: '1' } },
            { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c1', namespace: 'shop' }, data: { b: '2' } },
          ],
        });
        await serveInv(
          [['api-resources', CATALOGUE], ['--raw /apis', APIS], ['can-i', ADMIN], ['-o json', TWO]],
          prefsAt(2),
        );
        const r = await post('ingest', {
          objects: [
            { resource: 'configmaps', name: 'c0', namespace: 'shop' },
            { resource: 'configmaps', name: 'c1', namespace: 'shop' },
            { resource: 'configmaps', name: 'c2', namespace: 'shop' },
          ],
        });
        expect(r.statusCode).toBe(200);
        expect(r.json().items).toHaveLength(2);
        expect(r.json().notes).toContain('1 of 3 objects were left out: the ingest limit is 2');
        // The third ref was never asked of the cluster: the limit bounds the request itself.
        const gets = (await ranWith()).map((e) => e.argv.join(' '))
          .filter((a) => a.startsWith('get ') && a.includes('-o json'));
        expect(gets).toHaveLength(1);
        expect(gets[0]).not.toContain('configmaps/c2');
      });

      /**
       * The same trap as the schema pipeline, one level up and with higher stakes: ingest reads
       * REAL OBJECTS, and the retained copy of one has been through the document reducers.
       */
      it('parses what kubectl wrote, not the copy the redactor reduced', async () => {
        const CM = JSON.stringify({
          apiVersion: 'v1',
          kind: 'List',
          items: [{
            apiVersion: 'v1',
            kind: 'ConfigMap',
            metadata: { name: 'settings', namespace: 'shop', uid: 'u' },
            data: { 'ca.crt': '-----BEGIN CERTIFICATE-----\nMIIBkTCB+w==\n-----END CERTIFICATE-----\n' },
          }],
        });
        // The premise: the retained copy of this object loses the certificate to the PEM scrub.
        expect(redactText(CM, { literals: [], secretContext: false }).redacted).toContain('pem');

        await serveInv([...ANSWERS.slice(0, 4), ['-o json', CM]]);
        const b = (await post('ingest', { objects: [{ resource: 'configmaps', name: 'settings', namespace: 'shop' }] })).json();
        expect(b.items[0].text).toContain('BEGIN CERTIFICATE');
        expect(b.items[0].text).not.toContain('[redacted]');
      });
    });
  });

  /* ------------------------------------------------- enhance */

  describe('POST /v1/manifest/enhance', () => {
    const LIVE_POD = [
      'apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: settings',
      '  uid: df50086d-5f75-40db-9559-76d12c42c820', '  resourceVersion: "99"',
      'data:', '  a: "1"', '',
    ].join('\n');

    const enhancePost = (payload: unknown) => app.inject({
      method: 'POST',
      url: '/v1/manifest/enhance',
      headers: { host: host(), authorization: `Bearer ${token}` },
      payload: payload as object,
    });

    it('reports every group and applies only what was asked for, with no cluster at all', async () => {
      await serve();
      const b = (await enhancePost({ text: LIVE_POD })).json();
      expect(b.groups.map((g: { id: string }) => g.id)).toEqual(['strip', 'empty', 'labels', 'format']);
      expect(b.text).toBe(LIVE_POD);
      expect(b.applied).toEqual([]);
      expect(b.local).toBe(true);
    });

    it('applies the groups the caller ticked', async () => {
      await serve();
      const b = (await enhancePost({ text: LIVE_POD, apply: ['strip', 'labels'] })).json();
      expect(b.text).not.toContain('resourceVersion');
      expect(b.text).toContain('app.kubernetes.io/name: settings');
      expect(b.applied).toEqual(['strip', 'labels']);
    });

    it('refuses a transform nobody wrote', async () => {
      await serve();
      const r = await enhancePost({ text: LIVE_POD, apply: ['rm -rf'] });
      expect(r.statusCode).toBe(400);
      expect(r.json().reason).toContain('strip');
    });

    it('refuses a body that is not one', async () => {
      await serve();
      for (const bad of [{}, { text: 7 }, { text: LIVE_POD, apply: 'strip' }, { text: 'a'.repeat(4 * 1024 * 1024 + 1) }]) {
        expect([JSON.stringify(bad).slice(0, 40), (await enhancePost(bad)).statusCode])
          .toEqual([JSON.stringify(bad).slice(0, 40), 400]);
      }
    });
  });

  /* ------------------------------------------------- cluster validation */

  /**
   * THE ONE THING HERE THAT TOUCHES A LIVE CLUSTER.
   *
   * It is a write-shaped command and the gate treats it as one, which is what makes it opt-in per
   * use rather than a preference: the route cannot run it without an approval that is an HMAC over
   * exactly these words, and the 409 that asks for one carries the warning. There is no second
   * route and no flag that skips it.
   */
  describe('kubectl edit: POST /v1/edit and /v1/targets/:id/manifest/replace', () => {
    const LIVE = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app\n  namespace: shop\n  resourceVersion: "7"\ndata:\n  a: b\n';
    let binary!: Binary;
    const serveEdit = async (plan: Plan): Promise<void> => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }) });
      binary = await fakeKubectl(plan);
    };
    const post = (url: string, payload: unknown) => app.inject({
      method: 'POST', url, headers: { host: host(), authorization: `Bearer ${token}` }, payload: payload as object,
    });
    const replace = (payload: unknown, how = 'replace') => post(`/v1/targets/${target.id}/manifest/${how}`, payload);

    it('reads the object, and says which one it is', async () => {
      await serveEdit({ stdout: LIVE });
      const r = await post('/v1/edit', { text: 'edit cm {{name}} -n shop', vars: { name: 'app' } });
      expect(r.statusCode).toBe(200);
      expect(r.json().editing).toEqual({ kind: 'ConfigMap', name: 'app', namespace: 'shop' });
      expect(r.json().display.stdout).toBe(LIVE);
      expect((await ranWith())[0]?.argv.filter((a) => !a.startsWith('--'))).toEqual(['get', '-o', 'yaml', 'cm', 'app', '-n', 'shop']);
    });

    it('asks before it reads a Secret, like the get that it is', async () => {
      await serveEdit({ stdout: LIVE });
      const r = await post('/v1/edit', { text: 'kubectl edit secret app' });
      expect([r.statusCode, r.json().argv]).toEqual([409, ['get', '-o', 'yaml', 'secret', 'app']]);
      expect(await ranWith()).toEqual([]);
    });

    it('refuses one it cannot do, and says nothing is being edited when the get failed', async () => {
      await serveEdit({ stderr: 'not found', exit: 1 });
      const r = await post('/v1/edit', { text: 'kubectl edit -f /tmp/x.yaml' });
      expect([r.statusCode, r.json().reason]).toEqual([400, expect.stringContaining('-f')]);
      const missing = await post('/v1/edit', { text: 'kubectl edit cm app' });
      expect([missing.statusCode, missing.json().exitCode, missing.json().editing]).toEqual([200, 1, undefined]);
      // Only the page has an editor. Anybody else who runs it is told.
      expect((await post('/v1/run', { text: 'kubectl edit cm app' })).json().reason).toMatch(/editor/);
    });

    it('puts it back with replace, once somebody has said yes to exactly that', async () => {
      await serveEdit({ readStdin: true, stdout: LIVE });
      const asked = await replace({ text: LIVE });
      expect([asked.statusCode, asked.json().argv]).toEqual([409, ['replace', '-o', 'yaml', '-f', '-']]);
      expect(asked.json().where.objects).toEqual([{ kind: 'ConfigMap', name: 'app', namespace: 'shop' }]);
      expect(asked.json().warning.points.join(' ')).toMatch(/removed.*somebody.*changed/s);
      expect((await replace({ text: LIVE, approval: yesTo(['apply', '-f', '-'], token, LIVE) })).statusCode).toBe(409);
      expect(await ranWith()).toEqual([]);
      const r = await replace({ text: LIVE, approval: approvalToken(asked.json().approve, token) });
      expect([r.statusCode, r.json().display.stdout]).toEqual([200, LIVE]);
      expect(await fs.readFile(stdinLogPath(), 'utf8')).toBe(LIVE);
      // What it prints is the object, which may be a Secret.
      expect(r.json().stdout).not.toContain('a: b');
    });

    it('tries it as a server dry run', async () => {
      await serveEdit({ readStdin: true });
      expect((await replace({ text: LIVE }, 'replace-dry-run')).json().argv).toEqual(['replace', '--dry-run=server', '-f', '-']);
    });

    it('sends nothing without the version that says what was changed, or with a second object', async () => {
      await serveEdit({});
      for (const [text, why] of [
        [LIVE.replace('  resourceVersion: "7"\n', ''), /resourceVersion/], [`${LIVE}---\n${LIVE}`, /one object/],
      ] as const) {
        const r = await replace({ text });
        expect([r.statusCode, r.json().reason]).toEqual([400, expect.stringMatching(why)]);
      }
    });
  });

  describe('POST /v1/targets/:id/manifest/apply', () => {
    const POD = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n';

    let applyBinary!: Binary;
    const serveApply = async (): Promise<void> => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary: applyBinary, reason: 'r' }) });
      applyBinary = await fakeKubectl({ readStdin: true, stdout: 'pod/web created\n' });
    };

    const post = (url: string, payload: unknown) => app.inject({
      method: 'POST', url,
      headers: { host: host(), authorization: `Bearer ${token}` },
      payload: payload as object,
    });
    const apply = (payload: unknown, id: string = target.id) =>
      post(`/v1/targets/${id}/manifest/apply`, payload);

    it('asks first, and says what a write to the cluster means rather than borrowing the dry-run words', async () => {
      await serveApply();
      const r = await apply({ text: POD });
      expect(r.statusCode).toBe(409);
      const b = r.json();
      expect(b.error).toBe('confirmation-required');
      // No --dry-run anywhere: this is the real thing.
      expect(b.argv).toEqual(['apply', '-f', '-']);
      expect(b.warning.head).toContain('writes to the cluster');
      const points = (b.warning.points as string[]).join(' ');
      // The part of apply that surprises people. Measured: on an object that apply never touched,
      // a field that is left out stays.
      expect(points).toContain('only removed when an earlier apply put it there');
      expect(points).toContain('no undo');
      expect(await ranWith()).toEqual([]);
    });

    it('does not ask about a text that has no object in it', async () => {
      await serveApply();
      for (const text of ['hello', '- a\n- b\n', '# only a remark\n', 'metadata:\n  name: web\n']) for (const how of ['apply', 'dry-run']) {
        const r = await post(`/v1/targets/${target.id}/manifest/${how}`, { text });
        expect([text, r.statusCode, r.json()]).toEqual([text, 400, { error: 'bad-manifest', reason: 'there is no object in this text: each needs at least a kind' }]);
      }
    });

    it('says which objects would be written, and in which namespaces', async () => {
      await serveApply();
      const two = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n  namespace: shop\n---\n'
        + 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: b\n';
      const { where } = (await apply({ text: two })).json();
      expect(where).toMatchObject({ namespaces: ['shop', target.namespace], from: 'manifest' });
      expect(where.objects).toEqual([
        { kind: 'ConfigMap', name: 'a', namespace: 'shop' },
        { kind: 'ConfigMap', name: 'b', namespace: target.namespace },
      ]);
    });

    /*
      The one that matters. The approval is an HMAC over the exact frozen argv, so a confirmation
      a person gave to a dry run cannot be replayed to write to their cluster. If this ever passes
      by accident, "validate against the cluster" becomes a way to apply without being asked.
    */
    it('gets as long as any other change, and a try as long as a read', async () => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary: applyBinary, reason: 'r' }), timeoutMs: 1000, changeTimeoutMs: 60_000 });
      applyBinary = await fakeKubectl({ readStdin: true, sleepMs: 2500, stdout: 'pod/web created\n' });
      const [real, dry] = await Promise.all((['apply', 'dry-run'] as const).map(async (action) => {
        const url = `/v1/targets/${target.id}/manifest/${action}`;
        const { argv } = (await post(url, { text: POD })).json();
        return (await post(url, { text: POD, approval: yesTo(argv, token, POD) })).json();
      }));
      expect([real.timedOut, real.exitCode, dry.timedOut]).toEqual([false, 0, true]);
    }, 20_000);

    it('lets the cluster do it for an object that is too large for a plain apply, and says so', async () => {
      await serveApply();
      const big = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: big\ndata:\n  a: ${'x'.repeat(1_500_000)}\n`;
      const asked = await apply({ text: big });
      expect([asked.statusCode, asked.json().argv]).toEqual([409, ['apply', '--server-side', '-f', '-']]);
      expect(asked.json().warning.points.join(' ')).toMatch(/too large for a plain apply/);
      const r = await apply({ text: big, approval: approvalToken(asked.json().approve, token) });
      expect([r.statusCode, r.json().command, r.json().stdinBytes]).toEqual([200, 'kubectl apply --server-side -f -', big.length]);
      const dry = await post(`/v1/targets/${target.id}/manifest/dry-run`, { text: big });
      expect(dry.json().argv).toEqual(['apply', '--server-side', '--dry-run=server', '-f', '-']);
      expect(dry.json().warning.head).toContain('A server dry-run is not a read');
    });

    it('takes it from the command line too', async () => {
      await serveApply();
      const big = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: big\ndata:\n  a: ${'x'.repeat(1_500_000)}\n`;
      const text = 'kubectl apply --server-side -f -';
      const asked = await post('/v1/run', { text, manifest: big, targetId: target.id });
      expect([asked.statusCode, asked.json().warning?.points.join(' ')]).toEqual([409, expect.stringMatching(/--server-side/)]);
      const r = await post('/v1/run', { text, manifest: big, targetId: target.id, approval: approvalToken(asked.json().approve, token) });
      expect([r.statusCode, r.json().stdinBytes]).toEqual([200, big.length]);
    });

    it('refuses an approval of what was in the editor before', async () => {
      await serveApply();
      const approval = approvalToken((await apply({ text: POD })).json().approve, token);
      const r = await apply({ text: POD.replace('web', 'other'), approval });
      expect([r.statusCode, r.json().where.objects[0].name]).toEqual([409, expect.stringContaining('other')]);
      expect(await ranWith()).toEqual([]);
      expect((await apply({ text: POD, approval })).statusCode).toBe(200);
    });

    it('refuses an approval that was issued for the dry run', async () => {
      await serveApply();
      const dryArgv = (await post(`/v1/targets/${target.id}/manifest/dry-run`, { text: POD })).json().argv as string[];
      const r = await apply({ text: POD, approval: yesTo(dryArgv, token, POD) });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('confirmation-required');
      expect(await ranWith()).toEqual([]);
    });

    it('refuses an approval issued for a different manifest\'s command', async () => {
      await serveApply();
      const r = await apply({ text: POD, approval: yesTo(['apply', '-f', '/tmp/x'], token, POD) });
      expect(r.statusCode).toBe(409);
      expect(await ranWith()).toEqual([]);
    });

    it('runs it once an approval over exactly those words is presented', async () => {
      await serveApply();
      const argv = (await apply({ text: POD })).json().argv as string[];
      const r = await apply({ text: POD, approval: yesTo(argv, token, POD) });
      expect(r.statusCode).toBe(200);
      expect(r.json().exitCode).toBe(0);
      const ran = await ranWith();
      expect(ran[0]?.argv.filter((a) => !a.startsWith('--kuberc=') && !a.startsWith('--request-timeout=')))
        .toEqual(['apply', '-f', '-']);
    });

    it('sends the manifest on standard input, so it never becomes a file', async () => {
      await serveApply();
      const argv = (await apply({ text: POD })).json().argv as string[];
      await apply({ text: POD, approval: yesTo(argv, token, POD) });
      expect(await fs.readFile(stdinLogPath(), 'utf8')).toBe(POD);
    });

    it('refuses an empty manifest and an unknown target', async () => {
      await serveApply();
      expect((await apply({ text: '   ' })).statusCode).toBe(400);
      expect((await apply({ text: POD }, 'nope')).statusCode).toBe(404);
    });
  });

  describe('POST /v1/targets/:id/manifest/dry-run', () => {
    const POD = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\n';

    let dryBinary!: Binary;
    const serveDry = async (): Promise<void> => {
      await serve({ binaryFor: () => ({ choice: { kind: 'latest' }, binary: dryBinary, reason: 'r' }) });
      dryBinary = await fakeKubectl({ readStdin: true, stdout: 'pod/web created (server dry run)\n' });
    };

    const dryRun = (payload: unknown, id: string = target.id) => app.inject({
      method: 'POST',
      url: `/v1/targets/${id}/manifest/dry-run`,
      headers: { host: host(), authorization: `Bearer ${token}` },
      payload: payload as object,
    });

    it('asks for a confirmation and says what a dry run actually does', async () => {
      await serveDry();
      const r = await dryRun({ text: POD });
      expect(r.statusCode).toBe(409);
      const b = r.json();
      expect(b.error).toBe('confirmation-required');
      expect(b.argv).toEqual(['apply', '--dry-run=server', '-f', '-']);
      // Not "potentially unsafe", which says nothing about what to weigh.
      expect(b.warning.head).toContain('admission webhooks');
      expect(b.warning.points.join(' ')).toContain('arbitrary code written by whoever installed them');
      expect(b.warning.points.join(' ')).toContain('audit log');
      expect(b.warning.head.toLowerCase()).not.toContain('potentially unsafe');
      // Nothing ran.
      expect(await ranWith()).toEqual([]);
    });

    it('runs it once an approval over exactly those words is presented', async () => {
      await serveDry();
      const argv = (await dryRun({ text: POD })).json().argv as string[];
      const r = await dryRun({ text: POD, approval: yesTo(argv, token, POD) });
      expect(r.statusCode).toBe(200);
      expect(r.json().exitCode).toBe(0);
      expect(r.json().display.stdout).toContain('server dry run');
      const ran = await ranWith();
      expect(ran[0]?.argv.filter((a) => !a.startsWith('--kuberc=') && !a.startsWith('--request-timeout=')))
        .toEqual(['apply', '--dry-run=server', '-f', '-']);
    });

    it('sends the manifest on standard input, so it never becomes a file', async () => {
      await serveDry();
      const argv = (await dryRun({ text: POD })).json().argv as string[];
      await dryRun({ text: POD, approval: yesTo(argv, token, POD) });
      expect(await fs.readFile(stdinLogPath(), 'utf8')).toBe(POD);
    });

    /**
     * A manifest is the user's own document and may hold a stringData block. The receipt records
     * that bytes went in and how many, and nothing of what they were.
     */
    it('records the size of what was piped in and never the content', async () => {
      await serveDry();
      const secret = 'apiVersion: v1\nkind: Secret\nstringData:\n  password: hunter2\n';
      const argv = (await dryRun({ text: secret })).json().argv as string[];
      const r = await dryRun({ text: secret, approval: yesTo(argv, token, secret) });
      expect(r.json().stdinBytes).toBe(Buffer.byteLength(secret, 'utf8'));
      expect(JSON.stringify(r.json())).not.toContain('hunter2');
    });

    it('refuses an approval computed over a different argv', async () => {
      await serveDry();
      const r = await dryRun({ text: POD, approval: yesTo(['apply', '-f', '-'], token, POD) });
      expect(r.statusCode).toBe(409);
      expect(await ranWith()).toEqual([]);
    });

    it('takes the argv from nowhere but itself', async () => {
      await serveDry();
      // Whatever a caller puts in the body, the words are the route's own.
      const r = await dryRun({ text: POD, argv: ['delete', 'pods', '--all'], command: 'kubectl delete pods --all' });
      expect(r.json().argv).toEqual(['apply', '--dry-run=server', '-f', '-']);
    });

    it('refuses a body that is not a manifest', async () => {
      await serveDry();
      for (const bad of [{}, { text: '' }, { text: '   ' }, { text: 42 }, { text: POD, approval: 7 }]) {
        expect([JSON.stringify(bad), (await dryRun(bad)).statusCode]).toEqual([JSON.stringify(bad), 400]);
      }
      expect((await dryRun({ text: POD }, 'nope')).statusCode).toBe(404);
    });

    it('answers 401 without the bearer, like every other route', async () => {
      await serveDry();
      const r = await app.inject({
        method: 'POST', url: `/v1/targets/${target.id}/manifest/dry-run`,
        headers: { host: host() }, payload: { text: POD },
      });
      expect(r.statusCode).toBe(401);
    });
  });
});

describe.skipIf(process.platform === 'win32')('the kuberc one run is given', () => {
  // The least-privilege half of the credential-plugin design: the allowlist a run carries names
  // the plugin THAT target needs, so a run against a cluster needing none carries DenyAll even
  // when another target's plugin is granted. The route has to pass the target for that to be
  // possible at all, which is what this pins.
  let app: FastifyInstance;

  afterEach(async () => { await app?.close(); });

  it('asks for a kuberc per run, naming the target that run resolved', async () => {
    const binary = await fakeKubectl({ stdout: 'ok\n' });
    const tokenPath = path.join(dir, 'token2');
    const token = await issueToken(tokenPath);
    const asked: string[] = [];
    const other = { ...target, id: 'other', context: 'other-ctx' };
    const kubercs: Record<string, string> = {};
    for (const ctx of [target.context, other.context]) {
      const f = path.join(dir, `kuberc-${ctx}`);
      await fs.writeFile(f, 'apiVersion: kubectl.config.k8s.io/v1beta1\nkind: Preference\ncredentialPluginPolicy: DenyAll\n');
      kubercs[ctx] = f;
    }
    app = createService({
      tokenPath,
      bindHost: '127.0.0.1',
      run: {
        targets: () => [target, other],
        binaryFor: () => ({ choice: { kind: 'latest' as const }, binary, reason: 'the only kubectl in this test' }),
        resolvedPath: () => resolved,
        kubercPath: (t) => { asked.push(t.context); return kubercs[t.context]!; },
        kubeconfigPaths: () => [userKubeconfig],
        env: () => ({ HOME: os.homedir(), PATH: resolved.path.join(path.delimiter) }),
        timeoutMs: 5000,
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const host = `127.0.0.1:${(app.server.address() as net.AddressInfo).port}`;
    const post = (targetId: string) => app.inject({
      method: 'POST', url: '/v1/run',
      headers: { host, authorization: `Bearer ${token}` },
      payload: { text: 'kubectl get pods', targetId },
    });

    const a = await post(target.id);
    expect(a.statusCode).toBe(200);
    expect(flagRegion((a.json() as Receipt).argv)).toContain(`--kuberc=${kubercs[target.context]}`);
    const b = await post('other');
    expect(b.statusCode).toBe(200);
    expect(flagRegion((b.json() as Receipt).argv)).toContain(`--kuberc=${kubercs[other.context]}`);

    // Asked once per run, with that run's own target: not once at launch for all of them.
    expect(asked).toEqual([target.context, other.context]);
  });
});
