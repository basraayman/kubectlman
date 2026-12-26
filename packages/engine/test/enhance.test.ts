import { describe, expect, it } from 'vitest';
import { emissionOf, enhance, TRANSFORMS, type TransformId } from '../src/enhance.js';
import { MAX_MANIFEST_BYTES, type Resolve } from '../src/manifest.js';
import { parseSchemaSet, schemaForKind, type SchemaSet } from '../src/schema.js';

/**
 * The shapes the API server actually writes, trimmed. The `allOf`-wrapped `$ref` and the
 * array-valued `x-kubernetes-group-version-kind` are not stylistic choices here: `strip` decides
 * where an ObjectMeta is by following the ref, so a test with a flattened schema would exercise a
 * document Kubernetes never sends.
 */
const DOC = {
  components: {
    schemas: {
      'io.k8s.api.apps.v1.Deployment': {
        type: 'object',
        properties: {
          apiVersion: { type: 'string' },
          kind: { type: 'string' },
          metadata: { allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
          spec: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.apps.v1.DeploymentSpec' }] },
          status: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.apps.v1.DeploymentStatus' }] },
        },
        'x-kubernetes-group-version-kind': [{ group: 'apps', kind: 'Deployment', version: 'v1' }],
      },
      'io.k8s.api.apps.v1.DeploymentSpec': {
        type: 'object',
        required: ['selector', 'template'],
        properties: {
          replicas: { type: 'integer' },
          selector: { allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.LabelSelector' }] },
          strategy: { type: 'object', properties: { type: { type: 'string' } } },
          pausedFor: { type: 'object', properties: { reason: { type: 'string' } } },
          template: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.PodTemplateSpec' }] },
        },
      },
      'io.k8s.api.apps.v1.DeploymentStatus': { type: 'object', properties: { replicas: { type: 'integer' } } },
      'io.k8s.api.core.v1.PodTemplateSpec': {
        type: 'object',
        properties: {
          metadata: { allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
          spec: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.PodSpec' }] },
        },
      },
      'io.k8s.api.core.v1.PodSpec': {
        type: 'object',
        required: ['containers'],
        properties: {
          containers: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.Container' }] } },
          nodeName: { type: 'string' },
          volumes: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, emptyDir: { type: 'object', properties: { medium: { type: 'string' } } } } } },
        },
      },
      'io.k8s.api.core.v1.Container': {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          image: { type: 'string' },
          resources: { type: 'object', properties: { limits: { type: 'object', additionalProperties: { type: 'string' } } } },
        },
      },
      'io.k8s.apimachinery.pkg.apis.meta.v1.LabelSelector': {
        type: 'object',
        properties: { matchLabels: { type: 'object', additionalProperties: { type: 'string' } } },
      },
      'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta': {
        type: 'object',
        properties: {
          name: { type: 'string' },
          namespace: { type: 'string' },
          labels: { type: 'object', additionalProperties: { type: 'string' } },
          annotations: { type: 'object', additionalProperties: { type: 'string' } },
          uid: { type: 'string' },
          resourceVersion: { type: 'string' },
          creationTimestamp: { type: 'string' },
          generation: { type: 'integer' },
          managedFields: { type: 'array', items: { type: 'object' } },
          ownerReferences: { type: 'array', items: { type: 'object' } },
        },
      },
      'io.k8s.api.core.v1.ConfigMap': {
        type: 'object',
        properties: {
          apiVersion: { type: 'string' },
          kind: { type: 'string' },
          metadata: { allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
          data: { type: 'object', additionalProperties: { type: 'string' } },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'ConfigMap', version: 'v1' }],
      },
    },
  },
};

const set: SchemaSet = parseSchemaSet(JSON.stringify(DOC))!;

const resolve: Resolve = (apiVersion, kind) => {
  const name = schemaForKind(set, apiVersion, kind);
  return name === undefined
    ? { status: 'unknown-kind', set, reason: `no kind ${kind}` }
    : { status: 'cluster', set, schemaName: name };
};

const noSchema: Resolve = () => ({ status: 'no-cluster', reason: 'nothing was asked' });

const group = (answer: ReturnType<typeof enhance>, id: TransformId) =>
  answer.groups.find((g) => g.id === id)!;

/** A Deployment as `kubectl get -o yaml` writes one, which is what ingest hands the enhancer. */
const LIVE_DEPLOYMENT = [
  'apiVersion: apps/v1',
  'kind: Deployment',
  'metadata:',
  '  annotations:',
  '    deployment.kubernetes.io/revision: "1"',
  '    kubectl.kubernetes.io/last-applied-configuration: |',
  '      {"apiVersion":"apps/v1","kind":"Deployment"}',
  '  creationTimestamp: "2026-11-12T12:41:58Z"',
  '  generation: 1',
  '  labels:',
  '    k8s-app: kube-dns',
  '  name: coredns',
  '  namespace: kube-system',
  '  resourceVersion: "1057287"',
  '  uid: df50086d-5f75-40db-9559-76d12c42c820',
  'spec:',
  '  replicas: 2',
  '  selector:',
  '    matchLabels:',
  '      k8s-app: kube-dns',
  '  template:',
  '    metadata:',
  '      creationTimestamp: null',
  '      labels:',
  '        k8s-app: kube-dns',
  '    spec:',
  '      containers:',
  '      - image: coredns/coredns:1.13.1',
  '        name: coredns',
  '        resources: {}',
  'status:',
  '  replicas: 2',
  '',
].join('\n');

describe('emissionOf', () => {
  /**
   * The measurement the whole feature rests on. AST-only means every answer is a re-emission, so
   * if a re-emission reformats, no group can be "formatting only" and the affordance the design
   * asks for -- formatting separable and off by default -- cannot exist. It only exists because
   * `yaml` round-trips these files exactly once its two layout options match what they use.
   */
  it('reproduces kubectl\'s own layout, and says so', () => {
    const e = emissionOf(LIVE_DEPLOYMENT);
    expect(e.exact).toBe(true);
    expect(e.options).toMatchObject({ indent: 2, indentSeq: false });
  });

  it('reproduces a hand-written file that indents its sequences, at either width', () => {
    const two = 'kind: Pod\nspec:\n  containers:\n    - name: c\n      image: nginx\n';
    expect(emissionOf(two)).toMatchObject({ exact: true, options: { indent: 2, indentSeq: true } });
    const four = 'kind: Pod\nspec:\n    containers:\n        - name: c\n          image: nginx\n';
    expect(emissionOf(four)).toMatchObject({ exact: true, options: { indent: 4, indentSeq: true } });
  });

  it('admits it cannot reproduce a flow-style file rather than quietly rewriting one', () => {
    const flow = 'kind: Pod\nmetadata: {name: a}\n';
    expect(emissionOf(flow).exact).toBe(false);
  });
});

describe('enhance', () => {
  describe('what it reports', () => {
    it('names every transform, whether or not it had anything to do', () => {
      const a = enhance('kind: ConfigMap\napiVersion: v1\n', { apply: [], resolve });
      expect(a.groups.map((g) => g.id)).toEqual([...TRANSFORMS]);
      for (const g of a.groups) expect(typeof g.detail).toBe('string');
    });

    it('applies nothing the caller did not ask for', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: [], resolve });
      expect(a.applied).toEqual([]);
      expect(a.text).toBe(LIVE_DEPLOYMENT);
      expect(a.reformatted).toBe(false);
    });

    it('holds formatting apart from content, and leaves it off', () => {
      const fmt = enhance(LIVE_DEPLOYMENT, { apply: [], resolve }).groups.filter((g) => g.formattingOnly);
      expect(fmt.map((g) => g.id)).toEqual(['format']);
      for (const g of fmt) expect(g.defaultOn).toBe(false);
      for (const g of enhance(LIVE_DEPLOYMENT, { apply: [], resolve }).groups.filter((g) => !g.formattingOnly)) {
        expect(g.defaultOn).toBe(true);
      }
    });

    /**
     * The design's one load-bearing sentence about the diff: "180 of these 200 lines are
     * whitespace" is the most useful thing a reviewer can be told, and it is a number per group.
     */
    it('counts the lines each group alone moves, not the lines an insertion pushed down', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: [], resolve });
      // `strip` only takes lines out of this document, so its count is the drop in line count.
      const stripOnly = enhance(LIVE_DEPLOYMENT, { apply: ['strip'], resolve });
      const removed = LIVE_DEPLOYMENT.split('\n').length - stripOnly.text.split('\n').length;
      expect(removed).toBeGreaterThan(5);
      expect(group(a, 'strip').lines).toBe(removed);
      /*
        `labels` ADDS ONE LINE, four lines into a thirty-line file. Comparing line i to line i --
        which is what this measure was at first -- calls every line below an insertion changed, and
        reported 117 lines of a 123-line Deployment for a single added label.
      */
      expect(group(a, 'labels').lines).toBe(1);
      expect(group(a, 'labels').count).toBe(1);
    });

    it('measures a reorder as the lines it moved and not as the whole file', () => {
      // `format` here only reorders `metadata`'s keys: `name` and `namespace` move above
      // `annotations` and `labels`. Nothing is added or removed, and a positional comparison
      // would call every line from the first moved one to the last one changed.
      const a = enhance(LIVE_DEPLOYMENT, { apply: [], resolve });
      const g = group(a, 'format');
      expect(g.lines).toBeGreaterThan(0);
      expect(g.lines).toBeLessThan(LIVE_DEPLOYMENT.split('\n').length / 2);
    });
  });

  it('leaves out no document, however many there are', () => {
    const many = Array.from({ length: 250 }, (_, i) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c${String(i)}\n`).join('---\n');
    for (const apply of [['labels'], ['format'], []] as TransformId[][]) {
      const { text } = enhance(many, { apply, resolve });
      expect([apply, text.match(/^  name: c\d+$/gm)?.length, text.match(/^---$/gm)?.length]).toEqual([apply, 250, 249]);
    }
  });

  describe('strip: what a live cluster adds and a manifest cannot carry', () => {
    it('removes the server-assigned fields and the status block', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['strip'], resolve });
      expect(a.text).not.toContain('resourceVersion');
      expect(a.text).not.toContain('uid:');
      expect(a.text).not.toContain('creationTimestamp');
      expect(a.text).not.toContain('generation: 1');
      expect(a.text).not.toContain('\nstatus:');
      // What it must NOT take: the object's own identity and the thing it describes.
      expect(a.text).toContain('name: coredns');
      expect(a.text).toContain('namespace: kube-system');
      expect(a.text).toContain('replicas: 2');
      expect(a.text).toContain('image: coredns/coredns:1.13.1');
    });

    it('removes the annotation that carries a second copy of the whole object', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['strip'], resolve });
      expect(a.text).not.toContain('last-applied-configuration');
      // The annotations the user put there stay.
      expect(a.text).toContain('deployment.kubernetes.io/revision');
    });

    it('reaches the metadata inside a pod template, which is where the null timestamp is', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['strip'], resolve });
      expect(a.text).not.toContain('creationTimestamp: null');
      expect(a.text).toContain('k8s-app: kube-dns');
    });

    it('names a path for every field it took, and no value', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['strip'], resolve });
      const paths = group(a, 'strip').changes.map((c) => c.path);
      expect(paths).toContain('metadata.uid');
      expect(paths).toContain('metadata.resourceVersion');
      expect(paths).toContain('status');
      expect(paths).toContain('spec.template.metadata.creationTimestamp');
      // A uid is not a secret, but the rule that a change never quotes the buffer is the rule.
      for (const c of group(a, 'strip').changes) {
        expect(c.what + c.path).not.toContain('df50086d');
      }
    });

    /**
     * A ConfigMap may hold a key called `metadata` whose value has a key called `uid`, and
     * stripping inside it would delete a user's data. With a schema the ObjectMeta positions are
     * known; this is the case the schema is for.
     *
     * The nested map has to be a real map, not a block scalar that looks like one: a block scalar
     * is a string and the tree walk never enters it, so a test written that way would pass with
     * the ObjectMeta check deleted. Measured — it did.
     */
    it('does not strip inside a free-form map that happens to be called metadata', () => {
      const text = [
        'apiVersion: v1',
        'kind: ConfigMap',
        'metadata:',
        '  name: demo',
        '  uid: 11111111-1111-1111-1111-111111111111',
        'data:',
        '  metadata:',
        '    uid: keep-me',
        '    resourceVersion: keep-me-too',
        '',
      ].join('\n');
      const a = enhance(text, { apply: ['strip'], resolve });
      expect(a.text).toContain('uid: keep-me');
      expect(a.text).toContain('resourceVersion: keep-me-too');
      expect(a.text).not.toContain('11111111');
    });

    /**
     * With no schema the ObjectMeta positions are unknown, so only the root's is touched. The
     * alternative -- a table of the places a pod template can appear -- is the hand-written list
     * the schema exists to replace, and it would be wrong about every custom resource.
     */
    it('strips only the root metadata when nothing could say where the others are', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['strip'], resolve: noSchema });
      expect(a.text).not.toContain('resourceVersion');
      expect(a.text).toContain('creationTimestamp: null'); // the pod template's
      // It still did something, so this is a caveat on the answer rather than a group's reason
      // for being empty — a reason beside a list of changes reads as a failure.
      expect(a.notes.join(' ')).toContain('with no schema only the document\'s own metadata');
    });
  });

  describe('empty: what the schema says is not required', () => {
    it('removes an empty value the schema does not require', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['empty'], resolve });
      expect(a.text).not.toContain('resources: {}');
      expect(group(a, 'empty').changes.map((c) => c.path))
        .toContain('spec.template.spec.containers[0].resources');
    });

    it('keeps an empty value the schema requires', () => {
      const text = [
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: d',
        'spec:',
        '  selector: {}',
        '  template: {}',
        '',
      ].join('\n');
      const a = enhance(text, { apply: ['empty'], resolve });
      expect(a.text).toContain('selector: {}');
      expect(a.text).toContain('template: {}');
    });

    /**
     * An unknown field is a field nothing can say is optional. Removing it because the schema said
     * nothing would be the schema's silence read as permission, which is the opposite of how every
     * other answer in this editor is built.
     */
    it('keeps an empty value at a path the schema does not describe', () => {
      const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\nnotAField: {}\n';
      const a = enhance(text, { apply: ['empty'], resolve });
      expect(a.text).toContain('notAField: {}');
      expect(group(a, 'empty').count).toBe(0);
    });

    /**
     * One level deeper than the case above, and a different branch: there the schema HAD a node
     * and simply did not declare the key, here it has no node at all. Both answer "keep", and
     * without this one the no-node branch could be inverted with every test still passing.
     */
    it('keeps an empty value inside a subtree the schema knows nothing about', () => {
      const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\nnotAField:\n  inner: {}\n';
      const a = enhance(text, { apply: ['empty'], resolve });
      expect(a.text).toContain('inner: {}');
      expect(group(a, 'empty').count).toBe(0);
    });

    /**
     * A ConfigMap's `data` is a free-form map, so its keys are the author's and not the schema's.
     * `data: {a: null}` is a key somebody wrote, and an empty one is still theirs.
     */
    it('keeps an empty key of a free-form map, which is the author\'s and not the schema\'s', () => {
      const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\ndata:\n  blank:\n';
      const a = enhance(text, { apply: ['empty'], resolve });
      expect(a.text).toContain('blank:');
      expect(group(a, 'empty').count).toBe(0);
    });

    /**
     * Removing `limits: {}` is what makes `resources: {}` empty, so the walk has to judge the
     * deeper one first. Shallow-first leaves `resources: {limits: {}}` behind as `resources: {}`.
     */
    it('removes a map that only became empty when its own contents went', () => {
      const text = [
        'apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  name: d',
        'spec:', '  selector: {}', '  template:', '    spec:', '      containers:',
        '      - name: c', '        resources:', '          limits: {}', '',
      ].join('\n');
      const a = enhance(text, { apply: ['empty'], resolve });
      expect(a.text).not.toContain('resources:');
      expect(a.text).not.toContain('limits:');
    });

    /** `selector: {}` is every pod, and none is none. `emptyDir: {}` says which kind of volume it is. */
    it('keeps an empty map that says something by being there', () => {
      const text = [
        'apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  name: d', '  labels: {}', 'spec:', '  selector: {}', '  strategy: {}',
        '  pausedFor: {}', '  template:', '    spec:', '      volumes:', '      - name: v', '        emptyDir: {}',
        '      - name: w', '        emptyDir:', '          medium: null', '',
      ].join('\n');
      const a = enhance(text, { apply: ['empty'], resolve });
      expect(a.text.match(/^.*\{\}$/gm)).toEqual(['  selector: {}', '  pausedFor: {}', '        emptyDir: {}', '        emptyDir: {}']);
    });

    it('does nothing at all with no schema, and says why', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['empty'], resolve: noSchema });
      expect(a.text).toContain('resources: {}');
      expect(group(a, 'empty').count).toBe(0);
      expect(group(a, 'empty').reason).toContain('schema');
    });
  });

  describe('labels: the one recommended label that can be derived rather than invented', () => {
    it('adds app.kubernetes.io/name from the object\'s own name', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['labels'], resolve });
      expect(a.text).toContain('app.kubernetes.io/name: coredns');
      expect(group(a, 'labels').changes[0]!.path).toBe('metadata.labels.app.kubernetes.io/name');
    });

    it('leaves a label the author already set', () => {
      const text = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\n  labels:\n    app.kubernetes.io/name: theirs\n';
      const a = enhance(text, { apply: ['labels'], resolve });
      expect(a.text).toContain('app.kubernetes.io/name: theirs');
      expect(group(a, 'labels').count).toBe(0);
    });

    /**
     * A Deployment's selector is immutable and must keep matching its template, so a transform
     * that added a label to either would make the manifest unappliable rather than tidier.
     */
    it('never touches the selector or the pod template\'s labels', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['labels'], resolve });
      const spec = a.text.slice(a.text.indexOf('spec:'));
      expect(spec).not.toContain('app.kubernetes.io/name');
    });

    /**
     * Object names go to 253 characters and may be DNS subdomains; label values stop at 63 and
     * have their own syntax. Deriving one from the other is only right when it validates.
     */
    it('refuses to make a label value out of a name that is not one', () => {
      const text = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${'a'.repeat(80)}\n`;
      const a = enhance(text, { apply: ['labels'], resolve });
      expect(a.text).not.toContain('app.kubernetes.io/name');
      expect(group(a, 'labels').reason).toContain('label value');
    });

    it('does nothing when the document has no name to derive from', () => {
      const a = enhance('apiVersion: v1\nkind: ConfigMap\n', { apply: ['labels'], resolve });
      expect(a.text).not.toContain('app.kubernetes.io');
      expect(group(a, 'labels').count).toBe(0);
    });
  });

  describe('format: the group that changes nothing the cluster would store', () => {
    it('orders the keys a reader expects first, first', () => {
      const text = 'data:\n  a: "1"\nkind: ConfigMap\nmetadata:\n  labels:\n    x: y\n  name: n\napiVersion: v1\n';
      const a = enhance(text, { apply: ['format'], resolve });
      const keys = a.text.split('\n').filter((l) => /^\S/.test(l)).map((l) => l.split(':')[0]);
      expect(keys).toEqual(['apiVersion', 'kind', 'metadata', 'data']);
      expect(a.text.indexOf('name: n')).toBeLessThan(a.text.indexOf('x: y'));
    });

    it('settles the layout a file arrived with', () => {
      const four = 'kind: Pod\nspec:\n    containers:\n        - name: c\n';
      const a = enhance(four, { apply: ['format'], resolve });
      expect(a.text).toBe('kind: Pod\nspec:\n  containers:\n  - name: c\n');
    });

    it('changes nothing about what the document means', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['format'], resolve });
      expect(a.text).not.toBe(LIVE_DEPLOYMENT);
      expect(group(a, 'format').formattingOnly).toBe(true);
      // Every value still there, in the same order within its own block.
      for (const keep of ['coredns', 'kube-system', '1057287', 'df50086d', 'coredns/coredns:1.13.1']) {
        expect(a.text).toContain(keep);
      }
    });
  });

  describe('together', () => {
    it('applies the groups in a fixed order, whatever order they were asked in', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['format', 'labels', 'strip'], resolve });
      const b = enhance(LIVE_DEPLOYMENT, { apply: ['strip', 'format', 'labels'], resolve });
      expect(a.text).toBe(b.text);
      expect(a.applied).toEqual(b.applied);
    });

    it('turns a live object into something a person would commit', () => {
      const a = enhance(LIVE_DEPLOYMENT, { apply: ['strip', 'empty', 'labels', 'format'], resolve });
      expect(a.text).toBe([
        'apiVersion: apps/v1',
        'kind: Deployment',
        'metadata:',
        '  name: coredns',
        '  namespace: kube-system',
        '  labels:',
        '    k8s-app: kube-dns',
        '    app.kubernetes.io/name: coredns',
        '  annotations:',
        '    deployment.kubernetes.io/revision: "1"',
        'spec:',
        '  replicas: 2',
        '  selector:',
        '    matchLabels:',
        '      k8s-app: kube-dns',
        '  template:',
        '    metadata:',
        '      labels:',
        '        k8s-app: kube-dns',
        '    spec:',
        '      containers:',
        '      - image: coredns/coredns:1.13.1',
        '        name: coredns',
        '',
      ].join('\n'));
    });
  });

  describe('what it will not do', () => {
    /**
     * `kind: ConfigMap\n  more` is NOT a parse error — YAML reads it as one plain scalar spread
     * over two lines — so the broken document here is an unterminated flow map, which is one.
     */
    it('leaves a document it cannot parse exactly as it found it', () => {
      const broken = 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a\n';
      const a = enhance(broken, { apply: [...TRANSFORMS], resolve });
      expect(a.text).toBe(broken);
      expect(a.notes.join(' ')).toContain('could not be parsed');
      for (const g of a.groups) expect(g.count).toBe(0);
    });

    it('leaves a file past the analysis cap alone and says so', () => {
      const big = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\ndata:\n  a: "${'x'.repeat(MAX_MANIFEST_BYTES)}"\n`;
      const a = enhance(big, { apply: [...TRANSFORMS], resolve });
      expect(a.text).toBe(big);
      expect(a.notes.join(' ')).toContain('a manifest is enhanced up to 4 MB');
    });

    it('cleans a definition as large as the ones real clusters have', () => {
      const field = (i: number): string => `            field${String(i)}:\n              description: ${'what it is for, in words. '.repeat(10)}\n              type: string\n`;
      const crd = 'apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: bigs.example.com\n'
        + '  resourceVersion: "7"\n  uid: abc\nspec:\n  versions:\n  - name: v1\n    schema:\n      openAPIV3Schema:\n        properties:\n          spec:\n'
        + Array.from({ length: 2000 }, (_, i) => field(i)).join('') + 'status:\n  storedVersions:\n  - v1\n';
      expect(crd.length).toBeGreaterThan(600_000);
      const a = enhance(crd, { apply: ['strip'], resolve });
      expect(a.applied).toEqual(['strip']);
      expect(a.text).not.toMatch(/resourceVersion|uid:|storedVersions/);
      expect(a.text).toContain('field1999:');
    });

    it('enhances each document of a multi-document file on its own', () => {
      const text = `${LIVE_DEPLOYMENT}---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm\n  uid: zzz\n`;
      const a = enhance(text, { apply: ['strip'], resolve });
      expect(a.text).not.toContain('uid: zzz');
      expect(a.text).not.toContain('resourceVersion');
      expect(a.text.split('---').length).toBe(2);
      expect(group(a, 'strip').changes.some((c) => c.path === 'metadata.uid')).toBe(true);
    });
  });
});
