/** The view of a map that says who may talk to whom. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deployment, from, letsIn, podsOf, policy, service, shop, space, written, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, PAGE, type LaunchOptions } from './harness.js';
import { drawn, openWith, SHOP_FILE, start, w, type Written } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

describe.skipIf(!can)('a map of who may talk to whom', PAGE, () => {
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
    await w.sees('#mapSaid', /^web may get to cart on TCP port 8080, and the namespace monitoring on 9090\.$/);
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
    await start({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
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

  it('has all of a long name at the left and in a card, and as much as fits above a column', async () => {
    const [from, to] = ['orders-worker-for-the-night', 'orders-database-with-a-long-name'];
    await show([...up(from, { DB: `http://${to}` }), ...up(to), letsIn('db-in', to, [{ podSelector: { matchLabels: { app: 'nobody' } } }], 8080)]);
    const [card] = await cards();
    expect(card).toContain(`${from} to ${to} is blocked`);
    expect(card).not.toContain('…');
    expect(await w.page.$$eval('#mapPaper [data-id][aria-label^="from Deployment "] text:first-of-type', (all) => all.map((n) => n.textContent))).toEqual([from, to]);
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
