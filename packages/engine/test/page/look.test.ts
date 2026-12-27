import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { shop } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, launch, listOf, PAGE, podThatWaits, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

/** WCAG contrast of an element's text on what is actually painted behind it. */
const contrast = (selector: string): Promise<number> => w.page.$eval(selector, (node) => {
  const read = (c: string): number[] => (c.match(/[\d.]+/g) ?? []).map(Number);
  const light = (c: number[]): number => {
    const [r, g, b] = c.slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  let at: Element | null = node;
  while (at && (read(getComputedStyle(at).backgroundColor)[3] ?? 1) === 0) at = at.parentElement;
  const [a, b] = [light(read(getComputedStyle(node).color)), light(read(getComputedStyle(at!).backgroundColor))].sort((x, y) => y - x);
  return (a! + 0.05) / (b! + 0.05);
});

describe.skipIf(!can)('what is on screen can be read', PAGE, () => {
  it.each(['light', 'dark'])('in the %s theme', async (appearance) => {
    await open({ data: { 'prefs.json': JSON.stringify({ schema: 1, appearance }) }, rules: [
      { match: '^get nodes', stderr: 'no\n', exit: 1 },
      { match: '^get pods -n default$', stdout: ['NAME    READY   STATUS              RESTARTS   AGE', ...[1, 2, 3].map((n) => `web-${String(n)}   0/1     ContainerCreating   0          5s`), ''].join('\n') },
      { match: '^get pods/', stdout: listOf([podThatWaits('web-1', 'ErrImagePull'), podThatWaits('web-2', 'ContainerCreating'), podThatWaits('web-3', '')]) },
    ] });
    await w.type('kubectl get nodes');
    await w.send();
    await w.sees('#runStatus', /exit 1/);
    await w.type('kubectl get pods -n shop');
    await w.page.click('.nsread');
    await w.sees('#tree', /kube-system/);
    await w.page.click('.node.child:has-text("default")');
    await w.sees('#caps', /Pod/);
    await w.page.click('#newTab');
    await w.type('kubectl get pods -n default');
    await w.send();
    await w.sees('#rows', /by now/);
    expect(await w.page.getAttribute('html', 'data-theme')).toBe(appearance);
    await w.page.click('#footLog');
    const low: string[] = [];
    for (const s of [
      '.node.ctx.on', '.ctxrow.on .nsread', '.node.child.on', '.node.child.on .kind', '.node.child:not(.on)', '.server',
      '#capWhat', '#capWhy', '.tab:not(.on)', '.pane h3', '#runStatus', '.ranon',
      '.reqtab.on .reqname', '.reqtab:not(.on) .reqname', '#rows th', '.rowname', '#send',
      '.ways .stuck', '.ways .starting', '.reason .stuck b', '.reason .starting b', '.reason .ready b', '.reason .stuck',
      '#footProblems', '#footLog', '#logAbout', '#logShow', '.logline .at', '.logline .who', '.logline .what', '.logline.quiet .what',
      '.logline .where', '.logline .how', '.logline.bad .how', '.logline.bad pre',
    ]) {
      const c = await contrast(s);
      if (c < 4.5) low.push(`${s} ${c.toFixed(2)}`);
    }
    expect(low).toEqual([]);
    // Nothing that has to be read is smaller than this.
    const small = await w.page.evaluate(() => {
      const found = new Set<string>();
      const all = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (all.nextNode()) {
        const at = all.currentNode.parentElement!;
        if (all.currentNode.textContent!.trim().length < 2 || at.getClientRects().length === 0) continue;
        const size = Number.parseFloat(getComputedStyle(at).fontSize);
        if (size < 11) found.add(`${at.tagName}.${at.className} ${size}`);
      }
      return [...found];
    });
    expect(small).toEqual([]);
  });

  it('with the whole name of the command and of the namespace in their fields', async () => {
    await open({ contexts: [{ name: 'dev', namespace: 'kubernetes-dashboard' }] });
    await w.type('kubectl delete pod web-1 -n kubernetes-dashboard');
    await expect.poll(() => w.page.inputValue('#fNamespace')).toBe('kubernetes-dashboard');
    expect(await w.page.$eval('#fNamespace', (n) => n.scrollWidth <= n.clientWidth)).toBe(true);
    expect(await w.page.$eval('#fVerb', (n) => (n as HTMLSelectElement).selectedOptions[0]!.textContent)).toBe('delete…');
  });

  it.each([180, 264])('with symbols that can be seen and hit, in a sidebar of %i pixels', async (rail) => {
    await open({ data: { 'prefs.json': JSON.stringify({ schema: 1, panels: { rail, cluster: 40 } }) } });
    await expect.poll(async () => Math.round((await w.page.locator('.rail').boundingBox())!.width)).toBe(rail);
    expect((await w.page.textContent('#openPrefs'))!.trim()).toBe('Preferences');
    for (const id of ['#refreshTargets', '#refreshRail', '.ctxrow .nsread', '#openPrefs']) {
      const box = (await w.page.locator(id).boundingBox())!;
      const symbol = (await w.page.locator(`${id} svg`).boundingBox())!;
      expect([id, box.width >= 24, box.height >= 24, symbol.width >= 14]).toEqual([id, true, true, true]);
      if (id !== '#openPrefs') expect([id, box.x + box.width <= rail]).toEqual([id, true]);
      expect(await w.page.locator(id).getAttribute('title'), id).toMatch(/refresh|preferences/i);
    }
  });

  it('with Send in the window at its smallest, and room to type', async () => {
    await open({ viewport: { width: 960, height: 600 }, contexts: [{ name: 'arn:aws:eks:eu-west-1:123456789012:cluster/production-blue' }] });
    for (const id of ['#send', '#targetPick', '#envPick', '#literal']) {
      const box = await w.page.locator(id).boundingBox();
      expect([id, box!.x + box!.width <= 960, box!.y + box!.height <= 600]).toEqual([id, true, true]);
    }
    expect((await w.page.locator('#literal').boundingBox())!.width).toBeGreaterThan(480);
    expect(await w.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(960);
  });

  it('with room for the resource and the name, however long the flags are', async () => {
    await open();
    const long = `--field-selector=status.podIP=10.1.0.7,metadata.name=${'web-'.repeat(30)}1`;
    for (const [width, height] of [[1280, 820], [960, 600]] as const) {
      await w.page.setViewportSize({ width, height });
      for (const more of ['-o wide', '-A', `-A ${long}`, `-A --sort-by=.metadata.creationTimestamp ${long}`, `-o custom-columns=${'NAME:.metadata.name,'.repeat(9)}X:.x`, '-o wide']) {
        await w.type(`kubectl get pods web-1 ${more}`);
        const at = await w.page.$$eval('#fKind, #fName, #fNamespace, #fOutput, .chip', (all) => all.map((n) => n.getBoundingClientRect()).map((r) => [r.width, r.right]));
        expect([width, more, at.filter(([wide, right], i) => right! > width || (i < 2 && wide! < 80))]).toEqual([width, more, []]);
        expect([width, more, at[3]![0]! < 260]).toEqual([width, more, true]);
      }
    }
  });
});

describe.skipIf(!can)('a map', PAGE, () => {
  it('has a row above it where nothing lies on top of something else, also in the smallest window', async () => {
    const name = 'arn:aws:eks:eu-west-1:123456789012:cluster/production-blue';
    await open({ viewport: { width: 960, height: 600 }, contexts: [{ name, namespace: 'shop' }], rules: clusterOf(shop) });
    await w.page.click('[aria-label="More for the namespace shop"]');
    await w.page.click('.menu :text("Show as a map")');
    await w.sees('#mapRead', /53 objects, read just now/);
    for (const width of [960, 1100, 1280]) {
      await w.page.setViewportSize({ width, height: 600 });
      const row = await w.page.$$eval('.work .context > *', (all) => all.map((n) => ({ id: n.id || n.textContent, box: n.getBoundingClientRect() })).filter(({ box }) => box.width > 0)
        .map(({ id, box }) => ({ id, left: box.left, right: box.right, high: box.height })));
      const wrong = row.filter(({ right, high }, i) => high > 40 || right > (row[i + 1]?.left ?? width)).map(({ id }) => id);
      expect([width, wrong]).toEqual([width, []]);
      expect(await w.page.$eval('#mapRead', (n) => n.scrollWidth <= n.clientWidth)).toBe(true);
    }
  });
});

describe.skipIf(!can)('a row of history', PAGE, () => {
  it('goes back to the cluster it ran on, and says which that was', async () => {
    await open({ contexts: [{ name: 'dev' }, { name: 'stage' }], current: 'stage' });
    await w.type('kubectl get pods -n shop');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.page.selectOption('#targetPick', 'dev');
    await w.type('kubectl get nodes');
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /get pods -n shop.*stage/);
    await w.page.click('#historyList .node');
    expect(await w.page.inputValue('#targetPick')).toBe('stage');
    expect(await w.page.inputValue('#literal')).toBe('kubectl get pods -n shop');
  });

  it('has a date when it was not today', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    const today = new Date();
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /\d:\d\d/);
    const month = today.toLocaleDateString('en-US', { month: 'short' });
    expect(await w.page.textContent('#historyList')).not.toContain(month);
    await w.page.clock.setFixedTime(new Date(today.getTime() + 5 * 86_400_000));
    await w.page.click('#refreshRail');
    await w.sees('#historyList', new RegExp(`${month}.*${today.getDate()}|${today.getDate()}.*${month}`));
  });

  it('turns up when an assistant ran it, with who it was, once somebody looks', async () => {
    await open();
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /Nothing yet/);
    const elsewhere = await fetch(new URL('/v1/run', w.page.url()), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fs.readFileSync(w.dataFile('token'), 'utf8').trim()}` },
      body: JSON.stringify({ text: 'get pods -n shop', targetId: 'dev', origin: { assistant: true } }),
    });
    expect(elsewhere.status).toBe(200);
    await w.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await w.sees('#historyList', /get pods -n shop.*assistant/);
    // Coming back with nothing new leaves the rows alone: the click that brought the window to the
    // front is on one of them.
    await w.page.evaluate(() => { document.querySelector('#historyList .node')!.id = 'same'; window.dispatchEvent(new Event('focus')); });
    await w.page.waitForTimeout(300);
    expect(await w.page.$$eval('#same', (n) => n.length)).toBe(1);
  });

  it('does not call a stopped command a failure', async () => {
    await open({ rules: [{ match: '^describe', hang: true }] });
    await w.type('kubectl describe pod web');
    await w.send();
    await w.asked('describe pod web');
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
    await w.page.click('[data-rail=history]');
    await w.sees('#historyList', /stopped/);
    expect(await w.page.$$eval('.hist-bad', (n) => n.length)).toBe(0);
  });
});
