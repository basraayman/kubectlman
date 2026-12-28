/** Traffic for namespaces that aren't like the shop: long names, a lot of ports, or hardly anything that says who calls whom. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { cronJob, deployment, from, ingress, letsIn, plain, podsOf, policy, service, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, PAGE, type LaunchOptions } from './harness.js';
import { drawn, lit, openWith, tangled, w } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

const WINDOW: LaunchOptions = { viewport: { width: 1280, height: 820 } };
/** Something that runs, with its pod and a Service that has its name. */
const up = (name: string, made: Parameters<typeof deployment>[1] = {}, ports: Json = {}): Json[] => {
  const d = deployment(name, { port: 8080, ...made });
  return [d, service(name, 80, 8080, ports), ...podsOf(d, ['n'])];
};
const tcp = (...ports: (number | [number, number])[]) => ({ ports: ports.map((p) => (Array.isArray(p) ? { port: p[0], targetPort: p[1], protocol: 'TCP' } : { port: p, targetPort: p, protocol: 'TCP' })) });
const words = (within = '') => w.page.$$eval(`#mapPaper ${within} text`, (all) => all.map((n) => n.textContent));
const scale = async () => Number((await w.page.textContent('#mapScale'))!.replace('%', ''));

describe.skipIf(!can)('the traffic in a namespace', PAGE, () => {
  it('keeps red for what is stuck, and not for what is on its way', async () => {
    const scheduled = { type: 'PodScheduled', status: 'True', lastTransitionTime: new Date().toISOString() };
    const waits = (reason: string): Json => ({ phase: 'Pending', conditions: [scheduled], containerStatuses: [{ name: 'it', ready: false, restartCount: 0, state: { waiting: { reason } } }] });
    const one = (name: string, status?: Json): Json[] => { const d = deployment(name); return [d, ...podsOf(d, ['n'], status)]; };
    await openWith([...one('fine'), ...one('new', waits('ContainerCreating')), ...one('lost', waits('ImagePullBackOff'))], 'Traffic', WINDOW);
    const inks = () => w.page.$$eval('#mapPaper text', (all) => all.map((n) => [n.textContent, n.getAttribute('fill')]).filter(([t]) => t === '0 of 1 ready' || t === '0 of 1').map(([, fill]) => fill).sort());
    expect(await inks()).toEqual(['var(--bad)', 'var(--warn)']);
    await w.page.click('#mapViews :text-is("Parts")');
    await expect.poll(inks).toEqual(['var(--bad)', 'var(--warn)']);
  });

  it('says where an address is that is not in the namespace', async () => {
    const on = (name: string, ip: string, env: Record<string, string>): Json[] => { const d = deployment(name, { env, pod: { hostNetwork: true } }); return [d, ...podsOf(d, ['n'], { hostIP: ip, podIP: ip, podIPs: [{ ip }] })]; };
    const shut = policy('stay', undefined, { policyTypes: ['Egress'] }), signs = (id: string) => w.page.$$eval(`#mapPaper [data-id="${id}"] [data-kind]`, (all) => all.map((n) => n.getAttribute('data-kind')));
    await openWith([...on('etcd', '10.0.0.1', { PEER: 'https://10.0.0.2:2380', PAY: 'https://api.stripe.com' }), ...on('other', '10.0.0.2', {}), ...up('web', { env: { AUTH_URL: 'http://auth.identity.svc' } }), ...up('api', { env: { NODE: 'http://10.0.0.1:9100' } }), shut], 'Traffic', WINDOW);
    expect(await words('[data-id="Host/10.0.0.2"]')).toEqual(['10.0.0.2', 'a node of this cluster']);
    expect(await words('[data-id="Host/api.stripe.com"]')).toEqual(['api.stripe.com', 'outside the cluster']);
    expect((await words('[data-id="Deployment/web"]')).join(' ')).toContain('AUTH_URL names auth in identity, but a rule keeps it out.');
    expect((await words('[data-id="Deployment/api"]')).join(' ')).toContain('NODE names 10.0.0.1, but a rule keeps it out.');
    expect(await w.page.$$eval('#mapLegend text, #mapLegend span', (all) => all.map((n) => n.textContent))).toContain('Node');
    // In the middle it says the same, and there is nothing in Parts to say about it.
    await w.page.click('#mapPaper [data-id="Host/10.0.0.2"]');
    await w.sees('#mapBack', /./);
    expect(await words()).toEqual(expect.arrayContaining(['10.0.0.2', 'a node of this cluster', 'etcd']));
    expect(await signs('Host/10.0.0.2')).toEqual(['Node']);
    await w.page.click('#mapPaper [data-id="Deployment/etcd"]');
    await w.page.waitForSelector('#mapPaper [data-id="Host/api.stripe.com"]');
    expect([await signs('Host/10.0.0.2'), await signs('Host/api.stripe.com')]).toEqual([['Node'], ['Outside']]);
    await w.page.click('#mapPaper [data-id="Host/api.stripe.com"]');
    await w.page.waitForSelector('#mapPaper [data-id="Host/10.0.0.2"]', { state: 'detached' });
    expect(await signs('Host/api.stripe.com')).toEqual(['Outside']);
    await w.page.click('#mapViews :text-is("Parts")');
    expect(await drawn('[data-id^="Host/"]')).toEqual([]);
  });

  it('has names in full, because what tells two of them apart can be anywhere', async () => {
    const all = ['argocd-applicationset-controller', 'argocd-application-controller', 'argocd-notifications-controller'];
    const uses = { from: ['settings'], settings: { SOME_LONG_NAME_FOR_A_SETTING_OF_IT: ['settings', 'one'] as [string, string] } };
    await openWith([...up(all[0]!, { ...uses, env: { NEXT: `http://${all[1]!}` } }), ...up(all[1]!, uses), ...up(all[2]!, uses), plain('ConfigMap', 'settings', { data: { one: '1' } })], 'Traffic', WINDOW);
    expect(await words()).toEqual(expect.arrayContaining(all));
    // With every one of them in it as often as it's told who that is.
    for (const [view, seen, times] of [['Access', /No rule guards 3 of them/, 1], ['Parts', /Used by several/, 2]] as const) {
      await w.page.click(`#mapViews :text-is("${view}")`);
      await w.sees('#mapPaper', seen);
      expect([view, (await words()).filter((one) => all.includes(one!)).sort()]).toEqual([view, all.flatMap((one) => Array<string>(times).fill(one)).sort()]);
      expect(await tangled()).toEqual([]);
    }
  });

  it('keeps the words under a card as wide as the card, with a long name in them too', async () => {
    const [long, solid] = ['the-service-that-has-everything-about-payments', 'averylongnamethathasnoplacetogoonatallinit'];
    await openWith([...up('web', { env: { A: `http://${long}` } }), ...up('api', { env: { A: `http://${solid}` } }), ...[long, solid].flatMap((name) => [...up(name), letsIn(`${name}-in`, name, from('nobody'), 8080)])], 'Traffic', WINDOW);
    const under = async (name: string) => {
      const [card, ...all] = await w.page.$$eval(`#mapPaper [data-id="Deployment/${name}"] > rect:first-of-type, #mapPaper [data-id="Deployment/${name}"] > text`, (found) => found.map((n) => { const { left, right } = n.getBoundingClientRect(); return { left, right, words: n.textContent! }; }));
      const at = all.findIndex((one) => one.words.startsWith('A names'));
      expect(Math.max(...all.slice(at).map((one) => one.right))).toBeLessThanOrEqual(card!.right + 1);
      return all.slice(at).map((one) => one.words);
    };
    // It goes on after a -, and only one without any place for that is cut.
    expect((await under('web')).join('')).toContain(long);
    expect((await under('api')).join(' ')).toMatch(/averylong.*….*initt?,/);
  });

  it("doesn't claim that those without a line are on their own", async () => {
    await openWith([...up('front', { env: { API: 'http://back' } }), ...up('back'), ...up('mail'), ...up('search')], 'Traffic', WINDOW);
    await w.sees('#mapPaper', /No setting says who these talk to/);
    await w.page.hover('#mapPaper [data-id="Deployment/mail"] text:text-is("mail")');
    await w.sees('#mapSaid', /No setting here names mail, so this map can't tell who calls it/);
  });

  it('says the same when there is not a single line', async () => {
    await openWith([...up('mail'), ...up('search')], 'Traffic', WINDOW);
    expect((await words()).slice(0, 1)).toEqual(['No setting says who these talk to']);
  });

  it('has a heading that is also right for who calls by itself, next to the way in', async () => {
    const load = [...up('web', {}, { type: 'LoadBalancer' }), ...up('shop'), deployment('load', { env: { TO: 'http://web' } })];
    await openWith(load, 'Traffic', WINDOW);
    expect(await words()).toEqual(expect.arrayContaining(['Outside', 'Front doors and callers', 'What runs']));
    await w.close();
    await openWith([...up('web'), ingress('web', 'shop.example.com', [['/', 'web']]), cronJob('nightly', '0 2 * * *', { env: { TO: 'http://web' } })], 'Traffic', WINDOW);
    expect(await words()).toEqual(expect.arrayContaining(['Outside', 'Front door', 'Paths and callers', 'What runs']));
    expect(await tangled()).toEqual([]);
  });

  it('says once that it goes further back', async () => {
    const chain = ['a', 'b', 'c', 'd', 'e', 'f'];
    await openWith(chain.flatMap((name, i) => up(name, { env: chain[i + 1] ? { NEXT: `http://${chain[i + 1]!}` } : {} })), 'Traffic', WINDOW);
    expect((await words()).filter((one) => /^(In front|Behind that|Further back|At the back)$/.test(one!))).toEqual(['In front', 'Behind that', 'Further back', 'At the back']);
  });

  it('has those without a line in as many columns as show best, and not as many as the drawing above them is wide', async () => {
    await openWith([...up('front', { env: { API: 'http://back' } }), ...up('back'), ...Array.from({ length: 12 }, (_, i) => up(`other-${i}`)).flat()], 'Traffic', WINDOW);
    expect(await scale()).toBeGreaterThanOrEqual(85);
    expect(await tangled()).toEqual([]);
  });

  it('has as many ports of a Service as fit, and how many more there are', async () => {
    await openWith([...up('one', {}, tcp(80, [443, 8443])), ...up('collector', {}, tcp(6831, 14250, 14268, 4317, 4318, 9411))], 'Traffic', WINDOW);
    expect((await words('[data-id="Service/one"]'))[0]).toBe('80, 443 → 8443');
    const [ports] = await words('[data-id="Service/collector"]');
    expect(ports).toMatch(/^6831, 14250.* and \d more$/);
    // Together they are all six.
    expect(ports!.split(/, | and /).slice(0, -1).length + Number(/(\d) more/.exec(ports!)![1])).toBe(6);
  });

  it('has the ports on a line, with the protocol once, and a number when there are many', async () => {
    const to = (name: string, ...ports: number[]) => Object.fromEntries(ports.map((port, i) => [`${name.toUpperCase()}_${i}`, `${name}:${port}`]));
    await openWith([
      ...up('web', { env: { ...to('two', 5432, 5433), ...to('many', 1001, 1002, 1003, 1004, 1005), SHOP: 'https://mixed', PLAIN: 'http://mixed' } }),
      ...up('two', {}, tcp(5432, 5433)), ...up('many', {}, tcp(1001, 1002, 1003, 1004, 1005)), ...up('mixed', {}, tcp(80, 443)),
    ], 'Traffic', WINDOW);
    const on = (name: string) => w.page.textContent(`#mapPaper [data-to="Service/${name}"]`);
    expect([await on('two'), await on('many'), await on('mixed')]).toEqual(['TCP 5432 and 5433', 'TCP 1001, 1002 and 3 more', 'HTTPS 443 and HTTP 80']);
    // To pick them by, they are still one by one.
    await w.page.click('#mapLight');
    await w.sees('#mapPick', /TCP 1005/);
    await w.page.click('#mapPick :text-is("Done")');
    // The same in the middle, where a Service has all of them.
    for (const [name, line, all] of [['two', 'TCP 5432 and 5433', 'ports 5432, 5433'], ['many', 'TCP 1001, 1002 and 3 more', 'ports 1001, 1002, 1003, 1004, 1005']] as const) {
      await w.page.focus(`#mapPaper [data-id="Deployment/${name}"]`);
      await w.page.keyboard.press('Enter');
      await w.sees('#mapBack', /Traffic/);
      expect(await words()).toEqual(expect.arrayContaining([line, all]));
      await w.page.click('#mapBack');
    }
  });

  it('says that a Service without a port has none', async () => {
    await openWith(up('db', {}, { ports: [], clusterIP: 'None' }), 'Traffic', WINDOW);
    expect((await words('[data-id="Service/db"]'))[0]).toBe('no ports');
    await w.page.focus('#mapPaper [data-id="Deployment/db"]');
    await w.page.keyboard.press('Enter');
    await w.sees('#mapPaper', /no ports/);
  });

  describe('when several read one list with the addresses of all of them', () => {
    const NAMES = ['web', 'cart', 'orders', 'users'], LIST = "The ConfigMap urls has the addresses of all 4 that read it, so it doesn't say who calls whom.";
    const shared = [plain('ConfigMap', 'urls', { data: Object.fromEntries(NAMES.map((name) => [name.toUpperCase() + '_URL', `http://${name}`])) }), ...NAMES.flatMap((name) => up(name, { from: ['urls'] })), ...up('mail', { env: { DB: 'http://db' } }), ...up('db')];

    it('says why there are no lines, below the drawing, and shows who reads it', async () => {
      await openWith(shared, 'Traffic', WINDOW);
      expect(await drawn('[data-from]')).toEqual(['Deployment/mail>Service/db']);
      expect((await words('[data-id="ConfigMap/urls"]')).join(' ')).toBe(LIST);
      expect(await tangled()).toEqual([]);
      await w.sees('#mapLegend', /ConfigMap/);
      await w.sees('#mapSaid', /the list in urls doesn't say who calls whom/);
      await w.page.hover('#mapPaper [data-id="ConfigMap/urls"] text >> nth=0');
      expect(await lit()).toEqual(['ConfigMap/urls', ...NAMES.map((name) => 'Deployment/' + name)].sort());
      await w.sees('#mapSaid', /has the addresses of all 4 that read it/);
      // One that reads it says so too.
      await w.page.hover('#mapPaper [data-id="Deployment/cart"] text:text-is("cart")');
      await w.sees('#mapSaid', /it doesn't say who calls whom/);
    });

    it('can be picked to stay lit, and opens with everybody who reads it', async () => {
      await openWith(shared, 'Traffic', WINDOW);
      await w.page.click('#mapLight');
      await w.page.click('#mapPick .mapopt:text-is("shares a list of addresses")');
      expect(await lit()).toEqual(['ConfigMap/urls', ...NAMES.map((name) => 'Deployment/' + name)].sort());
      await w.page.click('#mapPick .mapopt:text-is("shares a list of addresses")');
      await w.page.click('#mapPick .mapopt:text-is("cart")');
      expect(await lit()).toEqual(['ConfigMap/urls', 'Deployment/cart']);
      await w.page.click('#mapPick .mapopt:text-is("cart")');
      await w.page.click('#mapPick .mapopt:text-is("shares a list of addresses")');
      await w.page.click('#mapPick :text-is("Done")');
      await w.page.click('#mapPaper [data-id="ConfigMap/urls"] text >> nth=0');
      await w.sees('#mapPaper', /Who uses it/);
      await w.sees('#mapSaid', /web, cart, orders and users use it\. The ConfigMap urls has the addresses of all 4/);
    });

    it('is in the text of an export as well', async () => {
      await openWith(shared, 'Traffic', WINDOW);
      await w.page.click('#mapExport');
      await w.page.click('#mapExportDialog label:has(:text-is("Markdown"))');
      await w.sees('#exportPreview pre', /```mermaid/);
      const text = (await w.page.textContent('#exportPreview pre'))!;
      expect(text).toContain(LIST);
      // It isn't something that anything goes to, so there is no box for it.
      expect(text.split('```')[1]).not.toMatch(/urls/);
    });
  });
});
