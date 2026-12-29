/**
 * A child process with a real terminal, for `exec -it` and the like. kubectl looks for one and does
 * without if there is none, so a pair of pipes will not do.
 *
 * Node cannot make one, `node-pty` can. It is native code and an OPTIONAL dependency: on a machine
 * where it does not load, everything else works and a shell says why it does not.
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import type { IPty } from 'node-pty';

export type Size = { cols: number; rows: number };

/** What `stream.ts` and `proxy.ts` need of a child, however it was started. */
export type Child = EventEmitter & {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
};

export type TerminalChild = Child & { write(data: string): void; resize(size: Size): void };

type NodePty = typeof import('node-pty');
let loading: Promise<NodePty> | undefined;

/** Throws when there is no terminal to be had on this machine. */
export function loadPty(): Promise<NodePty> {
  return (loading ??= import('node-pty').then((m) => {
    allowHelper();
    // CommonJS: the real exports are on `default` when Node does not find the names itself.
    return (m as NodePty & { default?: NodePty }).default ?? m;
  }));
}

/** On a Mac node-pty starts children through a small program, which 1.1.0 publishes as not executable. */
function allowHelper(): void {
  if (process.platform !== 'darwin') return;
  const home = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))
    .replace('app.asar', 'app.asar.unpacked');
  const helper = path.join(home, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
  try {
    if ((fs.statSync(helper).mode & 0o111) === 0) fs.chmodSync(helper, 0o755);
  } catch { /* Built from source, or read-only and right already. Starting a child is what tells. */ }
}

const signalName = (n: number | undefined): NodeJS.Signals | null =>
  (Object.entries(os.constants.signals).find(([, v]) => v === n)?.[0] as NodeJS.Signals | undefined) ?? null;

/**
 * Windows only: the rest of what `pty.kill()` does. Without it every closed shell leaves a console host, or on
 * a Windows from before build 18309 a `winpty-agent.exe`.
 */
function closeConsole(pty: IPty): void {
  const agent = (pty as unknown as { _agent?: Record<string, any> })._agent;
  if (process.platform !== 'win32' || agent === undefined) return;
  try {
    if (agent._useConpty) agent._ptyNative.kill(agent._pty, agent._useConptyDll);
    else agent._ptyNative.kill(agent._pid, agent._innerPid);
    agent._conoutSocketWorker.dispose();
  } catch { /* closed already */ }
}

/** Looks like a `ChildProcess` with everything on stdout: a terminal has one screen, not two pipes. */
class PtyChild extends EventEmitter implements TerminalChild {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = null;
  readonly #pty: IPty;

  constructor(pty: IPty) {
    super();
    this.#pty = pty;
    pty.onData((chunk) => {
      // Not read by the page means not read from kubectl.
      if (!this.stdout.write(chunk)) {
        pty.pause();
        this.stdout.once('drain', () => pty.resume());
      }
    });
    pty.onExit(({ exitCode, signal }) => {
      this.signalCode = signal ? signalName(signal) : null;
      this.exitCode = this.signalCode === null ? exitCode : null;
      closeConsole(pty);
      this.stdout.once('end', () => this.emit('close'));
      this.stdout.end();
      this.emit('exit', this.exitCode, this.signalCode);
    });
  }

  get pid(): number { return this.#pty.pid; }

  get #gone(): boolean { return this.exitCode !== null || this.signalCode !== null; }

  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean {
    if (this.#gone) return false;
    try {
      // Not `pty.kill()`: on Windows that forks this program to list the console's processes, and in
      // the packaged app a fork of this program is a second kubectlman.
      process.kill(this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  // Both can lose a race with the child's own end, and node-pty throws at whoever does.
  write(data: string): void { if (!this.#gone) try { this.#pty.write(data); } catch { /* ended */ } }

  resize({ cols, rows }: Size): void { if (!this.#gone) try { this.#pty.resize(cols, rows); } catch { /* ended */ } }
}

/** @param ownTerminal on Windows, whether to use the one it has itself. Left out, that goes by its version. */
export async function spawnInTerminal(
  file: string, args: readonly string[], env: NodeJS.ProcessEnv, size: Size, ownTerminal?: boolean,
): Promise<TerminalChild> {
  const pty = await loadPty();
  return new PtyChild(pty.spawn(file, [...args], {
    ...size, name: 'xterm-256color', env: { ...env, TERM: 'xterm-256color' }, encoding: null, ...(ownTerminal !== undefined && { useConpty: ownTerminal }),
  }));
}

/** What a terminal would show of a text, without the colours and what was written over. */
export function plainText(text: string): string {
  return text
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\^_])/g, '')
    .replace(/\r+\n/g, '\n')
    .replace(/[^\n]*\r/g, '');
}

/** Null for anything that is not a size a terminal could have. */
export function readSize(v: unknown): Size | null {
  if (typeof v !== 'object' || v === null) return null;
  const { cols, rows } = v as Record<string, unknown>;
  const fits = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000;
  return fits(cols) && fits(rows) ? { cols, rows } : null;
}

