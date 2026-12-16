import { describe, expect, it } from 'vitest';
import {
  fieldsOf, groupVersionOf, indexEntryFor, nodeAt, parseOpenApiIndex, parseSchemaSet,
  schemaForKind, type SchemaSet,
} from '../src/schema.js';
import { redactText } from '../src/trace.js';

/* ------------------------------------------------------------------ real fixtures
 *
 * Captured on 16 December 2026 from docker-desktop, server v1.36.1, by running
 * `kubectl get --raw /openapi/v3` and `kubectl get --raw /openapi/v3/api/v1`. The index is the
 * real one, trimmed to a representative handful of its 47 entries; the schemas are the real
 * `components.schemas` entries for ConfigMap, Secret, Pod, PodSpec, Container, ContainerPort and
 * ObjectMeta, with the long descriptions shortened. Nothing about their SHAPE is invented: the
 * `allOf: [{$ref}]` wrapping, the `items.allOf` wrapping, the array-valued
 * `x-kubernetes-group-version-kind` and the `enum` beside a prose description are all the API
 * server's own spelling.
 */

/** `kubectl get --raw /openapi/v3`, trimmed. Note the entries that are NOT group-versions. */
const INDEX = JSON.stringify({
  paths: {
    '.well-known/openid-configuration': { serverRelativeURL: '/openapi/v3/.well-known/openid-configuration?hash=AAA' },
    api: { serverRelativeURL: '/openapi/v3/api?hash=BBB' },
    'api/v1': { serverRelativeURL: '/openapi/v3/api/v1?hash=B6B6A956CCCED3FDC486' },
    apis: { serverRelativeURL: '/openapi/v3/apis?hash=CCC' },
    'apis/apps': { serverRelativeURL: '/openapi/v3/apis/apps?hash=DDD' },
    'apis/apps/v1': { serverRelativeURL: '/openapi/v3/apis/apps/v1?hash=7C0A5B1E' },
    'apis/kubevirt.io/v1alpha3': { serverRelativeURL: '/openapi/v3/apis/kubevirt.io/v1alpha3?hash=EEE' },
  },
});

const DOC = {
  openapi: '3.0.0',
  info: { title: 'Kubernetes', version: 'v1.36.1' },
  paths: {},
  components: {
    schemas: {
      'io.k8s.api.core.v1.ConfigMap': {
        description: 'ConfigMap holds configuration data for pods to consume.',
        type: 'object',
        properties: {
          apiVersion: { description: 'APIVersion defines the versioned schema.', type: 'string' },
          binaryData: { description: 'BinaryData contains the binary data.', type: 'object', additionalProperties: { type: 'string', format: 'byte' } },
          data: { description: 'Data contains the configuration data.', type: 'object', additionalProperties: { type: 'string' } },
          immutable: { description: 'Immutable, if set to true, ensures that data stored is not updated.', type: 'boolean' },
          kind: { description: 'Kind is a string value representing the REST resource.', type: 'string' },
          metadata: { description: 'Standard object\'s metadata.', default: {}, allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'ConfigMap', version: 'v1' }],
      },
      'io.k8s.api.core.v1.Secret': {
        description: 'Secret holds secret data of a certain type.',
        type: 'object',
        properties: {
          apiVersion: { description: 'APIVersion defines the versioned schema.', type: 'string' },
          data: { description: 'Data contains the secret data.', type: 'object', additionalProperties: { type: 'string', format: 'byte' } },
          immutable: { description: 'Immutable, if set to true, ensures that data stored is not updated.', type: 'boolean' },
          kind: { description: 'Kind is a string value representing the REST resource.', type: 'string' },
          metadata: { description: 'Standard object\'s metadata.', default: {}, allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
          stringData: { description: 'stringData allows specifying non-binary secret data in string form.', type: 'object', additionalProperties: { type: 'string' } },
          type: { description: 'Used to facilitate programmatic handling of secret data.', type: 'string' },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'Secret', version: 'v1' }],
      },
      'io.k8s.api.core.v1.Pod': {
        description: 'Pod is a collection of containers that can run on a host.',
        type: 'object',
        properties: {
          apiVersion: { description: 'APIVersion defines the versioned schema.', type: 'string' },
          kind: { description: 'Kind is a string value representing the REST resource.', type: 'string' },
          metadata: { description: 'Standard object\'s metadata.', default: {}, allOf: [{ $ref: '#/components/schemas/io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta' }] },
          spec: { description: 'Specification of the desired behavior of the pod.', default: {}, allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.PodSpec' }] },
        },
        'x-kubernetes-group-version-kind': [{ group: '', kind: 'Pod', version: 'v1' }],
      },
      'io.k8s.api.core.v1.PodSpec': {
        description: 'PodSpec is a description of a pod.',
        type: 'object',
        required: ['containers'],
        properties: {
          containers: {
            description: 'List of containers belonging to the pod.',
            type: 'array',
            items: { default: {}, allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.Container' }] },
            'x-kubernetes-list-type': 'map',
          },
          nodeName: { description: 'NodeName indicates in which node this pod is scheduled.', type: 'string' },
          nodeSelector: { description: 'NodeSelector is a selector.', type: 'object', additionalProperties: { type: 'string' } },
          restartPolicy: {
            description: 'Restart policy for all containers within the pod.\n\nPossible enum values:\n - `"Always"`',
            type: 'string',
            enum: ['Always', 'Never', 'OnFailure'],
          },
          terminationGracePeriodSeconds: { description: 'Optional duration in seconds.', type: 'integer', format: 'int64' },
        },
      },
      'io.k8s.api.core.v1.Container': {
        description: 'A single application container that you want to run within a pod.',
        type: 'object',
        required: ['name'],
        properties: {
          image: { description: 'Container image name.', type: 'string' },
          name: { description: 'Name of the container specified as a DNS_LABEL.', type: 'string', default: '' },
          ports: {
            description: 'List of ports to expose from the container.',
            type: 'array',
            items: { default: {}, allOf: [{ $ref: '#/components/schemas/io.k8s.api.core.v1.ContainerPort' }] },
          },
        },
      },
      'io.k8s.api.core.v1.ContainerPort': {
        description: 'ContainerPort represents a network port in a single container.',
        type: 'object',
        required: ['containerPort'],
        properties: {
          containerPort: { description: 'Number of port to expose on the pod\'s IP address.', type: 'integer', format: 'int32', default: 0 },
          name: { description: 'If specified, this must be an IANA_SVC_NAME.', type: 'string' },
          protocol: {
            description: 'Protocol for port. Must be UDP, TCP, or SCTP.',
            type: 'string',
            default: 'TCP',
            enum: ['SCTP', 'TCP', 'UDP'],
          },
        },
      },
      // Here for one reason: its description is the real one, and it is the shape that makes
      // `redactText` replace a description wholesale. See the redaction tests at the bottom.
      'io.k8s.api.core.v1.ContainerImage': {
        description: 'Describe a container image',
        type: 'object',
        properties: {
          names: {
            description: 'Names by which this image is known. e.g. ["kubernetes.example/hyperkube:v1.0.7", "cloud-vendor.registry.example/cloud-vendor/hyperkube:v1.0.7"]',
            type: 'array',
            items: { type: 'string', default: '' },
          },
          sizeBytes: { description: 'The size of the image in bytes.', type: 'integer', format: 'int64' },
        },
      },
      'io.k8s.apimachinery.pkg.apis.meta.v1.ObjectMeta': {
        description: 'ObjectMeta is metadata that all persisted resources must have.',
        type: 'object',
        properties: {
          annotations: { description: 'Annotations is an unstructured key value map.', type: 'object', additionalProperties: { type: 'string' } },
          labels: { description: 'Map of string keys and values.', type: 'object', additionalProperties: { type: 'string' } },
          name: { description: 'Name must be unique within a namespace.', type: 'string' },
          namespace: { description: 'Namespace defines the space within which each name must be unique.', type: 'string' },
        },
      },
    },
  },
};

const API_V1 = JSON.stringify(DOC);
const set = (): SchemaSet => {
  const s = parseSchemaSet(API_V1);
  if (s === undefined) throw new Error('fixture did not parse');
  return s;
};

/* ------------------------------------------------------------------ the index */

describe('parseOpenApiIndex', () => {
  it('reads the group-versions and keeps the server\'s own hash as the cache key', () => {
    const index = parseOpenApiIndex(INDEX);
    expect(index).toBeDefined();
    expect(index!.get('api/v1')).toEqual({
      group: '', version: 'v1', path: '/openapi/v3/api/v1', hash: 'B6B6A956CCCED3FDC486',
    });
    expect(index!.get('apis/apps/v1')).toEqual({
      group: 'apps', version: 'v1', path: '/openapi/v3/apis/apps/v1', hash: '7C0A5B1E',
    });
    expect(index!.get('apis/kubevirt.io/v1alpha3')?.group).toBe('kubevirt.io');
  });

  it('drops the entries that are not a group-version at all', () => {
    const index = parseOpenApiIndex(INDEX);
    // `/openapi/v3` lists `api`, `apis`, every bare group, and an OIDC document. None of them
    // holds `components.schemas` for a kind, and asking for one would be a wasted megabyte.
    expect([...index!.keys()].sort()).toEqual(['api/v1', 'apis/apps/v1', 'apis/kubevirt.io/v1alpha3']);
  });

  it('answers undefined for anything that is not an index this app can read', () => {
    expect(parseOpenApiIndex('not json')).toBeUndefined();
    expect(parseOpenApiIndex('{"paths":[]}')).toBeUndefined();
    expect(parseOpenApiIndex('null')).toBeUndefined();
  });

  it('derives the path itself and never takes the server\'s serverRelativeURL as a path', () => {
    const hostile = JSON.stringify({
      paths: {
        'api/v1': { serverRelativeURL: '/openapi/v3/../../api/v1/namespaces/kube-system/secrets?hash=X' },
      },
    });
    // The key is a group-version this app can spell, so the entry survives -- with the path this
    // app built from the group and the version, not the one the server asked for.
    expect(parseOpenApiIndex(hostile)!.get('api/v1')!.path).toBe('/openapi/v3/api/v1');
  });

  it('refuses a group-version key that would walk out of /openapi/v3/', () => {
    for (const key of ['apis/foo%2f../../v1', 'apis/../../v1', 'apis/foo/../v1', 'api/..']) {
      const doc = JSON.stringify({ paths: { [key]: { serverRelativeURL: `/openapi/v3/${key}?hash=X` } } });
      expect([key, parseOpenApiIndex(doc)!.size]).toEqual([key, 0]);
    }
  });

  it('refuses a hash that is not a hash, rather than putting it in a URL', () => {
    const doc = JSON.stringify({
      paths: { 'api/v1': { serverRelativeURL: '/openapi/v3/api/v1?hash=../../etc&x=1' } },
    });
    // No usable hash is not a reason to skip the document: it is a reason to fetch it with no
    // cache key, which costs a request and cannot send a request anywhere unexpected.
    expect(parseOpenApiIndex(doc)!.get('api/v1')).toEqual({
      group: '', version: 'v1', path: '/openapi/v3/api/v1', hash: '',
    });
  });
});

describe('groupVersionOf', () => {
  it('splits an apiVersion the way the API spells it', () => {
    expect(groupVersionOf('v1')).toEqual({ group: '', version: 'v1', key: 'api/v1' });
    expect(groupVersionOf('apps/v1')).toEqual({ group: 'apps', version: 'v1', key: 'apis/apps/v1' });
    expect(groupVersionOf('kubevirt.io/v1alpha3'))
      .toEqual({ group: 'kubevirt.io', version: 'v1alpha3', key: 'apis/kubevirt.io/v1alpha3' });
  });

  /**
   * THE apiVersion IN AN EDITOR IS TYPED BY A HUMAN, which is the whole difference between this
   * and the capability work: that one only ever saw a group-version the cluster itself printed.
   * This one becomes a `--raw` path, and the gate allows the whole `/openapi/v3/` subtree.
   */
  it('refuses an apiVersion that would escape the allowed prefix', () => {
    for (const bad of [
      'foo/../..', '../v1', 'apps/../../api/v1/namespaces/kube-system/secrets', 'a//v1',
      'foo/bar/v1', '/v1', 'v1/', '%2e%2e/v1', 'APPS/v1', 'apps/V1', '',
      'apps/v1?hash=x', 'apps v1',
    ]) {
      expect([bad, groupVersionOf(bad)]).toEqual([bad, undefined]);
    }
  });

  it('agrees with capabilities.openApiPathFor, which is where the path is built', () => {
    expect(indexEntryFor('apps/v1')).toEqual({
      group: 'apps', version: 'v1', key: 'apis/apps/v1', path: '/openapi/v3/apis/apps/v1',
    });
    expect(indexEntryFor('foo/../..')).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ the schemas */

describe('parseSchemaSet', () => {
  it('indexes a kind by the apiVersion and kind a manifest names', () => {
    expect(schemaForKind(set(), 'v1', 'ConfigMap')).toBe('io.k8s.api.core.v1.ConfigMap');
    expect(schemaForKind(set(), 'v1', 'Pod')).toBe('io.k8s.api.core.v1.Pod');
    // The group-version-kind is an array, and the apiVersion in the document is what has to match.
    expect(schemaForKind(set(), 'apps/v1', 'Pod')).toBeUndefined();
    expect(schemaForKind(set(), 'v1', 'PodSpec')).toBeUndefined();
  });

  it('answers undefined for a document that is not an OpenAPI v3 document', () => {
    expect(parseSchemaSet('not json')).toBeUndefined();
    expect(parseSchemaSet('{"components":{}}')).toBeUndefined();
    expect(parseSchemaSet('{"components":{"schemas":[]}}')).toBeUndefined();
  });

  it('keeps the enum the server gave', () => {
    const s = set();
    const node = nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'restartPolicy']);
    expect(node?.enum).toEqual(['Always', 'Never', 'OnFailure']);
    expect(node?.type).toBe('string');
  });
});

describe('nodeAt: the one position-to-schema mapping', () => {
  it('follows the allOf-wrapped $ref the API server writes instead of a bare $ref', () => {
    const s = set();
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['metadata', 'name'])?.type).toBe('string');
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'nodeName'])?.type).toBe('string');
  });

  it('walks into an array by its index and on into the item\'s own schema', () => {
    const s = set();
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'containers', 0, 'image'])?.type).toBe('string');
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'containers', 3, 'ports', 0, 'containerPort'])?.type)
      .toBe('integer');
  });

  it('treats a map\'s keys as the map\'s value type, whatever the key is called', () => {
    const s = set();
    // `metadata.labels` is `additionalProperties: {type: string}`: every key is a string value,
    // and a key nobody declared is not an unknown field.
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['metadata', 'labels', 'app.kubernetes.io/name'])?.type)
      .toBe('string');
    expect(nodeAt(s, 'io.k8s.api.core.v1.ConfigMap', ['data', 'anything-at-all'])?.type).toBe('string');
  });

  it('answers undefined for a path the schema does not describe', () => {
    const s = set();
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'nope'])).toBeUndefined();
    expect(nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'nodeName', 'deeper'])).toBeUndefined();
    expect(nodeAt(s, 'io.k8s.api.core.v1.Nonexistent', [])).toBeUndefined();
  });
});

describe('fieldsOf: what may go here', () => {
  it('offers the keys of the node and says which the server requires', () => {
    const s = set();
    const spec = nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec']);
    const fields = fieldsOf(s, spec!);
    expect(fields.map((f) => f.name)).toEqual([
      'containers', 'nodeName', 'nodeSelector', 'restartPolicy', 'terminationGracePeriodSeconds',
    ]);
    expect(fields.find((f) => f.name === 'containers')?.required).toBe(true);
    expect(fields.find((f) => f.name === 'nodeName')?.required).toBe(false);
  });

  it('offers nothing for a scalar, because nothing goes under one', () => {
    const s = set();
    expect(fieldsOf(s, nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec', 'nodeName'])!)).toEqual([]);
  });

  it('offers nothing for a free-form map, because every key is the user\'s own', () => {
    const s = set();
    // Not an empty list by accident: a map has no declared keys, so suggesting any would be
    // inventing one. The VALUE type is still known, which is what nodeAt answers.
    expect(fieldsOf(s, nodeAt(s, 'io.k8s.api.core.v1.ConfigMap', ['data'])!)).toEqual([]);
  });

  it('carries the server\'s own description, which is the hover text', () => {
    const s = set();
    const fields = fieldsOf(s, nodeAt(s, 'io.k8s.api.core.v1.Pod', ['spec'])!);
    expect(fields.find((f) => f.name === 'containers')?.description)
      .toBe('List of containers belonging to the pod.');
    // The wrapper's description wins over the referenced type's: `spec` is described as
    // "Specification of the desired behavior of the pod", not as "PodSpec is a description".
    const top = fieldsOf(s, nodeAt(s, 'io.k8s.api.core.v1.Pod', [])!);
    expect(top.find((f) => f.name === 'spec')?.description)
      .toBe('Specification of the desired behavior of the pod.');
  });
});

/* ------------------------------------------------------------------ redaction
 *
 * The same trap the capability work hit, on a document an order of magnitude larger and far more
 * structured. These numbers were measured against the real `/openapi/v3/api/v1` from
 * docker-desktop (1591579 bytes, 251 schemas): the retained copy loses `data` from ConfigMap,
 * `data` and `stringData` from Secret, the group and version from three group-version-kinds, and
 * replaces five descriptions wholesale. The fixture above reproduces each of those.
 *
 * `openapi.test` does the same check one level up, on the route, so that reading the wrong field
 * fails there too.
 */
describe('redaction and the schema pipeline', () => {
  it('loses the fields a manifest is mostly made of', () => {
    const reduced = redactText(API_V1, { literals: [], secretContext: false });
    const whole = set();
    const after = parseSchemaSet(reduced.text);
    expect(after).toBeDefined();

    const names = (s: SchemaSet, schema: string, path: (string | number)[]): string[] =>
      fieldsOf(s, nodeAt(s, schema, path)!).map((f) => f.name);

    // ConfigMap without `data` is a ConfigMap schema that calls the only field anybody writes an
    // unknown field. It parses, it looks complete, and it is wrong.
    expect(names(whole, 'io.k8s.api.core.v1.ConfigMap', [])).toContain('data');
    expect(names(after!, 'io.k8s.api.core.v1.ConfigMap', [])).not.toContain('data');
    expect(reduced.redacted).toContain('data');
    expect(reduced.redacted).toContain('stringData');
  });

  it('loses the group and version a kind is indexed by, so the kind cannot be found at all', () => {
    const reduced = redactText(API_V1, { literals: [], secretContext: false });
    const after = parseSchemaSet(reduced.text);
    expect(schemaForKind(set(), 'v1', 'Secret')).toBe('io.k8s.api.core.v1.Secret');
    // `x-kubernetes-group-version-kind` is reduced to `{kind: 'Secret'}` -- the group and the
    // version are not on the Secret allowlist -- so there is nothing left to match an apiVersion.
    expect(schemaForKind(after!, 'v1', 'Secret')).toBeUndefined();
  });

  it('replaces whole descriptions, which are the hover text', () => {
    const reduced = redactText(API_V1, { literals: [], secretContext: false });
    expect(reduced.redacted).toContain('embedded-json');
    expect(reduced.text).toContain('[redacted]');
  });
});
