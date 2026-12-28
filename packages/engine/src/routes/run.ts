/** Commands that finish: running one, stopping one, and what a Helm command would change. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { canWatch, editAsGet, outputShape, ParseError, type OutputShape } from '../command.js';
import { approvalToken } from '../gate.js';
import { helmShape, rehearsalOf } from '../helm.js';
import { documentsIn } from '../manifest.js';
import { isHelm, pipelineShape, pipelineText, weigh, type Pipeline } from '../pipeline.js';
import { compareManifests, hooksFor } from '../releasediff.js';
import { asked, forWhom } from '../resolve.js';
import { RefusedError, whatIsAsked, type Receipt } from '../run.js';
import { manifestWarning } from './manifest.js';
import { MANIFEST_BODY, type Shared } from './shared.js';

/** A receipt with what its stdout is, worked out from the argv rather than stored beside it. */
export function shaped<T extends { argv: string[]; pipe?: { name: string }[] }>(receipt: T): T & { shape?: OutputShape } {
  const names = receipt.pipe?.map((p) => p.name) ?? ['kubectl'];
  // The words are those of the first kubectl, and of Helm only when there is none.
  const first = names[0] !== 'helm' ? outputShape(receipt.argv) : names.includes('kubectl') ? undefined : helmShape(receipt.argv);
  const shape = receipt.pipe === undefined ? first : pipelineShape({ steps: receipt.pipe }, first);
  if (shape === undefined) return receipt;
  const watch = shape.format === 'table' && receipt.pipe === undefined && canWatch(receipt.argv);
  return { ...receipt, shape: { ...shape, ...(watch && { watch }) } };
}

export function runRoutes({ app, opts, token, runs, discovery, log }: Shared): void {
  const { hold, remember, requestOf, resolveRun, running } = runs;
  const { invalidateCapabilities } = discovery;

  /** @param instead what runs in place of what was typed: see `editAsGet`. */
  const runRoute = (instead?: typeof editAsGet) => async (req: FastifyRequest, reply: FastifyReply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const resolved = await resolveRun(req.body, deps, reply, instead);
    if ('refused' in resolved) return resolved.refused;
    const { argv, target, origin, manifest, changes, pipe } = resolved.value;

    const held = hold(resolved.value.runId, reply);
    if (held === undefined) return reply;

    try {
      let receipt: Receipt;
      try {
        receipt = await log.run(deps, forWhom(origin), { ...await requestOf(deps, resolved.value), signal: held.stop.signal });
      } catch (e) {
        if (e instanceof RefusedError) {
          const warning = manifest === undefined ? undefined : manifestWarning(argv, manifest);
          return e.kind === 'confirmation-required'
            ? reply.code(409).send({
              error: e.kind, reason: e.reason, argv: [...e.argv], approve: [...e.approve], ...asked(target, argv, pipe, manifest), ...(warning && { warning }),
            })
            : reply.code(403).send({ error: e.kind, reason: e.reason });
        }
        throw e;
      }
      /*
       * A command the gate did not classify as a plain read may have changed what this cluster
       * serves or what this user may do -- a CRD applied, a RoleBinding bound, an APIService
       * registered. The cached capability snapshot for this target is dropped rather than reasoned
       * about: working out which writes can alter a catalogue would be a second model of what
       * commands do, and the only cost of being coarse is one more discovery pass.
       *
       * `changes` is the gate's answer about the same frozen words. It decides nothing here:
       * invalidation only ever DROPS an answer, so this cannot widen what runs or what is shown.
       */
      if (changes) invalidateCapabilities(target.id);

      const checks = resolved.value.check?.(receipt);
      // The run has happened; failing to remember it must not hide its result.
      await remember(receipt, origin, checks?.tests);
      const [read] = instead !== undefined && receipt.exitCode === 0 ? documentsIn(receipt.display.stdout) : [];
      return reply.code(200).send({
        ...shaped(receipt), ...checks,
        ...(read !== undefined && { editing: { kind: read.kind, name: read.name, namespace: read.namespace } }),
      });
    } finally {
      // Last, once the run is in history: closing the service waits for this.
      held.over();
    }
  };

  /**
   * Run a command. The order here is the whole point: interpolate, then freeze, then classify —
   * so a `{{variable}}` that resolves to `delete` is refused as an interpolation, before
   * anything can be approved, and never reaches a confirmation dialog as a read.
   *
   *   403 the command is refused: the gate rejected it, a variable landed in a verb or flag
   *       name, or the binary no longer matches the digest it was installed with
   *   409 a human must confirm. The reply carries what the approval has to be about (`approve`: the
   *       cluster, what is fed to the command, and its frozen words), because it is an HMAC over
   *       exactly that — computed by the holder of the launch token, which is whoever can read the
   *       token file. The token is never echoed back.
   *   400 the body is not a kubectl command, or names no target when several exist
   *   404 the named target is not one the kubeconfig offers
   *   503 the service was started without the ability to run anything
   */
  app.post('/v1/run', MANIFEST_BODY, runRoute());

  /** `kubectl edit`, up to the editor. The page has one, and sends the text to `manifest/replace`. */
  app.post('/v1/edit', runRoute(editAsGet));

  /**
   * What a Helm command would change: the manifest of the release now, and the one it would have.
   * Nothing is changed and no Secret is shown, so there is no question before it.
   */
  app.post('/v1/helm/preview', async (req, reply) => {
    const deps = opts.run;
    if (deps === undefined) return reply.code(503).send({ error: 'runs-not-configured' });
    const resolved = await resolveRun(req.body, deps, reply);
    if ('refused' in resolved) return resolved.refused;
    const { pipe } = resolved.value;
    const [step] = pipe?.steps ?? [];
    const bad = (reason: string) => reply.code(400).send({ error: 'bad-command', reason });
    if (step === undefined || !isHelm(step) || pipe!.steps.length > 1 || pipe!.output !== undefined) return bad('only for a Helm command by itself');
    const verdict = weigh(pipe!, { plugins: [] });
    if (verdict.decision === 'reject') return reply.code(403).send({ error: 'rejected', reason: verdict.reason });
    let plan: ReturnType<typeof rehearsalOf>;
    try {
      plan = rehearsalOf(step.argv);
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      return bad(e.message);
    }
    const base = await requestOf(deps, resolved.value);
    const run = async (argv: string[] | undefined, fed: boolean): Promise<Receipt | undefined> => {
      if (argv === undefined) return undefined;
      const line: Pipeline = { ...(fed && pipe!.input !== undefined && { input: pipe!.input }), steps: [{ name: 'helm', argv }] };
      const { stdin, ...rest } = base;
      const one = { ...rest, ...(fed && stdin !== undefined && { stdin }), argv, pipe: line, command: pipelineText(line) };
      return log.run(deps, 'app', { ...one, approval: approvalToken(whatIsAsked(one), token) });
    };
    const [now, next, rehearsed, hooks] = await Promise.all([run(plan.now, false), run(plan.next, false), run(plan.rehearsed, true), run(plan.hooks, false)]);
    // A release that is not there has nothing now, which `helm upgrade --install` is for.
    const isNew = now !== undefined && rehearsed !== undefined && /not found/.test(now.display.stderr);
    const failed = [rehearsed, next, now, hooks].find((r) => r !== undefined && r.exitCode !== 0 && !(r === now && isNew));
    if (failed !== undefined) {
      const said = failed.display.stderr.trim().replace(/^Error: /m, '');
      return reply.code(400).send({ error: 'preview-failed', reason: said === '' ? 'Helm gave no reason' : said });
    }
    let made: { manifest?: string; hooks?: { manifest?: string }[] | null } | undefined;
    try {
      // Above it, Helm says where it got the chart when that was a registry.
      const said = rehearsed?.display.stdout ?? '';
      made = rehearsed && JSON.parse(said.slice(said.search(/^\{/m))) as typeof made;
    } catch {
      return reply.code(400).send({ error: 'preview-failed', reason: 'there is too much of it to show' });
    }
    const after = made?.manifest ?? next?.display.stdout ?? '';
    const starts = made ? (step.argv.includes('--no-hooks') ? [] : made.hooks ?? []).map((h) => h.manifest ?? '').join('\n---\n') : hooks?.display.stdout ?? '';
    const { before, after: then, objects } = compareManifests(isNew ? '' : now?.display.stdout ?? '', after);
    return reply.code(200).send({ before, after: then, objects: [...objects, ...hooksFor(plan.name, starts)] });
  });

  /**
   * Stop one run. The run's own request answers with the receipt, `cancelled` and all; this only
   * says the signal was delivered. 404 once it has ended, which a caller that was a moment too
   * late should read as "it finished". For a stream, that is as soon as it has started: from there
   * it has a stop of its own.
   */
  app.post('/v1/run/:id/cancel', async (req, reply) => {
    const held = running.get((req.params as { id: string }).id);
    if (held === undefined) return reply.code(404).send({ error: 'not-found', reason: 'no run with that id is in flight' });
    held.stop.abort();
    await held.done;
    return reply.code(200).send({ stopped: true });
  });
}
