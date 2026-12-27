import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts: LaunchOptions = {}): Promise<Workbench> => (w = await launch({ helm: true, ...opts }));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

/** As Helm prints it: every column filled up with spaces, and then a tab. */
const LIST = [
  'NAME\tNAMESPACE\tREVISION\tUPDATED                             \tSTATUS        \tCHART     \tAPP VERSION',
  'web \tshop     \t3       \t2026-12-26 08:00:00.12 +0100 CET    \tdeployed      \tshop-0.1.0\t1.29       ',
  'db  \tdata     \t1       \t2026-12-26 08:00:00.12 +0100 CET    \tfailed        \tpg-2.0.0  \t16         ',
  '',
].join('\n');
const HISTORY = [
  'REVISION\tUPDATED                 \tSTATUS    \tCHART     \tAPP VERSION\tDESCRIPTION     ',
  '1       \tSat Dec 26 08:00:00 2026\tsuperseded\tshop-0.1.0\t1.28       \tInstall complete',
  '2       \tSat Dec 26 08:10:00 2026\tdeployed  \tshop-0.1.0\t1.29       \tUpgrade complete',
  '',
].join('\n');
const DIFF = ['diff -u -N /tmp/LIVE-1/apps.v1.Deployment.shop.web /tmp/MERGED-2/apps.v1.Deployment.shop.web', '--- /tmp/LIVE-1/apps.v1.Deployment.shop.web\t2026-12-26 08:00:00',
  '+++ /tmp/MERGED-2/apps.v1.Deployment.shop.web\t2026-12-26 08:00:00', '@@ -7,1 +7,1 @@', '-  image: nginx:1.28', '+  image: nginx:1.29', ''].join('\n');
const manifest = (image: string, more = ''): string =>
  `---\n# Source: shop/templates/web.yaml\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  image: nginx:${image}\n${more}`;

const literal = (): Promise<string> => w.page.inputValue('#literal');
const reads = async (text: string): Promise<void> => {
  await w.page.waitForFunction((t) => (document.getElementById('literal') as HTMLTextAreaElement).value === t, text)
    .catch(async () => { expect(await literal()).toBe(text); });
};
const pick = (row: string, item: string): Promise<void> => w.page.click(`#rows .rowname:text-is("${row}")`).then(() => w.page.click(`[role="menuitem"]:has-text("${item}")`));

describe.skipIf(!can)('Helm on the page', PAGE, () => {
  it('has fields for a release and a chart, and gives them back to kubectl', async () => {
    await open();
    await w.type('kubectl get pods web-1 -n kube-system');
    await w.page.selectOption('#fVerb', 'helm upgrade');
    await reads('helm upgrade -n kube-system');
    await w.sees('#syncText', /needs the name of a release/);
    expect(await w.page.getAttribute('#fName', 'placeholder')).toBe('release');
    expect(await w.page.getAttribute('#fKind', 'placeholder')).toBe('chart');
    // In the order Helm takes them.
    expect(await w.page.$$eval('#fieldsRow input', (all) => all.map((i) => i.id).slice(0, 2))).toEqual(['fName', 'fKind']);
    await w.page.fill('#fName', 'web');
    await w.page.fill('#fKind', 'bitnami/nginx');
    await reads('helm upgrade web bitnami/nginx -n kube-system');
    await w.page.selectOption('#fVerb', 'helm history');
    await reads('helm history web -n kube-system');
    expect(await w.page.isVisible('#fKind')).toBe(false);
    await w.page.selectOption('#fVerb', 'get');
    await reads('kubectl get -n kube-system');
    expect(await w.page.getAttribute('#fKind', 'placeholder')).toBe('resource');
    expect(await w.page.$$eval('#fieldsRow input', (all) => all.map((i) => i.id).slice(0, 2))).toEqual(['fKind', 'fName']);
  });

  it('reads a typed one into the fields, and says nothing about resources', async () => {
    await open();
    await w.type('helm rollback web 2 -n shop');
    await w.page.waitForFunction(() => (document.getElementById('fKind') as HTMLInputElement).value === '2');
    expect(await w.page.$$eval('#fVerb, #fName, #fNamespace', (all) => all.map((f) => (f as HTMLInputElement).value))).toEqual(['helm rollback', 'web', 'shop']);
    await w.page.waitForTimeout(400); // longer than the question to the cluster waits
    expect(await w.page.isVisible('#caps')).toBe(false);
    await w.page.selectOption('#fVerb', 'helm repo add');
    await reads('helm repo add ');
  });

  it('makes the name of a release a variable for the next command', async () => {
    await open({ rules: [{ match: '^helm list', stdout: LIST }, { match: '^helm history', stdout: HISTORY }] });
    await w.type('helm list -A');
    await w.send();
    await pick('web', 'Set name as variable…');
    await w.page.click('#keepOk');
    await w.type('helm history {{release}} -n shop');
    await w.send();
    await w.asked('helm history web -n shop');
  });

  it('lists the releases of a cluster, and what can be done with each', async () => {
    await open({ rules: [
      { match: '^helm list', stdout: LIST }, { match: '^helm history', stdout: HISTORY }, { match: '^helm status', stdout: 'STATUS: deployed\n' },
    ] });
    await w.page.click('[data-rail="cluster"]');
    await w.page.click('#clusterTypes >> text=Helm releases');
    await w.sees('#rows', /shop-0\.1\.0/);
    expect(w.ran()).toContain('helm list --all-namespaces');
    expect(await w.page.$$eval('#rows th', (all) => all.map((t) => t.textContent))).toEqual(['NAME', 'NAMESPACE', 'REVISION', 'UPDATED', 'STATUS', 'CHART', 'APP VERSION']);
    expect(await w.page.$$eval('#rows td.bad', (all) => all.map((t) => t.textContent))).toEqual(['failed']);
    await pick('db', 'Status');
    await w.asked('helm status db -n data');
    await w.sees('#stdout', /STATUS: deployed/);
    await w.type('helm list -n shop');
    await w.send();
    await w.sees('#rows', /shop-0\.1\.0/);
    await pick('web', 'History');
    await w.sees('#rows', /Upgrade complete/);
    expect(w.ran().at(-1)).toBe('helm history web -n shop');
    await pick('1', 'Roll back to this');
    await w.sees('#confirmTitle', /Roll this release back\?/);
    await w.sees('#confirmArgv', /^helm rollback web 1 -n shop$/);
    expect(await w.page.textContent('#confirmRun')).toBe('Roll back');
  });

  it('starts an upgrade without sending it, and compares a release with the cluster', async () => {
    await open({ rules: [{ match: '^helm list', stdout: LIST }, { match: '^helm get manifest', stdout: manifest('1.29') }, { match: '^diff', stdout: DIFF, exit: 1 }] });
    await w.type('helm list -A');
    await w.send();
    await pick('web', 'Upgrade');
    await reads('helm upgrade web -n shop');
    await w.sees('#syncText', /needs a chart/);
    expect(await w.page.evaluate(() => document.activeElement?.id)).toBe('fKind');
    await w.type('helm list -A');
    await w.send();
    await pick('web', 'Compare with the cluster');
    await reads('helm get manifest web -n shop | kubectl diff -n shop -f -');
    await w.sees('#stdout', /nginx:1\.28/);
    expect(w.ran().slice(-2).sort()).toEqual(['diff -n shop -f -', 'helm get manifest web -n shop']);
  });

  it('shows what an upgrade would change before it is approved', async () => {
    const after = manifest('1.30', '---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: db\nstringData:\n  pw: hunter2\n');
    await open({ rules: [
      { match: '^helm get manifest', stdout: manifest('1.29', '---\napiVersion: v1\nkind: Service\nmetadata:\n  name: old\n') },
      { match: '^helm upgrade .*--dry-run', stdout: JSON.stringify({ manifest: after, hooks: [{ manifest: 'kind: Job\nmetadata:\n  name: migrate\n  annotations: {helm.sh/hook: pre-upgrade}\n' }] }) }, { match: '^helm upgrade', stdout: 'Release "web" has been upgraded.\n' },
    ] });
    await w.type('helm upgrade web x/y -n {{ns}} --set a=2');
    await w.page.fill('#varsRow input', 'shop');
    await w.send();
    await w.sees('#confirmTitle', /Upgrade this release\?/);
    expect(await w.page.getAttribute('#confirmRun', 'class')).toBe('send');
    await w.page.click('#confirmPreview');
    await w.sees('#previewList', /changes.*Deployment web.*adds.*Secret db.*removes.*Service old.*runs.*Job migrate/is);
    await w.sees('#previewHost', /nginx:1\.30/);
    await w.sees('#previewHost', /\(hidden\)/);
    expect(await w.page.textContent('#confirmDialog')).not.toMatch(/hunter2/);
    expect(w.ran().some((c) => c.startsWith('helm upgrade') && !c.includes('--dry-run'))).toBe(false);
    const box = (await w.page.locator('#confirmDialog').boundingBox())!;
    expect([box.y >= 0, box.y + box.height <= 820]).toEqual([true, true]);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /has been upgraded/);
    expect(w.ran().at(-1)).toBe('helm upgrade web x/y -n shop --set a=2');
    // The next question starts without it.
    await w.type('helm uninstall web -n shop');
    await w.send();
    await w.sees('#confirmTitle', /Uninstall this release\?/);
    expect([await w.page.isVisible('#previewPart'), await w.page.getAttribute('#confirmRun', 'class')]).toEqual([false, 'danger']);
    await w.page.click('#confirmCancel');
    await w.type('kubectl delete pod web-1');
    await w.send();
    await w.sees('#confirmTitle', /Delete this\?/);
    expect(await w.page.isVisible('#confirmPreview')).toBe(false);
  });

  it('shows what a first install brings, without a comparison to nothing', async () => {
    await open({ rules: [{ match: '^helm install', stdout: JSON.stringify({ manifest: manifest('1.30') }) }] });
    await w.type('helm install web x/y');
    await w.send();
    await w.page.click('#confirmPreview');
    await w.sees('#previewList', /adds.*Deployment web/s);
    await w.sees('#previewHost', /nginx:1\.30/);
    expect(await w.page.$$eval('#previewHost .line-insert, #previewHost .line-delete', (all) => all.length)).toBe(0);
  });

  it('is told to stop, and the page says who stopped', async () => {
    await open({ rules: [{ match: '^helm uninstall', stdout: 'busy\n', hang: true }] });
    await w.type('helm uninstall web');
    await w.send();
    await w.page.click('#confirmRun');
    await w.asked('helm uninstall web');
    await w.page.click('#stopFollow');
    await w.sees('#stdoutNote', /not undone — Helm is gone/);
  });

  it('says in the dialog why there is nothing to show', async () => {
    await open({ rules: [{ match: '^helm get manifest', stdout: manifest('1.29') }, { match: '^helm upgrade', stderr: 'Error: chart "x/y" not found\n', exit: 1 }] });
    await w.type('helm upgrade web x/y');
    await w.send();
    await w.page.click('#confirmPreview');
    await w.sees('#previewList', /chart "x\/y" not found/);
    expect(await w.page.isVisible('#previewHost')).toBe(false);
  });

  it('is offered for download when it is not here, and goes on from there', async () => {
    await open({ helm: false });
    const asked: string[] = [];
    await w.page.route('**/v1/helm/install', async (route) => {
      asked.push(route.request().method());
      await route.fulfill({ json: { installed: { version: 'v4.3.3', path: '/x/helm', signature: 'unavailable' } } });
    });
    await w.type('helm list -A');
    await w.send();
    await w.sees('#stdoutNote', /^Helm is not here yet — the app can get it from get\.helm\.sh/);
    expect(asked).toEqual([]);
    const again = w.page.waitForResponse((r) => r.url().endsWith('/v1/run'));
    await w.page.click('#stdoutNote button:has-text("Download Helm")');
    expect((await again).status()).toBe(503); // nothing was really downloaded
    expect(asked).toEqual(['POST']);
  });

  it('is in the preferences: which one is here, and a way to get and remove it', async () => {
    await open();
    await w.page.click('#openPrefs');
    await w.page.waitForSelector('#prefHelm .prow');
    expect(await w.page.$eval('#prefHelm', (e) => e.getBoundingClientRect().bottom < e.closest('dialog')!.getBoundingClientRect().bottom)).toBe(true);
    await w.sees('#prefHelm', /v4\.3\.3/);
    await w.page.click('#prefHelm button:has-text("Remove")');
    await w.sees('#prefHelm', /Not here yet/);
    expect(await w.page.isVisible('#prefHelm button:has-text("Download")')).toBe(true);
  });

  it('takes its values from the Editor, which does not read them as a manifest', async () => {
    await open({ rules: [{ match: '^helm template', stdout: manifest('1.29') }] });
    await w.type('helm template web x/y -f -');
    await w.page.click('[data-tab="editor"]');
    await w.page.click('#editorHost .view-lines');
    await w.page.keyboard.press('ControlOrMeta+A');
    await w.page.keyboard.type('replicas: 2');
    await w.sees('#editorTitle', /Values/);
    await w.page.waitForTimeout(500); // longer than the check waits
    expect(await w.page.$$eval('#applyManifest, #dryRun, #enhance', (all) => all.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => e.id))).toEqual([]);
    expect(await w.page.textContent('#problemCount')).toBe('');
    const sent = w.page.waitForRequest((r) => r.url().endsWith('/v1/run'));
    await w.send();
    expect((await sent).postDataJSON().manifest).toBe('replicas: 2');
    await w.sees('#viewer', /nginx/);
    await w.type('kubectl apply -f -');
    await w.page.click('[data-tab="editor"]');
    await w.sees('#editorTitle', /Manifest/);
    expect(await w.page.isVisible('#applyManifest')).toBe(true);
  });
});
