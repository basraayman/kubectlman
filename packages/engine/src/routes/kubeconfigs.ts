/** Which clusters there are, from which files, and which programs may sign in to them. */

import type { FastifyReply } from 'fastify';
import { grantConsent, resolveGrantRequest, type PluginStatus } from '../grants.js';
import { isRecord } from '../json.js';
import { displayNames, type TargetsReport } from '../kubeconfig.js';
import type { Added } from '../kubeconfigs.js';
import type { Shared } from './shared.js';

/** What the page calls each cluster. The ids are for the app itself. */
const namesIn = ({ targets, files }: Pick<TargetsReport, 'targets' | 'files'>): Record<string, string> =>
  displayNames(targets.map(({ id, context }) => ({ id, context, ...(files?.[id] !== undefined && { file: files[id] }) })));

const answerAdded = (reply: FastifyReply, got: Added | { cancelled: true }): FastifyReply => ('refused' in got
  ? reply.code(400).send({ error: 'bad-kubeconfig', reason: got.refused }) : reply.code(200).send(got));

const fileIn = (body: unknown): string | undefined => (isRecord(body) && typeof body.file === 'string' ? body.file : undefined);

export function kubeconfigRoutes({ app, opts }: Shared): void {
  /**
   * What the kubeconfig offers: context names, namespaces and server URLs, and NOTHING a
   * credential could be reconstructed from — no `users` block, no exec command, no args, no env.
   *
   * `credentialPlugins` is projected OUT here rather than passed through. `readTargets` now
   * reports the exec command each context needs, because consent cannot be asked for without it,
   * but the target tree is not where that belongs: it is read on every page load and by anything
   * listing targets, and it had the property that no part of the `users` block reached it. That
   * property is kept, and the one field consent needs is served by `GET /v1/plugins` instead,
   * which exists for that purpose and says what granting means.
   */
  app.get('/v1/targets', async (_req, reply) => {
    const view = opts.view;
    if (view === undefined) return reply.code(503).send({ error: 'views-not-configured' });
    const { credentialPlugins: _omitted, ...rest } = await view.targets();
    return reply.code(200).send({ ...rest, names: namesIn(rest) });
  });

  /** What granting a sign-in program means, about the clusters by those names. */
  const consentTo = async (statuses: readonly PluginStatus[]): Promise<string[][]> => {
    const names = opts.view === undefined ? {} : namesIn(await opts.view.targets());
    return statuses.map((p) => grantConsent({ ...p, contexts: p.contexts.map((id) => names[id] ?? id) }));
  };

  /** The kubeconfig files: which are read, and adding one or taking it out. Paths only, never what is in them. */
  app.get('/v1/kubeconfigs', async (_req, reply) => (opts.kubeconfigs === undefined
    ? reply.code(503).send({ error: 'kubeconfigs-not-configured' })
    : reply.code(200).send(await opts.kubeconfigs.list())));

  app.post('/v1/kubeconfigs', async (req, reply) => {
    if (opts.kubeconfigs === undefined) return reply.code(503).send({ error: 'kubeconfigs-not-configured' });
    const file = fileIn(req.body);
    if (file === undefined) return reply.code(400).send({ error: 'bad-request', reason: 'file must be a string' });
    return answerAdded(reply, await opts.kubeconfigs.add(file));
  });

  app.post('/v1/kubeconfigs/remove', async (req, reply) => {
    if (opts.kubeconfigs === undefined) return reply.code(503).send({ error: 'kubeconfigs-not-configured' });
    const file = fileIn(req.body);
    if (file === undefined) return reply.code(400).send({ error: 'bad-request', reason: 'file must be a string' });
    return await opts.kubeconfigs.remove(file)
      ? reply.code(200).send({ removed: file })
      : reply.code(404).send({ error: 'unknown-kubeconfig', reason: 'that file is not one you added' });
  });

  /** Opens the system's own dialog, so it answers when somebody has chosen, or has not. */
  app.post('/v1/kubeconfigs/choose', async (_req, reply) => {
    const choose = opts.kubeconfigs?.choose;
    if (choose === undefined) return reply.code(503).send({ error: 'no-dialog', reason: 'only the desktop app can open a dialog' });
    return answerAdded(reply, await choose());
  });

  /**
   * The credential plugins this kubeconfig needs, what each one resolves to, whether it is
   * granted, and -- for each -- exactly what granting it would mean. This is the one route that
   * serves a field from the kubeconfig's `users` block, and it exists because consent cannot be
   * asked for without naming the binary being consented to.
   */
  app.get('/v1/plugins', async (_req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const report = await plugins.report();
    const consent = await consentTo(report.plugins);
    return reply.code(200).send({
      ...report,
      // The policy a target with no granted plugin gets, named so a client never has to infer it.
      policy: 'DenyAll',
      plugins: report.plugins.map((p, i) => ({ ...p, consent: consent[i] })),
    });
  });

  /**
   * Grant one credential plugin. The body names it as the report showed it; the absolute path
   * written into the allowlist is derived here from the kubeconfig and this app's own PATH.
   *
   * There is no confirmation step on the wire. The bearer token IS the authorisation -- it is the
   * same token an approval is keyed by -- and a dialog in the engine could not tell a person from
   * a script anyway. Asking a human is the client's job: see `kubectlman plugins grant`, which
   * refuses without a terminal unless --yes is given.
   */
  app.post('/v1/plugins/grant', async (req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const raw = req.body;
    const command = isRecord(raw) ? raw.command : undefined;
    if (typeof command !== 'string' || command === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'command must be a non-empty string' });
    }
    const report = await plugins.report();
    const wanted = resolveGrantRequest(command, report);
    if ('refused' in wanted) {
      return reply.code(wanted.refused === 'unknown' ? 404 : 409).send({
        error: wanted.refused === 'unknown' ? 'unknown-plugin' : 'unresolvable-plugin',
        reason: wanted.refused === 'unknown'
          ? 'no context in your kubeconfig needs that credential plugin, so there is nothing to grant'
          : 'that command could not be resolved to a file on this machine, so there is nothing to grant',
      });
    }
    await plugins.grant(wanted.command);
    return reply.code(200).send({ granted: wanted.command, consent: (await consentTo([wanted.status]))[0] });
  });

  /** Revoke one grant, by the absolute path it was granted as. */
  app.post('/v1/plugins/revoke', async (req, reply) => {
    const plugins = opts.plugins;
    if (plugins === undefined) return reply.code(503).send({ error: 'plugins-not-configured' });
    const raw = req.body;
    const command = isRecord(raw) ? raw.command : undefined;
    if (typeof command !== 'string' || command === '') {
      return reply.code(400).send({ error: 'bad-request', reason: 'command must be a non-empty string' });
    }
    // Unlike granting, this takes the caller's string as given: a grant whose context has left the
    // kubeconfig must still be revocable, and removing something is the safe direction.
    return reply.code(200).send({ revoked: await plugins.revoke(command) });
  });
}
