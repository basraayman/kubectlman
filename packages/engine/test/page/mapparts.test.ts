/** The view of a map that says what belongs together, and what they share. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deployment, plain, podsOf, service, type Json } from '../shop.js';
import { canOpenAPage, closeBrowser, PAGE } from './harness.js';
import { drawn, openShop, openWith, tangled, w } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

describe.skipIf(!can)('a map of what belongs together', PAGE, () => {
  it('has everything of the namespace, once', async () => {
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

  /** So many, each with its Service, in a window as big as the app opens. */
  const showMany = async (n: number, made: Parameters<typeof deployment>[1] = {}, more: Json[] = []) => {
    const all = Array.from({ length: n }, (_, i) => deployment(`one-${i + 1}`, { port: 8080, ...made }));
    await openWith([...all, ...all.flatMap((d) => podsOf(d, ['node-1'])), ...all.map((_, i) => service(`one-${i + 1}`, 80, 8080)), ...more], 'Parts', { viewport: { width: 1280, height: 820 } });
    await expect.poll(async () => (await drawn('> svg > [data-id^="Deployment/"]')).length).toBe(n);
  };
  /** The names in every column of them, from the left and from the top. */
  const columns = async () => {
    const all = await w.page.$$eval('#mapPaper > svg > [data-id^="Deployment/"]', (found) => found.map((n) => { const { left, top } = n.getBoundingClientRect(); return { name: n.getAttribute('data-id')!.slice(11), left: Math.round(left), top }; }));
    return [...new Set(all.map((one) => one.left))].sort((a, b) => a - b).map((left) => all.filter((one) => one.left === left).sort((a, b) => a.top - b.top).map(({ name }) => name));
  };
  const times = (words: string) => w.page.$$eval('#mapPaper text', (all, one) => all.filter((n) => n.textContent === one).length, words);
  const scale = async () => Number((await w.page.textContent('#mapScale'))!.replace('%', ''));

  it('has more than one column when nothing stands beside them, so that you can read them', async () => {
    await showMany(14);
    const names = Array.from({ length: 14 }, (_, i) => `one-${i + 1}`);
    expect(await columns()).toEqual([names.slice(0, 5), names.slice(5, 10), names.slice(10)]);
    expect([await times('What runs'), await times('Way in'), await tangled()]).toEqual([3, 3, []]);
    expect(await scale()).toBeGreaterThan(95);
  });

  it('has one column when several share something, because the lines to that need the room', async () => {
    await showMany(14, { from: ['settings'] }, [plain('ConfigMap', 'settings', { data: { X: '1' } })]);
    expect((await columns()).length).toBe(1);
    expect([await times('What runs'), await times('Used by several')]).toEqual([1, 1]);
  });

  it('has both the name and the ports of a Service in full when there is room for both', async () => {
    const dns = deployment('coredns'), of = (name: string, ports: Json[]) => service(name, 0, 0, { ports, selector: { app: 'coredns' } });
    await openWith([
      dns, ...podsOf(dns, ['n']), of('kube-dns', [{ port: 53, protocol: 'UDP' }, { port: 53 }, { port: 9153 }]), of('dns', [{ port: 80, targetPort: 8080 }, { port: 443, targetPort: 8443 }, { port: 9153 }]),
      of('the-service-that-is-for-the-old-ones', [{ port: 8080, targetPort: 9292 }, { port: 8443, targetPort: 9293 }]), of('the-service-with-many-of-the-ports', [80, 81, 443, 8443].map((port) => ({ port }))),
    ], 'Parts');
    await w.sees('#mapPaper', /coredns/);
    const words = (name: string) => w.page.$$eval(`#mapPaper [data-id="Service/${name}"] text`, (all) => all.map((n) => n.textContent));
    expect([await words('kube-dns'), await words('dns')]).toEqual([['kube-dns UDP 53, 53, 9153'], ['dns 80 → 8080, 443 → 8443, 9153']]);
    // When there isn't, the ports come first. Two of them are always both there, and with a comma they take the least room.
    expect(await words('the-service-with-many-of-the-ports')).toEqual([expect.stringMatching(/^the.*….*ts 80, 81, 443, 8443$/)]);
    expect(await words('the-service-that-is-for-the-old-ones')).toEqual([expect.stringMatching(/^the.*….*es 8080 → 9292, 8443 → 9293$/)]);
  });

  it('has the ports of a Service in full, and its name for as far as there is room', async () => {
    const d = deployment('notifications', { port: 9292 }), ports = [80, 443].map((port) => ({ name: `p${port}`, port, targetPort: 9292 }));
    const [long, many] = ['webhook-receiver-of-the-notifications', 'one-with-a-lot-of-them'].map((name) => (own: Json[]) => service(name, 80, 9292, { selector: { app: 'notifications' }, ports: own }));
    await openWith([d, ...podsOf(d, ['node-1']), long!(ports), many!(Array.from({ length: 12 }, (_, i) => ({ name: `q${i}`, port: 7000 + i, targetPort: 7000 + i })))], 'Parts');
    const words = async (name: string) => { await w.sees('#mapPaper', /notifications/); return w.page.$$eval(`#mapPaper [data-id="Service/${name}"] text`, (all) => all.map((n) => n.textContent)); };
    expect(await words('webhook-receiver-of-the-notifications')).toEqual([expect.stringMatching(/^webhook.*….*ions 80, 443 → 9292$/)]);
    expect(await words('one-with-a-lot-of-them')).toEqual([expect.stringMatching(/^one.*….*them 7000 and 11 more$/)]);
  });

  it('has a long name in full, also where it stands with how it uses something', async () => {
    const names = ['', '-for-the-night'].map((end) => `recommendation-service${end}`), more = 'recommendations-of-last-week';
    const all = [...names, more].map((name) => deployment(name, { port: 8080, secrets: { DATABASE_PASSWORD: ['login', 'password'] } }));
    await openWith([...all, ...all.flatMap((d) => podsOf(d, ['node-1'])), service(names[0]!, 0, 0, { clusterIP: 'None', ports: [] })], 'Parts');
    await expect.poll(async () => (await drawn('[data-id="Secret/login"] [data-from]')).length).toBe(3);
    const words = await w.page.$$eval('#mapPaper text', (found) => found.map((n) => n.textContent));
    for (const name of [...names, more]) expect([name, words.filter((one) => one === name).length]).toEqual([name, name === names[0] ? 3 : 2]);
    // A Service that has its name and no ports would be an empty box without it. And how they use it is there as far as it fits.
    expect(await w.page.$$eval(`#mapPaper [data-id="Service/${names[0]}"] text`, (found) => found.map((n) => n.textContent))).toEqual([names[0]]);
    expect(words.filter((one) => /^DATABASE_P/.test(one!))).toHaveLength(3);
    expect(await tangled()).toEqual([]);
  });
});
