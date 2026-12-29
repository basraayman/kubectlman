import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

/** Not all of `#terminal`: xterm keeps its stylesheet in there, and that has words in it too. */
const SCREEN = '#terminal .xterm-rows';
const SHELL = { match: '^exec', shell: true };
/** Send a command that asks for a terminal, and say yes. */
const connect = async (command = 'kubectl exec -it web-1 -- sh'): Promise<void> => {
  await w.type(command);
  await w.sees('#send', /Connect/);
  await w.send();
  await w.page.click('#confirmRun');
};
const keys = (text: string): Promise<void> => w.page.keyboard.type(text);

describe.skipIf(!can)('a shell in a pod', PAGE, () => {
  it('opens from a row, asks first, takes what is typed and ends with the shell', async () => {
    await open({ rules: [SHELL] });
    await w.type('kubectl get pods -n shop');
    await w.send();
    await w.page.click('.rowname >> text=web-1');
    await w.page.click('[role=menu] >> text=Shell');
    await w.sees('#confirmArgv', /exec.*pods\/web-1.*shop.*sh/);
    expect(w.ran().some((c) => c.startsWith('exec'))).toBe(false);
    await w.page.click('#confirmRun');
    await w.sees(SCREEN, /size \d+x\d+/);
    expect(w.ran().at(-1)).toMatch(/^exec pods\/web-1 -n shop -i -t -- sh$/);
    // Nothing had to be clicked first.
    await keys('hello\n');
    await w.sees(SCREEN, /got <hello>/);
    await keys('exit 3\n');
    await w.sees('#runStatus', /exit 3/);
    expect(await w.page.isVisible('#terminal')).toBe(true);
    await w.sees('#rFacts', /a terminal/);
    await w.sees('#rRedaction', /not stored/);
  });

  it('is asked about before a reload ends it', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size/);
    const asked: string[] = [];
    w.page.on('dialog', (d) => { asked.push(d.type()); void d.accept(); });
    await w.reload();
    expect(asked).toEqual(['beforeunload']);
  });

  it('is as large as the pane, and follows it', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size \d+x\d+/);
    const [, cols, rows] = /size (\d+)x(\d+)/.exec((await w.page.textContent(SCREEN))!)!.map(Number);
    expect(cols).toBeGreaterThan(90);
    expect(rows).toBeGreaterThan(15);
    await w.page.setViewportSize({ width: 1000, height: 620 });
    // The pane can be a row smaller before that already, for what is said above it.
    const now = async (): Promise<number[]> => (/.*now (\d+)x(\d+)/s.exec((await w.page.textContent(SCREEN))!) ?? ['', cols, rows]).slice(1).map(Number);
    await expect.poll(async () => (await now())[0]).toBeLessThan(cols!);
    expect((await now())[1]).toBeLessThan(rows!);
  });

  it('hears of a change from while it was being started', async () => {
    await open({ rules: [SHELL] });
    await w.page.route('**/v1/stream', async (r) => {
      // The first one is to hear that it has to be asked.
      if (r.request().postDataJSON().approval) {
        await w.page.setViewportSize({ width: 1000, height: 620 });
        // Until the pane has settled: a change after the start is another test.
        await w.page.waitForTimeout(500);
      }
      await r.continue();
    });
    await connect();
    await w.sees(SCREEN, /(size|now) \d\dx\d+\s*$/);
  });

  it('ends up with the last size, however long another takes to get there', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size 1\d\dx\d+/);
    let [asked, there] = [0, 0];
    await w.page.route('**/size', async (r) => {
      if (++asked === 1) await new Promise((go) => { setTimeout(go, 700); });
      await r.continue();
      await r.request().response();
      there++;
    });
    await w.page.setViewportSize({ width: 1000, height: 620 });
    await expect.poll(() => asked).toBeGreaterThan(0);
    await w.page.setViewportSize({ width: 1280, height: 820 });
    await w.page.waitForFunction(() => document.querySelector('#terminal .xterm-screen')!.clientWidth > 800);
    await expect.poll(() => asked > 1 && there === asked).toBe(true);
    await w.sees(SCREEN, /now 1\d\dx\d+\s*$/);
  });

  it('stays with its tab, and goes on while another is in front', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size \d+x\d+/);
    await keys('one\n');
    await w.sees(SCREEN, /got <one>/);
    await w.page.click('#newTab');
    expect(await w.page.isVisible('#terminal')).toBe(false);
    await w.page.click('.reqtab >> nth=0 >> .reqname');
    await w.sees(SCREEN, /got <one>/);
    await keys('two\n');
    await w.sees(SCREEN, /got <two>/);
  });

  it('keeps Ctrl+W for the shell, where it deletes a word', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size \d+x\d+/);
    await keys('one two');
    await w.page.keyboard.press('Control+w');
    await keys('three\n');
    await w.sees(SCREEN, /got <one three>/);
  });

  it('explains a container that has no shell in it', async () => {
    await open({ rules: [{ match: '^exec', stdout: 'error: exec: "sh": executable file not found in $PATH: unknown\n', exit: 126 }] });
    await connect();
    await w.sees('#stdoutNote', /no "sh" in this container/);
    await w.sees(SCREEN, /executable file not found/);
  });

  it('copies what is on it', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size \d+x\d+/);
    await keys(`${'long '.repeat(60)}\n`);
    await w.sees(SCREEN, /got <long/);
    // Not the clipboard of whoever is running this.
    await w.page.evaluate(() => {
      document.execCommand = () => {
        document.title = (document.activeElement as HTMLTextAreaElement).value;
        return true;
      };
    });
    await w.page.click('#copyOut');
    // One line, whatever the width it was wrapped to.
    expect(await w.page.title()).toContain(`got <${'long '.repeat(60)}>`);
  });

  it('wears the colours of the page', async () => {
    await open({ rules: [SHELL] });
    await connect();
    await w.sees(SCREEN, /size \d+x\d+/);
    const colours = (): Promise<string[]> => w.page.evaluate(() => {
      const probe = document.createElement('i');
      probe.style.color = 'var(--bg1)';
      document.body.append(probe);
      const page = getComputedStyle(probe).color;
      probe.remove();
      return [page, getComputedStyle(document.querySelector('#terminal .xterm-scrollable-element')!).backgroundColor];
    });
    const light = await colours();
    expect(light[1]).toBe(light[0]);
    await w.page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(async () => (await colours())[1]).not.toBe(light[1]);
    const dark = await colours();
    expect(dark[1]).toBe(dark[0]);
  });
});
