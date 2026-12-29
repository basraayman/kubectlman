/**
 * User preferences: appearance, how much history to keep, and which kubectl each target runs with.
 *
 * One file, `prefs.json`, beside the launch token in the per-user data directory, at mode 0600 —
 * not because it holds a credential (it does not) but because it names filesystem paths, and the
 * directory it sits in is already the one protected for that reason.
 *
 * ## Why the per-target choice lives here and not on the target
 *
 * A `Target` is derived from kubeconfig and is re-read on every request, because kubeconfig
 * changes under the app whenever `aws eks update-kubeconfig`, `gcloud`, `tsh` or `kubelogin` runs.
 * A choice written onto a target would therefore not survive the next one of those. Keyed by
 * `Target.id` — the context name — it survives both that and a restart, which is the requirement.
 *
 * ## Reading is tolerant; writing is strict
 *
 * `readPrefs` never throws and never refuses to start the app: a missing, truncated, hand-edited
 * or future-schema file yields the defaults, because preferences are not a security boundary and
 * an unopenable workbench is a worse failure than a forgotten theme. `parsePrefs` keeps whatever
 * it can validate field by field and drops the rest, so one bad entry does not discard the others.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from './json.js';
import { namesOneFile, replaceFile } from './paths.js';
import { isWorkspaceId, MAX_ITEMS } from './workspace.js';
import { MAX_KEEP } from './store.js';

export type Appearance = 'light' | 'dark' | 'system';

/**
 * Which kubectl a target runs with.
 *
 * `latest` is a **resolution rule, not an install trigger**, and that is what reconciles the two
 * decisions that would otherwise collide: new targets default to the latest release, and
 * installing is an explicit, network-touching act. A target on `latest` uses the newest binary
 * this app has installed; with none installed it falls back to whatever kubectl is present and
 * says so. Nothing downloads without being asked.
 *
 * `version` and `path` are pins, and a pin **never moves on its own** — not to a newer release,
 * and not to a different binary when the pinned one is missing. Falling back quietly is the one
 * behaviour "a version the user has set stays set, no silent changes ever" rules out.
 */
export type BinaryChoice =
  | { kind: 'latest' }
  | { kind: 'version'; version: string }
  | { kind: 'path'; path: string };

/** The bounds a stored divider position is held to. The page clamps too, for live feedback
    while dragging; this is the side that decides what gets written. */
export const PANEL_BOUNDS = {
  rail: { min: 180, max: 560, default: 264 },
  cluster: { min: 12, max: 88, default: 55 },
  bottom: { min: 10, max: 80, default: 30 },
} as const;

/** What the panel at the bottom can show. */
const BOTTOM = ['problems', 'log'] as const;

export type Panels = {
  /** Rail width in CSS pixels. */
  rail: number;
  /** The cluster panel's share of the rail's height, as a percentage. */
  cluster: number;
  /** The same for the panel at the bottom, of the height beside the rail. */
  bottom: number;
  /** What it shows, or null while it is shut. */
  open: typeof BOTTOM[number] | null;
};

/**
 * How many objects one ingest may pull, and the most the preference can ask for.
 *
 * The ingest response carries every pulled object's full text. Measured on docker-desktop, a Pod
 * is 13 KiB of YAML, so 2000 objects is a ~26 MB answer — heavy but survivable — and 20,000 would
 * be ~260 MB, which is not. The ceiling is the guard that keeps a runaway select-all from asking
 * for an unbounded List; the preference can lower it, never raise it.
 */
export const MAX_INGEST_CEILING = MAX_ITEMS;

export type Prefs = {
  /** Bumped if the shape changes; an unknown schema reads as "no preferences yet". */
  schema: 1;
  appearance: Appearance;
  /** Runs kept on disk, within `[1, MAX_KEEP]`. */
  keep: number;
  /** How many objects one ingest pulls: a number within `[1, MAX_INGEST_CEILING]`, or `'all'`. */
  ingestLimit: number | 'all';
  /** Per-target choice, keyed by `Target.id`. A target with no entry is on `latest`. */
  kubectl: Record<string, BinaryChoice>;
  /**
   * Where the draggable dividers sit, and whether the panel at the bottom is open: the rail's width
   * in CSS pixels, and the two heights as a percentage.
   *
   * Here rather than in the browser's localStorage because the page is forbidden from touching web
   * storage at all -- `service.test.ts` asserts the served JS contains no `localStorage.`,
   * `sessionStorage.`, `document.cookie` or `indexedDB`, so that the launch token cannot be
   * persisted by anyone editing that file later. A sidebar width is not worth a hole in that, and
   * this file is already per-machine, which is the only property the sizes needed.
   *
   * A percentage for a height on purpose: stored in pixels it would keep its absolute size as the
   * window got shorter, until it pushed what is under or above it out of the window.
   */
  panels: Panels;
  /**
   * Which environment a request fills its `{{variables}}` from, or `null` for none.
   *
   * Here and not on a target, for the reason the whole file exists: this is a durable per-user
   * choice and a target is derived from a kubeconfig that changes under the app. One choice rather
   * than one per target, because that is how the control reads to someone who has used Postman: a
   * picker beside the target, not a property of it. If an environment that was selected has since
   * been deleted, `POST /v1/run` answers 404 and the page drops the selection, so a dangling id is
   * a visible state and not a silent one.
   */
  environment: string | null;
  /**
   * The target picked last, by `Target.id`, or `null` for none. A context that has since left the
   * kubeconfig is ignored by the page and kept here, because kubeconfigs come and go.
   */
  target: string | null;
  /** Whether a long line of a log goes on on the next one, or off the side of the pane. */
  wrapLogs: boolean;
  /** Whether the legend is under a map. */
  mapLegend: boolean;
  /**
   * Whether the page looks for a newer kubectlman when it starts. Off until somebody turns it on: it
   * is a request to GitHub, and this app makes none that nobody asked for.
   */
  checkUpdates: boolean;
  /** The keys that show suggestions in the Editor, as `Ctrl+Space`, or `null` for the usual ones. None is a choice. */
  suggestKeys: string[] | null;
};

export const PREFS_FILE = 'prefs.json';

/** What a fresh install behaves as, and what an unreadable file falls back to. */
export function defaultPrefs(): Prefs {
  return {
    schema: 1, appearance: 'system', keep: MAX_KEEP, kubectl: {}, environment: null, target: null,
    ingestLimit: 'all', wrapLogs: true, mapLegend: true, checkUpdates: false, suggestKeys: null,
    panels: { rail: PANEL_BOUNDS.rail.default, cluster: PANEL_BOUNDS.cluster.default, bottom: PANEL_BOUNDS.bottom.default, open: null },
  };
}

/** As the page writes them: a character, or a key with a name. */
const KEYS = /^(Ctrl\+)?(Alt\+)?(Shift\+)?(Meta\+)?([!-~]|[A-Z][A-Za-z0-9]{1,19})$/;

const APPEARANCES: ReadonlySet<string> = new Set<Appearance>(['light', 'dark', 'system']);

/**
 * Whether a string may stand as a `Target.id` in this file. Ids are kubeconfig context names, and
 * one that could name a path or an object's prototype is refused here so nothing downstream has to.
 */
const isTargetId = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && v !== '__proto__' && !v.includes('\0');

/** `vMAJOR.MINOR.PATCH`: the same allowlist `installRelease` and `removeRelease` use. */
const RELEASE = /^v\d+\.\d+\.\d+$/;

/**
 * Validate one choice arriving from a client or from the file. Returns `undefined` for anything
 * it cannot vouch for, which the callers treat as "no entry" rather than as an error — one
 * unusable entry must not discard a user's other choices.
 *
 * A `version` is checked against the release allowlist here as well as at the install route,
 * because this value ends up selecting a cache directory.
 *
 * A `path` must satisfy `namesOneFile`, **not** `path.isAbsolute`. This value is handed to
 * `execFile` as the binary to run, so it has to name the same file wherever it is read from, and
 * Node calls `\Users\me\kubectl` absolute while Windows resolves it against the process's
 * current drive. Two bugs in this repository came from exactly that difference; both now ask this
 * one predicate. A relative path is refused for the related reason: it would resolve against
 * whatever directory the service happens to be in, which is nobody's project.
 */
export function parseChoice(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
): BinaryChoice | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === 'latest') return { kind: 'latest' };
  if (raw.kind === 'version') {
    return typeof raw.version === 'string' && RELEASE.test(raw.version)
      ? { kind: 'version', version: raw.version }
      : undefined;
  }
  if (raw.kind === 'path') {
    return typeof raw.path === 'string' && namesOneFile(raw.path, platform)
      ? { kind: 'path', path: raw.path }
      : undefined;
  }
  return undefined;
}

/**
 * Validate a whole preferences document, field by field. Nothing is spread: an unknown key in the
 * file or in a request body is simply not copied, so a future version's field cannot be smuggled
 * through this one.
 */
export function parsePrefs(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
): Prefs {
  const out = defaultPrefs();
  if (!isRecord(raw) || raw.schema !== 1) return out;
  if (typeof raw.appearance === 'string' && APPEARANCES.has(raw.appearance)) {
    out.appearance = raw.appearance as Appearance;
  }
  if (typeof raw.keep === 'number' && Number.isFinite(raw.keep)) {
    out.keep = Math.min(Math.max(Math.trunc(raw.keep), 1), MAX_KEEP);
  }
  // Clamped the way `keep` is, with one difference: a limit below 1 is not a limit but an absent
  // one, so it falls to the default 'all' rather than to the bound. The ceiling caps it; the
  // preference can lower it, never raise it.
  if (raw.ingestLimit === 'all') {
    out.ingestLimit = 'all';
  } else if (typeof raw.ingestLimit === 'number' && Number.isFinite(raw.ingestLimit)) {
    const n = Math.trunc(raw.ingestLimit);
    if (n >= 1) out.ingestLimit = Math.min(n, MAX_INGEST_CEILING);
  }
  // An id that names a FILE, so it is held to the predicate that decides that question and not
  // merely to being a string. Anything else reads as "no environment", which is the default.
  if (typeof raw.environment === 'string' && isWorkspaceId(raw.environment)) {
    out.environment = raw.environment;
  }
  if (isTargetId(raw.target)) out.target = raw.target;
  if (typeof raw.wrapLogs === 'boolean') out.wrapLogs = raw.wrapLogs;
  if (typeof raw.mapLegend === 'boolean') out.mapLegend = raw.mapLegend;
  if (typeof raw.checkUpdates === 'boolean') out.checkUpdates = raw.checkUpdates;
  if (Array.isArray(raw.suggestKeys)) {
    out.suggestKeys = [...new Set(raw.suggestKeys.filter((k): k is string => typeof k === 'string' && KEYS.test(k)))].slice(0, 8);
  }
  // Clamped rather than refused, the way `keep` is: a width outside the bounds is a stale or
  // hand-edited file, and the nearest usable size is a better answer than discarding the rest of
  // the preferences. A non-finite value (NaN, Infinity) falls through to the default.
  if (isRecord(raw.panels)) {
    out.panels.open = BOTTOM.find((name) => name === (raw.panels as Record<string, unknown>).open) ?? null;
    for (const k of ['rail', 'cluster', 'bottom'] as const) {
      const v = (raw.panels as Record<string, unknown>)[k];
      if (typeof v === 'number' && Number.isFinite(v)) {
        const b = PANEL_BOUNDS[k];
        out.panels[k] = Math.min(Math.max(Math.round(v * 10) / 10, b.min), b.max);
      }
    }
  }
  if (isRecord(raw.kubectl)) {
    for (const [id, value] of Object.entries(raw.kubectl)) {
      if (!isTargetId(id)) continue;
      const choice = parseChoice(value, platform);
      if (choice !== undefined) out.kubectl[id] = choice;
    }
  }
  return out;
}

/** The number one ingest will pull for these preferences: the ceiling for `'all'`, the number itself otherwise. */
export function effectiveIngestLimit(p: Prefs): number {
  return p.ingestLimit === 'all' ? MAX_INGEST_CEILING : p.ingestLimit;
}

/** The preferences on disk, or the defaults. Never throws: see the module comment. */
export async function readPrefs(dir: string): Promise<Prefs> {
  try {
    return parsePrefs(JSON.parse(await fs.readFile(path.join(dir, PREFS_FILE), 'utf8')));
  } catch {
    return defaultPrefs();
  }
}

/** Replace the preferences. */
export async function writePrefs(dir: string, prefs: Prefs): Promise<void> {
  await replaceFile(path.join(dir, PREFS_FILE), `${JSON.stringify(prefs, null, 2)}\n`);
}
