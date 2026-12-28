import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../src/auth.js';
import type { Binary, ResolvedPath } from '../src/binaries.js';
import { freeze } from '../src/command.js';
import { approvalToken } from '../src/gate.js';
import type { Target } from '../src/kubeconfig.js';
import { RefusedError, storable, whatIsAsked } from '../src/run.js';
import type { RunDeps, ServiceOptions } from '../src/options.js';
import { createService } from '../src/service.js';
import { listRuns, readRun } from '../src/store.js';
import {
  createStreamRegistry, MAX_STREAM_MS, startStream, type StreamFrame, type StreamRequest,
} from '../src/stream.js';

const SECRET = '9f'.repeat(32);
const target: Target = { id: 'prod', context: 'prod-ctx', namespace: 'default', server: 'https://example.invalid' };

/** A yes to this command on that cluster, with what goes into it. */
const yesTo = (argv: string[], key: string = SECRET, stdin?: string): string =>
  approvalToken(whatIsAsked({ argv, target, ...(stdin !== undefined && { stdin }) }), key);

let dir: string;
let upstream: http.Server;
let upstreamPort: number;
let userKubeconfig: string;
let kubercPath: string;
let resolved: ResolvedPath;

/** What the kubectl stand-in does once it is running. */
type Plan = {
  upstreamPort?: number;
  /** One line per tick, this many milliseconds apart. `{n}` becomes the tick number. */
  line?: string;
  everyMs?: number;
  /** Stop after this many lines and exit with `exit`; absent means "go until killed". */
  lines?: number;
  exit?: number;
  /** Write these to stderr before the first tick. */
  stderr?: string;
  /** Ask the cluster for this first, through the capture proxy. */
  asks?: string;
  /** What `kubectl proxy` writes to stderr, where a sign-in program has its say as well. */
  proxySays?: string;
  /** Ignore SIGTERM, which is what the SIGKILL backstop exists for. */
  ignoreTerm?: boolean;
  /** Write these exact chunks to stdout, with no newline added, one per tick. */
  chunks?: string[];
  /** Be a shell instead: say what terminal it has, answer each line, `exit N` to leave. */
  shell?: boolean;
};

const controlPath = () => path.join(dir, 'plan.json');

/**
 * A kubectl stand-in that writes over time: `proxy` announces a port and hangs (layer A), anything
 * else follows the plan. Driven by a control file, because the runner builds the child environment
 * from scratch and nothing of the test's own would survive into it.
 */
async function fakeKubectl(plan: Plan): Promise<Binary> {
  if (process.execPath.includes(' ')) throw new Error('this test needs a node path without spaces');
  await fs.writeFile(controlPath(), JSON.stringify({ upstreamPort, ...plan }));
  const bin = path.join(dir, 'kubectl');
  await fs.writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(controlPath())}, 'utf8'));
const argv = process.argv.slice(2);
if (argv[0] === 'proxy') {
  if (plan.proxySays) process.stderr.write(plan.proxySays);
  console.log('Starting to serve on 127.0.0.1:' + plan.upstreamPort);
  setInterval(() => {}, 1 << 30);
  return;
}
fs.appendFileSync(${JSON.stringify(path.join(dir, 'argv.log'))}, JSON.stringify({ argv, env: process.env }) + '\\n');
if (plan.shell) {
  const size = () => process.stdout.isTTY ? process.stdout.columns + 'x' + process.stdout.rows : 'no terminal';
  console.log('size ' + size() + ' stdin ' + Boolean(process.stdin.isTTY) + ' TERM ' + process.env.TERM);
  process.stdout.on('resize', () => console.log('now ' + size()));
  require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
    if (l.startsWith('exit ')) process.exit(Number(l.slice(5)));
    console.log('got <' + l + '>');
  });
  return;
}
if (plan.asks) {
  const server = /server:\\s*(\\S+)/.exec(fs.readFileSync(process.env.KUBECONFIG, 'utf8'))[1];
  require('node:http').get(server + plan.asks, (res) => { res.resume(); });
}
if (plan.ignoreTerm) process.on('SIGTERM', () => {});
if (plan.stderr) process.stderr.write(plan.stderr);
let n = 0;
const tick = () => {
  n++;
  if (plan.chunks) {
    if (n <= plan.chunks.length) process.stdout.write(plan.chunks[n - 1]);
  } else {
    process.stdout.write((plan.line || 'tick {n}').replace('{n}', String(n)) + '\\n');
  }
  const total = plan.chunks ? plan.chunks.length : plan.lines;
  if (total !== undefined && n >= total) {
    clearInterval(timer);
    process.exitCode = plan.exit || 0;
    // Left open for a moment so a queued write is not discarded with the pipe.
    setTimeout(() => {}, 50);
  }
};
const timer = setInterval(tick, plan.everyMs || 30);
tick();
`, { mode: 0o755 });
  return { path: bin, version: 'v1.36.1', managed: false };
}

type Ran = { argv: string[]; env: Record<string, string> };
async function ranWith(): Promise<Ran[]> {
  try {
    return (await fs.readFile(path.join(dir, 'argv.log'), 'utf8'))
      .split('\n').filter(Boolean).map((l) => JSON.parse(l) as Ran);
  } catch {
    return [];
  }
}

function request(binary: Binary, over: Partial<StreamRequest> = {}): StreamRequest {
  return {
    argv: freeze('kubectl logs -f web-1'),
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

/** A sink that records every frame, plus the text of each stream as the page would see it. */
function sink() {
  const frames: StreamFrame[] = [];
  const text = (stream: 'stdout' | 'stderr') =>
    frames.filter((f) => f.type === 'out' && f.stream === stream).map((f) => (f as { text: string }).text).join('');
  return {
    frames,
    text,
    send: (f: StreamFrame) => { frames.push(f); },
    ended: () => frames.find((f) => f.type === 'ended') as undefined | Extract<StreamFrame, { type: 'ended' }>,
  };
}

const isRunning = (pid: number | undefined): boolean => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(ok: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 20) {
    if (await ok()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return await ok();
}

/** Wait until none of this test's kubectl stand-ins is left, layer A included. */
const untilGone = (ms = 6000) => waitFor(async () => (await stillRunning()) === 0, ms);

/** How many of this test's kubectl stand-ins are still alive, layer A included. */
async function stillRunning(): Promise<number> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { stdout } = await promisify(execFile)('/bin/ps', ['-A', '-o', 'pid=,command=']);
  return stdout.split('\n').filter((l) => l.includes(path.join(dir, 'kubectl'))).length;
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'streamtest-'));
  upstream = http.createServer((req, res) => {
    if (/refused/.test(req.url ?? '')) res.statusCode = 401;
    if (/unsigned/.test(req.url ?? '')) res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ kind: 'PodList', apiVersion: 'v1', items: [] }));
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

// The kubectl stand-in is a shebang script, which Windows cannot execute.
describe.skipIf(process.platform === 'win32')('startStream', () => {
  it('sends output as it arrives rather than all at the end', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 4, everyMs: 40 }), {}), s.send);
    // Frames before the child has finished: the whole point.
    await waitFor(() => s.text('stdout').includes('tick 2'));
    expect(s.ended()).toBeUndefined();
    const receipt = await live.done;
    expect(s.text('stdout')).toBe('tick 1\ntick 2\ntick 3\ntick 4\n');
    expect(receipt.stream?.reason).toBe('completed');
    expect(receipt.exitCode).toBe(0);
  });

  it('says what it started with before any output', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 1 })), s.send);
    const first = s.frames[0];
    expect(first?.type).toBe('started');
    expect((first as { id: string }).id).toBe(live.id);
    expect((first as { command: string }).command).toBe('kubectl logs -f web-1');
    expect((first as { shape: unknown }).shape).toEqual({ format: 'log' });
    await live.done;
  });

  /** What a table that somebody keeps up to date is started with, and what it says it is. */
  const watched = async (command: string, more: Partial<StreamRequest> = { changes: true }) => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 1 }), { argv: freeze(command), ...more }), s.send);
    await live.done;
    return { argv: (await ranWith()).at(-1)!.argv, shape: (s.frames[0] as { shape?: object }).shape };
  };

  it('has kubectl say what happened to each row, for whoever keeps a table up to date', async () => {
    const { argv, shape } = await watched('kubectl get pods -n shop -w');
    expect(argv).toEqual(['get', '--output-watch-events=true', '--request-timeout=0', expect.stringMatching(/^--kuberc=/), 'pods', '-n', 'shop', '-w']);
    expect(shape).toEqual({ format: 'table', kind: 'pods', namespace: 'shop', changes: true });
    expect((await watched('kubectl get pods --watch-only -o wide')).shape).toHaveProperty('changes', true);
  });

  it('leaves what kubectl prints as it is for anybody else, and for what is no table', async () => {
    const asked: [string, Partial<StreamRequest>?][] = [
      ['kubectl get pods -w', {}],
      ...['get pods -w -o yaml', 'get pods -w -o name', 'get pods -w --no-headers', 'events -w', 'logs -f web-1',
        // They want to read it, and with the last two kubectl does not take it.
        'get pods -w --output-watch-events', 'get pods --watch=false', 'get pods -w=false'].map((c): [string] => [`kubectl ${c}`]),
    ];
    for (const [command, more] of asked) {
      const { argv, shape } = await watched(command, more);
      expect(argv, command).not.toContain('--output-watch-events=true');
      expect(shape ?? {}, command).not.toHaveProperty('changes');
    }
  });

  /*
   * The gate, unchanged, on the streaming path. `classify` is called by `prepareExec`, which both
   * transports share: these assert that sharing it is what actually happens.
   */
  it('refuses what the gate rejects, and spawns nothing', async () => {
    const s = sink();
    const binary = await fakeKubectl({ lines: 1 });
    await expect(startStream(request(binary, { argv: freeze('kubectl config view') }), s.send))
      .rejects.toThrow(RefusedError);
    expect(await ranWith()).toEqual([]);
    expect(s.frames).toEqual([]);
  });

  it('refuses a confirm-first command with no approval, and runs it with one', async () => {
    const binary = await fakeKubectl({ lines: 1 });
    // `logs -f` is a read; the word cobra eats before the verb is what makes this one a confirm.
    const confirmable = freeze('kubectl -f web-1 logs');
    const s1 = sink();
    await expect(startStream(request(binary, { argv: confirmable }), s1.send)).rejects.toMatchObject({
      kind: 'confirmation-required',
    });
    expect(await ranWith()).toEqual([]);
    const s2 = sink();
    const live = await startStream(
      request(binary, { argv: confirmable, approval: yesTo(confirmable) }), s2.send);
    await live.done;
    expect((await ranWith())[0]!.argv).toContain('logs');
  });

  it('executes the exact argv it classified, with no deadline flag and no shell', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 1 })), s.send);
    await live.done;
    const ran = (await ranWith())[0]!;
    expect(ran.argv).toEqual(['logs', '--request-timeout=0', `--kuberc=${kubercPath}`, '-f', 'web-1']);
    // Built from scratch: nothing of the parent's kubeconfig or kuberc reaches it.
    expect(ran.env.KUBERC).toBeUndefined();
    expect(ran.env.KUBECONFIG).not.toBe(userKubeconfig);
  });

  /* ------------------------------------------------------------------ how it ends */

  it('stops on request, and the child is gone before `done` resolves', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ everyMs: 30 })), s.send);
    await waitFor(() => s.text('stdout').includes('tick 2'));
    const pid = (s.frames[0] as { pid?: number }).pid;
    expect(isRunning(pid)).toBe(true);
    await live.stop('stopped');
    const receipt = await live.done;
    expect(receipt.stream?.reason).toBe('stopped');
    expect(isRunning(pid)).toBe(false);
    expect(s.ended()?.reason).toBe('stopped');
  });

  it('SIGKILLs a child that ignores SIGTERM', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ everyMs: 30, ignoreTerm: true })), s.send);
    await waitFor(() => s.text('stdout').includes('tick 2'));
    const pid = (s.frames[0] as { pid?: number }).pid;
    await live.stop('stopped');
    await live.done;
    expect(isRunning(pid)).toBe(false);
  }, 15000);

  it('ends at the ceiling, and says that is why', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ everyMs: 30 }), { ceilingMs: 250 }), s.send);
    const receipt = await live.done;
    expect(receipt.stream?.reason).toBe('deadline');
    expect(receipt.timedOut).toBe(true);
  }, 15000);

  it('cannot be asked for a longer ceiling than the one the service sets', async () => {
    const s = sink();
    const live = await startStream(
      request(await fakeKubectl({ lines: 1 }), { ceilingMs: MAX_STREAM_MS * 10 }), s.send);
    await live.done;
    expect(live.ceilingMs).toBe(MAX_STREAM_MS);
  });

  it('records the exit code of a child that ended by itself', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 2, exit: 1, stderr: 'error: unexpected EOF\n' })), s.send);
    const receipt = await live.done;
    expect(receipt.exitCode).toBe(1);
    expect(receipt.stream?.reason).toBe('completed');
    expect(s.text('stderr')).toContain('unexpected EOF');
  });

  it('leaves no kubectl behind, layer A included', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ everyMs: 30 })), s.send);
    await waitFor(() => s.text('stdout').includes('tick 2'));
    expect(await stillRunning()).toBeGreaterThan(0);
    await live.stop('stopped');
    await live.done;
    expect(await stillRunning()).toBe(0);
  }, 15000);

  /* ------------------------------------------------------------------ what reaches the page */

  it('redacts on the way through, across a read boundary', async () => {
    const body = 'MIIBOGIBAAJBAKJQWERTYUIOPASDFGH1234567890';
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      everyMs: 40,
      chunks: ['-----BEGIN RSA PRIVATE KEY-----\n', body + '\n', '-----END RSA PRIVATE KEY-----\nready\n'],
    })), s.send);
    const receipt = await live.done;
    expect(s.text('stdout')).not.toContain(body);
    expect(s.text('stdout')).toContain('ready');
    expect(receipt.redaction.stdout.redacted).toContain('pem');
  }, 15000);

  /*
    The verbatim channel. `run.ts` states the split this restores: redaction's boundaries are the
    stored trace and the MCP response, not the user's own screen, and a finished run already shows
    the child's own bytes in Verbatim. A follow used to be redacted whatever the toggle said, so
    `kubectl logs web-1` and `kubectl logs -f web-1` disagreed about the same bytes with nothing
    on screen to explain it.
  */
  it('sends the child\'s own bytes when the caller asks for verbatim', async () => {
    const body = 'MIIBOGIBAAJBAKJQWERTYUIOPASDFGH1234567890';
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      everyMs: 40,
      chunks: ['-----BEGIN RSA PRIVATE KEY-----\n', body + '\n', '-----END RSA PRIVATE KEY-----\nready\n'],
    }), { output: 'verbatim' }), s.send);
    const receipt = await live.done;
    expect(s.text('stdout')).toContain(body);
    expect(s.text('stdout')).toContain('ready');
    // Nothing is stored either way, so the categories are the only record that it happened.
    expect(receipt.redaction.stdout.redacted).toContain('pem');
    expect(receipt.redaction.stdout.withheld).toBe('streamed');
    // And the receipt says which channel the page was sent, because nothing else survives to say.
    expect(storable(receipt).stdout).toContain('verbatim');
  }, 15000);

  /*
    The default. A route that has not been taught about this -- an MCP surface, most of all --
    must not hand a model a private key out of somebody's log by saying nothing.
  */
  it('redacts when no channel is named, and when one is misspelled', async () => {
    const body = 'MIIBOGIBAAJBAKJQWERTYUIOPASDFGH1234567890';
    for (const over of [{}, { output: 'Verbatim' as 'verbatim' }, { output: 'raw' as 'verbatim' }]) {
      const s = sink();
      const live = await startStream(request(await fakeKubectl({
        everyMs: 40,
        chunks: ['-----BEGIN RSA PRIVATE KEY-----\n', body + '\n', '-----END RSA PRIVATE KEY-----\nready\n'],
      }), over), s.send);
      const receipt = await live.done;
      expect(s.text('stdout')).not.toContain(body);
      expect(receipt.redaction.stdout.redacted).toContain('pem');
      expect(storable(receipt).stdout).toContain('redacted');
    }
  }, 30000);

  /*
    The flush at the end scans the last partial line so its categories are counted, but the
    verbatim path has already sent those bytes as they arrived. Sending the tail again would
    repeat the end of every stream that did not finish on a newline.
  */
  it('does not repeat a trailing partial line on the verbatim channel', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      everyMs: 30,
      chunks: ['one\ntwo\nno-newline-here'],
    }), { output: 'verbatim' }), s.send);
    await live.done;
    const text = s.text('stdout');
    expect(text).toContain('no-newline-here');
    expect(text.match(/no-newline-here/g)).toHaveLength(1);
  }, 15000);

  it('sends none of a stream whose output may carry Secret material', async () => {
    const s = sink();
    /*
     * A word cobra eats before the verb reaches `logs` as its pod argument, so the gate cannot say
     * what is being read and marks both streams exposed. It is the one argv that both streams and
     * carries that marking, which is why this test uses an odd-looking command rather than an
     * invented one: the marking has to come from the gate, not from the test.
     */
    const argv = freeze('kubectl -f web-1 logs');
    const live = await startStream(request(await fakeKubectl({ lines: 2, line: 'hunter2' }), {
      argv, approval: yesTo(argv),
    }), s.send);
    const receipt = await live.done;
    expect(s.text('stdout')).not.toContain('hunter2');
    expect(receipt.redaction.stdout.redacted).toContain('secret-context');
  });

  /* ------------------------------------------------------------------ the receipt */

  it('writes a receipt that holds the counts and none of the output', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 3, line: 'a line about nothing' })), s.send);
    const receipt = await live.done;
    expect(receipt.stdout).not.toContain('a line about nothing');
    expect(receipt.stdout).toContain('streamed');
    expect(receipt.redaction.stdout.withheld).toBe('streamed');
    expect(receipt.stream).toMatchObject({ reason: 'completed', lines: 3 });
    expect(receipt.stream!.stdoutBytes).toBe(3 * 'a line about nothing\n'.length);
    // And the unstorable copy carries no bytes either, because none were ever held.
    expect(receipt.display.stdout).not.toContain('a line about nothing');
    expect(storable(receipt).stream).toEqual(receipt.stream);
  });

  it('records the command and the wire calls, as a bounded run does', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 1 })), s.send);
    const receipt = await live.done;
    expect(receipt.command).toBe('kubectl logs -f web-1');
    expect(receipt.target.id).toBe('prod');
    expect(receipt.argv).toContain('--request-timeout=0');
    expect(Array.isArray(receipt.calls)).toBe(true);
  });

  /* ------------------------------------------------------------------ what kubectl forwarded */

  /*
   * The Forwarding lines are measured on stdout, not stderr: kubectl v1.36.1 prints them there
   * (both the IPv4 bind and the [::1] bind) and nothing on stderr. The fake's stdout fields are
   * where the real line lives, so the scan is pinned against the pipe kubectl actually writes.
   */
  const argv = freeze('kubectl port-forward pod/web-1 8080:80');
  const FORWARD = { argv, approval: yesTo(argv) };

  it('records the port kubectl forwarded, from the line it printed', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      lines: 1,
      line: 'Forwarding from 127.0.0.1:8080 -> 53',
    }), FORWARD), s.send);
    const receipt = await live.done;
    expect(receipt.stream?.forwards).toEqual([{ local: 8080, remote: '53' }]);
  });

  /*
   * The ended frame carries the same fact the receipt does. The page shows the port at the end
   * of the stream, and the frame is the page's window into the receipt's end facts: what the
   * redactors removed travels on it for exactly this reason.
   */
  it('says on the ended frame that the cluster did not accept the sign-in', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 3, asks: '/api?refused', exit: 1 }), {}), s.send);
    const receipt = await live.done;
    expect([s.ended()?.signInRefused, receipt.signInRefused]).toEqual([true, true]);
  });

  it('says what the sign-in program said when it failed, to the screen and not to an assistant', async () => {
    const plan: Plan = {
      lines: 1, asks: '/api?unsigned', exit: 1,
      proxySays: 'Please run: aws sso login\nE1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: getting credentials: exec: executable aws failed with exit code 255\n',
    };
    const said = async (output: 'verbatim' | 'redacted'): Promise<string> => {
      const s = sink();
      const receipt = await (await startStream(request(await fakeKubectl(plan), { output }), s.send)).done;
      expect(JSON.stringify(storable(receipt))).not.toContain('sso');
      return JSON.stringify([s.frames, receipt]);
    };
    expect(await said('verbatim')).toContain('"signInFailure":"Please run: aws sso login"');
    expect(await said('redacted')).not.toContain('sso');
  });

  it('sends the forwarded port on the ended frame', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      lines: 1,
      line: 'Forwarding from 127.0.0.1:18080 -> 80',
    }), FORWARD), s.send);
    await live.done;
    expect(s.ended()?.forwards).toEqual([{ local: 18080, remote: '80' }]);
  });

  /*
   * The port is in the argv and kubectl never printed its line: the receipt still claims no
   * forward. kubectl's own line is the only source; argv is not one. The scanned pipe (stdout)
   * carries an error line and no Forwarding line, and the field is absent on both surfaces.
   */
  it('claims no port kubectl never printed, even one its own argv asked for', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      lines: 1,
      line: 'error: unexpected EOF',
    }), FORWARD), s.send);
    const receipt = await live.done;
    expect(receipt.stream?.forwards).toBeUndefined();
    // And on the frame, which is fed by the same scan: no line, no field there either.
    expect(s.ended()?.forwards).toBeUndefined();
  });

  /*
   * The verbatim channel. The redactor's return value is dropped there, so a parse living behind
   * it would record nothing on the very channel a person watches a forward through -- and a
   * stored fact is not the user's screen's business.
   */
  it('records the forwarded port on the verbatim channel too', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      lines: 1,
      line: 'Forwarding from 127.0.0.1:8080 -> 53',
    }), { ...FORWARD, output: 'verbatim' }), s.send);
    const receipt = await live.done;
    expect(s.text('stdout')).toContain('Forwarding from 127.0.0.1:8080 -> 53');
    expect(receipt.stream?.forwards).toEqual([{ local: 8080, remote: '53' }]);
  });

  it('says which port it is as soon as that is there, and only once', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      lines: 4, chunks: ['Forwarding from 127.0.0.1:18080 -> 80\nForwarding from [::1]:18080 -> 80\n', 'Handling connection for 18080\n', 'Forwarding from 127.0.0.1:8443 -> 10250\n', 'x\n'],
    }), { ...FORWARD, output: 'verbatim' }), s.send);
    await live.done;
    expect(s.frames.filter((f) => f.type === 'forward')).toEqual([{ type: 'forward', local: 18080, remote: '80' }, { type: 'forward', local: 8443, remote: '10250' }]);
    expect(live.forwards).toEqual([{ local: 18080, remote: '80' }, { local: 8443, remote: '10250' }]);
  });

  it('takes nothing that a log says for a port', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ lines: 1, line: 'Forwarding from 127.0.0.1:8080 -> 80' }), { output: 'verbatim' }), s.send);
    const receipt = await live.done;
    expect(s.text('stdout')).toContain('Forwarding from');
    expect([s.frames.filter((f) => f.type === 'forward'), live.forwards, receipt.stream?.forwards, s.ended()?.forwards]).toEqual([[], [], undefined, undefined]);
  });

  it('records a Forwarding line split across two reads', async () => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({
      lines: 2,
      everyMs: 40,
      chunks: ['Forwarding from 127.0.0.1:8', '080 -> 53\n'],
    }), FORWARD), s.send);
    const receipt = await live.done;
    expect(receipt.stream?.forwards).toEqual([{ local: 8080, remote: '53' }]);
  });
});

describe.skipIf(process.platform === 'win32')('a command that asks for a terminal', () => {
  const argv = freeze('kubectl exec -it web-1 -- sh');
  const approval = yesTo(argv);
  const shell = async (over: Partial<StreamRequest> = {}) => {
    const s = sink();
    const live = await startStream(request(await fakeKubectl({ shell: true }), {
      argv, approval, output: 'verbatim', terminal: { cols: 90, rows: 20 }, ...over,
    }), s.send);
    return { s, live };
  };

  it('gets a real one, of the size of the page’s, and follows it', async () => {
    const { s, live } = await shell();
    expect(await waitFor(() => /size 90x20 stdin true TERM xterm-256color/.test(s.text('stdout')))).toBe(true);
    live.terminal!.resize({ cols: 120, rows: 33 });
    expect(await waitFor(() => s.text('stdout').includes('now 120x33'))).toBe(true);
    await live.stop('stopped');
  });

  it('reads what is typed, and ends with the exit code of the shell', async () => {
    const { s, live } = await shell();
    await waitFor(() => s.text('stdout').includes('size'));
    live.terminal!.write('héllo\r');
    expect(await waitFor(() => s.text('stdout').includes('got <héllo>'))).toBe(true);
    live.terminal!.write('exit 3\r');
    const receipt = await live.done;
    expect([receipt.exitCode, receipt.stream?.reason, receipt.stream?.terminal]).toEqual([3, 'completed', true]);
    // Too late to matter, and must not throw: the page may still be sending.
    live.terminal!.write('more');
    live.terminal!.resize({ cols: 10, rows: 10 });
  });

  it('keeps nothing of what was typed or shown', async () => {
    const { s, live } = await shell();
    await waitFor(() => s.text('stdout').includes('size'));
    live.terminal!.write('hunter2\r');
    await waitFor(() => s.text('stdout').includes('got <hunter2>'));
    await live.stop('stopped');
    expect(JSON.stringify(storable(await live.done))).not.toContain('hunter2');
  });

  it('is gone after a stop, and its proxy with it', async () => {
    const { live } = await shell();
    expect(await stillRunning()).toBeGreaterThan(1);
    await live.stop('stopped');
    expect(await stillRunning()).toBe(0);
    expect((await live.done).stream?.reason).toBe('stopped');
  });

  it('counts its hour from the last key pressed', async () => {
    const { s, live } = await shell({ ceilingMs: 1200 });
    await waitFor(() => s.text('stdout').includes('size'));
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => { setTimeout(r, 300); });
      live.terminal!.write('x');
    }
    expect(s.ended()).toBeUndefined();
    expect((await live.done).stream?.reason).toBe('deadline');
  });

  it('is refused without one', async () => {
    await expect(shell({ terminal: undefined })).rejects.toThrow(/needs a terminal/);
    expect(await ranWith()).toEqual([]);
  });

  /** Redacting a screen would garble it, so whoever wants redacted output does not get a terminal. */
  it('is refused to a caller that wants its output redacted', async () => {
    await expect(shell({ output: 'redacted' })).rejects.toThrow(/needs a terminal/);
    expect(await ranWith()).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('the stream registry', () => {
  it('stops every live stream, which is what the service does when it shuts down', async () => {
    const registry = createStreamRegistry();
    const binary = await fakeKubectl({ everyMs: 30 });
    const a = sink();
    const b = sink();
    const one = await startStream(request(binary), a.send);
    const two = await startStream(request(binary), b.send);
    registry.add(one);
    registry.add(two);
    expect(registry.list()).toHaveLength(2);
    await registry.stopAll('service-stopped');
    expect((await one.done).stream?.reason).toBe('service-stopped');
    expect((await two.done).stream?.reason).toBe('service-stopped');
    expect(registry.list()).toHaveLength(0);
    expect(await stillRunning()).toBe(0);
  }, 20000);

  it('forgets a stream that ended on its own, so the list is what is live', async () => {
    const registry = createStreamRegistry();
    const live = await startStream(request(await fakeKubectl({ lines: 1 })), sink().send);
    registry.add(live);
    await live.done;
    expect(await waitFor(() => registry.list().length === 0)).toBe(true);
    expect(registry.get(live.id)).toBeUndefined();
  });
});

/*
 * The HTTP surface. These use a real socket rather than `app.inject`, because inject buffers the
 * whole response and a stream's response does not complete until the stream does -- which is the
 * property under test.
 */
describe.skipIf(process.platform === 'win32')('POST /v1/stream', () => {
  let app: FastifyInstance;
  let token: string;
  let historyDir: string;
  const port = () => (app.server.address() as net.AddressInfo).port;
  const base = () => `http://127.0.0.1:${port()}`;
  /** For a request with a JSON body. A POST with this header and no body is a 400 from Fastify. */
  const headers = () => ({
    authorization: `Bearer ${token}`,
    origin: base(),
    'content-type': 'application/json',
  });
  /** For a request with no body at all. */
  const bare = () => ({ authorization: `Bearer ${token}`, origin: base() });

  async function serve(plan: Plan = { everyMs: 30 }, over: Partial<RunDeps> = {}, more: Partial<ServiceOptions> = {}): Promise<Binary> {
    const binary = await fakeKubectl(plan);
    const tokenPath = path.join(dir, 'token');
    token = await issueToken(tokenPath);
    historyDir = path.join(dir, 'runs');
    app = createService({
      tokenPath,
      bindHost: '127.0.0.1',
      historyDir,
      run: {
        targets: () => [target],
        binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'the only kubectl in this test' }),
        resolvedPath: () => resolved,
        kubercPath: () => kubercPath,
        kubeconfigPaths: () => [userKubeconfig],
        env: () => ({ HOME: os.homedir(), PATH: resolved.path.join(path.delimiter) }),
        timeoutMs: 5000,
        ...over,
      },
      ...more,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return binary;
  }

  afterEach(async () => {
    await app?.close();
  });

  const open = (body: unknown, signal?: AbortSignal) =>
    fetch(`${base()}/v1/stream`, { method: 'POST', headers: headers(), body: JSON.stringify(body), ...(signal ? { signal } : {}) });

  /**
   * Read NDJSON frames off a live response, as the page does, WITHOUT closing the body: cancelling
   * the reader closes the socket, which this route reads as the page going away and which ends the
   * stream. (That is the behaviour under test in one case below and an accident in every other.)
   */
  function watch(res: Response) {
    const got: StreamFrame[] = [];
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let bodyEnded = false;
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (value !== undefined) buffer += decoder.decode(value, { stream: true });
        for (let cut = buffer.indexOf('\n'); cut !== -1; cut = buffer.indexOf('\n')) {
          got.push(JSON.parse(buffer.slice(0, cut)) as StreamFrame);
          buffer = buffer.slice(cut + 1);
        }
        if (done) { bodyEnded = true; return; }
      }
    })().catch(() => { bodyEnded = true; });
    return {
      got,
      /** Wait until the predicate holds over the frames received so far. */
      until: (p: (f: StreamFrame[]) => boolean) => waitFor(() => p(got)),
      /** Wait for the response body to finish, which the route does only when the stream has. */
      finished: async () => { await pump; return bodyEnded; },
      close: () => reader.cancel().catch(() => undefined),
    };
  }

  const textOf = (got: StreamFrame[]) =>
    got.filter((f) => f.type === 'out').map((f) => (f as { text: string }).text).join('');

  it('answers NDJSON and sends frames before the response completes', async () => {
    await serve({ lines: 4, everyMs: 40 });
    const res = await open({ text: 'kubectl logs -f web-1' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-ndjson');
    const w = watch(res);
    // Frames arrive before the body finishes, which is the whole point.
    expect(await w.until((f) => f.some((x) => x.type === 'out'))).toBe(true);
    await w.finished();
    expect(w.got[0]!.type).toBe('started');
    expect(textOf(w.got)).toBe('tick 1\ntick 2\ntick 3\ntick 4\n');
    expect(w.got.at(-1)).toMatchObject({ type: 'ended', reason: 'completed', exitCode: 0, lines: 4 });
  }, 20000);

  /*
   * The route refuses anything it would not stream. Without this it is a second `POST /v1/run`
   * with no deadline on it: `--request-timeout=0` is spliced in here, and a `get pods` down this
   * path would be a kubectl with nothing bounding it but the hour-long ceiling.
   */
  it('refuses a command that does not stream, and names the route that runs it', async () => {
    await serve();
    const res = await open({ text: 'kubectl get pods' });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; reason: string };
    expect(body.error).toBe('not-a-stream');
    expect(body.reason).toContain('/v1/run');
    // The refusal names the shapes that DO run here, so the answer is not a dead end.
    expect(body.reason).toContain('logs --follow');
    expect(body.reason).toContain('port-forward');
  });

  /*
   * A port-forward is a stream: it passes the streamsOutput check and reaches the gate, which
   * confirms it like any other session verb. With an approval it starts, on the fake kubectl.
   */
  it('streams a port-forward once it is confirmed', async () => {
    await serve({ lines: 1 });
    const asked = await open({ text: 'kubectl port-forward pod/web-1 8080:80' });
    expect(asked.status).toBe(409);
    const { argv } = await asked.json() as { error: string; argv: string[]; approve: string[] };
    const ok = await open({
      text: 'kubectl port-forward pod/web-1 8080:80', approval: yesTo(argv, token),
    });
    expect(ok.status).toBe(200);
    const w = watch(ok);
    expect(await w.until((f) => f.some((x) => x.type === 'out'))).toBe(true);
    await w.finished();
    expect(w.got.at(-1)).toMatchObject({ type: 'ended', reason: 'completed', exitCode: 0 });
  }, 20000);

  it('is the gate, unchanged: rejects, confirms, and runs with an approval', async () => {
    await serve({ lines: 1 });
    const rejected = await open({ text: 'kubectl logs -f web-1 --kubeconfig /tmp/x' });
    expect(rejected.status).toBe(403);
    expect((await rejected.json() as { error: string }).error).toBe('rejected');

    const confirm = await open({ text: 'kubectl -f web-1 logs' });
    expect(confirm.status).toBe(409);
    const asked = await confirm.json() as { error: string; argv: string[]; approve: string[] };
    expect(asked.error).toBe('confirmation-required');
    expect(asked.argv).toEqual(['-f', 'web-1', 'logs']);
    expect(asked).toMatchObject({ where: { context: target.context, from: 'context' } });

    const ok = await open({ text: 'kubectl -f web-1 logs', approval: approvalToken(asked.approve, token) });
    expect(ok.status).toBe(200);
    await watch(ok).finished();
  }, 20000);

  it('needs the bearer, the bound host and the page origin, like every other route', async () => {
    await serve();
    const body = JSON.stringify({ text: 'kubectl logs -f web-1' });
    const ct = { 'content-type': 'application/json' };
    const noToken = await fetch(`${base()}/v1/stream`, { method: 'POST', headers: ct, body });
    expect(noToken.status).toBe(401);
    const badOrigin = await fetch(`${base()}/v1/stream`, {
      method: 'POST', headers: { ...headers(), origin: 'http://evil.example' }, body,
    });
    expect(badOrigin.status).toBe(403);
    expect((await badOrigin.json() as { error: string }).error).toBe('forbidden origin');
    // `localhost` resolves to loopback and is refused on purpose: see isAllowedHost.
    const badHost = await fetch(`http://localhost:${port()}/v1/stream`, {
      method: 'POST', headers: { ...headers(), origin: base() }, body,
    });
    expect(badHost.status).toBe(403);
  });

  it('answers 503 when the service was started without the ability to run anything', async () => {
    const tokenPath = path.join(dir, 'token');
    token = await issueToken(tokenPath);
    app = createService({ tokenPath, bindHost: '127.0.0.1' });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const res = await open({ text: 'kubectl logs -f web-1' });
    expect(res.status).toBe(503);
  });

  /* ------------------------------------------------------------------ how it ends */

  it('ends the stream and the child when the page goes away', async () => {
    await serve({ everyMs: 30 });
    const control = new AbortController();
    const res = await open({ text: 'kubectl logs -f web-1' }, control.signal);
    const w = watch(res);
    expect(await w.until((f) => f.some((x) => x.type === 'out'))).toBe(true);
    expect(await stillRunning()).toBeGreaterThan(0);
    // The socket closing is the ONLY signal there is that a page has gone.
    control.abort();
    expect(await untilGone()).toBe(true);
    expect(await waitFor(async () => (await listRuns(historyDir, 10)).length > 0)).toBe(true);
    expect((await listRuns(historyDir, 10))[0]!.stream?.reason).toBe('disconnected');
  }, 30000);

  it('does not start it at all when the page has gone by then', async () => {
    let began = false;
    await serve({ everyMs: 30 }, { kubercPath: async () => { began = true; await new Promise((r) => { setTimeout(r, 600); }); return kubercPath; } });
    const control = new AbortController();
    const res = open({ text: 'kubectl logs -f web-1' }, control.signal).catch(() => undefined);
    expect(await waitFor(async () => began)).toBe(true);
    control.abort();
    await res;
    // Longer than it takes to get there.
    await new Promise((r) => { setTimeout(r, 1500); });
    expect(await stillRunning()).toBe(0);
    expect(await listRuns(historyDir, 10)).toEqual([]);
  }, 30000);

  it('hands on the manifest that came with it', async () => {
    await serve({ shell: true });
    const body = { text: 'kubectl get -w -f -', manifest: 'kind: Pod\nexit 0\n' };
    const asked = await (await open(body)).json() as { argv: string[]; approve: string[] };
    const res = await open({ ...body, approval: approvalToken(asked.approve, token), output: 'verbatim' });
    const w = watch(res);
    expect(await w.until((f) => f.some((x) => x.type === 'ended'))).toBe(true);
    expect(JSON.stringify(w.got)).toContain('got <kind: Pod>');
  }, 20000);

  it('stops a stream by id, and 404s one it does not have', async () => {
    await serve({ everyMs: 30 });
    const res = await open({ text: 'kubectl logs -f web-1' });
    const w = watch(res);
    expect(await w.until((f) => f.length > 0)).toBe(true);
    const id = (w.got[0] as { id: string }).id;
    const unknown = await fetch(`${base()}/v1/streams/${crypto.randomUUID()}/stop`, { method: 'POST', headers: bare() });
    expect(unknown.status).toBe(404);
    const stop = await fetch(`${base()}/v1/streams/${id}/stop`, { method: 'POST', headers: bare() });
    expect(stop.status).toBe(200);
    // Answered once the child is gone, not once the signal was sent.
    expect(await stillRunning()).toBe(0);
    await w.finished();
    expect((await listRuns(historyDir, 10))[0]!.stream?.reason).toBe('stopped');
  }, 30000);

  it('opens a port it forwards in the browser, and no other address', async () => {
    const opened: string[] = [];
    const text = 'kubectl port-forward pod/web-1 8080:80 8443:443';
    await serve({ line: 'Forwarding from 127.0.0.1:8080 -> 80\nForwarding from 127.0.0.1:8443 -> 443', everyMs: 60_000 }, {}, { openLink: async (link) => { opened.push(link); } });
    const w = watch(await open({ text, approval: yesTo(freeze(text), token) }));
    expect(await w.until((f) => f.filter((x) => x.type === 'forward').length === 2)).toBe(true);
    const { id } = w.got[0] as { id: string };
    const ask = async (body: unknown) => (await fetch(`${base()}/v1/streams/${id}/open`, { method: 'POST', headers: headers(), body: JSON.stringify(body) })).status;
    expect([await ask({ port: 8080 }), await ask({ port: 8443 })]).toEqual([204, 204]);
    for (const no of [{}, { port: 80 }, { port: '8080' }, { port: 9999 }, { port: '8080@evil.example' }]) expect([no, await ask(no)]).toEqual([no, 400]);
    expect(opened).toEqual(['http://localhost:8080/', 'https://localhost:8443/']);
    await w.close();
    expect(await waitFor(async () => await ask({ port: 8080 }) === 404)).toBe(true);
  }, 20000);

  const send = async (id: string, what: 'input' | 'size', body: unknown) =>
    (await fetch(`${base()}/v1/streams/${id}/${what}`, { method: 'POST', headers: headers(), body: JSON.stringify(body) })).status;
  const exec = { text: 'kubectl exec -it web-1 -- sh', output: 'verbatim', terminal: { cols: 80, rows: 24 } };
  const approve = () => ({ approval: yesTo(freeze(exec.text), token) });

  it('runs a shell: opened after a confirmation, typed into, resized and left', async () => {
    await serve({ shell: true });
    expect((await open(exec)).status).toBe(409);
    const w = watch(await open({ ...exec, ...approve() }));
    expect(await w.until((f) => textOf(f).includes('size 80x24'))).toBe(true);
    expect(w.got[0]).toMatchObject({ type: 'started', terminal: true });
    const { id } = w.got[0] as { id: string };
    expect(await send(id, 'input', { data: 'ls\r' })).toBe(204);
    expect(await w.until((f) => textOf(f).includes('got <ls>'))).toBe(true);
    expect(await send(id, 'size', { cols: 100, rows: 30 })).toBe(204);
    expect(await w.until((f) => textOf(f).includes('now 100x30'))).toBe(true);
    expect(await send(id, 'input', { data: 'exit 4\r' })).toBe(204);
    await w.finished();
    expect(w.got.at(-1)).toMatchObject({ type: 'ended', reason: 'completed', exitCode: 4 });
    expect(await send(id, 'input', { data: 'x' })).toBe(404);
  }, 30000);

  it.each([
    ['input', {}], ['input', { data: 5 }], ['size', { cols: 0, rows: 10 }], ['size', { cols: 80 }], ['size', { cols: 80.5, rows: 10 }], ['size', { cols: 80, rows: 5000 }],
  ] as const)('refuses %s %j', async (what, body) => {
    await serve({ shell: true });
    const w = watch(await open({ ...exec, ...approve() }));
    await w.until((f) => f.length > 0);
    expect(await send((w.got[0] as { id: string }).id, what, body)).toBe(400);
    await w.close();
  }, 30000);

  it('takes no typing for a stream that has no terminal', async () => {
    await serve({ everyMs: 30 });
    const w = watch(await open({ text: 'kubectl logs -f web-1' }));
    await w.until((f) => f.length > 0);
    expect(await send((w.got[0] as { id: string }).id, 'input', { data: 'x' })).toBe(409);
    await w.close();
  }, 30000);

  it.each([
    ['no size', { terminal: undefined }], ['a size that is none', { terminal: { cols: 'wide' } }], ['redacted output', { output: 'redacted' }],
  ])('refuses a shell to a caller with %s, even an approved one', async (_what, over) => {
    await serve({ shell: true });
    const res = await open({ ...exec, ...approve(), ...over });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'rejected', reason: expect.stringMatching(/needs a terminal/) });
    expect(await ranWith()).toEqual([]);
  }, 30000);

  it('makes kubectl wait for a page that is not reading', async () => {
    await serve({ line: 'x'.repeat(200_000), everyMs: 1 });
    const res = await open({ text: 'kubectl logs -f web-1' });
    await new Promise((r) => { setTimeout(r, 1500); });
    await res.body!.cancel();
    expect(await waitFor(async () => (await listRuns(historyDir, 1)).length === 1)).toBe(true);
    expect((await listRuns(historyDir, 1))[0]!.stream!.stdoutBytes).toBeLessThan(20_000_000);
  }, 30000);

  it('checks the exit code of one that streams, and says its output cannot be', async () => {
    await serve({ lines: 1, exit: 0 });
    const w = watch(await open({
      text: 'kubectl rollout status deploy/web',
      tests: [{ of: 'exit', op: 'is', value: '0' }, { of: 'output', op: 'contains', value: 'x' }, { of: 'output', op: 'set as', value: 'x' }],
    }));
    await w.finished();
    const tests = [
      { name: 'exit code is 0', ok: true },
      { name: 'output contains x', ok: false, why: 'live output is not kept, so it cannot be tested' },
      { name: 'output set as {{x}}', ok: false, why: 'live output is not kept, so no variable is set from it' },
    ];
    expect(w.got.at(-1)).toMatchObject({ type: 'ended', tests, kept: { x: null } });
    expect((await listRuns(historyDir, 1))[0]!.tests).toEqual({ passed: 1, failed: 2 });
  }, 30000);

  it('lists what is live, and nothing once it has ended', async () => {
    await serve({ everyMs: 30 });
    const res = await open({ text: 'kubectl logs -f web-1' });
    const w = watch(res);
    expect(await w.until((f) => f.length > 0)).toBe(true);
    const listed = await (await fetch(`${base()}/v1/streams`, { headers: bare() })).json() as { streams: { id: string; command: string }[] };
    expect(listed.streams).toHaveLength(1);
    expect(listed.streams[0]!.command).toBe('kubectl logs -f web-1');
    await fetch(`${base()}/v1/streams/${(w.got[0] as { id: string }).id}/stop`, { method: 'POST', headers: bare() });
    const after = await (await fetch(`${base()}/v1/streams`, { headers: bare() })).json() as { streams: unknown[] };
    expect(after.streams).toHaveLength(0);
    await w.finished();
  }, 30000);

  it('is in the log for as long as it runs, and with how it ended', async () => {
    await serve({ everyMs: 30 });
    const logged = async () => {
      const w = watch(await fetch(`${base()}/v1/events`, { headers: bare() }));
      await w.until((f) => f.length > 0);
      await w.close();
      return (w.got[0] as unknown as { entries: object[] }).entries;
    };
    expect((await open({ text: 'kubectl exec -it web-1 -- sh' })).status).toBe(403);
    const w = watch(await open({ text: 'kubectl logs -f web-1' }));
    expect(await w.until((f) => f.length > 0)).toBe(true);
    const line = { by: 'you', command: 'kubectl logs -f web-1' };
    expect(await logged()).toMatchObject([{ by: 'you', refused: 'rejected' }, { ...line, running: true }]);
    await fetch(`${base()}/v1/streams/${(w.got[0] as { id: string }).id}/stop`, { method: 'POST', headers: bare() });
    await w.finished();
    const [, ended] = await logged();
    expect(ended).toMatchObject({ ...line, ended: { stream: { reason: 'stopped' } } });
    expect(ended).not.toHaveProperty('running');
  }, 30000);

  /** A kubectl left running after the engine stopped is the bug this whole file is about. */
  it('stops every live stream when the service closes', async () => {
    await serve({ everyMs: 30 });
    const res = await open({ text: 'kubectl logs -f web-1' });
    const w = watch(res);
    expect(await w.until((f) => f.length > 0)).toBe(true);
    expect(await stillRunning()).toBeGreaterThan(0);
    await app.close();
    expect(await stillRunning()).toBe(0);
    expect(await waitFor(async () => (await listRuns(historyDir, 10)).length > 0)).toBe(true);
    expect((await listRuns(historyDir, 10))[0]!.stream?.reason).toBe('service-stopped');
    await w.close();
  }, 30000);

  /*
   * Not about streaming, and here because streaming is what found it. On fastify 5.12.9 the
   * default `forceCloseConnections: 'idle'` makes `close()` hang forever after ONE request the
   * client abandoned in flight -- an ordinary route is enough. `main.ts` turns SIGTERM into
   * `close()` and Electron SIGTERMs the engine on quit, so that is an engine that outlives the
   * window it was started from.
   */
  it('closes even when a request was abandoned in flight, which is what a page reload does', async () => {
    await serve({ everyMs: 30 });
    const control = new AbortController();
    await open({ text: 'kubectl logs -f web-1' }, control.signal).then((r) => r.body!.getReader().read());
    control.abort();
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    await Promise.race([
      app.close(),
      new Promise((_r, reject) => setTimeout(() => reject(new Error('close() did not return')), 5000)),
    ]);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20000);

  /* ------------------------------------------------------------------ run history */

  it('writes one receipt, when the stream ends, holding counts and no output', async () => {
    await serve({ lines: 3, line: 'a line about nothing' });
    const res = await open({ text: 'kubectl logs -f web-1' });
    await watch(res).finished();
    const runs = await listRuns(historyDir, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.command).toBe('kubectl logs -f web-1');
    expect(runs[0]!.stream).toMatchObject({ reason: 'completed', lines: 3 });
    const stored = await readRun(historyDir, runs[0]!.id);
    expect(JSON.stringify(stored)).not.toContain('a line about nothing');
    expect(stored.redaction.stdout.withheld).toBe('streamed');
    expect('display' in stored).toBe(false);
  }, 20000);
});
