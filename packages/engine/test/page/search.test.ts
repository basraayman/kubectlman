/** Finding something in the collections and in the history, by typing a part of it. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const manifest = (kind: string, name: string, text = ''): object => ({
  type: 'manifest', id: `v1/${kind}/shop/${name}`, name, folder: `shop/${kind}`, apiVersion: 'v1', kind, namespace: 'shop',
  applied: [], reformatted: false, notes: [], text: `apiVersion: v1\nkind: ${kind}\nmetadata:\n  name: ${name}\n${text}`,
});
const file = (name: string, items: object[]): string => JSON.stringify({ schema: 1, name, items });
const SAVED = {
  'collections/mine-1.yaml': file('My commands', [
    { id: 'r1', type: 'request', name: 'web logs', folder: 'checks', text: 'kubectl logs deploy/web -n shop' },
    { id: 'r2', type: 'request', name: 'nodes', text: 'kubectl get nodes' },
  ]),
  'collections/stage-1.yaml': file('stage', [
    manifest('ConfigMap', 'nginx', 'data:\n  to: http://web:8080\n'), manifest('Deployment', 'web'), manifest('Service', 'cart'),
  ]),
};

const search = (words: string, field = '#findCollection'): Promise<void> => w.page.fill(field, words);
const focused = (): Promise<string> => w.page.evaluate(() => document.activeElement?.id || document.activeElement?.textContent || '');

describe.skipIf(!can)('the search above the collections', PAGE, () => {
  it('finds what is saved by its name, its type or what it says, and opens it where it is in the tree', async () => {
    await open({ data: SAVED });
    await search('web');
    await w.sees('#collectionFound', /My commands\s*web logs\s*checks\s*kubectl logs deploy\/web -n shop\s*stage\s*web\s*Deployment · shop\s*nginx\s*ConfigMap · shop\s*to: http:\/\/web:8080/);
    expect(await w.page.textContent('#collectionFound')).not.toMatch(/cart|nodes/);
    expect(await w.page.$$eval('#collectionFound mark', (n) => [...new Set(n.map((m) => m.textContent))])).toEqual(['web']);
    expect(await w.page.isVisible('#collectionTree')).toBe(false);
    await w.page.click('#collectionFound >> text=nginx');
    await w.sees('.reqtab.on', /nginx/);
    await w.sees('.view-lines', /http:\/\/web:8080/);
    // On the line it was found in.
    await expect.poll(() => w.page.evaluate(() => (window as any).monaco.editor.getEditors()[0].getPosition().lineNumber)).toBe(6);
    await search('');
    await expect.poll(() => w.page.isVisible('#collectionTree .node.on >> text=nginx')).toBe(true);
    expect(await w.page.isVisible('#collectionFound')).toBe(false);
  });

  it('opens the first with Enter, and goes through the rest with the arrows', async () => {
    await open({ data: SAVED });
    await w.page.click('#findCollection');
    await w.page.keyboard.type('web shop');
    await w.page.keyboard.press('Enter');
    await expect.poll(() => w.page.inputValue('#literal')).toBe('kubectl logs deploy/web -n shop');
    await w.page.focus('#findCollection');
    for (const [key, at] of [['ArrowDown', /web logs/], ['ArrowDown', /^webDeployment/], ['ArrowUp', /web logs/], ['ArrowUp', /^findCollection$/]] as const) {
      await w.page.keyboard.press(key);
      expect(await focused()).toMatch(at);
    }
    await w.page.keyboard.press('Escape');
    expect(await w.page.inputValue('#findCollection')).toBe('');
    await expect.poll(() => w.page.isVisible('#collectionTree')).toBe(true);
  });

  it('finds a collection by its name, and shows it', async () => {
    await open({ data: SAVED });
    await search('stage');
    await w.sees('#collectionFound', /^\s*stage\s*$/);
    await w.page.click('#collectionFound button');
    await w.sees('#collectionTree', /shop/);
    expect(await w.page.inputValue('#findCollection')).toBe('');
    expect(await w.page.$$eval('.collhead .icon:first-child', (n) => n.map((b) => b.textContent))).toEqual(['▸', '▾']);
  });

  it('says how many there are when that is more than it shows, and says so when there is nothing', async () => {
    await open({ data: { 'collections/big-1.yaml': file('big', Array.from({ length: 130 }, (_, i) => manifest('ConfigMap', `app-${i}`))) } });
    await search('app');
    await w.sees('#collectionFound', /100 of 130/);
    expect(await w.page.$$eval('#collectionFound button', (n) => n.length)).toBe(100);
    await search('nobody-calls-it-this');
    await w.sees('#collectionFound', /^Nothing in your collections has/);
  });

  it('keeps up when a collection changes, and leaves the rows alone when it does not', async () => {
    await open({ data: SAVED });
    await search('web');
    await w.sees('#collectionFound', /web logs/);
    await w.page.evaluate(() => { document.querySelector('#collectionFound button')!.id = 'same'; window.dispatchEvent(new Event('focus')); });
    await w.quiet();
    expect(await w.page.$$eval('#same', (n) => n.length)).toBe(1);
    fs.writeFileSync(w.dataFile('collections/mine-1.yaml'), file('My commands', [{ id: 'r9', type: 'request', name: 'web too', text: 'kubectl get pods' }]));
    await w.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await w.sees('#collectionFound', /web too/);
    expect(await w.page.textContent('#collectionFound')).not.toMatch(/web logs/);
  });

  it('does not let an answer that took long replace a later one', async () => {
    await open({ data: SAVED });
    let answer = (): void => undefined;
    const held = new Promise<void>((r) => { answer = r; });
    await w.page.route('**/v1/search?q=web', async (r) => { await held; await r.continue(); });
    const late = w.page.waitForResponse('**/v1/search?q=web');
    const asking = w.page.waitForRequest('**/v1/search?q=web');
    await search('web');
    await asking;
    await search('nodes');
    await w.sees('#collectionFound', /get nodes|nodes/);
    answer();
    await late;
    await w.quiet();
    expect(await w.page.textContent('#collectionFound')).not.toMatch(/web/);
  });

  it('is there as soon as there is something to find, and not before', async () => {
    await open();
    await w.sees('#collectionTree', /Examples/);
    expect(await w.page.isVisible('#findCollection')).toBe(false);
    await w.page.click('#newCollection');
    await w.sees('#collectionTree', /Nothing in it yet/);
    expect(await w.page.isVisible('#findCollection')).toBe(true);
  });

  it('is a key away, as in Postman', async () => {
    await open({ data: SAVED });
    await w.page.click('[data-rail=environments]');
    await w.page.focus('#literal');
    await w.page.keyboard.press('ControlOrMeta+k');
    expect(await focused()).toBe('findCollection');
    expect(await w.page.isVisible('#collectionTree')).toBe(true);
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /get pods/);
    await w.page.keyboard.press('ControlOrMeta+k');
    expect(await focused()).toBe('findRun');
  });
});

describe.skipIf(!can)('the item in the tab you are looking at', PAGE, () => {
  it('is marked in the tree', async () => {
    await open({ data: SAVED });
    const marked = (): Promise<string[]> => w.page.$$eval('#collectionTree .node.on', (n) => n.map((b) => b.textContent!));
    await w.page.click('.collhead .icon >> nth=0');
    await w.page.click('#collectionTree >> text=checks');
    await w.page.click('#collectionTree >> text=web logs');
    await expect.poll(marked).toEqual(['web logs']);
    await w.page.click('#newTab');
    await expect.poll(marked).toEqual([]);
    await w.page.click('#collectionTree >> text=nodes');
    await expect.poll(marked).toEqual(['nodes']);
    await w.page.click('.reqtab >> text=web logs');
    await expect.poll(marked).toEqual(['web logs']);
    // Also after its folder was closed and opened again.
    await w.page.click('#collectionTree >> text=checks');
    expect(await marked()).toEqual([]);
    await w.page.click('#collectionTree >> text=checks');
    expect(await marked()).toEqual(['web logs']);
  });
});

describe.skipIf(!can)('the search above the history', PAGE, () => {
  /** Runs as the engine leaves them, the first one longest ago. */
  const runs = (commands: string[]): Record<string, string> => Object.fromEntries(commands.flatMap((command, i) => {
    const id = `${1_700_000_000_000 + i}-deadbeef`;
    const summary = { id, at: new Date(1_700_000_000_000 + i).toISOString(), command, targetId: i === 0 ? 'stage' : 'dev', exitCode: 0, timedOut: false, durationMs: 5, callCount: 1 };
    return [[`runs/${id}.json`, '{}'], [`runs/${id}.summary`, JSON.stringify(summary)]];
  }));
  const rows = (): Promise<number> => w.page.$$eval('#historyList .hist', (n) => n.length);

  it('reaches further back than the list, which says that there is more', async () => {
    await open({ data: runs(['kubectl delete pod web-1 -n shop', ...Array.from({ length: 149 }, () => 'kubectl get pods')]) });
    await w.page.click('[data-rail=history]');
    await expect.poll(rows).toBe(100);
    await search('WEB delete', '#findRun');
    await w.sees('#historyList', /^\s*●\s*delete pod web-1 -n shop\s*stage/);
    expect(await rows()).toBe(1);
    expect(await w.page.$$eval('#historyList mark', (n) => n.map((m) => m.textContent))).toEqual(['delete', 'web']);
    await search('stage', '#findRun');
    await expect.poll(() => w.page.$$eval('#historyList mark', (n) => n.map((m) => m.textContent))).toEqual(['stage']);
    await search('not something anybody ran', '#findRun');
    await w.sees('#historyList', /^Nothing you ran has/);
    await search('', '#findRun');
    await expect.poll(rows).toBe(100);
    await w.page.click('#historyList >> text=Show older ones');
    await expect.poll(rows).toBe(150);
    expect(await w.page.textContent('#historyList')).not.toMatch(/Show older ones/);
  });

  it('is there as soon as something ran, and not before', async () => {
    await open();
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /Nothing yet/);
    expect(await w.page.isVisible('#findRun')).toBe(false);
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#historyList', /get pods/);
    expect(await w.page.isVisible('#findRun')).toBe(true);
    await w.page.click('#findRun');
    await w.page.keyboard.type('pods');
    await w.page.keyboard.press('Enter');
    await expect.poll(() => w.page.$$eval('.reqtab', (n) => n.length)).toBe(2);
  });
});
