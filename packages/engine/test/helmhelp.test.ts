import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { HELM_TABLE } from '../src/generated/helm-v4.3.3.js';
import { generateHelmTable, parseHelmHelp, renderHelmTableModule } from '../src/helmhelp.js';

const execFileP = promisify(execFile);

describe('what a --help of Helm says', () => {
  it('is which flags take a value, which only with an =, and which none', () => {
    const help = [
      'This command upgrades a release', '', 'Usage:', '  helm upgrade [RELEASE] [CHART] [flags]', '',
      'Aliases:', '  upgrade, up', '',
      'Flags:',
      '      --ca-file string                verify certificates',
      '      --dry-run string[="unset"]      simulates the operation. \'--dry-run=none\' runs it',
      '  -i, --install                       run an install',
      '  -l, --labels stringToString         Labels (default [])',
      '      --wait WaitStrategy[=watcher]   wait until resources are ready', '',
      'Global Flags:', '  -n, --namespace string   namespace scope for this request', '      --debug   verbose', '',
    ].join('\n');
    expect(parseHelmHelp(help)).toEqual({
      aliases: ['up'],
      flags: { '--ca-file': 'value', '--dry-run': 'optional', '--install': 'none', '--labels': 'value', '--wait': 'optional' },
      short: { '-i': '--install', '-l': '--labels' },
      global: { flags: { '--namespace': 'value', '--debug': 'none' }, short: { '-n': '--namespace' } },
    });
  });
});

describe('the table that is committed', () => {
  it('has the commands and flags this app has to know about', () => {
    const { commands, global } = HELM_TABLE;
    expect(Object.keys(commands)).toEqual(expect.arrayContaining(['list', 'get values', 'repo add', 'dependency build', 'uninstall', 'plugin install']));
    expect(commands['uninstall']!.aliases).toEqual(expect.arrayContaining(['del', 'delete', 'un']));
    expect(commands['upgrade']!.short['-f']).toBe('--values');
    expect(commands['list']!.flags['--all-namespaces']).toBe('none');
    expect(commands['template']!.flags['--dry-run']).toBe('optional');
    expect(global.flags['--kube-token']).toBe('value');
    expect(global.short).toEqual({ '-h': '--help', '-n': '--namespace' });
  });

  it('matches one made from the same Helm, byte for byte', async (ctx) => {
    const run = async (args: readonly string[]): Promise<string> =>
      (await execFileP(process.env.HELM ?? 'helm', [...args], { windowsHide: true, env: { ...process.env, HELM_NO_PLUGINS: '1' } })).stdout;
    const version = await run(['version', '--template', '{{.Version}}']).catch(() => 'not here');
    if (version !== HELM_TABLE.version) return ctx.skip(`helm is ${version}; the committed table is for ${HELM_TABLE.version}`);
    const file = fileURLToPath(new URL(`../src/generated/helm-${version}.ts`, import.meta.url));
    expect(renderHelmTableModule(await generateHelmTable(run))).toBe(await fs.readFile(file, 'utf8'));
  }, 60_000);
});
