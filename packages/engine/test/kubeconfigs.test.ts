import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKubeconfigs, KUBECONFIGS_FILE, type Kubeconfigs } from '../src/kubeconfigs.js';

let dir: string;
let usual: string;
let k: Kubeconfigs;

/** A kubeconfig whose one context, user and cluster are all called `name`, as tools that write them do. */
const config = (name: string, server: string, exec?: string): string => JSON.stringify({
  apiVersion: 'v1', kind: 'Config', 'current-context': name,
  clusters: [{ name, cluster: { server } }],
  contexts: [{ name, context: { cluster: name, user: name } }],
  users: [{ name, user: exec === undefined ? { token: `secret-of-${server}` } : { exec: { command: exec } } }],
});
const write = async (name: string, text: string): Promise<string> => {
  const file = path.join(dir, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  return file;
};
const make = (over = {}): Kubeconfigs => createKubeconfigs({ dir: path.join(dir, 'data'), usual: [usual], home: dir, ...over });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubeconfigs-'));
  usual = await write('usual', config('admin', 'https://usual:6443'));
  k = make();
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('a kubeconfig somebody added', () => {
  it('puts its clusters beside the usual ones, each under an id of its own', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    const b = await write('b/a.conf', config('admin', 'https://b:6443'));
    expect(await k.add(a)).toEqual({ file: a, clusters: 1 });
    await k.add(b);
    const { targets, current } = await k.report();
    expect(targets.map((t) => [t.context, t.server])).toEqual([['admin', 'https://usual:6443'], ['admin', 'https://a:6443'], ['admin', 'https://b:6443']]);
    expect(new Set(targets.map((t) => t.id)).size).toBe(3);
    // What the usual ones are called is in saved preferences and in History, so that stays.
    expect([targets[0]!.id, current]).toEqual(['admin', 'admin']);
    expect((await make().report()).targets.map((t) => t.id)).toEqual(targets.map((t) => t.id));
  });

  it('is read alone, so nobody signs in to one cluster with the token of another', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    await k.add(a);
    const [first, added] = (await k.report()).targets;
    expect(await k.pathsFor(first!)).toEqual([usual]);
    expect(await k.pathsFor(added!)).toEqual([a]);
  });

  it('is never swapped for the usual one: not when it is gone, and not when it is taken out', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    await k.add(a);
    const added = (await k.report()).targets[1]!;
    await fs.rm(a);
    const gone = await k.report();
    expect(gone.targets.map((t) => t.id)).toEqual(['admin']);
    expect(gone.fileErrors).toEqual([{ file: a, reason: 'there is no such file any more' }]);
    expect(await k.pathsFor(added)).toEqual([a]);
    expect(await k.remove(a)).toBe(true);
    await expect(k.pathsFor(added)).rejects.toMatchObject({ message: expect.stringMatching(/no longer/), statusCode: 404 });
    expect(await k.remove(a)).toBe(false);
  });

  it('is read again each time, so a new version of it works at once', async () => {
    const a = await write('a.conf', config('old', 'https://a:6443'));
    await k.add(a);
    await write('a.conf', config('new', 'https://a2:6443'));
    expect((await k.report()).targets.at(-1)).toMatchObject({ context: 'new', server: 'https://a2:6443' });
  });

  it('is remembered by its path, with nothing out of it', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    await k.add(a);
    const file = path.join(dir, 'data', KUBECONFIGS_FILE);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ schema: 1, files: [a] });
    expect(JSON.stringify([await k.report(), await k.list()])).not.toContain('secret-of');
    if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('can be named from the home folder, and once', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    expect(await k.add('  ~/a.conf ')).toEqual({ file: a, clusters: 1 });
    expect(await k.add(a)).toEqual({ refused: expect.stringMatching(/already/) });
    expect(await k.add(usual)).toEqual({ refused: expect.stringMatching(/already/) });
    expect((await k.list()).added).toHaveLength(1);
  });

  it('is refused with the reason when it is not one', async () => {
    await write('notes.txt', 'just: text');
    await write('broken', 'a: [1');
    await write('helper.conf', config('x', 'https://x:6443', './helper'));
    await fs.mkdir(path.join(dir, 'folder'));
    for (const [file, why] of [
      ['a.conf', /whole path/], ['~/none.conf', /no such file/], ['~/folder', /not a file/], ['~/notes.txt', /no cluster in it/],
      ['~/broken', /malformed YAML/], ['~/helper.conf', /relative path/], ['', /whole path/],
    ] as const) expect([file, await k.add(file)]).toEqual([file, { refused: expect.stringMatching(why) }]);
    expect((await k.list()).added).toEqual([]);
  });

  it('says which program its clusters sign in with, by the id they have here', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443', 'konvoy-async-plugin'));
    await k.add(a);
    const { targets, credentialPlugins } = await k.report();
    expect(credentialPlugins).toEqual([{ context: targets[1]!.id, command: 'konvoy-async-plugin', interactive: false }]);
  });

  it('lists what is read, with what is wrong with it', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    await k.add(a);
    expect(await k.list()).toEqual({ usual: [{ file: usual, clusters: 1 }], added: [{ file: a, clusters: 1 }], canChoose: false });
    await fs.rm(a);
    await fs.rm(usual);
    expect(await k.list()).toEqual({
      usual: [{ file: usual, clusters: 0, problem: 'there is no such file' }],
      added: [{ file: a, clusters: 0, problem: 'there is no such file any more' }], canChoose: false,
    });
  });

  it('ignores what a hand-edited list cannot mean', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    await write(`data/${KUBECONFIGS_FILE}`, JSON.stringify({ schema: 1, files: ['relative', 7, a, a] }));
    expect((await k.list()).added.map((f) => f.file)).toEqual([a]);
    await write(`data/${KUBECONFIGS_FILE}`, 'nonsense');
    expect((await k.list()).added).toEqual([]);
  });

  it('can be picked in a dialog where there is one, one dialog at a time', async () => {
    const a = await write('a.conf', config('admin', 'https://a:6443'));
    let answer!: (file: string | undefined) => void;
    let asked = 0;
    const chooser = make({ choose: () => { asked += 1; return new Promise<string | undefined>((ok) => { answer = ok; }); } });
    expect((await chooser.list()).canChoose).toBe(true);
    const [one, two] = [chooser.choose!(), chooser.choose!()];
    answer(a);
    expect([await one, await two, asked]).toEqual([{ file: a, clusters: 1 }, { file: a, clusters: 1 }, 1]);
    const cancelled = chooser.choose!();
    answer(undefined);
    expect(await cancelled).toEqual({ cancelled: true });
    expect(k.choose).toBeUndefined();
  });
});
