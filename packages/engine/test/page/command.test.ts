import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('the command bar', { timeout: 30_000 }, () => {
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
    await w.sees('#caps', /^\s*Node /);
    await w.type('kubectl delete pod web');
    await w.sees('#caps', /^\s*Pod /);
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
    await w.sees('#syncText', /in sync/);
  });

  it('does not offer to build a command the fields cannot hold', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.sees('#fVerb', /apply/);
    const off = await w.page.$$eval('#fVerb option', (os) => os.filter((o) => (o as HTMLOptionElement).disabled).map((o) => (o as HTMLOptionElement).value));
    expect(off).toEqual(expect.arrayContaining(['apply', 'create', 'replace', 'diff', 'set', 'cp', 'attach']));
    expect(off).not.toContain('delete');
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
