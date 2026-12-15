/**
 * Run history: one JSON file per run, under the per-user data directory and nowhere else.
 *
 * Three rules this file keeps:
 *   1. It writes `storable(receipt)`, never a `Receipt`. `Receipt.display` holds the child's own
 *      unredacted bytes, and `appendRun` takes the whole receipt only so that dropping them is
 *      done HERE, in one place, rather than trusted to every caller.
 *   2. The directory is whatever the caller passes. Nothing in this module resolves a path
 *      relative to the working directory or to the source tree, so history cannot land in a repo
 *      or a collection. The caller passes `historyDir()` (under `dataDir()`).
 *   3. Files hold command output and the receipt's unredacted `env` and `path` (which carry home
 *      paths), so the directory is 0700 and each file 0600, like the token. A `.gitignore`
 *      containing `*` is written on first use as a second line of defence.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { storable, type Receipt } from './run.js';

export type RunSummary = {
  id: string;
  at: string;
  command: string;
  targetId: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  callCount: number;
};

/** What a stored file holds: the storable receipt plus when it was recorded. */
export type StoredRun = Omit<Receipt, 'display'> & { id: string; at: string };

/** Hard ceiling on one listing, whatever a caller asks for. */
export const MAX_LIST = 200;
export const DEFAULT_LIST = 50;
/** Runs kept on disk. Older ones are deleted on write; 500 is days of use and a few MB. */
export const MAX_KEEP = 500;

/** `<UTC millisecond timestamp>-<random>`: sorts by time, and cannot name a path. */
const ID = /^\d{13}-[0-9a-f]{8}$/;

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is subject to the umask and ignored for a directory that already exists.
  await fs.chmod(dir, 0o700).catch(() => undefined);
  try {
    await fs.writeFile(path.join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

export async function appendRun(dir: string, r: Receipt, now: Date = new Date()): Promise<string> {
  await ensureDir(dir);
  const id = `${String(now.getTime()).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
  const stored: StoredRun = { id, at: now.toISOString(), ...storable(r) };
  const file = path.join(dir, `${id}.json`);
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(stored), { mode: 0o600 });
  await fs.rename(tmp, file);
  await prune(dir);
  return id;
}

async function prune(dir: string): Promise<void> {
  const ids = (await fs.readdir(dir)).filter((f) => f.endsWith('.json') && ID.test(f.slice(0, -5))).sort();
  for (const f of ids.slice(0, Math.max(0, ids.length - MAX_KEEP))) {
    await fs.rm(path.join(dir, f), { force: true });
  }
}

export async function listRuns(dir: string, limit: number): Promise<RunSummary[]> {
  const n = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 0), MAX_LIST) : DEFAULT_LIST;
  if (n === 0) return [];
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const ids = names.filter((f) => f.endsWith('.json') && ID.test(f.slice(0, -5)))
    .map((f) => f.slice(0, -5)).sort().reverse();
  const out: RunSummary[] = [];
  for (const id of ids) {
    if (out.length >= n) break;
    try {
      const r = await readRun(dir, id);
      out.push({
        id, at: r.at, command: r.command, targetId: r.target.id, exitCode: r.exitCode,
        timedOut: r.timedOut, durationMs: r.durationMs, callCount: r.calls.length,
      });
    } catch {
      // A torn or hand-edited file is skipped, not allowed to blank the whole list.
    }
  }
  return out;
}

export async function readRun(dir: string, id: string): Promise<StoredRun> {
  if (!ID.test(id)) throw new Error('not a run id');
  return JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), 'utf8')) as StoredRun;
}
