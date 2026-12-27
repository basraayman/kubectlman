import { describe, expect, it } from 'vitest';
import { pathAt, pieceOf } from '../src/jsonpath.js';
import { checkResult } from '../src/tests.js';

const pod = (name: string, more = {}) => ({
  apiVersion: 'v1', kind: 'Pod',
  metadata: { name, namespace: 'shop', labels: { 'app.kubernetes.io/name': 'web', "it's": 'odd', '*': 'star' } },
  spec: { nodeName: 'node-7', containers: [{ name: 'main', image: 'registry/web:1.4', ports: [{ containerPort: 8080 }] }, { name: 'side', image: 'registry/side:2' }] },
  status: { phase: 'Running' }, ...more,
});
const JSON_LIST = JSON.stringify({ apiVersion: 'v1', items: [pod('web-1'), pod('web-2')], kind: 'List' }, null, 4);
const YAML_LIST = `apiVersion: v1
items:
- apiVersion: v1
  kind: Pod
  metadata:
    labels:
      app.kubernetes.io/name: web
    name: web-1   # the first
  spec:
    containers:
    - image: registry/web:1.4
      name: main
    - image: registry/side:2
    nodeName: node-7
- apiVersion: v1
  kind: Pod
  metadata:
    name: web-2
kind: List
`;
/** The answer for a place in the text: `at` is a piece of it, and the place is `|` in there. */
const point = (text: string, at: string) => {
  const piece = at.replace('|', '');
  expect(text.split(piece), piece).toHaveLength(2);
  return pathAt(text, text.indexOf(piece) + at.indexOf('|'));
};

describe('a piece of the output that somebody selects', () => {
  it.each([
    [' 10.1.0.7\n', { value: '10.1.0.7' }],
    ['registry.example.com/web@sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0', { value: 'registry.example.com/web@sha256:0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0' }],
    ['one\ntwo', { why: 'it is more than one line' }],
    ['  ', { why: 'it is empty' }],
    ['a [redacted] b', { why: 'it is hidden, and what is hidden is not kept' }],
    // Out of a log that is still running: nothing was hidden on that screen.
    ['Bearer eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMyJ9abcd', { why: 'it looks like a password or a token, and those are not kept' }],
  ])('%j', (text, answer) => {
    expect(pieceOf(text)).toEqual(answer);
  });
});

describe('the path of a value that somebody points at', () => {
  it.each([
    ['"name": "we|b-2"', '.items[1].metadata.name', 'web-2', 'pod'],
    ['"na|me": "web-2"', '.items[1].metadata.name', 'web-2', 'pod'],
    ['"name": "web-2"|', '.items[1].metadata.name', 'web-2', 'pod'],
  ])('is found in JSON at %s', (at, path, value, name) => {
    expect(point(JSON_LIST, at)).toEqual({ path, value, name });
  });

  it.each([
    ['    na|me: web-2', '.items[1].metadata.name', 'web-2', 'pod'],
    ['    name: web-2|\n', '.items[1].metadata.name', 'web-2', 'pod'],
    ['  |  name: web-2', '.items[1].metadata.name', 'web-2', 'pod'],
    ['name: web-1   # the| first', '.items[0].metadata.name', 'web-1', 'pod'],
    ['kubernetes.io/name: w|eb', ".items[0].metadata.labels['app.kubernetes.io/name']", 'web', 'name'],
    ['- image: registry/|web:1.4', '.items[0].spec.containers[0].image', 'registry/web:1.4', 'image'],
    ['|- image: registry/web:1.4', '.items[0].spec.containers[0].image', 'registry/web:1.4', 'image'],
    ['- image: registry/|side:2', '.items[0].spec.containers[1].image', 'registry/side:2', 'image'],
    ['nodeName: no|de-7', '.items[0].spec.nodeName', 'node-7', 'node'],
    ['kind: Li|st', '.kind', 'List', 'kind'],
  ])('is found in YAML at %s', (at, path, value, name) => {
    expect(point(YAML_LIST, at)).toEqual({ path, value, name });
  });

  it('is called after what it is of', () => {
    const one = JSON.stringify(pod('web-1'), null, 4);
    expect(point(one, '"name": "we|b-1"')).toMatchObject({ path: '.metadata.name', name: 'pod' });
    expect(point(one, '"sh|op"')).toMatchObject({ path: '.metadata.namespace', name: 'ns' });
    expect(point(one, '80|80')).toMatchObject({ path: '.spec.containers[0].ports[0].containerPort', value: '8080', name: 'containerPort' });
    expect(point('data:\n  "1st key": x\n', '|1st')).toMatchObject({ path: ".data['1st key']", name: 'value' });
  });

  /** A path that is written one way and read another would keep something else next time. */
  it('is one that the tests read back as the same value', () => {
    const text = JSON.stringify(pod('web-1', { more: { 'a.b': 1, 'a[0]': 2, "it's.so": 3, 'back\\slash': 4, '*': 5, 'two words': 6 } }), null, 4);
    for (const at of ['"od|d"', '"st|ar"', '"a.b": |1', '"a[0]": |2', 'so": |3', 'slash": |4', '"*": |5', 'words": |6']) {
      const there = point(text, at);
      if ('why' in there) throw new Error(`${at}: ${there.why}`);
      const { kept } = checkResult([{ of: 'json', path: there.path, op: 'set as', value: 'x' }], { exitCode: 0, durationMs: 1, stdout: text, stderr: '' });
      expect(kept, there.path).toEqual({ x: there.value });
    }
  });

  it.each([
    ['meta|data:\n    labels', YAML_LIST, 'there is more than one value in .items[0].metadata'],
    ['pass: "[red|acted]"', 'pass: "[redacted]"\n', 'it is hidden, and what is hidden is not kept'],
    ['a: |1\n---', 'a: 1\n---\na: 2\n', 'there is more than one document in it, and a path is about one'],
    ['web-1|   1/1', 'NAME    READY\nweb-1   1/1\n', 'the output is not JSON or YAML; add -o json to the command'],
  ])('is not there for %j', (at, text, why) => {
    expect(point(text, at)).toEqual({ why });
  });
});
