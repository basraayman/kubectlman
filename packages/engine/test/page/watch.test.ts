/** A table that `kubectl get -w` keeps up to date. What it prints here is what kubectl v1.36.1 printed. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, listOf, PAGE, podThatWaits as pod, type Rule, type Workbench } from './harness.js';

const canRun = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); }, 30_000);
afterAll(closeBrowser);

const WATCH: Rule = { match: ' -w', watch: true };
const open = async (command = 'kubectl get pods -w', rules: Rule[] = []): Promise<void> => {
  w = await launch({ rules: [...rules, WATCH] });
  await w.type(command);
  await w.send();
};
/** Every line of the table that shows. The last column is how old it is, and that goes on by itself. */
const rows = (): Promise<string[]> => w.page.$$eval('#rows tbody tr:not([hidden], .gone)', (all) => all
  .map((tr) => [...tr.children].slice(0, tr.className === 'reason' ? 1 : -1).map((td) => (td as HTMLElement).innerText.trim()).join(' | ')));
const show = (want: string[]): Promise<void> => expect.poll(rows, { timeout: 8000 }).toEqual(want);

const HEAD = 'EVENT      NAME    READY   STATUS    RESTARTS   AGE';
const TWO = [HEAD, 'ADDED      web-1   1/1     Running   0          4d', 'ADDED      web-2   0/1     Pending   0          2s'];

describe.skipIf(!canRun)('a table that is kept up to date', PAGE, () => {
  it('changes the row that a line is about', async () => {
    await open();
    await w.sees('#nothing', /None so far/);
    w.says(...TWO);
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | Pending | 0']);
    expect(await w.page.$$eval('#rows th', (all) => all.map((th) => th.textContent))).toEqual(['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE']);
    await w.page.$eval('#rows tbody tr:nth-child(2)', (tr) => { tr.id = 'the-same'; });
    // kubectl makes a column wider when it has to, and never smaller again.
    w.says('MODIFIED   web-2   0/1     ContainerCreating   0          3s');
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | ContainerCreating | 0']);
    w.says('MODIFIED   web-2   1/1     Running             1 (2s ago)   5s');
    await expect.poll(() => w.page.textContent('#the-same')).toMatch(/^web-21\/1Running1 \(\ds ago\)\ds$/);
    // A new one stands where kubectl would have listed it, and one that is gone goes.
    w.says('ADDED      another-one-with-a-long-name   0/1     Pending             0            0s');
    await expect.poll(async () => (await rows())[0]).toBe('another-one-with-a-long-name | 0/1 | Pending | 0');
    w.says('DELETED    web-2                          1/1     Running             1 (4s ago)   7s');
    await show(['another-one-with-a-long-name | 0/1 | Pending | 0', 'web-1 | 1/1 | Running | 0']);
    await expect.poll(() => w.page.$('#the-same')).toBeNull();
  });

  it('does not make a column smaller again, or the others would jump', async () => {
    await open();
    w.says(...TWO, 'MODIFIED   web-2   0/1     ContainerCreating   0          3s');
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | ContainerCreating | 0']);
    const places = (): Promise<number[]> => w.page.$$eval('#rows th', (all) => all.map((th) => Math.round(th.getBoundingClientRect().left)));
    const then = await places();
    w.says('MODIFIED   web-2   1/1     Running             0          5s');
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 1/1 | Running | 0']);
    expect(await places()).toEqual(then);
  });

  it('is one click away from a table that stands still', async () => {
    await open('kubectl get pods -n shop', [{ match: '^get pods,cm$', stdout: 'NAME        AGE\npod/web-1   4d\n' }]);
    await w.sees('#rows', /web-2/);
    await w.page.click('#rows th button:text-is("RESTARTS")');
    await w.page.click('#watchIt');
    expect(await w.page.inputValue('#literal')).toBe('kubectl get pods -n shop -w');
    await w.asked('get pods -n shop -w');
    w.says(HEAD, 'ADDED      web-1   1/1     Running   7          4d', 'ADDED      web-2   0/1     Pending   0          2s');
    // Still in the order that was picked.
    await show(['web-2 | 0/1 | Pending | 0', 'web-1 | 1/1 | Running | 7']);
    expect(await w.page.isVisible('#watchIt')).toBe(false);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /^stopped/);
    // With something else on the line by now it gets its own tab.
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#ranLine', /get pods on dev/);
    await w.sees('#rows', /web-2/);
    await w.type('kubectl get pods,cm');
    await w.page.click('#watchIt');
    await w.asked('get pods -w');
    expect(await w.page.$$eval('.reqname', (all) => all.map((b) => b.textContent))).toEqual(['get pods,cm', 'get pods -w']);
    // kubectl does this for one type at a time.
    await w.page.click('.reqname >> nth=0');
    await w.send();
    await w.sees('#ranLine', /get pods,cm on dev/);
    await w.sees('#rows', /pod\/web-1/);
    expect(await w.page.isVisible('#watchIt')).toBe(false);
  });

  it('knows a pod that comes back under the same name, and the same name somewhere else', async () => {
    await open('kubectl get pods -A -w');
    w.says(
      'EVENT      NAMESPACE   NAME   READY   STATUS    RESTARTS   AGE',
      'ADDED      shop        db-0   1/1     Running   0          4d',
      'ADDED      test        db-0   1/1     Running   0          4d',
      'DELETED    test        db-0   1/1     Running   0          4d',
      'ADDED      test        db-0   0/1     Pending   0          0s',
    );
    await show(['shop | db-0 | 1/1 | Running | 0', 'test | db-0 | 0/1 | Pending | 0']);
    // Longer than it takes one that is gone to go.
    await w.page.waitForTimeout(2500);
    expect(await rows()).toHaveLength(2);
  });

  it('leaves an open menu, the filter and the order alone', async () => {
    await open();
    w.says(...TWO);
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | Pending | 0']);
    await w.page.click('#rows th button:text-is("RESTARTS")');
    await w.page.click('#rows th button:text-is("RESTARTS")');
    await w.page.click('.rowname:text-is("web-1")');
    w.says('MODIFIED   web-2   1/1     Running   3 (1s ago)   5s');
    await expect.poll(async () => (await rows())[0]).toMatch(/^web-2 \| 1\/1 \| Running \| 3/);
    expect(await w.page.isVisible('.menu >> text=Describe')).toBe(true);
    await w.page.keyboard.press('Escape');
    expect(await w.page.evaluate(() => document.activeElement?.textContent)).toBe('web-1');
    await w.page.fill('#filter', 'pending');
    w.says('ADDED      web-3   0/1     Pending   0            0s', 'ADDED      web-4   1/1     Running   0            0s');
    await show(['web-3 | 0/1 | Pending | 0']);
    expect(await w.page.textContent('#filterCount')).toBe('1 of 4');
  });

  it('asks again why something is not ready when it changed, and is done when it is', async () => {
    const say = (reason: string, message?: string): Rule => ({ match: '^get pods/.* -o json$', stdout: listOf([pod('web-2', reason, message)]) });
    await open('kubectl get pods -w', [say('ContainerCreating')]);
    w.says(...TWO);
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | Pending | 0', 'Starting gets its image and volumes']);
    w.rules([say('ImagePullBackOff', 'Back-off pulling image: a: not found'), WATCH]);
    w.says('MODIFIED   web-2   0/1     ImagePullBackOff   0          9s');
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | ImagePullBackOff | 0', 'Stuck cannot get the image nginx:9: not found']);
    expect(await w.page.$$eval('#rows .ways button', (all) => all.map((b) => b.textContent))).toEqual(['1 stuck']);
    w.says('MODIFIED   web-2   1/1     Running            0          20s');
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 1/1 | Running | 0']);
    expect(await w.page.$$('#rows .ways button')).toHaveLength(0);
  });

  it('lets the ages go on, until it is stopped', async () => {
    await open();
    w.says(HEAD, 'ADDED      web-1   1/1     Running   3 (59m ago)   4d', 'ADDED      web-2   1/1     Running   1 (4s ago)    6s');
    const ages = (): Promise<string[]> => w.page.$$eval('#rows tbody tr', (all) => all.map((tr) => [...tr.children].slice(3).map((td) => td.textContent).join(' ')));
    /** At least this many seconds since the restart, and as many on in the last column. A busy computer skips some. */
    const at = async (seconds: number): Promise<boolean> => {
      const [first, second] = await ages();
      const [, ago, age] = /^1 \((\d+)s ago\) (\d+)s$/.exec(second ?? '') ?? [];
      return first === '3 (59m ago) 4d' && Number(ago) >= seconds && Number(age) === Number(ago) + 2;
    };
    await expect.poll(() => at(4)).toBe(true);
    await expect.poll(() => at(6)).toBe(true);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /^stopped after [\d.]+ s$/);
    const then = await ages();
    await w.page.waitForTimeout(1500);
    expect(await ages()).toEqual(then);
    expect(await w.page.textContent('#rows')).toContain('web-1');
  });

  it('goes on behind another tab, and copies as it is now', async () => {
    await open();
    w.says(...TWO);
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | Pending | 0']);
    await w.page.click('#newTab');
    w.says('MODIFIED   web-1   0/1     Error     0          4d', 'DELETED    web-2   0/1     Pending   0          9s', 'ADDED      a-longer-name   1/1     Running   0          0s');
    await w.page.waitForTimeout(300);
    await w.page.click('.reqtab >> nth=0');
    await show(['a-longer-name | 1/1 | Running | 0', 'web-1 | 0/1 | Error | 0']);
    // Not the clipboard of whoever is running this.
    await w.page.evaluate(() => {
      document.execCommand = () => { (window as any).copied = (document.activeElement as HTMLTextAreaElement).value; return true; };
    });
    await w.page.click('#copyOut');
    expect((await w.page.evaluate(() => (window as any).copied as string)).split('\n')).toEqual([
      'NAME            READY   STATUS    RESTARTS   AGE',
      expect.stringMatching(/^a-longer-name   1\/1     Running   0          \ds$/),
      'web-1           0/1     Error     0          4d',
      '',
    ]);
  });

  it('is a list of what happened when its rows have no name', async () => {
    await open('kubectl get events -w');
    w.says(
      'EVENT      LAST SEEN   TYPE      REASON    OBJECT      MESSAGE',
      'ADDED      5s          Warning   BackOff   pod/web-1   Back-off restarting   failed container',
      'MODIFIED   0s          Warning   BackOff   pod/web-1   Back-off restarting   failed container',
      'DELETED    60m         Normal    Pulled    pod/web-1   Container image is there',
    );
    await expect.poll(() => w.page.$$eval('#rows tbody tr', (all) => all.map((tr) => [...tr.children].slice(1).map((td) => td.textContent).join(' | ')))).toEqual([
      'Warning | BackOff | pod/web-1 | Back-off restarting   failed container',
      'Warning | BackOff | pod/web-1 | Back-off restarting   failed container',
    ]);
  });

  it('shows what kubectl printed when it cannot be read as one', async () => {
    await open();
    w.says(...TWO);
    await show(['web-1 | 1/1 | Running | 0', 'web-2 | 0/1 | Pending | 0']);
    w.says('ERROR      something else altogether');
    await w.sees('#stdout', /something else altogether/);
    expect(await w.page.isVisible('#stdout')).toBe(true);
    expect(await w.page.isVisible('#rows')).toBe(false);
    w.says(TWO[1]!);
    await w.sees('#stdout', /altogether\n.*web-1/);
  });
});
