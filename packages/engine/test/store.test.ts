import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueToken } from '../src/auth.js';
import { historyDir } from '../src/paths.js';
import type { Receipt } from '../src/run.js';
import type { RunDeps } from '../src/options.js';
import { wordsIn } from '../src/search.js';
import { createService } from '../src/service.js';
import { appendRun, clearRuns, listRuns, MAX_KEEP, readRun } from '../src/store.js';

const DIRTY = 'hunter2-the-childs-own-bytes';

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  command: 'kubectl get pods',
  argv: ['get', 'pods'],
  binary: { path: '/usr/bin/kubectl', version: 'v1.36.1', managed: false },
  provenance: { source: 'path', digest: 'not-recorded', signature: 'not-recorded', summary: 's' },
  target: { id: 'prod', context: 'prod', namespace: 'default', server: 'https://example.invalid' },
  path: ['/Users/someone/bin'],
  pathSource: 'login-shell',
  env: { HOME: '/Users/someone' },
  exitCode: 0,
  signal: null,
  timedOut: false,
  truncated: false,
  durationMs: 12,
  stdout: 'ok\n',
  stderr: '',
  redaction: { stdout: { redacted: [] }, stderr: { redacted: [] } },
  display: { command: 'kubectl get pods', argv: ['get', 'pods'], stdout: DIRTY, stderr: DIRTY },
  calls: [],
  ...over,
} as Receipt);

let tmp: string;
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-store-')); });
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

describe('run history store', () => {
  it('round-trips an entry', async () => {
    const dir = path.join(tmp, 'runs');
    const id = await appendRun(dir, receipt());
    const back = await readRun(dir, id);
    expect(back.command).toBe('kubectl get pods');
    expect(back.stdout).toBe('ok\n');
    expect(back.env).toEqual({ HOME: '/Users/someone' }); // kept: reproducibility, on this machine
    expect((await listRuns(dir, 10))[0]).toMatchObject({
      id, command: 'kubectl get pods', targetId: 'prod', exitCode: 0, timedOut: false, durationMs: 12, callCount: 0,
    });
  });

  it('lists a stopped run as stopped, also after the index has to be rebuilt', async () => {
    const dir = path.join(tmp, 'runs');
    await appendRun(dir, receipt({ exitCode: null, cancelled: true }));
    expect((await listRuns(dir, 10))[0]!.cancelled).toBe(true);
    for (const f of await fs.readdir(dir)) if (!/^\d{13}-/.test(f)) await fs.rm(path.join(dir, f));
    expect((await listRuns(dir, 10))[0]!.cancelled).toBe(true);
  });

  it('lists a copy that brought nothing as one, also after the index has to be rebuilt', async () => {
    const dir = path.join(tmp, 'runs');
    const id = await appendRun(dir, receipt({ nothingArrived: true }));
    expect([(await readRun(dir, id)).nothingArrived, (await listRuns(dir, 10))[0]!.nothingArrived]).toEqual([true, true]);
    for (const f of await fs.readdir(dir)) if (!/^\d{13}-/.test(f)) await fs.rm(path.join(dir, f));
    expect((await listRuns(dir, 10))[0]!.nothingArrived).toBe(true);
  });

  it('puts the history under dataDir() on every platform, never under the working directory or repo', () => {
    const home = '/h';
    // Built with `path.join`, as `dataDir`'s own tests in auth.test.ts are: the `platform`
    // argument picks the LAYOUT (Application Support, XDG, LOCALAPPDATA), while the separator is
    // always the host's, so a POSIX literal here asserted the host rather than the layout.
    expect(historyDir({}, 'darwin', home))
      .toBe(path.join(home, 'Library', 'Application Support', 'kubectlman', 'runs'));
    expect(historyDir({ XDG_DATA_HOME: '/x' }, 'linux', home)).toBe(path.join('/x', 'kubectlman', 'runs'));
    expect(historyDir({ LOCALAPPDATA: 'C:\\L' }, 'win32', home)).toContain('kubectlman');
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    for (const p of ['darwin', 'linux', 'win32'] as const) {
      expect(path.resolve(historyDir({}, p, os.homedir())).startsWith(repo + path.sep)).toBe(false);
    }
  });

  it('never writes the child\'s own bytes (Receipt.display)', async () => {
    const dir = path.join(tmp, 'runs');
    await appendRun(dir, receipt());
    for (const f of await fs.readdir(dir)) {
      expect(await fs.readFile(path.join(dir, f), 'utf8')).not.toContain(DIRTY);
    }
  });

  it('re-redacts a command a caller assembled by hand', async () => {
    const dir = path.join(tmp, 'runs');
    const id = await appendRun(dir, receipt({
      command: 'kubectl create secret generic s --from-literal=password=hunter2',
      argv: ['create', 'secret', 'generic', 's', '--from-literal=password=hunter2'],
    }));
    expect(JSON.stringify(await readRun(dir, id))).not.toContain('hunter2');
  });

  it('writes a .gitignore of "*" and restrictive permissions', async () => {
    const dir = path.join(tmp, 'runs');
    const id = await appendRun(dir, receipt());
    expect(await fs.readFile(path.join(dir, '.gitignore'), 'utf8')).toBe('*\n');
    if (process.platform !== 'win32') {
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path.join(dir, `${id}.json`))).mode & 0o777).toBe(0o600);
    }
  });

  it('lists newest first and honours the cap at its boundary', async () => {
    const dir = path.join(tmp, 'runs');
    for (let i = 0; i < 5; i++) {
      await appendRun(dir, receipt({ command: `kubectl get pods # ${i}` }), new Date(1_700_000_000_000 + i));
    }
    expect((await listRuns(dir, 5)).map((r) => r.command.slice(-1))).toEqual(['4', '3', '2', '1', '0']);
    expect(await listRuns(dir, 4)).toHaveLength(4);
    expect(await listRuns(dir, 1)).toHaveLength(1);
    expect(await listRuns(dir, 0)).toHaveLength(0);
    expect(await listRuns(dir, 6)).toHaveLength(5);
    expect(await listRuns(path.join(tmp, 'nothing-here'), 5)).toEqual([]);
  });

  it('finds a run by its command and its cluster, however many came after it', async () => {
    const dir = path.join(tmp, 'runs');
    const stage = { id: 'gke_acme_europe-west4_stage', context: 'gke_acme_europe-west4_stage', namespace: 'default', server: 'https://example.invalid' };
    await appendRun(dir, receipt({ command: 'kubectl delete pod Web-1 -n shop', target: stage }), new Date(1_700_000_000_000));
    for (let i = 1; i <= 60; i++) await appendRun(dir, receipt(), new Date(1_700_000_000_000 + i));
    const found = async (q: string): Promise<string[]> => (await listRuns(dir, 10, { words: wordsIn(q) })).map((r) => r.command);
    expect(await found('web DELETE')).toEqual(['kubectl delete pod Web-1 -n shop']);
    expect(await found('stage')).toEqual(['kubectl delete pod Web-1 -n shop']);
    expect(await found('shop prod')).toEqual([]);
    expect(await found('pods prod')).toHaveLength(10);
  });

  it('keeps only the newest MAX_KEEP runs, deleting the rest on write', async () => {
    const dir = path.join(tmp, 'runs');
    for (let i = 0; i < MAX_KEEP + 3; i++) {
      await appendRun(dir, receipt({ command: `kubectl get pods # ${i}` }), new Date(1_700_000_000_000 + i));
    }
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(MAX_KEEP);
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.summary'))).toHaveLength(MAX_KEEP);
    // All that is kept can be listed, or the count in Preferences stops somewhere on the way.
    expect(await listRuns(dir, 10_000)).toHaveLength(MAX_KEEP);
    const names = files.sort();
    expect(names[0]!.startsWith(String(1_700_000_000_000 + 3))).toBe(true); // oldest three gone
    expect(await fs.readdir(dir)).toContain('.gitignore');
  }, 30_000);

  it('does not store a field it was not told about', async () => {
    const dir = path.join(tmp, 'runs');
    const id = await appendRun(dir, { ...receipt(), futureField: DIRTY } as unknown as Receipt);
    expect(await fs.readFile(path.join(dir, `${id}.json`), 'utf8')).not.toContain(DIRTY);
  });

  it('lists from sidecars without reading the run, and still lists a run whose sidecar is missing or corrupt', async () => {
    const dir = path.join(tmp, 'runs');
    const a = await appendRun(dir, receipt({ command: 'kubectl get a' }), new Date(1_700_000_000_001));
    const b = await appendRun(dir, receipt({ command: 'kubectl get b' }), new Date(1_700_000_000_002));
    const c = await appendRun(dir, receipt({ command: 'kubectl get c' }), new Date(1_700_000_000_003));
    // Prove the list does not need the run file: corrupt a's body, keep its sidecar.
    await fs.writeFile(path.join(dir, `${a}.json`), 'not json');
    await fs.rm(path.join(dir, `${b}.summary`));
    await fs.writeFile(path.join(dir, `${c}.summary`), '{"id":');
    const list = await listRuns(dir, 10);
    expect(list.map((r) => r.command)).toEqual(['kubectl get c', 'kubectl get b', 'kubectl get a']);
  });

  /**
   * The stream block is all or nothing, `forwards` included: a hand-edited sidecar whose forwards
   * is not an array of port records fails the whole block, the run is still listed from its run
   * file, and the malformed value never reaches a listing.
   */
  it('keeps a hand-edited forwards list out of the listing', async () => {
    const dir = path.join(tmp, 'runs');
    const id = await appendRun(dir, receipt({
      stream: { reason: 'stopped', stdoutBytes: 7, stderrBytes: 0, lines: 2, forwards: [{ local: 8080, remote: '53' }] },
    }), new Date(1_700_000_000_001));
    // A well-formed forwards reaches the listing through the sidecar.
    expect((await listRuns(dir, 10))[0]!.stream?.forwards).toEqual([{ local: 8080, remote: '53' }]);
    const sidecar = path.join(dir, `${id}.summary`);
    const edit = async (forwards: unknown): Promise<void> => {
      const s = JSON.parse(await fs.readFile(sidecar, 'utf8')) as { stream: { forwards: unknown } };
      s.stream.forwards = forwards;
      await fs.writeFile(sidecar, JSON.stringify(s));
    };
    // Hand-edited: not an array at all.
    await edit('not an array');
    let list = await listRuns(dir, 10);
    expect(list.map((r) => r.command)).toEqual(['kubectl get pods']);
    expect(list[0]!.stream?.forwards).toEqual([{ local: 8080, remote: '53' }]);
    // Hand-edited: an array whose entry is not a port record.
    await edit([{ local: 'nope', remote: '53' }]);
    list = await listRuns(dir, 10);
    expect(list[0]!.stream?.forwards).toEqual([{ local: 8080, remote: '53' }]);
  });

  it('removes the temp file of a failed write and sweeps stale ones, sidecars go with their run', async () => {
    const dir = path.join(tmp, 'runs');
    await appendRun(dir, receipt(), new Date(1_700_000_000_000));
    // A write whose rename fails leaves no .tmp behind.
    const spy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    await expect(appendRun(dir, receipt(), new Date(1_700_000_000_001))).rejects.toThrow('disk full');
    spy.mockRestore();
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const stale = path.join(dir, '1700000000009-bbbbbbbb.json.abc123.tmp');
    const fresh = path.join(dir, '1700000000009-bbbbbbbb.summary.def456.tmp');
    await fs.writeFile(stale, DIRTY);
    await fs.writeFile(fresh, DIRTY);
    const old = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(stale, old, old);
    await appendRun(dir, receipt(), new Date(1_700_000_000_002));
    const names = await fs.readdir(dir);
    expect(names).not.toContain(path.basename(stale));
    expect(names).toContain(path.basename(fresh)); // may be a write in flight
  });

  it('refuses an id that names a path', async () => {
    await expect(readRun(tmp, '../token')).rejects.toThrow();
  });
});

describe('history routes', () => {
  let app: FastifyInstance;
  let token: string;
  const host = () => `127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url, headers: { host: host(), authorization: `Bearer ${token}`, ...headers } });
  const run: RunDeps = {
    targets: () => [receipt().target],
    binaryFor: () => ({ choice: { kind: 'latest' as const }, binary: receipt().binary, reason: 'test' }),
    resolvedPath: () => ({ path: [], source: 'login-shell' } as never),
    kubercPath: () => '/k',
    kubeconfigPaths: () => [],
    timeoutMs: 1000,
    run: async () => receipt(),
  };
  const serve = async (historyDirOpt?: string) => {
    const tokenPath = path.join(tmp, 'token');
    token = await issueToken(tokenPath);
    app = createService({ tokenPath, bindHost: '127.0.0.1', run, ...(historyDirOpt && { historyDir: historyDirOpt }) });
    await app.listen({ host: '127.0.0.1', port: 0 });
  };
  afterEach(async () => { await app?.close(); });

  it('requires the bearer', async () => {
    await serve(path.join(tmp, 'runs'));
    expect((await get('/v1/runs', { authorization: 'Bearer wrong' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/runs', headers: { host: host() } })).statusCode).toBe(401);
    expect((await get('/v1/runs/1700000000000-deadbeef', { authorization: 'Bearer wrong' })).statusCode).toBe(401);
  });

  it('records a run and lists it without env, PATH or output', async () => {
    await serve(path.join(tmp, 'runs'));
    const r = await app.inject({
      method: 'POST', url: '/v1/run',
      headers: { host: host(), authorization: `Bearer ${token}` },
      payload: { text: 'kubectl get pods', vars: {} },
    });
    expect(r.statusCode).toBe(200);
    const list = await get('/v1/runs');
    const body = list.json() as { runs: { id: string; command: string }[] };
    expect(body.runs).toHaveLength(1);
    expect(list.body).not.toContain('/Users/someone');
    expect(list.body).not.toContain(DIRTY);
    expect((await get(`/v1/runs/${body.runs[0]!.id}`)).statusCode).toBe(200);
    expect((await get('/v1/runs/..%2Ftoken')).statusCode).toBe(404);
    expect(((await get('/v1/runs?limit=1')).json() as { runs: unknown[] }).runs).toHaveLength(1);
    expect((await get('/v1/runs?q=PODS%20prod')).json()).toMatchObject({ words: ['pods', 'prod'], runs: [{ command: 'kubectl get pods' }] });
    expect((await get('/v1/runs?q=nodes')).json()).toEqual({ words: ['nodes'], runs: [] });
  });

  it('answers 503 when no history directory is configured', async () => {
    await serve();
    expect((await get('/v1/runs')).statusCode).toBe(503);
  });
});

describe('keep, from the user preferences', () => {
  let dir: string;
  beforeEach(() => { dir = path.join(tmp, 'runs'); });
  const fill = async (n: number, keep?: number) => {
    for (let i = 0; i < n; i++) {
      await appendRun(dir, receipt({ command: `kubectl get pods # ${i}` }), new Date(1_700_000_000_000 + i), keep);
    }
  };

  it('prunes to the value given rather than to MAX_KEEP', async () => {
    await fill(8, 3);
    const runs = await listRuns(dir, 100);
    expect(runs).toHaveLength(3);
    // The newest three, so the oldest went.
    // The stored command is re-rendered from the frozen argv, so `#` comes back quoted.
    expect(runs.map((r) => r.command)).toEqual([
      "kubectl get pods '#' 7", "kubectl get pods '#' 6", "kubectl get pods '#' 5",
    ]);
  });

  it('takes the sidecar with the run it prunes', async () => {
    await fill(6, 2);
    const left = (await fs.readdir(dir)).filter((f) => f.endsWith('.json') || f.endsWith('.summary'));
    expect(left).toHaveLength(4);
  });

  /** A stored value must not be able to delete everything, nor to switch pruning off. */
  it('clamps a nonsensical value instead of obeying it', async () => {
    await fill(3, 0);
    expect(await listRuns(dir, 100)).toHaveLength(1);
    await fs.rm(dir, { recursive: true, force: true });
    await fill(3, -10);
    expect(await listRuns(dir, 100)).toHaveLength(1);
    await fs.rm(dir, { recursive: true, force: true });
    await fill(3, Number.NaN);
    expect(await listRuns(dir, 100)).toHaveLength(3);
    await fs.rm(dir, { recursive: true, force: true });
    await fill(3, 1e9);
    expect(await listRuns(dir, 100)).toHaveLength(3);
  });

  it('keeps the store default when no value is given', async () => {
    await fill(3);
    expect(await listRuns(dir, 100)).toHaveLength(3);
  });
});

describe('clearRuns', () => {
  let dir: string;
  beforeEach(() => { dir = path.join(tmp, 'runs'); });

  it('removes every run and its sidecar, and reports how many', async () => {
    for (let i = 0; i < 4; i++) await appendRun(dir, receipt(), new Date(1_700_000_000_000 + i));
    expect(await clearRuns(dir)).toBe(4);
    expect(await listRuns(dir, 100)).toEqual([]);
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.json') || f.endsWith('.summary'))).toEqual([]);
  });

  /** "Clear history" must not become "remove whatever directory this points at". */
  it('leaves the directory and its .gitignore, and touches nothing it did not write', async () => {
    await appendRun(dir, receipt());
    await fs.writeFile(path.join(dir, 'notes.txt'), 'mine');
    await fs.writeFile(path.join(dir, 'not-an-id.json'), '{}');
    expect(await clearRuns(dir)).toBe(1);
    expect((await fs.readdir(dir)).sort()).toEqual(['.gitignore', 'not-an-id.json', 'notes.txt']);
    expect(await fs.readFile(path.join(dir, '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('reports 0 for a directory that does not exist', async () => {
    expect(await clearRuns(path.join(dir, 'nope'))).toBe(0);
  });

  it('leaves the store usable afterwards', async () => {
    await appendRun(dir, receipt());
    await clearRuns(dir);
    const id = await appendRun(dir, receipt({ command: 'kubectl get svc' }));
    expect((await readRun(dir, id)).command).toBe('kubectl get svc');
  });
});
