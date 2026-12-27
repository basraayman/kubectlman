/**
 * The service on this computer that the page, the app, the CLI and an assistant talk to: who gets in,
 * and how it ends. What it answers is in `routes`, a file per subject.
 */

import fs from 'node:fs';
import os from 'node:os';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { bearerMatches, isAllowedHost, isAllowedOrigin } from './auth.js';
import { createDiscovery } from './discovery.js';
import { createLog } from './log.js';
import type { ServiceOptions } from './options.js';
import { clusterRoutes } from './routes/clusters.js';
import { commandRoutes } from './routes/commands.js';
import { eventRoutes } from './routes/events.js';
import { historyRoutes } from './routes/history.js';
import { ingestRoutes } from './routes/ingest.js';
import { kubeconfigRoutes } from './routes/kubeconfigs.js';
import { manifestRoutes } from './routes/manifest.js';
import { mapRoutes } from './routes/map.js';
import { PAGE_HEADERS, pageFile, pageRoutes } from './routes/page.js';
import { prefsRoutes } from './routes/prefs.js';
import { rowRoutes } from './routes/rows.js';
import { runRoutes } from './routes/run.js';
import { streamRoutes } from './routes/streams.js';
import { versionRoutes } from './routes/versions.js';
import { workspaceRoutes } from './routes/workspace.js';
import type { Shared } from './routes/shared.js';
import { createRuns } from './resolve.js';
import { createSignIns } from './signin.js';
import { createStreamRegistry } from './stream.js';

export function createService(opts: ServiceOptions): FastifyInstance {
  const token = fs.readFileSync(opts.tokenPath, 'utf8').trim();
  /*
   * `forceCloseConnections: true`, because the default does not close this service.
   *
   * Measured on fastify 5.12.9: with the default (`'idle'`), ONE request that the client aborted
   * while it was in flight makes `close()` hang forever -- an ordinary slow route, no streaming
   * anywhere. `server.closeIdleConnections()` does not reach the socket, and `close()` waits for a
   * connection that is already destroyed. A browser reload abandons whatever the page had in
   * flight, so this is not a rare state.
   *
   * What that cost us: `main.ts` turns SIGTERM into `svc.close().then(() => process.exit(0))`, and
   * Electron's `before-quit` SIGTERMs the engine -- so closing the window could leave the engine
   * running, holding cluster access, with nothing in the UI to see it or stop it. With streaming
   * it is worse, because a stream IS an in-flight request.
   *
   * The cost of `true` is that a request still in flight when the service is told to stop is cut
   * off. That is the right trade for a shutdown: the alternative is not shutting down. Long-lived
   * responses are ended properly first, by the `preClose` hook below, which runs before this.
   */
  const app = Fastify({ forceCloseConnections: true });

  // Read from the listening server so that listening on port 0 works.
  const boundPort = (): number => {
    const addr = app.server.address();
    return addr !== null && typeof addr === 'object' ? addr.port : -1;
  };

  /**
   * The path of an origin-form request target, with the query and any fragment dropped. Not
   * decoded: this is only ever compared against a literal, and decoding would make `/%2F` equal.
   */
  const pathOf = (url: string | undefined): string => (url ?? '').split(/[?#]/)[0]!;

  app.addHook('onRequest', async (req, reply) => {
    // Without this a browser keeps what it gets: some answers on its disk, and a 410 for good.
    reply.header('cache-control', 'no-store');
    if (!bearerMatches(req.headers.authorization, token)) {
      /**
       * The ONE response in this service that a request without the bearer is answered with in
       * something other than JSON — and it is still a 401, and it is still not the page.
       *
       * A browser cannot put a header on a top-level navigation, and the fragment that carries
       * the token is by definition never sent to a server; so the first `GET /` of a launch
       * always arrives with no bearer. The body here is the authentication challenge: it holds
       * no markup of the app, no cluster name, no binary, nothing but the few lines that read
       * `#token=` out of the address bar and ask for `/` again with `Authorization: Bearer`.
       * The app itself — its markup, its CSS, its JS — is served only to that second request.
       *
       * Host is checked before the HTML body is chosen (the status would be 401 either way), so
       * a rebound name gets the same JSON as every other unauthenticated request.
       *
       * The PATH is compared, not the whole request target. `req.url` carries the query string,
       * so an exact match on `/` answered `/?r=2#token=…` — the shape of a bookmarked or reloaded
       * launch URL — with the JSON 401 and no way to go on, which is a first-run dead end for
       * anyone who keeps the link. Only `/` itself gets the challenge; `/anything` does not.
       */
      if (req.method === 'GET' && pathOf(req.url) === '/' && isAllowedHost(req.headers.host, boundPort())) {
        return reply.code(401).headers(PAGE_HEADERS).type('text/html; charset=utf-8')
          .send(pageFile('bootstrap.html'));
      }
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!isAllowedHost(req.headers.host, boundPort())) {
      return reply.code(403).send({ error: 'forbidden host' });
    }
    if (!isAllowedOrigin(req.headers.origin, boundPort())) {
      return reply.code(403).send({ error: 'forbidden origin' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  const log = createLog({ about: opts.app && `kubectlman ${opts.app.version} on ${process.platform} ${process.arch}, ${os.release()}` });
  app.addHook('onError', async (req, _reply, e) => log.trouble(`${req.method} ${pathOf(req.url)}`, e));
  /** Who is signing in to a cluster right now, with the program its kubeconfig names. */
  const signIns = createSignIns();
  const discovery = createDiscovery(token, signIns, log);
  const runs = createRuns(opts, token, discovery, log);
  const shared: Shared = {
    app, opts, token, discovery, runs, log, signIns, streams: createStreamRegistry(), listeners: new Set<FastifyReply>(),
  };
  for (const routes of [
    pageRoutes, kubeconfigRoutes, versionRoutes, prefsRoutes, clusterRoutes, manifestRoutes, ingestRoutes,
    rowRoutes, mapRoutes,
    commandRoutes, runRoutes, streamRoutes, eventRoutes, historyRoutes, workspaceRoutes,
  ]) routes(shared);

  /**
   * Nothing this service started outlives it. `close()` is what the desktop app's `before-quit`
   * reaches (it SIGTERMs the engine, and `main.ts` turns that into this), what Ctrl-C reaches, and
   * what every test reaches -- so this one hook covers the window closing, the terminal closing
   * and the process being asked to stop. Each stream's own `stop` ends its kubectl and its layer A
   * before this resolves.
   */
  app.addHook('preClose', async () => {
    for (const held of runs.running.values()) held.stop.abort();
    for (const reply of shared.listeners) reply.raw.end();
    await signIns.stopAll();
    await Promise.all([shared.streams.stopAll('service-stopped'), ...[...runs.running.values()].map((held) => held.done)]);
  });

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
