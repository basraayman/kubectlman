/** A map: how what is in a namespace or in a collection belongs together, as a drawing. The other views, the highlighting and the export have files of their own. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deployment, from, ingress, letsIn, node, plain, podsOf, service, shop, space, written } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, PAGE, type LaunchOptions, type Rule } from './harness.js';
import { drawn, lit, ON_DEMO, openMap, openShop, openWith, pointAt, SHOP_FILE, start, tangled, w, type Written } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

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
    await start({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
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
    await openShop();
    const [answer] = await Promise.all([w.page.waitForResponse((r) => r.url().endsWith('/map')), w.page.click('#mapRefresh')]), { things } = await answer.json() as { things: { id: string; kind: string }[] };
    await w.page.click('#mapViews :text-is("Parts")');
    const there = await drawn('[data-id]');
    expect(await w.page.$$eval('#mapPaper text', (all) => all.map((n) => n.textContent).filter((one) => one!.includes('…')))).toEqual([]);
    const expected = things.filter((t) => !['Outside', 'Door', 'Host'].includes(t.kind)).map((t) => t.id).sort();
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

  it('has room for every way in from outside', async () => {
    const all = Array.from({ length: 9 }, (_, i) => deployment(`one-${i}`, { port: 8080 }));
    await openWith([...all, ...all.flatMap((d, i) => [...podsOf(d, ['n']), service(`one-${i}`, 7000 + i, 8080, { type: 'LoadBalancer' })])], 'Traffic');
    expect(await drawn('[data-from="Outside"]')).toHaveLength(9);
    expect(await tangled()).toEqual([]);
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

  it('has the words on lines that come back to the same place once, and different ones under each other', async () => {
    const back = ['a', 'b', 'c', 'd'].map((name) => deployment(name, { port: 8080, env: { FRONT: 'http://web', ...(name === 'd' && { METRICS: 'web:9090' }) } })), web = deployment('web', { port: 8080, env: { A: 'http://a', B: 'http://b', C: 'http://c', D: 'http://d' } });
    const ports = [{ port: 80, targetPort: 8080, protocol: 'TCP' }, { port: 9090, targetPort: 9090, protocol: 'TCP' }];
    await openWith([web, ...back, service('web', 80, 8080, { ports }), ...['a', 'b', 'c', 'd'].map((name) => service(name, 80, 8080)), ...[web, ...back].flatMap((d) => podsOf(d, ['n']))], 'Traffic');
    expect((await drawn('[data-to="Service/web"]')).sort()).toEqual(['Deployment/a>Service/web', 'Deployment/b>Service/web', 'Deployment/c>Service/web', 'Deployment/d>Service/web']);
    expect(await tangled()).toEqual([]);
    expect(await w.page.$$eval('#mapPaper [data-to="Service/web"]', (all) => [...new Set(all.map((n) => n.textContent))].sort())).toEqual(['HTTP 80', 'HTTP 80, TCP 9090']);
    // And nothing is cut when there's room for it.
    expect(await w.page.$$eval('#mapPaper text', (all) => all.map((n) => n.textContent).filter((one) => one!.includes('…')))).toEqual([]);
  });

  it('has a number for the words on lines that come back when there are more than two', async () => {
    const calls = { a: 'http://web', b: 'web:9090', c: 'https://web:8443', d: 'web:5000' }, back = Object.entries(calls).map(([name, url]) => deployment(name, { port: 8080, env: { WEB: url } }));
    const web = deployment('web', { port: 8080, env: Object.fromEntries(Object.keys(calls).map((name) => [name.toUpperCase(), `http://${name}`])) }), ports = [80, 9090, 8443, 5000].map((port) => ({ port, targetPort: port, protocol: 'TCP' }));
    await openWith([web, ...back, service('web', 80, 80, { ports }), ...Object.keys(calls).map((name) => service(name, 80, 8080)), ...[web, ...back].flatMap((d) => podsOf(d, ['n']))], 'Traffic');
    expect(await tangled()).toEqual([]);
    expect(await w.page.$$eval('#mapPaper [data-to="Service/web"]', (all) => [...new Set(all.map((n) => n.textContent))])).toEqual(['HTTP 80 and 3 more']);
    await pointAt('Deployment/d', 'Service/web');
    await w.sees('#mapSaid', /d is set up to call web, on TCP port 5000/);
  });

  it('opens a long list at a size you can read, and still fits all of it when you ask', async () => {
    await openWith(Array.from({ length: 30 }, (_, i) => deployment(`one-${i}`)), 'Parts', { viewport: { width: 1280, height: 820 } });
    await w.sees('#mapScale', /^100%$/);
    const box = async (selector: string) => (await w.page.locator(selector).first().boundingBox())!, stage = await box('#mapStage'), first = await box('#mapPaper text:text-is("one-0")');
    expect(first.y).toBeGreaterThan(stage.y);
    expect(first.y).toBeLessThan(stage.y + 120);
    await w.page.click('#mapFit');
    const all = await box('#mapPaper > svg');
    expect(all.y).toBeGreaterThanOrEqual(stage.y);
    expect(all.y + all.height).toBeLessThanOrEqual(stage.y + stage.height);
  });

  it('has many around the one in the middle too, with one line from all of them', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `worker-${i}`), all = names.map((name) => deployment(name, { port: 8080, env: { AUTH: 'http://auth' }, secrets: { PASSWORD: ['login', 'password'] } })), auth = deployment('auth', { port: 8080 });
    await openWith([...all, auth, ...[...all, auth].flatMap((d) => podsOf(d, ['n'])), service('auth', 80, 8080), ingress('in', 'login.example.com', [['/', 'auth'], ['/token', 'auth']]), letsIn('auth-in', 'auth', [...from(...names.slice(3)), space('ingress-nginx')], 8080)], 'Parts', { viewport: { width: 1280, height: 820 } });
    const middle = async (id: string) => { await w.page.focus(`#mapPaper [data-id="${id}"]`); await w.page.keyboard.press('Enter'); await expect.poll(() => w.page.isVisible('#mapBack')).toBe(true); };
    const inSight = () => w.page.evaluate(() => { const { top, bottom } = document.querySelector('#mapStage')!.getBoundingClientRect(); return [...document.querySelectorAll('#mapPaper [data-id^="Deployment/worker-"]')].filter((n) => { const box = n.getBoundingClientRect(); return box.top >= top && box.bottom <= bottom; }).length; });
    await middle('Secret/login');
    expect(await tangled()).toEqual([]);
    expect(await inSight()).toBe(40);
    expect(Number.parseInt((await w.page.textContent('#mapScale'))!)).toBeGreaterThanOrEqual(60);
    expect(await drawn('[data-to="Secret/login"]')).toHaveLength(1);
    expect(await w.page.textContent('#mapPaper')).toContain('Who uses it, 40 in all');
    // Any of them still says what it is about.
    await w.page.hover('#mapPaper text:text-is("worker-7")');
    await w.sees('#mapSaid', /worker-7/);
    expect(await lit()).toEqual(['Deployment/worker-7', 'Secret/login']);
    expect(await drawn('[data-from]:not(.back)')).toHaveLength(1);
    await w.page.click('#mapBack');
    // The ones that can't get in come first, with a line of their own.
    await middle('Deployment/auth');
    expect(await tangled()).toEqual([]);
    expect(await inSight()).toBe(40);
    // And so does what comes in from outside. The others only name it.
    expect(await w.page.$$eval('#mapPaper [data-to="Service/auth"]', (all) => all.map((n) => [n.classList.contains('stop'), n.querySelector('path')!.getAttribute('stroke-dasharray')]))).toEqual([[true, '6 5'], [false, null], [false, '1 5']]);
    // A line that stands for many says it of one, and who else that goes for.
    await pointAt('Deployment/worker-3', 'Service/auth');
    await w.sees('#mapSaid', /^worker-3 is set up to call auth [^.]*AUTH in its settings names it\. [^.]*\. The rule auth-in allows it\. The same goes for worker-4, worker-5 and 34 more\.$/);
    await pointAt('Ingress/in', 'Service/auth');
    await w.sees('#mapSaid', /^What comes in for login\.example\.com\/ goes to auth.* What comes in for login\.example\.com\/token goes to auth/);
    const places = await w.page.$$eval('#mapPaper > svg > [data-id^="Deployment/worker-"]', (all) => all.map((n) => ({ id: n.getAttribute('data-id'), box: n.querySelector('rect')!.getBoundingClientRect() })).sort((a, b) => a.box.x - b.box.x || a.box.y - b.box.y).map(({ id }) => id));
    expect(places.slice(0, 3)).toEqual(['Deployment/worker-0', 'Deployment/worker-1', 'Deployment/worker-2']);
    // Its rules and its pods are next to it, however high the others are.
    const [rule, me, pod] = await Promise.all(['NetworkPolicy/auth-in', 'Deployment/auth', 'Pod/auth-6c8f9-a'].map(async (id) => (await w.page.locator(`#mapPaper > svg > [data-id="${id}"] > rect`).first().boundingBox())!));
    expect(me!.y - rule!.y - rule!.height).toBeLessThan(40);
    expect(pod!.y - me!.y - me!.height).toBeLessThan(40);
    expect(await w.page.$$eval('#mapPaper text', (all) => all.filter((n) => n.textContent === 'a rule keeps it out').length)).toBe(3);
  });

  it('has many that it needs in the same way, with one line to those it calls and one to what it uses', async () => {
    const names = Array.from({ length: 18 }, (_, i) => `api-${i}`), apis = names.map((name) => deployment(name, { port: 8080 }));
    const gateway = deployment('gateway', { port: 8080, env: Object.fromEntries(names.map((name, i) => [`URL_${i}`, `http://${name}`])), secrets: { PASSWORD: ['login', 'password'] }, files: { '/etc/login': { secret: 'login' } } });
    await openWith([gateway, ...apis, ...names.map((name) => service(name, 80, 8080)), ...[gateway, ...apis].flatMap((d) => podsOf(d, ['n']))], 'Traffic');
    await w.page.focus('#mapPaper [data-id="Deployment/gateway"]');
    await w.page.keyboard.press('Enter');
    await expect.poll(() => w.page.isVisible('#mapBack')).toBe(true);
    expect(await tangled()).toEqual([]);
    expect(await w.page.textContent('#mapPaper')).toContain('What it needs, 19 in all');
    expect(await drawn('> svg > [data-from="Deployment/gateway"]')).toEqual(['Deployment/gateway>Secret/login', 'Deployment/gateway>Service/api-0']);
    await pointAt('Deployment/gateway', 'Service/api-0');
    await w.sees('#mapSaid', /^gateway is set up to call api-0 [^.]*URL_0 in its settings names it\. .* The same goes for api-1, api-2 and 15 more\.$/);
    await pointAt('Deployment/gateway', 'Secret/login');
    await w.sees('#mapSaid', /^gateway reads the Secret login when it starts, as PASSWORD\. .*\/etc\/login/);
  });

  it('says why there is nothing to see', async () => {
    await start({ ...ON_DEMO, rules: [{ match: '^get [a-z.,]+ -n shop -o json$', stderr: 'Unable to connect to the server: dial tcp 10.0.0.1:6443: i/o timeout\n', exit: 1 }, ...clusterOf([])] });
    await openMap();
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
    await openMap();
    await w.sees('#tabStrip .on', /Map of shop/);
    expect(await w.page.$$eval('#tabStrip .reqtab', (all) => all.length)).toBe(2);
    await expect.poll(() => w.page.$eval('#mapViews .on', (n) => n.textContent)).toBe('Parts');
    expect(await w.page.textContent('#mapScale')).toBe(scale);
  });

  it('lists the pods of a namespace from the same menu', async () => {
    await start({ contexts: [{ name: 'demo', namespace: 'shop' }] });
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
    await start({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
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

  describe('of a cluster you sign in to with a program', () => {
    const DENIED: Rule = { match: '', unlessAllowed: '/aws-stub', exit: 1, stderr: 'Unable to connect to the server: getting credentials: plugin "aws-stub" not allowed: policy set to "DenyAll"\n' };
    const EKS: LaunchOptions = { ...ON_DEMO, contexts: [{ name: 'my-eks', namespace: 'shop', exec: 'aws-stub' }], rules: [DENIED, ...clusterOf(shop)] };
    const showIt = async () => {
      await start(EKS);
      await openMap();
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
});
