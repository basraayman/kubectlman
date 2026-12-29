import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type Workbench } from './harness.js';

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

describe.skipIf(!can)('the text over a field', PAGE, () => {
  it('shows what comes from the cluster as text, also when there is an empty line in it', async () => {
    w = await launch();
    await w.page.route('**/v1/manifest', async (route) => {
      const response = await route.fetch();
      const loud = 'x\n\n# Loud **words** [here](https://example.test)';
      await route.fulfill({ response, json: { ...await response.json(), hover: { path: loud, enum: ['Always', loud], start: 0, end: 5, status: 'cluster' } } });
    });
    await w.page.click('[data-tab="editor"]');
    await w.page.click('#editorHost .view-line >> nth=0');
    // Off the text again: a pointer that rests somewhere else on it closes what the keys open.
    await w.page.mouse.move(0, 0);
    await w.page.keyboard.press('Home');
    await w.page.keyboard.press('ControlOrMeta+k');
    await w.page.keyboard.press('ControlOrMeta+i');
    await w.sees('.monaco-hover .rendered-markdown', /one of:.*Always.*# Loud \*\*words\*\* \[here\]/s);
    expect(await w.page.$$eval('.monaco-hover :is(h1, strong, a)', (all) => all.map((x) => x.outerHTML))).toEqual([]);
  });
});

describe.skipIf(!can)('suggestions', PAGE, () => {
  const offered = (): Promise<string[]> => w.page.$$eval('.suggest-widget.visible .monaco-list-row .label-name', (all) => all.map((e) => e.textContent!));
  const empty = async (): Promise<void> => {
    await w.page.click('[data-tab=editor]');
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('ControlOrMeta+a');
    await w.page.keyboard.press('Backspace');
  };

  it('come while a field is typed, and are all there is when nothing starts like that', async () => {
    w = await launch();
    await empty();
    await w.page.keyboard.type('ap');
    await expect.poll(offered).toEqual(['apiVersion']);
    await w.page.keyboard.press('Enter');
    await w.sees('#editorHost', /^\D*1\s*apiVersion:/);
    await w.page.keyboard.type('v1');
    await w.page.keyboard.press('Enter');
    await w.page.keyboard.type('d');
    await expect.poll(offered).toEqual(['kind', 'metadata']);
    await w.page.keyboard.type('e');
    await expect.poll(offered).toEqual(['kind', 'metadata']);
  });

  it('can be asked for with the keys that somebody chose', async () => {
    const all = ['apiVersion', 'kind', 'metadata'];
    w = await launch();
    const keys = (): Promise<string[]> => w.page.$$eval('#prefKeys kbd', (n) => n.map((e) => e.textContent!));
    const press = async (these: string): Promise<void> => { await w.page.click('#addKeys'); await w.page.keyboard.press(these); };
    await empty();
    await w.page.keyboard.press('Control+Space');
    await expect.poll(offered).toEqual(all);
    // With the list there, the same keys tell more about what's in it, as in any editor like this.
    await w.page.keyboard.press('Control+Space');
    await w.page.waitForSelector('.suggest-details-container', { state: 'visible' });
    await w.page.keyboard.press('Escape');
    await w.page.keyboard.press('Escape');

    await w.page.click('#openPrefs');
    await w.page.click('[data-ptab=editor]');
    await expect.poll(async () => (await keys())[0]).toBe('Ctrl+Space');
    const own = await keys();
    expect(await w.page.isDisabled('#defaultKeys')).toBe(true);
    await w.page.click('[aria-label="Remove Ctrl+Space"]');
    await expect.poll(keys).toEqual(own.slice(1));
    await press('Control+.');
    await expect.poll(keys).toEqual([...own.slice(1), 'Ctrl+.']);
    // Nor does the app do what they are for by now.
    await press('ControlOrMeta+j');
    await w.sees('#prefsStatus', /J does something else already/);
    expect(await w.page.isVisible('#panel')).toBe(false);
    await press('x');
    await w.sees('#prefsStatus', /^Hold Ctrl/);
    await press('Escape');
    expect(await w.page.isVisible('#addKeys')).toBe(true);
    expect(await w.page.textContent('#prefsStatus')).toBe('');
    // A second click is a no, and so is a click on something else.
    await w.page.click('#addKeys');
    await w.page.click('#addKeys');
    await w.page.keyboard.press('Control+;');
    await w.page.click('#addKeys');
    await w.page.click('[data-ptab=clusters]');
    await w.page.click('#kubeconfigPath');
    await w.page.keyboard.press('x');
    expect(await w.page.inputValue('#kubeconfigPath')).toBe('x');
    await w.page.click('[data-ptab=editor]');
    expect(await keys()).toEqual([...own.slice(1), 'Ctrl+.']);
    // It's the key that counts, and not the character that ⌥ makes of it.
    await press('Alt+Shift+Digit2');
    await expect.poll(async () => (await keys()).at(-1)).toMatch(/^(Alt\+Shift\+|⌥⇧)2$/);
    await press('ControlOrMeta+Enter');
    await expect.poll(async () => (await keys()).at(-1)).toMatch(/Enter$/);
    await w.page.click('#prefsClose');

    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('Control+Space');
    await w.page.waitForTimeout(700);
    expect(await offered()).toEqual([]);
    await w.page.keyboard.press('Control+.');
    await expect.poll(offered).toEqual(all);
    await w.page.keyboard.press('Escape');
    // And no new line, which is what these are for in the editor itself.
    await w.page.keyboard.press('ControlOrMeta+Enter');
    await expect.poll(offered).toEqual(all);
    expect(await w.page.$$('#editorHost .view-line')).toHaveLength(1);
    await w.page.keyboard.press('Escape');
    expect(JSON.parse(fs.readFileSync(w.dataFile('prefs.json'), 'utf8')).suggestKeys).toContain('Ctrl+.');

    await w.page.click('#openPrefs');
    await w.page.click('#defaultKeys');
    await expect.poll(keys).toEqual(own);
  });

  it('come by themselves on the line under a field that has more in it', async () => {
    w = await launch();
    await w.page.route('**/v1/manifest', async (route) => {
      const { text, offset } = route.request().postDataJSON();
      const response = await route.fetch();
      if (offset === undefined) return route.fulfill({ response });
      const field = (label: string, documentation: string): object => ({ label, kind: 'key', detail: 'string', documentation, insert: `${label}: `, required: false, source: 'cluster' });
      const items = text === 'metadata:\n  ' ? [field('creationTimestamp', 'When. Populated by the system. Read-only. Null for lists.'), field('name', 'A read-only name is not that.')] : [];
      await route.fulfill({ response, json: { ...await response.json(), completion: { items, wordStart: offset, word: '', status: 'cluster', reason: '' } } });
    });
    await empty();
    await w.page.keyboard.type('metadata:');
    await w.page.keyboard.press('Enter');
    // What only the cluster fills in comes last.
    await expect.poll(offered).toEqual(['name', 'creationTimestamp']);
  });

  it('can all be seen, also when they go on below the editor, over the panel', async () => {
    w = await launch({ viewport: { width: 1000, height: 800 } });
    await w.page.route('**/v1/manifest', async (route) => {
      const response = await route.fetch();
      const items = Array.from({ length: 9 }, (_, i) => ({ label: `field${String(i)}`, kind: 'key', detail: 'string', documentation: '', insert: `field${String(i)}: `, required: false, source: 'cluster' }));
      await route.fulfill({ response, json: { ...await response.json(), completion: { items, wordStart: route.request().postDataJSON().offset, status: 'cluster', reason: '' } } });
    });
    await w.type('kubectl apply -f -');
    await w.page.click('#footLog');
    await w.page.click('[data-tab=editor]');
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('ControlOrMeta+a');
    await w.page.keyboard.press('Backspace');
    for (let i = 0; i < 30; i++) await w.page.keyboard.press('Enter');
    await w.page.keyboard.press('Control+Space');
    await w.sees('.suggest-widget.visible', /field8/);
    const shown = (): Promise<string[]> => w.page.$$eval('.suggest-widget .monaco-list-row', (rows) => rows.filter((row) => {
      const { left, width, top, height } = row.getBoundingClientRect();
      return [0.2, 0.8].every((part) => row.contains(document.elementFromPoint(left + width / 2, top + height * part)));
    }).map((row) => /field\d/.exec(row.textContent!)![0]));
    await expect.poll(shown).toEqual(Array.from({ length: 9 }, (_, i) => `field${String(i)}`));
  });
});

/** Monaco says "No suggestions" when there are none, and also when nobody could look. */
describe.skipIf(!can)('suggestions that are not there', PAGE, () => {
  it('have a reason, which is given once', async () => {
    w = await launch();
    await w.page.click('[data-tab=editor]');
    await w.page.click('#editorHost .view-line:has-text("greeting")');
    for (let i = 0; i < 2; i++) {
      const asked = w.page.waitForResponse((r) => r.url().endsWith('/v1/manifest') && /"offset"/.test(r.request().postData() ?? ''));
      await w.page.keyboard.press('Control+Space');
      await asked;
      await w.sees('#footSays', /^no suggestions here — this cluster's schema for v1 was not read$/);
      await w.page.keyboard.press('Escape');
    }
    expect(await w.page.isVisible('#logUnseen')).toBe(false);
    await w.page.click('#footLog');
    expect(await w.page.$$eval('#log .logline', (all) => all.filter((n) => n.textContent!.includes('no suggestions')).length)).toBe(1);
  });
});

describe.skipIf(!can)('a manifest that was changed on its way in', PAGE, () => {
  it('has what there is to know about that in the Log', async () => {
    w = await launch({ data: { [FILE]: SHOP.replace('"notes":[]', '"notes":["its layout could not be kept"]') } });
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('.itemrow:has-text("one") .leaf');
    await w.sees('#editorHost', /name:.*one/);
    await w.page.click('#footLog');
    await w.sees('#log', /about ConfigMap one.*its layout could not be kept/s);
  });
});

describe.skipIf(!can)('edits that were not saved', PAGE, () => {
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
    await w.sees('#footSays', /^saved to one$/);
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

  it('are said to be saved, also when the check of the text is slow', async () => {
    let checks = 0;
    await edited();
    await w.page.route('**/v1/manifest', async (r) => {
      await new Promise((ok) => { setTimeout(ok, 500); });
      await r.continue();
    });
    w.page.on('requestfinished', (r) => { if (r.url().endsWith('/v1/manifest') && r.postData()?.includes('# mine!')) checks += 1; });
    await w.page.keyboard.type('!');
    await w.page.click('#saveItem');
    await w.sees('#footSays', /^saved to one$/);
    await expect.poll(() => checks).toBeGreaterThan(0);
    await w.page.waitForTimeout(100);
    expect(await w.page.textContent('#footSays')).toBe('saved to one');
    expect(await w.page.isVisible('#footSays')).toBe(true);
  });

  it('show on the tab while they are there', async () => {
    await edited();
    await w.sees('[data-tab=editor]', /Editor •/);
    await w.page.click('#saveItem');
    await w.sees('[data-tab=editor]', /^Editor$/);
  });
});

describe.skipIf(!can)('removing something saved', PAGE, () => {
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

describe.skipIf(!can)('Enhance', PAGE, () => {
  it('shows what there is to change first, and says no more than that about the rest', async () => {
    await edited();
    await w.page.click('#enhance');
    await w.page.waitForSelector('#enhancePanel .group-row');
    const rows = await w.page.$$eval('#enhanceGroups .group-row', (r) => r.map((x) => [x.classList.contains('empty'), x.querySelector('.group-detail') !== null]));
    expect(rows.length).toBeGreaterThan(2);
    expect(rows).toEqual([...rows].sort((a, b) => Number(a[0]) - Number(b[0])));
    expect(rows.map(([empty, detail]) => empty !== detail)).toEqual(rows.map(() => true));
    expect(await w.page.$eval('#enhanceSummary', (n) => getComputedStyle(n).textTransform)).toBe('none');
  });

  it('stays with the manifest it was asked about when another tab comes in front', async () => {
    await edited();
    let go!: () => void;
    const held = new Promise<void>((resolve) => { go = resolve; });
    await w.page.route('**/v1/manifest/enhance', async (r) => { await held; await r.continue(); });
    await w.page.click('#enhance');
    await w.page.click('.itemrow:has-text("two") .leaf');
    await w.sees('#editorHost', /name:.*two/);
    const answered = w.page.waitForResponse('**/v1/manifest/enhance');
    go();
    await answered;
    await w.page.waitForTimeout(300);
    expect(await w.page.isVisible('#enhancePanel')).toBe(false);
    await w.sees('#editorHost', /name:.*two/);
  });
});

describe.skipIf(!can)('sending the manifest to the cluster', PAGE, () => {
  // A dry run looks harmless and reaches the cluster all the same, so yes to one is not yes to the next.
  it('asks every time, says what it does, and sends nothing on a no', async () => {
    await edited();
    w.rules([{ match: '^apply .*--dry-run=server', stdout: 'configmap/one created (server dry run)\n' }]);
    for (const answer of ['#confirmCancel', '#confirmRun', '#confirmCancel']) {
      await w.page.click('[data-tab=editor]');
      await w.page.click('#dryRun');
      await w.page.waitForSelector('#confirmDialog[open]');
      await w.sees('#confirmTitle', /dry run/);
      expect(await w.page.locator('#confirmWarning li').count()).toBeGreaterThan(1);
      await w.page.click(answer);
      if (answer === '#confirmRun') await w.sees('#runStatus', /exit 0/);
    }
    expect(w.ran().filter((c) => c.startsWith('apply'))).toHaveLength(1);
  });
});

describe.skipIf(!can)('what follows a manifest', PAGE, () => {
  it('is asked about the one in the editor, for a command that goes on until it is stopped', async () => {
    await edited();
    w.rules([{ match: '^get -f - -w', lines: ['NAME   DATA', 'one    1'] }]);
    await w.type('kubectl get -f - -w');
    await w.send();
    await w.sees('#confirmWhere', /ConfigMap one/);
    await w.page.click('#confirmRun');
    await w.sees('#pane-response', /one\s+1/);
    expect(w.ran().at(-1)).toBe('get -f - -w');
  });

  it('makes the page look again at what the cluster serves once it is applied', async () => {
    await edited();
    w.rules([{ match: '^apply', stdout: 'customresourcedefinition/x created\n' }]);
    await w.page.click('#applyManifest');
    const again = w.page.waitForRequest('**/capabilities');
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /created/);
    await again;
  });

  it('does not take what it had asked before that for the answer', async () => {
    await edited();
    w.rules([{ match: '^apply', stdout: 'customresourcedefinition/x created\n' }]);
    // The answer to the first is underway while the manifest is applied, and gets in right behind it.
    let arrive = (): void => undefined;
    const applied = new Promise<void>((resolve) => { arrive = resolve; });
    let [before, after, done] = [0, 0, false];
    await w.page.route('**/capabilities', async (route) => {
      if (done) after++; else before++;
      const response = await route.fetch();
      await applied;
      await route.fulfill({ response });
    });
    await w.page.route('**/manifest/apply', async (route) => {
      const response = await route.fetch();
      done = response.status() === 200;
      await route.fulfill({ response });
      if (done) arrive();
    });
    await w.page.click('#newTab');
    await w.page.fill('#fKind', 'services');
    await expect.poll(() => before).toBeGreaterThan(0);
    await w.page.click('.reqtab >> nth=0');
    await w.page.click('#applyManifest');
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /created/);
    await expect.poll(() => after).toBeGreaterThan(0);
  });
});

const DIFF = ['diff -u -N /tmp/LIVE-1/v1.ConfigMap.shop.example /tmp/MERGED-1/v1.ConfigMap.shop.example',
  '--- /tmp/LIVE-1/v1.ConfigMap.shop.example', '+++ /tmp/MERGED-1/v1.ConfigMap.shop.example', '@@ -0,0 +1,2 @@', '+data:', '+  greeting: hello', ''].join('\n');

describe.skipIf(!can)('the command line above the editor', PAGE, () => {
  const line = (): Promise<string> => w.page.inputValue('#literal');

  it('says what Send does with the manifest, and does it', async () => {
    w = await launch({ rules: [{ match: '^apply -f -', stdout: 'configmap/example created\n' }] });
    await w.page.click('#newTab');
    await w.page.click('[data-tab=editor]');
    await expect.poll(line).toBe('kubectl apply -f -');
    await expect.poll(() => w.page.inputValue('#fVerb')).toBe('apply');
    await w.sees('#editorHost', /name:.*example/);
    await w.send();
    await w.sees('#confirmWhere', /ConfigMap example/);
    await w.sees('#confirmWarning', /writes to the cluster/);
    expect(w.ran()).toEqual([]);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /example created/);
    expect(w.ran()).toEqual(['apply -f -']);
  });

  it('is the one that works for a large object, and sends it', async () => {
    const big = `${manifest('big')}data:\n  filling: ${'x'.repeat(400_000)}\n`;
    const items = [{ id: 'big', type: 'manifest', name: 'big', folder: '', apiVersion: 'v1', kind: 'ConfigMap', namespace: '', applied: [], reformatted: false, notes: [], text: big }];
    w = await launch({
      data: { [FILE]: JSON.stringify({ schema: 1, name: 'Shop', items }) },
      rules: [{ match: '^apply --server-side -f -', stdout: 'configmap/big serverside-applied\n' }],
    });
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('.itemrow:has-text("big") .leaf');
    await expect.poll(line).toBe('kubectl apply --server-side -f -');
    // Nothing was typed, so nothing is asked about when it closes.
    expect(await w.page.isVisible('#tabStrip .reqtab.on.dirty')).toBe(false);
    await w.send();
    await w.sees('#confirmWarning', /too large for a plain apply/);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /serverside-applied/);
    // Another manifest in the same editor, and a command that somebody typed.
    await w.page.click('[data-tab=editor]');
    await w.page.evaluate(() => (window as any).monaco.editor.getModels().at(-1).setValue('apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: small\n'));
    await expect.poll(line).toBe('kubectl apply -f -');
    await w.type('kubectl create -f -');
    await w.page.evaluate((text) => (window as any).monaco.editor.getModels().at(-1).setValue(text), big);
    await w.page.waitForTimeout(700);
    expect(await line()).toBe('kubectl create -f -');
  });

  it('is where another command for it is picked, which opens the editor', async () => {
    w = await launch({ rules: [{ match: '^diff -f -', exit: 1, stdout: DIFF }] });
    await w.page.click('#newTab');
    await expect.poll(() => w.page.$$eval('#fVerb option', (n) => n.length)).toBeGreaterThan(20);
    await w.page.selectOption('#fVerb', 'diff');
    await expect.poll(line).toBe('kubectl diff -f -');
    await expect.poll(() => w.page.isVisible('#editorHost')).toBe(true);
    await w.sees('#editorHost', /name:.*example/);
    await w.send();
    await w.sees('#stdout', /greeting/);
  });

  it('is left alone when there is something on it, and in a tab that edits a live object', async () => {
    w = await launch({ rules: [{ match: '^get -o yaml cm app', stdout: manifest('app') }] });
    await w.type('kubectl get pods');
    await w.page.click('[data-tab=editor]');
    await w.page.waitForTimeout(200);
    expect(await line()).toBe('kubectl get pods');
    await w.type('kubectl edit cm app');
    await w.send();
    await w.sees('#liveNote', /ConfigMap app/);
    expect(await line()).toBe('');
  });

  it('saves the manifest and not the line, which means nothing without it', async () => {
    w = await launch({ data: { [FILE]: SHOP } });
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('.itemrow:has-text("one") .leaf');
    await w.sees('#editorHost', /name:.*one/);
    expect(await line()).toBe('kubectl apply -f -');
    expect(await w.page.textContent('#tabStrip .reqtab.on .reqname')).toBe('one');
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.type('# mine');
    await w.page.click('#saveRequest');
    await expect.poll(() => fs.readFileSync(w.dataFile(FILE), 'utf8')).toContain('# mine');
  });
});

describe.skipIf(!can)('a new collection', PAGE, () => {
  it('opens empty, with a way to put the command in it', async () => {
    w = await launch();
    await w.type('kubectl get pods -n shop');
    await w.page.click('#newCollection');
    await w.sees('#collectionTree', /Nothing in it yet/);
    await w.page.click('#collectionTree >> text=Save the command in the bar');
    await w.sees('.itemrow', /get pods -n shop/);
  });
});

describe.skipIf(!can)('kubectl edit', PAGE, () => {
  const live = (version: number, value: string): string =>
    `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app\n  namespace: shop\n  resourceVersion: "${version}"\ndata:\n  a: ${value}\n`;
  const lines = (): Promise<string | null> => w.page.textContent('#editorHost .view-lines');
  async function editing(replaced: object, contexts = [{ name: 'dev' }]): Promise<void> {
    w = await launch({ contexts, current: 'dev', rules: [{ match: '^get -o yaml cm app', stdout: live(7, 'old') }, { match: '^replace', ...replaced }] });
    await w.type('kubectl edit cm app -n shop');
    await w.send();
    await w.sees('#editorHost .view-lines', /old/);
  }
  const type = async (text: string): Promise<void> => {
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('ControlOrMeta+Home');
    await w.page.keyboard.type(text);
  };

  it('opens the live object, and puts it back when somebody says yes', async () => {
    await editing({ stdout: live(8, 'new') });
    expect(await w.page.textContent('#tabStrip')).toMatch(/app/);
    await w.sees('#liveNote', /ConfigMap app.*shop/);
    expect(await w.page.isVisible('#applyManifest')).toBe(false);
    await type('# mine\n');
    await w.sees('[data-tab=editor]', /Editor •/);
    await w.page.click('#saveLive');
    await w.sees('#confirmWhere', /ConfigMap app/);
    expect(w.ran().filter((c) => c.startsWith('replace'))).toEqual([]);
    await w.page.click('#confirmRun');
    await w.sees('#liveNote', /Saved/);
    // What the cluster made of it, with the version the next change needs.
    await expect.poll(lines).toMatch(/8/);
    expect(await lines()).toMatch(/new/);
    await w.sees('[data-tab=editor]', /^Editor$/);
    expect(w.ran().filter((c) => c.startsWith('replace'))).toEqual(['replace -o yaml -f -']);
  });

  it('keeps what was typed when the cluster says no, and says why', async () => {
    await editing({ exit: 1, stderr: 'Error from server (Conflict): the object has been modified; please apply your changes to the latest version\n' });
    await type('# mine\n');
    await w.page.click('#saveLive');
    await w.page.click('#confirmRun');
    await w.sees('#liveNote', /Somebody changed it.*still here/);
    expect(await lines()).toMatch(/#\smine/);
    await w.sees('[data-tab=editor]', /Editor •/);
  });

  it('sends nothing when nothing was changed, and asks what to do with changes before the tab closes', async () => {
    await editing({ stdout: live(8, 'new') });
    await w.page.click('#saveLive');
    await w.sees('#liveNote', /Nothing was changed/);
    await type('# mine\n');
    await w.page.click('#tabStrip .reqtab.on .reqclose');
    await w.page.click('#unsavedSave');
    // To the cluster, where it came from, and not to a collection.
    await w.page.click('#confirmRun');
    await expect.poll(() => w.page.$$eval('#tabStrip .reqname', (b) => b.map((x) => x.textContent))).toEqual(['edit cm app -n shop']);
    expect(w.ran().filter((c) => c.startsWith('replace'))).toHaveLength(1);
  });

  it('goes back to the cluster it came from, whatever is picked by then', async () => {
    await editing({ stdout: live(8, 'new') }, [{ name: 'dev' }, { name: 'prod' }]);
    await type('# mine\n');
    await w.page.selectOption('#targetPick', { label: 'prod · default' });
    await w.page.click('#saveLive');
    await w.sees('#confirmWhere', /cluster\s*dev/);
    await w.page.click('#confirmCancel');
    await w.sees('#liveNote', /Not saved/);
    expect(w.ran().filter((c) => c.startsWith('replace'))).toEqual([]);
  });

  it('is what Edit on a row does, with only the buttons that fit a live object', async () => {
    w = await launch({ rules: [
      { match: '^get cm -n shop', stdout: 'NAME   DATA   AGE\napp    1      3d\n' },
      { match: '^get -o yaml (cm|configmaps?)[ /]app -n shop', stdout: live(7, 'old') },
    ] });
    await w.type('kubectl get cm -n shop');
    await w.send();
    await w.page.click('#rows >> text=app');
    await w.page.click('.menu >> text="Edit"');
    await w.sees('#liveNote', /ConfigMap app.*shop/);
    await w.sees('#editorHost .view-lines', /resourceVersion/);
    const shown = (id: string): Promise<boolean> => w.page.isVisible(id);
    expect(await Promise.all(['#saveLive', '#dryRun', '#applyManifest', '#saveItem', '#enhance'].map(shown))).toEqual([true, true, false, false, false]);
    await w.page.click('#tabStrip >> text=get cm');
    await w.page.click('[data-tab=editor]');
    await expect.poll(() => Promise.all(['#saveLive', '#applyManifest', '#saveItem', '#enhance'].map(shown))).toEqual([false, true, true, true]);
    expect(await shown('#liveNote')).toBe(false);
  });

  it('shows what kubectl says when there is no such object', async () => {
    w = await launch({ rules: [{ match: '^get -o yaml cm app', stderr: 'Error from server (NotFound): configmaps "app" not found\n', exit: 1 }] });
    await w.type('kubectl edit cm app');
    await w.send();
    await w.sees('#stderr', /not found/);
    expect(await w.page.isVisible('#pane-editor')).toBe(false);
  });
});
