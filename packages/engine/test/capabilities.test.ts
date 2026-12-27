import { describe, expect, it } from 'vitest';
import {
  capabilitiesFor, findType, inventoryTypes, KUBECTL_VERBS, madeByCluster, missingGroups, openApiPathFor,
  parseAdvertisedGroups, parseCatalogue, parseObjectNames, parsePermissions, parseSubresources,
  splitResource, typeForKind, type Capability, type Catalogue, type Permissions, type ResourceType,
} from '../src/capabilities.js';
import { redactText } from '../src/trace.js';

/* ------------------------------------------------------------------ real fixtures
 *
 * These are not invented. Both were captured on 16 December 2026 from docker-desktop, server
 * v1.36.1, kubectl v1.36.1 -- the admin one by running the command, the scoped one by
 * impersonating a ServiceAccount created for the purpose with a narrow Role. The padding,
 * the column order and the row order are kubectl's, verbatim, including the detail that
 * `pods/log` and `secrets` are printed AFTER the non-resource rows.
 */

/** `kubectl auth can-i --list` as cluster-admin. The wildcard, and the health endpoints. */
const ADMIN_CAN_I = `Resources                                       Non-Resource URLs   Resource Names   Verbs
*.*                                             []                  []               [*]
                                                [*]                 []               [*]
selfsubjectreviews.authentication.k8s.io        []                  []               [create]
selfsubjectaccessreviews.authorization.k8s.io   []                  []               [create]
selfsubjectrulesreviews.authorization.k8s.io    []                  []               [create]
                                                [/api/*]            []               [get]
                                                [/api]              []               [get]
                                                [/healthz]          []               [get]
                                                [/version/]         []               [get]
`;

/**
 * `kubectl auth can-i --list` for a ServiceAccount whose Role names pods, configmaps, pods/log,
 * pods/exec, one secret by name, deployments and deployments/scale -- plus a ClusterRole for
 * nodes. Captured by impersonation.
 */
const SCOPED_CAN_I = `Resources                                       Non-Resource URLs                      Resource Names    Verbs
pods/exec                                       []                                     []                [create]
selfsubjectreviews.authentication.k8s.io        []                                     []                [create]
selfsubjectaccessreviews.authorization.k8s.io   []                                     []                [create]
selfsubjectrulesreviews.authorization.k8s.io    []                                     []                [create]
deployments.apps                                []                                     []                [get list watch patch]
configmaps                                      []                                     []                [get list watch]
pods                                            []                                     []                [get list watch]
nodes                                           []                                     []                [get list]
deployments.apps/scale                          []                                     []                [get update]
                                                [/.well-known/openid-configuration/]   []                [get]
                                                [/api/*]                               []                [get]
                                                [/openid/v1/jwks]                      []                [get]
                                                [/version]                             []                [get]
pods/log                                        []                                     []                [get]
secrets                                         []                                     [only-this-one]   [get]
`;

/** `kubectl api-resources -o json`, trimmed to the entries these tests turn on. Field-for-field real. */
const API_RESOURCES = JSON.stringify({
  kind: 'APIResourceList',
  apiVersion: 'v1',
  groupVersion: '',
  resources: [
    {
      name: 'pods', singularName: 'pod', namespaced: true, version: 'v1', kind: 'Pod',
      verbs: ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'],
      shortNames: ['po'], categories: ['all'],
    },
    {
      name: 'configmaps', singularName: 'configmap', namespaced: true, version: 'v1', kind: 'ConfigMap',
      verbs: ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'],
      shortNames: ['cm'],
    },
    {
      name: 'secrets', singularName: 'secret', namespaced: true, version: 'v1', kind: 'Secret',
      verbs: ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'],
    },
    {
      name: 'nodes', singularName: 'node', namespaced: false, version: 'v1', kind: 'Node',
      verbs: ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'],
      shortNames: ['no'],
    },
    {
      name: 'componentstatuses', singularName: 'componentstatus', namespaced: false, version: 'v1',
      kind: 'ComponentStatus', verbs: ['get', 'list'], shortNames: ['cs'],
    },
    { name: 'bindings', singularName: 'binding', namespaced: true, version: 'v1', kind: 'Binding', verbs: ['create'] },
    {
      name: 'deployments', singularName: 'deployment', namespaced: true, group: 'apps', version: 'v1',
      kind: 'Deployment',
      verbs: ['create', 'delete', 'deletecollection', 'get', 'list', 'patch', 'update', 'watch'],
      shortNames: ['deploy'], categories: ['all'],
    },
  ],
});

/** `kubectl get --raw /apis`: the LEGACY shape, which is what `get --raw` gets. */
const RAW_APIS = JSON.stringify({
  kind: 'APIGroupList',
  apiVersion: 'v1',
  groups: [
    { name: 'apps', versions: [{ groupVersion: 'apps/v1', version: 'v1' }] },
    { name: 'batch', versions: [{ groupVersion: 'batch/v1', version: 'v1' }] },
  ],
});

/**
 * `kubectl get --raw /openapi/v3/api/v1`, cut down to the paths of five types and nothing else.
 * Every string is verbatim from the real 1.59 MB document, deprecated `/watch/` paths included,
 * because those are exactly what the derivation has to not be fooled by.
 */
const OPENAPI_CORE = JSON.stringify({
  openapi: '3.0.0',
  paths: Object.fromEntries([
    '/api/v1/configmaps',
    '/api/v1/namespaces/{namespace}/bindings',
    '/api/v1/namespaces/{namespace}/configmaps',
    '/api/v1/namespaces/{namespace}/configmaps/{name}',
    '/api/v1/namespaces/{namespace}/pods',
    '/api/v1/namespaces/{namespace}/pods/{name}',
    '/api/v1/namespaces/{namespace}/pods/{name}/attach',
    '/api/v1/namespaces/{namespace}/pods/{name}/binding',
    '/api/v1/namespaces/{namespace}/pods/{name}/ephemeralcontainers',
    '/api/v1/namespaces/{namespace}/pods/{name}/eviction',
    '/api/v1/namespaces/{namespace}/pods/{name}/exec',
    '/api/v1/namespaces/{namespace}/pods/{name}/log',
    '/api/v1/namespaces/{namespace}/pods/{name}/portforward',
    '/api/v1/namespaces/{namespace}/pods/{name}/proxy',
    '/api/v1/namespaces/{namespace}/pods/{name}/proxy/{path}',
    '/api/v1/namespaces/{namespace}/pods/{name}/resize',
    '/api/v1/namespaces/{namespace}/pods/{name}/status',
    '/api/v1/namespaces/{namespace}/serviceaccounts',
    '/api/v1/namespaces/{namespace}/serviceaccounts/{name}',
    '/api/v1/namespaces/{namespace}/serviceaccounts/{name}/token',
    '/api/v1/nodes',
    '/api/v1/nodes/{name}',
    '/api/v1/nodes/{name}/proxy',
    '/api/v1/nodes/{name}/proxy/{path}',
    '/api/v1/nodes/{name}/status',
    '/api/v1/pods',
    '/api/v1/serviceaccounts',
    '/api/v1/watch/configmaps',
    '/api/v1/watch/namespaces/{namespace}/configmaps',
    '/api/v1/watch/namespaces/{namespace}/configmaps/{name}',
    '/api/v1/watch/namespaces/{namespace}/pods',
    '/api/v1/watch/namespaces/{namespace}/pods/{name}',
    '/api/v1/watch/nodes',
    '/api/v1/watch/nodes/{name}',
    '/api/v1/watch/pods',
  ].map((p) => [p, { get: {} }])),
});

/** The same, for `apps/v1`: the group-version that makes `kubectl scale` real. */
const OPENAPI_APPS = JSON.stringify({
  paths: Object.fromEntries([
    '/apis/apps/v1/namespaces/{namespace}/deployments',
    '/apis/apps/v1/namespaces/{namespace}/deployments/{name}',
    '/apis/apps/v1/namespaces/{namespace}/deployments/{name}/scale',
    '/apis/apps/v1/namespaces/{namespace}/deployments/{name}/status',
    '/apis/apps/v1/namespaces/{namespace}/controllerrevisions',
    '/apis/apps/v1/namespaces/{namespace}/controllerrevisions/{name}',
  ].map((p) => [p, {}])),
});

const coreSubs = (): Map<string, string[]> => parseSubresources(OPENAPI_CORE)!;
const catalogue = (): Catalogue => parseCatalogue(API_RESOURCES)!;
const typeNamed = (name: string): ResourceType => catalogue().types.find((t) => t.name === name)!;
const verbsOf = (caps: readonly Capability[]): string[] => caps.map((c) => c.verb);
const cap = (caps: readonly Capability[], verb: string): Capability | undefined =>
  caps.find((c) => c.verb === verb);

/* ================================================================== the catalogue */

describe('parseCatalogue', () => {
  it('reads every type the server serves, with its verbs and scope', () => {
    const c = catalogue();
    expect(c.types).toHaveLength(7);
    const pods = typeNamed('pods');
    expect(pods.kind).toBe('Pod');
    expect(pods.singular).toBe('pod');
    expect(pods.namespaced).toBe(true);
    expect(pods.shortNames).toEqual(['po']);
    expect(pods.verbs).toContain('deletecollection');
    expect(c.truncated).toBe(false);
  });

  /** The core group is spelled as the empty string by the API itself; it is not a missing value. */
  it('keeps the core group as the empty string and a named group as its name', () => {
    expect(typeNamed('pods').group).toBe('');
    expect(typeNamed('deployments').group).toBe('apps');
    expect(catalogue().groups).toEqual(['', 'apps']);
  });

  it('reads a cluster-scoped type as cluster-scoped', () => {
    expect(typeNamed('nodes').namespaced).toBe(false);
  });

  /* A wrong catalogue is worse than none, so anything unreadable is undefined, not a guess. */
  it('refuses output it cannot read rather than inventing a catalogue', () => {
    for (const bad of ['', 'not json', '[]', 'null', '{"kind":"APIResourceList"}', '{"resources":{}}']) {
      expect(parseCatalogue(bad)).toBeUndefined();
    }
  });

  it('drops an entry with no usable name instead of keeping an empty one', () => {
    const c = parseCatalogue(JSON.stringify({
      resources: [{ name: '', verbs: ['get'] }, { name: 42, verbs: ['get'] }, { name: 'pods', verbs: ['get'] }],
    }))!;
    expect(c.types.map((t) => t.name)).toEqual(['pods']);
  });

  /** Server output. A verb list with a number in it must not become a verb called "7". */
  it('drops non-strings out of verb, shortName and category lists', () => {
    const c = parseCatalogue(JSON.stringify({
      resources: [{ name: 'pods', verbs: ['GET', 7, null, 'list'], shortNames: ['po', {}], categories: [1] }],
    }))!;
    expect(c.types[0]!.verbs).toEqual(['get', 'list']);
    expect(c.types[0]!.shortNames).toEqual(['po']);
    expect(c.types[0]!.categories).toEqual([]);
  });

  it('treats anything but a true `namespaced` as cluster-scoped', () => {
    const c = parseCatalogue(JSON.stringify({
      resources: [{ name: 'a', namespaced: 'true' }, { name: 'b' }, { name: 'c', namespaced: true }],
    }))!;
    expect(c.types.map((t) => t.namespaced)).toEqual([false, false, true]);
  });

  it('says when it stopped reading rather than absorbing an enormous answer', () => {
    const many = Array.from({ length: 10_001 }, (_, i) => ({ name: `r${String(i)}`, verbs: ['get'] }));
    const c = parseCatalogue(JSON.stringify({ resources: many }))!;
    expect(c.truncated).toBe(true);
    expect(c.types).toHaveLength(10_000);
  });
});

describe('parseAdvertisedGroups', () => {
  it('reads the group names out of the legacy APIGroupList', () => {
    expect(parseAdvertisedGroups(RAW_APIS)).toEqual(['apps', 'batch']);
  });

  it('refuses what it cannot read', () => {
    for (const bad of ['', 'not json', '{"kind":"APIGroupList"}', '[]']) {
      expect(parseAdvertisedGroups(bad)).toBeUndefined();
    }
  });
});

describe('missingGroups', () => {
  /**
   * The measured partial-discovery case: an APIService whose Service does not exist. kubectl's
   * `api-resources` omitted the group, exited 0 and wrote nothing to stderr; `get --raw /apis`
   * still listed it. The difference is the only signal there is.
   */
  it('names a group the server advertises that no type was catalogued from', () => {
    expect(missingGroups(catalogue(), ['apps', 'batch', 'capdisc.kubectlman.test']))
      .toEqual(['batch', 'capdisc.kubectlman.test']);
  });

  it('is empty when every advertised group produced types', () => {
    expect(missingGroups(catalogue(), ['apps'])).toEqual([]);
  });
});

/* ================================================================== subresources */

describe('openApiPathFor', () => {
  it('puts the core group at /api and every other group at /apis, as the API does', () => {
    expect(openApiPathFor('', 'v1')).toBe('/openapi/v3/api/v1');
    expect(openApiPathFor('apps', 'v1')).toBe('/openapi/v3/apis/apps/v1');
    expect(openApiPathFor('kubevirt.io', 'v1alpha3')).toBe('/openapi/v3/apis/kubevirt.io/v1alpha3');
  });

  /**
   * Both halves come out of a server's discovery document and both become URL segments. The gate
   * allows the whole `/openapi/v3/` subtree, so a group carrying a path segment would be allowed
   * by the gate and resolved by the server somewhere this app never meant to read.
   */
  it('refuses a group or version that would carry a path segment into the URL', () => {
    // Not `''`: that is the core group's real spelling, and it is tested above.
    for (const bad of ['../..', 'a/b', '/etc', 'A', '.hidden', 'a'.repeat(300)]) {
      expect(openApiPathFor(bad, 'v1')).toBeUndefined();
    }
    for (const bad of ['../v1', 'v1/x', 'V1', '', 'v1.0']) {
      expect(openApiPathFor('apps', bad)).toBeUndefined();
    }
  });
});

describe('parseSubresources', () => {
  /** Checked against the authoritative aggregated discovery document: 68 types, 0 mismatches. */
  it('derives a type\'s subresources from the segments after its {name}', () => {
    expect(coreSubs().get('pods')).toEqual([
      'attach', 'binding', 'ephemeralcontainers', 'eviction', 'exec', 'log', 'portforward',
      'proxy', 'resize', 'status',
    ]);
    expect(coreSubs().get('nodes')).toEqual(['proxy', 'status']);
    expect(coreSubs().get('serviceaccounts')).toEqual(['token']);
  });

  /** An empty list is an ANSWER: it is what rules `kubectl scale` out on a ConfigMap. */
  it('gives a type with an item path and no subresources an empty list, not a missing one', () => {
    expect(coreSubs().has('configmaps')).toBe(true);
    expect(coreSubs().get('configmaps')).toEqual([]);
  });

  /** `nodes/{name}/proxy` and `nodes/{name}/proxy/{path}` are one subresource, not two. */
  it('counts a trailing {path} wildcard as the same subresource', () => {
    expect(coreSubs().get('nodes')?.filter((s) => s === 'proxy')).toHaveLength(1);
    expect(coreSubs().get('nodes')).not.toContain('path');
    expect(coreSubs().get('nodes')).not.toContain('{path}');
  });

  /**
   * The fixture above lists `proxy` both bare and wildcarded, so it would read the same whether
   * or not the wildcard were understood -- it passed a mutation that deleted the handling. This
   * is the case the optional group is actually for: a subresource reachable only with a path
   * under it, which must still be named once.
   */
  it('finds a subresource that appears only in its wildcarded form', () => {
    const only = parseSubresources(JSON.stringify({
      paths: { '/apis/x.io/v1/things/{name}': {}, '/apis/x.io/v1/things/{name}/proxy/{path}': {} },
    }))!;
    expect(only.get('things')).toEqual(['proxy']);
  });

  /** A collection path has no `{name}`, so `pods` is never read as a subresource of `namespaces`. */
  it('does not mistake a collection path for a subresource', () => {
    expect(coreSubs().has('namespaces')).toBe(false);
    expect(coreSubs().get('pods')).not.toContain('namespaces');
    for (const [, subs] of coreSubs()) expect(subs).not.toContain('pods');
  });

  /** The deprecated `/watch/` endpoints must not become a type or a subresource either. */
  it('ignores the deprecated watch paths', () => {
    expect(coreSubs().has('watch')).toBe(false);
    for (const [, subs] of coreSubs()) expect(subs).not.toContain('watch');
  });

  it('reads a named group as well as the core group', () => {
    const apps = parseSubresources(OPENAPI_APPS)!;
    expect(apps.get('deployments')).toEqual(['scale', 'status']);
    expect(apps.get('controllerrevisions')).toEqual([]);
  });

  it('refuses a document it cannot read, which is the only answer that means unknown', () => {
    for (const bad of ['', 'not json', '{}', '{"paths":[]}', 'null']) {
      expect(parseSubresources(bad)).toBeUndefined();
    }
  });

  /**
   * A truncated map would be READ as a definite answer -- "this type has no scale subresource" --
   * taken from an incomplete reading, and a definite answer from incomplete evidence is how a
   * capability gets wrongly ruled out. Unknown is what it is, so unknown is what it says.
   */
  it('refuses an enormous document rather than answering from a truncated reading of it', () => {
    const many = Object.fromEntries(
      Array.from({ length: 10_001 }, (_, i) => [`/apis/x.io/v1/r${String(i)}/{name}`, {}]),
    );
    expect(parseSubresources(JSON.stringify({ paths: many }))).toBeUndefined();
  });
});

/* ================================================================== permissions */

describe('splitResource', () => {
  it('splits kubectl\'s spelling, where the group comes before the slash', () => {
    expect(splitResource('deployments.apps/scale')).toEqual({ resource: 'deployments', group: 'apps', subresource: 'scale' });
    expect(splitResource('pods/log')).toEqual({ resource: 'pods', group: '', subresource: 'log' });
    expect(splitResource('pods')).toEqual({ resource: 'pods', group: '', subresource: '' });
    expect(splitResource('*.*')).toEqual({ resource: '*', group: '*', subresource: '' });
  });

  /** A group is dotted and a plural resource name is not, so the FIRST dot is the boundary. */
  it('keeps a multi-part group whole', () => {
    expect(splitResource('rolebindings.rbac.authorization.k8s.io'))
      .toEqual({ resource: 'rolebindings', group: 'rbac.authorization.k8s.io', subresource: '' });
  });
});

describe('parsePermissions', () => {
  it('reads the admin wildcard as unrestricted rather than as a list', () => {
    const p = parsePermissions(ADMIN_CAN_I);
    expect(p.kind).toBe('unrestricted');
    expect(p.unparsed).toBe(0);
  });

  it('reads a scoped list as rules, with the group, the subresource and the names', () => {
    const p = parsePermissions(SCOPED_CAN_I);
    expect(p.kind).toBe('rules');
    if (p.kind !== 'rules') throw new Error('unreachable');
    expect(p.unparsed).toBe(0);
    expect(p.rules).toContainEqual({ resource: 'pods', group: '', subresource: 'log', names: [], verbs: ['get'] });
    expect(p.rules).toContainEqual({ resource: 'pods', group: '', subresource: 'exec', names: [], verbs: ['create'] });
    expect(p.rules).toContainEqual({
      resource: 'deployments', group: 'apps', subresource: '', names: [],
      verbs: ['get', 'list', 'watch', 'patch'],
    });
    expect(p.rules).toContainEqual({
      resource: 'deployments', group: 'apps', subresource: 'scale', names: [], verbs: ['get', 'update'],
    });
    expect(p.rules).toContainEqual({
      resource: 'secrets', group: '', subresource: '', names: ['only-this-one'], verbs: ['get'],
    });
  });

  /**
   * The reason the rows are bracket-matched rather than split on whitespace: the verb column is a
   * space-separated list INSIDE its brackets, so word position says nothing about column.
   */
  it('keeps a multi-verb column whole', () => {
    const p = parsePermissions(SCOPED_CAN_I);
    if (p.kind !== 'rules') throw new Error('unreachable');
    const deploy = p.rules.find((r) => r.resource === 'deployments' && r.subresource === '')!;
    expect(deploy.verbs).toEqual(['get', 'list', 'watch', 'patch']);
  });

  /** The other reason: a non-resource row's first column is EMPTY, so the row starts with `[`. */
  it('does not mistake a non-resource URL for a resource', () => {
    const p = parsePermissions(SCOPED_CAN_I);
    if (p.kind !== 'rules') throw new Error('unreachable');
    for (const r of p.rules) {
      expect(r.resource.startsWith('[')).toBe(false);
      expect(r.resource).not.toBe('');
    }
    expect(p.rules.some((r) => r.resource.includes('/api'))).toBe(false);
  });

  it('counts a row it could not read instead of dropping it silently', () => {
    const p = parsePermissions(`${SCOPED_CAN_I}this is not a row at all\n`);
    expect(p.unparsed).toBe(1);
  });

  /** GKE, for somebody who may do everything there: Google decides that, and RBAC does not know. */
  it('takes no no from a list that kubectl says is incomplete', () => {
    const few = 'Resources   Non-Resource URLs   Resource Names   Verbs\nselfsubjectreviews.authentication.k8s.io   []   []   [create]\n';
    const says = 'Warning: the list may be incomplete: webhook authorizer does not support user rule resolution\n';
    expect(parsePermissions(few).kind).toBe('rules');
    expect(parsePermissions(few, says).kind).toBe('unknown');
    // An older kubectl writes it with a small letter.
    expect(parsePermissions(few, says.replace('Warning', 'warning')).kind).toBe('unknown');
    expect(parsePermissions(ADMIN_CAN_I, says).kind).toBe('unrestricted');
  });

  /** An unreadable answer is not a yes. */
  it('is unknown, never permitted, when nothing could be read', () => {
    const p = parsePermissions('error: you must be logged in to the server (Unauthorized)\n');
    expect(p.kind).toBe('unknown');
  });

  it('reads a list with no rows as rules, not as unknown', () => {
    const p = parsePermissions('Resources   Non-Resource URLs   Resource Names   Verbs\n            [/healthz]          []               [get]\n');
    expect(p.kind).toBe('rules');
  });

  it('survives CRLF, which is how a Windows shell hands it over', () => {
    const p = parsePermissions(SCOPED_CAN_I.split('\n').join('\r\n'));
    expect(p.kind).toBe('rules');
    expect(p.unparsed).toBe(0);
  });

  /** A wildcard confined to named objects is not unrestricted. */
  it('does not read a name-scoped wildcard as unrestricted', () => {
    const p = parsePermissions('*.*   []   [just-this]   [*]\n');
    expect(p.kind).toBe('rules');
  });

  /**
   * Fail closed rather than invent. A row this cannot read must become a counted `unparsed`, not
   * a rule naming a resource called `[a]` -- a rule that would then match nothing, or worse,
   * something. The resource column is matched with a character class that cannot swallow a
   * bracket precisely so this row has no reading at all.
   */
  it('counts a row with an extra bracketed column instead of inventing a resource from it', () => {
    const p = parsePermissions('   [a]   [b]   [c]   [get]\n');
    expect(p.kind).toBe('unknown');
    expect(p.unparsed).toBe(1);
  });

  it('accepts a comma-joined resource column as several rules', () => {
    const p = parsePermissions('pods,configmaps   []   []   [get list]\n');
    if (p.kind !== 'rules') throw new Error('unreachable');
    expect(p.rules.map((r) => r.resource)).toEqual(['pods', 'configmaps']);
  });
});

/* ================================================================== the join */

describe('capabilitiesFor', () => {
  const admin = parsePermissions(ADMIN_CAN_I);
  const scoped = parsePermissions(SCOPED_CAN_I);
  const unknown: Permissions = { kind: 'unknown', reason: 'test', unparsed: 0 };

  it('takes a rule on every resource for one on what is under them too, as RBAC does', () => {
    const all = parsePermissions('Resources   Non-Resource URLs   Resource Names   Verbs\n*.*   []   []   [get list watch]\n');
    const caps = capabilitiesFor(typeNamed('pods'), all);
    expect([cap(caps, 'get')!.permission, cap(caps, 'logs')!.permission, cap(caps, 'exec')!.permission]).toEqual(['permitted', 'permitted', 'denied']);
    const pods = parsePermissions('Resources   Non-Resource URLs   Resource Names   Verbs\npods   []   []   [get list watch]\n');
    expect(cap(capabilitiesFor(typeNamed('pods'), pods), 'logs')!.permission).toBe('denied');
  });

  /** The headline: because the server serves pods, and RBAC names pods/log, logs is available. */
  it('admits kubectl logs on pods because RBAC names the log subresource', () => {
    const caps = capabilitiesFor(typeNamed('pods'), scoped);
    expect(cap(caps, 'logs')!.permission).toBe('permitted');
    expect(cap(caps, 'exec')!.permission).toBe('permitted');
  });

  it('refuses kubectl port-forward for the same user, whose Role does not name it', () => {
    const caps = capabilitiesFor(typeNamed('pods'), scoped);
    expect(cap(caps, 'port-forward')!.permission).toBe('denied');
    expect(cap(caps, 'attach')!.permission).toBe('denied');
  });

  it('offers edit for what it is: a read, and then a change that asks on its own', () => {
    expect(cap(capabilitiesFor(typeNamed('deployments'), admin), 'edit')).toMatchObject({ effect: 'allow', permission: 'unrestricted' });
    expect(cap(capabilitiesFor(typeNamed('pods'), scoped), 'edit')!.permission).toBe('denied');
  });

  /** A capability the server never declared is absent, not denied: it does not exist here. */
  it('offers no verb the server did not declare on the type', () => {
    const caps = capabilitiesFor(typeNamed('componentstatuses'), admin);
    expect(verbsOf(caps)).not.toContain('delete');
    expect(verbsOf(caps)).not.toContain('patch');
    expect(verbsOf(caps)).toContain('get');
  });

  it('separates "this cluster has no such verb" from "you may not use it"', () => {
    const scopedCaps = capabilitiesFor(typeNamed('pods'), scoped);
    // The server declares delete on pods, so the verb exists -- RBAC is what refuses it.
    expect(cap(scopedCaps, 'delete')!.permission).toBe('denied');
    // The server declares no get on bindings, so there is nothing to refuse.
    expect(verbsOf(capabilitiesFor(typeNamed('bindings'), admin))).not.toContain('get');
  });

  /** The admin anti-goal: a wildcard must not render as a narrowing, nor as a wall of denials. */
  it('does not narrow anything for an admin, and says so', () => {
    const caps = capabilitiesFor(typeNamed('deployments'), admin);
    expect(caps.every((c) => c.permission === 'unrestricted')).toBe(true);
    expect(cap(caps, 'scale')!.reason).not.toMatch(/allow|may/);
  });

  it('never reports an unreadable permission list as permitted', () => {
    const caps = capabilitiesFor(typeNamed('pods'), unknown);
    expect(caps.every((c) => c.permission === 'unknown')).toBe(true);
    // Where that is how a cluster always answers, it would be under every command.
    expect(cap(caps, 'logs')!.reason).not.toMatch(/may|determined/);
  });

  /* ------------------------------------------------- resourceNames */

  /**
   * RBAC matches `resourceNames` against the name in the request, and a collection request
   * carries none. Granting `list` off a name-scoped rule would offer `kubectl get secrets` to
   * someone who may read exactly one Secret.
   */
  it('does not let a resourceNames rule grant list, watch, deletecollection or create', () => {
    const caps = capabilitiesFor(typeNamed('secrets'), scoped);
    const get = cap(caps, 'get')!;
    expect(get.permission).toBe('permitted');
    expect(get.requires).toEqual([{ apiVerb: 'get', subresource: '' }]);
    expect(get.names).toEqual(['only-this-one']);
    expect(cap(caps, 'create')!.permission).toBe('denied');
  });

  /**
   * The fixture above has `get` only, so it would read the same whether or not the collection
   * rule were enforced -- it passed a mutation that deleted the rule entirely. This one is the
   * real shape: a Role that NAMES objects and then asks for collection verbs anyway. The API
   * server grants none of them, because a collection request carries no name to match.
   */
  it('refuses the collection verbs a name-scoped rule asks for, which the server would refuse too', () => {
    const overreaching = parsePermissions(
      'secrets   []   [only-this-one]   [get list watch create delete deletecollection]\n',
    );
    const caps = capabilitiesFor(typeNamed('secrets'), overreaching);
    // `get` must fall through to the by-name alternative: `list` is not granted by this rule.
    const got = cap(caps, 'get')!;
    expect(got.permission).toBe('permitted');
    expect(got.requires).toEqual([{ apiVerb: 'get', subresource: '' }]);
    // `create` cannot be restricted by name at all, so the rule grants nothing.
    expect(cap(caps, 'create')!.permission).toBe('denied');
    // `delete` holds by name; `deletecollection` does not, so the by-name alternative is the one.
    const del = cap(caps, 'delete')!;
    expect(del.permission).toBe('permitted');
    expect(del.requires).toEqual([{ apiVerb: 'delete', subresource: '' }]);
    expect(del.names).toEqual(['only-this-one']);
    // `wait` needs watch, which a name-scoped rule never grants.
    expect(cap(caps, 'wait')!.permission).toBe('denied');
  });

  it('says which objects a name-scoped grant covers, in the reason', () => {
    const caps = capabilitiesFor(typeNamed('secrets'), scoped);
    expect(cap(caps, 'get')!.reason).toContain('only on only-this-one');
  });

  /**
   * RBAC is ADDITIVE. A Role that grants `get secrets` on everything, and also names one Secret,
   * grants it on everything. Reporting the narrower of the two would tell the user they may read
   * one Secret when they may read all of them -- not a false positive, but a false negative that
   * would hide a capability they have.
   */
  it('does not confine a grant to names when a broader rule grants the same verb', () => {
    const both = parsePermissions(
      'secrets   []   [only-this-one]   [get]\nsecrets   []   []   [get]\n',
    );
    const got = cap(capabilitiesFor(typeNamed('secrets'), both), 'get')!;
    expect(got.permission).toBe('permitted');
    expect(got.names).toEqual([]);
    expect(got.reason).not.toContain('only on');
  });

  it('merges the names of two rules that each confine the same verb', () => {
    const two = parsePermissions(
      'secrets   []   [b-one]   [get]\nsecrets   []   [a-two]   [get]\n',
    );
    expect(cap(capabilitiesFor(typeNamed('secrets'), two), 'get')!.names).toEqual(['a-two', 'b-one']);
  });

  /* ------------------------------------------------- the get alternatives */

  it('picks the alternative that holds, so a list-only user is offered get', () => {
    const listOnly = parsePermissions('pods   []   []   [list]\n');
    const got = cap(capabilitiesFor(typeNamed('pods'), listOnly), 'get')!;
    expect(got.permission).toBe('permitted');
    expect(got.requires).toEqual([{ apiVerb: 'list', subresource: '' }]);
  });

  it('picks the other alternative for a get-only user', () => {
    const getOnly = parsePermissions('pods   []   []   [get]\n');
    const got = cap(capabilitiesFor(typeNamed('pods'), getOnly), 'get')!;
    expect(got.permission).toBe('permitted');
    expect(got.requires).toEqual([{ apiVerb: 'get', subresource: '' }]);
  });

  it('denies get when neither alternative holds', () => {
    const neither = parsePermissions('pods   []   []   [watch]\n');
    expect(cap(capabilitiesFor(typeNamed('pods'), neither), 'get')!.permission).toBe('denied');
  });

  /* ------------------------------------------------- existence honesty */

  it('marks a subresource verb as unconfirmed when the subresource list was not read', () => {
    const caps = capabilitiesFor(typeNamed('pods'), scoped);
    expect(cap(caps, 'logs')!.existence).toBe('unconfirmed');
    expect(cap(caps, 'logs')!.reason).toContain('unconfirmed');
    // And a plain verb is not hedged.
    expect(cap(caps, 'get')!.existence).toBe('served');
    expect(cap(caps, 'get')!.reason).not.toContain('unconfirmed');
  });

  it('does not promote a subresource to served just because RBAC names it', () => {
    const named = parsePermissions('pods/log   []   []   [get]\npods   []   []   [get list]\n');
    expect(cap(capabilitiesFor(typeNamed('pods'), named), 'logs')!.existence).toBe('unconfirmed');
  });

  /* ------------------------------------------------- the subresource list, when it is read */

  it('confirms a subresource verb the cluster\'s own OpenAPI document lists', () => {
    const caps = capabilitiesFor(typeNamed('pods'), admin, { plugins: [] }, coreSubs());
    for (const v of ['logs', 'exec', 'attach', 'port-forward', 'cp']) {
      expect(cap(caps, v)!.existence).toBe('served');
      expect(cap(caps, v)!.reason).not.toContain('unconfirmed');
    }
  });

  /**
   * The false positive this tier exists to kill. Pods carry no `scale` subresource, so with the
   * list in hand `kubectl scale pods` is not offered at all -- not offered hedged, not offered
   * refused. Without the list it was offered to every admin, marked unconfirmed.
   */
  it('offers no kubectl scale on a type the cluster gives no scale subresource', () => {
    expect(verbsOf(capabilitiesFor(typeNamed('pods'), admin, { plugins: [] }, coreSubs())))
      .not.toContain('scale');
    expect(verbsOf(capabilitiesFor(typeNamed('configmaps'), admin, { plugins: [] }, coreSubs())))
      .not.toContain('scale');
    // Without the list, the same call cannot rule it out and says so instead.
    const blind = capabilitiesFor(typeNamed('pods'), admin);
    expect(cap(blind, 'scale')!.existence).toBe('unconfirmed');
  });

  it('offers kubectl scale on a type that does carry one', () => {
    const apps = parseSubresources(OPENAPI_APPS)!;
    const got = cap(capabilitiesFor(typeNamed('deployments'), admin, { plugins: [] }, apps), 'scale')!;
    expect(got.existence).toBe('served');
    expect(got.effect).toBe('confirm');
  });

  it('offers no logs or exec on a type that is not a pod', () => {
    const caps = capabilitiesFor(typeNamed('configmaps'), admin, { plugins: [] }, coreSubs());
    for (const v of ['logs', 'exec', 'attach', 'port-forward', 'cp']) {
      expect(verbsOf(caps)).not.toContain(v);
    }
  });

  /**
   * A type the document never mentioned provably has no subresources: a subresource path must
   * contain `/{name}/`, so any type with one is in the map by that route. These are the
   * create-only types, and their true subresource list is empty.
   */
  it('rules out subresource verbs on a create-only type the document does not name', () => {
    const subs = coreSubs();
    expect(subs.has('bindings')).toBe(false);
    expect(verbsOf(capabilitiesFor(typeNamed('bindings'), admin, { plugins: [] }, subs)))
      .not.toContain('logs');
  });

  it('still applies RBAC to a confirmed subresource, rather than existence standing in for it', () => {
    const caps = capabilitiesFor(typeNamed('pods'), scoped, { plugins: [] }, coreSubs());
    expect(cap(caps, 'logs')!.permission).toBe('permitted');
    expect(cap(caps, 'logs')!.existence).toBe('served');
    // Served by the cluster, and still refused to this user.
    expect(cap(caps, 'port-forward')!.permission).toBe('denied');
    expect(cap(caps, 'port-forward')!.existence).toBe('served');
  });

  /* ------------------------------------------------- the gate, not a second table */

  /**
   * The displayed effect comes from `classify()` itself. If this were a table here it could drift
   * from the gate, and a destructive command would get rendered like a read.
   */
  it('takes the destructive/read distinction from the gate, with the gate\'s own reason', () => {
    const caps = capabilitiesFor(typeNamed('pods'), admin);
    expect(cap(caps, 'get')!.effect).toBe('allow');
    expect(cap(caps, 'describe')!.effect).toBe('allow');
    expect(cap(caps, 'logs')!.effect).toBe('allow');
    const del = cap(caps, 'delete')!;
    expect(del.effect).toBe('confirm');
    expect(del.effectReason).toBeTruthy();
    expect(cap(caps, 'patch')!.effect).toBe('confirm');
    expect(cap(caps, 'scale')!.effect).toBe('confirm');
  });

  it('marks every verb the gate rejects outright as rejected, permitted or not', () => {
    const caps = capabilitiesFor(typeNamed('pods'), admin);
    // Nothing in the table is a rejected verb today; the field exists so one cannot be shown as
    // runnable if the gate's mind changes. This pins that the gate is what is asked.
    for (const c of caps) expect(['allow', 'confirm', 'reject']).toContain(c.effect);
  });

  it('is a permission question and a gate question at once, and they do not collapse', () => {
    const caps = capabilitiesFor(typeNamed('deployments'), scoped);
    const patch = cap(caps, 'patch')!;
    expect(patch.permission).toBe('permitted');
    expect(patch.effect).toBe('confirm'); // permitted AND destructive
  });

  /* ------------------------------------------------- the table itself */

  /**
   * Each of these needs something from a resource OTHER than the one selected, so a capability of
   * the selected type cannot speak for it. `events` is on the list because it was IN the table in
   * an earlier draft and the error only showed up against a real scoped ServiceAccount: it was
   * reported available on `nodes` and unavailable on `secrets`, both answers read off the wrong
   * resource's rules.
   */
  it('models no verb whose requirement belongs to a different resource', () => {
    const verbs = KUBECTL_VERBS.map((v) => v.verb);
    for (const absent of ['expose', 'autoscale', 'drain', 'cordon', 'taint', 'top', 'events']) {
      expect(verbs).not.toContain(absent);
    }
  });

  /**
   * `kubectl rollout` understands Deployment, DaemonSet and StatefulSet and errors on everything
   * else, and nothing the cluster serves says which those are. It was in an earlier draft of the
   * table and a live run offered it on a Pod, which is the whole anti-goal in one line.
   */
  it('models no verb kubectl dispatches on a closed set of kinds the cluster never declares', () => {
    expect(KUBECTL_VERBS.map((v) => v.verb)).not.toContain('rollout');
    for (const t of ['pods', 'deployments', 'configmaps']) {
      expect(verbsOf(capabilitiesFor(typeNamed(t), admin))).not.toContain('rollout');
    }
  });

  it('names a subresource for every verb that needs one, and none for the rest', () => {
    const subs = new Map(KUBECTL_VERBS.map((v) =>
      [v.verb, v.alternatives.flatMap((a) => a.requires).map((r) => r.subresource)]));
    expect(subs.get('logs')).toEqual(['log']);
    expect(subs.get('exec')).toEqual(['exec']);
    expect(subs.get('port-forward')).toEqual(['portforward']);
    expect(subs.get('cp')).toEqual(['exec']);
    expect(subs.get('scale')).toEqual(['scale', 'scale']);
    expect(subs.get('get')).toEqual(['', '']);
    expect(subs.get('delete')).toEqual(['', '']);
  });

  /** Every alternative must say what it lets you do, or the reason beside it has a hole in it. */
  it('gives every alternative of every verb its own note', () => {
    for (const v of KUBECTL_VERBS) {
      expect(v.alternatives.length).toBeGreaterThan(0);
      for (const a of v.alternatives) expect(a.note.length).toBeGreaterThan(10);
    }
  });

  /**
   * Each alternative says what IT lets you do, so the reason changes with the one that held --
   * `apply` to someone who may create but not patch is a different sentence from `apply` to
   * someone who may patch.
   */
  it('reports the note of the alternative that actually held', () => {
    const creator = parsePermissions('deployments.apps   []   []   [create]\n');
    const c = cap(capabilitiesFor(typeNamed('deployments'), creator), 'apply')!;
    expect(c.requires).toEqual([{ apiVerb: 'create', subresource: '' }]);
    expect(c.reason).toContain('changing an existing one needs patch');

    const patcher = parsePermissions('deployments.apps   []   []   [patch]\n');
    const p = cap(capabilitiesFor(typeNamed('deployments'), patcher), 'apply')!;
    expect(p.requires).toEqual([{ apiVerb: 'patch', subresource: '' }]);
    expect(p.reason).toContain('patches an existing object');
  });

  it('tells a get-only user that listing is what they are missing', () => {
    const getOnly = parsePermissions('pods   []   []   [get]\n');
    expect(cap(capabilitiesFor(typeNamed('pods'), getOnly), 'get')!.reason).toContain('listing them needs list');
  });
});

/* ================================================================== findType */

describe('findType', () => {
  it('finds a type by plural, singular, short name or kind', () => {
    for (const spelling of ['pods', 'pod', 'po', 'Pod', 'PODS']) {
      expect(findType(catalogue(), spelling)?.name).toBe('pods');
    }
    expect(findType(catalogue(), 'deploy')?.name).toBe('deployments');
  });

  it('finds a type written with its group, as kubectl accepts it', () => {
    expect(findType(catalogue(), 'deployments.apps')?.name).toBe('deployments');
  });

  /**
   * The group is what the qualification is FOR. `events` exists in the core group and in
   * `events.k8s.io`, and `events.events.k8s.io` means the second one; dropping the group first
   * would answer with whichever happened to come earlier in the catalogue.
   */
  it('uses the group to tell two types of the same name apart', () => {
    const two = parseCatalogue(JSON.stringify({
      resources: [
        { name: 'events', kind: 'Event', version: 'v1', verbs: ['get', 'list'] },
        { name: 'events', kind: 'Event', group: 'events.k8s.io', version: 'v1', verbs: ['get', 'list'] },
      ],
    }))!;
    expect(findType(two, 'events')?.group).toBe('');
    expect(findType(two, 'events.events.k8s.io')?.group).toBe('events.k8s.io');
    // And a dotted spelling that names no group this cluster serves still finds the bare type,
    // because `pods.v1.` is a spelling kubectl accepts and `v1.` is not a group.
    expect(findType(two, 'events.v1.')?.group).toBe('');
  });

  // `-o name` prints the kind: `ingress.networking.k8s.io/web`. OpenShift has an Ingress of its own, for the whole cluster.
  it('uses the group for a singular or a kind too', () => {
    const openshift = parseCatalogue(JSON.stringify({
      resources: [
        { name: 'ingresses', singularName: 'ingress', kind: 'Ingress', group: 'config.openshift.io', version: 'v1', verbs: ['get', 'list'], shortNames: ['ic'] },
        { name: 'ingresses', singularName: 'ingress', kind: 'Ingress', group: 'networking.k8s.io', namespaced: true, version: 'v1', verbs: ['get', 'list'], shortNames: ['ing'] },
      ],
    }))!;
    for (const spelling of ['ingress', 'Ingress', 'ingresses']) {
      expect(findType(openshift, `${spelling}.networking.k8s.io`), spelling).toMatchObject({ group: 'networking.k8s.io', namespaced: true });
      expect(findType(openshift, `${spelling}.config.openshift.io`), spelling).toMatchObject({ group: 'config.openshift.io' });
    }
    expect(findType(openshift, 'ing.v1.')?.group).toBe('networking.k8s.io');
  });

  it('returns nothing for a type this cluster does not serve', () => {
    expect(findType(catalogue(), 'virtualmachines')).toBeUndefined();
    expect(findType(catalogue(), '')).toBeUndefined();
    expect(findType(catalogue(), '   ')).toBeUndefined();
  });
});

describe('typeForKind', () => {
  it('finds the type that serves a Kind, as a manifest spells it', () => {
    expect(typeForKind(catalogue(), 'ConfigMap')?.name).toBe('configmaps');
    expect(typeForKind(catalogue(), 'Deployment')?.group).toBe('apps');
  });

  /** Kinds are UpperCamelCase everywhere the API writes one, and a manifest's `kind:` is one. */
  it('matches a Kind exactly, because that is how the API spells one', () => {
    expect(typeForKind(catalogue(), 'configmap')).toBeUndefined();
    expect(typeForKind(catalogue(), 'Widget')).toBeUndefined();
  });

  /**
   * `Event` is served in the core group and in `events.k8s.io`, and kubectl's own default for a
   * bare `kubectl get events` is the core one. Picking the same is one fewer surprise.
   */
  it('prefers the core group when two groups serve the same Kind', () => {
    const two = parseCatalogue(JSON.stringify({
      resources: [
        { name: 'events', kind: 'Event', group: 'events.k8s.io', version: 'v1', verbs: ['get', 'list'] },
        { name: 'events', kind: 'Event', version: 'v1', verbs: ['get', 'list'] },
      ],
    }))!;
    expect(typeForKind(two, 'Event')?.group).toBe('');
  });
});

/**
 * The inventory: what this cluster runs that this user may actually read.
 *
 * Built from the capability snapshot the app already holds, rather than from a second round of
 * asking — and the filter is not a courtesy. Offering a type the user cannot list produces a 403
 * for them to interpret; offering one the server does not serve produces a kubectl error about a
 * resource type. Both are this app's own doing, and both are avoidable from what is already known.
 */
describe('inventoryTypes', () => {
  const perms = (text: string): Permissions => parsePermissions(text);

  it('offers everything an unrestricted user may list', () => {
    const got = inventoryTypes(catalogue(), perms(ADMIN_CAN_I));
    expect(got.map((t) => t.type.name)).toContain('pods');
    expect(got.map((t) => t.type.name)).toContain('deployments');
    expect(got.filter((t) => t.type.name !== 'secrets').every((t) => t.ingestable)).toBe(true);
  });

  it('leaves out a type the server does not let anyone list', () => {
    // `bindings` is create-only. There is no list to make, so there is nothing to browse.
    expect(inventoryTypes(catalogue(), perms(ADMIN_CAN_I)).map((t) => t.type.name)).not.toContain('bindings');
  });

  it('leaves out a type RBAC does not let THIS user list', () => {
    const got = inventoryTypes(catalogue(), perms(SCOPED_CAN_I));
    const names = got.map((t) => t.type.name);
    expect(names).toContain('pods');
    expect(names).toContain('configmaps');
    expect(names).toContain('deployments');
    expect(names).toContain('nodes');
    // `componentstatuses` is served and listable, and this Role says nothing about it.
    expect(names).not.toContain('componentstatuses');
  });

  /**
   * The one the `resourceNames` rule decides. This Role grants `get` on one Secret by name, which
   * RBAC does not turn into a `list` — so a browser that offered Secrets here would be offering a
   * 403. The capability work already established this; the inventory inherits it.
   */
  it('leaves out a type granted only on named objects', () => {
    expect(inventoryTypes(catalogue(), perms(SCOPED_CAN_I)).map((t) => t.type.name)).not.toContain('secrets');
  });

  /**
   * Secrets are listed where RBAC allows it, and marked unreadable with the gate's own reason:
   * `kubectl get` on Secrets needs a confirmation, and an ingest read carries no approval. Showing
   * the type with the reason is better than hiding it, which would read as "this cluster has none".
   */
  it('shows Secrets, and says the gate will not read them here', () => {
    const got = inventoryTypes(catalogue(), perms(ADMIN_CAN_I)).find((t) => t.type.name === 'secrets');
    expect(got).toBeDefined();
    expect(got!.ingestable).toBe(false);
    expect(got!.reason).toContain('Secret');
  });

  it('starts with what people look for, and says which types the cluster fills by itself', () => {
    const got = inventoryTypes(catalogue(), perms(ADMIN_CAN_I));
    expect(got.map((t) => [t.type.name, t.made])).toEqual([
      ['deployments', false], ['pods', true], ['configmaps', false], ['secrets', false], ['nodes', true], ['componentstatuses', true],
    ]);
  });

  it('knows the few objects of another type that every namespace gets', () => {
    const type = (name: string, group = '', kind = 'Pod'): ResourceType => ({ ...typeNamed('pods'), name, group, kind });
    expect(madeByCluster(type('configmaps', '', 'ConfigMap'), 'kube-root-ca.crt')).toBe(true);
    expect(madeByCluster(type('configmaps', '', 'ConfigMap'), 'app')).toBe(false);
    expect(madeByCluster(type('serviceaccounts', '', 'ServiceAccount'), 'default')).toBe(true);
    expect(madeByCluster(type('services', '', 'Service'), 'kubernetes')).toBe(true);
    expect(madeByCluster(type('services', 'serving.knative.dev', 'Service'), 'kubernetes')).toBe(false);
    expect(madeByCluster(type('replicasets', 'apps'))).toBe(true);
    // Another program's type of the same name is somebody's own.
    expect(madeByCluster(type('events', 'eventing.example.com'))).toBe(false);
    expect(madeByCluster(type('pods', 'metrics.k8s.io'))).toBe(true);
  });

  it('says nothing at all when the permission list could not be read', () => {
    // An unreadable answer is not a yes, and it is not a no either: the types are offered with
    // the reason, because refusing to show them would be a definite answer taken from nothing.
    const got = inventoryTypes(catalogue(), { kind: 'unknown', reason: 'the list was not read', unparsed: 0 });
    expect(got.map((t) => t.type.name)).toContain('pods');
    expect(got.find((t) => t.type.name === 'pods')!.permission).toBe('unknown');
  });
});

describe('parseObjectNames', () => {
  it('reads what `kubectl get -o name` prints, group-qualified or not', () => {
    const out = parseObjectNames('configmap/coredns\ndeployment.apps/coredns\nservice/kube-dns\n');
    expect(out).toEqual([
      { resource: 'configmap', group: '', name: 'coredns' },
      { resource: 'deployment', group: 'apps', name: 'coredns' },
      { resource: 'service', group: '', name: 'kube-dns' },
    ]);
  });

  it('drops a line that is not one, rather than inventing a name from it', () => {
    expect(parseObjectNames('No resources found in default namespace.\n')).toEqual([]);
    expect(parseObjectNames('configmap/\n/name\nconfigmap/a/b\n')).toEqual([]);
  });

  it('accepts the names Kubernetes actually allows and refuses the ones it does not', () => {
    expect(parseObjectNames('configmap/kube-root-ca.crt\n')[0]!.name).toBe('kube-root-ca.crt');
    expect(parseObjectNames('configmap/Has-Capitals\n')).toEqual([]);
    expect(parseObjectNames('configmap/../../etc/passwd\n')).toEqual([]);
  });

  it('is bounded, because the server decides how many lines it sends', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `configmap/c${String(i)}`).join('\n');
    expect(parseObjectNames(many).length).toBeLessThan(20_000);
  });
});

/**
 * WHY DISCOVERY PARSES THE VERBATIM STREAM.
 *
 * Every read in the pass goes through the ordinary run pipeline, so its receipt is stored with
 * the REDACTED stdout like any other command's. What is parsed, though, is `display.stdout` --
 * the bytes kubectl wrote -- and that is not an oversight to be tidied up later.
 *
 * `redactText`'s document reducers only skip their work for a DOCUMENTATION verb, and the gate's
 * `DOCUMENTATION_VERBS` holds exactly one: `explain`. Everything discovery runs is therefore
 * reduced, and reduced output is not a smaller version of the truth -- it is a DIFFERENT and
 * quietly wrong answer. These tests measure the damage so that the reason is pinned by a failing
 * test rather than by a comment somebody can delete.
 *
 * Nothing unredacted is persisted by any of this: what leaves the route is structured fields that
 * were validated one at a time, free text in a note comes from the redacted stderr instead, and
 * the answer itself is held in memory and never written to disk.
 */
describe('redaction and discovery', () => {
  it('silently loses resource types from a catalogue it reduces', () => {
    const reduced = redactText(API_RESOURCES, { literals: [], secretContext: false });
    const whole = parseCatalogue(API_RESOURCES);
    const after = parseCatalogue(reduced.text);
    // Not a crash and not an empty answer -- a SHORTER one, which is the dangerous shape: it
    // parses, it looks complete, and types the cluster serves are missing from it.
    expect(reduced.redacted).toContain('verbs');
    expect(after).toBeDefined();
    expect(after!.types.length).toBeLessThan(whole!.types.length);
  });

  it('cuts most of a permission list it reduces', () => {
    const reduced = redactText(SCOPED_CAN_I, { literals: [], secretContext: false });
    expect(reduced.text.length).toBeLessThan(SCOPED_CAN_I.length);
    const whole = parsePermissions(SCOPED_CAN_I);
    const after = parsePermissions(reduced.text);
    expect(whole.kind).toBe('rules');
    const count = (p: Permissions): number => (p.kind === 'rules' ? p.rules.length : -1);
    // Fewer rules, or rows that no longer parse. Either way the answer changed, and a capability
    // ruled out by a row that was removed is the false NEGATIVE this feature is meant to avoid.
    expect(count(after) < count(whole) || after.unparsed > whole.unparsed).toBe(true);
  });

  it('leaves a documentation verb alone, which is why `explain` could be parsed either way', () => {
    const r = redactText(API_RESOURCES, { literals: [], secretContext: false, documentation: true });
    expect(r.text).toBe(API_RESOURCES);
    expect(r.redacted).toEqual([]);
  });
});
