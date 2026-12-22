import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const bottom = (selector: string): Promise<number> => w.page.$eval(selector, (n) => n.getBoundingClientRect().bottom);

describe.skipIf(!can)('the sidebar', PAGE, () => {
  it('calls each part something else, on one line', async () => {
    await open();
    expect(await w.page.textContent('.rail-sec.cluster h2')).toMatch(/Clusters/);
    const tabs = await w.page.$$eval('.railtab', (n) => n.map((t) => [t.textContent, Math.round(t.getBoundingClientRect().top)] as const));
    expect(tabs.map((t) => t[0])).toEqual(['Collections', 'Env', 'Browse', 'History']);
    expect(new Set(tabs.map((t) => t[1])).size).toBe(1);
  });

  it('gives the clusters the room they need, and no more, until somebody drags it', async () => {
    await open();
    expect(await bottom('.rail-sec.cluster')).toBeLessThan(250);
    const handle = (await w.page.locator('#splitRail').boundingBox())!;
    await w.page.mouse.move(handle.x + 40, handle.y + 2);
    await w.page.mouse.down();
    await w.page.mouse.move(handle.x + 40, 500, { steps: 4 });
    await w.page.mouse.up();
    await expect.poll(() => bottom('.rail-sec.cluster')).toBeGreaterThan(450);
    await w.page.waitForResponse((r) => r.url().endsWith('/v1/prefs') && r.request().method() === 'PUT');
    await w.reload();
    await expect.poll(() => bottom('.rail-sec.cluster')).toBeGreaterThan(450);
    await w.page.dblclick('#splitRail');
    await expect.poll(() => bottom('.rail-sec.cluster')).toBeLessThan(250);
  });

  it('never lets many clusters push the collections out', async () => {
    await open({ contexts: Array.from({ length: 30 }, (_, i) => ({ name: `cluster-${i}` })) });
    expect(await bottom('.rail-sec.cluster')).toBeLessThan(520);
    expect(await w.page.isVisible('#newCollection')).toBe(true);
  });

  it('shows the examples until there is something of your own', async () => {
    await open();
    await w.sees('#collectionTree', /Examples.*pods in kube-system/s);
    await w.page.click('#newCollection');
    await w.sees('#collectionTree', /Nothing in it yet/);
    expect(await w.page.textContent('#collectionTree')).not.toMatch(/Examples/);
  });

  it('shows what an assistant added to an open collection, once somebody looks', async () => {
    const file = (names: string[]): string => JSON.stringify({
      schema: 1, name: 'Checks', items: names.map((name, i) => ({ id: `r${i}`, type: 'request', name, text: 'kubectl get pods' })),
    });
    await open({ data: { 'collections/checks-1.yaml': file(['pods']) } });
    await w.page.click('.collhead .icon');
    await w.sees('#collectionTree', /pods/);
    fs.writeFileSync(w.dataFile('collections/checks-1.yaml'), file(['pods', 'nodes too']));
    await w.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await w.sees('#collectionTree', /nodes too/);
  });

  it('reads the cluster when Browse is opened', async () => {
    await open();
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /configmaps/);
  });

  it('does not keep one cluster’s objects ticked for another', async () => {
    await open({
      contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'dev',
      rules: [{ match: '^get configmaps .*-o name', stdout: 'configmap/one\nconfigmap/two\n' }],
    });
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /configmaps/);
    await w.page.click('#clusterTypes >> text=configmaps');
    await w.sees('#clusterTypes', /two/);
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestCount', /2/);
    const again = w.page.waitForResponse((r) => r.url().includes('prod') && r.url().includes('/inventory'));
    await w.page.selectOption('#targetPick', { label: 'prod · default' });
    await again;
    await w.sees('#ingestCount', /0/);
    await w.sees('#clusterTypes', /configmaps/);
    expect(await w.page.textContent('#clusterTypes')).not.toMatch(/two/);
  });
});

describe.skipIf(!can)('what the bar says', PAGE, () => {
  it('nothing, while the fields and the line agree', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.sees('#caps', /^\s*Pod\s+get: lists every object of this type\s*$/);
    expect((await w.page.textContent('#syncText'))!.trim()).toBe('');
  });

  it('that a line is more than the fields can show, and still runs', async () => {
    await open();
    await w.type('kubectl get pods web-1 web-2');
    await w.sees('#syncText', /fields cannot show this one.*runs as typed/);
    expect(await w.page.innerText('body')).not.toMatch(/dispatch/);
  });

  it('which kubectl it is, with the rest a click away', async () => {
    await open();
    await w.sees('#binaryLine', /^kubectl v1\.36\.1$/);
    expect(await w.page.getAttribute('#binaryLine', 'title')).toMatch(/bin\/kubectl/);
    await w.page.click('#binaryLine');
    await w.sees('#ppane-kubectl', /./);
    expect(await w.page.isVisible('#prefsDialog')).toBe(true);
  });

  it('the names there are, when somebody goes to type one', async () => {
    await open({ rules: [{ match: '^get pods .*-o name', stdout: 'pod/web-1\npod/web-2\n' }] });
    await w.type('kubectl describe pods');
    await w.sees('#caps', /Pod/);
    await w.page.focus('#fName');
    await expect.poll(() => w.page.$$eval('#names option', (o) => o.map((x) => (x as HTMLOptionElement).value))).toEqual(['web-1', 'web-2']);
    const asked = w.ran().length;
    await w.page.focus('#literal');
    await w.page.focus('#fName');
    await w.page.waitForTimeout(300);
    expect(w.ran().length).toBe(asked);
  });
});

describe.skipIf(!can)('the editor', PAGE, () => {
  it('says nothing while there is nothing to say', async () => {
    await open();
    await w.page.click('[data-tab=editor]');
    await w.sees('#problemCount', /none/);
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('ControlOrMeta+Home');
    await w.page.keyboard.type('# a comment');
    await w.page.keyboard.press('Control+Space');
    await w.page.waitForTimeout(700);
    expect(await w.page.isVisible('#completionNote')).toBe(false);
  });
});
