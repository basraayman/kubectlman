/** The tab that has a namespace on two clusters next to each other. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { cronJob, deployment, plain, service, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, launch, PAGE, type Context, type LaunchOptions, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(() => w?.close());
afterAll(closeBrowser);

const named = (names: string[]) => names.map((name) => ({ apiVersion: 'v1', kind: 'Namespace', metadata: { name } }));
const inSpace = (objects: Json[], namespace: string): Json[] => objects.map((o) => ({ ...o, metadata: { ...(o.metadata as Json), namespace } }));
const web = (image: string, replicas: number, env: Record<string, string>): Json => {
  const d = deployment('web', { replicas, env });
  ((d.spec as Json).template as { spec: { containers: Json[] } }).spec.containers[0]!.image = image;
  return d;
};
const alike: Json[] = [deployment('cart'), service('cart', 80), plain('ConfigMap', 'flags')];
/** `shop` and `shop-prod`. A command doesn't say which cluster it is for, so what differs here is the namespace. */
const all = [
  ...alike, web('nginx:1.29.4', 2, { CURRENCY: 'EUR', DB_PASSWORD: 'hunter2', DEBUG: '1' }), deployment('search'),
  ...inSpace([...alike, web('nginx:1.27.0', 6, { CURRENCY: 'EUR, USD', DB_PASSWORD: 'hunter3' }), cronJob('clean', '0 3 * * *')], 'shop-prod'),
  ...named(['kube-system', 'shop', 'shop-prod']),
];
const STAGING: Context = { name: 'staging', namespace: 'shop' }, PRODUCTION: Context = { name: 'production', namespace: 'shop-prod' }, THIRD: Context = { name: 'third' };

describe.skipIf(!can)('a namespace on two clusters', PAGE, () => {
  const start = async (contexts: Context[], opts: LaunchOptions = {}): Promise<void> => {
    w = await launch({ contexts, viewport: { width: 1400, height: 900 }, ...opts, rules: [...opts.rules ?? [], { match: '^get ns -o name', stdout: 'namespace/kube-system\nnamespace/shop\nnamespace/shop-prod\n' }, ...clusterOf(all)] });
  };
  const pick = (item: string) => w.page.click(`.menu button:text-is("${item}")`);
  const ask = async (contexts = [STAGING, PRODUCTION], opts: LaunchOptions = {}): Promise<void> => {
    await start(contexts, opts);
    await w.page.click('[aria-label="More for the namespace shop"]');
    await pick('Compare');
  };
  const open = async (opts: LaunchOptions = {}): Promise<void> => {
    await ask(undefined, opts);
    await w.sees('#besideRead', /the same|read/);
    await w.page.selectOption('#besideOf', 'shop-prod');
    await w.sees('#besideRead', /^7 differences, read just now$/);
  };
  const rows = () => w.page.$$eval('#pane-compare tbody tr:not([hidden])', (list) => list.map((tr) => [...tr.children].map((c) => c.textContent).join(' | ')));
  const front = () => w.page.textContent('#tabStrip .on .reqname');
  const header = () => w.page.evaluate(() => ['compareOf', 'targetPick', 'besideOf', 'besideOn'].map((id) => (document.getElementById(id) as HTMLSelectElement).selectedOptions[0]?.textContent));

  it('has a row for each setting that differs, and says in one line what is the same', async () => {
    await open();
    expect(await rows()).toEqual([
      'cleanCronJob | is not here | is here', 'searchDeployment | is here | is not here', 'webDeployment | ',
      'image | nginx:1.29.4 | nginx:1.27.0', 'replicas | 2 | 6', 'CURRENCY | EUR | EUR, USD', 'DB_PASSWORD | not shown | not shown', 'DEBUG | 1 | not set',
    ]);
    expect(await w.page.textContent('#compareSame')).toBe('The same on both: cart (Deployment), cart (Service) and flags');
    expect(await w.page.$$eval('#pane-compare thead th', (list) => list.map((n) => n.textContent))).toEqual(['shop on staging', 'shop-prod on production']);
    expect(await w.page.textContent('#pane-compare')).not.toContain('hunter');
    await w.sees('#compareHint', /Secrets aren't compared/);
    await w.sees('#compareHint', /they do differ, in something that can be a password/);
    expect([await front(), await header(), await w.page.isVisible('#literal')]).toEqual(['shop, shop-prod', ['shop', 'staging · shop', 'shop-prod', 'production · shop-prod'], false]);
  });

  it('starts with the same namespace on the only other cluster there is', async () => {
    await ask();
    await w.sees('#compareNone', /^No differences\.$/);
    expect([await front(), await header()]).toEqual(['shop: staging, production', ['shop', 'staging · shop', 'shop', 'production · shop-prod']]);
    await w.sees('#compareSame', /search/);
    expect([await w.page.isVisible('#compareTable'), await w.page.textContent('#compareHint')]).toEqual([false, "Secrets aren't compared, because the app doesn't read them."]);
    // It knows the other namespaces by now, and the tree goes along.
    expect(await w.page.$$eval('#compareOf option', (list) => list.map((n) => n.textContent))).toEqual(['kube-system', 'shop', 'shop-prod']);
    await w.page.selectOption('#compareOf', 'shop-prod');
    await expect.poll(front).toBe('shop-prod, shop');
    expect(await w.page.textContent('#tree .child.on')).toBe('shop-prod');
  });

  it('asks which one when there are more, and reads nothing before you say so', async () => {
    await ask([STAGING, PRODUCTION, THIRD]);
    await w.sees('#compareNone', /^Pick what to compare it with\.$/);
    await w.quiet();
    expect(w.ran().filter((line) => line.startsWith('get '))).toEqual([]);
    expect([await front(), await w.page.isDisabled('#compareSwap'), await w.page.isDisabled('#compareCopy')]).toEqual(['Compare shop', true, true]);
    await w.page.selectOption('#besideOn', { label: 'third · default' });
    await w.sees('#compareNone', /^No differences\.$/);
    expect([await w.page.isDisabled('#compareSwap'), await w.page.isDisabled('#compareCopy')]).toEqual([false, false]);
    // And the left one is the cluster every tab has.
    await w.page.selectOption('#targetPick', { label: 'production · shop-prod' });
    await expect.poll(front).toBe('shop: production, third');
    await w.sees('#compareNone', /^No differences\.$/);
    // Without another cluster it can be another namespace.
    await w.close();
    await ask([STAGING]);
    await w.sees('#compareNone', /^Pick what to compare it with\.$/);
    // Nobody had asked which ones there are.
    await w.page.selectOption('#besideOf', 'shop-prod');
    await w.sees('#besideRead', /^7 differences/);
    expect(await front()).toBe('staging: shop, shop-prod');
  });

  it('swaps the two, shows what is the same as well, and filters', async () => {
    await open();
    await w.page.click('#compareSwap');
    await expect.poll(header).toEqual(['shop-prod', 'production · shop-prod', 'shop', 'staging · shop']);
    await expect.poll(async () => (await rows()).slice(0, 4)).toEqual(['cleanCronJob | is here | is not here', 'searchDeployment | is not here | is here', 'webDeployment | ', 'image | nginx:1.27.0 | nginx:1.29.4']);
    await w.page.click('#compareOnly');
    expect(await w.page.getAttribute('#compareOnly', 'aria-pressed')).toBe('false');
    expect((await rows()).filter((row) => /the same/.test(row))).toEqual(['cartDeployment | the same', 'cartService | the same', 'flagsConfigMap | the same']);
    expect(await w.page.isVisible('#compareSame')).toBe(false);
    await w.page.fill('#compareFilter', 'cart serv');
    expect(await rows()).toEqual(['cartService | the same']);
    await w.page.click('#compareOnly');
    expect(await w.page.textContent('#compareSame')).toBe('The same on both: cart');
    await w.page.fill('#compareFilter', 'usd');
    expect(await rows()).toEqual(['webDeployment | ', 'CURRENCY | EUR, USD | EUR']);
    await w.page.fill('#compareFilter', 'nowhere');
    await w.sees('#compareNone', /Nothing here has/);
    await w.page.focus('#compareCopy');
    await w.page.keyboard.press('Control+f');
    expect(await w.page.evaluate(() => document.activeElement?.id)).toBe('compareFilter');
  });

  it('copies what you see, and opens a map or a manifest of either side', async () => {
    await open();
    await w.page.evaluate(() => { document.execCommand = () => { document.body.dataset.copied = (document.activeElement as HTMLTextAreaElement).value; return true; }; });
    await w.page.click('#compareCopy');
    await w.sees('#compareCopy', /Copied/);
    const copied = await w.page.evaluate(() => document.body.dataset.copied);
    expect(copied).toMatch(/^shop on staging beside shop-prod on production, .*\n\nCronJob clean is only in shop-prod on production\nDeployment search is only in shop on staging\nDeployment web\n- image: nginx:1\.29\.4 \| nginx:1\.27\.0\n/);
    expect(copied).toMatch(/\n\nThe same on both: cart \(Deployment\), cart \(Service\) and flags\n$/);
    expect(copied).toContain('\n- DEBUG: 1 | not set\n');
    await w.page.click('#compareOnly');
    await w.page.click('#compareCopy');
    await expect.poll(() => w.page.evaluate(() => document.body.dataset.copied)).toMatch(/\n\nThe same on both:\n- Deployment cart\n- Service cart\n- ConfigMap flags\n$/);
    await w.page.click('#compareMap');
    await pick('Map of shop-prod on production');
    await expect.poll(front).toBe('Map of shop-prod');
    await w.page.click('#tabStrip :text-is("shop, shop-prod")');
    await w.page.click('#pane-compare .rowname:text-is("search")');
    // It is on one side only.
    expect(await w.page.$$eval('.menu button', (list) => list.map((n) => n.textContent))).toEqual(['YAML in shop on staging', 'Edit in shop on staging']);
    await w.page.keyboard.press('Escape');
    await w.page.click('#pane-compare .rowname:text-is("web")');
    await pick('YAML in shop-prod on production');
    await expect.poll(() => w.ran()).toContain('get deployment web -n shop-prod -o yaml');
  });

  it('says it when a side could not be read, and does not say that it lacks everything', async () => {
    const down: Rule = { match: ' -n shop-prod -o json$', stderr: 'Unable to connect to the server: dial tcp: no route to host', exit: 1 };
    await ask(undefined, { rules: [down] });
    await w.sees('#compareNone', /No differences/);
    await w.page.selectOption('#besideOf', 'shop-prod');
    await w.sees('#compareUnread', /shop-prod on production: .*no route to host/);
    expect(await w.page.isVisible('#compareUnread')).toBe(true);
    expect(await rows()).toEqual([]);
    expect(await w.page.textContent('#compareNone')).toBe('');
    w.rules(clusterOf(all));
    await w.page.click('#compareRefresh');
    await w.sees('#besideRead', /^7 differences/);
    expect(await w.page.isVisible('#compareUnread')).toBe(false);
    // From here on it has something to keep.
    w.rules([{ ...down, match: '.' }]);
    await w.page.click('#compareRefresh');
    await w.sees('#compareUnread', /What you see is from before that/);
    expect((await rows()).length).toBe(8);
    // One kind that may not be read is no reason to say nothing about the rest.
    w.rules([{ match: 'configmaps -n shop-prod', stderr: 'Error from server (Forbidden): configmaps is forbidden', exit: 1 }, ...clusterOf(all)]);
    await w.page.click('#compareRefresh');
    await w.sees('#compareUnread', /ConfigMaps could be read on one side only, so nothing is said about those\./);
    expect(await w.page.textContent('#compareSame')).toBe('The same on both: cart (Deployment) and cart (Service)');
    // It names all of those, however many there are.
    w.rules([{ match: '^get (?!\\S*deployments)\\S+ -n shop-prod', stderr: 'Error from server (Forbidden): that is forbidden', exit: 1 }, ...clusterOf(all)]);
    await w.page.click('#compareRefresh');
    await w.sees('#compareUnread', /ConfigMaps, .* and Services could be read on one side only/);
    expect(await w.page.textContent('#compareUnread')).not.toMatch(/\d more could/);
  });

  it('names a few of what is the same, and counts the rest', async () => {
    await ask(undefined, { rules: clusterOf([...Array.from({ length: 12 }, (_, i) => plain('ConfigMap', `flags-${10 + i}`)), ...named(['shop'])]) });
    await w.sees('#compareSame', /^The same on both: flags-10, flags-11, .*flags-17 and 4 more$/);
  });

  it('shows what you picked last, also when the one before that answers later', async () => {
    await ask();
    await w.sees('#compareNone', /^No differences\.$/);
    let answer = (): void => {};
    const held = new Promise<void>((r) => { answer = r; });
    await w.page.route('**/v1/compare', async (r) => {
      if (r.request().postDataJSON().right.namespace === 'shop-prod') await held;
      await r.continue();
    });
    await w.page.selectOption('#besideOf', 'shop-prod');
    await w.page.selectOption('#besideOf', 'shop');
    await w.sees('#compareNone', /^No differences\.$/);
    answer();
    await w.quiet();
    expect([await front(), await w.page.textContent('#compareNone')]).toEqual(['shop: staging, production', 'No differences.']);
  });

  it('is in one tab for the same two, and each tab has its own filter', async () => {
    await ask();
    await w.sees('#compareNone', /^No differences\.$/);
    await w.page.fill('#compareFilter', 'cart');
    const again = async (namespace: string): Promise<void> => { await w.page.click(`[aria-label="More for the namespace ${namespace}"]`); await pick('Compare'); };
    await again('shop-prod');
    await expect.poll(front).toBe('shop-prod: staging, production');
    await w.sees('#compareSame', /clean/);
    expect(await w.page.inputValue('#compareFilter')).toBe('');
    await again('shop');
    await expect.poll(front).toBe('shop: staging, production');
    expect([await w.page.inputValue('#compareFilter'), (await header())[0]]).toEqual(['cart', 'shop']);
    await w.sees('#compareSame', /^The same on both: cart \(Deployment\) and cart \(Service\)$/);
    expect(await w.page.$$eval('#tabStrip .reqtab', (list) => list.length)).toBe(2);
    await w.page.click('#tabStrip :text-is("shop-prod: staging, production")');
    await expect.poll(() => w.page.textContent('#compareSame')).toMatch(/clean/);
  });

  it('asks a cluster nothing before its sign-in program is allowed, on either side', async () => {
    await ask([STAGING, { ...PRODUCTION, exec: 'aws-stub' }]);
    await w.sees('#compareNone', /^production needs aws-stub to sign you in\. Press Swap to allow it\.$/);
    await w.quiet();
    expect(w.ran().filter((line) => line.startsWith('get '))).toEqual([]);
    await w.page.click('#compareSwap');
    await w.sees('#compareNone', /^Nothing to show yet\. This cluster needs aws-stub to sign you in\.$/);
    await w.page.click('#signInAllow');
    await w.page.click('#signInConfirm');
    await w.sees('#compareNone', /^No differences\.$/);
    // And when that runs out, what you see stays until there is something new.
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, "#!/bin/sh\necho 'Your session has expired. Run: aws sso login' >&2\nexit 1\n");
    w.rules([{ match: '.', stderr: 'Error from server (InternalError): an error on the server\n', exit: 1 }]);
    await w.page.click('#compareRefresh');
    await w.sees('#compareUnread', /shop on production: You are not signed in to this cluster.*What you see is from before that\.$/);
    fs.writeFileSync(`${w.dir}/bin/aws-stub`, '#!/bin/sh\n');
    w.rules(clusterOf(all));
    await w.page.click('#signInAgain');
    await expect.poll(() => w.page.isVisible('#compareUnread')).toBe(false);
  });

  it('goes along with a namespace you click in the tree', async () => {
    await open();
    await w.page.click('#tree .child:has-text("shop-prod") >> nth=0');
    await expect.poll(async () => (await header())[0]).toBe('shop-prod');
    await w.sees('#compareNone', /^No differences\.$/);
  });

  it('is as good to read in a small window', async () => {
    await open({ viewport: { width: 900, height: 640 } });
    const wrong = await w.page.evaluate(() => {
      const { right } = document.querySelector('#pane-compare')!.getBoundingClientRect();
      return [...document.querySelectorAll<HTMLElement>('.ofcompare, #targetPick, #pane-compare td, #pane-compare th')].filter((n) => n.checkVisibility() && n.getBoundingClientRect().right > right + 1).map((n) => n.id || n.textContent);
    });
    expect(wrong).toEqual([]);
  });
});
