/** The manifest editor: checking a text, cleaning one up, and putting one on a cluster. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { inventoryTypes, typeForKind } from '../capabilities.js';
import { namespaceOf, quoteCommand } from '../command.js';
import { capabilityKey, isFresh } from '../discovery.js';
import { enhance, TRANSFORMS, type TransformId } from '../enhance.js';
import { isRecord } from '../json.js';
import {
  completeAt, documentsIn, hoverAt, namesAnObject, objectsToSend, referenceAt, tooBigToApply, tooLarge, validate, versionsIn,
  type LiveValues, type Resolve,
} from '../manifest.js';
import { forWhom, readOrigin, whereOf } from '../resolve.js';
import { RefusedError, type Receipt } from '../run.js';
import { schemaForKind, type SchemaDocumentRef, type SchemaSet } from '../schema.js';
import { NAMESPACE } from './clusters.js';
import { MANIFEST_BODY, type Shared } from './shared.js';

/** How long `kubectl apply --dry-run=server` gets. A webhook can be slow; a hung one must not be. */
const DRY_RUN_TIMEOUT_MS = 30_000;

/** How many namespaces a caller may offer for the live completion tier. */
const MAX_LIVE_VALUES = 500;

/**
 * What a server dry-run actually does, in the words the design settled on.
 *
 * "Potentially unsafe" is not one of them, deliberately: it does not say what to weigh. Every
 * sentence here is a specific thing that happens, so that someone reading it in a confirmation
 * dialog can decide. It is served WITH the 409 that asks for the confirmation, so there is no
 * route that performs a dry run without having said this first, and no preference that remembers
 * the answer.
 */
export const APPLY_WARNING: Readonly<{ head: string; points: readonly string[] }> = Object.freeze({
  head: 'This writes to the cluster. What the manifest describes is what the cluster will have.',
  points: Object.freeze([
    'An object that does not exist is created, and one that does is updated to match this manifest.',
    'A field this manifest leaves out is only removed when an earlier apply put it there. kubectl'
      + ' edit removes it either way.',
    'The whole manifest goes to the API server, including anything sensitive in it.',
    'Admission webhooks run, and they are arbitrary code written by whoever installed them.',
    'There is no undo here. Reverting means applying the previous manifest, which you need to'
      + ' still have.',
  ]),
});

export const REPLACE_WARNING: Readonly<{ head: string; points: readonly string[] }> = Object.freeze({
  head: 'This writes to the cluster. It puts back the object you opened, with your changes.',
  points: Object.freeze([
    'A field you took out is removed from the live object.',
    'Nothing is saved when somebody else changed the object after you opened it.',
    'Admission webhooks run, and they are arbitrary code written by whoever installed them.',
    'There is no undo here.',
  ]),
});

export const DRY_RUN_WARNING: Readonly<{ head: string; points: readonly string[] }> = Object.freeze({
  head: 'A server dry-run is not a read. It sends this manifest to the cluster and runs its'
    + ' admission webhooks, which can have side effects of their own.',
  points: Object.freeze([
    'The whole manifest goes to the API server, including anything sensitive in it.',
    'It runs admission webhooks, which are arbitrary code written by whoever installed them. A'
      + ' webhook that logs, counts, calls another service or changes external state does all of'
      + ' that on a dry run: "dry" constrains what the API server persists, not what a webhook does.',
    'It needs create or update permission on this resource, so it can fail for reasons that say'
      + ' nothing about your manifest.',
    'It appears in the cluster\'s audit log, attributed to you.',
  ]),
});

/** What to say before a manifest goes out with a command, whoever put the two together. */
export function manifestWarning(argv: readonly string[], text: string): typeof APPLY_WARNING | undefined {
  const warning = argv.includes('--dry-run=server') ? DRY_RUN_WARNING
    : argv.includes('apply') ? APPLY_WARNING : argv.includes('replace') ? REPLACE_WARNING : undefined;
  if (warning === undefined || !argv.includes('--server-side')) return warning;
  return {
    head: warning.head,
    points: [...warning.points, `${tooBigToApply(text) ? 'This manifest is too large for a plain apply, which keeps a copy of it on the object. ' : ''}`
      + 'With --server-side the cluster works out what changes, and it refuses to change a field that something else looks after.'],
  };
}

/** `api/v1` -> `v1`, `apis/apps/v1` -> `apps/v1`: the apiVersion a manifest would write. */
const apiVersionOf = (ref: SchemaDocumentRef): string =>
  ref.group === '' ? ref.version : `${ref.group}/${ref.version}`;

/**
 * Namespaces a caller offers for the live tier of completion.
 *
 * Taken from the caller rather than read here, because a completion that reads the cluster on a
 * keystroke needs a debounce and a cache that belong where the asking happens — and the caller is
 * the holder of the launch token, which already read them through this same service. They are
 * still validated as namespaces: they reach a suggestion list, and a list is rendered.
 *
 * An ABSENT field and an empty array are different answers — "nobody looked" and "there are none"
 * — and `manifest.ts` keeps them apart, so this does not collapse one into the other.
 */
function readLiveValues(namespaces: unknown): { value: LiveValues } | { error: string } {
  if (namespaces === undefined) return { value: {} };
  if (!Array.isArray(namespaces)) return { error: 'namespaces must be an array of strings' };
  if (namespaces.length > MAX_LIVE_VALUES) {
    return { error: `namespaces is capped at ${String(MAX_LIVE_VALUES)} entries` };
  }
  const out: string[] = [];
  for (const n of namespaces) {
    if (typeof n !== 'string' || !NAMESPACE.test(n)) return { error: 'every namespace must be a DNS label' };
    out.push(n);
  }
  return { value: { namespaces: out } };
}

/**
 * The resolver `manifest.ts` and `enhance.ts` are both given, in one place.
 *
 * Every branch is a different TRUE statement about why there is no schema, and they are kept apart
 * because a user acts on each differently: "no cluster was asked", "this cluster does not serve
 * that group-version", and "it serves the group-version and no such kind in it". One function
 * because two routes resolve the same question and a second copy would be a second answer.
 */
export function resolverOver(sets: ReadonlyMap<string, SchemaSet>, asked: boolean): Resolve {
  return (apiVersion, kind) => {
    const set = sets.get(apiVersion);
    if (set === undefined) {
      return asked
        ? { status: 'no-schema', reason: `this cluster's schema for ${apiVersion} was not read` }
        : { status: 'no-cluster', reason: 'no cluster was asked, so this is plain YAML editing' };
    }
    const name = schemaForKind(set, apiVersion, kind);
    return name === undefined
      ? { status: 'unknown-kind', set, reason: `this cluster serves no kind called ${kind} in ${apiVersion}` }
      : { status: 'cluster', set, schemaName: name };
  };
}

/**
 * Which transforms a caller asked for.
 *
 * An unknown id is a 400 that NAMES the ones that exist, rather than being dropped: a page that
 * sent `format` after a rename would otherwise get a cheerful answer with the formatting silently
 * not applied, which is the shape of bug that takes an afternoon to find.
 */
export function readTransforms(apply: unknown): { value: TransformId[] } | { error: string } {
  if (apply === undefined) return { value: [] };
  if (!Array.isArray(apply)) return { error: `apply must be an array of ${TRANSFORMS.join(', ')}` };
  const out: TransformId[] = [];
  for (const id of apply) {
    if (typeof id !== 'string' || !(TRANSFORMS as readonly string[]).includes(id)) {
      return { error: `apply may only name ${TRANSFORMS.join(', ')}` };
    }
    out.push(id as TransformId);
  }
  return { value: out };
}

/** `replace` without a version overwrites whatever is there by now, so an edit is not sent without one. */
function notOneLiveObject(text: string): string | undefined {
  const versions = versionsIn(text);
  if (versions.length !== 1) return 'this puts back the one object you opened. Take the other documents out';
  return versions[0] === '' ? 'the resourceVersion line under metadata is gone. It tells the cluster which version you changed: put it back, or open the object again' : undefined;
}

/*
  The manifest routes. Everything below is identical for them except the two things in
  this record, and the route picks which record applies: nothing a caller sends can select it.
  That is the point of two routes rather than one with a mode. A flag that switches between
  "ask the cluster what would happen" and "write to the cluster" is a flag that eventually gets
  passed the wrong value, and the failure is not recoverable.
*/
type ManifestAction = Readonly<{
  argv: readonly string[];
  /** Why this text cannot be sent this way, if it cannot. */
  refuse?: (text: string) => string | undefined;
}>;

const nothingToApply = (text: string): string | undefined =>
  (objectsToSend(text).length === 0 ? 'there is no object in this text: each needs at least a kind' : undefined);

const DRY_RUN_ACTION: ManifestAction = Object.freeze({
  // Built here, word by word. Not assembled from anything the caller sent, and `-f -` is why
  // the manifest never becomes a file on this machine.
  argv: Object.freeze(['apply', '--dry-run=server', '-f', '-']),
  refuse: nothingToApply,
});

const APPLY_ACTION: ManifestAction = Object.freeze({
  argv: Object.freeze(['apply', '-f', '-']),
  refuse: nothingToApply,
});

// What `kubectl edit` ends with. It prints the object, whose new version the next change needs.
const REPLACE_ACTION: ManifestAction = Object.freeze({
  argv: Object.freeze(['replace', '-o', 'yaml', '-f', '-']),
  refuse: notOneLiveObject,
});

const REPLACE_DRY_RUN_ACTION: ManifestAction = Object.freeze({
  argv: Object.freeze(['replace', '--dry-run=server', '-f', '-']),
  refuse: notOneLiveObject,
});

/** What applies a text. The same words, unless they would fail for the size of an object in it. */
const applying = (text: string, argv: readonly string[] = APPLY_ACTION.argv): string[] =>
  (argv[0] === 'apply' && tooBigToApply(text) ? ['apply', '--server-side', ...argv.slice(1)] : [...argv]);

export function manifestRoutes({ app, opts, token, discovery, runs, log }: Shared): void {
  const { capabilityCache, invalidateCapabilities, liveNamesFor, schemaIndexCache, schemasFor, sessionRequest, snapshotFor } = discovery;
  const { remember } = runs;

  /**
   * Check a manifest, and say what may go at a position in it.
   *
   * **Local first, and local with no cluster at all.** With no `targetId` nothing is fetched,
   * nothing is run and no kubectl is needed: the YAML is parsed, its syntax errors are reported,
   * and every document's schema status says `no-cluster` — which is NOT a page full of "unknown
   * field". A schema that was not read must degrade to plain YAML editing, not to confident
   * nonsense about a document nobody checked.
   *
   * The manifest text is not stored. It is not written to a file, it does not reach a receipt,
   * and no diagnostic quotes a value out of it — see `manifest.ts`. The offsets in the answer
   * point at the text the CALLER already holds.
   *
   *   200 the analysis. `documents[].status` says what each document was checked against.
   *   400 the body is not a manifest-shaped request
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/manifest', MANIFEST_BODY, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const { text, targetId, offset, hoverOffset, namespaces, namespace, refresh } = raw;
    if (typeof text !== 'string') return reply.code(400).send({ error: 'bad-request', reason: 'text must be a string' });
    const no = tooLarge(text, 'analysed');
    if (no !== undefined) return reply.code(400).send({ error: 'too-large', reason: no });
    // Two positions, asked for separately. Monaco asks for a completion and a hover at different
    // moments and sometimes at different places, and one field would have made each force the other.
    for (const [name, value] of [['offset', offset], ['hoverOffset', hoverOffset]] as const) {
      if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
        return reply.code(400).send({ error: 'bad-request', reason: `${name} must be a whole number of characters` });
      }
    }
    if (targetId !== undefined && typeof targetId !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'targetId must be a string' });
    }
    if (namespace !== undefined && (typeof namespace !== 'string' || !NAMESPACE.test(namespace))) {
      return reply.code(400).send({
        error: 'bad-namespace',
        reason: 'namespace must be a DNS label: lowercase letters, digits and dashes, 1-63 characters',
      });
    }
    const live = readLiveValues(namespaces);
    if ('error' in live) return reply.code(400).send({ error: 'bad-request', reason: live.error });

    const notes: string[] = [];
    let sets = new Map<string, SchemaSet>();
    /** Takes the offset as an ARGUMENT: a value tier with no cursor is not expressible. */
    let resolveLive: ((at: number) => Promise<void>) | undefined;
    if (targetId !== undefined) {
      const deps = opts.run;
      if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
      const target = (await deps.targets()).find((t) => t.id === targetId);
      if (target === undefined) {
        return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
      }
      const selection = await deps.binaryFor(target);
      if (selection.binary === undefined) {
        return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
      }
      const binary = selection.binary;
      // Only the group-versions THIS text names, deduplicated. One request per group-version.
      const wanted = [...new Set(documentsIn(text).map((d) => d.apiVersion).filter((v) => v !== ''))];
      sets = await schemasFor(deps, target, binary, wanted, notes, refresh === true);
      const index = schemaIndexCache.get(`${targetId}\u0000index`)?.index;
      if (index !== undefined) live.value.apiVersions = [...index.values()].map(apiVersionOf).sort();
      /*
        The live tier, deferred until the resolver exists and only run when a completion was
        actually asked for.

        ON A COMPLETION REQUEST, NOT ON A KEYSTROKE. Monaco asks for completions when it asks —
        on a trigger character or an explicit invoke — and this route is what the page calls then.
        A `POST /v1/manifest` with no `offset` is a validation pass on a debounced keystroke, and
        it reads nothing: that is the difference between the tier the design asked for and the
        cluster read per keystroke it was called off as.
      */
      resolveLive = async (at: number): Promise<void> => {
        /*
          NOTHING IS ASKED OF THE CLUSTER UNTIL THE SCHEMA SAYS IT MIGHT MATTER. `namesAnObject`
          needs no cluster facts — it is the position and the schema, both already here — so a
          cursor on a boolean, a key, or a comment costs no request of any kind. Without this
          screen, every completion request would have cost a capability pass to find out that the
          position referred to nothing.
        */
        if (!namesAnObject(text, at, resolve)) return;
        /*
          THE DOCUMENT'S OWN NAMESPACE FIRST. A reference resolves in the namespace the object
          holding it lives in, and the page cannot work that out: it has no parser. Then the one
          the caller is working in, then the target's.
        */
        const here = documentsIn(text).find((d) => at >= d.start && at <= d.end);
        const scope = here !== undefined && here.namespace !== '' && NAMESPACE.test(here.namespace)
          ? here.namespace
          : typeof namespace === 'string' ? namespace : target.namespace;
        /*
          A warm snapshot first, and the page has usually already made one: it asks for
          capabilities when a target is selected. `metadata.namespace` is then answered from the
          namespaces the page passed in and never costs a read at all, which is what the tier this
          one grew out of did and had to keep doing.
        */
        const held = capabilityCache.get(capabilityKey(target.id, scope));
        if (isFresh(held, binary) && held !== undefined && refresh !== true) {
          live.value.kinds = held.catalogue.types.map((t) => t.kind);
        }
        const early = referenceAt(text, at, resolve, live.value);
        if (early?.kind === 'Namespace' && live.value.namespaces !== undefined) return;
        const snapshot = live.value.kinds === undefined || refresh === true
          ? await snapshotFor(deps, target, binary, scope, refresh === true)
          : held!;
        live.value.kinds = snapshot.catalogue.types.map((t) => t.kind);
        for (const n of snapshot.notes) if (!notes.includes(n)) notes.push(n);
        const reference = referenceAt(text, at, resolve, live.value);
        if (reference === undefined) return;
        if (reference.kind === 'Namespace' && live.value.namespaces !== undefined) return;
        const type = typeForKind(snapshot.catalogue, reference.kind);
        if (type === undefined) return;
        // The same filter the inventory uses, so a completion can never offer a type the browser
        // would not, and neither can offer one RBAC denies or the gate will not read.
        const entry = inventoryTypes(snapshot.catalogue, snapshot.permissions)
          .find((t) => t.type.name === type.name && t.type.group === type.group);
        if (entry === undefined) {
          notes.push(`RBAC does not permit you to list ${type.name} here, so none are offered`);
          return;
        }
        const names = await liveNamesFor(deps, target, binary, entry, scope, notes);
        if (names === undefined) return;
        live.value.objects = new Map([[reference.kind, names]]);
      };
    }

    const resolve = resolverOver(sets, targetId !== undefined);

    if (typeof offset === 'number' && resolveLive !== undefined) await resolveLive(offset);

    const checked = validate(text, resolve);
    return reply.code(200).send({
      ...checked,
      ...(typeof offset === 'number' && { completion: completeAt(text, offset, resolve, live.value) }),
      /*
        `null` rather than an omitted key when there is nothing to say at a hover position: an
        absent field reads as "hover was not asked for", and the page renders the two differently.
      */
      ...(typeof hoverOffset === 'number' && { hover: hoverAt(text, hoverOffset, resolve) ?? null }),
      /** Whether a cluster was consulted at all. A page must not show local-only as cluster-backed. */
      local: targetId === undefined,
      applyWith: quoteCommand(applying(text)),
      notes,
    });
  });

  /**
   * Rewrite a manifest, grouped by what each transform did and why.
   *
   * **Pure apart from the schema.** Nothing is fetched and nothing is run except the schema
   * documents one of the four transforms needs: `empty` removes a value that says nothing only
   * where this cluster's schema says the field is not required, so with no `targetId` it reports
   * that it did nothing and why. The other three work with no cluster at all.
   *
   * The caller sends the text and ticks the groups; the answer carries every group, with what it
   * changed and how many lines it moves, and the whole file as it would be with the ticked ones
   * applied. The page diffs that against the buffer it already holds. Nothing is stored.
   *
   *   200 the groups and the rewritten text
   *   400 the body is not a manifest-shaped request, or names a transform that does not exist
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/manifest/enhance', MANIFEST_BODY, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const { text, targetId, apply, refresh } = raw;
    if (typeof text !== 'string' || text.trim() === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'text must be a non-empty string' });
    }
    const no = tooLarge(text, 'enhanced');
    if (no !== undefined) return reply.code(400).send({ error: 'too-large', reason: no });
    if (targetId !== undefined && typeof targetId !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'targetId must be a string' });
    }
    const chosen = readTransforms(apply);
    if ('error' in chosen) return reply.code(400).send({ error: 'bad-request', reason: chosen.error });

    const notes: string[] = [];
    let sets = new Map<string, SchemaSet>();
    if (targetId !== undefined) {
      const deps = opts.run;
      if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
      const target = (await deps.targets()).find((t) => t.id === targetId);
      if (target === undefined) {
        return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
      }
      const selection = await deps.binaryFor(target);
      if (selection.binary === undefined) {
        return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
      }
      const wanted = [...new Set(documentsIn(text).map((d) => d.apiVersion).filter((v) => v !== ''))];
      sets = await schemasFor(deps, target, selection.binary, wanted, notes, refresh === true);
    }
    const answer = enhance(text, { apply: chosen.value, resolve: resolverOver(sets, targetId !== undefined) });
    return reply.code(200).send({ ...answer, notes: [...notes, ...answer.notes], local: targetId === undefined });
  });

  const manifestRoute = (action: ManifestAction) => async (req: FastifyRequest, reply: FastifyReply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const { text, approval } = raw;
    if (typeof text !== 'string' || text.trim() === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'text must be a non-empty string' });
    }
    const large = tooLarge(text, 'sent');
    if (large !== undefined) return reply.code(400).send({ error: 'too-large', reason: large });
    const no = action.refuse?.(text);
    if (no !== undefined) return reply.code(400).send({ error: 'bad-manifest', reason: no });
    if (approval !== undefined && typeof approval !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'approval must be a string' });
    }
    const origin = readOrigin(raw.origin);
    if ('error' in origin) return reply.code(400).send({ error: 'bad-request', reason: origin.error });
    const id = (req.params as { id: string }).id;
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }

    const argv = applying(text, action.argv);
    const writes = !argv.includes('--dry-run=server');
    let receipt: Receipt;
    try {
      receipt = await log.run(deps, forWhom(origin.value), {
        ...await sessionRequest(deps, target, selection.binary, false),
        argv,
        selection,
        secret: token,
        ...(typeof approval === 'string' && { approval }),
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs: writes ? deps.changeTimeoutMs ?? deps.timeoutMs : Math.min(DRY_RUN_TIMEOUT_MS, deps.timeoutMs),
        command: quoteCommand(argv),
        stdin: text,
      });
    } catch (e) {
      if (e instanceof RefusedError) {
        return e.kind === 'confirmation-required'
          // The warning goes WITH the 409, which is the moment a person is asked. It is not a
          // field anybody can turn off, and there is no second route that skips it.
          ? reply.code(409).send({
            error: e.kind, reason: e.reason, argv: [...e.argv], approve: [...e.approve], where: whereOf(target, namespaceOf(e.argv), text), warning: manifestWarning(e.argv, text),
          })
          : reply.code(403).send({ error: e.kind, reason: e.reason });
      }
      throw e;
    }
    // As after any other command that changes something: see `runRoute`.
    if (writes) invalidateCapabilities(target.id);
    await remember(receipt, origin.value);
    return reply.code(200).send(receipt);
  };

  /**
   * Validate a manifest against the live cluster, which is the one thing here that touches one.
   *
   * **This is not a read, and the reply says so in the words the design settled on rather than
   * calling it "potentially unsafe", which tells nobody what to weigh.** The argv is built HERE and
   * never taken from the caller, and it goes through `runCommand` like every other command — so the
   * gate classifies `apply` as needing a confirmation, answers 409, and the caller has to compute
   * an approval over exactly these words before anything runs. That is what makes it opt-in PER
   * USE: there is no preference anybody can set once, and the gate asks again every time.
   *
   * The manifest travels on the child's standard input, so it is never written to disk and never
   * stored: the receipt records how many bytes went in and nothing of what they were.
   *
   *   200 the dry run happened; its receipt says what the cluster said
   *   409 a human must confirm, with the gate's reason and the warning below
   *   403 refused
   */
  app.post('/v1/targets/:id/manifest/dry-run', MANIFEST_BODY, manifestRoute(DRY_RUN_ACTION));

  // The write. Separate route, separate warning, and `apply` is a confirm-first verb at the gate,
  // so reaching the cluster from here still costs a confirmation the caller cannot pre-set.
  app.post('/v1/targets/:id/manifest/apply', MANIFEST_BODY, manifestRoute(APPLY_ACTION));

  app.post('/v1/targets/:id/manifest/replace', MANIFEST_BODY, manifestRoute(REPLACE_ACTION));

  app.post('/v1/targets/:id/manifest/replace-dry-run', MANIFEST_BODY, manifestRoute(REPLACE_DRY_RUN_ACTION));
}
