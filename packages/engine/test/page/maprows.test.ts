/** From the rows of a table to the map they are on. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deployment, nodes, podsOf, shop } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, PAGE, type LaunchOptions, type Rule } from './harness.js';
import { drawn, lit, ON_DEMO, start, w, type Written } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

/** What kubectl prints for rows like these. */
const table = (...rows: string[][]): string => {
  const wide = rows[0]!.map((_, i) => Math.max(...rows.map((cells) => cells[i]!.length)) + 3);
  return rows.map((cells) => `${cells.map((cell, i) => cell.padEnd(wide[i]!)).join('').trimEnd()}\n`).join('');
};
const named = (...names: string[]): string => table(['NAME', 'AGE'], ...names.map((name) => [name, '4d']));
const spaces = ['kube-system', 'shop'].map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
/** And for everything of this kind in the shop. */
const all = (kind: string): string => named(...([...shop, ...nodes] as Written[]).filter((o) => o.kind === kind).map(({ metadata }) => metadata.name));

describe.skipIf(!can)('from a table to a map', PAGE, () => {
  const open = (tables: Record<string, string>, { rules = [], ...more }: LaunchOptions = {}) =>
    start({ ...ON_DEMO, rules: [...Object.entries(tables).map(([line, stdout]): Rule => ({ match: `^get ${line}$`, stdout })), ...rules, ...clusterOf([...shop, ...spaces])], ...more });
  /** Run it in the first tab, and keep the rows that have this in them. */
  const run = async (command: string, only = ''): Promise<void> => {
    await w.page.click('#tabStrip .reqtab:first-child .reqname');
    await w.type(`kubectl ${command}`);
    // How the one before ended is there until this one runs.
    const times = () => w.ran().filter((line) => line === command).length, before = times();
    await w.send();
    await expect.poll(times).toBe(before + 1);
    await w.sees('#runStatus', /exit \d/);
    // The same command again keeps what was filtered.
    if (only !== await w.page.inputValue('#filter')) await w.page.fill('#filter', only);
    if (only !== '') await w.sees('#filterCount', / of /);
  };
  const map = () => w.page.click('#mapIt');
  const menu = () => w.page.$$eval('.menu button', (list) => list.map((n) => n.textContent));
  const pick = (item: string) => w.page.click(`.menu button:text-is("${item}")`);
  const chips = () => w.page.$$eval('#mapSaid .picked', (list) => list.map((n) => n.textContent));
  /** Which map it is, how you look at it, what the row above it says it's about, and how much is faded. */
  const seen = () => w.page.evaluate(() => {
    const words = (selector: string) => [...document.querySelectorAll(selector)].map((n) => n.textContent).join();
    const isBack = document.querySelector('#mapBack')!.checkVisibility();
    const said = document.querySelector('#mapSaid')!.checkVisibility() ? words(isBack ? '#mapSaid' : '#mapSaid .picked') : '';
    return [words('#tabStrip .on .reqname'), words('#mapViews .on'), said, document.querySelector('#mapPaper .back') ? 'some faded' : document.querySelector('#mapPaper > svg') ? 'all lit' : 'nothing yet'];
  });

  it('is the map of that namespace, with nothing faded when it has all of them', async () => {
    // One that has no pods isn't in the table, and that's no reason to fade it.
    await open({ 'pods -n shop': all('Pod') }, { rules: clusterOf([...shop, ...spaces, deployment('asleep', { replicas: 0 })]) });
    await run('get pods -n shop');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
    await w.sees('#mapSaid', /What stands out/);
  });

  it('keeps only the rows you see lit, until you let go of that', async () => {
    await open({ 'pods -n shop': all('Pod') });
    await run('get pods -n shop', '-6c8f9-b');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '3 pods from your table×', 'some faded']);
    // Those of web, checkout and cart, with what they talk to and what leads to them.
    expect(await lit()).toEqual(['Deployment/cart', 'Deployment/checkout', 'Deployment/egress-proxy', 'Deployment/redis', 'Deployment/web', 'Ingress/shop', 'Service/search', 'StatefulSet/postgres']);
    await w.page.click('#mapSaid .picked');
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
  });

  it('keeps them lit in every way to look at it, together with what you highlight', async () => {
    await open({ 'pods -n shop': all('Pod') });
    await run('get pods -n shop', 'checkout');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '5 pods from your table×', 'some faded']);
    for (const view of ['Placement', 'Access', 'Parts']) {
      await w.page.click(`#mapViews :text-is("${view}")`);
      await expect.poll(seen).toEqual(['Map of shop', view, '5 pods from your table×', 'some faded']);
      const mine = await drawn('[data-id]:not(.back, .back *)');
      expect([view, mine.includes('Deployment/checkout'), mine.includes('Deployment/search')]).toEqual([view, true, false]);
    }
    await w.page.click('#mapViews :text-is("Traffic")');
    await w.page.click('#mapLight');
    await w.page.click('#mapPick .mapopt:text-is("TCP 5432")');
    expect(await chips()).toEqual(['5 pods from your table×', 'TCP 5432×']);
    expect(await drawn('[data-from]:not(.back)')).toEqual(['Deployment/checkout>Service/postgres']);
    // Nothing that has to do with these pods goes over this one.
    expect(await w.page.isDisabled('#mapPick .mapopt:text-is("TCP 6379")')).toBe(true);
    await w.page.click('#mapPick .mapopt:text-is("TCP 5432")');
    expect(await chips()).toEqual(['5 pods from your table×']);
    await w.page.click('#mapPick :text-is("Clear")');
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
  });

  it('lights them up on a map that is open already, however long the cluster takes', async () => {
    await open({ 'pods -n shop': all('Pod') });
    await run('get pods -n shop');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
    w.rules([{ match: '^get pods -n shop$', stdout: all('Pod') }, { match: ' -o json$', hang: true }]);
    await run('get pods -n shop', 'checkout');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '5 pods from your table×', 'some faded']);
  });

  it('finds one that came later once the map is read again', async () => {
    const late = deployment('late');
    await open({ 'pods -n shop': all('Pod') });
    await run('get pods -n shop');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
    w.rules([{ match: '^get pods -n shop$', stdout: named('late-6c8f9-a') }, ...clusterOf([...shop, ...spaces, late, ...podsOf(late, ['worker-1'])])]);
    await run('get pods -n shop');
    await map();
    await expect.poll(async () => (await seen())[2]).toMatch(/^late-6c8f9-a is ready/);
  });

  it('forgets them when you go to another namespace before the map is there', async () => {
    const dns = deployment('dns', { namespace: 'kube-system' });
    await open({ 'pods -n shop': all('Pod'), 'ns -o name': 'namespace/kube-system\nnamespace/shop\n' }, { rules: [{ match: '^get \\S+ -n shop -o json$', hang: true }, ...clusterOf([...shop, ...spaces, dns])] });
    await w.page.click('.nsread');
    await w.sees('#tree', /kube-system/);
    await run('get pods -n shop', 'checkout');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'nothing yet']);
    await w.page.click('#tree .child:has-text("kube-system")');
    await expect.poll(seen).toEqual(['Map of kube-system', 'Traffic', '', 'all lit']);
  });

  it('puts it in the middle when it is one, from its own menu too', async () => {
    await open({ 'pods -n shop': all('Pod') });
    await run('get pods -n shop', 'postgres-0');
    await map();
    await expect.poll(async () => (await seen())[2]).toMatch(/^postgres-0 is ready, on db-1/);
    expect(await drawn('[data-id^="Pod/"]')).toEqual(['Pod/postgres-0']);
    await run('get pods -n shop');
    await w.page.click('#rows .rowname:text-is("web-6c8f9-b")');
    await pick('Show on the map');
    await expect.poll(async () => (await seen())[2]).toMatch(/^web-6c8f9-b is ready, on worker-2/);
    // It's the map that was open already, and from there you get to all of it.
    expect(await w.page.$$eval('#tabStrip .reqtab', (list) => list.length)).toBe(2);
    await w.page.click('#mapBack');
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
  });

  it('asks which one when they are in several namespaces', async () => {
    const row = (namespace: string, name: string) => [namespace, name, '1/1'];
    await open({ 'pods -A': table(['NAMESPACE', 'NAME', 'READY'], row('kube-system', 'dns-1'), row('shop', 'web-6c8f9-a'), row('kube-system', 'dns-2'), row('shop', 'redis-6c8f9-a')) });
    await run('get pods -A');
    expect(await w.page.getAttribute('#mapIt', 'aria-haspopup')).toBe('menu');
    await map();
    expect(await menu()).toEqual(['Map of kube-system', 'Map of shop']);
    await pick('Map of shop');
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '2 pods from your table×', 'some faded']);
    // With those of one namespace left there is nothing to ask.
    await run('get pods -A', 'redis');
    expect(await w.page.getAttribute('#mapIt', 'aria-haspopup')).toBe(null);
    await map();
    await expect.poll(async () => (await seen())[2]).toMatch(/^redis-6c8f9-a is ready/);
  });

  it('shows every kind where you would look for it', async () => {
    const jobs = named('report-29431980', 'report-29433420'), sets = named('web-6c8f9', 'cart-6c8f9');
    await open({
      'cm -n shop': all('ConfigMap'), 'pvc -n shop': all('PersistentVolumeClaim'), 'networkpolicies.networking.k8s.io -n shop': all('NetworkPolicy'), 'hpa -n shop': all('HorizontalPodAutoscaler'),
      'svc -n shop': all('Service'), 'deployments.v1.apps -n shop': all('Deployment'), 'rs -n shop': sets, 'jobs -n shop': jobs, 'ep -n shop': named('web', 'cart'),
      'all -n shop': table(['NAME', 'AGE'], ['pod/cart-6c8f9-a', '4d'], ['pod/redis-6c8f9-a', '4d'], ['', ''], ['NAME', 'AGE'], ['service/cart', '4d'], ['', ''], ['NAME', 'AGE'], ['deployment.apps/cart', '4d']),
    });
    const from = async (command: string, only?: string) => { await run(command, only); await map(); };
    const is = (view: string, said: string, faded = 'some faded') => expect.poll(seen).toEqual(['Map of shop', view, said, faded]);
    await from('get cm -n shop');
    await is('Parts', '5 ConfigMaps from your table×');
    expect(await drawn('[data-id^="ConfigMap"]:not(.back)')).toHaveLength(4);
    await from('get pvc -n shop', 'data-postgres');
    await is('Parts', '2 PersistentVolumeClaims from your table×');
    expect(await drawn('[data-id^="PersistentVolumeClaim"]:not(.back)')).toEqual(['PersistentVolumeClaim/data-postgres']);
    await from('get networkpolicies.networking.k8s.io -n shop');
    await is('Access', '', 'all lit');
    // That one has nobody's rules by name.
    await from('get networkpolicies.networking.k8s.io -n shop', 're');
    await is('Parts', '3 NetworkPolicies from your table×');
    await from('get hpa -n shop');
    await is('Parts', '2 HorizontalPodAutoscalers from your table×');
    await from('get svc -n shop');
    await is('Traffic', '', 'all lit');
    await from('get deployments.v1.apps -n shop');
    await is('Traffic', '', 'all lit');
    await from('get rs -n shop');
    await is('Traffic', '2 ReplicaSets from your table×');
    expect(await lit()).not.toContain('CronJob/report');
    await from('get jobs -n shop');
    await is('Traffic', '', 'all lit');
    await from('get jobs -n shop', '29431980');
    await expect.poll(async () => (await seen())[2]).toMatch(/^report starts by itself/);
    await from('get ep -n shop');
    await is('Traffic', '2 Endpoints from your table×');
    await from('get all -n shop');
    await is('Traffic', '4 objects from your table×');
  });

  it('shows a node with what is on it from the namespace you pick', async () => {
    await open({ nodes: all('Node'), ns: named('kube-system', 'shop'), 'ns -o name': 'namespace/kube-system\nnamespace/shop\n' });
    await run('get nodes');
    // Nobody asked for the namespaces before.
    await map();
    await expect.poll(menu).toEqual(['Map of kube-system', 'Map of shop']);
    await pick('Map of shop');
    await expect.poll(seen).toEqual(['Map of shop', 'Placement', '', 'all lit']);
    await run('get nodes', 'worker');
    await map();
    await pick('Map of shop');
    await expect.poll(seen).toEqual(['Map of shop', 'Placement', '4 Nodes from your table×', 'some faded']);
    expect((await lit()).filter((id) => id.startsWith('Node'))).toEqual(['Node/worker-1', 'Node/worker-2', 'Node/worker-3', 'Node/worker-4']);
    await run('get nodes');
    await w.page.click('#rows .rowname:text-is("db-1")');
    await pick('Show on the map');
    expect(await menu()).toEqual(['Map of kube-system', 'Map of shop']);
    await pick('Map of shop');
    await expect.poll(async () => (await seen())[2]).toMatch(/^postgres runs on db-1/);
  });

  it.each(['Map', 'db-1'])('shows that %s has to ask for the namespaces first, and opens nothing when you went on by then', async (name) => {
    await open({ nodes: all('Node'), deploy: all('Deployment') }, { rules: [{ match: '^get ns -o name', stdout: 'namespace/kube-system\nnamespace/shop\n', delayMs: 1500 }] });
    const busy = () => w.page.$$eval('#mapIt, .rowname', (list) => list.filter((n) => n.getAttribute('aria-busy') === 'true').map((n) => n.textContent));
    const press = async () => { if (name === 'Map') await map(); else { await w.page.click(`#rows .rowname:text-is("${name}")`); await pick('Show on the map'); } };
    await run('get nodes');
    await press();
    await expect.poll(busy).toEqual([name]);
    // To another tab, or to another answer in this one.
    if (name === 'Map') await w.page.click('#newTab'); else await run('get deploy');
    await w.sees('#tree', /kube-system/);
    expect(await w.page.$('.menu')).toBe(null);
    await run('get nodes');
    expect(await busy()).toEqual([]);
    await press();
    expect(await menu()).toEqual(['Map of kube-system', 'Map of shop']);
  });

  it('asks for the namespaces once, however often you press', async () => {
    await open({ nodes: all('Node') }, { rules: [{ match: '^get ns -o name', stdout: 'namespace/kube-system\nnamespace/shop\n', delayMs: 500 }] });
    await run('get nodes');
    await map();
    await map();
    await expect.poll(menu).toEqual(['Map of kube-system', 'Map of shop']);
    expect(w.ran().filter((line) => line === 'get ns -o name')).toHaveLength(1);
  });

  it('shows a namespace as a map, from its own row or from the button', async () => {
    await open({ ns: named('kube-system', 'shop') });
    await run('get ns');
    await w.page.click('#rows .rowname:text-is("shop")');
    await pick('Show as a map');
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
    await run('get ns', 'kube');
    await map();
    await expect.poll(async () => (await seen())[0]).toBe('Map of kube-system');
  });

  it('goes to the namespace the cluster has by itself when the command names none', async () => {
    await open({ deploy: all('Deployment') });
    await run('get deploy');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '', 'all lit']);
  });

  it('goes along with a table that is kept up to date', async () => {
    await open({}, { rules: [{ match: ' -w$', watch: true }] });
    await w.type('kubectl get pods -n shop -w');
    await w.send();
    await w.sees('#nothing', /None so far/);
    expect(await w.page.isVisible('#mapIt')).toBe(false);
    w.says('EVENT      NAME            READY   AGE', 'ADDED      web-6c8f9-a     1/1     4d', 'ADDED      redis-6c8f9-a   1/1     4d');
    await expect.poll(() => w.page.$$eval('#rows .rowname', (list) => list.length)).toBe(2);
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '2 pods from your table×', 'some faded']);
    w.says('DELETED    web-6c8f9-a     1/1     4d');
    await w.page.click('#tabStrip .reqtab:first-child .reqname');
    await expect.poll(() => w.page.$$eval('#rows .rowname', (list) => list.length)).toBe(1);
    await map();
    await expect.poll(async () => (await seen())[2]).toMatch(/^redis-6c8f9-a is ready/);
  });

  it('is there for one object too, however you look at it', async () => {
    await open({ 'pod web-6c8f9-a -n shop -o yaml': 'kind: Pod\n', 'pods -n shop -o yaml': 'kind: List\n' }, {
      rules: [{ match: '^describe deploy/web', stdout: 'Name:   web\n' }, { match: '^describe pod gone', stderr: 'Error from server (NotFound): pods "gone" not found\n', exit: 1 }],
    });
    await run('describe deploy/web -n shop');
    await map();
    await expect.poll(async () => (await seen())[2]).toMatch(/^web gets what comes in for shop\.example\.com/);
    await run('get pod web-6c8f9-a -n shop -o yaml');
    await map();
    await expect.poll(async () => (await seen())[2]).toMatch(/^web-6c8f9-a is ready/);
    for (const line of ['get pods -n shop -o yaml', 'describe pod gone -n shop']) {
      await run(line);
      expect([line, await w.page.isVisible('#mapIt')]).toEqual([line, false]);
    }
  });

  it('says so when they are not on it', async () => {
    const dns = deployment('dns', { namespace: 'kube-system' });
    await open({ 'pods -n shop': named('old-1', 'old-2', 'redis-6c8f9-a'), 'cm -n shop': all('ConfigMap') }, { rules: clusterOf([...shop, ...spaces, dns]) });
    await run('get pods -n shop', 'old-1');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', 'Pod old-1×', 'all lit']);
    expect(await w.page.textContent('#mapSaid')).toBe("Pod old-1×old-1 isn't on the map.Clear");
    await run('get pods -n shop');
    await map();
    await expect.poll(seen).toEqual(['Map of shop', 'Traffic', '3 pods from your table×', 'some faded']);
    expect(await w.page.textContent('#mapSaid')).toBe("3 pods from your table×old-1 and old-2 aren't on the map.Clear");
    // They are on it, and still not in every way to look at it.
    await run('get cm -n shop');
    await map();
    await w.sees('#mapSaid', /5 ConfigMaps from your table×kube-root-ca\.crt isn't on the map\.Clear/);
    await w.page.click('#mapViews :text-is("Traffic")');
    await w.sees('#mapSaid', /kube-root-ca\.crt isn't on the map\.That isn't in this drawing\.Clear/);
    // In another namespace it isn't about those.
    await w.page.selectOption('#mapOf', 'kube-system');
    await expect.poll(seen).toEqual(['Map of kube-system', 'Traffic', '', 'all lit']);
  });

  it('is not there for what no map has', async () => {
    const none = { 'roles -n shop': named('reader', 'writer'), 'services.serving.knative.dev -n shop': named('web'), 'events -n shop': table(['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE'], ['5s', 'Normal', 'Pulled', 'pod/web-6c8f9-a', 'It is here']) };
    await open({ ...none, 'pods -n shop': all('Pod'), 'pods -n shop -o yaml': 'kind: List\n' });
    for (const line of [...Object.keys(none), 'pods -n shop -o yaml']) {
      await run(`get ${line}`);
      expect([line, await w.page.isVisible('#mapIt')]).toEqual([line, false]);
    }
    await run('get roles -n shop');
    await w.page.click('#rows .rowname:text-is("reader")');
    expect(await menu()).not.toContain('Show on the map');
    await w.page.keyboard.press('Escape');
    await run('get pods -n shop');
    expect(await w.page.isEnabled('#mapIt')).toBe(true);
    // Nothing left to show.
    await w.page.fill('#filter', 'nobody has this name');
    await expect.poll(() => w.page.isDisabled('#mapIt')).toBe(true);
    expect(await w.page.isVisible('#mapIt')).toBe(true);
  });

  it('has a menu that scrolls when there are more namespaces than fit', async () => {
    const teams = Array.from({ length: 40 }, (_, i) => `team-${String(i).padStart(2, '0')}`);
    await open({ 'pods -A': table(['NAMESPACE', 'NAME', 'READY'], ...teams.map((name) => [name, 'web-1', '1/1'])) }, { viewport: { width: 1100, height: 640 } });
    await run('get pods -A');
    await map();
    const { y, height } = (await w.page.locator('.menu').boundingBox())!;
    expect([y >= 0, y + height <= 640]).toEqual([true, true]);
    await w.page.hover('.menu');
    await w.page.mouse.wheel(0, 3000);
    await expect.poll(() => w.page.$eval('.menu', (n) => n.scrollTop)).toBeGreaterThan(100);
    await pick('Map of team-39');
    await expect.poll(async () => (await seen())[0]).toBe('Map of team-39');
  });
});
