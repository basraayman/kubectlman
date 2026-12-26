/**
 * Signing in to a cluster whose kubeconfig names a program for it.
 *
 * kubectl starts that program at its first request, when the time limit of the command is running
 * already. That is too short for somebody who has to type a code or finish in a browser, and nobody
 * saw the question. So the app signs in first, through the same `kubectl proxy` the command uses
 * next, for as long as it takes. Whoever watches sees what the program says and can answer.
 *
 * What it says and what is typed are on their way between two programs: neither is logged or stored.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { endProxyChild } from './proxy.js';
import { loadPty, plainText, type Child, type TerminalChild } from './pty.js';

/** A `kubectl proxy` that serves, and has nobody signed in yet. */
export type Door = {
  /** A `TerminalChild` when it was opened with a terminal. */
  readonly child: Child;
  /** Sends the request that starts the program. Resolves with why nobody is signed in, or with nothing. */
  signIn(signal: AbortSignal): Promise<string | undefined>;
  /** Hands on what the program writes from here. */
  listen(fn: (text: string) => void): void;
};

export type SigningIn = {
  id: string;
  targetId: string;
  program: string;
  /** It has a terminal, so it can be answered. */
  terminal: boolean;
  /** It is a command of an assistant that needs it. */
  assistant: boolean;
  /** The end of what the program wrote so far, as it wrote it. */
  said: string;
  /** The links in that. */
  links: string[];
};

export type SignInFrame =
  | { type: 'sign-in'; signIn: SigningIn }
  | { type: 'sign-in-said'; id: string; text: string; links: string[] }
  /** With why, when nobody got in. */
  | { type: 'sign-in-ended'; id: string; targetId: string; failure?: string };

/**
 * Which cluster, with what, and for whom. The signal is that of the command: with it goes the wait.
 * `forApp` is for what the app wants to know by itself, such as which types a cluster has. When that
 * isn't worth a question it is `quiet`, and does without if there turns out to be one.
 */
export type SignInFor = { targetId: string; program: string; assistant?: boolean; forApp?: boolean | 'quiet'; signal?: AbortSignal };

export type OpenSignIn = Pick<TerminalChild, 'write' | 'resize'> & SigningIn & { stop(): Promise<void> };

export type SignIns = {
  /**
   * A door that somebody is signed in behind, or why there is none.
   * @param open starts a `kubectl proxy`, with a terminal or without
   */
  through<T extends Door>(who: SignInFor, open: (terminal: boolean) => Promise<T>): Promise<{ door: T } | { failure: string }>;
  /** Somebody wants something of a cluster. Until then the app doesn't ask again after a sign-in that was stopped. */
  wanted(targetId: string): void;
  /** Somebody who can see a question and answer it. Hears first about what is waiting already. */
  watch(fn: (frame: SignInFrame) => void): () => void;
  list(): SigningIn[];
  get(id: string): OpenSignIn | undefined;
  stopAll(): Promise<void>;
};

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Most programs are back in half a second, and a question that flashes by is worse than none. */
const SAYS_NOTHING_MS = 2 * SECOND;
/** Nobody sees a question that is not asked, so that one gets the time that a slow program takes. */
const SAYS_NOTHING_QUIETLY_MS = 10 * SECOND;
/** The code of a device login is good for this long. */
const LIMIT_MINUTES = 15;
/** Without a terminal, a program that wants one ends at once. One that takes longer was busy with something else. */
const WANTS_TERMINAL_MS = 10 * SECOND;
/** How long the commands for a cluster go together after one of them was let in. */
const LET_IN_MS = 5 * MINUTE;
/** The end is what matters. */
const MAX_SAID = 16 * 1024;

type Outcome = { failure?: string; stopped?: true; left?: true; again?: true };

/** One command that is signing in, for as long as that takes: with one `kubectl proxy`, or with a second. */
type Attempt = {
  who: SignInFor;
  stop(how: Outcome): void;
  stopped: Promise<Outcome>;
  /** The same as `stopped`, for who can't wait. */
  why?: Outcome;
  /** How it ended, for the commands that wait for it. */
  end(how: Outcome): void;
  over: Promise<Outcome>;
};

export function createSignIns(host: {
  programs?: typeof programsUnder; canType?: () => Promise<boolean>;
} = {}): SignIns {
  const { programs = programsUnder, canType = () => loadPty().then(() => true, () => false) } = host;
  const watchers = new Set<(frame: SignInFrame) => void>();
  const attempts = new Set<Attempt>();
  /** What there is to see and to answer right now, by id. */
  const shown = new Map<string, { info: SigningIn; child: Child; mine: Attempt }>();
  /** The attempt that the other commands for a cluster wait for, and when a cluster last let somebody in. */
  const turns = new Map<string, Attempt>();
  const letIn = new Map<string, number>();
  const unwanted = new Map<string, Outcome>();
  let closed: Outcome | undefined;

  const tell = (frame: SignInFrame): void => { for (const fn of watchers) fn(frame); };

  /** Whoever stopped a sign-in doesn't want the question back from the app. */
  const stopOwn = (targetId: string, how: Outcome): void => {
    unwanted.set(targetId, how);
    for (const { who, stop } of attempts) if (who.forApp && who.targetId === targetId) stop(how);
  };

  /** Wait for the program behind one door. */
  async function wait(mine: Attempt, door: Door, terminal: boolean): Promise<Outcome> {
    const { targetId, program, assistant = false } = mine.who;
    const quiet = mine.who.forApp === 'quiet';
    const id = crypto.randomUUID();
    const info: SigningIn = { id, targetId, program, terminal, assistant, said: '', links: [] };
    door.listen((text) => {
      info.said = (info.said + text).slice(-MAX_SAID);
      info.links = linksIn(info.said);
      if (shown.has(id)) tell({ type: 'sign-in-said', id, text, links: info.links });
    });
    const over = new AbortController();
    const answered = door.signIn(over.signal).then((failure): Outcome => (failure === undefined ? {} : { failure }));
    const since = Date.now();
    let how: Outcome | undefined;
    try {
      while (how === undefined) {
        how = await Promise.race([answered, mine.stopped, tick()]);
        const waited = Date.now() - since;
        if (how !== undefined || (!shown.has(id) && info.said === '' && waited < (quiet ? SAYS_NOTHING_QUIETLY_MS : SAYS_NOTHING_MS))) continue;
        if (waited >= LIMIT_MINUTES * MINUTE) how = { failure: `${program} had no answer after ${LIMIT_MINUTES} minutes.`, stopped: true };
        // The program is done, and it is the cluster that doesn't answer. That is for the command to say.
        else if ((await programs(door.child.pid!))?.length === 0) how = {};
        else if (mine.why !== undefined) how = mine.why;
        // Not `left` by a person, but to whoever waits for this one it comes down to the same.
        else if (quiet) how = { failure: 'It would have had to ask you something.', stopped: true, left: true };
        // Four questions about one cluster are one question to a person. The answer does for this one too.
        else if ((turns.get(targetId) ?? mine) !== mine) how = { failure: '', stopped: true, again: true };
        else if (!shown.has(id)) {
          turns.set(targetId, mine);
          shown.set(id, { info, child: door.child, mine });
          tell({ type: 'sign-in', signIn: { ...info } });
        }
      }
      // kubectl leaves what it started behind, and a login that waits for a browser keeps its port.
      if (how.stopped) for (const pid of await programs(door.child.pid!) ?? []) try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
      if (how.failure !== undefined) await endProxyChild(door.child);
      return how;
    } finally {
      over.abort();
      if (shown.delete(id)) tell({ type: 'sign-in-ended', id, targetId, ...(how?.failure !== undefined && { failure: how.failure }) });
    }
  }

  async function signIn<T extends Door>(mine: Attempt, open: (terminal: boolean) => Promise<T>): Promise<Outcome & { door?: T }> {
    const since = Date.now();
    let door = await open(false);
    let how = await wait(mine, door, false);
    if (how.failure !== undefined && !how.stopped && mine.who.forApp !== 'quiet' && watchers.size > 0 && Date.now() - since < WANTS_TERMINAL_MS && await canType()) {
      door = await open(true);
      how = await wait(mine, door, true);
    }
    if (how.failure !== undefined) return how;
    letIn.set(mine.who.targetId, Date.now());
    return { door };
  }

  return {
    async through<T extends Door>(who: SignInFor, open: (terminal: boolean) => Promise<T>) {
      const { targetId } = who;
      const gone = aborted(who.signal);
      if (!who.forApp) unwanted.delete(targetId);
      for (;;) {
        const no = closed ?? (who.forApp ? unwanted.get(targetId) : undefined);
        if (no !== undefined) return { failure: no.failure! };
        const before = turns.get(targetId);
        if (before !== undefined) {
          const how = await Promise.race([before.over, gone]);
          const stopped = who.signal?.aborted === true;
          if (stopped) stopOwn(targetId, how);
          if (how.failure !== undefined && (!how.left || stopped)) return { failure: how.failure };
          continue;
        }
        const mine = newAttempt(who);
        void gone.then(mine.stop);
        attempts.add(mine);
        // Alone, when it may well come to a question: a program that opens a browser would open four.
        if (Date.now() - (letIn.get(targetId) ?? -Infinity) >= LET_IN_MS) turns.set(targetId, mine);
        let how: Outcome & { door?: T } = { left: true };
        try {
          how = await signIn(mine, open);
        } finally {
          attempts.delete(mine);
          if (turns.get(targetId) === mine) turns.delete(targetId);
          mine.end(how);
        }
        if (how.door !== undefined) { unwanted.delete(targetId); return { door: how.door }; }
        if (how.again) continue;
        letIn.delete(targetId);
        if (how.stopped && who.forApp !== 'quiet') stopOwn(targetId, how);
        return { failure: how.failure! };
      }
    },

    wanted: (targetId) => { unwanted.delete(targetId); },

    watch(fn) {
      watchers.add(fn);
      for (const { info } of shown.values()) fn({ type: 'sign-in', signIn: { ...info } });
      return () => watchers.delete(fn);
    },

    list: () => [...shown.values()].map(({ info }) => ({ ...info })),

    get(id) {
      const it = shown.get(id);
      if (it === undefined) return undefined;
      const typed = it.info.terminal ? it.child as TerminalChild : undefined;
      return {
        ...it.info,
        write: (data) => typed?.write(data),
        resize: (size) => typed?.resize(size),
        async stop() {
          it.mine.stop({ failure: 'You cancelled it.', stopped: true });
          await it.mine.over;
        },
      };
    },

    async stopAll() {
      closed = { failure: 'kubectlman is closing.', stopped: true };
      const all = [...attempts];
      for (const it of all) it.stop(closed);
      await Promise.all(all.map((it) => it.over));
    },
  };
}

function newAttempt(who: SignInFor): Attempt {
  let stop!: Attempt['stop'];
  let end!: Attempt['end'];
  const stopped = new Promise<Outcome>((resolve) => { stop = resolve; });
  const over = new Promise<Outcome>((resolve) => { end = resolve; });
  const mine: Attempt = { who, stop: (how) => { mine.why ??= how; stop(how); }, stopped, end, over };
  return mine;
}

const tick = (): Promise<undefined> => new Promise((resolve) => { setTimeout(() => resolve(undefined), SECOND).unref(); });

/** Resolves when somebody stops the command. The next one in line then has a go. */
function aborted(signal: AbortSignal | undefined): Promise<Outcome> {
  return new Promise((resolve) => {
    const leave = (): void => resolve({ failure: 'Stopped before anybody was signed in.', stopped: true, left: true });
    if (signal?.aborted === true) leave();
    else signal?.addEventListener('abort', leave, { once: true });
  });
}

/** The dot behind a link is the end of the sentence. */
function linksIn(text: string): string[] {
  const found = plainText(text).match(/\bhttps?:\/\/[^\s"'<>`]+/g) ?? [];
  return [...new Set(found.map((link) => link.replace(/[.,;:!?)\]}]+$/, '')))].filter((link) => URL.canParse(link));
}

/**
 * The programs that a process started and that are still there, and theirs. Not counting `kubectl`: some
 * put a small program of their own in front of it. Undefined where nobody can tell, which is on Windows.
 */
export async function programsUnder(pid: number): Promise<number[] | undefined> {
  if (process.platform === 'win32') return undefined;
  const listed = await new Promise<string | undefined>((resolve) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { maxBuffer: 16 * 1024 * 1024 }, (e, stdout) => resolve(e === null ? stdout : undefined));
  });
  if (listed === undefined) return undefined;
  const all = listed.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter((m) => m !== null);
  const found: number[] = [];
  const parents = new Set([pid]);
  // A child can be listed before the one that started it.
  for (let before = 0; before !== parents.size;) {
    before = parents.size;
    for (const [, child, parent, command] of all) {
      if (!parents.has(Number(parent)) || parents.has(Number(child))) continue;
      parents.add(Number(child));
      if (path.basename(command!) !== 'kubectl') found.push(Number(child));
    }
  }
  return found;
}
