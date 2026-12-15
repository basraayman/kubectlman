import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../../engine/src/auth.js';
import { approvalToken, checkApproval } from '../../engine/src/gate.js';
import { dataDir as engineDataDir } from '../../engine/src/paths.js';
import { RefusedError, type Receipt } from '../../engine/src/run.js';
import { createService } from '../../engine/src/service.js';
import { approvalFor, commandText, dataDir, EXIT, exitCodeOf, main, type Io } from '../src/index.js';

const target = { id: 'docker-desktop', context: 'docker-desktop', namespace: 'default', server: 'https://127.0.0.1:6443' };

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  command: 'kubectl get pods -n kube-system',
  argv: ['get', 'pods', '-n', 'kube-system', '--request-timeout=30s'],
  binary: { path: '/usr/local/bin/kubectl', version: 'v1.36.1', managed: false },
  provenance: { source: 'path', digest: 'not-recorded', signature: 'not-recorded', summary: 'found on PATH; no digest recorded' },
  target, path: ['/usr/local/bin', '/usr/bin'], pathSource: 'login-shell', env: {},
  exitCode: 0, signal: null, timedOut: false, truncated: false, durationMs: 123,
  stdout: 'NAME\nweb-1\n', stderr: '',
  redaction: { stdout: { redacted: [] }, stderr: { redacted: [] } },
  display: { command: 'kubectl get pods -n kube-system', argv: [], stdout: 'NAME\nweb-1\n', stderr: '' },
  calls: [{ id: '1', verb: 'GET', path: '/api/v1/namespaces/kube-system/pods', status: 200, ms: 17, redacted: [] }],
  ...over,
} as Receipt);

let tmp: string;
let root_: string;
let app: FastifyInstance | undefined;
let out: string;
let errOut: string;

beforeEach(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-cli-'));
  root_ = root;
  tmp = path.join(root, 'kubectlman'); // where dataDir() puts it for XDG_DATA_HOME=root
  await fs.mkdir(tmp);
  out = ''; errOut = '';
});
afterEach(async () => { await app?.close(); app = undefined; await fs.rm(root_, { recursive: true, force: true }); });

/** A real service on a real loopback port, with the real token file, and a stand-in `run`. */
async function serve(run: (req: any) => Promise<Receipt>) {
  const tokenPath = path.join(tmp, 'token');
  const token = await issueToken(tokenPath);
  app = createService({
    tokenPath, bindHost: '127.0.0.1',
    run: {
      targets: () => [target], binaryFor: () => receipt().binary, resolvedPath: () => ({ path: [], source: 'login-shell' } as any),
      kubercPath: () => '/k', kubeconfigPaths: () => [], timeoutMs: 1000, run: run as any,
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  await fs.writeFile(path.join(tmp, 'port'), String((app.server.address() as { port: number }).port));
  return token;
}

const io = (over: Partial<Io> = {}): Io => ({
  env: { XDG_DATA_HOME: root_ },
  platform: 'linux',
  home: '/nonexistent',
  stdout: { write: (s) => { out += s; } },
  stderr: { write: (s) => { errOut += s; } },
  cwd: '/work',
  interactive: false,
  ask: async () => { throw new Error('asked'); },
  fetch,
  readFile: (f) => nodeFs.readFileSync(f, 'utf8'),
  ...over,
});

/** A delete: the real gate asks for confirmation; this stand-in does the same with the real HMAC. */
const gated = (calls: any[]) => async (req: any) => {
  calls.push(req);
  const isDelete = req.argv[0] === 'delete';
  if (isDelete && !checkApproval(req.argv, req.approval ?? '', req.secret)) {
    throw new RefusedError('confirmation-required', 'delete removes a resource', req.argv);
  }
  if (req.argv[0] === 'exec') throw new RefusedError('rejected', 'exec is not allowed', req.argv);
  return receipt({ command: `kubectl ${req.argv.join(' ')}` });
};

describe('run', () => {
  it('prints the resolved command, exit code, duration and wire calls for a run', async () => {
    await serve(async () => receipt());
    const code = await main(['run', '--', 'kubectl', 'get', 'pods', '-n', 'kube-system'], io());
    expect(code).toBe(0);
    expect(errOut).toContain('command  kubectl get pods -n kube-system');
    expect(errOut).toContain('exit 0  123 ms');
    expect(errOut).toMatch(/GET\s+200\s+17 ms\s+\/api\/v1\/namespaces\/kube-system\/pods/);
    expect(out).toBe('NAME\nweb-1\n');          // the child's stdout alone, pipeable
    expect(errOut).not.toContain('login-shell'); // PATH is for --explain
  });

  it('prints the resolved PATH and its source when --explain is passed', async () => {
    await serve(async () => receipt());
    await main(['run', '--explain', '--', 'kubectl get pods'], io());
    expect(errOut).toContain('path     /usr/local/bin:/usr/bin');
    expect(errOut).toContain('resolved from: login-shell');
  });

  it('exits with the child code, 124 on timeout, 128+n on a signal', () => {
    expect(exitCodeOf({ exitCode: 3, signal: null, timedOut: false })).toBe(3);
    expect(exitCodeOf({ exitCode: null, signal: 'SIGKILL', timedOut: true })).toBe(124);
    expect(exitCodeOf({ exitCode: null, signal: 'SIGTERM', timedOut: false })).toBe(143);
  });

  it('passes the child exit code through', async () => {
    await serve(async () => receipt({ exitCode: 1, stderr: 'boom' }));
    expect(await main(['run', '--', 'kubectl get nope'], io())).toBe(1);
  });

  it('exits non-zero and prints the reason when the gate rejects a command', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    const code = await main(['run', '--', 'kubectl', 'exec', 'web-1', '--', 'sh'], io());
    expect(code).toBe(EXIT.refused);
    expect(errOut).toContain('refused: exec is not allowed');
    expect(out).toBe('');
  });

  it('sends its own working directory, so a relative file path means the user’s file', async () => {
    // The CLI is where a working directory exists; the engine is where the flag table is. The CLI
    // sends the one and the engine uses the other, so `-f ./deploy.yaml` names the file next to
    // the terminal rather than the file next to the service.
    const calls: any[] = [];
    await serve(async (req: any) => { calls.push(req); return receipt({ argv: req.argv }); });
    expect(await main(['run', '--', 'kubectl', 'diff', '-f', './deploy.yaml'], io({ cwd: '/work/app' }))).toBe(0);
    expect(calls[0].argv).toEqual(['diff', '-f', '/work/app/deploy.yaml']);
    // And the user is shown what they typed, not what was sent.
    expect(errOut).not.toContain('/work/app/deploy.yaml');
  });

  it('exits non-zero with a clear message when the service is not running', async () => {
    await fs.writeFile(path.join(tmp, 'token'), 'a'.repeat(64));
    await fs.writeFile(path.join(tmp, 'port'), '1'); // nothing listens here
    const code = await main(['run', '--', 'kubectl get pods'], io());
    expect(code).toBe(EXIT.unreachable);
    expect(errOut).toContain('cannot reach the service');
    expect(errOut).toContain('npm start');
  });

  it('says so, and exits unreachable, when there is no token or port at all', async () => {
    expect(await main(['targets'], io())).toBe(EXIT.unreachable);
    expect(errOut).toContain('does not look like it is running');
  });

  it('refuses to mutate non-interactively without --yes and says so', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    const code = await main(['run', '--', 'kubectl delete pod web-1'], io({ interactive: false }));
    expect(code).toBe(EXIT.declined);
    expect(errOut).toContain('will run: kubectl delete pod web-1');
    expect(errOut).toContain('no terminal to ask on');
    expect(calls).toHaveLength(1);                       // never re-sent
    expect(calls[0].approval).toBeUndefined();
  });

  it('with --yes, re-sends with a valid approval and prints the frozen argv it approved', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    const code = await main(['run', '--yes', '--', 'kubectl delete pod web-1'], io());
    expect(code).toBe(0);
    expect(errOut).toContain('will run: kubectl delete pod web-1');
    expect(errOut).toContain('--yes given');
    expect(calls).toHaveLength(2);
  });

  it('asks on a terminal, and runs only for an explicit "yes"', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    expect(await main(['run', '--', 'kubectl delete pod web-1'], io({ interactive: true, ask: async () => 'y' }))).toBe(EXIT.declined);
    expect(calls).toHaveLength(1);
    errOut = '';
    expect(await main(['run', '--', 'kubectl delete pod web-1'], io({ interactive: true, ask: async () => 'yes' }))).toBe(0);
    expect(calls).toHaveLength(3);
  });

  it('treats an aborted prompt (Ctrl-D) as declined', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    const code = await main(['run', '--', 'kubectl delete pod web-1'], io({ interactive: true, ask: async () => { throw new Error('aborted'); } }));
    expect(code).toBe(EXIT.declined);
    expect(calls).toHaveLength(1);
  });

  it('says a stream was withheld, in the engine\'s words, instead of printing nothing', async () => {
    await serve(async () => receipt({
      stdout: '[withheld: this command reads Secrets]',
      redaction: { stdout: { redacted: [], withheld: 'secret-context' }, stderr: { redacted: [] } },
    }));
    await main(['run', '--', 'kubectl get secret x -o yaml'], io());
    expect(errOut).toContain('stdout WITHHELD (secret-context): [withheld: this command reads Secrets]');
    expect(out).toBe('');
  });

  it('sends a usage error for run without a command, and for an unknown subcommand', async () => {
    expect(await main(['run'], io())).toBe(EXIT.usage);
    expect(await main(['frobnicate'], io())).toBe(EXIT.usage);
    expect(await main(['run', '--bogus', '--', 'x'], io())).toBe(EXIT.usage);
    expect(await main(['run', '--timeout', 'abc', '--', 'kubectl get pods'], io())).toBe(EXIT.usage);
  });
});

describe('pieces', () => {
  it('requotes words after -- into one command text, and takes a lone word as the text', () => {
    expect(commandText(['kubectl', 'get', 'pods'])).toBe('kubectl get pods');
    expect(commandText(['kubectl', 'get', 'pods', '-l', 'a=b c'])).toBe("kubectl get pods -l 'a=b c'");
    expect(commandText(['kubectl', 'echo', "it's"])).toBe("kubectl echo 'it'\\''s'");
    expect(commandText(['kubectl get pods -A'])).toBe('kubectl get pods -A');
  });

  it('computes the same approval as the engine, for awkward argv', () => {
    const token = 'f'.repeat(64);
    for (const argv of [['delete', 'pod', 'web-1'], ['a b', 'c'], ['ab', 'c'], ['é', '']]) {
      expect(approvalFor(argv, token)).toBe(approvalToken(argv, token));
    }
  });

  it('looks for the token where the engine writes it, on every platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const env = { XDG_DATA_HOME: '/x', LOCALAPPDATA: 'C:\\L' };
      expect(dataDir(env, platform, '/h')).toBe(engineDataDir(env, platform, '/h'));
    }
  });
});
