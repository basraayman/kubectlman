/** A value out of one result, in the next command: from its tests, from a place in it, from a row, or from what is selected. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const podsAre = (...names: string[]) => ({
  match: '^get pods -n shop -o json',
  stdout: JSON.stringify({
    kind: 'List', apiVersion: 'v1',
    items: names.map((name) => ({ kind: 'Pod', apiVersion: 'v1', metadata: { name, namespace: 'shop' }, status: { podIP: '10.1.0.7' } })),
  }, null, 4),
});
const LOGS = { match: '^logs', stdout: 'hello\n' };
const KEEP = { of: 'json', path: '.items[0].metadata.name', op: 'set as', value: 'pod' };
const saved = (...items: object[]): Record<string, string> => ({
  'collections/chain-1.yaml': JSON.stringify({ schema: 2, name: 'Chain', items: items.map((i, n) => ({ type: 'request', id: `r${n}`, ...i })) }),
});
const DEV = { 'environments/dev-1.yaml': 'schema: 1\nname: Dev\nvalues: { pod: web-9 }\n' };

const tab = (name: string): Promise<void> => w.page.click(`[data-tab=${name}]`);
/** The box of one variable in the command bar: what is in it, and what is used when that is nothing. */
const box = (name: string) => w.page.locator(`.var input[data-name="${name}"]`);
const used = async (name: string): Promise<string> => await box(name).inputValue() || (await box(name).getAttribute('placeholder')) || '';
/** A command that finds its first pod for the next one. */
async function findPod(): Promise<void> {
  await w.type('kubectl get pods -n shop -o json');
  await tab('tests');
  await w.page.click('#addTest');
  await w.page.locator('.t-of').selectOption('json');
  await w.page.locator('.t-path').fill(KEEP.path);
  await w.page.locator('.t-op').selectOption('set as');
  await w.page.locator('.t-value').fill('pod');
}
/** Select these words on the screen, as going over them with the mouse does, and answer where they are. */
const select = (selector: string, words: string): Promise<{ x: number; y: number }> => w.page.$eval(selector, (node, piece) => {
  const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const at = texts.currentNode.textContent!.indexOf(piece);
    if (at === -1) continue;
    const range = document.createRange();
    range.setStart(texts.currentNode, at);
    range.setEnd(texts.currentNode, at + piece.length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    const { x, y, width, height } = range.getClientRects()[0]!;
    return { x: x + width / 2, y: y + height / 2 };
  }
  throw new Error(`"${piece}" is not on the screen`);
}, words);
const rightClick = async (selector: string, words: string): Promise<void> => {
  const { x, y } = await select(selector, words);
  await w.page.mouse.click(x, y, { button: 'right' });
};
const menuItem = (words: string) => w.page.locator('.menu [role=menuitem]', { hasText: words });

describe.skipIf(!can)('a value for the next command', PAGE, () => {
  it('comes out of the tests of the one before', async () => {
    await open({ rules: [podsAre('web-1', 'web-2'), LOGS] });
    await findPod();
    await w.send();
    await w.sees('#testList', /\{\{pod\}\} is now web-1/);
    await w.sees('#runStatus', /2 tests passed · set \{\{pod\}\}/);

    await w.page.click('#newTab');
    await w.type('kubectl logs {{pod}} -n shop');
    expect(await used('pod')).toBe('web-1');
    await w.sees('#varsRow', /^\{\{pod\}\}from a result$/);
    expect(await box('pod').getAttribute('title')).toMatch(/from kubectl get pods -n shop -o json on dev/);
    await w.send();
    await w.asked('logs web-1 -n shop');
  });

  it('is gone when the next result does not have it, whatever the environment says', async () => {
    await open({ rules: [podsAre('web-1'), LOGS], data: DEV });
    await w.page.selectOption('#envPick', 'dev-1');
    await findPod();
    await w.send();
    await w.sees('#runStatus', /· set \{\{pod\}\}/);
    w.rules([podsAre(), LOGS]);
    await w.send();
    await w.sees('#testList', /there is nothing at \.items\[0\]\.metadata\.name/);

    await w.page.click('#newTab');
    await w.type('kubectl logs {{pod}}');
    expect(await used('pod')).toBe('not in the last result');
    await w.send();
    await w.sees('#runStatus', /fill in \{\{pod\}\}/);
    expect(w.ran().filter((c) => c.startsWith('logs'))).toEqual([]);
    // A value that somebody types is a value.
    await box('pod').fill('web-3');
    await w.send();
    await w.asked('logs web-3');
  });

  it('goes before that of the environment, until somebody picks one that has it', async () => {
    await open({ rules: [podsAre('web-1')], data: DEV });
    await findPod();
    await w.send();
    await w.sees('#runStatus', /· set \{\{pod\}\}/);
    await w.type('kubectl logs {{pod}} -n {{other}}');
    expect(await used('pod')).toBe('web-1');
    await w.page.selectOption('#envPick', 'dev-1');
    await expect.poll(() => used('pod')).toBe('web-9');
    await w.sees('#varsRow', /^\{\{pod\}\}\{\{other\}\}$/);
  });

  it('says so when it is from another cluster than the one the command goes to', async () => {
    await open({ rules: [podsAre('web-1')], contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'dev' });
    await findPod();
    await w.send();
    await w.sees('#runStatus', /· set \{\{pod\}\}/);
    await w.type('kubectl logs {{pod}}');
    await w.sees('#varsRow', /^\{\{pod\}\}from a result$/);
    await w.page.selectOption('#targetPick', { label: 'prod · default' });
    await w.sees('#varsRow', /^\{\{pod\}\}from a result on dev$/);
  });

  it('is what somebody points at in a document, once or each time', async () => {
    await open({ rules: [podsAre('web-1', 'web-2'), LOGS] });
    await w.type('kubectl get pods -n shop -o json');
    await w.send();
    const keep = async (words: string): Promise<void> => {
      await w.page.locator('#viewer .view-line span span', { hasText: words }).first().click({ button: 'right' });
      // Monaco does not take the first tenth of a second for a click on its menu.
      await w.page.locator('.monaco-menu .action-label', { hasText: 'Set as variable…' }).click({ delay: 150 });
      await w.page.waitForSelector('#keepDialog[open]');
    };
    await keep('web-2');
    await w.sees('#keepValue', /^web-2$/);
    expect(await w.page.inputValue('#keepName')).toBe('pod');
    await w.page.keyboard.press('Enter');
    // The Log has no output in it, so not this value either.
    await w.sees('#footSays', /^\{\{pod\}\} is set — from kubectl get pods -n shop -o json on dev$/);
    await w.sees('[data-tab=tests]', /^Tests$/);

    await keep('10.1.0.7');
    await w.page.fill('#keepName', 'ip');
    await w.page.check('#keepEach');
    await w.page.click('#keepOk');
    await w.sees('[data-tab=tests]', /^Tests 1$/);
    await tab('tests');
    expect(await w.page.inputValue('.t-path')).toBe('.items[0].status.podIP');
    expect(await w.page.inputValue('.t-value')).toBe('ip');

    await w.type('kubectl logs {{pod}} --since-time={{ip}}');
    expect([await used('pod'), await used('ip')]).toEqual(['web-2', '10.1.0.7']);

    // Under a name that this command keeps already, it is instead of that one.
    await tab('response');
    await keep('web-1');
    await w.page.fill('#keepName', 'ip');
    await w.page.check('#keepEach');
    await w.page.click('#keepOk');
    await expect.poll(() => used('ip')).toBe('web-1');
    await w.sees('[data-tab=tests]', /^Tests 1$/);
  });

  it('is the name in a row, or what is selected in the output', async () => {
    await open({ rules: [{ match: '^describe', stdout: 'Name:  web-1\nIP:    10.1.0.7\nToken: eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9abcd\n' }] });
    await w.type('kubectl get pods');
    await w.send();
    await w.page.click('#rows .rowname:has-text("web-2")');
    await menuItem('Set name as variable…').click();
    await w.sees('#keepValue', /^web-2$/);
    expect(await w.page.inputValue('#keepName')).toBe('pod');
    // There is nothing to find it by next time.
    expect(await w.page.isVisible('#keepEach')).toBe(false);
    await w.page.click('#keepOk');

    await w.type('kubectl describe pod {{pod}}');
    await w.send();
    await w.asked('describe pod web-2');
    await w.sees('#stdout', /10\.1\.0\.7/);
    await rightClick('#stdout', '10.1.0.7');
    await menuItem('Set as variable…').click();
    await w.page.fill('#keepName', 'ip');
    await w.page.click('#keepOk');
    await w.type('kubectl get pods -o wide --field-selector status.podIP={{ip}}');
    expect(await used('ip')).toBe('10.1.0.7');

    await rightClick('#stdout', 'web-1\nIP:');
    await menuItem('Set as variable…').click();
    await w.sees('#footSays', /cannot be a variable — it is more than one line/);
  });

  it('is never one that was hidden', async () => {
    await open({ rules: [{ match: '^describe', stdout: 'web-1 signs in\nwith eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9abcd as its token\n' }] });
    await w.type('kubectl describe pod web-1');
    await w.send();
    await w.sees('#stdout', /\[redacted\]/);
    await rightClick('#stdout', '[redacted]');
    await menuItem('Set as variable…').click();
    await w.sees('#footSays', /cannot be a variable — it is hidden/);
    await w.page.click('#stdoutNote button:has-text("Show")');
    await rightClick('#stdout', 'eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9abcd');
    await menuItem('Set as variable…').click();
    await w.sees('#footSays', /cannot be a variable — hidden values are on the screen/i);
    expect(await w.page.isVisible('#keepDialog')).toBe(false);
    // Without anything hidden there would be nothing left to select.
    w.rules([{ match: '^get pods -o jsonpath', stdout: 'worker-1' }]);
    await w.type('kubectl get pods -o jsonpath={.items[0].spec.nodeName}');
    await w.send();
    await w.page.click('#stdoutNote button:has-text("Show")');
    await w.sees('#stdout', /^worker-1$/);
    await rightClick('#stdout', 'worker-1');
    await menuItem('Set as variable…').click();
    await w.sees('#footSays', /cannot be a variable — this output is hidden\. Use -o json, and right-click the value/);
  });

  it('is in the list of environments, where you can drop it', async () => {
    await open({ rules: [podsAre('web-1')] });
    await findPod();
    await w.send();
    await w.sees('#runStatus', /· set \{\{pod\}\}/);
    await w.type('kubectl logs {{pod}}');
    await w.page.click('#tabEnvironments');
    await w.sees('#keptValues', /pod\s*web-1/);
    await w.page.click('#keptValues .rm');
    await expect.poll(() => w.page.isVisible('#keptValues')).toBe(false);
    expect(await used('pod')).toBe('');
  });

  it('goes from one command of a collection to the next, and not on from the run before', async () => {
    await open({
      rules: [podsAre('web-1'), LOGS],
      data: saved({ name: 'first pod', text: 'kubectl get pods -n shop -o json', tests: [KEEP] }, { name: 'its log', text: 'kubectl logs {{pod}}' }),
    });
    await w.page.click('.collhead .more');
    await menuItem('Run all its commands').click();
    await w.page.click('#runnerGo');
    await w.sees('#runnerCount', /^2 passed$/);
    expect(w.ran()).toEqual(['logs web-1']);

    w.rules([podsAre(), LOGS]);
    await w.page.click('#runnerGo');
    await w.sees('#runnerCount', /^2 failed$/);
    await w.sees('#runnerList', /not run: \{\{pod\}\} has no value/);
    expect(w.ran()).toEqual(['logs web-1']);
  });

  it('is not that of the environment when the command that was to find it did not run', async () => {
    await open({
      rules: [LOGS],
      data: { ...DEV, ...saved({ name: 'first pod', text: 'kubectl get pods --token=x -o json', tests: [KEEP] }, { name: 'its log', text: 'kubectl logs {{pod}}' }) },
    });
    await w.page.selectOption('#envPick', 'dev-1');
    await w.page.click('.collhead .more');
    await menuItem('Run all its commands').click();
    await w.page.click('#runnerGo');
    await w.sees('#runnerCount', /^2 failed$/);
    await w.sees('#runnerList', /not run: \{\{pod\}\} has no value/);
    expect(w.ran()).toEqual([]);
  });
});
