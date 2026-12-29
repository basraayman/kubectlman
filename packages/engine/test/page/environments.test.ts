import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const DEV: LaunchOptions = { data: { 'environments/dev.yaml': 'schema: 1\nname: dev\nvalues: { ns: shop }\n' } };
const open = async (opts?: LaunchOptions): Promise<void> => {
  w = await launch(opts);
  await w.page.click('#tabEnvironments');
};
const unfold = () => w.page.click('#environmentTree .collhead .icon >> nth=0');
const button = (name: string) => w.page.locator('#environmentTree button', { hasText: new RegExp(`^${name}$`) });
/** Add a variable, and leave it as typed. */
async function add(name: string, value: string): Promise<void> {
  await button('Add a variable').click();
  await w.page.locator('.varname').last().fill(name);
  await w.page.locator('.varvalue').last().fill(value);
}
const typed = () => w.page.$$eval('.varrow', (rows) => rows.map((r) => [...r.querySelectorAll('input')].map((i) => i.value).join('=')));
const file = () => fs.readFileSync(w.dataFile('environments/dev.yaml'), 'utf8');
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('an environment', PAGE, () => {
  it('can be filled in as soon as it is made', async () => {
    await open();
    await w.page.click('#newEnvironment');
    await add('ns', 'shop');
    await button('Save').click();
    await w.sees('#envPick', /Environment/);
    await expect.poll(typed).toEqual(['ns=shop']);
  });

  it('keeps what was typed in it when it gets another name, and when everything is read again', async () => {
    await open(DEV);
    await unfold();
    await add('pod', 'web-1');
    await w.page.fill('.collname', 'development');
    await w.page.keyboard.press('Enter');
    await w.sees('#envPick', /development/);
    expect(await typed()).toEqual(['ns=shop', 'pod=web-1']);
    await w.page.click('#refreshRail');
    await w.quiet();
    expect(await typed()).toEqual(['ns=shop', 'pod=web-1']);
    await button('Save').click();
    await expect.poll(file).toMatch(/name: development[^]*pod: web-1/);
  });

  it('says what is not saved yet, and asks before that is lost', async () => {
    await open(DEV);
    await unfold();
    const waits = () => button('Save').isEnabled();
    expect(await waits()).toBe(false);
    await add('pod', 'web-1');
    expect(await waits()).toBe(true);
    const asked: string[] = [];
    w.page.on('dialog', (d) => { asked.push(d.type()); void d.accept(); });
    await w.reload();
    expect(asked).toEqual(['beforeunload']);
    await w.page.click('#tabEnvironments');
    await unfold();
    await add('pod', 'web-2');
    await button('Save').click();
    await expect.poll(waits).toBe(false);
    await w.reload();
    expect(asked).toEqual(['beforeunload']);
  });

  it('does not write over what somebody else saved in the meantime', async () => {
    await open(DEV);
    await unfold();
    await add('pod', 'web-1');
    fs.writeFileSync(w.dataFile('environments/dev.yaml'), 'schema: 1\nname: dev\nvalues: { ns: theirs }\n');
    await w.page.click('#refreshRail');
    await w.quiet();
    await button('Save').click();
    await w.page.click('#footLog');
    await w.sees('#logLines', /was not saved/);
    expect(file()).toMatch(/theirs/);
    expect(file()).not.toMatch(/web-1/);
    // It says to do it again, so what is there now is what theirs says.
    await expect.poll(typed).toEqual(['ns=theirs']);
  });
});
