import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const URL_OF_IT = 'https://github.com/basraayman/kubectlman/releases/tag/v9.9.9';

/** Preferences, on the pane with the button, with GitHub's answer standing in for GitHub. */
async function about(status: number, body: object): Promise<{ asked: () => number }> {
  let asked = 0;
  w = await launch();
  await w.page.route('**/v1/update', (r) => { asked += 1; return r.fulfill({ status, json: body }); });
  await w.page.route('**/v1/releases', (r) => r.fulfill({ status: 502, json: { reason: 'not in a test' } }));
  await w.page.click('#openPrefs');
  await w.page.click('[data-ptab=about]');
  return { asked: () => asked };
}

describe.skipIf(!can)('a newer version of the app', PAGE, () => {
  it('is looked for only when somebody asks', async () => {
    const { asked } = await about(200, { current: '0.5.0', latest: '9.9.9', newer: true, url: URL_OF_IT });
    await w.sees('#appVersion', /^kubectlman \d+\.\d+\.\d+$/);
    await w.page.waitForTimeout(300);
    expect(asked()).toBe(0);
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /9\.9\.9 is out/);
    expect(await w.page.inputValue('#updateUrl')).toBe(URL_OF_IT);
    expect(asked()).toBe(1);
  });

  it('is not claimed when there is none', async () => {
    await about(200, { current: '0.5.0', latest: '0.5.0', newer: false, url: URL_OF_IT });
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /This is the newest version/);
    expect(await w.page.isVisible('#updateUrl')).toBe(false);
  });

  it('says why when nobody answered, and can be asked again', async () => {
    await about(502, { error: 'update-check-failed', reason: 'could not reach api.github.com: ENOTFOUND' });
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /could not reach api\.github\.com/);
    expect(await w.page.isEnabled('#checkUpdate')).toBe(true);
  });
});

describe.skipIf(!can)('connecting an assistant', PAGE, () => {
  it('is one line to copy, for the program that is running here', async () => {
    w = await launch();
    await w.page.click('#openPrefs');
    await w.page.click('[data-ptab=assistant]');
    const line = /^claude mcp add --env KUBECTLMAN_DATA=\S+\/data --scope user kubectlman -- \S+node\S* \S+\/cli\/dist\/index\.js mcp$/;
    await expect.poll(() => w.page.inputValue('#assistantClaude')).toMatch(line);
    const config = JSON.parse(await w.page.inputValue('#assistantConfig')) as { mcpServers: { kubectlman: { args: string[] } } };
    expect(config.mcpServers.kubectlman.args.at(-1)).toBe('mcp');

    await w.page.click('#copyAssistantClaude');
    await w.sees('#copyAssistantClaude', /Copied/);
    await w.page.click('#prefsClose');
    await w.page.fill('#literal', '');
    await w.page.focus('#literal');
    await w.page.keyboard.press('ControlOrMeta+v');
    expect(await w.page.inputValue('#literal')).toMatch(line);
  });
});
