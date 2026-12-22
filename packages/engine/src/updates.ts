/**
 * Whether there is a newer kubectlman. Asked only when somebody presses the button for it: it is the
 * one request that says to anybody that this app is in use. It carries no version and no identity.
 */

import { readFile } from 'node:fs/promises';
import { describeFetchFailure, SMALL_TIMEOUT_MS, type FetchLike } from './download.js';

const PROJECT = 'basraayman/kubectlman';
const RELEASES = `https://api.github.com/repos/${PROJECT}/releases?per_page=20`;

export interface Update {
  current: string;
  latest: string;
  newer: boolean;
  /** The release's page. Built here from the version, never taken from the answer. */
  url: string;
}

/** `packages/engine/package.json`, which is beside `src/` and `dist/` alike and is packaged. */
export async function ownVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

const numbers = (version: string): number[] => version.split('.').map(Number);

function compare(a: string, b: string): number {
  const [x, y] = [numbers(a), numbers(b)];
  return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
}

export async function checkForUpdate(fetchLike: FetchLike, current: string): Promise<Update> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchLike(RELEASES, { signal: AbortSignal.timeout(SMALL_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(`could not reach api.github.com: ${describeFetchFailure(e)}`);
  }
  if (!res.ok) {
    await res.cancel?.().catch(() => {});
    throw new Error(`api.github.com answered ${res.status}`);
  }
  let list: unknown;
  try {
    list = JSON.parse((await res.bytes()).toString('utf8'));
  } catch {
    throw new Error('the answer from api.github.com could not be read');
  }
  // `/releases/latest` leaves pre-releases out, and so far every release is one.
  const versions = (Array.isArray(list) ? list as { tag_name?: unknown; draft?: unknown }[] : [])
    .filter((r) => r.draft !== true)
    .flatMap((r) => /^v(\d+\.\d+\.\d+)$/.exec(String(r.tag_name))?.[1] ?? [])
    .sort(compare);
  const latest = versions.at(-1);
  if (latest === undefined) throw new Error('api.github.com listed no releases');
  return {
    current, latest, newer: compare(latest, current) > 0,
    url: `https://github.com/${PROJECT}/releases/tag/v${latest}`,
  };
}
