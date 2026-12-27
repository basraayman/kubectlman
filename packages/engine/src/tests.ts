/**
 * Checks on what a command did: its exit code, its output, a value in its JSON. One of them takes
 * such a value along, for `{{name}}` in the next command.
 *
 * They are data and not scripts: a collection from somebody else can be read before it is run, and all
 * that its checks can do is compare something, or give it a name.
 *
 * They look at the copy of the output that history keeps, with credentials taken out. A failed check
 * quotes what it found, and that sentence goes to the page, the CLI, the history and an assistant.
 */

import vm from 'node:vm';
import { isVariableName } from './command.js';
import { forVariable, NO_DOCUMENT, readDocument, readPath, valuesAt } from './jsonpath.js';
import type { Receipt } from './run.js';

/** What a check can be about, and what it can say about each. The page draws its lists from this. */
export const TEST_KINDS = {
  exit: { label: 'exit code', ops: ['is', 'is not', 'above', 'below'] },
  output: { label: 'output', ops: ['contains', 'does not contain', 'matches', 'is', 'is not', 'set as'] },
  errors: { label: 'errors', ops: ['contains', 'does not contain', 'matches', 'is', 'is not'] },
  json: { label: 'JSON value', ops: ['is', 'is not', 'contains', 'does not contain', 'matches', 'above', 'below', 'exists', 'does not exist', 'set as'] },
  time: { label: 'time in ms', ops: ['below', 'above'] },
} as const;

type Of = keyof typeof TEST_KINDS;
type Op = (typeof TEST_KINDS)[Of]['ops'][number];

/** One check as it is saved. `path` is for `json` only; `value` is absent for the two about existing, and the name of the variable for `set as`. */
export type Test = { of: Of; path?: string; op: Op; value?: string };

export type TestResult = { name: string; ok: boolean; why?: string };

/**
 * What a result leaves for the next command, by the name of the variable. Null for what was not there:
 * a command that uses it is not to run with the value from before, or with that of an environment.
 */
export type Kept = Record<string, string | null>;
export type Checks = { tests: TestResult[]; kept?: Kept };

/** What these are to keep, before they have: for whoever runs one command after another. */
export const notYetKept = (tests: readonly Test[] = []): Kept =>
  Object.fromEntries(tests.filter((t) => t.op === 'set as').map((t) => [t.value!, null]));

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
  if (op === 'set as') {
    const name = typeof value === 'string' ? value.trim().replace(/^\{\{\s*(.*?)\s*\}\}$/, '$1') : '';
    return isVariableName(name) ? { ...test, value: name } : ' needs a name for the variable, such as pod';
  }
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

/* ------------------------------------------------------------------ checking */

/**
 * Every check, in order. A last one is added when none is about the exit code: without it, a command
 * that failed could pass because nobody thought of asking.
 */
export function checkResult(tests: readonly Test[], ran: Checked, vars: Readonly<Record<string, string>> = {}): Checks {
  const all = tests.some((t) => t.of === 'exit') ? tests : [...tests, { of: 'exit', op: 'is', value: '0' } as const];
  const kept: Kept = {};
  const results = all.map((t): TestResult => {
    if (t.op === 'set as') {
      const seen = lookAt(t, ran);
      const it = 'why' in seen ? seen : forVariable(seen.values, t.path ?? TEST_KINDS[t.of].label);
      kept[t.value!] = 'why' in it ? null : it.value;
      return { name: nameOf(t), ok: !('why' in it), ...('why' in it && { why: it.why }) };
    }
    const test: Test = {
      ...t,
      ...(t.value !== undefined && {
        value: t.value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, name: string) => (Object.hasOwn(vars, name) ? vars[name]! : whole)),
      }),
    };
    const why = check(test, ran);
    return { name: nameOf(test), ok: why === undefined, ...(why !== undefined && { why }) };
  });
  return { tests: results, ...(Object.keys(kept).length > 0 && { kept }) };
}

function nameOf({ of, path, op, value }: Test): string {
  if (op === 'set as') return `${path ?? TEST_KINDS[of].label} set as {{${value!}}}`;
  const what = `${path ?? TEST_KINDS[of].label} ${NUMERIC.has(op) ? 'is ' : ''}${op}`;
  return value === undefined ? what : `${what} ${value === '' ? 'empty' : quote(value)}`;
}

const quote = (v: unknown): string => {
  const text = (typeof v === 'string' ? v : JSON.stringify(v)).trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
};

/** What there is to look at: the output, or what is at the path in there. Or why there is nothing. */
function lookAt({ of, path, op }: Test, ran: Checked): { values: unknown[] } | { why: string } {
  const name = of === 'errors' ? 'stderr' : 'stdout';
  const text = ran[name];
  const so = op === 'set as' ? 'no variable is set from it' : 'it cannot be tested';
  if (ran.stream !== undefined || text === undefined) return { why: `live output is not kept, so ${so}` };
  const { withheld } = ran.redaction?.[name] ?? {};
  if (withheld !== undefined) return { why: `this output is hidden, so ${so}${withheld === 'bare-values' ? '. Use -o json, and a JSON value' : ''}` };
  if (op === 'set as' && ran.exitCode === null) return { why: 'it did not finish' };
  if (of !== 'json') return { values: [text.trim()] };
  const parsed = readDocument(text);
  return parsed === undefined ? { why: NO_DOCUMENT } : { values: valuesAt(parsed, readPath(path!) ?? []) };
}

/** Undefined when it holds, and otherwise why it does not. */
function check(test: Test, ran: Checked): string | undefined {
  if (test.of === 'exit') {
    if (ran.exitCode === null) return 'it did not finish';
    return compare(test, ran.exitCode);
  }
  if (test.of === 'time') return compare(test, ran.durationMs);

  const seen = lookAt(test, ran);
  if ('why' in seen) return seen.why;
  const { values } = seen;
  if (test.of !== 'json') return compare(test, values[0]);
  if (test.op === 'does not exist') return values.length === 0 ? undefined : `it is ${quote(values[0])}`;
  if (values.length === 0) return `there is nothing at ${test.path!}`;
  if (test.op === 'exists') return undefined;
  const wrong = values.map((v) => [v, compare(test, v)] as const).filter(([, why]) => why !== undefined);
  if (wrong.length === 0) return undefined;
  return values.length === 1 ? wrong[0]![1] : `${wrong.length} of ${values.length} is not: ${quote(wrong[0]![0])}`;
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
