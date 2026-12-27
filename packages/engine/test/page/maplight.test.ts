/** What you highlight on a map. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deployment, plain, podsOf, service, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, PAGE } from './harness.js';
import { drawn, lit, openShop, openWith, w } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

describe.skipIf(!can)('what you highlight on a map', PAGE, () => {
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

  it.each([
    ['ConfigMap', 'of the kind they all are', ['a', 'b', 'c', 'd', 'e'].map((name) => plain('ConfigMap', name, { data: { X: '1' } }))],
    ['Several', 'for several kinds', [...['a', 'b', 'c'].map((name) => plain('ConfigMap', name, { data: { X: '1' } })), plain('Secret', 'd'), plain('Secret', 'e')]],
  ])('has no warning for what is only good to know, but the symbol %s, %s', async (kind, _, shared: Json[]) => {
    const uses = { from: shared.filter((o) => o.kind === 'ConfigMap').map((o) => (o.metadata as { name: string }).name), secrets: Object.fromEntries(shared.filter((o) => o.kind === 'Secret').map((o) => { const { name } = o.metadata as { name: string }; return [name.toUpperCase(), [name, 'key'] as [string, string]]; })) };
    const up = (name: string): Json[] => { const d = deployment(name, { port: 8080, ...uses }); return [d, ...podsOf(d, ['node-1']), service(name, 80, 8080)]; };
    await openWith([...['api', 'web', 'cart'].flatMap(up), ...shared], 'Parts');
    await w.sees('#mapSaid', /5 are used by several/);
    expect(await w.page.$$eval('#mapSaid .mapnote:has-text("used by several") path', (all) => all.map((n) => n.getAttribute('data-kind')))).toEqual([kind]);
  });

  it('has no warning either for a list of addresses that several read, and keeps those lit', async () => {
    const names = ['api', 'web', 'cart'], up = (name: string, from: string[] = []): Json[] => { const d = deployment(name, { port: 8080, from }); return [d, ...podsOf(d, ['node-1']), service(name, 80, 8080)]; };
    const urls = plain('ConfigMap', 'urls', { data: Object.fromEntries(names.map((name) => [`${name.toUpperCase()}_URL`, `http://${name}`])) });
    await openWith([...names.flatMap((name) => up(name, ['urls'])), ...up('other'), urls], 'Traffic');
    const note = '#mapSaid .mapnote:has-text("the list in urls")';
    await w.sees('#mapSaid', /the list in urls doesn't say who calls whom/);
    expect(await w.page.$$eval(`${note} path`, (all) => all.map((n) => n.getAttribute('data-kind')))).toEqual(['ConfigMap']);
    await w.page.click(note);
    await expect.poll(lit).toEqual(['ConfigMap/urls', 'Deployment/api', 'Deployment/cart', 'Deployment/web']);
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
