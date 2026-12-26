import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { plainText, type TerminalChild } from '../src/pty.js';
import { createSignIns, programsUnder, type Door, type SignInFrame, type SignIns } from '../src/signin.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** A `kubectl proxy` with a sign-in program behind it, both played by the test. */
class StandIn extends EventEmitter implements Door {
  readonly typed: string[] = [];
  readonly sizes: unknown[] = [];
  ended = false;
  #say: (text: string) => void = () => {};
  #answer!: (failure: string | undefined) => void;
  readonly child: TerminalChild;

  constructor(readonly terminal: boolean) {
    super();
    this.child = Object.assign(new EventEmitter(), {
      pid: 4321, exitCode: null as number | null, signalCode: null, stdout: null, stderr: null,
      kill: () => { this.child.emit('exit', null, 'SIGTERM'); this.ended = true; return true; },
      write: (data: string) => { this.typed.push(data); },
      resize: (size: unknown) => { this.sizes.push(size); },
    }) as unknown as TerminalChild;
  }

  signIn(): Promise<string | undefined> { return new Promise((resolve) => { this.#answer = resolve; }); }
  listen(fn: (text: string) => void): void { this.#say = fn; }
  says(text: string): void { this.#say(text); }
  letsIn(): void { this.#answer(undefined); }
  fails(words: string): void { this.#answer(words); }
}

let signIns: SignIns;
let doors: StandIn[];
let frames: SignInFrame[];
/** Whether the program is still there, as `ps` would say. */
let running: boolean;
const target = (id: string, more: { signal?: AbortSignal; assistant?: boolean; forApp?: boolean | 'quiet' } = {}) => ({ targetId: id, program: 'aws', ...more });
const open = async (terminal: boolean): Promise<StandIn> => {
  const door = new StandIn(terminal);
  doors.push(door);
  return door;
};
const begin = (id = 'eks', more = {}) => signIns.through(target(id, more), open);
const watch = (): (() => void) => signIns.watch((f) => frames.push(f));
/** Long enough for everything that waits on a promise and not on the clock. */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const kinds = (): string[] => frames.map((f) => f.type);

beforeEach(() => {
  vi.useFakeTimers();
  doors = [];
  frames = [];
  running = true;
  signIns = createSignIns({ programs: async () => (running ? [99999999] : []), canType: async () => true });
});
afterEach(() => { vi.useRealTimers(); });

describe('signing in with a program', () => {
  it('goes by unseen when it is quick, as it nearly always is', async () => {
    watch();
    const got = begin();
    await after(900);
    doors[0]!.letsIn();
    expect(await got).toEqual({ door: doors[0] });
    expect(frames).toEqual([]);
    expect(doors[0]!.ended).toBe(false);
  });

  it('shows what the program says while it waits for somebody', async () => {
    watch();
    const got = begin('eks');
    await after(100);
    doors[0]!.says('To sign in, open https://example.com/device and enter ABCD-1234\n');
    await after(1000);
    const [first] = frames;
    expect(first).toEqual({
      type: 'sign-in',
      signIn: {
        id: expect.any(String) as string, targetId: 'eks', program: 'aws', terminal: false, assistant: false,
        said: 'To sign in, open https://example.com/device and enter ABCD-1234\n',
        links: ['https://example.com/device'],
      },
    });
    doors[0]!.says('Still waiting\n');
    expect(frames.at(-1)).toMatchObject({ type: 'sign-in-said', text: 'Still waiting\n' });
    doors[0]!.letsIn();
    await got;
    expect(frames.at(-1)).toEqual({ type: 'sign-in-ended', id: expect.any(String) as string, targetId: 'eks' });
    expect(signIns.list()).toEqual([]);
  });

  it('says so too when the program is silent, which is what one that opened a browser is', async () => {
    watch();
    const got = begin();
    await after(1500);
    expect(frames).toEqual([]);
    await after(1000);
    expect(kinds()).toEqual(['sign-in']);
    // For as long as it takes: the command it is for has not started yet.
    await after(10 * MINUTE);
    expect(kinds()).toEqual(['sign-in']);
    doors[0]!.letsIn();
    expect(await got).toEqual({ door: doors[0] });
  });

  it('does not wait for a cluster that does not answer: the program has done its part', async () => {
    watch();
    running = false;
    const got = begin();
    await after(2500);
    expect(await got).toEqual({ door: doors[0] });
    expect(frames).toEqual([]);
  });

  it('stops showing it when the program is done, and it is the cluster that takes its time', async () => {
    watch();
    const got = begin();
    await after(3000);
    expect(kinds()).toEqual(['sign-in']);
    running = false;
    await after(1100);
    expect(kinds()).toEqual(['sign-in', 'sign-in-ended']);
    expect(await got).toEqual({ door: doors[0] });
  });

  it('gives up after a quarter of an hour without an answer', async () => {
    watch();
    const got = begin();
    await after(16 * MINUTE);
    expect(await got).toEqual({ failure: 'aws had no answer after 15 minutes.' });
    expect(doors[0]!.ended).toBe(true);
  });

  it('is there for a window that opens later', async () => {
    void begin();
    doors[0]?.says('');
    await after(100);
    doors[0]!.says('Code: ');
    await after(3000);
    watch();
    expect(frames).toMatchObject([{ type: 'sign-in', signIn: { said: 'Code: ' } }]);
    expect(signIns.list()).toMatchObject([{ targetId: 'eks', said: 'Code: ' }]);
  });

  it('does not keep all that a program ever says', async () => {
    void begin();
    await settle();
    for (let i = 0; i < 40; i++) doors[0]!.says(`${'x'.repeat(1000)}\n`);
    doors[0]!.says('the end');
    await after(1100);
    expect(signIns.list()[0]!.said).toHaveLength(16 * 1024);
    expect(signIns.list()[0]!.said).toMatch(/the end$/);
  });
});

/** Most programs only ask on a terminal, and end at once without one. */
describe('a program that wants to ask something', () => {
  const failing = 'Unable to prompt: no terminal';

  it('gets a terminal when it failed without one and somebody is there', async () => {
    watch();
    const got = begin();
    await after(300);
    doors[0]!.fails(failing);
    await settle();
    expect(doors.map((d) => d.terminal)).toEqual([false, true]);
    expect(doors[0]!.ended).toBe(true);
    doors[1]!.says('MFA code: ');
    await after(1100);
    expect(frames).toMatchObject([{ type: 'sign-in', signIn: { terminal: true, said: 'MFA code: ' } }]);
    const { id } = signIns.list()[0]!;
    signIns.get(id)!.write('123456\r');
    signIns.get(id)!.resize({ cols: 90, rows: 8 });
    expect(doors[1]!.typed).toEqual(['123456\r']);
    expect(doors[1]!.sizes).toEqual([{ cols: 90, rows: 8 }]);
    doors[1]!.letsIn();
    expect(await got).toEqual({ door: doors[1] });
    expect(signIns.get(id)).toBeUndefined();
  });

  it('does not when nobody is, and fails with what it says', async () => {
    const got = begin();
    await after(300);
    doors[0]!.fails(failing);
    expect(await got).toEqual({ failure: failing });
    expect(doors).toHaveLength(1);
    expect(doors[0]!.ended).toBe(true);
  });

  it('does not on a machine that has no terminal to give', async () => {
    signIns = createSignIns({ programs: async () => [], canType: async () => false });
    watch();
    const got = begin();
    await after(300);
    doors[0]!.fails(failing);
    expect(await got).toEqual({ failure: failing });
    expect(doors).toHaveLength(1);
  });

  it('is not started again after a login in a browser that came to nothing', async () => {
    watch();
    const got = begin();
    await after(3 * MINUTE);
    doors[0]!.fails('authentication error: context deadline exceeded');
    expect(await got).toEqual({ failure: 'authentication error: context deadline exceeded' });
    expect(doors).toHaveLength(1);
  });

  it('has the words of the second time when it fails on a terminal as well', async () => {
    watch();
    const got = begin();
    await after(300);
    doors[0]!.fails(failing);
    await after(300);
    doors[1]!.fails('that code is wrong');
    expect(await got).toEqual({ failure: 'that code is wrong' });
    expect(doors[1]!.ended).toBe(true);
  });
});

/** Opening the app asks a cluster four things at once. That is one question for a person. */
describe('several commands for one cluster', () => {
  it('wait for the first to be let in, and then go together', async () => {
    watch();
    const all = [begin(), begin(), begin()];
    await after(3000);
    expect(doors).toHaveLength(1);
    expect(kinds()).toEqual(['sign-in']);
    doors[0]!.letsIn();
    await settle();
    expect(doors).toHaveLength(3);
    doors[1]!.letsIn();
    doors[2]!.letsIn();
    expect(await Promise.all(all)).toEqual(doors.map((door) => ({ door })));
  });

  it('do not each run a program that has just failed', async () => {
    const all = [begin(), begin(), begin()];
    await after(300);
    doors[0]!.fails('Please run: aws sso login');
    expect(await Promise.all(all)).toEqual(Array(3).fill({ failure: 'Please run: aws sso login' }));
    expect(doors).toHaveLength(1);
    // But the next one that somebody sends does: they may have done what it says.
    const next = begin();
    await settle();
    doors[1]!.letsIn();
    expect(await next).toEqual({ door: doors[1] });
  });

  it('do not wait for another cluster', async () => {
    void begin('eks');
    void begin('aks');
    await settle();
    expect(doors).toHaveLength(2);
  });

  it('take turns again after a while, because the program may have to ask again', async () => {
    const first = begin();
    await settle();
    doors[0]!.letsIn();
    await first;
    void begin();
    void begin();
    await settle();
    expect(doors).toHaveLength(3);
    doors[1]!.letsIn();
    doors[2]!.letsIn();
    await after(6 * MINUTE);
    void begin();
    void begin();
    await settle();
    expect(doors).toHaveLength(4);
  });

  it('are one question even when the cluster let somebody in a moment ago, and has signed them out since', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    watch();
    const first = begin();
    await settle();
    doors[0]!.letsIn();
    await first;
    const all = [begin(), begin()];
    await settle();
    doors[1]!.says('Code: ');
    doors[2]!.says('Code: ');
    await after(1100);
    // The second program would have asked for a code of its own.
    expect(kinds()).toEqual(['sign-in']);
    expect(doors.map((d) => d.ended)).toEqual([false, false, true]);
    expect(kill.mock.calls).toEqual([[99999999, 'SIGTERM']]);
    all.push(begin());
    await after(1100);
    expect(doors).toHaveLength(3);
    doors[1]!.letsIn();
    await settle();
    expect(doors).toHaveLength(5);
    doors[3]!.letsIn();
    doors[4]!.letsIn();
    expect((await Promise.all(all)).every((got) => 'door' in got)).toBe(true);
    expect(kinds().filter((k) => k === 'sign-in')).toHaveLength(1);
    kill.mockRestore();
  });

  it('have a go of their own when the first could not even start', async () => {
    const all = [signIns.through(target('eks'), async () => { throw new Error('no such file'); }), begin()];
    await expect(all[0]).rejects.toThrow('no such file');
    await settle();
    doors[0]!.letsIn();
    expect(await all[1]).toEqual({ door: doors[0] });
  });

  it('go on when the one they waited for was stopped by whoever sent it', async () => {
    const mine = new AbortController();
    const first = begin('eks', { signal: mine.signal });
    const second = begin();
    await after(3000);
    mine.abort();
    expect(await first).toEqual({ failure: 'Stopped before anybody was signed in.' });
    expect(doors[0]!.ended).toBe(true);
    await settle();
    expect(doors).toHaveLength(2);
    doors[1]!.letsIn();
    expect(await second).toEqual({ door: doors[1] });
  });

  it('do not get the question back when it was the app itself that waited', async () => {
    const mine = new AbortController();
    void begin('eks', { signal: mine.signal });
    const own = begin('eks', { forApp: true });
    const other = begin();
    await after(3000);
    mine.abort();
    expect(await own).toEqual({ failure: 'Stopped before anybody was signed in.' });
    await settle();
    // Somebody sent the other one, so that still wants an answer.
    expect(doors).toHaveLength(2);
    doors[1]!.letsIn();
    expect(await other).toEqual({ door: doors[1] });
  });

  it('do not get a question that the app was about to ask, once somebody has stopped one', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    watch();
    const first = begin();
    await settle();
    doors[0]!.letsIn();
    await first;
    // Together, because the cluster let somebody in a moment ago. The app is just behind.
    const mine = new AbortController();
    const sent = begin('eks', { signal: mine.signal });
    await after(300);
    const own = begin('eks', { forApp: true });
    doors[1]!.says('Code: ');
    doors[2]!.says('Code: ');
    await after(750);
    expect(kinds()).toEqual(['sign-in']);
    mine.abort();
    expect(await sent).toHaveProperty('failure');
    expect(await own).toHaveProperty('failure');
    expect(doors.map((d) => d.ended)).toEqual([false, true, true]);
    expect(frames.slice(1)).toEqual([
      { type: 'sign-in-ended', id: expect.any(String) as string, targetId: 'eks', failure: 'Stopped before anybody was signed in.' },
    ]);
    kill.mockRestore();
  });

  it('take the question of the app along when they are stopped while they wait for it', async () => {
    watch();
    const mine = new AbortController();
    const own = begin('eks', { forApp: true });
    const sent = begin('eks', { signal: mine.signal });
    await after(3000);
    expect(kinds()).toEqual(['sign-in']);
    mine.abort();
    expect(await sent).toHaveProperty('failure');
    expect(await own).toHaveProperty('failure');
    expect(kinds()).toEqual(['sign-in', 'sign-in-ended']);
  });

  it('leave the app without an answer after that, until somebody wants something of that cluster again', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    watch();
    const sent = begin();
    await after(3000);
    await signIns.get(signIns.list()[0]!.id)!.stop();
    await sent;
    expect(await begin('eks', { forApp: true })).toEqual({ failure: 'You cancelled it.' });
    expect(doors).toHaveLength(1);
    void begin('aks', { forApp: true });
    await settle();
    expect(doors).toHaveLength(2);
    signIns.wanted('eks');
    void begin('eks', { forApp: true });
    await settle();
    expect(doors).toHaveLength(3);
    kill.mockRestore();
  });

  it('are not asked for the few words next to a result, and those stand in nobody\'s way', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    watch();
    const quiet = begin('eks', { forApp: 'quiet' });
    await settle();
    const sent = begin();
    doors[0]!.says('Code: ');
    await after(1000);
    expect(await quiet).toEqual({ failure: 'It would have had to ask you something.' });
    expect(doors[0]!.ended).toBe(true);
    expect(frames).toEqual([]);
    // Somebody waits for that one, and it may ask.
    await settle();
    expect(doors).toHaveLength(2);
    doors[1]!.says('Code: ');
    await after(1000);
    expect(kinds()).toEqual(['sign-in']);
    doors[1]!.letsIn();
    expect(await sent).toEqual({ door: doors[1] });
    // And nobody stopped anything, so what the app needs is asked for like before.
    void begin('eks', { forApp: true });
    await settle();
    expect(doors).toHaveLength(3);
    kill.mockRestore();
  });

  it('get a little time for those words when the program is only slow, and no terminal', async () => {
    const quiet = begin('eks', { forApp: 'quiet' });
    await after(8000);
    doors[0]!.letsIn();
    expect(await quiet).toEqual({ door: doors[0] });
    watch();
    const second = begin('eks', { forApp: 'quiet' });
    await settle();
    doors[1]!.fails('the input device is not a TTY');
    expect(await second).toEqual({ failure: 'the input device is not a TTY' });
    expect(doors).toHaveLength(2);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const third = begin('eks', { forApp: 'quiet' });
    await after(11_000);
    // By now it has more likely opened a browser.
    expect(await third).toHaveProperty('failure');
    expect(frames).toEqual([]);
    kill.mockRestore();
  });

  it('can be stopped while they wait for their turn', async () => {
    const mine = new AbortController();
    void begin();
    const second = begin('eks', { signal: mine.signal });
    await after(1000);
    mine.abort();
    expect(await second).toEqual({ failure: 'Stopped before anybody was signed in.' });
    expect(doors).toHaveLength(1);
  });
});

describe('stopping it', () => {
  it('ends the program, and answers for everybody who waited', async () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    watch();
    const all = [begin(), begin()];
    await after(3000);
    await signIns.get(signIns.list()[0]!.id)!.stop();
    expect(await Promise.all(all)).toEqual(Array(2).fill({ failure: 'You cancelled it.' }));
    // kubectl does not take its own children along.
    expect(kill).toHaveBeenCalledWith(99999999, 'SIGTERM');
    expect(doors[0]!.ended).toBe(true);
    expect(kinds()).toEqual(['sign-in', 'sign-in-ended']);
    // Nor is it tried again with a terminal, however quickly somebody said no.
    expect(doors).toHaveLength(1);
    kill.mockRestore();
  });

  it('happens to all of them when the app closes', async () => {
    const all = [begin('eks'), begin('aks'), begin('aks')];
    await after(3000);
    await signIns.stopAll();
    for (const got of await Promise.all(all)) expect(got).toHaveProperty('failure');
    expect(doors.every((d) => d.ended)).toBe(true);
    // And nothing new starts behind it.
    expect(await begin('gke')).toHaveProperty('failure');
    expect(doors).toHaveLength(2);
  });
});

describe('the links in what a program says', () => {
  it('are the ones for a browser, whole, and without what stands around them', async () => {
    watch();
    void begin();
    await settle();
    doors[0]!.says('Open \u001b[1mhttps://login.example.com/device?code=1\u001b[0m, or file:///etc/passwd, or https:// or (http://local');
    await after(1100);
    doors[0]!.says('host:8000). Then https://login.example.com/device?code=1 again.\n');
    expect(frames.at(-1)).toMatchObject({ links: ['https://login.example.com/device?code=1', 'http://localhost:8000'] });
  });
});

describe('plainText', () => {
  it('is what a terminal would have shown, without the colours', () => {
    expect(plainText('\u001b[31mwrong\u001b[0m code\r\n\u001b]0;aws\u0007again\r\n')).toBe('wrong code\nagain\n');
    expect(plainText('10%\r50%\r100%\ndone')).toBe('100%\ndone');
    expect(plainText('no codes\n\tat all')).toBe('no codes\n\tat all');
  });
});

describe('programsUnder', () => {
  it('finds what a program started, and what that started, but not a kubectl', async () => {
    vi.useRealTimers();
    if (process.platform === 'win32') {
      expect(await programsUnder(process.pid)).toBeUndefined();
      return;
    }
    const child = spawn('/bin/sh', ['-c', 'sleep 30 & sleep 31'], { stdio: 'ignore' });
    try {
      await vi.waitFor(async () => { expect((await programsUnder(child.pid!))!.length).toBe(2); }, { timeout: 5000, interval: 50 });
      expect(await programsUnder(process.pid)).toContain(child.pid);
      for (const pid of (await programsUnder(child.pid!))!) process.kill(pid, 'SIGKILL');
    } finally { child.kill('SIGKILL'); }
  });
});
