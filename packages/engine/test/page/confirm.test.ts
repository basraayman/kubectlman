import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('confirming a command that changes something', PAGE, () => {
  it('names the namespace in the command, not the one the context defaults to', async () => {
    await open({ contexts: [{ name: 'dev', namespace: 'default' }] });
    await w.type('kubectl delete pod nginx -n kube-system');
    await w.send();
    await w.sees('#confirmWhere', /dev/);
    await w.sees('#confirmWhere', /kube-system/);
    expect(await w.page.textContent('#confirmWhere')).not.toMatch(/default/);
  });

  it('says so when it is every namespace', async () => {
    await open();
    await w.type('kubectl delete pods --all -A');
    await w.send();
    await w.sees('#confirmWhere', /every namespace/i);
  });

  it('says where a command that names none will land', async () => {
    await open({ contexts: [{ name: 'dev', namespace: 'shop' }] });
    await w.type('kubectl delete pod nginx');
    await w.send();
    await w.sees('#confirmWhere', /shop.*names none/i);
  });

  it('asks in words, with nothing about how the approval is computed', async () => {
    await open();
    await w.type('kubectl delete pod nginx');
    await w.send();
    await w.sees('#confirmDialog', /nginx/);
    expect(await w.page.textContent('#confirmDialog')).not.toMatch(/HMAC|argv|froze/);
  });

  it('runs it on Run, and does not on Cancel', async () => {
    await open({ rules: [{ match: '^delete pod nginx', stdout: 'pod "nginx" deleted\n' }] });
    await w.type('kubectl delete pod nginx');
    await w.send();
    await w.page.click('#confirmCancel');
    await w.sees('#runStatus', /not run/);
    expect(w.ran()).toEqual([]);
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /deleted/);
    expect(w.ran()).toEqual(['delete pod nginx']);
  });

  /** Other programs write to a kubeconfig: a new test cluster gets the name of the last one. */
  it('asks again when the cluster has another address by the time somebody says yes', async () => {
    await open({ contexts: [{ name: 'dev', server: 'https://one.invalid' }], rules: [{ match: '^delete pod nginx', stdout: 'pod "nginx" deleted\n' }] });
    await w.type('kubectl delete pod nginx');
    await w.send();
    await w.sees('#confirmWhere', /one\.invalid/);
    const file = path.join(w.dir, 'kubeconfig');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('one.invalid', 'two.invalid'));
    await w.page.click('#confirmRun');
    await w.sees('#confirmWhere', /two\.invalid/);
    await w.page.waitForSelector('#confirmDialog[open]');
    expect(w.ran()).toEqual([]);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /deleted/);
    expect(w.ran()).toEqual(['delete pod nginx']);
  });

  /** Hold the first answer from this address until `go`, and keep what was sent there. */
  const slowly = async (address: string) => {
    const sent: Record<string, unknown>[] = [];
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    await w.page.route(address, async (r) => {
      sent.push(r.request().postDataJSON() as Record<string, unknown>);
      if (sent.length === 1) await held;
      await r.continue();
    });
    return { sent, go };
  };
  const TWO: LaunchOptions = { contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'dev' };

  it.each([
    ['a command', 'kubectl delete pod nginx', '**/v1/run', '^delete pod nginx'],
    ['one that keeps running', 'kubectl port-forward pod/nginx 8080:80', '**/v1/stream', '^port-forward pod/nginx'],
  ])('runs what the question was about, and there, whatever is on the screen by then: %s', async (_, command, address, match) => {
    await open({ ...TWO, rules: [{ match, stdout: 'it ran\n' }] });
    const { sent, go } = await slowly(address);
    await w.type(command);
    await w.send();
    await expect.poll(() => sent.length).toBe(1);
    await w.page.selectOption('#targetPick', { label: 'prod · default' });
    await w.type('kubectl delete pod another');
    go();
    await w.sees('#confirmArgv', /nginx/);
    await w.sees('#confirmWhere', /dev/);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /it ran/);
    expect([w.ran(), sent.map((b) => [b.text, b.targetId])]).toEqual([[command.replace('kubectl ', '')], [[command, 'dev'], [command, 'dev']]]);
    expect(await w.page.textContent('#ranLine')).toContain(`${command} on dev`);
  });

  it('applies the manifest that the question was about, and not what was typed after it', async () => {
    await open({ ...TWO, rules: [{ match: '^apply', stdout: 'configmap/first created\n' }] });
    await w.page.click('.tab[data-tab="editor"]');
    await w.page.waitForSelector('#editorHost .view-lines');
    const write = (name: string) => w.page.evaluate((text) => { (window as any).monaco.editor.getEditors()[0].getModel().setValue(text); }, `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n`);
    await write('first');
    const { sent, go } = await slowly('**/manifest/apply');
    await w.page.click('#applyManifest');
    await expect.poll(() => sent.length).toBe(1);
    await write('second');
    go();
    await w.sees('#confirmWhere', /ConfigMap first/);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /first created/);
    expect(sent.map((b) => /name: (\w+)/.exec(String(b.text))![1])).toEqual(['first', 'first']);
  });

  it('says in its title what kind of thing is about to happen', async () => {
    await open({ rules: [] });
    for (const [command, title, button] of [
      ['kubectl delete pod web-1', 'Delete this?', 'Delete'],
      ['kubectl rollout restart deploy/web', 'Run this command?', 'Run it'],
      ['kubectl get secret db -o yaml', 'Show this?', 'Show it'],
    ] as const) {
      const red = command.includes('delete');
      await w.type(command);
      await w.send();
      await w.page.waitForSelector('#confirmDialog[open]');
      expect([command, await w.page.textContent('#confirmTitle'), await w.page.textContent('#confirmRun')]).toEqual([command, title, button]);
      expect([command, await w.page.$eval('#confirmRun', (b) => b.classList.contains('danger'))]).toEqual([command, red]);
      await w.page.click('#confirmCancel');
    }
  });

  it('breaks a line between words, and only a very long word inside', async () => {
    await open({ contexts: [{ name: 'dev', server: 'https://api.a-cluster-with-a-rather-long-name.example.invalid:6443' }] });
    await w.type('kubectl delete pod web-1');
    await w.send();
    await w.page.waitForSelector('#confirmDialog[open]');
    expect(await w.page.$eval('#confirmWhere .v', (v) => [getComputedStyle(v).wordBreak, getComputedStyle(v).overflowWrap])).toEqual(['normal', 'anywhere']);
  });
});
