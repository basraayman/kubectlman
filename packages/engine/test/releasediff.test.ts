import { describe, expect, it } from 'vitest';
import { compareManifests } from '../src/releasediff.js';

const doc = (...lines: string[]) => `---\n# Source: x/templates/y.yaml\n${lines.join('\n')}\n`;
const secret = (...lines: string[]) => doc('apiVersion: v1', 'kind: Secret', 'metadata:', '  name: db', ...lines);

describe('two manifests next to each other', () => {
  it('are the same when nothing is different', () => {
    const one = doc('kind: ConfigMap', 'metadata: {name: a}') + secret('data: {pw: aHVudGVyMg==}');
    expect(compareManifests(one, one).objects).toEqual([]);
    expect(compareManifests('', '')).toEqual({ before: '', after: '', objects: [] });
  });

  it('say which objects come, go and change, and keep two of one name in two namespaces apart', () => {
    const at = (ns: string, v: string) => doc('kind: ConfigMap', 'metadata:', '  name: a', `  namespace: ${ns}`, `data: {v: "${v}"}`);
    expect(compareManifests(at('x', '1') + at('y', '1'), at('x', '1') + at('y', '2')).objects).toEqual([{ kind: 'ConfigMap', name: 'a', namespace: 'y', what: 'changed' }]);
  });

  it('never show what is in a Secret, however it is written', () => {
    const hidden = ['hunter2', 'aHVudGVyMg', 'other-one'];
    for (const text of [
      secret('stringData:', '  pw: hunter2', '  long: |', '    hunter2', '    other-one'), secret('data: {"pw": "aHVudGVyMg=="}'), secret('data: hunter2'), secret('stringData:', '  7: hunter2'),
      doc('{"kind": "Secret", "metadata": {"name": "db"}, "stringData": {"pw": "hunter2"}}'), doc('kind: List', 'items:', '- kind: Secret', '  stringData: {pw: hunter2}'),
      doc('kind: Secret', 'metadata: {name: db}', 'stringData: {pw: hunter2', '  broken'), doc('kind: Secret', 'kind: Secret', 'stringData: {pw: hunter2}'), doc("'kind': 'Secret'", 'data: {pw: aHVudGVyMg==}'),
      doc('kind: Secret', 'metadata: {name: db, annotations: {last-applied: hunter2}}', 'data: {}'),
      doc('kind: Secret # hunter2', 'metadata: {name: db}', '# it was hunter2', 'data: {}', 'other: hunter2'), doc('x: &k Secret', 'kind: *k', 'metadata: {name: db}', 'stringData: {pw: hunter2}'),
      doc('kind: Secret', `a: &a [x${', x'.repeat(200)}]`, `b: [*a${', *a'.repeat(200)}]`, 'stringData: {pw: hunter2}'),
    ]) {
      const { before, after } = compareManifests(text, secret('data: {pw: b3RoZXItb25l}') + text);
      for (const value of hidden) expect([text, (before + after).includes(value)]).toEqual([text, false]);
    }
  });

  it('show everything else as it is, comments too', () => {
    const one = doc('kind: ConfigMap', 'metadata: {name: a}', '# why', 'data: {url: "http://x"}');
    expect(compareManifests('', one).after).toBe(one.slice(4));
  });

  it('say that what is in a Secret changed', () => {
    const { before, after, objects } = compareManifests(secret('data:', '  a: MQ==', '  b: MQ=='), secret('data:', '  a: MQ==', '  b: Mg=='));
    expect(objects).toEqual([{ kind: 'Secret', name: 'db', what: 'changed' }]);
    expect(before).toMatch(/a: \(hidden\)\n {2}b: \(hidden\)\n/);
    expect(after).toMatch(/a: \(hidden\)\n {2}b: \(hidden, changed\)\n/);
  });
});
