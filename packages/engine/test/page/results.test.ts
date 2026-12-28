import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
const run = async (command: string): Promise<void> => {
  await w.type(command);
  await w.send();
  await w.sees('#runStatus', /exit \d/);
};
const visible = (id: string): Promise<boolean> => w.page.isVisible(id);
const names = (): Promise<string[]> => w.page.$$eval('#rows tbody tr:not([hidden]) .rowname', (n) => n.map((x) => x.textContent ?? ''));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const ALL = [
  'NAMESPACE     NAME        READY   STATUS    RESTARTS       AGE',
  'shop          web-1       1/1     Running   3 (7d1h ago)   39d',
  'kube-system   coredns-1   1/1     Running   0              39d',
  '',
].join('\n');
const MIXED = [
  'NAME        READY   STATUS',
  'pod/web-1   1/1     Running',
  '',
  'NAME          TYPE        CLUSTER-IP',
  'service/web   ClusterIP   10.0.0.1',
  '',
].join('\n');

describe.skipIf(!can)('a table of objects', PAGE, () => {
  it('offers what you can do to a row, and does it to that row', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'hello from web-1\n' }, { match: '^describe', stdout: 'Name: web-1\n' }] });
    await run('kubectl get pods -n shop');
    expect(await names()).toEqual(['web-1', 'web-2']);
    await w.page.click('#rows >> text=web-1');
    expect(await w.page.$$eval('.menu button', (b) => b.map((x) => x.textContent))).toEqual(['Describe', 'YAML', 'Show on the map', 'Logs', 'Shell', 'Port forward…', 'Edit', 'Clean copy', 'Set name as variable…', 'Delete…']);
    await w.page.click('.menu >> text=Logs');
    await w.sees('#stdout', /hello from web-1/);
    expect(await w.page.inputValue('#literal')).toBe('kubectl logs pods/web-1 -n shop');
    expect(w.ran()).toEqual(['get pods -n shop', 'get pods/web-1 -n shop -o json', 'logs pods/web-1 -n shop']);
  });

  it('takes the namespace from the row when the table has one', async () => {
    await open({ rules: [{ match: '^get pods -A', stdout: ALL }, { match: '^describe', stdout: 'Name: x\n' }] });
    await run('kubectl get pods -A');
    await w.page.click('#rows >> text=coredns-1');
    await w.page.click('.menu >> text=Describe');
    await w.sees('#stdout', /Name: x/);
    expect(w.ran().at(-1)).toBe('describe pods coredns-1 -n kube-system');
  });

  it('takes the kind from the row when there are several', async () => {
    await open({ rules: [{ match: '^get pods,svc', stdout: MIXED }] });
    await run('kubectl get pods,svc -n shop');
    expect(await names()).toEqual(['pod/web-1', 'service/web']);
    await w.page.click('#rows >> text=service/web');
    expect(await w.page.$$eval('.menu button', (b) => b.map((x) => x.textContent))).toEqual(['Describe', 'YAML', 'Its pods', 'Show on the map', 'Port forward…', 'Edit', 'Clean copy', 'Set name as variable…', 'Delete…']);
    await w.page.click('.menu >> text=Delete');
    await w.sees('#confirmArgv', /kubectldeleteservicesweb|kubectldeleteserviceweb/);
    await w.sees('#confirmWhere', /shop/);
    await w.page.click('#confirmCancel');
    expect(w.ran()).toEqual(['get pods,svc -n shop']);
  });

  it('opens a row in the editor without what the cluster added to it', async () => {
    const pod = {
      apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web-1', namespace: 'shop', uid: 'abc', resourceVersion: '7' },
      spec: { containers: [{ name: 'app', image: 'nginx' }] }, status: { phase: 'Running' },
    };
    await open({ rules: [{ match: '^get pods/web-1 .*-o (json|yaml)', stdout: JSON.stringify(pod) }] });
    await run('kubectl get pods -n shop');
    await w.page.click('#rows >> text=web-1');
    await w.page.click('.menu >> text=Clean copy');
    await w.sees('#editorHost .view-lines', /image:.nginx/);
    expect(await w.page.textContent('#editorHost .view-lines')).not.toMatch(/resourceVersion|phase/);
    // The tab is called after the object for as long as it is about it.
    const tab = (): Promise<string | null> => w.page.textContent('#tabStrip .on .reqname');
    expect(await tab()).toBe('web-1');
    await w.type('kubectl diff -f -');
    expect(await tab()).toBe('web-1');
    await w.type('kubectl get nodes');
    expect(await tab()).toBe('get nodes');
  });

  it('does nothing to a row on another cluster when its own is gone from the list', async () => {
    await open({ contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'prod', rules: [{ match: '^describe', stdout: 'Name: web-1\n' }] });
    await run('kubectl get pods');
    const file = path.join(w.dir, 'kubeconfig');
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { contexts: { name: string }[]; 'current-context': string };
    fs.writeFileSync(file, JSON.stringify({ ...config, 'current-context': 'dev', contexts: config.contexts.filter((c) => c.name === 'dev') }));
    await w.page.click('#refreshTargets');
    await expect.poll(() => w.page.$$eval('#targetPick option', (o) => o.map((x) => x.textContent))).toEqual(['dev · default']);
    await w.page.click('#rows >> text=web-1');
    await w.page.click('.menu >> text=Describe');
    await w.sees('#runStatus', /pick a cluster/);
    // The run in the other tab has a timer for its Stop button, which is no reason to wipe this.
    await new Promise((r) => { setTimeout(r, 500); });
    expect(await w.page.textContent('#runStatus')).toMatch(/pick a cluster/);
    expect(w.ran()).toEqual(['get pods']);
  });

  it('takes its menu away when something else is sent', async () => {
    await open({ rules: [{ match: '^version', stdout: 'v1\n' }, { match: '^logs', stdout: 'hello\n' }] });
    await run('kubectl get pods');
    await w.page.click('#rows >> text=web-1');
    expect(await w.page.locator('.menu').count()).toBe(1);
    await w.page.focus('#literal');
    expect(await w.page.locator('.menu').count()).toBe(0);
  });

  it('shows what is wrong in it', async () => {
    const pods = ['NAME    READY   STATUS             RESTARTS   AGE', 'web-1   1/1     Running            0          4d',
      'web-2   0/1     ImagePullBackOff   3          4d', 'job-1   0/1     Completed          0          4d', ''].join('\n');
    const events = ['LAST SEEN   TYPE      REASON   OBJECT      MESSAGE', '4s          Warning   Failed   pod/web-2   ' + 'Failed to pull the image. '.repeat(12), ''].join('\n');
    await open({ rules: [{ match: '^get pods', stdout: pods }, { match: '^get events', stdout: events }] });
    await run('kubectl get pods');
    expect(await w.page.$$eval('#rows td.bad, #rows td.warn', (c) => c.map((x) => x.textContent))).toEqual(['0/1', 'ImagePullBackOff']);
    await run('kubectl get events');
    expect(await w.page.$$eval('#rows td.bad, #rows td.warn', (c) => c.map((x) => x.textContent))).toEqual(['Warning']);
    // A message is a sentence: it goes on on the next line, and not off the side.
    expect(await w.page.$eval('#rows', (box) => box.scrollWidth <= box.clientWidth)).toBe(true);
  });

  it('keeps a row on one line and its columns apart', async () => {
    await open({ rules: [{ match: '^get pods -A', stdout: ALL }] });
    await run('kubectl get pods -A');
    expect(await w.page.$$eval('#rows tbody tr:first-child td', (c) => c.map((x) => x.textContent)))
      .toEqual(['shop', 'web-1', '1/1', 'Running', '3 (7d1h ago)', '39d']);
  });
});

describe.skipIf(!can)('reading a result', PAGE, () => {
  it('can be filtered, a table by row and text by line', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'GET /a 200\nGET /b 500\nGET /c 200\n' }] });
    await run('kubectl get pods');
    await w.page.fill('#filter', 'pend');
    expect(await names()).toEqual(['web-2']);
    await w.sees('#filterCount', /1 of 2/);
    await run('kubectl logs web-1');
    expect(await w.page.inputValue('#filter')).toBe('');
    await w.page.fill('#filter', '200');
    await w.sees('#stdout', /^GET \/a 200\nGET \/c 200\n$/);
    await w.page.fill('#filter', '');
    await w.sees('#stdout', /500/);
  });

  it('never reads output as markup, in text, in a table or as it arrives', async () => {
    const evil = '<img src=x onerror="document.title=1">';
    await open({
      rules: [
        { match: '^logs web-1', stdout: evil + '\n' },
        { match: '^logs -f', lines: [evil, evil], everyMs: 20 },
        { match: '^get nodes', stdout: 'NAME' + ' '.repeat(50) + 'STATUS\n' + evil.padEnd(54) + 'Ready\n' },
      ],
    });
    for (const command of ['kubectl logs web-1', 'kubectl logs -f web-1', 'kubectl get nodes']) {
      await run(command);
      await w.sees('#pane-response', /<img src=x/);
      expect([command, await w.page.$$eval('#pane-response img', (n) => n.length)]).toEqual([command, 0]);
    }
    expect(await names()).toEqual([evil]);
  });

  it('copies all of what kubectl printed, filtered or not', async () => {
    await open();
    await run('kubectl get pods');
    await w.page.fill('#filter', 'web-2');
    await w.page.click('#copyOut');
    await w.sees('#copyOut', /Copied/);
    await w.page.fill('#literal', '');
    await w.page.focus('#literal');
    await w.page.keyboard.press('ControlOrMeta+v');
    expect(await w.page.inputValue('#literal')).toMatch(/NAME.*web-1.*web-2/);
  });

  it('shows a document in colour, with an editor of two files that asks for nothing more', async () => {
    await open({ rules: [{ match: '-o json', stdout: '{\n  "kind": "Pod",\n  "count": 3\n}\n' }] });
    const asked: string[] = [];
    w.page.on('request', (r) => { if (!r.url().includes('/v1/')) asked.push(new URL(r.url()).pathname); });
    await run('kubectl get pods -o json');
    await w.sees('#viewer .view-lines', /"kind"/);
    expect(await w.page.$$eval('#viewer .view-line span span', (s) => new Set(s.map((x) => getComputedStyle(x).color)).size)).toBeGreaterThan(1);
    expect(await visible('#stdout')).toBe(false);
    expect([asked.sort(), w.page.workers()]).toEqual([['/vendor/monaco/monaco.css', '/vendor/monaco/monaco.js'], []]);
    await run('kubectl get pods');
    expect([await visible('#viewer'), await visible('#rows')]).toEqual([false, true]);
  });

  it('says what stderr is only when there is some, and leaves out an empty stdout beside it', async () => {
    await open({ rules: [{ match: '^get nodes', stderr: 'error: no such thing\n', exit: 1 }, { match: '^get svc', stdout: '' }] });
    expect(await w.page.textContent('#pane-response')).toMatch(/Send a command/);
    await run('kubectl get pods');
    expect(await visible('#stderr')).toBe(false);
    await run('kubectl get nodes');
    expect([await visible('#stderr'), await visible('#stdout')]).toEqual([true, false]);
    await run('kubectl get svc');
    await w.sees('#nothing', /printed nothing/);
  });

  it('does not call a copy that brought nothing a success', async () => {
    await open({ rules: [{ match: '^cp ', stdout: '' }] });
    await w.type('kubectl cp shop/web-1:/tmp/a.txt /nowhere-at-all/a.txt');
    await w.send();
    await w.sees('#confirmWhere', /shop/);
    await w.page.click('#confirmRun');
    await w.sees('#nothing', /nothing arrived/);
    expect(await w.page.textContent('#runStatus')).toMatch(/nothing copied/);
    expect(await w.page.$$eval('#runStatus .bad', (n) => n.length)).toBe(1);
    await w.page.click('text=History');
    await w.sees('#historyList', /nothing copied/);
  });

  it('does not say a command printed nothing when it never ran', async () => {
    await open();
    await w.type('kubectl delete pod web-1');
    await w.send();
    await w.sees('#confirmArgv', /delete/);
    expect(await w.page.textContent('#nothing')).toMatch(/Nothing has run/);
    await w.page.click('#confirmCancel');
    await w.sees('#runStatus', /declined/);
    expect(await w.page.textContent('#nothing')).toMatch(/Nothing has run/);
  });

  it('does not hide what describe says about an ordinary object', async () => {
    await open({ rules: [{ match: '^describe', stdout: 'Name:  web\nContainers:\n  app:\n    Image:  busybox:1.36\n' }] });
    await run('kubectl describe pod web');
    await w.sees('#stdout', /busybox:1\.36/);
    expect(await visible('#stdoutNote')).toBe(false);
  });

  it('hides what it recognised as a secret, says so, and shows it when asked', async () => {
    await open({ rules: [{ match: '^get cm', stdout: 'apiVersion: v1\nkind: Secret\ndata:\n  password: aHVudGVyMg==\n' }] });
    await run('kubectl get cm db -o yaml');
    await w.sees('#stdoutNote', /hidden/);
    expect(await w.page.textContent('#pane-response')).not.toContain('aHVudGVyMg');
    await w.page.click('#stdoutNote >> text=Show');
    await w.sees('#stdout', /aHVudGVyMg/);
    await w.sees('#stdoutNote', /not stored/);
    await run('kubectl get pods');
    expect(await visible('#stdoutNote')).toBe(false);
  });

  it('shows a Secret right after a yes to showing it, and hides it on request', async () => {
    await open({ rules: [{ match: '^get secret', stdout: 'apiVersion: v1\nkind: Secret\ndata:\n  password: aHVudGVyMg==\n' }] });
    await w.type('kubectl get secret db -o yaml');
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#stdoutNote', /Showing hidden values.*not stored/);
    await w.sees('#stdout', /aHVudGVyMg/);
    await w.page.click('#stdoutNote >> text=Hide');
    await w.sees('#stdoutNote', /This output is hidden/);
    expect(await w.page.evaluate(() => document.body.innerText)).not.toContain('aHVudGVyMg');
  });

  it('says what to use instead of a format that leaves out the names', async () => {
    await open({ rules: [{ match: '^get pods -o jsonpath', stdout: 'worker-1' }] });
    await run('kubectl get pods -o jsonpath={.items[0].spec.nodeName}');
    await w.sees('#stdoutNote', /This output is hidden.*-o json/);
    await w.page.click('#stdoutNote >> text=Show');
    await w.sees('#stdout', /^worker-1$/);
  });

  it('says in words what is hidden', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'ready\nconfig {password: hunter2}\n' }] });
    await run('kubectl logs web-1');
    await w.sees('#stdoutNote', /a line that could have a password in it/);
  });

  it('says that nothing is different when a comparison prints nothing', async () => {
    await open({ rules: [{ match: '^diff', stdout: '' }, { match: '^get cm', stdout: '' }] });
    await run('kubectl diff -f /tmp/x.yaml');
    await w.sees('#nothing', /There are no differences/);
    await run('kubectl get cm app -o yaml | kubectl diff -f -');
    await w.sees('#nothing', /There are no differences/);
  });
});

describe.skipIf(!can)('the room a result has', PAGE, () => {
  it('is all that is left of the window', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'line\n'.repeat(400) }] });
    for (const [command, id] of [['kubectl get pods', '#rows'], ['kubectl logs web-1', '#stdout']] as const) {
      await run(command);
      const [box, bar] = await Promise.all([id, '.foot'].map((s) => w.page.locator(s).boundingBox()));
      expect(bar!.y - (box!.y + box!.height)).toBeLessThan(12);
    }
    await w.page.click('[data-tab=editor]');
    const [box, bar] = await Promise.all(['#editorHost', '.foot'].map((s) => w.page.locator(s).boundingBox()));
    expect(bar!.y - (box!.y + box!.height)).toBeLessThan(12);
  });

  it('does not call a category or a list a type the cluster lacks', async () => {
    await open();
    for (const kinds of ['all', 'pods,svc']) {
      await w.type('kubectl get ' + kinds);
      await w.page.waitForTimeout(900);
      expect(await w.page.textContent('#caps')).not.toMatch(/serves no resource/);
    }
    await w.type('kubectl get nonsense');
    await w.sees('#caps', /serves no resource called "nonsense"/);
  });
});

describe.skipIf(!can)('a result from history', PAGE, () => {
  it('opens as it was, without running anything', async () => {
    await open({ rules: [{ match: '^get nodes', stdout: 'NAME   STATUS\nn1     Ready\n' }] });
    await run('kubectl get pods -n shop');
    await run('kubectl get nodes');
    await w.page.click('[data-rail=history]');
    await w.page.click('#historyList .node:has-text("get pods -n shop")');
    await w.sees('#stdout', /web-2/);
    await w.sees('#ranLine', /get pods -n shop.*\d:\d\d/);
    await w.sees('#runStatus', /exit 0/);
    expect(await names()).toEqual(['web-1', 'web-2']);
    expect(w.ran()).toEqual(['get pods -n shop', 'get nodes']);
  });

  it('says so when the output was never kept', async () => {
    await open({ rules: [{ match: '^logs', lines: ['one', 'two'], everyMs: 20 }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.page.click('[data-rail=history]');
    await w.page.click('#historyList .node');
    await w.sees('#nothing', /not kept/);
  });
});
