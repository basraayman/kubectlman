import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../src/auth.js';
import { freeze, interpolate, InterpolationError } from '../src/command.js';
import { collectionsDir, environmentsDir, historyDir } from '../src/paths.js';
import { defaultPrefs, parsePrefs, readPrefs, writePrefs } from '../src/prefs.js';
import type { Receipt } from '../src/run.js';
import { createService, type RunDeps } from '../src/service.js';
import { appendRun, listRuns } from '../src/store.js';
import {
  COLLECTION_FILE_SUFFIX, createCollection, createEnvironment, deleteCollection, deleteEnvironment,
  isWorkspaceId, listCollections, listEnvironments, MAX_COLLECTION_BYTES, newItemId,
  MAX_COLLECTIONS, parseCollection, parseEnvironment, readCollection, readEnvironment,
  renderCollection,
  slugFor, WorkspaceError, writeCollection, writeEnvironment, type Collection,
} from '../src/workspace.js';

let tmp: string;
beforeEach(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-ws-')); });
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const dir = (): string => path.join(tmp, 'collections');
const envDir = (): string => path.join(tmp, 'environments');

const collection = (over: Partial<Collection> = {}): Collection => ({
  schema: 1,
  name: 'Incident runbook',
  items: [
    { type: 'request', id: 'r-0001', name: 'pods', folder: '', text: 'kubectl get pods -n {{ns}}' },
  ],
  ...over,
});

const manifestItem = {
  type: 'manifest' as const,
  id: 'v1/ConfigMap/kube-system/coredns',
  name: 'coredns',
  folder: 'Pulled',
  apiVersion: 'v1',
  kind: 'ConfigMap',
  namespace: 'kube-system',
  text: 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: coredns\n',
  applied: ['strip', 'empty'],
  reformatted: false,
  notes: ['one note'],
};

/* ------------------------------------------------------------------ where it lives */

describe('where the workspace lives', () => {
  it('puts collections and environments under dataDir(), beside the run history and not in it', () => {
    const home = '/h';
    const base = path.join(home, 'Library', 'Application Support', 'kubectlman');
    expect(collectionsDir({}, 'darwin', home)).toBe(path.join(base, 'collections'));
    expect(environmentsDir({}, 'darwin', home)).toBe(path.join(base, 'environments'));
    // The commitment: a receipt carries cluster output, a collection is meant to be shared, and
    // neither directory is inside the other.
    const runs = historyDir({}, 'darwin', home);
    expect(collectionsDir({}, 'darwin', home).startsWith(runs + path.sep)).toBe(false);
    expect(runs.startsWith(collectionsDir({}, 'darwin', home) + path.sep)).toBe(false);
  });

  /**
   * The override, on both platforms, from one machine.
   *
   * The value is spelled for the platform being ASSERTED and the expectation is joined with the
   * host's separator, because that is what `collectionsDir` does. Written the obvious way
   * (`path.join(path.sep, 'scratch')`) this passed on macOS and Linux and failed the Windows leg:
   * `path.sep` is a backslash there, so the value became `\scratch`, which is drive-less and is
   * exactly what `namesOneFile` refuses. The repository's recurring Windows trap, in a test of
   * mine, caught by the leg that exists for it.
   */
  it('follows KUBECTLMAN_DATA, so a scratch instance keeps its own collections', () => {
    expect(collectionsDir({ KUBECTLMAN_DATA: '/scratch' }, 'linux', '/h'))
      .toBe(path.join('/scratch', 'collections'));
    expect(environmentsDir({ KUBECTLMAN_DATA: 'C:\\scratch' }, 'win32', 'C:\\h'))
      .toBe(path.join('C:\\scratch', 'environments'));
  });

  it('refuses a drive-less override on Windows, where it would name a file on every drive', () => {
    expect(() => collectionsDir({ KUBECTLMAN_DATA: '\\scratch' }, 'win32', 'C:\\h')).toThrow(/drive/);
  });

  it('writes no .gitignore into the collection directory, because collections are meant to be committed', async () => {
    await createCollection(dir(), collection());
    expect(await fs.readdir(dir())).not.toContain('.gitignore');
  });
});

/* ------------------------------------------------------------------ ids */

describe('a workspace id', () => {
  it('refuses every spelling that could name a file outside the directory', () => {
    for (const id of [
      '..', '../x', '../../.ssh/id_rsa', 'a/../../b', 'a/b', 'a\\b', '/etc/passwd',
      'C:\\Windows', '\\\\server\\share', '.hidden', '.', 'a\0b', '', 'a b', 'x'.repeat(65),
      'a..b', '%2e%2e', 'con:', 'a\nb',
    ]) {
      expect(isWorkspaceId(id), id).toBe(false);
    }
  });

  it('accepts the shapes it generates and the ones a person would type', () => {
    for (const id of ['incident-runbook-1a2b3c', 'prod', 'a', 'my_stuff', 'v1.2', 'A-1']) {
      expect(isWorkspaceId(id), id).toBe(true);
    }
  });

  it('slugs a name into a filename stem that is always a legal id', () => {
    expect(slugFor('Incident runbook')).toBe('incident-runbook');
    expect(slugFor('../../etc/passwd')).toBe('etc-passwd');
    expect(slugFor('  ')).toBe('collection');
    expect(slugFor('.hidden')).toBe('hidden');
    expect(isWorkspaceId(slugFor('a'.repeat(200)))).toBe(true);
    expect(isWorkspaceId(slugFor('名前'))).toBe(true);
  });

  it('gives every new item an id that cannot name a path', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const id = newItemId();
      expect(/^[a-z0-9-]+$/.test(id)).toBe(true);
      ids.add(id);
    }
    expect(ids.size).toBe(200);
  });
});

/* ------------------------------------------------------------------ the file format */

describe('the collection file', () => {
  it('round-trips a request and a manifest through YAML', async () => {
    const c = collection({ items: [collection().items[0]!, manifestItem] });
    const { id } = await createCollection(dir(), c);
    const back = await readCollection(dir(), id);
    expect(back.collection).toEqual(c);
  });

  it('writes a manifest as a literal block, so a person can read and diff it', () => {
    const text = renderCollection(collection({ items: [manifestItem] }));
    expect(text).toContain('text: |');
    expect(text).toContain('    kind: ConfigMap');
    // Not a JSON-escaped one-liner.
    expect(text).not.toContain('\\n');
  });

  it('names itself in the first line, so a file found later says what it is', () => {
    expect(renderCollection(collection()).split('\n')[0]).toContain('kubectlman');
  });

  it('takes a hand-written item with no type and no id as a request', () => {
    const got = parseCollection({ schema: 1, name: 'x', items: [{ name: 'a', text: 'kubectl get pods' }] });
    if ('error' in got) throw new Error(got.error);
    const item = got.value.items[0]!;
    expect(item.type).toBe('request');
    expect(item.name).toBe('a');
    expect(isWorkspaceId(item.id)).toBe(true);
  });

  it('keeps two hand-written items apart when both omit an id', () => {
    const got = parseCollection({
      schema: 1, name: 'x',
      items: [{ name: 'a', text: 'kubectl get pods' }, { name: 'b', text: 'kubectl get nodes' }],
    });
    if ('error' in got) throw new Error(got.error);
    expect(got.value.items[0]!.id).not.toBe(got.value.items[1]!.id);
  });

  it('copies field by field, so nothing smuggled into a file round-trips out of it', () => {
    const got = parseCollection({
      schema: 1,
      name: 'x',
      users: [{ name: 'me', user: { token: 'hunter2' } }],
      items: [{ type: 'request', id: 'r-1', name: 'a', text: 'kubectl get pods', exec: { command: 'aws' } }],
      source: { targetId: 't', context: 'c', server: 's', namespace: 'n', at: 'a', token: 'hunter2' },
    });
    if ('error' in got) throw new Error(got.error);
    const text = renderCollection(got.value);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('users');
    expect(text).not.toContain('exec');
    expect(JSON.stringify(got.value)).not.toContain('hunter2');
  });

  it('refuses a schema it does not know rather than guessing at it', () => {
    expect(parseCollection({ schema: 2, name: 'x', items: [] })).toEqual({ error: expect.stringContaining('schema') });
    expect(parseCollection({ name: 'x', items: [] })).toEqual({ error: expect.stringContaining('schema') });
  });

  it('refuses a folder that tries to be a path', () => {
    for (const folder of ['../x', '/abs', 'a/../b', '\\\\s', 'a\0b', 'x'.repeat(300)]) {
      const got = parseCollection({ schema: 1, name: 'x', items: [{ name: 'a', text: 'kubectl get pods', folder }] });
      expect('error' in got, folder).toBe(true);
    }
    const ok = parseCollection({ schema: 1, name: 'x', items: [{ name: 'a', text: 'kubectl get pods', folder: 'Triage/Pods' }] });
    expect('error' in ok).toBe(false);
  });

  it('refuses an item with no command text rather than storing an empty request', () => {
    expect('error' in parseCollection({ schema: 1, name: 'x', items: [{ name: 'a', text: '' }] })).toBe(true);
  });

  it('does not store the enhance groups, which are derived from the text and go stale with it', async () => {
    const got = parseCollection({
      schema: 1, name: 'x',
      items: [{ ...manifestItem, groups: [{ id: 'format', label: 'formatting', edits: 3 }] }],
    });
    if ('error' in got) throw new Error(got.error);
    expect(JSON.stringify(got.value)).not.toContain('groups');
    const { id } = await createCollection(dir(), got.value);
    expect(await fs.readFile(path.join(dir(), id + COLLECTION_FILE_SUFFIX), 'utf8')).not.toContain('groups');
  });

  it('keeps the ingest id free of uid and resourceVersion, so a re-ingest is the same item', async () => {
    const { id } = await createCollection(dir(), collection({ items: [manifestItem] }));
    const back = await readCollection(dir(), id);
    expect(back.collection.items[0]!.id).toBe('v1/ConfigMap/kube-system/coredns');
  });

  it('holds items from more than one namespace in one file', async () => {
    const { id } = await createCollection(dir(), collection({
      items: [
        { ...manifestItem, id: 'v1/ConfigMap/a/x', namespace: 'a' },
        { ...manifestItem, id: 'v1/ConfigMap/b/y', namespace: 'b' },
      ],
    }));
    const back = await readCollection(dir(), id);
    expect(back.collection.items.map((i) => (i.type === 'manifest' ? i.namespace : ''))).toEqual(['a', 'b']);
  });

  it('refuses a file larger than the cap rather than reading it into memory', async () => {
    await fs.mkdir(dir(), { recursive: true });
    await fs.writeFile(path.join(dir(), 'big' + COLLECTION_FILE_SUFFIX), 'x'.repeat(MAX_COLLECTION_BYTES + 1));
    await expect(readCollection(dir(), 'big')).rejects.toMatchObject({ kind: 'too-large' });
  });
});

/* ------------------------------------------------------------------ writing */

describe('writing a collection', () => {
  it('never truncates in place: a crash leaves the old file or the new one', async () => {
    const { id, rev } = await createCollection(dir(), collection());
    const file = path.join(dir(), id + COLLECTION_FILE_SUFFIX);
    const before = await fs.readFile(file, 'utf8');
    // The write is a rename over the top, so the only states the file is ever in are these two.
    const next = await writeCollection(dir(), id, collection({ name: 'Renamed' }), rev);
    const after = await fs.readFile(file, 'utf8');
    expect(before).not.toBe(after);
    expect(after).toContain('Renamed');
    expect(next.rev).not.toBe(rev);
    expect((await fs.readdir(dir())).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  /**
   * The one shape of this that distinguishes a rename from a truncate, and it does so without
   * needing to catch the process mid-write: in a directory that may not be WRITTEN to, creating a
   * temp file fails, while opening the existing file for writing succeeds, because a directory's
   * write permission governs creating and unlinking names rather than editing a file through one.
   * So an implementation that truncates in place passes right through this and loses the file,
   * and the atomic one refuses and leaves the old bytes exactly where they were.
   *
   * POSIX only. `chmod` on a directory does nothing on Windows, where the protection for this
   * directory is its location under `%LOCALAPPDATA%`; the assertion would read as a pass there
   * whichever implementation ran, so it does not run at all rather than reporting safety it has
   * not checked.
   */
  it.skipIf(process.platform === 'win32')('leaves the old file when the write cannot be made', async () => {
    const { id, rev } = await createCollection(dir(), collection());
    const file = path.join(dir(), id + COLLECTION_FILE_SUFFIX);
    const before = await fs.readFile(file, 'utf8');
    await fs.chmod(dir(), 0o500);
    try {
      await expect(writeCollection(dir(), id, collection({ name: 'Renamed' }), rev)).rejects.toThrow();
      expect(await fs.readFile(file, 'utf8')).toBe(before);
    } finally {
      await fs.chmod(dir(), 0o700);
    }
  });

  it('refuses a write whose revision is not the one on disk, rather than losing the other edit', async () => {
    const { id, rev } = await createCollection(dir(), collection());
    // Somebody edited the file in an editor while the page held the old copy.
    await fs.writeFile(path.join(dir(), id + COLLECTION_FILE_SUFFIX), renderCollection(collection({ name: 'By hand' })));
    await expect(writeCollection(dir(), id, collection({ name: 'From the page' }), rev))
      .rejects.toMatchObject({ kind: 'conflict' });
    const back = await readCollection(dir(), id);
    expect(back.collection.name).toBe('By hand');
  });

  it('serialises two writes to one file instead of interleaving them', async () => {
    const { id, rev } = await createCollection(dir(), collection());
    const [a, b] = await Promise.allSettled([
      writeCollection(dir(), id, collection({ name: 'A' }), rev),
      writeCollection(dir(), id, collection({ name: 'B' }), rev),
    ]);
    // One wins on the revision it read; the other is told, rather than both landing.
    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual(['fulfilled', 'rejected']);
    const back = await readCollection(dir(), id);
    expect(['A', 'B']).toContain(back.collection.name);
  });

  /**
   * The collision branch, reached on purpose. With real ids two creates never pick the same name,
   * so a create that OVERWROTE an existing collection would pass every test written for it — and
   * did: this one was added because the mutation that drops `O_EXCL` from the create broke nothing.
   */
  it('refuses to create over a collection that is already there, whatever name it picked', async () => {
    const same = (): string => 'fixed';
    const first = await createCollection(dir(), collection(), same);
    expect(first.id).toBe('incident-runbook-fixed');
    await expect(createCollection(dir(), collection({ name: 'Incident runbook' }), same))
      .rejects.toMatchObject({ kind: 'conflict' });
    expect((await readCollection(dir(), first.id)).rev).toBe(first.rev);
    expect((await listCollections(dir())).entries).toHaveLength(1);
  });

  it('picks another name when the first one is taken', async () => {
    const names = ['fixed', 'other'];
    await createCollection(dir(), collection(), () => 'fixed');
    const second = await createCollection(dir(), collection(), () => names.shift() ?? 'last');
    expect(second.id).toBe('incident-runbook-other');
  });

  it('gives a new collection a filename of its own, never one that overwrites another', async () => {
    const first = await createCollection(dir(), collection());
    const second = await createCollection(dir(), collection());
    expect(second.id).not.toBe(first.id);
    expect((await listCollections(dir())).entries).toHaveLength(2);
    expect((await readCollection(dir(), first.id)).collection.name).toBe('Incident runbook');
  });

  it('lists what is on disk with a count per kind, without reading every manifest into the answer', async () => {
    await createCollection(dir(), collection({ items: [collection().items[0]!, manifestItem] }));
    const [only] = (await listCollections(dir())).entries;
    expect(only).toMatchObject({ name: 'Incident runbook', requests: 1, manifests: 1, folders: ['Pulled'] });
    expect(JSON.stringify(only)).not.toContain('kind: ConfigMap');
  });

  it('skips a file it cannot read instead of blanking the whole list', async () => {
    await createCollection(dir(), collection());
    await fs.writeFile(path.join(dir(), 'broken' + COLLECTION_FILE_SUFFIX), '{[not yaml');
    const list = (await listCollections(dir())).entries;
    expect(list.map((c) => c.name)).toEqual(['Incident runbook']);
  });

  /**
   * The cap, reached on purpose. A listing parses every file it reads, so the number it will read
   * is bounded; what must not happen is a file vanishing from the answer without a word about it.
   */
  it('says how many files a listing did not read, rather than hiding them', async () => {
    await fs.mkdir(dir(), { recursive: true });
    for (let i = 0; i < MAX_COLLECTIONS + 3; i++) {
      await fs.writeFile(
        path.join(dir(), `c${String(i).padStart(4, '0')}${COLLECTION_FILE_SUFFIX}`),
        renderCollection(collection({ name: `Collection ${String(i)}` })),
      );
    }
    const listed = await listCollections(dir());
    expect(listed.entries).toHaveLength(MAX_COLLECTIONS);
    expect(listed.omitted).toBe(3);
  });

  it('deletes one named file and nothing else', async () => {
    const { id } = await createCollection(dir(), collection());
    await createCollection(dir(), collection({ name: 'Other' }));
    expect(await deleteCollection(dir(), id)).toBe(true);
    expect((await listCollections(dir())).entries.map((c) => c.name)).toEqual(['Other']);
    expect(await deleteCollection(dir(), id)).toBe(false);
  });

  it('answers not-found for an id that is not there and bad-id for one that is not an id', async () => {
    await expect(readCollection(dir(), 'nope')).rejects.toMatchObject({ kind: 'not-found' });
    await expect(readCollection(dir(), '../../etc/passwd')).rejects.toMatchObject({ kind: 'bad-id' });
    await expect(deleteCollection(dir(), '../x')).rejects.toMatchObject({ kind: 'bad-id' });
  });
});

/* ------------------------------------------------------------------ environments */

describe('environments', () => {
  it('round-trips a named set of values', async () => {
    const { id } = await createEnvironment(envDir(), { schema: 1, name: 'prod', values: { ns: 'kube-system' } });
    expect((await readEnvironment(envDir(), id)).environment).toEqual({
      schema: 1, name: 'prod', values: { ns: 'kube-system' },
    });
    expect((await listEnvironments(envDir())).entries[0]).toMatchObject({ name: 'prod', variables: ['ns'] });
  });

  it('lists the variable names but not the values, because a value is what a person pastes a token into', async () => {
    const { id } = await createEnvironment(envDir(), { schema: 1, name: 'prod', values: { tok: 'hunter2' } });
    expect(JSON.stringify(await listEnvironments(envDir()))).not.toContain('hunter2');
    expect((await readEnvironment(envDir(), id)).environment.values.tok).toBe('hunter2');
  });

  it('refuses a variable name no template could ever name', () => {
    for (const name of ['1ns', 'a b', '', 'a}}b', '__proto__', 'a$b']) {
      expect('error' in parseEnvironment({ schema: 1, name: 'e', values: { [name]: 'v' } }), name).toBe(true);
    }
    expect('error' in parseEnvironment({ schema: 1, name: 'e', values: { ns: 'v', 'a.b-c_d': 'v' } })).toBe(false);
  });

  it('refuses a value that is not a string, rather than coercing one', () => {
    expect('error' in parseEnvironment({ schema: 1, name: 'e', values: { ns: 5 } })).toBe(true);
    expect('error' in parseEnvironment({ schema: 1, name: 'e', values: { ns: null } })).toBe(true);
  });

  it('refuses a write whose revision is stale, like a collection', async () => {
    const { id, rev } = await createEnvironment(envDir(), { schema: 1, name: 'prod', values: {} });
    await writeEnvironment(envDir(), id, { schema: 1, name: 'prod', values: { a: '1' } }, rev);
    await expect(writeEnvironment(envDir(), id, { schema: 1, name: 'prod', values: { a: '2' } }, rev))
      .rejects.toMatchObject({ kind: 'conflict' });
  });

  it('deletes one', async () => {
    const { id } = await createEnvironment(envDir(), { schema: 1, name: 'prod', values: {} });
    expect(await deleteEnvironment(envDir(), id)).toBe(true);
    expect((await listEnvironments(envDir())).entries).toEqual([]);
  });

  it('is a WorkspaceError with a kind, so a route maps it to a status without reading its message', async () => {
    const e = await readEnvironment(envDir(), 'nope').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WorkspaceError);
    expect((e as WorkspaceError).kind).toBe('not-found');
  });
});

/* ------------------------------------------------------------------ the routes */

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
  command: 'kubectl get pods',
  argv: ['get', 'pods'],
  binary: { path: '/usr/bin/kubectl', version: 'v1.36.1', managed: false },
  provenance: { source: 'path', digest: 'not-recorded', signature: 'not-recorded', summary: 's' },
  target: { id: 'prod', context: 'prod', namespace: 'default', server: 'https://example.invalid' },
  path: ['/bin'],
  pathSource: 'login-shell',
  env: {},
  exitCode: 0,
  signal: null,
  timedOut: false,
  truncated: false,
  durationMs: 12,
  stdout: 'ok\n',
  stderr: '',
  redaction: { stdout: { redacted: [] }, stderr: { redacted: [] } },
  display: { command: 'kubectl get pods', argv: ['get', 'pods'], stdout: 'ok\n', stderr: '' },
  calls: [],
  ...over,
} as Receipt);

describe('the workspace routes', () => {
  let app: FastifyInstance;
  let token: string;
  /** Every argv `POST /v1/run` handed to the runner, newest last. */
  let ran: string[][];

  /** The host header every request needs: `isAllowedHost` accepts the bound address and nothing. */
  const host = (a = app): string => `127.0.0.1:${(a.server.address() as { port: number }).port}`;
  const auth = (a = app): Record<string, string> => ({ host: host(a), authorization: `Bearer ${token}` });

  const runDeps = (): RunDeps => ({
    targets: () => [{ id: 'prod', context: 'prod', namespace: 'default', server: 'https://example.invalid' }],
    binaryFor: () => ({
      choice: { kind: 'latest' },
      binary: { path: '/usr/bin/kubectl', version: 'v1.36.1', managed: false },
      reason: 'the newest installed',
    }),
    resolvedPath: () => ({ path: ['/bin'], source: 'login-shell' }),
    kubercPath: () => '/tmp/kuberc',
    kubeconfigPaths: () => ['/tmp/kubeconfig'],
    timeoutMs: 5_000,
    run: async (req) => {
      ran.push([...req.argv]);
      return receipt({ argv: [...req.argv], command: req.command });
    },
  });

  beforeEach(async () => {
    ran = [];
    token = await issueToken(path.join(tmp, 'token'));
    app = createService({
      tokenPath: path.join(tmp, 'token'),
      bindHost: '127.0.0.1',
      run: runDeps(),
      historyDir: path.join(tmp, 'runs'),
      workspace: { collectionsDir: dir(), environmentsDir: envDir() },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterEach(async () => { await app.close(); });

  const post = (url: string, payload: unknown): Promise<{ statusCode: number; json: () => any }> =>
    app.inject({ method: 'POST', url, headers: auth(), payload: payload as object });
  const get = (url: string): Promise<{ statusCode: number; json: () => any }> =>
    app.inject({ method: 'GET', url, headers: auth() });

  it('creates, lists, reads, updates and deletes a collection', async () => {
    const made = await post('/v1/collections', { name: 'Runbook' });
    expect(made.statusCode).toBe(201);
    const { id, rev } = made.json();
    expect((await get('/v1/collections')).json().collections).toHaveLength(1);

    const put = await app.inject({
      method: 'PUT', url: `/v1/collections/${id}`, headers: auth(),
      payload: { rev, collection: { schema: 1, name: 'Runbook', items: [{ type: 'request', name: 'pods', text: 'kubectl get pods' }] } },
    });
    expect(put.statusCode).toBe(200);
    expect((await get(`/v1/collections/${id}`)).json().collection.items).toHaveLength(1);

    const stale = await app.inject({
      method: 'PUT', url: `/v1/collections/${id}`, headers: auth(),
      payload: { rev, collection: { schema: 1, name: 'Again', items: [] } },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('stale-revision');

    const gone = await app.inject({ method: 'DELETE', url: `/v1/collections/${id}`, headers: auth() });
    expect(gone.statusCode).toBe(200);
    expect((await get('/v1/collections')).json().collections).toEqual([]);
  });

  it('answers 404 for an id that could name a file elsewhere, and reads nothing', async () => {
    for (const id of ['..%2f..%2fetc%2fpasswd', '..', '.hidden']) {
      const r = await get(`/v1/collections/${id}`);
      expect([400, 404]).toContain(r.statusCode);
    }
  });

  it('answers 503 when the service was started without a workspace directory', async () => {
    const bare = createService({ tokenPath: path.join(tmp, 'token'), bindHost: '127.0.0.1' });
    await bare.listen({ host: '127.0.0.1', port: 0 });
    try {
      expect((await bare.inject({ method: 'GET', url: '/v1/collections', headers: auth(bare) })).statusCode).toBe(503);
      expect((await bare.inject({ method: 'GET', url: '/v1/environments', headers: auth(bare) })).statusCode).toBe(503);
    } finally {
      await bare.close();
    }
  });

  it('requires the bearer like every other route', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/collections', headers: { host: host() } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/collections', headers: { host: host() }, payload: { name: 'x' } })).statusCode).toBe(401);
  });

  it('says where collections live, so the preferences window can show it', async () => {
    const bare = createService({
      tokenPath: path.join(tmp, 'token'),
      bindHost: '127.0.0.1',
      prefs: {
        read: () => ({ schema: 1, appearance: 'system', keep: 500, kubectl: {}, environment: null, panels: { rail: 264, cluster: 55 } }),
        write: () => undefined,
        locations: () => ({ dataDir: tmp, historyDir: path.join(tmp, 'runs'), binariesDir: tmp }),
      },
      workspace: { collectionsDir: dir(), environmentsDir: envDir() },
    });
    await bare.listen({ host: '127.0.0.1', port: 0 });
    try {
      const r = await bare.inject({ method: 'GET', url: '/v1/storage', headers: auth(bare) });
      expect(r.json().collectionsDir).toBe(dir());
      expect(r.json().environmentsDir).toBe(envDir());
    } finally {
      await bare.close();
    }
  });

  /* ---------------------------------------------------------------- history from a collection */

  it('lists the runs of one request without putting a receipt in the collection', async () => {
    const made = (await post('/v1/collections', { name: 'Runbook' })).json();
    const text = 'kubectl get pods';
    const r = await post('/v1/run', {
      text, targetId: 'prod', origin: { collectionId: made.id, requestId: 'r-1' },
    });
    expect(r.statusCode).toBe(200);
    await post('/v1/run', { text: 'kubectl get nodes', targetId: 'prod' });

    const mine = (await get(`/v1/runs?collection=${made.id}&request=r-1`)).json().runs;
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ command: 'kubectl get pods', origin: { collectionId: made.id, requestId: 'r-1' } });
    expect((await get('/v1/runs')).json().runs).toHaveLength(2);

    // The commitment: the receipt is in runs/, and the collection directory holds no part of it.
    const files = await fs.readdir(dir());
    for (const f of files) {
      expect(await fs.readFile(path.join(dir(), f), 'utf8')).not.toContain('exitCode');
    }
    expect((await fs.readdir(path.join(tmp, 'runs'))).some((f) => f.endsWith('.json'))).toBe(true);
  });

  it('keeps an origin out of the store when the caller sends none', async () => {
    await appendRun(path.join(tmp, 'runs2'), receipt());
    expect((await listRuns(path.join(tmp, 'runs2'), 10))[0]).not.toHaveProperty('origin');
  });

  it('refuses an origin that is not two workspace ids', async () => {
    for (const origin of [
      { collectionId: '../x', requestId: 'r-1' },
      { collectionId: 'c', requestId: '../../x' },
      { collectionId: 'c' },
      'c',
    ]) {
      const r = await post('/v1/run', { text: 'kubectl get pods', targetId: 'prod', origin });
      expect(r.statusCode, JSON.stringify(origin)).toBe(400);
    }
  });

  /* ---------------------------------------------------------------- environments in a run */

  it('fills a request from the named environment', async () => {
    await post('/v1/environments', { name: 'prod' });
    const list = (await get('/v1/environments')).json().environments;
    await app.inject({
      method: 'PUT', url: `/v1/environments/${list[0].id}`, headers: auth(),
      payload: { rev: list[0].rev, environment: { schema: 1, name: 'prod', values: { ns: 'kube-system' } } },
    });
    const r = await post('/v1/run', { text: 'kubectl get pods -n {{ns}}', targetId: 'prod', environment: list[0].id });
    expect(r.statusCode).toBe(200);
    expect(ran[0]).toEqual(['get', 'pods', '-n', 'kube-system']);
  });

  it('lets the request override the environment, and says the environment was used', async () => {
    await post('/v1/environments', { name: 'prod' });
    const [env] = (await get('/v1/environments')).json().environments;
    await app.inject({
      method: 'PUT', url: `/v1/environments/${env.id}`, headers: auth(),
      payload: { rev: env.rev, environment: { schema: 1, name: 'prod', values: { ns: 'kube-system', extra: 'x' } } },
    });
    const r = await post('/v1/run', {
      text: 'kubectl get pods -n {{ns}}', targetId: 'prod', environment: env.id, vars: { ns: 'default' },
    });
    expect(r.statusCode).toBe(200);
    expect(ran[0]).toEqual(['get', 'pods', '-n', 'default']);
    expect((await get('/v1/runs')).json().runs[0].origin).toMatchObject({ environmentId: env.id });
  });

  it('refuses a run naming an environment that is not there, rather than running with the variable unresolved', async () => {
    const r = await post('/v1/run', { text: 'kubectl get pods -n {{ns}}', targetId: 'prod', environment: 'nope' });
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toBe('unknown-environment');
    expect(ran).toEqual([]);
  });

  /* ---------------------------------------------------------------- the interpolation boundary */

  /**
   * The one property milestone 2 may not break. A variable is a VALUE: it can never become the
   * verb, the word cobra dispatches on, a flag name, or a second word. These go through the whole
   * route, environment included, because the gate is downstream of interpolation and a value that
   * reached a verb would be classified as whatever it had become.
   */
  describe('a stored environment value cannot reach a verb or a flag name', () => {
    const hostile = ['--kubeconfig=/tmp/x', 'delete', '; rm -rf /', '--token=abc', '-A', '--as=admin',
      'pods --kubeconfig /tmp/x', '$(id)', '`id`', '--kubeconfig', '--server=https://evil.invalid'];

    const withEnvironment = async (values: Record<string, string>): Promise<string> => {
      await post('/v1/environments', { name: 'hostile' });
      const [env] = (await get('/v1/environments')).json().environments;
      const put = await app.inject({
        method: 'PUT', url: `/v1/environments/${env.id}`, headers: auth(),
        payload: { rev: env.rev, environment: { schema: 1, name: 'hostile', values } },
      });
      expect(put.statusCode).toBe(200);
      return env.id as string;
    };

    it('refuses a value that would land in a verb position', async () => {
      const id = await withEnvironment(Object.fromEntries(hostile.map((v, i) => [`v${String(i)}`, v])));
      for (let i = 0; i < hostile.length; i++) {
        const r = await post('/v1/run', { text: `kubectl {{v${String(i)}}} pods`, targetId: 'prod', environment: id });
        expect(r.statusCode, hostile[i]).toBe(403);
        expect(r.json().error).toBe('interpolation');
      }
      expect(ran).toEqual([]);
    });

    it('refuses a value that would land in a flag name', async () => {
      const id = await withEnvironment({ f: 'kubeconfig' });
      for (const text of ['kubectl get pods --{{f}}=/tmp/x', 'kubectl get pods -{{f}}']) {
        const r = await post('/v1/run', { text, targetId: 'prod', environment: id });
        expect(r.statusCode, text).toBe(403);
      }
      expect(ran).toEqual([]);
    });

    it('refuses a value that would turn an argument into a flag', async () => {
      const id = await withEnvironment(Object.fromEntries(hostile.map((v, i) => [`v${String(i)}`, v])));
      for (let i = 0; i < hostile.length; i++) {
        const value = hostile[i]!;
        const r = await post('/v1/run', { text: `kubectl get pods {{v${String(i)}}}`, targetId: 'prod', environment: id });
        if (value.startsWith('-')) {
          expect(r.statusCode, value).toBe(403);
        } else {
          // Not a flag: it is one word, and it is a resource NAME, whatever it looks like.
          expect(r.statusCode, value).toBe(200);
          expect(ran[ran.length - 1]).toEqual(['get', 'pods', value]);
        }
      }
    });

    it('freezes a value to exactly one word, whatever is in it', async () => {
      const id = await withEnvironment({ ns: 'a b', semi: 'x; rm -rf /', dollar: '$(id)', quote: "it's" });
      for (const [name, value] of [['ns', 'a b'], ['semi', 'x; rm -rf /'], ['dollar', '$(id)'], ['quote', "it's"]]) {
        const r = await post('/v1/run', { text: `kubectl get pods -n {{${name!}}}`, targetId: 'prod', environment: id });
        expect(r.statusCode, name).toBe(200);
        expect(ran[ran.length - 1]).toEqual(['get', 'pods', '-n', value]);
      }
    });

    it('cannot add a flag to the argv through any value, at either end of the command', async () => {
      const id = await withEnvironment({ v: '--kubeconfig=/tmp/x' });
      for (const text of [
        'kubectl get pods --selector={{v}}', 'kubectl get pods -l {{v}}',
        'kubectl describe pod {{v}}', 'kubectl get {{v}}',
      ]) {
        const r = await post('/v1/run', { text, targetId: 'prod', environment: id });
        if (r.statusCode === 200) {
          const argv = ran[ran.length - 1]!;
          expect(argv.filter((w) => w === '--kubeconfig=/tmp/x' || w === '--kubeconfig'), text).toEqual([]);
        } else {
          expect([400, 403], text).toContain(r.statusCode);
        }
      }
    });
  });
});

/* ------------------------------------------------------------------ the remembered choice */

describe('the environment a reload comes back to', () => {
  it('is kept in preferences, which is where a durable per-user choice already lives', () => {
    expect(defaultPrefs().environment).toBeNull();
    expect(parsePrefs({ schema: 1, environment: 'prod-1a2b3c' }).environment).toBe('prod-1a2b3c');
  });

  it('refuses an id that could name a file elsewhere, since it is read back as one', () => {
    for (const id of ['../../etc/passwd', '.hidden', 'a/b', '', 'x'.repeat(100), 42, null]) {
      expect(parsePrefs({ schema: 1, environment: id }).environment, String(id)).toBeNull();
    }
  });

  it('round-trips through the file', async () => {
    await writePrefs(tmp, { ...defaultPrefs(), environment: 'prod-1a2b3c' });
    expect((await readPrefs(tmp)).environment).toBe('prod-1a2b3c');
  });
});

/* ------------------------------------------------------------------ the boundary, directly */

describe('interpolate, with values out of a file', () => {
  /*
   * The same property as the route tests above, asserted on the function itself so that a change
   * to either side is caught by one of the two. Everything here is a value somebody could put in
   * an environment file and commit.
   */
  const argvFor = (text: string, vars: Record<string, string>): string[] => freeze(interpolate(text, vars));

  it('keeps a value out of the verb, however it is spelled', () => {
    for (const value of ['delete', 'config', 'exec', 'plugin', 'proxy']) {
      expect(() => interpolate('kubectl {{v}} pods', { v: value })).toThrow(InterpolationError);
      expect(() => interpolate('kubectl -n prod {{v}} pods', { v: value })).toThrow(InterpolationError);
    }
  });

  it('keeps a value out of a flag name', () => {
    expect(() => interpolate('kubectl get pods --{{v}}', { v: 'kubeconfig' })).toThrow(InterpolationError);
    expect(() => interpolate('kubectl get pods --{{v}}=x', { v: 'kubeconfig' })).toThrow(InterpolationError);
    expect(() => interpolate('kubectl get pods -{{v}}', { v: 'n' })).toThrow(InterpolationError);
  });

  it('never splits one value into two words', () => {
    for (const value of ['a b', 'a\tb', 'a\nb', 'x --kubeconfig /tmp/x', "it's", '"q"', '\\', '$(id)', '`id`', '']) {
      const argv = argvFor('kubectl get pods -n {{v}}', { v: value });
      expect(argv, JSON.stringify(value)).toEqual(['get', 'pods', '-n', value]);
    }
  });

  it('cannot close a quote the template opened', () => {
    expect(argvFor('kubectl get pods -l "app={{v}}"', { v: 'x" --kubeconfig="/tmp/y' }))
      .toEqual(['get', 'pods', '-l', 'app=x" --kubeconfig="/tmp/y']);
    expect(argvFor("kubectl get pods -l 'app={{v}}'", { v: "x' --kubeconfig='/tmp/y" }))
      .toEqual(['get', 'pods', '-l', "app=x' --kubeconfig='/tmp/y"]);
  });
});
