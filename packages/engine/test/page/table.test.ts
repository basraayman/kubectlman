/** Tables: the order of their rows, and why something in them is not ready. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, listOf, PAGE, podThatWaits as pod, type Rule, type Workbench } from './harness.js';

const canRun = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); }, 30_000);
afterAll(closeBrowser);

/** Every line of the table that shows, as somebody reads it. */
const lines = (): Promise<string[]> => w.page.$$eval('#rows tbody tr:not([hidden])', (all) => all.map((tr) => [...tr.children].map((td) => (td as HTMLElement).innerText.trim()).join(' | ')));
const buttons = (): Promise<string[]> => w.page.$$eval('#ways button', (all) => all.map((b) => b.textContent ?? ''));

const TABLE = [
  'NAME    READY   STATUS              RESTARTS   AGE',
  'web-1   1/1     Running             0          4d',
  'web-2   0/1     ImagePullBackOff    0          4d',
  'web-3   0/1     ContainerCreating   0          5s',
  'web-4   0/1     ContainerCreating   0          5s',
  '',
].join('\n');
const PODS: Rule[] = [
  { match: '^get pods/.* -o json$', stdout: listOf([pod('web-3', 'ContainerCreating'), pod('web-2', 'ImagePullBackOff', 'Back-off pulling image: a: not found'), pod('web-4', 'ContainerCreating')]) },
  { match: '^get pods( -n \\S+)?$', stdout: TABLE },
];

describe.skipIf(!canRun)('why something is not ready', () => {
  it('stands under its row, in words', PAGE, async () => {
    w = await launch({ rules: PODS });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#rows', /not found/);
    expect(await lines()).toEqual([
      'web-1 | 1/1 | Running | 0 | 4d',
      'web-2 | 0/1 | ImagePullBackOff | 0 | 4d',
      'Stuck cannot get the image nginx:9: not found',
      'web-3 | 0/1 | ContainerCreating | 0 | 5s',
      'Starting gets its image and volumes',
      'web-4 | 0/1 | ContainerCreating | 0 | 5s',
      'Starting gets its image and volumes',
    ]);
  });

  it('is counted above the table, and one click shows only those', PAGE, async () => {
    w = await launch({ rules: PODS });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#rows', /not found/);
    expect(await buttons()).toEqual(['1 stuck', '2 starting']);
    await w.page.click('text=1 stuck');
    expect(await lines()).toEqual(['web-2 | 0/1 | ImagePullBackOff | 0 | 4d', 'Stuck cannot get the image nginx:9: not found']);
    expect(await w.page.inputValue('#filter')).toBe('stuck');
    expect(await w.page.textContent('#filterCount')).toBe('1 of 4');
    expect(await w.page.getAttribute('text=1 stuck', 'aria-pressed')).toBe('true');
    // And again for all of them. What is typed works on the words as well.
    await w.page.click('text=1 stuck');
    expect(await lines()).toHaveLength(7);
    await w.page.fill('#filter', 'IMAGE and');
    expect(await lines()).toEqual([expect.stringContaining('web-3'), expect.stringContaining('Starting'), expect.stringContaining('web-4'), expect.stringContaining('Starting')]);
  });

  it('is counted for the answer in front, and only where that is', PAGE, async () => {
    w = await launch({ rules: PODS });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#ways', /1 stuck/);
    await w.page.click('[data-tab="receipt"]');
    expect(await w.page.isVisible('#ways')).toBe(false);
    await w.page.click('[data-tab="response"]');
    expect(await w.page.isVisible('#ways')).toBe(true);
    await w.page.click('#newTab');
    expect(await buttons()).toEqual([]);
    await w.page.click('.reqtab .reqname >> nth=0');
    expect(await buttons()).toEqual(['1 stuck', '2 starting']);
  });

  it('is counted where you still see it when you move a wide table sideways', PAGE, async () => {
    const node = 'gke-a-cluster-with-a-long-name-default-pool-4f1d8c0e-x7q2';
    const wide = TABLE.split('\n').map((l, i) => (l === '' ? l : `${l.padEnd(56)}${i === 0 ? 'IP            NODE' : `10.12.0.20${i}   ${node}`}`)).join('\n');
    w = await launch({ rules: [...PODS, { match: '^get pods -o wide$', stdout: wide }], viewport: { width: 960, height: 700 } });
    await w.type('kubectl get pods -o wide');
    await w.send();
    await w.sees('#ways', /1 stuck/);
    const at = (): Promise<number> => w.page.$eval('#ways button', (b) => Math.round(b.getBoundingClientRect().left - document.getElementById('rows')!.getBoundingClientRect().left));
    const before = await at();
    expect(await w.page.$eval('#rows', (n) => { n.scrollLeft = n.scrollWidth; return n.scrollLeft; })).toBeGreaterThan(100);
    expect(await at()).toBe(before);
  });

  /** What the page asked, for each question: `namespace/type/name`. */
  const questions = (): string[][] => {
    const all: string[][] = [];
    w.page.on('request', (r) => {
      if (!r.url().endsWith('/why')) return;
      const { objects } = r.postDataJSON() as { objects: { resource: string; name: string; namespace?: string }[] };
      all.push(objects.map((o) => `${o.namespace ?? ''}/${o.resource}/${o.name}`));
    });
    return all;
  };

  it('is asked about what may not be ready, and about nothing else', PAGE, async () => {
    w = await launch({ rules: [
      { match: '^get all', stdout: [
        'NAME        READY   STATUS    RESTARTS   AGE', 'pod/web-1   1/1     Running   0          4d', '',
        'NAME          TYPE           CLUSTER-IP   EXTERNAL-IP   PORT(S)   AGE', 'service/web   LoadBalancer   10.0.0.1     <pending>     80/TCP    1m', 'service/api   ClusterIP      10.0.0.2     <none>        80/TCP    1m', '',
        'NAME                 DESIRED   CURRENT   READY   UP-TO-DATE   AVAILABLE   NODE SELECTOR   AGE', 'daemonset.apps/log   3         3         1       3            1           <none>          1m', 'daemonset.apps/net   3         3         3       3            3           <none>          1m', '',
        'NAME                  READY   UP-TO-DATE   AVAILABLE   AGE', 'deployment.apps/web   0/2     2            0           1m', '',
        'NAME            STATUS     COMPLETIONS   DURATION   AGE', 'job.batch/one   Running    0/1           12s        12s', 'job.batch/two   Complete   1/1           12s        12s', '',
      ].join('\n') },
      { match: '^get certificates', stdout: 'NAME   READY   SECRET   AGE\na      False   a        1m\nb      True    b        1m\n' },
      { match: '^get hpa', stdout: 'NAME   REFERENCE        TARGETS              MINPODS   MAXPODS   REPLICAS   AGE\nweb    Deployment/web   cpu: <unknown>/80%   1         3         1          1m\n' },
      { match: '^get pods -n shop$', stdout: 'NAME    READY   STATUS      RESTARTS   AGE\nweb-1   1/1     Running     0          4d\njob-1   0/1     Completed   0          4d\n' },
      { match: '^get events -n shop$', stdout: 'LAST SEEN   TYPE      REASON    OBJECT      MESSAGE\n5s          Warning   BackOff   pod/web-1   Back-off\n' },
    ] });
    const asked = questions();
    for (const command of ['get all -n shop', 'get certificates -n shop', 'get hpa -n shop', 'get pods -n shop', 'get events -n shop']) {
      await w.type(`kubectl ${command}`);
      await w.send();
      await w.sees('#runStatus', /exit 0/);
      await w.asked(command);
    }
    await expect.poll(() => asked).toEqual([
      ['shop/service/web', 'shop/daemonset.apps/log', 'shop/deployment.apps/web', 'shop/job.batch/one'],
      ['shop/certificates/a'],
      ['shop/hpa/web'],
    ]);
  });

  it('is asked in parts when it is about many namespaces, and what is known stands there already', PAGE, async () => {
    const spaces = Array.from({ length: 10 }, (_, i) => `ns-${String(i)}`);
    w = await launch({ rules: [
      { match: '^get pods -A$', stdout: ['NAMESPACE   NAME   READY   STATUS             RESTARTS   AGE', ...spaces.map((s) => `${s}        web    0/1     ImagePullBackOff   0          4d`), ''].join('\n') },
      ...spaces.map((s, i): Rule => ({ match: `^get pods/web -n ${s} .*-o json$`, stdout: listOf([pod('web', 'ImagePullBackOff', `x: no ${s}`, s)]), ...(i > 7 && { delayMs: 1500 }) })),
    ] });
    const asked = questions();
    await w.type('kubectl get pods -A');
    await w.send();
    await w.sees('#rows', /no ns-7/);
    expect(await buttons()).toEqual(['8 stuck']);
    await w.sees('#rows', /no ns-9/);
    expect(await buttons()).toEqual(['10 stuck']);
    expect(asked.map((one) => one.length)).toEqual([8, 2]);
  });

  it('is not asked about a result from History, which is about back then', PAGE, async () => {
    w = await launch({ rules: PODS });
    const asked = questions();
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#rows', /not found/);
    await w.page.click('.railtabs >> text=History');
    await w.page.click('#history .node.hist');
    await w.sees('#ranLine', /kubectl get pods on dev · from History, \d/);
    expect(await lines()).toHaveLength(4);
    expect(asked).toHaveLength(1);
  });

  it('comes too late for a result that is gone, and does not get in the way of the next one', PAGE, async () => {
    w = await launch({ rules: [{ ...PODS[0]!, delayMs: 1200 }, ...PODS, { match: '^get cm$', stdout: 'NAME    DATA   AGE\nweb-2   1      4d\n' }] });
    const why = w.page.waitForResponse((r) => r.url().endsWith('/why'));
    await w.type('kubectl get pods');
    await w.send();
    await w.asked('get pods');
    await w.sees('#rows', /web-2/);
    await w.type('kubectl get cm');
    await w.send();
    await w.sees('#rows', /DATA/);
    await why;
    expect(await lines()).toEqual(['web-2 | 1 | 4d']);
    expect(await buttons()).toEqual([]);
  });
});

describe.skipIf(!canRun)('sorting a table', () => {
  const open = async (stdout: string): Promise<void> => {
    w = await launch({ rules: [{ match: '^get things( |$)', stdout }] });
    await w.type('kubectl get things');
    await w.send();
    await w.sees('#rows', /NAME/);
  };
  /** What stands in a column, from the top. */
  const column = (name: string): Promise<string[]> => w.page.$$eval('#rows table', ([table], heading) => {
    const at = [...table!.querySelectorAll('th')].findIndex((th) => th.textContent === heading);
    return [...table!.querySelectorAll('tbody tr:not(.reason)')].map((tr) => tr.children[at]!.textContent ?? '');
  }, name);
  const click = (name: string): Promise<void> => w.page.click(`#rows th button:text-is("${name}")`);
  const sorted = (): Promise<(string | null)[]> => w.page.$$eval('#rows th', (all) => all.map((th) => th.getAttribute('aria-sort')));

  it('goes by the heading you click: up, down, and back to how kubectl had it', PAGE, async () => {
    await open('NAME     AGE\nweb-9    1m\nweb-10   3m\napi      2m\n');
    expect(await sorted()).toEqual([null, null]);
    await click('NAME');
    expect(await column('NAME')).toEqual(['api', 'web-9', 'web-10']);
    expect(await sorted()).toEqual(['ascending', null]);
    await click('NAME');
    expect(await column('NAME')).toEqual(['web-10', 'web-9', 'api']);
    expect(await sorted()).toEqual(['descending', null]);
    await click('NAME');
    expect(await column('NAME')).toEqual(['web-9', 'web-10', 'api']);
    expect(await sorted()).toEqual([null, null]);
    // Another heading begins again, and the keyboard does it as well.
    await click('NAME');
    await w.page.focus('#rows th button:text-is("AGE")');
    await w.page.keyboard.press('Enter');
    expect(await column('AGE')).toEqual(['1m', '2m', '3m']);
    expect(await sorted()).toEqual([null, 'ascending']);
  });

  it('shows that you can, before you point at it, and takes a click anywhere in the heading', PAGE, async () => {
    await open('NAME     AGE\nweb-9    1m\napi      2m\n');
    await w.page.mouse.move(5, 5);
    const arrow = (nth: number) => w.page.$$eval('#rows th button', (all, i) => { const { content, opacity } = getComputedStyle(all[i]!, '::after'); return [content.split(' ')[0], Number(opacity) >= 0.5]; }, nth);
    const idle = await arrow(0);
    expect(idle).toEqual([expect.stringContaining('↕'), true]);
    const box = (await w.page.locator('#rows th').first().boundingBox())!;
    await w.page.mouse.click(box.x + box.width - 3, box.y + box.height - 3);
    expect(await sorted()).toEqual(['ascending', null]);
    expect(await arrow(0)).toEqual([expect.stringContaining('▲'), true]);
    expect(await arrow(1)).toEqual(idle);
    expect(await w.page.getAttribute('#rows th button >> nth=1', 'title')).toBe('Sort by age');
  });

  it('knows what the values mean, and puts what has none at the end', PAGE, async () => {
    const values: Record<string, string[]> = {
      NAME: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
      AGE: ['5s', '90s', '3m12s', '90m', '2d3h', '10d', '1y2d'],
      READY: ['0/3', '1/3', '1/2', '1/1', '3/3', '0/0', '<none>'],
      RESTARTS: ['0', '2', '10 (3m ago)', '11 (2d ago)', '100', '<none>', '<none>'],
      'CPU(cores)': ['5m', '250m', '1500m', '2', '10', '<unknown>', '<unknown>'],
      'MEMORY(bytes)': ['900Ki', '2Mi', '900Mi', '1Gi', '1500Mi', '2Gi', '<unknown>'],
      'CPU(%)': ['0%', '9%', '10%', '55%', '100%', '<unknown>', '<unknown>'],
      IP: ['10.0.0.9', '10.0.0.10', '10.0.0.100', '10.0.1.1', '10.10.0.1', '<none>', '<none>'],
    };
    const names = Object.keys(values);
    // Each column in an order of its own that is not the one it should have.
    const rows = [3, 0, 5, 1, 6, 4, 2].map((n, i) => names.map((c, j) => values[c]![(n + i * j) % 7]!));
    const lines = [names, ...rows].map((cells) => cells.map((cell) => cell.padEnd(16)).join('').trimEnd());
    await open(`${lines.join('\n')}\n`);
    for (const name of names) {
      const all = rows.map((cells) => cells[names.indexOf(name)]!);
      const rank = (cell: string): number => values[name]!.indexOf(cell);
      const up = all.toSorted((a, b) => rank(a) - rank(b));
      await click(name);
      expect(await column(name), name).toEqual(up);
      await click(name);
      const nothing = up.filter((cell) => cell.startsWith('<'));
      expect(await column(name), name).toEqual([...up.filter((cell) => !cell.startsWith('<')).reverse(), ...nothing]);
    }
  });

  it('takes the line that says why along, and is still there when the same is sent again, like the filter', PAGE, async () => {
    w = await launch({ rules: PODS });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#rows', /not found/);
    await click('NAME');
    await click('NAME');
    const down = [expect.stringContaining('web-4'), expect.stringContaining('Starting'), expect.stringContaining('web-3'), expect.stringContaining('Starting'), expect.stringContaining('web-2'), expect.stringContaining('Stuck'), expect.stringContaining('web-1')];
    expect(await lines()).toEqual(down);
    await w.page.fill('#filter', 'starting');
    expect(await lines()).toEqual(down.slice(0, 4));
    await w.send();
    await expect.poll(() => w.ran().filter((c) => c === 'get pods').length).toBe(2);
    await expect.poll(lines).toEqual(down.slice(0, 4));
    // Of another command they are not.
    await w.type('kubectl get pods -n shop');
    await w.send();
    await w.sees('#ranLine', /-n shop/);
    await w.sees('#rows', /web-1/);
    expect((await lines())[0]).toContain('web-1');
    expect(await w.page.inputValue('#filter')).toBe('');
  });

  it('is for each of its tables when there are more', PAGE, async () => {
    await open('NAME        AGE\npod/b       1m\npod/a       2m\n\nNAME        AGE\nservice/b   1m\nservice/a   2m\n');
    await w.page.click('#rows table:nth-of-type(2) th button:text-is("NAME")');
    expect((await lines()).map((line) => line.split(' ')[0])).toEqual(['pod/b', 'pod/a', 'service/a', 'service/b']);
  });
});
