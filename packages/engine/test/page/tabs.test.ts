import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const FILE = 'collections/shop.yaml';
const manifest = (name: string): string => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n`;
const SHOP = JSON.stringify({
  schema: 1, name: 'shop',
  items: [
    { type: 'request', id: 'pods', name: 'shop pods', text: 'kubectl get pods -n shop' },
    { type: 'request', id: 'nodes', name: 'all nodes', text: 'kubectl get nodes' },
    ...['one', 'two'].map((n) => ({
      type: 'manifest', id: n, name: n, apiVersion: 'v1', kind: 'ConfigMap', text: manifest(n), applied: [], notes: [],
    })),
  ],
});
const NODES = { match: '^get nodes', stdout: 'NAME   STATUS\nn1     Ready\n' };

const open = async (opts: LaunchOptions = {}): Promise<Workbench> => {
  w = await launch({ data: { [FILE]: SHOP }, ...opts, rules: [...(opts.rules ?? []), NODES] });
  await w.page.click('.collhead .icon >> nth=0');
  return w;
};
const run = async (command: string): Promise<void> => {
  await w.type(command);
  await w.send();
  await w.sees('#runStatus', /exit \d/);
};
const item = (name: string): Promise<void> => w.page.click(`.itemrow:has-text("${name}") .leaf`);
const tabs = (): Promise<string[]> => w.page.$$eval('#tabStrip .reqtab', (t) => t.map((x) => x.querySelector('.reqname')!.textContent! + (x.classList.contains('dirty') ? ' *' : '') + (x.classList.contains('on') ? ' <' : '')));
const go = (name: string): Promise<void> => w.page.click(`#tabStrip .reqtab:has-text("${name}") .reqname`);
const shut = (name: string): Promise<void> => w.page.click(`#tabStrip .reqtab:has-text("${name}") .reqclose`);
const bar = (): Promise<string> => w.page.inputValue('#literal');
const file = (): string => fs.readFileSync(w.dataFile(FILE), 'utf8');

describe.skipIf(!can)('request tabs', PAGE, () => {
  it('open a saved request beside the one that was run, and keep both results', async () => {
    await open();
    await item('shop pods');
    await w.send();
    await w.sees('#stdout', /web-1/);
    await item('all nodes');
    await w.sees('#nothing', /Send a command/);
    await w.send();
    await w.sees('#stdout', /n1/);
    expect(await tabs()).toEqual(['shop pods', 'all nodes <']);
    await go('shop pods');
    await w.sees('#stdout', /web-1/);
    expect(await bar()).toBe('kubectl get pods -n shop');
    await item('all nodes');
    expect(await tabs()).toEqual(['shop pods', 'all nodes <']);
  });

  it('are reused while nothing has happened in them', async () => {
    await open();
    await item('shop pods');
    await item('all nodes');
    expect(await tabs()).toEqual(['all nodes <']);
  });

  it('open empty, close, and are never all gone', async () => {
    await open();
    await run('kubectl get pods');
    await w.page.click('#newTab');
    expect(await bar()).toBe('');
    expect(await w.page.evaluate(() => document.activeElement?.id)).toBe('literal');
    await w.sees('#syncText', /type a command/);
    expect(await tabs()).toEqual(['get pods', 'New command <']);
    await shut('New command');
    expect(await tabs()).toEqual(['get pods <']);
    await w.sees('#stdout', /web-1/);
    await shut('get pods');
    expect(await tabs()).toEqual(['New command <']);
    await w.page.keyboard.press('ControlOrMeta+t');
    expect((await tabs()).length).toBe(2);
    await w.page.keyboard.press('ControlOrMeta+w');
    expect((await tabs()).length).toBe(1);
  });

  it('put what was asked about a row beside the table it was in', async () => {
    await open({ rules: [{ match: '^describe', stdout: 'Name: web-1\n' }] });
    await run('kubectl get pods -n shop');
    await w.page.click('#rows >> text=web-1');
    await w.page.click('.menu >> text=Describe');
    await w.sees('#stdout', /Name: web-1/);
    expect(await tabs()).toEqual(['get pods -n shop', 'describe pods web-1 -n shop <']);
    await go('get pods');
    expect(await w.page.isVisible('#rows')).toBe(true);
  });

  it('keep a command running while you work in another, and ask before closing on it', async () => {
    await open({ rules: [{ match: '^logs', lines: ['one', 'two', 'three'], everyMs: 300, hang: true }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#stdout', /one/);
    await w.page.click('#newTab');
    await run('kubectl get nodes');
    expect(await w.page.isVisible('#stopFollow')).toBe(false);
    await expect.poll(() => w.page.$$eval('.reqtab.running', (n) => n.length)).toBe(1);
    await w.page.waitForTimeout(700);
    expect(await w.page.textContent('#stdout')).not.toMatch(/three/);
    await go('logs');
    await w.sees('#stdout', /one\ntwo\nthree/);
    expect(await w.page.isVisible('#stopFollow')).toBe(true);
    const asked: string[] = [];
    let yes = false;
    w.page.on('dialog', (d) => { asked.push(d.message()); void (yes ? d.accept() : d.dismiss()); });
    await shut('logs');
    await expect.poll(() => asked.length).toBe(1);
    expect(asked[0]).toMatch(/logs -f web-1.*still running/);
    expect((await tabs()).length).toBe(2);
    yes = true;
    await shut('logs');
    await expect.poll(tabs).toEqual(['get nodes <']);
    await w.page.click('[data-rail=history]');
    await expect.poll(async () => { await w.page.click('#refreshRail'); return w.page.textContent('#historyList'); }).toMatch(/stopped/);
  });

  it('each go to their own cluster', async () => {
    await open({ contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'dev' });
    await run('kubectl get pods');
    await w.page.click('#newTab');
    await w.page.selectOption('#targetPick', { label: 'prod · default' });
    await run('kubectl get nodes');
    await w.sees('#ranLine', /on prod/);
    await go('get pods');
    await w.sees('#ranLine', /on dev/);
    expect(await w.page.$eval('#targetPick', (s: HTMLSelectElement) => s.selectedOptions[0]!.text)).toMatch(/^dev/);
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.sees('#ranLine', /on dev/);
  });

  it('ask about the command that needs an answer, not the one in front', async () => {
    await open({ rules: [{ match: '^delete pod web-1', stdout: 'pod "web-1" deleted\n' }] });
    let release = (): void => {};
    const held = new Promise<void>((r) => { release = r; });
    await w.page.route('**/v1/run', async (route) => { if (route.request().postData()?.includes('delete')) await held; await route.continue(); }, { times: 1 });
    await w.type('kubectl delete pod web-1');
    await w.send();
    await w.page.click('#newTab');
    release();
    await w.sees('#confirmArgv', /delete/);
    expect(await bar()).toBe('kubectl delete pod web-1');
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /deleted/);
    expect(w.ran()).toContain('delete pod web-1');
  });

  it('send what is in the bar, however soon after typing it', async () => {
    await open({ rules: [{ match: '^logs -f', lines: ['one', 'two'], everyMs: 20 }] });
    await w.page.fill('#literal', 'kubectl logs -f web-1');
    await w.page.press('#literal', 'Enter');
    await w.sees('#runStatus', /exit 0.*2 lines/);
  });
});

describe.skipIf(!can)('manifests in tabs', PAGE, () => {
  it('each keep their own text and their own undo', async () => {
    await open();
    await item('one');
    await w.sees('#editorHost', /name:.*one/);
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.type('# mine');
    await item('two');
    await w.sees('#editorHost', /name:.*two/);
    expect(await w.page.isVisible('#unsavedDialog')).toBe(false);
    expect(await tabs()).toEqual(['one *', 'two <']);
    await go('one');
    await w.sees('#editorHost', /#\smine/);
    await w.page.click('#editorHost .view-lines');
    // More than were typed: the text it was opened with is as far back as it goes.
    for (let i = 0; i < 8; i++) await w.page.keyboard.press('ControlOrMeta+z');
    await expect.poll(tabs).toEqual(['one <', 'two']);
    await w.sees('#editorHost', /name:.*one/);
  });

  it('opened from a row can be saved into a collection', async () => {
    const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web-1', namespace: 'shop' }, spec: { containers: [{ name: 'app', image: 'nginx' }] } };
    await open({ rules: [{ match: '^get pods/web-1 .*-o (json|yaml)', stdout: JSON.stringify(pod) }] });
    await run('kubectl get pods -n shop');
    await w.page.click('#rows >> text=web-1');
    await w.page.click('.menu >> text=Clean copy');
    await w.sees('#editorHost', /nginx/);
    await w.sees('#problemCount', /./);
    await w.page.click('#saveItem');
    await w.sees('#saveTitle', /Save this manifest/);
    expect(await w.page.inputValue('#saveName')).toBe('web-1');
    await w.page.click('#saveOk');
    await w.sees('.itemrow:has-text("web-1")', /Pod.*shop\/web-1/);
    expect(await tabs()).toEqual(['get pods -n shop', 'web-1 <']);
    expect(file()).toMatch(/kind: Pod/);
  });
});

describe.skipIf(!can)('saving a request', PAGE, () => {
  it('writes a changed one back, by button or by key', async () => {
    await open();
    await item('shop pods');
    expect(await w.page.isDisabled('#saveRequest')).toBe(true);
    await w.type('kubectl get pods -n shop -o wide');
    expect(await tabs()).toEqual(['shop pods * <']);
    await w.page.click('#saveRequest');
    await expect.poll(tabs).toEqual(['shop pods <']);
    expect(file()).toContain('kubectl get pods -n shop -o wide');
    await w.type('kubectl get pods -n shop -o name');
    await w.page.keyboard.press('ControlOrMeta+s');
    await expect.poll(file).toContain('kubectl get pods -n shop -o name');
  });

  it('asks a new one for a name and a place', async () => {
    await open();
    await w.type('kubectl get pods -n stage');
    await w.page.keyboard.press('ControlOrMeta+s');
    await w.page.fill('#saveName', 'stage pods');
    await w.page.click('#saveOk');
    await w.sees('.itemrow:has-text("stage pods")', /stage pods/);
    expect(await tabs()).toEqual(['stage pods <']);
    expect(file()).toContain('kubectl get pods -n stage');
  });

  it('makes a collection when there is none to put it in', async () => {
    w = await launch();
    await w.type('kubectl get pods -n stage');
    await w.page.click('#saveRequest');
    await w.page.fill('#saveCollectionName', 'mine');
    await w.page.click('#saveOk');
    await w.sees('#collectionTree .itemrow', /get pods -n stage/);
    expect(await w.page.inputValue('.collname')).toBe('mine');
  });

  // Left alone, the desktop window's menu would act on it, and that acts by pressing it again.
  it('keeps its keys to itself, even while a dialog is in the way', async () => {
    await open();
    await w.page.click('#openPrefs');
    const taken = await w.page.evaluate(() => ['t', 'w', 's', ','].map((key) => {
      const e = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(e);
      return e.defaultPrevented;
    }));
    expect(taken).toEqual([true, true, true, true]);
    expect(await tabs()).toHaveLength(1);
    expect(await w.page.isVisible('#saveDialog')).toBe(false);
  });

  it('asks before a changed one is closed', async () => {
    await open();
    await item('shop pods');
    await w.type('kubectl get pods -n shop -o wide');
    await shut('shop pods');
    await w.sees('#unsavedTitle', /shop pods/);
    await w.page.click('#unsavedCancel');
    expect(await tabs()).toEqual(['shop pods * <']);
    await shut('shop pods');
    await w.page.click('#unsavedSave');
    await expect.poll(tabs).toEqual(['New command <']);
    expect(file()).toContain('-o wide');
  });
});

describe.skipIf(!can)('a saved item', PAGE, () => {
  const act = async (name: string, what: string): Promise<void> => {
    await w.page.hover(`.itemrow:has-text("${name}")`);
    await w.page.click(`.itemrow:has-text("${name}") .more`);
    await w.page.click(`.menu >> text=${what}`);
  };

  it('can be renamed, and the tab it is open in follows', async () => {
    await open();
    await item('shop pods');
    await act('shop pods', 'Rename');
    expect(await w.page.inputValue('#saveName')).toBe('shop pods');
    await w.page.fill('#saveName', 'the pods');
    await w.page.click('#saveOk');
    await w.sees('.itemrow:has-text("the pods")', /the pods/);
    expect(await tabs()).toEqual(['the pods <']);
    expect(file()).not.toContain('shop pods');
  });

  it('can be copied next to itself', async () => {
    await open();
    await act('shop pods', 'Duplicate');
    await w.sees('.itemrow:has-text("shop pods copy")', /copy/);
    expect(await w.page.$$eval('.itemrow', (r) => r.map((x) => x.querySelector('.leaf')!.textContent)))
      .toEqual(['shop pods', 'shop pods copy', 'all nodes', 'ConfigMapone', 'ConfigMaptwo']);
  });
});
