/** The one part of this that is native code, against a real program, on every platform CI has. */
import { describe, expect, it } from 'vitest';
import { spawnInTerminal, type TerminalChild } from '../src/pty.js';

/**
 * It looks up its size when asked: Node on Windows notices a new one only in a program reading raw keys, and
 * `getWindowSize()` answers what it noticed last.
 */
const PROGRAM = `
  const say = () => {
    process.stdout._refreshSize();
    console.log('size ' + process.stdout.columns + 'x' + process.stdout.rows + ' ' + process.env.TERM);
  };
  say();
  require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
    if (l === 'leave') process.exit(3);
    if (l === 'size?') return say();
    console.log('got <' + l + '>');
  });`;

async function start(): Promise<{ child: TerminalChild; says: (text: RegExp) => Promise<void>; ended: Promise<number | null> }> {
  const child = await spawnInTerminal(process.execPath, ['-e', PROGRAM], { ...process.env }, { cols: 90, rows: 20 });
  let screen = '';
  child.stdout!.on('data', (d: Buffer | string) => { screen += d.toString(); });
  const ended = new Promise<number | null>((resolve) => { child.once('close', () => resolve(child.exitCode)); });
  return { child, ended, says: (text) => expect.poll(() => screen, { timeout: 15_000 }).toMatch(text) };
}

describe('spawnInTerminal', () => {
  it('gives a program a terminal, what is typed, a new size, and hands back its exit code', async () => {
    const { child, says, ended } = await start();
    await says(/size 90x20 xterm-256color/);
    child.write('héllo\r');
    await says(/got <héllo>/);
    child.resize({ cols: 120, rows: 33 });
    child.write('size?\r');
    await says(/size 120x33/);
    child.write('leave\r');
    expect(await ended).toBe(3);
  }, 30_000);

  it('ends it when told to, and minds nothing said to it afterwards', async () => {
    const { child, says, ended } = await start();
    await says(/size/);
    expect(child.kill('SIGTERM')).toBe(true);
    await ended;
    expect(() => process.kill(child.pid!, 0)).toThrow();
    expect(child.kill('SIGKILL')).toBe(false);
    child.write('x');
    child.resize({ cols: 10, rows: 10 });
  }, 30_000);
});
