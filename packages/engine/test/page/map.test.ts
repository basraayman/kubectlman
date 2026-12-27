/** A map: how what is in a namespace or in a collection belongs together, as a drawing. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { shop, written } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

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
});
