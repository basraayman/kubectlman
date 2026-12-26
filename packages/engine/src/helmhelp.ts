/**
 * Helm's commands and flags, read out of its own `--help`. For the same reasons as `kubectlhelp.ts`,
 * and like that one it is for a script and a test: the app reads the module they make.
 */

/** Whether a flag takes a value. `optional` does so only with an `=`: the next word is not it. */
export type Takes = 'value' | 'optional' | 'none';

export type HelmFlags = { readonly flags: Readonly<Record<string, Takes>>; readonly short: Readonly<Record<string, string>> };

export type HelmTable = {
  readonly version: string;
  /** The flags every command has. */
  readonly global: HelmFlags;
  /** By what is typed after `helm`: `list`, `get values`. */
  readonly commands: Readonly<Record<string, HelmFlags & { readonly aliases: readonly string[] }>>;
};

const FLAG_LINE = /^ +(?:(-\w), )?(--[\w-]+)(?: ([^\s[]+)?(\[=\S*\])?)?(?: {2,}|$)/;

export function parseHelmHelp(help: string): HelmFlags & { aliases: string[]; global: HelmFlags } {
  const read = (lines: string[]): HelmFlags => {
    const flags: Record<string, Takes> = {};
    const short: Record<string, string> = {};
    for (const line of lines) {
      const [, letter, name, type, optional] = FLAG_LINE.exec(line) ?? [];
      if (name === undefined) continue;
      flags[name] = optional !== undefined ? 'optional' : type !== undefined ? 'value' : 'none';
      if (letter !== undefined) short[letter] = name;
    }
    return { flags, short };
  };
  const block = (heading: string): string[] => {
    const lines = help.split('\n');
    const from = lines.indexOf(heading);
    return from === -1 ? [] : lines.slice(from + 1, lines.indexOf('', from) === -1 ? undefined : lines.indexOf('', from));
  };
  const [, ...aliases] = (block('Aliases:')[0] ?? '').trim().split(', ');
  return { aliases, ...read(block('Flags:')), global: read(block('Global Flags:')) };
}

export async function generateHelmTable(run: (args: readonly string[]) => Promise<string>): Promise<HelmTable> {
  const commands: Record<string, HelmTable['commands'][string]> = {};
  let global: HelmFlags = { flags: {}, short: {} };
  const visit = async (path: readonly string[]): Promise<void> => {
    const help = await run([...path, '--help']);
    if (path.length > 0) {
      const { aliases, flags, short, global: g } = parseHelmHelp(help);
      commands[path.join(' ')] = { aliases, flags, short };
      global = { flags: { ...g.flags, '--help': 'none' }, short: { ...g.short, '-h': '--help' } };
    }
    for (const line of help.split('Available Commands:\n')[1]?.split('\n\n')[0]?.split('\n') ?? []) {
      const name = /^ +([a-z][\w-]*)/.exec(line)?.[1];
      // `helm help help` is the help of helm.
      if (name !== undefined && name !== 'help') await visit([...path, name]);
    }
  };
  await visit([]);
  return { version: (await run(['version', '--template', '{{.Version}}'])).trim(), global, commands };
}

export function renderHelmTableModule(table: HelmTable): string {
  const sorted = <T>(o: Readonly<Record<string, T>>): Record<string, T> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  const flags = (f: HelmFlags): string => `flags: ${JSON.stringify(sorted(f.flags))}, short: ${JSON.stringify(sorted(f.short))}`;
  return [
    '/**',
    ` * GENERATED from helm ${table.version}. Do not edit by hand.`,
    ' *',
    ' * `HELM=/path/to/helm npm run flags:generate --workspace @kubectlman/engine` makes a new one. See helmhelp.ts.',
    ' */',
    "import type { HelmTable } from '../helmhelp.js';",
    '',
    'export const HELM_TABLE: HelmTable = {',
    `  version: ${JSON.stringify(table.version)},`,
    `  global: { ${flags(table.global)} },`,
    '  commands: {',
    ...Object.entries(sorted(table.commands)).map(([name, c]) => `    ${JSON.stringify(name)}: { aliases: ${JSON.stringify(c.aliases)}, ${flags(c)} },`),
    '  },',
    '};',
    '',
  ].join('\n');
}
