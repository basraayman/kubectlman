import { spawn } from 'node:child_process';
import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../../engine/src/auth.js';
import { createCollectionsFolder } from '../../engine/src/collectionsfolder.js';
import { approvalToken, checkApproval } from '../../engine/src/gate.js';
import { grantPlugin, pluginReport, readPluginGrants, revokePlugin } from '../../engine/src/grants.js';
import { dataDir as engineDataDir } from '../../engine/src/paths.js';
import { RefusedError, whatIsAsked, type Receipt } from '../../engine/src/run.js';
import { createService } from '../../engine/src/service.js';
import http from 'node:http';
import { approvalFor, commandText, dataDir, EXIT, exitCodeOf, main, request, type Io } from '../src/index.js';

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
async function serve(run: (req: any) => Promise<Receipt>, signInProgram?: () => Promise<string>) {
  const tokenPath = path.join(tmp, 'token');
  const token = await issueToken(tokenPath);
  app = createService({
    tokenPath, bindHost: '127.0.0.1',
    workspace: { collections: createCollectionsFolder({ dir: tmp, own: path.join(tmp, 'collections'), home: tmp }), environmentsDir: path.join(tmp, 'environments') },
    run: {
      targets: () => [target], binaryFor: () => ({ choice: { kind: 'latest' as const }, binary: receipt().binary, reason: 'test' }), resolvedPath: () => ({ path: [], source: 'login-shell' } as any),
      kubercPath: () => '/k', kubeconfigPaths: () => [], timeoutMs: 1000, run: run as any,
      ...(signInProgram && { signInProgram }),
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
  // Host-shaped, not `'/work'`: the real CLI sends `process.cwd()`, which on Windows is always
  // drive-qualified, and the service now refuses a drive-less base. A POSIX literal here made nine
  // CLI tests fail on Windows and pass everywhere else -- a fixture that was not the thing shipped.
  cwd: path.resolve('/work'),
  interactive: false,
  ask: async () => { throw new Error('asked'); },
  fetch: request,
  version: '1.2.3',
  assist: async () => { throw new Error('assisted'); },
  readFile: (f) => nodeFs.readFileSync(f, 'utf8'),
  ...over,
});

/** A delete: the real gate asks for confirmation; this stand-in does the same with the real HMAC. */
const gated = (calls: any[]) => async (req: any) => {
  calls.push(req);
  const isDelete = req.argv[0] === 'delete';
  if (isDelete && !checkApproval(whatIsAsked(req), req.approval ?? '', req.secret)) {
    throw new RefusedError('confirmation-required', 'delete removes a resource', req.argv, whatIsAsked(req));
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
    // Joined with the platform's own separator — `:` on POSIX, `;` on Windows — because that is
    // the spelling the user's shell would accept. Taken from the receipt so the two cannot drift.
    expect(errOut).toContain(`path     ${receipt().path.join(path.delimiter)}`);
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
    // An absolute directory on whatever platform this runs on: the engine resolves against it with
    // `path.resolve`, so on Windows a drive-less `/work/app` picks up the current drive and the
    // answer is `D:\\work\\app\\deploy.yaml`. The assertion is built the same way rather than
    // written as a POSIX literal; what it pins is that the CLI sent ITS directory, not the
    // service's.
    const cwd = path.resolve('/work/app');
    expect(await main(['run', '--', 'kubectl', 'diff', '-f', './deploy.yaml'], io({ cwd }))).toBe(0);
    expect(calls[0].argv).toEqual(['diff', '-f', path.join(cwd, 'deploy.yaml')]);
    expect(cwd).not.toBe(process.cwd());  // so "its own directory" is a claim with teeth
    // And the user is shown what they typed, not what was sent.
    expect(errOut).not.toContain(path.join(cwd, 'deploy.yaml'));
  });

  it('exits non-zero with a clear message when the service is not running', async () => {
    await fs.writeFile(path.join(tmp, 'token'), 'a'.repeat(64));
    await fs.writeFile(path.join(tmp, 'port'), '1'); // nothing listens here
    const code = await main(['run', '--', 'kubectl get pods'], io());
    expect(code).toBe(EXIT.unreachable);
    expect(errOut).toContain('cannot reach the service');
    expect(errOut).toContain('Is kubectlman open?');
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

  it('shows a line that writes a file as that line, not as the words the approval is over', async () => {
    await serve(gated([]));
    const line = `kubectl delete pod web-1 > '${path.join(await fs.realpath(tmp), 'gone.txt')}'`;
    expect(await main(['run', '--', line], io({ interactive: false }))).toBe(EXIT.declined);
    expect(errOut).toContain('will run: kubectl delete pod web-1 > ');
    expect(errOut).toContain('gone.txt');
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

  it('shows what the sign-in program says while the command waits for it', async () => {
    // Something that runs, for as long as the program is supposed to.
    const program = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    try {
      await serve(async (req) => {
        let say = (_: string): void => {};
        await req.signIn.by.through({ targetId: 'docker-desktop', program: req.signIn.program }, async () => ({
          child: { pid: process.pid },
          listen: (fn: typeof say) => { say = fn; },
          signIn: () => {
            setTimeout(() => say('Open https://example.com/device and enter ABCD-1234\n'), 100);
            return new Promise((letIn) => { setTimeout(letIn, 4500); });
          },
        }));
        return receipt();
      }, async () => 'aws');
      expect(await main(['run', '--', 'kubectl', 'get', 'pods'], io())).toBe(0);
    } finally { program.kill(); }
    expect(errOut).toContain('kubectlman: aws is signing you in to docker-desktop. This is what it says:\nOpen https://example.com/device and enter ABCD-1234\n');
    expect(errOut.match(/ABCD-1234/g)).toHaveLength(1);
    expect(out).toBe('NAME\nweb-1\n');
  }, 15_000);

  it('says that the sign-in failed, and why to who asks for everything', async () => {
    const r = receipt({ exitCode: 1 });
    await serve(async () => ({ ...r, display: { ...r.display, signInFailure: 'Please run: aws sso login' } }));
    await main(['run', '--', 'kubectl get pods'], io());
    expect(errOut).toMatch(/signs you in failed.*--raw/);
    expect(errOut).not.toContain('sso');
    errOut = '';
    await main(['run', '--raw', '--', 'kubectl get pods'], io());
    expect(errOut).toContain('signs you in failed. It says:\nPlease run: aws sso login\n');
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

  // Added after KUBECTLMAN_DATA shipped in the engine only. The three copies of dataDir diverged
  // for a day: the engine honoured it and this one did not, so with it set the CLI talked to a
  // different engine than the one it was pointed at, while the README promised it moved all of it.
  // The case above cannot catch that, because it never sets the variable.
  it('honours KUBECTLMAN_DATA exactly as the engine does, refusal included', () => {
    for (const [env, platform] of [
      [{ KUBECTLMAN_DATA: '/scratch/km' }, 'darwin'],
      [{ KUBECTLMAN_DATA: '/scratch/km' }, 'linux'],
      [{ KUBECTLMAN_DATA: 'C:\\scratch' }, 'win32'],
      [{ KUBECTLMAN_DATA: '/scratch', XDG_DATA_HOME: '/x' }, 'linux'],
      [{ KUBECTLMAN_DATA: '' }, 'linux'],
    ] as const) {
      expect(dataDir(env, platform, '/h')).toBe(engineDataDir(env, platform, '/h'));
    }
    // A relative value must not quietly fall back to the real directory in either copy.
    for (const platform of ['darwin', 'linux'] as const) {
      expect(() => dataDir({ KUBECTLMAN_DATA: 'scratch' }, platform, '/h')).toThrow();
      expect(() => engineDataDir({ KUBECTLMAN_DATA: 'scratch' }, platform, '/h')).toThrow();
    }
    expect(() => dataDir({ KUBECTLMAN_DATA: '\\scratch' }, 'win32', '/h')).toThrow();
  });
});

/* ------------------------------------------------------------------------- credential plugins */

/** A real service with the real plugin routes over a real grant store on disk. */
async function servePlugins(opts: { needs?: { context: string; command: string; interactive: boolean }[] } = {}) {
  const needs = opts.needs ?? [{ context: 'eks-prod', command: 'aws', interactive: false }];
  const tokenPath = path.join(tmp, 'token');
  const token = await issueToken(tokenPath);
  const store = path.join(tmp, 'store');
  await fs.mkdir(store, { recursive: true });
  const onPath = (p: string) => p === '/opt/homebrew/bin/aws';
  app = createService({
    tokenPath,
    bindHost: '127.0.0.1',
    plugins: {
      report: async () => {
        const { granted, dropped } = await readPluginGrants(store, 'darwin');
        return { ...pluginReport(needs, granted, ['/opt/homebrew/bin'], 'darwin', onPath), dropped };
      },
      grant: (c) => grantPlugin(store, c, 'darwin'),
      revoke: (c) => revokePlugin(store, c),
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  await fs.writeFile(path.join(tmp, 'port'), String((app.server.address() as { port: number }).port));
  return { token, store };
}

describe('plugins', () => {
  it('lists what is needed, what it resolves to, and that nothing is granted', async () => {
    await servePlugins();
    expect(await main(['plugins'], io())).toBe(0);
    expect(out).toContain('aws');
    expect(out).toContain('/opt/homebrew/bin/aws');
    expect(out).toMatch(/not granted/);
    expect(out).toContain('eks-prod');
  });

  it('says a fresh install grants nothing, rather than printing an empty list', async () => {
    await servePlugins();
    await main(['plugins'], io());
    expect(out).toMatch(/DenyAll|no credential plugin/i);
  });

  it('refuses to grant without a terminal unless --yes is given, and grants nothing', async () => {
    const { store } = await servePlugins();
    const code = await main(['plugins', 'grant', 'aws'], io({ interactive: false }));
    expect(code).toBe(EXIT.declined);
    expect(errOut).toMatch(/no terminal/);
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual([]);
  });

  it('grants with --yes from a script, after printing what it means', async () => {
    const { store } = await servePlugins();
    expect(await main(['plugins', 'grant', 'aws', '--yes'], io({ interactive: false }))).toBe(0);
    expect(errOut).toContain('as you');
    expect(errOut).toContain('/opt/homebrew/bin/aws');
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual(['/opt/homebrew/bin/aws']);
  });

  it('asks on a terminal, prints the consent text first, and grants only on "yes"', async () => {
    const { store } = await servePlugins();
    const asked: string[] = [];
    /** What the user had already been shown at the moment the question was put to them. */
    let shownWhenAsked = '';
    const code = await main(['plugins', 'grant', 'aws'], io({
      interactive: true,
      ask: async (q) => { asked.push(q); shownWhenAsked = errOut; return 'yes'; },
    }));
    expect(code).toBe(0);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/grant it\?/);
    // Consent to something unread is not consent: the whole text must already be on screen when
    // the question is asked, not printed afterwards.
    expect(shownWhenAsked).toContain('runs /opt/homebrew/bin/aws');
    expect(shownWhenAsked).toContain('as you');
    expect(shownWhenAsked).toContain('kubectlman plugins revoke /opt/homebrew/bin/aws');
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual(['/opt/homebrew/bin/aws']);
  });

  it('grants nothing on any answer but "yes"', async () => {
    for (const answer of ['', 'y', 'Y', 'no', 'sure', 'YES please']) {
      const { store } = await servePlugins();
      const code = await main(['plugins', 'grant', 'aws'], io({ interactive: true, ask: async () => answer }));
      expect(code).toBe(EXIT.declined);
      expect((await readPluginGrants(store, 'darwin')).granted).toEqual([]);
      await app?.close(); app = undefined;
    }
  });

  it('treats a closed terminal as a no', async () => {
    const { store } = await servePlugins();
    const code = await main(['plugins', 'grant', 'aws'], io({
      interactive: true, ask: async () => { throw new Error('closed'); },
    }));
    expect(code).toBe(EXIT.declined);
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual([]);
  });

  it('revokes without asking: removing a permission needs no confirmation', async () => {
    const { store } = await servePlugins();
    await grantPlugin(store, '/opt/homebrew/bin/aws', 'darwin');
    expect(await main(['plugins', 'revoke', '/opt/homebrew/bin/aws'], io())).toBe(0);
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual([]);
    expect(out + errOut).toMatch(/revoked/i);
  });

  it('says plainly when there was nothing to revoke', async () => {
    await servePlugins();
    expect(await main(['plugins', 'revoke', '/opt/homebrew/bin/aws'], io())).toBe(0);
    expect(errOut).toMatch(/was not granted|nothing to revoke/i);
  });

  it('refuses to grant a binary no context needs', async () => {
    const { store } = await servePlugins();
    const code = await main(['plugins', 'grant', '/bin/sh', '--yes'], io());
    expect(code).toBe(EXIT.usage);
    expect(errOut).toMatch(/no context/);
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual([]);
  });

  it('reports a needed command that resolves nowhere, and will not grant it', async () => {
    const { store } = await servePlugins({ needs: [{ context: 'c', command: 'kubelogin', interactive: false }] });
    await main(['plugins'], io());
    expect(out).toContain('(nothing on this PATH)');
    // EXIT.usage specifically, and a message naming the problem: the service refuses this too
    // (409 unresolvable-plugin), and asserting only "not 0" passed on the service's guard alone,
    // whether or not the CLI had one. This pins the CLI's own refusal and its explanation.
    expect(await main(['plugins', 'grant', 'kubelogin', '--yes'], io())).toBe(EXIT.usage);
    expect(errOut).toMatch(/not\s+on the PATH this service resolved/);
    expect(errOut).toContain('Nothing was granted');
    expect((await readPluginGrants(store, 'darwin')).granted).toEqual([]);
  });

  it('shows the granted state after granting', async () => {
    await servePlugins();
    await main(['plugins', 'grant', 'aws', '--yes'], io());
    out = '';
    await main(['plugins'], io());
    expect(out).toMatch(/granted/);
    expect(out).not.toMatch(/not granted/);
  });

  it('rejects a bad plugins subcommand rather than guessing', async () => {
    await servePlugins();
    expect(await main(['plugins', 'frobnicate', 'aws'], io())).toBe(EXIT.usage);
    expect(await main(['plugins', 'grant'], io())).toBe(EXIT.usage);
    expect(await main(['plugins', 'revoke'], io())).toBe(EXIT.usage);
    expect(await main(['plugins', 'grant', 'a', 'b'], io())).toBe(EXIT.usage);
  });
});

describe('test', () => {
  const save = async (dir: string, id: string, text: string) => {
    await fs.mkdir(path.join(tmp, dir), { recursive: true });
    await fs.writeFile(path.join(tmp, dir, `${id}.yaml`), text);
  };
  const smoke = (items: string) => save('collections', 'smoke-1', `schema: 2\nname: Smoke checks\nitems:\n${items}`);
  const item = (name: string, text: string, rest = '') => `- name: ${name}\n  text: ${text}\n${rest}`;
  /** Answers by what was asked: a pod list, a deployment, and nothing found. */
  const answers = (ran: string[]) => async (req: any) => {
    const text = req.argv.join(' ');
    ran.push(text);
    if (text.includes('gone')) return receipt({ argv: req.argv, exitCode: 1, stdout: '', stderr: 'Error: not found\n' });
    if (text.includes('-o json')) return receipt({ argv: req.argv, stdout: '{"status":{"readyReplicas":2}}' });
    return receipt({ argv: req.argv });
  };

  it('runs a collection in the order the sidebar shows it, and says what passed', async () => {
    const ran: string[] = [];
    await serve(answers(ran));
    await smoke(item('pods', 'kubectl get pods', '  folder: b\n')
      + item('replicas', 'kubectl get deploy web -n {{ns}} -o json', '  folder: a\n  tests: [{ of: json, path: .status.readyReplicas, op: is, value: 3 }]\n')
      + item('first', 'kubectl get ns')
      + item('old one is gone', 'kubectl get pod gone', '  folder: c\n  tests: [{ of: exit, op: is, value: 1 }]\n'));
    await save('environments', 'dev-1', 'schema: 1\nname: Dev\nvalues: { ns: shop }\n');

    expect(await main(['test', 'smoke checks', '--env', 'Dev'], io())).toBe(1);
    expect(ran).toEqual(['get ns', 'get deploy web -n shop -o json', 'get pods', 'get pod gone']);
    expect(out).toBe([
      'ok    first  123 ms',
      'FAIL  a/replicas  123 ms',
      '      .status.readyReplicas is 3: it is 2',
      'ok    b/pods  123 ms',
      'ok    c/old one is gone  123 ms',
      '',
      '3 passed, 1 failed',
      '',
    ].join('\n'));
  });

  it('takes a value from one command to the next', async () => {
    const ran: string[] = [];
    let pods = ['web-1'];
    await serve(async (req) => {
      ran.push(req.argv.join(' '));
      return receipt({ argv: req.argv, stdout: JSON.stringify({ items: pods.map((name) => ({ metadata: { name } })) }) });
    });
    const keep = '  tests: [{ of: json, path: ".items[0].metadata.name", op: set as, value: pod }]\n';
    await smoke(item('first pod', 'kubectl get pods -o json', keep) + item('its log', 'kubectl logs {{pod}} --tail=5'));
    await save('environments', 'dev-1', 'schema: 1\nname: Dev\nvalues: { pod: web-9 }\n');
    expect(await main(['test', 'smoke-1', '--env', 'Dev'], io())).toBe(0);
    expect(ran).toEqual(['get pods -o json', 'logs web-1 --tail=5']);

    // Without one, not the environment's instead: it would be the log of another pod.
    [pods, out] = [[], ''];
    expect(await main(['test', 'smoke-1', '--env', 'Dev'], io())).toBe(1);
    expect(ran).toHaveLength(3);
    expect(out).toContain('      .items[0].metadata.name set as {{pod}}: there is nothing at .items[0].metadata.name\n');
    expect(out).toContain('FAIL  its log  not run: {{pod}} has no value, so nothing was run\n');
  });

  it('does not go on with a value from before when the command that gets it does not run', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    const keep = '  tests: [{ of: output, op: set as, value: pod }]\n';
    await smoke(item('first pod', 'kubectl get pods -o name', keep) + item('delete it', 'kubectl delete pod web-1 -o name', keep) + item('its log', 'kubectl logs {{pod}}'));
    expect(await main(['test', 'smoke-1'], io())).toBe(1);
    expect(out).toContain('FAIL  delete it  not run: it needs a yes\nFAIL  its log  not run: {{pod}} has no value, so nothing was run\n');
  });

  it('keeps a folder and the folders in it together, as the sidebar does', async () => {
    const ran: string[] = [];
    await serve(answers(ran));
    await smoke(['web/checks', 'web-old', 'web'].map((f, i) => item(`n${i}`, `kubectl get pod p${i}`, `  folder: ${f}\n`)).join(''));
    await main(['test', 'smoke-1'], io());
    expect(ran).toEqual(['get pod p2', 'get pod p0', 'get pod p1']);
  });

  it('answers 0 when all is well, and takes the id as well', async () => {
    await serve(answers([]));
    await smoke(item('pods', 'kubectl get pods'));
    expect(await main(['test', 'smoke-1'], io())).toBe(0);
    expect(out).toMatch(/1 passed\n$/);
  });

  it('shows what kubectl said when it was the command that failed', async () => {
    await serve(answers([]));
    await smoke(item('pod', 'kubectl get pod gone'));
    expect(await main(['test', 'smoke-1'], io())).toBe(1);
    expect(out).toMatch(/FAIL {2}pod {2}123 ms\n {6}exit code is 0: it is 1\n {6}Error: not found\n/);
  });

  it('leaves out what only ends when somebody stops it', async () => {
    const ran: string[] = [];
    await serve(answers(ran));
    await smoke(item('log', 'kubectl logs -f web-1') + item('shell', 'kubectl exec -it web-1 -- sh') + item('pods', 'kubectl get pods'));
    expect(await main(['test', 'smoke-1'], io())).toBe(0);
    expect(ran).toEqual(['get pods']);
    expect(out).toMatch(/^skip {2}log {2}it runs until somebody stops it\nskip {2}shell {2}it needs a terminal\nok/);
    expect(out).toMatch(/1 passed, 2 skipped\n$/);
  });

  it('says in its help how it ends, because a script goes by that', async () => {
    expect(await main(['--help'], io())).toBe(0);
    expect(out + errOut).toContain('ends with 0 when all of them passed, 1 when one did not and 64 when there was nothing to check');
  });

  it('is not all well when there was nothing it could check', async () => {
    await serve(answers([]));
    await smoke(item('log', 'kubectl logs -f web-1') + item('shell', 'kubectl exec -it web-1 -- sh'));
    expect(await main(['test', 'smoke-1'], io())).toBe(EXIT.usage);
    expect(out).toMatch(/\n2 skipped\n$/);
    expect(errOut).toBe('kubectlman: Smoke checks has nothing in it that this can check.\n');
  });

  it('asks before a command that changes something, and counts a no as a failure', async () => {
    const calls: any[] = [];
    await serve(gated(calls));
    await smoke(item('clean up', 'kubectl delete pod web-1'));
    expect(await main(['test', 'smoke-1'], io())).toBe(1);
    expect(out).toMatch(/FAIL {2}clean up {2}not run: it needs a yes\n/);
    expect(await main(['test', 'smoke-1'], io({ interactive: true, ask: async () => 'yes' }))).toBe(0);
    expect(await main(['test', 'smoke-1', '--yes'], io())).toBe(0);
  });

  it('says why one was not run at all', async () => {
    await serve(answers([]));
    await smoke(item('pods', 'kubectl get pods -n {{ns}}'));
    expect(await main(['test', 'smoke-1'], io())).toBe(1);
    expect(out).toMatch(/FAIL {2}pods {2}not run: \{\{ns\}\} has no value/);
  });

  it('lists the collections when none is named, and when it does not know the one that is', async () => {
    await serve(answers([]));
    await smoke(item('pods', 'kubectl get pods'));
    expect(await main(['test'], io())).toBe(0);
    expect(out).toBe('smoke-1\tSmoke checks\t1 command\n');
    expect(await main(['test', 'nope'], io())).toBe(EXIT.usage);
    expect(errOut).toMatch(/no collection called 'nope'/);
    expect(await main(['test', 'smoke-1', '--env', 'nope'], io())).toBe(EXIT.usage);
    expect(errOut).toMatch(/no environment called 'nope'/);
  });

  it('says once, and not once a command, that it does not know which cluster', async () => {
    await serve(answers([]));
    await smoke(item('one', 'kubectl get pods') + item('two', 'kubectl get pods'));
    expect(await main(['test', 'smoke-1', '--target', 'nope'], io())).toBe(EXIT.usage);
    expect(out).toBe('');
    expect(errOut).toBe('kubectlman: no target with that id (see `kubectlman targets`, then --target <id>)\n');
  });

  it('has nothing to say yes to when a collection has no commands', async () => {
    await serve(answers([]));
    await smoke('');
    expect(await main(['test', 'smoke-1'], io())).toBe(EXIT.usage);
    expect(errOut).toMatch(/has no commands/);
  });
});

describe('the rest of the program', () => {
  it('says which version it is, whether or not the app is open', async () => {
    expect(await main(['--version'], io())).toBe(0);
    expect(out).toBe('1.2.3\n');
  });

  it('serves an assistant, whether or not the app is open', async () => {
    let served = 0;
    expect(await main(['mcp'], io({ assist: async () => { served += 1; } }))).toBe(0);
    expect([served, out, errOut]).toEqual([1, '', '']);
    expect(await main(['mcp', 'please'], io())).toBe(EXIT.usage);
  });

  it('talks to the app without the five minutes that `fetch` gives an answer', async () => {
    const seen: unknown[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; }).on('end', () => {
        seen.push([req.method, req.url, req.headers['x-a'], body]);
        // In pieces that split a character in two, as a socket does.
        const bytes = Buffer.from('{"a":"é"}');
        res.writeHead(409).write(bytes.subarray(0, 7));
        setTimeout(() => res.end(bytes.subarray(7)), 20);
      });
    });
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const r = await request(`${base}/x?y=1`, { method: 'POST', headers: { 'x-a': 'b' }, body: '{}' });
      expect([r.status, await r.text()]).toEqual([409, '{"a":"é"}']);
      expect(seen).toEqual([['POST', '/x?y=1', 'b', '{}']]);
      await expect(request(`${base}/`, { signal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
    } finally {
      server.close();
    }
    await expect(request(`${base}/`, {})).rejects.toThrow(/ECONNREFUSED/);
  });
});
