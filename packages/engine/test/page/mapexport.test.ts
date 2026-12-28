/** A map as a file, or as text for a document. */

import fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deployment, ingress, plain, podsOf, service, shop } from '../shop.js';
import { canOpenAPage, closeBrowser, clusterOf, PAGE, type LaunchOptions } from './harness.js';
import { drawn, ON_DEMO, openMap, openShop, start, w } from './mapharness.js';

const can = await canOpenAPage();
afterEach(() => w?.close());
afterAll(closeBrowser);

describe.skipIf(!can)('a map you export', PAGE, () => {
  const open = async (opts?: LaunchOptions) => { await openShop(opts); await w.page.click('#mapExport'); await w.sees('#mapExportDialog', /Export this drawing/); };
  const as = (choice: string) => w.page.click(`#mapExportDialog label:has(:text-is("${choice}"))`);
  const tick = (words: string) => w.page.click(`#mapExportDialog label:has-text("${words}")`);
  const save = async () => {
    const [file] = await Promise.all([w.page.waitForEvent('download'), w.page.click('#exportSave')]);
    const bytes = fs.readFileSync(await file.path());
    return { name: file.suggestedFilename(), bytes, text: bytes.toString('utf8') };
  };
  /** How big a picture is, and the colour of a pixel in its corner. */
  const picture = (bytes: Buffer, type: string) => w.page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement('canvas');
    [c.width, c.height] = [img.naturalWidth, img.naturalHeight];
    const pen = c.getContext('2d')!;
    pen.drawImage(img, 0, 0);
    return { wide: c.width, high: c.height, corner: [...pen.getImageData(3, 3, 1, 1).data] };
  }, `data:${type};base64,${bytes.toString('base64')}`);

  it('is a drawing that needs nothing from this app', async () => {
    await open();
    // What you see in the dialog is the file itself.
    await expect.poll(() => w.page.$eval('#exportPreview img', (n) => (n as HTMLImageElement).naturalWidth)).toBeGreaterThan(900);
    const shown = await w.page.$$eval('#mapPaper text', (all) => all.map((n) => n.textContent));
    const { name, text, bytes } = await save();
    expect(await w.page.isVisible('#mapExportDialog')).toBe(false);
    expect(name).toBe('shop-traffic.svg');
    expect(text).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    const { words, broken } = await w.page.evaluate((xml) => {
      const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
      return { broken: doc.querySelector('parsererror')?.textContent, words: [...doc.querySelectorAll('text')].map((n) => n.textContent) };
    }, text);
    expect(broken).toBeUndefined();
    // Everything on screen is in it, under a title and over a legend.
    for (const one of new Set(shown)) expect(words).toContain(one);
    expect(words[0]).toBe('How does a request get in, and where does it stop?');
    expect(words[1]).toMatch(/^Traffic · namespace shop on demo · \d{1,2} \w+ 20\d\d$/);
    expect(words).toEqual(expect.arrayContaining(['Objects', 'Front door', 'Colours', 'all the others', 'Lines', 'named, but a rule blocks it', 'HTTPS 443', 'protocol and port']));
    // Nothing in it means something only here, and nothing in it runs or asks for more.
    expect(text).not.toMatch(/var\(|url\(|\s(class|style|data-[\w-]+|role|tabindex|aria-[\w-]+|href|on\w+)=|<(script|image|a|use|foreignObject|style)\b/);
    expect((await picture(bytes, 'image/svg+xml')).corner).toEqual([255, 255, 255, 255]);
  });

  it('is a picture twice as sharp, and dark if you want', async () => {
    await open();
    await as('PNG');
    await as('Dark');
    await expect.poll(() => w.page.$eval('#exportPreview img', (n) => (n as HTMLImageElement).src)).toContain('1b1c21');
    const big = await w.page.$eval('#exportPreview img', (n) => [(n as HTMLImageElement).naturalWidth, (n as HTMLImageElement).naturalHeight]);
    const { name, bytes } = await save();
    expect(name).toBe('shop-traffic.png');
    expect(await picture(bytes, 'image/png')).toEqual({ wide: big[0]! * 2, high: big[1]! * 2, corner: [0x1b, 0x1c, 0x21, 255] });
    // The window keeps its own look.
    expect(await w.page.getAttribute('html', 'data-theme')).toBe('light');
  });

  it('leaves out the title and the legend, and says what the drawing shows and nothing more', async () => {
    await open();
    const size = () => w.page.$eval('#exportPreview img', (n) => (n as HTMLImageElement).naturalHeight);
    await expect.poll(size).toBeGreaterThan(100);
    const whole = await size();
    await tick('The title above it');
    await expect.poll(size).toBeLessThan(whole);
    const untitled = await size();
    await tick('The legend below it');
    await expect.poll(size).toBeLessThan(untitled);
    const { text } = await save();
    expect(text).not.toMatch(/How does a request get in|Objects|protocol and port/);
    // Nobody picked anything, so there is nothing to ask about that. And what it says when you point isn't in it.
    expect(text).not.toMatch(/is set up to call| opacity="0\.14"/);
    await w.page.click('#mapExport');
    expect(await w.page.isVisible('#exportLitRow')).toBe(false);
  });

  it('has what you highlighted, if you want', async () => {
    await openShop();
    await w.page.click('#mapLight');
    await w.page.click('#mapPick .mapopt:text-is("redis")');
    const back = await w.page.$$eval('#mapPaper .back', (all) => all.filter((n) => !n.parentElement!.closest('.back')).length);
    await w.page.keyboard.press('ControlOrMeta+s');
    await w.sees('#exportLitRow', /What you highlighted/);
    const faint = async () => ((await save()).text.match(/ opacity="0\.14"/g) ?? []).length;
    const lines = await drawn('.back');
    expect([back > 10, await faint()]).toEqual([true, back]);
    await w.page.click('#mapExport');
    await tick('What you highlighted');
    expect(await faint()).toBe(0);
    // On screen it is as it was.
    expect(await drawn('.back')).toEqual(lines);
  });

  it('is text that GitHub draws', async () => {
    await open();
    await as('Markdown');
    await w.sees('#exportPreview pre', /```mermaid/);
    // That has no look of its own.
    expect(await w.page.$$eval('[name="mapLook"]', (all) => all.map((n) => (n as HTMLInputElement).disabled))).toEqual([true, true]);
    const { name, text } = await save();
    expect(name).toBe('shop-traffic.md');
    expect(text).toMatch(/^### How does a request get in, and where does it stop\?\n/);
    for (const line of [
      'flowchart LR', 'Outside(("outside"))', 'Deployment_web["web<br>Deployment<br>Service, port 80 #8594; 8080"]', 'Service_search["search<br>Service, finds no pods"]',
      'Outside -- "HTTPS 443" --> Door_203_0_113_10', 'Ingress_shop -- "/api/checkout, HTTP 80" --> Deployment_checkout', 'Deployment_web -. "HTTP 80" .-> Deployment_cart',
      'Deployment_cart -. "TCP 5432, a rule blocks it" .-x StatefulSet_postgres', 'Deployment_web -. "HTTP 80, nobody answers" .-x Service_search', 'Deployment_egress_proxy -. "TCP 443" .-> Service_payments',
    ]) expect(text.split('\n').map((l) => l.trim())).toContain(line);
    expect(text).toMatch(/Nobody measured the traffic, and a rule only counts if the cluster's network keeps to it\.\n$/);
  });

  it('says of a list that several read what the drawing says of it, and has no box for it', async () => {
    const names = ['api', 'web', 'cart'], all = names.map((name) => deployment(name, { port: 8080, from: ['urls'] }));
    const urls = plain('ConfigMap', 'urls', { data: Object.fromEntries(names.map((name) => [`${name.toUpperCase()}_URL`, `http://${name}`])) });
    await start({ ...ON_DEMO, rules: clusterOf([...all, ...all.flatMap((d) => podsOf(d, ['node-1'])), ...names.map((name) => service(name, 80, 8080)), urls]) });
    await openMap();
    await w.sees('#mapPaper', /urls/);
    await w.page.click('#mapExport');
    await as('Markdown');
    const { text } = await save();
    expect(text).toContain("The ConfigMap urls has the addresses of all 3 that read it, so it doesn't say who calls whom.");
    expect(text).not.toContain('ConfigMap_urls');
  });

  it('says so when a picture can not be made, and keeps what you picked', async () => {
    await open();
    await as('PNG');
    // More than a browser has room for.
    await w.page.evaluate(() => { HTMLCanvasElement.prototype.toBlob = (done) => done(null); });
    await w.page.click('#exportSave');
    await w.sees('#exportWhy', /too big for a PNG.*SVG/);
    expect(await w.page.isVisible('#mapExportDialog')).toBe(true);
    await as('SVG');
    expect(await w.page.isVisible('#exportWhy')).toBe(false);
    expect((await save()).name).toBe('shop-traffic.svg');
  });

  it('can be copied when it is text, and closes with Escape', async () => {
    await open();
    expect(await w.page.isVisible('#exportCopy')).toBe(false);
    await as('Markdown');
    await w.page.evaluate(() => { document.addEventListener('copy', () => { document.title = document.getSelection()!.toString() || (document.activeElement as HTMLTextAreaElement).value; }); });
    await w.page.click('#exportCopy');
    await w.sees('#exportCopy', /Copied/);
    expect(await w.page.title()).toMatch(/```mermaid/);
    await w.page.keyboard.press('Escape');
    await expect.poll(() => w.page.isVisible('#mapExportDialog')).toBe(false);
  });

  it('is of what is on screen: the parts as a table, and what is in the middle', async () => {
    await openShop();
    await w.page.click('#mapViews :text-is("Parts")');
    await w.page.click('#mapExport');
    await as('Markdown');
    const parts = await save();
    expect(parts.name).toBe('shop-parts.md');
    const rows = parts.text.split('\n').filter((l) => l.startsWith('|'));
    expect(rows[0]).toBe('| What runs | Way in | Settings and storage of its own | Rules for it | Used by several |');
    expect(rows).toHaveLength(2 + 8);
    expect(rows).toContain('| **checkout**<br>Deployment | 80 → 8080 | Secret payments-key (as files) | NetworkPolicy checkout-in<br>2 to 6 pods<br>2 stay up<br>ServiceAccount checkout | Ingress shop (/api/checkout)<br>Secret db-login (DB_PASSWORD)<br>ConfigMap prices (/etc/prices) |');
    expect(parts.text).toMatch(/\*\*Nothing here uses:\*\* ConfigMap old-banner/);
    await w.page.click('#mapPaper [data-id="Secret/db-login"] text:text-is("db-login")');
    await w.page.click('#mapExport');
    await as('SVG');
    const about = await save();
    expect(about.name).toBe('shop-db-login.svg');
    expect(about.text).toMatch(/>db-login<.*Secret · namespace shop on demo · .*>If you change it</s);
  });

  it('says in words what one in the middle has around it', async () => {
    await openShop();
    const around = async (id: string, name: string) => {
      await w.page.click(`#mapPaper [data-id="${id}"] text:text-is("${name}")`);
      await w.page.click('#mapExport');
      await as('Markdown');
      const { text } = await save();
      await w.page.click('#mapBack');
      return text.split('\n').map((l) => l.trim());
    };
    expect(await around('Deployment/checkout', 'checkout')).toEqual(expect.arrayContaining([
      '### checkout', 'Ingress_shop -- "/api/checkout, HTTP 80" --> Service_checkout', 'Service_checkout --> Deployment_checkout',
      'Deployment_checkout -- "as DB_PASSWORD" --> Secret_db_login', 'Deployment_checkout -- "in /etc/prices" --> ConfigMap_prices', 'Deployment_checkout -. "TCP 5432" .-> Service_postgres',
      // Also what is no line of its own in the map.
      'NetworkPolicy_checkout_in --> Deployment_checkout', 'NetworkPolicy_nobody_by_default -- "for everything here" --> Deployment_checkout',
    ]));
    expect(await around('Service/search', 'search')).toEqual(expect.arrayContaining([
      'Deployment_web -. "HTTP 80, nobody answers" .-x Service_search', 'Service_search -. "looks for app=search-api" .-x Deployment_search',
    ]));
  });

  it('is also right when names and paths have in them what means something in such a text', async () => {
    const odd = [
      // `style` starts something in Mermaid, and these two ConfigMaps only differ in what a key can't have.
      deployment('style', { files: { '/a': { configMap: 'a.b' }, '/b': { configMap: 'a-b' } } }), service('style', 80), plain('ConfigMap', 'a.b'), plain('ConfigMap', 'a-b'),
      ingress('odd', 'odd.example.com', [['/x(/|$)(.*)"<b>&amp;', 'style'], ['/fa:fa-car', 'web']]),
    ];
    await openShop({ ...ON_DEMO, rules: clusterOf([...shop, ...odd]) });
    const text = async (view: string) => { await w.page.click(`#mapViews :text-is("${view}")`); await w.page.click('#mapExport'); await as('Markdown'); return (await save()).text; };
    expect(await text('Traffic')).toContain('  Ingress_odd -- "/x(/#124;#36;)(.#42;)#34;#60;b#62;#38;amp#59;, HTTP 80" --> Deployment_style\n');
    expect(await text('Traffic')).toContain('  Ingress_odd -- "/fa#58;fa-car, HTTP 80" --> Deployment_web\n');
    expect(await text('Parts')).toContain('| 80 | ConfigMap a.b (as files)<br>ConfigMap a-b (as files) |  | Ingress odd (/x(/\\|&#36;)(.\\*)"\\<b\\>\\&amp;) |');
    await w.page.click('#mapPaper [data-id="Deployment/style"] text:text-is("style")');
    await w.page.click('#mapExport');
    const { text: around } = await save();
    expect(around.match(/"in \/[ab]" --> .*/g)).toEqual(['"in /a" --> ConfigMap_a_b', '"in /b" --> ConfigMap_a_b_2']);
  });
});
