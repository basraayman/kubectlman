/**
 * The kubeconfig files the app reads: the ones kubectl reads by itself, and the ones somebody added.
 *
 * An added file is always read ALONE. kubectl merges what `KUBECONFIG` lists, and the first of two
 * users with one name wins, so a file per cluster with the same user in each would send the token
 * of one cluster to the others. For the same reason a cluster whose file is gone is gone too, and
 * is never looked for in the usual files instead.
 *
 * Only paths are kept. The credentials stay in the files, which are read again for every request.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readTargets, type Target, type TargetsReport } from './kubeconfig.js';
import { namesOneFile, replaceFile } from './paths.js';

export const KUBECONFIGS_FILE = 'kubeconfigs.json';

/** Far above any real one. A file is read whole, and somebody can pick any file in a dialog. */
const MAX_BYTES = 10 * 1024 * 1024;

export type KubeconfigFile = { file: string; clusters: number; problem?: string };
export type Added = { file: string; clusters: number } | { refused: string };

export interface Kubeconfigs {
  /** Every cluster there is, from all of them. */
  report(): Promise<TargetsReport>;
  /** The files that sign in to this cluster, for `KUBECONFIG`. */
  pathsFor(target: Pick<Target, 'id' | 'context'>): Promise<string[]>;
  list(): Promise<{ usual: KubeconfigFile[]; added: KubeconfigFile[]; canChoose: boolean }>;
  add(typed: string): Promise<Added>;
  /** Forget where it is. `false` when it was not in the list. The file itself is left alone. */
  remove(file: string): Promise<boolean>;
  /** Ask for one in a dialog, and add it. Only in the desktop app. */
  choose?(): Promise<Added | { cancelled: true }>;
}

/** Stable, and different for each file, so a saved choice of cluster never comes to mean another. */
const idIn = (file: string, context: string): string =>
  `${context}~${createHash('sha256').update(file).digest('hex').slice(0, 8)}`;

export function createKubeconfigs({ dir, usual, home, choose, platform = process.platform }: {
  dir: string;
  usual: readonly string[];
  home: string;
  choose?: () => Promise<string | undefined>;
  platform?: NodeJS.Platform;
}): Kubeconfigs {
  const store = path.join(dir, KUBECONFIGS_FILE);

  async function added(): Promise<string[]> {
    let files: unknown;
    try { ({ files } = JSON.parse(await fs.readFile(store, 'utf8')) as { files?: unknown }); } catch { return []; }
    if (!Array.isArray(files)) return [];
    return [...new Set(files.filter((f): f is string => typeof f === 'string' && namesOneFile(f, platform)))];
  }

  /** One file on its own, or what is wrong with it. */
  async function read(file: string, gone: string): Promise<{ report: TargetsReport } | { problem: string }> {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) return { problem: 'this is not a file' };
      if (stat.size > MAX_BYTES) return { problem: 'this is too large to be a kubeconfig' };
    } catch (e) {
      return { problem: (e as NodeJS.ErrnoException).code === 'ENOENT' ? gone : 'this file could not be read' };
    }
    const report = await readTargets([file]);
    const [bad] = report.fileErrors;
    return bad === undefined ? { report } : { problem: bad.reason + (bad.line === undefined ? '' : ` on line ${bad.line}`) };
  }

  const GONE = 'there is no such file any more';
  const listed = async (file: string, gone: string): Promise<KubeconfigFile> => {
    const it = await read(file, gone);
    return 'problem' in it ? { file, clusters: 0, problem: it.problem } : { file, clusters: it.report.targets.length };
  };

  async function add(typed: string): Promise<Added> {
    const file = path.normalize(typed.trim().replace(/^~(?=[\\/])/, home));
    if (!namesOneFile(file, platform)) return { refused: 'give the whole path, like ~/Downloads/cluster.conf' };
    const files = await added();
    if (files.includes(file) || usual.includes(file)) return { refused: 'that file is already used' };
    const it = await read(file, 'there is no such file');
    if ('problem' in it) return { refused: it.problem };
    const { targets, warnings } = it.report;
    if (targets.length === 0) return { refused: warnings[0]?.detail ?? 'there is no cluster in it, so it is not a kubeconfig' };
    await replaceFile(store, `${JSON.stringify({ schema: 1, files: [...files, file] }, null, 2)}\n`);
    return { file, clusters: targets.length };
  }

  let choosing: Promise<Added | { cancelled: true }> | undefined;

  return {
    async report() {
      const all = await readTargets([...usual]);
      const from: Record<string, string> = {};
      for (const file of await added()) {
        const it = await read(file, GONE);
        if ('problem' in it) { all.fileErrors.push({ file, reason: it.problem }); continue; }
        const { targets, warnings, refusedContexts, credentialPlugins } = it.report;
        for (const t of targets) {
          const id = idIn(file, t.context);
          all.targets.push({ ...t, id });
          from[id] = file;
        }
        all.warnings.push(...warnings);
        all.refusedContexts.push(...refusedContexts);
        all.credentialPlugins.push(...credentialPlugins.map((p) => ({ ...p, context: idIn(file, p.context) })));
      }
      return { ...all, files: from };
    },

    async pathsFor({ id, context }) {
      if (id === context) return [...usual];
      const file = (await added()).find((f) => idIn(f, context) === id);
      // Never the usual ones: they can have a context of the same name, which is another cluster.
      // The page may still be asking about the cluster while its file is taken out: not found, no fault of the engine.
      if (file === undefined) throw Object.assign(new Error('the kubeconfig of this cluster is no longer in Preferences'), { statusCode: 404 });
      return [file];
    },

    async list() {
      return {
        usual: await Promise.all(usual.map((f) => listed(f, 'there is no such file'))),
        added: await Promise.all((await added()).map((f) => listed(f, GONE))),
        canChoose: choose !== undefined,
      };
    },

    add,

    async remove(file) {
      const files = await added();
      if (!files.includes(file)) return false;
      await replaceFile(store, `${JSON.stringify({ schema: 1, files: files.filter((f) => f !== file) }, null, 2)}\n`);
      return true;
    },

    ...(choose && {
      choose: () => (choosing ??= (async () => {
        const file = await choose();
        return file === undefined ? { cancelled: true as const } : add(file);
      })().finally(() => { choosing = undefined; })),
    }),
  };
}
