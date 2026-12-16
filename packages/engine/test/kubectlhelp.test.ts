import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { KUBECTL_FLAG_TABLE } from '../src/generated/kubectl-v1.36.1.js';
import {
  commandsOf, generateFlagTable, parseCompletions, parseFlags, parseSubcommands,
  renderFlagTableModule, rootCommandsOf, type HelpRunner,
} from '../src/kubectlhelp.js';

const execFileP = promisify(execFile);

/** `kubectl get --help`, trimmed to the shapes that matter. */
const GET_HELP = `Display one or many resources.

Options:
    -A, --all-namespaces=false:
	If present, list the requested object(s) across all namespaces.

    --chunk-size=500:
	Return large lists in chunks rather than all at once.

    -f, --filename=[]:
	Filename, directory, or URL to files identifying the resource to get from a server.

    -o, --output='':
	Output format.

    --show-events=true:
	If true, display events related to the described object.

Usage:
  kubectl get [(-o|--output=)...] (TYPE[.VERSION][.GROUP] [NAME | -l label] | TYPE[.VERSION][.GROUP]/NAME ...) [flags] [options]
`;

describe('parseFlags', () => {
  it('reads arity from the DEFAULT VALUE, not from the flag name', () => {
    // `--all-namespaces=false` is a boolean whose spelling contains an `=`, which is what made the
    // first extraction of this table read every such flag as taking a value. And `--show-events`
    // defaults to TRUE, so the rule has to be "a bare true or false", not "a bare false".
    const f = parseFlags(GET_HELP);
    expect(f.bool).toEqual(['--all-namespaces', '--show-events', '-A']);
    expect(f.value).toEqual(['--chunk-size', '--filename', '--output', '-f', '-o']);
  });

  it('records both spellings, because a shorthand cluster is read letter by letter', () => {
    const f = parseFlags(GET_HELP);
    expect(f.value).toContain('-f');
    expect(f.value).toContain('--filename');
  });

  it('reads nothing out of prose, usage lines or examples', () => {
    expect(parseFlags('Usage:\n  kubectl get [(-o|--output=)...] [flags]\n')).toEqual({ value: [], bool: [] });
    expect(parseFlags('  kubectl drain foo --force\n')).toEqual({ value: [], bool: [] });
    expect(parseFlags('')).toEqual({ value: [], bool: [] });
  });
});

describe('parseSubcommands', () => {
  it('reads the Available Commands block and stops at the blank line after it', () => {
    const help = [
      'Inspect authorization.', '',
      'Available Commands:',
      '  can-i         Check whether an action is allowed',
      '  reconcile     Reconciles rules for RBAC objects',
      '  whoami        Experimental: Check self subject attributes', '',
      'Usage:', '  kubectl auth [flags] [options]', '',
    ].join('\n');
    expect(parseSubcommands(help)).toEqual(['can-i', 'reconcile', 'whoami']);
  });

  it('finds nothing in a command that has no subcommands', () => {
    expect(parseSubcommands(GET_HELP)).toEqual([]);
  });
});

describe('parseCompletions', () => {
  it('reads cobra’s own command listing and ignores its directive footer', () => {
    const out = 'annotate\tUpdate the annotations\nhelp\tHelp about any command\noptions\tPrint the list of flags\n:4\nCompletion ended with directive: ShellCompDirectiveNoFileComp\n';
    expect(parseCompletions(out)).toEqual(['annotate', 'help', 'options']);
  });
});

describe('generateFlagTable', () => {
  /** A kubectl with two listed commands, one subcommand, and the hidden command of your choosing. */
  const fake = (hidden: Readonly<Record<string, string>> = {}): HelpRunner => async (args) => {
    const key = args.join(' ');
    if (key === 'version --client -o json') return '{"clientVersion":{"gitVersion":"v9.9.9"}}';
    if (key === 'options') return 'The following options can be passed to any command:\n\n    --token=\'\':\n\tBearer token.\n';
    if (key === '__complete ') return 'auth\tInspect authorization\nget\tDisplay resources\n:4\n';
    if (key === 'auth --help') return 'Available Commands:\n  can-i         Check whether an action is allowed\n\nUsage:\n';
    if (key === 'auth can-i --help') return 'Options:\n    -A, --all-namespaces=false:\n\tacross namespaces\n';
    if (key === 'get --help') return GET_HELP;
    if (key in hidden) return hidden[key];
    // What a real runner returns for a command kubectl does not have: non-zero, nothing on stdout.
    if (key.endsWith(' --help')) return undefined;
    throw new Error(`unexpected help call: ${key}`);
  };

  it('walks commands and subcommands and keys them by path', async () => {
    const table = await generateFlagTable(fake());
    expect(table.version).toBe('v9.9.9');
    expect(table.global).toEqual({ value: ['--token'], bool: [] });
    expect(commandsOf(table)).toEqual(['auth', 'auth can-i', 'get']);
    expect(rootCommandsOf(table)).toEqual(['auth', 'get']);
    expect(table.commands['auth can-i']).toEqual({ value: [], bool: ['--all-namespaces', '-A'] });
  });

  it('records a hidden command that EXITS ZERO while printing nothing to stdout', async () => {
    // `kubectl alpha --help` is exactly this: it exits zero and writes its one line to stderr. By
    // stdout alone it is indistinguishable from a command kubectl does not have, which is why the
    // runner reports the two differently and this test holds the distinction rather than the
    // generated file, where it would read as one more line.
    const table = await generateFlagTable(fake({ 'alpha --help': '' }));
    expect(rootCommandsOf(table)).toEqual(['alpha', 'auth', 'get']);
    expect(table.commands['alpha']).toEqual({ value: [], bool: [] });
  });

  it('follows a hidden command into its subcommands, for a release where it has some', async () => {
    const table = await generateFlagTable(fake({
      'alpha --help': 'Available Commands:\n  events        Experimental\n\nUsage:\n',
      'alpha events --help': 'Options:\n    --for=\'\':\n\tfilter\n',
    }));
    expect(commandsOf(table)).toEqual(['alpha', 'alpha events', 'auth', 'auth can-i', 'get']);
    expect(table.commands['alpha events']).toEqual({ value: ['--for'], bool: [] });
  });

  it('drops a hidden candidate this kubectl does not have, so a wrong guess costs nothing', async () => {
    const table = await generateFlagTable(fake());   // nothing answers `alpha --help`
    expect(rootCommandsOf(table)).not.toContain('alpha');
  });

  it('refuses a binary that will not say what version it is', async () => {
    await expect(generateFlagTable(async () => '{}')).rejects.toThrow(/client version/);
  });
});

/**
 * Find a kubectl to regenerate from. Absent, the whole block skips: the committed table is still
 * pinned by having been generated, and a machine with no kubectl cannot settle anything about one.
 */
const kubectlPath = await (async (): Promise<string | undefined> => {
  if (process.platform === 'win32') return undefined;
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!entry) continue;
    const candidate = path.join(entry, 'kubectl');
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return undefined;
})();

/**
 * The same runner `scripts/generate-flag-table.ts` builds, and it has to be: a runner that answers
 * `''` where the script answers `undefined` would add every hidden CANDIDATE whether the binary
 * has it or not, and the diff below would then pass while verifying nothing about the probe.
 */
const realRunner: HelpRunner = async (args) => {
  const { stdout } = await execFileP(kubectlPath!, [...args], { maxBuffer: 1 << 24, windowsHide: true })
    .catch((e: { stdout?: string }) => ({ stdout: e.stdout === undefined || e.stdout === '' ? undefined : e.stdout }));
  return stdout;
};

describe.skipIf(kubectlPath === undefined)('the committed table, against the binary', () => {
  it('reports a command kubectl does not have as absent, and a hidden one as present', async () => {
    // The two answers the whole hidden-command probe rests on, taken from the binary itself.
    expect(await realRunner(['definitely-not-a-kubectl-command', '--help'])).toBeUndefined();
    // `kubectl alpha` exists on v1.36.1, exits zero, and prints its one line to STDERR.
    expect(await realRunner(['alpha', '--help'])).toBe('');
    expect(await realRunner(['get', '--help'])).toContain('--all-namespaces');
  }, 30_000);

  /**
   * This is the test the whole redesign is for. The hand-written tables it replaces had no
   * oracle: a wrong entry was discoverable only by running into its consequence, which is how
   * three of them were found in one task of this milestone, and a missing COMMAND made the gate's
   * tables and its own coverage tests agree with each other while both disagreed with kubectl.
   *
   * Here the oracle is the binary. Regenerate and diff: a difference against a kubectl of the
   * SAME version is a failure, and a different version is a skip, because this file is named for
   * one version and a newer kubectl is a reason to generate a new file rather than to go red.
   */
  it('matches a regenerated table, byte for byte', async (ctx) => {
    const generated = await generateFlagTable(realRunner);
    if (generated.version !== KUBECTL_FLAG_TABLE.version) {
      ctx.skip(`kubectl on PATH is ${generated.version}; the committed table is for ${KUBECTL_FLAG_TABLE.version}`);
      return;
    }
    const committed = await fs.readFile(
      fileURLToPath(new URL(`../src/generated/kubectl-${KUBECTL_FLAG_TABLE.version}.ts`, import.meta.url)),
      'utf8',
    );
    expect(renderFlagTableModule(generated)).toBe(committed);
  }, 120_000);

  it('agrees with the binary about the three letters that differ per command', async () => {
    // Measured by hand during this milestone, one bug at a time. Asserted here against the
    // binary's own answer so the next one is a test failure instead of a withheld log stream.
    const ran = async (args: readonly string[]): Promise<string> => {
      const { stdout, stderr } = await execFileP(kubectlPath!, [...args], { windowsHide: true })
        .catch((e: { stdout?: string; stderr?: string }) => ({ stdout: e.stdout ?? '', stderr: e.stderr ?? '' }));
      return stdout + stderr;
    };
    for (const [command, flag, spelling] of [
      ['logs', '-f', '--follow=false'],
      ['logs', '-p', '--previous=false'],
      ['apply', '-f', '--filename=[]'],
      ['patch', '-p', '--patch='],
      ['proxy', '-w', '--www='],
      ['get', '-w', '--watch=false'],
      ['get', '--raw', '--raw='],
    ] as const) {
      const help = await ran([command, '--help']);
      expect([command, flag, help.includes(spelling)]).toEqual([command, flag, true]);
    }
  }, 30_000);
});
