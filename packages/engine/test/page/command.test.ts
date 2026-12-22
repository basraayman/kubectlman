import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('the command bar', PAGE, () => {
  it('asks for a value it does not have, and puts the cursor there', async () => {
    await open();
    await w.type('kubectl get pods -n {{ns}}');
    await w.send();
    await w.sees('#runStatus', /fill in \{\{ns\}\}/);
    expect(await w.page.evaluate(() => (document.activeElement as HTMLElement).dataset.name)).toBe('ns');
    expect(w.ran()).toEqual([]);
    await w.page.keyboard.type('shop');
    await w.send();
    await w.sees('#stdout', /web-1/);
    expect(w.ran()).toEqual(['get pods -n shop']);
  });

  it('describes the resource that was typed, not the last one that was picked', async () => {
    await open();
    await w.type('kubectl get nodes');
    await w.sees('#caps', /^\s*Node\s/);
    await w.type('kubectl delete pod web');
    await w.sees('#caps', /^\s*Pod\s/);
    await w.type('kubectl api-resources');
    await expect.poll(() => w.page.isVisible('#caps')).toBe(false);
  });

  it('builds a logs command that kubectl understands, and says what is missing until then', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.sees('#fVerb', /logs/);
    await w.page.selectOption('#fVerb', 'logs');
    await expect.poll(() => w.page.inputValue('#literal')).toBe('kubectl logs');
    await w.sees('#syncText', /needs.*name/);
    expect(await w.page.inputValue('#fKind')).toBe('pods');
    await w.page.fill('#fName', 'web-1');
    await expect.poll(() => w.page.inputValue('#literal')).toBe('kubectl logs pods/web-1');
    await w.sees('#syncText', /^\s*$/);
  });

  const offered = (): Promise<string[]> => w.page.$$eval('#fVerb option', (os) => os.filter((o) => !(o as HTMLOptionElement).disabled).map((o) => (o as HTMLOptionElement).value));
  const line = (): Promise<string> => w.page.inputValue('#literal');

  it('offers every command in a new tab, before there is a resource', async () => {
    await open();
    await w.page.click('#newTab');
    await expect.poll(offered).toEqual(expect.arrayContaining(['get', 'logs', 'edit', 'scale', 'rollout restart', 'apply', 'create', 'drain', 'cp']));
    await w.page.selectOption('#fVerb', 'scale');
    await expect.poll(line).toBe('kubectl scale');
    await w.sees('#syncText', /needs a resource/);
    await w.page.fill('#fKind', 'deployments');
    await w.page.fill('#fName', 'web');
    await expect.poll(line).toBe('kubectl scale deployments web');
    await w.sees('#syncText', /--replicas=3/);
  });

  it('starts a command that has no fields, with an example of it', async () => {
    await open();
    await w.page.click('#newTab');
    await expect.poll(offered).toContain('drain');
    await w.page.selectOption('#fVerb', 'drain');
    await expect.poll(line).toBe('kubectl drain ');
    expect(await w.page.evaluate(() => document.activeElement?.id)).toBe('literal');
    await w.sees('#syncText', /kubectl drain \S+ --ignore-daemonsets/);
    await w.page.keyboard.type('node-1');
    await expect.poll(() => w.page.isVisible('#fKind')).toBe(false);
    // And back again, from the same place.
    await w.page.selectOption('#fVerb', 'get');
    await expect.poll(line).toBe('kubectl get');
    expect(await w.page.isVisible('#fKind')).toBe(true);
  });

  it('shows the command that is on the line, also when the fields cannot hold it', async () => {
    await open();
    await w.type('kubectl top pods');
    await w.type('kubectl exec -it web-1 -- sh');
    await expect.poll(() => w.page.inputValue('#fVerb')).toBe('exec');
    await w.type('kubectl taint nodes n1 a=b:NoSchedule');
    await expect.poll(() => w.page.inputValue('#fVerb')).toBe('taint');
    await w.sees('#syncText', /^\s*$/);
    await w.type('kubectl rollout restart deployment/web');
    await expect.poll(() => w.page.inputValue('#fVerb')).toBe('rollout restart');
    expect([await w.page.inputValue('#fKind'), await w.page.inputValue('#fName')]).toEqual(['deployment', 'web']);
  });

  it('offers what kubectl takes on the resource that is filled in', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.sees('#caps', /^\s*Pod\s/);
    await expect.poll(offered).toEqual(expect.arrayContaining(['top', 'expose', 'edit', 'attach', 'cp']));
    expect(await offered()).not.toContain('rollout restart');
    await w.type('kubectl get deployments');
    await w.sees('#caps', /^\s*Deployment\s/);
    await expect.poll(offered).toEqual(expect.arrayContaining(['rollout restart', 'rollout undo', 'autoscale']));
    expect(await offered()).not.toContain('top');
  });

  it('says something about discovery once', async () => {
    await open({ rules: [{ match: '^get --raw /apis$', stderr: 'nope', exit: 1 }] });
    const notes = (): Promise<number> => w.page.$$eval('.notes .note', (n) => n.filter((x) => /discovery/.test(x.textContent ?? '')).length);
    await w.type('kubectl get pods');
    await expect.poll(notes).toBeGreaterThan(0);
    const first = await notes();
    for (const kind of ['nodes', 'services', 'secrets']) {
      const answered = w.page.waitForResponse((r) => r.url().includes('/capabilities'));
      await w.type(`kubectl get ${kind}`);
      await answered;
    }
    await w.page.waitForTimeout(100);
    expect(await notes()).toBe(first);
  });
});
