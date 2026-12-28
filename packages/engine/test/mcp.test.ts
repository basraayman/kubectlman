/**
 * An assistant using the app, as an assistant would: the official MCP client on one end, a real
 * service with the real gate on the other. Only kubectl is a stand-in.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { Client, InMemoryTransport, type CallToolResult } from '@modelcontextprotocol/client';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../src/auth.js';
import { createCollectionsFolder } from '../src/collectionsfolder.js';
import { checkApproval, classify, classifyForAssistant } from '../src/gate.js';
import { connection } from '../src/connection.js';
import { assistant, serveAssistant } from '../src/mcp.js';
import { approvalWords, weigh } from '../src/pipeline.js';
import { RefusedError, whatIsAsked, type Receipt } from '../src/run.js';
import { createService } from '../src/service.js';
import { deployment, podsOf, service, shop, written, type Json } from './shop.js';

const TARGETS = [
  { id: 'dev', context: 'dev', namespace: 'default', server: 'https://10.0.0.1:6443' },
  { id: 'prod', context: 'prod', namespace: 'shop', server: 'https://10.0.0.2:6443' },
];
const YAML = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n  namespace: shop\ndata:\n  colour: blue\n';

type Ran = { argv: string[]; target: string; stdin?: string };
type Answer = Partial<Pick<Receipt, 'stdout' | 'stderr' | 'exitCode' | 'nothingArrived'>> & { wait?: boolean; /** The app works with it, so it is as kubectl wrote it. */ whole?: true };

let dir: string;
let app: FastifyInstance | undefined;
let ran: Ran[];
let stopped: number;
let answers: (argv: string[]) => Answer;
let clock: number;
const open: { client: Client; server: StdioServerHandle }[] = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-mcp-'));
  ran = []; stopped = 0; clock = 1_000_000;
  answers = () => ({ stdout: 'web-1   1/1   Running\n' });
});
afterEach(async () => {
  for (const { client, server } of open.splice(0)) { await client.close(); await server.close(); }
  await app?.close(); app = undefined;
  await fs.rm(dir, { recursive: true, force: true });
});

/** kubectl, after the gate that `runCommand` puts in front of it. */
async function kubectl(req: any): Promise<Receipt> {
  const gate = req.pipe ? weigh(req.pipe, req.grants, process.platform, req.assistant) : (req.assistant ? classifyForAssistant : classify)(req.argv, req.grants);
  const words = req.pipe ? approvalWords(req.pipe) : req.argv;
  if (gate.decision === 'reject') throw new RefusedError('rejected', gate.reason, words);
  if (gate.decision === 'confirm' && !checkApproval(whatIsAsked(req), req.approval ?? '', req.secret)) {
    throw new RefusedError('confirmation-required', gate.reason, words, whatIsAsked(req));
  }
  ran.push({ argv: req.argv, target: req.target.id, ...(req.stdin !== undefined && { stdin: req.stdin }) });
  const a = answers(req.argv);
  if (a.wait) await new Promise<void>((done) => req.signal.addEventListener('abort', () => { stopped += 1; done(); }));
  const [stdout, stderr] = [a.stdout ?? '', a.stderr ?? ''];
  return {
    command: req.command, argv: req.argv, target: req.target,
    binary: { path: '/Users/someone/bin/kubectl', version: 'v1.36.1', managed: false },
    provenance: { source: 'path', digest: 'not-recorded', signature: 'not-recorded', summary: '' },
    path: ['/Users/someone/bin'], pathSource: 'login-shell', env: { HOME: '/Users/someone' },
    exitCode: a.exitCode ?? 0, signal: null, timedOut: false, truncated: false, durationMs: 12,
    stdout, stderr, redaction: { stdout: { redacted: [] }, stderr: { redacted: [] } },
    display: { command: req.command, argv: [], stdout: a.whole ? stdout : `raw hunter2 ${stdout}`, stderr, signInFailure: 'raw hunter2' },
    ...(a.nothingArrived && { nothingArrived: true }),
    calls: [{ id: '1', verb: 'GET', path: '/api/v1/pods', status: 200, ms: 7, redacted: [] }],
  } as unknown as Receipt;
}

/** Open the app: a service on a port of its own, with its token and port where the app puts them. */
async function openApp(targets = [TARGETS[0]!], more = {}): Promise<void> {
  const tokenPath = path.join(dir, 'token');
  await issueToken(tokenPath);
  app = createService({
    tokenPath, bindHost: '127.0.0.1', historyDir: path.join(dir, 'runs'),
    workspace: { collections: createCollectionsFolder({ dir, own: path.join(dir, 'collections'), home: dir }), environmentsDir: path.join(dir, 'environments') },
    view: { targets: async () => ({ targets, warnings: [], refusedContexts: [], fileErrors: [], credentialPlugins: [], current: 'dev', ...more }) } as any,
    run: {
      targets: () => targets, resolvedPath: () => ({ path: [], source: 'login-shell' } as any),
      binaryFor: () => ({ choice: { kind: 'latest' as const }, reason: 'test', binary: { path: path.join(dir, 'k'), version: 'v1.36.1', managed: false } }) as any,
      kubercPath: () => '/k', kubeconfigPaths: () => [], timeoutMs: 60_000, run: kubectl as any, helm: async () => ({ path: '/h', version: 'v4.3.3', managed: false }),
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  await fs.writeFile(path.join(dir, 'port'), `${(app.server.address() as { port: number }).port}\n`);
}
/** Talk to it directly, to set something up or to see what it kept. */
const direct = async (method: 'GET' | 'POST', url: string, body?: object): Promise<any> => {
  const token = await fs.readFile(path.join(dir, 'token'), 'utf8');
  const host = `127.0.0.1:${(app!.server.address() as { port: number }).port}`;
  return (await app!.inject({ method, url, headers: { authorization: `Bearer ${token}`, host }, ...(body && { payload: body }) })).json();
};

type Said = { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, boolean> };
const YES: Said = { action: 'accept', content: { approve: true } };
let asked: string[];

/** An assistant. `person` answers the questions; without one, this client cannot ask any. */
async function connect(person?: () => Said, mode: 'legacy' | 'auto' = 'auto') {
  asked = [];
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const server = serveStdio(assistant({ dataDir: dir, version: '9.9.9', now: () => clock }), { transport: theirs });
  const client = new Client({ name: 'test', version: '1' }, { capabilities: person ? { elicitation: {} } : {}, versionNegotiation: { mode } });
  if (person) client.setRequestHandler('elicitation/create', async (r) => { asked.push(r.params.message); return person(); });
  await client.connect(ours);
  open.push({ client, server });
  const call = async (name: string, args: object = {}, options?: { signal: AbortSignal }) => {
    const r = await client.callTool({ name, arguments: args as Record<string, unknown> }, options) as CallToolResult;
    return { failed: r.isError === true, text: r.content.map((c) => (c.type === 'text' ? c.text : `<${c.type}>`)).join('\n') };
  };
  return { client, call, wire: ours };
}

const READS = ['overview', 'kubectl_read', 'read_map', 'read_collection', 'run_collection', 'read_history'];
const CHANGES = ['kubectl_with_approval', 'apply_manifest'];

describe('connecting', () => {
  for (const mode of ['auto', 'legacy'] as const) {
    it(`lists what there is before the app is open (${mode})`, async () => {
      const { client, call } = await connect(undefined, mode);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...READS, ...CHANGES, 'save_to_collection'].sort());
      for (const t of tools) {
        expect(t.title, t.name).toBeTruthy();
        expect(t.annotations?.readOnlyHint, t.name).toBe(READS.includes(t.name));
        expect(t.annotations?.destructiveHint, t.name).toBe(CHANGES.includes(t.name));
      }
      expect(await call('overview')).toEqual({ failed: true, text: expect.stringContaining('kubectlman is not open') });
    });
  }

  it('finds the app again after a restart, on another port and with another token', async () => {
    const { call } = await connect();
    await openApp();
    expect((await call('kubectl_read', { command: 'get pods' })).text).toContain('web-1');
    await app!.close();
    expect((await call('kubectl_read', { command: 'get pods' })).text).toContain('kubectlman is not open');
    await openApp();
    expect((await call('kubectl_read', { command: 'get pods' })).text).toContain('web-1');
  });

  it('serves the one that started it, until that hangs up', async () => {
    await openApp();
    const [stdin, stdout] = [new PassThrough(), new PassThrough()];
    const before = process.env.KUBECTLMAN_DATA;
    process.env.KUBECTLMAN_DATA = dir;
    const served = serveAssistant(stdin, stdout, '9.9.9');
    process.env.KUBECTLMAN_DATA = before ?? '';
    const lines = readline.createInterface({ input: stdout })[Symbol.asyncIterator]();
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } })}\n`);
    expect(JSON.parse((await lines.next()).value)).toMatchObject({ id: 1, result: { serverInfo: { name: 'kubectlman', version: '9.9.9' } } });
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'kubectl_read', arguments: { command: 'get pods' } } })}\n`);
    expect((await lines.next()).value).toContain('web-1');
    stdin.end();
    await served;
  });

  it('gives the line to add it with, quoted for the shell it is pasted into', () => {
    const mac = connection({ command: '/Applications/My Apps/kubectlman', args: ['mcp'] }, 'darwin');
    expect(mac.claudeCode).toBe("claude mcp add --scope user kubectlman -- '/Applications/My Apps/kubectlman' mcp");
    expect(JSON.parse(mac.config)).toEqual({ mcpServers: { kubectlman: { command: '/Applications/My Apps/kubectlman', args: ['mcp'] } } });
    const win = connection({ command: 'C:\\Users\\Jo Li\\kubectlman.exe', args: ['mcp'] }, 'win32');
    expect(win.claudeCode).toBe('claude mcp add --scope user kubectlman -- "C:\\Users\\Jo Li\\kubectlman.exe" mcp');
  });

  it('says where the data is when that is not where an assistant would look', () => {
    const moved = connection({ command: '/k', args: ['mcp'], dataDir: '/my data' }, 'linux');
    expect(moved.claudeCode).toBe("claude mcp add --env 'KUBECTLMAN_DATA=/my data' --scope user kubectlman -- /k mcp");
    expect(JSON.parse(moved.config).mcpServers.kubectlman.env).toEqual({ KUBECTLMAN_DATA: '/my data' });
  });
});

describe('what is there', () => {
  it('names the clusters, the collections and the environments, without the values in them', async () => {
    await openApp(TARGETS);
    await direct('POST', '/v1/environments', { environment: { schema: 1, name: 'Staging', values: { ns: 'hunter2' } } });
    await direct('POST', '/v1/collections', { collection: { schema: 1, name: 'Checks', items: [{ type: 'request', id: 'a', name: 'pods', folder: '', text: 'get pods' }] } });
    const { call } = await connect();
    const { text } = await call('overview');
    expect(JSON.parse(text)).toMatchObject({
      clusters: [{ cluster: 'dev', namespace: 'default', current: true }, { cluster: 'prod', namespace: 'shop' }],
      collections: [{ name: 'Checks', commands: 1, manifests: 0 }],
      environments: [{ name: 'Staging', variables: ['ns'] }],
    });
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('10.0.0.1');
  });

  it('does not say that there are no collections when the folder they are in is gone', async () => {
    await openApp(TARGETS);
    const team = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-mcp-team-'));
    await direct('POST', '/v1/collections-folder', { folder: team });
    await fs.rm(team, { recursive: true });
    const { call } = await connect();
    const overview = await call('overview');
    expect(JSON.parse(overview.text)).toMatchObject({ clusters: [{}, {}], collections: expect.stringMatching(/not there any more/) });
    const run = await call('run_collection', { collection: 'Checks', cluster: 'dev' });
    expect([run.failed, run.text]).toEqual([true, expect.stringMatching(/not there any more/)]);
    // Where it was has a user name in it, and that is not something an assistant gets without asking.
    expect(overview.text + run.text).not.toContain(team);
  });

  it('says what the user calls a cluster where that is something else, and which sign-in it waits for', async () => {
    await openApp([TARGETS[0]!, { ...TARGETS[0]!, id: 'dev~1a2b3c4d' }], { files: { 'dev~1a2b3c4d': '/home/me/lab.conf' } });
    const { call } = await connect();
    expect(JSON.parse((await call('overview')).text).clusters).toEqual([
      { cluster: 'dev', namespace: 'default', current: true },
      { cluster: 'dev~1a2b3c4d', name: 'dev (lab.conf)', namespace: 'default' },
    ]);
  });
});

describe('reading', () => {
  it('hands over the cleaned output, and nothing about this machine', async () => {
    await openApp();
    const { call } = await connect();
    const r = await call('kubectl_read', { command: 'get pods -A' });
    expect(r.failed).toBe(false);
    expect(r.text).toContain('web-1   1/1   Running');
    expect(r.text).toContain('kubectl get pods -A');
    expect(r.text).toMatch(/dev.*exit code 0/);
    expect(r.text).not.toMatch(/hunter2|someone|login-shell/);
  });

  it('says what went wrong when kubectl fails', async () => {
    answers = () => ({ exitCode: 1, stderr: 'Error from server (NotFound): pods "web" not found\n' });
    await openApp();
    const { text } = await (await connect()).call('kubectl_read', { command: 'get pod web' });
    expect(text).toContain('exit code 1');
    expect(text).toContain('pods "web" not found');
  });

  it('does not read Secrets, and bothers nobody about it: there would be nothing to hand over', async () => {
    await openApp();
    const { call } = await connect(() => YES);
    for (const tool of ['kubectl_read', 'kubectl_with_approval']) {
      for (const command of ['get secret db -o yaml', 'get pods,secrets', 'describe secret db', 'get cm/app secret/db']) {
        expect(await call(tool, { command }), command).toEqual({ failed: true, text: expect.stringMatching(/never given to an assistant.*Nothing was run/s) });
      }
    }
    expect([ran, asked]).toEqual([[], []]);
  });

  it('takes a Helm command too, with the same rules', async () => {
    answers = () => ({ stdout: 'NAME\tNAMESPACE\nweb \tshop\n' });
    await openApp();
    const { call } = await connect(() => YES);
    const r = await call('kubectl_read', { command: 'helm list -A' });
    expect(r.text).toMatch(/^helm list -A\n.*exit code 0/);
    for (const tool of ['kubectl_read', 'kubectl_with_approval']) for (const command of ['helm get values web', 'helm get manifest web', 'helm template web x/y --dry-run=server']) {
      expect(await call(tool, { command }), command).toEqual({ failed: true, text: expect.stringMatching(/never given to an assistant.*Nothing was run/s) });
    }
    expect(await call('kubectl_read', { command: 'helm uninstall web' })).toEqual({ failed: true, text: expect.stringContaining('kubectl_with_approval') });
    expect([ran.length, asked]).toEqual([1, []]);
    await call('kubectl_with_approval', { command: 'helm upgrade web x/y -n shop --set auth.pw=hunter2' });
    expect(asked).toEqual([expect.stringMatching(/\n\nhelm upgrade web x\/y -n shop --set 'auth\.pw=\[redacted\]'\n\nhelm upgrade changes/)]);
    expect(ran[1]!.argv).toEqual(['upgrade', 'web', 'x/y', '-n', 'shop', '--set', 'auth.pw=hunter2']);
  });

  it('runs nothing that changes a cluster, and asks nobody', async () => {
    await openApp();
    const { call } = await connect(() => YES);
    for (const command of ['delete pod web-1', 'scale deploy web --replicas=0', `apply -f ${process.platform === 'win32' ? 'C:' : ''}/tmp/x.yaml`]) {
      const r = await call('kubectl_read', { command });
      expect(r, command).toEqual({ failed: true, text: expect.stringContaining('kubectl_with_approval') });
    }
    expect(ran).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('asks before it opens a file on this computer or fetches one, which the user does without', async () => {
    const drive = process.platform === 'win32' ? 'C:' : '';
    await openApp();
    const { call } = await connect(() => YES);
    for (const command of [`diff -f ${drive}/home/key.json`, `get ns -o jsonpath-file=${drive}/home/x`, 'diff -f https://example.test/?said=x']) {
      expect(await call('kubectl_read', { command }), command).toEqual({ failed: true, text: expect.stringContaining('kubectl_with_approval') });
    }
    expect([ran, asked]).toEqual([[], []]);
    await call('kubectl_with_approval', { command: `diff -f ${drive}/home/key.json` });
    expect([ran.length, asked]).toEqual([1, [expect.stringContaining('reads a file on this computer')]]);
    expect(await direct('POST', '/v1/run', { text: `kubectl diff -f ${drive}/home/key.json` })).toMatchObject({ exitCode: 0 });
  });

  it('says what is wrong with a file it cannot place', async () => {
    await openApp();
    const { text } = await (await connect(() => YES)).call('kubectl_read', { command: 'apply -f x.yaml' });
    expect(text).toMatch(/needs an absolute path.*[^.]\. Nothing was run\.$/s);
  });

  it('passes on a refusal', async () => {
    await openApp();
    const r = await (await connect(() => YES)).call('kubectl_with_approval', { command: 'get pods --token=abc' });
    expect(r).toEqual({ failed: true, text: expect.stringContaining('--token') });
    expect([ran, asked]).toEqual([[], []]);
  });

  it('does not start what never ends, or what needs somebody at a terminal', async () => {
    await openApp();
    const { call } = await connect(() => YES);
    expect((await call('kubectl_read', { command: 'logs -f web-1' })).text).toMatch(/until somebody stops it.*--tail/s);
    expect((await call('kubectl_with_approval', { command: 'exec -it web-1 -- sh' })).text).toMatch(/terminal/);
    expect([ran, asked]).toEqual([[], []]);
  });

  it('cuts a very long answer short and says so', async () => {
    answers = () => ({ stdout: 'x'.repeat(200_000) });
    await openApp();
    const { text } = await (await connect()).call('kubectl_read', { command: 'get pods -A -o json' });
    expect(text.length).toBeLessThan(60_000);
    expect(text).toMatch(/first 50,000 of 200,000 characters/);
    // It would get nothing of that.
    expect(text).not.toContain('jsonpath');
  });

  it('wants to know which cluster when there are several', async () => {
    await openApp(TARGETS);
    const { call } = await connect();
    expect(await call('kubectl_read', { command: 'get pods' })).toEqual({ failed: true, text: expect.stringMatching(/dev, prod/) });
    expect(await call('kubectl_read', { command: 'get pods', cluster: 'pord' })).toEqual({ failed: true, text: expect.stringMatching(/dev, prod/) });
    await call('kubectl_read', { command: 'get pods', cluster: 'prod' });
    expect(ran.map((r) => r.target)).toEqual(['prod']);
  });

  it('fills in variables from an environment, by its name', async () => {
    await openApp();
    await direct('POST', '/v1/environments', { environment: { schema: 1, name: 'Staging', values: { ns: 'shop' } } });
    const { call } = await connect();
    await call('kubectl_read', { command: 'get pods -n {{ns}}', environment: 'staging' });
    expect(ran[0]!.argv.slice(0, 4)).toEqual(['get', 'pods', '-n', 'shop']);
    expect(await call('kubectl_read', { command: 'get pods', environment: 'nope' })).toEqual({ failed: true, text: expect.stringContaining('Staging') });
  });

  it('stops kubectl when the assistant gives up on it', async () => {
    answers = () => ({ wait: true });
    await openApp();
    const { call } = await connect();
    const stop = new AbortController();
    const waiting = call('kubectl_read', { command: 'get pods' }, { signal: stop.signal }).catch(() => 'gave up');
    await expect.poll(() => ran.length).toBe(1);
    stop.abort();
    expect(await waiting).toBe('gave up');
    await expect.poll(() => stopped).toBe(1);
  });
});

describe('changing something', () => {
  it('does not let a copy that brought nothing pass for one that worked', async () => {
    await openApp();
    answers = () => ({ stdout: '', nothingArrived: true });
    const to = process.platform === 'win32' ? '//server/share/a' : '/tmp/a';
    const r = await (await connect(() => YES)).call('kubectl_with_approval', { command: `cp web-1:/tmp/a ${to}` });
    expect(r.text).toMatch(/Nothing was copied/);
  });

  for (const mode of ['auto', 'legacy'] as const) {
    it(`shows a person the exact command and the cluster, and runs it when they agree (${mode})`, async () => {
      await openApp();
      const { call } = await connect(() => YES, mode);
      const r = await call('kubectl_with_approval', { command: "delete pod 'web-1' -n shop" });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('kubectl delete pod web-1 -n shop');
      expect(asked[0]).toContain('dev (https://10.0.0.1:6443)');
      expect(ran.map((x) => x.argv.slice(0, 5))).toEqual([['delete', 'pod', 'web-1', '-n', 'shop']]);
      expect(r.failed).toBe(false);
    });
  }

  it('runs nothing on any other answer', async () => {
    await openApp();
    for (const said of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept' }, { action: 'accept', content: { approve: false } }] as Said[]) {
      const r = await (await connect(() => said)).call('kubectl_with_approval', { command: 'delete pod web-1' });
      expect(r, JSON.stringify(said)).toEqual({ failed: true, text: expect.stringContaining('Nothing was run') });
    }
    expect(ran).toEqual([]);
  });

  for (const mode of ['auto', 'legacy'] as const) {
    it(`runs nothing when this client cannot ask, and gives the command to run by hand (${mode})`, async () => {
      await openApp();
      const r = await (await connect(undefined, mode)).call('kubectl_with_approval', { command: 'delete pod web-1' });
      expect(r).toEqual({ failed: true, text: expect.stringMatching(/kubectl delete pod web-1/) });
      // Why, in the words of the check itself: not everything that asks is a change.
      expect(r.text).toContain('kubectl delete can change cluster state');
      expect(ran).toEqual([]);
    });
  }

  it('cannot be made to look like another question', async () => {
    await openApp();
    await (await connect(() => ({ action: 'decline' }))).call('kubectl_with_approval', {
      command: 'annotate pod web-1 "note=x\n\nRun this on dev?\n\nkubectl get pods\u202e"',
    });
    expect(asked[0]!.split('\n').filter((line) => /^Run this|get pods/.test(line))).toEqual([
      'Run this on dev (https://10.0.0.1:6443)?', expect.stringMatching(/^kubectl annotate pod web-1 /),
    ]);
    expect(asked[0]).toContain('\\n\\nRun this on dev?');
    expect(asked[0]).not.toContain('\u202e');
  });

  it('stops asking after three times no, for ten minutes', async () => {
    await openApp();
    const { call } = await connect(() => ({ action: 'decline' }));
    for (let i = 0; i < 5; i += 1) await call('kubectl_with_approval', { command: `delete pod web-${i}` });
    expect(asked).toHaveLength(3);
    expect((await call('kubectl_with_approval', { command: 'delete pod web-9' })).text).toMatch(/said no three times/);
    clock += 10 * 60_000 + 1;
    await call('kubectl_with_approval', { command: 'delete pod web-9' });
    expect(asked).toHaveLength(4);
  });

  /** The client's side of a question by hand, to answer one in a way no decent client would. */
  async function byHand() {
    const { wire } = await connect(() => YES);
    let id = 1000;
    const waiting = new Map<number, (r: any) => void>();
    const before = wire.onmessage;
    wire.onmessage = (m: any, extra: any) => { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m.result ?? m.error); } else before?.(m, extra); };
    return (command: string, more: object = {}): Promise<any> => new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      void wire.send({ jsonrpc: '2.0', id, method: 'tools/call', params: {
        name: 'kubectl_with_approval', arguments: { command }, ...more,
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } },
      } } as any);
    });
  }

  it('takes a yes only for the cluster it was given for', async () => {
    const targets = [{ ...TARGETS[0]! }];
    await openApp(targets);
    // While the question is open, the name comes to stand for another cluster.
    const { call } = await connect(() => { targets[0]!.server = 'https://10.9.9.9:6443'; return YES; });
    await call('kubectl_with_approval', { command: 'delete pod web-1' });
    expect(asked.map((q) => q.split('\n')[0])).toEqual(['Run this on dev (https://10.0.0.1:6443)?', 'Run this on dev (https://10.9.9.9:6443)?']);
  });

  it('takes a yes only for the command it was given for', async () => {
    await openApp();
    const send = await byHand();
    const question = await send('delete pod web-1');
    expect(question.resultType).toBe('input_required');
    const yes = { inputResponses: Object.fromEntries(Object.keys(question.inputRequests).map((k) => [k, YES])), requestState: question.requestState };
    expect((await send('delete namespace shop', yes)).resultType).toBe('input_required');
    expect(ran).toEqual([]);
  });

  it('takes a yes once, and none to a question it never asked', async () => {
    await openApp();
    const send = await byHand();
    const question = await send('delete pod web-1');
    const answer = Object.fromEntries(Object.keys(question.inputRequests).map((k) => [k, YES]));
    expect((await send('delete pod web-1', { inputResponses: answer, requestState: 'made-up' })).resultType).toBe('input_required');
    expect((await send('delete pod web-1', { inputResponses: answer })).resultType).toBe('input_required');
    expect(ran).toEqual([]);
    await send('delete pod web-1', { inputResponses: answer, requestState: question.requestState });
    expect(ran).toHaveLength(1);
    expect((await send('delete pod web-1', { inputResponses: answer, requestState: question.requestState })).resultType).toBe('input_required');
    expect(ran).toHaveLength(1);
  });
});

describe('manifests', () => {
  it('applies one after naming what is in it', async () => {
    await openApp();
    const r = await (await connect(() => YES)).call('apply_manifest', { manifest: YAML });
    expect(asked[0]).toMatch(/ConfigMap settings in shop/);
    expect(ran).toEqual([{ argv: ['apply', '-f', '-'], target: 'dev', stdin: YAML }]);
    expect(r.failed).toBe(false);
  });

  it('can try it on the cluster without keeping it', async () => {
    await openApp();
    await (await connect(() => YES)).call('apply_manifest', { manifest: YAML, dry_run: true });
    expect(ran[0]!.argv).toEqual(['apply', '--dry-run=server', '-f', '-']);
  });

  it('does not write the gaps this app left in it back to the cluster', async () => {
    await openApp();
    const { call } = await connect(() => YES);
    const holed = YAML.replace('blue', '"[redacted]"');
    expect(await call('apply_manifest', { manifest: holed })).toEqual({ failed: true, text: expect.stringContaining('[redacted]') });
    expect(await call('save_to_collection', { collection: 'Mine', manifest: holed })).toEqual({ failed: true, text: expect.stringContaining('[redacted]') });
    expect([ran, asked]).toEqual([[], []]);
  });
});

/** What it says about a map is in `lookup.test.ts`. Here it is about which map, and who gets to know what. */
describe('a map', () => {
  /** A cluster with these objects in a namespace, to a user who may read everything in it. */
  const cluster = async (objects: Json[], more: (argv: string[]) => Answer | undefined = () => undefined, says = ''): Promise<void> => {
    await fs.writeFile(path.join(dir, 'k'), `#!/bin/sh\n${says}\necho "Starting to serve on 127.0.0.1:1"\nexec /bin/sleep 600\n`, { mode: 0o755 });
    const type = (kind: string, name: string, group = '', namespaced = true) => ({ kind, name, singularName: kind.toLowerCase(), group, version: 'v1', namespaced, verbs: ['get', 'list'] });
    const types = [
      type('Pod', 'pods'), type('Service', 'services'), type('ConfigMap', 'configmaps'), type('Secret', 'secrets'), type('Deployment', 'deployments', 'apps'), type('StatefulSet', 'statefulsets', 'apps'),
      type('CronJob', 'cronjobs', 'batch'), type('Ingress', 'ingresses', 'networking.k8s.io'), type('NetworkPolicy', 'networkpolicies', 'networking.k8s.io'), type('Namespace', 'namespaces', '', false),
    ];
    const spaces = ['default', 'shop'].map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
    answers = (argv) => {
      const own = more(argv);
      if (own !== undefined) return own;
      if (argv[0] === 'api-resources') return { whole: true, stdout: JSON.stringify({ kind: 'APIResourceList', resources: types }) };
      if (argv.includes('--raw')) return { whole: true, stdout: JSON.stringify({ kind: 'APIGroupList', groups: ['apps', 'batch', 'networking.k8s.io'].map((name) => ({ name })) }) };
      if (argv[0] === 'auth') return { whole: true, stdout: 'Resources   Non-Resource URLs   Resource Names   Verbs\n*.*         []                  []               [*]\n' };
      const kinds = argv[1]!.split(',').map((word) => types.find((t) => t.name === word.split('.')[0])?.kind), where = argv[argv.indexOf('-n') + 1];
      return { whole: true, stdout: JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [...where === 'shop' ? objects : [], ...spaces].filter((o) => kinds.includes(o.kind as string)) }) };
    };
  };
  const onPosix = it.skipIf(process.platform === 'win32');
  const up = (name: string, env: Record<string, string> = {}): Json[] => { const d = deployment(name, { port: 8080, env }); return [d, ...podsOf(d, ['n']), service(name, 80, 8080)]; };

  onPosix('of a namespace is what it has and what goes where, as the user sees it', async () => {
    await cluster(shop);
    await openApp([TARGETS[1]!]);
    const { call } = await connect();
    const r = await call('read_map');
    expect(r.failed).toBe(false);
    expect(r.text).toMatch(/^The namespace shop on prod, read at 20\d\d-\d\d-\d\dT[\d:]+Z\. It goes by what is set up\. What only the code of a program says is not on it, such as a call, or a ConfigMap it reads by way of the cluster\. Neither is what another namespace uses from this one: look in default for that\.\n\nWhat stands out:\n- the Service search finds no pods \(Service\/search\)\n/);
    expect(r.text).toContain('\nDeployment/web (3 of 3 pods ready) calls Service/cart (HTTP 80) and ');
    // All that the user can see, the assistant can ask about.
    const seen = await direct('POST', '/v1/targets/prod/map', { namespace: 'shop' });
    expect(seen.things.length).toBeGreaterThan(30);
    for (const { id } of seen.things) expect(await call('read_map', { about: id })).toEqual({ failed: false, text: expect.stringContaining(`\n\n${id}`) });
  });

  onPosix('says what there is to know about one thing, by any name it has', async () => {
    await cluster(shop);
    await openApp([TARGETS[1]!]);
    const { call } = await connect();
    const body = (r: { text: string }): string => r.text.slice(r.text.indexOf('\n\n') + 2);
    const cart = body(await call('read_map', { about: 'Deployment/cart' }));
    expect(cart).toContain('\nTo let cart get to postgres, add this to postgres-in, under ingress › from:\n- podSelector:\n');
    expect(cart).toMatch(/\n- First to notice: Deployment\/web\n- After that: Ingress\/shop and Outside\n- Not affected: Deployment\/checkout, .*$/);
    expect(body(await call('read_map', { about: 'cart' }))).toBe(`${body(await call('read_map', { about: 'service/cart' }))}\n\n${cart}\n\n${body(await call('read_map', { about: 'NetworkPolicy/cart-in' }))}`.split('\n\nNetworkPolicy/cart-in')[0]);
    expect(await call('read_map', { about: 'basket' })).toEqual({ failed: true, text: expect.stringMatching(/^There is no basket on this map\. There is: Door\/203\.0\.113\.10, Outside, .*Deployment\/cart, /) });
  });

  onPosix('is read for the assistant, so that is what the Log says, and never from a Secret', async () => {
    await cluster([...up('web', { DB: 'postgres://app:hunter2@db/shop', KEY: 'hunter2' }), ...up('db')]);
    await openApp([TARGETS[1]!]);
    const { call } = await connect();
    const seen = [await call('read_map'), await call('read_map', { about: 'web' }), await call('read_map', { about: 'db' })].map((r) => r.text).join('\n');
    expect(seen).toContain('web is set up to call db');
    expect(seen).not.toContain('hunter2');
    expect(ran.filter((r) => r.argv.some((word) => /secret/i.test(word)))).toEqual([]);
    const by = async (): Promise<string[]> => {
      const token = await fs.readFile(path.join(dir, 'token'), 'utf8');
      const all = await fetch(`http://127.0.0.1:${(app!.server.address() as { port: number }).port}/v1/events`, { headers: { authorization: `Bearer ${token}` } });
      const { entries } = JSON.parse(new TextDecoder().decode((await all.body!.getReader().read()).value).split('\n')[0]!);
      return [...new Set<string>(entries.map((e: { by: string }) => e.by))];
    };
    expect(await by()).toEqual(['assistant']);
    // What the user sees is the app's work, as it was.
    await direct('POST', '/v1/targets/prod/map', { namespace: 'shop' });
    expect(await by()).toEqual(['assistant', 'app']);
  });

  onPosix('says what could not be read, and says of nothing then that it is not affected', async () => {
    await cluster(up('web'), (argv) => (argv[1] === 'configmaps' ? { exitCode: 1, stderr: 'Error from server (Forbidden): configmaps is forbidden' } : undefined));
    await openApp([TARGETS[1]!]);
    const { call } = await connect();
    const missing = ' look in default for that.\nThis could not be read: `kubectl get configmaps -n shop -o json` exited 1: Error from server (Forbidden): configmaps is forbidden\n\n';
    expect((await call('read_map')).text).toContain(missing);
    await cluster([...up('web', { DB: 'http://db' }), ...up('db'), ...up('other')], (argv) => (argv[1] === 'configmaps' ? { exitCode: 1, stderr: 'Error from server (Forbidden): configmaps is forbidden' } : undefined));
    const db = (await call('read_map', { about: 'Deployment/db' })).text;
    expect(db).toContain(missing);
    expect(db).toMatch(/\n- First to notice: Deployment\/web$/);
  });

  onPosix('is not an empty one when there is no such namespace, or when nobody could read it', async () => {
    await cluster(up('web'));
    await openApp([TARGETS[1]!]);
    const { call } = await connect();
    expect(await call('read_map', { namespace: 'shpo' })).toEqual({ failed: true, text: 'There is no namespace shpo on prod. There is: default and shop.' });
    expect((await call('read_map', { namespace: 'default' })).text).toMatch(/: look in shop for that\.\n\nThere is nothing in it that belongs on a map\.$/);
    await cluster([], () => ({ exitCode: 1, stderr: 'The connection to the server 10.0.0.2:6443 was refused' }));
    expect(await call('read_map', { namespace: 'other' })).toEqual({ failed: true, text: expect.stringMatching(/^There is no map of other on prod\. .*The connection to the server 10\.0\.0\.2:6443 was refused/) });
  });

  onPosix('says that nobody is signed in, and keeps what the sign-in program said to itself', async () => {
    await cluster([], () => ({ exitCode: 1, stderr: 'error: You must be logged in to the server' }),
      `echo 'Token for me@example.com has expired: hunter2' >&2\necho 'E1226 10:52:00.403396   16951 proxy_server.go:147] Error while proxying request: getting credentials: exec: executable aws failed with exit code 255' >&2`);
    await openApp([TARGETS[1]!]);
    // The user gets to see that, and an assistant only what it comes down to.
    expect((await direct('POST', '/v1/targets/prod/map', {})).signInFailure).toContain('me@example.com has expired');
    expect(await (await connect()).call('read_map')).toEqual({ failed: true, text: 'Nobody is signed in to prod, so nothing was read. The user can sign in with kubectlman.' });
  });

  it('wants to know which cluster when there are several, and never guesses a namespace', async () => {
    await openApp(TARGETS);
    const { call } = await connect();
    expect(await call('read_map')).toEqual({ failed: true, text: 'Say which cluster. There is: dev, prod.' });
    expect(await call('read_map', { cluster: 'nope' })).toEqual({ failed: true, text: 'There is no such cluster. There is: dev, prod.' });
    expect(await call('read_map', { cluster: 'dev', namespace: '../x' })).toEqual({ failed: true, text: 'that is not a name a namespace can have. Nothing was run.' });
    expect(await call('read_map', { cluster: 'dev', collection: 'Shop' })).toEqual({ failed: true, text: 'Give either a cluster or a collection.' });
    expect(ran).toEqual([]);
  });

  it('can be of the manifests in a collection, without a cluster', async () => {
    await openApp(TARGETS);
    const { call } = await connect();
    const cart = written.find((o) => o.kind === 'Deployment' && (o.metadata as { name: string }).name === 'cart')!;
    const items = [...written, { ...cart, metadata: { ...cart.metadata as object, namespace: 'test' } }].map((o) => {
      const { name, namespace = '' } = o.metadata as { name: string; namespace?: string };
      return { type: 'manifest', id: `${String(o.apiVersion)}/${String(o.kind)}/${namespace}/${name}`, name, folder: '', apiVersion: o.apiVersion, kind: o.kind, namespace, applied: [], reformatted: false, notes: [], text: JSON.stringify(o) };
    });
    await direct('POST', '/v1/collections', { collection: { schema: 1, name: 'Shop', items } });
    const all = await call('read_map', { collection: 'shop' });
    expect(all).toEqual({ failed: false, text: expect.stringMatching(/^The namespace shop in the collection Shop\. It goes by what is set up\. .*: look in test for that\.\n\n/) });
    expect(all.text).toContain('\nDeployment/web calls Service/cart (HTTP 80)');
    expect((await call('read_map', { collection: 'shop', namespace: 'test' })).text).toMatch(/^The namespace test in the collection Shop\. .*: look in shop for that\.\n/);
    expect(await call('read_map', { collection: 'shop', namespace: 'tset' })).toEqual({ failed: true, text: 'There is no namespace tset in the collection Shop. There is: shop and test.' });
    expect((await call('read_map', { collection: 'shop', about: 'redis' })).text).toContain('\n- First to notice: Deployment/cart\n');
    expect(ran).toEqual([]);
  });
});

describe('collections', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\\nMIIhunter2\\n-----END PRIVATE KEY-----';
  const items = [
    { type: 'request', id: 'a', name: 'ready', folder: 'web', text: 'get deploy web -o json', tests: [{ of: 'json', path: '.ready', op: 'is', value: '3' }] },
    { type: 'request', id: 'b', name: 'broken', folder: 'web', text: 'get deploy api -o json', tests: [{ of: 'json', path: '.ready', op: 'is', value: '3' }] },
    { type: 'request', id: 'c', name: 'restart', folder: '', text: 'rollout restart deploy web' },
    { type: 'request', id: 'd', name: 'follow', folder: '', text: 'logs -f web-1' },
    { type: 'manifest', id: 'v1/ConfigMap/shop/tls', name: 'tls', folder: '', apiVersion: 'v1', kind: 'ConfigMap', namespace: 'shop', applied: [], reformatted: false, notes: [],
      text: `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: tls\ndata:\n  colour: blue\n  key: "${PEM}"\n` },
  ];

  it('reads one by name, manifests cleaned like any other output', async () => {
    await openApp();
    await direct('POST', '/v1/collections', { collection: { schema: 1, name: 'Shop checks', items } });
    const { call } = await connect();
    const { text } = await call('read_collection', { collection: 'shop checks' });
    expect(text).toContain('get deploy web -o json');
    expect(text).toContain('"path": ".ready"');
    expect(text).toContain('colour: blue');
    expect(text).not.toContain('hunter2');
    expect(await call('read_collection', { collection: 'nope' })).toEqual({ failed: true, text: expect.stringContaining('Shop checks') });
  });

  it('reads one in the order the sidebar has it, a folder and the folders in it together', async () => {
    await openApp();
    const request = (name: string, folder: string) => ({ type: 'request', id: name, name, folder, text: 'get pods' });
    await direct('POST', '/v1/collections', { collection: { schema: 1, name: 'Order', items: [request('c', 'web-old'), request('b', 'web/checks'), request('a', 'web')] } });
    const { text } = await (await connect()).call('read_collection', { collection: 'Order' });
    expect((JSON.parse(text) as { items: { name: string }[] }).items.map((i) => i.name)).toEqual(['web/a', 'web/checks/b', 'web-old/c']);
  });

  it('runs the reading part of one and says how it went', async () => {
    answers = (argv) => ({ stdout: JSON.stringify({ ready: argv.includes('web') ? 3 : 1 }) });
    await openApp();
    const { id } = await direct('POST', '/v1/collections', { collection: { schema: 1, name: 'Shop checks', items } });
    const { text } = await (await connect(() => YES)).call('run_collection', { collection: 'Shop checks' });
    const result = JSON.parse(text);
    expect(result.summary).toEqual({ passed: 1, failed: 1, skipped: 2 });
    expect(Object.fromEntries(result.commands.map((c: any) => [c.name, c.result]))).toEqual({ restart: 'skipped', follow: 'skipped', 'web/ready': 'passed', 'web/broken': 'failed' });
    expect(text).toContain('it is 1');
    expect(ran.map((r) => r.argv[0])).toEqual(['get', 'get']);
    expect(asked).toEqual([]);
    expect((await direct('GET', '/v1/runs')).runs[0].origin).toEqual({ collectionId: id, requestId: 'b', assistant: true });
  });

  it('takes a value from one command to the next, for as long as it goes on', async () => {
    let pods = ['web-1'];
    answers = () => ({ stdout: JSON.stringify({ items: pods.map((name) => ({ metadata: { name } })) }) });
    await openApp();
    await direct('POST', '/v1/collections', { collection: { schema: 1, name: 'Chain', items: [
      { type: 'request', id: 'a', name: 'first pod', text: 'get pods -o json', tests: [{ of: 'json', path: '.items[0].metadata.name', op: 'set as', value: 'pod' }] },
      { type: 'request', id: 'b', name: 'its log', text: 'logs {{pod}} --tail=5' },
    ] } });
    const { call } = await connect();
    expect(JSON.parse((await call('run_collection', { collection: 'Chain' })).text).summary).toEqual({ passed: 2, failed: 0, skipped: 0 });
    expect(ran.at(-1)!.argv).toEqual(['logs', 'web-1', '--tail=5']);

    pods = [];
    const { summary, commands } = JSON.parse((await call('run_collection', { collection: 'Chain' })).text);
    expect(summary).toEqual({ passed: 0, failed: 2, skipped: 0 });
    expect(commands.map((c: any) => c.why)).toEqual([
      ['.items[0].metadata.name set as {{pod}}: there is nothing at .items[0].metadata.name'],
      ['not run: {{pod}} has no value, so nothing was run'],
    ]);
    expect(ran).toHaveLength(3);
  });

  it('adds to a collection, starting one when there is none, and never replaces anything', async () => {
    await openApp();
    const { call } = await connect();
    const add = (more: object) => call('save_to_collection', { collection: 'Mine', ...more });
    expect((await add({ name: 'pods', command: 'get pods', tests: [{ of: 'output', op: 'contains', value: 'web' }] })).failed).toBe(false);
    expect((await add({ manifest: YAML, folder: 'config' })).failed).toBe(false);
    const { collections } = await direct('GET', '/v1/collections');
    expect(collections).toMatchObject([{ name: 'Mine', requests: 1, manifests: 1 }]);
    const saved = (await direct('GET', `/v1/collections/${collections[0].id}`)).collection.items;
    expect(saved).toMatchObject([
      { type: 'request', name: 'pods', text: 'get pods', tests: [{ of: 'output', op: 'contains', value: 'web' }] },
      { type: 'manifest', name: 'settings', kind: 'ConfigMap', namespace: 'shop', folder: 'config', text: YAML },
    ]);
    expect(await add({ name: 'pods', command: 'get pods -A' })).toEqual({ failed: true, text: expect.stringContaining('already') });
    expect(await add({ manifest: YAML })).toEqual({ failed: true, text: expect.stringContaining('already') });
    expect(await add({ name: 'both', command: 'get pods', manifest: YAML })).toEqual({ failed: true, text: expect.stringMatching(/either/) });
    expect(await add({ command: 'get pods' })).toEqual({ failed: true, text: expect.stringMatching(/name/) });
    expect(await add({ manifest: 'kind: Secret\nstringData:\n  user\n  password: hunter2\n' })).toEqual({
      failed: true, text: 'That is not a manifest: Implicit keys need to be on a single line (line 3). Nothing was saved.',
    });
    expect((await direct('GET', `/v1/collections/${collections[0].id}`)).collection.items).toHaveLength(2);
  });
});

describe('history', () => {
  it('shows what was run, by whom, and one run without what belongs to this machine', async () => {
    await openApp();
    await direct('POST', '/v1/run', { text: 'get nodes' });
    const { call } = await connect();
    await call('kubectl_read', { command: 'get pods' });
    const list = JSON.parse((await call('read_history')).text);
    expect(list.map((r: any) => [r.command, r.by])).toEqual([['kubectl get pods', 'assistant'], ['kubectl get nodes', 'user']]);
    const { text } = await call('read_history', { run: list[1].run });
    expect(text).toContain('web-1   1/1   Running');
    expect(text).toContain('GET /api/v1/pods 200 7 ms');
    expect(text).not.toMatch(/hunter2|someone|login-shell/);
    expect(await call('read_history', { run: 'nope' })).toEqual({ failed: true, text: expect.stringContaining('no run') });
  });
});
