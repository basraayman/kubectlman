/*
  Does this program answer an assistant? Used on the built CLI by smoke-built-service.mjs and on the
  one inside each package by check-artifact.mjs.

  Spoken by hand, one JSON message a line, so that what a client gets is what is checked.
*/

import { spawn } from 'node:child_process';

/** The names of the tools it offers. Throws with what it said when it does not say that in time. */
export function toolsOf(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let [out, err] = ['', ''];
    const fail = (why) => { clearTimeout(late); child.kill(); reject(new Error(`${why}\n${out}${err}`)); };
    const late = setTimeout(() => fail('it did not answer in 30 seconds'), 30_000);
    let tools;
    child.once('error', (e) => fail(e.message));
    child.stdin.on('error', () => { /* it left; `exit` says so */ });
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      out += d;
      const answer = out.split('\n').slice(0, -1).map((line) => JSON.parse(line)).find((m) => m.id === 2);
      if (answer === undefined || tools !== undefined) return;
      tools = answer.result.tools.map((t) => t.name);
      child.stdin.end(); // and now it has to leave by itself, or one stays behind for every session
    });
    child.once('exit', (code) => {
      if (tools === undefined || code !== 0) return fail(`it ended with ${code}`);
      clearTimeout(late);
      resolve(tools);
    });
    for (const message of [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'check', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list', params: {} },
    ]) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  });
}
