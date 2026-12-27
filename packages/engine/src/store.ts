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
import { missingIn } from './search.js';
import type { StreamRecord } from './stream.js';
import type { TestResult } from './tests.js';

/**
 * Which saved request a run came from, when it came from one, and whether an assistant asked for it.
 *
 * The link points THIS way on purpose. A collection is meant to be shared and a receipt carries
 * cluster output, so a receipt may name a collection and a collection may never hold a receipt.
 * Ids and nothing else: no command text, no values, nothing that is not already in the run.
 */
export type RunOrigin = {
  collectionId?: string;
  requestId?: string;
  /** Which environment filled the `{{variables}}`. The id, never the values. */
  environmentId?: string;
  /** An assistant asked for it, over MCP. Absent for the user's own. */
  assistant?: true;
};

/** How a run went, without what came out of it. */
export type Outcome = {
  exitCode: number | null;
  timedOut: boolean;
  /** Somebody stopped it, so its exit code says nothing about whether it worked. */
  cancelled?: true;
  /** A copy that ended well and brought nothing: see `Receipt`. */
  nothingArrived?: true;
  durationMs: number;
  callCount: number;
  /**
   * Present only for a run whose output arrived over time: why it ended, and how much came
   * through. In the SUMMARY and not only in the run, because the history list is what a person
   * reads first and "exit 0 in 4 minutes" says nothing about a follow somebody stopped. No output
   * and no counts of anything else -- see `StreamRecord`.
   */
  stream?: StreamRecord;
};

export type RunSummary = Outcome & {
  id: string;
  at: string;
  command: string;
  targetId: string;
  origin?: RunOrigin;
  /** How its tests went, when it had any. */
  tests?: { passed: number; failed: number };
};

export const outcomeOf = (r: Pick<Receipt, 'exitCode' | 'timedOut' | 'cancelled' | 'nothingArrived' | 'durationMs' | 'calls' | 'stream'>): Outcome => ({
  exitCode: r.exitCode, timedOut: r.timedOut,
  ...(r.cancelled === true && { cancelled: true as const }),
  ...(r.nothingArrived === true && { nothingArrived: true as const }),
  durationMs: r.durationMs, callCount: r.calls.length,
  ...(r.stream !== undefined && { stream: r.stream }),
});

/** What a stored file holds: the storable receipt plus when it was recorded. */
export type StoredRun = Omit<Receipt, 'display'> & { id: string; at: string; origin?: RunOrigin; tests?: TestResult[] };

/** Runs kept on disk, and so the most there are to list. Older ones are deleted on write; 500 is days of use and a few MB. */
export const MAX_KEEP = 500;
export const DEFAULT_LIST = 50;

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

/**
 * @param keep how many runs to retain, from the user's preferences. Applied on every write rather
 *   than at startup, so lowering it in the preferences window takes effect on the next run instead
 *   of at the next restart. Clamped into `[1, MAX_KEEP]`, so no stored value can disable pruning.
 */
export async function appendRun(
  dir: string,
  r: Receipt,
  now: Date = new Date(),
  keep: number = MAX_KEEP,
  origin?: RunOrigin,
  tests?: TestResult[],
): Promise<string> {
  await ensureDir(dir);
  const id = `${String(now.getTime()).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
  const stored: StoredRun = {
    id, at: now.toISOString(), ...storable(r),
    ...(origin !== undefined && { origin }),
    ...(tests !== undefined && { tests }),
  };
  const summary: RunSummary = {
    id, at: stored.at, command: stored.command, targetId: stored.target.id, ...outcomeOf(r),
    ...(origin !== undefined && { origin }),
    ...countTests(tests),
  };
  // Sidecar first, run second: a run file with no sidecar is a run still listed (see listRuns),
  // while a sidecar with no run would be a ghost.
  await writeAtomic(path.join(dir, `${id}.summary`), JSON.stringify(summary));
  await writeAtomic(path.join(dir, `${id}.json`), JSON.stringify(stored));
  await prune(dir, keep);
  return id;
}

function countTests(tests?: TestResult[]): Pick<RunSummary, 'tests'> {
  if (tests === undefined) return {};
  const passed = tests.filter((t) => t.ok).length;
  return { tests: { passed, failed: tests.length - passed } };
}

/** Write via a temp file; whatever goes wrong, no temp file (which holds output) is left behind. */
async function writeAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, data, { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** A temp file older than this belongs to a write that died with the process. */
const STALE_TMP_MS = 60_000;

async function prune(dir: string, keep: number = MAX_KEEP): Promise<void> {
  // Clamped here, at the point of use: a stored 0, a negative, a fraction or a NaN must not be
  // able to delete everything or to switch pruning off.
  const n = Number.isFinite(keep) ? Math.min(Math.max(Math.trunc(keep), 1), MAX_KEEP) : MAX_KEEP;
  const names = await fs.readdir(dir);
  const ids = names.filter((f) => f.endsWith('.json') && ID.test(f.slice(0, -5))).map((f) => f.slice(0, -5)).sort();
  for (const id of ids.slice(0, Math.max(0, ids.length - n))) {
    await fs.rm(path.join(dir, `${id}.json`), { force: true });
    await fs.rm(path.join(dir, `${id}.summary`), { force: true });
  }
  // Sidecars whose run is gone (a crash between the two deletes, or a hand-removed file).
  const have = new Set(ids.slice(Math.max(0, ids.length - n)));
  for (const f of names) {
    if (f.endsWith('.summary') && ID.test(f.slice(0, -8)) && !have.has(f.slice(0, -8))) {
      await fs.rm(path.join(dir, f), { force: true });
    }
  }
  // Stale temp files from a crashed write. A fresh one may belong to a write in flight.
  for (const f of names) {
    if (!f.endsWith('.tmp')) continue;
    const st = await fs.stat(path.join(dir, f)).catch(() => undefined);
    if (st !== undefined && Date.now() - st.mtimeMs > STALE_TMP_MS) {
      await fs.rm(path.join(dir, f), { force: true });
    }
  }
}

/**
 * A stream record out of a file: the four fields, an optional list of forwarded ports, or
 * nothing. Hand-edited files reach this. The list is all or nothing like the rest: absent is
 * valid (a stream that never printed a Forwarding line), present must be an array of
 * `{ local: number, remote: string }`, and anything else fails the whole block.
 */
const isStream = (v: unknown): v is StreamRecord | undefined => {
  if (v === undefined) return true;
  const s = v as Record<string, unknown> | null;
  if (!(typeof s === 'object' && s !== null && !Array.isArray(s)
    && typeof s.reason === 'string' && typeof s.stdoutBytes === 'number'
    && typeof s.stderrBytes === 'number' && typeof s.lines === 'number')) return false;
  if (s.terminal !== undefined && s.terminal !== true) return false;
  if (s.forwards === undefined) return true;
  return Array.isArray(s.forwards) && s.forwards.every((f) => {
    const e = f as Record<string, unknown> | null;
    return typeof e === 'object' && e !== null && !Array.isArray(e)
      && typeof e.local === 'number' && typeof e.remote === 'string';
  });
};

/** An origin out of a file: optional ids and a flag, or nothing. Hand-edited files reach this. */
const isOrigin = (v: unknown): v is RunOrigin | undefined => {
  if (v === undefined) return true;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  return Object.entries(v).every(([k, value]) => (k === 'assistant'
    ? value === true
    : ['collectionId', 'requestId', 'environmentId'].includes(k) && typeof value === 'string'));
};

const isSummary = (v: unknown, id: string): v is RunSummary => {
  const s = v as Record<string, unknown> | null;
  return typeof s === 'object' && s !== null && s.id === id && typeof s.at === 'string'
    && typeof s.command === 'string' && typeof s.targetId === 'string' && typeof s.timedOut === 'boolean'
    && typeof s.durationMs === 'number' && typeof s.callCount === 'number'
    && (s.exitCode === null || typeof s.exitCode === 'number')
    && (s.cancelled === undefined || s.cancelled === true)
    && (s.nothingArrived === undefined || s.nothingArrived === true)
    && isOrigin(s.origin) && isStream(s.stream);
};

/**
 * Which runs a listing is about: all of them, or the ones one saved request produced, or the ones with
 * all of these words in their command and the name of their cluster.
 *
 * This is how history is navigable from a collection WITHOUT history moving into one. The receipt
 * stays in `runs/`, gitignored, with its output and its env; the collection stays a file somebody
 * can commit; and the only thing that crosses between them is an id.
 */
export type RunFilter = { collectionId?: string; requestId?: string; words?: readonly string[] };

const matches = (s: RunSummary, where: RunFilter): boolean =>
  (where.collectionId === undefined || s.origin?.collectionId === where.collectionId)
  && (where.requestId === undefined || s.origin?.requestId === where.requestId)
  && missingIn(`${s.command} ${s.targetId}`, where.words ?? []).length === 0;

export async function listRuns(dir: string, limit: number, where: RunFilter = {}): Promise<RunSummary[]> {
  const n = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 0), MAX_KEEP) : DEFAULT_LIST;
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
      // The sidecar is a few hundred bytes; the run itself can be megabytes, so it is read only
      // when the sidecar is missing or unusable, and the run still appears.
      let summary: unknown;
      try {
        summary = JSON.parse(await fs.readFile(path.join(dir, `${id}.summary`), 'utf8'));
      } catch {
        summary = undefined;
      }
      if (isSummary(summary, id)) {
        if (matches(summary, where)) out.push(summary);
        continue;
      }
      const r = await readRun(dir, id);
      const rebuilt: RunSummary = {
        id, at: r.at, command: r.command, targetId: r.target.id, ...outcomeOf(isStream(r.stream) ? r : { ...r, stream: undefined }),
        ...(isOrigin(r.origin) && r.origin !== undefined && { origin: r.origin }),
        ...countTests(r.tests),
      };
      if (matches(rebuilt, where)) out.push(rebuilt);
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

/**
 * Delete every stored run. Returns how many were removed.
 *
 * Only files this module's own `ID` pattern matches are touched, and the directory itself and its
 * `.gitignore` are left in place: "clear history" must not become "remove a directory a path in
 * preferences happens to point at". The id pattern is the whole guard, and it cannot name a path.
 */
export async function clearRuns(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  let removed = 0;
  for (const f of names) {
    const id = f.endsWith('.json') ? f.slice(0, -5) : f.endsWith('.summary') ? f.slice(0, -8) : undefined;
    if (id === undefined || !ID.test(id)) continue;
    await fs.rm(path.join(dir, f), { force: true });
    if (f.endsWith('.json')) removed++;
  }
  return removed;
}
