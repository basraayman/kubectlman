import { describe, expect, it } from 'vitest';
import {
  capabilitiesFor, findType, KUBECTL_VERBS, missingGroups, parseAdvertisedGroups, parseCatalogue,
  parsePermissions, splitResource, type Capability, type Catalogue, type Permissions,
  type ResourceType,
} from '../src/capabilities.js';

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
    expect(cap(caps, 'scale')!.reason).toContain('does not restrict');
  });

  it('never reports an unreadable permission list as permitted', () => {
    const caps = capabilitiesFor(typeNamed('pods'), unknown);
    expect(caps.every((c) => c.permission === 'unknown')).toBe(true);
    expect(cap(caps, 'logs')!.reason).toContain('could not be determined');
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

  it('marks a subresource verb as unconfirmed, because no command here can list subresources', () => {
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

  it('models no verb whose requirement belongs to a different resource', () => {
    const verbs = KUBECTL_VERBS.map((v) => v.verb);
    for (const absent of ['expose', 'autoscale', 'drain', 'cordon', 'taint', 'top', 'edit']) {
      expect(verbs).not.toContain(absent);
    }
  });

  it('names a subresource for every verb that needs one, and none for the rest', () => {
    const subs = new Map(KUBECTL_VERBS.map((v) => [v.verb, v.alternatives.flat().map((r) => r.subresource)]));
    expect(subs.get('logs')).toEqual(['log']);
    expect(subs.get('exec')).toEqual(['exec']);
    expect(subs.get('port-forward')).toEqual(['portforward']);
    expect(subs.get('cp')).toEqual(['exec']);
    expect(subs.get('scale')).toEqual(['scale', 'scale']);
    expect(subs.get('get')).toEqual(['', '']);
    expect(subs.get('delete')).toEqual(['', '']);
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

  it('returns nothing for a type this cluster does not serve', () => {
    expect(findType(catalogue(), 'virtualmachines')).toBeUndefined();
    expect(findType(catalogue(), '')).toBeUndefined();
    expect(findType(catalogue(), '   ')).toBeUndefined();
  });
});
