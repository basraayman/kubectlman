/** What every group of routes gets, and what they have in common. */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Discovery } from '../discovery.js';
import type { Log } from '../log.js';
import { MAX_MANIFEST_BYTES } from '../manifest.js';
import type { ServiceOptions } from '../options.js';
import type { Runs } from '../resolve.js';
import type { SignIns } from '../signin.js';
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

/** For the routes that take a manifest. As JSON a text can be twice as long, and a character three bytes. */
export const MANIFEST_BODY = { bodyLimit: 3 * MAX_MANIFEST_BYTES };
