import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { canOpenAPage, closeBrowser, launch, type LaunchOptions, type Workbench } from './harness.js';

const can = await canOpenAPage();
let w: Workbench;
const open = async (opts?: LaunchOptions): Promise<Workbench> => (w = await launch(opts));
afterEach(async () => { await w?.close(); });
afterAll(closeBrowser);

describe.skipIf(!can)('running a command', { timeout: 30_000 }, () => {
  it('shows what the command printed', async () => {
    const { page } = await open();
    await w.type('kubectl get pods');
    await w.send();
    await page.waitForFunction(() => /exit 0/.test(document.getElementById('runStatus')!.textContent!));
    expect(await page.textContent('#pane-response')).toContain('web-2');
    expect(w.ran()).toContain('get pods');
  });
});
