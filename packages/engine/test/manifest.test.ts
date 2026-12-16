import { describe, expect, it } from 'vitest';
import {
  completeAt, documentsIn, locate, MAX_MANIFEST_BYTES, validate, type Resolve,
} from '../src/manifest.js';
import { parseSchemaSet, schemaForKind, type SchemaSet } from '../src/schema.js';

/**
 * The same shapes the API server writes, trimmed to what these tests exercise. See
 * `schema.test.ts` for the provenance of the shapes themselves (the `allOf`-wrapped `$ref`, the
 * `items.allOf` wrapping, the array-valued group-version-kind, `oneOf` with no `type`).
 */
const DOC = {
  components: {
    schemas: {
      'io.k8s.api.core.v1.ConfigMap': {
        description: 'ConfigMap holds configuration data for pods to consume.',
        type: 'object',
        properties: {
          apiVersion: { type: 'string' },
          kind: { type: 'string' },
          data: { description: 'Data contains the configuration data.', type: 'object', additionalProperties: { type: 'string' } },
          immutable: { type: 'boolean' },
          metadata: { description: 'Standard object\'s metadata.', allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'ConfigMap', version: 'v1' }],
      },
      'io.k8s.api.core.v1.Pod': {
        type: 'object',
        properties: {
          apiVersion: { type: 'string' },
          kind: { type: 'string' },
          metadata: { description: 'Standard object\'s metadata.', allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
          spec: { description: 'Specification of the desired behavior of the pod.', allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.PodSpec' }] },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'Pod', version: 'v1' }],
      },
      'io.k8s.api.core.v1.PodSpec': {
        type: 'object',
        required: ['containers'],
        properties: {
          containers: {
            description: 'List of containers belonging to the pod.',
            type: 'array',
            items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.Container' }] },
          },
          nodeName: { description: 'NodeName indicates in which node this pod is scheduled.', type: 'string' },
          restartPolicy: { description: 'Restart policy.', type: 'string', enum: ['Always', 'Never', 'OnFailure'] },
          terminationGracePeriodSeconds: { type: 'integer', format: 'int64' },
        },
      },
      'io.k8s.api.core.v1.Container': {
        type: 'object',
        required: ['name'],
        properties: {
          image: { description: 'Container image name.', type: 'string' },
          name: { description: 'Name of the container specified as a DNS_LABEL.', type: 'string' },
          ports: {
            type: 'array',
            items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.ContainerPort' }] },
          },
          stdin: { type: 'boolean' },
        },
      },
      'io.k8s.api.core.v1.ContainerPort': {
        type: 'object',
        required: ['containerPort'],
        properties: {
          containerPort: { type: 'integer', format: 'int32' },
          name: { type: 'string' },
          protocol: { type: 'string', enum: ['SCTP', 'TCP', 'UDP'] },
        },
      },
      'io.k8s.api.core.v1.Service': {
        type: 'object',
        properties: {
          apiVersion: { type: 'string' },
          kind: { type: 'string' },
          spec: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.ServiceSpec' }] },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'Service', version: 'v1' }],
      },
      'io.k8s.api.core.v1.ServiceSpec': {
        type: 'object',
        properties: {
          ports: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.ServicePort' }] } },
        },
      },
      'io.k8s.api.core.v1.ServicePort': {
        type: 'object',
        properties: {
          // The real spelling: `oneOf` with no `type` of its own.
          targetPort: { description: 'Number or name of the port.', allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.util.intstr.IntOrString' }] },
        },
      },
      'io.k8s.apimachinery.pkg.util.intstr.IntOrString': {
        description: 'IntOrString is a type that can hold an int32 or a string.',
        format: 'int-or-string',
        oneOf: [{ type: 'integer' }, { type: 'string' }],
      },
      'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta': {
        type: 'object',
        properties: {
          annotations: { type: 'object', additionalProperties: { type: 'string' } },
          labels: { description: 'Map of string keys and values.', type: 'object', additionalProperties: { type: 'string' } },
          name: { description: 'Name must be unique within a namespace.', type: 'string' },
          namespace: { description: 'Namespace defines the space within which each name must be unique.', type: 'string' },
        },
      },
    },
  },
};

const SET: SchemaSet = parseSchemaSet(JSON.stringify(DOC))!;

/**
 * The resolver a caller supplies: this one answers for core v1 and for nothing else.
 *
 * `unknown-kind` carries the SET, which is not an accident — a cursor in the `kind:` field needs
 * the kinds the cluster serves exactly when the kind is not yet one of them.
 */
const resolve: Resolve = (apiVersion, kind) => {
  if (apiVersion !== 'v1') return { status: 'no-schema', reason: `no schema for ${apiVersion} was read` };
  const name = schemaForKind(SET, apiVersion, kind);
  return name === undefined
    ? { status: 'unknown-kind', set: SET, reason: `this cluster's v1 schema describes no kind called ${kind}` }
    : { status: 'cluster', set: SET, schemaName: name };
};

/**
 * A cursor marked in the text with `@`, which is removed before anything parses it.
 *
 * `@` and not `|`: `|` is YAML's block-scalar indicator, and the test for a cursor inside a block
 * scalar then found the indicator instead of the cursor and passed for the wrong reason.
 */
function at(marked: string): { text: string; offset: number } {
  const offset = marked.indexOf('@');
  if (offset === -1) throw new Error('mark the cursor with @');
  return { text: marked.slice(0, offset) + marked.slice(offset + 1), offset };
}

/* ------------------------------------------------------------------ documents */

describe('documentsIn', () => {
  it('splits a multi-document file and keeps each document\'s own offsets', () => {
    const text = 'apiVersion: v1\nkind: ConfigMap\n---\napiVersion: v1\nkind: Pod\n';
    const docs = documentsIn(text);
    expect(docs.map((d) => [d.apiVersion, d.kind])).toEqual([['v1', 'ConfigMap'], ['v1', 'Pod']]);
    expect(text.slice(docs[1]!.start, docs[1]!.end)).toContain('kind: Pod');
  });

  it('reports a document that names no kind rather than guessing one', () => {
    const docs = documentsIn('metadata:\n  name: x\n');
    expect(docs[0]!.kind).toBe('');
    expect(docs[0]!.apiVersion).toBe('');
  });

  it('keeps the parser\'s own errors with offsets', () => {
    const docs = documentsIn('a: 1\n b: 2\n');
    expect(docs[0]!.errors.length).toBeGreaterThan(0);
    expect(docs[0]!.errors[0]!.start).toBeGreaterThanOrEqual(0);
  });

  it('reads an apiVersion and kind only when they are scalars at the top level', () => {
    // A nested `kind:` is a field of something else, and reading it would pick the wrong schema.
    expect(documentsIn('spec:\n  kind: Pod\n')[0]!.kind).toBe('');
    expect(documentsIn('kind:\n  - Pod\n')[0]!.kind).toBe('');
  });
});

/* ------------------------------------------------------------------ position */

describe('locate: where the cursor is, in the document\'s own terms', () => {
  it('finds a key position at the top level', () => {
    const { text, offset } = at('apiVersion: v1\nkin@\n');
    expect(locate(text, offset)).toMatchObject({ docIndex: 0, path: [], where: 'key', word: 'kin' });
  });

  it('finds a key position nested under its parents', () => {
    const { text, offset } = at('spec:\n  containers:\n  - name: web\n    im@\n');
    expect(locate(text, offset)).toMatchObject({ path: ['spec', 'containers', 0], where: 'key', word: 'im' });
  });

  it('counts sequence items, so the second item is index 1', () => {
    const { text, offset } = at('spec:\n  containers:\n  - name: a\n  - name: b\n    im@\n');
    expect(locate(text, offset).path).toEqual(['spec', 'containers', 1]);
  });

  it('handles the compact style, where the dash is no deeper than its key', () => {
    const { text, offset } = at('spec:\n  containers:\n  - name: a\n    ports:\n    - containerPort: 80\n      prot@\n');
    expect(locate(text, offset).path).toEqual(['spec', 'containers', 0, 'ports', 0]);
  });

  it('handles the indented style too', () => {
    const { text, offset } = at('spec:\n  containers:\n    - name: a\n      im@\n');
    expect(locate(text, offset).path).toEqual(['spec', 'containers', 0]);
  });

  it('treats a key on the dash line as the item\'s first key, not as a parent', () => {
    const { text, offset } = at('spec:\n  containers:\n  - na@\n');
    expect(locate(text, offset)).toMatchObject({ path: ['spec', 'containers', 0], where: 'key', word: 'na' });
  });

  it('finds a value position and keeps the key it belongs to in the path', () => {
    const { text, offset } = at('spec:\n  restartPolicy: Alw@\n');
    expect(locate(text, offset))
      .toMatchObject({ path: ['spec', 'restartPolicy'], where: 'value', word: 'Alw' });
  });

  it('finds an empty value position right after the colon', () => {
    const { text, offset } = at('spec:\n  restartPolicy: @\n');
    expect(locate(text, offset)).toMatchObject({ path: ['spec', 'restartPolicy'], where: 'value', word: '' });
  });

  it('says where the word being replaced starts, so an editor can replace exactly it', () => {
    const { text, offset } = at('spec:\n  node@\n');
    const where = locate(text, offset);
    expect(text.slice(where.wordStart, offset)).toBe('node');
  });

  it('puts the cursor in the right document of a multi-document file', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\n---\napiVersion: v1\nkind: ConfigMap\nda@\n');
    expect(locate(text, offset)).toMatchObject({ docIndex: 1, path: [], word: 'da' });
  });

  it('does not count a sibling key\'s sequence as part of this one', () => {
    // `volumes:` above `containers:`, both at the same indent, both with items at the same
    // indent. Counting through the owning key reported the first container as the second.
    const { text, offset } = at([
      'spec:', '  volumes:', '  - name: v', '  containers:', '  - name: a', '    im@',
    ].join('\n'));
    expect(locate(text, offset).path).toEqual(['spec', 'containers', 0]);
  });

  it('offers nothing inside a comment', () => {
    const { text, offset } = at('spec:\n  # a note about no@\n');
    expect(locate(text, offset).where).toBe('none');
  });

  it('offers nothing inside a block scalar, where the content is not YAML', () => {
    const { text, offset } = at('data:\n  config: |\n    some: text\n    that: is@ not yaml\n');
    expect(locate(text, offset).where).toBe('none');
  });
});

/* ------------------------------------------------------------------ completion */

describe('completeAt', () => {
  it('offers the keys of the node the cursor is under, and nothing from elsewhere', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  @\n');
    const got = completeAt(text, offset, resolve);
    expect(got.status).toBe('cluster');
    expect(got.items.map((i) => i.label))
      .toEqual(['containers', 'nodeName', 'restartPolicy', 'terminationGracePeriodSeconds']);
    // `apiVersion` is not under `spec`, so it is not offered there.
    expect(got.items.map((i) => i.label)).not.toContain('apiVersion');
  });

  it('marks a key the server requires', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  @\n');
    expect(completeAt(text, offset, resolve).items.find((i) => i.label === 'containers')?.required).toBe(true);
  });

  it('leaves out keys the document already has, because YAML keys are unique', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  nodeName: a\n  @\n');
    const labels = completeAt(text, offset, resolve).items.map((i) => i.label);
    expect(labels).not.toContain('nodeName');
    expect(labels).toContain('containers');
  });

  it('offers the enum of a value position', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  restartPolicy: @\n');
    const got = completeAt(text, offset, resolve);
    expect(got.items.map((i) => i.label)).toEqual(['Always', 'Never', 'OnFailure']);
    expect(got.items.every((i) => i.kind === 'value')).toBe(true);
  });

  it('offers nothing for a value with no enum, rather than inventing one', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  nodeName: @\n');
    expect(completeAt(text, offset, resolve).items).toEqual([]);
  });

  it('offers the kinds this cluster serves for `kind`, from the schema set itself', () => {
    const { text, offset } = at('apiVersion: v1\nkind: @\n');
    const labels = completeAt(text, offset, resolve).items.map((i) => i.label);
    expect(labels).toContain('ConfigMap');
    expect(labels).toContain('Pod');
    expect(labels).toContain('Service');
  });

  it('offers nothing but says why when the cluster has no schema for the kind', () => {
    const { text, offset } = at('apiVersion: v1\nkind: VirtualMachine\nspec:\n  @\n');
    const got = completeAt(text, offset, resolve);
    expect(got.items).toEqual([]);
    expect(got.status).toBe('unknown-kind');
    expect(got.reason).toContain('VirtualMachine');
  });

  it('offers nothing but says why when no schema was read at all', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  @\n');
    const got = completeAt(text, offset, () => ({ status: 'no-cluster', reason: 'no cluster was reachable' }));
    expect(got.items).toEqual([]);
    expect(got.status).toBe('no-cluster');
  });

  it('offers a free-form map\'s keys as nothing at all, because they are the user\'s own', () => {
    const { text, offset } = at('apiVersion: v1\nkind: ConfigMap\ndata:\n  @\n');
    const got = completeAt(text, offset, resolve);
    expect(got.items).toEqual([]);
    expect(got.status).toBe('cluster');
  });

  it('carries the server\'s description so it can be shown beside the suggestion', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  @\n');
    const item = completeAt(text, offset, resolve).items.find((i) => i.label === 'nodeName');
    expect(item?.documentation).toBe('NodeName indicates in which node this pod is scheduled.');
  });

  it('suggests a shape for the key it inserts, not just the name', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  @\n');
    const items = completeAt(text, offset, resolve).items;
    // An object- or array-valued key is more useful with its colon and nothing after it, since
    // its contents go on the next line; a scalar one is more useful with the space the value
    // follows.
    expect(items.find((i) => i.label === 'containers')?.insert).toBe('containers:');
    expect(items.find((i) => i.label === 'nodeName')?.insert).toBe('nodeName: ');
  });

  /**
   * The third tier of completion: values that are facts about what is in the cluster RIGHT NOW,
   * rather than about what it will accept. They are passed in rather than read here, because a
   * completion that reads the cluster on a keystroke needs a debounce and a cache that belong
   * where the asking happens -- and because "we did not look" and "there are none" are different
   * answers that must not render identically. An absent field is the first; an empty array is the
   * second.
   */
  describe('the live tier', () => {
    it('offers the namespaces the caller already knows about, marked as live', () => {
      const { text, offset } = at('apiVersion: v1\nkind: Pod\nmetadata:\n  namespace: @\n');
      const got = completeAt(text, offset, resolve, { namespaces: ['default', 'kube-system'] });
      expect(got.items.map((i) => [i.label, i.source]))
        .toEqual([['default', 'live'], ['kube-system', 'live']]);
    });

    it('offers nothing where nobody looked, and says so rather than showing an empty list', () => {
      const { text, offset } = at('apiVersion: v1\nkind: Pod\napiVersion: @\n');
      const got = completeAt(text, offset, resolve);
      expect(got.items).toEqual([]);
      expect(got.status).toBe('no-cluster');
      expect(got.reason).toContain('not read');
    });

    it('offers the group-versions the cluster\'s own index listed', () => {
      const { text, offset } = at('apiVersion: @\n');
      const got = completeAt(text, offset, resolve, { apiVersions: ['v1', 'apps/v1'] });
      expect(got.items.map((i) => i.label)).toEqual(['v1', 'apps/v1']);
      expect(got.status).toBe('cluster');
    });

    it('does not offer live values where the schema already states them', () => {
      // An enum is what the server will ACCEPT and is the better answer; the live tier does not
      // get to override it.
      const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  restartPolicy: @\n');
      const got = completeAt(text, offset, resolve, { namespaces: ['default'] });
      expect(got.items.every((i) => i.source === 'cluster')).toBe(true);
    });
  });

  it('filters by the partial word, so the caller does not have to', () => {
    const { text, offset } = at('apiVersion: v1\nkind: Pod\nspec:\n  rest@\n');
    expect(completeAt(text, offset, resolve).items.map((i) => i.label)).toEqual(['restartPolicy']);
  });
});

/* ------------------------------------------------------------------ validation */

const messages = (text: string, r: Resolve = resolve): string[] =>
  validate(text, r).diagnostics.map((d) => `${d.severity} ${d.path}: ${d.message}`);

describe('validate: locally, with no cluster and no permissions', () => {
  it('accepts a manifest that matches the schema', () => {
    expect(messages([
      'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: web', 'spec:',
      '  restartPolicy: Always', '  containers:', '  - name: app', '    image: nginx', '',
    ].join('\n'))).toEqual([]);
  });

  it('reports a field the schema does not describe', () => {
    const got = messages('apiVersion: v1\nkind: Pod\nspec:\n  containers: []\n  bogus: 1\n');
    expect(got).toEqual(['error spec.bogus: the v1 schema for Pod describes no field spec.bogus']);
  });

  it('reports a wrong type without ever quoting the value', () => {
    const text = 'apiVersion: v1\nkind: Pod\nspec:\n  containers: []\n  nodeName: 12345\n';
    const got = validate(text, resolve).diagnostics;
    expect(got).toHaveLength(1);
    expect(got[0]!.message).toBe('spec.nodeName is a string in the v1 schema for Pod, and this is a number');
    // The value is never in the message. A manifest in an editor holds whatever the user put in
    // it, and a diagnostic is a string this app assembles, stores in no receipt and shows on a
    // page -- so it names the path and the type and never the contents.
    expect(JSON.stringify(got)).not.toContain('12345');
  });

  it('reports a missing required field', () => {
    expect(messages('apiVersion: v1\nkind: Pod\nspec:\n  nodeName: a\n'))
      .toEqual(['error spec: spec requires containers, which is not set']);
  });

  /*
    A missing field has no position of its own, so something else has to carry the marker. The
    block it is missing FROM is the obvious candidate and the wrong one: a Deployment's `spec`
    runs for a dozen lines, and underlining all of them says "somewhere in here" when the editor
    could say "here". The key that names the block is one word and is what a person clicks.
  */
  it('points a missing-field marker at the key that names the block, not the whole block', () => {
    const text = 'apiVersion: v1\nkind: Pod\nspec:\n  nodeName: a\n';
    const got = validate(text, resolve).diagnostics;
    expect(got).toHaveLength(1);
    expect(text.slice(got[0]!.start, got[0]!.end)).toBe('spec');
  });

  it('points a missing-field marker at the item when a sequence item is short of a field', () => {
    const text = 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    - image: nginx\n';
    const got = validate(text, resolve).diagnostics;
    expect(got.map((d) => d.path)).toEqual(['spec.containers[0]']);
    // No owning key for an item in a sequence, so the item's own span is what is left.
    expect(text.slice(got[0]!.start, got[0]!.end)).toBe('image: nginx');
  });

  /*
    A node's YAML range runs to the start of whatever follows it, so a block's last line takes the
    newline with it. A marker that spills onto the next line underlines a line with nothing wrong.
  */
  it('keeps a marker off the line below it', () => {
    const text = 'apiVersion: v1\nkind: Pod\nspec:\n  containers: []\n  nodeName: 12\n';
    const got = validate(text, resolve).diagnostics;
    expect(text.slice(got[0]!.start, got[0]!.end)).toBe('12');
  });

  it('reports a value outside an enum, and lists the ones the server will take', () => {
    expect(messages('apiVersion: v1\nkind: Pod\nspec:\n  containers: []\n  restartPolicy: Sometimes\n'))
      .toEqual(['error spec.restartPolicy: spec.restartPolicy must be one of Always, Never, OnFailure']);
  });

  it('accepts either side of a oneOf, which is how IntOrString is written', () => {
    const asInt = 'apiVersion: v1\nkind: Service\nspec:\n  ports:\n  - targetPort: 8080\n';
    const asName = 'apiVersion: v1\nkind: Service\nspec:\n  ports:\n  - targetPort: http\n';
    expect(messages(asInt)).toEqual([]);
    expect(messages(asName)).toEqual([]);
  });

  it('accepts a quoted number where a string is wanted, and rejects a bare one', () => {
    expect(messages('apiVersion: v1\nkind: ConfigMap\ndata:\n  port: "8080"\n')).toEqual([]);
    expect(messages('apiVersion: v1\nkind: ConfigMap\ndata:\n  port: 8080\n'))
      .toEqual(['error data.port: data.port is a string in the v1 schema for ConfigMap, and this is a number']);
  });

  it('accepts null anywhere, because null is how YAML spells absent', () => {
    expect(messages('apiVersion: v1\nkind: Pod\nmetadata:\n  name:\nspec:\n  containers: []\n')).toEqual([]);
  });

  it('reports a sequence where an object belongs and the other way round', () => {
    expect(messages('apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    name: app\n'))
      .toEqual(['error spec.containers: spec.containers is an array in the v1 schema for Pod, and this is an object']);
  });

  it('reports the parser\'s own syntax errors, with offsets', () => {
    // Not `kind: Pod` followed by an indented line, which is a multi-line plain scalar and
    // perfectly legal YAML -- a first draft of this test asserted an error that does not exist.
    const got = validate('a: 1\n b: 2\n', resolve).diagnostics;
    expect(got.length).toBeGreaterThan(0);
    expect(got[0]!.severity).toBe('error');
    expect(got[0]!.end).toBeGreaterThan(got[0]!.start);
  });

  it('says a document names no kind rather than validating it against nothing', () => {
    const got = validate('metadata:\n  name: x\n', resolve);
    expect(got.documents[0]!.status).toBe('no-kind');
    expect(got.diagnostics.map((d) => d.severity)).toEqual(['warning']);
  });

  /**
   * THE WHOLE POINT OF LOCAL VALIDATION. It runs with no cluster, no kubectl and no permissions,
   * so a resolver that can answer nothing must still produce the parse errors and must NOT
   * produce a page full of "unknown field".
   */
  it('still finds syntax errors with no schema at all, and invents no others', () => {
    const none: Resolve = () => ({ status: 'no-cluster', reason: 'no cluster was reachable' });
    const got = validate('apiVersion: v1\nkind: Pod\nspec:\n  bogus: 1\n  nodeName: 9\n', none);
    expect(got.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(got.documents[0]!.status).toBe('no-cluster');
    const broken = validate('a: 1\n b: 2\n', none);
    expect(broken.diagnostics.some((d) => d.severity === 'error')).toBe(true);
  });

  it('validates each document of a multi-document file against its own schema', () => {
    const text = [
      'apiVersion: v1', 'kind: ConfigMap', 'data:', '  a: "1"',
      '---',
      'apiVersion: v1', 'kind: Pod', 'spec:', '  nodeName: 1', '  containers: []', '',
    ].join('\n');
    const got = validate(text, resolve);
    expect(got.documents.map((d) => d.kind)).toEqual(['ConfigMap', 'Pod']);
    expect(got.diagnostics).toHaveLength(1);
    // The offset is into the WHOLE text, so an editor can mark it without re-deriving anything.
    expect(text.slice(got.diagnostics[0]!.start, got.diagnostics[0]!.end)).toBe('1');
  });

  it('flags nothing inside a subtree the server said it does not validate', () => {
    const preserve: Resolve = () => ({
      status: 'cluster',
      set: parseSchemaSet(JSON.stringify({
        components: {
          schemas: {
            X: {
              type: 'object',
              properties: {
                apiVersion: { type: 'string' },
                kind: { type: 'string' },
                spec: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true },
              },
              'x-kubernetes-group-version-kind': [{ group: 'x.io', kind: 'X', version: 'v1' }],
            },
          },
        },
      }))!,
      schemaName: 'X',
    });
    expect(messages('apiVersion: x.io/v1\nkind: X\nspec:\n  whatever: 1\n  nested:\n    also: true\n', preserve))
      .toEqual([]);
  });

  /**
   * A manifest in an editor holds whatever its author put in it, and a diagnostic is a sentence
   * this app assembles, renders on a page and may hand to anything else later. It names the path
   * and the expected type and NEVER the contents.
   */
  it('never puts a value from the buffer in a message, not even a secret one', () => {
    const text = [
      'apiVersion: v1', 'kind: Secret', 'stringData:', '  password: hunter2',
      '  rounds: 12', 'bogus: s3cr3t-field-name', '',
    ].join('\n');
    const secretSchema: Resolve = () => ({
      status: 'cluster',
      set: parseSchemaSet(JSON.stringify({
        components: {
          schemas: {
            S: {
              type: 'object',
              properties: {
                apiVersion: { type: 'string' },
                kind: { type: 'string' },
                stringData: { type: 'object', additionalProperties: { type: 'string' } },
              },
              'x-kubernetes-group-version-kind': [{ group: '', kind: 'Secret', version: 'v1' }],
            },
          },
        },
      }))!,
      schemaName: 'S',
    });
    const got = validate(text, secretSchema);
    expect(got.diagnostics.length).toBeGreaterThan(0);
    const said = JSON.stringify(got.diagnostics.map((d) => [d.path, d.message]));
    expect(said).not.toContain('hunter2');
    expect(said).not.toContain('s3cr3t');
    // The OFFSETS still point at it, which is the point: an editor marks the span, the engine
    // never repeats the bytes.
    expect(got.diagnostics.some((d) => d.start > 0)).toBe(true);
  });

  it('refuses to analyse a document past its cap instead of chewing through it', () => {
    const huge = `apiVersion: v1\nkind: Pod\n# ${'x'.repeat(MAX_MANIFEST_BYTES)}\n`;
    const got = validate(huge, resolve);
    expect(got.truncated).toBe(true);
    expect(got.documents).toEqual([]);
    expect(completeAt(huge, huge.length - 1, resolve).items).toEqual([]);
  });

  it('caps how much it will report, so a generated file cannot flood the page', () => {
    const lines = ['apiVersion: v1', 'kind: Pod', 'spec:', '  containers: []'];
    for (let i = 0; i < 400; i += 1) lines.push(`  bogus${String(i)}: 1`);
    const got = validate(lines.join('\n'), resolve);
    expect(got.diagnostics.length).toBeLessThanOrEqual(201);
    expect(got.truncated).toBe(true);
  });
});
