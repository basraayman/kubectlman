/**
 * Regenerate `src/generated/kubectl-<version>.ts` from a kubectl on PATH.
 *
 *   npm run flags:generate --workspace @kubectlman/engine
 *   KUBECTL=/path/to/kubectl npm run flags:generate --workspace @kubectlman/engine
 *   HELM=/path/to/helm npm run flags:generate --workspace @kubectlman/engine      (Helm's table instead)
 *
 * It writes a file named for the version the binary reports, so generating from a different
 * kubectl adds a file rather than silently rewriting the pinned one. Pointing `command.ts` at the
 * new file is a deliberate, reviewable edit.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { generateHelmTable, renderHelmTableModule } from '../src/helmhelp.ts';
import { generateFlagTable, renderFlagTableModule } from '../src/kubectlhelp.ts';

const execFileP = promisify(execFile);
const generated = fileURLToPath(new URL('../src/generated/', import.meta.url));
const helm = process.env.HELM;
if (helm !== undefined) {
  const table = await generateHelmTable(async (args) =>
    (await execFileP(helm, [...args], { windowsHide: true, env: { ...process.env, HELM_NO_PLUGINS: '1' } })).stdout);
  const out = path.join(generated, `helm-${table.version}.ts`);
  await fs.writeFile(out, renderHelmTableModule(table));
  process.stdout.write(`wrote ${out}\n  ${Object.keys(table.commands).length} commands\n`);
  process.exit();
}

const binary = process.env.KUBECTL ?? 'kubectl';

const table = await generateFlagTable(async (args) => {
  // A non-zero exit with nothing on stdout means kubectl has no such command, which the generator
  // has to tell apart from a command that printed nothing. Some help paths exit non-zero while
  // still printing what is wanted, so the output wins whenever there is any.
  const { stdout } = await execFileP(binary, [...args], { maxBuffer: 1 << 24, windowsHide: true })
    .catch((e: { stdout?: string }) => ({ stdout: e.stdout === undefined || e.stdout === '' ? undefined : e.stdout }));
  return stdout;
});

const out = path.join(generated, `kubectl-${table.version}.ts`);
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.writeFile(out, renderFlagTableModule(table));
process.stdout.write(
  `wrote ${out}\n  ${Object.keys(table.commands).length} commands,`
  + ` ${table.global.value.length + table.global.bool.length} global flags\n`,
);
