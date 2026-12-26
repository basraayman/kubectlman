import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FuseV1Options } from '@electron/fuses';
import { issueToken } from '../../engine/src/auth.js';
import { dataDir as engineDataDir } from '../../engine/src/paths.js';
import { start } from '../../engine/src/service.js';
import {
  attach, dataDir, isServiceUrl, origin, probe, readLaunchFiles, waitForService, windowUrl,
  type DiscoveryIo, type Launch,
} from '../src/discovery.js';
import { FUSES } from '../src/fuses.js';

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-app-'));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** A real filesystem and a real fetch, with time collapsed so a poll test costs nothing. */
const realIo = (dir: string, over: Partial<DiscoveryIo> = {}): DiscoveryIo => ({
  dataDir: dir,
  readFile: (file) => fs.readFile(file, 'utf8'),
  fetch,
  sleep: async () => {},
  now: () => Date.now(),
  ...over,
});

describe('dataDir', () => {
  // The app's copy and the engine's have to name the same directory or the window looks for a
  // service in a place the service never writes to. Same pin as the CLI's.
  it('names the same directory the engine writes its launch files into', () => {
    for (const [env, platform] of [
      [{}, 'darwin'],
      [{ LOCALAPPDATA: 'C:\\L' }, 'win32'],
      [{}, 'win32'],
      [{ XDG_DATA_HOME: '/x' }, 'linux'],
      [{}, 'linux'],
      // Added after KUBECTLMAN_DATA shipped in the engine only. The three copies diverged for a
      // day: the engine honoured it, the CLI and the window did not, so with it set they talked
      // to different engines while the README promised one. The table had no case for it.
      [{ KUBECTLMAN_DATA: '/scratch/km' }, 'darwin'],
      [{ KUBECTLMAN_DATA: '/scratch/km' }, 'linux'],
      [{ KUBECTLMAN_DATA: 'C:\\scratch' }, 'win32'],
      [{ KUBECTLMAN_DATA: '/scratch', XDG_DATA_HOME: '/x' }, 'linux'],
      [{ KUBECTLMAN_DATA: '' }, 'linux'],
    ] as const) {
      expect(dataDir(env, platform, '/h')).toBe(engineDataDir(env, platform, '/h'));
    }
  });

  // A relative value must not quietly fall back to the real directory: the window would then
  // attach to the engine the caller was trying to stay out of. Comparing return values cannot
  // catch this, because a copy that silently falls back returns the same string the engine would
  // have returned had the variable been unset.
  it('refuses a relative KUBECTLMAN_DATA, exactly as the engine does', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(() => dataDir({ KUBECTLMAN_DATA: 'scratch' }, platform, '/h')).toThrow();
      expect(() => engineDataDir({ KUBECTLMAN_DATA: 'scratch' }, platform, '/h')).toThrow();
    }
    expect(() => dataDir({ KUBECTLMAN_DATA: '\\scratch' }, 'win32', '/h')).toThrow();
    expect(() => engineDataDir({ KUBECTLMAN_DATA: '\\scratch' }, 'win32', '/h')).toThrow();
  });
});

/**
 * The fuse set is a requirement rather than a preference, and it is applied by tooling nobody runs
 * in CI — so the only thing standing between "`RunAsNode` is off" and a quiet regression is this.
 * It asserts the configuration, not the binary: no test can flip a real binary and keep CI honest.
 */
describe('FUSES', () => {
  it('disables ELECTRON_RUN_AS_NODE, which the design names by itself', () => {
    expect(FUSES[FuseV1Options.RunAsNode]).toBe(false);
  });

  it('disables the other two doors into the same borrowing', () => {
    expect(FUSES[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(false);
    expect(FUSES[FuseV1Options.EnableNodeCliInspectArguments]).toBe(false);
  });

  it('turns off file:// privileges, which nothing in this app loads over', () => {
    expect(FUSES[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe(false);
  });

  it('sets no fuse to true, because every one it names is one it is turning off', () => {
    const flags = Object.entries(FUSES).filter(([k]) => /^\d+$/.test(k));
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.filter(([, v]) => v !== false)).toEqual([]);
  });
});

describe('readLaunchFiles', () => {
  const write = async (files: Record<string, string>) => {
    for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(tmp, name), body);
  };

  it('reads the pair the engine wrote, trailing newline and all', async () => {
    await write({ port: '60133\n', token: `${'a'.repeat(64)}\n` });
    expect(await readLaunchFiles(realIo(tmp))).toEqual({ port: 60133, token: 'a'.repeat(64) });
  });

  it('is undefined when either file is missing, which is a service that has never run', async () => {
    expect(await readLaunchFiles(realIo(tmp))).toBeUndefined();
    await write({ port: '60133\n' });
    expect(await readLaunchFiles(realIo(tmp))).toBeUndefined();
    await fs.rm(path.join(tmp, 'port'));
    await write({ token: 'a'.repeat(64) });
    expect(await readLaunchFiles(realIo(tmp))).toBeUndefined();
  });

  it('refuses a port that is not one, rather than fetching http://127.0.0.1:NaN', async () => {
    for (const port of ['', '\n', 'abc', '0', '-1', '65536', '1.5', '60133 60134']) {
      await write({ port, token: 'a'.repeat(64) });
      expect(await readLaunchFiles(realIo(tmp)), `port ${JSON.stringify(port)}`).toBeUndefined();
    }
  });

  it('refuses an empty token file, which a partially written one looks like', async () => {
    await write({ port: '60133', token: '   \n' });
    expect(await readLaunchFiles(realIo(tmp))).toBeUndefined();
  });
});

describe('probe', () => {
  const launch: Launch = { port: 61000, token: 'a'.repeat(64) };
  /** A stand-in service: `answer` decides what each request gets, by whether it carried a bearer. */
  const stub = (answer: (authed: boolean) => Response | Promise<Response> | undefined): DiscoveryIo =>
    realIo(tmp, {
      fetch: (async (_url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const res = await answer(headers.authorization !== undefined);
        if (res === undefined) throw new TypeError('fetch failed');
        return res;
      }) as unknown as typeof fetch,
    });
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('accepts a service that refuses the anonymous ask and answers the authenticated one', async () => {
    const io = stub((authed) => (authed ? json(200, { ok: true }) : json(401, { error: 'unauthorized' })));
    expect(await probe(io, launch)).toBe(true);
  });

  it('refuses a port that answers 200 to ANYONE — the stale-file case, not this service', async () => {
    expect(await probe(stub(() => json(200, { ok: true })), launch)).toBe(false);
  });

  it('refuses a port nothing is listening on', async () => {
    expect(await probe(stub(() => undefined), launch)).toBe(false);
  });

  it('refuses the right shape with the wrong token: 401, then 401 again', async () => {
    expect(await probe(stub(() => json(401, { error: 'unauthorized' })), launch)).toBe(false);
  });

  it('refuses a body that is not {ok:true}, and one that is not JSON at all', async () => {
    for (const authenticated of [
      json(200, { ok: false }),
      json(200, {}),
      json(200, null),
      new Response('<html>', { status: 200 }),
    ]) {
      const io = stub((authed) => (authed ? authenticated : json(401, {})));
      expect(await probe(io, launch)).toBe(false);
    }
  });
});

describe('waitForService', () => {
  it('stops as soon as the signal aborts, instead of waiting out the deadline', async () => {
    // The real case: the engine could not start at all, so it is dead in milliseconds. Found by
    // running it — the window sat on "Starting the service…" for the full 45 seconds.
    let sleeps = 0; // one per poll round, so this counts rounds rather than file reads
    const died = new AbortController();
    const io = realIo(tmp, {
      now: () => 0, // the deadline never arrives; only the signal can end this
      sleep: async () => { sleeps += 1; },
      readFile: async () => { died.abort(); throw new Error('ENOENT'); },
    });
    expect(await waitForService(io, 45_000, 150, died.signal)).toBeUndefined();
    expect(sleeps).toBe(0);
  });

  it('still attaches to a service that answered before the signal aborted', async () => {
    // A child that writes its files, serves, and then exits is still worth attaching to for as
    // long as it answers: the probe decides, not the exit.
    const died = new AbortController();
    died.abort();
    const launch: Launch = { port: 61000, token: 'a'.repeat(64) };
    await fs.writeFile(path.join(tmp, 'port'), String(launch.port));
    await fs.writeFile(path.join(tmp, 'token'), launch.token);
    const io = realIo(tmp, {
      fetch: (async (_u: string, init?: RequestInit) => {
        const authed = ((init?.headers ?? {}) as Record<string, string>).authorization !== undefined;
        return new Response(JSON.stringify({ ok: true }), { status: authed ? 200 : 401 });
      }) as unknown as typeof fetch,
    });
    expect(await waitForService(io, 45_000, 150, died.signal)).toEqual(launch);
  });

  it('gives up at the deadline rather than polling for ever', async () => {
    let calls = 0;
    const io = realIo(tmp, {
      now: () => calls * 100,
      readFile: async () => { calls += 1; throw new Error('ENOENT'); },
    });
    expect(await waitForService(io, 500)).toBeUndefined();
    // now() is read twice per attempt; what matters is that it stopped, not the exact count.
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(50);
  });
});

describe('isServiceUrl', () => {
  const launch: Launch = { port: 60133, token: 'a'.repeat(64) };

  it('allows the service and nothing that merely starts with its text', () => {
    expect(isServiceUrl('http://127.0.0.1:60133/', launch)).toBe(true);
    expect(isServiceUrl('http://127.0.0.1:60133/page/boot.js', launch)).toBe(true);
    expect(isServiceUrl(`http://127.0.0.1:60133/#token=${launch.token}`, launch)).toBe(true);
    // A host that CONTAINS the origin's text. A prefix comparison would have let this through.
    expect(isServiceUrl('http://127.0.0.1:60133.example.com/', launch)).toBe(false);
    // A port that starts with the right digits.
    expect(isServiceUrl('http://127.0.0.1:601330/', launch)).toBe(false);
    expect(isServiceUrl('http://127.0.0.1:6013/', launch)).toBe(false);
  });

  it('refuses every other scheme, including https and the ones a page could compose', () => {
    for (const url of [
      'https://127.0.0.1:60133/',
      'file:///etc/passwd',
      'data:text/html,<script>1</script>',
      'javascript:alert(1)',
      'about:blank',
      'ws://127.0.0.1:60133/',
      'http://evil.example.com/',
      'not a url',
      '',
    ]) {
      expect(isServiceUrl(url, launch), url).toBe(false);
    }
  });

  it('refuses localhost, which the engine itself refuses as a Host for the same reason', () => {
    // After DNS rebinding a browser presents an attacker-controlled name while reaching loopback;
    // `isAllowedHost` in the engine accepts only the literal bound address, and so does this.
    expect(isServiceUrl('http://localhost:60133/', launch)).toBe(false);
    expect(isServiceUrl('http://[::1]:60133/', launch)).toBe(false);
  });
});

describe('windowUrl', () => {
  const launch: Launch = { port: 60133, token: 'b'.repeat(64) };

  it('puts the token in the FRAGMENT, which is never sent to a server', () => {
    const url = new URL(windowUrl(launch));
    expect(url.origin).toBe(origin(launch));
    expect(url.search).toBe('');
    expect(url.hash).toBe(`#token=${launch.token}`);
    // The one thing that must never be true: a token in the query, which every logger writes down.
    expect(windowUrl(launch)).not.toContain(`?token=`);
  });

  it('is at the same origin the lockdown allows, so the window can actually load it', () => {
    expect(isServiceUrl(windowUrl(launch), launch)).toBe(true);
  });
});

/**
 * The discovery contract against the REAL engine, not a stand-in.
 *
 * Everything above pins the app's half. This pins that the two halves meet: the service the engine
 * starts is one `attach` finds, by the files the engine writes, with the probe the app makes — and
 * that the URL the window is handed authenticates against it the way a browser's does.
 *
 * It is the test that would have caught the engine changing its health route, its launch files or
 * its 401 behaviour, none of which the app can see from its own package.
 */
describe('against a real engine service', () => {
  let svc: Awaited<ReturnType<typeof start>> | undefined;
  afterEach(async () => { await svc?.close(); svc = undefined; });

  const run = async () => {
    const tokenPath = path.join(tmp, 'token');
    const token = await issueToken(tokenPath);
    svc = await start({ tokenPath, bindHost: '127.0.0.1', port: 0 });
    await fs.writeFile(path.join(tmp, 'port'), `${svc.port}\n`);
    return { token, port: svc.port };
  };

  it('finds a running service by its own launch files', async () => {
    const { token, port } = await run();
    expect(await attach(realIo(tmp))).toEqual({ port, token });
  });

  it('does not find it once it has stopped, though both files are still sitting there', async () => {
    await run();
    await svc?.close();
    svc = undefined;
    expect(await readLaunchFiles(realIo(tmp))).toBeDefined();
    expect(await attach(realIo(tmp))).toBeUndefined();
  });

  it('polls a service that is not up yet and attaches the moment it is', async () => {
    const io = realIo(tmp);
    const started = waitForService(io, 10_000, 10);
    const { token, port } = await run();
    expect(await started).toEqual({ port, token });
  });

  it('refuses a token that is not this launch’s, so a stale token file is not attached to', async () => {
    const { port } = await run();
    expect(await probe(realIo(tmp), { port, token: 'c'.repeat(64) })).toBe(false);
  });

  /**
   * The window is not exempt from authentication and no exemption was added for it. What the
   * window loads is `windowUrl`, whose fragment a browser never sends — so the service sees an
   * anonymous GET / and answers the challenge, exactly as it does for the browser front end. The
   * challenge then re-asks with the bearer, and THAT is the request the app arrives in.
   */
  it('is served the challenge first and the app only with the bearer, as a browser is', async () => {
    const { token } = await run();
    const launch = (await attach(realIo(tmp)))!;
    const url = new URL(windowUrl(launch));
    expect(url.hash.slice(1)).toBe(`token=${token}`);

    // What the browser actually requests: the URL without its fragment.
    const anonymous = await fetch(`${url.origin}${url.pathname}`);
    expect(anonymous.status).toBe(401);
    const challenge = await anonymous.text();
    expect(challenge).toContain('Authenticating');
    expect(challenge).not.toContain('class="rail"');

    const authenticated = await fetch(`${url.origin}${url.pathname}`, {
      headers: { authorization: `Bearer ${new URLSearchParams(url.hash.slice(1)).get('token')}` },
    });
    expect(authenticated.status).toBe(200);
    expect(await authenticated.text()).toContain('class="rail"');
  });
});
