/** What the tests of a map share: the shop to draw, the way somebody opens it, and what to look for in the drawing. */

import { shop, written, type Json } from '../shop.js';
import { clusterOf, launch, type LaunchOptions, type Workbench } from './harness.js';

/** The page of the test that runs now. Every test file closes it when a test is done. */
export let w: Workbench;
export async function start(opts: LaunchOptions): Promise<void> { w = await launch(opts); }

export const ON_DEMO: LaunchOptions = { contexts: [{ name: 'demo', namespace: 'shop' }], rules: clusterOf(shop), viewport: { width: 1500, height: 950 } };
export type Written = { apiVersion?: string; kind: string; metadata: { name: string; namespace?: string } };
/** The same shop as somebody would have it in a collection. */
export const SHOP_FILE = JSON.stringify({
  schema: 1, name: 'Shop',
  items: (written as Written[]).map((o) => ({
    type: 'manifest', id: `${o.kind}/${o.metadata.name}`, name: o.metadata.name, folder: `${o.kind}s`, apiVersion: o.apiVersion ?? 'v1', kind: o.kind,
    namespace: o.metadata.namespace ?? '', applied: [], reformatted: false, notes: [], text: JSON.stringify(o),
  })),
});

/** Opens the map of the namespace shop, the way somebody would. */
export async function openMap(): Promise<void> {
  await w.page.click('[aria-label="More for the namespace shop"]');
  await w.page.click('.menu :text("Show as a map")');
}
/** The map of the shop, when it's there. */
export async function openShop(opts: LaunchOptions = ON_DEMO): Promise<void> {
  await start(opts);
  await openMap();
  await w.sees('#tabStrip .on', /Map of shop/);
  await w.sees('#mapPaper', /checkout/);
}
/** The map of a namespace with this in it, in this view. */
export async function openWith(objects: Json[], view: string, { rules = [], ...more }: LaunchOptions = {}): Promise<void> {
  await start({ ...ON_DEMO, rules: [...rules, ...clusterOf(objects)], ...more });
  await openMap();
  await w.sees('#mapRead', /objects/);
  await w.page.click(`#mapViews :text-is("${view}")`);
}

/** What is drawn, by its id, or for a line by who is at its ends. */
export const drawn = (selector: string) => w.page.$$eval(`#mapPaper ${selector}`, (all) => all.map((n) => n.getAttribute('data-id') ?? `${n.getAttribute('data-from')}>${n.getAttribute('data-to')}`));
/** What isn't faded, of what stands on its own. */
export const lit = () => w.page.$$eval('#mapPaper > svg > [data-id]:not(.back)', (all) => all.map((n) => n.getAttribute('data-id')!).sort());
/**
 * The words in the drawing that lie over other words, or fall outside of it. Letters are less high than their box, and words
 * on a line have a bit of background with them. The same words in the same place are read once.
 */
export const tangled = () => w.page.evaluate(() => {
  const svg = document.querySelector('#mapPaper > svg')!, whole = svg.getBoundingClientRect();
  const all = [...svg.querySelectorAll('text')].filter((n) => n.textContent !== '').map((n) => {
    const paper = n.parentElement!.children.length === 2 && n.previousElementSibling?.matches('rect[fill="var(--bg0)"]'), { left, right, top, height } = (paper ? n.previousElementSibling! : n).getBoundingClientRect();
    return { words: n.textContent, left, right, top: top + height * (paper ? 0 : 0.22), bottom: top + height * (paper ? 1 : 0.8) };
  });
  type Words = (typeof all)[number];
  const isSame = (a: Words, b: Words) => a.words === b.words && Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1;
  const out = all.filter((a) => a.left < whole.left - 1 || a.right > whole.right + 1 || a.top < whole.top - 1 || a.bottom > whole.bottom + 1).map((a) => `${a.words} falls off`);
  const over = all.flatMap((a, i) => all.slice(i + 1).filter((b) => !isSame(a, b) && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5).map((b) => `${a.words} is over ${b.words}`));
  return [...out, ...over];
});
/** Put the pointer on a line, where it is in the middle between the two. The box around a curve has little of it. */
export async function pointAt(from: string, to: string): Promise<void> {
  const { x, y } = await w.page.$eval(`#mapPaper > svg > [data-from="${from}"][data-to="${to}"] > .hit`, (n) => {
    const path = n as unknown as SVGPathElement, on = path.getPointAtLength(path.getTotalLength() * 0.6).matrixTransform(path.getScreenCTM()!);
    return { x: on.x, y: on.y };
  });
  await w.page.mouse.move(x, y, { steps: 3 });
}
