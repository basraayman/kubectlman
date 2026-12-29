import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const DEPLOY = { match: '^get deploy web', stdout: JSON.stringify({ status: { readyReplicas: 2 } }) };
const file = (items: object[]): string => JSON.stringify({ schema: 2, name: 'Smoke', items: items.map((i) => ({ type: 'request', ...i })) });
const saved = (items: object[]): Record<string, string> => ({ 'collections/smoke-1.yaml': file(items) });
const onDisk = (): string => fs.readFileSync(w.dataFile('collections/smoke-1.yaml'), 'utf8');
/** Open the saved command of this name from the sidebar. */
async function pick(name: string): Promise<void> {
  if (await w.page.locator('.itemrow').count() === 0) await w.page.click('.collhead .icon');
  await w.page.click(`.itemrow .leaf:has-text("${name}")`);
}
/** Fill in one row of the Tests tab, by its place in the list. */
async function fill(row: number, test: { of: string; path?: string; op: string; value?: string }): Promise<void> {
  const r = w.page.locator('.testrow').nth(row);
  await r.locator('.t-of').selectOption(test.of);
  if (test.path !== undefined) await r.locator('.t-path').fill(test.path);
  await r.locator('.t-op').selectOption(test.op);
  if (test.value !== undefined) await r.locator('.t-value').fill(test.value);
}
const tab = (name: string): Promise<void> => w.page.click(`[data-tab=${name}]`);

describe.skipIf(!can)('the tests of a command', PAGE, () => {
  it('say what passed and what did not, where they are written', async () => {
    await open({ rules: [DEPLOY] });
    await w.type('kubectl get deploy web -o json');
    await tab('tests');
    await w.page.click('#addTest');
    await fill(0, { of: 'json', path: '.status.readyReplicas', op: 'is', value: '3' });
    await w.page.click('#addTest');
    await fill(1, { of: 'json', path: '.status', op: 'exists' });
    expect(await w.page.locator('.testrow').nth(1).locator('.t-value').isVisible()).toBe(false);
    await w.send();
    // Still here: the answer to somebody writing a test is on this tab.
    await w.sees('#testList', /it is 2/);
    expect(await w.page.isVisible('#pane-tests')).toBe(true);
    await w.sees('#runStatus', /exit 0 · .* · 1 of 3 tests failed/);
    await w.sees('[data-tab=tests]', /Tests 2\/3/);
    // The one that is always checked, though nobody wrote it down.
    await w.sees('#testList', /exit code is 0/);

    await fill(0, { of: 'json', path: '.status.readyReplicas', op: 'is', value: '2' });
    // An answer about the old words is no answer about these.
    expect(await w.page.textContent('#testList')).not.toMatch(/it is 2/);
    await w.send();
    await w.sees('#runStatus', /3 tests passed/);
    await tab('response');
    await w.send();
    await w.sees('#runStatus', /3 tests passed/);
    expect(await w.page.isVisible('#pane-response')).toBe(true);
  });

  it('are saved with it, and come back with it', async () => {
    await open({ data: saved([{ id: 'r-1', name: 'pods', text: 'kubectl get pods' }]) });
    await pick('pods');
    await tab('tests');
    await w.page.click('#addTest');
    await fill(0, { of: 'output', op: 'contains', value: 'web-1' });
    await expect.poll(() => w.page.locator('.reqtab.on.dirty').count()).toBe(1);
    await w.page.click('#saveRequest');
    await expect.poll(onDisk).toMatch(/of: output\n +op: contains\n +value: web-1/);
    await expect.poll(() => w.page.locator('.reqtab.on.dirty').count()).toBe(0);

    await w.reload();
    await pick('pods');
    await w.sees('[data-tab=tests]', /Tests 1$/);
    await tab('tests');
    expect(await w.page.inputValue('.t-value')).toBe('web-1');
    await w.page.click('.testrow .t-remove');
    await w.page.click('#saveRequest');
    await expect.poll(onDisk).not.toMatch(/tests/);
  });

  it('go along when a new command is saved, and are asked about when its tab is closed', async () => {
    await open();
    await w.type('kubectl get pods');
    await tab('tests');
    await w.page.click('#addTest');
    await fill(0, { of: 'exit', op: 'is', value: '0' });
    await w.page.click('.reqtab.on .reqclose');
    await w.page.click('#unsavedSave');
    await w.page.fill('#saveName', 'pods');
    await w.page.click('#saveOk');
    // A new file has its name a moment before it has its contents.
    const saved = () => fs.readdirSync(w.dataFile('collections')).filter((f) => f.endsWith('.yaml')).map((f) => fs.readFileSync(w.dataFile(`collections/${f}`), 'utf8'));
    await expect.poll(saved).toEqual([expect.stringMatching(/of: exit/)]);
  });

  it('that are not finished say so, and run nothing', async () => {
    await open();
    await w.type('kubectl get pods');
    await tab('tests');
    await w.page.click('#addTest');
    await fill(0, { of: 'json', op: 'is', value: '1' });
    await w.send();
    await w.sees('#testNote', /test 1 needs a path/);
    expect(await w.page.isVisible('#pane-tests')).toBe(true);
    expect(w.ran()).toEqual([]);
  });

  it('are for a command that ends by itself while it streams, too', async () => {
    await open({ rules: [{ match: '^rollout status', lines: ['waiting', 'done'] }] });
    await w.type('kubectl rollout status deploy/web');
    await tab('tests');
    await w.page.click('#addTest');
    await fill(0, { of: 'time', op: 'below', value: '1' });
    await w.send();
    await w.sees('#runStatus', /1 of 2 tests failed/);
  });

  it('show in History, on the row and when it is opened', async () => {
    await open({ data: saved([{ id: 'r-1', name: 'pods', text: 'kubectl get pods', tests: [{ of: 'output', op: 'contains', value: 'nope' }] }]) });
    await pick('pods');
    await w.send();
    await w.sees('#runStatus', /1 of 2 tests failed/);
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /1 of 2 tests failed/);
    await w.page.click('#newTab');
    await w.page.click('.node.hist');
    await w.sees('[data-tab=tests]', /Tests 1\/2/);
    await tab('tests');
    await w.sees('#testList', /output contains nope.*it is not in there/s);
  });
});

describe.skipIf(!can)('running a collection', PAGE, () => {
  const start = async (items: object[], rules: LaunchOptions['rules'] = []): Promise<void> => {
    await open({ rules, data: saved(items) });
    await w.page.click('.collhead .more');
    await w.page.click('.menu :text("Run all its commands")');
    await w.sees('#runnerTitle', /Smoke/);
  };
  const row = (n: number): string => `.runrow:nth-child(${n})`;

  it('goes through its commands in order and says how each went', async () => {
    await start([
      { id: 'a', name: 'pods', text: 'kubectl get pods' },
      { id: 'b', name: 'ready', text: 'kubectl get deploy web -o json', tests: [{ of: 'json', path: '.status.readyReplicas', op: 'is', value: '3' }] },
      { id: 'c', name: 'gone', text: 'kubectl get pod gone', tests: [{ of: 'exit', op: 'is', value: '1' }] },
      { id: 'd', name: 'log', text: 'kubectl logs -f web-1' },
    ], [DEPLOY, { match: '^get pod gone', stderr: 'not found\n', exit: 1 }]);
    expect(w.ran()).toEqual([]);
    expect(await w.page.isVisible('#literal')).toBe(false);
    expect(await w.page.isVisible('#targetPick')).toBe(true);
    await w.page.click('#runnerGo');
    await w.sees('#runnerCount', /2 passed · 1 failed · 1 skipped/);
    expect(w.ran()).toEqual(['get pods', 'get deploy web -o json', 'get pod gone']);
    await w.sees(row(2), /ready.*\.status\.readyReplicas is 3: it is 2/s);
    await w.sees(row(4), /log.*until somebody stops it/s);

    await w.page.click(`${row(2)} button`);
    await w.sees('[data-tab=tests]', /Tests 1\/2/);
    expect(await w.page.inputValue('#literal')).toBe('kubectl get deploy web -o json');
    // The list is still there to go back to.
    await w.page.click('.reqname:has-text("Run Smoke")');
    await w.sees('#runnerCount', /2 passed/);
    expect(await w.page.isVisible('#literal')).toBe(false);
  });

  it('says what went wrong in the words of kubectl, without the log lines before them', async () => {
    const log = 'E1226 13:25:06.196049     396 memcache.go:265] "Unhandled Error" err="couldn\'t get current server API group list"\n';
    await start([{ id: 'a', name: 'pods', text: 'kubectl get pods' }], [
      { match: '^get pods', stderr: `${log.repeat(5)}Unable to connect to the server: net/http: TLS handshake timeout\n`, exit: 1 },
    ]);
    await w.page.click('#runnerGo');
    await w.sees(row(1), /Unable to connect to the server/);
    expect(await w.page.textContent(row(1))).not.toMatch(/memcache/);
  });

  it('asks before one that changes something, and goes on after a no', async () => {
    await start([
      { id: 'a', name: 'clean up', text: 'kubectl delete pod nginx' },
      { id: 'b', name: 'again', text: 'kubectl delete pod nginx' },
      { id: 'c', name: 'pods', text: 'kubectl get pods' },
    ], [{ match: '^delete pod nginx', stdout: 'deleted\n' }]);
    await w.page.click('#runnerGo');
    await w.sees('#confirmDialog', /nginx/);
    await w.page.click('#confirmCancel');
    await w.sees(row(1), /not run: you said no/);
    await w.page.waitForSelector('#confirmDialog[open]');
    await w.page.click('#confirmRun');
    await w.sees('#runnerCount', /2 passed · 1 failed/);
    expect(w.ran()).toEqual(['delete pod nginx', 'get pods']);
  });

  it('can be stopped, and runs again from the top', async () => {
    await start([
      { id: 'a', name: 'slow', text: 'kubectl get pods -A' },
      { id: 'b', name: 'pods', text: 'kubectl get pods' },
    ], [{ match: '^get pods -A', hang: true }]);
    await w.page.click('#runnerGo');
    await w.asked('get pods -A');
    await w.sees('#runnerGo', /Stop/);
    await w.page.click('#runnerGo');
    await w.sees('#runnerGo', /Run/);
    await w.sees(row(1), /stopped/);
    expect(w.ran()).toEqual(['get pods -A']);
    w.rules([{ match: '^get pods -A', stdout: 'NAME\n' }]);
    await w.page.click('#runnerGo');
    await w.sees('#runnerCount', /^2 passed$/);
  });

  it('is asked about before a reload ends it', async () => {
    await start([{ id: 'a', name: 'slow', text: 'kubectl get pods -A' }], [{ match: '^get pods -A', hang: true }]);
    const asked: string[] = [];
    w.page.on('dialog', (d) => { asked.push(d.type()); void d.accept(); });
    await w.page.click('#runnerGo');
    await w.asked('get pods -A');
    await w.reload();
    expect(asked).toEqual(['beforeunload']);
  });

  it('uses the environment, and says which value is missing without one', async () => {
    await start([{ id: 'a', name: 'pods', text: 'kubectl get pods -n {{ns}}' }]);
    await w.page.click('#runnerGo');
    await w.sees(row(1), /not run: \{\{ns\}\} has no value/);
  });
});
