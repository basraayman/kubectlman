/**
 * The kubectl command and flag tables, read out of the binary's own `--help`.
 *
 * ## Why these are generated and not written down
 *
 * kubectl defines flags PER COMMAND. `-f` is `--filename` and takes a value on eighteen commands
 * and `--follow`, a boolean, on `logs`. `-p` is `--patch` on `patch` and `--port` on `proxy`, both
 * taking values, and `--previous`, a boolean, on `logs`. `-w` is `--watch` on `get` and `events`
 * and `--www` on `proxy`. `--raw` takes a path on `get` and is a boolean on `config view`.
 *
 * A flat set keyed by spelling cannot express that, so every entry in such a set is right for some
 * commands and wrong for others, and the difference can only ever surface as a bug. Three
 * corrections to the hand-written table landed in one task of this milestone — `-k`, `-f`-on-logs,
 * and the `-p`/`-w` pair — and every one of them was found by USING the table, not by reading it:
 * the gate marked the most common `kubectl logs` invocation as touching Secrets, so the trace kept
 * nothing of it. A table nobody can review is a table that has to be generated.
 *
 * The same argument applies to the command list, which is the root of the gate's "no grant may
 * cover a built-in" property AND the oracle of two coverage tests. A hand-written list is its own
 * oracle: `help` and `options` were missing from it, so the tables under test and the test's
 * expectation agreed with each other and disagreed with kubectl, and both tests passed. Generating
 * the list moves the oracle to the binary, which is the only thing that can settle it.
 *
 * ## What is generated, and what still is not
 *
 * `kubectl __complete ""` is cobra's own view of the root command set and is the only listing that
 * includes `help` and `options` (`kubectl --help` omits both: 43 commands against 45). It makes no
 * cluster call. Commands cobra HIDES appear in neither, so those are named as candidates and
 * confirmed against the binary one at a time; see HIDDEN_CANDIDATES.
 * Subcommands come from each command's `Available Commands:` block, which also makes no call —
 * `__complete get ""` would try to list live resources, so it is deliberately not used below the
 * root.
 *
 * Arity comes from the default value printed beside each flag: a bare `true` or `false` is a
 * boolean and everything else takes a value. Reading the flag NAME instead is what produced the
 * first wrong extraction of this table (`--all-namespaces=false` reads as "takes a value" to
 * anything that splits on `=`).
 *
 * Nothing here is consulted at runtime: `generateFlagTable` runs the binary, so it belongs to a
 * script and a test. The product reads the committed, generated module, which keeps `command.ts`
 * free of filesystem and subprocess access.
 */

export type Arity = 'value' | 'bool';

/** One command's flags, both spellings of each, sorted so a regenerated table diffs cleanly. */
export type CommandFlags = { readonly value: readonly string[]; readonly bool: readonly string[] };

export type FlagTable = {
  /** `gitVersion` from `kubectl version --client`, which is what the file is named for. */
  readonly version: string;
  /** Flags `kubectl options` says apply to every command. */
  readonly global: CommandFlags;
  /**
   * Keyed by command path: `get`, `auth`, `auth can-i`, `create secret docker-registry`. The
   * top-level keys ARE the command list; `commandsOf` reads them back out.
   */
  readonly commands: Readonly<Record<string, CommandFlags>>;
};

/**
 * Runs `kubectl <args>` and returns its stdout, or `undefined` when kubectl HAS NO SUCH COMMAND —
 * a non-zero exit with nothing on stdout. Supplied by a script or a test, never by src.
 *
 * Empty output and no command have to be told apart for exactly one reason, and it is not a
 * nicety: `kubectl alpha --help` exits ZERO and prints to stderr, so by stdout alone it is
 * indistinguishable from `kubectl notacommand --help`, which exits one. `alpha` is a real command
 * on v1.36.1 that appears in no listing kubectl offers, and a generator that could not see the
 * difference would leave it out.
 */
export type HelpRunner = (args: readonly string[]) => Promise<string | undefined>;

/**
 * A flag line in a `--help` options block, e.g.
 *
 *     -A, --all-namespaces=false:
 *     --chunk-size=500:
 *     -o, --output='':
 *
 * The default value is captured because it, not the name, says whether the flag takes one.
 */
const FLAG_LINE = /^\s{2,}(?:(-[A-Za-z0-9]), )?(--[A-Za-z0-9][A-Za-z0-9-]*)=(.*):\s*$/;

/** A `true`/`false` default is a boolean flag; anything else — `''`, `[]`, `0s`, `500` — is a value. */
const arityOfDefault = (value: string): Arity => (value === 'true' || value === 'false' ? 'bool' : 'value');

/**
 * Parse the flags out of one `--help` (or out of `kubectl options`, whose block has a different
 * heading and no command above it). Both spellings of a flag are recorded, because callers read
 * shorthand clusters letter by letter and need the arity of each letter.
 */
export function parseFlags(help: string): CommandFlags {
  const value = new Set<string>();
  const bool = new Set<string>();
  for (const line of help.split('\n')) {
    const m = FLAG_LINE.exec(line);
    if (m === null) continue;
    const into = arityOfDefault(m[3]!) === 'bool' ? bool : value;
    if (m[1] !== undefined) into.add(m[1]);
    into.add(m[2]!);
  }
  return { value: [...value].sort(), bool: [...bool].sort() };
}

/**
 * The subcommand names in a command's `Available Commands:` block. The block ends at the first
 * blank line, so a later section (`Usage:`, `Examples:`) cannot be read as a command.
 */
export function parseSubcommands(help: string): string[] {
  const lines = help.split('\n');
  const start = lines.findIndex((l) => l.trim() === 'Available Commands:');
  if (start === -1) return [];
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') break;
    const m = /^\s+([a-z][a-z0-9-]*)\s{2,}\S/.exec(line);
    if (m !== null) names.push(m[1]!);
  }
  return names;
}

/**
 * Command names from `kubectl __complete ""`, which prints one `name\tdescription` per line and
 * then a `:<directive>` footer. cobra generates it from its own command set, so it is the listing
 * that includes `help` and `options`.
 */
export function parseCompletions(out: string): string[] {
  const names: string[] = [];
  for (const line of out.split('\n')) {
    if (line.startsWith(':') || line.trim() === '') continue;
    const m = /^([a-z][a-z0-9-]*)\t/.exec(line);
    if (m !== null) names.push(m[1]!);
  }
  return names;
}

/** Every command path in the table, root commands first, each sorted. */
export function commandsOf(table: FlagTable): string[] {
  return Object.keys(table.commands).sort();
}

/** The root command names: the entries with no space in them. */
export function rootCommandsOf(table: FlagTable): string[] {
  return commandsOf(table).filter((c) => !c.includes(' '));
}

/** How deep to follow `Available Commands:`. `create secret docker-registry` is three. */
const MAX_DEPTH = 4;

/**
 * Commands kubectl may have but lists nowhere, tried against the binary and kept only if it has
 * them. See the loop in `generateFlagTable` for why a written-down candidate list is sound here
 * when a written-down command list is not.
 */
const HIDDEN_CANDIDATES: readonly string[] = ['alpha'];

/**
 * Walk the binary: root command list, then each command's flags and subcommands, recursively.
 *
 * One `--help` per command. On v1.36.1 that is around a hundred child processes, which is why
 * this is a generator run by hand and by one test rather than anything the service does.
 */
export async function generateFlagTable(run: HelpRunner): Promise<FlagTable> {
  const versionJson = (await run(['version', '--client', '-o', 'json'])) ?? '';
  const version = (JSON.parse(versionJson) as { clientVersion?: { gitVersion?: unknown } })
    .clientVersion?.gitVersion;
  if (typeof version !== 'string' || version === '') throw new Error('kubectl did not report a client version');

  const global = parseFlags((await run(['options'])) ?? '');
  const commands: Record<string, CommandFlags> = {};

  const visit = async (path: readonly string[]): Promise<void> => {
    const help = (await run([...path, '--help'])) ?? '';
    commands[path.join(' ')] = parseFlags(help);
    if (path.length >= MAX_DEPTH) return;
    for (const child of parseSubcommands(help)) await visit([...path, child]);
  };

  const roots = new Set(parseCompletions((await run(['__complete', ''])) ?? ''));
  /*
   * Hidden commands, each one CONFIRMED against the binary before it is recorded. cobra hides a
   * command from completion as well as from `--help`, so a hidden built-in appears in no listing
   * at all and nothing can enumerate it — `kubectl alpha` is a real command on v1.36.1 that
   * neither surface mentions. Left out of the table it reads as a krew plugin, which is wrong in
   * both directions: a plugin GRANT covers it, and the reason a user is shown names a binary
   * (`kubectl-alpha`) that is not what would run.
   *
   * So the candidate NAMES are written down and the BINARY decides membership: `<name> --help`
   * exits zero for a command kubectl has and non-zero for one it does not. A candidate this
   * kubectl lacks is simply dropped, so a wrong guess here costs nothing, and a version that adds
   * or removes one shows up as a diff in the generated file rather than as silence.
   *
   * Names that could never reach a classifier are deliberately absent: `__complete` and
   * `__completeNoDesc` exist, and the gate refuses any verb starting with `_` by shape, before any
   * table is consulted.
   */
  for (const candidate of HIDDEN_CANDIDATES) {
    if (roots.has(candidate)) continue;
    if ((await run([candidate, '--help'])) !== undefined) roots.add(candidate);
  }

  for (const name of [...roots].sort()) {
    // `help` takes a command name as its argument, and `kubectl help <command> --help` prints
    // that command's help rather than help's own, which would record the wrong flags under it.
    // Its own flags are read from the one spelling that cannot be misread.
    await visit(name === 'help' ? ['help'] : [name]);
  }

  // Keys sorted, so regenerating produces a diff of what changed and not of iteration order.
  return {
    version,
    global,
    commands: Object.fromEntries(Object.keys(commands).sort().map((k) => [k, commands[k]!])),
  };
}

/** The generated module's text, so the script and the test produce byte-identical output. */
export function renderFlagTableModule(table: FlagTable): string {
  const flags = (f: CommandFlags): string =>
    `{ value: ${JSON.stringify(f.value)}, bool: ${JSON.stringify(f.bool)} }`;
  const entries = Object.entries(table.commands)
    .map(([name, f]) => `    ${JSON.stringify(name)}: ${flags(f)},`)
    .join('\n');
  return [
    '/**',
    ` * GENERATED from kubectl ${table.version}. Do not edit by hand.`,
    ' *',
    ' * Regenerate with `npm run flags:generate --workspace @kubectlman/engine` against the kubectl',
    ' * this file is named for. `kubectlhelp.test.ts` regenerates it from whatever kubectl is on',
    ' * PATH and diffs the result, so a drift between this file and a binary of the SAME version is',
    ' * a test failure; a different version is reported as a skip rather than a failure.',
    ' *',
    ' * See kubectlhelp.ts for why this is generated rather than written down.',
    ' */',
    '',
    "import type { FlagTable } from '../kubectlhelp.js';",
    '',
    'export const KUBECTL_FLAG_TABLE: FlagTable = {',
    `  version: ${JSON.stringify(table.version)},`,
    `  global: ${flags(table.global)},`,
    '  commands: {',
    entries,
    '  },',
    '};',
    '',
  ].join('\n');
}
