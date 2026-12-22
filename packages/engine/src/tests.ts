/**
 * Checks on what a command did: its exit code, its output, a value in its JSON.
 *
 * They are data and not scripts, so a collection from somebody else can be read before it is run and
 * cannot do anything but compare.
 *
 * They look at the copy of the output that history keeps, with credentials taken out. A failed check
 * quotes what it found, and that sentence goes to the page, the CLI, the history and an assistant.
 */

import vm from 'node:vm';
import { parse as parseYaml } from 'yaml';
import type { Receipt } from './run.js';

/** What a check can be about, and what it can say about each. The page draws its lists from this. */
export const TEST_KINDS = {
  exit: { label: 'exit code', ops: ['is', 'is not', 'above', 'below'] },
  output: { label: 'output', ops: ['contains', 'does not contain', 'matches', 'is', 'is not'] },
  errors: { label: 'errors', ops: ['contains', 'does not contain', 'matches', 'is', 'is not'] },
  json: { label: 'JSON value', ops: ['is', 'is not', 'contains', 'does not contain', 'matches', 'above', 'below', 'exists', 'does not exist'] },
  time: { label: 'time in ms', ops: ['below', 'above'] },
} as const;

type Of = keyof typeof TEST_KINDS;
type Op = (typeof TEST_KINDS)[Of]['ops'][number];

/** One check as it is saved. `path` is for `json` only; `value` is absent for the two about existing. */
export type Test = { of: Of; path?: string; op: Op; value?: string };

export type TestResult = { name: string; ok: boolean; why?: string };

/** What a check needs of a receipt. A command that streams has no output here: it is not kept. */
export type Checked = Pick<Receipt, 'exitCode' | 'durationMs' | 'stream'> & Partial<Pick<Receipt, 'stdout' | 'stderr' | 'redaction'>>;

export const MAX_TESTS = 50;
const MAX_TEXT = 1000;
const PATTERN_MS = 250;

/* ------------------------------------------------------------------ reading them */

const EXISTS: ReadonlySet<string> = new Set(['exists', 'does not exist']);
const NUMERIC: ReadonlySet<string> = new Set(['above', 'below']);

export function parseTests(raw: unknown): { value: Test[] } | { error: string } {
  if (raw === undefined) return { value: [] };
  if (!Array.isArray(raw)) return { error: 'tests must be a list' };
  if (raw.length > MAX_TESTS) return { error: `a command can have up to ${MAX_TESTS} tests` };
  const value: Test[] = [];
  for (const [i, one] of raw.entries()) {
    const test = parseTest(one);
    if (typeof test === 'string') return { error: `test ${i + 1}${test}` };
    value.push(test);
  }
  return { value };
}

function parseTest(raw: unknown): Test | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ' is not a mapping';
  const { of, op, path, value } = raw as Record<string, unknown>;
  if (typeof of !== 'string' || !Object.hasOwn(TEST_KINDS, of)) {
    return ` can be about ${Object.keys(TEST_KINDS).join(', ')}, not ${JSON.stringify(of)}`;
  }
  const ops: readonly string[] = TEST_KINDS[of as Of].ops;
  if (typeof op !== 'string' || !ops.includes(op)) return `: ${of} can be ${ops.join(', ')}, not ${JSON.stringify(op)}`;
  const test: Test = { of: of as Of, op: op as Op };
  if (of === 'json') {
    if (typeof path !== 'string' || path.trim() === '' || path.length > MAX_TEXT) return ' needs a path, such as .status.phase';
    if (readPath(path) === null) return `: ${path} is not a path; write one such as .items[0].status.phase`;
    test.path = path.trim();
  }
  if (EXISTS.has(op)) return test;
  // A person writes `value: 3` in the file and means the 3 that kubectl prints. Only `is` can be about nothing.
  if (!['string', 'number', 'boolean'].includes(typeof value) || String(value).length > MAX_TEXT
    || (value === '' && !op.startsWith('is'))) return ' needs a value';
  test.value = String(value);
  if (test.value.includes('{{')) return test;
  if ((NUMERIC.has(op) || of === 'exit') && (test.value.trim() === '' || Number.isNaN(Number(test.value)))) return ' needs a number';
  if (op === 'matches') {
    try { new RegExp(test.value, 'm'); } catch (e) { return `: that is not a pattern: ${(e as Error).message}`; }
  }
  return test;
}

/** One step of a path: a name, a position, every one of them, or the ones in which something is so. */
type Step = string | number | { where?: Step[]; is?: string };

/**
 * `.items[*].status.phase`, the part of kubectl's own jsonpath that picks a value. Its braces are
 * welcome, and so are both its ways to write a name with dots in it: `['a.b']` and `a\.b`. Of its
 * filters it knows the one that finds a condition: `[?(@.type=='Ready')]`.
 */
function readPath(text: string): Step[] | null {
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

function valuesAt(from: unknown, steps: readonly Step[]): unknown[] {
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

/* ------------------------------------------------------------------ checking */

/**
 * Every check, in order. A last one is added when none is about the exit code: without it, a command
 * that failed could pass because nobody thought of asking.
 */
export function checkResult(tests: readonly Test[], ran: Checked, vars: Readonly<Record<string, string>> = {}): TestResult[] {
  const all = tests.some((t) => t.of === 'exit') ? tests : [...tests, { of: 'exit', op: 'is', value: '0' } as const];
  return all.map((t) => {
    const test: Test = {
      ...t,
      ...(t.value !== undefined && {
        value: t.value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, name: string) => (Object.hasOwn(vars, name) ? vars[name]! : whole)),
      }),
    };
    const why = check(test, ran);
    return { name: nameOf(test), ok: why === undefined, ...(why !== undefined && { why }) };
  });
}

function nameOf({ of, path, op, value }: Test): string {
  const what = `${path ?? TEST_KINDS[of].label} ${NUMERIC.has(op) ? 'is ' : ''}${op}`;
  return value === undefined ? what : `${what} ${value === '' ? 'empty' : quote(value)}`;
}

const quote = (v: unknown): string => {
  const text = (typeof v === 'string' ? v : JSON.stringify(v)).trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
};

/** Undefined when it holds, and otherwise why it does not. */
function check(test: Test, ran: Checked): string | undefined {
  if (test.of === 'exit') {
    if (ran.exitCode === null) return 'it did not finish';
    return compare(test, ran.exitCode);
  }
  if (test.of === 'time') return compare(test, ran.durationMs);

  const name = test.of === 'errors' ? 'stderr' : 'stdout';
  const text = ran[name];
  if (ran.stream !== undefined || text === undefined) return 'live output is not kept, so it cannot be tested';
  if (ran.redaction?.[name].withheld !== undefined) return 'this output is hidden, so it cannot be tested';
  if (test.of !== 'json') return compare(test, text.trim());

  const parsed = readDocument(text);
  if (parsed === undefined) return 'the output is not JSON or YAML; add -o json to the command';
  const values = valuesAt(parsed, readPath(test.path!) ?? []);
  if (test.op === 'does not exist') return values.length === 0 ? undefined : `it is ${quote(values[0])}`;
  if (values.length === 0) return `there is nothing at ${test.path!}`;
  if (test.op === 'exists') return undefined;
  const wrong = values.map((v) => [v, compare(test, v)] as const).filter(([, why]) => why !== undefined);
  if (wrong.length === 0) return undefined;
  return values.length === 1 ? wrong[0]![1] : `${wrong.length} of ${values.length} is not: ${quote(wrong[0]![0])}`;
}

function readDocument(text: string): object | undefined {
  for (const read of [JSON.parse, parseYaml] as ((t: string) => unknown)[]) {
    try {
      const doc = read(text);
      if (typeof doc === 'object' && doc !== null) return doc;
    } catch { /* not that, then */ }
  }
  return undefined;
}

function compare({ op, value = '' }: Test, found: unknown): string | undefined {
  const text = typeof found === 'string' ? found : JSON.stringify(found);
  const itIs = `it is ${text === '' ? 'empty' : quote(text)}`;
  switch (op) {
    case 'is': return text === value.trim() ? undefined : itIs;
    case 'is not': return text !== value.trim() ? undefined : itIs;
    case 'above': return Number(text) > Number(value) ? undefined : itIs;
    case 'below': return Number(text) < Number(value) ? undefined : itIs;
    case 'contains': return text.includes(value) ? undefined : 'it is not in there';
    case 'does not contain': return text.includes(value) ? 'it is in there' : undefined;
    case 'matches': return matches(value, text);
    default: return undefined;
  }
}

/** The pattern may be somebody else's, and one can take longer than the universe has. `vm` can stop it. */
function matches(pattern: string, text: string): string | undefined {
  try {
    const found = vm.runInNewContext('new RegExp(pattern, "m").test(text)', { pattern, text }, { timeout: PATTERN_MS }) as boolean;
    return found ? undefined : 'nothing in there matches';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'that pattern takes too long' : 'that is not a pattern';
  }
}
