/** One value in a JSON or YAML document: finding it by its path, and the path by where it is on the screen. */

import { isMap, isNode, isScalar, isSeq, parse as parseYaml, parseDocument } from 'yaml';
import { isVariableName, MAX_VALUE_LENGTH } from './command.js';
import { isString } from './json.js';
import { redactText, WITHHELD } from './trace.js';

export const NO_DOCUMENT = 'the output is not JSON or YAML; add -o json to the command';

export function readDocument(text: string): object | undefined {
  for (const read of [JSON.parse, parseYaml] as ((t: string) => unknown)[]) {
    try {
      const doc = read(text);
      if (typeof doc === 'object' && doc !== null) return doc;
    } catch { /* not that, then */ }
  }
  return undefined;
}

/** One step of a path: a name, a position, every one of them, or the ones in which something is so. */
type Step = string | number | { where?: Step[]; is?: string };

/**
 * `.items[*].status.phase`, the part of kubectl's own jsonpath that picks a value. Its braces are
 * welcome, and so are both its ways to write a name with dots in it: `['a.b']` and `a\.b`. Of its
 * filters it knows the one that finds a condition: `[?(@.type=='Ready')]`.
 */
export function readPath(text: string): Step[] | null {
  const rest = text.trim().replace(/^\{(.*)\}$/s, '$1').replace(/^\$/, '');
  const step = /\.((?:\\.|[^.[\]\\])+)|\[(-?\d+)\]|\[(\*)\]|\[(?:'([^']+)'|"([^"]+)")\]|\[\?\(@([^=\s]+)\s*==\s*(?:'([^']*)'|"([^"]*)"|([\w.-]+))\)\]/y;
  const steps: Step[] = [];
  while (step.lastIndex < rest.length) {
    const m = step.exec(rest);
    if (m === null) return null;
    if (m[6] !== undefined) {
      const where = readPath(m[6]);
      if (where === null) return null;
      steps.push({ where, is: m[7] ?? m[8] ?? m[9]! });
    } else if (m[3] !== undefined || m[1] === '*') steps.push({});
    else if (m[2] !== undefined) steps.push(Number(m[2]));
    else steps.push(m[4] ?? m[5] ?? m[1]!.replace(/\\(.)/g, '$1'));
  }
  return steps.length === 0 ? null : steps;
}

export function valuesAt(from: unknown, steps: readonly Step[]): unknown[] {
  let found = [from];
  for (const step of steps) {
    found = found.flatMap((v): unknown[] => {
      if (typeof v !== 'object' || v === null) return [];
      if (typeof step === 'object') {
        const { where, is } = step;
        return Object.values(v).filter((one) => where === undefined || valuesAt(one, where).some((x) => String(x) === is));
      }
      if (Array.isArray(v)) return typeof step === 'number' ? v.slice(step, step === -1 ? undefined : step + 1) : [];
      return Object.hasOwn(v, step) ? [(v as Record<string, unknown>)[step]] : [];
    });
  }
  return found.filter((v) => v !== null && v !== undefined);
}

/** What a variable can hold: one value, on one line, that is not hidden. */
export function forVariable(values: readonly unknown[], path: string): { value: string } | { why: string } {
  if (values.length === 0) return { why: `there is nothing at ${path}` };
  if (values.length > 1) return { why: `there are ${values.length} values at ${path}, and a variable holds one` };
  if (typeof values[0] === 'object') return { why: `there is more than one value in ${path}` };
  const value = String(values[0]);
  if (value.trim() === '') return { why: 'it is empty' };
  if (value.includes(WITHHELD)) return { why: 'it is hidden, and what is hidden is not kept' };
  if (value.length > MAX_VALUE_LENGTH) return { why: 'it is too long' };
  if (/[\r\n]/.test(value)) return { why: 'it is more than one line' };
  return /\p{Cc}/u.test(value) ? { why: 'there are characters in it that are no text' } : { value };
}

/** A piece of an output as somebody selected it. It can be from a command that still runs, and nobody has looked through that. */
export function pieceOf(text: string): { value: string } | { why: string } {
  return redactText(text, { secretContext: false }).redacted.length > 0 ? { why: 'it looks like a password or a token, and those are not kept' }
    : forVariable([text.trim()], 'it');
}

/* ------------------------------------------------------------------ pointing at one */

/** The path of the value at this place in the text, the value, and what to call it. Or why there is none. */
export function pathAt(text: string, offset: number): { path: string; value: string; name: string } | { why: string } {
  const doc = parseDocument(text);
  if (doc.errors.some((e) => e.code === 'MULTIPLE_DOCS')) return { why: 'there is more than one document in it, and a path is about one' };
  if (doc.errors.length > 0 || isScalar(doc.contents)) return { why: NO_DOCUMENT };
  // In front of the words on a line is still that line.
  const line = text.lastIndexOf('\n', offset - 1) + 1;
  const words = line + /^(?:[ \t]|- )*/.exec(text.slice(line, line + 1000))![0].length;
  const steps = stepsTo(doc.contents, Math.max(offset, words));
  const path = steps.map(written).join('');
  if (path === '') return { why: 'there is no value there' };
  const document = readDocument(text);
  const found = forVariable(valuesAt(document, readPath(path) ?? []), path);
  return 'why' in found ? found : { path, value: found.value, name: nameFor(document, steps) };
}

/** The way down to the last thing that starts at this place or before it. */
function stepsTo(node: unknown, offset: number): (string | number)[] {
  const started = (n: unknown): boolean => isNode(n) && n.range != null && n.range[0] <= offset;
  if (isMap(node)) {
    const pair = node.items.findLast((p) => started(p.key));
    return pair === undefined ? [] : [String(pair.key), ...stepsTo(pair.value, offset)];
  }
  const at = isSeq(node) ? node.items.findLastIndex(started) : -1;
  return at === -1 ? [] : [at, ...stepsTo((node as { items: unknown[] }).items[at], offset)];
}

/** The way `readPath` reads back as this one step. */
function written(step: string | number): string {
  if (typeof step === 'number') return `[${step}]`;
  if (!/[.[\]\\\s]|^\*$/.test(step)) return `.${step}`;
  if (!step.includes("'")) return `['${step}']`;
  return step.includes('"') ? `.${step.replace(/[.[\]\\]/g, '\\$&')}` : `["${step}"]`;
}

/** What somebody would call it: the name of a Pod is `pod`, its `nodeName` is `node`, an image is `image`. */
function nameFor(document: unknown, steps: readonly (string | number)[]): string {
  const [before, last] = steps.slice(-2);
  if (before === 'metadata' && last === 'namespace') return 'ns';
  const [kind] = before === 'metadata' && last === 'name' ? valuesAt(document, [...steps.slice(0, -2), 'kind']) : [];
  const word = isString(kind) ? kind.toLowerCase() : (steps.findLast(isString) ?? '').split(/[./]/).at(-1)!.replace(/(?<=.)Name$/, '');
  return isVariableName(word) ? word : 'value';
}
