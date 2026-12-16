import { describe, expect, it } from 'vitest';
import { childEnv, kubercArgs } from '../src/childenv.js';
import type { ResolvedPath } from '../src/binaries.js';

const resolved: ResolvedPath = { path: ['/opt/bin', '/usr/bin'], source: 'process' };
const parent: NodeJS.ProcessEnv = {
  HOME: '/home/u', USER: 'u', TMPDIR: '/tmp', PATH: '/should/not/leak',
  KUBECONFIG: '/evil/config', KUBERC: '/evil/kuberc', KUBECTL_EXTERNAL_DIFF: 'rm -rf',
  HTTPS_PROXY: 'http://p', SSL_CERT_FILE: '/evil.pem', AWS_SECRET_ACCESS_KEY: 'x',
};

describe('childEnv', () => {
  it('passes only the allowed variables', () => {
    const env = childEnv(resolved, '/app/kuberc', '/home/u/.kube/config', parent, 'linux');
    expect(Object.keys(env).sort()).toEqual(['HOME', 'KUBECONFIG', 'PATH', 'TMPDIR', 'USER']);
    expect(env.HOME).toBe('/home/u');
    expect(env.USER).toBe('u');
    expect(env.TMPDIR).toBe('/tmp');
  });

  it('builds PATH from the resolved entries and KUBECONFIG from the argument', () => {
    const env = childEnv(resolved, '/app/kuberc', '/home/u/.kube/config', parent, 'linux');
    expect(env.PATH).toBe('/opt/bin:/usr/bin');
    expect(env.KUBECONFIG).toBe('/home/u/.kube/config');
  });

  it.each(['KUBERC', 'KUBECTL_EXTERNAL_DIFF', 'HTTPS_PROXY', 'SSL_CERT_FILE', 'AWS_SECRET_ACCESS_KEY'])(
    'drops %s even when set in the parent',
    (name) => {
      const env = childEnv(resolved, '/app/kuberc', '/k', parent, 'linux');
      expect(name in env).toBe(false);
    },
  );

  it('does not mutate the parent environment', () => {
    const copy = { ...parent };
    childEnv(resolved, '/app/kuberc', '/k', parent, 'linux');
    expect(parent).toEqual(copy);
  });

  it('keeps the Windows variables that executables need, with a ; separated PATH', () => {
    const win: NodeJS.ProcessEnv = {
      USERPROFILE: 'C:\\Users\\u', SystemRoot: 'C:\\Windows', APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', TEMP: 'C:\\T', TMP: 'C:\\T', USERNAME: 'u',
      HTTP_PROXY: 'http://p',
    };
    const env = childEnv(
      { path: ['C:\\bin', 'C:\\Windows\\System32'], source: 'process' }, 'k', 'C:\\k', win, 'win32',
    );
    expect(env.PATH).toBe('C:\\bin;C:\\Windows\\System32');
    expect(env.SystemRoot).toBe('C:\\Windows');
    expect(env.USERPROFILE).toBe('C:\\Users\\u');
    expect('HTTP_PROXY' in env).toBe(false);
  });
});

describe('kubercArgs', () => {
  it('passes the managed kuberc by flag, not by environment', () => {
    expect(kubercArgs('/app/kuberc')).toEqual(['--kuberc=/app/kuberc']);
  });
});
