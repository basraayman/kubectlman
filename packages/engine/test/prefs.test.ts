import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultPrefs, effectiveIngestLimit, MAX_INGEST_CEILING, parseChoice, parsePrefs, PREFS_FILE,
  readPrefs, writePrefs,
} from '../src/prefs.js';
import { MAX_KEEP } from '../src/store.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kcm-prefs-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const file = () => path.join(dir, PREFS_FILE);
const write = (text: string) => fs.writeFile(file(), text);

describe('defaultPrefs', () => {
  it('follows the system theme and keeps the store default', () => {
    expect(defaultPrefs()).toEqual({
      schema: 1, appearance: 'system', keep: MAX_KEEP, kubectl: {}, environment: null, target: null,
      ingestLimit: 'all', panels: { rail: 264, cluster: 55, bottom: 30, open: null }, wrapLogs: true, mapLegend: true,
      checkUpdates: false, suggestKeys: null,
    });
  });
});

describe('parseChoice', () => {
  it('accepts the three kinds', () => {
    expect(parseChoice({ kind: 'latest' })).toEqual({ kind: 'latest' });
    expect(parseChoice({ kind: 'version', version: 'v1.37.4' })).toEqual({ kind: 'version', version: 'v1.37.4' });
    for (const [platform, p] of [['linux', '/usr/local/bin/kubectl'], ['win32', 'C:\\bin\\kubectl.exe']] as const) {
      expect(parseChoice({ kind: 'path', path: p }, platform)).toEqual({ kind: 'path', path: p });
    }
  });

  /**
   * `platform` is a parameter for the reason `isRelativeFilePath` and `isUsableCwd` have one: a
   * stored path is read on the machine that wrote it, so the Windows branch has to be exercised
   * from a POSIX machine and the POSIX branch from Windows. A fixture with one hardcoded spelling
   * tests whichever branch the CI leg happens to be standing on, which is how a POSIX literal in
   * this file failed on Windows only.
   */
  it('judges a stored path by the platform it will be read on, not the one it was written on', () => {
    // Rooted but drive-less: `path.win32.isAbsolute` says yes, Windows reads it off the CURRENT
    // DRIVE, and Go's `filepath.IsAbs` refuses it outright.
    for (const p of ['/usr/local/bin/kubectl', '\\bin\\kubectl.exe']) {
      expect(parseChoice({ kind: 'path', path: p }, 'win32')).toBeUndefined();
    }
    for (const p of ['C:\\bin\\kubectl.exe', 'C:/bin/kubectl.exe', '\\\\host\\share\\kubectl.exe']) {
      expect(parseChoice({ kind: 'path', path: p }, 'win32')).toEqual({ kind: 'path', path: p });
      expect(parseChoice({ kind: 'path', path: p }, 'linux')).toBeUndefined();
    }
  });

  it('drops everything it cannot vouch for', () => {
    for (const bad of [undefined, null, 42, 'latest', [], {}, { kind: 'other' },
      { kind: 'version' }, { kind: 'version', version: 'v1.37' }, { kind: 'version', version: 'latest' },
      { kind: 'version', version: 'v1.37.4-rc.1' }, { kind: 'version', version: '../../etc' },
      { kind: 'path' }, { kind: 'path', path: 'kubectl' }, { kind: 'path', path: './kubectl' }]) {
      expect(parseChoice(bad)).toBeUndefined();
    }
  });

  it('keeps no extra field a caller sent', () => {
    expect(parseChoice({ kind: 'latest', evil: 1 })).toEqual({ kind: 'latest' });
    expect(parseChoice({ kind: 'version', version: 'v1.37.4', path: '/x' }))
      .toEqual({ kind: 'version', version: 'v1.37.4' });
  });

  /**
   * The exact Windows trap this repository has been bitten by twice: Node calls a drive-less
   * rooted path absolute and Windows resolves it against the process's CURRENT DRIVE, so it names
   * a different file per drive. This value is handed to `execFile`, so it must name one file.
   *
   * Asserted with an explicit `'win32'`, not under a `skipIf`. A skipped test and a test that
   * passes for the wrong reason are the same thing from two legs away: on POSIX a backslash name
   * is not absolute at ALL, so the default-platform version of this would pass on macOS and Linux
   * however `parseChoice` were written, and the one leg that could tell would be the one that
   * skipped it.
   */
  it('judges a path by namesOneFile, not by path.isAbsolute', () => {
    const windowsRootedNoDrive = '\\Users\\me\\kubectl';
    expect(path.win32.isAbsolute(windowsRootedNoDrive)).toBe(true);
    expect(parseChoice({ kind: 'path', path: windowsRootedNoDrive }, 'win32')).toBeUndefined();
    expect(parseChoice({ kind: 'path', path: windowsRootedNoDrive }, 'linux')).toBeUndefined();
    expect(parseChoice({ kind: 'path', path: 'C:\\tools\\kubectl.exe' }, 'win32'))
      .toEqual({ kind: 'path', path: 'C:\\tools\\kubectl.exe' });
  });
});

describe('parsePrefs', () => {
  it('reads a whole document', () => {
    expect(parsePrefs({
      schema: 1, appearance: 'dark', keep: 20, kubectl: { prod: { kind: 'version', version: 'v1.36.8' } },
      environment: 'prod-1a2b3c', target: 'prod', panels: { rail: 412, cluster: 33.5, bottom: 44, open: 'log' }, wrapLogs: false, mapLegend: false, checkUpdates: true, suggestKeys: ['Ctrl+.', 'Alt+Shift+F2'],
    })).toEqual({
      schema: 1, appearance: 'dark', keep: 20, kubectl: { prod: { kind: 'version', version: 'v1.36.8' } },
      environment: 'prod-1a2b3c', target: 'prod', panels: { rail: 412, cluster: 33.5, bottom: 44, open: 'log' }, ingestLimit: 'all', wrapLogs: false, mapLegend: false,
      checkUpdates: true, suggestKeys: ['Ctrl+.', 'Alt+Shift+F2'],
    });
  });

  it('falls back to the defaults for a non-document or an unknown schema', () => {
    for (const bad of [undefined, null, 'x', [], 42, {}, { schema: 2, appearance: 'dark' }]) {
      expect(parsePrefs(bad)).toEqual(defaultPrefs());
    }
  });

  it('keeps the valid entries and drops only the bad one', () => {
    for (const [platform, good] of [['linux', '/bin/kubectl'], ['win32', 'C:\\bin\\kubectl.exe']] as const) {
      const p = parsePrefs({
        schema: 1,
        kubectl: { a: { kind: 'latest' }, b: { kind: 'version', version: 'nonsense' }, c: { kind: 'path', path: good } },
      }, platform);
      expect([platform, Object.keys(p.kubectl).sort()]).toEqual([platform, ['a', 'c']]);
    }
  });

  it('clamps keep into [1, MAX_KEEP] and ignores a non-number', () => {
    expect(parsePrefs({ schema: 1, keep: 0 }).keep).toBe(1);
    expect(parsePrefs({ schema: 1, keep: -5 }).keep).toBe(1);
    expect(parsePrefs({ schema: 1, keep: 999_999 }).keep).toBe(MAX_KEEP);
    expect(parsePrefs({ schema: 1, keep: 12.7 }).keep).toBe(12);
    expect(parsePrefs({ schema: 1, keep: Number.NaN }).keep).toBe(MAX_KEEP);
    expect(parsePrefs({ schema: 1, keep: '20' }).keep).toBe(MAX_KEEP);
  });

  it('ignores an appearance it does not offer', () => {
    expect(parsePrefs({ schema: 1, appearance: 'solarized' }).appearance).toBe('system');
    expect(parsePrefs({ schema: 1, appearance: 'light' }).appearance).toBe('light');
  });

  it('copies no unknown top-level field', () => {
    const p = parsePrefs({ schema: 1, appearance: 'dark', telemetry: true, token: 'secret' }) as Record<string, unknown>;
    expect(Object.keys(p).sort()).toEqual(['appearance', 'checkUpdates', 'environment', 'ingestLimit', 'keep', 'kubectl', 'mapLegend', 'panels', 'schema', 'suggestKeys', 'target', 'wrapLogs']);
  });

  it('wraps the lines of a log until somebody says not to', () => {
    for (const name of ['wrapLogs', 'mapLegend'] as const) {
      expect(parsePrefs({ schema: 1, [name]: false })[name]).toBe(false);
      for (const raw of [undefined, 'no', 0, null]) expect(parsePrefs({ schema: 1, [name]: raw })[name]).toBe(true);
    }
  });

  it('looks for a newer version at the start only for somebody who said so', () => {
    expect(parsePrefs({ schema: 1, checkUpdates: true }).checkUpdates).toBe(true);
    for (const raw of [undefined, 'true', 1, null]) expect(parsePrefs({ schema: 1, checkUpdates: raw }).checkUpdates).toBe(false);
  });

  it('keeps the keys for suggestions that are keys, and none at all when somebody wants none', () => {
    const kept = (suggestKeys: unknown) => parsePrefs({ schema: 1, suggestKeys }).suggestKeys;
    expect(kept(['Ctrl+Space', 'Meta+I', 'Ctrl++', 'F2', 'Ctrl+Space'])).toEqual(['Ctrl+Space', 'Meta+I', 'Ctrl++', 'F2']);
    expect(kept([])).toEqual([]);
    expect(kept(['Ctrl+', 'Super+A', '<b>', 'Ctrl+a b', 7, 'Ctrl+' + 'A'.repeat(50)])).toEqual([]);
    expect(kept(Array.from({ length: 30 }, (_, i) => `F${String(i)}`))).toHaveLength(8);
    for (const raw of [undefined, null, 'Ctrl+Space', {}]) expect(kept(raw)).toBeNull();
  });

  /**
   * The ingest limit is clamped the way `keep` is, with one difference: a limit below 1 is not a
   * limit but an absent one, so it falls to the default 'all' rather than to the bound of 1.
   */
  it('clamps the ingest limit into [1, MAX_INGEST_CEILING] and falls to the default when it cannot', () => {
    expect(parsePrefs({ schema: 1, ingestLimit: 'all' }).ingestLimit).toBe('all');
    expect(parsePrefs({ schema: 1, ingestLimit: 7 }).ingestLimit).toBe(7);
    expect(parsePrefs({ schema: 1, ingestLimit: 99_999 }).ingestLimit).toBe(MAX_INGEST_CEILING);
    expect(parsePrefs({ schema: 1, ingestLimit: 0 }).ingestLimit).toBe('all');
    expect(parsePrefs({ schema: 1, ingestLimit: 'lots' }).ingestLimit).toBe('all');
  });

  it('keeps every other default when only the ingest limit is given', () => {
    expect(parsePrefs({ schema: 1, ingestLimit: 5 })).toEqual({ ...defaultPrefs(), ingestLimit: 5 });
  });

  it('clamps a divider position into its bounds rather than discarding the file', () => {
    const wide = parsePrefs({ schema: 1, appearance: 'dark', panels: { rail: 9000, cluster: 300, bottom: 99 } });
    expect(wide.panels).toEqual({ rail: 560, cluster: 88, bottom: 80, open: null });
    // Still read the rest of the document: a bad width is not a reason to lose the theme.
    expect(wide.appearance).toBe('dark');
    const narrow = parsePrefs({ schema: 1, panels: { rail: -40, cluster: 0, bottom: 1 } });
    expect(narrow.panels).toEqual({ rail: 180, cluster: 12, bottom: 10, open: null });
  });

  it('falls back to the default for a divider position that is not a finite number', () => {
    for (const bad of [NaN, Infinity, -Infinity, '264', null, undefined, {}]) {
      const p = parsePrefs({ schema: 1, panels: { rail: bad, cluster: bad, bottom: bad } });
      expect(p.panels).toEqual({ rail: 264, cluster: 55, bottom: 30, open: null });
    }
    // A panels block that is not an object at all is ignored whole.
    expect(parsePrefs({ schema: 1, panels: 'wide' }).panels).toEqual({ rail: 264, cluster: 55, bottom: 30, open: null });
  });

  it('keeps one divider when only the other is given', () => {
    expect(parsePrefs({ schema: 1, panels: { rail: 400 } }).panels).toEqual({ rail: 400, cluster: 55, bottom: 30, open: null });
  });

  it('opens at the bottom what was open there, and nothing it does not have', () => {
    for (const open of ['problems', 'log'] as const) expect(parsePrefs({ schema: 1, panels: { open } }).panels.open).toBe(open);
    for (const open of ['terminal', true, null, undefined, 1]) expect(parsePrefs({ schema: 1, panels: { open } }).panels.open).toBeNull();
  });

  it('refuses a target key that is empty, a prototype name, or carries a NUL', () => {
    const p = parsePrefs({
      schema: 1,
      kubectl: { '': { kind: 'latest' }, __proto__: { kind: 'latest' }, 'a\0b': { kind: 'latest' }, ok: { kind: 'latest' } },
    });
    expect(Object.keys(p.kubectl)).toEqual(['ok']);
    expect(Object.getPrototypeOf(p.kubectl)).toBe(Object.prototype);
  });
});

describe('effectiveIngestLimit', () => {
  it('is the ceiling for \'all\' and the stored number itself otherwise', () => {
    expect(effectiveIngestLimit(defaultPrefs())).toBe(MAX_INGEST_CEILING);
    expect(effectiveIngestLimit({ ...defaultPrefs(), ingestLimit: 7 })).toBe(7);
  });
});

describe('readPrefs and writePrefs', () => {
  it('round-trips', async () => {
    const p = { ...defaultPrefs(), appearance: 'light' as const, keep: 7, kubectl: { prod: { kind: 'latest' as const } } };
    await writePrefs(dir, p);
    expect(await readPrefs(dir)).toEqual(p);
  });

  it('answers the defaults when there is no file at all', async () => {
    expect(await readPrefs(dir)).toEqual(defaultPrefs());
    expect(await readPrefs(path.join(dir, 'does', 'not', 'exist'))).toEqual(defaultPrefs());
  });

  /** An unopenable workbench is a worse failure than a forgotten theme. */
  it('answers the defaults rather than throwing for a corrupt or hostile file', async () => {
    for (const text of ['', '{', 'null', '[]', '"a string"', '{"schema":1,"keep":', 'not json at all']) {
      await write(text);
      expect(await readPrefs(dir)).toEqual(defaultPrefs());
    }
  });

  it('writes at 0600 and creates the directory at 0700', async () => {
    if (process.platform === 'win32') return;
    const nested = path.join(dir, 'fresh');
    await writePrefs(nested, defaultPrefs());
    expect((await fs.stat(path.join(nested, PREFS_FILE))).mode & 0o777).toBe(0o600);
    expect((await fs.stat(nested)).mode & 0o777).toBe(0o700);
  });

  it('leaves no temp file behind and keeps the previous file on a failed write', async () => {
    await writePrefs(dir, { ...defaultPrefs(), keep: 5 });
    // A value JSON.stringify refuses: the write throws before the rename.
    await expect(writePrefs(dir, { ...defaultPrefs(), keep: 9n as unknown as number })).rejects.toThrow();
    expect((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect((await readPrefs(dir)).keep).toBe(5);
  });

  it('does not re-serialise an unknown field a hand-edited file carries', async () => {
    await write(JSON.stringify({ schema: 1, appearance: 'dark', telemetry: true }));
    const read = await readPrefs(dir);
    await writePrefs(dir, read);
    expect(JSON.parse(await fs.readFile(file(), 'utf8'))).not.toHaveProperty('telemetry');
  });
});

describe('the remembered target', () => {
  it('is kept as the context name it is', () => {
    expect(parsePrefs({ schema: 1, target: 'arn:aws:eks:eu-west-1:1:cluster/a' }).target).toBe('arn:aws:eks:eu-west-1:1:cluster/a');
  });

  it('is nothing when the file holds something that is not a name', () => {
    for (const target of ['', 7, null, {}, 'a\0b', undefined]) {
      expect(parsePrefs({ schema: 1, target }).target).toBeNull();
    }
  });
});
