import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { bearerMatches, isAllowedHost } from './auth.js';

export interface ServiceOptions {
  tokenPath: string;
  bindHost: '127.0.0.1';
  /** Port to listen on; 0 or omitted lets the OS choose. */
  port?: number;
}

export function createService(opts: ServiceOptions): FastifyInstance {
  const token = fs.readFileSync(opts.tokenPath, 'utf8').trim();
  const app = Fastify();

  app.addHook('onRequest', async (req, reply) => {
    if (!bearerMatches(req.headers.authorization, token)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    // Read from the listening server so that listening on port 0 works.
    const addr = app.server.address();
    const port = addr !== null && typeof addr === 'object' ? addr.port : -1;
    if (!isAllowedHost(req.headers.host, port)) {
      return reply.code(403).send({ error: 'forbidden host' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null') {
      return reply.code(403).send({ error: 'forbidden origin' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));
  return app;
}

export async function start(opts: ServiceOptions): Promise<{
  /** The address the socket actually bound, as reported by the OS. */
  address: string;
  port: number;
  url: string;
  close(): Promise<void>;
}> {
  const app = createService(opts);
  await app.listen({ host: opts.bindHost, port: opts.port ?? 0 });
  const addr = app.server.address();
  if (addr === null || typeof addr !== 'object') throw new Error('service is not listening on a TCP port');
  return {
    address: addr.address,
    port: addr.port,
    url: `http://${opts.bindHost}:${addr.port}`,
    close: () => app.close(),
  };
}
