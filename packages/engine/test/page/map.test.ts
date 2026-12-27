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
      await w.page.click('#mapSaid :text-is("Clear")');
      await w.sees('#mapSaid', /What stands out/);
      expect(await drawn('.back')).toEqual([]);
      expect(await off()).toEqual([]);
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
});
