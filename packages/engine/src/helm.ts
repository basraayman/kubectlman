/**
 * Helm: how a command of it is read, and what this app lets it do.
 *
 * Which commands and flags there are comes out of Helm itself, in `generated/`. A flag that is not in
 * there is refused, so one that a later Helm adds does nothing until somebody has thought about it.
 */
import path from 'node:path';
import type { Flag, OutputShape, Parsed, Structured } from './command.js';
import type { Classification } from './gate.js';
import { HELM_TABLE } from './generated/helm-v4.3.3.js';
import { ParseError } from './parse-error.js';
import { namesOneFile } from './paths.js';

/** A value on the line, the index of the word it is in, and what stands before it in that word. */
type Value = { value: string; at: number; before: string };
type HelmFlag = { flag: string; value?: string; at: number; before: string };
export type HelmLine = { name: string; args: Value[]; flags: HelmFlag[] };

const NAMES = Object.keys(HELM_TABLE.commands);
const subsOf = (name: string): string[] => NAMES.filter((n) => n.startsWith(`${name} `)).map((n) => n.slice(name.length + 1));

/** The words after `helm`, read the way Helm reads them. Throws what is wrong with them. */
export function readHelm(argv: readonly string[]): HelmLine {
  const [first, second] = argv;
  if (first === undefined || first === '') throw new ParseError('there is no command after helm');
  if (first === 'help' || first === '-h' || first === '--help') return { name: 'help', args: [], flags: [] };
  // Helm takes flags there too, and then which word is the command depends on what they take.
  if (first.startsWith('-')) throw new ParseError(`write the command right after helm, and ${first} behind it`);
  const called = (word: string, group = ''): string | undefined =>
    NAMES.find((n) => n === group + word || (n.startsWith(group) && !n.slice(group.length).includes(' ') && HELM_TABLE.commands[n]!.aliases.includes(word)));
  let name = called(first);
  if (name === undefined || name.includes(' ')) throw new ParseError(`helm has no command "${first}" of its own, and a plugin of Helm does not run here`);
  let at = 1;
  const subs = subsOf(name);
  if (subs.length > 0 && !['-h', '--help'].includes(second ?? '')) {
    const sub = second === undefined || second.startsWith('-') ? undefined : called(second, `${name} `);
    if (sub === undefined) throw new ParseError(`helm ${name} needs one of ${subs.join(', ')} after it`);
    name = sub;
    at = 2;
  }

  const command = HELM_TABLE.commands[name]!;
  const flags = new Map([...Object.entries(HELM_TABLE.global.flags), ...Object.entries(command.flags)]);
  const short = new Map([...Object.entries(HELM_TABLE.global.short), ...Object.entries(command.short)]);
  const line: HelmLine = { name, args: [], flags: [] };
  const none = (flag: string): ParseError => new ParseError(`helm ${name} has no flag ${flag}`);
  /** The value of a flag that is the word after it. */
  const next = (flag: string): HelmFlag => {
    const value = argv[++at];
    if (value === undefined) throw new ParseError(`the flag ${flag} needs a value`);
    return { flag, value, at, before: '' };
  };
  for (; at < argv.length; at++) {
    const word = argv[at]!;
    if (word === '--') {
      line.args.push(...argv.slice(at + 1).map((value, i) => ({ value, at: at + 1 + i, before: '' })));
      break;
    }
    if (!word.startsWith('-') || word === '-') { line.args.push({ value: word, at, before: '' }); continue; }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const flag = eq === -1 ? word : word.slice(0, eq);
      const takes = flags.get(flag);
      if (takes === undefined) throw none(flag);
      line.flags.push(eq !== -1 ? { flag, value: word.slice(eq + 1), at, before: `${flag}=` } : takes === 'value' ? next(flag) : { flag, at, before: word });
      continue;
    }
    for (let i = 1; i < word.length; i++) {
      const flag = short.get(`-${word[i]}`);
      if (flag === undefined) throw none(`-${word[i]}`);
      const rest = word.slice(i + 1);
      if (rest.length > 1 && rest.startsWith('=')) line.flags.push({ flag, value: rest.slice(1), at, before: word.slice(0, i + 2) });
      else if (flags.get(flag) !== 'value') { line.flags.push({ flag, at, before: word }); continue; }
      else line.flags.push(rest === '' ? next(flag) : { flag, value: rest, at, before: word.slice(0, i + 1) });
      break;
    }
  }
  return line;
}

const valuesOf = (line: HelmLine, ...names: string[]): string[] => line.flags.flatMap((f) => (names.includes(f.flag) ? [f.value ?? ''] : []));
const has = (line: HelmLine, ...names: string[]): boolean => line.flags.some((f) => names.includes(f.flag));

/* ----------------------------------------------------------------------- what it may do */

/** Refused whoever asks, by what the flag is for. */
const REFUSED_FLAGS: readonly (readonly [RegExp, string])[] = [
  [/^--kube(?!-version$)/, 'is rejected for every caller; the app supplies the target and its credentials'],
  [/^--(registry-config|repository-config|repository-cache|content-cache)$/, 'is not taken here: the app uses the Helm settings you have'],
  [/^--(username|password|password-stdin|pass-credentials-all|insecure|insecure-skip-tls-verify)$/, 'is not taken here. Sign in once in a terminal, with helm registry login or helm repo add, and it works here too'],
  [/^--post-renderer/, 'starts another program, and the app runs none for Helm'],
];
const REFUSED: Readonly<Record<string, string>> = {
  plugin: 'a plugin of Helm is a program of somebody else, and none runs here',
  registry: 'sign in to a registry in a terminal. The app uses that sign-in afterwards',
  completion: 'helm completion is for a shell, and there is none here',
};

const CHANGES: Readonly<Record<string, string>> = {
  install: 'helm install makes everything in the chart in the cluster',
  upgrade: 'helm upgrade changes what this release has in the cluster',
  rollback: 'helm rollback changes what this release has in the cluster back to an earlier revision',
  uninstall: 'helm uninstall takes everything this release made out of the cluster',
  test: 'helm test starts the test pods of this release in the cluster',
  create: 'it writes files on this computer', package: 'it writes files on this computer', pull: 'it writes files on this computer',
  'dependency build': 'it writes files on this computer', 'dependency update': 'it writes files on this computer', 'repo index': 'it writes files on this computer',
  'repo add': 'it changes the chart repositories in your Helm settings', 'repo remove': 'it changes the chart repositories in your Helm settings',
  push: 'it sends a chart to a registry',
};
const READS: ReadonlySet<string> = new Set([
  'list', 'history', 'status', 'get all', 'get hooks', 'get manifest', 'get metadata', 'get notes', 'get values', 'show all', 'show chart', 'show crds', 'show readme', 'show values',
  'search hub', 'search repo', 'template', 'lint', 'verify', 'dependency list', 'repo list', 'repo update', 'env', 'version', 'help',
]);
/** The arguments of these are charts, and of these files or folders. */
const CHART_COMMANDS: ReadonlySet<string> = new Set(['install', 'upgrade', 'template', 'pull', 'show all', 'show chart', 'show crds', 'show readme', 'show values']);
const FILE_COMMANDS: ReadonlySet<string> = new Set(['lint', 'package', 'verify', 'dependency list', 'dependency build', 'dependency update', 'create', 'repo index']);
const FILE_FLAGS: ReadonlySet<string> = new Set(['--values', '--set-file', '--ca-file', '--cert-file', '--key-file', '--keyring', '--passphrase-file', '--destination', '--output-dir', '--merge']);

const PASSWORDS = 'it prints what is in a release, which can have passwords in it';

/** Whether Helm certainly only rehearses it. It takes the last of them, and `--dry-run none` runs. */
function rehearses(line: HelmLine): boolean {
  const said = line.flags.filter((f) => f.flag === '--dry-run').map((f) => f.value);
  return said.length > 0 && said.every((v) => v === undefined || (line.name === 'uninstall' ? ['true'] : ['client', 'server']).includes(v));
}

/** The arguments of a command that are charts: the first is a release where a chart comes after it. */
function chartsIn(line: HelmLine): Value[] {
  if (!CHART_COMMANDS.has(line.name)) return [];
  return ['install', 'upgrade', 'template'].includes(line.name) ? line.args.slice(-1).filter((a) => line.args.length > 1 || a.value.includes('/') || has(line, '--generate-name')) : line.args;
}
const isAddress = (value: string): boolean => value.includes('://');
/** `bitnami/nginx` is in a repository. A name without a slash is a folder, unless --repo says where it is. */
const isLocalChart = (line: HelmLine, value: string): boolean =>
  !isAddress(value) && (/^(?:[./~\\]|[a-z]:)/i.test(value) || value.includes('\\') || (!value.includes('/') && !has(line, '--repo')));

export function classifyHelm(argv: readonly string[], assistant = false): Classification {
  const answer = (decision: 'allow' | 'confirm' | 'reject', reason: string, stdout = false, stderr = false): Classification =>
    Object.freeze({ decision, ...(decision !== 'allow' && { reason }), touchesSecrets: Object.freeze({ stdout, stderr }) }) as Classification;
  let line: HelmLine;
  try {
    line = readHelm(argv);
  } catch (e) {
    return answer('reject', (e as Error).message, true, true);
  }
  const { name, args, flags } = line;
  const no = REFUSED[name.split(' ')[0]!];
  if (no !== undefined) return answer('reject', no);
  for (const { flag } of flags) {
    const why = REFUSED_FLAGS.find(([about]) => about.test(flag))?.[1];
    if (why !== undefined) return answer('reject', `${flag} ${why}`);
  }
  if (flags.some((f) => f.flag === '--help' && f.value === undefined)) return answer('allow', '');

  const rehearsal = rehearses(line);
  const renders = rehearsal && ['install', 'upgrade'].includes(name);
  /** A chart that is rendered against the cluster can print whatever it looks up there. */
  const looksUp = (renders && !valuesOf(line, '--dry-run').every((v) => v === 'client'))
    || (name === 'template' && valuesOf(line, '--dry-run').some((v) => v !== 'client' && v !== ''));
  const inFull = ['get all', 'get values'].includes(name) || (has(line, '--output') && ['status', 'install', 'upgrade'].includes(name));
  const stdout = inFull || renders || looksUp;
  const stderr = has(line, '--debug');
  const ask = (reason: string): Classification => answer('confirm', reason, stdout, stderr);

  const changes = CHANGES[name];
  if (changes !== undefined && !rehearsal) return ask(changes);
  if (changes === undefined && !READS.has(name)) return ask(`helm ${name} is one this app does not know`);
  if (['--output-dir', '--dependency-update'].some((f) => has(line, f))) return ask('it writes files on this computer');
  if ([...args.map((a) => a.value), ...valuesOf(line, '--repo', '--values', '--set-file', '--endpoint')].some(isAddress)) return ask('it goes to an address on the internet, which tells whoever runs that what was asked');
  if (has(line, '--enable-dns')) return ask('it lets the chart look up names on the internet, which can tell somebody what is in it');
  if (inFull || ['get manifest', 'get hooks'].includes(name) || (renders && !has(line, '--hide-secret'))) return ask(PASSWORDS);
  if (assistant) {
    if (looksUp) return ask(PASSWORDS);
    const file = flags.some((f) => FILE_FLAGS.has(f.flag) && f.value?.trim() !== '-') || (FILE_COMMANDS.has(name)) || chartsIn(line).some((c) => isLocalChart(line, c.value));
    if (file) return ask('it reads a file on this computer');
  }
  return answer('allow', '', stdout, stderr);
}

/** The reasons an assistant gets nothing for a yes: what comes out is not for it. */
export const PRINTS_PASSWORDS = PASSWORDS;

/* ------------------------------------------------------------- the files it is given */

/** Every value of a line with `change` applied to it, in the words it came in. */
function withValues(argv: readonly string[], change: (v: HelmFlag | Value) => string | undefined): string[] {
  const line = readHelm(argv);
  const words = [...argv];
  for (const v of [...line.args, ...line.flags]) {
    const to = v.value === undefined ? undefined : change(v);
    if (to !== undefined) words[v.at] = v.before + to;
  }
  return words;
}

/**
 * The same command with its files named in full, so that what is asked about is what is read. Throws
 * for one that does not say in which folder, when there is no `cwd` to go by.
 */
export function resolveHelmPaths(argv: readonly string[], cwd: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  const line = readHelm(argv);
  const full = (file: string): string => {
    if (file.trim() === '-' || isAddress(file) || namesOneFile(file, platform)) return file;
    if (cwd === undefined) throw new ParseError(`"${file}" does not say in which folder. Write it as ~/${file.replace(/^\.\//, '')}, or from the start of the disk`);
    return (platform === 'win32' ? path.win32 : path.posix).resolve(cwd, file);
  };
  const charts = new Set(chartsIn(line).map((c) => c.at));
  return withValues(argv, (v) => {
    if ('flag' in v) {
      if (!FILE_FLAGS.has(v.flag)) return undefined;
      if (v.flag === '--set-file') return v.value!.split(',').map((p) => p.replace(/^([^=]*=)(.*)$/s, (_, key: string, file: string) => key + full(file))).join(',');
      return v.flag === '--values' ? v.value!.split(',').map(full).join(',') : full(v.value!);
    }
    if (FILE_COMMANDS.has(line.name)) return full(v.value);
    return charts.has(v.at) && isLocalChart(line, v.value) ? full(v.value) : undefined;
  });
}

const read = (argv: readonly string[]): HelmLine | undefined => {
  try { return readHelm(argv); } catch { return undefined; }
};

/** Whether its values come from standard input, which is what is in the Editor. */
export const readsValues = (argv: readonly string[]): boolean =>
  valuesOf(read(argv) ?? { name: '', args: [], flags: [] }, '--values').some((v) => v.split(',').some((f) => f.trim() === '-'));

/** The words as the history may keep them: without the values somebody typed, and without a login. */
export function redactHelm(argv: readonly string[]): string[] {
  const hidden = (flag: string, value: string): string | undefined =>
    /^--set(?!-file)/.test(flag) ? value.replace(/^([\w.[\]\\-]+=)?.*$/s, (_, key: string | undefined) => `${key ?? ''}[redacted]`)
      : /^--(?:username|password|kube-token)$/.test(flag) ? '[redacted]' : undefined;
  let words: string[];
  try {
    words = withValues(argv, (v) => ('flag' in v ? hidden(v.flag, v.value!) : undefined));
  } catch {
    // Not a line Helm would take. What looks like one of those flags is treated as one.
    words = argv.map((w, i) => {
      const [, flag, value] = /^(--[\w-]+)=(.*)$/s.exec(w) ?? [];
      return flag !== undefined ? w.slice(0, flag.length + 1) + (hidden(flag, value!) ?? value!) : hidden(argv[i - 1] ?? '', w) ?? w;
    });
  }
  return words.map((w) => w.replace(/(:\/\/)[^/@\s]+@/g, '$1[redacted]@'));
}

/* ---------------------------------------------------------------------- the fields */

/** What the two fields next to the command are for it. A command that is not in here is typed. */
const FIELDS: Readonly<Record<string, readonly ('release' | 'chart' | 'revision')[]>> = {
  list: [], status: ['release'], history: ['release'], test: ['release'], uninstall: ['release'],
  'get all': ['release'], 'get hooks': ['release'], 'get manifest': ['release'], 'get metadata': ['release'], 'get notes': ['release'], 'get values': ['release'],
  install: ['release', 'chart'], upgrade: ['release', 'chart'], template: ['release', 'chart'], rollback: ['release', 'revision'],
  pull: ['chart'], 'show all': ['chart'], 'show chart': ['chart'], 'show crds': ['chart'], 'show readme': ['chart'], 'show values': ['chart'],
};

const offered = (name: string, rest = ''): { verb: string; example: string; output: boolean; takes?: readonly string[] } => ({
  verb: `helm ${name}`, example: `helm ${name}${rest === '' ? '' : ` ${rest}`}`, output: '--output' in HELM_TABLE.commands[name]!.flags, ...(FIELDS[name] && { takes: FIELDS[name] }),
});

/** What the bar offers. All the others can be typed. */
export const HELM_COMMANDS = [
  offered('list', '--all-namespaces'), offered('status', 'web'), offered('history', 'web'), offered('get values', 'web'), offered('get manifest', 'web'), offered('get notes', 'web'),
  offered('install', 'web bitnami/nginx'), offered('upgrade', 'web bitnami/nginx'), offered('rollback', 'web 2'), offered('uninstall', 'web'), offered('test', 'web'),
  offered('template', 'web bitnami/nginx'), offered('show values', 'bitnami/nginx'), offered('show readme', 'bitnami/nginx'),
  offered('search repo', 'nginx'), offered('repo list'), offered('repo add', 'bitnami https://charts.bitnami.com/bitnami'), offered('repo update'), offered('lint', '~/charts/web'),
];

/** The words after `helm` as fields. A release is the `name`, and a chart or a revision the `kind`. */
export function helmFields(words: readonly string[]): Parsed {
  let line: HelmLine;
  try {
    line = readHelm(words);
  } catch (e) {
    return { kind: 'unstructured', reason: (e as Error).message };
  }
  const takes = FIELDS[line.name];
  if (takes === undefined) return { kind: 'unstructured', reason: `helm ${line.name} has no fields` };
  const values = line.args.map((a) => a.value);
  if (values.length > takes.length) return { kind: 'unstructured', reason: 'it has more after the command than the fields can hold' };
  // `helm template bitnami/nginx`: a release has no slash in its name.
  const onlyChart = takes[0] === 'chart' || (takes[1] === 'chart' && values.length === 1 && values[0]!.includes('/'));
  const [name, kind] = onlyChart ? [undefined, values[0]] : values;
  const flags: Flag[] = [];
  let namespace: string | undefined;
  for (const f of line.flags) {
    if (f.flag === '--namespace') {
      if (namespace !== undefined) return { kind: 'unstructured', reason: 'the namespace is given more than once' };
      namespace = f.value;
      continue;
    }
    // As it was written: `-A` stays `-A`.
    const letter = f.before.startsWith('--') || words[f.at]!.startsWith('--') ? undefined : words[f.value !== undefined && f.before === '' ? f.at - 1 : f.at];
    if (letter !== undefined && letter.length > 2 && f.value === undefined) return { kind: 'unstructured', reason: `it has several flags in ${letter}` };
    const written = f.before === '' ? words[f.at - 1]! : letter === undefined ? f.flag : letter.slice(0, 2);
    flags.push({ name: written, ...(f.value !== undefined && { value: f.value }), enabled: true });
  }
  return {
    kind: 'structured',
    value: { verb: `helm ${line.name}`, ...(kind !== undefined && { kind }), ...(name !== undefined && { name }), ...(namespace !== undefined && { namespace }), flags },
  };
}

/** The other way around: the values in the order Helm takes them. */
export const helmOrder = (s: Structured): string[] => [s.name, s.kind].filter((v) => v !== undefined);

export function helmNeeds(argv: readonly string[]): string | undefined {
  const line = read(argv);
  const takes = line && FIELDS[line.name];
  if (line === undefined || takes === undefined || has(line, '--generate-name') || has(line, '--help')) return undefined;
  // A release has no slash in its name, so this one is the chart. Only `template` can do without the release.
  if (takes[1] === 'chart' && line.args.length === 1 && line.args[0]!.value.includes('/')) return line.name === 'template' ? undefined : 'the name of a release';
  const missing = takes[line.args.length];
  return missing === 'release' ? 'the name of a release' : missing === 'chart' ? 'a chart, like bitnami/nginx or ~/charts/web' : undefined;
}

export function helmShape(argv: readonly string[]): OutputShape | undefined {
  const line = read(argv);
  if (line === undefined) return undefined;
  const { name } = line;
  const output = valuesOf(line, '--output').at(-1);
  if (output === 'json' || output === 'yaml') return { format: output };
  if (['get values', 'get manifest', 'get hooks', 'template', 'show values', 'show chart', 'show crds'].includes(name)) return { format: 'yaml' };
  if (!['list', 'history', 'search repo', 'search hub', 'repo list'].includes(name) || has(line, '--short', '--no-headers')) return undefined;
  const namespace = valuesOf(line, '--namespace').at(-1);
  const release = name === 'history' ? line.args[0]?.value : undefined;
  return {
    format: 'table', ...(name === 'list' && { helm: 'releases' as const }), ...(name === 'search repo' && { helm: 'charts' as const }), ...(release !== undefined && { helm: 'revisions' as const, release }),
    ...(namespace !== undefined && ['list', 'history'].includes(name) && { namespace }),
  };
}

/** Where a command is about: the namespace it names, all of them, or the one of the context. */
export function helmNamespace(argv: readonly string[]): { kind: 'named'; name: string } | { kind: 'all' } | { kind: 'unset' } {
  const line = read(argv);
  if (line !== undefined && has(line, '--all-namespaces')) return { kind: 'all' };
  const name = line && valuesOf(line, '--namespace').at(-1);
  return name === undefined || name === '' ? { kind: 'unset' } : { kind: 'named', name };
}

/* ----------------------------------------------------------- what it would change */

/**
 * The commands whose answers show what this one would do to a release. `next` prints the manifest it
 * would have, and is absent when nothing would be left. `rehearsed` does as well, as JSON and with the
 * hooks, for one that has to be worked out first. `hooks` prints those of a release that is there.
 */
export function rehearsalOf(argv: readonly string[]): { name: string; now?: string[]; next?: string[]; rehearsed?: string[]; hooks?: string[] } {
  const line = readHelm(argv);
  const { name } = line;
  const [release, revision] = line.args.map((a) => a.value);
  if (!['install', 'upgrade', 'rollback', 'uninstall'].includes(name)) throw new ParseError(`helm ${name} changes nothing in a release`);
  if (has(line, '--dry-run')) throw new ParseError('with --dry-run it changes nothing. Send it to see what it prints');
  if (release === undefined) throw new ParseError('it does not say which release');
  if (name === 'uninstall' && line.args.length > 1) throw new ParseError('this shows one release at a time');
  const written = (flags: HelmFlag[]): string[] => flags.map((f) => (f.value === undefined ? f.flag : `${f.flag}=${f.value}`));
  const where = written(line.flags.filter((f) => f.flag === '--namespace'));
  const get = (what: string, ...more: string[]): string[] => ['get', what, ...where, ...more, '--', release];
  const hooks = (...more: string[]): { hooks?: string[] } => (has(line, '--no-hooks') ? {} : { hooks: get('hooks', ...more) });
  const now = get('manifest');
  if (name === 'uninstall') return { name, now, ...hooks() };
  if (name === 'rollback') {
    if (revision === undefined) throw new ParseError('it does not say which revision to go back to: helm history shows them');
    const at = `--revision=${revision}`;
    return { name, now, next: get('manifest', at), ...hooks(at) };
  }
  const flags = written(line.flags.filter((f) => !['--output', '--hide-secret', '--debug'].includes(f.flag)));
  return {
    name, ...(name === 'upgrade' && { now }), rehearsed: [name, ...flags, '--dry-run=server', '--output=json', '--', ...line.args.map((a) => a.value)],
  };
}
