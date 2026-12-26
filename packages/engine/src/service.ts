import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { bearerMatches, isAllowedHost, isAllowedOrigin } from './auth.js';
import { hasPlugin, type Binary, type ResolvedPath } from './binaries.js';
import {
  commandMeant, editAsGet, expandHome, filePathSites, findVariables, freeze, InterpolationError, interpolate, isRemotePath, KUBECTL_VERBS, locateCommandName, locateVerb,
  namespaceOf, outputShape, type OutputShape, parseCommand, ParseError, quoteCommand, readsManifest, renderCommand, resolveLocalPaths, runsUntilStopped, splitLine, stillNeeds, streamsOutput,
  type Flag, type Line, type NamespaceScope, type Parsed, type Structured, unknownFlag, withKubectl, wordsIn,
} from './command.js';
import { commandList } from './commands.js';
import {
  classifyHelm, HELM_COMMANDS, helmNamespace, helmNeeds, helmShape, readHelm, readsValues, rehearsalOf,
} from './helm.js';
import { compareManifests, hooksFor } from './releasediff.js';
import { approvalWords, isHelm, isKubectl, isOurs, pipelineOf, pipelineShape, pipelineText, weigh, type Pipeline } from './pipeline.js';
import type { ReleaseList } from './download.js';
import { approvalToken, asksForTerminal, classify, type Grants } from './gate.js';
import {
  grantConsent, resolveGrantRequest, type DroppedGrant, type PluginReport, type PluginStatus,
} from './grants.js';
import { displayNames, type Target, type TargetsReport } from './kubeconfig.js';
import type { Added, Kubeconfigs } from './kubeconfigs.js';
import { connection, type Launcher } from './connection.js';
import { namesOneFile, resolvePublicDir } from './paths.js';
import { defaultPrefs, effectiveIngestLimit, parsePrefs, type Prefs } from './prefs.js';
import { signInRefused, type ProxySession } from './proxy.js';
import {
  openSession, provenanceOf, RefusedError, runCommand, type Receipt, type RunRequest, type SessionRequest,
} from './run.js';
import {
  createStreamRegistry, startStream, type LiveStream, type StreamFrame,
} from './stream.js';
import { createSignIns, type OpenSignIn } from './signin.js';
import { checkSkew, type BinarySelection } from './skew.js';
import {
  capabilitiesFor, findType, inventoryTypes, madeByCluster, missingGroups, openApiPathFor, parseAdvertisedGroups,
  parseCatalogue, parseObjectNames, parsePermissions, parseSubresources, typeForKind,
  type Catalogue, type InventoryType, type Permissions, type ResourceType,
} from './capabilities.js';
import { stringify as stringifyYaml } from 'yaml';
import { enhance, TRANSFORMS, type TransformId } from './enhance.js';
import {
  completeAt, documentsIn, hoverAt, MAX_MANIFEST_BYTES, namesAnObject, objectsToSend, referenceAt, tooBigToApply, tooLarge, validate, versionsIn,
  type LiveValues,
  type Resolve,
} from './manifest.js';
import {
  groupVersionOf, parseOpenApiIndex, parseSchemaSet, schemaForKind, type SchemaDocumentRef,
  type SchemaSet,
} from './schema.js';
import {
  appendRun, clearRuns, DEFAULT_LIST, listRuns, MAX_KEEP, MAX_LIST, readRun, type RunFilter,
  type RunOrigin,
} from './store.js';
import { checkResult, parseTests, TEST_KINDS, type Checked, type TestResult } from './tests.js';
import {
  COLLECTION_FILE_SUFFIX, createCollection, createEnvironment, DEFAULT_PAGE, deleteCollection,
  deleteEnvironment, importCollection, isFolderLabel, isItemId, isWorkspaceId,
  listCollections, listEnvironments, MAX_COLLECTION_BYTES, moveItem, parseCollection,
  parseEnvironment, readCollection, readCollectionBytes, readEnvironment, WorkspaceError,
  writeCollection, writeEnvironment,
  type ItemMove, type Page, type WorkspaceErrorKind,
} from './workspace.js';
import { readSize } from './pty.js';
import type { Updater } from './updates.js';

/**
 * What `POST /v1/run` needs in order to run anything. Supplied by whoever starts the service, so
 * that the route resolves a target, a binary, a PATH and a kuberc from ONE place and never
 * re-resolves any of them once a command has been classified.
 */
export interface RunDeps {
  targets(): Promise<Target[]> | Target[];
  /**
   * The kubectl this target runs with, resolved PER RUN and not captured at launch.
   *
   * `undefined` means there is no kubectl to run at all, and the route answers 503 with a reason
   * rather than 500. It is resolved per run because `POST /v1/binaries/install` can produce the
   * first kubectl on a machine that had none: a service that decided at launch that runs were
   * impossible would stay that way until a restart, which would make the install button look
   * broken at precisely the moment it had just worked.
   */
  binaryFor(target: Target): Promise<BinarySelection> | BinarySelection;
  /** The Helm for every target, when there is one. It can come later, by `POST /v1/helm`. */
  helm?(): Promise<Binary | undefined> | Binary | undefined;
  resolvedPath(): Promise<ResolvedPath> | ResolvedPath;
  /**
   * The managed kuberc for THIS run, which is why it takes the target. The credential-plugin
   * allowlist it carries names only the plugin this target needs, and only if it is granted — a
   * run against docker-desktop gets DenyAll even when `aws` is granted for an EKS context. A
   * kuberc written once at launch would instead hand every run the union of the user's decisions.
   */
  kubercPath(target: Target): Promise<string> | string;
  /** The program this target signs in with, when it has one and somebody allowed it. */
  signInProgram?(target: Target): Promise<string | undefined>;
  /**
   * The kubeconfig file(s) this target signs in with. Read by the proxy's layer A, never by the
   * command's child. Per target, because an added file is read alone: see `kubeconfigs.ts`.
   */
  kubeconfigPaths(target: Target): Promise<readonly string[]> | readonly string[];
  grants?(): Promise<Grants> | Grants;
  /** The parent environment the child environment is built from. Defaults to `process.env`. */
  env?(): NodeJS.ProcessEnv;
  /** The ceiling for one read, and the default when a request asks for none. */
  timeoutMs: number;
  /**
   * The ceiling for a command the gate asks about first; `timeoutMs` when absent. Longer, because
   * a delete waiting out a grace period or a finalizer is working rather than stuck, and killing
   * kubectl there reports a failure for a change the cluster goes on making.
   */
  changeTimeoutMs?: number;
  /** Seam for tests; defaults to `runCommand`. */
  run?: typeof runCommand;
}

/**
 * What the read-only views answer with. Separate from `RunDeps` because a service that cannot run
 * a command can still say what the kubeconfig offers and which kubectl it found — and because
 * nothing here executes anything, so the two capabilities are configured independently.
 *
 * `targets()` returns `readTargets`' whole report rather than its targets, so a refused context
 * reaches the page with its reason instead of vanishing. Whoever supplies it must derive
 * `RunDeps.targets` from the SAME call, or the list a user picks from and the list a run resolves
 * against can drift.
 */
export interface ViewDeps {
  targets(): Promise<TargetsReport> | TargetsReport;
  binaries(): Promise<BinariesReport> | BinariesReport;
}

/**
 * The credential-plugin surface: what the kubeconfig needs, what is granted, and the two ways to
 * change that. Separate from `ViewDeps` because it both reads and writes, and because a service
 * can usefully answer what the kubeconfig offers without being able to change a grant.
 *
 * Granting takes the command as the report shows it and resolves the path itself: see
 * `resolveGrantRequest` for why the path is never taken from the caller.
 */
export interface PluginDeps {
  report(): Promise<PluginReport & { dropped: DroppedGrant[] }> | (PluginReport & { dropped: DroppedGrant[] });
  grant(command: string): Promise<void> | void;
  revoke(command: string): Promise<boolean> | boolean;
}

/**
 * Reading and replacing the stored preferences. A thin seam over `prefs.ts`, here rather than in
 * `ViewDeps` because it writes, and because the directory it writes to is whoever started the
 * service's business and not this module's.
 */
export interface PrefsDeps {
  read(): Promise<Prefs> | Prefs;
  write(prefs: Prefs): Promise<void> | void;
  /**
   * Where this app keeps things, for the preferences window to show. Home paths, which is why it
   * is served only to the local page behind the bearer -- the same terms a receipt's `env` and
   * `path` are already on.
   */
  locations(): { dataDir: string; historyDir: string; binariesDir: string };
}

/** How long `POST /v1/targets/:id/skew` gives `kubectl version`. */
const SKEW_TIMEOUT_MS = 15_000;

/**
 * The server's `gitVersion` out of `kubectl version -o json`, or `undefined` when there is none —
 * which is what an unreachable cluster produces, since kubectl still prints the CLIENT version and
 * exits non-zero. Validated as a string rather than trusted: this is parsed output.
 */
function serverGitVersion(stdout: string): string | undefined {
  try {
    const v = (JSON.parse(stdout) as { serverVersion?: { gitVersion?: unknown } }).serverVersion?.gitVersion;
    return typeof v === 'string' && v !== '' ? v : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ capability discovery */

/**
 * With more objects than this to ingest from one place, their types are read whole. kubectl asks for
 * named objects one after the other: on GKE 160 of them took 30 seconds, and the list they are in 0.3.
 */
const READ_BY_NAME = 20;

/** `all`, in parts of at most `size`. */
const inParts = <T>(all: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

/** How long each of capability discovery's three reads gets. */
const DISCOVERY_TIMEOUT_MS = 20_000;

/**
 * How long a capability answer is reused before the cluster is asked again.
 *
 * Ten minutes because that is kubectl's own discovery cache TTL, so this app does not invent a
 * second freshness policy for the same data. A TTL alone cannot be right — a CRD installed or a
 * RoleBinding changed while the app is open invalidates the answer immediately and silently — so
 * it is one of three mechanisms, not the mechanism: see `invalidateCapabilities`.
 *
 * NOT kubectl's cache on disk. That one is keyed by server URL, and every run of this app points
 * kubectl at a fresh loopback port with a fresh session secret, so it never hits for us. Measured.
 */
const CAPABILITIES_TTL_MS = 10 * 60_000;

/**
 * A namespace this app will put after `-n`.
 *
 * The gate would refuse a flag smuggled in here anyway — it scans every word of the argv, both
 * sides of the verb — but a 403 reading "a denied flag" is the wrong thing to show someone who
 * typed a bad namespace. This produces a 400 that says what is wrong instead, and it is a
 * validation, not the defence.
 */
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** What one discovery pass learned, as it is cached and as it is served. */
type CapabilitySnapshot = {
  catalogue: Catalogue;
  advertised: string[];
  missing: string[];
  permissions: Permissions;
  /** The cluster did not accept the sign-in, so none of this is an answer. */
  signInRefused?: true;
  /** Nor is it when there was none: `Display.signInFailure`. */
  signInFailure?: string;
  /** Everything this pass could not establish, in this app's own words. */
  notes: string[];
  /** HTTP requests the capture proxy recorded across the pass. */
  calls: number;
  /** Which kubectl produced it: a different binary can report a different catalogue. */
  binary: string;
  fetchedAt: number;
};

/**
 * One group-version's subresources, cached separately from the snapshot above.
 *
 * Separately because it is fetched on a different schedule and for a different reason: the
 * catalogue is cluster-wide and cheap, while this is 1.59 MB for the core group and is only worth
 * fetching for a group-version the user has actually selected a type from. Keyed per target and
 * group-version, so selecting a second pod type costs nothing and a first custom resource costs
 * one request.
 */
type SubresourceEntry = { subresources: Map<string, string[]>; binary: string; fetchedAt: number };

/* ------------------------------------------------------------------ the manifest editor */

/** The index of schema documents. Inside the one `--raw` prefix the gate already allows. */
const OPENAPI_INDEX = '/openapi/v3';

/** How long `kubectl apply --dry-run=server` gets. A webhook can be slow; a hung one must not be. */
const DRY_RUN_TIMEOUT_MS = 30_000;

/**
 * How many group-version schema documents one request will fetch.
 *
 * Each is megabyte-class (1554 KiB for `api/v1`), and a multi-document file naming forty distinct
 * apiVersions is a request this app will not turn into forty megabytes of fetching. Four is past
 * anything a hand-written manifest set needs.
 */
const MAX_SCHEMA_FETCHES = 4;

/** How many namespaces a caller may offer for the live completion tier. */
const MAX_LIVE_VALUES = 500;

/** How many object names one inventory read will model, and how many types it will ask about. */
const MAX_INVENTORY_TYPES = 20;

/**
 * How long a list of object names is good for.
 *
 * Shorter than `CAPABILITIES_TTL_MS`, and for a reason that is not caution: a cluster's catalogue
 * changes when somebody installs a CRD, and the objects in a namespace change when anything
 * happens at all. The invalidation that matters is still the one `invalidateCapabilities` does —
 * any command the gate did not call a read drops this with everything else — and this TTL is only
 * for changes made from somewhere that is not this app.
 */
const LIVE_VALUES_TTL_MS = 30_000;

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
function manifestWarning(argv: readonly string[], text: string): typeof APPLY_WARNING | undefined {
  const warning = argv.includes('--dry-run=server') ? DRY_RUN_WARNING
    : argv.includes('apply') ? APPLY_WARNING : argv.includes('replace') ? REPLACE_WARNING : undefined;
  if (warning === undefined || !argv.includes('--server-side')) return warning;
  return {
    head: warning.head,
    points: [...warning.points, `${tooBigToApply(text) ? 'This manifest is too large for a plain apply, which keeps a copy of it on the object. ' : ''}`
      + 'With --server-side the cluster works out what changes, and it refuses to change a field that something else looks after.'],
  };
}

/** For the routes that take a manifest. As JSON a text can be twice as long, and a character three bytes. */
const MANIFEST_BODY = { bodyLimit: 3 * MAX_MANIFEST_BYTES };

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
function resolverOver(sets: ReadonlyMap<string, SchemaSet>, asked: boolean): Resolve {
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
function readTransforms(apply: unknown): { value: TransformId[] } | { error: string } {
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

/* ------------------------------------------------------------------ ingest */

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

/** A name Kubernetes accepts, which is what an argv built from one has to be checked against. */
const OBJECT_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** A type the way a user or a page spells one: `configmaps`, `deployments.apps`, `cm`. */
const TYPE_SPELLING = /^[A-Za-z][A-Za-z0-9.-]{0,252}$/;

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
 * The objects a caller asked to ingest.
 *
 * Every field becomes part of an argv, so every field is checked against what Kubernetes itself
 * accepts before it goes anywhere — and the resource is then resolved through the cluster's own
 * catalogue, so the word in the argv is the catalogue's and not the caller's. A name that is not a
 * name is a 400 rather than a quietly dropped entry: a page that asked for five objects and got
 * four would have nothing to tell the user.
 *
 * SIZE is not checked here: the cap moved to the ingest route, which truncates to the preference
 * and reports what it left out. Malformed refs are still refused, for the reason above.
 */
function readObjectRefs(
  objects: unknown, fallbackNamespace: string,
): { value: { resource: string; name: string; namespace: string }[] } | { error: string } {
  if (!Array.isArray(objects) || objects.length === 0) {
    return { error: 'objects must be a non-empty array of {resource, name, namespace}' };
  }
  const out: { resource: string; name: string; namespace: string }[] = [];
  for (const o of objects) {
    if (!isRecord(o)) return { error: 'every object must be a JSON object' };
    const { resource, name, namespace } = o;
    if (typeof resource !== 'string' || !TYPE_SPELLING.test(resource)) {
      return { error: 'every object needs a resource type name kubectl would accept' };
    }
    if (typeof name !== 'string' || !OBJECT_NAME.test(name)) {
      return { error: 'every object needs a name that is a DNS subdomain, as Kubernetes requires' };
    }
    if (namespace !== undefined && (typeof namespace !== 'string' || !NAMESPACE.test(namespace))) {
      return { error: 'a namespace must be a DNS label' };
    }
    out.push({ resource, name, namespace: namespace ?? fallbackNamespace });
  }
  return { value: out };
}

/**
 * The objects in what `kubectl get … -o json` printed, each as YAML.
 *
 * A `List` is unwrapped and a single object is taken as itself, because kubectl prints one of each
 * depending on how many references it was given. `undefined` when the output was not objects this
 * can read, which is the only answer that means unknown.
 *
 * The YAML is emitted with `lineWidth: 0` for the same reason `enhance` does: folding rewraps a
 * ConfigMap's contents, and a manifest whose embedded nginx config has been rewrapped at 80
 * columns is a different file.
 */
function objectsIn(stdout: string): PulledObject[] | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  const list = Array.isArray(doc.items) && typeof doc.kind === 'string' && doc.kind.endsWith('List')
    ? doc.items
    : [doc];
  const out: PulledObject[] = [];
  for (const object of list) {
    if (!isRecord(object)) continue;
    const metadata = isRecord(object.metadata) ? object.metadata : {};
    out.push({
      apiVersion: typeof object.apiVersion === 'string' ? object.apiVersion : '',
      kind: typeof object.kind === 'string' ? object.kind : '',
      name: typeof metadata.name === 'string' ? metadata.name : '',
      namespace: typeof metadata.namespace === 'string' ? metadata.namespace : '',
      text: stringifyYaml(object, { indent: 2, indentSeq: false, lineWidth: 0 }),
    });
  }
  return out;
}

/** `discoverBinaries`' output, the PATH it was found on, and the one a run would use. */
export type BinariesReport = {
  binaries: Binary[];
  resolved: ResolvedPath;
  /** Path of the binary `RunDeps.binaryFor` would return, when there is one. */
  selected?: string;
};

/**
 * Downloading and removing a kubectl. Separate from `ViewDeps` because these routes touch the
 * network and write a binary to disk, and a service can
 * usefully list what it found without being able to install anything: omit this and the three
 * routes answer 503, which is exactly what 0.1.0 did.
 *
 * `install` takes a version and nothing else. It is deliberately not given a URL, a path, an os
 * or an arch — the host platform is resolved server-side and the version is matched against an
 * allowlist, because it becomes both a URL segment and a path segment.
 */
export interface BinaryDeps {
  /** What dl.k8s.io offers for this host. */
  releases(): Promise<ReleaseList>;
  /** Download, verify and install one release. Throws with a reason; installs nothing on failure. */
  install(version: string): Promise<Binary>;
  /** Remove one installed release. False when it was not installed. */
  remove(version: string): Promise<boolean>;
}

/** The one Helm for all clusters. `RunDeps.helm` has to answer with the same one. */
export interface HelmDeps {
  installed(): Promise<Binary | undefined>;
  /** Download, verify and install the newest one. Throws with a reason; installs nothing on failure. */
  install(): Promise<Binary>;
  remove(): Promise<void>;
}

/** This app itself: which version it is, whether there is a newer one, and its installer. */
export type AppDeps = Updater;

export interface ServiceOptions {
  tokenPath: string;
  bindHost: '127.0.0.1';
  /** Port to listen on; 0 or omitted lets the OS choose. */
  port?: number;
  /** Omit to serve a service that cannot run commands: `POST /v1/run` then answers 503. */
  run?: RunDeps;
  /** Opens a web address in the browser. */
  openLink?(link: string): Promise<void>;
  /** Omit to serve a service that does not know its own version: its two routes then answer 503. */
  app?: AppDeps;
  /** What an assistant has to start to use this. Omit and its route answers 503. */
  assistant?: Launcher;
  /** Omit to serve a service with no views: the two read-only routes then answer 503. */
  view?: ViewDeps;
  /** Omit and the credential-plugin routes answer 503: nothing can be granted or listed. */
  plugins?: PluginDeps;
  /** The kubeconfig files that somebody added. Absent, and the ones kubectl reads are all there is. */
  kubeconfigs?: Omit<Kubeconfigs, 'report' | 'pathsFor'>;
  /**
   * Omit and the three kubectl-download routes answer 503. A service configured without this
   * cannot reach the network at all, which is what every release up to 0.1.0 shipped.
   */
  binaries?: BinaryDeps;
  helm?: HelmDeps;
  /** Omit and the two preferences routes answer 503: nothing is stored and nothing is read. */
  prefs?: PrefsDeps;
  /**
   * Where run history is kept (see `historyDir()`). Omit and nothing is recorded and the history
   * routes answer 503: there is deliberately no default, because any default would be a path
   * this module chose.
   */
  historyDir?: string;
  /**
   * Where the user's saved work is kept. Omit and the collection and environment routes answer
   * 503 — the same shape as `historyDir`, and for the same reason: a default here would be a
   * directory this module chose to write the user's files into.
   *
   * Two directories rather than one because they are shared differently. A collection is made to
   * be committed; an environment holds the values somebody pastes a token into. See
   * `collectionsDir()` and `environmentsDir()`.
   */
  workspace?: { collectionsDir: string; environmentsDir: string };
}

type Body = {
  /** The command text, with `{{variables}}` still in it. */
  text: string;
  vars: Record<string, string>;
  targetId?: string;
  approval?: string;
  timeoutMs?: number;
  /** The caller's own name for this run, so that it can stop it: `POST /v1/run/:id/cancel`. */
  runId?: string;
  /** What goes in on standard input. Only for a command that has `-f -`, and then not optional. */
  manifest?: string;
  /**
   * A stored environment to fill the `{{variables}}` from. Resolved HERE rather than by the
   * caller, for two reasons: the receipt then records which environment a run used, and the CLI
   * gets environments without a second copy of the merge. `vars` wins over it, so a value typed
   * in the request bar overrides the stored one.
   */
  environment?: string;
  /** Which saved request this run came from, recorded on the receipt. See `RunOrigin`. */
  origin?: RunOrigin;
  /**
   * The caller's own working directory, for resolving the relative file paths it wrote. Only a
   * caller that HAS one sends it; a browser has none, and the gate refuses a relative path rather
   * than resolving it against this service's directory, which is nobody's project.
   */
  cwd?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * What a command waiting for a confirmation is about to touch, sent with the 409 that asks.
 *
 * Worked out here, from the argv that will run, because the page has no parser: it used to print
 * the context's default namespace under every command, `delete pod web -n kube-system` included.
 */
type Where = {
  targetId: string;
  context: string;
  server: string;
  /** Empty only when `from` is `everywhere`. */
  namespaces: string[];
  /** Whether the command named it, the manifest did, or the context's default applies. */
  from: 'command' | 'context' | 'everywhere' | 'manifest';
  /** What a manifest would write. A namespace is where it lands if its kind has one at all. */
  objects?: { kind: string; name: string; namespace: string }[];
};

function whereOf(target: Target, scope: NamespaceScope, manifest?: string): Where {
  const at = { targetId: target.id, context: target.context, server: target.server };
  if (manifest !== undefined) {
    const otherwise = scope.kind === 'named' ? scope.name : target.namespace;
    const objects = objectsToSend(manifest).map((o) => ({ ...o, namespace: o.namespace || otherwise }));
    return { ...at, namespaces: [...new Set(objects.map((o) => o.namespace))], from: 'manifest', objects };
  }
  if (scope.kind === 'all') return { ...at, namespaces: [], from: 'everywhere' };
  if (scope.kind === 'named') return { ...at, namespaces: [scope.name], from: 'command' };
  return { ...at, namespaces: [target.namespace], from: 'context' };
}

/**
 * What a question says about where it is for. For a line with more than one kubectl that is the first
 * one that asks, and the line itself comes along as text: `argv` has marks in it that nobody can read.
 */
function asked(target: Target, argv: readonly string[], pipe: Pipeline | undefined, manifest?: string): { where: Where; act?: string; command?: string } {
  const asks = pipe?.steps.filter(isOurs).find((s) => weigh({ steps: [s] }, { plugins: [] }).decision !== 'allow');
  const step = asks ?? pipe?.steps.find(isOurs);
  const words = step?.argv ?? argv;
  const command = pipe && { command: pipelineText(pipe) };
  if (step !== undefined && isHelm(step)) {
    const { name } = readHelm(words);
    const alone = pipe!.steps.length === 1 && pipe!.output === undefined;
    const act = ['install', 'upgrade', 'rollback', 'uninstall'].includes(name) ? name : /^(?:get|status)/.test(name) ? 'look' : undefined;
    return { where: whereOf(target, helmNamespace(words)), ...(alone && act !== undefined && { act }), ...command };
  }
  const at = locateCommandName(words);
  const verb = at.kind === 'name' ? words[at.index] : undefined;
  // A line with a pipe can ask for more than what its kubectl does, so it gets the general question. So does a
  // read with a flag nobody knows or a file from the internet, because then showing is not all it does.
  const shows = (verb === 'get' || verb === 'describe') && unknownFlag(words, verb) === undefined && !filePathSites(words).some((s) => isRemotePath(s.value));
  const act = pipe !== undefined ? undefined : verb === 'delete' ? 'delete' : shows ? 'look' : undefined;
  return { where: whereOf(target, namespaceOf(words), manifest), ...(act && { act }), ...command };
}

/** `replace` without a version overwrites whatever is there by now, so an edit is not sent without one. */
function notOneLiveObject(text: string): string | undefined {
  const versions = versionsIn(text);
  if (versions.length !== 1) return 'this puts back the one object you opened. Take the other documents out';
  return versions[0] === '' ? 'the resourceVersion line under metadata is gone. It tells the cluster which version you changed: put it back, or open the object again' : undefined;
}

/** The refusal text, in one place so the route and its tests cannot disagree about it. */
export const CWD_REFUSAL =
  'cwd must be an absolute path that names one directory (on Windows, with a drive letter or a UNC share)';

/**
 * Whether a caller's working directory may be used as the base for resolving its relative file
 * paths.
 *
 * **`namesOneFile`, not `path.isAbsolute`** — the third instance of this repository's recurring
 * Windows trap, and the one the first two fixes missed because it is the BASE rather than the
 * value. `isRelativeFilePath` was already corrected to ask the right question of `-f deploy.yaml`;
 * the directory that value is resolved AGAINST was still only checked for being rooted. Measured:
 * `path.win32.isAbsolute('\project')` is true, and `path.win32.resolve('\project',
 * 'deploy.yaml')` is `\project\deploy.yaml` — **still drive-less**. kubectl then reads it
 * against ITS OWN current drive, which is a different file of the same name, and that is precisely
 * the outcome `isRelativeFilePath` exists to prevent.
 *
 * `platform` is a parameter for the same reason it is one on `isRelativeFilePath`: the Windows
 * branch has to be testable from a POSIX machine. Without it, a test of this through the route
 * passes on macOS whichever predicate is used — and the Windows CI leg skips the whole
 * `POST /v1/run` suite, so nothing anywhere would have caught a regression.
 */
export function isUsableCwd(
  cwd: unknown,
  platform: NodeJS.Platform = process.platform,
): cwd is string {
  return typeof cwd === 'string' && namesOneFile(cwd, platform);
}

const RUN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Validate the request body by hand: it arrives from a client and nothing here may be assumed. */
function readBody(raw: unknown): { body: Body } | { error: string } {
  if (!isRecord(raw)) return { error: 'the body must be a JSON object' };
  const { text, vars, targetId, approval, timeoutMs, cwd } = raw;
  if (typeof text !== 'string' || text.trim() === '') return { error: 'text must be a non-empty command string' };
  if (vars !== undefined && !isRecord(vars)) return { error: 'vars must be an object' };
  const entries = Object.entries(vars ?? {});
  if (entries.some(([, v]) => typeof v !== 'string')) return { error: 'every variable value must be a string' };
  if (targetId !== undefined && typeof targetId !== 'string') return { error: 'targetId must be a string' };
  if (approval !== undefined && typeof approval !== 'string') return { error: 'approval must be a string' };
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    return { error: 'timeoutMs must be a positive number of milliseconds' };
  }
  // Refused rather than ignored: a caller that sends a directory this service cannot read as one
  // means its paths to be resolved, and resolving them against the wrong base is the failure this
  // whole seam exists to prevent. See `isUsableCwd` for why the predicate is what it is.
  if (cwd !== undefined && !isUsableCwd(cwd)) return { error: CWD_REFUSAL };
  const { environment, origin, runId, manifest } = raw;
  if (manifest !== undefined && typeof manifest !== 'string') return { error: 'the manifest must be a string' };
  const no = manifest === undefined ? undefined : tooLarge(manifest, 'sent');
  if (no !== undefined) return { error: no };
  if (runId !== undefined && (typeof runId !== 'string' || !RUN_ID.test(runId))) {
    return { error: 'runId must be a UUID' };
  }
  // The id names a FILE, so it is checked against the one predicate that decides that question.
  if (environment !== undefined && (typeof environment !== 'string' || !isWorkspaceId(environment))) {
    return { error: 'environment must be the id of a stored environment' };
  }
  const read = readOrigin(origin);
  if ('error' in read) return { error: read.error };
  return {
    body: {
      text,
      vars: Object.fromEntries(entries) as Record<string, string>,
      ...(targetId !== undefined && { targetId }),
      ...(approval !== undefined && { approval }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(cwd !== undefined && { cwd }),
      ...(environment !== undefined && { environment }),
      ...(runId !== undefined && { runId }),
      ...(manifest !== undefined && { manifest }),
      ...(read.value !== undefined && { origin: read.value }),
    },
  };
}

/**
 * Where a run came from, as a caller states it.
 *
 * `collectionId` names a file and is held to `isWorkspaceId`; `requestId` is a key inside one and
 * is held to `isItemId`, which is looser because an ingest id is `apiVersion/kind/namespace/name`.
 * Both are refused rather than dropped: a caller that asked for its run to be findable and was
 * silently given a run that is not would have nothing to show for it.
 */
function readOrigin(raw: unknown): { value?: RunOrigin } | { error: string } {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { error: 'origin must be an object naming a collection and a request' };
  const { collectionId, requestId, assistant } = raw;
  if (assistant !== undefined && assistant !== true) return { error: 'origin.assistant is true or left out' };
  const by: Pick<RunOrigin, 'assistant'> = assistant === true ? { assistant } : {};
  if (assistant && collectionId === undefined && requestId === undefined) return { value: by };
  if (typeof collectionId !== 'string' || !isWorkspaceId(collectionId)) {
    return { error: 'origin.collectionId must be the id of a stored collection' };
  }
  if (!isItemId(requestId)) return { error: 'origin.requestId must be the id of an item in it' };
  return { value: { collectionId, requestId, ...by } };
}

/* -------------------------------------------------------------------------- the served page */

const publicDir = resolvePublicDir(import.meta.url);
const pageFile = (name: string): string => fs.readFileSync(path.join(publicDir, name), 'utf8');

/**
 * The page's own files, as an allowlist rather than a directory walk: no URL ever becomes part of
 * a filesystem path, so there is no traversal to get wrong. Read per request on purpose — the
 * point of a page with no build step is that editing it and reloading is the whole edit cycle.
 */
const PAGE: ReadonlyMap<string, { file: string; type: string }> = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  // Its code. The names are what is in that folder when the engine starts, not what a URL asks for.
  ...fs.readdirSync(path.join(publicDir, 'page')).map((name) =>
    [`/page/${name}`, { file: `page/${name}`, type: 'text/javascript; charset=utf-8' }] as const),
  /*
   * Monaco, made out of `node_modules` by `packages/engine/scripts/vendor-monaco.mjs` and served
   * like the rest of the page: behind the bearer, as two literal entries in this allowlist, with no
   * URL ever becoming part of a path. It is two files because a part it fetched later would come
   * without a bearer and be answered 401 -- see that script's header.
   *
   * ABSENT in a tree where the vendor step has not run, which is a state the page is told about
   * rather than one it discovers as a blank pane: `GET /vendor/monaco/monaco.js` then answers 503
   * with a reason naming the command to run.
   */
  ['/vendor/monaco/monaco.css', { file: 'vendor/monaco/monaco.css', type: 'text/css; charset=utf-8' }],
  ['/vendor/monaco/monaco.js', { file: 'vendor/monaco/monaco.js', type: 'text/javascript; charset=utf-8' }],
  // The terminal, made the same way by `scripts/vendor-xterm.mjs`.
  ['/vendor/xterm/xterm.css', { file: 'vendor/xterm/xterm.css', type: 'text/css; charset=utf-8' }],
  ['/vendor/xterm/xterm.js', { file: 'vendor/xterm/xterm.js', type: 'text/javascript; charset=utf-8' }],
]);

/**
 * Headers for every byte of the page. The page fetches its own CSS and JS as text, because a
 * browser cannot put a bearer on a `<link>`, a `<script src>` or an import. It inserts the CSS as
 * an inline element and hands each JS file to the browser as a blob, so `'unsafe-inline'` and
 * `blob:` are not avoidable here. A blob is made by a script that already runs in this page, so
 * that opens no door the first one had closed. What the policy still buys is the
 * part that matters for a workbench that renders command output: with `default-src 'none'` and
 * `connect-src 'self'`, nothing the page displays can fetch, frame or beacon to another origin.
 *
 * `font-src data:` is for Monaco's codicon font, which its stylesheet inlines as a `data:` URL.
 * Without it the font falls through to `default-src 'none'` and is refused -- measured, in those
 * words: "'font-src' was not explicitly set, so 'default-src' is used as a fallback. The action
 * has been blocked." A `data:` font is bytes out of a file this app already serves over this same
 * connection; it reaches no origin, which is the property the rest of this policy exists to keep.
 * Workers are refused by name, because without it `script-src blob:` would let them in: see
 * `packages/engine/scripts/vendor-monaco.mjs`.
 */
const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline' blob:; worker-src 'none'; " +
    "style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; " +
    "form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/* ------------------------------------------------------------ the structured/literal binding */

/** What the page is told about one command text. Everything here comes from `command.ts`. */
type CommandView = {
  /** The text analysed: echoed for `text`, the canonical rendering for `structured`. */
  text: string;
  parsed: Parsed;
  /** `{{names}}` the text still contains, in order. */
  variables: string[];
  /** The frozen argv (`kubectl` dropped), or null with `freezeError` when the text is not one. */
  argv: string[] | null;
  freezeError?: string;
  /** Where `locateVerb` puts the verb: the word a reader of the argv would call the verb. */
  verb:
    | { kind: 'verb'; index: number; word: string }
    | { kind: 'ambiguous'; candidates: string[] }
    | { kind: 'none' };
  /**
   * Where `locateCommandName` puts the word cobra actually dispatches on, which is not always the
   * one above — and the one the gate classifies. A page that showed only the first is a page that
   * can disagree with what runs.
   */
  dispatched: { kind: 'name'; index: number; word: string } | { kind: 'none' };
  /**
   * Whether this text's output arrives over time, so it runs at `POST /v1/stream` rather than at
   * `POST /v1/run`.
   *
   * Answered HERE so the page does not answer it: a page looking for an `-f` of its own would have
   * a second rule for what streams, and `-f` is a filename on one verb and a boolean on another.
   * `streamsOutput` is the one answer, and both routes read it.
   */
  streams: boolean;
  /** The pipes and redirects after the first kubectl, which is what `parsed` is about. */
  rest?: string;
  /** Whether it reads a manifest from standard input, which has to come with it then. */
  manifest: boolean;
  /** Whether somebody has to stop it. Such a command has no place in a collection that is run from top to bottom. */
  endless: boolean;
  /** Whether it wants a terminal with somebody at it, so the page has to bring one: see `asksForTerminal`. */
  terminal: boolean;
  /** What the command is still missing, in words, when that can be told: see `stillNeeds`. */
  needs?: string;
};

/** A receipt with what its stdout is, worked out from the argv rather than stored beside it. */
function shaped<T extends { argv: string[]; pipe?: { name: string }[] }>(receipt: T): T & { shape?: OutputShape } {
  const names = receipt.pipe?.map((p) => p.name) ?? ['kubectl'];
  // The words are those of the first kubectl, and of Helm only when there is none.
  const first = names[0] !== 'helm' ? outputShape(receipt.argv) : names.includes('kubectl') ? undefined : helmShape(receipt.argv);
  const shape = receipt.pipe === undefined ? first : pipelineShape({ steps: receipt.pipe }, first);
  return shape === undefined ? receipt : { ...receipt, shape };
}

/** `as` is what somebody typed; it is read with `kubectl` in front and shown back as it was. */
function viewOf(as: string): CommandView {
  const text = withKubectl(as);
  let parsed = parseCommand(text);
  let rest = '';
  let others: string[][] = [];
  let fed = false;
  /** The command, when that is one of Helm: `get values`. */
  let helm: string | undefined;
  let argv: string[] | null = null;
  let variables: string[] = [];
  let freezeError: string | undefined;
  try {
    const line = splitLine(text);
    if (line === undefined) argv = freeze(text);
    else {
      // The fields are about the first kubectl or helm. What comes after it stays on the line as it is.
      const ours = line.parts.map((p) => p.text).filter((t) => /^(?:kubectl|helm)(?:\s|$)/.test(t));
      if (ours.length === 0) throw new ParseError('there is no kubectl or helm in this line');
      const isHelmText = (t: string): boolean => t.startsWith('helm');
      if (isHelmText(ours[0]!)) {
        const typed = wordsIn(ours[0]!).slice(1);
        helm = readHelm(typed).name;
        argv = typed;
      } else argv = freeze(ours[0]!);
      others = ours.slice(1).filter((t) => !isHelmText(t)).map(freeze);
      const leads = ours[0] === line.parts[0]!.text;
      parsed = leads ? parseCommand(ours[0]!) : { kind: 'unstructured', reason: 'it does not start with kubectl' };
      if (leads) rest = line.rest;
      fed = !leads || line.input !== undefined;
    }
    // Inside the same try as `freeze`: `findVariables` scans the text too, so unbalanced quoting
    // throws out of it as well. A half-typed quote is the normal state of a line being typed, and
    // it must answer "not a command line yet", not 500.
    variables = findVariables(text);
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    freezeError = e.message;
  }
  const words = argv ?? [];
  if (helm !== undefined) {
    const needs = helmNeeds(words);
    const word = `helm ${helm}`;
    return {
      text: as, parsed, variables, argv: words, verb: { kind: 'verb', index: 0, word }, dispatched: { kind: 'name', index: 0, word },
      streams: others.some(streamsOutput), manifest: !fed && readsValues(words), endless: others.some(runsUntilStopped), terminal: false,
      ...(rest !== '' && { rest }), ...(needs !== undefined && { needs }),
    };
  }
  // The command NAME is resolved first and the verb position is then read with that command's own
  // flag arity, which is the arity kubectl parses these words with. This is the pattern the gate
  // uses (see `strandedPositional`), so the page agrees with the classifier rather than with a
  // simpler rule: `logs -f web-1` needs `-f` read as `logs`'s boolean, and
  // `--force events delete --all` needs it read as `delete`'s, because that is what runs.
  const name = locateCommandName(words);
  const located = name.kind === 'name' ? locateVerb(words, words[name.index]) : locateVerb(words);
  const needs = stillNeeds(words);
  return {
    text: as,
    parsed,
    variables,
    argv,
    ...(freezeError !== undefined && { freezeError }),
    verb:
      located.kind === 'verb'
        ? { kind: 'verb', index: located.index, word: words[located.index]! }
        : located.kind === 'ambiguous'
          ? { kind: 'ambiguous', candidates: located.candidates.map((i) => words[i]!) }
          : { kind: 'none' },
    dispatched:
      name.kind === 'name'
        ? { kind: 'name', index: name.index, word: words[name.index]! }
        : { kind: 'none' },
    streams: [words, ...others].some(streamsOutput),
    manifest: !fed && readsManifest(words),
    endless: [words, ...others].some(runsUntilStopped),
    terminal: rest === '' && !fed && asksForTerminal(words),
    ...(rest !== '' && { rest }),
    ...(needs !== undefined && { needs }),
  };
}

const isString = (v: unknown): v is string => typeof v === 'string';

/** Validate a `Structured` arriving from a client. Field by field: nothing here may be assumed. */
function readStructured(raw: unknown): { value: Structured } | { error: string } {
  if (!isRecord(raw)) return { error: 'structured must be an object' };
  const { verb, kind, name, namespace, flags } = raw;
  if (!isString(verb)) return { error: 'structured.verb must be a string' };
  for (const [k, v] of [['kind', kind], ['name', name], ['namespace', namespace]] as const) {
    if (v !== undefined && !isString(v)) return { error: `structured.${k} must be a string` };
  }
  const list: Flag[] = [];
  if (flags !== undefined) {
    if (!Array.isArray(flags)) return { error: 'structured.flags must be an array' };
    for (const f of flags) {
      if (!isRecord(f) || !isString(f.name)) return { error: 'every flag needs a name' };
      if (f.value !== undefined && !isString(f.value)) return { error: 'a flag value must be a string' };
      if (typeof f.enabled !== 'boolean') return { error: 'every flag needs an enabled boolean' };
      list.push({ name: f.name, ...(f.value !== undefined && { value: f.value }), enabled: f.enabled });
    }
  }
  return {
    value: {
      verb,
      ...(kind !== undefined && { kind: kind as string }),
      ...(name !== undefined && { name: name as string }),
      ...(namespace !== undefined && { namespace: namespace as string }),
      flags: list,
    },
  };
}

export function createService(opts: ServiceOptions): FastifyInstance {
  const token = fs.readFileSync(opts.tokenPath, 'utf8').trim();
  /*
   * `forceCloseConnections: true`, because the default does not close this service.
   *
   * Measured on fastify 5.12.9: with the default (`'idle'`), ONE request that the client aborted
   * while it was in flight makes `close()` hang forever -- an ordinary slow route, no streaming
   * anywhere. `server.closeIdleConnections()` does not reach the socket, and `close()` waits for a
   * connection that is already destroyed. A browser reload abandons whatever the page had in
   * flight, so this is not a rare state.
   *
   * What that cost us: `main.ts` turns SIGTERM into `svc.close().then(() => process.exit(0))`, and
   * Electron's `before-quit` SIGTERMs the engine -- so closing the window could leave the engine
   * running, holding cluster access, with nothing in the UI to see it or stop it. With streaming
   * it is worse, because a stream IS an in-flight request.
   *
   * The cost of `true` is that a request still in flight when the service is told to stop is cut
   * off. That is the right trade for a shutdown: the alternative is not shutting down. Long-lived
   * responses are ended properly first, by the `preClose` hook below, which runs before this.
   */
  const app = Fastify({ forceCloseConnections: true });
  /** Who is signing in to a cluster right now, with the program its kubeconfig names. */
  const signIns = createSignIns();

  // Read from the listening server so that listening on port 0 works.
  const boundPort = (): number => {
    const addr = app.server.address();
    return addr !== null && typeof addr === 'object' ? addr.port : -1;
  };

  /**
   * The path of an origin-form request target, with the query and any fragment dropped. Not
   * decoded: this is only ever compared against a literal, and decoding would make `/%2F` equal.
   */
  const pathOf = (url: string | undefined): string => (url ?? '').split(/[?#]/)[0]!;

  app.addHook('onRequest', async (req, reply) => {
    if (!bearerMatches(req.headers.authorization, token)) {
      /**
       * The ONE response in this service that a request without the bearer is answered with in
       * something other than JSON — and it is still a 401, and it is still not the page.
       *
       * A browser cannot put a header on a top-level navigation, and the fragment that carries
       * the token is by definition never sent to a server; so the first `GET /` of a launch
       * always arrives with no bearer. The body here is the authentication challenge: it holds
       * no markup of the app, no cluster name, no binary, nothing but the few lines that read
       * `#token=` out of the address bar and ask for `/` again with `Authorization: Bearer`.
       * The app itself — its markup, its CSS, its JS — is served only to that second request.
       *
       * Host is checked before the HTML body is chosen (the status would be 401 either way), so
       * a rebound name gets the same JSON as every other unauthenticated request.
       *
       * The PATH is compared, not the whole request target. `req.url` carries the query string,
       * so an exact match on `/` answered `/?r=2#token=…` — the shape of a bookmarked or reloaded
       * launch URL — with the JSON 401 and no way to go on, which is a first-run dead end for
       * anyone who keeps the link. Only `/` itself gets the challenge; `/anything` does not.
       */
      if (req.method === 'GET' && pathOf(req.url) === '/' && isAllowedHost(req.headers.host, boundPort())) {
        return reply.code(401).headers(PAGE_HEADERS).type('text/html; charset=utf-8')
          .send(pageFile('bootstrap.html'));
      }
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!isAllowedHost(req.headers.host, boundPort())) {
      return reply.code(403).send({ error: 'forbidden host' });
    }
    if (!isAllowedOrigin(req.headers.origin, boundPort())) {
      return reply.code(403).send({ error: 'forbidden origin' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  // The page. Behind the same hook as everything else: see the comment in it.
  for (const [url, { file, type }] of PAGE) {
    app.get(url, async (_req, reply) => {
      try {
        return reply.headers(PAGE_HEADERS).type(type).send(pageFile(file));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        // Only the vendored files can be missing from a working tree, and a 503 with the command
        // to run is a better answer than a blank editor pane that nobody can explain.
        return reply.code(503).send({
          error: 'not-vendored',
          reason: `${file} is not in this build; run \`npm run build\` to produce it`,
        });
      }
    });
  }

  /**
   * What the kubeconfig offers: context names, namespaces and server URLs, and NOTHING a
   * credential could be reconstructed from — no `users` block, no exec command, no args, no env.
   *
   * `credentialPlugins` is projected OUT here rather than passed through. `readTargets` now
   * reports the exec command each context needs, because consent cannot be asked for without it,
   * but the target tree is not where that belongs: it is read on every page load and by anything
   * listing targets, and it had the property that no part of the `users` block reached it. That
   * property is kept, and the one field consent needs is served by `GET /v1/plugins` instead,
   * which exists for that purpose and says what granting means.
   */
  app.get('/v1/targets', async (_req, reply) => {
    const view = opts.view;
    if (view === undefined) return reply.code(503).send({ error: 'views-not-configured' });
    const { credentialPlugins: _omitted, ...rest } = await view.targets();
    return reply.code(200).send({ ...rest, names: namesIn(rest) });
  });

  /** What the page calls each cluster. The ids are for the app itself. */
  const namesIn = ({ targets, files }: Pick<TargetsReport, 'targets' | 'files'>): Record<string, string> =>
    displayNames(targets.map(({ id, context }) => ({ id, context, ...(files?.[id] !== undefined && { file: files[id] }) })));

  /** What granting a sign-in program means, about the clusters by those names. */
  const consentTo = async (statuses: readonly PluginStatus[]): Promise<string[][]> => {
    const names = opts.view === undefined ? {} : namesIn(await opts.view.targets());
    return statuses.map((p) => grantConsent({ ...p, contexts: p.contexts.map((id) => names[id] ?? id) }));
  };

  /** The kubeconfig files: which are read, and adding one or taking it out. Paths only, never what is in them. */
  app.get('/v1/kubeconfigs', async (_req, reply) => (opts.kubeconfigs === undefined
    ? reply.code(503).send({ error: 'kubeconfigs-not-configured' })
    : reply.code(200).send(await opts.kubeconfigs.list())));

  const answerAdded = (reply: FastifyReply, got: Added | { cancelled: true }): FastifyReply => ('refused' in got
    ? reply.code(400).send({ error: 'bad-kubeconfig', reason: got.refused }) : reply.code(200).send(got));
  const fileIn = (body: unknown): string | undefined => (isRecord(body) && typeof body.file === 'string' ? body.file : undefined);

  app.post('/v1/kubeconfigs', async (req, reply) => {
    if (opts.kubeconfigs === undefined) return reply.code(503).send({ error: 'kubeconfigs-not-configured' });
    const file = fileIn(req.body);
    if (file === undefined) return reply.code(400).send({ error: 'bad-request', reason: 'file must be a string' });
    return answerAdded(reply, await opts.kubeconfigs.add(file));
  });

  app.post('/v1/kubeconfigs/remove', async (req, reply) => {
    if (opts.kubeconfigs === undefined) return reply.code(503).send({ error: 'kubeconfigs-not-configured' });
    const file = fileIn(req.body);
    if (file === undefined) return reply.code(400).send({ error: 'bad-request', reason: 'file must be a string' });
    return await opts.kubeconfigs.remove(file)
      ? reply.code(200).send({ removed: file })
      : reply.code(404).send({ error: 'unknown-kubeconfig', reason: 'that file is not one you added' });
  });

  /** Opens the system's own dialog, so it answers when somebody has chosen, or has not. */
  app.post('/v1/kubeconfigs/choose', async (_req, reply) => {
    const choose = opts.kubeconfigs?.choose;
    if (choose === undefined) return reply.code(503).send({ error: 'no-dialog', reason: 'only the desktop app can open a dialog' });
    return answerAdded(reply, await choose());
  });

  /**
   * The credential plugins this kubeconfig needs, what each one resolves to, whether it is
   * granted, and -- for each -- exactly what granting it would mean. This is the one route that
   * serves a field from the kubeconfig's `users` block, and it exists because consent cannot be
   * asked for without naming the binary being consented to.
   */
  app.get('/v1/plugins', async (_req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const report = await plugins.report();
    const consent = await consentTo(report.plugins);
    return reply.code(200).send({
      ...report,
      // The policy a target with no granted plugin gets, named so a client never has to infer it.
      policy: 'DenyAll',
      plugins: report.plugins.map((p, i) => ({ ...p, consent: consent[i] })),
    });
  });

  /**
   * Grant one credential plugin. The body names it as the report showed it; the absolute path
   * written into the allowlist is derived here from the kubeconfig and this app's own PATH.
   *
   * There is no confirmation step on the wire. The bearer token IS the authorisation -- it is the
   * same token an approval is keyed by -- and a dialog in the engine could not tell a person from
   * a script anyway. Asking a human is the client's job: see `kubectlman plugins grant`, which
   * refuses without a terminal unless --yes is given.
   */
  app.post('/v1/plugins/grant', async (req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const raw = req.body;
    const command = isRecord(raw) ? raw.command : undefined;
    if (typeof command !== 'string' || command === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'command must be a non-empty string' });
    }
    const report = await plugins.report();
    const wanted = resolveGrantRequest(command, report);
    if ('refused' in wanted) {
      return reply.code(wanted.refused === 'unknown' ? 404 : 409).send({
        error: wanted.refused === 'unknown' ? 'unknown-plugin' : 'unresolvable-plugin',
        reason: wanted.refused === 'unknown'
          ? 'no context in your kubeconfig needs that credential plugin, so there is nothing to grant'
          : 'that command could not be resolved to a file on this machine, so there is nothing to grant',
      });
    }
    await plugins.grant(wanted.command);
    return reply.code(200).send({ granted: wanted.command, consent: (await consentTo([wanted.status]))[0] });
  });

  /** Revoke one grant, by the absolute path it was granted as. */
  app.post('/v1/plugins/revoke', async (req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const raw = req.body;
    const command = isRecord(raw) ? raw.command : undefined;
    if (typeof command !== 'string' || command === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'command must be a non-empty string' });
    }
    // Unlike granting, this takes the caller's string as given: a grant whose context has left the
    // kubeconfig must still be revocable, and removing something is the safe direction.
    return reply.code(200).send({ revoked: await plugins.revoke(command) });
  });

  /** Which kubectl binaries were found, with the version each one reported. */
  app.get('/v1/binaries', async (_req, reply) => {
    const view = opts.view;
    if (view === undefined) return reply.code(503).send({ error: 'views-not-configured' });
    return reply.code(200).send(await view.binaries());
  });

  /* ------------------------------------------------------- downloading a kubectl */

  /**
   * What this app will offer to install, and — stated in the same answer — **exactly what it
   * verifies**, because this is the route a client builds an install button from.
   *
   * `verification` is not decoration. Signature verification is blocked upstream (see
   * `sigstore-limitation.test.ts`), so an installed binary is checked against a checksum served
   * from the same origin as the binary: that detects corruption and truncation, and does not
   * detect a compromised origin. A UI that renders this verbatim cannot accidentally claim more.
   */
  app.get('/v1/releases', async (_req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    try {
      return reply.code(200).send({
        ...(await binaries.releases()),
        verification: {
          digest: 'sha256 published beside the binary on dl.k8s.io',
          signature: 'unavailable',
          summary:
            'Downloads are checked against the SHA-256 published beside them. That checksum comes'
            + ' from the same origin as the binary, so it detects a corrupted or truncated'
            + ' download and does not detect a compromised origin. Signature verification is not'
            + ' performed: Kubernetes publishes detached cosign artifacts with no Rekor bundle,'
            + ' which the sigstore library cannot verify safely.',
        },
      });
    } catch (e) {
      // A network failure is not a server fault; say which host could not be reached, not a stack.
      return reply.code(502).send({ error: 'release-list-unavailable', reason: (e as Error).message });
    }
  });

  app.get('/v1/version', async (_req, reply) => (opts.app === undefined
    ? reply.code(503).send({ error: 'version-not-configured' })
    : reply.code(200).send({ version: opts.app.version })));

  /** How to add this to an assistant, ready to paste. */
  app.get('/v1/assistant', async (_req, reply) => (opts.assistant === undefined
    ? reply.code(503).send({ error: 'assistant-not-configured' })
    : reply.code(200).send(connection(opts.assistant))));

  app.get('/v1/test-kinds', async (_req, reply) => reply.code(200).send(TEST_KINDS));

  /** A POST because it leaves the machine: nothing that only reads the service sets it off. */
  app.post('/v1/update', async (_req, reply) => {
    if (opts.app === undefined) return reply.code(503).send({ error: 'version-not-configured' });
    try {
      return reply.code(200).send(await opts.app.check());
    } catch (e) {
      return reply.code(502).send({ error: 'update-check-failed', reason: (e as Error).message });
    }
  });

  app.get('/v1/update', async (_req, reply) => (opts.app === undefined
    ? reply.code(503).send({ error: 'version-not-configured' })
    : reply.code(200).send(opts.app.status())));

  /*
   * Neither takes anything from the request: what is downloaded is what the last check found, and
   * what is opened is that same file. So no caller can name an address, a version or a path here.
   */
  app.post('/v1/update/download', async (_req, reply) => {
    if (opts.app === undefined) return reply.code(503).send({ error: 'version-not-configured' });
    try {
      opts.app.download();
    } catch (e) {
      return reply.code(409).send({ error: 'nothing-to-download', reason: (e as Error).message });
    }
    return reply.code(202).send(opts.app.status());
  });

  app.post('/v1/update/open', async (_req, reply) => {
    if (opts.app === undefined) return reply.code(503).send({ error: 'version-not-configured' });
    try {
      await opts.app.open();
    } catch (e) {
      return reply.code(409).send({ error: 'update-not-opened', reason: (e as Error).message });
    }
    return reply.code(200).send(opts.app.status());
  });

  /**
   * Install one kubectl release. **The only route in this service that writes an executable to
   * disk**, so it is explicit by construction: a POST
   * naming a version, never a side effect of listing or selecting.
   *
   * `latest` resolves to the `stable.txt` channel and the resolved version is echoed back, so a
   * client never has to guess what it got. It is NOT `latest.txt`, which tracks pre-releases —
   * measured at `v1.39.0-alpha.0`, which `installRelease`'s own allowlist would then refuse.
   *
   * A failure installs nothing: `installRelease` stages into a private temp directory inside the
   * cache and atomically renames, and removes the staging directory on every path out.
   */
  app.post('/v1/binaries/install', async (req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    const raw = req.body;
    const asked = isRecord(raw) ? raw.version : undefined;
    if (typeof asked !== 'string' || asked === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'version must be a non-empty string' });
    }
    let version = asked;
    if (asked === 'latest' || asked === 'stable') {
      try {
        version = (await binaries.releases()).stable;
      } catch (e) {
        return reply.code(502).send({ error: 'release-list-unavailable', reason: (e as Error).message });
      }
    }
    if (!/^v\d+\.\d+\.\d+$/.test(version)) {
      return reply.code(400).send({
        error: 'bad-version',
        reason: `'${asked}' is not a kubectl release version: give vMAJOR.MINOR.PATCH, or 'latest'`,
      });
    }
    let binary: Binary;
    try {
      binary = await binaries.install(version);
    } catch (e) {
      // 502, not 500: what failed is the download or its verification, not this service.
      return reply.code(502).send({ error: 'install-failed', version, reason: (e as Error).message });
    }
    // The same words the receipt will use for this binary, from the same function. See
    // `provenanceOf`: one answer to "what is known about these bytes", not two.
    return reply.code(200).send({ installed: binary, requested: asked, provenance: provenanceOf(binary) });
  });

  /**
   * Remove one installed release. Takes the version, never a path: the cache directory is this
   * service's own and a caller has no business naming a file inside it.
   */
  app.post('/v1/binaries/remove', async (req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    const raw = req.body;
    const version = isRecord(raw) ? raw.version : undefined;
    if (typeof version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(version)) {
      return reply.code(400).send({ error: 'bad-version', reason: 'version must be vMAJOR.MINOR.PATCH' });
    }
    try {
      return reply.code(200).send({ removed: await binaries.remove(version), version });
    } catch (e) {
      return reply.code(409).send({ error: 'remove-failed', version, reason: (e as Error).message });
    }
  });

  /* ------------------------------------------------------------------ helm */

  const helmAnswer = (b: Binary | undefined) => ({ installed: b === undefined ? null : { version: b.version, path: b.path, signature: b.signature } });
  const helmRoute = (act: (helm: HelmDeps) => Promise<Binary | undefined>) => async (_req: FastifyRequest, reply: FastifyReply) => {
    if (opts.helm === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    try {
      return await reply.code(200).send(helmAnswer(await act(opts.helm)));
    } catch (e) {
      return reply.code(502).send({ error: 'install-failed', reason: (e as Error).message });
    }
  };
  /** Which Helm is here. It says nothing about a newer one, because it goes nowhere to look. */
  app.get('/v1/helm', helmRoute((helm) => helm.installed()));
  /** Download the newest, whether or not there is one already. */
  app.post('/v1/helm/install', helmRoute((helm) => helm.install()));
  app.post('/v1/helm/remove', helmRoute(async (helm) => { await helm.remove(); return undefined; }));

  /* ------------------------------------------------------------------ preferences */

  /**
   * The stored preferences, plus the derived `ingestLimitEffective` the page reads back. Holds no
   * credential; it is served to the page like the rest.
   */
  app.get('/v1/prefs', async (_req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    const stored = await prefs.read();
    return reply.code(200).send({ ...stored, ingestLimitEffective: effectiveIngestLimit(stored) });
  });

  /**
   * Replace the preferences. A whole document, validated field by field by `parsePrefs` — so a
   * client that sends an unknown field, a theme this app does not offer, a `keep` outside the
   * store's range or a malformed per-target choice gets a document with those parts dropped
   * rather than a 400, and the answer is **what was actually stored**. A client that cares can
   * compare; one that does not cannot drift from the file.
   *
   * PUT rather than PATCH deliberately: a per-target choice can be REMOVED (back to `latest`),
   * and a merge semantics would make deletion unexpressible without a sentinel.
   *
   * The answer carries the derived `ingestLimitEffective` on the same terms as GET, because the
   * page stores this response into its prefs state. `parsePrefs` strips a derived key a client
   * sends, so it never lands in the file.
   */
  app.put('/v1/prefs', async (req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    if (!isRecord(req.body)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    }
    const stored = parsePrefs(req.body);
    await prefs.write(stored);
    return reply.code(200).send({ ...stored, ingestLimitEffective: effectiveIngestLimit(stored) });
  });

  /**
   * Whether this target's kubectl is within kubectl's supported skew of its server.
   *
   * The server version is learned by **running `kubectl version -o json` through the ordinary run
   * pipeline** — the gate, the capture proxy, the managed kuberc and redaction all apply, and
   * `version` is already on the read allowlist. That is the design's own rule: kubectl is the only
   * interface to a cluster, and this route does not get an exception from it.
   *
   * It **warns and offers; it never installs**. `verdict.fix` names a minor; acting on it is a
   * separate, explicit POST to the install route.
   *
   *   200 a verdict, or `verdict: null` when the server version could not be read
   *   503 there is no kubectl to ask with, or runs are not configured
   *
   * It takes no body. A client must therefore send **no** `Content-Type: application/json`, or
   * send `{}`: Fastify refuses an empty body against that content type in its own parser, before
   * any handler runs, and the 400 it produces mentions neither this route nor the real problem.
   * The page's `api()` only sets the header when there is a body, so it is already correct.
   */
  app.post('/v1/targets/:id/skew', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const id = (req.params as { id: string }).id;
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) return reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });

    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }
    const argv = ['version', '-o', 'json'];
    let receipt: Receipt;
    try {
      receipt = await (deps.run ?? runCommand)({
        ...await sessionRequest(deps, target, selection.binary),
        argv,
        selection,
        secret: token,
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs: Math.min(SKEW_TIMEOUT_MS, deps.timeoutMs),
        command: 'kubectl version -o json',
      });
    } catch (e) {
      if (e instanceof RefusedError) return reply.code(403).send({ error: e.kind, reason: e.reason });
      throw e;
    }
    /*
     * `display.stdout` and not `stdout`: the retained copy has been through the document
     * reducers, and what is parsed here must be the bytes kubectl wrote. This never leaves the
     * engine -- only the two version strings and a verdict built from them do -- and `version -o
     * json` carries no credential: it is the client's build info and the server's build info.
     */
    const server = serverGitVersion(receipt.display.stdout);
    const verdict = server === undefined ? undefined : checkSkew(selection.binary.version, server);
    return reply.code(200).send({
      targetId: id,
      client: selection.binary.version,
      binary: selection.binary.path,
      selection,
      verdict: verdict ?? null,
      ...(server === undefined && {
        reason: receipt.exitCode === 0
          ? 'kubectl answered, but its output carried no server version: the cluster may be unreachable'
          : `kubectl exited ${String(receipt.exitCode)} without reaching the server`,
      }),
      exitCode: receipt.exitCode,
      calls: receipt.calls.length,
    });
  });

  /* ------------------------------------------------------------------ capability discovery */

  /**
   * What one pass learned, per (target, namespace). In memory and in this closure: it is derived
   * from the cluster, it holds nothing a restart would need, and writing it to disk would create
   * a second place a stale catalogue could come from.
   */
  const capabilityCache = new Map<string, CapabilitySnapshot>();
  const capabilityKey = (targetId: string, namespace: string): string => `${targetId}\u0000${namespace}`;
  /** Keyed by target and group-version, because a group-version's schema is namespace-independent. */
  const subresourceCache = new Map<string, SubresourceEntry>();

  /**
   * The `/openapi/v3` index for one target: which group-versions it serves, and the hash each
   * document carries. Its own TTL, because the index is what REVEALS a new hash — a schema set
   * keyed by hash can never go stale, but the index that names the hash can.
   */
  const schemaIndexCache = new Map<string, { index: Map<string, SchemaDocumentRef>; binary: string; fetchedAt: number }>();
  /**
   * One group-version's parsed schemas, keyed by target, group-version AND the server's own hash.
   *
   * No TTL and none needed: the hash changes when the schema changes, including when a CRD is
   * installed or upgraded while the app is open, so a changed schema is a different key rather
   * than a stale entry. Invalidation is Kubernetes' problem, which is the point of using its key.
   */
  const schemaSetCache = new Map<string, SchemaSet>();
  /**
   * How many parsed schema sets are held at once. `api/v1` is 251 schemas from a 1.5 MB document,
   * and a session that wandered across a CRD-heavy cluster would otherwise accumulate every
   * group-version it had ever looked at. Oldest out first.
   */
  const MAX_SCHEMA_SETS = 24;

  /**
   * Object names per (target, namespace, type), for the live tier of completion.
   *
   * This is the answer to the cost the live tier was called off for. A completion that lists
   * cluster objects was going to be "a cluster read per keystroke"; it is one read per
   * (target, namespace, type) per 30 seconds, and the reads happen when Monaco asks for
   * completions rather than when a key goes down. Keyed with the same `targetId\u0000…` prefix as
   * every other cache here, so `invalidateCapabilities` drops it along with the rest.
   */
  const liveValueCache = new Map<string, { names: string[]; binary: string; fetchedAt: number }>();
  /** How many of those lists are held at once, oldest out first. */
  const MAX_LIVE_LISTS = 64;

  /**
   * Drop every cached answer for one target.
   *
   * The third of the three freshness mechanisms, and the only one that can react to the cluster
   * CHANGING rather than to time passing. A TTL cannot see a CRD being installed or a RoleBinding
   * being bound; this service can, because every command that does either goes through it.
   *
   * Coarse on purpose: any command the gate did not classify as a plain read invalidates the whole
   * target. Working out which writes could alter a catalogue would be a second model of what
   * commands do, and the only cost of being coarse is one extra discovery pass — measured at four
   * HTTP requests. Invalidation can only ever DROP an answer, so nothing here can widen anything.
   */
  const invalidateCapabilities = (targetId: string): void => {
    // The schema caches go with them. A CRD applied while the app is open changes a schema
    // document exactly as surely as it changes the catalogue, and the index is what names the
    // hash the schema set is keyed by -- so dropping the index is what lets a new hash be seen.
    for (const cache of [capabilityCache, subresourceCache, schemaIndexCache, schemaSetCache, liveValueCache]) {
      for (const key of cache.keys()) {
        if (key.startsWith(`${targetId}\u0000`)) cache.delete(key);
      }
    }
  };

  /**
   * Whether a cached answer is still this target's answer.
   *
   * Two conditions, and the second is the one that is easy to forget: a different kubectl can
   * report a different catalogue, so a per-target version change is a cache miss and not a stale
   * hit. In one place because four caches here ask the same question.
   */
  const isFresh = (
    held: { binary: string; fetchedAt: number } | undefined,
    binary: Binary,
    ttl: number = CAPABILITIES_TTL_MS,
  ): boolean => held !== undefined && held.binary === binary.path && Date.now() - held.fetchedAt < ttl;

  /**
   * Remember what a pass learned, and only if it learned something. A cluster that could not be
   * reached, or a sign-in that is not allowed yet, is a moment rather than an answer: held for the
   * cache's ten minutes it would read as "this cluster serves nothing" long after it was fixed.
   */
  const keepSnapshot = (key: string, snapshot: CapabilitySnapshot): void => {
    if (snapshot.catalogue.types.length > 0) capabilityCache.set(key, snapshot);
  };

  /** The capability snapshot for a target and namespace, from the cache when it is still good. */
  async function snapshotFor(
    deps: RunDeps, target: Target, binary: Binary, namespace: string, refresh: boolean,
  ): Promise<CapabilitySnapshot> {
    const key = capabilityKey(target.id, namespace);
    const held = capabilityCache.get(key);
    if (!refresh && isFresh(held, binary) && held !== undefined) return held;
    const snapshot = await discover(deps, target, binary, namespace);
    keepSnapshot(key, snapshot);
    return snapshot;
  }

  /** What a connection to a cluster takes, whatever goes over it. Most of what doesn't come from a person starts here. */
  async function sessionRequest(deps: RunDeps, target: Target, binary: Binary, forApp = true): Promise<SessionRequest> {
    const program = await deps.signInProgram?.(target);
    return {
      target,
      binary,
      resolved: await deps.resolvedPath(),
      kubercPath: await deps.kubercPath(target),
      kubeconfigPaths: await deps.kubeconfigPaths(target),
      ...(deps.env !== undefined && { env: deps.env() }),
      ...(program !== undefined && { signIn: { program, by: signIns, forApp } }),
    };
  }

  /**
   * Run one read for a discovery pass, through the ordinary pipeline and on a session the caller
   * owns. Returns the child's own bytes, which is what has to be parsed: the retained copy has
   * been through the document reducers.
   *
   * A refusal or a non-zero exit is not thrown — it is returned as `undefined` with the stderr, so
   * one unreadable source degrades that one dimension instead of failing the whole pass. That is
   * the partial-discovery rule applied to ourselves. Asked for several things, kubectl prints the
   * ones it did get before it fails about another: that is `partial`.
   */
  async function discoveryRead(
    deps: RunDeps, base: SessionRequest, session: ProxySession, argv: string[], command: string,
    limitMs = DISCOVERY_TIMEOUT_MS,
  ): Promise<{ stdout?: string; stderr?: string; problem?: string; partial?: string; tooMuch?: true }> {
    try {
      const receipt = await (deps.run ?? runCommand)({
        ...base,
        argv,
        session,
        secret: token,
        grants: deps.grants === undefined ? { plugins: [] } : await deps.grants(),
        timeoutMs: Math.min(limitMs, deps.timeoutMs),
        command,
      });
      // An answer that was cut off can come from a kubectl that was done, with exit code 0.
      if (receipt.exitCode !== 0 || receipt.truncated) {
        // The REDACTED stderr, never `display.stderr`: this string is put in a note the page
        // renders, so it is on the same terms as any other stored output.
        const why = receipt.stderr.trim().split('\n')[0] ?? '';
        const how = receipt.timedOut ? `took longer than ${String(Math.min(limitMs, deps.timeoutMs) / 1000)} seconds`
          : receipt.truncated ? 'answered more than this app reads at once' : `exited ${String(receipt.exitCode)}`;
        return {
          problem: `\`${command}\` ${how}${why === '' ? '' : `: ${why}`}`,
          partial: receipt.display.stdout,
          ...(receipt.truncated && { tooMuch: true }),
        };
      }
      return { stdout: receipt.display.stdout, stderr: receipt.stderr };
    } catch (e) {
      if (e instanceof RefusedError) return { problem: `\`${command}\` was refused: ${e.reason}` };
      throw e;
    }
  }

  /**
   * Ask the cluster what it serves and what it permits.
   *
   * Three reads on ONE proxy session, in the order they are needed. Measured against
   * docker-desktop on 16 December 2026: four HTTP requests in all — two for `api-resources`
   * (aggregated discovery, so a cluster with hundreds of CRDs costs the same two), one for
   * `get --raw /apis`, one for `auth can-i --list` — and roughly 110 ms wall clock for the whole
   * pass, of which the proxy session is most of it. **None of that transfers to a remote cluster**,
   * where each round trip carries TLS and the session may carry a credential-helper invocation.
   * That cost is unmeasured and is not estimated here.
   */
  async function discover(
    deps: RunDeps, target: Target, binary: Binary, namespace: string,
  ): Promise<CapabilitySnapshot> {
    const base = await sessionRequest(deps, target, binary);
    const notes: string[] = [];
    const session = await openSession(base);
    let calls = 0;
    try {
      const types = await discoveryRead(deps, base, session, ['api-resources', '-o', 'json'], 'kubectl api-resources -o json');
      const groups = await discoveryRead(deps, base, session, ['get', '--raw', '/apis'], 'kubectl get --raw /apis');
      const can = await discoveryRead(
        deps, base, session, ['auth', 'can-i', '--list', '-n', namespace],
        `kubectl auth can-i --list -n ${namespace}`,
      );
      calls = session.calls().length;
      const refused = signInRefused(session.calls());
      const signInFailure = session.signInFailure();

      for (const p of [types.problem, groups.problem, can.problem]) if (p !== undefined) notes.push(p);

      const catalogue = types.stdout === undefined ? undefined : parseCatalogue(types.stdout);
      if (catalogue === undefined && types.problem === undefined) {
        notes.push('`kubectl api-resources -o json` answered, but not with a resource list this app could read');
      }
      const advertised = groups.stdout === undefined ? undefined : parseAdvertisedGroups(groups.stdout);
      const permissions: Permissions = can.stdout === undefined
        ? { kind: 'unknown', reason: can.problem ?? 'the permission list was not read', unparsed: 0 }
        : parsePermissions(can.stdout, can.stderr);

      const resolved: Catalogue = catalogue ?? { types: [], groups: [], truncated: false };
      if (catalogue === undefined) {
        notes.push('No resource type was discovered, so nothing below is a capability of this cluster');
      }
      if (resolved.truncated) {
        notes.push('The server returned more resource types than this app models; the list is incomplete');
      }
      if (permissions.unparsed > 0) {
        notes.push(`${String(permissions.unparsed)} rows of the permission list could not be read`);
      }
      const missing = catalogue === undefined || advertised === undefined
        ? []
        : missingGroups(catalogue, advertised);
      if (missing.length > 0) {
        // The measured partial-discovery signal. kubectl prints no warning of its own under
        // aggregated discovery; without this comparison the list would be silently incomplete,
        // which is the anti-goal.
        notes.push(
          `The server advertises ${String(missing.length)} API group(s) that returned no resources,`
          + ' so discovery for them is unavailable and anything they serve is missing here:'
          + ` ${missing.join(', ')}`,
        );
      }
      return {
        catalogue: resolved,
        advertised: advertised ?? [],
        missing,
        permissions,
        // One reason for all of it, instead of what each question ran into because of it.
        notes: refused ? ['The cluster did not accept your sign-in']
          : signInFailure !== undefined ? ['You are not signed in to this cluster'] : notes,
        ...(refused && { signInRefused: true as const }),
        ...(signInFailure !== undefined && { signInFailure }),
        calls,
        binary: binary.path,
        fetchedAt: Date.now(),
      };
    } finally {
      // This function started it, so this function stops it. `runCommand` leaves a session it was
      // handed alone, so without this a `kubectl proxy` would outlive every discovery pass.
      await session.stop();
    }
  }

  /**
   * The subresources of one type's group-version, from the cluster's own OpenAPI document.
   *
   * This is what turns `kubectl logs` from "RBAC does not forbid it" into "this cluster serves
   * `pods/log`", and what stops `kubectl scale pods` being offered at all. Fetched only for the
   * group-version of the type the user selected: it is a megabyte-class document, and fetching
   * every group-version eagerly is the shape of the anti-goal about being slow enough to skip.
   *
   * `undefined` means it was not read, which the capability model reports as `unconfirmed` rather
   * than resolving either way.
   */
  async function subresourcesFor(
    deps: RunDeps, target: Target, binary: Binary, type: ResourceType, notes: string[],
  ): Promise<Map<string, string[]> | undefined> {
    const raw = openApiPathFor(type.group, type.version);
    if (raw === undefined) {
      // The group or version is not something this app will put in a URL. It came from a server,
      // so this is a refusal, not an error: see `openApiPathFor`.
      notes.push(`The group or version of ${type.name} is not a shape this app will request a schema for`);
      return undefined;
    }
    const key = `${target.id}\u0000${raw}`;
    const held = subresourceCache.get(key);
    if (held !== undefined && held.binary === binary.path && Date.now() - held.fetchedAt < CAPABILITIES_TTL_MS) {
      return held.subresources;
    }
    const got = await rawDocument(deps, target, binary, raw, notes);
    if (got === undefined) return undefined;
    const parsed = parseSubresources(got);
    if (parsed === undefined) {
      notes.push(`\`kubectl get --raw ${raw}\` answered, but not with a schema this app could read`);
      return undefined;
    }
    subresourceCache.set(key, { subresources: parsed, binary: binary.path, fetchedAt: Date.now() });
    return parsed;
  }

  /**
   * One `--raw` document from the cluster, as the CHILD WROTE IT.
   *
   * The one fetch path for `/openapi/v3` and everything under it, shared by capability discovery's
   * subresource lookup and by the manifest editor's schema pipeline. They read the SAME documents
   * for different purposes, and a second fetcher would be a second answer to "what does this
   * cluster serve", with the quiet one wrong. The path always comes from `openApiPathFor`.
   *
   * `undefined` with a note on anything that did not work, so one unreadable document degrades one
   * dimension rather than failing the caller.
   */
  async function rawDocument(
    deps: RunDeps, target: Target, binary: Binary, raw: string, notes: string[],
    reuse?: { base: SessionRequest; session: ProxySession },
  ): Promise<string | undefined> {
    const base = reuse?.base ?? await sessionRequest(deps, target, binary);
    const session = reuse?.session ?? await openSession(base);
    try {
      const got = await discoveryRead(deps, base, session, ['get', '--raw', raw], `kubectl get --raw ${raw}`);
      if (got.problem !== undefined) { notes.push(got.problem); return undefined; }
      return got.stdout;
    } finally {
      // The caller stops what the caller started. A session handed in is left alone, which is
      // what lets one schema pass pay for one `kubectl proxy` instead of one per document.
      if (reuse === undefined) await session.stop();
    }
  }

  /** A proxy session for a sequence of reads, with the request they share. */
  async function openReusableSession(
    deps: RunDeps, target: Target, binary: Binary,
  ): Promise<{ base: SessionRequest; session: ProxySession }> {
    const base = await sessionRequest(deps, target, binary);
    return { base, session: await openSession(base) };
  }

  /**
   * What you can actually do on this cluster, in this namespace, as you.
   *
   * It **informs**; it decides nothing. Everything it returns is server output, redacted on the
   * way in like any other output and rendered as text by the page. A verb it reports as permitted
   * is still classified by the gate when the command is sent, and a destructive one still asks.
   *
   *   200 a snapshot. `permissions.kind` is `unrestricted` for an admin, `rules` for a scoped
   *       user, `unknown` when the answer could not be read — which is never a yes.
   *   400 the namespace is not a namespace
   *   404 no target with that id
   *   503 there is no kubectl to ask with, or runs are not configured
   *
   * Takes an optional body: `namespace` (defaults to the target's own), `type` (a resource type,
   * in any spelling kubectl accepts, to get its capabilities), and `refresh` to bypass the cache.
   */
  app.post('/v1/targets/:id/capabilities', async (req, reply) => {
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
    if (body.type !== undefined && typeof body.type !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'type must be a string' });
    }

    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      return reply.code(503).send({ error: 'no-kubectl', unmet: selection.unmet, reason: selection.reason });
    }

    const key = capabilityKey(id, namespace);
    const held = capabilityCache.get(key);
    // A cached answer is only this target's answer while the SAME kubectl would produce it: a
    // different binary can report a different catalogue, so a per-target version change is a
    // cache miss rather than a stale hit.
    const cached = isFresh(held, selection.binary) && body.refresh !== true;
    if (body.refresh === true) signIns.wanted(id);
    const snapshot = cached && held !== undefined ? held : await discover(deps, target, selection.binary, namespace);
    keepSnapshot(key, snapshot);

    const wanted = typeof body.type === 'string' ? body.type : undefined;
    const type = wanted === undefined ? undefined : findType(snapshot.catalogue, wanted);
    const grants = deps.grants === undefined ? { plugins: [] } : await deps.grants();
    // Notes from the subresource fetch belong to THIS answer, not to the cached snapshot: the
    // snapshot is per namespace and this is per group-version, and a cached snapshot must not
    // accumulate a note every time a different type is selected.
    const notes = [...snapshot.notes];
    const subresources = type === undefined
      ? undefined
      : await subresourcesFor(deps, target, selection.binary, type, notes);

    return reply.code(200).send({
      targetId: id,
      namespace,
      client: selection.binary.version,
      binary: selection.binary.path,
      types: snapshot.catalogue.types,
      groups: snapshot.catalogue.groups,
      advertisedGroups: snapshot.advertised,
      missingGroups: snapshot.missing,
      permissions: snapshot.permissions,
      notes,
      ...(snapshot.signInRefused && { signInRefused: true }),
      ...(snapshot.signInFailure !== undefined && { signInFailure: snapshot.signInFailure }),
      calls: snapshot.calls,
      fetchedAt: new Date(snapshot.fetchedAt).toISOString(),
      cached,
      ...(wanted !== undefined && {
        requested: wanted,
        // `null` rather than an omitted field: "this cluster does not serve that type" is an
        // answer, and an absent key would read as "not asked".
        type: type ?? null,
        subresources: type === undefined || subresources === undefined
          ? null
          : subresources.get(type.name) ?? [],
        capabilities: type === undefined
          ? []
          : capabilitiesFor(type, snapshot.permissions, grants, subresources),
      }),
    });
  });

  /* ------------------------------------------------------------------ the manifest editor */

  /**
   * The schemas for the kinds one manifest names, fetched one group-version at a time.
   *
   * Lazily and never eagerly: `/openapi/v3` has 47 documents on a stock docker-desktop and
   * `api/v1` alone is 1554 KiB, so fetching them all would cost tens of megabytes per cluster for
   * a manifest that names one kind. What is fetched is what the document in front of the user
   * actually says it is.
   */
  async function schemasFor(
    deps: RunDeps, target: Target, binary: Binary, apiVersions: readonly string[], notes: string[],
    refresh: boolean,
  ): Promise<Map<string, SchemaSet>> {
    const out = new Map<string, SchemaSet>();
    if (apiVersions.length === 0) return out;
    /**
     * ONE proxy session for the whole pass, opened LAZILY and only if something is actually
     * fetched. `kubectl proxy` costs a process startup and, on a context with a credential
     * plugin, one helper invocation; a session per document would pay that for the index and
     * again for every group-version. A warm pass fetches nothing and opens none at all, which is
     * why this is a `??=` and not a line at the top.
     */
    let shared: { base: SessionRequest; session: ProxySession } | undefined;
    const fetchRaw = async (raw: string): Promise<string | undefined> => {
      shared ??= await openReusableSession(deps, target, binary);
      return rawDocument(deps, target, binary, raw, notes, shared);
    };
    try {
      await collectSchemas(target, binary, apiVersions, notes, refresh, fetchRaw, out);
      return out;
    } finally {
      // Opened here, stopped here. Without this a `kubectl proxy` outlives every schema pass.
      await shared?.session.stop();
    }
  }

  /** The body of `schemasFor`, with the fetching behind one function so the session is shared. */
  async function collectSchemas(
    target: Target, binary: Binary, apiVersions: readonly string[], notes: string[],
    refresh: boolean, fetchRaw: (raw: string) => Promise<string | undefined>,
    out: Map<string, SchemaSet>,
  ): Promise<void> {
    const indexKey = `${target.id}\u0000index`;
    const held = schemaIndexCache.get(indexKey);
    const fresh = held !== undefined
      && held.binary === binary.path
      && Date.now() - held.fetchedAt < CAPABILITIES_TTL_MS;
    let index = fresh && !refresh ? held?.index : undefined;
    if (index === undefined) {
      const body = await fetchRaw(OPENAPI_INDEX);
      index = body === undefined ? undefined : parseOpenApiIndex(body);
      if (index === undefined) {
        if (body !== undefined) {
          notes.push(`\`kubectl get --raw ${OPENAPI_INDEX}\` answered, but not with a schema index this app could read`);
        }
        return;
      }
      schemaIndexCache.set(indexKey, { index, binary: binary.path, fetchedAt: Date.now() });
    }

    for (const apiVersion of apiVersions.slice(0, MAX_SCHEMA_FETCHES)) {
      const gv = groupVersionOf(apiVersion);
      if (gv === undefined) {
        // It came out of a document somebody is typing, so this is a refusal and not an error.
        notes.push(`\`${apiVersion}\` is not a shape this app will request a schema for`);
        continue;
      }
      // THE THIRD FENCE, after `groupVersionOf` and `openApiPathFor`: only a group-version this
      // cluster's own index listed is fetched at all. A typed apiVersion that is not in it is a
      // kind this cluster does not serve, which is an answer rather than a request to make.
      const entry = index.get(gv.key);
      if (entry === undefined) {
        notes.push(`This cluster serves no API group-version called ${apiVersion}`);
        continue;
      }
      const cacheKey = `${target.id}\u0000${gv.key}\u0000${entry.hash}`;
      const cached = refresh ? undefined : schemaSetCache.get(cacheKey);
      if (cached !== undefined) { out.set(apiVersion, cached); continue; }
      // NOT with the server's `hash=` on the URL. The hash is this app's cache key; putting it in
      // the request would invite a layer between here and the API server to answer `304 Not
      // Modified` with an empty body, which is measurably what happens to a warm discovery cache
      // and which would arrive here as "the cluster has no schemas".
      const body = await fetchRaw(entry.path);
      if (body === undefined) continue;
      const set = parseSchemaSet(body);
      if (set === undefined) {
        notes.push(`\`kubectl get --raw ${entry.path}\` answered, but not with a schema document this app could read`);
        continue;
      }
      if (schemaSetCache.size >= MAX_SCHEMA_SETS) {
        const oldest = schemaSetCache.keys().next();
        if (oldest.done !== true) schemaSetCache.delete(oldest.value);
      }
      schemaSetCache.set(cacheKey, set);
      out.set(apiVersion, set);
    }
  }

  /* ------------------------------------------------------------------ live values */

  /**
   * The names of one type's objects, from the cluster, cached.
   *
   * `-o name` and not `-o json`: a list of names is kilobytes where the objects are megabytes, and
   * a completion list needs names. The argv is built here word by word and the type comes from
   * the cluster's own catalogue, never from the caller's text.
   *
   * `undefined` means it was not read, which the completion tier reports as "not read" rather than
   * as "there are none" — the distinction `LiveValues` exists for.
   */
  async function liveNamesFor(
    deps: RunDeps, target: Target, binary: Binary, entry: InventoryType, namespace: string,
    notes: string[],
  ): Promise<string[] | undefined> {
    const type = entry.type;
    if (!entry.ingestable) { notes.push(entry.reason); return undefined; }
    const scope = type.namespaced ? namespace : '';
    const key = `${target.id}\u0000live\u0000${scope}\u0000${qualified(type)}`;
    const held = liveValueCache.get(key);
    if (isFresh(held, binary, LIVE_VALUES_TTL_MS) && held !== undefined) return held.names;
    const argv = ['get', qualified(type), ...(type.namespaced ? ['-n', namespace] : []), '-o', 'name'];
    const session = await openReusableSession(deps, target, binary);
    let got: { stdout?: string; problem?: string };
    try {
      got = await discoveryRead(deps, session.base, session.session, argv, `kubectl ${argv.join(' ')}`);
    } finally {
      await session.session.stop();
    }
    if (got.problem !== undefined) { notes.push(got.problem); return undefined; }
    if (got.stdout === undefined) return undefined;
    // The child's own bytes. A list of names has nothing in it the reducers would touch, but
    // reading the retained copy here would be the same mistake as reading it for a schema, and
    // the rule is the rule rather than a judgement made per stream.
    const names = parseObjectNames(got.stdout).map((o) => o.name).sort();
    if (liveValueCache.size >= MAX_LIVE_LISTS) {
      const oldest = liveValueCache.keys().next();
      if (oldest.done !== true) liveValueCache.delete(oldest.value);
    }
    liveValueCache.set(key, { names, binary: binary.path, fetchedAt: Date.now() });
    return names;
  }

  /** `deployments.apps`, or `configmaps` for the core group: the spelling kubectl takes. */
  const qualified = (type: ResourceType): string =>
    type.group === '' ? type.name : `${type.name}.${type.group}`;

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

  /* ------------------------------------------------------------------ ingest */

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
      if (got.problem !== undefined) notes.push(got.problem);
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
    type Ref = { type: ResourceType; name: string };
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

    /** What one object is known by, in a manifest and in what was ticked. */
    const known = (group: string, kind: string, name: string): string => `${group}/${kind}/${name}`;
    /**
     * The ticked objects of one place. `-o json` and not `-o yaml` because a List has to be split into
     * its items, and JSON parses one way. `display.stdout` is the bytes kubectl wrote: the retained copy
     * has been through the reducers, and a ConfigMap with a certificate comes out of those with
     * `[redacted]` in it, still parsing. Ingesting that would write a manifest that only looks complete.
     */
    const pull = async (scope: string, refs: readonly Ref[], opened: Awaited<ReturnType<typeof openReusableSession>>): Promise<PulledObject[]> => {
      const types = [...new Set(refs.map((r) => qualified(r.type)))];
      const whole = refs.length > READ_BY_NAME;
      const argv = [
        'get', ...(whole ? [types.join(',')] : refs.map((r) => `${qualified(r.type)}/${r.name}`)),
        ...(scope === '' ? [] : ['-n', scope]), '-o', 'json',
      ];
      const line = `kubectl ${argv.join(' ')}`;
      const got = await discoveryRead(deps, opened.base, opened.session, argv, line.length > 120 ? `${line.slice(0, 119)}…` : line, deps.timeoutMs);
      if (got.tooMuch === true && refs.length > 1) {
        const parts = whole && types.length > 1
          ? inParts(types, Math.ceil(types.length / 2)).map((some) => refs.filter((r) => some.includes(qualified(r.type))))
          : inParts(refs, whole ? READ_BY_NAME : Math.ceil(refs.length / 2));
        const all: PulledObject[] = [];
        for (const part of parts) all.push(...await pull(scope, part, opened));
        return all;
      }
      if (got.problem !== undefined) notes.push(got.problem);
      const objects = objectsIn(got.stdout ?? got.partial ?? '');
      if (objects === undefined && got.problem === undefined) notes.push(`\`${line}\` answered, but not with objects this app could read`);
      const ticked = new Set(refs.map((r) => known(r.type.group, r.type.kind, r.name)));
      return (objects ?? []).filter((o) => ticked.has(known(o.apiVersion.includes('/') ? o.apiVersion.split('/')[0]! : '', o.kind, o.name)));
    };

    const pulled: PulledObject[] = [];
    for (const [scope, refs] of byNamespace) {
      const opened = await openReusableSession(deps, target, binary);
      try {
        pulled.push(...await pull(scope, refs, opened));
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
  const DRY_RUN_ACTION: ManifestAction = Object.freeze({
    // Built here, word by word. Not assembled from anything the caller sent, and `-f -` is why
    // the manifest never becomes a file on this machine.
    argv: Object.freeze(['apply', '--dry-run=server', '-f', '-']),
  });
  const APPLY_ACTION: ManifestAction = Object.freeze({
    argv: Object.freeze(['apply', '-f', '-']),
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
      receipt = await (deps.run ?? runCommand)({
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
            error: e.kind, reason: e.reason, argv: [...e.argv], where: whereOf(target, namespaceOf(e.argv), text), warning: manifestWarning(e.argv, text),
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

  app.post('/v1/targets/:id/manifest/dry-run', MANIFEST_BODY, manifestRoute(DRY_RUN_ACTION));
  // The write. Separate route, separate warning, and `apply` is a confirm-first verb at the gate,
  // so reaching the cluster from here still costs a confirmation the caller cannot pre-set.
  app.post('/v1/targets/:id/manifest/apply', MANIFEST_BODY, manifestRoute(APPLY_ACTION));
  app.post('/v1/targets/:id/manifest/replace', MANIFEST_BODY, manifestRoute(REPLACE_ACTION));
  app.post('/v1/targets/:id/manifest/replace-dry-run', MANIFEST_BODY, manifestRoute(REPLACE_DRY_RUN_ACTION));

  /**
   * Parse a command line into fields, or render fields into a command line — whichever the body
   * asks for, with the answer always describing the resulting TEXT. Pure: it reads no file, runs
   * nothing, and resolves no target.
   *
   * It exists because the two-way binding in the page must agree with what the engine will
   * actually execute, and the only way to guarantee that without a bundler is for the page to ask
   * the engine. A second parser in JavaScript would be a second answer to "what is the verb".
   */
  /** What the bar offers before anything is known about a cluster. The same for everybody. */
  const offered = [...commandList(), ...HELM_COMMANDS.map((c) => ({
    ...c, fields: c.takes !== undefined, manifest: false, asks: classifyHelm(wordsIn(c.example).slice(1)).decision === 'confirm',
  }))];
  app.get('/v1/commands', async (_req, reply) => reply.code(200).send({ commands: offered }));

  app.post('/v1/command', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    if (raw.structured !== undefined) {
      const s = readStructured(raw.structured);
      if ('error' in s) return reply.code(400).send({ error: 'bad-request', reason: s.error });
      let text: string;
      try {
        text = renderCommand(s.value);
        if (isString(raw.rest) && raw.rest !== '') text += ` ${raw.rest}`;
      } catch (e) {
        // renderCommand refuses a field that would not survive the round trip (empty, or starting
        // with a dash, or a name with no kind). That is a message for the field, not a protocol
        // error the page can do nothing with.
        if (!(e instanceof TypeError)) throw e;
        return reply.code(400).send({ error: 'bad-structure', reason: e.message });
      }
      return reply.code(200).send(viewOf(text));
    }
    if (!isString(raw.text)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'give either text (a string) or structured (an object)' });
    }
    return reply.code(200).send(viewOf(raw.text));
  });

  /**
   * Run a command. The order here is the whole point: interpolate, then freeze, then classify —
   * so a `{{variable}}` that resolves to `delete` is refused as an interpolation, before
   * anything can be approved, and never reaches a confirmation dialog as a read.
   *
   *   403 the command is refused: the gate rejected it, a variable landed in a verb or flag
   *       name, or the binary no longer matches the digest it was installed with
   *   409 a human must confirm. The reply carries the frozen argv, because the approval is an
   *       HMAC over exactly those words — computed by the holder of the launch token, which is
   *       whoever can read the token file. The token is never echoed back.
   *   400 the body is not a kubectl command, or names no target when several exist
   *   404 the named target is not one the kubeconfig offers
   *   503 the service was started without the ability to run anything
   */
  /**
   * Everything the two run routes do before they diverge: validate the body, merge the named
   * environment UNDER the request's own variables, interpolate, freeze, make the caller's relative
   * paths absolute, resolve the target and the kubectl, and read the grants.
   *
   * One copy, because two would be two orderings to keep in step. A streaming route that had its
   * own would be a route where the environment merge, the interpolation refusal or the path
   * resolution could go missing and nothing would fail -- and `interpolate` before `freeze` is the
   * step that stops a `{{variable}}` becoming a verb, which is not a step to have two of.
   *
   * Returns either what the caller needs or the reply to send, which is the shape that keeps every
   * refusal's status and wording identical on both routes.
   */
  type ResolvedRun = {
    /** The frozen, interpolated, path-resolved argv. Nothing re-resolves it after this. */
    argv: string[];
    /** The whole line, when it is more than one kubectl. `argv` is then the first one in it. */
    pipe?: Pipeline;
    /** The gate asked about it, so it may have changed something. */
    changes: boolean;
    cwd?: string;
    /** The command text the argv came from, for `display.command`. */
    resolvedText: string;
    target: Target;
    selection: BinarySelection;
    binary: Binary;
    helm?: Binary;
    timeoutMs: number;
    grants: Grants;
    approval?: string;
    origin?: RunOrigin;
    runId?: string;
    /** What goes in on standard input, for a command that has `-f -`. */
    manifest?: string;
    /** The tests that came with it, ready for its result. Absent when none did. */
    check?: (ran: Checked) => TestResult[];
  };

  async function resolveRun(
    body: unknown, deps: RunDeps, reply: FastifyReply, instead?: typeof editAsGet,
  ): Promise<{ value: ResolvedRun } | { refused: FastifyReply }> {
    const parsed = readBody(body);
    if ('error' in parsed) return { refused: reply.code(400).send({ error: 'bad-request', reason: parsed.error }) };
    const { vars, targetId, approval, cwd, environment } = parsed.body;
    // Before anything runs: finding out after a delete that its test had no path is too late.
    const raw = (body as { tests?: unknown }).tests;
    const tests = parseTests(raw);
    if ('error' in tests) return { refused: reply.code(400).send({ error: 'bad-test', reason: tests.error }) };
    const text = withKubectl(parsed.body.text);

    /*
     * The environment is read BEFORE interpolation and merged UNDER the request's own variables,
     * and that is the whole of what an environment does to a run. Everything after this line is
     * the pipeline that already existed: interpolate, freeze, classify, approve, execute that
     * exact array. A stored value is a VALUE — `interpolate` refuses one that would land in the
     * binary, the verb, the word cobra dispatches on or a flag name, and quotes the rest so it
     * stays one word — so a file on disk cannot change what command runs or which flags it
     * carries. That property is asserted end to end in workspace.test.ts.
     *
     * A named environment that is not there is a 404 rather than an empty set of values: running
     * with `{{ns}}` left standing would send kubectl a literal `{{ns}}` as a namespace, which is
     * a confusing failure for a request whose environment was renamed.
     */
    let stored: Record<string, string> = {};
    if (environment !== undefined) {
      const where = opts.workspace;
      if (where === undefined) return { refused: reply.code(503).send({ error: 'workspace-not-configured' }) };
      try {
        stored = (await readEnvironment(where.environmentsDir, environment)).environment.values;
      } catch (e) {
        if (!(e instanceof WorkspaceError)) throw e;
        return { refused: reply.code(e.kind === 'not-found' ? 404 : 400).send({
          error: e.kind === 'not-found' ? 'unknown-environment' : 'bad-environment',
          reason: e.message,
        }) };
      }
    }
    const resolvedVars = { ...stored, ...vars };
    const origin: RunOrigin | undefined = parsed.body.origin === undefined && environment === undefined
      ? undefined
      : { ...parsed.body.origin, ...(environment !== undefined && { environmentId: environment }) };

    let resolvedText: string;
    let unfilled: string[];
    let line: Line | undefined;
    try {
      line = splitLine(text);
      if (line !== undefined && instead !== undefined) throw new ParseError('kubectl edit opens in the editor here, so there is nothing to pipe');
      if (line !== undefined && origin?.assistant === true && (line.parts.length > 1 || line.rest !== '')) {
        throw new ParseError('an assistant gets one command at a time, without pipes or files. Use -l, -o jsonpath or --tail to get less');
      }
      resolvedText = line === undefined ? interpolate(text, resolvedVars) : text;
      unfilled = findVariables(text).filter((name) => !Object.hasOwn(resolvedVars, name));
    } catch (e) {
      // InterpolationError is a refusal (a variable in a verb or flag-name position); a
      // ParseError is text that is not a command line at all, which is a malformed request.
      if (e instanceof InterpolationError) return { refused: reply.code(403).send({ error: 'interpolation', reason: e.message }) };
      if (e instanceof ParseError) return { refused: reply.code(400).send({ error: 'bad-command', reason: e.message }) };
      throw e;
    }

    if (unfilled.length > 0) {
      const names = unfilled.map((name) => `{{${name}}}`).join(', ');
      return { refused: reply.code(400).send({
        error: 'unfilled', names: unfilled, reason: `${names} ${unfilled.length === 1 ? 'has' : 'have'} no value, so nothing was run`,
      }) };
    }

    let argv: string[];
    let pipe: Pipeline | undefined;
    try {
      if (line === undefined) argv = freeze(resolvedText);
      else {
        pipe = await pipelineOf(line, {
          vars: resolvedVars, home: os.homedir(), path: (await deps.resolvedPath()).path, ...(cwd !== undefined && { cwd }),
        });
        resolvedText = pipelineText(pipe);
        argv = (pipe.steps.find(isKubectl) ?? pipe.steps.find(isOurs)!).argv;
      }
    } catch (e) {
      if (e instanceof InterpolationError) return { refused: reply.code(403).send({ error: 'interpolation', reason: e.message }) };
      if (e instanceof ParseError) return { refused: reply.code(400).send({ error: 'bad-command', reason: e.message }) };
      throw e;
    }

    /*
     * Relative file paths become absolute HERE, after freeze and before classify, so that the
     * words the gate reads, the words an approval is an HMAC over, and the words kubectl runs are
     * all the same words. The caller sees them in the 409's argv, which is the point: a
     * confirmation dialog that said `-f ./deploy.yaml` was naming a file nobody could identify.
     *
     * A caller with no working directory sends none and the gate refuses the relative path. That
     * is the ruling, and the resolution sits on this side of the wire rather than in the CLI
     * because getting it right needs the dispatched command's flag arity: on `logs`, `-f` is
     * `--follow` and the word after it is the pod, so a resolver without the table would rewrite
     * the pod name of the most common command this app runs.
     */
    if (instead !== undefined) {
      const other = instead(argv);
      if ('refused' in other) return { refused: reply.code(400).send({ error: 'bad-command', reason: other.refused }) };
      argv = other.argv;
    }
    for (const words of pipe === undefined ? [argv] : pipe.steps.filter(isKubectl).map((step) => step.argv)) {
      const at = locateCommandName(words);
      const word = at.kind === 'name' ? words[at.index]! : '';
      // A word that cannot be the name of a command is refused by the gate, which says what is wrong with it.
      if (!/^[a-z0-9][\w.-]*$/i.test(word) || KUBECTL_VERBS.has(word) || await hasPlugin(word, (await deps.resolvedPath()).path)) continue;
      const meant = commandMeant(word);
      return { refused: reply.code(400).send({
        error: 'bad-command',
        reason: `kubectl has no command "${word}", and there is no plugin of that name here.${meant === undefined ? '' : ` Did you mean "${meant}"?`}`,
      }) };
    }
    const { manifest } = parsed.body;
    const [first] = pipe?.steps ?? [{ name: 'kubectl', argv }];
    const wants = pipe?.input === undefined && (isHelm(first!) ? readsValues(first!.argv) : isKubectl(first!) && readsManifest(first!.argv));
    if (wants !== (manifest !== undefined && manifest.trim() !== '')) {
      return { refused: reply.code(400).send({
        error: 'bad-manifest',
        reason: manifest === undefined || manifest.trim() === ''
          ? 'this command reads a manifest from its input, and none came with it'
          : 'this command does not read a manifest from its input, and one came with it',
      }) };
    }
    if (pipe === undefined) argv = expandHome(argv, os.homedir());
    if (pipe === undefined && cwd !== undefined) argv = resolveLocalPaths(argv, cwd);

    const targets = await deps.targets();
    const target = targetId === undefined
      ? (targets.length === 1 ? targets[0] : undefined)
      : targets.find((t) => t.id === targetId);
    if (target === undefined) {
      return {
        refused: targetId === undefined
          ? reply.code(400).send({ error: 'target-required', reason: `name one of the ${targets.length} targets to run against` })
          : reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' }),
      };
    }

    const grants = deps.grants === undefined ? { plugins: [] } : await deps.grants();
    // The service's own bound wins: a caller cannot ask for a longer one.
    const changes = (pipe === undefined ? classify(argv, grants) : weigh(pipe, grants)).decision !== 'allow';
    const ceiling = !changes ? deps.timeoutMs : deps.changeTimeoutMs ?? deps.timeoutMs;
    const timeoutMs = Math.min(parsed.body.timeoutMs ?? ceiling, ceiling);
    // Resolved here, after the target and before anything is executed. A machine with no kubectl
    // gets a reason it can act on, not a 500 -- and it stops being true the moment one is
    // installed, with no restart.
    const selection = await deps.binaryFor(target);
    if (selection.binary === undefined) {
      // The reason is `resolveBinary`'s own sentence, which names the missing version or path.
      // A generic "no kubectl" would be useless to a user who pinned one deliberately.
      return { refused: reply.code(503).send({
        error: 'no-kubectl',
        unmet: selection.unmet,
        choice: selection.choice,
        reason: selection.reason,
      }) };
    }
    const helm = pipe?.steps.some(isHelm) ? await deps.helm?.() : undefined;
    if (helm === undefined && pipe?.steps.some(isHelm)) {
      return { refused: reply.code(503).send({ error: 'no-helm', reason: 'the app has no Helm yet. It can download one: Preferences, kubectl & Helm' }) };
    }
    return {
      value: {
        argv,
        changes,
        ...(helm !== undefined && { helm }),
        ...(pipe !== undefined && { pipe }),
        ...(cwd !== undefined && { cwd }),
        resolvedText,
        target,
        selection,
        binary: selection.binary,
        timeoutMs,
        grants,
        ...(approval !== undefined && { approval }),
        ...(origin !== undefined && { origin }),
        ...(parsed.body.runId !== undefined && { runId: parsed.body.runId }),
        ...(manifest !== undefined && { manifest }),
        ...(raw !== undefined && { check: (ran: Checked) => checkResult(tests.value, ran, resolvedVars) }),
      },
    };
  }

  /**
   * The runs in flight at `POST /v1/run`, by the id their caller gave them or one made up here.
   * Held so that a run can be stopped, and so that closing the service does not leave a kubectl
   * behind it or wait out a ten-minute ceiling for one.
   */
  const running = new Map<string, { stop: AbortController; done: Promise<void> }>();

  /** What a run needs, from what `resolveRun` found. */
  const requestOf = async (deps: RunDeps, r: ResolvedRun): Promise<RunRequest> => ({
    ...await sessionRequest(deps, r.target, r.binary, false),
    argv: r.argv,
    ...(r.helm !== undefined && { helm: r.helm }),
    selection: r.selection,
    // The approval is an HMAC keyed by the launch token, which is also the bearer: the holder of
    // the token file computes it, so no endpoint hands one out.
    secret: token,
    ...(r.approval !== undefined && { approval: r.approval }),
    grants: r.grants,
    ...(r.origin?.assistant === true && { assistant: true }),
    timeoutMs: r.timeoutMs,
    command: r.resolvedText,
    ...(r.manifest !== undefined && { stdin: r.manifest }),
    ...(r.pipe !== undefined && { pipe: r.pipe }),
    ...(r.cwd !== undefined && { cwd: r.cwd }),
    ...(deps.env !== undefined && { env: deps.env() }),
  });

  /** Keep a command where `cancel` finds it, until it is `over`. Undefined with the answer already sent. */
  function hold(runId = crypto.randomUUID() as string, reply: FastifyReply): { stop: AbortController; over(): void } | undefined {
    if (running.has(runId)) {
      void reply.code(400).send({ error: 'bad-request', reason: 'a run with that runId is already in flight' });
      return undefined;
    }
    const stop = new AbortController();
    let ended!: () => void;
    running.set(runId, { stop, done: new Promise((resolve) => { ended = resolve; }) });
    return { stop, over: () => { running.delete(runId); ended(); } };
  }

  /** @param instead what runs in place of what was typed: see `editAsGet`. */
  const runRoute = (instead?: typeof editAsGet) => async (req: FastifyRequest, reply: FastifyReply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const resolved = await resolveRun(req.body, deps, reply, instead);
    if ('refused' in resolved) return resolved.refused;
    const { argv, target, origin, manifest, changes, pipe } = resolved.value;

    const held = hold(resolved.value.runId, reply);
    if (held === undefined) return reply;

    try {
      const run = deps.run ?? runCommand;
      let receipt: Receipt;
      try {
        receipt = await run({ ...await requestOf(deps, resolved.value), signal: held.stop.signal });
      } catch (e) {
        if (e instanceof RefusedError) {
          const warning = manifest === undefined ? undefined : manifestWarning(argv, manifest);
          return e.kind === 'confirmation-required'
            ? reply.code(409).send({
              error: e.kind, reason: e.reason, argv: [...e.argv], ...asked(target, argv, pipe, manifest), ...(warning && { warning }),
            })
            : reply.code(403).send({ error: e.kind, reason: e.reason });
        }
        throw e;
      }
      /*
       * A command the gate did not classify as a plain read may have changed what this cluster
       * serves or what this user may do -- a CRD applied, a RoleBinding bound, an APIService
       * registered. The cached capability snapshot for this target is dropped rather than reasoned
       * about: working out which writes can alter a catalogue would be a second model of what
       * commands do, and the only cost of being coarse is one more discovery pass.
       *
       * `changes` is the gate's answer about the same frozen words. It decides nothing here:
       * invalidation only ever DROPS an answer, so this cannot widen what runs or what is shown.
       */
      if (changes) invalidateCapabilities(target.id);

      const tests = resolved.value.check?.(receipt);
      // The run has happened; failing to remember it must not hide its result.
      await remember(receipt, origin, tests);
      const [read] = instead !== undefined && receipt.exitCode === 0 ? documentsIn(receipt.display.stdout) : [];
      return reply.code(200).send({
        ...shaped(receipt), ...(tests !== undefined && { tests }),
        ...(read !== undefined && { editing: { kind: read.kind, name: read.name, namespace: read.namespace } }),
      });
    } finally {
      // Last, once the run is in history: closing the service waits for this.
      held.over();
    }
  };
  app.post('/v1/run', MANIFEST_BODY, runRoute());
  /** `kubectl edit`, up to the editor. The page has one, and sends the text to `manifest/replace`. */
  app.post('/v1/edit', runRoute(editAsGet));

  /**
   * What a Helm command would change: the manifest of the release now, and the one it would have.
   * Nothing is changed and no Secret is shown, so there is no question before it.
   */
  app.post('/v1/helm/preview', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const resolved = await resolveRun(req.body, deps, reply);
    if ('refused' in resolved) return resolved.refused;
    const { pipe } = resolved.value;
    const [step] = pipe?.steps ?? [];
    const bad = (reason: string) => reply.code(400).send({ error: 'bad-command', reason });
    if (step === undefined || !isHelm(step) || pipe!.steps.length > 1 || pipe!.output !== undefined) return bad('only for a Helm command by itself');
    const verdict = weigh(pipe!, { plugins: [] });
    if (verdict.decision === 'reject') return reply.code(403).send({ error: 'rejected', reason: verdict.reason });
    let plan: ReturnType<typeof rehearsalOf>;
    try {
      plan = rehearsalOf(step.argv);
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      return bad(e.message);
    }
    const base = await requestOf(deps, resolved.value);
    const run = async (argv: string[] | undefined, fed: boolean): Promise<Receipt | undefined> => {
      if (argv === undefined) return undefined;
      const line: Pipeline = { ...(fed && pipe!.input !== undefined && { input: pipe!.input }), steps: [{ name: 'helm', argv }] };
      const { stdin, ...rest } = base;
      return (deps.run ?? runCommand)({
        ...rest, ...(fed && stdin !== undefined && { stdin }), argv, pipe: line, command: pipelineText(line), approval: approvalToken(approvalWords(line), token),
      });
    };
    const [now, next, rehearsed, hooks] = await Promise.all([run(plan.now, false), run(plan.next, false), run(plan.rehearsed, true), run(plan.hooks, false)]);
    // A release that is not there has nothing now, which `helm upgrade --install` is for.
    const isNew = now !== undefined && rehearsed !== undefined && /not found/.test(now.display.stderr);
    const failed = [rehearsed, next, now, hooks].find((r) => r !== undefined && r.exitCode !== 0 && !(r === now && isNew));
    if (failed !== undefined) {
      const said = failed.display.stderr.trim().replace(/^Error: /m, '');
      return reply.code(400).send({ error: 'preview-failed', reason: said === '' ? 'Helm gave no reason' : said });
    }
    let made: { manifest?: string; hooks?: { manifest?: string }[] | null } | undefined;
    try {
      // Above it, Helm says where it got the chart when that was a registry.
      const said = rehearsed?.display.stdout ?? '';
      made = rehearsed && JSON.parse(said.slice(said.search(/^\{/m))) as typeof made;
    } catch {
      return reply.code(400).send({ error: 'preview-failed', reason: 'there is too much of it to show' });
    }
    const after = made?.manifest ?? next?.display.stdout ?? '';
    const starts = made ? (step.argv.includes('--no-hooks') ? [] : made.hooks ?? []).map((h) => h.manifest ?? '').join('\n---\n') : hooks?.display.stdout ?? '';
    const { before, after: then, objects } = compareManifests(isNew ? '' : now?.display.stdout ?? '', after);
    return reply.code(200).send({ before, after: then, objects: [...objects, ...hooksFor(plan.name, starts)] });
  });

  /**
   * Stop one run. The run's own request answers with the receipt, `cancelled` and all; this only
   * says the signal was delivered. 404 once it has ended, which a caller that was a moment too
   * late should read as "it finished". For a stream, that is as soon as it has started: from there
   * it has a stop of its own.
   */
  app.post('/v1/run/:id/cancel', async (req, reply) => {
    const held = running.get((req.params as { id: string }).id);
    if (held === undefined) return reply.code(404).send({ error: 'not-found', reason: 'no run with that id is in flight' });
    held.stop.abort();
    await held.done;
    return reply.code(200).send({ stopped: true });
  });

  /* ------------------------------------------------------------ output over time */

  /** The streams this service has running. One per service, stopped when it closes. */
  const streams = createStreamRegistry();

  /**
   * Write one run to history, from whichever route produced it. Failing to remember a run must
   * never hide its result, which is why every call site swallows the error into the log.
   */
  const remember = async (receipt: Receipt, origin?: RunOrigin, tests?: TestResult[]): Promise<void> => {
    if (opts.historyDir === undefined) return;
    // The user's own `keep`, read now rather than at startup, so lowering it in the preferences
    // window prunes on the next run. A service with no prefs configured keeps the store default.
    const keep = opts.prefs === undefined ? undefined : (await opts.prefs.read()).keep;
    await appendRun(opts.historyDir, receipt, new Date(), keep, origin, tests).catch((e: unknown) => {
      app.log.warn({ err: e }, 'run history could not be written');
    });
  };

  /**
   * Run a command whose output arrives over time, and send it on as it does.
   *
   * Everything before the spawn is `POST /v1/run`'s: the same `resolveRun`, then `startStream`,
   * which calls the same `prepareExec`. The gate sees the same frozen argv and answers the same
   * way, so the statuses here mean exactly what they mean there -- 403 refused, 409 confirm with
   * the argv to approve, 400 not a command, 404 no such target, 503 nothing can run.
   *
   * **One new refusal: 400 `not-a-stream`.** This route splices `--request-timeout=0` in, so a
   * command that does not stream would be a kubectl with nothing bounding it but the ceiling. The
   * page asks `POST /v1/command` which shape it has rather than deciding for itself, and both
   * answers come from `streamsOutput`.
   *
   * ## The transport, and why it is this one
   *
   * A chunked `application/x-ndjson` response to an ordinary POST: one JSON object per line, read
   * in the page with `fetch` and `response.body.getReader()`.
   *
   * It is this rather than a WebSocket or an `EventSource` because of authentication, which both
   * of those make harder rather than easier. A browser sends no `Authorization` header on a
   * WebSocket handshake, so the bearer would have to move into the URL or into a first message,
   * and the `Origin` check that `onRequest` applies to every route would have to be written again
   * by hand for the upgrade. `EventSource` cannot set a header at all, so the token would travel
   * in the query string -- which is the one place this app deliberately never puts it, because a
   * query string reaches access logs and `req.url` while the launch fragment does not. A POST with
   * a header is already authenticated by the hook that authenticates everything else, and nothing
   * about it is new.
   */
  app.post('/v1/stream', MANIFEST_BODY, async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const resolved = await resolveRun(req.body, deps, reply);
    if ('refused' in resolved) return resolved.refused;
    const { argv, target, origin, manifest, changes, pipe } = resolved.value;

    /*
      Which channel the frames carry. The page sends the state of its own retained/verbatim
      toggle, so a followed log obeys the same switch a finished run does; before this, a follow
      was redacted whatever the toggle said, while the identical command without -f showed the
      child's own bytes, and nothing on screen explained the difference.

      Anything but the exact string is redacted, which covers absent, misspelled, and a client
      that has not been taught about this yet.
    */
    const { check } = resolved.value;
    const output = (isRecord(req.body) && req.body.output === 'verbatim') ? 'verbatim' : 'redacted';
    const size = isRecord(req.body) ? readSize(req.body.terminal) : null;

    const interactive = pipe === undefined && asksForTerminal(argv);
    if (!interactive && !(pipe === undefined ? [argv] : pipe.steps.filter(isKubectl).map((s) => s.argv)).some(streamsOutput)) {
      return reply.code(400).send({
        error: 'not-a-stream',
        reason: 'this command finishes, so it runs at POST /v1/run, which bounds it with a deadline.'
          + ' Only commands whose output arrives over time run here: logs --follow, get and events'
          + ' --watch, wait, rollout status, drain, attach and port-forward, and shells.',
      });
    }

    /*
     * Frames are buffered only until the response head is written, which cannot happen before
     * `startStream` has either started a child or thrown: a refusal must be able to answer 403 or
     * 409 with a JSON body, and a 200 head already on the wire would make that impossible.
     * `startStream` sends the `started` frame before it resolves, so there is always one waiting.
     */
    let pending: StreamFrame[] | null = [];
    let finished = false;
    const write = (frame: StreamFrame): void => {
      if (pending !== null) { pending.push(frame); return; }
      if (finished || reply.raw.write(`${JSON.stringify(frame)}\n`) || reply.raw.listenerCount('drain') > 0) return;
      // The page is behind, so kubectl waits, and not a queue in here that grows until memory runs out.
      live?.pause();
      reply.raw.once('drain', () => live?.resume());
    };

    /*
     * The socket closing is the ONLY signal there is that a page has gone: a closed tab, a
     * reloaded page, a browser that quit. It can come before there is anything to stop, because a
     * sign-in program takes its time. `finished` tells it apart from the close this route performs
     * itself when the stream has ended normally.
     */
    let live: LiveStream | undefined;
    const held = hold(resolved.value.runId, reply);
    if (held === undefined) return reply;
    let why: 'stopped' | 'disconnected' = 'stopped';
    reply.raw.on('close', () => {
      why = 'disconnected';
      held.stop.abort();
      if (!finished) void live?.stop(why);
    });
    try {
      live = await startStream({
        ...await requestOf(deps, resolved.value),
        signal: held.stop.signal,
        output,
        ...(size !== null && { terminal: size }),
      }, (frame) => {
        write(frame.type === 'ended' && check !== undefined ? { ...frame, tests: check(frame) } : frame);
      }, async (receipt) => {
        /*
         * The last step of ending, awaited inside `stop()`: the run is remembered and the response
         * is closed before anything that stopped this stream believes it has finished. Remembering
         * BEFORE the close also means a client that has read the `ended` frame and seen the body
         * finish can read the run out of history; the other order left a window where it could not.
         */
        await remember(receipt, origin, check?.(receipt));
        finished = true;
        reply.raw.end();
      });
    } catch (e) {
      if (e instanceof RefusedError) {
        return e.kind === 'confirmation-required'
          ? reply.code(409).send({ error: e.kind, reason: e.reason, argv: [...e.argv], ...asked(target, argv, pipe, manifest) })
          : reply.code(403).send({ error: e.kind, reason: e.reason });
      }
      throw e;
    } finally {
      held.over();
    }
    streams.add(live);
    if (held.stop.signal.aborted) void live.stop(why);
    /*
     * Dropped at the START of a stream rather than at its end, which is where `POST /v1/run` drops
     * it. A stream ends when the user says so, which may be an hour later, and a cached catalogue
     * held for that hour because the command that might have changed it had not finished yet would
     * be the wrong way round. Same coarse rule, same pure `classify` on the same frozen argv.
     */
    if (changes) invalidateCapabilities(target.id);

    reply.hijack();
    reply.raw.socket?.setNoDelay(true);
    reply.raw.writeHead(200, {
      'content-type': 'application/x-ndjson',
      // Nothing about a live stream may be stored by anything between here and the page.
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const queued = pending;
    pending = null;
    for (const frame of queued) write(frame);

    // Nothing after this: the response is ended and the run remembered by the `onEnd` above, which
    // `done` resolving means has already happened.
    await live.done.catch(() => undefined);
    return reply;
  });

  /**
   * Stop one stream. A POST, and by id: this is a button, not something a prefetch may do, and
   * stopping "the current stream" would be ambiguous the moment a second page is open.
   *
   * Answers once the child is gone, not once the signal is sent, so a caller that stops a stream
   * and then counts processes gets the answer it expects.
   */
  app.post('/v1/streams/:id/stop', async (req, reply) => {
    const { id } = req.params as { id: string };
    const live = streams.get(id);
    if (live === undefined) return reply.code(404).send({ error: 'not-found', reason: 'no stream with that id is running' });
    await live.stop('stopped');
    return reply.code(200).send({ stopped: id });
  });

  /** What somebody typed. Neither logged nor kept: the next thing typed may be a password. */
  app.post('/v1/streams/:id/input', async (req, reply) => {
    const terminal = terminalOf(req, reply);
    if (terminal === undefined) return reply;
    const data = isRecord(req.body) ? req.body.data : undefined;
    if (typeof data !== 'string') return reply.code(400).send({ error: 'bad-request', reason: 'data must be the text that was typed' });
    terminal.write(data);
    return reply.code(204).send();
  });

  app.post('/v1/streams/:id/size', async (req, reply) => {
    const terminal = terminalOf(req, reply);
    if (terminal === undefined) return reply;
    const size = readSize(req.body);
    if (size === null) return reply.code(400).send({ error: 'bad-request', reason: 'cols and rows must be whole numbers from 1 to 1000' });
    terminal.resize(size);
    return reply.code(204).send();
  });

  /** The terminal of the stream a request names, or undefined with the answer already sent. */
  function terminalOf(req: FastifyRequest, reply: FastifyReply): LiveStream['terminal'] {
    const live = streams.get((req.params as { id: string }).id);
    if (live === undefined) void reply.code(404).send({ error: 'not-found', reason: 'no stream with that id is running' });
    else if (live.terminal === undefined) void reply.code(409).send({ error: 'no-terminal', reason: 'this command does not read what is typed' });
    return live?.terminal;
  }

  /** The pages that are open. They hear what nobody asked for, such as a program that wants a code. */
  const listeners = new Set<FastifyReply>();

  /** One long answer, a line of JSON for each thing that happens: `POST /v1/stream` says why not a socket. */
  app.get('/v1/events', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    reply.raw.flushHeaders();
    listeners.add(reply);
    const leave = signIns.watch((frame) => reply.raw.write(`${JSON.stringify(frame)}\n`));
    reply.raw.once('close', () => { leave(); listeners.delete(reply); });
    return reply;
  });

  /** For who can't listen, or doesn't want to be asked: the CLI shows what a program says while it waits. */
  app.get('/v1/sign-ins', async (_req, reply) => reply.code(200).send({ signIns: signIns.list() }));

  /** What is typed goes to the program that asked. Neither logged nor kept: it may well be a password. */
  app.post('/v1/sign-ins/:id/input', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    const data = isRecord(req.body) ? req.body.data : undefined;
    if (typeof data !== 'string') return reply.code(400).send({ error: 'bad-request', reason: 'data must be the text that was typed' });
    it.write(data);
    return reply.code(204).send();
  });

  app.post('/v1/sign-ins/:id/size', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    const size = readSize(req.body);
    if (size === null) return reply.code(400).send({ error: 'bad-request', reason: 'cols and rows must be whole numbers from 1 to 1000' });
    it.resize(size);
    return reply.code(204).send();
  });

  app.post('/v1/sign-ins/:id/stop', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    await it.stop();
    return reply.code(200).send({ stopped: it.id });
  });

  /** Opens a link in the browser, if it is one the program gave. No other text on the screen gets there. */
  app.post('/v1/sign-ins/:id/open', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    const link = isRecord(req.body) ? req.body.link : undefined;
    if (typeof link !== 'string' || !it.links.includes(link)) return reply.code(400).send({ error: 'bad-request', reason: 'that is not a link this program gave' });
    if (opts.openLink === undefined) return reply.code(503).send({ error: 'no-browser', reason: 'this service was started without a way to open a browser' });
    await opts.openLink(link);
    return reply.code(204).send();
  });

  /** The sign-in a request names, or undefined with the answer already sent. */
  function signInOf(req: FastifyRequest, reply: FastifyReply): OpenSignIn | undefined {
    const it = signIns.get((req.params as { id: string }).id);
    if (it === undefined) void reply.code(404).send({ error: 'not-found', reason: 'nobody is signing in with that id' });
    return it;
  }

  /** What is running right now. The command and when it started; never any of its output. */
  app.get('/v1/streams', async (_req, reply) => reply.code(200).send({ streams: streams.list() }));

  /**
   * Nothing this service started outlives it. `close()` is what the desktop app's `before-quit`
   * reaches (it SIGTERMs the engine, and `main.ts` turns that into this), what Ctrl-C reaches, and
   * what every test reaches -- so this one hook covers the window closing, the terminal closing
   * and the process being asked to stop. Each stream's own `stop` ends its kubectl and its layer A
   * before this resolves.
   */
  app.addHook('preClose', async () => {
    for (const held of running.values()) held.stop.abort();
    for (const reply of listeners) reply.raw.end();
    await signIns.stopAll();
    await Promise.all([streams.stopAll('service-stopped'), ...[...running.values()].map((held) => held.done)]);
  });

  /**
   * Recent runs, newest first. Summaries only: no env, no PATH, no output.
   *
   * `?collection=` and `?request=` narrow it to the runs one saved request produced, which is how
   * a collection shows its own history without a receipt ever being written into one. An id that
   * is not an id is a 400 rather than an empty list: "no runs" and "you asked wrongly" are
   * different answers and a page can act on each.
   */
  app.get('/v1/runs', async (req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    const query = req.query as { limit?: string; collection?: string; request?: string };
    const raw = Number(query.limit);
    const limit = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LIST;
    const where: RunFilter = {};
    if (query.collection !== undefined) {
      if (!isWorkspaceId(query.collection)) {
        return reply.code(400).send({ error: 'bad-request', reason: 'collection must be the id of a stored collection' });
      }
      where.collectionId = query.collection;
    }
    if (query.request !== undefined) {
      if (!isItemId(query.request)) {
        return reply.code(400).send({ error: 'bad-request', reason: 'request must be the id of an item in a collection' });
      }
      where.requestId = query.request;
    }
    return reply.code(200).send({ runs: await listRuns(opts.historyDir, limit, where) });
  });

  /**
   * Where data lives and how much of it there is: the read-only half of the preferences window's
   * storage pane. Separate from `GET /v1/prefs` so that what is STORED and what is DERIVED are
   * not mixed into one document a `PUT` would then have to reject half of.
   */
  app.get('/v1/storage', async (_req, reply) => {
    const prefs = opts.prefs;
    if (prefs === undefined) return reply.code(503).send({ error: 'prefs-not-configured' });
    const { keep } = await prefs.read();
    return reply.code(200).send({
      ...prefs.locations(),
      // Where the user's own files are. Null rather than absent when the service was started
      // without a workspace, so the pane says "nowhere" instead of showing a stale path.
      collectionsDir: opts.workspace?.collectionsDir ?? null,
      environmentsDir: opts.workspace?.environmentsDir ?? null,
      keep,
      maxKeep: MAX_KEEP,
      runs: opts.historyDir === undefined ? null : (await listRuns(opts.historyDir, MAX_LIST)).length,
      historyConfigured: opts.historyDir !== undefined,
    });
  });

  /**
   * Delete every stored run. Explicit, and a POST: this is the "clear history" control in the
   * preferences window, and it is not something a prefetch or a stray GET may do.
   */
  app.post('/v1/runs/clear', async (_req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    return reply.code(200).send({ cleared: await clearRuns(opts.historyDir) });
  });

  /* ------------------------------------------------------------------ the workspace */

  /**
   * One place that turns a `WorkspaceError` into a status, so eleven routes cannot disagree about
   * what a conflict is. The `kind` is read; the message is passed through for a person and is
   * never parsed.
   *
   * `invalid` is 422 rather than 400 on purpose: it always means **a collection document cannot be
   * read**, never that the request was malformed, since a request body is validated before the
   * store is called. For most of these routes that document is a file somebody hand-edited; for
   * `POST /v1/collections/import` it is the file in the body. A 400 would tell the page the
   * request was wrong when the thing that is wrong is the document, and the page would then show
   * the wrong sentence.
   */
  const STATUS: Readonly<Record<WorkspaceErrorKind, { code: number; error: string }>> = {
    'bad-id': { code: 400, error: 'bad-request' },
    'not-found': { code: 404, error: 'not-found' },
    invalid: { code: 422, error: 'unreadable-file' },
    'too-large': { code: 413, error: 'too-large' },
    conflict: { code: 409, error: 'stale-revision' },
  };

  /** Run `fn`, answering a `WorkspaceError` with its status. Anything else is still a 500. */
  async function workspaceReply<T>(
    reply: FastifyReply,
    fn: (where: { collectionsDir: string; environmentsDir: string }) => Promise<T>,
    success = 200,
  ): Promise<unknown> {
    const where = opts.workspace;
    if (where === undefined) return reply.code(503).send({ error: 'workspace-not-configured' });
    try {
      return reply.code(success).send(await fn(where));
    } catch (e) {
      if (!(e instanceof WorkspaceError)) throw e;
      const { code, error } = STATUS[e.kind];
      return reply.code(code).send({ error, reason: e.message });
    }
  }

  /**
   * How much JSON one collection may arrive as.
   *
   * Three times the file cap because a manifest's newlines each become two characters as JSON, and
   * a collection that fits on disk has to fit through the wire or it could be read and never saved
   * again. Fastify's default is one megabyte and applies before any handler runs, so without this
   * the answer to saving a full collection would be a 413 with no reason in it.
   */
  const COLLECTION_BODY_LIMIT = 3 * MAX_COLLECTION_BYTES;

  const idOf = (req: { params: unknown }): string => (req.params as { id: string }).id;

  /**
   * The window a listing route was asked for.
   *
   * A query string is text, so `limit=abc` is not a number and must not become `NaN` and then a
   * page of nothing. Anything unreadable falls back to the default and the answer echoes what was
   * actually used, which is also what `workspace.ts` does with a value out of range: a sidebar
   * cannot page correctly against numbers it only thinks it sent.
   */
  const pageOf = (req: { query: unknown }): Page => {
    const q = isRecord(req.query) ? req.query : {};
    const num = (v: unknown, fallback: number): number => {
      const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
      return Number.isFinite(n) ? n : fallback;
    };
    return {
      offset: num(q.offset, 0),
      limit: num(q.limit, DEFAULT_PAGE),
      // An id that is not one this app would open simply is not in the directory, so it finds
      // nothing and the offset stands. It never becomes a path: `listCollections` compares it
      // against names `readdir` returned and does nothing else with it.
      ...(typeof q.around === 'string' && isWorkspaceId(q.around) && { around: q.around }),
    };
  };

  /**
   * One page of what is saved, with a count per kind. Not the items: those can be megabytes.
   *
   * `total` travels with every page and costs one `readdir`, because a collection missing from a
   * sidebar reads exactly like one that was deleted. `offset` and `limit` are echoed as applied,
   * not as asked for.
   */
  app.get('/v1/collections', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const { entries, ...window } = await listCollections(where.collectionsDir, pageOf(req));
      return { collections: entries, ...window };
    }));

  /**
   * Create one. Either `{ name }` for an empty collection, or `{ collection }` for a whole one —
   * which is what the page sends after an ingest, so what the cluster produced lands on disk in
   * one step instead of being created and then immediately replaced.
   *
   * The id is this service's, derived from the name and never taken from the caller: it becomes a
   * filename. A create cannot overwrite an existing collection (see `createCollection`).
   */
  app.post('/v1/collections', { bodyLimit: COLLECTION_BODY_LIMIT }, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const parsed = parseCollection(
      raw.collection ?? { schema: 1, name: raw.name, items: [] },
    );
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-collection', reason: parsed.error });
    return workspaceReply(reply, (where) => createCollection(where.collectionsDir, parsed.value), 201);
  });

  app.get('/v1/collections/:id', async (req, reply) =>
    workspaceReply(reply, (where) => readCollection(where.collectionsDir, idOf(req))));

  /**
   * Replace one. The body carries the `rev` the caller last read, and a stale one is refused with
   * 409 rather than overwriting — so an edit made in a text editor while the page held an older
   * copy is not lost. The caller reloads and applies its change again.
   */
  app.put('/v1/collections/:id', { bodyLimit: COLLECTION_BODY_LIMIT }, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.rev !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold rev and collection' });
    }
    const parsed = parseCollection(raw.collection);
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-collection', reason: parsed.error });
    return workspaceReply(reply, (where) =>
      writeCollection(where.collectionsDir, idOf(req), parsed.value, raw.rev as string));
  });

  app.delete('/v1/collections/:id', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const gone = await deleteCollection(where.collectionsDir, idOf(req));
      if (!gone) throw new WorkspaceError('not-found', 'no collection with that id');
      return { deleted: idOf(req) };
    }));

  /**
   * One collection as the file it already is, for sending to somebody.
   *
   * The BYTES on disk, not a re-serialisation: see `readCollectionBytes`. The filename in
   * `content-disposition` is the id and never the display name, because an id has been through
   * `isWorkspaceId` and holds no quote, no separator and no newline — a header built from a name
   * somebody typed is a header somebody else chose.
   *
   * It carries whatever a collection carries, which for an ingested one is cluster data the user
   * may not have read. It carries no receipt and no run: nothing of that kind is ever written
   * into one of these files.
   */
  app.get('/v1/collections/:id/file', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const { id, bytes } = await readCollectionBytes(where.collectionsDir, idOf(req));
      return reply
        .header('content-type', 'application/yaml; charset=utf-8')
        .header('content-disposition', `attachment; filename="${id}${COLLECTION_FILE_SUFFIX}"`)
        .send(bytes);
    }));

  /**
   * Take a collection file from outside and store it.
   *
   * `text` is the file; `id` is optional and is the stem of the filename it arrived as, so a file
   * exported from this app keeps the id it had when that id is free — which makes a re-import of
   * something you already have a refusal by id rather than a second copy you cannot tell from the
   * first. A 409 is that refusal, and the way forward is the same request without an `id`.
   *
   * The body limit is the collection one for the reason every route taking a whole collection
   * raises it: Fastify's default megabyte applies before this handler runs and would answer a
   * legal collection with a 413 carrying no reason at all.
   */
  app.post('/v1/collections/import', { bodyLimit: COLLECTION_BODY_LIMIT }, async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.text !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold text, the collection file' });
    }
    // Its own error code, not `bad-request`: the page offers the stem of the filename it was
    // handed, and a stem an operating system appended " (1)" to is nothing a user can act on. The
    // page reads this code and imports again without an id, which is the only reason it can tell
    // this refusal from a malformed body without holding a second opinion about what an id may be.
    if (raw.id !== undefined && (typeof raw.id !== 'string' || !isWorkspaceId(raw.id))) {
      return reply.code(400).send({ error: 'bad-id', reason: 'id must be the stem of a filename this app would open' });
    }
    const text = raw.text;
    const id = raw.id;
    return workspaceReply(
      reply,
      (where) => importCollection(where.collectionsDir, text, ...(typeof id === 'string' ? [{ id }] : [])),
      201,
    );
  });

  /**
   * Move one item inside a collection: to another folder, to another place in the order, or both.
   *
   * **A move is not a save and does not refuse a stale revision.** `PUT` is handed a whole
   * document and cannot tell which part of it the caller meant, so a stale `rev` there means the
   * other writer's edit would be thrown away. A move names an item and an anchoring item, so it
   * can be applied to the file as it stands without losing anything — and it is, with `reapplied`
   * saying the file had changed so the page can re-read and tell the user. Two windows on one
   * engine is the normal case and a drop that silently lost is the outcome to design against.
   */
  app.post('/v1/collections/:id/move', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.rev !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold rev and itemId' });
    }
    if (!isItemId(raw.itemId)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'itemId must be the id of an item in this collection' });
    }
    if (raw.before !== undefined && !isItemId(raw.before)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'before must be the id of an item in this collection' });
    }
    // The same predicate the parser holds a saved folder to. A move that wrote a label a save
    // would then refuse would leave a file this app cannot read, and the refusal belongs here
    // where it is the REQUEST that is wrong, rather than arriving as 422 for an unreadable file.
    if (raw.folder !== undefined && !isFolderLabel(raw.folder)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'folder must be a label of up to four parts, not a path' });
    }
    const move: ItemMove = {
      itemId: raw.itemId,
      ...(typeof raw.folder === 'string' && { folder: raw.folder }),
      ...(typeof raw.before === 'string' && { before: raw.before }),
    };
    const rev = raw.rev;
    return workspaceReply(reply, (where) => moveItem(where.collectionsDir, idOf(req), rev, move));
  });

  /** The environments, by name and variable NAMES. Never the values: see `listEnvironments`. */
  app.get('/v1/environments', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const { entries, ...window } = await listEnvironments(where.environmentsDir, pageOf(req));
      return { environments: entries, ...window };
    }));

  app.post('/v1/environments', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    const parsed = parseEnvironment(raw.environment ?? { schema: 1, name: raw.name, values: {} });
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-environment', reason: parsed.error });
    return workspaceReply(reply, (where) => createEnvironment(where.environmentsDir, parsed.value), 201);
  });

  /** One environment, values included. Local UI only, behind the bearer, like a receipt's env. */
  app.get('/v1/environments/:id', async (req, reply) =>
    workspaceReply(reply, (where) => readEnvironment(where.environmentsDir, idOf(req))));

  app.put('/v1/environments/:id', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw) || typeof raw.rev !== 'string') {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold rev and environment' });
    }
    const parsed = parseEnvironment(raw.environment);
    if ('error' in parsed) return reply.code(400).send({ error: 'bad-environment', reason: parsed.error });
    return workspaceReply(reply, (where) =>
      writeEnvironment(where.environmentsDir, idOf(req), parsed.value, raw.rev as string));
  });

  app.delete('/v1/environments/:id', async (req, reply) =>
    workspaceReply(reply, async (where) => {
      const gone = await deleteEnvironment(where.environmentsDir, idOf(req));
      if (!gone) throw new WorkspaceError('not-found', 'no environment with that id');
      return { deleted: idOf(req) };
    }));

  /** One stored run. It carries the receipt's env and PATH (home paths): local UI only. */
  app.get('/v1/runs/:id', async (req, reply) => {
    if (opts.historyDir === undefined) return reply.code(503).send({ error: 'history-not-configured' });
    try {
      return reply.code(200).send(shaped(await readRun(opts.historyDir, (req.params as { id: string }).id)));
    } catch {
      return reply.code(404).send({ error: 'unknown-run' });
    }
  });

  return app;
}

export async function start(opts: ServiceOptions): Promise<{
  /** The address the socket actually bound, as reported by the OS. */
  address: string;
  port: number;
  url: string;
  close(): Promise<void>;
}> {
  const app = createService(opts);
  await app.listen({ host: opts.bindHost, port: opts.port ?? 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr !== 'object') throw new Error('service is not listening on a TCP port');
  return {
    address: addr.address,
    port: addr.port,
    url: `http://${opts.bindHost}:${addr.port}`,
    close: () => app.close(),
  };
}
