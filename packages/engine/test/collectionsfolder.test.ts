import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTIONS_FOLDER_FILE, createCollectionsFolder, type CollectionsFolder } from '../src/collectionsfolder.js';
import { renderCollection } from '../src/workspace.js';

let home: string;
let data: string;
let own: string;
let team: string;
let c: CollectionsFolder;

const make = (over = {}): CollectionsFolder => createCollectionsFolder({ dir: data, own, home, ...over });
const named = (name: string): string => renderCollection({ schema: 1, name, items: [] });
const put = async (folder: string, file: string, text: string): Promise<void> => {
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, file), text);
};
const there = (file: string): Promise<boolean> => fs.stat(file).then(() => true, () => false);

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'collections-folder-'));
  data = path.join(home, 'data');
  own = path.join(data, 'collections');
  team = path.join(home, 'git', 'team');
  await put(team, 'smoke-1.yaml', named('Smoke'));
  await fs.mkdir(data);
  c = make();
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

describe('the folder of the collections', () => {
  it('is the app’s own until somebody chooses one', async () => {
    expect(await c.find()).toEqual({ dir: own, chosen: false });
    expect(await c.status()).toEqual({ folder: own, chosen: false, collections: 0, canChoose: false });
  });

  it('is the one somebody chose, also after a restart', async () => {
    expect(await c.use('~/git/team/')).toBeUndefined();
    for (const one of [c, make()]) expect(await one.find()).toEqual({ dir: team, chosen: true });
    expect(await c.status()).toEqual({ folder: team, chosen: true, collections: 1, canChoose: false });
  });

  it('has to be one that is there, and that is only for collections', async () => {
    await put(home, 'notes.txt', 'x');
    await put(path.join(home, 'k8s'), 'deploy.yaml', 'apiVersion: apps/v1\nkind: Deployment\nspec:\n  schema: 1\n');
    await put(path.join(home, 'chart'), 'web.yaml', '{{ if .Values.web }}\nkind: Pod\n{{ end }}\n');
    await fs.mkdir(path.join(data, 'environments'));
    const no: [string, RegExp][] = [
      ['', /whole path/], ['git/team', /whole path/], ['~/nothing', /no such folder/], ['~/notes.txt', /not a folder/],
      [data, /its own files/], [path.join(data, 'environments'), /its own files/], ['~', /its own files/], [path.parse(home).root, /its own files/],
      ['~/k8s', /other YAML files in it, like deploy\.yaml/], ['~/chart', /other YAML files in it, like web\.yaml/],
    ];
    for (const [typed, why] of no) expect((await c.use(typed))?.refused, typed).toMatch(why);
    expect(await c.find()).toEqual({ dir: own, chosen: false });
  });

  it.skipIf(process.platform === 'win32')('is not one with another name for where the app keeps its own files', async () => {
    await fs.symlink(data, path.join(home, 'link'));
    expect((await c.use('~/link'))?.refused).toMatch(/its own files/);
  });

  it('can have a collection in it that cannot be read now', async () => {
    await put(team, 'checks-1.yaml', `<<<<<<< HEAD\n${named('Ours')}=======\n${named('Theirs')}>>>>>>> origin/main\n`);
    expect(await c.use(team)).toBeUndefined();
    expect((await c.find()).dir).toBe(team);
  });

  it('stays the one that was chosen when it is gone, and is not made again', async () => {
    await c.use(team);
    await fs.rename(team, `${team}-moved`);
    // The path has the name of whoever this is in it, so it is not in words an assistant may get.
    await expect(c.find()).rejects.toMatchObject({ kind: 'no-folder', folder: team, message: expect.not.stringContaining(home) });
    expect(await c.status()).toMatchObject({ folder: team, chosen: true, collections: 0, problem: expect.stringMatching(/not there any more/) });
    expect(await there(team)).toBe(false);
    await fs.rename(`${team}-moved`, team);
    expect(await c.find()).toEqual({ dir: team, chosen: true });
  });

  it('is the app’s own again when somebody says so', async () => {
    for (const back of [undefined, own]) {
      await c.use(team);
      await fs.mkdir(own, { recursive: true });
      expect(await c.use(back)).toBeUndefined();
      expect(await c.find()).toEqual({ dir: own, chosen: false });
    }
  });

  it('gets what was in the app’s own folder when somebody asks, and nothing in it is overwritten', async () => {
    const mine = `# by hand\n${named('Mine')}`;
    await put(own, 'mine-1.yaml', mine);
    await put(own, 'smoke-1.yaml', named('My smoke'));
    await put(own, 'broken-1.yaml', 'schema: 1\nname: [');
    expect((await c.status()).left).toBeUndefined();
    await c.use(team);
    // Smoke is in there already, and what can't be read is nothing to give to somebody.
    expect((await c.status()).left).toEqual({ folder: own, collections: 1 });
    expect(await c.copy()).toBe(1);
    expect(await fs.readFile(path.join(team, 'mine-1.yaml'), 'utf8')).toBe(mine);
    expect(await fs.readFile(path.join(team, 'smoke-1.yaml'), 'utf8')).toBe(named('Smoke'));
    expect((await fs.readdir(team)).sort()).toEqual(['mine-1.yaml', 'smoke-1.yaml']);
    expect((await fs.readdir(own)).sort()).toEqual(['broken-1.yaml', 'mine-1.yaml', 'smoke-1.yaml']);
    expect((await c.status()).left).toBeUndefined();
    expect(await c.copy()).toBe(0);
  });

  it('says that it does not know which one it was, instead of showing the wrong one', async () => {
    for (const text of ['{', '{"schema":1}', '{"schema":1,"folder":"team"}', 'null']) {
      await put(data, COLLECTIONS_FOLDER_FILE, text);
      await expect(c.find(), text).rejects.toMatchObject({ kind: 'no-folder', message: expect.stringMatching(/choose it again/) });
      expect((await c.status()).problem, text).toMatch(/choose it again/);
    }
    expect(await c.use(team)).toBeUndefined();
    expect((await c.find()).dir).toBe(team);
  });

  it('is picked in a dialog, one at a time', async () => {
    expect(c.choose).toBeUndefined();
    const answers: ((picked?: string) => void)[] = [];
    c = make({ choose: () => new Promise((done) => { answers.push(done); }) });
    expect((await c.status()).canChoose).toBe(true);
    const twice = [c.choose!(), c.choose!()];
    answers[0]!(team);
    expect(await Promise.all(twice)).toEqual([undefined, undefined]);
    expect(answers).toHaveLength(1);
    expect((await c.find()).dir).toBe(team);
    const closed = c.choose!();
    answers[1]!();
    expect(await closed).toEqual({ cancelled: true });
    expect((await c.find()).dir).toBe(team);
  });
});
