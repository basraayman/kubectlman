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
  it('are asked about before another item replaces them, and Cancel keeps them', async () => {
    await edited();
    await w.page.click('.itemrow:has-text("two") .leaf');
    await w.sees('#unsavedTitle', /one/);
    await w.page.click('#unsavedCancel');
    await w.sees('#editorHost', /#\smine/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).not.toContain('# mine');
  });

  it('are saved and then replaced on Save', async () => {
    await edited();
    await w.page.click('.itemrow:has-text("two") .leaf');
    await w.page.click('#unsavedSave');
    await w.sees('#editorHost', /name:.*two/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).toContain('# mine');
  });

  it('are let go on Don’t save, and are not asked about once they are saved', async () => {
    await edited();
    await w.page.click('.itemrow:has-text("two") .leaf');
    await w.page.click('#unsavedDiscard');
    await w.sees('#editorHost', /name:.*two/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).not.toContain('# mine');
    await w.page.click('.itemrow:has-text("one") .leaf');
    await w.sees('#editorHost', /name:.*one/);
    expect(await w.page.isVisible('#unsavedDialog')).toBe(false);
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
  it('asks first, and names it', async () => {
    w = await launch({ data: { [FILE]: SHOP } });
    const asked: string[] = [];
    let yes = false;
    w.page.on('dialog', (d) => { asked.push(d.message()); void (yes ? d.accept() : d.dismiss()); });
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('.itemrow:has-text("one") .rm');
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toMatch(/one/);
    expect(fs.readFileSync(w.dataFile(FILE), 'utf8')).toContain('name: one');
    yes = true;
    await w.page.click('.itemrow:has-text("one") .rm');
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
