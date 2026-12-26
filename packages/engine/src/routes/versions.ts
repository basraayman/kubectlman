/** Which kubectl, which Helm and which version of this app: what is here, and getting another. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Binary } from '../binaries.js';
import { isRecord } from '../json.js';
import type { HelmDeps } from '../options.js';
import { provenanceOf } from '../run.js';
import type { Shared } from './shared.js';

const helmAnswer = (b: Binary | undefined) => ({ installed: b === undefined ? null : { version: b.version, path: b.path, signature: b.signature } });

export function versionRoutes({ app, opts }: Shared): void {
  /** Which kubectl binaries were found, with the version each one reported. */
  app.get('/v1/binaries', async (_req, reply) => {
    const view = opts.view;
    if (view === undefined) return reply.code(503).send({ error: 'views-not-configured' });
    return reply.code(200).send(await view.binaries());
  });

  /**
   * What this app will offer to install, and — stated in the same answer — **exactly what it
   * verifies**, because this is the route a client builds an install button from.
   *
   * `verification` is not decoration. Signature verification is blocked upstream (see
   * `sigstore-limitation.test.ts`), so an installed binary is checked against a checksum served
   * from the same origin as the binary: that detects corruption and truncation, and does not
   * detect a compromised origin. A UI that renders this verbatim cannot accidentally claim more.
   */
  app.get('/v1/releases', async (_req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    try {
      return reply.code(200).send({
        ...(await binaries.releases()),
        verification: {
          digest: 'sha256 published beside the binary on dl.k8s.io',
          signature: 'unavailable',
          summary:
            'Downloads are checked against the SHA-256 published beside them. That checksum comes'
            + ' from the same origin as the binary, so it detects a corrupted or truncated'
            + ' download and does not detect a compromised origin. Signature verification is not'
            + ' performed: Kubernetes publishes detached cosign artifacts with no Rekor bundle,'
            + ' which the sigstore library cannot verify safely.',
        },
      });
    } catch (e) {
      // A network failure is not a server fault; say which host could not be reached, not a stack.
      return reply.code(502).send({ error: 'release-list-unavailable', reason: (e as Error).message });
    }
  });

  app.get('/v1/version', async (_req, reply) => (opts.app === undefined
    ? reply.code(503).send({ error: 'version-not-configured' })
    : reply.code(200).send({ version: opts.app.version })));

  /** A POST because it leaves the machine: nothing that only reads the service sets it off. */
  app.post('/v1/update', async (_req, reply) => {
    if (opts.app === undefined) return reply.code(503).send({ error: 'version-not-configured' });
    try {
      return reply.code(200).send(await opts.app.check());
    } catch (e) {
      return reply.code(502).send({ error: 'update-check-failed', reason: (e as Error).message });
    }
  });

  app.get('/v1/update', async (_req, reply) => (opts.app === undefined
    ? reply.code(503).send({ error: 'version-not-configured' })
    : reply.code(200).send(opts.app.status())));

  /*
   * Neither takes anything from the request: what is downloaded is what the last check found, and
   * what is opened is that same file. So no caller can name an address, a version or a path here.
   */
  app.post('/v1/update/download', async (_req, reply) => {
    if (opts.app === undefined) return reply.code(503).send({ error: 'version-not-configured' });
    try {
      opts.app.download();
    } catch (e) {
      return reply.code(409).send({ error: 'nothing-to-download', reason: (e as Error).message });
    }
    return reply.code(202).send(opts.app.status());
  });

  app.post('/v1/update/open', async (_req, reply) => {
    if (opts.app === undefined) return reply.code(503).send({ error: 'version-not-configured' });
    try {
      await opts.app.open();
    } catch (e) {
      return reply.code(409).send({ error: 'update-not-opened', reason: (e as Error).message });
    }
    return reply.code(200).send(opts.app.status());
  });

  /**
   * Install one kubectl release. **The only route in this service that writes an executable to
   * disk**, so it is explicit by construction: a POST
   * naming a version, never a side effect of listing or selecting.
   *
   * `latest` resolves to the `stable.txt` channel and the resolved version is echoed back, so a
   * client never has to guess what it got. It is NOT `latest.txt`, which tracks pre-releases —
   * measured at `v1.39.0-alpha.0`, which `installRelease`'s own allowlist would then refuse.
   *
   * A failure installs nothing: `installRelease` stages into a private temp directory inside the
   * cache and atomically renames, and removes the staging directory on every path out.
   */
  app.post('/v1/binaries/install', async (req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    const raw = req.body;
    const asked = isRecord(raw) ? raw.version : undefined;
    if (typeof asked !== 'string' || asked === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'version must be a non-empty string' });
    }
    let version = asked;
    if (asked === 'latest' || asked === 'stable') {
      try {
        version = (await binaries.releases()).stable;
      } catch (e) {
        return reply.code(502).send({ error: 'release-list-unavailable', reason: (e as Error).message });
      }
    }
    if (!/^v\d+\.\d+\.\d+$/.test(version)) {
      return reply.code(400).send({
        error: 'bad-version',
        reason: `'${asked}' is not a kubectl release version: give vMAJOR.MINOR.PATCH, or 'latest'`,
      });
    }
    let binary: Binary;
    try {
      binary = await binaries.install(version);
    } catch (e) {
      // 502, not 500: what failed is the download or its verification, not this service.
      return reply.code(502).send({ error: 'install-failed', version, reason: (e as Error).message });
    }
    // The same words the receipt will use for this binary, from the same function. See
    // `provenanceOf`: one answer to "what is known about these bytes", not two.
    return reply.code(200).send({ installed: binary, requested: asked, provenance: provenanceOf(binary) });
  });

  /**
   * Remove one installed release. Takes the version, never a path: the cache directory is this
   * service's own and a caller has no business naming a file inside it.
   */
  app.post('/v1/binaries/remove', async (req, reply) => {
    const binaries = opts.binaries;
    if (binaries === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    const raw = req.body;
    const version = isRecord(raw) ? raw.version : undefined;
    if (typeof version !== 'string' || !/^v\d+\.\d+\.\d+$/.test(version)) {
      return reply.code(400).send({ error: 'bad-version', reason: 'version must be vMAJOR.MINOR.PATCH' });
    }
    try {
      return reply.code(200).send({ removed: await binaries.remove(version), version });
    } catch (e) {
      return reply.code(409).send({ error: 'remove-failed', version, reason: (e as Error).message });
    }
  });

  const helmRoute = (act: (helm: HelmDeps) => Promise<Binary | undefined>) => async (_req: FastifyRequest, reply: FastifyReply) => {
    if (opts.helm === undefined) return reply.code(503).send({ error: 'downloads-not-configured' });
    try {
      return await reply.code(200).send(helmAnswer(await act(opts.helm)));
    } catch (e) {
      return reply.code(502).send({ error: 'install-failed', reason: (e as Error).message });
    }
  };

  /** Which Helm is here. It says nothing about a newer one, because it goes nowhere to look. */
  app.get('/v1/helm', helmRoute((helm) => helm.installed()));

  /** Download the newest, whether or not there is one already. */
  app.post('/v1/helm/install', helmRoute((helm) => helm.install()));

  app.post('/v1/helm/remove', helmRoute(async (helm) => { await helm.remove(); return undefined; }));
}
