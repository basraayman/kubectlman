import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Rule, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const shown = (selector: string): Promise<boolean> => w.page.isVisible(selector);
const height = (selector: string): Promise<number> => w.page.$eval(selector, (n) => Math.round(n.getBoundingClientRect().height));
const press = (key: string): Promise<void> => w.page.keyboard.press(key);
/** What each line of the Log says, without what is folded away under it. */
const lines = (): Promise<string[]> => w.page.$$eval('#log .logline', (all) => all
  .filter((n) => (n as HTMLElement).offsetParent !== null).map((n) => (n as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));
const line = async (about: RegExp): Promise<string | undefined> => (await lines()).find((l) => about.test(l));
const run = async (command: string): Promise<void> => { await w.type(command); await w.send(); };
const FORBIDDEN: Rule = { match: '^get ns -o name', stderr: 'Error from server (Forbidden): namespaces is forbidden\n', exit: 1 };

describe.skipIf(!can)('the panel at the bottom', PAGE, () => {
  it('is shut until somebody opens it, and is the next time as it was left', async () => {
    await open();
    expect(await shown('#panel')).toBe(false);
    await w.page.click('#footLog');
    expect([await shown('#log'), await shown('#problemsPane')]).toEqual([true, false]);
    await w.page.click('#footLog');
    expect(await shown('#panel')).toBe(false);
    await press('ControlOrMeta+j');
    expect(await shown('#log')).toBe(true);
    await w.page.click('#panel [data-panel=problems]');
    expect([await shown('#log'), await shown('#problemsPane')]).toEqual([false, true]);
    await w.kept('open', 'problems');
    await w.reload();
    await expect.poll(() => shown('#problemsPane')).toBe(true);
    await w.page.click('#panelClose');
    expect(await shown('#panel')).toBe(false);
  });

  it('is as high as somebody makes it, and never covers the bar', async () => {
    await open();
    await w.page.click('#footLog');
    const first = await height('#panel');
    const bar = (await w.page.locator('#footLog').boundingBox())!;
    const handle = (await w.page.locator('#splitPanel').boundingBox())!;
    await w.page.mouse.move(handle.x + 200, handle.y + 3);
    await w.page.mouse.down();
    await w.page.mouse.move(handle.x + 200, handle.y - 117, { steps: 4 });
    await w.page.mouse.up();
    const higher = await height('#panel');
    expect(Math.abs(higher - first - 120)).toBeLessThan(6);
    await w.kept('bottom', await w.page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue('--panel-h'))));
    await w.reload();
    await expect.poll(() => height('#panel')).toBe(higher);
    await w.page.focus('#splitPanel');
    await press('ArrowUp');
    expect(await height('#panel')).toBeGreaterThan(higher);
    await w.page.mouse.move(handle.x + 200, (await w.page.locator('#splitPanel').boundingBox())!.y + 3);
    await w.page.mouse.down();
    await w.page.mouse.move(handle.x + 200, 0, { steps: 4 });
    await w.page.mouse.up();
    expect(await w.page.locator('#footLog').boundingBox()).toEqual(bar);
    expect(await w.page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
    await w.page.dblclick('#splitPanel');
    expect(await height('#panel')).toBe(first);
  });

  it('leaves room to work in the window at its smallest', async () => {
    await open({ viewport: { width: 960, height: 600 }, data: { 'prefs.json': JSON.stringify({ schema: 1, panels: { rail: 560, open: 'log' } }) } });
    await expect.poll(() => shown('#log')).toBe(true);
    for (const id of ['#logFilter', '#logShow', '#logCopy', '#logClear', '#panelClose', '#footLog', '#send']) {
      const box = (await w.page.locator(id).boundingBox())!;
      expect([id, box.x >= 560, box.x + box.width <= 960, box.y + box.height <= 600]).toEqual([id, id !== '#footLog', true, true]);
    }
    expect(await height('#pane-response')).toBeGreaterThan(90);
  });
});

describe.skipIf(!can)('the Log', PAGE, () => {
  const post = (path: string, body: object): Promise<Response> => fetch(new URL(path, w.page.url()), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fs.readFileSync(w.dataFile('token'), 'utf8').trim()}` },
    body: JSON.stringify(body),
  });
  const byAssistant = (text: string): Promise<Response> => post('/v1/run', { text, targetId: 'dev', origin: { assistant: true } });

  it('has every command: who it was for, where it went and how it ended', async () => {
    await open({ rules: [{ match: '^delete pod gone', stderr: 'Error from server (NotFound): pods "gone" not found\n', exit: 1 }] });
    await run('kubectl get pods');
    await w.sees('#runStatus', /exit 0/);
    await byAssistant('get pods -n shop');
    await run('kubectl delete pod gone');
    await w.page.click('#confirmRun');
    await w.sees('#runStatus', /exit 1/);
    await w.page.click('#footLog');
    expect(await w.page.innerText('#logAbout')).toMatch(/^kubectlman \d+\.\d+\.\d+\S* on \w+ \w+, /);
    expect(await line(/get pods$|get pods dev/)).toMatch(/^\d\d:\d\d:\d\d you kubectl get pods dev \d+(\.\d)? m?s$/);
    expect(await line(/get pods -n shop/)).toMatch(/assistant kubectl get pods -n shop dev/);
    // What the app asked by itself is there for who wants it.
    expect((await lines()).join('\n')).not.toContain('api-resources');
    await w.page.selectOption('#logShow', { label: 'Everything, also what the app asked' });
    expect(await line(/api-resources/)).toMatch(/ app kubectl api-resources/);
    const deletes = (await lines()).filter((l) => l.includes('delete pod gone'));
    expect(deletes).toEqual([
      expect.stringMatching(/you kubectl delete pod gone dev asked first$/),
      expect.stringMatching(/you kubectl delete pod gone dev exit 1 · \d+ ms Error from server \(NotFound\): pods "gone" not found$/),
    ]);
  });

  it('shows a command while it runs, and on the same line how it ended', async () => {
    await open({ rules: [{ match: '^get pods', delayMs: 1500, stdout: 'NAME\nweb-1\n' }] });
    await w.page.click('#footLog');
    await run('kubectl get pods');
    await expect.poll(() => line(/you kubectl get pods/)).toMatch(/running…$/);
    await expect.poll(() => line(/you kubectl get pods/)).toMatch(/ \d\.\d s$/);
    expect((await lines()).filter((l) => /you kubectl get pods/.test(l))).toHaveLength(1);
  });

  it('folds away what a command only warned about, and what the app could not read', async () => {
    await open({ rules: [
      { match: '^get pods', stdout: 'NAME\nweb-1\n', stderr: 'Warning: this is old\n' },
      { match: '^get --raw /apis$', stderr: 'no such luck\n', exit: 1 },
    ] });
    await run('kubectl get pods');
    await w.sees('#runStatus', /exit 0/);
    await w.page.click('#footLog');
    expect(await line(/you kubectl get pods/)).not.toMatch(/this is old/);
    await w.page.selectOption('#logShow', { label: 'Everything, also what the app asked' });
    await expect.poll(() => line(/raw \/apis /)).toMatch(/exit 1 · \d+ ms$/);
    await w.page.click('#log summary:has-text("kubectl get pods")');
    await expect.poll(() => line(/you kubectl get pods/)).toMatch(/Warning: this is old/);
  });

  it('shows less when somebody asks for less', async () => {
    // Nothing in it that waits, or the app goes on to ask why.
    await open({ rules: [{ match: '^get nodes', stderr: 'no nodes for you\n', exit: 1 }, { match: '^get pods$', stdout: 'NAME    AGE\nweb-1   4d\n' }] });
    await run('kubectl get pods');
    await w.sees('#runStatus', /exit 0/);
    await run('kubectl get nodes');
    await w.sees('#runStatus', /exit 1/);
    await w.page.click('#footLog');
    await w.quiet();
    expect((await lines()).map((l) => l.replace(/^\S+ /, '')).sort()).toEqual([
      expect.stringMatching(/^not everything about dev/), expect.stringMatching(/^you kubectl get nodes/), expect.stringMatching(/^you kubectl get pods/),
    ]);
    await w.page.selectOption('#logShow', { label: 'What went wrong' });
    expect((await lines()).filter((l) => l.includes(' you '))).toEqual([expect.stringMatching(/get nodes/)]);
    await w.page.selectOption('#logShow', { label: 'Everything, also what the app asked' });
    expect((await lines()).length).toBeGreaterThan(3);
    await w.page.fill('#logFilter', 'FOR YOU');
    expect(await lines()).toEqual([expect.stringMatching(/no nodes for you/)]);
    // Also for what comes in while it is on.
    await run('kubectl get pods');
    await w.sees('#runStatus', /exit 0/);
    expect(await lines()).toHaveLength(1);
  });

  it('goes on at its end, unless somebody looks further back', async () => {
    await open({ data: { 'prefs.json': JSON.stringify({ schema: 1, panels: { bottom: 12, open: 'log' } }) } });
    await expect.poll(() => shown('#log')).toBe(true);
    const below = (): Promise<number> => w.page.$eval('#log', (n) => Math.round(n.scrollHeight - n.clientHeight - n.scrollTop));
    await run('kubectl get pods');
    // Once the app has read what the cluster offers, there is more than fits.
    await expect.poll(() => w.page.$eval('#log', (n) => n.scrollHeight > n.clientHeight + 40)).toBe(true);
    const heights = await w.page.$$eval('#log .logline', (all) => all.map((n) => n.firstElementChild!.getBoundingClientRect().height));
    expect(heights.filter((h) => h > 24)).toEqual([]);
    await expect.poll(below).toBeLessThan(3);
    await w.page.$eval('#log', (n) => { n.scrollTop = 0; });
    await run('kubectl get pods -n shop');
    await expect.poll(() => line(/you kubectl get pods -n shop/)).toMatch(/ms$/);
    expect(await w.page.$eval('#log', (n) => n.scrollTop)).toBe(0);
  });

  it('starts without what the app asked by itself, unless that could not run at all', async () => {
    await open();
    await run('kubectl get pods');
    await w.sees('#runStatus', /exit 0/);
    await w.page.click('#footLog');
    await w.quiet();
    expect((await lines()).filter((l) => l.includes(' app '))).toEqual([]);
    // No room for the socket that every command goes through.
    fs.chmodSync(w.dir, 0o555);
    try {
      await post('/v1/targets/dev/skew', {});
      await expect.poll(() => line(/ app /)).toMatch(/app kubectl version -o json dev did not run/);
    } finally { fs.chmodSync(w.dir, 0o755); }
  });

  it('is copied as text with what somebody else asks first on top, and is cleared', async () => {
    await open({ rules: [{ match: '^get nodes', stderr: 'no nodes\nfor you\n', exit: 1 }] });
    await run('kubectl get nodes');
    await w.sees('#runStatus', /exit 1/);
    await w.page.click('#footLog');
    // Only this one. The app has something to say as well, and how soon depends on the computer.
    await w.page.fill('#logFilter', 'for you');
    await expect.poll(lines).toEqual([expect.stringMatching(/you kubectl get nodes dev exit 1/)]);
    // Not the clipboard of whoever is running this.
    await w.page.evaluate(() => {
      document.execCommand = () => { (window as any).copied = (document.activeElement as HTMLTextAreaElement).value; return true; };
    });
    await w.page.click('#logCopy');
    await w.sees('#logCopy', /Copied/);
    expect(await w.page.evaluate(() => (window as any).copied)).toMatch(/^kubectlman .*\n\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}you {2}kubectl get nodes {2}dev {2}exit 1 · \d+ ms\n {4}no nodes\n {4}for you\n$/);
    await w.page.fill('#logFilter', '');
    await w.quiet();
    const were = await lines();
    expect(were.length).toBeGreaterThan(0);
    await w.page.click('#logClear');
    // What still ran then stays. The app may have something new to say, and that is another line.
    await expect.poll(async () => (await lines()).filter((l) => were.includes(l))).toEqual([]);
    expect(await shown('#logAbout')).toBe(true);
    await run('kubectl get pods');
    await expect.poll(() => line(/you kubectl get pods/)).toBeDefined();
  });

  it('never reads what a command says as markup', async () => {
    await open({ rules: [{ match: '^get nodes', stderr: '<img src=x onerror="document.title=1">\n', exit: 1 }] });
    await run('kubectl get nodes -l "a=<b>x</b>"');
    await w.sees('#runStatus', /exit 1/);
    await w.page.click('#footLog');
    expect(await line(/get nodes/)).toMatch(/<b>x<\/b>.*<img src=x/);
    expect(await w.page.$$eval('#panel img, #log b', (n) => n.length)).toBe(0);
  });
});

describe.skipIf(!can)('the bar at the bottom', PAGE, () => {
  it('says what went wrong until somebody looks, and how often', async () => {
    await open({ rules: [FORBIDDEN] });
    await w.page.click('.nsread');
    await w.sees('#footSays', /^the namespaces of dev could not be listed — your account may not list/);
    expect([await shown('#footSays'), await w.page.textContent('#logUnseen')]).toEqual([true, '1']);
    await expect.poll(() => w.page.getAttribute('.nsread', 'aria-busy')).toBe('false');
    await w.page.click('.nsread');
    await w.sees('#logUnseen', /^2$/);
    // It says so in the line itself, and a click on it shows it in the Log.
    await w.page.click('#footSays');
    expect(await line(/could not be listed/)).toMatch(/your account may not list the namespaces/);
    expect([await shown('#logUnseen'), await shown('#footSays')]).toEqual([false, false]);
  });

  it('says what went well for a moment, and leaves it in the Log', async () => {
    await open({ data: { 'collections/mine-1.yaml': JSON.stringify({ schema: 1, name: 'Mine', items: [] }) } });
    await w.page.clock.install();
    await w.page.click('.collhead .more');
    await w.page.click('.menu >> text=Export');
    await w.sees('#footSays', /^exported mine-1\.yaml/);
    expect([await shown('#footSays'), await shown('#logUnseen')]).toEqual([true, false]);
    await w.page.clock.fastForward(20_000);
    await expect.poll(() => shown('#footSays')).toBe(false);
    await w.page.click('#footLog');
    expect(await line(/exported mine-1/)).toMatch(/the file as it is on disk/);
  });

  it('leaves out a command of yours that failed, which the Response shows', async () => {
    await open({ rules: [{ match: '^get nodes', stderr: 'no\n', exit: 1 }] });
    await run('kubectl get nodes');
    await w.sees('#runStatus', /exit 1/);
    expect([await shown('#footSays'), await shown('#logUnseen')]).toEqual([false, false]);
  });

  it('tells when the app itself could not do something, which nobody would see otherwise', async () => {
    await open();
    fs.rmSync(w.dataFile('runs'), { recursive: true, force: true });
    fs.writeFileSync(w.dataFile('runs'), 'not a folder');
    await run('kubectl get pods');
    await w.sees('#runStatus', /exit 0/);
    await w.page.waitForSelector('#logUnseen', { state: 'visible' });
    await w.page.click('#footSays');
    expect(await line(/this run is not in History/)).toMatch(/EEXIST|ENOTDIR/);
  });
});

describe.skipIf(!can)('Problems', PAGE, () => {
  const SCHEMAS: Rule[] = [
    { match: '^get --raw /openapi/v3$', stdout: JSON.stringify({ paths: { 'api/v1': { serverRelativeURL: '/openapi/v3/api/v1?hash=AB12' } } }) },
    { match: '^get --raw /openapi/v3/api/v1', stdout: JSON.stringify({ components: { schemas: { 'io.k8s.api.core.v1.ConfigMap': {
      type: 'object',
      properties: { apiVersion: { type: 'string' }, kind: { type: 'string' }, metadata: { type: 'object', properties: { name: { type: 'string' } } }, data: { type: 'object', additionalProperties: { type: 'string' } } },
      'x-kubernetes-group-version-kind': [{ group: '', kind: 'ConfigMap', version: 'v1' }],
    } } } }) },
  ];
  /** Not typed: Monaco would indent it. */
  const edit = async (text: string): Promise<void> => {
    await w.page.click('[data-tab=editor]');
    await w.page.waitForSelector('#editorHost .view-lines');
    await w.page.evaluate((t) => (window as any).monaco.editor.getModels()[0].setValue(t), text);
  };
  const MAP = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app\ndatta:\n  a: b\n';

  it('are counted in the bar, and a click on one goes to its place', async () => {
    await open({ rules: SCHEMAS });
    await edit(MAP);
    await w.sees('#problemCount', /^1$/);
    await w.page.click('#footProblems');
    await w.sees('#problemsAbout', /^Checked against the schemas of dev\.$/);
    await w.sees('#problems', /^line 5\s*the v1 schema for ConfigMap describes no field datta$/);
    await w.page.click('#problems .problem');
    await w.page.keyboard.type('here-');
    await w.sees('#editorHost', /name:\sapp\s*here-datta/);
    await edit(MAP.replace('datta', 'data'));
    await w.sees('#problemCount', /^none$/);
    expect(await w.page.$$eval('#problems .problem', (n) => n.length)).toBe(0);
  });

  it('do not say that there are none when nothing could look for them', async () => {
    await open();
    await edit(MAP);
    await w.sees('#problemCount', /^not checked$/);
    await w.page.click('#footProblems');
    await w.sees('#problemsAbout', /^Not checked against a schema\. ConfigMap: /);
    // A document that is not even YAML has a problem without one.
    await edit('a: [1\nb: 2\n');
    await w.sees('#problemCount', /^\d/);
  });

  it('say which part of the manifest nobody looked at', async () => {
    await open({ rules: SCHEMAS });
    await edit(`${MAP.replace('datta', 'data')}---\napiVersion: example.com/v1\nkind: Widget\nmetadata:\n  name: w\n`);
    await w.sees('#problemCount', /^not all checked$/);
    await w.page.click('#footProblems');
    await w.sees('#problemsAbout', /^1 of 2 documents is checked against the schemas of dev\. Widget: /);
  });

  it('are those of the tab in front', async () => {
    await open({ rules: SCHEMAS });
    await edit(MAP);
    await w.page.click('#footProblems');
    await w.sees('#problems', /datta/);
    await w.page.click('#newTab');
    await w.sees('#problemCount', /^$/);
    expect(await w.page.$$eval('#problems .problem', (n) => n.length)).toBe(0);
    await w.sees('#problemsAbout', /no manifest in this tab/);
    await w.page.click('.reqname >> nth=0');
    await w.sees('#problems', /datta/);
    await w.sees('#problemCount', /^1$/);
  });

  it('are looked for again on another cluster', async () => {
    await open({ contexts: [{ name: 'dev' }, { name: 'prod' }], current: 'dev', rules: SCHEMAS });
    await edit(MAP);
    await w.page.click('#footProblems');
    await w.sees('#problemsAbout', /schemas of dev/);
    await w.page.selectOption('#targetPick', 'prod');
    await w.sees('#problemsAbout', /schemas of prod/);
  });
});
