/** What a cluster is running, and getting it out of there as manifests. */

import { stringify as stringifyYaml } from 'yaml';
import {
  findType, inventoryTypes, madeByCluster, parseObjectNames, type Catalogue, type InventoryType,
} from '../capabilities.js';
import { qualified } from '../discovery.js';
import { enhance } from '../enhance.js';
import { isRecord } from '../json.js';
import { displayNames } from '../kubeconfig.js';
import { defaultPrefs, effectiveIngestLimit } from '../prefs.js';
import { NAMESPACE } from './clusters.js';
import { readTransforms, resolverOver } from './manifest.js';
import { readObjectRefs, readObjects, TYPE_SPELLING, type LiveObject, type Ref } from './objects.js';
import type { Shared } from './shared.js';

/** How many object names one inventory read will model, and how many types it will ask about. */
const MAX_INVENTORY_TYPES = 20;

/**
 * The date and time, for the NAME a person reads on an ingested collection.
 *
 * Two ingests of one cluster in one day used to come back as the same name down to the character,
 * which put three identical rows in the sidebar: the id in the filename told them apart and
 * nothing on the screen did. The clock is what makes the later one obvious at a glance, and the
 * second is in it because two ingests a minute apart are what somebody filling a collection
 * actually does.
 *
 * The LOCAL clock, not UTC, and not `toISOString`. This is a label beside a context name, read on
 * the machine that wrote it; a date thirteen hours off the one on the user's wall is not a
 * disambiguator. `source.at` stays ISO and UTC, because that is a timestamp rather than a label.
 */
function localStamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + ` ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/** One object the inventory found, as the page lists it. */
type ObjectEntry = {
  resource: string;
  group: string;
  name: string;
  /** From the CATALOGUE, so an item says what a manifest would call it. Empty when unresolved. */
  kind: string;
  /** Empty for a cluster-scoped type, which is how the rest of this module spells "none". */
  namespace: string;
  /** Whether the cluster makes it by itself. */
  made: boolean;
};

/** One object, fetched and turned back into the form a manifest is written in. */
type PulledObject = { apiVersion: string; kind: string; name: string; namespace: string; text: string };

/** Type names a caller asked the inventory about. Resolved against the catalogue, never used raw. */
function readTypeList(types: unknown): { value: string[] } | { error: string } {
  if (types === undefined) return { value: [] };
  if (!Array.isArray(types)) return { error: 'types must be an array of resource type names' };
  if (types.length > MAX_INVENTORY_TYPES) {
    return { error: `types is capped at ${String(MAX_INVENTORY_TYPES)} entries` };
  }
  const out: string[] = [];
  for (const t of types) {
    if (typeof t !== 'string' || !TYPE_SPELLING.test(t)) {
      return { error: 'every type must be a resource type name kubectl would accept' };
    }
    out.push(t);
  }
  return { value: out };
}

/**
 * An object as a manifest. The YAML is emitted with `lineWidth: 0` for the same reason `enhance` does:
 * folding rewraps a ConfigMap's contents, and a manifest whose embedded nginx config has been rewrapped
 * at 80 columns is a different file.
 */
const asManifest = (object: LiveObject): PulledObject => ({
  apiVersion: object.apiVersion,
  kind: object.kind,
  name: typeof object.metadata.name === 'string' ? object.metadata.name : '',
  namespace: typeof object.metadata.namespace === 'string' ? object.metadata.namespace : '',
  text: stringifyYaml(object, { indent: 2, indentSeq: false, lineWidth: 0 }),
});

export function ingestRoutes({ app, opts, signIns, discovery }: Shared): void {
  const { discoveryRead, openReusableSession, schemasFor, snapshotFor } = discovery;

  /**
   * What this cluster is running that you may actually read.
   *
   * **The collection, filled from the cluster.** With no `types` it answers from the capability
   * snapshot the app already holds and reads nothing new: the types this cluster serves, filtered
   * to the ones RBAC lets this user list and marked with whether the gate will read them. With
   * `types` it reads object NAMES — `-o name`, kilobytes — for exactly those, in one command.
   *
   * The objects themselves are megabytes and are not read here. That split is the whole design:
   * browsing is a list of names, and `POST /v1/targets/:id/ingest` fetches what somebody picked.
   *
   *   200 the types, and the object names when `types` was given
   *   400 the namespace or the type list is not one
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/targets/:id/inventory', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const raw: unknown = req.body;
    if (raw !== undefined && raw !== null && !isRecord(raw)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    }
    const body = isRecord(raw) ? raw : {};
    const id = (req.params as { id: string }).id;
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) {
      return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    }
    const namespace = body.namespace === undefined ? target.namespace : body.namespace;
    if (typeof namespace !== 'string' || !NAMESPACE.test(namespace)) {
      return reply.code(400).send({
        error: 'bad-namespace',
        reason: 'namespace must be a DNS label: lowercase letters, digits and dashes, 1-63 characters',
      });
    }
    const asked = readTypeList(body.types);
    if ('error' in asked) return reply.code(400).send({ error: 'bad-request', reason: asked.error });
    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }
    const binary = selection.binary;
    signIns.wanted(id);
    const snapshot = await snapshotFor(deps, target, binary, namespace, body.refresh === true);
    const browsable = inventoryTypes(snapshot.catalogue, snapshot.permissions);
    const notes = [...snapshot.notes];

    /*
      Every type the caller asked about, resolved through the cluster's OWN catalogue and then
      through the same filter the browser shows. A spelling that resolves to nothing, or to a type
      the filter excluded, becomes a note and never an argument: the words in the argv below are
      the catalogue's, not the caller's.
    */
    const chosen: InventoryType[] = [];
    for (const wanted of asked.value) {
      const type = findType(snapshot.catalogue, wanted);
      const entry = type === undefined
        ? undefined
        : browsable.find((b) => b.type.name === type.name && b.type.group === type.group);
      if (entry === undefined) {
        notes.push(`${wanted} is not a type this cluster serves and lets you list`);
        continue;
      }
      if (!entry.ingestable) { notes.push(entry.reason); continue; }
      chosen.push(entry);
    }

    const objects: (ObjectEntry)[] = [];
    let problem: string | undefined;
    if (chosen.length > 0) {
      // ONE command for every type asked about. `kubectl get a,b,c -o name` is one request per
      // type at the server and one process here, where a command apiece is one process apiece.
      const namespaced = chosen.some((c) => c.type.namespaced);
      const argv = [
        'get', chosen.map((c) => qualified(c.type)).join(','),
        ...(namespaced ? ['-n', namespace] : []), '-o', 'name',
      ];
      const session = await openReusableSession(deps, target, binary);
      let got: { stdout?: string; problem?: string; partial?: string };
      try {
        got = await discoveryRead(deps, session.base, session.session, argv, `kubectl ${argv.join(' ')}`);
      } finally {
        await session.session.stop();
      }
      problem = got.problem;
      if (problem !== undefined) notes.push(problem);
      for (const o of parseObjectNames(got.stdout ?? got.partial ?? '')) {
        const type = findType(snapshot.catalogue, o.group === '' ? o.resource : `${o.resource}.${o.group}`);
        objects.push({
          resource: o.resource,
          group: o.group,
          name: o.name,
          // The Kind comes from the catalogue, so an item carries what a manifest would say it is.
          kind: type?.kind ?? '',
          namespace: type?.namespaced === false ? '' : namespace,
          made: type !== undefined && madeByCluster(type, o.name),
        });
      }
    }

    return reply.code(200).send({
      targetId: id,
      namespace,
      types: browsable.map((t) => ({
        name: t.type.name,
        group: t.type.group,
        kind: t.type.kind,
        namespaced: t.type.namespaced,
        permission: t.permission,
        ingestable: t.ingestable,
        reason: t.reason,
        made: t.made,
      })),
      objects,
      /** Why these are not all there are. The notes have it too, and what they say about the cluster. */
      ...(problem !== undefined && { problem }),
      notes,
      fetchedAt: new Date(snapshot.fetchedAt).toISOString(),
    });
  });

  /**
   * Pull objects out of the cluster as manifests you could apply again.
   *
   * **Stripping is part of ingest, not an afterthought.** An object from a live cluster carries
   * `status`, `metadata.uid`, `resourceVersion`, `creationTimestamp`, `managedFields` and an
   * `ownerReferences` list naming an owner by uid. A manifest carries none of them, and
   * `kubectl get -o yaml` does not take them out: the `strip` transform does, on the AST, and
   * reports every field it took so the page can show what happened.
   *
   * **Formatting is NOT applied on the way in.** The design is explicit about why: a diff whose
   * real change is buried in a reindent is one that gets waved through. The groups come back with
   * the item, and formatting is there to tick.
   *
   * Every read goes through the gate like every other command, which is why Secrets are refused
   * here: `kubectl get` on them needs a confirmation an ingest read does not carry.
   *
   *   200 the collection
   *   400 the object list is not one
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/targets/:id/ingest', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const id = (req.params as { id: string }).id;
    const targets = await deps.targets();
    const target = targets.find((t) => t.id === id);
    if (target === undefined) {
      return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    }
    const wanted = readObjectRefs(raw.objects, target.namespace);
    if ('error' in wanted) return reply.code(400).send({ error: 'bad-request', reason: wanted.error });
    const chosen = readTransforms(raw.apply ?? ['strip', 'empty']);
    if ('error' in chosen) return reply.code(400).send({ error: 'bad-request', reason: chosen.error });
    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }
    const binary = selection.binary;
    const notes: string[] = [];
    signIns.wanted(id);

    /* The preference decides how much of the request is honoured, and the note says what was left out. */
    const stored = opts.prefs === undefined ? defaultPrefs() : await opts.prefs.read();
    const limit = effectiveIngestLimit(stored);
    const kept = wanted.value.slice(0, limit);
    if (wanted.value.length > kept.length) {
      notes.push(`${String(wanted.value.length - kept.length)} of ${String(wanted.value.length)} objects were left out: the ingest limit is ${String(limit)}`);
    }

    /* Resolved through the catalogue, grouped by namespace, and refused where the filter says so. */
    const once = (said: string): void => { if (!notes.includes(said)) notes.push(said); };
    const byNamespace = new Map<string, Ref[]>();
    // Per namespace, because that is how access is given: what you may read in one can be shut in the next.
    const readable = new Map<string, { catalogue: Catalogue; browsable: InventoryType[] }>();
    for (const { namespace } of kept) {
      if (readable.has(namespace)) continue;
      const { catalogue, permissions, notes: said } = await snapshotFor(deps, target, binary, namespace, false);
      readable.set(namespace, { catalogue, browsable: inventoryTypes(catalogue, permissions) });
      said.forEach(once);
    }
    for (const ref of kept) {
      const { catalogue, browsable } = readable.get(ref.namespace)!;
      const type = findType(catalogue, ref.resource);
      const entry = type === undefined
        ? undefined
        : browsable.find((b) => b.type.name === type.name && b.type.group === type.group);
      if (type === undefined || entry === undefined) {
        once(`${ref.resource} is not a type this cluster serves and lets you read`);
        continue;
      }
      if (!entry.ingestable) { once(entry.reason); continue; }
      const scope = type.namespaced ? ref.namespace : '';
      const list = byNamespace.get(scope) ?? [];
      byNamespace.set(scope, list);
      list.push({ type, name: ref.name });
    }

    const pulled: PulledObject[] = [];
    for (const [scope, refs] of byNamespace) {
      const opened = await openReusableSession(deps, target, binary);
      try {
        const objects = await readObjects({ deps, read: discoveryRead, opened, scope, notes }, refs);
        pulled.push(...objects.map(asManifest));
      } finally {
        await opened.session.stop();
      }
    }
    const asked = [...byNamespace.values()].flat().length;
    if (pulled.length < asked) notes.unshift(`${String(asked - pulled.length)} of ${String(asked)} objects could not be read`);

    /*
      The schemas for what was actually pulled, so `strip` can find the ObjectMeta inside a pod
      template and `empty` can tell a required empty from a pointless one. Lazily, through the one
      schema path, and only for the group-versions these objects name -- which are the same
      documents the editor will want the moment somebody opens one of them.
    */
    const sets = await schemasFor(
      deps, target, binary,
      [...new Set(pulled.map((o) => o.apiVersion).filter((v) => v !== ''))], notes, false,
    );
    const resolve = resolverOver(sets, true);
    const items = pulled.map((object) => {
      const answer = enhance(object.text, { apply: chosen.value, resolve });
      return {
        id: `${object.apiVersion}/${object.kind}/${object.namespace}/${object.name}`,
        apiVersion: object.apiVersion,
        kind: object.kind,
        name: object.name,
        namespace: object.namespace,
        text: answer.text,
        groups: answer.groups,
        applied: answer.applied,
        reformatted: answer.reformatted,
        notes: answer.notes,
      };
    });

    return reply.code(200).send({
      name: `${displayNames(targets)[id]!} · ${localStamp(new Date())}`,
      source: {
        targetId: id,
        context: target.context,
        server: target.server,
        namespace: target.namespace,
        at: new Date().toISOString(),
      },
      items,
      notes,
    });
  });
}
