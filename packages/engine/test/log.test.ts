import fs from 'node:fs/promises';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../src/auth.js';
import { createLog, type LogEntry, type LogFrame } from '../src/log.js';
import type { RunDeps, ServiceOptions } from '../src/options.js';
import { RefusedError, type Receipt, type RunRequest } from '../src/run.js';
import { createService } from '../src/service.js';

const target = { id: 'prod', context: 'prod-ctx', namespace: 'default', server: 'https://example.invalid' };
const binary = { path: '/usr/bin/kubectl', version: 'v1.36.1', managed: false };
/** What only the user's own screen gets. */
const RAW = 'the-childs-own-bytes';

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  command: 'kubectl get pods', argv: ['get', 'pods'], binary, target,
  provenance: { source: 'path', digest: 'not-recorded', signature: 'not-recorded', summary: 's' },
  path: [], pathSource: 'login-shell', env: {}, exitCode: 0, signal: null, timedOut: false, truncated: false, durationMs: 12,
  stdout: 'ok\n', stderr: '', redaction: { stdout: { redacted: [] }, stderr: { redacted: [] } },
  display: { command: `kubectl get pods ${RAW}`, argv: [RAW], stdout: RAW, stderr: RAW }, calls: [],
  ...over,
});

const request = (argv = ['get', 'pods'], over: Partial<RunRequest> = {}): RunRequest => ({
  argv, target, binary, resolved: { path: [], source: 'login-shell' }, kubercPath: '/k', kubeconfigPaths: [], secret: 's', timeoutMs: 1000, ...over,
});

describe('the log', () => {
  const answering = (r: Receipt | Error): Pick<RunDeps, 'run'> => ({ run: async () => { if (r instanceof Error) throw r; return r; } });

  /** A log, and everything a page that is open would have heard of it. */
  const listening = (opts?: Parameters<typeof createLog>[0]) => {
    const log = createLog(opts);
    const heard: LogFrame[] = [];
    const leave = log.watch((frame) => heard.push(frame));
    return { log, heard, leave, last: () => heard.at(-1)!.entries.at(-1)!, now: () => { let all: LogEntry[] = []; log.watch((f) => { all = f.entries; })(); return all; } };
  };

  it('has a command from the moment it starts, and says how it ended in the same line', async () => {
    const { log, heard, now } = listening();
    let end!: (r: Receipt) => void;
    const ran = log.run({ run: () => new Promise((resolve) => { end = resolve; }) }, 'you', request());
    expect(heard).toEqual([
      { type: 'log', entries: [], whole: true },
      { type: 'log', entries: [{ id: expect.any(String), at: expect.stringMatching(/^\d{4}-/), by: 'you', command: 'kubectl get pods', targetId: 'prod', running: true }] },
    ]);
    end(receipt({ exitCode: 1, stderr: 'Error from server (NotFound): pods "x" not found\n' }));
    expect((await ran).exitCode).toBe(1);
    const [started, ended] = heard.slice(1).map((f) => f.entries[0]!);
    expect(ended).toEqual({
      id: started!.id, at: started!.at, by: 'you', command: 'kubectl get pods', targetId: 'prod',
      ended: { exitCode: 1, timedOut: false, durationMs: 12, callCount: 0 }, said: 'Error from server (NotFound): pods "x" not found',
    });
    expect(now()).toEqual([ended]);
  });

  it('never has a password that was typed, nor what only the screen of the user gets', async () => {
    const { log, heard } = listening();
    const argv = ['create', 'secret', 'generic', 'db', '--from-literal=password=hunter2'];
    await log.run(answering(receipt({ stderr: 'cleaned' })), 'you', request(argv, { command: argv.join(' ') }));
    const pipe = { steps: [{ name: 'kubectl', argv }, { name: 'grep', argv: ['x'], file: '/usr/bin/grep' }] };
    await log.run(answering(receipt()), 'you', request(argv, { pipe }));
    expect(JSON.stringify(heard)).not.toMatch(new RegExp(`hunter2|${RAW}`));
    expect(heard.at(-1)!.entries[0]!.command).toMatch(/^kubectl create secret generic db .* \| grep x$/);
  });

  it('says why nobody was signed in, which kubectl itself does not say', async () => {
    const { log, last } = listening();
    await log.run(answering(receipt({
      exitCode: 1, stderr: 'Error from server (InternalError): an error on the server ("") has prevented the request from succeeding',
      display: { ...receipt().display, signInFailure: `The SSO session in ${os.homedir()}/.aws has expired. Run aws sso login` },
    })), 'app', request());
    expect(last().said).toMatch(/^The SSO session in .*has expired\. Run aws sso login$/);
    expect(last().said).not.toContain(os.homedir());
  });

  it('keeps the end of a long story, and nothing at all for a command that said nothing', async () => {
    const { log, last } = listening();
    await log.run(answering(receipt({ stderr: `first line\n${'x'.repeat(9000)}\nthe last line` })), 'you', request());
    expect(last().said).toMatch(/^… x+\nthe last line$/);
    expect(last().said!.length).toBeLessThan(4100);
    await log.run(answering(receipt()), 'you', request());
    expect(last()).not.toHaveProperty('said');
  });

  it('says that a command was refused or asks first, and that one could not be started', async () => {
    const { log, last } = listening();
    const refuse = (e: Error) => expect(log.run(answering(e), 'assistant', request(['delete', 'pod', 'web']))).rejects.toBe(e);
    await refuse(new RefusedError('confirmation-required', 'delete changes the cluster', []));
    expect(last()).toMatchObject({ by: 'assistant', command: 'kubectl delete pod web', refused: 'confirmation-required', said: 'delete changes the cluster' });
    await refuse(new RefusedError('rejected', '--server is not allowed', []));
    expect(last()).toMatchObject({ refused: 'rejected', said: '--server is not allowed' });
    expect(last()).not.toHaveProperty('running');
    await refuse(new Error('could not run /usr/bin/kubectl (ENOENT)'));
    expect(last()).toMatchObject({ broke: true, said: 'could not run /usr/bin/kubectl (ENOENT)' });
  });

  it('tells about a trouble of the app once, also when it was that of a command', async () => {
    const { log, heard, last, now } = listening();
    log.trouble('GET /v1/targets', new Error('EACCES: permission denied, open \'/x\''));
    expect(last()).toEqual({ id: expect.any(String), at: expect.any(String), broke: true, words: 'GET /v1/targets', said: 'EACCES: permission denied, open \'/x\'' });
    const e = new Error('no kubectl');
    await log.run(answering(e), 'you', request()).catch(() => {});
    const before = heard.length;
    log.trouble('POST /v1/run', e);
    expect(heard).toHaveLength(before);
    expect(now()).toHaveLength(2);
  });

  it('keeps the last ones, in the order they were started', async () => {
    const { log, now } = listening({ keep: 3 });
    const first = log.begin('you', request(['logs', '-f', 'web']));
    for (const name of ['a', 'b', 'c']) await log.run(answering(receipt()), 'you', request(['get', name]));
    expect(now().map((e) => e.command)).toEqual(['kubectl get a', 'kubectl get b', 'kubectl get c']);
    first.ended(receipt({ stream: { reason: 'stopped', stdoutBytes: 9, stderrBytes: 0, lines: 2 }, exitCode: null }));
    expect(now().map((e) => e.command)).toEqual(['kubectl get b', 'kubectl get c', 'kubectl logs -f web']);
    expect(now().at(-1)!.ended).toMatchObject({ stream: { reason: 'stopped', lines: 2 } });
  });

  it('lets go of what the app did for itself first, unless that went wrong', async () => {
    const { log, now } = listening({ keep: 4 });
    const run = (by: 'you' | 'app', name: string, exitCode = 0): Promise<unknown> => log.run(answering(receipt({ exitCode })), by, request(['get', name]));
    await run('you', 'mine');
    await run('app', 'broken', 1);
    for (const name of ['a', 'b', 'c', 'd']) await run('app', name);
    expect(now().map((e) => e.command)).toEqual(['kubectl get mine', 'kubectl get broken', 'kubectl get c', 'kubectl get d']);
    for (const name of ['e', 'f', 'g']) await run('you', name);
    expect(now().map((e) => e.command)).toEqual(['kubectl get broken', 'kubectl get e', 'kubectl get f', 'kubectl get g']);
  });

  it('has no text of a stream, only that there was some', () => {
    const { log, last } = listening();
    log.begin('you', request(['logs', '-f', 'web'])).ended(receipt({ stderr: '[streamed: 9 bytes]', redaction: { stdout: { redacted: [] }, stderr: { redacted: [], withheld: 'streamed' } } }));
    expect(last()).not.toHaveProperty('said');
  });

  it('gives what somebody else asks first along with all it has', () => {
    const about = 'kubectlman 1.2.3 on darwin arm64';
    const { log, heard } = listening({ about });
    log.clear();
    expect(heard).toEqual(Array(2).fill({ type: 'log', about, entries: [], whole: true }));
  });

  it('is empty after a clear, but for what still runs, and every page hears it', async () => {
    const { log, heard, leave, now } = listening();
    await log.run(answering(receipt()), 'you', request());
    const busy = log.begin('you', request(['logs', '-f', 'web']));
    log.clear();
    expect(heard.at(-1)).toEqual({ type: 'log', whole: true, entries: [expect.objectContaining({ command: 'kubectl logs -f web', running: true })] });
    leave();
    const before = heard.length;
    busy.ended(receipt());
    expect(heard).toHaveLength(before);
    expect(now()).toHaveLength(1);
  });
});

it('is the only way for the engine to run a command to its end', async () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  const files = (await fs.readdir(src, { recursive: true })).filter((f) => f.endsWith('.ts'));
  const using = [];
  for (const f of files) if (/^import [^;]*\brunCommand\b/m.test(await fs.readFile(path.join(src, f), 'utf8'))) using.push(f);
  // The options only have its type.
  expect(using.sort()).toEqual(['log.ts', 'options.ts']);
});

/* ------------------------------------------------------------------ what the service writes in it */

describe('the log of a running service', () => {
  let dir: string;
  let token: string;
  let app: FastifyInstance | undefined;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-log-')); });
  afterEach(async () => { await app?.close(); app = undefined; await fs.rm(dir, { recursive: true, force: true }); });

  const serve = async (run: RunDeps['run'], over: Partial<ServiceOptions> = {}): Promise<void> => {
    const tokenPath = path.join(dir, 'token');
    token = await issueToken(tokenPath);
    app = createService({
      tokenPath, bindHost: '127.0.0.1',
      run: {
        targets: () => [target], binaryFor: () => ({ choice: { kind: 'latest' }, binary, reason: 'r' }),
        resolvedPath: () => ({ path: [], source: 'login-shell' }), kubercPath: () => path.join(dir, 'kuberc'), kubeconfigPaths: () => [], timeoutMs: 5000,
        ...(run && { run }),
      },
      ...over,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
  };
  const url = (at: string): string => `http://127.0.0.1:${(app!.server.address() as net.AddressInfo).port}${at}`;
  const post = async (at: string, body?: object, auth = token): Promise<number> => (await fetch(url(at), {
    method: 'POST', headers: { authorization: `Bearer ${auth}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }),
  })).status;

  /** The log as a page has it that opens now. */
  const opened = async (): Promise<LogEntry[]> => (await whole()).entries;
  const whole = async (): Promise<LogFrame> => {
    const stop = new AbortController();
    const events = await fetch(url('/v1/events'), { headers: { authorization: `Bearer ${token}` }, signal: stop.signal });
    const { value } = await events.body!.getReader().read();
    stop.abort();
    const frame = JSON.parse(new TextDecoder().decode(value).split('\n')[0]!) as LogFrame;
    expect(frame).toMatchObject({ type: 'log', whole: true });
    return frame;
  };

  it('tells a page everything so far, and then each thing as it happens', async () => {
    await serve(async () => receipt());
    await post('/v1/run', { text: 'kubectl get pods' });
    const events = await fetch(url('/v1/events'), { headers: { authorization: `Bearer ${token}` } });
    const reader = events.body!.getReader();
    const frames: LogFrame[] = [];
    const until = async (n: number): Promise<void> => {
      while (frames.length < n) frames.push(...new TextDecoder().decode((await reader.read()).value).split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogFrame));
    };
    await until(1);
    await post('/v1/run', { text: 'kubectl get nodes' });
    await until(3);
    await reader.cancel();
    expect(frames.map((f) => [f.whole ?? false, f.entries.map((e) => [e.command, e.running ?? false])])).toEqual([
      [true, [['kubectl get pods', false]]],
      [false, [['kubectl get nodes', true]]],
      [false, [['kubectl get nodes', false]]],
    ]);
  });

  it('knows a command of yours from one of an assistant and one of the app', async () => {
    await serve(async (req) => receipt({ display: { ...receipt().display, stdout: '{"serverVersion":{"gitVersion":"v1.36.1"}}' }, argv: [...req.argv] }));
    await post('/v1/run', { text: 'kubectl get pods' });
    await post('/v1/run', { text: 'kubectl get svc', origin: { assistant: true } });
    await post('/v1/targets/prod/skew');
    await post('/v1/targets/prod/manifest/apply', { text: 'kind: ConfigMap' });
    expect((await opened()).map((e) => [e.by, e.command])).toEqual([
      ['you', 'kubectl get pods'], ['assistant', 'kubectl get svc'], ['app', 'kubectl version -o json'], ['you', 'kubectl apply -f -'],
    ]);
  });

  it('writes down what broke in the engine, and history that could not be kept', async () => {
    await fs.writeFile(path.join(dir, 'not-a-folder'), '');
    await serve(async () => receipt(), {
      historyDir: path.join(dir, 'not-a-folder', 'runs'),
      view: { targets: () => { throw new Error('the kubeconfig is on fire'); }, binaries: () => { throw new Error('no'); } },
    });
    expect((await fetch(url('/v1/targets?x=1'), { headers: { authorization: `Bearer ${token}` } })).status).toBe(500);
    expect(await post('/v1/run', { text: 'kubectl get pods' })).toBe(200);
    expect((await opened()).filter((e) => e.broke).map((e) => [e.words, e.said])).toEqual([
      ['GET /v1/targets', 'the kubeconfig is on fire'], ['this run is not in History', expect.stringMatching(/^(ENOTDIR|EEXIST|ENOENT)/)],
    ]);
  });

  it('is cleared for who has the token', async () => {
    await serve(async () => receipt(), { app: { version: '1.2.3' } as ServiceOptions['app'] & object });
    await post('/v1/run', { text: 'kubectl get pods' });
    expect(await post('/v1/log/clear', undefined, 'not-the-token')).toBe(401);
    expect(await opened()).toHaveLength(1);
    expect(await post('/v1/log/clear')).toBe(204);
    expect(await whole()).toEqual({ type: 'log', about: `kubectlman 1.2.3 on ${process.platform} ${process.arch}, ${os.release()}`, entries: [], whole: true });
  });
});
