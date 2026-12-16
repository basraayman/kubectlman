import { describe, expect, it } from 'vitest';
import type { Binary } from '../src/binaries.js';
import type { BinaryChoice } from '../src/prefs.js';
import { checkSkew, minorOf, resolveBinary } from '../src/skew.js';

const managed = (version: string, p = `/cache/${version}/kubectl`): Binary =>
  ({ path: p, version, managed: true, sha256: 'ab'.repeat(32), signature: 'unavailable' });
const onPath = (version: string, p = '/usr/local/bin/kubectl'): Binary =>
  ({ path: p, version, managed: false });
const stale = (version: string, p = `/cache/${version}/kubectl`): Binary =>
  ({ path: p, version, managed: false, unverifiable: 'no-install-record' });

describe('minorOf', () => {
  it('reads a plain release version, with or without the v', () => {
    expect(minorOf('v1.36.1')).toEqual({ major: 1, minor: 36 });
    expect(minorOf('1.36.1')).toEqual({ major: 1, minor: 36 });
    expect(minorOf('v2.0.0')).toEqual({ major: 2, minor: 0 });
  });

  /** The normal case in the wild, not an edge case. */
  it('ignores a vendor or pre-release suffix, which is what real clusters report', () => {
    expect(minorOf('v1.30.5-eks-1234')).toEqual({ major: 1, minor: 30 });
    expect(minorOf('v1.28.9-gke.1000')).toEqual({ major: 1, minor: 28 });
    expect(minorOf('v1.39.0-alpha.0')).toEqual({ major: 1, minor: 39 });
    expect(minorOf('v1.31.0+vmware.1')).toEqual({ major: 1, minor: 31 });
    expect(minorOf(' v1.36.1\n')).toEqual({ major: 1, minor: 36 });
  });

  it('refuses what it cannot read rather than guessing', () => {
    for (const bad of ['', 'v1', 'v1.', 'latest', 'unknown', 'vX.Y.Z', 'version 1.36']) {
      expect(minorOf(bad)).toBeUndefined();
    }
  });
});

describe('checkSkew', () => {
  it('calls the same minor supported', () => {
    const v = checkSkew('v1.36.1', 'v1.36.4')!;
    expect(v).toMatchObject({ supported: true, delta: 0, clientMinor: '1.36', serverMinor: '1.36' });
    expect(v.message).toMatch(/same minor version/);
    expect(v.fix).toBeUndefined();
  });

  it('calls one minor either way supported, and says which way', () => {
    const ahead = checkSkew('v1.37.4', 'v1.36.1')!;
    expect(ahead).toMatchObject({ supported: true, delta: 1 });
    expect(ahead.message).toMatch(/one minor version ahead of the server 1\.36/);
    const behind = checkSkew('v1.35.0', 'v1.36.1')!;
    expect(behind).toMatchObject({ supported: true, delta: -1 });
    expect(behind.message).toMatch(/one minor version behind the server 1\.36/);
    expect(behind.fix).toBeUndefined();
  });

  it('refuses two minors and offers the server own minor as the fix', () => {
    const v = checkSkew('v1.34.13', 'v1.36.1')!;
    expect(v).toMatchObject({ supported: false, delta: -2, fix: { minor: '1.36' } });
    expect(v.message).toMatch(/2 minor versions behind the server 1\.36/);
    expect(v.message).toMatch(/Installing the latest 1\.36 would fix it/);
  });

  it('refuses a client far ahead too, not only one behind', () => {
    const v = checkSkew('v1.40.0', 'v1.30.14')!;
    expect(v).toMatchObject({ supported: false, delta: 10, fix: { minor: '1.30' } });
    expect(v.message).toMatch(/10 minor versions ahead/);
  });

  it('refuses a major mismatch without inventing a number of minors', () => {
    const v = checkSkew('v2.0.0', 'v1.36.1')!;
    expect(v).toMatchObject({ supported: false, delta: 0, fix: { minor: '1.36' } });
    expect(v.message).toMatch(/different major versions/);
    expect(v.message).not.toMatch(/minor versions ahead|minor versions behind/);
  });

  it('keeps both versions verbatim, suffixes included', () => {
    const v = checkSkew('v1.30.5-eks-1234', 'v1.30.9')!;
    expect(v.client).toBe('v1.30.5-eks-1234');
    expect(v.server).toBe('v1.30.9');
    expect(v.supported).toBe(true);
  });

  /** A confident wrong verdict is worse than none: that is one of the project's anti-goals. */
  it('answers undefined when either version cannot be read, rather than guessing', () => {
    expect(checkSkew('unknown', 'v1.36.1')).toBeUndefined();
    expect(checkSkew('v1.36.1', '')).toBeUndefined();
    expect(checkSkew('', '')).toBeUndefined();
  });

  it('never puts anything a server chose into the message', () => {
    // The server version is the only server-supplied input, and an unreadable one yields no
    // verdict at all -- so no server string can reach a rendered message.
    expect(checkSkew('v1.36.1', '<script>alert(1)</script>')).toBeUndefined();
    const v = checkSkew('v1.36.1', 'v1.34.0')!;
    expect(v.message).not.toContain(v.server);
  });
});

describe('resolveBinary', () => {
  const latest: BinaryChoice = { kind: 'latest' };

  it('takes the newest managed install for latest', () => {
    const s = resolveBinary(latest, [managed('v1.36.8'), managed('v1.37.4'), onPath('v1.30.0')]);
    expect(s.binary!.version).toBe('v1.37.4');
    expect(s.reason).toMatch(/newest kubectl this app has installed \(v1\.37\.4\)/);
    expect(s.unmet).toBeUndefined();
  });

  /** A string sort puts v1.9.0 above v1.10.0, which would make "latest" mean "until it rolls over". */
  it('orders versions numerically per segment, not as strings', () => {
    expect(resolveBinary(latest, [managed('v1.9.0'), managed('v1.10.0')]).binary!.version).toBe('v1.10.0');
    expect(resolveBinary(latest, [managed('v1.36.9'), managed('v1.36.11')]).binary!.version).toBe('v1.36.11');
    expect(resolveBinary(latest, [managed('v2.0.0'), managed('v1.40.0')]).binary!.version).toBe('v2.0.0');
  });

  it('falls back to the bootstrap pick for latest with nothing installed, and says so', () => {
    const s = resolveBinary(latest, [onPath('v1.36.1')]);
    expect(s.binary!.path).toBe('/usr/local/bin/kubectl');
    expect(s.reason).toMatch(/nothing has been installed yet/);
    expect(s.reason).toMatch(/v1\.36\.1 at \/usr\/local\/bin\/kubectl/);
    expect(s.unmet).toBeUndefined();
  });

  it('never calls an unverifiable cache binary a managed install', () => {
    const s = resolveBinary(latest, [stale('v1.37.4'), onPath('v1.30.0')]);
    // `stale` is not managed, so "latest" must not promote it over the user's own PATH kubectl.
    expect(s.binary!.path).toBe('/usr/local/bin/kubectl');
    expect(s.reason).toMatch(/nothing has been installed yet/);
  });

  it('reports none-at-all when there is no kubectl anywhere', () => {
    const s = resolveBinary(latest, []);
    expect(s.binary).toBeUndefined();
    expect(s.unmet).toBe('none-at-all');
    expect(s.reason).toMatch(/none has been installed yet/);
  });

  it('uses a pinned version and names the pin', () => {
    const s = resolveBinary({ kind: 'version', version: 'v1.36.8' }, [managed('v1.37.4'), managed('v1.36.8')]);
    expect(s.binary!.version).toBe('v1.36.8');
    expect(s.reason).toBe('pinned to v1.36.8 for this target');
  });

  /**
   * The decision this whole type exists for. "A version the user has set stays set. No silent
   * changes, ever." -- so a missing pin fails loudly instead of running something else.
   */
  it('does NOT substitute another binary when the pinned version is missing', () => {
    const s = resolveBinary({ kind: 'version', version: 'v1.34.13' }, [managed('v1.37.4'), onPath('v1.36.1')]);
    expect(s.binary).toBeUndefined();
    expect(s.unmet).toBe('version-not-installed');
    expect(s.reason).toMatch(/pinned to kubectl v1\.34\.13, which is not installed/);
    expect(s.reason).toMatch(/Nothing else was substituted/);
  });

  it('will not satisfy a version pin with an unverifiable cache binary of that version', () => {
    const s = resolveBinary({ kind: 'version', version: 'v1.37.4' }, [stale('v1.37.4')]);
    expect(s.binary).toBeUndefined();
    expect(s.unmet).toBe('version-not-installed');
  });

  it('uses a pinned path, PATH binaries included', () => {
    const s = resolveBinary({ kind: 'path', path: '/opt/homebrew/bin/kubectl' },
      [managed('v1.37.4'), onPath('v1.31.0', '/opt/homebrew/bin/kubectl')]);
    expect(s.binary!.version).toBe('v1.31.0');
    expect(s.reason).toMatch(/pinned to the binary at \/opt\/homebrew\/bin\/kubectl/);
  });

  it('does NOT substitute another binary when the pinned path is gone', () => {
    const s = resolveBinary({ kind: 'path', path: '/gone/kubectl' }, [managed('v1.37.4')]);
    expect(s.binary).toBeUndefined();
    expect(s.unmet).toBe('path-not-found');
    expect(s.reason).toMatch(/Nothing else was substituted/);
  });

  it('echoes the choice back on every outcome, so a receipt can show what was in force', () => {
    for (const choice of [latest, { kind: 'version' as const, version: 'v1.0.0' }, { kind: 'path' as const, path: '/x' }]) {
      expect(resolveBinary(choice, []).choice).toEqual(choice);
      expect(resolveBinary(choice, [managed('v1.0.0'), onPath('v1.0.0', '/x')]).choice).toEqual(choice);
    }
  });
});
