/** What the engine tells without being asked: what it does, and that a program wants something to sign somebody in. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { isRecord } from '../json.js';
import type { LogFrame } from '../log.js';
import { readSize } from '../pty.js';
import type { OpenSignIn, SignInFrame } from '../signin.js';
import type { Shared } from './shared.js';

export function eventRoutes({ app, opts, signIns, log, listeners }: Shared): void {
  /** One long answer, a line of JSON for each thing that happens: `POST /v1/stream` says why not a socket. */
  app.get('/v1/events', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    reply.raw.flushHeaders();
    listeners.add(reply);
    const tell = (frame: LogFrame | SignInFrame): void => { reply.raw.write(`${JSON.stringify(frame)}\n`); };
    const leave = [log.watch(tell), signIns.watch(tell)];
    reply.raw.once('close', () => { for (const go of leave) go(); listeners.delete(reply); });
    return reply;
  });

  app.post('/v1/log/clear', async (_req, reply) => { log.clear(); return reply.code(204).send(); });

  /** For who can't listen, or doesn't want to be asked: the CLI shows what a program says while it waits. */
  app.get('/v1/sign-ins', async (_req, reply) => reply.code(200).send({ signIns: signIns.list() }));

  /** What is typed goes to the program that asked. Neither logged nor kept: it may well be a password. */
  app.post('/v1/sign-ins/:id/input', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    const data = isRecord(req.body) ? req.body.data : undefined;
    if (typeof data !== 'string') return reply.code(400).send({ error: 'bad-request', reason: 'data must be the text that was typed' });
    it.write(data);
    return reply.code(204).send();
  });

  app.post('/v1/sign-ins/:id/size', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    const size = readSize(req.body);
    if (size === null) return reply.code(400).send({ error: 'bad-request', reason: 'cols and rows must be whole numbers from 1 to 1000' });
    it.resize(size);
    return reply.code(204).send();
  });

  app.post('/v1/sign-ins/:id/stop', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    await it.stop();
    return reply.code(200).send({ stopped: it.id });
  });

  /** Opens a link in the browser, if it is one the program gave. No other text on the screen gets there. */
  app.post('/v1/sign-ins/:id/open', async (req, reply) => {
    const it = signInOf(req, reply);
    if (it === undefined) return reply;
    const link = isRecord(req.body) ? req.body.link : undefined;
    if (typeof link !== 'string' || !it.links.includes(link)) return reply.code(400).send({ error: 'bad-request', reason: 'that is not a link this program gave' });
    if (opts.openLink === undefined) return reply.code(503).send({ error: 'no-browser', reason: 'this service was started without a way to open a browser' });
    await opts.openLink(link);
    return reply.code(204).send();
  });

  /** The sign-in a request names, or undefined with the answer already sent. */
  function signInOf(req: FastifyRequest, reply: FastifyReply): OpenSignIn | undefined {
    const it = signIns.get((req.params as { id: string }).id);
    if (it === undefined) void reply.code(404).send({ error: 'not-found', reason: 'nobody is signing in with that id' });
    return it;
  }
}
