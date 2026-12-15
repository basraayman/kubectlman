import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

export type Target = { id: string; context: string; namespace: string; server: string };
export type TargetWarning = {
  context: string;
  kind: 'relative-command' | 'interactive' | 'no-server';
  detail: string;
};

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** The only user-entry facts we keep: never args, env, tokens or key material. */
type ExecFacts = { command: string | undefined; interactive: boolean };

type Merged = {
  contexts: Map<string, { cluster?: string; user?: string; namespace?: string }>;
  clusters: Map<string, { server?: string }>;
  users: Map<string, { exec?: ExecFacts }>;
};

/** Add a named entry only if no earlier file already defined that name (kubectl: first wins). */
function addFirstWins<T>(
  into: Map<string, T>,
  list: unknown,
  pick: (entry: Obj) => T,
  key: string,
): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!isObj(item)) continue;
    const name = str(item.name);
    if (name === undefined || into.has(name)) continue;
    const inner = isObj(item[key]) ? item[key] : {};
    into.set(name, pick(inner));
  }
}

function pickExec(user: Obj): { exec?: ExecFacts } {
  if (!isObj(user.exec)) return {};
  return {
    exec: {
      command: str(user.exec.command),
      interactive: user.exec.interactiveMode === 'Always',
    },
  };
}

async function readOne(file: string): Promise<Obj | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const doc: unknown = parse(text);
  return isObj(doc) ? doc : undefined;
}

/**
 * A command that names a location (contains a separator) but is not absolute
 * resolves against the working directory, e.g. a helper checked in beside a
 * cloned kubeconfig. Bare names carry no separator and are resolved and gated
 * at execution time, not here.
 */
function isRelativePath(command: string): boolean {
  return /[\\/]/.test(command) && !path.isAbsolute(command);
}

/**
 * Derive the targets a kubeconfig list offers. Reads only context names and
 * their cluster/namespace/user references, cluster servers, and each user's
 * exec command and interactiveMode. Pure file reading: no network, no
 * subprocess, and no credential field is copied into the result.
 */
export async function readTargets(
  kubeconfigPaths: string[],
): Promise<{ targets: Target[]; warnings: TargetWarning[]; refusedContexts: string[] }> {
  const merged: Merged = { contexts: new Map(), clusters: new Map(), users: new Map() };
  for (const file of kubeconfigPaths) {
    const doc = await readOne(file);
    if (doc === undefined) continue;
    addFirstWins(
      merged.contexts,
      doc.contexts,
      (c) => ({ cluster: str(c.cluster), user: str(c.user), namespace: str(c.namespace) }),
      'context',
    );
    addFirstWins(merged.clusters, doc.clusters, (c) => ({ server: str(c.server) }), 'cluster');
    addFirstWins(merged.users, doc.users, pickExec, 'user');
  }

  const targets: Target[] = [];
  const warnings: TargetWarning[] = [];
  const refusedContexts: string[] = [];

  for (const [name, ctx] of merged.contexts) {
    const exec = ctx.user === undefined ? undefined : merged.users.get(ctx.user)?.exec;
    if (exec?.command !== undefined && isRelativePath(exec.command)) {
      refusedContexts.push(name);
      warnings.push({
        context: name,
        kind: 'relative-command',
        detail: `credential helper "${exec.command}" is a relative path; refusing this context`,
      });
      continue;
    }
    const clusterEntry = ctx.cluster === undefined ? undefined : merged.clusters.get(ctx.cluster);
    const server = clusterEntry?.server;
    if (server === undefined) {
      // A context we cannot target is reported, never dropped silently. No
      // interactive warning here: it would describe a helper we will never run.
      refusedContexts.push(name);
      const detail =
        clusterEntry === undefined
          ? `context names cluster "${ctx.cluster ?? ''}" which no kubeconfig file defines`
          : `cluster "${ctx.cluster}" is defined but has no server`;
      warnings.push({ context: name, kind: 'no-server', detail });
      continue;
    }
    if (exec?.interactive) {
      warnings.push({
        context: name,
        kind: 'interactive',
        detail: 'credential helper may prompt the user (interactiveMode: Always)',
      });
    }
    targets.push({ id: name, context: name, namespace: ctx.namespace ?? 'default', server });
  }
  return { targets, warnings, refusedContexts };
}
