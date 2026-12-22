import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('confirming a command that changes something', { timeout: 30_000 }, () => {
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
});
