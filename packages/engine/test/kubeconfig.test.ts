import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTargets } from '../src/kubeconfig.js';

const fixture = (name: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name);

describe('readTargets', () => {
  it('derives one target per context with namespace defaulting to "default"', async () => {
    const { targets, warnings, refusedContexts } = await readTargets([fixture('basic.yaml')]);
    expect(targets).toEqual([
      { id: 'dev', context: 'dev', namespace: 'apps', server: 'https://dev.example:6443' },
      { id: 'prod', context: 'prod', namespace: 'default', server: 'https://prod.example:6443' },
    ]);
    expect(warnings).toEqual([]);
    expect(refusedContexts).toEqual([]);
  });

  it('honours KUBECONFIG precedence across multiple paths (first wins)', async () => {
    const { targets } = await readTargets([
      fixture('basic.yaml'),
      fixture('does-not-exist.yaml'),
      fixture('override.yaml'),
    ]);
    const byContext = Object.fromEntries(targets.map((t) => [t.context, t]));
    // 'dev' is in both files: the first file's definition wins, including its cluster.
    expect(byContext.dev).toEqual({
      id: 'dev', context: 'dev', namespace: 'apps', server: 'https://dev.example:6443',
    });
    // A context only the later file defines is still added.
    expect(byContext.extra?.server).toBe('https://other.example:6443');
    expect(targets.map((t) => t.context)).toEqual(['dev', 'prod', 'extra']);

    // Reversed order flips the winner.
    const reversed = await readTargets([fixture('override.yaml'), fixture('basic.yaml')]);
    const dev = reversed.targets.find((t) => t.context === 'dev');
    expect(dev?.namespace).toBe('shadow');
    expect(dev?.server).toBe('https://other.example:6443');
  });

  it('refuses a context whose exec command is a relative path', async () => {
    const { targets, refusedContexts, warnings } = await readTargets([fixture('exec-relative.yaml')]);
    expect(targets).toHaveLength(0);
    expect(refusedContexts).toEqual(['payload']);
    expect(warnings[0]?.kind).toBe('relative-command');
    expect(warnings[0]?.context).toBe('payload');
  });

  it('warns but keeps a context whose helper declares interactiveMode: Always', async () => {
    const { targets, refusedContexts, warnings } = await readTargets([fixture('exec-interactive.yaml')]);
    expect(targets.map((t) => t.context)).toEqual(['sso']);
    expect(refusedContexts).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.kind).toBe('interactive');
    expect(warnings[0]?.context).toBe('sso');
  });

  it('keeps a context whose exec command is absolute', async () => {
    const { targets, refusedContexts } = await readTargets([fixture('exec-secrets.yaml')]);
    expect(targets.map((t) => t.context)).toEqual(['cloud']);
    expect(refusedContexts).toEqual([]);
  });

  it('never carries exec args or env into a Target', async () => {
    const result = await readTargets([fixture('exec-secrets.yaml')]);
    const json = JSON.stringify(result);
    expect(json).not.toContain('AKIA-NOT-REAL');
    expect(json).not.toContain('hunter2');
    expect(json).not.toContain('static-bearer-value');
    expect(json).not.toMatch(/token/i);
    expect(Object.keys(result.targets[0] ?? {}).sort()).toEqual(['context', 'id', 'namespace', 'server']);
  });

  it('refuses and warns about a context naming a cluster no file defines', async () => {
    const { targets, refusedContexts, warnings } = await readTargets([fixture('no-cluster.yaml')]);
    expect(targets).toEqual([]);
    expect(refusedContexts).toEqual(['orphan']);
    // Only the no-server warning: the dropped context's helper is never run, so no interactive warning.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.kind).toBe('no-server');
    expect(warnings[0]?.context).toBe('orphan');
    expect(warnings[0]?.detail).toContain('no kubeconfig file defines');
  });

  it('refuses and warns about a context whose cluster has no server', async () => {
    const { targets, refusedContexts, warnings } = await readTargets([fixture('no-server.yaml')]);
    expect(targets).toEqual([]);
    expect(refusedContexts).toEqual(['serverless']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.kind).toBe('no-server');
    expect(warnings[0]?.context).toBe('serverless');
    expect(warnings[0]?.detail).toContain('has no server');
  });

  it('survives malformed YAML without leaking its contents, and keeps other files', async () => {
    const result = await readTargets([fixture('malformed.yaml'), fixture('basic.yaml')]);
    const json = JSON.stringify(result);
    expect(json).not.toContain('AKIA-SUPER-SECRET-VALUE');
    expect(json).not.toContain('hunter2-REAL-TOKEN');
    expect(json).not.toContain('secret-key');
    expect(result.fileErrors).toHaveLength(1);
    expect(result.fileErrors[0]?.reason).toBe('malformed YAML');
    expect(result.fileErrors[0]?.file).toBe(fixture('malformed.yaml'));
    expect(typeof result.fileErrors[0]?.line).toBe('number');
    expect(result.targets.map((t) => t.context)).toEqual(['dev', 'prod']);
  });

  it('strips userinfo from the server URL and warns', async () => {
    const { targets, warnings } = await readTargets([fixture('userinfo.yaml')]);
    expect(targets).toEqual([
      { id: 'creds', context: 'creds', namespace: 'default', server: 'https://host.example:6443' },
    ]);
    expect(targets[0]?.server).not.toMatch(/[up]@|u:p/);
    expect(warnings.map((w) => w.kind)).toEqual(['userinfo-stripped']);
    expect(warnings[0]?.context).toBe('creds');
    expect(JSON.stringify(warnings)).not.toContain('u:p');
  });
});
