/** Finding something in the collections by the words somebody types. */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_HITS, searchCollections, type Found } from '../src/search.js';
import { createCollection, parseCollection, type ManifestItem } from '../src/workspace.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-search-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const manifest = (kind: string, namespace: string, name: string, text = ''): Partial<ManifestItem> => ({
  type: 'manifest', id: `v1/${kind}/${namespace}/${name}`, name, folder: `${namespace}/${kind}`, apiVersion: 'v1', kind, namespace,
  applied: [], reformatted: false, notes: [], text: `apiVersion: v1\nkind: ${kind}\nmetadata:\n  name: ${name}\n${text}`,
});
const command = (name: string, text: string, folder = ''): object => ({ type: 'request', id: `id-${name.replace(/\W/g, '-')}`, name, text, folder });

const save = async (name: string, items: object[]): Promise<string> => {
  const parsed = parseCollection({ schema: 1, name, items });
  if ('error' in parsed) throw new Error(parsed.error);
  return (await createCollection(dir, parsed.value)).id;
};
const names = (found: Found): string[] => found.collections.flatMap((c) => c.items.map((i) => i.name));

describe('a search in the collections', () => {
  it('finds an item by its name, type, namespace and folder, in any order and any case', async () => {
    await save('shop', [manifest('Deployment', 'shop', 'web'), manifest('Service', 'shop', 'web'), manifest('Deployment', 'shop', 'cart')]);
    await save('mine', [command('web logs', 'kubectl logs deploy/web', 'every morning'), command('nodes', 'kubectl get nodes')]);
    expect(names(await searchCollections(dir, 'WEB deploy'))).toEqual(expect.arrayContaining(['web', 'web logs']));
    expect(names(await searchCollections(dir, 'WEB deploy'))).toHaveLength(2);
    expect(names(await searchCollections(dir, 'morning'))).toEqual(['web logs']);
    expect(names(await searchCollections(dir, '  shop   service '))).toEqual(['web']);
  });

  it('says enough about each to pick the right one', async () => {
    const id = await save('mine', [command('web logs', 'kubectl logs deploy/web', 'checks'), manifest('Service', 'shop', 'web')]);
    expect(await searchCollections(dir, 'web')).toEqual({
      words: ['web'],
      total: 2,
      collections: [{
        id, name: 'mine', named: false,
        items: [
          { id: 'id-web-logs', type: 'request', name: 'web logs', folder: 'checks', line: 'kubectl logs deploy/web' },
          { id: 'v1/Service/shop/web', type: 'manifest', name: 'web', folder: 'shop/Service', kind: 'Service', namespace: 'shop' },
        ],
      }],
    });
  });

  it('finds what is written in a manifest, and says which line', async () => {
    await save('shop', [
      manifest('ConfigMap', 'shop', 'nginx', 'data:\n  site.conf: |\n    listen 80;\n    proxy_pass http://Cart:8080;\n'),
      manifest('ConfigMap', 'shop', 'other', 'data: {}\n'),
    ]);
    const { collections: [shop], total } = await searchCollections(dir, 'configmap cart');
    expect(total).toBe(1);
    expect(shop!.items).toEqual([expect.objectContaining({ name: 'nginx', line: 'proxy_pass http://Cart:8080;', at: 8 })]);
  });

  it('shows the part of a very long line that it is in', async () => {
    await save('shop', [manifest('ConfigMap', 'shop', 'nginx', `data:\n  one: ${'x'.repeat(5000)} needle ${'y'.repeat(5000)}\n`)]);
    const line = (await searchCollections(dir, 'needle')).collections[0]!.items[0]!.line!;
    expect(line).toMatch(/^….*x needle y.*…$/);
    expect(line.length).toBeLessThan(200);
  });

  it('shows the part of a long command that it is in, or its start when it is in the name', async () => {
    await save('mine', [command('restarts', 'kubectl get pods -A --sort-by=.status.containerStatuses[0].restartCount -l app=web')]);
    const line = async (q: string): Promise<string> => (await searchCollections(dir, q)).collections[0]!.items[0]!.line!;
    expect(await line('app=web')).toMatch(/^….*app=web$/);
    expect(await line('restarts')).toMatch(/^kubectl get pods -A --sort-by/);
  });

  it('puts what is called that before what only mentions it, also when there is too much to show', async () => {
    await save('a', Array.from({ length: MAX_HITS + 20 }, (_, i) => manifest('ConfigMap', 'shop', `config-${String(i)}`, 'data: { to: cart }\n')));
    await save('b', [manifest('ConfigMap', 'shop', 'mentions', 'data: { to: cart }\n'), manifest('Service', 'shop', 'cart')]);
    const found = await searchCollections(dir, 'cart');
    expect(found.total).toBe(MAX_HITS + 22);
    expect(names(found)).toHaveLength(MAX_HITS);
    expect(names(found)).toContain('cart');
    expect((await searchCollections(dir, 'cart configmap mentions')).collections.map((c) => c.name)).toEqual(['b']);
  });

  it('takes the name of a collection as a word too, and finds the collection itself by it', async () => {
    const id = await save('stage cluster', [manifest('Service', 'shop', 'cart'), manifest('Service', 'shop', 'web')]);
    await save('other', [manifest('Service', 'shop', 'cart')]);
    const both = await searchCollections(dir, 'stage cart');
    expect(both.collections.map((c) => [c.name, c.items.map((i) => i.name)])).toEqual([['stage cluster', ['cart']]]);
    // Not everything that is in it, which would be all of a cluster.
    expect(await searchCollections(dir, 'stage')).toEqual({ words: ['stage'], total: 0, collections: [{ id, name: 'stage cluster', named: true, items: [] }] });
  });

  it('passes over a file it cannot read, and a folder that is not there yet', async () => {
    await save('good', [command('web', 'kubectl get pods')]);
    await fs.writeFile(path.join(dir, 'broken.yaml'), '{[not yaml');
    expect(names(await searchCollections(dir, 'web'))).toEqual(['web']);
    expect(await searchCollections(path.join(dir, 'nowhere'), 'web')).toEqual({ words: ['web'], total: 0, collections: [] });
  });

  it('finds nothing by nothing', async () => {
    await save('good', [command('web', 'kubectl get pods')]);
    expect(await searchCollections(dir, '  ')).toEqual({ words: [], total: 0, collections: [] });
  });
});
