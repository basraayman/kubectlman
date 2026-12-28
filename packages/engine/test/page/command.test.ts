import fs from 'node:fs';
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

  /** The first question about the fields takes this long to get to the engine, and the first about the line that long. */
  const slowly = async (fields: number, line = 0): Promise<{ fields: number; line: number }> => {
    const asked = { fields: 0, line: 0 };
    await w.page.route('**/v1/command', async (r) => {
      const about = r.request().postDataJSON().structured ? 'fields' : 'line';
      if (++asked[about] === 1) await new Promise((go) => { setTimeout(go, about === 'fields' ? fields : line); });
      await r.continue();
    });
    return asked;
  };

  it('has the last thing you filled in on the line, whichever answer comes last', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.quiet();
    const asked = await slowly(900);
    await w.page.fill('#fNamespace', 'shop');
    await expect.poll(() => asked.fields).toBe(1);
    await w.page.fill('#fNamespace', 'billing');
    await expect.poll(() => w.page.inputValue('#literal')).toBe('kubectl get pods -n billing');
    await w.quiet();
    expect(await w.page.inputValue('#literal')).toBe('kubectl get pods -n billing');
    expect(await w.page.inputValue('#fNamespace')).toBe('billing');
  });

  it('keeps the command you pick while the line is still being read', async () => {
    await open();
    await w.quiet();
    const asked = await slowly(1800, 900);
    await w.page.fill('#literal', 'kubectl drain node-1');
    await expect.poll(() => asked.line).toBe(1);
    await w.page.selectOption('#fVerb', 'describe');
    await w.quiet();
    expect(await w.page.inputValue('#literal')).toMatch(/^kubectl describe /);
    expect(await w.page.inputValue('#fVerb')).toBe('describe');
  });

  it('keeps the command you pick right after typing, before the line was read at all', async () => {
    await open();
    await w.quiet();
    await slowly(900);
    await w.page.evaluate(() => {
      const line = document.getElementById('literal') as HTMLInputElement;
      line.value = 'kubectl drain node-1';
      line.dispatchEvent(new Event('input'));
      const verb = document.getElementById('fVerb') as HTMLSelectElement;
      verb.value = 'describe';
      verb.dispatchEvent(new Event('change'));
    });
    await w.quiet();
    expect(await w.page.inputValue('#literal')).toMatch(/^kubectl describe /);
    expect(await w.page.inputValue('#fVerb')).toBe('describe');
  });

  it('sends what is in the fields, also when that is not on the line yet', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.quiet();
    const asked = await slowly(900);
    await w.page.fill('#fNamespace', 'shop');
    await expect.poll(() => asked.fields).toBe(1);
    await w.send();
    await w.asked('get pods -n shop');
    expect(w.ran()).toEqual(['get pods -n shop']);
  });

  it('sends on Enter from every box of the command', async () => {
    await open({ rules: [{ match: '^get', stdout: 'NAME\nweb\n' }], data: { 'environments/dev.yaml': 'schema: 1\nname: dev\nvalues: { ns: a }\n' } });
    for (const [box, words] of [['#fKind', 'pods'], ['#fName', 'web'], ['#fNamespace', 'shop']] as const) {
      await w.page.fill(box, words);
      await w.page.press(box, 'Enter');
      await expect.poll(() => w.ran().at(-1)).toMatch(new RegExp(`\\b${words}\\b`));
      await w.page.waitForSelector('#again:visible');
    }
    expect(w.ran()).toEqual(['get pods -n kube-system', 'get pods web -n kube-system', 'get pods web -n shop']);
    await w.type('kubectl get pods -l app={{app}}');
    await w.page.fill('#varsRow input', 'cart');
    await w.page.press('#varsRow input', 'Enter');
    await expect.poll(() => w.ran().at(-1)).toBe('get pods -l app=cart');
  });

  it('saves what is in the fields, also when that is not on the line yet', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.quiet();
    const asked = await slowly(900);
    await w.page.fill('#fNamespace', 'shop');
    await expect.poll(() => asked.fields).toBe(1);
    await w.page.click('#saveRequest');
    await w.page.click('#saveOk');
    await w.sees('.itemrow', /get pods -n shop/);
  });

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

  it('offers an output format where there is one to choose', async () => {
    await open();
    for (const [command, has] of [['get pods', true], ['logs web-1', false], ['port-forward svc/web 8080:80', false], ['scale deploy web --replicas=2', true], ['rollout status deploy/web', false], ['rollout restart deploy/web', true]] as const) {
      await w.type('kubectl ' + command);
      await expect.poll(() => w.page.isVisible('#fOutput'), { message: command }).toBe(has);
      expect(await w.page.isVisible('#fNamespace')).toBe(true);
    }
  });

  it('offers what kubectl takes on the resource that is filled in', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.sees('#caps', /^\s*Pod\s/);
    await expect.poll(offered).not.toContain('rollout restart');
    expect(await offered()).toEqual(expect.arrayContaining(['top', 'expose', 'edit', 'attach', 'cp']));
    await w.type('kubectl get deployments');
    await w.sees('#caps', /^\s*Deployment\s/);
    await expect.poll(offered).not.toContain('top');
    expect(await offered()).toEqual(expect.arrayContaining(['rollout restart', 'rollout undo', 'autoscale', 'logs', 'exec', 'port-forward']));
  });

  it('keeps the pipe behind the first command, which the fields are about', async () => {
    await open();
    await w.type('kubectl get pods | grep web-2');
    await expect.poll(() => w.page.inputValue('#fKind')).toBe('pods');
    await w.sees('#syncText', /^\s*$/);
    await w.send();
    await w.sees('#stdout', /web-2/);
    expect(await w.page.textContent('#stdout')).not.toContain('web-1');
    await w.sees('#runStatus', /exit 0/);
    await w.type('kubectl get pods | grep nothing-like-it');
    await w.send();
    await w.sees('#nothing', /There was no output/);
    await w.type('kubectl get pods | grep web-2');
    await w.page.fill('#fKind', 'nodes');
    await w.page.press('#fKind', 'Tab');
    await expect.poll(line).toBe('kubectl get nodes | grep web-2');
    await w.page.waitForTimeout(100);
    await w.type('kubectl get pods && ls');
    await w.sees('#syncText', /"&&" is for a shell/);
  });

  it('asks about a file with the whole line in view, and says what went into it', async () => {
    await open();
    const file = w.dataFile('pods.txt');
    await w.type(`kubectl get pods | sort > ${file}`);
    await w.send();
    await w.sees('#confirmReason', /makes the file .*pods\.txt/);
    await w.sees('#confirmArgv', /kubectl get pods \| sort > .*pods\.txt/);
    await w.page.click('#confirmRun');
    await w.sees('#runStatus', /exit 0/);
    await w.sees('#nothing', /went into .*pods\.txt/);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^NAME[^]*web-1/);
  });

  it('shows what grep lets through while the log goes on, and ends when the last one has enough', async () => {
    await open({ rules: [{ match: '^logs -f web-1', lines: ['one', 'two error', 'three', 'four error'], everyMs: 40, hang: true }] });
    await w.type('kubectl logs -f web-1 | grep error');
    await expect.poll(() => w.page.textContent('#send')).toBe('Follow');
    await w.send();
    await w.sees('#stdout', /two error[^]*four error/);
    expect(await w.page.textContent('#stdout')).not.toContain('three');
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
    await w.type('kubectl logs -f web-1 | head -1');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
  });

  it('says something about discovery once', async () => {
    await open({ rules: [{ match: '^get --raw /apis$', stderr: 'nope', exit: 1 }] });
    await w.page.click('#footLog');
    const notes = (): Promise<number> => w.page.$$eval('#log .logline', (n) => n.filter((x) => /not everything about dev.*raw \/apis` exited/s.test(x.textContent ?? '')).length);
    await w.type('kubectl get pods');
    await expect.poll(notes).toBe(1);
    for (const kind of ['nodes', 'services', 'secrets']) {
      const answered = w.page.waitForResponse((r) => r.url().includes('/capabilities'));
      await w.type(`kubectl get ${kind}`);
      await answered;
    }
    await w.page.waitForTimeout(100);
    expect(await notes()).toBe(1);
  });
});
