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
    // The same words are 18 pixels wider in the fonts on Linux, so on a Mac there has to be room for that.
    if (process.platform !== 'darwin') return;
    const [last, refresh] = await Promise.all(['.railtab:last-child', '#refreshRail'].map((q) => w.page.locator(q).boundingBox()));
    expect(refresh!.x - (last!.x + last!.width)).toBeGreaterThan(20);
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
    await w.kept('cluster', await w.page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue('--cluster-h'))));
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

  it('closes a collection that could not be read, and says why', async () => {
    await open({ data: { 'collections/checks-1.yaml': JSON.stringify({ schema: 1, name: 'Checks', items: [] }) } });
    await w.sees('.collhead .icon >> nth=0', /▸/);
    await w.page.route('**/v1/collections/checks-1', (r) => r.fulfill({ status: 500, json: { reason: 'the disk is gone' } }));
    await w.page.click('.collhead .icon >> nth=0');
    await w.sees('#footSays', /^the collection checks-1 could not be read — the disk is gone$/);
    expect(await w.page.textContent('#collectionTree')).toMatch(/▸(?!.*Reading)/s);
  });

  it('says that it is refreshing, long enough to be seen', async () => {
    await open();
    for (const id of ['#refreshRail', '#refreshTargets']) {
      const busy = await w.page.$eval(id, (b) => { (b as HTMLElement).click(); return b.getAttribute('aria-busy'); });
      expect(busy, id).toBe('true');
      await refreshed(id);
    }
  });

  it('reads the cluster when Browse is opened', async () => {
    await open();
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /configmaps/);
  });

  it('does not keep one cluster’s objects ticked for another', async () => {
    await open({
      contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'dev',
      rules: [{ match: '^get .*configmaps -n .*-o name', stdout: 'configmap/one\nconfigmap/two\n' }],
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
    await w.sees('#caps', /^\s*Pod\s+get: lists them all, or shows the one you name\s*$/);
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
    await w.sees('#problemCount', /^not checked$/);
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('ControlOrMeta+Home');
    await w.page.keyboard.type('# a comment');
    await w.page.keyboard.press('Control+Space');
    await w.page.waitForTimeout(700);
    expect(await w.page.isVisible('#footSays')).toBe(false);
  });
});

/** The refresh that was started is done, and what it read is on screen. */
const refreshed = (id = '#refreshRail'): Promise<void> => expect.poll(() => w.page.getAttribute(id, 'aria-busy')).toBe('false');
/** What the sidebar shows of the collections, a line for each row, folders with their arrow and count. */
const tree = (): Promise<string[]> => w.page.$$eval('#collectionTree .folder, #collectionTree .itemrow .leaf', (rows) =>
  rows.filter((r) => (r as HTMLElement).offsetParent !== null).map((r) => [...r.childNodes].map((n) => n.textContent).join(' ').trim()));
const row = (name: string): string => `#collectionTree .folder:has(span:text-is("${name}"))`;
const folder = (name: string): Promise<void> => w.page.click(row(name));

describe.skipIf(!can)('the folders of a collection', PAGE, () => {
  const collection = (items: [string, string][]): LaunchOptions => ({
    data: {
      'collections/mine-1.yaml': JSON.stringify({
        schema: 1, name: 'Mine', items: items.map(([name, folder]) => ({ id: name, type: 'request', name, text: 'kubectl get pods', folder })),
      }),
    },
  });

  it('are closed until somebody opens one, and say how much is in them', async () => {
    await open(collection([['x', 'web/checks'], ['y', 'web/checks'], ['z', 'web'], ['v', 'web-old'], ['loose', '']]));
    await w.page.click('.collhead .icon');
    await expect.poll(tree).toEqual(['▾ top level 1', 'loose', '▸ web 3', '▸ web-old 1']);
    await folder('web');
    expect(await tree()).toEqual(['▾ top level 1', 'loose', '▾ web 3', 'z', '▸ checks 2', '▸ web-old 1']);
    await folder('checks');
    expect(await tree()).toEqual(['▾ top level 1', 'loose', '▾ web 3', 'z', '▾ checks 2', 'x', 'y', '▸ web-old 1']);
    // As they were left, after the list is read again.
    await folder('top level');
    await w.page.click('#refreshRail');
    await refreshed();
    expect(await tree()).toEqual(['▸ top level 1', '▾ web 3', 'z', '▾ checks 2', 'x', 'y', '▸ web-old 1']);
    await w.page.focus(row('web'));
    await w.page.keyboard.press('Enter');
    expect(await tree()).toEqual(['▸ top level 1', '▸ web 3', '▸ web-old 1']);
    expect(await w.page.evaluate(() => document.activeElement?.getAttribute('aria-expanded'))).toBe('false');
  });

  it('open by themselves when there is nothing else to pick from', async () => {
    await open(collection([['x', 'web/checks'], ['y', 'web/checks']]));
    await w.page.click('.collhead .icon');
    await expect.poll(tree).toEqual(['▾ web 2', '▾ checks 2', 'x', 'y']);
  });

  it('open for an item that is moved into one', async () => {
    await open(collection([['loose', ''], ['other', ''], ['x', 'web/checks'], ['y', 'api']]));
    await w.page.click('.collhead .icon');
    await expect.poll(tree).toEqual(['▾ top level 2', 'loose', 'other', '▸ api 1', '▸ web 1']);
    await w.page.focus('[data-grip=other]');
    await w.page.keyboard.press('ArrowDown');
    await expect.poll(tree).toEqual(['▾ top level 1', 'loose', '▾ api 2', 'other', 'y', '▸ web 1']);
    await w.page.focus('[data-grip=other]');
    await w.page.keyboard.press('End');
    await expect.poll(tree).toEqual(['▾ top level 1', 'loose', '▾ api 1', 'y', '▾ web 2', '▾ checks 2', 'x', 'other']);
  });
});

describe.skipIf(!can)('a refresh of the sidebar', PAGE, () => {
  it('shows what changed on disk, in the collections that are open and in the ones opened later', async () => {
    const file = (name: string, item: string): string => JSON.stringify({ schema: 1, name, items: [{ id: 'x', type: 'request', name: item, text: 'kubectl get pods', folder: '' }] });
    await open({ data: { 'collections/a-1.yaml': file('A', 'old a'), 'collections/b-2.yaml': file('B', 'old b') } });
    const arrow = (n: number): Promise<void> => w.page.locator('.collhead .icon:first-child').nth(n).click();
    await arrow(0);
    await expect.poll(tree).toEqual(['old a']);
    await arrow(1);
    await expect.poll(tree).toEqual(['old a', 'old b']);
    await arrow(1);
    await expect.poll(tree).toEqual(['old a']);
    fs.writeFileSync(w.dataFile('collections/a-1.yaml'), file('A', 'new a'));
    fs.writeFileSync(w.dataFile('collections/b-2.yaml'), file('B', 'new b'));
    await w.page.click('#refreshRail');
    await refreshed();
    expect(await tree()).toEqual(['new a']);
    await arrow(1);
    await expect.poll(tree).toEqual(['new a', 'new b']);
  });

  const many = Array.from({ length: 80 }, (_, i) => `n${i}`);
  it.each([
    ['collections', 'collections/mine-1.yaml', { schema: 1, name: 'Mine', items: many.map((name) => ({ id: name, type: 'request', name, text: 'kubectl get pods', folder: '' })) }],
    ['environments', 'environments/mine-1.yaml', { schema: 1, name: 'Mine', values: Object.fromEntries(many.map((name) => [name, 'x'])) }],
  ])('leaves the %s where they are while they are read', async (list, file, content) => {
    await open({ data: { [file]: JSON.stringify(content) } });
    await w.page.click(`[data-rail=${list}]`);
    await w.page.locator(`#${list} .group .icon`).first().click();
    const look = (): Promise<{ height: number; scrolled: number; text: string }> => w.page.$eval(`#${list}`, (n) => ({ height: n.scrollHeight, scrolled: n.scrollTop, text: n.textContent ?? '' }));
    await expect.poll(async () => (await look()).height).toBeGreaterThan(1500);
    await w.page.$eval(`#${list}`, (n) => { n.scrollTop = 600; });
    const before = await look();
    expect(before.scrolled).toBe(600);

    let answer = (): void => {};
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const asked = w.page.waitForRequest((q) => q.url().endsWith(`/v1/${list}/mine-1`));
    await w.page.route(`**/v1/${list}/mine-1`, async (route) => { await held; await route.continue(); });
    await w.page.click('#refreshRail');
    await asked;
    expect(await look()).toEqual(before);
    answer();
    await refreshed();
    expect(await look()).toEqual(before);
  });
});

describe.skipIf(!can)('Select all over a namespace', PAGE, () => {
  const ALL = '^get deployments.apps,services,configmaps -n kube-system -o name$';
  const group = (type: string): string => `#clusterTypes .group:has(.node span:text-matches("^. ${type}$"))`;
  const browse = async (rules: LaunchOptions['rules']): Promise<void> => {
    await open({ rules });
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /In kube-system[^]*deployments[^]*configmaps[^]*Cluster-wide[^]*namespaces/);
  };

  it('ticks what somebody made in it, and leaves the rest to be ticked by hand', async () => {
    await browse([
      { match: ALL, stdout: 'configmap/app\nconfigmap/kube-root-ca.crt\ndeployment.apps/web\n' },
      { match: '^get pods .*-o name', stdout: 'pod/web-1\npod/web-2\n' },
      { match: '^get namespaces -o name', stdout: 'namespace/shop\n' },
    ]);
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestCount', /^2$/);
    await w.sees('#ingestLimitHint', /^all of kube-system, without what the cluster makes itself/);
    expect(w.ran().filter((c) => /-o name$/.test(c) && !c.startsWith('get ns'))).toHaveLength(1);
    await w.sees(group('configmaps'), /configmaps2.*app.*kube-root-ca/);
    // A type there is none of stays folded, or the ones there are get lost between them.
    await w.sees(group('services'), /services0/);
    expect(await w.page.isVisible(group('services') + ' .objects')).toBe(false);
    await w.page.click(group('pods') + ' .mini');
    await w.sees('#ingestCount', /^4$/);
    await w.page.click(group('namespaces') + ' .mini');
    await w.sees('#ingestCount', /^5$/);
    await w.sees(group('namespaces') + ' .mini', /^Untick all$/);
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestCount', /^0$/);
  });

  it('goes on saying what it ticked until a tick changes, also when something else is saved', async () => {
    await browse([{ match: ALL, stdout: 'deployment.apps/one\ndeployment.apps/two\n' }]);
    const says = (): Promise<string | null> => w.page.textContent('#ingestLimitHint');
    await w.page.click('#selectAllBtn');
    await expect.poll(says).toMatch(/^all of kube-system/);
    await w.page.click('#footLog');
    await w.kept('open', 'log');
    // What the app remembers by itself is not something you saved.
    expect(await w.page.textContent('#prefsStatus')).toBe('');
    expect(await says()).toMatch(/^all of kube-system/);
    await w.page.click(group('deployments') + ' .pick >> nth=0');
    await w.sees('#ingestCount', /^1$/);
    expect(await says()).not.toMatch(/all of/);
  });

  it('finds out which of them it was when something could not be listed', async () => {
    const no = 'Error from server (Forbidden): configmaps is forbidden\n';
    await browse([
      { match: ALL, stdout: 'deployment.apps/web\n', stderr: no, exit: 1 },
      { match: '^get deployments.apps -n kube-system -o name$', stdout: 'deployment.apps/web\n' },
      { match: '^get configmaps -n kube-system -o name$', stderr: no, exit: 1 },
      { match: '^get services -n kube-system -o name$', stdout: '' },
    ]);
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestCount', /^1$/);
    await w.sees(group('configmaps'), /could not all be listed.*configmaps is forbidden/);
    expect(await w.page.textContent(group('deployments'))).not.toMatch(/forbidden/);
  });

  it('says so when nobody made anything in it', async () => {
    await browse([{ match: ALL, stdout: 'configmap/kube-root-ca.crt\n' }]);
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestLimitHint', /^kube-system has nothing in it but what the cluster makes itself$/);
    expect(await w.page.textContent('#ingestCount')).toBe('0');
  });
});

describe.skipIf(!can)('Browse, for somebody who may only use one namespace', PAGE, () => {
  const may = (what: string): string => `Resources Non-Resource URLs Resource Names Verbs\n${what}\n`;
  const limited: LaunchOptions = { rules: [
    { match: '^auth can-i --list -n shop', stdout: may('*.* [] [] [*]') },
    { match: '^auth can-i --list', stdout: may('selfsubjectreviews.authentication.k8s.io [] [] [create]') },
    { match: '^get .*configmaps -n shop -o name', stdout: 'configmap/one\nconfigmap/two\n' },
    { match: '^get .*-o name', stdout: '' },
  ] };

  it('says why there is nothing, and reads the namespace you type', async () => {
    await open(limited);
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterNote', /may not list anything in the namespace kube-system/);
    await w.page.fill('#fBrowseNamespace', 'shop');
    await w.page.keyboard.press('Enter');
    await w.sees('#clusterTypes', /configmaps/);
    expect(await w.page.isVisible('#clusterNote')).toBe(false);
  });

  it('does not say that there is none of something it could not list', async () => {
    await open({ rules: [{ match: '^get configmaps .*-o name', stderr: 'Error from server (Forbidden): configmaps is forbidden\n', exit: 1 }] });
    await w.page.click('[data-rail=cluster]');
    await w.page.click('#clusterTypes >> text=configmaps');
    await w.sees('#clusterTypes', /could not all be listed.*configmaps is forbidden/);
    expect(await w.page.textContent('#clusterTypes')).not.toMatch(/No configmaps here/);
  });

  it('ticks what is in that namespace when Select all is what you click next', async () => {
    await open(limited);
    await w.page.click('[data-rail=cluster]');
    await w.page.waitForSelector('#selectAllBtn:enabled');
    await w.page.click('#fBrowseNamespace');
    await w.page.keyboard.type('shop');
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestCount', /^2$/);
  });
});

describe.skipIf(!can)('a cluster that decides itself what you may do, like GKE', PAGE, () => {
  it('offers everything, and leaves the no to the cluster', async () => {
    await open({ rules: [{
      match: '^auth can-i --list',
      stdout: 'Resources Non-Resource URLs Resource Names Verbs\nselfsubjectreviews.authentication.k8s.io [] [] [create]\n',
      stderr: 'Warning: the list may be incomplete: webhook authorizer does not support user rule resolution\n',
    }] });
    await w.page.fill('#fKind', 'pods');
    await w.sees('#caps', /Pod/);
    expect(await w.page.$$eval('#fVerb option', (all) => all.filter((o) => (o as HTMLOptionElement).disabled || /RBAC|permission/.test(o.textContent!)).map((o) => o.textContent))).toEqual([]);
    expect(await w.page.textContent('#caps')).not.toMatch(/may|allow/);
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /configmaps/);
    expect(await w.page.isVisible('#clusterNote')).toBe(false);
  });
});

describe.skipIf(!can)('a namespace typed in Browse', PAGE, () => {
  const may = (what: string): string => `Resources Non-Resource URLs Resource Names Verbs\n${what}\n`;

  it('is where the type you click next is read, though the list is drawn again meanwhile', async () => {
    await open({ rules: [
      { match: '^auth can-i --list -n shop', stdout: may('*.* [] [] [*]'), delayMs: 700 },
      { match: '^get configmaps .*-n shop .*-o name', stdout: 'configmap/one\nconfigmap/two\n' },
      { match: '^get .*-o name', stdout: '' },
    ] });
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /configmaps/);
    await w.page.click('#fBrowseNamespace');
    await w.page.keyboard.type('shop');
    await w.page.click('#clusterTypes >> text=configmaps');
    await w.sees('#clusterTypes', /two/);
  });

  it('is not undone by an earlier one that takes longer', async () => {
    await open({ rules: [
      { match: '^auth can-i --list -n slow', stdout: may('*.* [] [] [*]'), delayMs: 1500 },
      { match: '^auth can-i --list -n shop', stdout: may('configmaps [] [] [list]') },
    ] });
    await w.page.click('[data-rail=cluster]');
    await w.sees('#clusterTypes', /deployments/);
    const late = w.page.waitForResponse((r) => r.url().includes('/inventory') && (r.request().postData() ?? '').includes('slow'));
    for (const namespace of ['slow', 'shop']) {
      await w.page.fill('#fBrowseNamespace', namespace);
      await w.page.keyboard.press('Enter');
    }
    await expect.poll(() => w.page.textContent('#clusterTypes')).not.toMatch(/deployments/);
    await late;
    await w.page.waitForTimeout(100);
    expect(await w.page.textContent('#clusterTypes')).toMatch(/configmaps/);
    expect(await w.page.textContent('#clusterTypes')).not.toMatch(/deployments/);
  });
});

describe.skipIf(!can)('what comes out of a cluster', PAGE, () => {
  it('is filed by namespace and type, and not as one long list', async () => {
    const object = (apiVersion: string, kind: string, name: string, namespace?: string): object =>
      ({ apiVersion, kind, metadata: { name, ...(namespace && { namespace }) } });
    const list = (...items: object[]): string => JSON.stringify({ apiVersion: 'v1', kind: 'List', items });
    await open({
      rules: [
        { match: '^get configmaps .*-o name', stdout: 'configmap/one\nconfigmap/two\n' },
        { match: '^get deployments\\S* .*-o name', stdout: 'deployment.apps/web\n' },
        { match: '^get nodes .*-o name', stdout: 'node/n1\n' },
        { match: '^get .*nodes/n1', stdout: list(object('v1', 'Node', 'n1')) },
        { match: '^get .*configmaps/one', delayMs: 700, stdout: list(object('v1', 'ConfigMap', 'one', 'default'), object('v1', 'ConfigMap', 'two', 'default'), object('apps/v1', 'Deployment', 'web', 'default')) },
      ],
    });
    await w.page.click('[data-rail=cluster]');
    for (const type of ['configmaps', 'deployments', 'nodes']) {
      await w.page.click(`#clusterTypes .group-head:has-text("${type}") .mini`);
    }
    await w.sees('#ingestCount', /4/);
    await w.page.click('#ingestSelected');
    await w.sees('#footSays', /^reading 4 objects from dev…$/);
    await expect.poll(tree).toEqual(['▸ cluster-wide 1', '▸ default 3']);
    await folder('default');
    expect(await tree()).toEqual(['▸ cluster-wide 1', '▾ default 3', '▸ configmaps 2', '▸ deployments 1']);
    await folder('configmaps');
    // The folders say the rest, and next to a long type or namespace there is no room for the name.
    expect((await tree()).slice(3, 5)).toEqual(['one', 'two']);
    expect(await w.page.getAttribute('#collectionTree .leaf:has-text("one")', 'title')).toContain('ConfigMap one in default');
  });

  it('says its type and namespace when it is in another folder, and lines up with the rest', async () => {
    const manifest = (kind: string, name: string): object => ({
      id: name, type: 'manifest', name, folder: '', apiVersion: 'v1', kind, namespace: 'shop', applied: [], reformatted: false, notes: [], text: `kind: ${kind}\n`,
    });
    await open({ data: { 'collections/mine-1.yaml': JSON.stringify({ schema: 1, name: 'Mine', items: [manifest('ConfigMap', 'a'), manifest('Service', 'b-longer')] }) } });
    await w.page.click('.collhead .icon');
    await expect.poll(tree).toEqual(['ConfigMap shop/a', 'Service shop/b-longer']);
    const [first, second] = await w.page.$$eval('#collectionTree .leaf .kind', (kinds) => kinds.map((k) => k.getBoundingClientRect().x));
    expect(first).toBe(second);
  });

  it('is complete, or it says at the bottom how much of it is there, and in the Log what is missing', async () => {
    await open({
      rules: [
        { match: '^get configmaps .*-o name', stdout: 'configmap/one\nconfigmap/two\n' },
        {
          match: '^get .*configmaps/one', exit: 1, stderr: 'Error from server (NotFound): configmaps "two" not found\n',
          stdout: JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'one', namespace: 'default' } }),
        },
      ],
    });
    await w.page.click('[data-rail=cluster]');
    await w.page.click('#clusterTypes .group-head:has-text("configmaps") .mini');
    await w.sees('#ingestCount', /2/);
    await w.page.click('#ingestSelected');
    await expect.poll(tree).toContainEqual(expect.stringContaining('default 1'));
    await w.sees('#footSays', /^1 of 2 objects ingested into dev/);
    expect(await w.page.getAttribute('#footSays', 'class')).toBe('bad');
    await w.page.click('#footSays');
    await w.sees('#log .logline:has-text("ingested into")', /1 of 2 objects could not be read.*"two" not found/s);
  });
});
