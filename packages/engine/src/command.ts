/**
 * The command model: one literal command line and a structured view of it.
 *
 * Pure logic: no filesystem, no network, no subprocess. Four operations:
 *
 *   parseCommand  text -> structured fields, or an honest "unstructured" with a reason
 *   renderCommand structured fields -> canonical text
 *   interpolate   {{variables}} -> values, refusing any that land in a verb or flag name
 *   freeze        text -> argv array, with POSIX quoting and no expansion of any kind
 *
 * `freeze` is a security boundary: everything downstream executes its output and a later
 * step classifies it for destructive verbs, after interpolation. So `interpolate` must never
 * let a variable become a verb or a flag name, and must never let a value split into several
 * words or break out of its quotes.
 */

import path from 'node:path';
import { KUBECTL_FLAG_TABLE } from './generated/kubectl-v1.38.0.js';
import { rootCommandsOf, type CommandFlags } from './kubectlhelp.js';
import { helmFields, helmOrder } from './helm.js';
import { ParseError } from './parse-error.js';
import { namesOneFile } from './paths.js';

export type Flag = { name: string; value?: string; enabled: boolean };
export type Structured = {
  verb: string;
  kind?: string;
  name?: string;
  namespace?: string;
  flags: Flag[];
};
export type Parsed =
  /** `rest` is what has no field, as it is written: the ports of a port-forward, and from `--` on what runs in the container. */
  | { kind: 'structured'; value: Structured; rest?: string }
  | { kind: 'unstructured'; reason: string };

/** A variable in a verb or flag-name position, or a value that would become a flag. */
export class InterpolationError extends Error {}
export { ParseError };

/**
 * kubectl's command list and flag arities, GENERATED from the binary's own `--help`. See
 * kubectlhelp.ts for why: kubectl defines flags per command, a flat set keyed by spelling cannot
 * express that, and three corrections to the hand-written table landed in one task of this
 * milestone — every one found by using it rather than by reading it.
 *
 * The command list is generated for the same reason and one more: it is the root of the gate's
 * "no grant may cover a built-in" property AND the oracle of two coverage tests, so a
 * hand-written list was its own oracle. `help` and `options` were missing from it, which made the
 * tables and the tests agree with each other and disagree with kubectl, and both tests passed.
 */
export const KUBECTL_VERBS: ReadonlySet<string> = new Set([
  ...rootCommandsOf(KUBECTL_FLAG_TABLE),
  /*
   * Not a kubectl command, and deliberately in this set anyway: the binary's own name. An argv
   * that includes it is a caller bug, and the gate refuses it by name — but only a member of this
   * set is guaranteed never to be read as a plugin, which is the property the set exists for.
   */
  'kubectl',
]);

/** What people type out of habit, and what kubectl calls it. */
const HABITS: Readonly<Record<string, string>> = { list: 'get', ls: 'get', show: 'get', remove: 'delete', rm: 'delete', update: 'apply', ssh: 'exec', ps: 'get' };

/** How many letters to add, drop, change or swap with the next one to get from `a` to `b`. */
function typos(a: string, b: string): number {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      row.push(Math.min(row[j - 1]! + 1, rows[i - 1]![j]! + 1, rows[i - 1]![j - 1]! + (same ? 0 : 1)));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j]!, rows[i - 2]![j - 2]! + 1);
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

/** The kubectl command that was probably meant by a word that is none. */
export function commandMeant(word: string): string | undefined {
  const near = [...KUBECTL_VERBS, ...Object.keys(HABITS)]
    .map((known) => ({ known, off: typos(word, known) }))
    .filter(({ known, off }) => off <= (Math.min(known.length, word.length) > 4 ? 2 : 1))
    .sort((x, y) => x.off - y.off)[0]?.known;
  return near === undefined ? undefined : HABITS[near] ?? near;
}

/** Verbs whose grammar is exactly `verb [kind [name]] [flags]`, which is all the model holds. */
const STRUCTURED_VERBS: ReadonlySet<string> = new Set([
  'get', 'describe', 'delete', 'top', 'explain', 'wait', 'patch', 'label', 'annotate', 'scale',
  'logs', 'exec', 'port-forward', 'attach', 'edit', 'expose', 'autoscale',
]);

/** What can follow `rollout`. Each is a command of its own, and its verb is the two words. */
const ROLLOUT: ReadonlySet<string> = new Set(['status', 'restart', 'undo', 'history', 'pause', 'resume']);
const isRollout = (verb: string): boolean => verb.startsWith('rollout ') && ROLLOUT.has(verb.slice(8));

/** The ones among them that name their object as `kind/name`, and take a bare word for a pod. */
const SLASH_VERBS: ReadonlySet<string> = new Set(['logs', 'exec', 'port-forward', 'attach']);

const NAMESPACE_FLAGS: ReadonlySet<string> = new Set(['-n', '--namespace']);

export type FlagArity = 'value' | 'bool' | 'unknown';

function arityMap(flags: CommandFlags): ReadonlyMap<string, FlagArity> {
  const m = new Map<string, FlagArity>();
  for (const f of flags.value) m.set(f, 'value');
  for (const f of flags.bool) m.set(f, 'bool');
  return m;
}

/**
 * Flags that apply to every command, from `kubectl options`.
 *
 * `--help`/`-h` is the one hand-written addition, and it is genuinely global: cobra registers it
 * on every command, but inside `execute()`, so it appears in neither `kubectl options` nor any
 * command's own `--help` and cannot be generated from either.
 */
const GLOBAL_ARITY: ReadonlyMap<string, FlagArity> = new Map([
  ...arityMap(KUBECTL_FLAG_TABLE.global),
  ['--help', 'bool' as FlagArity],
  ['-h', 'bool' as FlagArity],
]);

/** kubectl's global flags and their arity, for a scan that must admit only a global flag. */
export const GLOBAL_FLAG_ARITY: ReadonlyMap<string, FlagArity> = GLOBAL_ARITY;

const COMMAND_ARITY: ReadonlyMap<string, ReadonlyMap<string, FlagArity>> = new Map(
  Object.entries(KUBECTL_FLAG_TABLE.commands).map(([name, flags]) => [name, arityMap(flags)]),
);

/**
 * What SOME command defines, for a scan that has no command to ask about — a krew plugin's words,
 * which kubectl never parses, or a flag read before the verb is resolved.
 *
 * A flag that two commands define with DIFFERENT arity is recorded as `unknown` here, not as one
 * of them. That is the whole thesis of the generated table stated as code: `-f`, `-p`, `-w` and
 * `--raw` have no arity until the command is known, and every caller already fails closed on
 * `unknown`. Guessing one of the two is what the hand-written table did.
 */
const ANY_ARITY: ReadonlyMap<string, FlagArity> = (() => {
  const m = new Map<string, FlagArity>();
  for (const flags of COMMAND_ARITY.values()) {
    for (const [flag, arity] of flags) {
      const seen = m.get(flag);
      if (seen === undefined) m.set(flag, arity);
      else if (seen !== arity) m.set(flag, 'unknown');
    }
  }
  return m;
})();

/**
 * Whether a flag takes the next word as its value, as the named command defines it.
 *
 * `unknown` is not "no": a caller reading an argv must fail closed on it, since a flag of unknown
 * arity hides whatever follows it. The order is the order of certainty — the command's own
 * definition, then the global flags, then what some command defines, and `unknown` when even that
 * disagrees with itself.
 *
 * A `verb` the table does not know is a krew plugin or a newer kubectl, so its flags fall through
 * to the last two rather than being declared unknown: kubectl does not parse a plugin's words at
 * all, and refusing to read them would refuse ordinary spellings for no gain.
 */
export function flagArity(flag: string, verb?: string): FlagArity {
  if (verb !== undefined) {
    const own = COMMAND_ARITY.get(verb);
    if (own !== undefined) return own.get(flag) ?? GLOBAL_ARITY.get(flag) ?? 'unknown';
  }
  return GLOBAL_ARITY.get(flag) ?? ANY_ARITY.get(flag) ?? 'unknown';
}

/** Every flag of a command and of its subcommands: `--list` is one of `auth`, because `auth can-i` has it. */
const FAMILY_ARITY: ReadonlyMap<string, ReadonlyMap<string, FlagArity>> = (() => {
  const families = new Map<string, Map<string, FlagArity>>();
  for (const [name, flags] of COMMAND_ARITY) {
    const verb = name.split(' ')[0]!;
    const family = families.get(verb) ?? new Map<string, FlagArity>();
    for (const [flag, arity] of flags) family.set(flag, (family.get(flag) ?? arity) === arity ? arity : 'unknown');
    families.set(verb, family);
  }
  return families;
})();

/**
 * The first flag that kubectl's own help did not list for this command when the table was made, or
 * undefined. A newer kubectl can have any: 1.37 got `--proxy-url`, which sends all it does elsewhere.
 */
export function unknownFlag(argv: readonly string[], verb: string): string | undefined {
  const arity = (flag: string): FlagArity | undefined => FAMILY_ARITY.get(verb)?.get(flag) ?? GLOBAL_ARITY.get(flag);
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    const word = argv[i]!;
    if (!isFlag(word)) continue;
    // `-Aoyaml` is `-A` and `-o` with its value. Of a long one the name is all there is to know.
    const flags = word.startsWith('--') ? [longFlagName(word)] : [...longFlagName(word).slice(1)].map((letter) => `-${letter}`);
    for (const [at, flag] of flags.entries()) {
      const takes = arity(flag);
      if (takes === undefined) return flag;
      if (takes !== 'value') continue;
      if (at === flags.length - 1 && !word.includes('=')) i += 1;
      break;
    }
  }
  return undefined;
}

/**
 * True when the one-letter flag takes a value, so a caller reading a cluster of shorthands
 * (`-As`, `-nsecrets`) knows where the letters stop and a glued value begins. Flag arity lives
 * here, with the generated table; nobody else should keep a second copy of it.
 */
export function shortFlagTakesValue(letter: string, verb?: string): boolean {
  return flagArity(`-${letter}`, verb) === 'value';
}

type Quote = 'none' | 'single' | 'double';

/** One lexical unit of a token: a literal character (or quote mark) or a {{variable}}. */
type Piece = {
  /** Exactly as written in the source. */
  raw: string;
  /** What it contributes to the word; '' for quote marks and line continuations. */
  text: string;
  quote?: true;
  variable?: { name: string; ctx: Quote };
};
type Token = { start: number; end: number; pieces: Piece[] };

const VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/y;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/**
 * Whether a value can be kept under this name: one that `{{name}}` cannot find is refused where it is saved,
 * and not silently of no use later. `__proto__` behaves differently from every other key, so it is none.
 */
export const isVariableName = (name: string): boolean => VARIABLE_NAME.test(name) && name.length <= 64 && name !== '__proto__';
/** One value. Long enough for a selector or an image reference, short of a document. */
export const MAX_VALUE_LENGTH = 4096;
const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r';

/** The words a Go template is made of that look exactly like a variable. */
const TEMPLATE_WORDS: ReadonlySet<string> = new Set(['end', 'else', 'break', 'continue']);

/**
 * `{{end}}` in `-o go-template='{{range .items}}…{{end}}'` belongs to the template. Beside other
 * `{{…}}` that are not variables it is read as one of theirs; on its own it is a variable.
 */
function withoutTemplateWords(pieces: Piece[]): Piece[] {
  if (!pieces.some((p) => p.variable && TEMPLATE_WORDS.has(p.variable.name))) return pieces;
  if (!pieces.map((p) => (p.variable ? ' ' : p.raw)).join('').includes('{{')) return pieces;
  return pieces.map((p) => (p.variable && TEMPLATE_WORDS.has(p.variable.name) ? { raw: p.raw, text: p.text } : p));
}

/** What a path of Windows starts with, at the start of a word, after a `=` or after the sign of a redirect. */
const WINDOWS_PATH = /(?:^|[=<>|])(?:[A-Za-z]:|~)$/;

/**
 * POSIX-style word splitting: single quotes are literal, double quotes honour only
 * `\$ \` \" \\ \newline`, an unquoted backslash escapes one character. That is all, but for one thing:
 * in a path like `C:\app.yaml` the backslash before an ordinary character stays. Only before those, so that
 * where a word ends never depends on that `C:`, which can come from a variable.
 * With `variables`, `{{name}}` is recognised as one unit (so `{{ name }}` is one word).
 */
function scan(text: string, variables: boolean): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (isSpace(text[i]!)) {
      i++;
      continue;
    }
    const start = i;
    const pieces: Piece[] = [];
    let ctx: Quote = 'none';
    let windows = false;
    while (i < text.length) {
      const c = text[i]!;
      if (ctx === 'none' && isSpace(c)) break;
      if (variables && c === '{' && text.startsWith('{{', i)) {
        VARIABLE.lastIndex = i;
        const m = VARIABLE.exec(text);
        if (m) {
          pieces.push({ raw: m[0], text: m[0], variable: { name: m[1]!, ctx } });
          i += m[0].length;
          continue;
        }
      }
      if (ctx === 'none') {
        if (c === "'" || c === '"') {
          ctx = c === "'" ? 'single' : 'double';
          pieces.push({ raw: c, text: '', quote: true });
        } else if (c === '\\') {
          const next = text[i + 1];
          windows ||= WINDOWS_PATH.test(text.slice(start, i));
          if (windows && (next === undefined || /[^\s\\'"`$|&;<>(){}]/.test(next))) {
            pieces.push({ raw: c, text: c });
          } else {
            if (next === undefined) throw new ParseError('unbalanced quoting: trailing backslash');
            if (windows && isSpace(next)) throw new ParseError(`put quotes around ${text.slice(start, i + 1)}, or the space after it is read as part of the name`);
            pieces.push({ raw: c + next, text: next === '\n' ? '' : next });
            i++;
          }
        } else {
          pieces.push({ raw: c, text: c });
        }
      } else if (ctx === 'single') {
        if (c === "'") {
          ctx = 'none';
          pieces.push({ raw: c, text: '', quote: true });
        } else {
          pieces.push({ raw: c, text: c });
        }
      } else if (c === '"') {
        ctx = 'none';
        pieces.push({ raw: c, text: '', quote: true });
      } else if (c === '\\' && i + 1 < text.length && '$`"\\\n'.includes(text[i + 1]!)) {
        const next = text[i + 1]!;
        pieces.push({ raw: c + next, text: next === '\n' ? '' : next });
        i++;
      } else {
        pieces.push({ raw: c, text: c });
      }
      i++;
    }
    if (ctx !== 'none') {
      throw new ParseError(`unbalanced quoting: unterminated ${ctx} quote`);
    }
    tokens.push({ start, end: i, pieces: withoutTemplateWords(pieces) });
  }
  return tokens;
}

const wordOf = (t: Token): string => t.pieces.map((p) => p.text).join('');
const hasQuote = (t: Token): boolean => t.pieces.some((p) => p.quote);

/**
 * The command as somebody pastes or types it, with `kubectl` in front: a prompt's `$ ` goes, the
 * usual `k` is spelled out, and a line that starts at the verb gets the word it left off. Anything
 * else is left as it is, for `freeze` to refuse.
 */
export function withKubectl(text: string): string {
  const line = text.replace(/^\s*\$\s+/, '');
  const first = /^\s*(\S+)/.exec(line)?.[1];
  if (first === 'k') return line.replace(/^\s*k/, 'kubectl');
  if (first !== undefined && first !== 'kubectl' && KUBECTL_VERBS.has(first)) return `kubectl ${line.trimStart()}`;
  return line === text ? text : line;
}

/** A line that is more than one command: what a shell would have made of its pipes and redirects. */
export type Line = {
  /** The text of each program, in order, `{{variables}}` and quotes still in it. */
  parts: { text: string; errors?: 'joined' | 'dropped' }[];
  /** The file the first one reads and the one the last one writes, as they are written on the line. */
  input?: string;
  output?: { to: string; append: boolean };
  /** All of it that does not belong to the first program, as it is written: its files, and what comes after it. */
  rest: string;
};

const OPERATOR = /^(?:2>&1|&>>?|\|\||\|&|&&|<<<?|>>|>&|\$\(|[|;<>`])/;
/** These only at the start of a word: `x2>y` is `x2` and `>y`, and an address can have a `&` in it. */
const LEADING = /^(?:2>&1|[0-9]>>?|&(?![&>]))/;

const noShell = (op: string): string => `"${op}" is for a shell, and there is none here. What works is | between programs,`
  + ' > and >> to a file, < from one, 2>&1 and 2>/dev/null. Put quotes around it if it is part of a value.';

type Bit = { op: string; start: number } | { word: string; start: number };

/**
 * The words and the operators of a line. An operator is one that is not quoted, not escaped, and not
 * inside brackets: a JSONPath typed without the quotes a shell would have needed works here.
 */
function bitsOf(text: string): Bit[] {
  const bits: Bit[] = [];
  for (const token of scan(text, true)) {
    let at = token.start;
    let word = '';
    let start = at;
    let quoted = false;
    let depth = 0;
    let skip = 0;
    const flush = (): void => { if (word !== '') bits.push({ word, start }); word = ''; };
    for (const p of token.pieces) {
      const here = at;
      at += p.raw.length;
      if (skip > 0) { skip -= p.raw.length; continue; }
      if (p.quote) quoted = !quoted;
      else if (!quoted && !p.variable && p.raw.length === 1) {
        const op = depth > 0 ? undefined : ((word === '' ? LEADING.exec(text.slice(here, here + 4)) : null) ?? OPERATOR.exec(text.slice(here, here + 4)))?.[0];
        if (op !== undefined) {
          flush();
          bits.push({ op, start: here });
          skip = op.length - 1;
          continue;
        }
        if ('{('.includes(p.raw)) depth++;
        else if ('})'.includes(p.raw) && depth > 0) depth--;
      }
      if (word === '') start = here;
      word += p.raw;
    }
    flush();
  }
  return bits;
}

/** The programs of a line and where its input and output go, or undefined for a single kubectl. */
export function splitLine(text: string): Line | undefined {
  const bits = bitsOf(text);
  if (!bits.some((b) => 'op' in b) && !(bits[0] !== undefined && 'word' in bits[0] && bits[0].word === 'helm')) return undefined;
  const line: Line = { parts: [], rest: '' };
  const others: string[] = [];
  let words: string[] = [];
  let errors: 'joined' | 'dropped' | undefined;
  const done = (): void => {
    if (words.length === 0) throw new ParseError(line.parts.length === 0 ? 'there is nothing before the |' : 'there is nothing after the |');
    if (words[0] === 'k') words[0] = 'kubectl';
    line.parts.push({ text: words.join(' '), ...(errors && { errors }) });
    words = [];
    errors = undefined;
  };
  for (let i = 0; i < bits.length; i++) {
    const bit = bits[i]!;
    if ('word' in bit) { words.push(bit.word); continue; }
    const { op } = bit;
    const file = (): string => {
      const next = bits[++i];
      if (next === undefined || 'op' in next) throw new ParseError(`"${op}" does not say which file`);
      return next.word;
    };
    if (line.parts.length === 0) {
      const next = bits[i + 1];
      others.push(op === '|' ? text.slice(bit.start)
        : text.slice(bit.start, op !== '2>&1' && next !== undefined && 'word' in next ? next.start + next.word.length : bit.start + op.length));
    }
    if (op === '|') {
      if (line.output !== undefined) throw new ParseError('only the last program can write to a file');
      done();
    } else if (op === '2>&1') errors = 'joined';
    else if (op === '2>' || op === '2>>') {
      if (!isNowhere(file())) throw new ParseError('errors can go with the output, 2>&1, or nowhere, 2>/dev/null. Not to a file of their own.');
      errors = 'dropped';
    } else if (['>', '>>', '1>', '1>>'].includes(op)) {
      if (line.output !== undefined) throw new ParseError('the output can go to one file');
      line.output = { to: file(), append: op.endsWith('>>') };
    } else if (op === '<') {
      if (line.parts.length > 0 || line.input !== undefined) throw new ParseError('only the first program can read from a file, and only from one');
      line.input = file();
    } else throw new ParseError(noShell(op));
  }
  done();
  line.rest = others.join(' ');
  return line;
}

/** Where output goes to be thrown away. */
export const isNowhere = (file: string): boolean => file === '/dev/null' || file.toLowerCase() === 'nul';

/** The words of a program that is not kubectl, with `~` as the home folder where a shell would read it so. */
export function wordsIn(text: string, home?: string): string[] {
  return scan(text, false).map((t) => {
    const word = wordOf(t);
    return home !== undefined && t.pieces[0]?.raw === '~' && /^~(?:$|[\\/])/.test(word) ? home + word.slice(1) : word;
  });
}

/** Tokenise with POSIX quoting and no expansion; drop the leading `kubectl`. */
export function freeze(text: string): string[] {
  const words = scan(text, false).map(wordOf);
  if (words.length === 0) throw new ParseError('empty command');
  if (words[0] !== 'kubectl') throw new ParseError('a command must start with kubectl or helm');
  if (words.length === 1) throw new ParseError('no verb after kubectl');
  return words.slice(1);
}

/* ------------------------------------------------------------------ reading a frozen argv */

/**
 * The lexical rules for reading a frozen argv. They live here, with `shortFlagTakesValue` and the
 * arity tables above, because that is the one place that knows how kubectl splits a word into a
 * flag name, a cluster of shorthands and a value — and because a second copy of any of them
 * drifts. `gate.ts` and `trace.ts` are callers, not owners.
 */

/** True when the word is a flag rather than a positional argument or the `--` separator. */
export function isFlag(word: string): boolean {
  return word.startsWith('-') && word !== '-' && word !== '--';
}

/** The name part of a long flag word: `--as=root` -> `--as`. */
export function longFlagName(word: string): string {
  const eq = word.indexOf('=');
  return eq === -1 ? word : word.slice(0, eq);
}

/**
 * The one-letter flags a cluster of shorthands actually sets. kubectl reads a cluster letter by
 * letter and treats the remainder as the value of the first letter that takes one, so `-As x`
 * sets both `-A` and `-s`, while in `-nsecrets` the `s` is part of the namespace, not `--server`.
 */
export function shorthandLetters(word: string, verb?: string): string[] {
  const letters: string[] = [];
  for (const ch of word.slice(1)) {
    if (ch === '=') break;
    letters.push(ch);
    if (shortFlagTakesValue(ch, verb)) break;
  }
  return letters;
}

/**
 * The value glued to the end of a shorthand cluster (`-ojson`, `-o=json`, `-Av9`), or undefined
 * when the cluster carries none and the value is the next word. Counted from the letters, not
 * searched for: `-ojson` contains a second `o` inside `json`, and looking for the last one read
 * the format as `n`.
 */
export function gluedValue(word: string, letterCount: number): string | undefined {
  const glued = word.slice(1 + letterCount).replace(/^=/, '');
  return glued === '' ? undefined : glued;
}

/**
 * The value of one flag at position `i`, in every spelling kubectl accepts: `--output json`,
 * `--output=json`, `-o json`, `-o=json`, `-ojson`, and the glued tail of a cluster (`-Aojson`).
 * `undefined` when the word at `i` is not that flag.
 *
 * `short` is the one-letter spelling without its dash. A shorthand can only be read when it is
 * the LAST letter of its cluster, which `shorthandLetters` guarantees for any letter that takes a
 * value. A flag given as two words takes the next word whatever it looks like, because pflag
 * does: `--output --dry-run` passes `--dry-run` as the format.
 */
export function flagValueAt(
  argv: readonly string[],
  i: number,
  long: string,
  short?: string,
  verb?: string,
): string | undefined {
  const word = argv[i]!;
  if (!isFlag(word)) return undefined;
  const name = longFlagName(word);
  if (name === long || (short !== undefined && name === `-${short}`)) {
    return word.includes('=') ? word.slice(word.indexOf('=') + 1) : argv[i + 1];
  }
  if (short === undefined || word.startsWith('--')) return undefined;
  const letters = shorthandLetters(word, verb);
  if (letters[letters.length - 1] !== short) return undefined;
  return gluedValue(word, letters.length) ?? argv[i + 1];
}

/**
 * Put the app's own flags where kubectl will actually parse them: immediately AFTER the
 * dispatched command name. There are three places they must not land, all measured against
 * v1.36.1.
 *
 * Not at the END, past a user's `--`. After that separator every word belongs to the program
 * being run, not to kubectl, so appending there is not "a flag kubectl ignores" but three
 * failures at once (`exec web-1 -- printenv`):
 *
 *   - `--request-timeout` never reaches kubectl, so the only bound left is the SIGKILL;
 *   - `--kuberc` never reaches it either, so kubectl falls back to discovering
 *     `$HOME/.kube/kuberc` — and a kuberc ALIAS rewrites the command (`getn` resolves to `get`)
 *     and `defaults` adds flags, which is a gate bypass through a config file: the argv that runs
 *     would no longer be the argv that was classified;
 *   - both words are handed to the program inside the container, changing the user's command and
 *     disclosing the managed kuberc's path to the workload.
 *
 * Not immediately BEFORE that separator either, which is where that fix first put them: a flag
 * that takes a value and sits last in the flag region eats whatever follows it, our flag
 * included. `kubectl diff -k --request-timeout=notaduration` reports
 * `not a valid directory: ... '--request-timeout=notaduration'` — the timeout was never parsed,
 * and the user's `-k` lost its value. In the position below the same argv reports
 * `flag needs an argument: 'k' in -k`: kubectl's own honest error about the user's own words.
 *
 * After the command name nothing can eat these flags, because the word before them is a command
 * name rather than a flag, and they cannot eat a word in the other direction because both are
 * self-contained `--name=value`. Subcommands still resolve: cobra's `Find` skips a `--name=value`
 * flag without consuming the next word, so `create --request-timeout=5s --kuberc=P secret
 * docker-registry reg ...` still dispatches three levels down (verified).
 *
 * The caller's flags must therefore stay in `--name=value` form. A bare `--flag value` pair here
 * would be split by nothing, but would itself swallow the word after it.
 *
 * ## A PLUGIN is the exception, because kubectl does not parse the plugin's words at all
 *
 * It execs the plugin with everything after the name, our flags included. Measured with a plugin
 * that prints its arguments: after the name it sees `[--request-timeout=5s] [--kuberc=P]
 * [mysecret]` and its `$1` is a flag instead of its argument; at the end of the flag region it
 * sees `[mysecret] [--request-timeout=5s] [--kuberc=P]` and `$1` is right. So for a plugin the
 * flags go LAST, which preserves the order of the words the plugin actually reads.
 *
 * They still go in, rather than being dropped: kubectl pre-parses `--kuberc` out of its whole
 * command line before dispatching, so the flag works from there — verified, a managed file with a
 * bogus policy still errors out. And it is needed, because a user's `~/.kube/kuberc` ALIAS
 * hijacks a plugin name outright: with `aliases: [{name: echoargs, command: version}]`,
 * `kubectl echoargs mysecret` ran `kubectl version` and the plugin never executed. The managed
 * file at the end of the flag region restores it.
 *
 * `--request-timeout` is inert for a plugin either way, since the plugin receives it as a word
 * rather than kubectl parsing it; the SIGKILL is the only bound on a plugin, as it is on a
 * kubectl that keeps retrying. A plugin that rejects unknown flags will say so, which is a
 * visible error rather than a silent change of meaning.
 */
export function insertFlags(argv: readonly string[], flags: readonly string[]): string[] {
  const at = locateCommandName(argv);
  if (at.kind === 'name' && KUBECTL_VERBS.has(argv[at.index]!)) {
    return [...argv.slice(0, at.index + 1), ...flags, ...argv.slice(at.index + 1)];
  }
  // A plugin, or no command name at all. For a plugin the flags belong after the words it reads;
  // with no name the gate has already refused the argv for having no verb, so nothing there can
  // reach exec. Both land at the end of kubectl's own flag region, never past the separator,
  // which is the one placement with consequences beyond an error.
  const separator = argv.indexOf('--');
  if (separator === -1) return [...argv, ...flags];
  return [...argv.slice(0, separator), ...flags, ...argv.slice(separator)];
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;
const VARIABLE_ALL = new RegExp(VARIABLE.source, 'g');

/** Quote a value so `freeze` returns it as exactly one word. Bare when that is already true. */
function shellQuote(value: string): string {
  if (SAFE_WORD.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The command line for a frozen argv: the exact inverse of `freeze`, so `freeze(quoteCommand(a))`
 * is `a` for every array. Quoting lives here with `freeze` and nowhere else, so a receipt showing
 * a command cannot drift from the words that were executed.
 */
export function quoteCommand(argv: readonly string[]): string {
  return quoteWords(['kubectl', ...argv]);
}

export const quoteWords = (words: readonly string[]): string => words.map(shellQuote).join(' ');

/** Like shellQuote, but a template variable stays visible so the text remains a template. */
function renderWord(value: string): string {
  return SAFE_WORD.test(value.replace(VARIABLE_ALL, 'x')) ? value : shellQuote(value);
}

/** Escape a value for insertion inside an existing quote, or bare. */
function quoteFor(ctx: Quote, value: string): string {
  if (ctx === 'none') return shellQuote(value);
  if (ctx === 'single') return value.replaceAll("'", "'\\''");
  return value.replace(/[\\"$`]/g, '\\$&');
}

/**
 * Where the verb is. `ambiguous` carries no single index on purpose: after a flag of unknown
 * arity the verb may be any later word, so a caller must handle the whole `candidates` set
 * (indices of every word from the ambiguity onward that does not begin with `-`) and cannot
 * mistake it for a located verb.
 */
export type VerbLocation =
  | { kind: 'verb'; index: number }
  | { kind: 'ambiguous'; candidates: number[] }
  | { kind: 'none' };

/**
 * The arity of a whole flag WORD: whether it consumes the word after it, carries its own value, or
 * cannot be read at all. Unlike `flagArity`, which answers about a flag NAME, this understands the
 * two spellings that carry their value inside the word — `--flag=value` and a shorthand cluster
 * whose value is glued to it (`-nprod`, `-o=json`, `-Aojson`) — and reports them `bool`, because
 * for a walker they behave the same way: move on by one word.
 *
 * A cluster whose letters are not all accounted for is `unknown`, and the caller fails closed.
 * kubectl would reject such a cluster outright ("unknown shorthand flag"), so nothing legitimate
 * is lost by refusing to guess at it.
 */
export function clusterArity(word: string, verb?: string): FlagArity {
  if (word.startsWith('--')) {
    return word.includes('=') ? 'bool' : flagArity(word, verb);
  }
  if (word.length < 2) return 'unknown'; // a lone `-` is a positional, not a flag
  const letters = shorthandLetters(word, verb);
  for (const ch of letters) if (flagArity(`-${ch}`, verb) === 'unknown') return 'unknown';
  const last = letters[letters.length - 1];
  if (last === undefined) return 'unknown';
  if (flagArity(`-${last}`, verb) !== 'value') {
    // Every letter is a boolean; a trailing remainder would be an unreadable letter, not a value.
    return letters.length === word.length - 1 ? 'bool' : 'unknown';
  }
  // The last letter takes a value: glued to the cluster, or the next word.
  return gluedValue(word, letters.length) === undefined ? 'value' : 'bool';
}

/**
 * Find the verb in the words that follow `kubectl`: the first word not beginning with `-` and
 * not consumed as the value of a preceding flag. A preceding flag of unknown arity makes the
 * position ambiguous (the next word may be its value or the verb, and every later word is then
 * a possible verb too), which is reported, never guessed.
 *
 * This resolves with the VERB's flag arity, which is what kubectl parses with once the verb is
 * known — so it is the right rule for a word AFTER the verb, such as a resource kind. It is the
 * wrong rule for the verb itself, because cobra picks the command name with root's flags alone:
 * use `locateCommandName` for that, and see its comment for why the difference bites.
 *
 * `verb` names the command these words follow, when the caller knows it, so that the flags whose
 * arity that command redefines are read as that command reads them: without it `logs -f web-1`
 * resolves no word at all, because `-f` is `--filename` everywhere except on `logs`.
 *
 * A cluster of shorthands is read letter by letter, as kubectl reads one, so `-nprod` is a
 * self-contained `--namespace=prod` and not an opaque word of unknown arity. Testing the whole
 * word against the tables made every glued spelling ambiguous, which left the gate inconsistent
 * across one verb: `-nprod get pods` asked for confirmation while `get pods -nprod` did not.
 */
export function locateVerb(words: readonly string[], verb?: string): VerbLocation {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (!w.startsWith('-')) return { kind: 'verb', index: i };
    const arity = clusterArity(w, verb);
    if (w.startsWith('--') && w.includes('=')) {
      i++; // `--flag=value` is self-contained
    } else if (arity === 'value') {
      i += 2; // the next word is this flag's value
    } else if (arity === 'bool') {
      i++;
    } else {
      const next = words[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        const candidates: number[] = [];
        for (let k = i + 1; k < words.length; k++) {
          if (!words[k]!.startsWith('-')) candidates.push(k);
        }
        return { kind: 'ambiguous', candidates };
      }
      i++;
    }
  }
  return { kind: 'none' };
}

/** Where the command name is, or that these words hold none. */
export type CommandLocation = { kind: 'name'; index: number } | { kind: 'none' };

/**
 * kubectl's root boolean global flags: the only flags that do NOT consume the word after them
 * while cobra is resolving a command name. Every other flag does, one root does not define at
 * all included. The four from `kubectl options` (v1.36.1), and nothing else.
 *
 * `--help`/`-h` are deliberately absent. cobra registers the help flag in `execute()`, which runs
 * after `Find`, so at name-resolution time root does not define it and it eats the next word like
 * any unknown flag. No spelling of it is exploitable, because help short-circuits before anything
 * runs, but the table must not imply root defines it.
 *
 * NEITHER direction of skew is inherently safe. Mis-modelling a value-taking flag as a boolean
 * resolves the name one word early. Missing a real root boolean resolves it one word late — and
 * late can land on a read verb while cobra dispatches an earlier, destructive one, which is
 * exactly the shape of `-A secrets get`. What covers the late direction is the caller refusing to
 * allow any argv with a positional before the resolved name (the gate's `strandedPositional`),
 * since cobra's own word then sits in front of it.
 *
 * Taken from the generated table's globals rather than copied, which is also what keeps the help
 * flag out: it is absent from `kubectl options` for the same reason it is absent from `Find`.
 */
const ROOT_BOOL_FLAGS: ReadonlySet<string> = new Set(
  KUBECTL_FLAG_TABLE.global.bool.filter((f) => f.startsWith('--')),
);
const ROOT_BOOL_SHORTHANDS: ReadonlySet<string> = new Set(
  KUBECTL_FLAG_TABLE.global.bool.filter((f) => !f.startsWith('--')).map((f) => f.slice(1)),
);

/**
 * Where the word cobra dispatches on is — the command name, which is NOT always the word
 * `locateVerb` calls the verb, and the difference is load-bearing. cobra resolves the name
 * against root's flag set, before the verb's own flags exist, and consumes the word after any
 * flag that is not one of root's booleans. So `kubectl --force events delete --all` runs
 * `delete`: `--force` is not a root flag, so it eats `events`, and `kubectl --force events` is
 * answered with "unknown flag: --force" rather than by running `events`. Anything classifying an
 * argv for safety must resolve the name with this; `locateVerb` would read `events` and allow it.
 *
 * Mirrors cobra's `stripFlags`: `--` ends the walk; `--flag=value`, a shorthand cluster of more
 * than one letter, a bare `-` and an empty word are passed over without consuming anything;
 * `--flag` and a lone `-x` consume the next word unless root defines the flag as a boolean; and
 * a consuming flag with one word left ends the walk with no name, as cobra does.
 */
export function locateCommandName(words: readonly string[]): CommandLocation {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (w === '--') return { kind: 'none' }; // cobra takes no command name past the separator
    if (w === '' || w === '-') {
      i++; // neither is a flag or a name to cobra
    } else if (!w.startsWith('-')) {
      return { kind: 'name', index: i };
    } else {
      const consumesNext = w.startsWith('--')
        ? !w.includes('=') && !ROOT_BOOL_FLAGS.has(w)
        : w.length === 2 && !ROOT_BOOL_SHORTHANDS.has(w.slice(1));
      if (!consumesNext) {
        i++;
      } else if (words.length - i - 1 <= 1) {
        return { kind: 'none' }; // cobra stops rather than consume the only word left
      } else {
        i += 2;
      }
    }
  }
  return { kind: 'none' };
}

/** True when the word begins with a literal dash as written (so it is a flag). */
function startsWithDash(t: Token): boolean {
  const first = t.pieces.find((p) => p.text !== '' || p.variable);
  return first !== undefined && !first.variable && first.text.startsWith('-');
}

/** Names of every `{{variable}}` in the text, in order, without duplicates. */
export function findVariables(text: string): string[] {
  const names: string[] = [];
  for (const t of scan(text, true)) {
    for (const p of t.pieces) {
      if (p.variable && !names.includes(p.variable.name)) names.push(p.variable.name);
    }
  }
  return names;
}

/**
 * Substitute `{{name}}` with values. Refuses by token position, before anything is substituted,
 * any variable that is the binary, the verb, the word cobra would dispatch on, or part of a flag
 * name; and refuses a value that would turn an argument into a flag. Values are quoted so they
 * stay one word. Unknown variables are left in place (see findVariables).
 *
 * The verb and the dispatched name are two positions, not one: in
 * `kubectl --force events {{x}} --all` the verb is `events` and the name cobra resolves is
 * `{{x}}`, because `--force` is a boolean to the verb and eats a word at root. Both are refused,
 * so "a variable may never expand into a verb position" holds whichever rule names the verb.
 *
 * @param kubectl false for another program, which has no verb: there it is the name and the flags.
 */
export function interpolate(text: string, vars: Record<string, string>, kubectl = true): string {
  const tokens = scan(text, true);
  // Words as written (variables as their `{{name}}` text, which never starts with a dash).
  const words = tokens.slice(1).map((t) => t.pieces.map((p) => p.text).join(''));
  const located = kubectl ? locateVerb(words) : { kind: 'none' as const };
  const verbIndex = located.kind === 'verb' ? located.index + 1 : -1;
  // `+ 1`: located indices are relative to the words after `kubectl`.
  const ambiguous = new Set(
    located.kind === 'ambiguous' ? located.candidates.map((c) => c + 1) : [],
  );
  const dispatched = kubectl ? locateCommandName(words) : { kind: 'none' as const };
  const nameIndex = dispatched.kind === 'name' ? dispatched.index + 1 : -1;

  let out = '';
  let prev = 0;
  tokens.forEach((t, k) => {
    out += text.slice(prev, t.start);
    prev = t.end;
    if (!t.pieces.some((p) => p.variable)) {
      out += text.slice(t.start, t.end);
      return;
    }

    const where = (name: string): string => `{{${name}}}`;
    const eq = t.pieces.findIndex((p) => !p.variable && p.text === '=');
    const dash = startsWithDash(t);
    t.pieces.forEach((p, idx) => {
      if (!p.variable) return;
      const name = p.variable.name;
      if (k === 0) throw new InterpolationError(`${where(name)} is in the command name`);
      if (ambiguous.has(k)) {
        throw new InterpolationError(
          `${where(name)} follows a flag of unknown arity, so it is ambiguous whether it is the verb`,
        );
      }
      if (k === verbIndex) throw new InterpolationError(`${where(name)} is in the verb position`);
      // Checked after the verb position so that the familiar message wins when the two agree.
      // Worded to explain the word count, since the flag before it takes the preceding word.
      if (k === nameIndex) {
        throw new InterpolationError(
          `${where(name)} is the word kubectl would dispatch on, because a flag before it takes the word in between`,
        );
      }
      const inNamePart = eq === -1 ? dash : idx < eq;
      if (inNamePart) throw new InterpolationError(`${where(name)} is in a flag name`);
    });

    let word = '';
    for (const p of t.pieces) {
      if (p.variable && Object.hasOwn(vars, p.variable.name)) {
        const value = vars[p.variable.name]!;
        out += quoteFor(p.variable.ctx, value);
        word += value;
      } else {
        out += p.raw;
        word += p.text;
      }
    }
    if (!dash && word.startsWith('-')) {
      throw new InterpolationError(`a value would turn argument ${k} into a flag`);
    }
  });
  return out + text.slice(prev);
}

const unstructured = (reason: string): Parsed => ({ kind: 'unstructured', reason });

/** Split the text into the structured fields, or say truthfully why it cannot be. */
export function parseCommand(text: string): Parsed {
  let tokens: Token[];
  let rest = '';
  try {
    tokens = scan(text, true);
  } catch (e) {
    if (e instanceof ParseError) return unstructured(e.message);
    throw e;
  }
  const words = tokens.map((t) =>
    t.pieces.map((p) => (p.variable ? p.raw : p.text)).join(''),
  );
  if (words[1] === 'exec' && words.includes('--')) {
    const [inside] = tokens.splice(words.indexOf('--'));
    words.length = tokens.length;
    rest = text.slice(inside!.start).trimEnd();
  }

  if (words.length === 0) return unstructured('the command is empty');
  const helm = words[0] === 'helm';
  if (!helm && words[0] !== 'kubectl') return unstructured('the command does not start with kubectl');
  if (!helm && words.length === 1) return unstructured('there is no verb after kubectl');
  if (words.includes('--')) {
    return unstructured('it has a -- in it');
  }
  if (tokens.some(hasQuote)) {
    return unstructured('it has a quoted value');
  }
  if (helm) return helmFields(words.slice(1));

  const rollout = isRollout(`${words[1]!} ${words[2] ?? ''}`);
  const verb = rollout ? `rollout ${words[2]!}` : words[1]!;
  if (verb.startsWith('-')) {
    return unstructured('it has flags before the verb');
  }
  if (tokens[1]!.pieces.some((p) => p.variable)) {
    return unstructured('the verb is a template variable');
  }
  if (!rollout && !KUBECTL_VERBS.has(verb)) return unstructured(`"${verb}" is not one of kubectl's own commands`);
  if (!rollout && !STRUCTURED_VERBS.has(verb)) {
    return unstructured(`kubectl ${verb} has no fields`);
  }

  const positional: string[] = [];
  const flags: Flag[] = [];
  let namespace: string | undefined;
  const setNamespace = (value: string): string | undefined => {
    if (namespace !== undefined) return 'the namespace is given more than once';
    namespace = value;
    return undefined;
  };

  for (let i = rollout ? 3 : 2; i < words.length; i++) {
    const w = words[i]!;
    if (!w.startsWith('-') || w === '-') {
      positional.push(w);
      continue;
    }
    const eq = w.startsWith('--') ? w.indexOf('=') : -1;
    const name = eq === -1 ? w : w.slice(0, eq);
    let value: string | undefined = eq === -1 ? undefined : w.slice(eq + 1);
    // `-it`, which is `-i -t`.
    const letters = /^-[A-Za-z]{2,}$/.test(w) ? [...w.slice(1)].map((l) => `-${l}`) : [];
    if (letters.length > 0 && letters.every((l) => flagArity(l, verb) === 'bool')) {
      for (const l of letters) flags.push({ name: l, enabled: true });
      continue;
    }
    // Asked of THIS verb, not of a flat table: the structured view is only ever built for one of
    // four verbs, so the verb is always in hand, and `kubectl get --timeout 5s` is not a command.
    const arity = flagArity(name, verb);
    if (eq === -1) {
      if (arity === 'value') {
        value = words[++i];
        if (value === undefined) return unstructured(`the flag ${name} needs a value`);
      } else if (arity !== 'bool') {
        return unstructured(
          `the flag ${w} is not recognised, so it is unclear whether it takes a value`,
        );
      }
    } else if (arity === 'unknown' && !name.startsWith('--')) {
      return unstructured(`the flag ${w} is not recognised`);
    }
    if (NAMESPACE_FLAGS.has(name)) {
      const problem = setNamespace(value!);
      if (problem) return unstructured(problem);
    } else {
      flags.push(value === undefined ? { name, enabled: true } : { name, value, enabled: true });
    }
  }

  if (SLASH_VERBS.has(verb)) {
    if (verb === 'port-forward') rest = positional.splice(1).join(' ');
    if (positional.length > 1) return unstructured('it has more after the name than the fields can hold');
    const [only] = positional;
    if (only !== undefined) {
      const parts = only.split('/');
      if (parts.length > 2 || parts.includes('')) return unstructured(`${only} is not a name or a kind/name`);
      positional.splice(0, 1, ...(parts.length === 2 ? parts : ['pods', only]));
    }
  }
  if (rollout && positional.length === 1) {
    const parts = positional[0]!.split('/');
    if (parts.length === 2 && !parts.includes('')) positional.splice(0, 1, ...parts);
  }
  if (positional.length > 2) return unstructured('it names more than one object');
  const [kind, name] = positional;
  if (kind?.includes(',')) {
    return unstructured('it names several resource types');
  }
  if (positional.some((p) => p.includes('/'))) {
    return unstructured('it writes the object as kind/name');
  }

  // Absent fields are omitted, not undefined, so structures compare cleanly.
  return {
    kind: 'structured',
    value: {
      verb,
      ...(kind !== undefined && { kind }),
      ...(name !== undefined && { name }),
      ...(namespace !== undefined && { namespace }),
      flags,
    },
    ...(rest !== '' && { rest }),
  };
}

/** Canonical text for the structured form. Disabled flags are kept in the model, not the text. */
export function renderCommand(s: Structured): string {
  const bad = (what: string): never => {
    throw new TypeError(`cannot render: ${what}`);
  };
  const word = (what: string, v: string): string => {
    if (v === '' || v.startsWith('-')) bad(`${what} must not be empty or start with "-"`);
    return renderWord(v);
  };
  const helm = s.verb.startsWith('helm ');
  if (!helm && s.name !== undefined && s.kind === undefined) bad('a name needs a kind');

  const parts = helm ? [s.verb] : ['kubectl', isRollout(s.verb) ? s.verb : word('verb', s.verb)];
  if (helm) {
    if (!/^helm [a-z]+( [a-z]+)?$/.test(s.verb)) bad('verb must be a command of helm');
    parts.push(...helmOrder(s).map((v) => word('field', v)));
  } else if (isRollout(s.verb) && s.name !== undefined) {
    parts.push(`${word('kind', s.kind!)}/${word('name', s.name)}`);
  } else if (SLASH_VERBS.has(s.verb)) {
    // A kind with no name yet is left out: `kubectl logs pods` reads the logs of a pod called pods.
    if (s.name !== undefined) parts.push(`${word('kind', s.kind!)}/${word('name', s.name)}`);
  } else {
    if (s.kind !== undefined) parts.push(word('kind', s.kind));
    if (s.name !== undefined) parts.push(word('name', s.name));
  }
  if (s.namespace !== undefined) parts.push('-n', word('namespace', s.namespace));
  for (const f of s.flags) {
    if (!f.enabled) continue;
    if (!/^-[A-Za-z]$|^--[A-Za-z][A-Za-z0-9-]*$/.test(f.name)) bad(`${f.name} is not a flag name`);
    if (f.value === undefined) parts.push(f.name);
    else if (f.name.startsWith('--')) parts.push(`${f.name}=${renderWord(f.value)}`);
    else parts.push(f.name, renderWord(f.value));
  }
  return parts.join(' ');
}

/* --------------------------------------------------------------- local file paths in an argv */

/**
 * The flags whose value is a path on the machine kubectl runs on, long spelling and shorthand.
 * A kubectl fact, and the whole list: everything else kubectl reads from disk arrives through a
 * kubeconfig this app supplies, or through a path the gate rejects outright (`--profile-output`).
 */
const FILE_FLAG_PAIRS: readonly (readonly [string, string])[] = [
  ['--filename', 'f'],
  ['--kustomize', 'k'],
];
export const FILE_FLAGS: ReadonlySet<string> = new Set(
  FILE_FLAG_PAIRS.flatMap(([long, short]) => [long, `-${short}`]),
);

/** One file-flag value, and enough about how it is written to put a different value back. */
export type FilePathSite = {
  /** The word this flag starts at. */
  readonly index: number;
  /** The long spelling, for a reason a person reads. */
  readonly flag: string;
  readonly value: string;
  /** Where the value is written: in this word, or as the word after it. */
  readonly inWord: boolean;
};

/**
 * Every local path a file flag names, in order.
 *
 * Read with the DISPATCHED command's own arity, which is the only way to get this right: on
 * `logs`, `-f` is `--follow` and the word after it is the POD, so a reader that trusted the
 * spelling would call `web-1` a filename — and a rewriter that trusted it would replace the pod
 * name with a path. Words after `--` belong to another program and are left alone.
 */
export function filePathSites(argv: readonly string[]): FilePathSite[] {
  const at = locateCommandName(argv);
  const verb = at.kind === 'name' ? argv[at.index] : undefined;
  const sites: FilePathSite[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') break;
    if (!isFlag(word)) continue;
    for (const [long, short] of FILE_FLAG_PAIRS) {
      // The spelling used, not the long name: `flagArity('--filename', 'logs')` is unknown, but
      // `flagValueAt` would still match `-f` against the shorthand and take the next word.
      const used = word.startsWith('--')
        ? (longFlagName(word) === long ? long : undefined)
        : (shorthandLetters(word, verb).includes(short) ? `-${short}` : undefined);
      if (used === undefined || flagArity(used, verb) !== 'value') continue;
      const value = flagValueAt(argv, i, long, short, verb);
      if (value === undefined) continue;
      const inWord = word.includes('=') || (!word.startsWith('--') && gluedValue(word, shorthandLetters(word, verb).length) !== undefined);
      sites.push({ index: i, flag: long, value, inWord });
      break;
    }
  }
  return sites;
}

/** Whether it reads a manifest from standard input. In the app, that is what is in the Editor. */
export const readsManifest = (argv: readonly string[]): boolean =>
  filePathSites(argv).some((s) => s.flag === '--filename' && s.value === '-');

/** A path kubectl reads from somewhere other than this machine's filesystem. */
const REMOTE_PATH = /^(https?|ftp):\/\//i;
export const isRemotePath = (value: string): boolean => REMOTE_PATH.test(value);

/**
 * True when a file-flag value names a path that this machine would resolve against a working
 * directory. `-` is stdin, a URL is fetched, and an absolute path means the same thing wherever
 * it is read from; everything else depends on where the reader happens to be standing.
 *
 * "Absolute" is `namesOneFile`, not `path.isAbsolute`: on Windows the latter accepts a rooted path
 * with no drive, which Windows then reads against the process's CURRENT DRIVE. Left alone,
 * `-f \configs\app.yaml` from a user standing on `E:` was handed to kubectl verbatim and read
 * from the SERVICE's drive instead — a different file of the same name, which gate.ts calls "the
 * one outcome nobody can detect" and which is the reason this function exists.
 */
export function isRelativeFilePath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (value === '' || value === '-') return false;
  if (REMOTE_PATH.test(value)) return false;
  return !namesOneFile(value, platform);
}

/* ------------------------------------------- local paths that no file flag names */

/**
 * Local paths an argv names WITHOUT a file flag. A per-command table, because the same spelling
 * means different things on different commands: `-o` is an output FORMAT on every verb but
 * `kustomize`, where it is the file the rendered manifests are written to — verified, and it
 * wrote the file with no confirmation asked.
 *
 * `--output-directory` is keyed under `cluster-info` rather than `cluster-info dump`, which is
 * where the generated table defines it. The flag is defined by that one subcommand and by nothing
 * else in the whole table, so reading it wherever `cluster-info` is dispatched costs an argv
 * kubectl would reject anyway; `command.test.ts` pins its arity against the subcommand's entry.
 */
type PathFlag = { readonly long: string; readonly short?: string };
const COMMAND_PATH_FLAGS: ReadonlyMap<string, readonly PathFlag[]> = new Map([
  ['cluster-info', [{ long: '--output-directory' }]],
  ['kustomize', [{ long: '--output', short: 'o' }]],
]);

/**
 * True when a value is spelled as a path relative to where the reader stands. Narrower than
 * `isRelativeFilePath`, and used for `kustomize`, whose argument may also be a REMOTE target with
 * no URL scheme at all: verified against v1.36.1 (kustomize v5.8.1),
 * `kubectl kustomize github.com/kubernetes-sigs/kustomize/examples/helloWorld` is fetched from
 * GitHub and exits 0, while `example.com/foo` and `gitlab.com/org/repo` are read as local
 * directories. Which bare words kustomize claims as a repo spec is kustomize's own grammar, and
 * re-implementing another program's grammar is exactly what this file does not do. A leading `.`
 * is the one spelling no repo spec can have, so those resolve and nothing else is touched.
 */
function isDotRelative(value: string): boolean {
  return value === '.' || value === '..' || value.startsWith('./') || value.startsWith('../');
}

/**
 * Commands whose POSITIONAL arguments name local paths, with the rule for telling which ones.
 *
 *   cp         `[[namespace/]pod:]path`, and kubectl's own `extractFileSpec` splits on the FIRST
 *              colon — so a word with any colon in it is a remote spec and must not be rewritten.
 *              Verified: `cp ./odd:dir/f pod:/remote` is answered "one of src or dest must be a
 *              local file specification", because kubectl read `./odd` as a pod name. Which side
 *              is local follows the direction of the copy, which is why both are read the same
 *              way rather than by position.
 *   kustomize  one optional directory, which may be a remote target: see isDotRelative.
 */
type PathPositionals = {
  /** What to call this position in a reason a person reads. */
  readonly what: string;
  readonly isLocal: (word: string) => boolean;
  /** The path kubectl uses when the command carries no positional at all. */
  readonly whenAbsent?: string;
};
const COMMAND_PATH_POSITIONALS: ReadonlyMap<string, PathPositionals> = new Map([
  ['cp', { what: 'the local side of kubectl cp', isLocal: (w: string) => !w.includes(':') }],
  ['kustomize', { what: "kubectl kustomize's directory", isLocal: isDotRelative, whenAbsent: '.' }],
]);

/**
 * Indices of the positional words after the command name, read with the DISPATCHED command's own
 * flag arity so that a flag's VALUE is never mistaken for one — `cp -c app ./local pod:/remote`
 * must not rewrite the container name. Stops at `--`, after which the words are another
 * program's, and stops at a flag the table cannot read rather than guessing which of the words
 * behind it is a path.
 */
function positionalsAfter(argv: readonly string[], nameIndex: number, verb: string): number[] {
  const out: number[] = [];
  let i = nameIndex + 1;
  while (i < argv.length) {
    const word = argv[i]!;
    if (word === '--') break;
    if (!isFlag(word)) {
      out.push(i);
      i++;
      continue;
    }
    const arity = clusterArity(word, verb);
    if (arity === 'value') i += 2;
    else if (arity === 'bool') i++;
    else break;
  }
  return out;
}

/** One local path in an argv, and enough about how it is written to put a different value back. */
export type LocalPathSite = {
  /** The word this path is written in or named by; where it would be inserted, when implicit. */
  readonly index: number;
  /** What to call it in a reason a person reads: a flag's long spelling, or a phrase. */
  readonly what: string;
  readonly value: string;
  /** Where the value is written: in the word at `index`, or as the word after it. */
  readonly inWord: boolean;
  /** No word carries this path at all: kubectl defaults it to its own working directory. */
  readonly implicit?: true;
};

/**
 * Every local path in an argv, in order: the file-flag values above, plus the per-command flags
 * and positionals that name a path without one, plus the path a command DEFAULTS to when it
 * carries none.
 *
 * Kept separate from `filePathSites` rather than folded into it. The gate's `fileFlag` asks "does
 * the resource come from a file nobody read", which is a different question with different
 * consequences (`FILE_READ_VERBS`, and the Secret-exposure marking), and a positional directory
 * is not an answer to it.
 */
export function localPathSites(argv: readonly string[]): LocalPathSite[] {
  const sites: LocalPathSite[] = filePathSites(argv).map((s) => ({
    index: s.index, what: s.flag, value: s.value, inWord: s.inWord,
  }));
  const at = locateCommandName(argv);
  if (at.kind !== 'name') return sites;
  const verb = argv[at.index]!;

  for (const { long, short } of COMMAND_PATH_FLAGS.get(verb) ?? []) {
    for (let i = 0; i < argv.length; i++) {
      const word = argv[i]!;
      if (word === '--') break;
      if (!isFlag(word)) continue;
      const names = word.startsWith('--')
        ? longFlagName(word) === long
        : short !== undefined && shorthandLetters(word, verb).includes(short);
      if (!names) continue;
      const value = flagValueAt(argv, i, long, short, verb);
      if (value === undefined) continue;
      const inWord = word.includes('=')
        || (!word.startsWith('--') && gluedValue(word, shorthandLetters(word, verb).length) !== undefined);
      sites.push({ index: i, what: long, value, inWord });
    }
  }

  const positionals = COMMAND_PATH_POSITIONALS.get(verb);
  if (positionals !== undefined) {
    const indices = positionalsAfter(argv, at.index, verb);
    for (const i of indices) {
      if (positionals.isLocal(argv[i]!)) {
        sites.push({ index: i, what: positionals.what, value: argv[i]!, inWord: true });
      }
    }
    // Only when the command carries NO positional: a word that is there, local or not, is the
    // one kubectl reads, and the default never applies.
    if (indices.length === 0 && positionals.whenAbsent !== undefined) {
      sites.push({
        index: at.index + 1,
        what: positionals.what,
        value: positionals.whenAbsent,
        inWord: false,
        implicit: true,
      });
    }
  }
  return sites;
}

/**
 * The same argv with every relative local path resolved against `cwd`.
 *
 * The service's child inherits the SERVICE's working directory — wherever `npm start` ran — so
 * `-f ./x.yaml` meant a file in the service's directory, not in the caller's. A caller that knows
 * where it is standing says so and gets the file it meant; one that does not is refused by the
 * gate rather than handed a different file. Resolving here, next to the flag table, is what makes
 * `logs -f web-1` survive it: the pod name is not a file-flag value and is not touched.
 *
 * The child's own `cwd` is deliberately NOT set to the caller's. That would hand a caller control
 * of the working directory of a process this app spawns, and nothing in the gate has reasoned
 * about what that permits; rewriting the words instead keeps every path the gate classifies
 * visible in the argv it classified.
 */
export function resolveLocalPaths(argv: readonly string[], cwd: string): string[] {
  return rewriteLocalPaths(argv, (value) => (isRelativeFilePath(value) ? path.resolve(cwd, value) : undefined));
}

/**
 * The same argv with a leading `~` read as the home folder, as a shell would have done before
 * kubectl saw it. Local paths only: `~` in a pod is the pod's business, and `~other` is nobody's.
 */
export function expandHome(argv: readonly string[], home: string): string[] {
  return rewriteLocalPaths(argv, (value) => (/^~(?=$|[\\/])/.test(value) ? path.join(home, value.slice(1)) : undefined));
}

/** @param to what a local path becomes, or undefined to leave it. */
function rewriteLocalPaths(argv: readonly string[], to: (value: string) => string | undefined): string[] {
  const out = [...argv];
  const inserts: { at: number; value: string }[] = [];
  for (const site of localPathSites(argv)) {
    const absolute = to(site.value);
    if (absolute === undefined) continue;
    if (site.implicit === true) {
      inserts.push({ at: site.index, value: absolute });
    } else if (site.inWord) {
      const word = out[site.index]!;
      out[site.index] = word.slice(0, word.length - site.value.length) + absolute;
    } else {
      out[site.index + 1] = absolute;
    }
  }
  // Inserted last and from the back, so every index taken from the original argv still points
  // where it did while the words were being rewritten.
  for (const insert of [...inserts].sort((a, b) => b.at - a.at)) out.splice(insert.at, 0, insert.value);
  return out;
}

/* ------------------------------------------------------------ where a command acts */

/** The namespace an argv names: one, all of them, or none, which leaves it to the context. */
export type NamespaceScope = { kind: 'named'; name: string } | { kind: 'all' } | { kind: 'unset' };

/**
 * Which namespace this argv acts in, as kubectl will read it: the last `-n` wins, `-A` wins over
 * any of them, and everything after `--` belongs to another program.
 *
 * For telling a person, before they approve it, where a command will land. It decides nothing
 * about whether the command may run.
 */
export function namespaceOf(argv: readonly string[]): NamespaceScope {
  const at = locateCommandName(argv);
  const verb = at.kind === 'name' ? argv[at.index] : undefined;
  let name: string | undefined;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') break;
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      const flag = longFlagName(word);
      const value = word.includes('=') ? word.slice(flag.length + 1) : undefined;
      if (flag === '--all-namespaces') all = value !== 'false';
      else if (flag === '--namespace') name = value ?? argv[++i];
      else if (value === undefined && flagArity(flag, verb) === 'value') i++;
      continue;
    }
    const letters = shorthandLetters(word, verb);
    const last = letters.at(-1)!;
    if (letters.includes('A')) all = true;
    if (!shortFlagTakesValue(last, verb)) continue;
    const value = gluedValue(word, letters.length) ?? argv[++i];
    if (last === 'n') name = value;
  }
  if (verb === 'cp' && at.kind === 'name') {
    // `shop/web:/path`: kubectl takes this one over `-n`.
    const { words } = argumentsAfter(argv, at.index);
    name = words.map((w) => /^([^/:]+)\/[^/:]+:/.exec(w)?.[1]).find((n) => n !== undefined) ?? name;
  }
  if (all) return { kind: 'all' };
  return name === undefined || name === '' ? { kind: 'unset' } : { kind: 'named', name };
}

/* ------------------------------------------------------------ output that arrives over time */

/** Verbs that print as they go and end when the cluster, or the user, says so. */
const STREAMING_VERBS: ReadonlySet<string> = new Set(['attach', 'port-forward', 'wait', 'drain']);

/** Verbs that do so when a flag asks for it, and the flags that ask. */
const FOLLOW_FLAGS: ReadonlyMap<string, { long: readonly string[]; short: string }> = new Map([
  ['logs', { long: ['--follow'], short: 'f' }],
  ['get', { long: ['--watch', '--watch-only'], short: 'w' }],
  ['events', { long: ['--watch'], short: 'w' }],
]);

/** What follows the verb: the words that are neither a flag nor its value, and the flags' names. */
function argumentsAfter(argv: readonly string[], verbIndex: number): {
  words: string[]; flags: Set<string>; separator: boolean;
} {
  const verb = argv[verbIndex]!;
  const words: string[] = [];
  const flags = new Set<string>();
  for (let i = verbIndex + 1; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') return { words, flags, separator: true };
    if (!isFlag(word)) {
      words.push(word);
    } else if (word.startsWith('--')) {
      flags.add(longFlagName(word));
      if (!word.includes('=') && flagArity(word, verb) === 'value') i++;
    } else {
      const letters = shorthandLetters(word, verb);
      for (const l of letters) flags.add(`-${l}`);
      if (shortFlagTakesValue(letters.at(-1)!, verb) && gluedValue(word, letters.length) === undefined) i++;
    }
  }
  return { words, flags, separator: false };
}

/**
 * `kubectl edit` without its editor: the `get` that reads the one object it is about. The editor is
 * the page's, and `replace` puts the object back. Refused is what would not be the same as kubectl.
 */
export function editAsGet(argv: readonly string[]): { argv: string[] } | { refused: string } {
  const at = locateCommandName(argv);
  if (at.kind === 'none' || argv[at.index] !== 'edit') return { refused: 'this opens what kubectl edit names, and nothing else' };
  const { words, flags } = argumentsAfter(argv, at.index);
  const known = new Set(['-n', '--namespace', '-o', '--output']);
  const other = [...flags].find((f) => !known.has(f));
  if (other !== undefined) return { refused: `kubectl edit works here with a type, a name and a namespace. It doesn't take ${other}` };
  const [first = ''] = words;
  if (words.length === 0 || (words.length === 1 && !first.includes('/'))) return { refused: 'which object? Like kubectl edit deploy/web' };
  if (words.length > (first.includes('/') ? 1 : 2) || first.includes(',')) return { refused: 'kubectl edit works here on one object at a time' };
  let output: string | undefined;
  for (let i = 0; i < argv.length; i++) output = flagValueAt(argv, i, '--output', 'o', 'edit') ?? output;
  if (output !== undefined && output !== 'yaml') return { refused: 'kubectl edit works here in YAML only: leave out -o' };
  const get = argv.map((word, i) => (i === at.index ? 'get' : word));
  return { argv: output === undefined ? insertFlags(get, ['-o', 'yaml']) : get };
}

/** Where a `cp` out of a container puts it on this machine. Undefined for every other command. */
export function copyTarget(argv: readonly string[]): string | undefined {
  const at = locateCommandName(argv);
  return copyDirection(argv) === 'from' && at.kind === 'name' ? argumentsAfter(argv, at.index).words[1] : undefined;
}

/** Which way a `cp` goes: `to` a container or `from` one. Undefined for one kubectl would refuse. */
export function copyDirection(argv: readonly string[]): 'to' | 'from' | undefined {
  const at = locateCommandName(argv);
  if (at.kind === 'none' || argv[at.index] !== 'cp') return undefined;
  const { words } = argumentsAfter(argv, at.index);
  // As in COMMAND_PATH_POSITIONALS: a colon is what makes it a path in a container.
  const [source, target] = words.map((w) => w.includes(':'));
  return words.length !== 2 || source === target ? undefined : source ? 'from' : 'to';
}

/**
 * What a command kubectl would refuse as it stands still needs, in words for the line under the
 * bar, or undefined. A hint about the verbs the dropdown builds and nothing more: no command is
 * held back for it, and kubectl's own error is still the answer when this has none.
 */
export function stillNeeds(argv: readonly string[]): string | undefined {
  const at = locateCommandName(argv);
  if (at.kind === 'none') return undefined;
  const verb = argv[at.index]!;
  const { words, flags, separator } = argumentsAfter(argv, at.index);
  const has = (...names: string[]): boolean => names.some((n) => flags.has(n));
  const selected = has('-l', '--selector', '--all', '--field-selector');
  if (verb === 'logs') return words.length > 0 || selected ? undefined : 'a name: which pod to read';
  if (has('-f', '--filename', '-k', '--kustomize', '--raw')) return undefined;
  if (verb === 'attach') return words.length > 0 ? undefined : 'a name: which pod to attach to';
  if (verb === 'exec' || verb === 'port-forward') {
    if (words.length === 0) return 'a name: which pod to use';
    if (verb === 'exec') return separator ? undefined : 'a command to run, after -- ';
    return words.length > 1 ? undefined : 'a port, like 8080:80';
  }
  if (verb === 'rollout') {
    if (!ROLLOUT.has(words[0] ?? '')) return undefined;
    words.shift();
  } else if (!STRUCTURED_VERBS.has(verb)) return undefined;
  if (words.length === 0) return `a resource, like ${verb === 'rollout' ? 'deployment/web' : 'pods'}`;
  if (['get', 'describe', 'top', 'explain'].includes(verb)) return undefined;
  if (words.length < 2 && !words[0]?.includes('/') && !selected) return 'a name';
  if (verb === 'scale' && !has('--replicas')) return 'a count, like --replicas=3';
  if (verb === 'expose' && !has('--port')) return 'a port, like --port=80';
  if (verb === 'autoscale' && !has('--max')) return 'a limit, like --max=5';
  if (verb === 'wait' && !has('--for')) return 'something to wait for, like --for=condition=Ready';
  if (verb === 'patch' && !has('-p', '--patch', '--patch-file')) return 'a patch, after -p';
  if ((verb === 'label' || verb === 'annotate') && !has('--list') && !words.some((w) => /=|-$/.test(w))) {
    return 'what to set, like key=value';
  }
  return undefined;
}

/**
 * What a command's stdout is, for whoever draws it. `one` is the object it is all about, if the command
 * names one. In a table `kind` is absent when each row names its own. With `changes` every line begins with
 * what happened to that row: see `showsChanges`. With `watch` it could be kept up to date: see `canWatch`.
 * A log of one pod where there can be others says in `more` what to add for all of them: see `everyPod`.
 */
export type OutputShape =
  | { format: 'json' | 'yaml' | 'text'; one?: { kind: string; name: string; namespace?: string } }
  | { format: 'log'; more?: string }
  | { format: 'table'; kind?: string; namespace?: string; changes?: true; watch?: true; helm?: 'releases' | 'revisions' | 'charts'; release?: string };

/**
 * What this argv asked kubectl to print, or undefined for plain text. For drawing it and nothing
 * else: a page that is wrong about this shows a plainer picture of the same bytes.
 */
export function outputShape(argv: readonly string[]): OutputShape | undefined {
  const at = locateCommandName(argv);
  if (at.kind === 'none') return undefined;
  const verb = argv[at.index]!;
  const { words, flags } = argumentsAfter(argv, at.index);
  let output: string | undefined;
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    output = flagValueAt(argv, i, '--output', 'o', verb) ?? output;
  }
  if (verb === 'logs') {
    const more = everyPod(argv, at.index);
    return { format: 'log', ...(more !== undefined && { more }) };
  }
  if (flags.has('--raw')) return { format: 'json' };
  const where = namespaceOf(argv), namespace = where.kind === 'named' && { namespace: where.name };
  const [type, name, ...more] = words.length === 1 ? words[0]!.split('/') : words;
  const isOne = ['get', 'describe'].includes(verb) && type && name && more.length === 0 && !/[/,]/.test(type + name);
  const one = isOne && { one: { kind: type, name, ...namespace } };
  if (output === 'json' || output === 'yaml') return { format: output, ...one };
  if (verb === 'describe' && one) return { format: 'text', ...one };
  if ((verb !== 'get' && verb !== 'top') || flags.has('--no-headers')) return undefined;
  if (output !== undefined && output !== 'wide') return undefined;
  const kind = words[0]?.split('/')[0];
  return { format: 'table', ...(kind !== undefined && kind !== 'all' && !kind.includes(',') && { kind }), ...namespace };
}

/**
 * True when this frozen argv's output arrives over time, so it needs the streaming transport
 * rather than one `execFile` and a receipt.
 *
 * **This picks a transport and nothing else.** It is not a permission: `classify` sees the same
 * argv and answers exactly as it would without this, and the route that uses it runs the gate
 * first like every other caller. What it buys is that the engine and the page agree about which
 * shape streams, instead of the page looking for an `-f` with a rule of its own.
 *
 * Three shapes. A verb that is long-lived by itself; `rollout status`, which is one subcommand of
 * a verb that otherwise finishes; and a verb a flag makes long-lived. `exec` and `attach` are
 * long-lived too and are not here: they need a terminal the gate refuses.
 *
 * The flag is read with the DISPATCHED command's own arity, which is the whole reason this lives
 * beside the flag table: on `logs`, `-f` is `--follow`, and on `get` the same letter names a file.
 * A transport chosen by looking for `-f` anywhere would send `get -f secret.yaml` down a path with
 * no deadline on it. Scanning stops at `--`, after which `tail -f` belongs to another program.
 *
 * Presence decides, in any spelling, as it does for the gate's own terminal-flag read: parsing
 * Go's `--follow=false` spellings is more machinery than the case is worth, and the cost is one
 * odd spelling taking a transport that ends the moment kubectl exits.
 */
export function streamsOutput(argv: readonly string[]): boolean {
  const at = locateCommandName(argv);
  if (at.kind === 'none') return false;
  const verb = argv[at.index]!;
  if (STREAMING_VERBS.has(verb)) return true;
  if (verb === 'rollout') return argumentsAfter(argv, at.index).words[0] === 'status';
  const flag = FOLLOW_FLAGS.get(verb);
  if (flag === undefined) return false;
  for (const word of argv) {
    if (word === '--') return false;
    if (!isFlag(word)) continue;
    if (word.startsWith('--')) {
      if (flag.long.includes(longFlagName(word))) return true;
    } else if (shorthandLetters(word, verb).includes(flag.short)) {
      return true;
    }
  }
  return false;
}

/**
 * What makes `logs deploy/web` the log of all its pods, where kubectl takes one of them. With the times, because
 * kubectl prints one pod after the other. And with an end to it, because all of them is a lot, and what is more
 * than the app keeps would be missing from the last ones.
 */
function everyPod(argv: readonly string[], verbIndex: number): string | undefined {
  const { words, flags, separator } = argumentsAfter(argv, verbIndex), [target = ''] = words;
  if (separator || words.length !== 1 || !target.includes('/') || /^(po|pods?)\//i.test(target) || flags.has('--all-pods')) return undefined;
  const has = (...names: string[]): boolean => names.some((name) => flags.has(name));
  return ['--all-pods', !has('--timestamps') && '--timestamps', !has('--tail', '--since', '--since-time', '--limit-bytes') && '--tail=1000',
    // It follows five by itself, and no more.
    streamsOutput(argv) && !has('--max-log-requests') && '--max-log-requests=50'].filter(Boolean).join(' ');
}

/**
 * True for a `get -w` that prints a table. kubectl only prints how a row looks now, and so not that one is
 * gone, unless it is asked with `--output-watch-events`. Somebody who wrote that wants to read it. And with
 * `--watch=false` kubectl does not take it.
 */
export function showsChanges(argv: readonly string[]): boolean {
  return streamsOutput(argv) && outputShape(argv)?.format === 'table'
    && !argv.some((w) => /^(--output-watch-events|(--watch|--watch-only|-\w*w)=)/.test(w));
}

/** True for a table that `-w` at the end keeps up to date. kubectl does that for one type, and for one object of it or all of them. */
export function canWatch(argv: readonly string[]): boolean {
  const shape = outputShape(argv);
  const at = locateCommandName(argv);
  if (shape?.format !== 'table' || shape.kind === undefined || at.kind === 'none' || argv[at.index] !== 'get' || streamsOutput(argv)) return false;
  const { words, flags, separator } = argumentsAfter(argv, at.index);
  return !separator && words.length <= (words[0]!.includes('/') ? 1 : 2) && !flags.has('--sort-by');
}

/** True for the ones of those that somebody has to stop. The others end when the cluster is done. */
export function runsUntilStopped(argv: readonly string[]): boolean {
  const at = locateCommandName(argv);
  return at.kind === 'name' && streamsOutput(argv) && !['wait', 'drain', 'rollout'].includes(argv[at.index]!);
}
