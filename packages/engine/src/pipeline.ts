/**
 * Pipes and redirects, without a shell.
 *
 * `kubectl get pods | grep web > ~/web.txt` is split here into programs, each with its own words. This
 * process starts them itself and hands the output of one to the next. No shell reads any of it, so
 * nothing in a value or a file can become a command.
 *
 * Every kubectl and helm in the line goes through the gate, wherever it stands. Another program runs without a
 * question only when `onlyReads` knows that all it can do is print. Everything else asks, and so does
 * writing a file. It is one question about the whole line, and the answer is good for that line only.
 *
 * A single Helm command is a line as well, of one program.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import {
  expandHome, freeze, interpolate, InterpolationError, isNowhere, locateCommandName, ParseError, quoteCommand, quoteWords, readsManifest, resolveLocalPaths,
  runsUntilStopped, splitLine, wordsIn, type Line, type OutputShape,
} from './command.js';
import { asksForTerminal, classify, classifyForAssistant, NEEDS_TERMINAL, takesInput, type Classification, type Grants } from './gate.js';
import { classifyHelm, PRINTS_PASSWORDS, readHelm, redactHelm, resolveHelmPaths } from './helm.js';
import { namesOneFile } from './paths.js';
import { endWithEngine } from './proxy.js';
import type { Child } from './pty.js';
import { MAX_TEXT_BYTES, redactArgv, redactText, typedValues } from './trace.js';

/** One program. kubectl and helm have no `file`: which one runs is the app's choice, and not the PATH's. */
export type Step = { name: string; file?: string; argv: string[]; errors?: 'joined' | 'dropped' };

export type Pipeline = {
  steps: Step[];
  input?: string;
  /** `exists` is part of what is approved: a yes to a new file is not one to replacing it. */
  output?: { path: string; append: boolean; exists: boolean } | 'nowhere';
};

export const isKubectl = (step: Step): boolean => step.file === undefined && step.name === 'kubectl';
export const isHelm = (step: Step): boolean => step.file === undefined && step.name === 'helm';
/** The two that talk to the cluster, and that the app has a say about. All others are programs of this computer. */
export const isOurs = (step: Step): boolean => isKubectl(step) || isHelm(step);

/* ------------------------------------------------------------------------ from the text */

type Reading = {
  vars: Record<string, string>;
  home: string;
  /** The PATH, as a list. */
  path: readonly string[];
  /** What a relative file is relative to. Without one it is refused. */
  cwd?: string;
  platform?: NodeJS.Platform;
};

/** Fill in the variables, split the words and find the programs and files. Throws what is wrong with the line. */
export async function pipelineOf(line: Line, o: Reading): Promise<Pipeline> {
  const platform = o.platform ?? process.platform;
  const steps: Step[] = [];
  for (const { text, errors } of line.parts) {
    const with_ = errors === undefined ? {} : { errors };
    if (wordsIn(text)[0] === 'kubectl') {
      const argv = expandHome(freeze(interpolate(text, o.vars)), o.home);
      steps.push({ name: 'kubectl', argv: o.cwd === undefined ? argv : resolveLocalPaths(argv, o.cwd), ...with_ });
      continue;
    }
    const [name, ...argv] = wordsIn(interpolate(text, o.vars, false), o.home) as [string, ...string[]];
    if (name === 'helm') {
      const variable = (words: number): boolean => wordsIn(text).slice(1, 1 + words).some((w) => w.includes('{{'));
      if (variable(1) || variable(readHelm(argv).name.split(' ').length)) throw new InterpolationError('a variable is in the command of helm');
      steps.push({ name, argv: resolveHelmPaths(argv, o.cwd, platform), ...with_ });
      continue;
    }
    const ours = /(?:^|[\\/])(kubectl|helm)(?:\.exe)?$/i.exec(name)?.[1];
    if (ours !== undefined) throw new ParseError(`write just "${ours.toLowerCase()}": the app picks the one that runs`);
    const file = await findProgram(name, o.path, platform);
    if (file === undefined) throw new ParseError(`there is no program called ${name} on this computer`);
    steps.push({ name, file, argv, ...with_ });
  }
  if (!steps.some(isOurs)) throw new ParseError('there is no kubectl or helm in this line');
  const input = line.input === undefined ? undefined : await place(line.input, o, platform);
  if (input?.exists === false) throw new ParseError(`there is no file ${input.path}`);
  const output = line.output === undefined ? undefined
    : isNowhere(line.output.to) ? 'nowhere' as const
      : { append: line.output.append, ...await place(line.output.to, o, platform) };
  const p: Pipeline = { steps, ...(input && { input: input.path }), ...(output && { output }) };
  // It is what `approvalWords` tells an operator from a word by, and no program could be given one.
  if (JSON.stringify(p).includes('\\u0000')) throw new ParseError('there is a character in it that no program can be given');
  return p;
}

async function findProgram(name: string, dirs: readonly string[], platform: NodeJS.Platform): Promise<string | undefined> {
  // On Windows only an .exe: Windows starts a .cmd or a .bat through a shell.
  const exe = platform === 'win32' && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  const places = /[\\/]/.test(name) ? (namesOneFile(exe, platform) ? [exe] : [])
    : dirs.filter((d) => path.isAbsolute(d)).map((d) => path.join(d, exe));
  for (const file of places) {
    const ok = await fs.access(file, fs.constants.X_OK).then(async () => (await fs.stat(file)).isFile()).catch(() => false);
    if (ok) return file;
  }
  return undefined;
}

/** The one file a word on the line names, by its real path. */
async function place(raw: string, o: Reading, platform: NodeJS.Platform): Promise<{ path: string; exists: boolean }> {
  // `x` stands where the program would, so that a variable may be the whole of the word.
  const word = wordsIn(interpolate(`x ${raw}`, o.vars, false), o.home)[1] ?? '';
  if (platform === 'win32' && /^[\\/]{2}/.test(word)) throw new ParseError(`${word} is on another computer`);
  if (!namesOneFile(word, platform) && o.cwd === undefined) {
    throw new ParseError(`"${word}" does not say in which folder. Write it as ~/${word}, or from the start of the disk.`);
  }
  const full = path.resolve(o.cwd ?? o.home, word);
  const real = await fs.realpath(full).catch(() => undefined);
  if (real !== undefined) {
    if (!(await fs.stat(real)).isFile()) throw new ParseError(`${full} is not a file`);
    return { path: real, exists: true };
  }
  const folder = await fs.realpath(path.dirname(full)).catch(() => undefined);
  if (folder === undefined) throw new ParseError(`there is no folder ${path.dirname(full)}`);
  return { path: path.join(folder, path.basename(full)), exists: false };
}

/* ---------------------------------------------------------------------- what it may do */

const anything = (): boolean => true;
const only = (allowed: RegExp) => (args: readonly string[]): boolean => args.every((a) => allowed.test(a));

/**
 * A pattern up to `end`. Inside brackets a `/` ends nothing, so `s/[/]/;s/w x/g` is one command that
 * writes a file. Brackets with the delimiter, a `[` or a leading `]` in them are read in more than one
 * way, and are not accepted.
 */
const sedPattern = (end: string): string =>
  `(?:(?!${end})[^\\\\\\[\\n]|\\\\.|\\[(?!\\^?\\])(?:\\[:[a-z]+:\\]|\\\\(?!${end})[^\\[\\]\\n]|(?!${end})[^\\\\\\[\\]\\n])+\\])*`;
/** `s/a/b/g`, `/a/d`, `2,5p` and `3q`. Another command of sed can write a file or start a program. */
const SED_COMMAND = `(?:s(?:${['/', '\\|', '#', ',', ':'].map((d) => `${d}${sedPattern(d)}${d}(?:(?!${d})[^\\\\\\n]|\\\\.)*${d}`).join('|')})[gpIi\\d]*`
  + `|(?:(?:\\d+|\\$)(?:,(?:\\d+|\\$))?|/${sedPattern('/')}/I?)?!?[pdq=])`;
const SED_SCRIPT = new RegExp(`^\\s*${SED_COMMAND}(?:\\s*;\\s*${SED_COMMAND})*\\s*$`);

function sedOnlyReads(args: readonly string[]): boolean {
  const scripts: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-e') scripts.push(args[++i] ?? '');
    else if (!a.startsWith('-') || a === '-') rest.push(a);
    else if (!/^-[nEr]+$/.test(a)) return false;
  }
  if (scripts.length === 0) scripts.push(rest[0] ?? '');
  return scripts.every((s) => SED_SCRIPT.test(s));
}

/** In awk, `>` and `|` write a file and start a program when they come after a `print`. Before one, `>` compares. */
function awkOnlyReads(args: readonly string[]): boolean {
  let i = 0;
  for (; args[i]?.startsWith('-'); i++) {
    if (args[i] === '-F' || args[i] === '-v') i++;
    else if (!/^-[Fv]./.test(args[i]!)) return false;
  }
  return args[i] !== undefined && !/system|getline|@|print[^]*[|>]/.test(args[i]!);
}

/**
 * The programs that run without a question, and with which words. All they can do is print what they
 * are given or what is in a file. What is not here asks, and what a newer version can do as well has
 * to be thought about before it is added.
 */
const FILTERS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  grep: anything, egrep: anything, fgrep: anything, findstr: anything, jq: anything, cat: anything, tac: anything, head: anything, tail: anything,
  wc: anything, cut: anything, tr: anything, nl: anything, rev: anything, fold: anything, column: anything, paste: anything, comm: anything, diff: anything,
  echo: anything, printf: anything, sha256sum: anything, shasum: anything, md5sum: anything,
  sort: only(/^(?:[^-].*|-|-[bdfghiMnrsuVz]*(?:[kt].*)?|--(?:reverse|unique|numeric-sort|version-sort))$/s),
  uniq: only(/^-(?:[cdDiu]+|[fsw]\d+)$/),
  base64: only(/^(?:-[dD]|-[bw]\d+|--decode|--wrap=\d+)$/),
  sed: sedOnlyReads,
  awk: awkOnlyReads,
};

/** Whether all this can do is print. By name only: one written with its path could be anything. */
export function onlyReads(name: string, args: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    // Reading from another computer signs in to it. And the `sort` of Windows writes a file with `/O`.
    if (args.some((a) => /^[\\/]{2}/.test(a)) || (name === 'sort' && args.length > 0)) return false;
  }
  return Object.hasOwn(FILTERS, name) && FILTERS[name]!(args);
}

/**
 * Whether what comes out can be from another file than what kubectl printed: `grep : - ~/.kube/config`.
 * A word that is a file counts as one, which at worst keeps too little.
 */
export async function readsOtherFiles(p: Pipeline, cwd: string): Promise<boolean> {
  const isFile = async (word: string): Promise<boolean> =>
    word !== '' && !word.includes('\0') && (await fs.stat(path.resolve(cwd, word)).catch(() => undefined))?.isDirectory() === false;
  for (const { name, argv } of p.steps.slice(p.steps.findLastIndex(isOurs) + 1)) {
    // These go through a folder, or make up the name of the file in their own language.
    if (/^[ef]?grep$/.test(name) && argv.some((a) => /^-(?:[a-zA-Z]*[rRd]|-(?:dereference-)?recursive|-directories)/.test(a))) return true;
    if (name === 'diff' || (name === 'findstr' && argv.some((a) => /^[-/]/.test(a) && /[sfgd]/i.test(a)))) return true;
    if (name === 'awk' && argv.some((a) => a.includes('ARG'))) return true;
    if (name === 'jq' && argv.some((a) => /\b(?:import|include)\b/.test(a))) return true;
    for (const a of argv) {
      if (await isFile(a) || (a.startsWith('-') && (await isFile(a.slice(2)) || await isFile(a.slice(a.indexOf('=') + 1))))) return true;
    }
  }
  return false;
}

/**
 * `helm get manifest web | kubectl diff -f -` asks nothing: what is in the release goes into the
 * comparison only, and `kubectl diff` does not print what is in a Secret.
 */
function comparesRelease(steps: readonly Step[], at: number, reason: string): boolean {
  const [step, next] = [steps[at]!, steps[at + 1]];
  if (reason !== PRINTS_PASSWORDS || !isHelm(step) || readHelm(step.argv).name !== 'get manifest') return false;
  if (next === undefined || !isKubectl(next) || !readsManifest(next.argv)) return false;
  const name = locateCommandName(next.argv);
  return name.kind === 'name' && next.argv[name.index] === 'diff';
}

/** What the whole line needs: the gate's answer for every kubectl in it, the other programs and the file. */
export function weigh(p: Pipeline, grants: Grants, platform: NodeJS.Platform = process.platform, assistant = false): Classification {
  const asks: string[] = [];
  let touchesSecrets: Classification['touchesSecrets'] = { stdout: false, stderr: false };
  for (const [i, step] of p.steps.entries()) {
    if (isOurs(step)) {
      const c = isHelm(step) ? classifyHelm(step.argv, assistant) : (assistant ? classifyForAssistant : classify)(step.argv, grants, platform);
      if (c.decision === 'reject') return c;
      const fed = i > 0 || p.input !== undefined;
      if (isKubectl(step) && asksForTerminal(step.argv) && !(fed && takesInput(step.argv))) return { decision: 'reject', reason: NEEDS_TERMINAL, touchesSecrets: c.touchesSecrets };
      if (c.decision === 'confirm' && !comparesRelease(p.steps, i, c.reason)) asks.push(c.reason);
      // What an earlier one printed went into this one, and this one's own output is what is left.
      touchesSecrets = { ...c.touchesSecrets, stderr: touchesSecrets.stderr || c.touchesSecrets.stderr };
    } else if (!onlyReads(step.name, step.argv, platform)) {
      asks.push(`it runs ${step.name} on this computer, which can do anything you can`);
      touchesSecrets = { stdout: true, stderr: true };
    }
  }
  if (p.output !== undefined && p.output !== 'nowhere') {
    asks.push(`it ${p.output.exists ? (p.output.append ? 'adds to' : 'replaces') : 'makes'} the file ${p.output.path}`);
  }
  if (asks.length === 0) return { decision: 'allow', touchesSecrets };
  return { decision: 'confirm', reason: asks.join('. Also, '), touchesSecrets };
}

/**
 * The words an approval of the line is about. A NUL, which no word can have in it, marks what is an
 * operator and not a word that looks like one.
 */
export function approvalWords(p: Pipeline): string[] {
  const words: string[] = [];
  for (const [i, step] of p.steps.entries()) {
    if (i > 0) words.push('\0|');
    words.push(step.file ?? step.name, ...step.argv);
    if (step.errors !== undefined) words.push(`\0${step.errors}`);
  }
  if (p.input !== undefined) words.push('\0<', p.input);
  if (p.output === 'nowhere') words.push('\0nowhere');
  else if (p.output !== undefined) words.push(`\0${p.output.append ? '>>' : '>'}${p.output.exists ? '' : ' new'}`, p.output.path);
  return words;
}

/* ------------------------------------------------------------------------- as text again */

/** As it may be remembered: without the credentials in it. */
export const typedIn = (p: Pipeline): string[] => p.steps.flatMap((s) => typedValues(s.argv, wordsToStore(s)));
const wordsToStore = (step: Step): string[] =>
  (isKubectl(step) ? redactArgv(step.argv) : isHelm(step) ? redactHelm(step.argv) : redactArgv(step.argv).map((a) =>
    redactText(a.replace(/\b(bearer|basic)\s+\S+/gi, '$1 [redacted]'), { secretContext: false, headerValue: true }).text));

/** The line, so that reading it again gives the same one. With `store`, without the credentials in it. */
export function pipelineText(p: Pipeline, store = false): string {
  const parts = p.steps.map((step, i) => {
    const argv = store ? wordsToStore(step) : step.argv;
    return (isKubectl(step) ? quoteCommand(argv) : quoteWords([step.name, ...argv]))
      + (i === 0 && p.input !== undefined ? ` < ${quoteWords([p.input])}` : '')
      + (step.errors === 'joined' ? ' 2>&1' : step.errors === 'dropped' ? ' 2>/dev/null' : '');
  });
  const out = p.output === undefined ? '' : p.output === 'nowhere' ? ' > /dev/null' : ` ${p.output.append ? '>>' : '>'} ${quoteWords([p.output.path])}`;
  return parts.join(' | ') + out;
}

/** The same for a text that was stored or typed, or undefined when it is a single command. */
export function storableLine(text: string): string | undefined {
  const line = splitLine(text);
  if (line === undefined) return undefined;
  const word = (raw: string): string => wordsIn(raw)[0] ?? '';
  return pipelineText({
    steps: line.parts.map(({ text: t, errors }) => {
      const [name, ...argv] = wordsIn(t) as [string, ...string[]];
      return { name, argv, ...(!['kubectl', 'helm'].includes(name) && { file: name }), ...(errors && { errors }) };
    }),
    ...(line.input !== undefined && { input: word(line.input) }),
    ...(line.output !== undefined && { output: isNowhere(line.output.to) ? 'nowhere' : { path: word(line.output.to), append: line.output.append, exists: false } }),
  }, true);
}

/** What the output is, for whoever draws it. Lines of a log are still that when some were left out. */
export function pipelineShape(p: { steps: readonly { name: string }[] }, first: OutputShape | undefined): OutputShape | undefined {
  const rest = p.steps.slice(1).map((s) => s.name);
  if (!['kubectl', 'helm'].includes(p.steps[0]?.name ?? '')) return undefined;
  if (rest.length === 0) return first;
  if (first?.format === 'log' && rest.every((n) => ['grep', 'egrep', 'fgrep', 'findstr', 'head', 'tail'].includes(n))) return { format: 'log' };
  return first?.format === 'table' && rest.every((n) => n === 'head') ? first : undefined;
}

/* --------------------------------------------------------------------------- running it */

export type Ran = { name: string; exitCode: number | null; signal: NodeJS.Signals | null };

/** Nobody else's program runs inside it, and it prints for a page and not for a terminal. */
const HELM_ENV = { HELM_NO_PLUGINS: '1', NO_COLOR: '1' } as const;

/** The programs of a line, as the one child `run.ts` and `stream.ts` know how to read and to stop. */
export type Piped = Child & {
  /** How each of them ended, in order. */
  ran(): Ran[];
  /** What the last kubectl printed, when other programs came after it. Undefined when there was too much of it. */
  source(): string | undefined;
  /** How many bytes went into the file, when one was written. */
  wrote(): number | undefined;
};

type Start = {
  /** The kubectl and the helm to run, and the words for each step with the app's own flags in them. */
  kubectl: string;
  helm?: string;
  argvs: readonly (readonly string[])[];
  env: NodeJS.ProcessEnv;
  /** Where the other programs run. */
  cwd: string;
  /** What goes into the first one. */
  text?: string;
  /** Its output is watched as it arrives. */
  live?: boolean;
};

/** Without these they hold on to their output until there is a lot of it, which with `logs -f` can take all day. */
const AT_ONCE: Readonly<Record<string, string>> = { grep: '--line-buffered', egrep: '--line-buffered', fgrep: '--line-buffered', jq: '--unbuffered' };

export async function startPipeline(p: Pipeline, o: Start): Promise<Piped> {
  const last = p.steps.length - 1;
  const children: ChildProcess[] = [];
  const killAll = (signal: 'SIGTERM' | 'SIGKILL'): boolean =>
    children.map((c) => c.exitCode === null && c.signalCode === null && c.kill(signal)).some(Boolean);
  const exits: Promise<void>[] = [];
  const closes: Promise<void>[] = [];
  // The last one first: when one does not start, the kubectl before it has not done anything yet.
  for (let i = last; i >= 0; i--) {
    const step = p.steps[i]!;
    const file = step.file ?? (isHelm(step) ? o.helm : o.kubectl);
    if (file === undefined) throw new Error('there is no helm to run');
    const fed = i > 0 || p.input !== undefined || o.text !== undefined;
    const extra = o.live === true && !isKubectl(step) ? AT_ONCE[step.name] : undefined;
    const child = spawn(file, [...(extra === undefined ? [] : [extra]), ...o.argvs[i]!], {
      env: isHelm(step) ? { ...o.env, ...HELM_ENV } : o.env, stdio: [fed ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true, ...(!isKubectl(step) && { cwd: o.cwd }),
    });
    endWithEngine(child);
    exits.unshift(new Promise((resolve) => { child.once('exit', () => resolve()); }));
    closes.unshift(new Promise((resolve) => { child.once('close', () => resolve()); }));
    children.unshift(child);
    try {
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    } catch (e) {
      children.shift();
      killAll('SIGKILL');
      throw new Error(`could not run ${file} (${(e as NodeJS.ErrnoException).code ?? 'unknown'})`);
    }
    // From here they are about a program that has gone already, which the others notice by themselves.
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
  }

  const errors: Readable[] = [];
  const outputs = children.map((child, i) => {
    const how = p.steps[i]!.errors;
    if (how === 'joined') return joined([child.stdout!, child.stderr!]);
    if (how === 'dropped') child.stderr!.resume();
    else errors.push(child.stderr!);
    return child.stdout!;
  });

  /** The ones whose reader left first. That is how `| head` ends a command, and no failure of it. */
  const cutOff = new Set<number>();
  for (let i = 0; i < last; i++) {
    const [from, to] = [outputs[i]!, children[i + 1]!.stdin!];
    from.pipe(to);
    to.once('close', () => {
      if (from.readableEnded) return;
      cutOff.add(i);
      from.unpipe(to);
      // Closed, so that its next write fails, which is what ends it in a shell as well.
      children[i]!.stdout!.destroy();
      if (p.steps[i]!.errors === 'joined') children[i]!.stderr!.destroy();
      if (isKubectl(p.steps[i]!) && runsUntilStopped(p.steps[i]!.argv)) children[i]!.kill('SIGTERM');
    });
  }
  const { stdin } = children[0]!;
  if (p.input !== undefined) createReadStream(p.input).on('error', () => stdin?.end()).pipe(stdin!);
  else if (o.text !== undefined) stdin!.end(o.text);

  const speaker = p.steps.findLastIndex(isOurs);
  let heard: Buffer[] | undefined = speaker < last ? [] : undefined;
  let size = 0;
  if (heard !== undefined) {
    outputs[speaker]!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_TEXT_BYTES) heard = undefined;
      heard?.push(chunk);
    });
  }

  const whole = new EventEmitter() as EventEmitter & { -readonly [K in keyof Piped]: Piped[K] };
  const said = new PassThrough();
  let trouble = false;
  let bytes: number | undefined;
  let stdout = outputs[last]!;
  let written: Promise<void> = Promise.resolve();
  if (p.output !== undefined) {
    const from = stdout;
    const nothing = new PassThrough();
    stdout = nothing;
    if (p.output === 'nowhere') from.resume();
    else {
      const { path: file, append, exists } = p.output;
      written = intoFile(from, file, append ? 'a' : exists ? 'w' : 'wx', () => exits[last]!.then(() => failed(speaker) === undefined))
        .then((n) => { bytes = n; }, (e: NodeJS.ErrnoException) => {
          trouble = true;
          from.destroy();
          said.write(`could not write ${file}: ${e.code === 'EEXIST' ? 'by now there is a file with that name' : e.message}\n`);
        });
    }
    void written.then(() => nothing.end());
  }

  /** `diff` says with a 1 that there is a difference. */
  const failed = (i: number): ChildProcess | undefined => {
    const c = children[i]!;
    if (!isOurs(p.steps[i]!) || cutOff.has(i) || c.exitCode === 0) return undefined;
    const at = isKubectl(p.steps[i]!) ? locateCommandName(p.steps[i]!.argv) : { kind: 'none' as const };
    return c.exitCode === 1 && at.kind === 'name' && p.steps[i]!.argv[at.index] === 'diff' ? undefined : c;
  };

  joined(errors).pipe(said, { end: false });
  const pid = children[p.steps.findIndex(isOurs)]!.pid;
  Object.assign(whole, {
    ...(pid !== undefined && { pid }),
    exitCode: null, signalCode: null, stdout, stderr: said,
    kill: killAll,
    ran: () => children.map((c, i) => ({ name: p.steps[i]!.name, exitCode: c.exitCode, signal: c.signalCode })),
    source: () => (heard === undefined ? undefined : Buffer.concat(heard).toString('utf8')),
    wrote: () => bytes,
  });
  void Promise.all([...exits, written]).then(async () => {
    // A kubectl that went wrong counts, whatever the ones after it made of what it did say.
    const counts = children.map((_, i) => failed(i)).find((c) => c !== undefined) ?? children[last]!;
    whole.exitCode = trouble ? 1 : counts.exitCode;
    whole.signalCode = trouble ? null : counts.signalCode;
    whole.emit('exit', whole.exitCode, whole.signalCode);
    await Promise.all(closes);
    said.end();
    await Promise.all([stdout, said].map((s) => (s.readableEnded || s.destroyed ? undefined : new Promise((resolve) => { s.once('end', resolve).once('close', resolve); }))));
    whole.emit('close', whole.exitCode, whole.signalCode);
  });
  return whole;
}

/** All of them in one, which ends when the last of them does. */
function joined(streams: readonly Readable[]): Readable {
  if (streams.length === 1) return streams[0]!;
  const all = new PassThrough();
  let left = streams.length;
  if (left === 0) all.end();
  for (const s of streams) {
    s.pipe(all, { end: false });
    s.once('close', () => { if (--left === 0) all.end(); });
  }
  return all;
}

/**
 * Opened when there is something to put in it, or when it all went well without a word. A kubectl that
 * failed has not emptied the file that was there.
 */
async function intoFile(from: Readable, file: string, flags: string, wentWell: () => Promise<boolean>): Promise<number | undefined> {
  let handle: fs.FileHandle | undefined;
  let bytes = 0;
  try {
    const chunks = from[Symbol.asyncIterator]();
    for (;;) {
      // Ended from outside: what there was until then is in the file, as with a shell.
      const next = await chunks.next().catch(() => ({ done: true as const, value: undefined }));
      if (next.done) break;
      handle ??= await fs.open(file, flags, 0o600);
      await handle.appendFile(next.value as Buffer);
      bytes += (next.value as Buffer).length;
    }
    if (handle === undefined && await wentWell()) handle = await fs.open(file, flags, 0o600);
    return handle === undefined ? undefined : bytes;
  } finally {
    await handle?.close();
  }
}
