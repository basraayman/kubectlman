/** What every group of routes gets, and what they have in common. */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Binary } from '../binaries.js';
import type { Discovery } from '../discovery.js';
import type { Target } from '../kubeconfig.js';
import type { Log } from '../log.js';
import { MAX_MANIFEST_BYTES } from '../manifest.js';
import type { RunDeps, ServiceOptions } from '../options.js';
import type { Runs } from '../resolve.js';
import type { SignIns } from '../signin.js';
import type { BinarySelection } from '../skew.js';
import type { StreamRegistry } from '../stream.js';

export type Shared = Readonly<{
  /** Where the routes go. Its hook has let nobody in without the token by the time one runs. */
  app: FastifyInstance;
  opts: ServiceOptions;
  /** The launch token. An approval is made with it, so it never goes into an answer. */
  token: string;
  discovery: Discovery;
  runs: Runs;
  log: Log;
  signIns: SignIns;
  streams: StreamRegistry;
  /** The pages that are open. They hear what nobody asked for, such as a program that wants a code. */
  listeners: Set<FastifyReply>;
}>;

/**
 * The cluster with this id and the kubectl to ask it with, or undefined with the answer already sent.
 *
 *   404 no target with that id
 *   503 runs are not configured, or there is no kubectl to ask with
 */
export async function clusterFor({ opts }: Shared, id: string, reply: FastifyReply): Promise<{ deps: RunDeps; target: Target; binary: Binary; selection: BinarySelection } | undefined> {
  const deps = opts.run;
  if (deps === undefined) return void reply.code(503).send({ error: 'runs-not-configured' });
  const target = (await deps.targets()).find((t) => t.id === id);
  if (target === undefined) return void reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
  const selection = await deps.binaryFor(target);
  const { binary, unmet, reason } = selection;
  if (binary === undefined) return void reply.code(503).send({ error: 'no-kubectl', unmet, reason });
  return { deps, target, binary, selection };
}

/** For the routes that take a manifest. As JSON a text can be twice as long, and a character three bytes. */
export const MANIFEST_BODY = { bodyLimit: 3 * MAX_MANIFEST_BYTES };
