/** The command bar: what it offers, and a command as fields and as text. Nothing here runs one. */

import {
  findVariables, freeze, locateCommandName, locateVerb, namespaceOf, parseCommand, ParseError, readsManifest, renderCommand,
  runsUntilStopped, splitLine, stillNeeds, streamsOutput, withKubectl, wordsIn, type Flag, type NamespaceScope, type Parsed,
  type Structured,
} from '../command.js';
import { commandList } from '../commands.js';
import { asksForTerminal } from '../gate.js';
import { classifyHelm, HELM_COMMANDS, helmNamespace, helmNeeds, readHelm, readsValues } from '../helm.js';
import { isRecord, isString } from '../json.js';
import { pathAt, pieceOf } from '../jsonpath.js';
import { TEST_KINDS } from '../tests.js';
import { MANIFEST_BODY, type Shared } from './shared.js';

/** What the page is told about one command text. Everything here comes from `command.ts`. */
type CommandView = {
  /** The text analysed: echoed for `text`, the canonical rendering for `structured`. */
  text: string;
  parsed: Parsed;
  /** `{{names}}` the text still contains, in order. */
  variables: string[];
  /** The frozen argv (`kubectl` dropped), or null with `freezeError` when the text is not one. */
  argv: string[] | null;
  freezeError?: string;
  /** Where `locateVerb` puts the verb: the word a reader of the argv would call the verb. */
  verb:
    | { kind: 'verb'; index: number; word: string }
    | { kind: 'ambiguous'; candidates: string[] }
    | { kind: 'none' };
  /**
   * Where `locateCommandName` puts the word cobra actually dispatches on, which is not always the
   * one above — and the one the gate classifies. A page that showed only the first is a page that
   * can disagree with what runs.
   */
  dispatched: { kind: 'name'; index: number; word: string } | { kind: 'none' };
  /**
   * Whether this text's output arrives over time, so it runs at `POST /v1/stream` rather than at
   * `POST /v1/run`.
   *
   * Answered HERE so the page does not answer it: a page looking for an `-f` of its own would have
   * a second rule for what streams, and `-f` is a filename on one verb and a boolean on another.
   * `streamsOutput` is the one answer, and both routes read it.
   */
  streams: boolean;
  /** What comes after the fields: what has none, see `Parsed`, and the pipes and redirects behind the first kubectl. */
  rest?: string;
  /** Whether it reads a manifest from standard input, which has to come with it then. */
  manifest: boolean;
  /** The namespace it is about. Left out when a manifest says it, one object at a time. */
  namespace?: NamespaceScope;
  /** Whether somebody has to stop it. Such a command has no place in a collection that is run from top to bottom. */
  endless: boolean;
  /** Whether it wants a terminal with somebody at it, so the page has to bring one: see `asksForTerminal`. */
  terminal: boolean;
  /** What the command is still missing, in words, when that can be told: see `stillNeeds`. */
  needs?: string;
};

/** `as` is what somebody typed; it is read with `kubectl` in front and shown back as it was. */
function viewOf(as: string): CommandView {
  const text = withKubectl(as);
  let parsed = parseCommand(text);
  let pipes = '';
  let others: string[][] = [];
  let fed = false;
  /** The command, when that is one of Helm: `get values`. */
  let helm: string | undefined;
  let argv: string[] | null = null;
  let variables: string[] = [];
  let freezeError: string | undefined;
  try {
    const line = splitLine(text);
    if (line === undefined) argv = freeze(text);
    else {
      // The fields are about the first kubectl or helm. What comes after it stays on the line as it is.
      const ours = line.parts.map((p) => p.text).filter((t) => /^(?:kubectl|helm)(?:\s|$)/.test(t));
      if (ours.length === 0) throw new ParseError('there is no kubectl or helm in this line');
      const isHelmText = (t: string): boolean => t.startsWith('helm');
      if (isHelmText(ours[0]!)) {
        const typed = wordsIn(ours[0]!).slice(1);
        helm = readHelm(typed).name;
        argv = typed;
      } else argv = freeze(ours[0]!);
      others = ours.slice(1).filter((t) => !isHelmText(t)).map(freeze);
      const leads = ours[0] === line.parts[0]!.text;
      parsed = leads ? parseCommand(ours[0]!) : { kind: 'unstructured', reason: 'it does not start with kubectl' };
      if (leads) pipes = line.rest;
      fed = !leads || line.input !== undefined;
    }
    // Inside the same try as `freeze`: `findVariables` scans the text too, so unbalanced quoting
    // throws out of it as well. A half-typed quote is the normal state of a line being typed, and
    // it must answer "not a command line yet", not 500.
    variables = findVariables(text);
  } catch (e) {
    if (!(e instanceof ParseError)) throw e;
    freezeError = e.message;
  }
  const words = argv ?? [];
  const rest = [parsed.kind === 'structured' ? parsed.rest : undefined, pipes].filter(Boolean).join(' ');
  if (helm !== undefined) {
    const needs = helmNeeds(words);
    const word = `helm ${helm}`;
    return {
      text: as, parsed, variables, argv: words, verb: { kind: 'verb', index: 0, word }, dispatched: { kind: 'name', index: 0, word },
      streams: others.some(streamsOutput), manifest: !fed && readsValues(words), namespace: helmNamespace(words),
      endless: others.some(runsUntilStopped), terminal: false,
      ...(rest !== '' && { rest }), ...(needs !== undefined && { needs }),
    };
  }
  // The command NAME is resolved first and the verb position is then read with that command's own
  // flag arity, which is the arity kubectl parses these words with. This is the pattern the gate
  // uses (see `strandedPositional`), so the page agrees with the classifier rather than with a
  // simpler rule: `logs -f web-1` needs `-f` read as `logs`'s boolean, and
  // `--force events delete --all` needs it read as `delete`'s, because that is what runs.
  const name = locateCommandName(words);
  const located = name.kind === 'name' ? locateVerb(words, words[name.index]) : locateVerb(words);
  const needs = stillNeeds(words);
  const manifest = !fed && readsManifest(words);
  const namespace = namespaceOf(words);
  return {
    text: as,
    parsed,
    variables,
    argv,
    ...(freezeError !== undefined && { freezeError }),
    verb:
      located.kind === 'verb'
        ? { kind: 'verb', index: located.index, word: words[located.index]! }
        : located.kind === 'ambiguous'
          ? { kind: 'ambiguous', candidates: located.candidates.map((i) => words[i]!) }
          : { kind: 'none' },
    dispatched:
      name.kind === 'name'
        ? { kind: 'name', index: name.index, word: words[name.index]! }
        : { kind: 'none' },
    streams: [words, ...others].some(streamsOutput),
    manifest,
    ...(!(manifest && namespace.kind === 'unset') && { namespace }),
    endless: [words, ...others].some(runsUntilStopped),
    terminal: pipes === '' && !fed && asksForTerminal(words),
    ...(rest !== '' && { rest }),
    ...(needs !== undefined && { needs }),
  };
}

/** Validate a `Structured` arriving from a client. Field by field: nothing here may be assumed. */
function readStructured(raw: unknown): { value: Structured } | { error: string } {
  if (!isRecord(raw)) return { error: 'structured must be an object' };
  const { verb, kind, name, namespace, flags } = raw;
  if (!isString(verb)) return { error: 'structured.verb must be a string' };
  for (const [k, v] of [['kind', kind], ['name', name], ['namespace', namespace]] as const) {
    if (v !== undefined && !isString(v)) return { error: `structured.${k} must be a string` };
  }
  const list: Flag[] = [];
  if (flags !== undefined) {
    if (!Array.isArray(flags)) return { error: 'structured.flags must be an array' };
    for (const f of flags) {
      if (!isRecord(f) || !isString(f.name)) return { error: 'every flag needs a name' };
      if (f.value !== undefined && !isString(f.value)) return { error: 'a flag value must be a string' };
      if (typeof f.enabled !== 'boolean') return { error: 'every flag needs an enabled boolean' };
      list.push({ name: f.name, ...(f.value !== undefined && { value: f.value }), enabled: f.enabled });
    }
  }
  return {
    value: {
      verb,
      ...(kind !== undefined && { kind: kind as string }),
      ...(name !== undefined && { name: name as string }),
      ...(namespace !== undefined && { namespace: namespace as string }),
      flags: list,
    },
  };
}

/** What the bar offers before anything is known about a cluster. The same for everybody. */
const offered = [...commandList(), ...HELM_COMMANDS.map((c) => ({
  ...c, fields: c.takes !== undefined, manifest: false, asks: classifyHelm(wordsIn(c.example).slice(1)).decision === 'confirm',
}))];

export function commandRoutes({ app }: Shared): void {
  app.get('/v1/test-kinds', async (_req, reply) => reply.code(200).send(TEST_KINDS));

  /** What can be kept of an output for the next command: this piece of it, or the value at this place in it. */
  app.post('/v1/to-keep', MANIFEST_BODY, async (req, reply) => {
    const { text, offset } = isRecord(req.body) ? req.body : {};
    if (!isString(text) || (offset !== undefined && !Number.isInteger(offset))) {
      return reply.code(400).send({ error: 'bad-request', reason: 'the body must hold a text, and can hold a place in it' });
    }
    const it = offset === undefined ? pieceOf(text) : pathAt(text, offset as number);
    return 'why' in it ? reply.code(400).send({ error: 'not-to-keep', reason: it.why }) : reply.code(200).send(it);
  });

  app.get('/v1/commands', async (_req, reply) => reply.code(200).send({ commands: offered }));

  /**
   * Parse a command line into fields, or render fields into a command line — whichever the body
   * asks for, with the answer always describing the resulting TEXT. Pure: it reads no file, runs
   * nothing, and resolves no target.
   *
   * It exists because the two-way binding in the page must agree with what the engine will
   * actually execute, and the only way to guarantee that without a bundler is for the page to ask
   * the engine. A second parser in JavaScript would be a second answer to "what is the verb".
   */
  app.post('/v1/command', async (req, reply) => {
    const raw: unknown = req.body;
    if (!isRecord(raw)) return reply.code(400).send({ error: 'bad-request', reason: 'the body must be a JSON object' });
    if (raw.structured !== undefined) {
      const s = readStructured(raw.structured);
      if ('error' in s) return reply.code(400).send({ error: 'bad-request', reason: s.error });
      const rest = isString(raw.rest) ? raw.rest : '';
      let text: string;
      try {
        text = [renderCommand(s.value), rest].filter(Boolean).join(' ');
      } catch (e) {
        // renderCommand refuses a field that would not survive the round trip (empty, or starting
        // with a dash, or a name with no kind). That is a message for the field, not a protocol
        // error the page can do nothing with.
        if (!(e instanceof TypeError)) throw e;
        return reply.code(400).send({ error: 'bad-structure', reason: e.message });
      }
      // As it was: without a name in front of it, a port reads as one.
      return reply.code(200).send({ ...viewOf(text), ...(rest !== '' && { rest }) });
    }
    if (!isString(raw.text)) {
      return reply.code(400).send({ error: 'bad-request', reason: 'give either text (a string) or structured (an object)' });
    }
    return reply.code(200).send(viewOf(raw.text));
  });
}
