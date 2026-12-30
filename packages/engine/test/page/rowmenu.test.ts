import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (...rules: Rule[]): Promise<Workbench> => (w = await launch({ rules }));
const run = async (command: string): Promise<void> => {
  await w.type(command);
  await w.send();
  await w.sees('#runStatus', /exit \d/);
};
const menuOf = async (name: string): Promise<string[]> => {
  await w.page.click(`#rows .rowname:text-is("${name}")`);
  return w.page.$$eval('.menu > *', (all) => all.map((n) => (n.tagName === 'HR' ? '-' : n.textContent ?? '')));
};
const pick = (item: string): Promise<void> => w.page.click(`.menu button:text-is("${item}")`);
const line = (): Promise<string> => w.page.inputValue('#literal');
const table = (...rows: string[]): string => `${rows.join('\n')}\n`;
/** What is selected in the command line, which the next key replaces. */
const selected = (): Promise<string> => w.page.$eval('#literal', (n) => { const i = n as HTMLInputElement; return document.activeElement === i ? i.value.slice(i.selectionStart ?? 0, i.selectionEnd ?? 0) : '(not there)'; });

const DEPLOYMENTS = table('NAME   READY   UP-TO-DATE   AVAILABLE   AGE', 'web    2/3     3            2           4d', 'off    0/0     0            0           4d');
const SERVICES = table('NAME   TYPE        CLUSTER-IP   EXTERNAL-IP   PORT(S)          AGE', 'web    ClusterIP   10.0.0.1     <none>        80/TCP,443/TCP   4d');
const service = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'web', namespace: 'shop' }, spec: { selector: { app: 'web', tier: 'front' }, ports: [{ port: 61080 }, { port: 61443 }] } };
const readsService = (spec: object = service.spec): Rule => ({ match: '^get services/web -n shop -o json', stdout: JSON.stringify({ ...service, spec }) });

afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('the menu of a row', PAGE, () => {
  it('has what kubectl can do with that kind of object, in groups', async () => {
    const pods = table('NAME    READY   STATUS             RESTARTS      AGE', 'web-1   1/1     Running            0             4d', 'web-2   0/1     CrashLoopBackOff   3 (2m ago)    4d');
    await open({ match: '^get pods -n shop', stdout: pods }, { match: '^get deploy ', stdout: DEPLOYMENTS }, { match: '^get svc', stdout: SERVICES },
      { match: '^get ds', stdout: table('NAME   DESIRED   CURRENT   READY', 'log    1         1         1') }, { match: '^get cm', stdout: table('NAME   DATA', 'web    1') },
      { match: '^get roles', stdout: table('NAME   AGE', 'web    4d') });
    const shown = async (name: string): Promise<string[]> => { const items = await menuOf(name); await w.page.keyboard.press('Escape'); return items; };
    const look = ['Describe', 'YAML'], map = 'Show on the map';
    const [logs, last] = [['Logs', 'Shell', 'Port forward…'], ['Clean copy', 'Set name as variable…', '-', 'Delete…']];
    const end = ['-', 'Edit', ...last];
    await run('kubectl get pods -n shop');
    expect(await shown('web-1')).toEqual([...look, map, '-', ...logs, ...end]);
    // There are only logs from before a restart when there was one.
    expect(await shown('web-2')).toEqual([...look, map, '-', 'Logs', 'Logs before the restart', 'Shell', 'Port forward…', ...end]);
    await run('kubectl get deploy -n shop');
    expect(await shown('web')).toEqual([...look, 'Its pods', map, '-', ...logs, '-', 'Edit', 'Scale…', 'Restart…', ...last]);
    await run('kubectl get ds -n shop');
    expect(await shown('log')).toEqual([...look, 'Its pods', map, '-', ...logs, '-', 'Edit', 'Restart…', ...last]);
    await run('kubectl get svc -n shop');
    expect(await shown('web')).toEqual([...look, 'Its pods', map, '-', 'Port forward…', ...end]);
    await run('kubectl get cm -n shop');
    expect(await shown('web')).toEqual([...look, map, ...end]);
    await run('kubectl get roles -n shop');
    expect(await shown('web')).toEqual([...look, ...end]);
  });

  it('restarts something, once somebody has said yes to that', async () => {
    await open({ match: '^get deploy ', stdout: DEPLOYMENTS }, { match: '^rollout restart', stdout: 'deployment.apps/web restarted\n' });
    await run('kubectl get deploy -n shop');
    await menuOf('web');
    await pick('Restart…');
    await w.sees('#confirmArgv', /kubectlrolloutrestartdeploy\/web-nshop/);
    expect(w.ran()).toEqual(['get deploy -n shop']);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /web restarted/);
  });

  it('starts a scale from how many there should be now, and a number is all it takes', async () => {
    await open({ match: '^get deploy ', stdout: DEPLOYMENTS }, { match: '^scale', stdout: 'deployment.apps/web scaled\n' });
    await run('kubectl get deploy -n shop');
    await menuOf('web');
    await pick('Scale…');
    await expect.poll(line).toBe('kubectl scale deploy web -n shop --replicas=3');
    await expect.poll(selected).toBe('3');
    await w.page.keyboard.type('5');
    await w.page.keyboard.press('Enter');
    await w.sees('#confirmArgv', /--replicas=5/);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /web scaled/);
    expect(w.ran()).toEqual(['get deploy -n shop', 'scale deploy web -n shop --replicas=5']);
  });

  it('shows the pods of something, wherever that says which those are', async () => {
    await open({ match: '^get svc', stdout: SERVICES }, readsService(), { match: '^get no$', stdout: table('NAME   STATUS   ROLES', 'n1     Ready    <none>') },
      { match: '^get pods -n shop -l', stdout: table('NAME    READY', 'web-9   1/1') }, { match: '^get pods -A --field-selector', stdout: table('NAMESPACE   NAME    READY', 'shop        web-7   1/1') });
    await run('kubectl get svc -n shop');
    await menuOf('web');
    await pick('Its pods');
    await w.sees('#rows', /web-9/);
    expect(await line()).toBe('kubectl get pods -n shop -l app=web,tier=front');
    await run('kubectl get no');
    await menuOf('n1');
    await pick('Its pods');
    await w.sees('#rows', /web-7/);
    expect(await line()).toBe('kubectl get pods -A --field-selector=spec.nodeName=n1');
  });

  it('forwards the ports it has to ports that are free here, and opens them in the browser', async () => {
    await open({ match: '^get svc', stdout: SERVICES }, readsService(),
      { match: '^port-forward', stdout: 'Forwarding from 127.0.0.1:61080 -> 80\nForwarding from [::1]:61080 -> 80\nForwarding from 127.0.0.1:61443 -> 443\n', hang: true });
    await run('kubectl get svc -n shop');
    await menuOf('web');
    await pick('Port forward…');
    await w.sees('#confirmArgv', /port-forwardsvc\/web-nshop\d+:61080\d+:61443/);
    await w.page.click('#confirmRun');
    await w.sees('#stdoutNote', /localhost:61080/);
    expect(await w.page.$$eval('#fKind, #fName, #fNamespace', (all) => all.map((n) => (n as HTMLInputElement).value))).toEqual(['svc', 'web', 'shop']);
    expect(await w.page.$$eval('#stdoutNote button', (all) => all.map((b) => b.textContent))).toEqual(['Open localhost:61080', 'Open localhost:61443']);
    // The browser of whoever runs these tests is not for us to open.
    const asked = w.page.waitForRequest((r) => r.url().endsWith('/open'));
    await w.page.route('**/v1/streams/*/open', (r) => r.fulfill({ status: 503, contentType: 'application/json', body: '{"reason":"no browser here"}' }));
    await w.page.click('#stdoutNote button:text-is("Open localhost:61443")');
    expect((await asked).postDataJSON()).toEqual({ port: 61443 });
    await w.sees('#footSays', /the browser would not open/);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
    // Nothing answers there any more.
    expect(await w.page.isVisible('#stdoutNote')).toBe(false);
  });

  it('leaves the port to whoever asked when the object names none', async () => {
    await open({ match: '^get svc', stdout: SERVICES }, readsService({ selector: { app: 'web' } }));
    await run('kubectl get svc -n shop');
    await menuOf('web');
    await pick('Port forward…');
    await expect.poll(line).toBe('kubectl port-forward svc/web -n shop ');
    await w.sees('#sync', /8080:80/);
    await expect.poll(selected).toBe('');
    expect(w.ran()).toEqual(['get svc -n shop', 'get services/web -n shop -o json']);
  });

  it('says so when something has no pods of its own, or cannot be read', async () => {
    await open({ match: '^get svc', stdout: SERVICES }, readsService({ type: 'ExternalName', ports: [{ port: 61080 }] }));
    await run('kubectl get svc -n shop');
    await menuOf('web');
    await pick('Its pods');
    await w.sees('#footSays', /web does not say which pods are its own/);
    w.rules([{ match: '^get services/web', stderr: 'Error from server (Forbidden): services "web" is forbidden\n', exit: 1 }]);
    await menuOf('web');
    await pick('Port forward…');
    await w.sees('#footSays', /web could not be read/);
    expect(await line()).toBe('kubectl get svc -n shop');
  });

  const STARTS = table('NAME    READY   STATUS     RESTARTS   AGE', 'web-1   0/2     Init:0/1   0          4d');
  const readsPod = (spec: object, status = {}): Rule => ({ match: '^get pods/web-1 -n shop -o json', stdout: JSON.stringify({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web-1', namespace: 'shop' }, spec, status }) });
  const items = (): Promise<(string | null)[]> => w.page.$$eval('.menu button', (all) => all.map((b) => b.textContent));

  it('asks which container the logs or a shell are for when there are more, and says how each is', async () => {
    const [waiting, running] = [{ waiting: { reason: 'PodInitializing' } }, { running: {} }];
    await open({ match: '^get pods -n shop', stdout: STARTS }, { match: '^logs', stdout: 'hello\n' }, { match: '^exec', shell: true }, readsPod(
      { containers: [{ name: 'app' }, { name: 'proxy' }, { name: 'late' }], initContainers: [{ name: 'setup' }] },
      { containerStatuses: [{ name: 'app', state: running }, { name: 'proxy', state: running }, { name: 'late', state: waiting }], initContainerStatuses: [{ name: 'setup', state: { terminated: { exitCode: 0 } } }] },
    ));
    await run('kubectl get pods -n shop');
    await menuOf('web-1');
    await pick('Logs');
    await expect.poll(items).toEqual(['app', 'proxy', 'setup (init, ended)', 'All of them']);
    await pick('setup (init, ended)');
    await w.sees('#stdout', /hello/);
    expect(await line()).toBe('kubectl logs pods/web-1 -n shop -c setup');
    await w.page.click('.reqtab .reqname >> nth=0');
    await menuOf('web-1');
    await pick('Logs');
    await pick('All of them');
    await expect.poll(line).toBe('kubectl logs pods/web-1 -n shop --all-containers --prefix --timestamps');
    await w.page.click('.reqtab .reqname >> nth=0');
    await menuOf('web-1');
    await pick('Shell');
    // Nobody can get into one that isn't running.
    await expect.poll(items).toEqual(['app', 'proxy']);
  });

  it('takes the only one that has something to say, and not the one that waits for it', async () => {
    await open({ match: '^get pods -n shop', stdout: STARTS }, { match: '^logs', stdout: 'hello\n' }, readsPod(
      { containers: [{ name: 'app' }], initContainers: [{ name: 'setup' }] },
      { containerStatuses: [{ name: 'app', state: { waiting: { reason: 'PodInitializing' } } }], initContainerStatuses: [{ name: 'setup', state: { running: {} } }] },
    ));
    await run('kubectl get pods -n shop');
    await menuOf('web-1');
    await pick('Logs');
    await w.sees('#stdout', /hello/);
    expect(await line()).toBe('kubectl logs pods/web-1 -n shop -c setup');
  });

  it('asks nothing when there is only one, or nobody knows', async () => {
    await open({ match: '^get pods -n shop', stdout: STARTS }, { match: '^logs', stdout: 'hello\n' }, readsPod({ containers: [{ name: 'app' }] }));
    await run('kubectl get pods -n shop');
    await menuOf('web-1');
    await pick('Logs');
    await w.sees('#stdout', /hello/);
    expect(await line()).toMatch(/^kubectl logs (pods\/|pods )?web-1 -n shop$/);
  });

  it('goes back to the tab that has this already, and does it again there', async () => {
    await open({ match: '^get pods -n shop', stdout: STARTS }, { match: '^describe', stdout: 'Name: web-1\n' }, { match: '^logs', stdout: 'hello\n', hang: true });
    await run('kubectl get pods -n shop');
    const back = () => w.page.click('.reqtab .reqname >> nth=0');
    const times = (command: RegExp) => w.ran().filter((c) => command.test(c)).length;
    for (const nr of [1, 2]) {
      await menuOf('web-1');
      await pick('Describe');
      await expect.poll(() => times(/^describe/)).toBe(nr);
      await w.sees('#stdout', /Name: web-1/);
      expect(await w.page.locator('.reqtab').count()).toBe(2);
      await back();
    }
    // One that somebody typed something else in is left alone.
    await w.page.click('.reqtab .reqname >> nth=1');
    await w.type('kubectl describe something else');
    await back();
    await menuOf('web-1');
    await pick('Describe');
    await expect.poll(() => w.page.locator('.reqtab').count()).toBe(3);
  });

  it('takes the logs from before a restart, of the container that was restarted', async () => {
    const pods = table('NAME    READY   STATUS             RESTARTS     AGE', 'web-2   1/2     CrashLoopBackOff   3 (2m ago)   4d');
    const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name: 'web-2', namespace: 'shop' }, spec: { containers: [{ name: 'app' }, { name: 'proxy' }] },
      status: { containerStatuses: [{ name: 'app' }, { name: 'proxy', lastState: { terminated: { exitCode: 1, finishedAt: '2026-01-01T10:00:00Z' } } }] } };
    await open({ match: '^get pods -n shop$', stdout: pods }, { match: '^get pods/web-2 -n shop -o json', stdout: JSON.stringify(pod) }, { match: '^logs', stdout: 'cannot listen on :80\n' });
    await run('kubectl get pods -n shop');
    await menuOf('web-2');
    await pick('Logs before the restart');
    await w.sees('#stdout', /cannot listen on :80/);
    expect(await line()).toBe('kubectl logs pods/web-2 -n shop --previous -c proxy');
  });
});
