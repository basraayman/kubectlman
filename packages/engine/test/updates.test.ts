import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/download.js';
import { checkForUpdate, ownVersion } from '../src/updates.js';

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
const release = (tag_name: string, more: object = {}): object => ({ tag_name, draft: false, prerelease: true, ...more });

describe('checkForUpdate', () => {
  it('asks GitHub once, for this project, and says nothing about the machine', async () => {
    const { fetch, asked } = answering([release('v0.5.0')]);
    await checkForUpdate(fetch, '0.5.0');
    expect(asked).toEqual(['https://api.github.com/repos/basraayman/kubectlman/releases?per_page=20']);
  });

  it('finds the newest by number, whatever order they come in', async () => {
    const { fetch } = answering([release('v0.9.1'), release('v0.10.0'), release('v0.2.0')]);
    expect(await checkForUpdate(fetch, '0.9.1')).toEqual({
      current: '0.9.1', latest: '0.10.0', newer: true, url: `${PAGE}/tag/v0.10.0`,
    });
  });

  it.each([['0.10.0'], ['0.11.0']])('does not call an older or equal release newer than %s', async (current) => {
    const { fetch } = answering([release('v0.10.0')]);
    expect((await checkForUpdate(fetch, current)).newer).toBe(false);
  });

  it('ignores drafts and tags that are not a version', async () => {
    const { fetch } = answering([release('v9.0.0', { draft: true }), release('v8.0.0/../../evil'), release('nightly'), release('v0.5.0')]);
    expect((await checkForUpdate(fetch, '0.4.0')).latest).toBe('0.5.0');
  });

  it.each([
    ['a refusal', answering('', 403).fetch, /403/],
    ['no releases', answering([]).fetch, /no releases/],
    ['something that is not a list', answering({ message: 'hello' }).fetch, /no releases/],
    ['something that is not JSON', answering('<html>').fetch, /could not be read/],
    ['no network', (async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND', message: 'nope' } }); }) as FetchLike, /could not reach api\.github\.com: ENOTFOUND/],
  ])('gives a reason for %s', async (_what, fetch, reason) => {
    await expect(checkForUpdate(fetch, '0.5.0')).rejects.toThrow(reason);
  });
});

it('knows its own version', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  expect(await ownVersion()).toBe(pkg.version);
});
