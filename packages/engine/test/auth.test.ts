import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { issueToken, isAllowedHost, isAllowedOrigin } from '../src/auth.js';
import { dataDir, defaultTokenPath } from '../src/paths.js';
import { createService, start } from '../src/service.js';

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-auth-'));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('issueToken', () => {
  // Windows fs.chmod cannot express 0600. The substitute protection there is the
  // default ACL on %LOCALAPPDATA%, which Node cannot assert, so it is unverified.
  it.skipIf(process.platform === 'win32')('writes a 64-char hex token with mode 0600', async () => {
    const token = await issueToken(path.join(tmp, 'token'));
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(await fs.readFile(path.join(tmp, 'token'), 'utf8')).toBe(token);
    expect((await fs.stat(path.join(tmp, 'token'))).mode & 0o777).toBe(0o600);
  });

  it('issues a fresh, different token when a token file already exists', async () => {
    const p = path.join(tmp, 'token');
    const first = await issueToken(p);
    const second = await issueToken(p);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(await fs.readFile(p, 'utf8')).toBe(second);
  });

  it('creates the parent directory when it is missing', async () => {
    const p = path.join(tmp, 'a', 'b', 'token');
    const token = await issueToken(p);
    expect(await fs.readFile(p, 'utf8')).toBe(token);
  });

  // Symlink creation needs elevated privilege on Windows.
  it.skipIf(process.platform === 'win32')(
    'never writes through a symlink planted at the token path',
    async () => {
      const victim = path.join(tmp, 'victim');
      await fs.writeFile(victim, 'precious');
      const p = path.join(tmp, 'token');
      await fs.symlink(victim, p);
      const token = await issueToken(p);
      expect(await fs.readFile(victim, 'utf8')).toBe('precious');
      expect((await fs.lstat(p)).isSymbolicLink()).toBe(false);
      expect(await fs.readFile(p, 'utf8')).toBe(token);
    },
  );
});

describe('dataDir', () => {
  it('darwin uses Application Support', () => {
    expect(dataDir({}, 'darwin', '/Users/u')).toBe(
      path.join('/Users/u', 'Library', 'Application Support', 'kubectlman'),
    );
  });
  it('win32 uses LOCALAPPDATA, falling back to AppData/Local', () => {
    expect(dataDir({ LOCALAPPDATA: 'C:\\L' }, 'win32', '/h')).toBe(path.join('C:\\L', 'kubectlman'));
    expect(dataDir({}, 'win32', '/h')).toBe(path.join('/h', 'AppData', 'Local', 'kubectlman'));
  });
  it('other platforms use XDG_DATA_HOME, falling back to ~/.local/share', () => {
    expect(dataDir({ XDG_DATA_HOME: '/x' }, 'linux', '/h')).toBe(path.join('/x', 'kubectlman'));
    expect(dataDir({}, 'linux', '/h')).toBe(path.join('/h', '.local', 'share', 'kubectlman'));
  });
  it('KUBECTLMAN_DATA overrides the platform default on every platform', () => {
    expect(dataDir({ KUBECTLMAN_DATA: '/scratch/km' }, 'darwin', '/Users/u')).toBe('/scratch/km');
    expect(dataDir({ KUBECTLMAN_DATA: '/scratch/km' }, 'linux', '/h')).toBe('/scratch/km');
    expect(dataDir({ KUBECTLMAN_DATA: 'C:\\scratch' }, 'win32', '/h')).toBe('C:\\scratch');
  });

  it('KUBECTLMAN_DATA wins over XDG_DATA_HOME and LOCALAPPDATA', () => {
    expect(dataDir({ KUBECTLMAN_DATA: '/scratch', XDG_DATA_HOME: '/x' }, 'linux', '/h')).toBe(
      '/scratch',
    );
    expect(dataDir({ KUBECTLMAN_DATA: 'C:\\s', LOCALAPPDATA: 'C:\\L' }, 'win32', '/h')).toBe(
      'C:\\s',
    );
  });

  it('an empty or whitespace KUBECTLMAN_DATA is ignored, not obeyed', () => {
    expect(dataDir({ KUBECTLMAN_DATA: '' }, 'linux', '/h')).toBe(
      path.join('/h', '.local', 'share', 'kubectlman'),
    );
    expect(dataDir({ KUBECTLMAN_DATA: '   ' }, 'linux', '/h')).toBe(
      path.join('/h', '.local', 'share', 'kubectlman'),
    );
  });

  // Falling back to the real directory would be the dangerous outcome: the caller asked for
  // isolation, and silently writing the launch token and grants into the directory they were
  // trying to stay out of is how a scratch instance clobbers a real one.
  it('a relative KUBECTLMAN_DATA throws rather than falling back to the real directory', () => {
    expect(() => dataDir({ KUBECTLMAN_DATA: 'scratch' }, 'linux', '/h')).toThrow(
      /KUBECTLMAN_DATA/,
    );
    expect(() => dataDir({ KUBECTLMAN_DATA: './scratch' }, 'darwin', '/h')).toThrow();
  });

  // The bug class that shipped three times here: Windows reads a drive-less rooted path against
  // the process's own current drive, so it names a different directory depending on where the
  // process happens to be standing.
  it('a drive-less rooted path is refused on Windows and accepted on POSIX', () => {
    expect(() => dataDir({ KUBECTLMAN_DATA: '\\scratch' }, 'win32', '/h')).toThrow(
      /KUBECTLMAN_DATA/,
    );
    expect(dataDir({ KUBECTLMAN_DATA: '/scratch' }, 'linux', '/h')).toBe('/scratch');
  });

  it('defaultTokenPath puts the token inside dataDir', () => {
    expect(defaultTokenPath({}, 'linux', '/h')).toBe(
      path.join('/h', '.local', 'share', 'kubectlman', 'token'),
    );
  });
});

describe('isAllowedHost', () => {
  it.each([
    ['127.0.0.1:7777', true],
    ['localhost:7777', false],
    ['evil.example', false],
    ['127.0.0.1:9999', false],
    [undefined, false],
  ])('%s -> %s', (host, ok) => expect(isAllowedHost(host as string, 7777)).toBe(ok));
});

describe('isAllowedOrigin', () => {
  it.each([
    // The service's own page, which is the only web origin that may call it.
    ['http://127.0.0.1:7777', true],
    // Absent (a non-browser client, or a same-origin GET) and opaque, as before.
    [undefined, true],
    ['null', true],
    // Everything else, including the same page over https, another port, and the name form that
    // a DNS rebind would present.
    ['https://127.0.0.1:7777', false],
    ['http://127.0.0.1:9999', false],
    ['http://localhost:7777', false],
    ['https://evil.example', false],
    ['http://127.0.0.1:7777.evil.example', false],
  ])('%s -> %s', (origin, ok) => expect(isAllowedOrigin(origin as string, 7777)).toBe(ok));
});

describe('service auth', () => {
  let app: FastifyInstance;
  let token: string;
  const goodHost = () => `127.0.0.1:${(app.server.address() as { port: number }).port}`;

  beforeEach(async () => {
    const tokenPath = path.join(tmp, 'token');
    token = await issueToken(tokenPath);
    app = createService({ tokenPath, bindHost: '127.0.0.1' });
    await app.listen({ host: '127.0.0.1', port: 0 });
  });
  afterEach(async () => {
    await app.close();
  });

  const get = (headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: '/healthz', headers });

  it('rejects a request with no bearer token with 401', async () => {
    const res = await get({ host: goodHost() });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a wrong bearer token with 401', async () => {
    const res = await get({ host: goodHost(), authorization: `Bearer ${'0'.repeat(64)}` });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a correct token with a foreign Host header with 403', async () => {
    const res = await get({ host: 'evil.example', authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a request whose Origin is a web page with 403', async () => {
    const res = await get({
      host: goodHost(),
      authorization: `Bearer ${token}`,
      origin: 'https://evil.example',
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts a correct token with the bound Host and no Origin on GET /healthz', async () => {
    const res = await get({ host: goodHost(), authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('serves over a real loopback socket', async () => {
    const res = await fetch(`http://${goodHost()}/healthz`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('start', () => {
  it('binds exactly 127.0.0.1, serves /healthz over the socket, and close() frees the port', async () => {
    const tokenPath = path.join(tmp, 'token');
    const token = await issueToken(tokenPath);
    const svc = await start({ tokenPath, bindHost: '127.0.0.1' });
    try {
      expect(svc.address).toBe('127.0.0.1');
      expect(svc.url).toBe(`http://127.0.0.1:${svc.port}`);
      const res = await fetch(`${svc.url}/healthz`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await svc.close();
    }
    const again = await start({ tokenPath, bindHost: '127.0.0.1', port: svc.port });
    expect(again.port).toBe(svc.port);
    await again.close();
  });
});
