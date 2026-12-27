/** A map: how what is in a namespace or in a collection belongs together, as a drawing. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { asked, askedBy, deployment, from, ingress, letsIn, node, nodes, plain, policy, podsOf, service, shop, space, workload, written, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, launch, PAGE, type LaunchOptions, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(() => w?.close());
afterAll(closeBrowser);

const ON_DEMO: LaunchOptions = { contexts: [{ name: 'demo', namespace: 'shop' }], rules: clusterOf(shop), viewport: { width: 1500, height: 950 } };
type Written = { apiVersion?: string; kind: string; metadata: { name: string; namespace?: string } };
/** The same shop as somebody would have it in a collection. */
const SHOP_FILE = JSON.stringify({
  schema: 1, name: 'Shop',
  items: (written as Written[]).map((o) => ({
    type: 'manifest', id: `${o.kind}/${o.metadata.name}`, name: o.metadata.name, folder: `${o.kind}s`, apiVersion: o.apiVersion ?? 'v1', kind: o.kind,
    namespace: o.metadata.namespace ?? '', applied: [], reformatted: false, notes: [], text: JSON.stringify(o),
  })),
});

type Answer = { things: { id: string; kind: string }[] };
/** Gets what the engine answered, when a test wants to compare. */
let asks: (answer: Answer) => void = () => undefined;
/** The map of the namespace shop, the way somebody opens it. */
async function openShop(opts: LaunchOptions = ON_DEMO, listens = false): Promise<void> {
  w = await launch(opts);
  if (listens) w.page.on('response', (r) => { if (r.url().endsWith('/map')) void r.json().then(asks); });
  await w.page.click('[aria-label="More for the namespace shop"]');
  await w.page.click('.menu :text("Show as a map")');
  await w.sees('#tabStrip .on', /Map of shop/);
  await w.sees('#mapPaper', /checkout/);
}
/** The map of a namespace with this in it, in this view. */
async function openWith(objects: Json[], view: string, { rules = [], ...more }: LaunchOptions = {}): Promise<void> {
  w = await launch({ ...ON_DEMO, rules: [...rules, ...clusterOf(objects)], ...more });
  await w.page.click('[aria-label="More for the namespace shop"]');
  await w.page.click('.menu :text("Show as a map")');
  await w.sees('#mapRead', /objects/);
  await w.page.click(`#mapViews :text-is("${view}")`);
}
/** The words in the drawing that lie over other words, or fall outside of it. Letters are less high than their box. */
const tangled = () => w.page.evaluate(() => {
  const svg = document.querySelector('#mapPaper > svg')!, whole = svg.getBoundingClientRect();
  const all = [...svg.querySelectorAll('text')].filter((n) => n.textContent !== '').map((n) => { const { left, right, top, height } = n.getBoundingClientRect(); return { words: n.textContent, left, right, top: top + height * 0.22, bottom: top + height * 0.8 }; });
  const out = all.filter((a) => a.left < whole.left - 1 || a.right > whole.right + 1 || a.top < whole.top - 1 || a.bottom > whole.bottom + 1).map((a) => `${a.words} falls off`);
  const over = all.flatMap((a, i) => all.slice(i + 1).filter((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5).map((b) => `${a.words} is over ${b.words}`));
  return [...out, ...over];
});
/** What isn't faded, of what stands on its own. */
const lit = () => w.page.$$eval('#mapPaper > svg > [data-id]:not(.back)', (all) => all.map((n) => n.getAttribute('data-id')!).sort());
/** Put the pointer on a line, where it is in the middle between the two. The box around a curve has little of it. */
async function pointAt(from: string, to: string): Promise<void> {
  const { x, y } = await w.page.$eval(`#mapPaper > svg > [data-from="${from}"][data-to="${to}"] > .hit`, (n) => {
    const path = n as unknown as SVGPathElement, on = path.getPointAtLength(path.getTotalLength() * 0.6).matrixTransform(path.getScreenCTM()!);
    return { x: on.x, y: on.y };
  });
  await w.page.mouse.move(x, y, { steps: 3 });
}
const drawn = (selector: string) => w.page.$$eval(`#mapPaper ${selector}`, (all) => all.map((n) => n.getAttribute('data-id') ?? `${n.getAttribute('data-from')}>${n.getAttribute('data-to')}`));

describe.skipIf(!can)('a map', PAGE, () => {
  it('opens from a namespace, and shows what comes in and who calls whom', async () => {
    await openShop();
    await w.sees('#mapRead', /^53 objects, read just now$/);
    await w.sees('#mapPaper', /checkout/);
    expect(await drawn('[data-id^="Deployment/"]')).toEqual(expect.arrayContaining(['Deployment/web', 'Deployment/checkout', 'Deployment/cart', 'Deployment/search', 'Deployment/redis']));
    expect(await drawn('[data-from="Deployment/web"]')).toEqual(expect.arrayContaining(['Deployment/web>Service/cart', 'Deployment/web>Service/search']));
    expect(await drawn('[data-from="Outside"]')).toEqual(['Outside>Door/203.0.113.10']);
    expect(await w.page.textContent('#mapPaper')).toMatch(/shop\.example\.com.*\/api\/checkout/s);
    // There is no command here to change or send.
    for (const gone of ['#literal', '#send', '[data-tab=response]', '#envPick']) expect([gone, await w.page.isVisible(gone)]).toEqual([gone, false]);
    expect(await w.page.isVisible('#targetPick')).toBe(true);
  });

  it('opens from a collection, and asks no cluster', async () => {
    w = await launch({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
    await w.page.click('[data-collection="shop-1"] .collhead .more');
    await w.page.click('.menu :text("Show as a map")');
    await w.sees('#tabStrip .on', /Map of Shop/);
    await w.sees('#mapRead', /objects, out of your own files$/);
    await w.sees('#mapPaper', /checkout/);
    expect(w.ran()).toEqual([]);
    expect(await w.page.isVisible('#targetPick')).toBe(false);
  });

  it('says what every symbol, colour and line in it stands for, and nothing else', async () => {
    await openShop();
    await w.sees('#mapLegend', /Objects.*Outside.*Front door.*Ingress.*Service.*Deployment.*StatefulSet.*CronJob/s);
    await w.sees('#mapLegend', /Colours.*web.*checkout.*cart.*all the others/s);
    await w.sees('#mapLegend', /Lines.*the way in.*named in its settings.*a rule blocks it.*nobody answers.*protocol and port/s);
    await w.sees('#mapLegend', /Pods.*ready.*doesn't get ready/s);
    expect(await w.page.textContent('#mapLegend')).not.toMatch(/ConfigMap|Secret|DaemonSet|on its way/);
    // The colour in the legend is the one in the drawing.
    const ofWeb = await w.page.$eval('#mapLegend dd:has-text("web") rect', (n) => getComputedStyle(n).fill);
    expect(await w.page.$$eval('#mapPaper [data-id="Deployment/web"] > rect', (all) => all.map((n) => getComputedStyle(n).fill))).toContain(ofWeb);
    await w.page.click('#mapViews :text-is("Parts")');
    await w.sees('#mapLegend', /ConfigMap.*Secret.*PersistentVolumeClaim/s);
    expect(await w.page.textContent('#mapLegend')).not.toMatch(/Front door|a rule blocks it/);
  });

  it('puts the legend away, and keeps it away', async () => {
    await openShop();
    await w.sees('#mapLegend', /Objects/);
    await w.page.click('#legendFold');
    expect(await w.page.isVisible('#mapLegend')).toBe(false);
    await expect.poll(() => (JSON.parse(fs.readFileSync(w.dataFile('prefs.json'), 'utf8')) as { mapLegend?: boolean }).mapLegend).toBe(false);
    await w.page.click('#mapViews :text-is("Parts")');
    expect(await w.page.isVisible('#mapLegend')).toBe(false);
    await w.page.click('#legendFold');
    await w.sees('#mapLegend', /ConfigMap/);
  });

  it('has everything of the namespace in Parts, once', async () => {
    const answered = new Promise<Answer>((resolve) => { asks = resolve; });
    await openShop(ON_DEMO, true);
    const answer = await answered;
    await w.page.click('#mapViews :text-is("Parts")');
    const there = await drawn('[data-id]');
    const expected = answer.things.filter((t) => !['Outside', 'Door', 'Host'].includes(t.kind)).map((t) => t.id).sort();
    expect([...there].sort()).toEqual(expected);
    // Several use db-login, so it stands beside them and says who.
    expect(await drawn('[data-id="Secret/db-login"] [data-from]')).toEqual(['Deployment/checkout>Secret/db-login', 'Deployment/cart>Secret/db-login', 'CronJob/report>Secret/db-login', 'StatefulSet/postgres>Secret/db-login']);
    // Only web uses web-settings, so that is in the band of web.
    expect(await drawn('[data-id="Deployment/web"] [data-id]')).toEqual(expect.arrayContaining(['Service/web', 'ConfigMap/web-settings', 'HorizontalPodAutoscaler/web', 'NetworkPolicy/web-in']));
  });

  it('says what something is when you point at it, and keeps what belongs to it', async () => {
    await openShop();
    await w.page.hover('#mapPaper [data-id="Deployment/cart"]');
    await w.sees('#mapSaid', /^web is set up to call cart\. And cart is set up to call redis\. It needs postgres too, but a rule keeps it out\.$/);
    await expect.poll(() => lit()).toEqual(['Deployment/cart', 'Deployment/redis', 'Deployment/web', 'StatefulSet/postgres']);
    expect((await drawn('[data-from]:not(.back)')).sort()).toEqual(['Deployment/cart>Service/postgres', 'Deployment/cart>Service/redis', 'Deployment/web>Service/cart']);
    // Off it again, and everything is back.
    await w.page.mouse.move(5, 5);
    await expect.poll(() => w.page.$$eval('#mapPaper .back', (all) => all.length)).toBe(0);
    await w.sees('#mapSaid', /What stands out/);
    // A line has a sentence of its own.
    await pointAt('Deployment/cart', 'Service/postgres');
    await w.sees('#mapSaid', /^cart needs postgres, on TCP port 5432: DB_HOST in its settings names it\. But the rule postgres-in only lets checkout, report and postgres in\.$/);
    expect(await lit()).toEqual(['Deployment/cart', 'StatefulSet/postgres']);
  });

  it('says what stands out, in the words of the view, and shows where', async () => {
    await openShop();
    await expect.poll(() => w.page.$$eval('#mapSaid .mapnote', (all) => all.map((n) => n.textContent)))
      .toEqual(['the Service search finds no pods', "a pod of checkout isn't ready", "cart can't reach postgres"]);
    await w.page.hover('#mapSaid :text("a pod of checkout")');
    await expect.poll(() => lit()).toEqual(expect.arrayContaining(['Deployment/checkout']));
    expect(await lit()).not.toContain('Deployment/redis');
    // The row itself doesn't change under the pointer.
    await w.sees('#mapSaid', /cart can't reach postgres/);
    await w.page.click('#mapViews :text-is("Parts")');
    await expect.poll(() => w.page.$$eval('#mapSaid .mapnote', (all) => all.map((n) => n.textContent)))
      .toEqual(["a pod of checkout isn't ready", 'no Service finds search', '4 share db-login', 'nothing uses old-banner']);
  });

  it('gets bigger and smaller, moves, and fits again', async () => {
    await openShop();
    const scale = async () => Number((await w.page.textContent('#mapScale'))!.replace('%', ''));
    const place = () => w.page.$eval('#mapPaper [data-id="Deployment/web"]', (n) => { const b = n.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width)]; });
    const [first, at] = [await scale(), await place()];
    await w.page.click('[aria-label="Bigger"]');
    expect(await scale()).toBeGreaterThan(first);
    await w.page.click('#mapFit');
    expect([await scale(), await place()]).toEqual([first, at]);
    // Drag the paper, and a click after that is no click on what is under it.
    const box = (await w.page.locator('#mapStage').boundingBox())!;
    await w.page.mouse.move(box.x + box.width / 2, box.y + box.height - 20);
    await w.page.mouse.down();
    await w.page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height - 60, { steps: 4 });
    await w.page.mouse.up();
    expect(await place()).toEqual([at[0]! + 60, at[1]! - 40, at[2]]);
    // The wheel moves it, and with Ctrl it zooms to where the pointer is.
    await w.page.mouse.wheel(0, 30);
    expect((await place())[1]).toBe(at[1]! - 70);
    await w.page.keyboard.down('Control');
    await w.page.mouse.wheel(0, -100);
    await w.page.keyboard.up('Control');
    await expect.poll(scale).toBeGreaterThan(first);
    // A window that changes only gets it to fit again if it did.
    await w.page.click('#mapFit');
    await w.page.setViewportSize({ width: 1100, height: 950 });
    await expect.poll(scale).toBeLessThan(first);
  });

  it('fits above what lies over it, also in a window that is wide and low', async () => {
    await openShop({ ...ON_DEMO, viewport: { width: 1700, height: 760 } });
    for (const view of ['Traffic', 'Parts', 'Access']) {
      await w.page.click(`#mapViews :text-is("${view}")`);
      await w.page.click('#mapFit');
      const [lowest, over] = await Promise.all([w.page.$$eval('#mapPaper [data-id]', (all) => Math.max(...all.map((n) => n.getBoundingClientRect().bottom))), w.page.$eval('#legendFold', (n) => n.getBoundingClientRect().top)]);
      expect([view, lowest < over]).toEqual([view, true]);
    }
  });

  it('is of the namespace and the cluster you pick, and gives everything the colour it had', async () => {
    const other = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'other' } };
    const mine = { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'shop' } };
    await openShop({ ...ON_DEMO, contexts: [{ name: 'demo', namespace: 'shop' }, { name: 'spare', namespace: 'shop' }], current: 'demo', rules: clusterOf([...shop, mine, other]) });
    await w.sees('#mapRead', /objects/);
    const colours = () => w.page.$$eval('#mapLegend dd', (all) => all.map((n) => [n.textContent, n.querySelector('rect')?.getAttribute('fill')]).filter(([, fill]) => /--map-\d/.test(fill ?? '')));
    const before = await colours();
    expect(before.length).toBe(6);
    // web is gone, with its pods: nobody else gets a new colour for that.
    const without = (shop as Written[]).filter((o) => !(['Deployment', 'Pod'].includes(o.kind) && o.metadata.name.startsWith('web')));
    w.rules(clusterOf([...without, mine, other]));
    await w.page.click('#mapRefresh');
    await expect.poll(async () => (await colours()).some(([name]) => name === 'web')).toBe(false);
    const after = Object.fromEntries(await colours()) as Record<string, string>;
    for (const [name, fill] of before) if (name !== 'web') expect([name, after[name!]]).toEqual([name, fill]);

    await w.page.selectOption('#mapOf', 'other');
    await w.sees('#tabStrip .on', /Map of other/);
    await w.sees('#mapPaper', /Nothing runs here/);
    await w.sees('#tree .node.child.on', /other/);
    await w.page.click('.node.child:has-text("shop")');
    await w.sees('#tabStrip .on', /Map of shop/);
    await w.sees('#mapPaper', /checkout/);
    const asked = () => w.signedInWith().length;
    const so = asked();
    await w.page.selectOption('#targetPick', { label: 'spare · shop' });
    await expect.poll(asked).toBeGreaterThan(so);
    await w.sees('#mapPaper', /checkout/);
    expect(await w.page.$$eval('#tabStrip .reqtab', (all) => all.length)).toBe(1);
  });

  it('has nothing from outside when nothing comes in', async () => {
    const [front, back] = [deployment('front', { env: { API: 'http://back' } }), deployment('back')];
    await openWith([front, back, service('back', 80), ...podsOf(front, ['a']), ...podsOf(back, ['a'])], 'Traffic');
    await w.sees('#mapPaper', /In front.*Behind that/);
    expect((await drawn('[data-id]')).sort()).toEqual(['Deployment/back', 'Deployment/front', 'Service/back']);
    expect(await w.page.textContent('#mapPaper')).not.toMatch(/outside|on their own/i);
  });

  it('has room for long names, in every view and in the middle', async () => {
    const long = (nr: number) => `a-very-long-name-for-something-that-runs-${nr}`, settings = 'the-settings-that-everybody-uses-all-the-time', host = 'a-very-long-host-name-for-some-shop.eu-west-1.example.com';
    const made = { files: { '/usr/share/some/deep/folder/with/settings': { configMap: settings } }, secrets: { A_LONG_NAME_FOR_A_PASSWORD: ['credentials-for-the-database-of-the-team', 'password'] as [string, string] } };
    const [one, two, own] = [deployment(long(1), { ...made, env: { THE_ADDRESS_OF_WHAT_IT_CALLS: `http://${long(2)}:8080` }, files: { ...made.files, '/data': { claim: long(1) + '-data' } }, pod: { serviceAccountName: long(1) } }), deployment(long(2), made), deployment('own', { files: { '/x': { claim: 'own-data' } } })];
    await openWith([
      one, two, own, ...[one, two, own].flatMap((d) => podsOf(d, ['ip-10-0-12-34.eu-west-1.compute.internal'])), node('ip-10-0-12-34.eu-west-1.compute.internal', 'eu-west-1a'),
      service(long(1), 80, 8080), service(long(2), 8080), service(long(2) + '-for-the-others', 9090, 9090, { selector: { app: long(2) } }), ingress('in-1', host, [['/a/very/long/path/that/goes/on/and/on', long(1)], ['/', long(2)]]), ingress('in-2', 'not-used.' + host, [['/', 'nobody']]),
      letsIn(long(1) + '-in', long(1), from(long(2)), 8080), plain('ConfigMap', settings), plain('ConfigMap', settings + '-of-before'),
    ], 'Traffic', { viewport: { width: 1280, height: 820 } });
    const middle = ['Deployment/' + long(1), 'Deployment/own', 'ConfigMap/' + settings, 'Ingress/in-1'];
    for (const view of ['Traffic', 'Parts', 'Placement', 'Access']) {
      await w.page.click(`#mapViews :text-is("${view}")`);
      await expect.poll(() => w.page.$$eval('#mapPaper [data-id]', (all) => all.length)).toBeGreaterThan(0);
      expect([view, await tangled()]).toEqual([view, []]);
      for (const id of middle) {
        if (view === 'Access' || (await drawn(`[data-id="${id}"]`)).length === 0) continue;
        await w.page.focus(`#mapPaper [data-id="${id}"]`);
        await w.page.keyboard.press('Enter');
        await expect.poll(() => w.page.isVisible('#mapBack')).toBe(true);
        expect([id, await tangled()]).toEqual([id, []]);
        await w.page.click('#mapBack');
      }
    }
  });

  it('says why there is nothing to see', async () => {
    w = await launch({ ...ON_DEMO, rules: [{ match: '^get [a-z.,]+ -n shop -o json$', stderr: 'Unable to connect to the server: dial tcp 10.0.0.1:6443: i/o timeout\n', exit: 1 }, ...clusterOf([])] });
    await w.page.click('[aria-label="More for the namespace shop"]');
    await w.page.click('.menu :text("Show as a map")');
    await w.sees('#mapUnread', /i\/o timeout/);
    expect(await w.page.textContent('#mapPaper')).not.toMatch(/Nothing runs here/);
    w.rules(clusterOf(shop));
    await w.page.click('#mapRefresh');
    await w.sees('#mapPaper', /checkout/);
    expect(await w.page.isVisible('#mapUnread')).toBe(false);
  });

  it('keeps its place when you look at another tab, and is there once', async () => {
    await openShop();
    await w.page.click('#mapViews :text-is("Parts")');
    await w.page.click('[aria-label="Bigger"]');
    const scale = await w.page.textContent('#mapScale');
    await w.page.click('#newTab');
    expect(await w.page.isVisible('#pane-map')).toBe(false);
    expect(await w.page.isVisible('#literal')).toBe(true);
    // The tree says it again for the command.
    await w.page.click('[aria-label="More for the namespace shop"]');
    await w.page.click('.menu :text("Show as a map")');
    await w.sees('#tabStrip .on', /Map of shop/);
    expect(await w.page.$$eval('#tabStrip .reqtab', (all) => all.length)).toBe(2);
    await expect.poll(() => w.page.$eval('#mapViews .on', (n) => n.textContent)).toBe('Parts');
    expect(await w.page.textContent('#mapScale')).toBe(scale);
  });

  it('lists the pods of a namespace from the same menu', async () => {
    w = await launch({ contexts: [{ name: 'demo', namespace: 'shop' }] });
    await w.page.click('[aria-label="More for the namespace shop"]');
    await w.page.click('.menu :text("List its pods")');
    await w.asked('get pods -n shop');
  });

  it('puts what you click in the middle, with everything one step away from it', async () => {
    await openShop();
    await w.page.click('#mapPaper [data-id="Deployment/checkout"] text:text-is("checkout")');
    await w.sees('#mapSaid', /^checkout gets what comes in for shop\.example\.com\/api\/checkout\./);
    expect((await drawn('> svg > [data-id]')).sort()).toEqual([
      'ConfigMap/prices', 'Deployment/checkout', 'HorizontalPodAutoscaler/checkout', 'Ingress/shop', 'NetworkPolicy/checkout-in', 'NetworkPolicy/metrics', 'NetworkPolicy/nobody-by-default',
      'Pod/checkout-6c8f9-a', 'Pod/checkout-6c8f9-b', 'Pod/checkout-6c8f9-c', 'Pod/checkout-6c8f9-d', 'Pod/checkout-6c8f9-e', 'PodDisruptionBudget/checkout',
      'Secret/db-login', 'Secret/payments-key', 'Service/checkout', 'Service/egress-proxy', 'Service/postgres', 'ServiceAccount/checkout',
    ]);
    expect(await drawn('[data-id="Secret/db-login"]')).toHaveLength(1);
    // Its settings are used by others too, and those are named beside them.
    expect(await w.page.textContent('#mapPaper [data-also="Secret/db-login"]')).toBe('cartreportpostgres');
    // A neighbour goes to the middle in turn, and says what a change to it means.
    await w.page.click('#mapPaper [data-id="Secret/db-login"] > text:text-is("db-login")');
    await w.sees('#mapSaid', /^checkout, cart, postgres and report use it\.$/);
    await w.sees('#mapPaper', /If you change it.*need a restart/s);
    expect((await drawn('> svg > [data-id]')).sort()).toEqual(['CronJob/report', 'Deployment/cart', 'Deployment/checkout', 'Secret/db-login', 'StatefulSet/postgres']);
    await w.page.click('#mapBack');
    await w.sees('#mapSaid', /What stands out/);
    expect(await drawn('[data-id="Outside"]')).toHaveLength(1);
  });

  it('shows in the middle what is the matter with it', async () => {
    await openShop();
    // From the row that says what stands out. The Service that doesn't find it is there, with what it looks for.
    await w.page.click('#mapSaid :text("the Service search finds no pods")');
    await w.sees('#mapSaid', /^The Service search looks for pods with app=search-api, and there are none\./);
    expect((await drawn('> svg > [data-id]')).sort()).toEqual(['Deployment/search', 'Deployment/web', 'Service/search']);
    await w.sees('#mapPaper', /has app=search(?!-)/);
    await w.page.click('#mapPaper [data-id="Deployment/search"]');
    await w.sees('#mapSaid', /^Nothing here gets to search\./);
    expect(await drawn('> svg > [data-id="Service/search"]')).toHaveLength(1);
    await w.page.click('#mapBack');
    await w.page.click('#mapSaid :text("a pod of checkout")');
    await w.page.hover('#mapPaper [data-id="Pod/checkout-6c8f9-e"] text:text-is("checkout-6c8f9-e")');
    await w.sees('#mapSaid', /^checkout-6c8f9-e isn't ready: no node can take it/);
    await w.page.click('#mapBack');
    await w.page.click('#mapSaid :text("cart can\'t reach postgres")');
    expect(await w.page.$$eval('#mapPaper .stop', (all) => all.map((n) => n.getAttribute('data-to')))).toEqual(['Service/postgres']);
  });

  it('shows the logs of what is in the middle, its manifest, and what else you can do with it', async () => {
    const web = (written as Written[]).find((o) => o.kind === 'Deployment' && o.metadata.name === 'web');
    await openShop({ ...ON_DEMO, rules: [{ match: '^get (-o yaml deployment web|deployments.apps/web) -n shop', stdout: JSON.stringify(web) }, ...clusterOf(shop)] });
    await w.page.click('#mapPaper [data-id="Deployment/web"] text:text-is("web")');
    await w.page.click('#mapActs :text("Show its logs")');
    await w.asked('logs deployment/web -n shop');
    // The map is still there, with the same thing in the middle.
    await w.page.click('#tabStrip :text("Map of shop")');
    await w.sees('#mapSaid', /^web gets what comes in/);
    await w.page.click('#mapActs :text("Open its manifest")');
    await expect.poll(() => w.page.isVisible('#pane-editor')).toBe(true);
    await w.sees('#liveNote', /Deployment web in shop/);
    await w.page.click('#tabStrip :text("Map of shop")');
    await w.page.click('#mapActs .more');
    await w.sees('.menu', /Describe.*Its pods.*Restart/s);
    await w.page.click('.menu :text("Describe")');
    await w.asked('describe deployment web -n shop');
    await w.page.click('#tabStrip :text("Map of shop")');
    await w.page.click('#mapActs .more');
    await w.page.click('.menu :text("Its pods")');
    await w.asked('get pods -n shop -l app=web');
    // Outside is nothing that can be opened, and neither is an address.
    await w.page.click('#tabStrip :text("Map of shop")');
    await w.page.click('#mapBack');
    await w.page.click('#mapPaper [data-id="Door/203.0.113.10"]');
    await w.sees('#mapSaid', /^What comes in on 203\.0\.113\.10/);
    expect(await w.page.$$eval('#mapActs button', (all) => all.length)).toBe(0);
  });

  it('opens the manifest in a collection, where there are no logs', async () => {
    w = await launch({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
    await w.page.click('[data-collection="shop-1"] .collhead .more');
    await w.page.click('.menu :text("Show as a map")');
    await w.page.click('#mapPaper [data-id="Deployment/web"] text:text-is("web")');
    await w.sees('#mapSaid', /^web gets what comes in/);
    expect(await w.page.$$eval('#mapActs button', (all) => all.map((n) => n.textContent))).toEqual(['Open its manifest']);
    await w.page.click('#mapActs :text("Open its manifest")');
    await w.sees('#tabStrip .on', /web/);
    await expect.poll(() => w.page.isVisible('#pane-editor')).toBe(true);
    // There is no file of what it only names.
    await w.page.click('#tabStrip :text("Map of Shop")');
    await w.page.click('#mapBack');
    await w.page.click('#mapViews :text-is("Parts")');
    await w.page.click('#mapPaper [data-id="Secret/db-login"] text:text-is("db-login")');
    await w.sees('#mapSaid', /use it/);
    expect(await w.page.$$eval('#mapActs button', (all) => all.length)).toBe(0);
  });

  it('can have one pod in the middle, with everything that goes for what made it', async () => {
    await openShop();
    await w.page.click('#mapPaper [data-id="Deployment/cart"] text:text-is("cart")');
    await w.page.click('#mapPaper [data-id="Pod/cart-6c8f9-b"] text:text-is("cart-6c8f9-b")');
    await w.sees('#mapSaid', /^cart-6c8f9-b is ready, on worker-3\.$/);
    expect((await drawn('> svg > [data-id]')).sort()).toEqual([
      'ConfigMap/prices', 'Deployment/cart', 'Deployment/web', 'NetworkPolicy/cart-in', 'NetworkPolicy/metrics', 'NetworkPolicy/nobody-by-default', 'Pod/cart-6c8f9-b',
      'Secret/db-login', 'Service/cart', 'Service/postgres', 'Service/redis',
    ]);
    await w.sees('#mapPaper', /makes it, and 1 more like it/);
    // Its lines are the ones of cart, and they come out of the pod.
    expect(await drawn('[data-from="Pod/cart-6c8f9-b"]')).toEqual(expect.arrayContaining(['Pod/cart-6c8f9-b>Service/redis', 'Pod/cart-6c8f9-b>Secret/db-login']));
    await w.page.hover('#mapPaper [data-id="Secret/db-login"] text:text-is("db-login")');
    await expect.poll(lit).toEqual(['Pod/cart-6c8f9-b', 'Secret/db-login']);
    await w.page.click('#mapActs :text("Show its logs")');
    await w.asked('logs pod/cart-6c8f9-b -n shop');
  });

  it('goes with the keyboard', async () => {
    await openShop();
    await w.page.focus('#mapLight');
    await w.page.keyboard.press('Tab');
    // Past what stands out, into the drawing, where the arrows go on from the first thing.
    for (const _ of [1, 2, 3]) await w.page.keyboard.press('Tab');
    const at = () => w.page.evaluate(() => document.activeElement?.getAttribute('data-id'));
    expect(await at()).toBe('Outside');
    await w.page.keyboard.press('ArrowRight');
    expect(await at()).toBe('Door/203.0.113.10');
    await w.sees('#mapSaid', /^What comes in on 203\.0\.113\.10 goes by the rules/);
    await w.page.keyboard.press('ArrowDown');
    await w.page.keyboard.press('ArrowDown');
    expect(await at()).toBe('Deployment/web');
    expect(await w.page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Deployment web');
    await w.page.keyboard.press('Enter');
    await w.sees('#mapSaid', /^web gets what comes in/);
    expect(await at()).toBe('Deployment/web');
    await w.page.keyboard.press('Escape');
    await w.sees('#mapBack', /Traffic/);
    await expect.poll(() => w.page.isVisible('#mapBack')).toBe(false);
    expect(await at()).toBe('Deployment/web');
    // One stop: Tab leaves the drawing again.
    await w.page.keyboard.press('Tab');
    expect(await w.page.evaluate(() => document.activeElement?.id)).toBe('legendFold');
  });

  describe('what you highlight', () => {
    const pick = (choice: string) => w.page.click(`#mapPick .mapopt:text-is("${choice}")`);
    const open = async () => { await openShop(); await w.page.click('#mapLight'); };
    const chips = () => w.page.$$eval('#mapSaid .picked', (all) => all.map((n) => n.textContent));
    const pressed = () => w.page.$$eval('#mapPick [aria-pressed="true"]', (all) => all.map((n) => n.textContent));
    const groups = () => w.page.$$eval('#mapPick section', (all) => all.map((n) => [n.querySelector('h4')!.textContent, ...[...n.querySelectorAll('.mapopt')].map((b) => b.textContent)]));

    it('has everything there is to pick in a drawing, and nothing else', async () => {
      await open();
      const { width } = (await w.page.locator('#mapStage').boundingBox())!;
      expect(await groups()).toEqual([
        ['What runs', 'web', 'checkout', 'cart', 'search', 'egress-proxy', 'report', 'redis', 'postgres'],
        ['Protocol and port', 'HTTP 80', 'HTTPS 443', 'TCP 443', 'HTTP 3128', 'TCP 5432', 'TCP 6379'],
        ['What stands out', 'finds no pods', 'a rule blocks it', "a pod isn't ready"],
      ]);
      await w.page.click('#mapViews :text-is("Parts")');
      expect((await groups()).map(([title]) => title)).toEqual(['What runs', 'Kind', 'What stands out']);
      // It stands beside the drawing and not over it.
      await w.page.click('#mapPick :text-is("Done")');
      expect((await w.page.locator('#mapStage').boundingBox())!.width).toBeGreaterThan(width + 200);
      expect(await w.page.isVisible('#mapPick')).toBe(false);
    });

    it('keeps everything lit that fits, also when you point at something else', async () => {
      await open();
      await pick('cart');
      await expect.poll(lit).toEqual(['Deployment/cart', 'Deployment/redis', 'Deployment/web', 'StatefulSet/postgres']);
      expect([await chips(), await pressed()]).toEqual([['cart×'], ['cart']]);
      // Another one of the same group adds to it.
      await pick('report');
      expect(await lit()).toEqual(['CronJob/report', 'Deployment/cart', 'Deployment/redis', 'Deployment/web', 'StatefulSet/postgres']);
      await w.page.hover('#mapPaper [data-id="Deployment/egress-proxy"] text:text-is("egress-proxy")');
      await w.sees('#mapSaid', /^checkout is set up to call egress-proxy/);
      expect(await lit()).toContain('Deployment/cart');
      expect(await w.page.$$eval('#mapPaper .peek', (all) => all.map((n) => n.getAttribute('data-id')))).toContain('Deployment/egress-proxy');
      // And it is what the row goes back to.
      await w.page.mouse.move(700, 20);
      await expect.poll(chips).toEqual(['cart×', 'report×']);
    });

    it('takes what fits every group, and leaves out what would leave nothing', async () => {
      await open();
      await pick('postgres');
      const off = () => w.page.$$eval('#mapPick .mapopt:disabled', (all) => all.map((n) => n.textContent));
      // Nothing gets to postgres over anything but its own port.
      expect(await off()).toEqual(['HTTP 80', 'HTTPS 443', 'TCP 443', 'HTTP 3128', 'TCP 6379', 'finds no pods', "a pod isn't ready"]);
      await pick('a rule blocks it');
      await expect.poll(lit).toEqual(['Deployment/cart', 'StatefulSet/postgres']);
      expect(await drawn('> svg > [data-from]:not(.back)')).toEqual(['Deployment/cart>Service/postgres']);
      // One of them out again, with the × on its chip.
      await w.page.click('#mapSaid .picked:has-text("a rule blocks it")');
      expect([await chips(), await pressed()]).toEqual([['postgres×'], ['postgres']]);
      expect(await lit()).toContain('CronJob/report');
      const clear = (await w.page.locator('#mapSaid :text-is("Clear")').boundingBox())!, [x, y] = [clear.x + clear.width / 2, clear.y + clear.height / 2];
      await w.page.mouse.click(x, y);
      await w.sees('#mapSaid', /What stands out/);
      expect(await off()).toEqual([]);
      // Now the pointer is on something else to point at. That only counts once it moves, or clearing would light something again.
      expect(await w.page.evaluate(([left, top]) => document.elementFromPoint(left!, top!)?.closest('.mapnote') !== null, [x, y])).toBe(true);
      await w.page.mouse.move(x + 1, y);
      expect(await drawn('.back')).toEqual([]);
      await w.page.mouse.move(x + 9, y);
      await expect.poll(() => drawn('.back')).not.toEqual([]);
    });

    it('takes everything on its way along, from outside to where it ends', async () => {
      await open();
      await pick('redis');
      expect(await lit()).not.toContain('Outside');
      await w.page.click('.mapwhole');
      await expect.poll(lit).toEqual(['Deployment/cart', 'Deployment/redis', 'Deployment/web', 'Door/203.0.113.10', 'Ingress/shop', 'Outside']);
      await w.sees('#mapSaid', /redis.*with everything on its way/);
    });

    it('goes along to the other view, and is still there with something else in the middle', async () => {
      await open();
      await pick('checkout');
      await pick('HTTP 80');
      await w.page.click('#mapPick :text-is("Done")');
      expect(await chips()).toEqual(['checkout×', 'HTTP 80×']);
      await w.page.click('#mapViews :text-is("Parts")');
      // There are no ports to pick there, so that one waits until you're back.
      expect(await chips()).toEqual(['checkout×']);
      expect((await lit()).filter((id) => /^(Deployment|StatefulSet|CronJob)\//.test(id))).toEqual(['Deployment/checkout']);
      await w.page.click('#mapPaper [data-id="Deployment/redis"] text:text-is("redis")');
      await w.sees('#mapSaid', /^cart is set up to call redis/);
      expect(await drawn('.back')).toEqual([]);
      expect(await w.page.isVisible('#mapLight')).toBe(false);
      await w.page.click('#mapBack');
      expect(await chips()).toEqual(['checkout×']);
      await w.page.click('#mapViews :text-is("Traffic")');
      expect(await chips()).toEqual(['checkout×', 'HTTP 80×']);
    });
  });

  describe('who may talk to whom', () => {
    const show = (objects: Json[] = shop, more: LaunchOptions = {}) => openWith(objects, 'Access', more);
    const cell = (who: string, whom: string) => `#mapPaper .cell[data-from="${who}"][data-to="${whom}"]`, box = (who: string, whom: string) => `${cell(who, whom)} > rect`;
    const said = (who: string, whom: string) => w.page.textContent(cell(who, whom));
    /** Who is at the left, or at the top, by what a screen reader calls them. */
    const ends = (end: 'from' | 'to', only = '') => w.page.$$eval(`#mapPaper [data-id][aria-label^="${end} "]${only}`, (all, n) => all.map((one) => one.getAttribute('aria-label')!.slice(n)), end.length + 1);
    const litEnds = async () => [await ends('from', ':not(.back)'), await ends('to', ':not(.back)')];
    const cards = (selector = '') => w.page.$$eval(`#mapPaper .card${selector}`, (all) => all.map((n) => [...n.querySelectorAll('text')].map((t) => t.textContent).join(' ')));
    /** How a box looks, here or in the legend. */
    const look = (selector: string) => w.page.$eval(selector, (n) => { const { fill, stroke, strokeDasharray } = getComputedStyle(n); return [fill, stroke, strokeDasharray]; });
    /** One that runs, with a Service in front of it. */
    const up = (name: string, env: Record<string, string> = {}): Json[] => { const d = deployment(name, { port: 8080, env }); return [d, ...podsOf(d, ['worker-1']), service(name, 80, 8080)]; };

    it('is a grid, with who calls at the left and who is called at the top', async () => {
      await show();
      await w.sees('#mapAsks', /^Who may talk to whom\?$/);
      const runs = ['Deployment web', 'Deployment checkout', 'Deployment cart', 'Deployment search', 'Deployment egress-proxy', 'CronJob report', 'Deployment redis', 'StatefulSet postgres'];
      expect(await ends('from')).toEqual(['outside', 'Namespace ingress-nginx', 'Namespace monitoring', ...runs]);
      // In the same order, so that somebody and itself are on a slant. Nobody can call report.
      expect(await ends('to')).toEqual([...runs.filter((one) => !one.includes('report')), 'outside']);
      expect(await said('Deployment/web', 'Deployment/cart')).toBe('8080');
      expect(await said('Deployment/cart', 'StatefulSet/postgres')).toBe('5432');
      expect(await said('Deployment/redis', 'Deployment/cart')).toBe('');
      expect(await w.page.$$eval(cell('Deployment/cart', 'Deployment/cart'), (all) => all.length)).toBe(0);
      // Every box is on the row and in the column of the two it is about.
      const middle = async (selector: string) => { const b = (await w.page.locator(selector).first().boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2]; };
      const [row, column, both] = await Promise.all(['#mapPaper [aria-label="from Deployment cart"]', '#mapPaper [aria-label="to StatefulSet postgres"]', box('Deployment/cart', 'StatefulSet/postgres')].map(middle));
      expect(Math.abs(row![1]! - both![1]!)).toBeLessThan(2);
      expect(Math.abs(column![0]! - both![0]!)).toBeLessThan(2);
    });

    it('says what a box stands for, below it and when you point at it', async () => {
      await show();
      await w.sees('#mapLegend', /Objects.*Outside.*Namespace.*Deployment.*StatefulSet.*CronJob.*Colours.*web.*all the others.*Boxes.*allowed and needed.*allowed, but nothing seems to need it.*needed, but blocked.*closed.*8080.*the TCP port/s);
      expect(await w.page.textContent('#mapLegend')).not.toMatch(/Lines|Pods|Service|ConfigMap|NetworkPolicy/);
      for (const [who, whom, words] of [['web', 'cart', 'allowed and needed'], ['web', 'redis', 'allowed, but'], ['redis', 'cart', 'closed']]) {
        expect([words, await look(box(`Deployment/${who!}`, `Deployment/${whom!}`))]).toEqual([words, await look(`#mapLegend dd:has-text("${words!}") rect`)]);
      }
      expect(await look(box('Deployment/cart', 'StatefulSet/postgres'))).toEqual(await look('#mapLegend dd:has-text("needed, but blocked") rect'));
      // Its port lies on top of it, so this points beside that.
      await w.page.hover(box('Deployment/web', 'Deployment/cart'), { position: { x: 6, y: 6 } });
      await w.sees('#mapSaid', /^web is set up to call cart/);
      expect(await litEnds()).toEqual([['Deployment web'], ['Deployment cart']]);
      // It is where the two lines from their names meet.
      await expect.poll(() => w.page.$eval(`${cell('Deployment/web', 'Deployment/cart')} .cross`, (n) => getComputedStyle(n).opacity)).toBe('1');
      expect(await w.page.$eval(`${cell('Deployment/web', 'Deployment/redis')} .cross`, (n) => getComputedStyle(n).opacity)).toBe('0');
    });

    it('says all there is about a name, and keeps who that is about', async () => {
      await show();
      await w.page.hover('#mapPaper [aria-label="from Deployment cart"]');
      await w.sees('#mapSaid', /^cart may get to redis on TCP port 6379\. It needs postgres too, but can't get there\.$/);
      // Where it may not go, and has no need to, stays in the row. Those names go.
      expect(await litEnds()).toEqual([['Deployment cart'], ['Deployment redis', 'StatefulSet postgres']]);
      expect(await w.page.$$eval('#mapPaper .cell[data-from="Deployment/cart"]:not(.back)', (all) => all.length)).toBe(7);
      expect(await cards(':not(.back)')).toHaveLength(1);
      await w.page.mouse.move(5, 5);
      await expect.poll(async () => (await litEnds())[0]).toHaveLength(11);
      await w.page.hover('#mapPaper [aria-label="to Deployment cart"]');
      await w.sees('#mapSaid', /^web may get to cart on TCP port 8080, and monitoring on 9090\.$/);
      expect(await litEnds()).toEqual([['Namespace monitoring', 'Deployment web'], ['Deployment cart']]);
    });

    it('has a card for what stands out, with what would help', async () => {
      await show();
      await expect.poll(() => w.page.$$eval('#mapSaid .mapnote', (all) => all.map((n) => n.textContent))).toEqual(["cart can't reach postgres", 'web may reach redis, and nothing seems to need that']);
      const [blocked, odd, ...more] = await cards();
      expect(more).toEqual([]);
      expect(blocked).toMatch(/^cart to postgres is blocked cart needs postgres, on TCP port 5432: DB_HOST in its settings names it\. But the rule postgres-in only lets checkout, report and postgres in\. This would let it through: # postgres-in, under ingress › from - podSelector: matchLabels: app: cart$/);
      expect(odd).toMatch(/^web to redis is open for nothing web may get to redis, on TCP port 6379, but nothing in its settings names it\. The rule redis-in allows it\.$/);
      // The chip shows where, and the card has the same two lit.
      await w.page.hover('#mapSaid :text("web may reach redis")');
      await expect.poll(litEnds).toEqual([['Deployment web'], ['Deployment redis']]);
      expect(await cards(':not(.back)')).toEqual([odd]);
      await w.page.mouse.move(5, 5);
      await expect.poll(async () => (await litEnds())[0]).toHaveLength(11);
      await w.page.hover('#mapPaper .card :text("cart to postgres is blocked")');
      await expect.poll(litEnds).toEqual([['Deployment cart'], ['StatefulSet postgres']]);
      // From there you get to the one it is about.
      await w.page.click('#mapPaper [aria-label="from Deployment cart"]');
      await w.sees('#mapSaid', /^web is set up to call cart\./);
      await w.page.click('#mapBack');
      await w.sees('#mapAsks', /Who may talk to whom/);
    });

    it('opens the rule that is in the way, and copies what to put in it', async () => {
      const rule = (written as Written[]).find((o) => o.metadata.name === 'postgres-in');
      await show(shop, { rules: [{ match: '^get (-o yaml networkpolicy postgres-in|networkpolicies.networking.k8s.io/postgres-in) -n shop', stdout: JSON.stringify(rule) }, ...clusterOf(shop)] });
      await w.page.evaluate(() => { document.addEventListener('copy', () => { document.body.dataset.copied = (document.activeElement as HTMLTextAreaElement).value; }); });
      await w.page.click('#mapPaper .card :text-is("Copy")');
      await w.sees('#mapPaper .card', /Copied/);
      expect(await w.page.getAttribute('body', 'data-copied')).toBe('- podSelector:\n    matchLabels:\n      app: cart');
      await w.page.click('#mapPaper .card :text("Open postgres-in")');
      await expect.poll(() => w.page.isVisible('#pane-editor')).toBe(true);
      await w.sees('#liveNote', /NetworkPolicy postgres-in in shop/);
    });

    it('opens a rule of its own when there is none to change', async () => {
      await show([...up('api', { DB: 'http://db' }), ...up('db'), policy('nobody', undefined, { policyTypes: ['Ingress'] })]);
      const [card] = await cards();
      expect(card).toMatch(/^api to db is blocked .* This would let it through: # a new NetworkPolicy, under spec podSelector: matchLabels: app: db policyTypes: - Ingress ingress: - from: - podSelector: matchLabels: app: api ports: - port: 8080$/);
      await w.page.click('#mapPaper .card :text("Open it as a new manifest")');
      await w.sees('#tabStrip .on', /db-from-api/);
      await expect.poll(() => w.page.isVisible('#pane-editor')).toBe(true);
      await w.sees('#pane-editor .view-lines', /apiVersion:.*networking\.k8s\.io\/v1.*name:.*db-from-api/s);
      // It is only there to look at, until somebody applies it.
      expect(w.ran().filter((c) => !c.startsWith('get '))).toEqual([]);
    });

    it('opens the file when it is a collection', async () => {
      w = await launch({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
      await w.page.click('[data-collection="shop-1"] .collhead .more');
      await w.page.click('.menu :text("Show as a map")');
      await w.page.click('#mapViews :text-is("Access")');
      await w.page.click('#mapPaper .card :text("Open postgres-in")');
      await w.sees('#tabStrip .on', /postgres-in/);
      await expect.poll(() => w.page.isVisible('#pane-editor')).toBe(true);
      expect(w.ran()).toEqual([]);
    });

    it('can highlight by who, by port, and by what the rules say', async () => {
      await show();
      await w.page.click('#mapLight');
      const pick = (choice: string) => w.page.click(`#mapPick .mapopt:text-is("${choice}")`);
      expect(await w.page.$$eval('#mapPick section', (all) => all.map((n) => [n.querySelector('h4')!.textContent, ...[...n.querySelectorAll('.mapopt')].map((b) => b.textContent)]))).toEqual([
        ['Who', 'web', 'checkout', 'cart', 'search', 'egress-proxy', 'report', 'redis', 'postgres', 'outside', 'ingress-nginx', 'monitoring'],
        ['Protocol and port', 'TCP 443', 'TCP 3128', 'TCP 5432', 'TCP 6379', 'TCP 8080', 'TCP 9090'],
        ['What the rules say', 'allowed and needed', 'open for nothing', 'a rule blocks it'],
      ]);
      const others = () => w.page.$eval('#mapPaper .aside', (n) => getComputedStyle(n).opacity);
      expect(await others()).toBe('1');
      await pick('cart');
      expect(await litEnds()).toEqual([['Namespace monitoring', 'Deployment web', 'Deployment cart'], ['Deployment cart', 'Deployment redis', 'StatefulSet postgres']]);
      // What is about nobody in particular isn't brighter than what is.
      expect(await others()).toBe('0.5');
      await pick('a rule blocks it');
      expect(await litEnds()).toEqual([['Deployment cart'], ['StatefulSet postgres']]);
      expect(await w.page.$$eval('#mapPick .mapopt:disabled', (all) => all.map((n) => n.textContent))).toEqual(expect.arrayContaining(['web', 'TCP 443']));
      await w.page.click('#mapSaid :text-is("Clear")');
      await pick('monitoring');
      expect((await litEnds())[0]).toEqual(['Namespace monitoring']);
      // Nothing by that name is in Traffic, so it waits.
      await w.page.click('#mapViews :text-is("Traffic")');
      expect(await drawn('.back')).toEqual([]);
    });

    it('says so when no rule guards them', async () => {
      await show(['web', 'api', 'db', 'cache', 'queue'].flatMap((name) => up(name, name === 'web' ? { API: 'http://api' } : {})));
      await expect.poll(() => w.page.$$eval('#mapSaid .mapnote', (all) => all.map((n) => n.textContent))).toEqual(['no rule guards 5 of them']);
      expect(await cards()).toEqual(['No rule guards 5 of them No rule says who may get to web, api, db, cache and queue, so everything in the cluster may.']);
      expect(await said('Deployment/web', 'Deployment/db')).toBe('any');
      await w.page.click('#mapSaid .mapnote');
      expect((await litEnds())[1]).toHaveLength(5);
    });

    it('has all of a long name in a card, and as much as fits above a column', async () => {
      const [from, to] = ['orders-worker-for-the-night', 'orders-database-with-a-long-name'];
      await show([...up(from, { DB: `http://${to}` }), ...up(to), letsIn('db-in', to, [{ podSelector: { matchLabels: { app: 'nobody' } } }], 8080)]);
      const [card] = await cards();
      expect(card).toContain(`${from} to ${to} is blocked`);
      expect(card).not.toContain('…');
      // The names above two columns never run into each other.
      const heads = await w.page.$$eval('#mapPaper [data-id][aria-label^="to "] text', (all) => all.map((n) => n.getBoundingClientRect()).map(({ left, right, top }) => ({ left, right, top })));
      const level = new Map<number, { left: number; right: number }[]>();
      for (const { top, ...h } of heads) level.set(Math.round(top), [...level.get(Math.round(top)) ?? [], h]);
      for (const row of level.values()) for (const [i, { right }] of row.sort((a, b) => a.left - b.left).entries()) expect(right).toBeLessThanOrEqual(row[i + 1]?.left ?? Infinity);
    });

    it('says every port when there is room, and else how many there are', async () => {
      const lets = (name: string, ports: Json[]) => policy(`${name}-in`, name, { ingress: [{ from: from('web'), ports }] });
      await show([...['web', 'two', 'many', 'range', 'dns'].flatMap((name) => up(name)), lets('two', [{ port: 80 }, { port: 443 }]), lets('many', [{ port: 8080 }, { port: 8081 }, { port: 9090 }]),
        lets('range', [{ port: 8000, endPort: 8100 }]), lets('dns', [{ port: 53, protocol: 'UDP' }, { port: 53 }])]);
      expect(await Promise.all(['two', 'many', 'range', 'dns'].map((name) => said('Deployment/web', `Deployment/${name}`)))).toEqual(['80, 443', '8080 +2', '8000-8100', 'UDP 53, 53']);
      await w.page.hover('#mapPaper [aria-label="to Deployment many"]');
      await w.sees('#mapSaid', /8080, 8081 and 9090/);
    });

    it('draws as much as anybody can read, and says how much more there is', async () => {
      const pairs = Array.from({ length: 45 }, (_, i) => [...up(`api-${i}`, { DB: `http://db-${i}` }), ...up(`db-${i}`)]).flat();
      await show([...pairs, policy('nobody', undefined, { policyTypes: ['Ingress'] })]);
      expect((await ends('from')).length).toBeLessThanOrEqual(40);
      expect(await cards()).toHaveLength(12);
      const under = (await w.page.$$eval('#mapPaper .aside > text', (all) => all.map((n) => n.textContent))).filter((words) => /more/.test(words!));
      expect(under).toEqual([expect.stringMatching(/^This is too much to draw: \d+ more belong at the left, and \d+ more at the top\.$/), expect.stringMatching(/^And \d+ more like these\. Point at a box to see why\.$/)]);
      // The second is about the cards, so that is where it is.
      const leftOf = (selector: string) => w.page.$eval(selector, (n) => Math.round(n.getBoundingClientRect().left));
      expect(await leftOf('#mapPaper .aside > text:last-of-type')).toBe(await leftOf('#mapPaper .card'));
      // What isn't there is counted, and not lost: 90 of them run.
      const [left, top, alike] = under.join(' ').match(/\d+/g)!.map(Number), run = async (end: 'from' | 'to') => (await ends(end)).filter((one) => one.startsWith('Deployment')).length;
      expect([left! + await run('from'), top! + await run('to')]).toEqual([90, 90]);
      expect(alike).toBe(await w.page.$$eval('#mapPaper .cell', (all) => all.filter((n) => n.textContent === '8080').length) - 12);
    });

    it('takes those together that the rules say the same about', async () => {
      const many = Array.from({ length: 20 }, (_, i) => up(`job-${i}`)).flat();
      await show([...many, ...up('api', { DB: 'http://db' }), ...up('db'), letsIn('db-in', 'db', from('api'), 8080), letsIn('api-in', 'api', [space('edge')], 8080)]);
      // The rules say nothing else about db when it is the one that calls, so it is one of them there.
      expect(await ends('from')).toEqual(['outside', 'Namespace edge', 'Namespace all the others', 'Deployment api', 'Several job-0, job-1, job-2 and 18 more']);
      expect(await ends('to')).toEqual(['Deployment api', 'Deployment db', 'Several job-0, job-1, job-2 and 17 more', 'outside']);
      await w.sees('#mapLegend', /Several/);
      // That is no one in particular, so there is nothing to put in the middle.
      await w.page.click('#mapPaper [aria-label^="from Several"]');
      expect(await w.page.isVisible('#mapBack')).toBe(false);
      await w.page.click('#mapPaper [aria-label="from Namespace edge"]');
      expect(await w.page.isVisible('#mapBack')).toBe(false);
      // You find one of them by its own name.
      await w.page.click('#mapLight');
      await w.page.click('#mapPick .mapopt:text-is("job-7")');
      expect((await litEnds())[1]).toEqual(['Several job-0, job-1, job-2 and 17 more', 'outside']);
    });

    it('says why there is nothing to see when nobody could read the rules', async () => {
      await show(shop, { rules: [{ match: 'networkpolicies', stderr: 'Error from server (Forbidden): networkpolicies.networking.k8s.io is forbidden: User "me" cannot list resource "networkpolicies" in API group "networking.k8s.io" in the namespace "shop"\n', exit: 1 }, ...clusterOf(shop)] });
      await w.sees('#mapUnread', /networkpolicies/);
      await w.sees('#mapPaper', /^Nobody could read the network rules, so there is nothing to say about who may talk to whom\.$/);
      expect(await w.page.isDisabled('#mapExport')).toBe(true);
    });

    it('goes with the keyboard, and by Tab to what you can press', async () => {
      await show();
      await w.page.focus('#mapPaper [tabindex="0"]');
      const at = () => w.page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);
      expect(await at()).toBe('from outside');
      for (const _ of [1, 2, 3, 4, 5]) await w.page.keyboard.press('ArrowDown');
      expect(await at()).toBe('from Deployment cart');
      await w.sees('#mapSaid', /^cart may get to redis/);
      await w.page.keyboard.press('Tab');
      expect(await at()).toBe('Copy');
      await w.page.keyboard.press('Tab');
      expect(await at()).toBe('Open postgres-in');
    });

    it('is a picture without buttons, and a table in a README', async () => {
      await show();
      await w.page.click('#mapExport');
      const save = async () => {
        const [file] = await Promise.all([w.page.waitForEvent('download'), w.page.click('#exportSave')]);
        return { name: file.suggestedFilename(), text: fs.readFileSync(await file.path(), 'utf8') };
      };
      const picture = await save();
      expect(picture.name).toBe('shop-access.svg');
      expect(picture.text).toMatch(/>Who may talk to whom\?<.*>cart to postgres is blocked<.*>app: cart<.*>allowed and needed</s);
      expect(picture.text).not.toMatch(/Open postgres-in|Copy|<foreignObject|<button|var\(/);
      await w.page.click('#mapExport');
      await w.page.click('#mapExportDialog label:has(:text-is("Markdown"))');
      const { name, text } = await save();
      expect(name).toBe('shop-access.md');
      const rows = text.split('\n').filter((l) => l.startsWith('|'));
      expect(rows[0]).toBe('| from ↓ to → | web | checkout | cart | search | egress-proxy | redis | postgres | outside |');
      expect(rows).toHaveLength(2 + 11);
      // A dash is where there is nothing to say: about itself, or about two that are both somewhere else.
      expect(rows).toContain('| **web** | – |  | 8080 | 8080 |  | (6379) |  |  |');
      expect(rows).toContain('| **cart** |  |  | – |  |  | 6379 | ✕ 5432 |  |');
      expect(rows).toContain('| **monitoring** | 9090 | 9090 | 9090 | 9090 | 9090 | 9090 | 9090 | – |');
      expect(text).toMatch(/\n- \*\*cart to postgres is blocked\.\*\* cart needs postgres, .* This would let it through, in postgres-in, under ingress › from:\n\n {2}```yaml\n {2}- podSelector:\n {6}matchLabels:\n {8}app: cart\n {2}```\n/);
      expect(text).toMatch(/A port is allowed and needed\. One in brackets is allowed, but nothing seems to need it\. A cross means that a rule blocks it\. Where there is nothing, it's closed\./);
    });

    it('has only what is highlighted in that table, and never says of something that it is not allowed when it is', async () => {
      await show();
      await w.page.click('#mapLight');
      await w.page.click('#mapPick .mapopt:text-is("cart")');
      await w.page.click('#mapExport');
      await w.page.click('#mapExportDialog label:has(:text-is("Markdown"))');
      const rows = (await w.page.textContent('#exportPreview pre'))!.split('\n').filter((l) => l.startsWith('|'));
      expect(rows).toEqual(['| from ↓ to → | cart | redis | postgres |', '| --- | --- | --- | --- |', '| **monitoring** | 9090 | 9090 | 9090 |', '| **web** | 8080 | (6379) |  |', '| **cart** | – | 6379 | ✕ 5432 |']);
    });
  });

  describe('where it runs', () => {
    /** The shop on its nodes, or these on theirs. `load` is what everybody asks for on each of them. */
    const show = async (objects: Json[] = [...shop, ...nodes], load = objects === undefined ? '' : askedBy(objects.filter((o) => o.kind === 'Pod')), rules: Rule[] = []) => {
      await openWith(objects, 'Placement', { rules: [...rules, { match: '^get pods -A ', stdout: load }] });
      await expect.poll(() => drawn('[data-id]')).not.toEqual([]);
    };
    const shopOnNodes = () => show([...shop, ...nodes], asked);
    const box = (name: string) => `#mapPaper > svg > [data-id="Node/${name}"]`, tile = (name: string, id: string) => `${box(name)} [data-id="${id}"]`;
    const waits = '#mapPaper > svg > [aria-label^="waiting "]', rules = '#mapPaper > svg > [aria-label^="rule for "]';
    /** What stands in each of these, as one line. */
    const read = (selector: string) => w.page.$$eval(selector, (all) => all.map((n) => [...n.querySelectorAll('text')].map((t) => t.textContent).join(' ')));
    const nodeNames = (more = '') => w.page.$$eval(`#mapPaper > svg > [data-id^="Node/"]${more}`, (all) => all.map((n) => n.getAttribute('data-id')!.slice(5)));
    const on = async (name: string, more = '') => (await drawn(`[data-id="Node/${name}"] [data-id]${more}`)).map((id) => id.split('/')[1]);
    const place = async (selector: string) => (await w.page.locator(selector).first().boundingBox())!;
    const isLit = async (selector: string) => w.page.$$eval(selector, (all) => all.map((n) => !n.classList.contains('back')));

    it('has every node in its zone, with what runs on it and how full it is', async () => {
      await shopOnNodes();
      await w.sees('#mapAsks', /^Where does it run, and why not there\?$/);
      expect(await nodeNames()).toEqual(['worker-1', 'worker-2', 'db-1', 'worker-3', 'worker-4', 'db-2']);
      expect(await Promise.all(['worker-1', 'worker-3', 'worker-4', 'db-2'].map((n) => on(n)))).toEqual([['web', 'checkout', 'cart', 'redis'], ['web', 'checkout', 'cart', 'egress-proxy'], ['checkout'], ['postgres']]);
      expect((await read(box('worker-1')))[0]).toMatch(/^worker-1 CPU 78% memory 32% web checkout cart redis/);
      expect((await read(box('db-1')))[0]).toMatch(/^db-1 only for dedicated=database CPU 78% memory 57% postgres/);
      expect((await read(box('worker-4')))[0]).toMatch(/and 2 pods of other namespaces/);
      // Those of a zone are next to each other, under its name.
      const [a, b, title, below] = await Promise.all([box('worker-1') + ' > rect', box('db-1') + ' > rect', '#mapPaper text:text-is("zone eu-west-1a")', box('worker-3') + ' > rect'].map(place));
      expect(Math.abs(a!.y - b!.y)).toBeLessThan(1);
      expect(b!.x).toBeGreaterThan(a!.x + a!.width);
      expect(title!.y + title!.height).toBeLessThan(a!.y);
      expect(below!.y).toBeGreaterThan(a!.y + a!.height);
      // The bar is as long as the number says.
      const [whole, part] = await w.page.$$eval(`${box('worker-1')} [data-look="share"] rect`, (all) => all.map((n) => Number(n.getAttribute('width'))));
      expect(part! / whole!).toBeCloseTo(1500 / 1930, 2);
      // A square for each pod, in the colour it has everywhere.
      expect(await w.page.$$eval(`${tile('worker-1', 'Deployment/web')} [data-pod]`, (all) => all.map((n) => n.getAttribute('data-pod')))).toEqual(['ready']);
    });

    it('reads the nodes when you look at that, and not for another view', async () => {
      const slow: Rule[] = [{ match: '^get nodes ', stdout: JSON.stringify({ items: nodes }), delayMs: 600 }];
      w = await launch({ ...ON_DEMO, rules: [...slow, { match: '^get pods -A ', stdout: asked }, ...clusterOf(shop)] });
      const looks = () => w.ran().filter((c) => /^get nodes|^get pods -A/.test(c)).length, click = (view: string) => w.page.click(`#mapViews :text-is("${view}")`);
      await w.page.click('[aria-label="More for the namespace shop"]');
      await w.page.click('.menu :text("Show as a map")');
      await w.sees('#mapPaper', /checkout/);
      expect(looks()).toBe(0);
      await click('Placement');
      await w.sees('#mapPaper', /^Reading…$/);
      await w.sees('#mapPaper', /worker-1/);
      expect(looks()).toBe(2);
      // There and back again it's still known.
      await click('Traffic');
      await click('Placement');
      await w.sees('#mapPaper', /worker-1/);
      expect(looks()).toBe(2);
      await click('Traffic');
      await w.page.click('#mapRefresh');
      await w.sees('#mapRead', /just now/);
      await expect.poll(() => w.page.getAttribute('#mapRefresh', 'aria-busy')).toBe('false');
      expect(looks()).toBe(2);
      await click('Placement');
      await w.sees('#mapPaper', /worker-1/);
      expect(looks()).toBe(4);
    });

    it('says of one that waits why no node takes it, and what would help', async () => {
      await shopOnNodes();
      expect(await read(waits)).toEqual([expect.stringMatching(/^checkout 1 pod waits Why it waits No node takes it: 4 have one already, and 2 are only for dedicated=database\. What would help One more node like worker-1, 4 pods instead of 5, or a rule that says "rather not" instead of "never"\.$/)]);
      expect(await drawn('[data-to^="Node/"]')).toEqual(['worker-1', 'worker-2', 'db-1', 'worker-3', 'worker-4', 'db-2'].map((n) => `Deployment/checkout waits>Node/${n}`));
      expect(await read('#mapPaper [data-to^="Node/"]')).toEqual(['has one already and is too full', 'has one already and is too full', 'is only for dedicated=database and is too full', 'has one already', 'has one already', 'is only for dedicated=database and is too full']);
      // It stands between the two rows, and what is in its way is outlined.
      const [above, it1, below] = await Promise.all([box('worker-1'), waits, box('worker-3')].map(place));
      expect(it1!.y).toBeGreaterThan(above!.y + above!.height);
      expect(it1!.y + it1!.height).toBeLessThan(below!.y);
      expect(await drawn('[data-look="way"]')).toHaveLength(4);
      expect(await w.page.$$eval(`${tile('worker-1', 'Deployment/web')} [data-look="way"], ${tile('worker-1', 'Deployment/web')}[data-look="way"]`, (all) => all.length)).toBe(0);
      expect(await w.page.$$eval('#mapSaid .mapnote', (all) => all.map((n) => n.textContent))).toEqual(['no node takes a pod of checkout', 'a pod of cart would rather be near redis']);
    });

    it('says what something is when you point at it, and keeps what belongs to it', async () => {
      await shopOnNodes();
      await w.page.hover(`${tile('worker-1', 'Deployment/web')} text`);
      await w.sees('#mapSaid', /^web runs on worker-1, worker-2 and worker-3\. They are spread over the zones: 2 and 1\.$/);
      expect([await nodeNames(':not(.back)'), await on('worker-1', ':not(.back)'), await on('worker-3', ':not(.back)')]).toEqual([['worker-1', 'worker-2', 'worker-3'], ['web'], ['web']]);
      expect((await read(`${rules}:not(.back)`)).map((words) => words.split(' ')[0])).toEqual(['web']);
      expect(await isLit(waits)).toEqual([false]);
      // A node keeps what is on it, and nothing of that elsewhere. The one that waits has an arrow to it.
      await w.page.mouse.move(5, 5);
      await w.page.hover(`${box('worker-1')} > text:text-is("worker-1")`);
      await w.sees('#mapSaid', /^worker-1 is in the zone eu-west-1a\. 78% of its CPU/);
      expect([await nodeNames(':not(.back)'), await on('worker-1', ':not(.back)'), await isLit(waits)]).toEqual([['worker-1'], ['web', 'checkout', 'cart', 'redis'], [true]]);
      expect(await drawn('> svg > [data-to^="Node/"]:not(.back)')).toEqual(['Deployment/checkout waits>Node/worker-1']);
      // An arrow has its own reason, and keeps who is in the way.
      await w.page.mouse.move(5, 5);
      await w.page.hover('#mapPaper [data-to="Node/worker-2"] text');
      await w.sees('#mapSaid', /^worker-2 can't take it\. It has checkout-6c8f9-b already, and never two of them go on one node\. It has 330m CPU left, and checkout asks for 500m\.$/);
      expect([await nodeNames(':not(.back)'), await on('worker-2', ':not(.back)'), await isLit(waits)]).toEqual([['worker-2'], ['checkout'], [true]]);
    });

    it('shows who would rather be together, where they are', async () => {
      await shopOnNodes();
      expect(await read('#mapPaper [data-id^="Node/"] [data-from]')).toEqual(['rather together']);
      const [cart, redis, says] = await Promise.all([tile('worker-1', 'Deployment/cart'), tile('worker-1', 'Deployment/redis'), `${box('worker-1')} [data-from] text`].map(place));
      expect(Math.abs(cart!.y - redis!.y)).toBeLessThan(1);
      expect(says!.y).toBeGreaterThanOrEqual(cart!.y + cart!.height - 1);
      // On the other node cart is on its own, so there is only the rule that says so.
      await w.page.hover(`${tile('worker-3', 'Deployment/cart')} text`);
      await w.sees('#mapSaid', /^cart runs on worker-1 and worker-3\. It would rather be near redis, and 1 of 2 is\.$/);
      expect([await on('worker-1', ':not(.back)'), await on('worker-3', ':not(.back)')]).toEqual([['cart', 'redis'], ['cart']]);
    });

    it('has the rules for where below that, and says whether they hold', async () => {
      await shopOnNodes();
      expect(await read(rules)).toEqual(['web spread over the zones: 2 and 1', 'checkout never two on a node: 4 fit, 1 waits', 'cart rather near redis: 1 of 2 is', 'report no pods now', 'postgres only on nodes with disk=ssd, never two in a zone']);
      expect(await w.page.$$eval(`${rules}`, (all) => all.map((n) => n.querySelector('[data-look]')?.getAttribute('data-look')))).toEqual(['kept', 'broken', 'rather', undefined, 'kept']);
      await w.page.hover('#mapPaper [aria-label="rule for Deployment web"]');
      await w.sees('#mapSaid', /^web runs on worker-1, worker-2 and worker-3/);
      expect([await nodeNames(':not(.back)'), await on('worker-2', ':not(.back)')]).toEqual([['worker-1', 'worker-2', 'worker-3'], ['web']]);
    });

    it('says what a colour, a box and an arrow stand for, and what it does not know', async () => {
      await shopOnNodes();
      await w.sees('#mapLegend', /Objects.*Node.*Pods.*ready.*Colours.*web.*all the others.*Lines.*doesn't take it.*Boxes.*asked for.*only for some pods.*in the way.*waits for a node.*Rules.*holds.*would rather be elsewhere.*keeps a pod waiting/s);
      expect(await w.page.textContent('#mapLegend')).not.toMatch(/Service|Outside|Deployment|the way in|protocol|traffic/);
      await w.sees('#mapLegend', /How full a node is goes by what pods ask for.*Nobody measured what they use\./);
    });

    it('can highlight by what runs, by zone and by node', async () => {
      await shopOnNodes();
      await w.page.click('#mapLight');
      const pick = (choice: string) => w.page.click(`#mapPick .mapopt:text-is("${choice}")`);
      expect(await w.page.$$eval('#mapPick section', (all) => all.map((n) => [n.querySelector('h4')!.textContent, ...[...n.querySelectorAll('.mapopt')].map((b) => b.textContent)]))).toEqual([
        ['What runs', 'web', 'checkout', 'cart', 'search', 'egress-proxy', 'report', 'redis', 'postgres'],
        ['Where', 'zone eu-west-1a', 'zone eu-west-1b', 'worker-1', 'worker-2', 'db-1', 'worker-3', 'worker-4', 'db-2'],
        ['What stands out', 'a pod waits', 'rather elsewhere'],
      ]);
      await pick('checkout');
      await pick('zone eu-west-1a');
      expect([await nodeNames(':not(.back)'), await on('worker-1', ':not(.back)'), await isLit(waits)]).toEqual([['worker-1', 'worker-2', 'db-1'], ['checkout'], [true]]);
      expect(await w.page.$$eval('#mapPick .mapopt:disabled', (all) => all.map((n) => n.textContent))).toEqual(['egress-proxy', 'report', 'rather elsewhere']);
      // Another view has no nodes to pick, and it is still there when you're back.
      const chips = () => w.page.$$eval('#mapSaid .picked', (all) => all.map((n) => n.textContent));
      await w.page.click('#mapViews :text-is("Traffic")');
      expect(await chips()).toEqual(['checkout×']);
      await w.page.click('#mapViews :text-is("Placement")');
      expect(await chips()).toEqual(['checkout×', 'zone eu-west-1a×']);
    });

    it('puts a node in the middle, with what runs on it and what you can do with it', async () => {
      await shopOnNodes();
      await w.page.click(`${box('worker-1')} > text:text-is("worker-1")`);
      await w.sees('#mapSaid', /^worker-1 is in the zone eu-west-1a\./);
      await w.sees('#mapPaper', /What runs on it/);
      expect((await drawn('> svg > [data-id]')).sort()).toEqual(['Deployment/cart', 'Deployment/checkout', 'Deployment/redis', 'Deployment/web', 'Node/worker-1']);
      expect(await w.page.textContent('#mapLegend')).toMatch(/runs on it/);
      await w.page.click('#mapActs .more');
      await w.page.click('.menu :text("Describe")');
      // It is in no namespace.
      await w.asked('describe node worker-1');
      await w.page.click('#tabStrip :text("Map of shop")');
      await w.page.click('#mapPaper [data-id="Deployment/redis"] text:text-is("redis")');
      await w.sees('#mapSaid', /^cart is set up to call redis/);
      await w.page.click('#mapBack');
      await w.sees('#mapAsks', /Where does it run/);
    });

    it('has the ones that wait on top when there are more, and says in every node what it has against them', async () => {
      const [api, jobs] = [deployment('api', { cpu: '500m' }), deployment('jobs', { cpu: '100m', pod: { nodeSelector: { disk: 'ssd' } } })];
      await show([api, jobs, ...podsOf(api, ['a', undefined, undefined]), ...podsOf(jobs, [undefined]), node('a'), node('b', undefined, { labels: { disk: 'ssd' }, taints: [{ key: 'gpu', effect: 'NoSchedule' }] })], askedBy([], [['a', 'x', '1900m', '1Gi']]));
      expect(await read(waits)).toEqual([expect.stringMatching(/^api 2 pods wait Why they wait No node takes them: a is too full, and b is only for gpu\./), expect.stringMatching(/^jobs 1 pod waits Why it waits No node takes it: a has no disk=ssd, and b is only for gpu\./)]);
      expect((await place(waits)).y).toBeLessThan((await place(box('a'))).y);
      // What it has against them is about the node, so it says so: "api is too full" would be something else.
      expect((await read(box('a')))[0]).toMatch(/ Not here, because this node api is too full jobs has no disk=ssd and is too full$/);
      const [head, api1, full, jobs1, none] = await Promise.all(['Not here, because this node', 'api', 'is too full', 'jobs', 'has no disk=ssd and is too full'].map((words) => place(`${box('a')} text:text-is("${words}") >> nth=-1`)));
      expect(head!.y).toBeLessThan(api1!.y);
      expect([Math.abs(full!.x - none!.x) < 1, Math.abs(api1!.x - jobs1!.x) < 1, full!.x > jobs1!.x + jobs1!.width]).toEqual([true, true, true]);
      expect(await drawn('> svg > [data-to]')).toEqual([]);
      await w.page.hover('#mapPaper [aria-label="waiting Deployment jobs"] text');
      await w.sees('#mapSaid', /^The pod of jobs has no node yet\./);
      expect(await read('#mapPaper [data-to]:not(.back)')).toEqual(['jobs has no disk=ssd and is too full', 'jobs is only for gpu']);
      expect(await nodeNames(':not(.back)')).toEqual(['a', 'b']);
    });

    it('has the words of the first three when many wait, and those of the others when you point at them', async () => {
      const all = ['a1', 'a2', 'a3', 'a4', 'a5'].map((name) => deployment(name, { pod: { nodeSelector: { disk: name } } })), web = deployment('web');
      await show([...all, web, ...all.flatMap((d) => podsOf(d, [undefined])), ...podsOf(web, ['n1']), node('n1')]);
      const said = await read(waits);
      expect(said.map((words) => / Why it waits No node takes it: n1 has no disk=a\d\. What would help The label disk=a\d on a node\.$/.test(words))).toEqual([true, true, true, false, false]);
      expect(said.slice(3)).toEqual(['a4 1 pod waits', 'a5 1 pod waits']);
      expect((await read(box('n1')))[0]).toMatch(/Not here, because this node a1 has no disk=a1 a2 has no disk=a2 a3 has no disk=a3 and 2 more$/);
      await w.page.hover('#mapPaper [aria-label="waiting Deployment a5"] text');
      await w.sees('#mapSaid', /^The pod of a5 has no node yet\. It only goes on nodes with disk=a5\. No node takes it: n1 has no disk=a5\. What would help: the label disk=a5 on a node\.$/);
    });

    it('leaves out the nodes that have nothing of it when there are many, and says how many', async () => {
      const web = deployment('web', { replicas: 4 }), names = Array.from({ length: 40 }, (_, i) => `n${i + 1}`);
      await show([web, ...podsOf(web, ['n3', 'n9', 'n9', 'n31']), ...names.map((n) => node(n))]);
      expect(await nodeNames()).toEqual(['n3', 'n9', 'n31']);
      await w.sees('#mapPaper', /And 37 more nodes, with nothing of shop on them\./);
      expect(await w.page.$$eval(`${tile('n9', 'Deployment/web')} [data-pod]`, (all) => all.length)).toBe(2);
      await w.close();
      const all = deployment('all', { replicas: 40 });
      await show([all, ...podsOf(all, names), ...names.map((n) => node(n))]);
      expect(await nodeNames()).toHaveLength(24);
      await w.sees('#mapPaper', /And 16 more nodes with something of shop on them\. This is too much to draw\./);
    });

    it('has the names of the nodes at least when nobody may see them', async () => {
      const refused: Rule = { match: '^get nodes ', stderr: 'Error from server (Forbidden): nodes is forbidden: User "me" cannot list resource "nodes" in API group "" at the cluster scope\n', exit: 1 };
      await show(shop, asked, [refused]);
      await w.sees('#mapUnread', /nodes is forbidden/);
      expect(await nodeNames()).toEqual(['db-1', 'db-2', 'worker-1', 'worker-2', 'worker-3', 'worker-4']);
      expect((await read(box('worker-4')))[0]).toBe('worker-4 checkout and 2 pods of other namespaces');
      expect(await w.page.textContent('#mapPaper')).not.toMatch(/CPU|zone eu/);
      // The scheduler has said why, and which nodes that is about is what nobody can tell.
      expect((await read(waits))[0]).toMatch(/Why it waits No node takes it: 2 node\(s\) had untolerated taint/);
      expect(await drawn('[data-to]')).toEqual(['Deployment/cart on Node/worker-1>Deployment/redis on Node/worker-1']);
    });

    it('is not there for a collection', async () => {
      w = await launch({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
      await w.page.click('[data-collection="shop-1"] .collhead .more');
      await w.page.click('.menu :text("Show as a map")');
      await w.sees('#mapPaper', /checkout/);
      expect(await w.page.$$eval('#mapViews .tab', (all) => all.filter((n) => (n as HTMLElement).offsetWidth > 0).map((n) => n.textContent))).toEqual(['Traffic', 'Parts', 'Access']);
    });

    it('is a picture, and a table in a README', async () => {
      await shopOnNodes();
      await w.page.click('#mapExport');
      const save = async () => {
        const [file] = await Promise.all([w.page.waitForEvent('download'), w.page.click('#exportSave')]);
        return { name: file.suggestedFilename(), text: fs.readFileSync(await file.path(), 'utf8') };
      };
      const picture = await save();
      expect(picture.name).toBe('shop-placement.svg');
      expect(picture.text).toMatch(/>Where does it run, and why not there\?<.*>worker-1<.*>78%<.*>waits for a node</s);
      expect(picture.text).not.toMatch(/var\(|url\(|can't take it\. It has/);
      await w.page.click('#mapExport');
      await w.page.click('#mapExportDialog label:has(:text-is("Markdown"))');
      const { name, text } = await save();
      expect(name).toBe('shop-placement.md');
      const rows = text.split('\n').filter((l) => l.startsWith('|'));
      expect(rows).toEqual([
        '| Node | Zone | CPU | Memory | What runs on it |', '| --- | --- | --- | --- | --- |',
        '| **worker-1** | eu-west-1a | 78% | 32% | web, checkout, cart, redis |', '| **worker-2** | eu-west-1a | 83% | 30% | web, checkout, search |',
        '| **db-1**<br>only for dedicated=database | eu-west-1a | 78% | 57% | postgres |', '| **worker-3** | eu-west-1b | 70% | 19% | web, checkout, cart, egress-proxy |',
        '| **worker-4** | eu-west-1b | 57% | 37% | checkout |', '| **db-2**<br>only for dedicated=database | eu-west-1b | 78% | 57% | postgres |',
        '| What runs | Rule for where |', '| --- | --- |', '| **web** | spread over the zones: 2 and 1 |', '| **checkout** | never two on a node: 4 fit, 1 waits |',
        '| **cart** | rather near redis: 1 of 2 is |', '| **report** | no pods now |', '| **postgres** | only on nodes with disk=ssd, never two in a zone |',
      ]);
      expect(text).toMatch(/\n- \*\*A pod of checkout waits for a node\.\*\* No node takes it: 4 have one already, and 2 are only for dedicated=database\. What would help: one more node like worker-1, /);
      expect(text).toMatch(/Nobody measured what they use\.\n$/);
    });

    it('goes with the keyboard, from what waits to the nodes and what is on them', async () => {
      await shopOnNodes();
      await w.page.focus('#mapPaper [tabindex="0"]');
      const at = () => w.page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
      const seen = [await at()];
      for (const _ of [1, 2, 3]) { await w.page.keyboard.press('ArrowDown'); seen.push(await at()); }
      expect(seen).toEqual(['waiting Deployment checkout', 'Node worker-1', 'Deployment web', 'Deployment checkout']);
      await w.page.keyboard.press('Enter');
      await w.sees('#mapBack', /Placement/);
    });

    it('keeps both ends of a long name, because the end says which one it is', async () => {
      const [a, b] = ['a', 'b'].map((end) => deployment(`recommendation-service-for-everybody-${end}`)), long = 'gke-kubectlman-check-default-pool-1f0c9b4e-xa7q-of-a-very-big-cluster-in-europe-west4';
      await show([a!, b!, ...podsOf(a!, [long]), ...podsOf(b!, [long]), node(long)]);
      const [name, ...tiles] = (await w.page.$$eval(`${box(long)} text`, (all) => all.map((n) => n.textContent!))).filter((words) => words.includes('…'));
      expect(name).toMatch(/^gke-kubectlman-.*…[a-z0-9-]*-europe-west4$/);
      expect(tiles).toEqual([expect.stringMatching(/^recommend.*….*everybody-a$/), expect.stringMatching(/^recommend.*….*everybody-b$/)]);
      await w.page.click('#mapViews :text-is("Parts")');
      await expect.poll(async () => (await drawn('[data-id^="Deployment/"]')).length).toBe(2);
      expect((await w.page.$$eval('#mapPaper [data-id^="Deployment/"] text', (all) => all.map((n) => n.textContent!))).filter((words) => words.startsWith('rec'))).toEqual([expect.stringMatching(/body-a$/), expect.stringMatching(/body-b$/)]);
    });

    it('is as plain as the cluster is: one node, in no zone, and nothing that waits', async () => {
      const [api, db] = [deployment('api', { replicas: 2 }), workload('StatefulSet', 'db', {})];
      await show([api, db, ...podsOf(api, ['desktop', 'desktop']), ...podsOf(db, ['desktop']), node('desktop')]);
      expect(await read(box('desktop'))).toEqual([expect.stringMatching(/^desktop CPU \d+% memory \d+% api db$/)]);
      expect(await w.page.textContent('#mapPaper')).not.toMatch(/zone|wait|help|rules/i);
      await w.sees('#mapSaid', /Nothing stands out/);
      expect(await w.page.textContent('#mapLegend')).not.toMatch(/Lines|only for|in the way|waits|Rules/);
    });
  });

  describe('of a cluster you sign in to with a program', () => {
    const DENIED: Rule = { match: '', unlessAllowed: '/aws-stub', exit: 1, stderr: 'Unable to connect to the server: getting credentials: plugin "aws-stub" not allowed: policy set to "DenyAll"\n' };
    const EKS: LaunchOptions = { ...ON_DEMO, contexts: [{ name: 'my-eks', namespace: 'shop', exec: 'aws-stub' }], rules: [DENIED, ...clusterOf(shop)] };
    const showIt = async () => {
      w = await launch(EKS);
      await w.page.click('[aria-label="More for the namespace shop"]');
      await w.page.click('.menu :text("Show as a map")');
      await w.sees('#tabStrip .on', /Map of shop/);
    };
    const allow = async () => { await w.page.click('#signInAllow'); await w.page.click('#signInConfirm'); };

    it('asks it nothing before that is allowed, and draws by itself after', async () => {
      await showIt();
      await w.sees('#mapPaper', /^Nothing to draw yet\. This cluster needs aws-stub to sign you in\.$/);
      expect(await w.page.isVisible('#mapUnread')).toBe(false);
      expect(await w.page.isVisible('#signIn')).toBe(true);
      expect(w.ran()).toEqual([]);
      await allow();
      await w.sees('#mapPaper', /checkout/);
      await expect.poll(() => w.page.isVisible('#mapUnread')).toBe(false);
    });

    it('keeps the drawing when the sign-in has run out, and reads it again after', async () => {
      await showIt();
      await allow();
      await w.sees('#mapPaper', /checkout/);
      await w.quiet();
      fs.writeFileSync(`${w.dir}/bin/aws-stub`, "#!/bin/sh\necho 'Your session has expired. Run: aws sso login' >&2\nexit 1\n");
      w.rules([{ match: '.', stderr: 'Error from server (InternalError): an error on the server\n', exit: 1 }]);
      await w.page.click('#mapRefresh');
      await w.sees('#mapUnread', /^You are not signed in to this cluster\. What you see is from before that\.$/);
      await w.sees('#signInSaid', /aws sso login/);
      expect(await drawn('[data-id="Deployment/checkout"]')).toHaveLength(1);
      fs.writeFileSync(`${w.dir}/bin/aws-stub`, '#!/bin/sh\n');
      w.rules(clusterOf(shop.filter((o) => (o.metadata as { name: string }).name !== 'old-banner')));
      await w.page.click('#signInAgain');
      await expect.poll(() => w.page.isVisible('#mapUnread')).toBe(false);
      await w.sees('#mapRead', /^52 objects/);
      expect(await w.page.isVisible('#signIn')).toBe(false);
    });

    it('says so when the cluster does not accept it', async () => {
      await showIt();
      await allow();
      await w.sees('#mapPaper', /checkout/);
      await w.quiet();
      w.rules([{ match: '.', refused: true, stderr: 'error: You must be logged in to the server (Unauthorized)\n', exit: 1 }]);
      await w.page.click('#mapRefresh');
      await w.sees('#signInText', /my-eks does not accept your sign-in/);
      await w.sees('#mapUnread', /^The cluster did not accept your sign-in\. What you see is from before that\.$/);
      expect(await drawn('[data-id="Deployment/checkout"]')).toHaveLength(1);
    });
  });

  describe('what you export', () => {
    const open = async (opts?: LaunchOptions) => { await openShop(opts); await w.page.click('#mapExport'); await w.sees('#mapExportDialog', /Export this drawing/); };
    const as = (choice: string) => w.page.click(`#mapExportDialog label:has(:text-is("${choice}"))`);
    const tick = (words: string) => w.page.click(`#mapExportDialog label:has-text("${words}")`);
    const save = async () => {
      const [file] = await Promise.all([w.page.waitForEvent('download'), w.page.click('#exportSave')]);
      const bytes = fs.readFileSync(await file.path());
      return { name: file.suggestedFilename(), bytes, text: bytes.toString('utf8') };
    };
    /** How big a picture is, and the colour of a pixel in its corner. */
    const picture = (bytes: Buffer, type: string) => w.page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement('canvas');
      [c.width, c.height] = [img.naturalWidth, img.naturalHeight];
      const pen = c.getContext('2d')!;
      pen.drawImage(img, 0, 0);
      return { wide: c.width, high: c.height, corner: [...pen.getImageData(3, 3, 1, 1).data] };
    }, `data:${type};base64,${bytes.toString('base64')}`);

    it('is a drawing that needs nothing from this app', async () => {
      await open();
      // What you see in the dialog is the file itself.
      await expect.poll(() => w.page.$eval('#exportPreview img', (n) => (n as HTMLImageElement).naturalWidth)).toBeGreaterThan(900);
      const shown = await w.page.$$eval('#mapPaper text', (all) => all.map((n) => n.textContent));
      const { name, text, bytes } = await save();
      expect(await w.page.isVisible('#mapExportDialog')).toBe(false);
      expect(name).toBe('shop-traffic.svg');
      expect(text).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      const { words, broken } = await w.page.evaluate((xml) => {
        const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
        return { broken: doc.querySelector('parsererror')?.textContent, words: [...doc.querySelectorAll('text')].map((n) => n.textContent) };
      }, text);
      expect(broken).toBeUndefined();
      // Everything on screen is in it, under a title and over a legend.
      for (const one of new Set(shown)) expect(words).toContain(one);
      expect(words[0]).toBe('How does a request get in, and where does it stop?');
      expect(words[1]).toMatch(/^Traffic · namespace shop on demo · \d{1,2} \w+ 20\d\d$/);
      expect(words).toEqual(expect.arrayContaining(['Objects', 'Front door', 'Colours', 'all the others', 'Lines', 'named, but a rule blocks it', 'HTTPS 443', 'protocol and port']));
      // Nothing in it means something only here, and nothing in it runs or asks for more.
      expect(text).not.toMatch(/var\(|url\(|\s(class|style|data-[\w-]+|role|tabindex|aria-[\w-]+|href|on\w+)=|<(script|image|a|use|foreignObject|style)\b/);
      expect((await picture(bytes, 'image/svg+xml')).corner).toEqual([255, 255, 255, 255]);
    });

    it('is a picture twice as sharp, and dark if you want', async () => {
      await open();
      await as('PNG');
      await as('Dark');
      await expect.poll(() => w.page.$eval('#exportPreview img', (n) => (n as HTMLImageElement).src)).toContain('1b1c21');
      const big = await w.page.$eval('#exportPreview img', (n) => [(n as HTMLImageElement).naturalWidth, (n as HTMLImageElement).naturalHeight]);
      const { name, bytes } = await save();
      expect(name).toBe('shop-traffic.png');
      expect(await picture(bytes, 'image/png')).toEqual({ wide: big[0]! * 2, high: big[1]! * 2, corner: [0x1b, 0x1c, 0x21, 255] });
      // The window keeps its own look.
      expect(await w.page.getAttribute('html', 'data-theme')).toBe('light');
    });

    it('leaves out the title and the legend, and says what the drawing shows and nothing more', async () => {
      await open();
      const size = () => w.page.$eval('#exportPreview img', (n) => (n as HTMLImageElement).naturalHeight);
      await expect.poll(size).toBeGreaterThan(100);
      const whole = await size();
      await tick('The title above it');
      await expect.poll(size).toBeLessThan(whole);
      const untitled = await size();
      await tick('The legend below it');
      await expect.poll(size).toBeLessThan(untitled);
      const { text } = await save();
      expect(text).not.toMatch(/How does a request get in|Objects|protocol and port/);
      // Nobody picked anything, so there is nothing to ask about that. And what it says when you point isn't in it.
      expect(text).not.toMatch(/is set up to call| opacity="0\.14"/);
      await w.page.click('#mapExport');
      expect(await w.page.isVisible('#exportLitRow')).toBe(false);
    });

    it('has what you highlighted, if you want', async () => {
      await openShop();
      await w.page.click('#mapLight');
      await w.page.click('#mapPick .mapopt:text-is("redis")');
      const back = await w.page.$$eval('#mapPaper .back', (all) => all.filter((n) => !n.parentElement!.closest('.back')).length);
      await w.page.keyboard.press('ControlOrMeta+s');
      await w.sees('#exportLitRow', /What you highlighted/);
      const faint = async () => ((await save()).text.match(/ opacity="0\.14"/g) ?? []).length;
      const lines = await drawn('.back');
      expect([back > 10, await faint()]).toEqual([true, back]);
      await w.page.click('#mapExport');
      await tick('What you highlighted');
      expect(await faint()).toBe(0);
      // On screen it is as it was.
      expect(await drawn('.back')).toEqual(lines);
    });

    it('is text that GitHub draws', async () => {
      await open();
      await as('Markdown');
      await w.sees('#exportPreview pre', /```mermaid/);
      // That has no look of its own.
      expect(await w.page.$$eval('[name="mapLook"]', (all) => all.map((n) => (n as HTMLInputElement).disabled))).toEqual([true, true]);
      const { name, text } = await save();
      expect(name).toBe('shop-traffic.md');
      expect(text).toMatch(/^### How does a request get in, and where does it stop\?\n/);
      for (const line of [
        'flowchart LR', 'Outside(("outside"))', 'Deployment_web["web<br>Deployment"]', 'Service_search["search<br>Service, finds no pods"]',
        'Outside -- "HTTPS 443" --> Door_203_0_113_10', 'Ingress_shop -- "/api/checkout, HTTP 80" --> Deployment_checkout', 'Deployment_web -. "HTTP 80" .-> Deployment_cart',
        'Deployment_cart -. "TCP 5432, a rule blocks it" .-x StatefulSet_postgres', 'Deployment_web -. "HTTP 80, nobody answers" .-x Service_search', 'Deployment_egress_proxy -. "TCP 443" .-> Service_payments',
      ]) expect(text.split('\n').map((l) => l.trim())).toContain(line);
      expect(text).toMatch(/Nobody measured the traffic, and a rule only counts if the cluster's network keeps to it\.\n$/);
    });

    it('says so when a picture can not be made, and keeps what you picked', async () => {
      await open();
      await as('PNG');
      // More than a browser has room for.
      await w.page.evaluate(() => { HTMLCanvasElement.prototype.toBlob = (done) => done(null); });
      await w.page.click('#exportSave');
      await w.sees('#exportWhy', /too big for a PNG.*SVG/);
      expect(await w.page.isVisible('#mapExportDialog')).toBe(true);
      await as('SVG');
      expect(await w.page.isVisible('#exportWhy')).toBe(false);
      expect((await save()).name).toBe('shop-traffic.svg');
    });

    it('can be copied when it is text, and closes with Escape', async () => {
      await open();
      expect(await w.page.isVisible('#exportCopy')).toBe(false);
      await as('Markdown');
      await w.page.evaluate(() => { document.addEventListener('copy', () => { document.title = document.getSelection()!.toString() || (document.activeElement as HTMLTextAreaElement).value; }); });
      await w.page.click('#exportCopy');
      await w.sees('#exportCopy', /Copied/);
      expect(await w.page.title()).toMatch(/```mermaid/);
      await w.page.keyboard.press('Escape');
      await expect.poll(() => w.page.isVisible('#mapExportDialog')).toBe(false);
    });

    it('is of what is on screen: the parts as a table, and what is in the middle', async () => {
      await openShop();
      await w.page.click('#mapViews :text-is("Parts")');
      await w.page.click('#mapExport');
      await as('Markdown');
      const parts = await save();
      expect(parts.name).toBe('shop-parts.md');
      const rows = parts.text.split('\n').filter((l) => l.startsWith('|'));
      expect(rows[0]).toBe('| What runs | Way in | Settings and storage of its own | Rules for it | Used by several |');
      expect(rows).toHaveLength(2 + 8);
      expect(rows).toContain('| **checkout**<br>Deployment | 80 → 8080 | Secret payments-key (as files) | NetworkPolicy checkout-in<br>2 to 6 pods<br>2 stay up<br>ServiceAccount checkout | Ingress shop (/api/checkout)<br>Secret db-login (DB_PASSWORD)<br>ConfigMap prices (/etc/prices) |');
      expect(parts.text).toMatch(/\*\*Nothing here uses:\*\* ConfigMap old-banner/);
      await w.page.click('#mapPaper [data-id="Secret/db-login"] text:text-is("db-login")');
      await w.page.click('#mapExport');
      await as('SVG');
      const about = await save();
      expect(about.name).toBe('shop-db-login.svg');
      expect(about.text).toMatch(/>db-login<.*Secret · namespace shop on demo · .*>If you change it</s);
    });

    it('says in words what one in the middle has around it', async () => {
      await openShop();
      const around = async (id: string, name: string) => {
        await w.page.click(`#mapPaper [data-id="${id}"] text:text-is("${name}")`);
        await w.page.click('#mapExport');
        await as('Markdown');
        const { text } = await save();
        await w.page.click('#mapBack');
        return text.split('\n').map((l) => l.trim());
      };
      expect(await around('Deployment/checkout', 'checkout')).toEqual(expect.arrayContaining([
        '### checkout', 'Ingress_shop -- "/api/checkout, HTTP 80" --> Service_checkout', 'Service_checkout --> Deployment_checkout',
        'Deployment_checkout -- "as DB_PASSWORD" --> Secret_db_login', 'Deployment_checkout -- "in /etc/prices" --> ConfigMap_prices', 'Deployment_checkout -. "TCP 5432" .-> Service_postgres',
        // Also what is no line of its own in the map.
        'NetworkPolicy_checkout_in --> Deployment_checkout', 'NetworkPolicy_nobody_by_default -- "for everything here" --> Deployment_checkout',
      ]));
      expect(await around('Service/search', 'search')).toEqual(expect.arrayContaining([
        'Deployment_web -. "HTTP 80, nobody answers" .-x Service_search', 'Service_search -. "looks for app=search-api" .-x Deployment_search',
      ]));
    });

    it('is also right when names and paths have in them what means something in such a text', async () => {
      const odd = [
        // `style` starts something in Mermaid, and these two ConfigMaps only differ in what a key can't have.
        deployment('style', { files: { '/a': { configMap: 'a.b' }, '/b': { configMap: 'a-b' } } }), service('style', 80), plain('ConfigMap', 'a.b'), plain('ConfigMap', 'a-b'),
        ingress('odd', 'odd.example.com', [['/x(/|$)(.*)"<b>&amp;', 'style'], ['/fa:fa-car', 'web']]),
      ];
      await openShop({ ...ON_DEMO, rules: clusterOf([...shop, ...odd]) });
      const text = async (view: string) => { await w.page.click(`#mapViews :text-is("${view}")`); await w.page.click('#mapExport'); await as('Markdown'); return (await save()).text; };
      expect(await text('Traffic')).toContain('  Ingress_odd -- "/x(/#124;#36;)(.#42;)#34;#60;b#62;#38;amp#59;, HTTP 80" --> Deployment_style\n');
      expect(await text('Traffic')).toContain('  Ingress_odd -- "/fa#58;fa-car, HTTP 80" --> Deployment_web\n');
      expect(await text('Parts')).toContain('| 80 | ConfigMap a.b (as files)<br>ConfigMap a-b (as files) |  | Ingress odd (/x(/\\|&#36;)(.\\*)"\\<b\\>\\&amp;) |');
      await w.page.click('#mapPaper [data-id="Deployment/style"] text:text-is("style")');
      await w.page.click('#mapExport');
      const { text: around } = await save();
      expect(around.match(/"in \/[ab]" --> .*/g)).toEqual(['"in /a" --> ConfigMap_a_b', '"in /b" --> ConfigMap_a_b_2']);
    });
  });
});
