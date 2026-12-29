/** The tab with what needs attention, in a namespace and in a whole cluster. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { crashing, deployment, node, plain, podsOf, service, shop, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, launch, PAGE, type LaunchOptions, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(() => w?.close());
afterAll(closeBrowser);

const spaces = ['kube-system', 'other', 'shop'].map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
const web = deployment('web', { port: 8080, env: { CART_URL: 'http://cart' }, replicas: 2 }), cart = deployment('cart', { port: 8080 });
/** Its two pods run, and the third one stops all the time. */
const ill = deployment('report', { replicas: 3 }), illPods = [...podsOf(ill, ['a', 'b']), podsOf(ill, ['a', 'b', 'c'], crashing('no such table'))[2]!];
const small: Json[] = [web, ...podsOf(web, ['a', 'b']), cart, ...podsOf(cart, ['a']), service('cart', 80, 8080), ill, ...illPods, plain('ConfigMap', 'old-banner')];
/** Somewhere else, with other names: what you see can't be taken for that of the first one. */
const billing = deployment('billing', { replicas: 2 });
const others: Json[] = [billing, ...podsOf(billing, ['a', 'b'], crashing('no money'))].map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace: 'other' } }));
const elsewhere = small.map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace: 'other' } }));

describe.skipIf(!can)('what needs attention', PAGE, () => {
  const start = async (objects: object[], opts: LaunchOptions = {}): Promise<void> => {
    w = await launch({ contexts: [{ name: 'demo', namespace: 'shop' }], viewport: { width: 1400, height: 900 }, ...opts, rules: [...opts.rules ?? [], ...clusterOf([...objects, ...spaces])] });
  };
  const pick = (item: string) => w.page.click(`.menu button:text-is("${item}")`);
  const open = async (objects: object[] = small, opts: LaunchOptions = {}): Promise<void> => {
    await start(objects, opts);
    await w.page.click('[aria-label="More for the namespace shop"]');
    await pick('What needs attention');
    await w.sees('#needsRead', /objects/);
  };
  /** For each row in this list its state, what it is about, the reason, what more there is, and its buttons. */
  const rows = (list: 'now' | 'risks') => w.page.$$eval(`#needs-${list} .need:not([hidden])`, (all) => all.map((n) => ['.needstate', '.needwho', '.needsays', '.needmore', '.needacts'].map((part) => [...n.querySelectorAll(part)].map((x) => (part === '.needacts' ? [...x.children].map((b) => b.textContent).join('|') : x.textContent)).join())));
  const names = (list: 'now' | 'risks') => w.page.$$eval(`#needs-${list} .need:not([hidden]) .rowname`, (all) => all.map((n) => n.textContent));
  const press = (name: string, words: string) => w.page.click(`.need:has(.rowname:text-is("${name}")) .needacts button:text-is("${words}") >> nth=0`);
  const line = () => w.page.inputValue('#literal');
  const front = () => w.page.textContent('#tabStrip .on .reqname');

  it('has two lists, each with a reason and with what helps', async () => {
    await open();
    expect(await front()).toBe('Attention in shop');
    expect(await rows('now')).toEqual([['Stuck', 'reportDeployment, 2 of 3 ready', 'Stops with exit code 1, and was restarted 12 times so far: no such table.', '', 'Logs|Edit']]);
    const risks = await rows('risks');
    expect(risks[0]).toEqual(['Risk', 'cartDeployment', 'Has one copy. When its node goes away, so does cart.', 'web needs it', 'Scale…']);
    expect(risks.at(-1)).toEqual(['Unused', 'old-bannerConfigMap', 'Nothing that runs here uses it.', expect.stringMatching(/^made \d+ \w+ ago · something may still read it/), 'YAML|Delete…']);
    expect(await w.page.$$eval('#pane-needs h3', (all) => all.map((n) => n.textContent))).toEqual(['Now 1', `Could go wrong ${risks.length}`]);
    // It has no command, and says itself where it looked.
    expect(await w.page.isVisible('#literal')).toBe(false);
    expect(await w.page.inputValue('#needsOf')).toBe('shop');
    expect(await w.page.textContent('#needsRead')).toBe('11 objects, read just now');
  });

  it('opens the logs of the pod that has the trouble, and not of one that works', async () => {
    await open();
    await press('report', 'Logs');
    await expect.poll(() => w.ran()).toContain('logs pod/report-6c8f9-c -n shop');
    // What you came from is still there.
    expect(await w.page.$$eval('#tabStrip .reqname', (all) => all.map((n) => n.textContent))).toContain('Attention in shop');
  });

  it('puts what changes something in the bar, and leaves it to you', async () => {
    await open();
    await press('cart', 'Scale…');
    await expect.poll(line).toBe('kubectl scale deployment cart -n shop --replicas=1');
    expect(w.ran().filter((l) => l.startsWith('scale'))).toEqual([]);
    await w.page.click('#tabStrip :text-is("Attention in shop")');
    await press('old-banner', 'Delete…');
    await w.sees('dialog[open]', /Delete this\?[^]*old-banner/);
    expect(w.ran().filter((l) => l.startsWith('delete'))).toEqual([]);
  });

  it('shows one on the map, and has the rest in the menu of its name', async () => {
    await open();
    await w.page.click('#needs-now .rowname');
    expect(await w.page.$$eval('.menu button', (all) => all.map((n) => n.textContent))).toEqual(expect.arrayContaining(['Describe', 'Its pods', 'Show on the map', 'Restart…']));
    await pick('Scale…');
    // As many as it should have, and not as many as there are.
    await expect.poll(line).toBe('kubectl scale deployment report -n shop --replicas=3');
    await w.page.click('#tabStrip :text-is("Attention in shop")');
    await w.page.click('#needs-now .rowname');
    await pick('Show on the map');
    await expect.poll(front).toBe('Map of shop');
    // One goes in the middle, with a way back to all of it.
    await w.page.waitForSelector('#mapBack', { state: 'visible' });
    expect(await w.page.textContent('#mapSaid')).toMatch(/^report /);
  });

  it('has the map behind a button where that says most, with that one in the middle', async () => {
    await open([...small, service('search', 80)]);
    await press('search', 'Show on the map');
    await expect.poll(front).toBe('Map of shop');
    await w.page.waitForSelector('#mapBack', { state: 'visible' });
    expect(await w.page.textContent('#mapSaid')).toMatch(/search/);
  });

  it('says on Edit when something else can undo that', async () => {
    const helm = { ...ill, metadata: { ...(ill.metadata as Json), annotations: { 'meta.helm.sh/release-name': 'reports' } } };
    await open([helm, ...illPods]);
    expect(await w.page.getAttribute('#needs-now button:text-is("Edit")', 'title')).toBe('It comes from the Helm release reports, and the next upgrade can undo a change by hand.');
  });

  it('keeps the rows that have your words in them, and copies what you see', async () => {
    await open();
    await w.page.fill('#needsFilter', 'cart one copy');
    expect([await names('now'), await names('risks')]).toEqual([[], ['cart']]);
    await w.sees('#needs-now', /Nothing here has all of these words in it/);
    // Not the clipboard of whoever is running this.
    await w.page.evaluate(() => { document.execCommand = () => { document.body.dataset.copied = (document.activeElement as HTMLTextAreaElement).value; return true; }; });
    await w.page.click('#needsCopy');
    await w.sees('#needsCopy', /Copied/);
    expect(await w.page.evaluate(() => document.body.dataset.copied)).toMatch(/^What needs attention in shop on demo, .*\n\nCould go wrong\n- Risk: Deployment cart\. Has one copy\. When its node goes away, so does cart\. \(web needs it\)\n$/);
    // Each tab has its own filter, and ⌘F or Ctrl+F goes to it.
    await w.page.click('[aria-label="More for the namespace other"]');
    await pick('What needs attention');
    await expect.poll(front).toBe('Attention in other');
    expect(await w.page.inputValue('#needsFilter')).toBe('');
    await w.page.click('#tabStrip :text-is("Attention in shop")');
    expect(await w.page.inputValue('#needsFilter')).toBe('cart one copy');
    await w.page.keyboard.press('ControlOrMeta+f');
    expect(await w.page.evaluate(() => document.activeElement!.id)).toBe('needsFilter');
    await w.page.fill('#needsFilter', '');
    expect(await names('now')).toEqual(['report']);
    // There is no command to save.
    await w.page.keyboard.press('ControlOrMeta+s');
    await w.quiet();
    expect(await w.page.$$eval('dialog[open]', (all) => all.length)).toBe(0);
  });

  it('folds what many have the same, until you ask for the rest', async () => {
    const many = Array.from({ length: 9 }, (_, i) => deployment(`app-${i}`, { replicas: 2 }));
    await open(many.flatMap((d) => [d, ...podsOf(d, ['a', 'b'])]));
    expect(await names('risks')).toEqual(['app-0', 'app-1', 'app-2']);
    expect(await w.page.textContent('#pane-needs #needs-risks h3')).toBe('Could go wrong 9');
    // A filter looks through all of them.
    await w.page.fill('#needsFilter', 'memory');
    expect(await names('risks')).toHaveLength(9);
    await w.page.fill('#needsFilter', '');
    await w.page.click('#needs-risks :text-is("Show 6 more without a memory limit")');
    expect(await names('risks')).toHaveLength(9);
    // The one you were on is gone, so you go on from the first that is new.
    expect(await w.page.evaluate(() => document.activeElement!.textContent)).toBe('app-3');
  });

  it('is about all of a cluster from the menu of that cluster, and about one namespace when you pick that', async () => {
    const lost = { ...node('worker-9'), status: { conditions: [{ type: 'Ready', status: 'False', message: 'container runtime is down', lastTransitionTime: '2026-12-01T00:00:00Z' }] } };
    const dns = deployment('coredns', { replicas: 2 }), system = [dns, ...podsOf(dns, ['a', 'b'])].map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace: 'kube-system' } }));
    await start([...small, ...elsewhere, ...system, lost]);
    await w.page.click('[aria-label="More for the cluster demo"]');
    await pick('What needs attention');
    await w.sees('#needsRead', /objects/);
    expect(await front()).toBe('Attention in demo');
    expect((await rows('now')).map(([state, who]) => [state, who])).toEqual([['Stuck', 'worker-9Node'], ['Stuck', 'reportDeployment in other, 2 of 3 ready'], ['Stuck', 'reportDeployment in shop, 2 of 3 ready']]);
    expect(await w.page.$eval('#needsOf', (n) => (n as HTMLSelectElement).selectedOptions[0]!.textContent)).toBe('all namespaces');
    const inTree = () => w.page.$$eval('#tree .child.on', (all) => all.map((n) => n.textContent));
    expect(await inTree()).toEqual([]);
    await w.sees('#needsQuiet', /^What could go wrong in kube-system isn't here\./);
    // One that is about all of them has no map.
    expect(await w.page.isVisible('#needsMap')).toBe(false);
    await w.page.selectOption('#needsOf', 'other');
    await expect.poll(front).toBe('Attention in other');
    await expect.poll(() => names('now')).toEqual(['report']);
    expect(await inTree()).toEqual(['other']);
    await w.page.click('#tree .child:has-text("shop")');
    await expect.poll(front).toBe('Attention in shop');
    await w.sees('#needs-now', /2 of 3 ready/);
    expect(await inTree()).toEqual(['shopdefault']);
    await w.page.click('#needsMap');
    await expect.poll(front).toBe('Map of shop');
  });

  it('says that all is well only when it could look at everything', async () => {
    await open([]);
    await w.sees('#pane-needs', /Nothing needs attention\./);
    await w.close();
    const can = 'Resources  Non-Resource URLs  Resource Names  Verbs\npods  []  []  [get list]\nnamespaces  []  []  [get list]\n';
    await open([], { rules: [{ match: 'can-i --list', stdout: can }] });
    await w.sees('#pane-needs', /You may not list Deployments/);
    expect(await w.page.textContent('#pane-needs')).toMatch(/Nothing found in what could be read\./);
    expect(await w.page.textContent('#pane-needs')).not.toMatch(/Nothing needs attention/);
  });

  it('reads it again when you ask, and keeps what it had when the cluster is gone', async () => {
    await open();
    const calm = deployment('calm', { replicas: 2 });
    w.rules(clusterOf([calm, ...podsOf(calm, ['a', 'b']), ...spaces]));
    await w.page.click('#needsRefresh');
    await expect.poll(() => names('now')).toEqual([]);
    w.rules([{ match: '.', stderr: 'Unable to connect to the server: dial tcp: no route to host', exit: 1 }]);
    await w.page.click('#needsRefresh');
    await w.sees('#needsUnread', /no route to host.*What you see is from before that/);
    expect((await names('risks')).length).toBeGreaterThan(0);
  });

  it('says why when it could read nothing at all, and has it when that is over', async () => {
    await start(small, { rules: [{ match: '^get [a-z.,0-9]+ -n shop -o json$', stderr: 'Unable to connect to the server: dial tcp: no route to host', exit: 1 }] });
    await w.page.click('[aria-label="More for the namespace shop"]');
    await pick('What needs attention');
    await w.sees('#needsUnread', /no route to host/);
    expect(await w.page.textContent('#pane-needs')).not.toMatch(/Nothing needs attention|from before that/);
    // And when kubectlman itself is what fails.
    await w.page.route('**/attention', (r) => r.fulfill({ status: 500, json: { reason: 'something broke' } }));
    await w.page.click('#needsRefresh');
    await w.sees('#needsUnread', /^something broke$/);
    await w.page.unroute('**/attention');
    w.rules(clusterOf([...small, ...spaces]));
    await w.page.click('#needsRefresh');
    await w.sees('#needs-now', /2 of 3 ready/);
    expect(await w.page.isVisible('#needsUnread')).toBe(false);
  });

  it('asks a cluster nothing before its sign-in program is allowed, and reads by itself after', async () => {
    const denied: Rule = { match: '', unlessAllowed: '/aws-stub', exit: 1, stderr: 'Unable to connect to the server: getting credentials: plugin "aws-stub" not allowed: policy set to "DenyAll"\n' };
    w = await launch({ contexts: [{ name: 'my-eks', namespace: 'shop', exec: 'aws-stub' }], rules: [denied, ...clusterOf([...small, ...spaces])] });
    await w.page.click('[aria-label="More for the namespace shop"]');
    await pick('What needs attention');
    await w.sees('#needsNone', /^Nothing to show yet\. This cluster needs aws-stub to sign you in\.$/);
    await w.quiet();
    expect([w.ran(), await w.page.isVisible('#needsUnread')]).toEqual([[], false]);
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
    await w.sees('#needs-now', /2 of 3 ready/);
    await w.quiet();
    // And when that runs out, the rows stay until there are new ones.
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, "#!/bin/sh\necho 'Your session has expired. Run: aws sso login' >&2\nexit 1\n");
    w.rules([{ match: '.', stderr: 'Error from server (InternalError): an error on the server\n', exit: 1 }]);
    await w.page.click('#needsRefresh');
    await w.sees('#needsUnread', /^You are not signed in to this cluster\. What you see is from before that\.$/);
    expect(await names('now')).toEqual(['report']);
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, '#!/bin/sh\n');
    w.rules(clusterOf([...others, ...others.map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace: 'shop' } })), ...spaces]));
    await w.page.click('#signInAgain');
    await expect.poll(() => names('now')).toEqual(['billing']);
  });

  it('goes along to another cluster, to the namespace that is there', async () => {
    await open(small, { contexts: [{ name: 'demo', namespace: 'shop' }, { name: 'prod', namespace: 'other' }], current: 'demo' });
    await w.page.selectOption('#targetPick', { label: 'prod · other' });
    await expect.poll(() => w.page.textContent('#needsRead')).toMatch(/objects/);
    // Both have the same namespaces here, so it stays where it was.
    expect(await front()).toBe('Attention in shop');
    expect(await names('now')).toEqual(['report']);
    w.rules(clusterOf([...elsewhere, { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'other' } }]));
    await w.page.selectOption('#targetPick', { label: 'demo · shop' });
    await w.page.click('#needsRefresh');
    await w.page.selectOption('#targetPick', { label: 'prod · other' });
    await expect.poll(front).toBe('Attention in other');
    await expect.poll(() => names('now')).toEqual(['report']);
  });

  it('shows the place you picked last, also when the one before that answers later', async () => {
    await open([...small, ...others]);
    let answer = (): void => {};
    const held = new Promise<void>((r) => { answer = r; });
    await w.page.route('**/attention', async (r) => {
      if (r.request().postDataJSON().namespace === 'other') await held;
      await r.continue();
    });
    await w.page.selectOption('#needsOf', 'other');
    await w.page.selectOption('#needsOf', 'shop');
    await w.sees('#needsRead', /objects/);
    answer();
    await w.quiet();
    expect([await front(), await w.page.inputValue('#needsOf'), await names('now')]).toEqual(['Attention in shop', 'shop', ['report']]);
  });

  it('is in one tab, however often you ask', async () => {
    await open();
    await w.page.click('#newTab');
    for (let i = 0; i < 2; i++) { await w.page.click('[aria-label="More for the namespace shop"]'); await pick('What needs attention'); }
    expect(await w.page.$$eval('#tabStrip .reqtab', (all) => all.map((n) => n.textContent))).toHaveLength(2);
    expect(await front()).toBe('Attention in shop');
  });

  it('is as good to read in a small window: nothing falls off, and no button lies over the words', async () => {
    await open(shop, { viewport: { width: 900, height: 640 } });
    const wrong = await w.page.evaluate(() => {
      const { right } = document.querySelector('#pane-needs')!.getBoundingClientRect();
      const parts = [...document.querySelectorAll<HTMLElement>('.ofneeds, #targetPick, .needsays, .needmore, .needacts button, .needwho')];
      const box = (n: Element) => n.getBoundingClientRect();
      const over = parts.flatMap((a, i) => parts.slice(i + 1).filter((b) => !a.contains(b) && !b.contains(a) && Math.min(box(a).right, box(b).right) - Math.max(box(a).left, box(b).left) > 1 && Math.min(box(a).bottom, box(b).bottom) - Math.max(box(a).top, box(b).top) > 1).map((b) => `${a.textContent} over ${b.textContent}`));
      return [...over, ...parts.filter((n) => box(n).right > right + 1).map((n) => `${n.textContent} falls off`)];
    });
    expect(wrong).toEqual([]);
    // The words get a line that is long enough to read.
    expect((await w.page.locator('.needsays').first().boundingBox())!.width).toBeGreaterThan(300);
    expect((await w.page.locator('#needsFilter').boundingBox())!.width).toBeGreaterThan(100);
  });
});
