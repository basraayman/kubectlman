import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const ARN = (name: string, region = 'eu-west-1'): string => `arn:aws:eks:${region}:111122223333:cluster/${name}`;
const picked = (): Promise<string> => w.page.$eval('#targetPick', (s) => (s as HTMLSelectElement).value);

describe.skipIf(!can)('the namespaces of a cluster', PAGE, () => {
  it('go into the tree, and leave the result on screen alone', async () => {
    w = await launch();
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.page.click('.nsread');
    await w.sees('#tree', /kube-system/);
    expect(await w.page.textContent('#ranLine')).toMatch(/get pods/);
  });

  it('can be folded away, and stay so while the list is made again', async () => {
    w = await launch({ contexts: [{ name: 'dev', namespace: 'shop' }, { name: 'prod', namespace: 'live' }], current: 'dev' });
    const seen = () => w.page.$$eval('#tree .child', (all) => all.filter((n) => n.checkVisibility()).map((n) => n.querySelector('span')!.textContent));
    await expect.poll(seen).toEqual(['shop', 'live']);
    await w.page.click('#tree .fold >> nth=0');
    expect(await seen()).toEqual(['live']);
    expect(await w.page.$$eval('#tree .fold', (all) => all.map((n) => [n.getAttribute('aria-expanded'), n.getAttribute('aria-label')]))).toEqual([['false', 'Namespaces of dev'], ['true', 'Namespaces of prod']]);
    // Which cluster you use has nothing to do with it.
    await w.page.click('#tree .ctx >> nth=1');
    expect(await seen()).toEqual(['live']);
    // Reading them is asking to see them.
    await w.page.click('.nsread >> nth=0');
    await expect.poll(seen).toContain('kube-system');
  });

  it('can be asked for from the keyboard, and say that they are being read', async () => {
    w = await launch({ rules: [{ match: '^get ns -o name', stdout: 'namespace/shop\n', delayMs: 1200 }] });
    await w.page.focus('.nsread');
    await w.page.keyboard.press('Enter');
    await expect.poll(() => w.page.getAttribute('.nsread', 'aria-busy')).toBe('true');
    await w.sees('#tree', /shop/);
    await expect.poll(() => w.page.getAttribute('.nsread', 'aria-busy')).toBe('false');
    expect(await w.page.evaluate(() => document.activeElement?.className)).toContain('nsread');
  });

  it('say why there are none', async () => {
    const no = 'Error from server (Forbidden): namespaces is forbidden: User "ada" cannot list resource "namespaces" in API group "" at the cluster scope\n';
    w = await launch({ rules: [{ match: '^get ns -o name', stderr: no, exit: 1 }] });
    await w.page.click('.nsread');
    await w.sees('#footSays', /^the namespaces of dev could not be listed — your account may not list the namespaces/);
  });

  it('give what kubectl says in the end, without the log lines before it', async () => {
    const log = 'E1226 13:25:06.196049     396 memcache.go:265] "Unhandled Error" err="couldn\'t get current server API group list"\n';
    w = await launch({ rules: [{ match: '^get ns -o name', stderr: `${log}${log}Unable to connect to the server: net/http: TLS handshake timeout\n`, exit: 1 }] });
    await w.page.click('.nsread');
    await w.sees('#footSays', /— Unable to connect to the server: net\/http: TLS handshake timeout$/);
  });

  it('leave it to the message about the sign-in when that is what is missing', async () => {
    w = await launch({ contexts: [{ name: 'my-eks', exec: 'aws-stub' }], rules: [{ match: '^get ns -o name', stderr: 'plugin not allowed\n', exit: 1 }] });
    await w.sees('#signIn', /aws-stub/);
    await w.page.click('.nsread');
    await w.asked('get ns -o name');
    await expect.poll(() => w.page.getAttribute('.nsread', 'aria-busy')).toBe('false');
    expect(await w.page.isVisible('#footSays')).toBe(false);
  });
});

describe.skipIf(!can)('the namespace that is marked in the tree', PAGE, () => {
  it('is the one the command is about, whatever the command is', async () => {
    w = await launch({ rules: [{ match: '^get ns -o name', stdout: 'namespace/default\nnamespace/kube-system\nnamespace/shop\n' }] });
    await w.page.click('.nsread');
    await w.sees('#tree', /shop/);
    const marked = (): Promise<(string | null)[]> => w.page.$$eval('#tree .child.on', (all) => all.map((n) => n.firstChild!.textContent));
    for (const [command, names] of [
      ['kubectl get pods -n shop', ['shop']], ['kubectl get pods', ['default']], ['helm list -n shop', ['shop']],
      ['kubectl logs web -n kube-system', ['kube-system']], ['kubectl get pods -A', []], ['helm list', ['default']],
      ['kubectl apply -f -', []], ['kubectl get pods -n kube-system', ['kube-system']], ['kubectl get pods -n {{where}}', []],
    ] as const) {
      await w.type(command);
      await expect.poll(async () => [command, ...await marked()]).toEqual([command, ...names]);
    }
    await w.page.fill('#fNamespace', 'shop');
    await expect.poll(marked).toEqual(['shop']);
    await w.page.click('#tree .child:has-text("default")');
    await expect.poll(marked).toEqual(['default']);
    await expect.poll(() => w.page.inputValue('#literal')).toBe('kubectl get pods -n default');
  });
});

describe.skipIf(!can)('which cluster a command goes to', PAGE, () => {
  it('starts on the context kubectl would use, not on the first in the file', async () => {
    await open({ contexts: [{ name: 'production' }, { name: 'dev' }], current: 'dev' });
    expect(await picked()).toBe('dev');
  });

  it('comes back to the cluster picked last time', async () => {
    await open({ contexts: [{ name: 'production' }, { name: 'dev' }, { name: 'test' }], current: 'dev' });
    const saved = w.page.waitForResponse((r) => r.url().endsWith('/v1/prefs') && r.request().method() === 'PUT');
    await w.page.selectOption('#targetPick', 'test');
    await saved;
    await w.reload();
    expect(await picked()).toBe('test');
  });

  it('is also the one whose resources are offered, when the one before it answers later', async () => {
    await open({ contexts: [{ name: 'slow' }, { name: 'quick' }], current: 'slow' });
    await w.quiet();
    let asked = 0;
    await w.page.route('**/capabilities', async (r) => {
      const late = ++asked === 1;
      const response = await r.fetch();
      const json = await response.json();
      if (late) {
        json.types = json.types.filter((t: { name: string }) => t.name === 'nodes');
        await new Promise((go) => { setTimeout(go, 1500); });
      }
      await r.fulfill({ response, json });
    });
    await w.type('kubectl get pods -n shop');
    await expect.poll(() => asked).toBe(1);
    await w.page.selectOption('#targetPick', 'quick');
    await w.quiet();
    expect(await w.page.$$eval('#kinds option', (all) => all.map((o) => (o as HTMLOptionElement).value))).toContain('pods');
    await w.sees('#caps', /^\s*Pod\s/);
  });

  it('picks nothing when several are on offer and none is current, and says so on Send', async () => {
    await open({ contexts: [{ name: 'production' }, { name: 'dev' }] });
    expect(await picked()).toBe('');
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /pick a cluster/i);
    expect(w.ran()).toEqual([]);
  });

  it('are not asked for the objects that were ticked on one that is gone', async () => {
    await open({
      contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'prod',
      rules: [{ match: '^get .*configmaps -n .*-o name', stdout: 'configmap/one\nconfigmap/two\n' }],
    });
    await w.page.click('[data-rail=cluster]');
    await w.page.click('#clusterTypes >> text=configmaps');
    await w.sees('#clusterTypes', /two/);
    await w.page.click('#selectAllBtn');
    await w.sees('#ingestCount', /2/);
    const file = path.join(w.dir, 'kubeconfig');
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as { contexts: { name: string }[] };
    fs.writeFileSync(file, JSON.stringify({ ...config, 'current-context': 'dev', contexts: config.contexts.filter((c) => c.name === 'dev') }));
    await w.page.click('#refreshTargets');
    await w.sees('#ingestCount', /0/);
  });

  it('uses the only one there is', async () => {
    await open({ contexts: [{ name: 'dev' }] });
    expect(await picked()).toBe('dev');
  });

  it('is in the list, or the Log says why it cannot be used', async () => {
    await open({ contexts: [{ name: 'dev' }, { name: 'odd', exec: './helper' }] });
    await w.sees('#tree', /dev/);
    expect(await w.page.textContent('#tree')).not.toMatch(/odd|helper/);
    expect(await w.page.isVisible('#footSays')).toBe(false);
    await w.page.click('#footLog');
    await w.sees('#log', /odd is not in the list of clusters.*"\.\/helper" is a relative path/s);
  });

  it('says what is wrong with a kubeconfig, also where the clusters should be', async () => {
    await open({ contexts: [{ name: 'dev' }] });
    fs.writeFileSync(path.join(w.dir, 'kubeconfig'), 'contexts: [oops');
    for (let i = 0; i < 2; i++) {
      const read = w.page.waitForResponse('**/v1/targets');
      await w.page.click('#refreshTargets');
      await read;
    }
    await w.sees('#tree', /No clusters yet\..*kubeconfig — /s);
    await w.sees('#footSays', /kubeconfig could not be used — /);
    // It is no news the second time.
    expect(await w.page.textContent('#logUnseen')).toBe('1');
  });

  it('does not say there are no clusters while it is still looking', async () => {
    await open({ contexts: [{ name: 'dev' }] });
    let answer = (): void => {};
    const asked = new Promise<void>((ok) => { answer = ok; });
    await w.page.route('**/v1/targets', async (r) => { await asked; await r.continue(); });
    const read = w.page.waitForResponse('**/v1/command');
    await w.page.reload();
    await read;
    await w.page.waitForFunction(() => document.getElementById('sync')?.dataset.state === 'ok');
    expect(await w.page.textContent('#tree')).toBe('');
    answer();
    await w.sees('#tree', /dev/);
  });

  it('calls an EKS cluster by its name, with the ARN one hover away', async () => {
    await open({ contexts: [{ name: ARN('payments') }, { name: ARN('search') }], current: ARN('payments') });
    const options = await w.page.$$eval('#targetPick option', (os) => os.map((o) => o.textContent));
    expect(options.join('|')).toMatch(/payments.*\|.*search/);
    expect(options.join('|')).not.toContain('arn:aws');
    const tree = await w.page.textContent('#tree');
    expect(tree).toContain('payments');
    expect(tree).not.toContain('arn:aws');
    expect(await w.page.$$eval('#tree [title]', (ns) => ns.map((n) => n.getAttribute('title')).join(' '))).toContain(ARN('payments'));
  });
});
