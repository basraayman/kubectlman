import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/download.js';
import { checkForUpdate, createUpdater, installerFor, openLinkWith, openWith, ownVersion, type Updater } from '../src/updates.js';

const PAGE = 'https://github.com/basraayman/kubectlman/releases';

function answering(body: unknown, status = 200): { fetch: FetchLike; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url) => {
      asked.push(url);
      return { ok: status === 200, status, bytes: async () => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) };
    },
  };
}
const MAC = 'mac-arm64.dmg';
const release = (tag_name: string, more: object = {}): object => ({ tag_name, draft: false, prerelease: true, ...more });

describe('checkForUpdate', () => {
  it('asks GitHub once, for this project, and says nothing about the machine', async () => {
    const { fetch, asked } = answering([release('v0.5.0')]);
    await checkForUpdate(fetch, '0.5.0', MAC);
    expect(asked).toEqual(['https://api.github.com/repos/basraayman/kubectlman/releases?per_page=20']);
  });

  it('finds the newest by number, whatever order they come in', async () => {
    const { fetch } = answering([release('v0.9.1'), release('v0.10.0'), release('v0.2.0')]);
    expect(await checkForUpdate(fetch, '0.9.1', MAC)).toEqual({
      current: '0.9.1', latest: '0.10.0', newer: true, url: `${PAGE}/tag/v0.10.0`,
    });
  });

  it.each([['0.10.0'], ['0.11.0']])('does not call an older or equal release newer than %s', async (current) => {
    const { fetch } = answering([release('v0.10.0')]);
    expect((await checkForUpdate(fetch, current, MAC)).newer).toBe(false);
  });

  it('ignores drafts and tags that are not a version', async () => {
    const { fetch } = answering([release('v9.0.0', { draft: true }), release('v8.0.0/../../evil'), release('nightly'), release('v0.5.0')]);
    expect((await checkForUpdate(fetch, '0.4.0', MAC)).latest).toBe('0.5.0');
  });

  const sum = 'a'.repeat(64);
  const asset = (name: string, more: object = {}): object => ({ name, size: 160, digest: `sha256:${sum}`, ...more });

  it('names the installer for this machine, with what GitHub says of its size and content', async () => {
    const { fetch } = answering([release('v0.6.0', { assets: [
      asset('kubectlman-0.6.0-mac-x64.dmg'), asset('kubectlman-0.6.0-mac-arm64.dmg'), asset('kubectlman-0.6.0-win-x64.exe'),
    ] })]);
    expect((await checkForUpdate(fetch, '0.5.0', MAC)).installer).toEqual({ name: 'kubectlman-0.6.0-mac-arm64.dmg', size: 160, sha256: sum });
  });

  it.each([
    ['the release has none for this machine', [asset('kubectlman-0.6.0-win-x64.exe')], MAC],
    ['there is none for a machine like this', [asset('kubectlman-0.6.0-mac-arm64.dmg')], undefined],
    ['nothing says what is in it', [asset('kubectlman-0.6.0-mac-arm64.dmg', { digest: null })], MAC],
    ['it is far too big to be one', [asset('kubectlman-0.6.0-mac-arm64.dmg', { size: 9e9 })], MAC],
    ['the list of files is not a list', 'no', MAC],
  ])('names no installer when %s', async (_why, assets, suffix) => {
    const { fetch } = answering([release('v0.6.0', { assets })]);
    const update = await checkForUpdate(fetch, '0.5.0', suffix);
    expect([update.newer, 'installer' in update]).toEqual([true, false]);
  });

  it('says what is new, from the list the release starts with', async () => {
    const body = '- **From a table:** run `get pods` and press **Map**.\r\n- The 2nd, with 2 * 3 in it.\r\n\r\nPlease update.\r\n\r\n- Not this one.\r\n';
    const { fetch } = answering([release('v0.6.0', { body }), release('v0.5.1', { body: '- An older one.' })]);
    expect((await checkForUpdate(fetch, '0.5.0', MAC)).changes).toEqual([
      [{ text: 'From a table:', as: 'strong' }, { text: ' run ' }, { text: 'get pods', as: 'code' }, { text: ' and press ' }, { text: 'Map', as: 'strong' }, { text: '.' }],
      [{ text: 'The 2nd, with 2 * 3 in it.' }],
    ]);
  });

  it.each([
    ['nothing', undefined], ['null', null], ['no words', ''], ['something else first', 'Please update.\n\n- A list.'], ['a line across', '---\n- A list.'], ['something that is not text', { a: 1 }],
  ])('has no list of what is new when the release says %s', async (_what, body) => {
    const { fetch } = answering([release('v0.6.0', { body })]);
    expect('changes' in await checkForUpdate(fetch, '0.5.0', MAC)).toBe(false);
  });

  it('takes a release that is nothing but its list', async () => {
    const { fetch } = answering([release('v0.6.0', { body: '- One.\n- Two.' })]);
    expect((await checkForUpdate(fetch, '0.5.0', MAC)).changes).toEqual([[{ text: 'One.' }], [{ text: 'Two.' }]]);
  });

  it('keeps what is new short, whatever the release says', async () => {
    const { fetch } = answering([release('v0.6.0', { body: `- ${'long '.repeat(200)}\n${'- another\n'.repeat(50)}` })]);
    const changes = (await checkForUpdate(fetch, '0.5.0', MAC)).changes!;
    expect(changes.length).toBe(5);
    expect(changes[0]![0]!.text).toMatch(/^long .{295}…$/);
  });

  it.each([
    ['a refusal', answering('', 403).fetch, /403/],
    ['no releases', answering([]).fetch, /no releases/],
    ['something that is not a list', answering({ message: 'hello' }).fetch, /no releases/],
    ['something that is not JSON', answering('<html>').fetch, /could not be read/],
    ['no network', (async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND', message: 'nope' } }); }) as FetchLike, /could not reach api\.github\.com: ENOTFOUND/],
  ])('gives a reason for %s', async (_what, fetch, reason) => {
    await expect(checkForUpdate(fetch, '0.5.0', MAC)).rejects.toThrow(reason);
  });
});

it('knows its own version', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  expect(await ownVersion()).toBe(pkg.version);
});

describe('installerFor', () => {
  const host = { platform: 'linux' as NodeJS.Platform, arch: 'x64', cpu: 'Intel', appImage: false, has: (_file: string) => false };
  it('is the one for the processor in a Mac, also when this is the Intel version on Apple Silicon', () => {
    expect(installerFor({ ...host, platform: 'darwin', arch: 'arm64', cpu: 'Apple M5 Max' })).toBe('mac-arm64.dmg');
    expect(installerFor({ ...host, platform: 'darwin', cpu: 'VirtualApple @ 2.50GHz' })).toBe('mac-arm64.dmg');
    expect(installerFor({ ...host, platform: 'darwin', cpu: 'Intel(R) Core(TM) i7' })).toBe('mac-x64.dmg');
  });
  it('is the installer on Windows, and on Linux what this system installs', () => {
    expect(installerFor({ ...host, platform: 'win32' })).toBe('win-x64.exe');
    expect(installerFor({ ...host, has: (f) => f === '/usr/bin/dpkg' })).toBe('linux-amd64.deb');
    expect(installerFor({ ...host, has: (f) => f === '/usr/bin/rpm' })).toBe('linux-x86_64.rpm');
    expect(installerFor({ ...host, appImage: true, has: () => true })).toBe('linux-x86_64.AppImage');
    expect(installerFor(host)).toBe('linux-x86_64.AppImage');
  });
  it('is nothing where there is no build', () => {
    expect(installerFor({ ...host, arch: 'arm64' })).toBeUndefined();
    expect(installerFor({ ...host, platform: 'freebsd' })).toBeUndefined();
  });
});

describe('openLinkWith', () => {
  it('hands the address to the system as one word, and to no shell', () => {
    const link = 'https://login.example.com/device?code=1,2&then=3';
    expect(openLinkWith('darwin', link, {})).toEqual(['/usr/bin/open', [link]]);
    expect(openLinkWith('linux', link, {})).toEqual(['/usr/bin/xdg-open', [link]]);
    expect(openLinkWith('win32', link, { SystemRoot: 'D:\\Windows' })).toEqual(['D:\\Windows\\System32\\rundll32.exe', ['url.dll,FileProtocolHandler', link]]);
  });
});

describe('openWith', () => {
  it('opens the installer the way a double-click would, and on Linux the folder it is in', () => {
    expect(openWith('darwin', '/Users/me/Downloads/k.dmg', {})).toEqual(['/usr/bin/open', ['/Users/me/Downloads/k.dmg']]);
    expect(openWith('win32', 'C:\\Users\\My Name\\Downloads\\k.exe', { SystemRoot: 'D:\\Windows' }))
      .toEqual(['D:\\Windows\\explorer.exe', ['C:\\Users\\My Name\\Downloads\\k.exe']]);
    expect(openWith('linux', '/home/me/Downloads/k.deb', {})).toEqual(['/usr/bin/xdg-open', ['/home/me/Downloads']]);
  });
});

describe('downloading an update', () => {
  const NAME = 'kubectlman-0.6.0-mac-arm64.dmg';
  const content = Buffer.from('an installer, in more than one piece');
  let dir: string;
  let opened: string[];
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-update-')); opened = []; });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  /** GitHub, answering for one release, and sending `sent` for its installer. */
  const github = ({ sent = content, from = 'https://release-assets.githubusercontent.com/x', status = 200, before = async () => {} }:
    { sent?: Buffer; from?: string; status?: number; before?: () => Promise<void> } = {}): { fetch: FetchLike; asked: string[] } => {
    const asked: string[] = [];
    const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
    const list = [release('v0.6.0', { assets: [{ name: NAME, size: content.length, digest }] })];
    return {
      asked,
      fetch: async (url) => {
        asked.push(url);
        if (url.includes('api.github.com')) return { ok: true, status: 200, bytes: async () => Buffer.from(JSON.stringify(list)) };
        return {
          ok: status === 200, status, url: from, bytes: async () => sent,
          stream: async function* () { yield sent.subarray(0, 10); await before(); yield sent.subarray(10); },
        };
      },
    };
  };
  const updater = (fetch: FetchLike, version = '0.5.0'): Updater => createUpdater({
    version, fetch, dir, suffix: MAC, platform: 'darwin', open: async (file) => { opened.push(file); },
  });
  const settled = async (u: Updater): Promise<NonNullable<ReturnType<Updater['status']>['download']>> => {
    await expect.poll(() => u.status().download?.state).not.toBe('running');
    return u.status().download!;
  };
  const inside = async (): Promise<string[]> => (await fs.readdir(dir)).sort();

  it('puts the installer in the folder, says how far it is, and opens it when asked', async () => {
    let go = (): void => {};
    const { fetch, asked } = github({ before: () => new Promise((r) => { go = r; }) });
    const u = updater(fetch);
    expect(u.status()).toEqual({});
    const update = await u.check();
    expect(u.status()).toEqual({ update });
    u.download();
    await expect.poll(() => u.status().download).toEqual({ version: '0.6.0', state: 'running', received: 10, size: content.length });
    // Not under its own name before all of it is there.
    expect(await inside()).not.toContain(NAME);
    await expect(u.open()).rejects.toThrow(/not been downloaded/);
    u.download();
    go();
    expect(await settled(u)).toMatchObject({ state: 'ready', received: content.length, file: path.join(dir, NAME) });
    expect(asked).toEqual([expect.stringContaining('api.github.com'), `https://github.com/basraayman/kubectlman/releases/download/v0.6.0/${NAME}`]);
    expect([await inside(), await readFile(path.join(dir, NAME))]).toEqual([[NAME], content]);
    expect(opened).toEqual([]);
    await u.open();
    expect(opened).toEqual([path.join(dir, NAME)]);
  });

  it.each([
    ['what arrived is not what GitHub has', { sent: Buffer.from('an installer, but not the same one!!') }, /not the file GitHub has/],
    ['more arrives than there is', { sent: Buffer.concat([content, content]) }, /exceeds/],
    ['it comes from somewhere else', { from: 'https://example.com/x' }, /untrusted/],
    ['it is not there', { status: 404 }, /404/],
    ['the connection breaks', { before: async () => { throw new Error('reset'); } }, /reset/],
  ])('leaves nothing behind when %s', async (_what, how, reason) => {
    const u = updater(github(how).fetch);
    await u.check();
    u.download();
    expect(await settled(u)).toMatchObject({ state: 'failed', reason: expect.stringMatching(reason) });
    expect(await inside()).toEqual([]);
    await expect(u.open()).rejects.toThrow(/not been downloaded/);
  });

  it('can be tried again', async () => {
    let broken = true;
    const u = updater(github({ before: async () => { if (broken) throw new Error('reset'); } }).fetch);
    await u.check();
    u.download();
    expect((await settled(u)).state).toBe('failed');
    broken = false;
    u.download();
    expect((await settled(u)).state).toBe('ready');
  });

  it('does not fetch what is already there, and replaces what is only half of it', async () => {
    const { fetch, asked } = github();
    await fs.writeFile(path.join(dir, NAME), content);
    const u = updater(fetch);
    await u.check();
    u.download();
    expect([(await settled(u)).state, asked.length]).toEqual(['ready', 1]);
    await fs.writeFile(path.join(dir, NAME), content.subarray(0, 9));
    const again = updater(fetch);
    await again.check();
    again.download();
    expect([(await settled(again)).state, await readFile(path.join(dir, NAME))]).toEqual(['ready', content]);
  });

  it('does not open a file that was changed after it was checked', async () => {
    const u = updater(github().fetch);
    await u.check();
    u.download();
    await settled(u);
    await fs.writeFile(path.join(dir, NAME), 'something else');
    await expect(u.open()).rejects.toThrow(/changed/);
    expect(opened).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('does not write through a link that has its name', async () => {
    const elsewhere = path.join(dir, 'mine.txt');
    await fs.writeFile(elsewhere, 'mine');
    await fs.symlink(elsewhere, path.join(dir, NAME));
    const u = updater(github().fetch);
    await u.check();
    u.download();
    expect(await settled(u)).toMatchObject({ state: 'failed', reason: expect.stringMatching(/not a file/) });
    expect(await readFile(elsewhere, 'utf8')).toBe('mine');
  });

  it('clears away what a download that was cut off by quitting left behind', async () => {
    await fs.mkdir(path.join(dir, '.kubectlman-update'));
    await fs.writeFile(path.join(dir, '.kubectlman-update', NAME), 'half of');
    await fs.writeFile(path.join(dir, 'mine.txt'), 'mine');
    const u = updater(github().fetch);
    await u.check();
    u.download();
    expect((await settled(u)).state).toBe('ready');
    expect(await inside()).toEqual([NAME, 'mine.txt']);
  });

  it('takes the half that is there with it when the app quits', async () => {
    const before = process.listeners('exit');
    let go = (): void => {};
    const u = updater(github({ before: () => new Promise((r) => { go = r; }) }).fetch);
    await u.check();
    u.download();
    await expect.poll(() => u.status().download?.received).toBe(10);
    expect(await inside()).toHaveLength(1);
    for (const quit of process.listeners('exit').filter((l) => !before.includes(l))) quit.call(process, 0);
    expect(await inside()).toEqual([]);
    go();
    await settled(u);
    expect(process.listeners('exit')).toEqual(before);
  });

  it('says nothing of a download once a later check has found something newer', async () => {
    let latest = '0.6.0';
    const { fetch } = github();
    const u = updater(async (url, opts) => {
      const res = await fetch(url, opts);
      return url.includes('api.github.com') ? { ...res, bytes: async () => Buffer.from((await res.bytes()).toString().replaceAll('0.6.0', latest)) } : res;
    });
    await u.check();
    u.download();
    await settled(u);
    latest = '0.6.1';
    const update = await u.check();
    expect(u.status()).toEqual({ update });
    await expect(u.open()).rejects.toThrow(/not been downloaded/);
  });

  it('has nothing to download before a check, or when this is the newest', async () => {
    const u = updater(github().fetch, '0.6.0');
    expect(() => u.download()).toThrow(/nothing to download/);
    await u.check();
    expect(() => u.download()).toThrow(/nothing to download/);
  });
});

/** One list, in three places: the top of the README, the top of the release, and the app. */
describe('what is new in this version', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const notes = (from = root): { status: number | null; stdout: string; stderr: string } =>
    spawnSync(process.execPath, [path.join(root, 'scripts', 'release-notes.mjs'), from], { input: 'Please update.\n\n- A list further down.\n', encoding: 'utf8' });
  const from = async (readme: string): Promise<ReturnType<typeof notes>> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-notes-'));
    try {
      await fs.writeFile(path.join(dir, 'package.json'), '{"version":"1.2.3"}');
      await fs.writeFile(path.join(dir, 'README.md'), readme);
      return notes(dir);
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  };

  it('goes from the README to the release and into the app, in five points at most', async () => {
    const { stdout, stderr } = notes();
    expect(stderr).toBe('');
    expect(stdout).toMatch(/^- .*\n\nPlease update\.\n\n- A list further down\.\n$/s);
    const points = stdout.split('\n\n')[0]!.split('\n');
    expect(points.length).toBeLessThanOrEqual(5);
    const { fetch } = answering([release('v99.0.0', { body: stdout })]);
    const { changes } = await checkForUpdate(fetch, '0.5.0', MAC);
    // All of each point, and no marks that the app shows as they are.
    expect(changes!.map((point) => point.map(({ text }) => text).join(''))).toEqual(points.map((p) => p.slice(2).replaceAll('**', '').replaceAll('`', '')));
    expect(changes!.flat().filter(({ text }) => /[*`\]<…]/.test(text))).toEqual([]);
  });

  it.each([
    ['is about another version', '# k\n\n## New in 1.2.2\n\n- One.\n'],
    ['is not there', '# k\n\n## Install\n\n- One.\n'],
    ['has no points', '# k\n\n## New in 1.2.3\n\nWords.\n\n- One.\n'],
  ])('stops a release when the list in the README %s', async (_what, readme) => {
    const { status, stdout, stderr } = await from(readme);
    expect([status, stdout]).toEqual([1, '']);
    expect(stderr).toMatch(/README\.md .*New in 1\.2\.3/);
  });

  it('puts a point that goes on on the next line on one line, on Windows too', async () => {
    const { stdout } = await from('# k\r\n\r\n## New in 1.2.3\r\n\r\n- One\r\n  goes on.\r\n- Two.\r\n\r\nWords.\r\n');
    expect(stdout).toBe('- One goes on.\n- Two.\n\nPlease update.\n\n- A list further down.\n');
  });
});
