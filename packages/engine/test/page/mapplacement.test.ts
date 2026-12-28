/** The view of a map that says where everything runs, and why a pod waits. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { asked, askedBy, deployment, node, nodes, podsOf, shop, workload, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, PAGE, type Rule } from './harness.js';
import { drawn, ON_DEMO, openMap, openWith, SHOP_FILE, start, tangled, w } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

describe.skipIf(!can)('a map of where it runs', PAGE, () => {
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
    await start({ ...ON_DEMO, rules: [...slow, { match: '^get pods -A ', stdout: asked }, ...clusterOf(shop)] });
    const looks = () => w.ran().filter((c) => /^get nodes|^get pods -A/.test(c)).length, click = (view: string) => w.page.click(`#mapViews :text-is("${view}")`);
    await openMap();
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
    const [head, api1, full, jobs1] = await Promise.all(['Not here, because this node', 'api', 'is too full', 'jobs'].map((words) => place(`${box('a')} text:text-is("${words}") >> nth=-1`)));
    expect([head!.y < api1!.y, full!.x > jobs1!.x + jobs1!.width]).toEqual([true, true]);
    // The names are under each other, and what it has against them too. Not by their boxes: the tail of a j sticks out of its own in some fonts.
    const from = (words: string) => w.page.$$eval(`${box('a')} text`, (all, one) => all.filter((n) => n.textContent === one).at(-1)!.getAttribute('x'), words);
    expect([await from('jobs'), await from('has no disk=ssd and is too full')]).toEqual([await from('api'), await from('is too full')]);
    expect(await drawn('> svg > [data-to]')).toEqual([]);
    await w.page.hover('#mapPaper [aria-label="waiting Deployment jobs"] text');
    await w.sees('#mapSaid', /^The pod of jobs has no node yet\./);
    expect(await read('#mapPaper [data-to]:not(.back)')).toEqual(['jobs has no disk=ssd and is too full', 'jobs is only for gpu']);
    expect(await nodeNames(':not(.back)')).toEqual(['a', 'b']);
  });

  it('has room for all it has against what waits, on an arrow and in a node', async () => {
    const why = 'is only for dedicated=database and is too full', full = node('db', undefined, { taints: [{ key: 'dedicated', value: 'database', effect: 'NoSchedule' }] });
    for (const [i, names] of [['api'], ['api', 'mail']].entries()) {
      if (i > 0) await w.close();
      const all = names.map((name) => deployment(name, { cpu: '500m' }));
      await show([...all, ...all.flatMap((d) => podsOf(d, [undefined])), full], askedBy([], [['db', 'x', '1900m', '1Gi']]));
      expect(await w.page.$$eval('#mapPaper [data-to="Node/db"]', (found) => found.map((n) => n.querySelector('text:last-of-type')!.textContent))).toEqual(names.map(() => why));
      expect(await tangled()).toEqual([]);
    }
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
    await start({ data: { 'collections/shop-1.yaml': SHOP_FILE } });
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
    const [a, b] = ['a', 'b'].map((end) => deployment(`recommendation-service-for-everybody-everywhere-in-the-world-${end}`)), long = 'gke-kubectlman-check-default-pool-1f0c9b4e-xa7q-of-a-very-big-cluster-in-europe-west4';
    await show([a!, b!, ...podsOf(a!, [long]), ...podsOf(b!, [long]), node(long)]);
    const [name, ...tiles] = (await w.page.$$eval(`${box(long)} text`, (all) => all.map((n) => n.textContent!))).filter((words) => words.includes('…'));
    expect(name).toMatch(/^gke-kubectlman-.*…[a-z0-9-]*-europe-west4$/);
    expect(tiles).toEqual([expect.stringMatching(/^recommend.*….*world-a$/), expect.stringMatching(/^recommend.*….*world-b$/)]);
    await w.page.click('#mapViews :text-is("Parts")');
    await expect.poll(async () => (await drawn('[data-id^="Deployment/"]')).length).toBe(2);
    expect((await w.page.$$eval('#mapPaper [data-id^="Deployment/"] text', (all) => all.map((n) => n.textContent!))).filter((words) => words.startsWith('rec'))).toEqual([expect.stringMatching(/world-a$/), expect.stringMatching(/world-b$/)]);
  });

  it('has names in full that only differ in the middle', async () => {
    const all = ['argocd-applicationset-controller', 'argocd-application-controller', 'argocd-server'].map((name) => deployment(name));
    await show([...all, ...all.flatMap((d) => podsOf(d, ['node-1'])), node('node-1')]);
    expect(await read(box('node-1'))).toEqual([expect.stringMatching(/ argocd-applicationset-controller argocd-application-controller argocd-server$/)]);
  });

  it('has the names that clouds give to nodes in full, with tiles that fill the node', async () => {
    const names = ['ip-10-100-123-145.eu-west-1.compute.internal', 'ip-10-100-201-17.eu-west-1.compute.internal'], all = ['api', 'web'].map((name) => deployment(name));
    await show([...all, ...all.flatMap((d) => podsOf(d, names)), ...names.map((name, i) => node(name, `eu-west-1${'ab'[i]!}`))]);
    expect((await Promise.all(names.map((name) => read(box(name))))).flat()).toEqual(names.map((name) => expect.stringMatching(new RegExp(`^${name} CPU `))));
    const [whole, ...tiles] = await Promise.all([box(names[0]!) + ' > rect', ...all.map((_, i) => `${box(names[0]!)} [data-id^="Deployment/"] >> nth=${i} >> rect >> nth=0`)].map(place)), right = Math.max(...tiles.map((t) => t.x + t.width));
    expect(whole!.x + whole!.width - right).toBeCloseTo(tiles[0]!.x - whole!.x, 0);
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
