import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('while a command runs', PAGE, () => {
  it('says how long it has been, and stops on Stop', async () => {
    await open({ rules: [{ match: '^describe pod', hang: true, stdout: 'Name: web\n' }] });
    await w.type('kubectl describe pod web');
    await w.send();
    await w.sees('#runStatus', /running.*[1-9] s/);
    await w.asked('describe pod web');
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped after/);
    await w.sees('#stdout', /Name: web/);
    expect(await w.page.isEnabled('#send')).toBe(true);
    expect(await w.page.isVisible('#stopFollow')).toBe(false);
  });

  it('says that it is stopping until it has stopped', async () => {
    await open({ helm: true, rules: [{ match: '^helm status', hang: true, stopMs: 3000 }] });
    await w.type('helm status shop');
    await w.send();
    await w.asked('helm status shop');
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /^stopping/);
    await w.page.waitForTimeout(1200);
    expect(await w.page.textContent('#runStatus')).toMatch(/^stopping \d s$/);
    await w.sees('#runStatus', /stopped after/);
  });

  it('takes the last result away when the next command starts, and names the one that is running', async () => {
    await open({ rules: [{ match: '^describe', hang: true }] });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#stdout', /web-1/);
    await w.sees('#ranLine', /kubectl get pods\b.*dev/);
    await w.type('kubectl describe pod web');
    await w.send();
    await w.sees('#ranLine', /describe pod web/);
    expect(await w.page.textContent('#stdout')).toBe('');
  });

  it('keeps naming the command a result came from while the next one is typed', async () => {
    await open();
    await w.type('kubectl get pods -n shop');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.type('kubectl delete pod web');
    await w.sees('#ranLine', /get pods -n shop/);
  });

  it('answers a second Enter instead of ignoring it', async () => {
    await open({ rules: [{ match: '^describe', hang: true }] });
    await w.type('kubectl describe pod web');
    await w.send();
    await w.sees('#runStatus', /running/);
    await w.page.press('#literal', 'Enter');
    await w.sees('#runStatus', /still running/);
    // The clock goes on every second, and that is too short to read it.
    await w.page.waitForTimeout(1100);
    expect(await w.page.textContent('#runStatus')).toMatch(/still running/);
    await w.sees('#runStatus', /^running/);
    await w.asked('describe pod web');
    expect(w.ran()).toEqual(['describe pod web']);
  });

  // A browser has six connections for one address, and each of these holds on to one. The app has no such limit.
  it('goes on answering when more is followed than a browser has room for', async () => {
    await open({ rules: [{ match: '^logs', hang: true, stdout: 'a line\n' }] });
    for (const n of [1, 2, 3, 4]) {
      if (n > 1) await w.page.click('#newTab');
      await w.type(`kubectl logs -f web-${n}`);
      await w.send();
      await w.sees('#stdout', /a line/);
    }
    await w.page.click('#newTab');
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /^4 commands are running, and a browser has no room for more\. Stop one first\.$/);
    await w.page.click('#tabStrip .reqtab:first-child');
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
    await w.page.click('#tabStrip .reqtab:last-child');
    await w.send();
    await w.sees('#stdout', /web-2/);
  });

  it.each([
    ['dial tcp 10.0.0.1:6443: connect: connection refused', /^dev can't be reached.*Nothing answers at 10\.0\.0\.1:6443\. Is the cluster running\?$/],
    ['dial tcp: lookup shop.invalid: no such host', /There is no server called shop\.invalid\. Are you on the right network or VPN\?$/],
    ['dial tcp 10.0.0.1:6443: i/o timeout', /It didn't answer in time\./],
    ['tls: failed to verify certificate: x509: certificate has expired', /x509: certificate has expired$/],
  ])('says in plain words that the cluster is not there: %s', async (unreachable, words) => {
    await open({ rules: [{ match: '^get pods', stderr: 'Error from server (InternalError): an error on the server\n', exit: 1 }] });
    await w.page.route('**/v1/run', async (r) => {
      const response = await r.fetch();
      await r.fulfill({ response, json: { ...await response.json() as object, unreachable } });
    });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#stdoutNote', words);
    // What kubectl itself said about it stays there.
    await w.sees('#stderr', /InternalError/);
  });

  it('says that for what goes on by itself too', async () => {
    await open({ rules: [{ match: '^logs', stderr: 'Error from server (InternalError): an error on the server\n', exit: 1 }] });
    await w.page.route('**/v1/stream', async (r) => {
      const response = await r.fetch();
      const lines = (await response.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string });
      const unreachable = 'dial tcp 10.0.0.1:6443: connect: connection refused';
      await r.fulfill({ response, body: lines.map((l) => `${JSON.stringify(l.type === 'ended' ? { ...l, unreachable } : l)}\n`).join('') });
    });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#stdoutNote', /^dev can't be reached.*Nothing answers at 10\.0\.0\.1:6443/);
  });

  it('says when it was read, and that something has changed since, and reads it again as it was', async () => {
    const pods = (...names: string[]): Rule => ({ match: '^get pods', stdout: ['NAME    READY   STATUS    RESTARTS   AGE', ...names.map((n) => `${n}   1/1     Running   0          4d`), ''].join('\n') });
    const gone: Rule = { match: '^delete pod', stdout: 'pod "web-1" deleted\n' };
    await open({ rules: [pods('web-1', 'web-2'), gone] });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#ranLine', /get pods on dev · \d+:\d\d( [AP]M)?$/);
    await w.page.fill('#filter', 'web');
    await w.page.click('#rows .rowname:has-text("web-1")');
    await w.page.click('.menu >> text=Delete');
    await w.sees('#confirmTitle', /Delete/);
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /deleted/);
    // What just changed it is not out of date itself, and is not something to do twice.
    expect(await w.page.textContent('#ranLine')).not.toMatch(/changed/);
    expect(await w.page.isVisible('#again')).toBe(false);
    w.rules([pods('web-2'), gone]);
    await w.page.click('.reqtab .reqname >> nth=0');
    await w.sees('#ranLine', /something changed on this cluster since$/);
    await w.page.fill('#literal', 'kubectl get something else');
    await w.page.click('#again');
    await expect.poll(() => w.page.$$eval('#rows .rowname', (all) => all.map((e) => e.textContent))).toEqual(['web-2']);
    await w.sees('#ranLine', /get pods on dev · \d+:\d\d( [AP]M)?$/);
    expect(await w.page.inputValue('#filter')).toBe('web');
    expect(await w.page.inputValue('#literal')).toBe('kubectl get something else');
  });

  it('has that for what it followed too, and never offers to do a change again', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'hello\n' }, { match: '^drain', stdout: 'node/a drained\n' }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#ranLine', /logs -f web-1 on dev · \d+:\d\d( [AP]M)?$/);
    await w.page.click('#again');
    await expect.poll(() => w.ran()).toEqual(['logs -f web-1', 'logs -f web-1']);
    await w.sees('#ranLine', / · \d+:\d\d( [AP]M)?$/);
    await w.type('kubectl drain a');
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /drained/);
    await w.sees('#ranLine', /drain a on dev · \d+:\d\d( [AP]M)?$/);
    expect(await w.page.isVisible('#again')).toBe(false);
  });

  it('asks before a reload ends what is not to be had back', async () => {
    const asked: string[] = [];
    const reload = async (): Promise<number> => { asked.length = 0; await w.reload(); return asked.length; };
    await open({ rules: [
      { match: '^port-forward', stdout: 'Forwarding from 127.0.0.1:8080 -> 80\n', hang: true },
      { match: '^logs', stdout: 'hello\n', hang: true }, { match: '^delete', stdout: 'gone\n', hang: true },
    ] });
    w.page.on('dialog', (d) => { asked.push(d.type()); void d.accept(); });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#stdout', /hello/);
    expect(await reload()).toBe(0);
    await w.type('kubectl port-forward pod/web 8080:80');
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#stdoutNote', /localhost:8080/);
    expect(await reload()).toBe(1);
    await w.type('kubectl delete pod web-1');
    await w.send();
    await w.page.click('#confirmRun');
    await w.asked('delete pod web-1');
    expect(await reload()).toBe(1);
  });

  it('says a stopped change may still be happening', async () => {
    await open({ rules: [{ match: '^delete', hang: true, stdout: 'pod "web" deleted\n' }] });
    await w.type('kubectl delete pod web');
    await w.send();
    await w.page.click('#confirmRun');
    await w.asked('delete pod web');
    await w.page.click('#stopFollow');
    await w.sees('#stdoutNote', /not undone/);
  });
});

describe.skipIf(!can)('a command that prints and goes on', PAGE, () => {
  it('shows a watch as it happens and keeps going until it is stopped', async () => {
    await open({ rules: [{ match: '^get pods -w', lines: ['NAME READY', 'web-1 0/1', 'web-1 1/1'], everyMs: 150, hang: true }] });
    await w.type('kubectl get pods -w');
    await w.sees('#send', /Follow/);
    await w.send();
    await w.sees('#stdout', /web-1 1\/1/);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
  });

  it('follows what it attached to', async () => {
    await open({ rules: [{ match: '^attach', lines: ['one', 'two'], hang: true }] });
    await w.type('kubectl attach web-1');
    await w.sees('#send', /Follow/);
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /one\ntwo/);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
  });

  it('forwards a port until it is stopped, and says which', async () => {
    await open({ rules: [{ match: '^port-forward', stdout: 'Forwarding from 127.0.0.1:8080 -> 80\n', hang: true }] });
    await w.type('kubectl port-forward pod/web 8080:80');
    await w.sees('#send', /Forward/);
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#runStatus', /forwarding/);
    await w.sees('#stdout', /8080 -> 80/);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped.*forwarded 8080 -> 80/);
  });

  /**
   * On screen a stream is what kubectl printed. It used to follow a toggle that starts on the
   * redacted side, so a forward's one line of output came out as a sentence about Secrets.
   */
  it('shows a followed log as it was written, with nothing hidden in it', async () => {
    await open({ rules: [{ match: '^logs', lines: ['Authorization: Bearer abc123.def456.ghi789', 'ready'], everyMs: 100, hang: true }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#stdout', /Bearer abc123\.def456\.ghi789\nready/);
    expect(await w.page.isVisible('#stdoutNote')).toBe(false);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
  });

  it('says that stopping a drain does not put back what it did', async () => {
    await open({ rules: [{ match: '^drain', lines: ['node/n1 cordoned'], hang: true }] });
    await w.type('kubectl drain n1');
    await w.send();
    await w.page.click('#confirmRun');
    await w.sees('#stdout', /cordoned/);
    await w.page.click('#stopFollow');
    await w.sees('#stdoutNote', /not undone/);
  });

  it('shows a rollout as it progresses and then its result', async () => {
    await open({ rules: [{ match: '^rollout status', lines: ['Waiting for 1 of 2…', 'successfully rolled out'], everyMs: 300 }] });
    await w.type('kubectl rollout status deployment/web');
    await w.sees('#send', /Send/);
    await w.send();
    await w.sees('#stdout', /successfully rolled out/);
    await w.sees('#runStatus', /exit 0/);
  });
});
