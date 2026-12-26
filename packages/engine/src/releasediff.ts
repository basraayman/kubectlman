/** What a Helm command would change: the manifest a release has now next to the one it would get. */
import { parseDocument, stringify } from 'yaml';

export type ObjectChange = { kind: string; name: string; namespace?: string; what: 'added' | 'changed' | 'removed' | 'runs' };

type Fields = Record<string, unknown>;
type Part = { text: string; key: string; kind: string; name: string; namespace: string; object?: Fields };

const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null;

/** Undefined for what is no YAML, or is made to be too much of it. */
function read(text: string): Fields | undefined {
  try {
    const doc = parseDocument(text, { uniqueKeys: false });
    const object: unknown = doc.errors.length === 0 ? doc.toJS() : undefined;
    return isFields(object) ? object : undefined;
  } catch {
    return undefined;
  }
}

const partsOf = (manifest: string): Part[] => manifest.split(/^---[ \t]*$/m).filter((t) => t.replace(/^\s*#.*$/gm, '').trim() !== '').map((text) => {
  const object = read(text);
  const metadata = isFields(object?.metadata) ? object.metadata : {};
  const [kind, name, namespace] = [object?.kind, metadata.name, metadata.namespace].map((v) => String(v ?? '')) as [string, string, string];
  // One that cannot be read is told apart by its text.
  return { text: `${text.trim()}\n`, key: object === undefined ? text : `${kind}/${namespace}/${name}`, kind, name, namespace, ...(object && { object }) };
});

/**
 * A part as it may be shown. A Secret is made again from the few fields that say which one it is, so
 * that a value in a comment or in a field nobody thought of does not come along.
 */
function shown(part: Part, other: Part | undefined, changed: string): string {
  const { object } = part;
  if (object === undefined) return '# not shown: this could not be read as YAML\n';
  if (part.kind !== 'Secret') return JSON.stringify(object).includes('"kind":"Secret"') ? '# not shown: there is a Secret in this one\n' : part.text;
  const hidden = (now: unknown, was: unknown): unknown => {
    if (now === undefined || now === null) return undefined;
    if (!isFields(now)) return '(hidden)';
    return Object.fromEntries(Object.entries(now).map(([key, value]) => [key, isFields(was) && key in was && was[key] !== value ? changed : '(hidden)']));
  };
  const [metadata, old] = [part, other].map((p) => (isFields(p?.object?.metadata) ? p.object.metadata : {})) as [Fields, Fields];
  return stringify({
    apiVersion: object.apiVersion, kind: 'Secret',
    metadata: { name: metadata.name, namespace: metadata.namespace, labels: metadata.labels, annotations: hidden(metadata.annotations, old.annotations) },
    type: object.type, immutable: object.immutable,
    data: hidden(object.data, other?.object?.data), stringData: hidden(object.stringData, other?.object?.stringData),
  });
}

const change = (p: Part, what: ObjectChange['what']): ObjectChange =>
  ({ kind: p.kind || 'something', name: p.name || 'that could not be read', ...(p.namespace !== '' && { namespace: p.namespace }), what });

/** The hooks that a command starts, such as a Job that changes a database. They are in no manifest of a release. */
export function hooksFor(command: string, hooks: string): ObjectChange[] {
  const event = command === 'uninstall' ? 'delete' : command;
  return partsOf(hooks).filter(({ object }) => {
    const metadata = isFields(object?.metadata) ? object.metadata : {};
    const when = isFields(metadata.annotations) ? String(metadata.annotations['helm.sh/hook'] ?? '') : '';
    return object === undefined || when.split(',').some((w) => [`pre-${event}`, `post-${event}`].includes(w.trim()));
  }).map((p) => change(p, 'runs'));
}

export function compareManifests(before: string, after: string): { before: string; after: string; objects: ObjectChange[] } {
  const [old, now] = [partsOf(before), partsOf(after)];
  const [inOld, inNow] = [old, now].map((parts) => new Map(parts.map((p) => [p.key, p]))) as [Map<string, Part>, Map<string, Part>];
  return {
    before: old.map((p) => shown(p, inNow.get(p.key), '(hidden)')).join('---\n'),
    after: now.map((p) => shown(p, inOld.get(p.key), '(hidden, changed)')).join('---\n'),
    objects: [
      ...now.filter((p) => inOld.get(p.key)?.text !== p.text).map((p) => change(p, inOld.has(p.key) ? 'changed' : 'added')),
      ...old.filter((p) => !inNow.has(p.key)).map((p) => change(p, 'removed')),
    ],
  };
}
