import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
let team: string;
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const TEAM = '~/git/runbooks/collections';
const file = (name: string, ...items: [string, string][]): string => JSON.stringify({
  schema: 1, name, items: items.map(([called, text]) => ({ type: 'request', id: `${called}-1`, name: called, text })),
});
/** Two collections of somebody's own, and a folder of a team with one in it. */
async function open(data: Record<string, string> = {}, shown = ['Mine', 'Notes']): Promise<void> {
  w = await launch({ data: { 'collections/mine-1.yaml': file('Mine', ['my pods', 'kubectl get pods']), 'collections/notes-1.yaml': file('Notes'), ...data } });
  await w.page.route('**/v1/releases', (r) => r.fulfill({ status: 502, json: { reason: 'not in a test' } }));
  team = path.join(w.dir, 'git', 'runbooks', 'collections');
  fs.mkdirSync(team, { recursive: true });
  fs.writeFileSync(path.join(team, 'smoke-1.yaml'), file('Smoke', ['nodes', 'kubectl get nodes']));
  await expect.poll(names).toEqual(shown);
}
const names = (): Promise<string[]> => w.page.$$eval('#collectionTree .collname', (n) => n.map((x) => (x as HTMLInputElement).value));
const look = (): Promise<void> => w.page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
async function storage(): Promise<void> {
  await w.page.click('#openPrefs');
  await w.page.click('[data-ptab=storage]');
  await w.sees('#prefCollections', /collection/);
}
async function use(folder: string): Promise<void> {
  await w.page.fill('#collectionsFolder', folder);
  await w.page.click('#useFolder');
}
async function useTeam(): Promise<void> {
  await storage();
  await use(TEAM);
  await w.sees('#prefCollections', /runbooks.collections/);
}
const press = (button: string): Promise<void> => w.page.click(`#prefCollections button:text-is("${button}")`);

describe.skipIf(!can)('a folder of your own for collections', PAGE, () => {
  it('is where they are read from and saved to, until you stop using it', async () => {
    await open();
    expect(await w.page.isVisible('#collectionFolder')).toBe(false);
    await storage();
    await w.sees('#prefCollections', /kubectlman’s own folder.*data.collections.*2 collections/s);
    await use(TEAM);
    await w.sees('#prefCollections', /runbooks.collections.*1 collection(?!s)/s);
    expect(await w.page.inputValue('#collectionsFolder')).toBe('');
    await w.page.click('#prefsClose');
    expect(await names()).toEqual(['Smoke']);
    expect(await w.page.textContent('#collectionFolder')).toBe(path.join('runbooks', 'collections'));
    expect(await w.page.getAttribute('#collectionFolder', 'title')).toContain(team);

    await w.page.click('#newCollection');
    await expect.poll(() => fs.readdirSync(team).length).toBe(2);
    expect(fs.readdirSync(w.dataFile('collections'))).toHaveLength(2);

    // What says where they are is also the way to put them somewhere else.
    await w.page.click('#collectionFolder');
    expect(await w.page.isVisible('#collectionsFolder')).toBe(true);
    await press('Stop using it');
    await expect.poll(names).toEqual(['Mine', 'Notes']);
    expect(fs.readdirSync(team)).toHaveLength(2);
    await w.page.click('#prefsClose');
    expect(await w.page.isVisible('#collectionFolder')).toBe(false);
  });

  it('gets the ones you had when you say so, and a command that is open still knows where it was saved', async () => {
    await open();
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('#collectionTree >> text=my pods');
    await useTeam();
    await w.sees('#prefCollections', /2 collections are still in kubectlman’s own folder/);
    await press('Copy them here');
    await expect.poll(names).toEqual(['Mine', 'Notes', 'Smoke']);
    await expect.poll(() => w.page.textContent('#prefCollections')).not.toMatch(/still in/);
    expect(fs.readdirSync(w.dataFile('collections'))).toHaveLength(2);
    await w.page.click('#prefsClose');
    await w.type('kubectl get pods -A');
    await w.page.click('#saveRequest');
    await expect.poll(() => fs.readFileSync(path.join(team, 'mine-1.yaml'), 'utf8')).toMatch(/get pods -A/);
    expect(fs.readFileSync(w.dataFile('collections/mine-1.yaml'), 'utf8')).not.toMatch(/get pods -A/);
  });

  it('starts at the first page, with what a file says over there', async () => {
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`n${String(i).padStart(2, '0')}-1.yaml`, file(`Number ${i}`, ['pods', 'kubectl get pods'])]));
    await open(Object.fromEntries(Object.entries(many).map(([name, text]) => [`collections/${name}`, text])), Array.from({ length: 50 }, (_, i) => (i === 0 ? 'Mine' : `Number ${i - 1}`)));
    await w.page.click('.collhead >> nth=1 >> .icon >> nth=0');
    await w.sees('#collectionTree', /pods/);
    await w.page.click('#collectionNext');
    await expect.poll(async () => (await names())[0]).toBe('Number 49');
    for (const [name, text] of Object.entries(many)) fs.writeFileSync(path.join(team, name), text.replaceAll('pods', 'services'));
    await useTeam();
    await w.page.click('#prefsClose');
    expect((await names())[0]).toBe('Number 0');
    expect(await w.page.textContent('#collectionTree')).not.toMatch(/pods|services/);
    await w.page.click('.collhead .icon >> nth=0');
    await w.sees('#collectionTree', /services/);
    expect(await w.page.textContent('#collectionTree')).not.toMatch(/pods/);
  });

  it('asks where to save a command whose collection is not in it', async () => {
    await open();
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('#collectionTree >> text=my pods');
    await useTeam();
    await w.page.click('#prefsClose');
    // Nothing went wrong. Its collection is just not one of these.
    expect(await w.page.textContent('#footSays')).not.toMatch(/could not/);
    await w.type('kubectl get pods -A');
    await w.page.click('#saveRequest');
    await w.sees('#footSays', /^the change was not saved — .*is not there any more. Save again to put it somewhere/);
    await w.page.click('#saveRequest');
    await w.page.waitForSelector('#saveDialog[open]');
    expect(await w.page.$$eval('#saveCollection option', (n) => n.map((o) => o.textContent))).toEqual(['Smoke', 'a new collection…']);
  });

  it('says that it is gone, and goes on when it is back', async () => {
    await open();
    await useTeam();
    await w.page.click('#prefsClose');
    // Playwright turns the browser's own cache off for as long as a test answers something itself.
    await w.page.unroute('**/v1/releases');
    fs.renameSync(team, `${team}-elsewhere`);
    for (let i = 0; i < 3; i++) await look();
    await w.sees('#collectionNote', /the folder with your collections is not there any more.*runbooks.collections/s);
    await w.page.click('#newCollection');
    await w.sees('#footSays', /the collection could not be created — the folder with your collections is not there any more/);
    expect(fs.existsSync(team)).toBe(false);
    await w.page.click('#footLog');
    expect((await w.page.textContent('#logLines'))!.match(/the collections could not be read/g)).toHaveLength(1);
    fs.renameSync(`${team}-elsewhere`, team);
    await look();
    await expect.poll(() => w.page.isVisible('#collectionNote')).toBe(false);
    expect(await names()).toEqual(['Smoke']);
  });

  it('can be another one when it was gone before you started', async () => {
    const gone = path.join(os.tmpdir(), 'kubectlman-nowhere', 'collections');
    await open({ 'collections-folder.json': JSON.stringify({ schema: 1, folder: gone }) }, []);
    await w.sees('#collectionNote', /the folder with your collections is not there any more.*nowhere.collections/s);
    await w.page.click('#collectionNote >> text=Choose another folder');
    await w.sees('#prefCollections', /nowhere.collections.*not there any more/s);
    await use(TEAM);
    await w.sees('#prefCollections', /runbooks.collections.*1 collection(?!s)/s);
    expect(await names()).toEqual(['Smoke']);
    expect(await w.page.isVisible('#collectionNote')).toBe(false);
    expect(fs.existsSync(gone)).toBe(false);
  });

  it('says what is wrong with one you cannot use, and keeps what you typed', async () => {
    await open();
    fs.mkdirSync(path.join(w.dir, 'k8s'));
    fs.writeFileSync(path.join(w.dir, 'k8s', 'web.yaml'), 'kind: Pod\n');
    await storage();
    await use('~/k8s');
    await w.sees('#prefsStatus', /other YAML files in it, like web\.yaml/);
    expect(await w.page.inputValue('#collectionsFolder')).toBe('~/k8s');
    // Only the desktop app has a dialog to choose one in.
    expect(await w.page.isVisible('#chooseFolder')).toBe(false);
    expect(await names()).toEqual(['Mine', 'Notes']);
  });

  it('is picked in a dialog in the desktop app', async () => {
    await open();
    await w.page.route('**/v1/storage', async (r) => {
      const got = await (await r.fetch()).json() as { collections: object };
      return r.fulfill({ json: { ...got, collections: { ...got.collections, canChoose: true } } });
    });
    let picked: string | null = null;
    await w.page.route('**/v1/collections-folder/choose', async (r) => {
      if (picked === null) return r.fulfill({ json: { cancelled: true } });
      return r.fulfill({ response: await r.fetch({ url: r.request().url().replace('/choose', ''), postData: JSON.stringify({ folder: picked }) }) });
    });
    await storage();
    await w.page.click('#chooseFolder');
    await w.sees('#prefCollections', /own folder/);
    picked = team;
    await w.page.click('#chooseFolder');
    await w.sees('#prefCollections', /runbooks.collections/);
    expect(await names()).toEqual(['Smoke']);
  });

  it('is what another window shows too, once somebody looks at it', async () => {
    await open();
    await w.page.click('.collhead .icon >> nth=0');
    await w.sees('#collectionTree', /my pods/);
    const r = await fetch(new URL('/v1/collections-folder', w.page.url()), {
      method: 'POST', body: JSON.stringify({ folder: team }),
      headers: { authorization: `Bearer ${fs.readFileSync(w.dataFile('token'), 'utf8').trim()}`, 'content-type': 'application/json' },
    });
    expect(r.status).toBe(200);
    await look();
    await expect.poll(names).toEqual(['Smoke']);
    await w.sees('#collectionFolder', /runbooks.collections/);
    expect(await w.page.textContent('#footSays')).not.toMatch(/could not/);
  });
});

describe.skipIf(!can)('a collection that cannot be read', PAGE, () => {
  it('is in the list with the reason, until it can be', async () => {
    const good = `schema: 1\nname: Smoke\nitems: []\n`;
    w = await launch({ data: { 'collections/smoke-1.yaml': good.replace('name: Smoke\n', '<<<<<<< HEAD\nname: Smoke\n=======\nname: Checks\n>>>>>>> origin/main\n') } });
    await w.sees('#collectionTree', /smoke-1\.yaml.*merge conflict/s);
    // It is all there is, and all of it is on screen.
    expect(await w.page.isVisible('#collectionPager')).toBe(false);
    expect(await w.page.textContent('#collectionTree')).not.toMatch(/Examples/);
    fs.writeFileSync(w.dataFile('collections/smoke-1.yaml'), good);
    await look();
    await expect.poll(names).toEqual(['Smoke']);
    expect(await w.page.textContent('#collectionTree')).not.toMatch(/merge conflict/);
  });
});
