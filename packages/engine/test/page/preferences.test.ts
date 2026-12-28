import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const URL_OF_IT = 'https://github.com/basraayman/kubectlman/releases/tag/v9.9.9';

/**
 * Preferences, on the pane with the button, with GitHub's answer standing in for GitHub. What a check
 * found is remembered, as the engine does: Preferences asks for that too, and on a slow computer it
 * does so after the check.
 */
async function about(status: number, body: object, known: () => object = () => ({})): Promise<{ asked: () => number }> {
  let asked = 0;
  let found = {};
  w = await launch();
  await w.page.route('**/v1/update', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { ...found, ...known() } });
    asked += 1;
    if (status === 200) found = { update: body };
    return r.fulfill({ status, json: body });
  });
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

  const changes = [[{ text: 'A map:', as: 'strong' }, { text: ' run ' }, { text: 'get pods', as: 'code' }, { text: ' <b>now</b>.' }], [{ text: 'Another.' }]];

  it('comes with what is new in it', async () => {
    await about(200, { current: '0.5.0', latest: '9.9.9', newer: true, url: URL_OF_IT, changes });
    expect(await w.page.isVisible('#updateChanges')).toBe(false);
    await w.page.click('#checkUpdate');
    await w.sees('#updateChanges h3', /^New in 9\.9\.9$/);
    expect(await w.page.isVisible('#updateChanges')).toBe(true);
    expect(await w.page.$$eval('#updateChanges li', (l) => l.map((li) => li.textContent))).toEqual(['A map: run get pods <b>now</b>.', 'Another.']);
    expect(await w.page.$$eval('#updateChanges li > *', (l) => l.map((n) => n.localName + ' ' + n.textContent))).toEqual(['strong A map:', 'code get pods']);
    await w.sees('#updateAnswer', /^9\.9\.9 is out, and this is 0\.5\.0\.$/);
    // The rest of it is on GitHub.
    expect([await w.page.isVisible('#updateRest'), await w.page.inputValue('#updateUrl')]).toEqual([true, URL_OF_IT]);
  });

  it('has the list of the newest one, when that is another one by now', async () => {
    let now = {};
    await about(200, { current: '0.5.0', latest: '9.9.9', newer: true, url: URL_OF_IT, changes }, () => now);
    await w.page.click('#checkUpdate');
    await w.sees('#updateChanges h3', /9\.9\.9/);
    now = { update: { current: '0.5.0', latest: '10.0.0', newer: true, url: URL_OF_IT, changes: [[{ text: 'Only this.' }]] } };
    await w.page.click('#prefsClose');
    await w.page.click('#openPrefs');
    await w.sees('#updateChanges h3', /^New in 10\.0\.0$/);
    expect(await w.page.$$eval('#updateChanges li', (l) => l.map((li) => li.textContent))).toEqual(['Only this.']);
  });

  it('comes with the address alone when the release has no such list', async () => {
    await about(200, { current: '0.5.0', latest: '9.9.9', newer: true, url: URL_OF_IT });
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /What is new in it:$/);
    expect([await w.page.isVisible('#updateChanges'), await w.page.isVisible('#updateRest'), await w.page.isVisible('#updateUrl')]).toEqual([false, false, true]);
  });

  it('is not claimed when there is none', async () => {
    await about(200, { current: '0.5.0', latest: '0.5.0', newer: false, url: URL_OF_IT, changes });
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /This is the newest version/);
    expect([await w.page.isVisible('#updateUrl'), await w.page.isVisible('#updateChanges')]).toEqual([false, false]);
  });

  it('says why when nobody answered, and can be asked again', async () => {
    await about(502, { error: 'update-check-failed', reason: 'could not reach api.github.com: ENOTFOUND' });
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /could not reach api\.github\.com/);
    expect(await w.page.isEnabled('#checkUpdate')).toBe(true);
  });
});

describe.skipIf(!can)('looking for a newer version when the app starts', PAGE, () => {
  /** Turned on in Preferences, and the app started again. */
  async function restarted(status: number, body: object): Promise<{ asked: () => number }> {
    const it = await about(status, body);
    expect(await w.page.isChecked('#checkUpdates')).toBe(false);
    await w.page.check('#checkUpdates');
    await w.sees('#prefsStatus', /saved/);
    expect(it.asked()).toBe(0);
    await w.page.reload();
    await expect.poll(it.asked).toBe(1);
    return it;
  }

  it('says so in the top bar, which opens the place to download it', async () => {
    const { asked } = await restarted(200, { current: '0.5.0', latest: '9.9.9', newer: true, url: URL_OF_IT, installer: { name: 'k.dmg', size: 160_119_805, sha256: 'a' } });
    await w.sees('#newVersion', /^Version 9\.9\.9 is out$/);
    await w.page.click('#newVersion');
    await w.sees('#getUpdate', /^Download \(160 MB\)$/);
    expect(await w.page.isVisible('#getUpdate')).toBe(true);
    await expect.poll(() => w.page.isChecked('#checkUpdates')).toBe(true);
    // The app is still running, and it knows.
    await w.page.reload();
    await w.sees('#newVersion', /9\.9\.9/);
    expect(asked()).toBe(1);
  });

  it.each([
    ['there is none', 200, { current: '0.5.0', latest: '0.5.0', newer: false, url: URL_OF_IT }, /This is the newest version/],
    ['nobody answered', 502, { error: 'update-check-failed', reason: 'could not reach api.github.com: ENOTFOUND' }, /could not reach api\.github\.com/],
  ])('says nothing when %s, except in Preferences', async (_when, status, body, there) => {
    await restarted(status, body);
    await w.sees('#updateAnswer', there);
    expect(await w.page.isVisible('#newVersion')).toBe(false);
  });
});

describe.skipIf(!can)('saving Preferences', PAGE, () => {
  const saved = (): unknown => fs.existsSync(w.dataFile('prefs.json')) && JSON.parse(fs.readFileSync(w.dataFile('prefs.json'), 'utf8'));
  /** The engine does it at once, and the page hears about it later. */
  const late = (method: string): Promise<unknown> => w.page.route('**/v1/prefs', async (r) => {
    const response = await r.fetch();
    if (r.request().method() === method) await new Promise((go) => { setTimeout(go, 900); });
    await r.fulfill({ response });
  });

  it('keeps both when you change two things right after each other', async () => {
    w = await launch();
    await late('PUT');
    await w.page.click('#openPrefs');
    await w.page.click('[data-ptab=appearance]');
    await w.page.click('#ppane-appearance label:has-text("Dark")');
    await w.page.click('[data-ptab=about]');
    await w.page.click('#checkUpdates');
    await expect.poll(saved).toMatchObject({ appearance: 'dark', checkUpdates: true });
  });

  it('keeps what was saved while the window was opening', async () => {
    w = await launch();
    await late('GET');
    const opened = w.page.waitForResponse((r) => r.url().endsWith('/v1/prefs') && r.request().method() === 'GET');
    await w.page.click('#footLog');
    await w.page.click('#openPrefs');
    await opened;
    await w.kept('open', 'log');
    await w.page.click('[data-ptab=appearance]');
    await w.page.click('#ppane-appearance label:has-text("Dark")');
    await expect.poll(saved).toMatchObject({ appearance: 'dark', panels: { open: 'log' } });
  });
});

describe.skipIf(!can)('what Preferences could not do', PAGE, () => {
  it('is said at the bottom when they are not open', async () => {
    w = await launch();
    await w.page.route('**/v1/prefs', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 500, json: { reason: 'the disk is full' } }) : r.continue()));
    await w.page.focus('#splitShell');
    await w.page.keyboard.press('ArrowRight');
    await w.sees('#footSays', /^your preferences could not be saved — the disk is full$/);
  });

  it('is in the Log when that was to look for a new version', async () => {
    w = await launch({ data: { 'prefs.json': JSON.stringify({ schema: 1, checkUpdates: true }) } });
    await w.page.route('**/v1/update', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: {} }) : r.fulfill({ status: 502, json: { reason: 'could not reach api.github.com' } })));
    await w.reload();
    await w.page.click('#footLog');
    await w.sees('#log', /nobody could say whether there is a new version.*could not reach api\.github\.com/s);
  });
});

describe.skipIf(!can)('downloading a newer version of the app', PAGE, () => {
  const update = { current: '0.5.0', latest: '9.9.9', newer: true, url: URL_OF_IT, installer: { name: 'k.dmg', size: 160_119_805, sha256: 'a' }, changes: [[{ text: 'A map.' }]] };
  const running = { version: '9.9.9', state: 'running', received: 80_000_000, size: 160_119_805 };
  const ready = { ...running, state: 'ready', received: 160_119_805, file: '/home/me/Downloads/k.dmg', next: 'Open it and drag it.', openLabel: 'Open' };

  /** The engine's side of it, by hand: `now` is what it says when asked. */
  async function engine(): Promise<{ now: { update?: object; download?: object }; did: string[] }> {
    const it = { now: {} as { update?: object; download?: object }, did: [] as string[] };
    await about(200, update, () => it.now);
    for (const what of ['download', 'open']) {
      await w.page.route('**/v1/update/' + what, (r) => {
        it.did.push(what);
        if (what === 'download') it.now = { update, download: running };
        return r.fulfill({ status: what === 'download' ? 202 : 200, json: it.now });
      });
    }
    return it;
  }

  it('says how big it is, how far it is, and what to do with it', async () => {
    const it = await engine();
    await w.page.click('#checkUpdate');
    await w.sees('#getUpdate', /^Download \(160 MB\)$/);
    expect(it.did).toEqual([]);
    // All of the address can be read.
    expect(await w.page.$eval('#updateUrl', (i) => i.scrollWidth <= i.clientWidth)).toBe(true);
    await w.page.click('#getUpdate');
    await w.sees('#updateAnswer', /Downloading 9\.9\.9/);
    expect(await w.page.$eval('#updateProgress', (p) => Math.round((p as HTMLProgressElement).position * 100))).toBe(50);
    expect([await w.page.isVisible('#getUpdate'), await w.page.isVisible('#checkUpdate')]).toEqual([false, false]);
    // Something to read while it does.
    await w.sees('#updateChanges li', /^A map\.$/);
    const point = (await w.page.$('#updateChanges li'))!;
    it.now = { update, download: ready };
    await w.sees('#updateAnswer', /k\.dmg is in your Downloads folder.*Open it and drag it\./);
    expect([await w.page.isVisible('#updateProgress'), await w.page.isVisible('#updateUrl'), await w.page.isVisible('#updateRest')]).toEqual([false, false, false]);
    // It has asked how far it is a few times by now, and what you were reading or selecting is still the same.
    expect(await point.evaluate((li) => li.isConnected)).toBe(true);
    expect(it.did).toEqual(['download']);
    await w.page.click('#getUpdate >> text=Open');
    await expect.poll(() => it.did).toEqual(['download', 'open']);
  });

  it('is still there when Preferences is opened again, and says why when it failed', async () => {
    const it = await engine();
    it.now = { update, download: running };
    await w.page.click('#prefsClose');
    await w.page.click('#openPrefs');
    await w.sees('#updateAnswer', /Downloading 9\.9\.9/);
    it.now = { update, download: { ...running, state: 'failed', reason: 'could not reach github.com: ENOTFOUND' } };
    await w.sees('#updateAnswer', /could not reach github\.com/);
    await w.sees('#getUpdate', /^Download \(160 MB\)$/);
  });

  it('is not offered where there is no installer, and the address is', async () => {
    const { installer, ...none } = update;
    await about(200, none);
    await w.page.click('#checkUpdate');
    await w.sees('#updateAnswer', /9\.9\.9 is out/);
    expect([installer.name, await w.page.isVisible('#getUpdate'), await w.page.inputValue('#updateUrl')]).toEqual(['k.dmg', false, URL_OF_IT]);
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

describe.skipIf(!can)('kubeconfig files', PAGE, () => {
  const config = (name: string, server: string): string => JSON.stringify({
    apiVersion: 'v1', kind: 'Config', clusters: [{ name, cluster: { server } }],
    contexts: [{ name, context: { cluster: name, user: name } }], users: [{ name, user: { token: 'other' } }],
  });
  const clusters = (): Promise<string[]> => w.page.$$eval('#tree .ctxname', (n) => n.map((x) => x.textContent ?? ''));
  const add = async (file: string): Promise<void> => { await w.page.fill('#kubeconfigPath', file); await w.page.click('#addKubeconfig'); };
  async function open(): Promise<string> {
    w = await launch({ contexts: [{ name: 'dev' }], rules: [{ match: '^get pods', stdout: 'NAME\nweb\n' }] });
    await w.page.route('**/v1/releases', (r) => r.fulfill({ status: 502, json: { reason: 'not in a test' } }));
    const file = path.join(w.dir, 'lab.conf');
    fs.writeFileSync(file, config('dev', 'https://lab.invalid:6443'));
    // What the page reads of the first cluster by itself signs in too, and would be counted below.
    for (const read of ['#kinds option', '#namespaces option']) await w.page.waitForSelector(read, { state: 'attached' });
    await w.page.click('#openPrefs');
    await w.page.click('[data-ptab=clusters]');
    await w.sees('#prefKubeconfigs', /kubeconfig.*1 cluster/s);
    return file;
  }

  it('can be added, used and taken out, and each is read on its own', async () => {
    const file = await open();
    await add('~/lab.conf');
    await w.sees('#prefKubeconfigs', /lab\.conf.*1 cluster/s);
    expect(await w.page.inputValue('#kubeconfigPath')).toBe('');
    await w.page.click('#prefsClose');
    expect(await clusters()).toEqual(['dev', 'dev (lab.conf)']);
    await w.page.click('#tree .ctxname >> text=dev (lab.conf)');
    await w.type('kubectl get pods');
    const before = w.signedInWith().length;
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    expect(new Set(w.signedInWith().slice(before))).toEqual(new Set([file]));
    await w.page.click('#openPrefs');
    await w.page.click('#prefKubeconfigs >> text=Remove');
    await expect.poll(clusters).toEqual(['dev']);
    // The app forgets where it is. The file is not the app's to delete.
    expect(fs.existsSync(file)).toBe(true);
  });

  it('can have its own kubectl, and picking one leaves the other preferences as they are', async () => {
    w = await launch();
    await w.page.click('#openPrefs');
    await w.page.click('[data-ptab=kubectl]');
    await w.page.waitForSelector('#prefTargets select');
    const saved = (): { appearance?: string; kubectl?: object } => JSON.parse(fs.readFileSync(w.dataFile('prefs.json'), 'utf8')) as object;
    await w.page.click('[data-ptab=appearance]');
    await w.page.click('#ppane-appearance label:has-text("Dark")');
    await expect.poll(() => fs.existsSync(w.dataFile('prefs.json')) && saved().appearance).toBe('dark');
    await w.page.click('[data-ptab=kubectl]');
    const other = await w.page.$eval('#prefTargets select option:last-child', (o) => (o as HTMLOptionElement).value);
    await w.page.selectOption('#prefTargets select', other);
    await expect.poll(() => Object.keys(saved().kubectl ?? {}).length).toBe(1);
    expect(saved().appearance).toBe('dark');
  });

  it('says what is wrong with one, and keeps what was typed', async () => {
    await open();
    await add('~/nothing.conf');
    await w.sees('#prefsStatus', /no such file/);
    expect(await w.page.inputValue('#kubeconfigPath')).toBe('~/nothing.conf');
    // Only the desktop app has a dialog to choose one in.
    expect(await w.page.isVisible('#chooseKubeconfig')).toBe(false);
  });

  it('is still told what is wrong when an earlier "saved" is over', async () => {
    await open();
    await w.page.click('[data-ptab=appearance]');
    await w.page.click('#ppane-appearance label:has-text("Dark")');
    await w.sees('#prefsStatus', /^saved$/);
    await w.page.click('[data-ptab=clusters]');
    await add('~/nothing.conf');
    await w.sees('#prefsStatus', /no such file/);
    await w.page.waitForTimeout(1700);
    expect(await w.page.textContent('#prefsStatus')).toMatch(/no such file/);
  });

  it('offers to add one when there is no cluster at all', async () => {
    w = await launch({ contexts: [] });
    await w.sees('#tree', /No cluster/);
    await w.page.click('#tree >> text=Add a kubeconfig');
    expect(await w.page.isVisible('#kubeconfigPath')).toBe(true);
  });

  it('is picked in a dialog in the desktop app', async () => {
    const file = await open();
    await w.page.click('#prefsClose');
    await w.page.route('**/v1/kubeconfigs', async (r) => {
      const got = await r.fetch();
      return r.fulfill({ json: { ...await got.json(), canChoose: true } });
    });
    await w.page.route('**/v1/kubeconfigs/choose', async (r) => {
      const url = r.request().url().replace('/choose', '');
      return r.fulfill({ response: await r.fetch({ url, postData: JSON.stringify({ file }) }) });
    });
    await w.page.click('#openPrefs');
    await w.page.click('#chooseKubeconfig');
    await w.sees('#prefKubeconfigs', /lab\.conf/);
  });
});
