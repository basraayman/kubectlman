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
/** Each row of the log: what is in it, and whether it is marked. */
const entries = (): Promise<[string, string][]> => w.page.$$eval('#stdout .entry', (rows) =>
  rows.map((r) => [r.textContent ?? '', r.classList.contains('bad') ? 'bad' : r.classList.contains('warn') ? 'warn' : '']));
const LONG = `level=info msg="${'finished scheduled compaction '.repeat(12)}"`;

describe.skipIf(!can)('a log', PAGE, () => {
  it('shows where each entry starts, and is still the text that was printed', async () => {
    const text = `${LONG}\nshort\n${LONG}\n`;
    await open({ rules: [{ match: '^logs', stdout: text }] });
    await run('kubectl logs web-1');
    expect(await entries()).toEqual([[`${LONG}\n`, ''], ['short\n', ''], [`${LONG}\n`, '']]);
    // Where each line on screen starts, and what separates one entry from the next.
    const first = await w.page.$eval('#stdout .entry', (row) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      const lefts = [...range.getClientRects()].filter((r) => r.width > 1).map((r) => Math.round(r.left));
      return { lefts, line: getComputedStyle(row).borderBottomWidth, height: row.getBoundingClientRect().height };
    });
    expect(first.lefts.length).toBeGreaterThan(1);
    for (const left of first.lefts.slice(1)) expect(left - first.lefts[0]!).toBeGreaterThan(12);
    expect(first.line).toBe('1px');
    expect((await w.page.locator('#stdout .entry').nth(1).boundingBox())!.height).toBeLessThan(first.height);
    // Selecting it by hand gives the lines back, with nothing between them.
    const selected = await w.page.evaluate(() => {
      getSelection()!.selectAllChildren(document.getElementById('stdout')!);
      return getSelection()!.toString();
    });
    expect(selected.trim()).toBe(text.trim());
  });

  it('keeps a stack trace, and JSON over several lines, in the entry they belong to', async () => {
    const trace = 'ERROR could not save\njava.lang.IllegalStateException: no\n\tat com.example.Shop.save(Shop.java:12)\n\tat com.example.Main.main(Main.java:3)\n';
    const json = '{\n  "msg": "hello"\n}\n';
    // Followed, because a finished log has JSON it cannot read line by line hidden until somebody asks.
    await open({ rules: [{ match: '^logs', chunks: [`${trace}\n${json}INFO after\n`] }] });
    await run('kubectl logs -f web-1');
    expect(await entries()).toEqual([
      ['ERROR could not save\n', 'bad'],
      [`${trace.slice(trace.indexOf('java'))}\n`, ''],
      [json, ''],
      ['INFO after\n', ''],
    ]);
  });

  it('does not take a level that is lined up on the right for the rest of the entry above it', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'DEBUG one\n INFO two\n WARN three\nERROR four\n' }] });
    await run('kubectl logs web-1');
    expect(await entries()).toEqual([['DEBUG one\n', ''], [' INFO two\n', ''], [' WARN three\n', 'warn'], ['ERROR four\n', 'bad']]);
  });

  it('is filtered by entry, so that an error brings its stack trace', async () => {
    await open({ rules: [{ match: '^logs', stdout: 'INFO a\nERROR b\n\tat Shop.save\n\tat Main.main\nINFO c\nINFO d\n' }] });
    await run('kubectl logs web-1');
    await w.page.fill('#filter', 'shop');
    expect(await entries()).toEqual([['ERROR b\n\tat Shop.save\n\tat Main.main\n', 'bad']]);
    expect(await w.page.textContent('#filterCount')).toBe('1 of 4');
  });

  it('is in parts when it is long, so that a new line is no more work than in a short one', async () => {
    const lines = Array.from({ length: 1100 }, (_, i) => `INFO ${i % 100 === 0 ? 'round' : 'line'} ${i}\n`);
    // The first part is full halfway through a line, and the rest of it comes later.
    await open({ rules: [{ match: '^logs', chunks: [`${lines.slice(0, 499).join('')}INFO li`, `ne 499\n${lines.slice(500).join('')}`] }] });
    await run('kubectl logs -f web-1');
    const parts = () => w.page.$$eval('#stdout .entries > div', (all) => all.map((part) => part.children.length));
    expect(await parts()).toEqual([500, 500, 100]);
    expect((await entries()).map(([text]) => text)).toEqual(lines);
    expect(await w.page.$eval('#stdout .entries > div', (part) => getComputedStyle(part).contain)).toBe('content');
    await w.page.fill('#filter', 'round');
    expect(await w.page.textContent('#filterCount')).toBe('11 of 1100');
    expect(await parts()).toEqual([11]);
  });

  it('marks what the program itself calls an error or a warning', async () => {
    const lines: [string, string][] = [
      ['{"level":"error","msg":"x"}', 'bad'],
      ['{"ts":1,"msg":"x","level":"warn"}', 'warn'],
      ['{"severity":"CRITICAL","message":"x"}', 'bad'],
      ['{"level":50,"msg":"pino"}', 'bad'],
      ['{"level":40,"msg":"pino"}', 'warn'],
      ['{"level":30,"msg":"pino"}', ''],
      ['{"level":"info","msg":"the last error was an hour ago"}', ''],
      ['{"level":"info","msg":"set level=error"}', ''],
      ['E1217 02:54:35.525023       1 authentication.go:75] "Unable to authenticate"', 'bad'],
      ['W1217 02:54:35.525023       1 reflector.go:75] "slow"', 'warn'],
      ['I1217 02:54:35.525023       1 allocator.go:278] updated', ''],
      ['time="2026-12-22T15:19:26Z" level=warning msg="x"', 'warn'],
      ['time=2026-12-22T15:19:26Z level=ERROR msg=x', 'bad'],
      ['2026-12-22 15:19:26,123 ERROR com.example.Shop - x', 'bad'],
      ['2026-12-22 15:19:26.123  WARN 1 --- [main] o.s.Boot : x', 'warn'],
      ['2026-12-22 15:19:26.123 [main] ERROR com.example.Shop - x', 'bad'],
      ['2026/12/22 15:19:26 [error] 31#31: *1 open() failed', 'bad'],
      ['2026/12/22 15:19:26 [notice] 1#1: start worker process', ''],
      ['ERROR:root:x', 'bad'],
      ['panic: runtime error: index out of range', 'bad'],
      ['2026-12-22T15:19:26.164690Z {"level":"error","msg":"with --timestamps"}', 'bad'],
      ['[pod/web-1/app] W1217 02:54:35.525023       1 x.go:1] "with --prefix"', 'warn'],
      ['retrying after an ERROR from upstream', ''],
      ['10.0.0.1 - - [22/Dec/2026:15:19:26 +0000] "GET /error HTTP/1.1" 200 12', ''],
      ['errors: 0, warnings: 0', ''],
    ];
    await open({ rules: [{ match: '^logs', stdout: lines.map(([l]) => l + '\n').join('') }] });
    await run('kubectl logs web-1');
    expect((await entries()).map(([, mark]) => mark)).toEqual(lines.map(([, mark]) => mark));
    // Also when they are left as they are.
    await w.page.click('text=As printed');
    expect(await entries()).toEqual(lines.map(([l, mark]) => [l + '\n', mark]));
  });

  it('is put together from whatever arrives, and can be filtered while it does', async () => {
    const chunks = ['on', 'e\ntw', 'o\n', '\tof two\nlevel=err', 'or three\n', 'level=error four'];
    await open({ rules: [{ match: '^logs', chunks, everyMs: 120, hang: true }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    const all = [['one\n', ''], ['two\n\tof two\n', ''], ['level=error three\n', 'bad'], ['level=error four', 'bad']];
    await expect.poll(entries).toEqual(all);
    await w.page.fill('#filter', 'level');
    expect(await entries()).toEqual(all.slice(2));
    await w.page.fill('#filter', '');
    expect(await entries()).toEqual(all);
    await w.page.click('#stopFollow');
    await w.sees('#runStatus', /stopped/);
    expect(await entries()).toEqual(all);
  });

  it('only touches its end when more arrives, also with a filter on', async () => {
    // Drawing 20,000 lines again for each new one had the page stand still for twelve seconds.
    await open({ rules: [{ match: '^logs', chunks: ['level=info a\nb\nlev', 'el=warn c\nd\n', '\tlevel of d\n', 'e'], everyMs: 700, hang: true }] });
    await w.type('kubectl logs -f web-1');
    await w.send();
    await w.sees('#stdout', /level=info a/);
    await w.page.fill('#filter', 'level');
    await expect.poll(() => w.page.textContent('#filterCount')).toMatch(/of/);
    await w.page.$eval('#stdout .entry', (n) => { n.id = 'same'; });
    await expect.poll(entries).toEqual([['level=info a\n', ''], ['level=warn c\n', 'warn'], ['d\n\tlevel of d\n', '']]);
    await expect.poll(() => w.page.textContent('#filterCount')).toBe('3 of 5');
    expect(await w.page.$$eval('#same', (n) => n.length)).toBe(1);
  });

  it('can be read one line to an entry, and stays that way', async () => {
    await open({ rules: [{ match: '^logs', stdout: `short\n${LONG}\nshort\n` }, { match: '^describe', stdout: 'Name: web-1\n' }] });
    await run('kubectl logs web-1');
    const look = (): Promise<{ widths: number; heights: number[]; sideways: boolean }> => w.page.$eval('#stdout', (n) => ({
      widths: new Set([...n.querySelectorAll('.entry')].map((c) => Math.round(c.getBoundingClientRect().width))).size,
      heights: [...new Set([...n.querySelectorAll('.entry')].map((c) => Math.round(c.getBoundingClientRect().height)))], sideways: n.scrollWidth > n.clientWidth,
    }));
    expect(await w.page.isChecked('#wrapLogs')).toBe(true);
    expect(await look()).toEqual({ widths: 1, heights: [expect.any(Number), expect.any(Number)], sideways: false });
    const saved = w.page.waitForResponse((r) => r.url().endsWith('/v1/prefs') && r.request().method() === 'PUT');
    await w.page.click('text=Wrap lines');
    await saved;
    expect(await look()).toEqual({ widths: 1, heights: [expect.any(Number)], sideways: true });
    await w.reload();
    await run('kubectl logs web-1');
    expect(await w.page.isChecked('#wrapLogs')).toBe(false);
    expect(await look()).toEqual({ widths: 1, heights: [expect.any(Number)], sideways: true });
    // The rest of what kubectl prints is text, and wraps.
    await run('kubectl describe pod web-1');
    await w.sees('#stdout', /Name: web-1/);
    expect([await w.page.isVisible('#wrapLogs'), await entries()]).toEqual([false, []]);
  });
});
