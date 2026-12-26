/** Tables: why something in them is not ready. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, listOf, PAGE, podThatWaits as pod, type Rule, type Workbench } from './harness.js';

const canRun = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); }, 30_000);
afterAll(closeBrowser);

/** Every line of the table that shows, as somebody reads it. */
const lines = (): Promise<string[]> => w.page.$$eval('#rows tbody tr:not([hidden])', (all) => all.map((tr) => [...tr.children].map((td) => (td as HTMLElement).innerText.trim()).join(' | ')));
const buttons = (): Promise<string[]> => w.page.$$eval('#rows .ways button', (all) => all.map((b) => b.textContent ?? ''));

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
    await w.sees('#ranLine', /kubectl get pods.*·/);
    expect(await lines()).toHaveLength(4);
    expect(asked).toHaveLength(1);
  });

  it('comes too late for a result that is gone, and does not get in the way of the next one', PAGE, async () => {
    w = await launch({ rules: [{ ...PODS[0]!, delayMs: 1200 }, ...PODS, { match: '^get cm$', stdout: 'NAME    DATA   AGE\nweb-2   1      4d\n' }] });
    await w.type('kubectl get pods');
    await w.send();
    await w.asked('get pods');
    await w.sees('#rows', /web-2/);
    await w.type('kubectl get cm');
    await w.send();
    await w.sees('#rows', /DATA/);
    await w.page.waitForResponse((r) => r.url().endsWith('/why'));
    expect(await lines()).toEqual(['web-2 | 1 | 4d']);
    expect(await buttons()).toEqual([]);
  });
});
