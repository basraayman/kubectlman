/**
 * Where the collections are: in the app's own folder, or in one that somebody chose, such as a folder in
 * a git repository that a team shares.
 *
 * Only the path is kept. The app reads and writes the files in there, and git is up to whoever uses it.
 *
 * A folder that is gone stays the one that was chosen, and is not made again. Going back to the app's own
 * by itself would look like every collection was deleted, and what is saved next would end up where
 * nobody looks for it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { namesOneFile, replaceFile } from './paths.js';
import { copyCollection, listCollections, MAX_COLLECTIONS, onlyIn, WorkspaceError } from './workspace.js';

export const COLLECTIONS_FOLDER_FILE = 'collections-folder.json';

export type FolderStatus = {
  /** Null when the app does not know any more which one it was. */
  folder: string | null;
  /** Whether somebody chose it. If not, it is the app's own. */
  chosen: boolean;
  collections: number;
  problem?: string;
  /** What is in the app's own folder, and not in the one that was chosen. */
  left?: { folder: string; collections: number };
  canChoose: boolean;
};

type Refused = { refused: string };

export interface CollectionsFolder {
  /** Where to read and write. Throws when that is a folder that is not there now. */
  find(): Promise<{ dir: string; chosen: boolean }>;
  status(): Promise<FolderStatus>;
  /** From now on they are in this one, or in the app's own without one. No file is moved. */
  use(typed?: string): Promise<Refused | undefined>;
  /** Put what is in the app's own folder in the one that was chosen too, and say how many that were. */
  copy(): Promise<number>;
  /** Ask for a folder in a dialog, and use it. Only in the desktop app. */
  choose?(): Promise<Refused | { cancelled: true } | undefined>;
}

/** Whether the second folder is the first one, or somewhere in it. */
function holds(outer: string, inner: string): boolean {
  const way = path.relative(outer, inner);
  return way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
}

/** Why a folder can't be read, as the system calls it. */
const trouble = (folder: string): Promise<string | undefined> =>
  fs.readdir(folder).then(() => undefined, (e: NodeJS.ErrnoException) => String(e.code));

const WHY: Readonly<Record<string, string>> = {
  ENOENT: 'there is no such folder',
  ENOTDIR: 'this is not a folder',
  EACCES: 'kubectlman is not allowed to read this folder',
  EPERM: 'kubectlman is not allowed to read this folder',
};

export function createCollectionsFolder({ dir, own, home, choose }: {
  /** All of the app's data, and in it its own folder for collections. */
  dir: string;
  own: string;
  home: string;
  choose?: () => Promise<string | undefined>;
}): CollectionsFolder {
  const store = path.join(dir, COLLECTIONS_FOLDER_FILE);

  async function find(): Promise<{ dir: string; chosen: boolean }> {
    let folder: unknown;
    try {
      ({ folder } = JSON.parse(await fs.readFile(store, 'utf8')) as { folder?: unknown });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { dir: own, chosen: false };
    }
    if (typeof folder !== 'string' || !namesOneFile(folder)) {
      throw new WorkspaceError('no-folder', 'kubectlman lost track of the folder with your collections, so choose it again');
    }
    const code = await trouble(folder);
    if (code === undefined) return { dir: folder, chosen: true };
    throw new WorkspaceError('no-folder', code === 'ENOENT' || code === 'ENOTDIR'
      ? 'the folder with your collections is not there any more' : 'the folder with your collections could not be read', folder);
  }

  async function use(typed?: string): Promise<Refused | undefined> {
    const given = (typed ?? own).trim().replace(/^~(?=[\\/]|$)/, () => home);
    if (!namesOneFile(given)) return { refused: 'give the whole path, like ~/git/team/collections' };
    // Without the slash it may end with.
    const folder = path.resolve(given);
    const [real, ours, data] = await Promise.all([folder, own, dir].map((f) => fs.realpath(f).catch(() => path.resolve(f))));
    if (real === ours) { await fs.rm(store, { force: true }); return undefined; }
    const code = await trouble(folder);
    if (code !== undefined) return { refused: WHY[code] ?? 'this folder could not be read' };
    // The history has what clusters said in it, and an environment can have a token. Neither is to be shared.
    if (holds(data!, real!) || holds(real!, data!)) {
      return { refused: 'kubectlman keeps its own files in there, like your history. Choose a folder that is only for collections' };
    }
    const { unreadable } = await listCollections(folder, { limit: MAX_COLLECTIONS });
    const other = unreadable.find((f) => f.kind === 'foreign');
    if (other) return { refused: `there are other YAML files in it, like ${other.file}. Give your collections a folder of their own` };
    await replaceFile(store, `${JSON.stringify({ schema: 1, folder }, null, 2)}\n`);
    return undefined;
  }

  let choosing: Promise<Refused | { cancelled: true } | undefined> | undefined;

  return {
    find,
    use,

    async status() {
      const canChoose = choose !== undefined;
      try {
        const at = await find();
        const [{ total }, left] = await Promise.all([listCollections(at.dir, { limit: 1 }), at.chosen ? onlyIn(own, at.dir) : []]);
        return {
          folder: at.dir, chosen: at.chosen, collections: total,
          ...(left.length > 0 && { left: { folder: own, collections: left.length } }), canChoose,
        };
      } catch (e) {
        if (!(e instanceof WorkspaceError)) throw e;
        return { folder: e.folder ?? null, chosen: true, collections: 0, problem: e.message, canChoose };
      }
    },

    async copy() {
      const { dir: to } = await find();
      const ids = await onlyIn(own, to);
      for (const id of ids) await copyCollection(own, to, id);
      return ids.length;
    },

    ...(choose && {
      choose: () => (choosing ??= (async () => {
        const folder = await choose();
        return folder === undefined ? { cancelled: true as const } : use(folder);
      })().finally(() => { choosing = undefined; })),
    }),
  };
}
