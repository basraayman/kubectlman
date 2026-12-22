/** How to tell an assistant about this app: see `mcp.ts`, which is what it then starts. */

/** What starts this. `dataDir` only when it is somewhere an assistant's own surroundings do not say. */
export type Launcher = { command: string; args: string[]; dataDir?: string };

/** What to paste where, to add this. */
export function connection(
  { command, args, dataDir: moved }: Launcher, platform: NodeJS.Platform = process.platform,
): { claudeCode: string; config: string } {
  const quote = (word: string): string => {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
    return platform === 'win32' ? `"${word}"` : `'${word.replaceAll("'", `'\\''`)}'`;
  };
  const env = moved === undefined ? undefined : { KUBECTLMAN_DATA: moved };
  return {
    // `--env` takes every word up to the next flag, so the name cannot come right after it.
    claudeCode: ['claude', 'mcp', 'add', ...(moved === undefined ? [] : ['--env', `KUBECTLMAN_DATA=${moved}`]), '--scope', 'user',
      'kubectlman', '--', command, ...args].map(quote).join(' '),
    config: JSON.stringify({ mcpServers: { kubectlman: { command, args, ...(env && { env }) } } }, null, 2),
  };
}
