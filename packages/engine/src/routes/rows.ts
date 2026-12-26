/** What the page asks about the rows of a table: why one isn't ready, and what is behind it. */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { behind, localPort, selectorOf } from '../behind.js';
import { findType } from '../capabilities.js';
import { isRecord } from '../json.js';
import { redactText } from '../trace.js';
import { hasPods, why, type KubeEvent, type KubeObject, type Why } from '../why.js';
import { keyOf, known, objectsIn, readObjectRefs, readObjects, type ObjectRef, type Place, type Ref } from './objects.js';
import type { Shared } from './shared.js';

/** How many programs this has running at a time. Each asks a cluster that somebody else uses as well. */
const AT_ONCE = 4;

/** Does the rest when one of these is done, in the order they came in. */
function inTurn(places: number) {
  const waiting: (() => void)[] = [];
  let free = places;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free === 0) await new Promise<void>((go) => { waiting.push(go); });
    else free -= 1;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free += 1; else next();
    }
  };
}

export function rowRoutes({ app, opts, discovery, signIns }: Shared): void {
  const { catalogueFor, discoveryRead, openReusableSession } = discovery;

  /** The objects that are asked about and what to ask with, or undefined with the answer already sent. */
  async function asked(req: FastifyRequest, reply: FastifyReply, objects: unknown) {
    const deps = opts.run;
    if (deps === undefined) return void reply.code(503).send({ error: 'runs-not-configured' });
    const { id } = req.params as { id: string };
    const target = (await deps.targets()).find((t) => t.id === id);
    if (target === undefined) return void reply.code(404).send({ error: 'unknown-target', reason: 'no target with that id' });
    const refs = readObjectRefs(objects, target.namespace);
    if ('error' in refs) return void reply.code(400).send({ error: 'bad-request', reason: refs.error });
    const { binary, unmet, reason } = await deps.binaryFor(target);
    if (binary === undefined) return void reply.code(503).send({ error: 'no-kubectl', unmet, reason });
    return { deps, target, binary, refs: refs.value };
  }

  /**
   * What each of these objects waits for, or what is wrong with it: `{ state, words }`, or null for
   * one there is nothing to say about. In the order they were asked in.
   *
   * It reads the objects again, because a table has none of what this is about, and the events of
   * their namespace. What could not be read is in the Log like any other command: a table is no
   * worse off without these words, so that is no reason for this to fail.
   *
   *   400 the object list is not one
   *   404 no target with that id
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/targets/:id/why', async (req, reply) => {
    const about = await asked(req, reply, isRecord(req.body) ? req.body.objects : undefined);
    if (about === undefined) return reply;
    const { deps, target, binary } = about;
    const catalogue = await catalogueFor(deps, target, binary);
    const places = new Map<string, Ref[]>();
    const keys = about.refs.map(({ resource, name, namespace }) => {
      const type = findType(catalogue, resource);
      // A Secret takes an approval to read, which this has none of. Nor does one get stuck.
      if (type === undefined || type.name === 'secrets') return undefined;
      const scope = type.namespaced ? namespace : '';
      places.set(scope, [...places.get(scope) ?? [], { type, name }]);
      return `${scope}/${known(type.group, type.kind, name)}`;
    });
    const said = new Map<string, Why | undefined>();
    if (places.size > 0) {
      const opened = await openReusableSession(deps, target, binary, 'quiet');
      const turn = inTurn(AT_ONCE);
      const read: typeof discoveryRead = (...args) => turn(() => discoveryRead(...args));
      try {
        // Nobody signed in, and this is not worth a question.
        if (opened.session.signInFailure() === undefined) {
          await Promise.all([...places].map(([scope, refs]) => explain({ deps, read, opened, scope, notes: [], mayBeGone: true }, refs, said)));
        }
      } finally {
        await opened.session.stop();
      }
    }
    return reply.code(200).send({ why: keys.map((key) => (key !== undefined && said.get(key)) || null) });
  });

  /**
   * What is behind the object in the body: see `behind`. Each port comes with one on this computer that it
   * can be forwarded from. Somebody clicked for this, so it may ask them to sign in.
   *
   *   400 that is not an object
   *   404 no target with that id, or the object could not be read, with why
   *   503 runs are not configured, or there is no kubectl to ask with
   */
  app.post('/v1/targets/:id/behind', async (req, reply) => {
    const about = await asked(req, reply, [req.body]);
    if (about === undefined) return reply;
    const { deps, target, binary, refs: [{ resource, name, namespace }] } = about as typeof about & { refs: [ObjectRef] };
    signIns.wanted(target.id);
    const type = findType(await catalogueFor(deps, target, binary), resource);
    // Nothing is behind a Secret, and reading one takes a yes.
    if (type === undefined || type.name === 'secrets') return reply.code(404).send({ error: 'not-read', reason: `this cluster has no ${resource} to look behind` });
    const notes: string[] = [];
    const opened = await openReusableSession(deps, target, binary);
    try {
      const [object] = await readObjects({ deps, read: discoveryRead, opened, scope: type.namespaced ? namespace : '', notes }, [{ type, name }]);
      if (object === undefined) return reply.code(404).send({ error: 'not-read', reason: notes.join('\n') });
      const { ports, ...rest } = behind(object as KubeObject);
      const taken = new Set<number>();
      const forwards: { port: number; local: number }[] = [];
      for (const port of ports) {
        const local = await localPort(port, taken);
        taken.add(local);
        forwards.push({ port, local });
      }
      return reply.code(200).send({ ...rest, ports: forwards });
    } finally {
      await opened.session.stop();
    }
  });

  async function explain(place: Place, refs: readonly Ref[], said: Map<string, Why | undefined>): Promise<void> {
    const [objects, events] = await Promise.all([readObjects(place, refs), eventsIn(place)]);
    await Promise.all(objects.map(async (live) => {
      const object = live as KubeObject;
      const answer = why(object, { events, pods: await podsOf(place, object) }, Date.now());
      // A program writes what it wants when it stops, and some of that is in here. The option is for
      // what a cluster says, such as a taint: without it, everything after the first `{` goes as well.
      said.set(`${place.scope}/${keyOf(live)}`, answer && { ...answer, words: redactText(answer.words, { secretContext: false, headerValue: true }).text });
    }));
  }

  /** `get … -o json` in this place. Undefined when that is more than the app reads at once. */
  async function list<T>({ deps, read, opened, scope }: Place, words: readonly string[]): Promise<T[] | undefined> {
    const argv = ['get', words[0]!, '-n', scope, ...words.slice(1), '-o', 'json'];
    const got = await read(deps, opened.base, opened.session, argv, `kubectl ${argv.join(' ')}`);
    return got.tooMuch === true ? undefined : (objectsIn(got.stdout ?? '') ?? []) as T[];
  }

  const eventsIn = async (place: Place): Promise<KubeEvent[]> => (place.scope === '' ? []
    : await list(place, ['events']) ?? await list(place, ['events', '--field-selector=type=Warning']) ?? []);

  /** The pods of a Deployment and the like, which know more about it than it does itself. */
  async function podsOf(place: Place, object: KubeObject): Promise<KubeObject[]> {
    const selector = hasPods(object) ? selectorOf(object) : '';
    return selector === '' ? [] : await list(place, ['pods', `--selector=${selector}`]) ?? [];
  }
}
