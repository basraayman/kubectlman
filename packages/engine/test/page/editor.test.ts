import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const manifest = (name: string): string => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n`;
const FILE = 'collections/shop.yaml';
const SHOP = JSON.stringify({
  schema: 1, name: 'shop',
  items: ['one', 'two'].map((n) => ({
    type: 'manifest', id: n, name: n, apiVersion: 'v1', kind: 'ConfigMap', text: manifest(n), applied: [], notes: [],
  })),
});

/** Open `one` from the collection and type something into it. */
async function edited(): Promise<void> {
  w = await launch({ data: { [FILE]: SHOP } });
  await w.page.click('.collhead .icon >> nth=0');
  await w.page.click('.itemrow:has-text("one") .leaf');
  await w.sees('#editorHost', /name:.*one/);
  await w.page.click('#editorHost .view-lines');
  await w.page.keyboard.type('# mine');
  await w.sees('#editorHost', /#\smine/);
}

describe.skipIf(!can)('edits that were not saved', { timeout: 30_000 }, () => {
  const shut = (): Promise<void> => w.page.click('#tabStrip .reqtab.on .reqclose');

  it('are asked about before their tab closes, and Cancel keeps them', async () => {
    await edited();
    await shut();
    await w.sees('#unsavedTitle', /one/);
    await w.page.click('#unsavedCancel');
    await w.sees('#editorHost', /#\smine/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).not.toContain('# mine');
  });

  it('are saved first on Save, and let go on Don’t save', async () => {
    await edited();
    await shut();
    await w.page.click('#unsavedDiscard');
    await w.sees('#tabStrip', /New command/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).not.toContain('# mine');
    await w.page.click('.itemrow:has-text("one") .leaf');
    await w.sees('#editorHost', /name:.*one/);
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.type('# mine');
    await shut();
    await w.page.click('#unsavedSave');
    await w.sees('#tabStrip', /New command/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).toContain('# mine');
  });

  it('hold the page open, and a saved page closes without a word', async () => {
    await edited();
    const asked: string[] = [];
    w.page.on('dialog', (d) => { asked.push(d.type()); void d.accept(); });
    await w.page.click('#saveItem');
    await w.sees('#schemaNote', /saved to one/);
    await w.reload();
    expect(asked).toEqual([]);
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('.itemrow:has-text("two") .leaf');
    await w.sees('#editorHost', /name:.*two/);
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.type('x');
    await w.reload();
    expect(asked).toEqual(['beforeunload']);
  });

  it('show on the tab while they are there', async () => {
    await edited();
    await w.sees('[data-tab=editor]', /Editor •/);
    await w.page.click('#saveItem');
    await w.sees('[data-tab=editor]', /^Editor$/);
  });
});

describe.skipIf(!can)('removing something saved', { timeout: 30_000 }, () => {
  const remove = async (): Promise<void> => {
    // Hovered first: the scroll that brings the row into view would close the menu.
    await w.page.hover('.itemrow:has-text("one")');
    await w.page.click('.itemrow:has-text("one") .more');
    await w.page.click('.menu >> text=Delete');
  };

  it('asks first, and names it', async () => {
    w = await launch({ data: { [FILE]: SHOP } });
    const asked: string[] = [];
    let yes = false;
    w.page.on('dialog', (d) => { asked.push(d.message()); void (yes ? d.accept() : d.dismiss()); });
    await w.page.click('.collhead .icon >> nth=0');
    await remove();
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toMatch(/one/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).toContain('name: one');
    yes = true;
    await remove();
    await expect.poll(() => fs.readFileSync(w.dataFile(FILE), 'utf8')).not.toContain('name: one');
  });
});

describe.skipIf(!can)('a new collection', { timeout: 30_000 }, () => {
  it('opens empty, with a way to put the command in it', async () => {
    w = await launch();
    await w.type('kubectl get pods -n shop');
    await w.page.click('#newCollection');
    await w.sees('#collectionTree', /Nothing in it yet/);
    await w.page.click('#collectionTree >> text=Save the command in the bar');
    await w.sees('.itemrow', /get pods -n shop/);
  });
});
