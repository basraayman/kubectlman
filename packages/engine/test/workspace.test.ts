import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { issueToken } from '../src/auth.js';
import { createCollectionsFolder } from '../src/collectionsfolder.js';
import { freeze, interpolate, InterpolationError } from '../src/command.js';
import { collectionsDir, environmentsDir, historyDir } from '../src/paths.js';
import { defaultPrefs, MAX_INGEST_CEILING, parsePrefs, readPrefs, writePrefs } from '../src/prefs.js';
import type { Receipt } from '../src/run.js';
import type { RunDeps } from '../src/options.js';
import { createService } from '../src/service.js';
import { appendRun, listRuns } from '../src/store.js';
import {
  COLLECTION_FILE_SUFFIX, createCollection, createEnvironment, DEFAULT_PAGE, deleteCollection,
  deleteEnvironment,
  importCollection, isWorkspaceId, listCollections, listEnvironments, MAX_COLLECTION_BYTES,
  moveItem, newItemId,
  MAX_COLLECTIONS, parseCollection, parseEnvironment, readCollection, readCollectionBytes,
  readEnvironment, renderCollection,
  slugFor, WorkspaceError, writeCollection, writeEnvironment, type Collection,
} from '../src/workspace.js';
import { written } from './shop.js';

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
    expect(parseCollection({ schema: 3, name: 'x', items: [] })).toEqual({ error: expect.stringContaining('schema') });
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

  it('counts bytes and not letters, so that whatever it saves it can open again', async () => {
    const big = collection({ items: [{ ...manifestItem, text: 'é'.repeat(MAX_COLLECTION_BYTES * 0.6) }] });
    await expect(createCollection(dir(), big)).rejects.toMatchObject({ kind: 'too-large' });
    await expect(importCollection(dir(), JSON.stringify(big))).rejects.toMatchObject({ kind: 'too-large' });
    const { id, rev } = await createCollection(dir(), collection());
    await expect(writeCollection(dir(), id, big, rev)).rejects.toMatchObject({ kind: 'too-large' });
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

  /** With git, a file nobody can read is a normal day: two people changed the same line. */
  it('says which files it could not read, and why, as part of the page they are on', async () => {
    const text = renderCollection(collection());
    const files: Record<string, string> = {
      'a-1.yaml': text,
      'b-1.yaml': text.replace('name: Incident runbook\n', '<<<<<<< HEAD\nname: Runbook\n=======\nname: Incidents\n>>>>>>> origin/main\n'),
      'c-1.yaml': text.replace('name: Incident runbook\n', ''),
      'kustomization.yaml': 'resources:\n- web.yaml\n',
      'My checks.yaml': text,
      'notes.txt': 'x',
      '._a-1.yaml': 'what a Mac leaves on a shared disk',
    };
    await fs.mkdir(dir());
    for (const [file, body] of Object.entries(files)) await fs.writeFile(path.join(dir(), file), body);
    await fs.mkdir(path.join(dir(), 'old.yaml'));
    const { entries, unreadable, total } = await listCollections(dir());
    expect(entries.map((c) => c.id)).toEqual(['a-1']);
    expect(unreadable).toEqual([
      { file: 'My checks.yaml', kind: 'bad-id', reason: expect.stringMatching(/rename it/) },
      { file: 'b-1.yaml', kind: 'invalid', reason: expect.stringMatching(/merge conflict/) },
      { file: 'c-1.yaml', kind: 'invalid', reason: 'a collection needs a name' },
      { file: 'kustomization.yaml', kind: 'foreign', reason: expect.stringMatching(/this is not a collection/) },
      { file: 'old.yaml', kind: 'foreign', reason: 'this is not a file' },
    ]);
    expect(total).toBe(6);
    const second = await listCollections(dir(), { offset: 2, limit: 2 });
    expect([second.entries.length, second.unreadable.map((f) => f.file)]).toEqual([0, ['b-1.yaml', 'c-1.yaml']]);
    expect((await listCollections(dir(), { limit: 2, around: 'c-1' })).offset).toBe(2);
  });

  it('reads one that another program wrote, and says what is wrong with it when something is', async () => {
    await fs.mkdir(dir());
    await fs.writeFile(path.join(dir(), 'json.yaml'), '{"name":"From a script","schema":1,"items":[]}');
    await fs.writeFile(path.join(dir(), 'wrong.yaml'), '{"name":"From a script","schema":1,"items":{}}');
    const { entries, unreadable } = await listCollections(dir());
    expect(entries.map((c) => c.name)).toEqual(['From a script']);
    expect(unreadable).toEqual([{ file: 'wrong.yaml', kind: 'invalid', reason: 'items must be a list' }]);
  });

  /** Somebody else's repository can have a link to anything in it. This one has no end. */
  it.skipIf(process.platform === 'win32')('never starts to read what is not a file', async () => {
    await fs.mkdir(dir());
    await fs.symlink('/dev/zero', path.join(dir(), 'endless.yaml'));
    expect((await listCollections(dir())).unreadable).toEqual([{ file: 'endless.yaml', kind: 'foreign', reason: 'this is not a file' }]);
    await expect(readCollection(dir(), 'endless')).rejects.toMatchObject({ kind: 'foreign' });
  });

  /** A folder of somebody's own is theirs: whoever could read what is in there before still can. */
  it.skipIf(process.platform === 'win32')('leaves who may read a folder and the files in it as it was', async () => {
    const mode = async (file: string): Promise<string> => ((await fs.stat(file)).mode & 0o777).toString(8);
    const own = path.join(tmp, 'own');
    const { id } = await createCollection(own, collection());
    expect([await mode(own), await mode(path.join(own, `${id}.yaml`))]).toEqual(['700', '600']);

    await fs.mkdir(dir());
    await fs.chmod(dir(), 0o755);
    const made = await createCollection(dir(), collection());
    await importCollection(dir(), renderCollection(collection()), { id: 'sent' });
    expect([await mode(dir()), await mode(path.join(dir(), `${made.id}.yaml`)), await mode(path.join(dir(), 'sent.yaml'))]).toEqual(['755', '644', '644']);
    await fs.chmod(path.join(dir(), 'sent.yaml'), 0o664);
    await writeCollection(dir(), 'sent', collection({ name: 'Renamed' }), (await readCollection(dir(), 'sent')).rev);
    expect(await mode(path.join(dir(), 'sent.yaml'))).toBe('664');

    // What an environment has in it is nobody else's business, whatever the folder says.
    await fs.mkdir(envDir());
    await fs.chmod(envDir(), 0o755);
    const env = await createEnvironment(envDir(), { schema: 1, name: 'prod', values: { ns: 'shop' } });
    expect(await mode(path.join(envDir(), `${env.id}.yaml`))).toBe('600');
  });

  /**
   * The cap, reached on purpose. A listing parses every file it reads, so the number it will read
   * is bounded; what must not happen is a file vanishing from the answer without a word about it.
   * With no window asked for, that is one page and the count of everything there is.
   */
  it('reads one page and says how many files the directory holds', async () => {
    await fs.mkdir(dir(), { recursive: true });
    for (let i = 0; i < MAX_COLLECTIONS + 3; i++) {
      await fs.writeFile(
        path.join(dir(), `c${String(i).padStart(4, '0')}${COLLECTION_FILE_SUFFIX}`),
        renderCollection(collection({ name: `Collection ${String(i)}` })),
      );
    }
    const listed = await listCollections(dir());
    expect(listed.entries).toHaveLength(DEFAULT_PAGE);
    expect(listed.total).toBe(MAX_COLLECTIONS + 3);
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

describe('the tests of a command', () => {
  const tests = [{ of: 'exit' as const, op: 'is' as const, value: '0' }, { of: 'json' as const, path: '.a', op: 'exists' as const }];
  const tested = collection({ items: [{ type: 'request', id: 'r-1', name: 'pods', folder: '', text: 'kubectl get pods', tests }] });

  it('are kept in the file, and come back as they were', async () => {
    const { id } = await createCollection(dir(), tested);
    expect((await readCollection(dir(), id)).collection).toEqual(tested);
    expect(await fs.readFile(path.join(dir(), id + COLLECTION_FILE_SUFFIX), 'utf8')).toMatch(/tests:\n +- of: exit\n +op: is\n +value: "0"\n/);
  });

  // 0.6.0 reads schema 1 and does not know about tests: it would save the file without them.
  it('mark the file as one an older version must not touch, and only when there are any', () => {
    expect(renderCollection(tested)).toMatch(/^schema: 2$/m);
    expect(renderCollection(collection())).toMatch(/^schema: 1$/m);
    expect(renderCollection(collection({ items: [{ type: 'request', id: 'r-1', name: 'pods', folder: '', text: 'x', tests: [] }] }))).not.toMatch(/tests/);
  });

  it('are refused with their place in the file', () => {
    const r = parseCollection({ schema: 2, name: 'x', items: [{ name: 'pods', text: 'x', tests: [{ of: 'exit', op: 'is' }] }] });
    expect(r).toEqual({ error: 'item 1: test 1 needs a value' });
  });
});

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
      workspace: { collections: createCollectionsFolder({ dir: tmp, own: dir(), home: tmp }), environmentsDir: envDir() },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterEach(async () => { await app.close(); });

  const post = (url: string, payload: unknown): Promise<{ statusCode: number; json: () => any }> =>
    app.inject({ method: 'POST', url, headers: auth(), payload: payload as object });
  const get = (url: string): Promise<{ statusCode: number; json: () => any }> =>
    app.inject({ method: 'GET', url, headers: auth() });

  it('searches the collections', async () => {
    const collection = { schema: 1, name: 'Runbook', items: [{ type: 'request', name: 'web logs', text: 'kubectl logs web' }, { type: 'request', name: 'nodes', text: 'kubectl get nodes' }] };
    const { id } = (await post('/v1/collections', { collection })).json();
    const found = await get('/v1/search?q=LOGS%20web');
    expect(found.statusCode).toBe(200);
    expect(found.json()).toMatchObject({ words: ['logs', 'web'], total: 1, collections: [{ id, name: 'Runbook', items: [{ name: 'web logs' }] }] });
    // Asked twice, it arrives as a list. That is not a search for nothing, nor a crash.
    expect((await get('/v1/search')).json()).toEqual({ words: [], total: 0, collections: [] });
    expect((await get('/v1/search?q=web&q=logs')).statusCode).toBe(200);
  });

  /** What a map says is in `map.test.ts`. Here it is about what is on it. */
  describe('a collection as a map', () => {
    const file = (o: Record<string, unknown>, text = stringify(o)) => {
      const { name, namespace = '' } = o.metadata as { name: string; namespace?: string };
      return { type: 'manifest', id: `${String(o.apiVersion)}/${String(o.kind)}/${namespace}/${name}`, name, folder: '', apiVersion: o.apiVersion, kind: o.kind, namespace, applied: [], reformatted: false, notes: [], text };
    };
    const kept = async (items: unknown[]): Promise<string> => {
      const made = await post('/v1/collections', { collection: { schema: 1, name: 'Shop', items } });
      expect([made.statusCode, made.json().reason]).toEqual([201, undefined]);
      return `/v1/collections/${made.json().id}/map`;
    };
    const inside = (name: string, o: Record<string, unknown>) => ({ ...o, metadata: { ...o.metadata as object, namespace: name } });
    const [web, cart, redis] = ['web', 'cart', 'redis'].map((name) => written.find((o) => o.kind === 'Deployment' && (o.metadata as { name: string }).name === name)!);
    const nowhere = (o: Record<string, unknown>) => { const { namespace, ...rest } = o.metadata as { namespace?: string }; return { ...o, metadata: rest }; };

    it('is how what is in it belongs together', async () => {
      const url = await kept([{ type: 'request', id: 'r', name: 'pods', folder: '', text: 'kubectl get pods' }, ...written.map((o) => file(o))]);
      const r = await get(url);
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b).toMatchObject({ namespace: 'shop', live: false, namespaces: ['shop'], unread: [], count: written.length });
      expect(b.lines).toContainEqual(expect.objectContaining({ from: 'Deployment/web', to: 'Service/cart', label: 'HTTP 80' }));
    });

    it('is of one namespace at a time, first the one with the most that runs', async () => {
      const url = await kept([file(inside('a', web!)), file(inside('b', web!)), file(inside('b', cart!))]);
      const names = (b: { things: { name: string; pods?: unknown }[] }) => b.things.filter((t) => t.pods).map((t) => t.name);
      const first = (await get(url)).json();
      expect([first.namespace, first.namespaces, names(first)]).toEqual(['b', ['b', 'a'], ['web', 'cart']]);
      const other = (await get(`${url}?namespace=a`)).json();
      expect([other.namespace, names(other)]).toEqual(['a', ['web']]);
      // One that was there a minute ago, and one that never was.
      for (const odd of ['gone', '../x', 'b&namespace=a']) expect((await get(`${url}?namespace=${odd}`)).json().namespace).toBe('b');
    });

    it('takes what says nothing about where to be in the same place as the rest', async () => {
      expect((await get(await kept([file(nowhere(web!)), file(cart!)]))).json()).toMatchObject({ namespace: 'shop', namespaces: ['shop'], count: 2 });
      expect((await get(await kept([file(nowhere(web!))]))).json()).toMatchObject({ namespace: '', namespaces: [], count: 1 });
      expect((await get(await kept([]))).json()).toMatchObject({ namespace: '', namespaces: [], count: 0, things: [], unread: [] });
    });

    it('has several objects from one file, and says which file it could not read', async () => {
      const bad = file(redis!, 'kind: Deployment\nmetadata: {name: [\n');
      const bomb = file({ ...redis!, metadata: { name: 'bomb', namespace: 'shop' } }, `a: &a [${'x,'.repeat(9)}x]\nb: &b [${'*a,'.repeat(9)}*a]\nc: &c [${'*b,'.repeat(9)}*b]\nd: [${'*c,'.repeat(9)}*c]\n`);
      const b = (await get(await kept([file(web!, `${stringify(web)}---\n${stringify({ apiVersion: 'v1', kind: 'List', items: [cart] })}`), bad, bomb]))).json();
      expect(b.count).toBe(2);
      expect(b.unread).toEqual([expect.stringMatching(/^redis isn't on this map, because it can't be read: /), expect.stringMatching(/^bomb isn't on this map/)]);
    });

    it('says which of its files each thing is in', async () => {
      const both = file(web!, `${stringify(web)}---\n${stringify(cart)}`);
      const b = (await get(await kept([both, file(nowhere(redis!)), file(inside('b', cart!))]))).json();
      const files = Object.fromEntries(b.things.filter((t: { item?: string }) => t.item).map((t: { id: string; item: string }) => [t.id, t.item]));
      expect(files).toEqual({ 'Deployment/web': 'apps/v1/Deployment/shop/web', 'Deployment/cart': 'apps/v1/Deployment/shop/web', 'Deployment/redis': 'apps/v1/Deployment//redis' });
      // It names more than there are files of.
      expect(b.things.length).toBeGreaterThan(3);
    });

    it('is of a collection there is', async () => {
      expect((await get('/v1/collections/nope/map')).statusCode).toBe(404);
      expect((await get('/v1/collections/..%2Fx/map')).statusCode).toBe(400);
    });
  });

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

  /* ---------------------------------------------------------------- tests on a command */

  it('checks a result, remembers what came of it, and fills in the variables', async () => {
    const env = (await post('/v1/environments', { name: 'dev', environment: { schema: 1, name: 'dev', values: { want: 'ok' } } })).json();
    const r = await post('/v1/run', {
      text: 'kubectl get pods', environment: env.id,
      tests: [{ of: 'output', op: 'contains', value: '{{want}}' }, { of: 'time', op: 'below', value: '5' }],
    });
    expect(r.statusCode).toBe(200);
    const tests = [
      { name: 'output contains ok', ok: true },
      { name: 'time in ms is below 5', ok: false, why: 'it is 12' },
      { name: 'exit code is 0', ok: true },
    ];
    expect(r.json().tests).toEqual(tests);
    const [summary] = (await get('/v1/runs')).json().runs;
    expect(summary.tests).toEqual({ passed: 2, failed: 1 });
    expect((await get(`/v1/runs/${summary.id}`)).json().tests).toEqual(tests);
  });

  it('answers with the value to keep, and stores what came of it but not the value', async () => {
    const tests = [{ of: 'output', op: 'set as', value: '{{out}}' }];
    const r = await post('/v1/run', { text: 'kubectl get pods', tests });
    expect(r.json().kept).toEqual({ out: r.json().stdout.trim() });
    const [summary] = (await get('/v1/runs')).json().runs;
    expect((await get(`/v1/runs/${summary.id}`)).json()).not.toHaveProperty('kept');
  });

  it('says what can be kept of an output, and why not', async () => {
    expect((await post('/v1/to-keep', { text: 'metadata:\n  name: web-1\n', offset: 20 })).json()).toEqual({ path: '.metadata.name', value: 'web-1', name: 'name' });
    expect((await post('/v1/to-keep', { text: 'web-1' })).json()).toEqual({ value: 'web-1' });
    const no = await post('/v1/to-keep', { text: '' });
    expect([no.statusCode, no.json()]).toEqual([400, { error: 'not-to-keep', reason: 'it is empty' }]);
    for (const bad of [{}, { text: 1 }, { text: 'a: 1', offset: 'x' }, { text: 'a: 1', offset: 0.5 }]) expect((await post('/v1/to-keep', bad)).json().error).toBe('bad-request');
  });

  it('says nothing about tests to a run that has none', async () => {
    expect((await post('/v1/run', { text: 'kubectl get pods' })).json()).not.toHaveProperty('tests');
    expect((await get('/v1/runs')).json().runs[0]).not.toHaveProperty('tests');
  });

  it('runs nothing when a test makes no sense', async () => {
    const r = await post('/v1/run', { text: 'kubectl get pods', tests: [{ of: 'json', op: 'exists' }] });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'bad-test', reason: 'test 1 needs a path, such as .status.phase' });
    expect(ran).toEqual([]);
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
    expect((await app.inject({ method: 'GET', url: '/v1/search?q=x', headers: { host: host() } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/v1/collections', headers: { host: host() }, payload: { name: 'x' } })).statusCode).toBe(401);
  });

  /* ---------------------------------------------------------------- out of the app and back */

  it('serves a collection file as a download, with the bytes that are on disk', async () => {
    const made = (await post('/v1/collections', { name: 'Runbook' })).json();
    const r = await app.inject({ method: 'GET', url: `/v1/collections/${made.id}/file`, headers: auth() });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe(await fs.readFile(path.join(dir(), made.id + COLLECTION_FILE_SUFFIX), 'utf8'));
    // The filename is the ID, which `isWorkspaceId` has already held to a character set with no
    // quote, no separator and no newline in it. A display name is none of those things.
    expect(r.headers['content-disposition']).toBe(`attachment; filename="${made.id as string}.yaml"`);
    expect(String(r.headers['content-type'])).toContain('yaml');
  });

  it('will not serve a file for an id that could name one elsewhere', async () => {
    for (const id of ['..%2f..%2fetc%2fpasswd', '..', '.hidden', 'nul']) {
      const r = await app.inject({ method: 'GET', url: `/v1/collections/${id}/file`, headers: auth() });
      expect([400, 404], id).toContain(r.statusCode);
    }
  });

  it('imports a collection file and lists it', async () => {
    const text = renderCollection(collection({ name: 'From a colleague' }));
    const r = await post('/v1/collections/import', { text });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ name: 'From a colleague', requests: 1, manifests: 0, rewritten: false });
    expect((await get('/v1/collections')).json().collections).toHaveLength(1);
  });

  it('round-trips a collection out of the app and back in', async () => {
    const made = (await post('/v1/collections', { name: 'Runbook' })).json();
    const out = await app.inject({ method: 'GET', url: `/v1/collections/${made.id}/file`, headers: auth() });
    const back = await post('/v1/collections/import', { text: out.body });
    expect(back.statusCode).toBe(201);
    const again = await app.inject({ method: 'GET', url: `/v1/collections/${back.json().id as string}/file`, headers: auth() });
    expect(again.body).toBe(out.body);
  });

  it('refuses an import that is not a collection this version reads, and keeps the directory as it was', async () => {
    for (const text of ['schema: 3\nname: x\nitems: []\n', '{[not yaml', 'schema: 1\nitems: []\n']) {
      const r = await post('/v1/collections/import', { text });
      expect([400, 422], text).toContain(r.statusCode);
    }
    expect((await get('/v1/collections')).json().collections).toEqual([]);
  });

  /*
   * The CODE and not only the status. The store refuses one of these ids anyway, so a route that
   * forgot to check still answered 400 and this test passed either way — but as `bad-request`,
   * which is the code a malformed body gets. The page offers the stem of the filename it was
   * handed and reads `bad-id` to know it should import again without one, so the code is the
   * contract and the status is not.
   */
  it('refuses an import whose id is not one this app would open, and says which refusal it is', async () => {
    const text = renderCollection(collection());
    for (const id of ['../../.ssh/id_rsa', '.hidden', 'a/b', 'nul', 'prod\n', 'COM1.yaml']) {
      const r = await post('/v1/collections/import', { text, id });
      expect([id, r.statusCode, r.json().error]).toEqual([id, 400, 'bad-id']);
    }
    expect((await get('/v1/collections')).json().collections).toEqual([]);
  });

  it('answers 409 rather than importing over a collection already stored under that id', async () => {
    const text = renderCollection(collection({ name: 'Mine' }));
    const first = await post('/v1/collections/import', { text, id: 'runbook-1a2b3c' });
    expect(first.statusCode).toBe(201);
    const again = await post('/v1/collections/import', { text: renderCollection(collection({ name: 'Theirs' })), id: 'runbook-1a2b3c' });
    expect(again.statusCode).toBe(409);
    expect(again.json().reason).toContain('runbook-1a2b3c');
    expect((await get('/v1/collections/runbook-1a2b3c')).json().collection.name).toBe('Mine');
  });

  /*
   * Fastify caps a body at a megabyte and answers 413 before any route runs, so a route taking a
   * whole collection file has to raise its own limit or a legal collection could be exported and
   * never imported again. The 413 that is left is the engine's own, with a reason in it.
   */
  it('takes a collection file bigger than Fastify’s default body limit', async () => {
    const big = collection({
      items: Array.from({ length: 40 }, (_, i) => ({
        type: 'request' as const, id: `r-${String(i)}`, name: `cmd ${String(i)}`, folder: '',
        text: `kubectl get pods -l k=${'v'.repeat(20_000)}`,
      })),
    });
    const text = renderCollection(big);
    expect(text.length).toBeGreaterThan(1024 * 1024 * 0.75);
    const r = await post('/v1/collections/import', { text });
    expect(r.statusCode).toBe(201);
    expect(r.json().requests).toBe(40);
  });

  /** On a new GKE cluster, all there is to ingest was 405 objects and 4.4 MB. It could not be saved. */
  it('holds as much as one ingest may bring, and takes it back from an export', async () => {
    const items = Array.from({ length: MAX_INGEST_CEILING }, (_, i) => ({
      ...manifestItem, id: `v1/ConfigMap/a/c${String(i)}`, name: `c${String(i)}`, text: `kind: ConfigMap\ndata:\n  a: ${'v'.repeat(5000)}\n`,
    }));
    const made = await post('/v1/collections', { collection: collection({ items }) });
    expect([made.statusCode, made.json().reason]).toEqual([201, undefined]);
    const back = (await get(`/v1/collections/${made.json().id as string}`)).json().collection;
    expect(back.items).toHaveLength(MAX_INGEST_CEILING);
    expect((await post('/v1/collections/import', { text: renderCollection(back) })).statusCode).toBe(201);
    // Megabytes of YAML, there and back.
  }, 60_000);

  it('says why a file too large for a collection was refused, rather than answering a bare 413', async () => {
    const r = await post('/v1/collections/import', { text: 'schema: 1\nname: Big\nitems: []\n' + '#'.repeat(MAX_COLLECTION_BYTES) });
    expect(r.statusCode).toBe(413);
    expect(r.json().reason).toContain('bytes');
  });

  /* ---------------------------------------------------------------- moving an item */

  it('moves an item between folders and reorders it, through one route', async () => {
    const made = (await post('/v1/collections', { collection: collection({
      items: [
        { type: 'request', id: 'r-1', name: 'one', folder: '', text: 'kubectl get pods' },
        { type: 'request', id: 'r-2', name: 'two', folder: '', text: 'kubectl get nodes' },
      ],
    }) })).json();
    const moved = await post(`/v1/collections/${made.id as string}/move`, {
      rev: made.rev, itemId: 'r-2', before: 'r-1',
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().reapplied).toBe(false);
    const after = (await get(`/v1/collections/${made.id as string}`)).json().collection;
    expect(after.items.map((i: { id: string }) => i.id)).toEqual(['r-2', 'r-1']);

    const filed = await post(`/v1/collections/${made.id as string}/move`, {
      rev: moved.json().rev, itemId: 'r-1', folder: 'Deep',
    });
    expect(filed.statusCode).toBe(200);
    // A folder with no other member goes to the end of the file, so the one that moved is the
    // only line a diff of this shows.
    const refiled = (await get(`/v1/collections/${made.id as string}`)).json().collection.items;
    expect(refiled.map((i: { id: string; folder: string }) => `${i.id}:${i.folder}`)).toEqual(['r-2:', 'r-1:Deep']);
  });

  /*
   * The 409 a drop must survive. Two windows on one engine: the other one saved first, so this
   * window's revision is stale. The drop LANDS and says the file had moved, because it is
   * described as "this item, before that one" and can be applied to whatever is on disk.
   */
  it('lands a move whose revision is stale, and says the file had changed', async () => {
    const made = (await post('/v1/collections', { collection: collection({
      items: [
        { type: 'request', id: 'r-1', name: 'one', folder: '', text: 'kubectl get pods' },
        { type: 'request', id: 'r-2', name: 'two', folder: '', text: 'kubectl get nodes' },
      ],
    }) })).json();
    const other = await app.inject({
      method: 'PUT', url: `/v1/collections/${made.id as string}`, headers: auth(),
      payload: { rev: made.rev, collection: collection({
        name: 'The other window renamed it',
        items: [
          { type: 'request', id: 'r-1', name: 'one', folder: '', text: 'kubectl get pods' },
          { type: 'request', id: 'r-2', name: 'two', folder: '', text: 'kubectl get nodes' },
        ],
      }) },
    });
    expect(other.statusCode).toBe(200);
    const moved = await post(`/v1/collections/${made.id as string}/move`, {
      rev: made.rev, itemId: 'r-2', before: 'r-1',
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().reapplied).toBe(true);
    const after = (await get(`/v1/collections/${made.id as string}`)).json().collection;
    expect(after.items.map((i: { id: string }) => i.id)).toEqual(['r-2', 'r-1']);
    expect(after.name).toBe('The other window renamed it');
  });

  it('refuses a move whose folder is not a label, rather than writing one a save would reject', async () => {
    const made = (await post('/v1/collections', { collection: collection() })).json();
    for (const folder of ['../x', '/abs', 42, 'a\\b']) {
      const r = await post(`/v1/collections/${made.id as string}/move`, {
        rev: made.rev, itemId: 'r-0001', folder,
      });
      expect(r.statusCode, JSON.stringify(folder)).toBe(400);
    }
  });

  it('answers 400 for a move naming an item id this app would not store', async () => {
    const made = (await post('/v1/collections', { collection: collection() })).json();
    for (const itemId of ['../x', '', 42, null, 'a\u0000b']) {
      const r = await post(`/v1/collections/${made.id as string}/move`, { rev: made.rev, itemId });
      expect(r.statusCode, JSON.stringify(itemId)).toBe(400);
    }
  });

  it('answers 404 for a move of an item that is not in the collection', async () => {
    const made = (await post('/v1/collections', { collection: collection() })).json();
    const r = await post(`/v1/collections/${made.id as string}/move`, { rev: made.rev, itemId: 'r-nope' });
    expect(r.statusCode).toBe(404);
  });

  /* ---------------------------------------------------------------- paging */

  it('answers one page of collections and says how many there are', async () => {
    for (let i = 0; i < 12; i++) await post('/v1/collections', { name: `Collection ${String(i)}` });
    const page = (await get('/v1/collections?offset=0&limit=5')).json();
    expect(page.collections).toHaveLength(5);
    expect(page).toMatchObject({ total: 12, offset: 0, limit: 5 });
    const next = (await get('/v1/collections?offset=5&limit=5')).json();
    expect(next.collections.map((c: { id: string }) => c.id))
      .not.toEqual(page.collections.map((c: { id: string }) => c.id));
  });

  it('clamps a page a caller asked too much of, and says what it used', async () => {
    await post('/v1/collections', { name: 'One' });
    expect((await get('/v1/collections?limit=10000')).json().limit).toBe(MAX_COLLECTIONS);
    for (const q of ['offset=-1', 'limit=abc', 'offset=1e9', 'limit=-3', 'offset=nope&limit=nope']) {
      const r = await get(`/v1/collections?${q}`);
      expect(r.statusCode, q).toBe(200);
      expect(r.json().limit, q).toBeGreaterThan(0);
    }
  });

  it('says where collections live, so the preferences window can show it', async () => {
    const bare = createService({
      tokenPath: path.join(tmp, 'token'),
      bindHost: '127.0.0.1',
      prefs: {
        read: () => ({ schema: 1, appearance: 'system', keep: 500, kubectl: {}, environment: null, target: null, ingestLimit: 'all', panels: { rail: 264, cluster: 55, bottom: 30, open: null }, wrapLogs: true, mapLegend: true, checkUpdates: false, suggestKeys: null }),
        write: () => undefined,
        locations: () => ({ dataDir: tmp, historyDir: path.join(tmp, 'runs'), binariesDir: tmp }),
      },
      workspace: { collections: createCollectionsFolder({ dir: tmp, own: dir(), home: tmp }), environmentsDir: envDir() },
    });
    await bare.listen({ host: '127.0.0.1', port: 0 });
    try {
      const r = await bare.inject({ method: 'GET', url: '/v1/storage', headers: auth(bare) });
      expect(r.json().collections).toEqual({ folder: dir(), chosen: false, collections: 0, canChoose: false });
      expect(r.json().environmentsDir).toBe(envDir());
    } finally {
      await bare.close();
    }
  });

  describe('with the collections in a folder that somebody chose', () => {
    let team: string;
    const use = (folder: unknown) => post('/v1/collections-folder', { folder });
    // Beside the data and not in it: the folder of the app itself is no choice.
    beforeEach(async () => { team = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-team-')); });
    afterEach(async () => { await fs.rm(team, { recursive: true, force: true }); });

    it('reads and writes there, until it is the app’s own again', async () => {
      const mine = (await post('/v1/collections', { name: 'Mine' })).json().id;
      expect((await get('/v1/collections')).json()).not.toHaveProperty('folder');
      expect((await use(team)).json()).toMatchObject({ folder: team, chosen: true, left: { folder: dir(), collections: 1 } });
      expect((await get('/v1/collections')).json()).toMatchObject({ folder: team, collections: [], unreadable: [] });
      const theirs = (await post('/v1/collections', { name: 'Theirs' })).json().id;
      expect(await fs.readdir(team)).toEqual([`${theirs}.yaml`]);
      expect((await get(`/v1/collections/${mine}`)).statusCode).toBe(404);
      expect((await post('/v1/collections-folder/copy', {})).json()).toEqual({ copied: 1 });
      expect((await get('/v1/collections')).json().collections.map((c: { name: string }) => c.name)).toEqual(['Mine', 'Theirs']);
      expect((await get('/v1/search?q=theirs')).json().collections).toHaveLength(1);
      expect((await use(null)).json()).toMatchObject({ folder: dir(), chosen: false });
      expect((await get('/v1/collections')).json().collections.map((c: { name: string }) => c.name)).toEqual(['Mine']);
    });

    it('says no with the reason, and to what makes no sense', async () => {
      for (const [folder, code, error, reason] of [
        ['team', 400, 'bad-folder', /whole path/], [path.join(team, 'gone'), 400, 'bad-folder', /no such folder/], [tmp, 400, 'bad-folder', /its own files/],
        [7, 400, 'bad-request', /folder/], [undefined, 400, 'bad-request', /folder/],
      ] as const) {
        const r = await use(folder);
        expect([r.statusCode, r.json().error], String(folder)).toEqual([code, error]);
        expect(r.json().reason, String(folder)).toMatch(reason);
      }
      expect((await post('/v1/collections-folder/choose', {})).statusCode).toBe(503);
    });

    it.skipIf(process.platform === 'win32')('says why when nothing can be saved in it', async () => {
      const { id, rev } = await use(team).then(() => post('/v1/collections', { name: 'Theirs' })).then((r) => r.json());
      await fs.chmod(team, 0o555);
      try {
        const put = await app.inject({ method: 'PUT', url: `/v1/collections/${id}`, headers: auth(), payload: { rev, collection: collection() } });
        for (const r of [await post('/v1/collections', { name: 'New' }), put]) {
          expect([r.statusCode, r.json()]).toEqual([500, { error: 'disk', reason: 'kubectlman is not allowed to change anything in this folder' }]);
        }
        expect((await get('/v1/collections')).json().collections).toHaveLength(1);
      } finally {
        await fs.chmod(team, 0o755);
      }
    });

    it('stops when it is gone, instead of starting over somewhere else', async () => {
      await use(team);
      const { id, rev } = (await post('/v1/collections', { name: 'Theirs' })).json();
      await fs.rm(team, { recursive: true });
      const gone = { error: 'no-folder', reason: expect.stringMatching(/not there any more/), folder: team };
      const put = await app.inject({ method: 'PUT', url: `/v1/collections/${id}`, headers: auth(), payload: { rev, collection: collection() } });
      for (const r of [await get('/v1/collections'), await get(`/v1/collections/${id}`), await get('/v1/search?q=x'), await post('/v1/collections', { name: 'New' }),
        await post('/v1/collections-folder/copy', {}), put]) {
        expect([r.statusCode, r.json()]).toEqual([503, gone]);
      }
      expect(await fs.stat(team).catch(() => 'gone')).toBe('gone');
      expect((await get('/v1/environments')).statusCode).toBe(200);
    });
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

  /** The command after one that was to say which pod: not one of the same name from before, or from elsewhere. */
  it('does not use the value of the environment for one that did not come out of a result', async () => {
    await post('/v1/environments', { name: 'prod' });
    const [env] = (await get('/v1/environments')).json().environments;
    await app.inject({
      method: 'PUT', url: `/v1/environments/${env.id}`, headers: auth(),
      payload: { rev: env.rev, environment: { schema: 1, name: 'prod', values: { pod: 'web-9' } } },
    });
    const r = await post('/v1/run', { text: 'kubectl get pod {{pod}}', targetId: 'prod', environment: env.id, vars: { pod: null } });
    expect([r.statusCode, r.json().error, r.json().names]).toEqual([400, 'unfilled', ['pod']]);
    expect(ran).toEqual([]);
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

/* ------------------------------------------------------------------ out of the app and back */

/**
 * Export and import, which are the two halves of sending a collection to somebody.
 *
 * The asymmetry here is deliberate and is the whole design: an EXPORT hands over the bytes on
 * disk, so what a colleague receives is byte for byte the file in your repository; an IMPORT
 * writes what this app's own renderer produces from what the parser read, so no field this module
 * did not ask for ever lands in the collection directory. Round-tripping a file this app wrote is
 * therefore lossless, and round-tripping a hand-written one normalises it and says so.
 */
describe('exporting a collection', () => {
  it('hands over the bytes on disk, not a re-serialisation of them', async () => {
    const { id } = await createCollection(dir(), collection({ items: [manifestItem] }));
    const onDisk = await fs.readFile(path.join(dir(), id + COLLECTION_FILE_SUFFIX), 'utf8');
    const out = await readCollectionBytes(dir(), id);
    expect(out.bytes).toBe(onDisk);
    expect(out.rev).toBe((await readCollection(dir(), id)).rev);
  });

  /*
   * A hand-edited file goes out as it was hand-edited, comments included. This is the property
   * the YAML choice was made for: the file is the artefact, and an export that rewrote it would
   * hand somebody a file that no longer matches the one they can see in git.
   */
  it('keeps a comment somebody added by hand, because the file is the artefact', async () => {
    const { id } = await createCollection(dir(), collection());
    const file = path.join(dir(), id + COLLECTION_FILE_SUFFIX);
    const edited = (await fs.readFile(file, 'utf8')).replace('items:', '# why these commands\nitems:');
    await fs.writeFile(file, edited);
    expect((await readCollectionBytes(dir(), id)).bytes).toContain('# why these commands');
  });

  it('refuses to hand over a file this app cannot read, rather than exporting a broken one', async () => {
    await fs.mkdir(dir(), { recursive: true });
    await fs.writeFile(path.join(dir(), 'broken' + COLLECTION_FILE_SUFFIX), 'schema: 9\nname: x\n');
    await expect(readCollectionBytes(dir(), 'broken')).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('will not read a path out of the directory', async () => {
    await expect(readCollectionBytes(dir(), '../../.ssh/id_rsa')).rejects.toMatchObject({ kind: 'bad-id' });
  });
});

describe('importing a collection', () => {
  const bytesOf = (over: Partial<Collection> = {}): string => renderCollection(collection(over));

  it('lands a file a colleague sent as a collection of its own', async () => {
    const got = await importCollection(dir(), bytesOf({ name: 'From a colleague' }));
    expect(got.id.startsWith('from-a-colleague-')).toBe(true);
    expect((await readCollection(dir(), got.id)).collection.name).toBe('From a colleague');
    expect(got).toMatchObject({ requests: 1, manifests: 0, rewritten: false });
  });

  it('round-trips what this app wrote, byte for byte', async () => {
    const { id } = await createCollection(dir(), collection({ items: [collection().items[0]!, manifestItem] }));
    const exported = (await readCollectionBytes(dir(), id)).bytes;
    const back = await importCollection(dir(), exported);
    expect((await readCollectionBytes(dir(), back.id)).bytes).toBe(exported);
    expect(back.rewritten).toBe(false);
  });

  /*
   * The import path is the one place a document this app did not write becomes a file in the
   * collection directory, so it says when it did not keep the file as it stood. A comment, a
   * field a newer version added inside schema 1, a different key order: all of it is gone, and
   * `rewritten` is what lets the page say so instead of the user finding out later.
   */
  it('says when it rewrote the file rather than keeping it as it stood', async () => {
    const hand = 'schema: 1\nname: By hand\nitems:\n  - name: pods\n    text: kubectl get pods\n    colour: blue\n';
    const got = await importCollection(dir(), hand);
    expect(got.rewritten).toBe(true);
    const back = await readCollectionBytes(dir(), got.id);
    expect(back.bytes).not.toContain('colour');
    expect((await readCollection(dir(), got.id)).collection.items[0]).toMatchObject({ type: 'request', name: 'pods' });
  });

  it('refuses a schema it does not read, because somebody’s saved work has no safe default', async () => {
    await expect(importCollection(dir(), 'schema: 3\nname: Newer\nitems: []\n'))
      .rejects.toMatchObject({ kind: 'invalid' });
    await expect(importCollection(dir(), 'name: No schema\nitems: []\n'))
      .rejects.toMatchObject({ kind: 'foreign', message: expect.stringMatching(/no "schema: 1"/) });
    expect(await fs.readdir(dir()).catch(() => [])).toEqual([]);
  });

  it('refuses a file that is not YAML, without quoting the file back', async () => {
    await expect(importCollection(dir(), 'schema: 1\n{[not yaml')).rejects.toMatchObject({ kind: 'invalid', message: expect.not.stringMatching(/\[not/) });
    await expect(importCollection(dir(), '{[not yaml')).rejects.not.toThrow(/not yaml/);
  });

  it('refuses a file larger than one collection may be, before parsing it', async () => {
    const huge = 'schema: 1\nname: Big\nitems: []\n' + '#'.repeat(MAX_COLLECTION_BYTES);
    await expect(importCollection(dir(), huge)).rejects.toMatchObject({ kind: 'too-large' });
  });

  /*
   * An id in a file somebody sent is a filename, and this is the one path that takes one from
   * outside. Every refusal `isWorkspaceId` makes is a refusal here, and the file is not written.
   */
  it('will not take a path for an id, whatever the file says', async () => {
    for (const id of ['../../.ssh/id_rsa', '..', '.hidden', 'a/b', 'a\\b', 'nul', 'prod\n']) {
      await expect(importCollection(dir(), bytesOf(), { id }), id).rejects.toMatchObject({ kind: 'bad-id' });
    }
    expect(await fs.readdir(dir()).catch(() => [])).toEqual([]);
  });

  it('keeps the id the file was exported under when that id is free', async () => {
    const got = await importCollection(dir(), bytesOf(), { id: 'incident-runbook-1a2b3c' });
    expect(got.id).toBe('incident-runbook-1a2b3c');
  });

  /*
   * The outcome that must not happen. Re-importing a file you already have is the normal mistake,
   * and overwriting the collection already stored under that id is the one unrecoverable answer:
   * the refusal names the id, and the page's way forward is to import without one.
   */
  it('refuses to overwrite the collection already stored under that id', async () => {
    const first = await importCollection(dir(), bytesOf({ name: 'Mine' }), { id: 'runbook-1a2b3c' });
    await expect(importCollection(dir(), bytesOf({ name: 'Theirs' }), { id: 'runbook-1a2b3c' }))
      .rejects.toMatchObject({ kind: 'conflict' });
    expect((await readCollection(dir(), first.id)).collection.name).toBe('Mine');
    const copy = await importCollection(dir(), bytesOf({ name: 'Theirs' }));
    expect(copy.id).not.toBe(first.id);
    expect((await listCollections(dir())).entries).toHaveLength(2);
  });

  it('writes nothing at all when the file is refused', async () => {
    for (const bad of ['schema: 3\nname: x\nitems: []\n', '{[', 'schema: 1\nitems: []\n']) {
      await expect(importCollection(dir(), bad)).rejects.toThrow();
    }
    expect(await fs.readdir(dir()).catch(() => [])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ moving an item */

/**
 * A move is a DESCRIBED operation, not a replacement of the file's contents, and that is what
 * makes it safe against a second writer. `writeCollection` must refuse a stale revision, because
 * it is handed a whole document and cannot tell which part of it the caller meant; `moveItem` is
 * handed an item id and an anchor, so it can be applied to whatever is on disk at the moment of
 * the write without losing anybody's edit. It therefore never answers conflict: it reports
 * whether the file had changed under the caller, and the move lands either way.
 */
describe('moving an item inside a collection', () => {
  const three = (): Collection => collection({
    items: [
      { type: 'request', id: 'r-1', name: 'one', folder: '', text: 'kubectl get pods' },
      { type: 'request', id: 'r-2', name: 'two', folder: '', text: 'kubectl get nodes' },
      { type: 'request', id: 'r-3', name: 'three', folder: 'Deep', text: 'kubectl get svc' },
    ],
  });
  const order = async (id: string): Promise<string[]> =>
    (await readCollection(dir(), id)).collection.items.map((i) => `${i.id}:${i.folder}`);

  it('reorders within a folder, anchored to the item it was dropped before', async () => {
    const { id, rev } = await createCollection(dir(), three());
    await moveItem(dir(), id, rev, { itemId: 'r-2', before: 'r-1' });
    expect(await order(id)).toEqual(['r-2:', 'r-1:', 'r-3:Deep']);
  });

  it('moves an item into another folder and keeps the file grouped by folder', async () => {
    const { id, rev } = await createCollection(dir(), three());
    await moveItem(dir(), id, rev, { itemId: 'r-1', folder: 'Deep' });
    expect(await order(id)).toEqual(['r-2:', 'r-3:Deep', 'r-1:Deep']);
  });

  it('moves an item out to the top of the collection', async () => {
    const { id, rev } = await createCollection(dir(), three());
    await moveItem(dir(), id, rev, { itemId: 'r-3', folder: '' });
    expect(await order(id)).toEqual(['r-1:', 'r-2:', 'r-3:']);
  });

  it('refuses a folder that is not a label, so a move cannot write one a save would reject', async () => {
    const { id, rev } = await createCollection(dir(), three());
    for (const folder of ['../x', '/abs', 'a\\b', 'a//b', 'x'.repeat(300), 'a/b/c/d/e']) {
      await expect(moveItem(dir(), id, rev, { itemId: 'r-1', folder }), folder)
        .rejects.toMatchObject({ kind: 'invalid' });
    }
    expect(await order(id)).toEqual(['r-1:', 'r-2:', 'r-3:Deep']);
  });

  it('says so rather than inventing an item that is not in the file', async () => {
    const { id, rev } = await createCollection(dir(), three());
    await expect(moveItem(dir(), id, rev, { itemId: 'r-9' })).rejects.toMatchObject({ kind: 'not-found' });
  });

  /*
   * Two windows on one engine, which is the normal case. The second window's drop is applied to
   * the file as it now stands instead of being refused, and it is told that the file had moved
   * so it can re-read and say so. A drop that silently lost is the outcome this prevents.
   */
  it('lands against the file as it now stands when another writer got there first', async () => {
    const { id, rev } = await createCollection(dir(), three());
    const renamed = { ...three(), name: 'Renamed by the other window' };
    await writeCollection(dir(), id, renamed, rev);
    const got = await moveItem(dir(), id, rev, { itemId: 'r-2', before: 'r-1' });
    expect(got.reapplied).toBe(true);
    expect(await order(id)).toEqual(['r-2:', 'r-1:', 'r-3:Deep']);
    // And the other window's edit is still there: the move did not replace the document.
    expect((await readCollection(dir(), id)).collection.name).toBe('Renamed by the other window');
  });

  it('puts the item at the end of its folder when the anchor it was dropped before is gone', async () => {
    const { id, rev } = await createCollection(dir(), three());
    const without = { ...three(), items: three().items.filter((i) => i.id !== 'r-1') };
    await writeCollection(dir(), id, without, rev);
    const got = await moveItem(dir(), id, rev, { itemId: 'r-3', folder: '', before: 'r-1' });
    expect(got.reapplied).toBe(true);
    expect(await order(id)).toEqual(['r-2:', 'r-3:']);
  });

  it('writes by rename like every other write, leaving no temp file behind', async () => {
    const { id, rev } = await createCollection(dir(), three());
    await moveItem(dir(), id, rev, { itemId: 'r-2', before: 'r-1' });
    expect((await fs.readdir(dir())).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

/* ------------------------------------------------------------------ paging the listing */

/**
 * Where the cost is.
 *
 * A listing has to PARSE each file to say its name and what is in it, so the expensive half is the
 * listing and not the drawing: paging what a sidebar draws out of a listing that already read a
 * thousand files would save nothing at all. So the page is taken in the listing, and the order it
 * pages in comes from the filenames, which `readdir` gives for free.
 */
describe('listing a page of collections', () => {
  const many = async (n: number): Promise<void> => {
    await fs.mkdir(dir(), { recursive: true });
    for (let i = 0; i < n; i++) {
      await fs.writeFile(
        path.join(dir(), `c${String(i).padStart(4, '0')}${COLLECTION_FILE_SUFFIX}`),
        renderCollection(collection({ name: `Collection ${String(i)}` })),
      );
    }
  };

  it('answers one page and says how many files there are in all', async () => {
    await many(130);
    const page = await listCollections(dir(), { offset: 0, limit: 50 });
    expect(page.entries).toHaveLength(50);
    expect(page).toMatchObject({ total: 130, offset: 0, limit: 50 });
    expect(page.entries[0]!.name).toBe('Collection 0');
  });

  it('reads only the files on the page, which is the whole point of paging here', async () => {
    await many(130);
    // A file that cannot be parsed is invisible to a listing that did not read it, and shows up
    // as a skipped entry in the page that does. That is what proves the read was bounded.
    await fs.writeFile(path.join(dir(), `c0100${COLLECTION_FILE_SUFFIX}`), '{[not yaml');
    expect((await listCollections(dir(), { offset: 0, limit: 50 })).entries).toHaveLength(50);
    const later = await listCollections(dir(), { offset: 100, limit: 50 });
    expect(later.entries).toHaveLength(29);
    expect(later.total).toBe(130);
  });

  it('pages without repeating or skipping an entry', async () => {
    await many(25);
    const first = await listCollections(dir(), { offset: 0, limit: 10 });
    const second = await listCollections(dir(), { offset: 10, limit: 10 });
    const third = await listCollections(dir(), { offset: 20, limit: 10 });
    const ids = [...first.entries, ...second.entries, ...third.entries].map((c) => c.id);
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);
  });

  it('holds one page to the ceiling, however much a caller asks for', async () => {
    await many(5);
    expect((await listCollections(dir(), { offset: 0, limit: 10_000 })).limit).toBe(MAX_COLLECTIONS);
    expect((await listCollections(dir(), { offset: 0, limit: 0 })).limit).toBe(1);
    expect((await listCollections(dir(), { offset: -5, limit: 10 })).offset).toBe(0);
  });

  /*
   * Creating or importing a collection while any page but the first is on screen puts it where
   * the rail is not looking, so a listing can be asked for the page that HOLDS an id. It costs
   * nothing: the ids are the ones `readdir` already returned, so finding the index parses no
   * files.
   */
  it('answers the page holding a named id, whichever page was asked for', async () => {
    await many(130);
    const ids = (await listCollections(dir(), { offset: 0, limit: MAX_COLLECTIONS })).entries.map((c) => c.id);
    const wanted = ids[77]!;
    const page = await listCollections(dir(), { offset: 0, limit: 20, around: wanted });
    expect(page.offset).toBe(60);
    expect(page.entries.map((c) => c.id)).toContain(wanted);
    // An id that is not in the directory leaves the offset the caller asked for, rather than
    // silently showing them page one.
    const miss = await listCollections(dir(), { offset: 40, limit: 20, around: 'not-here' });
    expect(miss.offset).toBe(40);
  });

  it('answers an empty page past the end rather than the last one again', async () => {
    await many(5);
    const past = await listCollections(dir(), { offset: 99, limit: 10 });
    expect(past.entries).toEqual([]);
    expect(past.total).toBe(5);
  });

  it('pages environments the same way', async () => {
    for (let i = 0; i < 12; i++) {
      await createEnvironment(envDir(), { schema: 1, name: `env ${String(i)}`, values: {} });
    }
    const page = await listEnvironments(envDir(), { offset: 0, limit: 5 });
    expect(page.entries).toHaveLength(5);
    expect(page.total).toBe(12);
  });
});
