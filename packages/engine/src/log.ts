/**
 * What happened, for the Log at the bottom of the window: every command the engine ran, for whom and how
 * it ended, and what went wrong in the engine itself.
 *
 * Only the last few hundred, and only in memory. What somebody wants back is in History, which is on disk.
 * What the app did for itself and went well is the first to go: it asks a lot, and few people ask after it.
 * Everything in here has been through redaction, because people copy a log to show it to somebody else.
 */

import { quoteCommand } from './command.js';
import type { RunDeps } from './options.js';
import { pipelineText } from './pipeline.js';
import { RefusedError, runCommand, type Receipt, type RunRequest } from './run.js';
import { outcomeOf, type Outcome } from './store.js';
import { redactArgv, redactText } from './trace.js';

/** Who a command is for. The app has its own, to find out what a cluster has. */
export type By = 'you' | 'assistant' | 'app';

export type LogEntry = {
  id: string;
  at: string;
  /** These three are for a command. */
  by?: By;
  command?: string;
  targetId?: string;
  /** What it is about when it is not a command, but trouble of the engine itself. */
  words?: string;
  running?: true;
  ended?: Outcome;
  /** Why it did not run. */
  refused?: RefusedError['kind'];
  /** The app could not do its work, which is something else than a command that ends with an error. */
  broke?: true;
  /** What the command said about it on stderr, or the reason. */
  said?: string;
};

/**
 * What is new or has changed, or with `whole` all there is. That comes with the version and the
 * system it is on, which is the first thing somebody asks who is sent a log.
 */
export type LogFrame = { type: 'log'; entries: LogEntry[]; whole?: true; about?: string };

const KEEP = 500;
/** The end is what matters: kubectl gives its warnings first. */
const MAX_SAID = 4000;

const theEndOf = (text: string): { said?: string } => {
  const all = text.trim();
  return all === '' ? {} : { said: all.length > MAX_SAID ? `… ${all.slice(-MAX_SAID)}` : all };
};

/** kubectl only knows that its request failed. The program that signs in knows why. */
function whatItSaid({ display, redaction, stderr }: Receipt): { said?: string } {
  if (display.signInFailure !== undefined) return theEndOf(redactText(display.signInFailure, { literals: [], secretContext: false }).text);
  return redaction.stderr.withheld === 'streamed' ? {} : theEndOf(stderr);
}

export function createLog({ keep = KEEP, about }: { keep?: number; about?: string | undefined } = {}) {
  /** In the order they were started in, which setting one again leaves as it is. */
  const entries = new Map<string, LogEntry>();
  const listeners = new Set<(frame: LogFrame) => void>();
  /** What a command failed with goes on to the route, which would tell about it a second time. */
  const told = new WeakSet<object>();
  let last = 0;

  const start = (): Pick<LogEntry, 'id' | 'at'> => ({ id: String(++last), at: new Date().toISOString() });

  const tell = (frame: LogFrame): void => { for (const fn of listeners) fn(frame); };
  const everything = (): LogFrame => ({ type: 'log', ...(about !== undefined && { about }), entries: [...entries.values()], whole: true });
  const put = (entry: LogEntry): void => {
    entries.set(entry.id, entry);
    if (entries.size > keep) {
      const all = [...entries.values()];
      entries.delete((all.find((e) => e.by === 'app' && e.ended?.exitCode === 0) ?? all[0]!).id);
    }
    tell({ type: 'log', entries: [entry] });
  };

  /** Write down a command that starts now. Exactly one of the two that come back says how it went. */
  function begin(by: By, { argv, pipe, target }: Pick<RunRequest, 'argv' | 'pipe' | 'target'>) {
    const entry: LogEntry = {
      ...start(), by, targetId: target.id, command: pipe === undefined ? quoteCommand(redactArgv(argv)) : pipelineText(pipe, true),
    };
    put({ ...entry, running: true });
    return {
      ended: (receipt: Receipt): void => put({ ...entry, ended: outcomeOf(receipt), ...whatItSaid(receipt) }),
      failed: (e: unknown): void => {
        if (e instanceof RefusedError) return put({ ...entry, refused: e.kind, ...theEndOf(e.reason) });
        if (e instanceof Error) told.add(e);
        put({ ...entry, broke: true, ...theEndOf(e instanceof Error ? e.message : String(e)) });
      },
    };
  }

  return {
    begin,

    /** Run a command to its end. The engine runs none in another way, so that nothing runs unseen. */
    async run(deps: Pick<RunDeps, 'run'>, by: By, req: RunRequest): Promise<Receipt> {
      const line = begin(by, req);
      try {
        const receipt = await (deps.run ?? runCommand)(req);
        line.ended(receipt);
        return receipt;
      } catch (e) {
        line.failed(e);
        throw e;
      }
    },

    /** Something the engine could not do, and what it was. */
    trouble(words: string, e: Error): void {
      if (!told.has(e)) put({ ...start(), broke: true, words, ...theEndOf(e.message) });
    },

    /** Hear everything so far, and then each thing as it happens. */
    watch(fn: (frame: LogFrame) => void): () => void {
      listeners.add(fn);
      fn(everything());
      return () => { listeners.delete(fn); };
    },

    /** What still runs stays: its end would come out of nowhere. */
    clear(): void {
      for (const [id, entry] of entries) if (!entry.running) entries.delete(id);
      tell(everything());
    },
  };
}

export type Log = ReturnType<typeof createLog>;
