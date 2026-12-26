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
