/** A log with more in it than text: which pod a line is of, when it was, and fields in JSON. */

import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

const run = async (command: string): Promise<void> => {
  await w.type(command);
  await w.send();
  await w.sees('#runStatus', /exit \d/);
};
const A = '[pod/web-589f44dc88-b9d9z/app] ', B = '[pod/web-589f44dc88-pwxrv/app] ';
const at = (second: string): string => `2026-12-29T10:41:${second}Z `;
/** One pod after the other, as kubectl prints them. */
const TOGETHER = [
  `${A}${at('07.1125')}{"level":"info","msg":"GET /products 200","took":14}`,
  `${A}${at('09.5')}{"level":"error","msg":"POST /order 502","order":58112,"error":"checkout did not answer","caller":{"file":"order.js"}}`,
  `${A}${at('12')}starting again`,
  `${B}${at('07.112')}{"level":"info","msg":"GET /cart 200"}`,
  `${B}${at('08.95')}WARN slow`,
  `${B}${at('08.96')}\tat Shop.save`,
].join('\n') + '\n';
const ALL = 'kubectl logs deploy/web --all-pods --timestamps';
/** What each row says, without the button and the time. */
const rows = (): Promise<string[]> => w.page.$$eval('#stdout .entry', (all) => all.map((n) => ['.who', '.level', '.says'].map((cell) => (n.querySelector<HTMLElement>(cell)?.innerText ?? '').trim()).filter(Boolean).join(' | ')));
const marks = (): Promise<string[]> => w.page.$$eval('#stdout .entry', (all) => all.map((n) => ['bad', 'warn'].find((c) => n.classList.contains(c)) ?? ''));
const IN_ORDER = [
  'web-pwxrv | INFO | GET /cart 200', 'web-b9d9z | INFO | GET /products 200', 'web-pwxrv | WARN slow\n\tat Shop.save',
  'web-b9d9z | ERROR | POST /order 502: checkout did not answer', 'web-b9d9z | starting again',
];

describe.skipIf(!can)('the logs of more than one pod', PAGE, () => {
  it('are one list in order of time, with whose each line is', async () => {
    await open({ rules: [{ match: '^logs', stdout: TOGETHER }] });
    await run(ALL);
    expect(await rows()).toEqual(IN_ORDER);
    expect(await marks()).toEqual(['', '', 'warn', 'bad', '']);
    const first = await w.page.$eval('#stdout .entry', (n) => {
      const d = new Date('2026-12-29T10:41:07.112Z'), two = (v: number): string => String(v).padStart(2, '0');
      const [time, pod] = ['.time', '.who'].map((s) => n.querySelector<HTMLElement>(s)!);
      return { time: time!.innerText.trim().endsWith(`${two(d.getHours())}:${two(d.getMinutes())}:07.112`), printed: time!.title.includes('2026-12-29T10:41:07.112Z'), pod: pod!.title };
    });
    expect(first).toEqual({ time: true, printed: true, pod: 'web-589f44dc88-pwxrv, container app' });
    // Each pod has a colour of its own, and the columns line up.
    const look = await w.page.$$eval('#stdout .entry', (all) => all.map((n) => [getComputedStyle(n.querySelector('.who')!).color, Math.round(n.querySelector('.says')!.getBoundingClientRect().left)] as const));
    expect(new Set(look.map(([colour]) => colour)).size).toBe(2);
    expect(new Set(look.map(([, left]) => left)).size).toBe(1);
  });

  it('are as they were printed when you want that, and that is what Copy has', async () => {
    await open({ rules: [{ match: '^logs', stdout: TOGETHER }] });
    await run(ALL);
    await w.page.evaluate(() => { document.execCommand = () => { document.body.dataset.copied = (document.activeElement as HTMLTextAreaElement).value; return true; }; });
    await w.page.click('#copyOut');
    await expect.poll(() => w.page.evaluate(() => document.body.dataset.copied)).toBe(TOGETHER);
    await w.page.click('text=As printed');
    expect(await w.page.textContent('#stdout')).toBe(TOGETHER);
    await w.page.click('text=As printed');
    expect(await rows()).toEqual(IN_ORDER);
  });

  it('can be about one pod, and about what went wrong', async () => {
    await open({ rules: [{ match: '^logs', stdout: TOGETHER }] });
    await run(ALL);
    expect(await w.page.$$eval('#logPod option', (all) => all.map((n) => n.textContent))).toEqual(['Both pods', 'web-b9d9z', 'web-pwxrv']);
    await w.page.selectOption('#logPod', { label: 'web-pwxrv' });
    expect(await rows()).toEqual([IN_ORDER[0], IN_ORDER[2]]);
    expect(await w.page.textContent('#filterCount')).toBe('2 of 5');
    await w.page.selectOption('#logPod', '');
    await w.page.selectOption('#logLevel', { label: 'Warnings and errors' });
    expect(await rows()).toEqual([IN_ORDER[2], IN_ORDER[3]]);
    await w.page.selectOption('#logLevel', { label: 'Errors' });
    expect(await rows()).toEqual([IN_ORDER[3]]);
    await w.page.fill('#filter', 'nowhere');
    expect(await rows()).toEqual([]);
    // It is of this result only.
    await run('kubectl logs deploy/other --all-pods');
    expect(await rows()).toHaveLength(5);
    expect(await w.page.inputValue('#logLevel')).toBe('');
  });

  it('get a line in its place when it arrives late, also in the middle of one', async () => {
    const chunks = [`${A}${at('01')}one\n${A}${at('03')}thr`, `ee\n${B}${at('02')}two\n`, `${B}${at('04')}\tof two\n${A}${at('05')}{"msg":"fi`, 've"}\n'];
    await open({ rules: [{ match: '^logs', chunks, everyMs: 150, hang: true }] });
    await w.type(`${ALL} -f`);
    await w.send();
    await expect.poll(rows).toEqual(['web-b9d9z | one', 'web-pwxrv | two\n\tof two', 'web-b9d9z | three', 'web-b9d9z | five']);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
    expect(await rows()).toEqual(['web-b9d9z | one', 'web-pwxrv | two\n\tof two', 'web-b9d9z | three', 'web-b9d9z | five']);
  });

  it('leave room for the command in a small window, and nothing falls off', async () => {
    await open({ viewport: { width: 900, height: 700 }, rules: [{ match: '^logs', stdout: TOGETHER }] });
    await run(`${ALL} --tail=1000 -n a-namespace-with-quite-a-name`);
    const look = await w.page.evaluate(() => {
      const pane = document.querySelector('#pane-response')!.getBoundingClientRect(), box = (n: Element) => n.getBoundingClientRect();
      return { line: Math.round(box(document.querySelector('#ranLine')!).height), log: box(document.querySelector('#stdout')!).height > 200,
        off: [...document.querySelectorAll('#resultHead > *')].filter((n) => (n as HTMLElement).checkVisibility() && box(n).right > pane.right).map((n) => n.id) };
    });
    expect(look.line).toBeLessThan(60);
    expect([look.log, look.off]).toEqual([true, []]);
  });

  it('name the container when there is more than one, and only that when it is all one pod', async () => {
    await open({ rules: [
      { match: '^logs pod/web', stdout: '[pod/web-1/app] a\n[pod/web-1/proxy] b\n' },
      { match: '^logs', stdout: `${A}a\n${B.replace('/app', '/proxy')}b\n` },
    ] });
    await run('kubectl logs pod/web-1 --all-containers --prefix');
    expect(await rows()).toEqual(['app | a', 'proxy | b']);
    expect(await w.page.$$eval('#logPod option', (all) => all.map((n) => n.textContent))).toEqual(['Both containers', 'app', 'proxy']);
    await run('kubectl logs deploy/web --all-pods --all-containers');
    expect(await rows()).toEqual(['web-b9d9z/app | a', 'web-pwxrv/proxy | b']);
  });
});

describe.skipIf(!can)('a line in JSON', PAGE, () => {
  it('is a sentence that opens to its fields', async () => {
    await open({ rules: [{ match: '^logs', stdout: `${TOGETHER}${A}${at('13')}{"level":30,"port":8080,"host":"::"}\n` }] });
    await run(ALL);
    // Without a message of its own it's all it has.
    expect((await rows()).at(-1)).toBe('web-b9d9z | INFO | port=8080 host=::');
    const button = w.page.locator('#stdout .entry.bad button');
    expect(await button.getAttribute('aria-expanded')).toBe('false');
    await button.click();
    expect(await button.getAttribute('aria-expanded')).toBe('true');
    expect(await w.page.$$eval('#stdout .entry.bad dt, #stdout .entry.bad dd', (all) => all.map((n) => n.textContent))).toEqual(['order', '58112', 'caller', '{"file":"order.js"}']);
    await button.click();
    expect(await w.page.isVisible('#stdout .entry.bad dl')).toBe(false);
    // What isn't JSON has nothing to open.
    expect(await w.page.locator('#stdout .entry.warn button').count()).toBe(0);
  });

  it('is read in the log of one pod too, whatever the program calls its fields', async () => {
    const lines: [string, string][] = [
      ['{"severity":"WARNING","message":"disk is filling up"}', 'WARN | disk is filling up'],
      ['{"level":50,"msg":"no","err":{"message":"refused","stack":"at a"}}', 'ERROR | no: refused'],
      ['{"@timestamp":"2026-12-29T10:41:07Z","log.level":"debug","message":"x"}', 'DEBUG | x'],
      ['not json', 'not json'], ['[1,2]', '[1,2]'],
      ['{"level":"info","msg":""}', 'INFO | msg='],
    ];
    await open({ rules: [{ match: '^logs', stdout: lines.map(([l]) => l + '\n').join('') }] });
    await run('kubectl logs web-1');
    expect(await rows()).toEqual(lines.map(([, said]) => said));
    // There's no pod to choose, and nothing to say whose it is.
    expect([await w.page.isVisible('#logPod'), await w.page.isVisible('#logLevel')]).toEqual([false, true]);
    // Its own order, because one program writes in the order things happened.
    await w.page.fill('#filter', 'disk');
    expect(await rows()).toEqual(['WARN | disk is filling up']);
  });

  it('is not marked up: what a program writes stays text', async () => {
    await open({ rules: [{ match: '^logs', stdout: '{"msg":"<img src=x onerror=alert(1)>","<b>":"<i>"}\n' }] });
    await run('kubectl logs web-1');
    expect(await rows()).toEqual(['<img src=x onerror=alert(1)>']);
    await w.page.click('#stdout .entry button');
    expect(await w.page.$$eval('#stdout dl', (all) => all.map((n) => [n.textContent, n.querySelector('b, i, img')]))).toEqual([['<b><i>', null]]);
  });
});

describe.skipIf(!can)('the log of one pod of more', PAGE, () => {
  const FOUND = 'Found 3 pods, using pod/web-589f44dc88-b9d9z\n';

  it('says so, and has a button for all of them', async () => {
    await open({ rules: [{ match: '--all-pods', stdout: TOGETHER }, { match: '^logs', stdout: 'one\n', stderr: FOUND }] });
    await run('kubectl logs deploy/web -n shop');
    await w.sees('#onePod', /This is only web-589f44dc88-b9d9z, one of 3 pods\./);
    await w.page.click('#onePod button');
    await expect.poll(rows).toEqual(IN_ORDER);
    expect(await w.page.inputValue('#literal')).toBe('kubectl logs deploy/web -n shop --all-pods --timestamps --tail=1000');
    expect(await w.page.isVisible('#onePod')).toBe(false);
  });

  it('leaves out what is there already, and has no button behind a pipe', async () => {
    await open({ rules: [{ match: '--all-pods', stdout: TOGETHER }, { match: '^logs', stdout: 'one\n', stderr: FOUND, hang: true }] });
    await w.type('kubectl logs -f deploy/web --tail=5');
    await w.send();
    await w.page.click('#onePod button');
    await expect.poll(() => w.page.inputValue('#literal')).toBe('kubectl logs -f deploy/web --tail=5 --all-pods --timestamps --max-log-requests=50');
    w.rules([{ match: '^logs', stdout: 'one\n', stderr: FOUND }]);
    await w.page.click('#newTab');
    await run('kubectl logs deploy/web | grep one');
    expect(await w.page.isVisible('#onePod')).toBe(false);
  });
});
