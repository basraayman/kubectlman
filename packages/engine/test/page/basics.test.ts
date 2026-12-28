import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, PAGE, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('running a command', PAGE, () => {
  it('shows what the command printed', async () => {
    await open();
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#runStatus', /exit 0/);
    await w.sees('#stdout', /web-2/);
    expect(w.ran()).toContain('get pods');
  });

  it('does that from the sources too, as npm start runs them', async () => {
    await open({ fromSource: true });
    await w.type('kubectl get pods');
    await w.send();
    await w.sees('#stdout', /web-2/);
  });
});

describe.skipIf(!can)('closing', PAGE, () => {
  /** `close()` in the harness is what looks: it fails when anything the engine started is left. */
  it('ends the questions it was still asking the cluster', async () => {
    await open({ rules: [{ match: '^(api-resources|auth can-i|get --raw)', hang: true }] });
    await w.page.waitForTimeout(700);
  });
});
