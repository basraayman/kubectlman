import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { displayNames, readTargets } from '../src/kubeconfig.js';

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

describe('readTargets reports which credential plugin a context needs', () => {
  // The milestone 1 brief for this work said TargetsReport.warnings[].detail already carried the
  // command path. It did not: only the `relative-command` warning names a command, and that is
  // the one case where the context is REFUSED. For every context that actually needs a plugin,
  // readTargets read exec.command, used it to decide, and then dropped it — so nothing downstream
  // could say which binary a target needed, which is the first thing consent requires.
  it('names the command for every usable context that has one', async () => {
    const { credentialPlugins } = await readTargets([fixture('exec-mixed.yaml')]);
    expect(credentialPlugins).toEqual([
      { context: 'eks-prod', command: 'aws', interactive: false },
      { context: 'eks-staging', command: 'aws', interactive: false },
      { context: 'gke', command: '/opt/homebrew/bin/gke-gcloud-auth-plugin', interactive: true },
    ]);
  });

  it('says nothing for a context whose user has no exec block', async () => {
    const { credentialPlugins, targets } = await readTargets([fixture('exec-mixed.yaml')]);
    expect(targets.map((t) => t.id)).toContain('plain');
    expect(credentialPlugins.map((p) => p.context)).not.toContain('plain');
  });

  it('carries the interactiveMode flag it already warned about', async () => {
    const { credentialPlugins } = await readTargets([fixture('exec-interactive.yaml')]);
    expect(credentialPlugins).toEqual([{ context: 'sso', command: 'aws', interactive: true }]);
  });

  it('has nothing to report for a kubeconfig with no exec users at all', async () => {
    expect((await readTargets([fixture('basic.yaml')])).credentialPlugins).toEqual([]);
  });

  // A refused context's helper is never run, so naming it would invite a grant that buys nothing.
  it('omits a refused context: a relative command is refused, not granted', async () => {
    const { credentialPlugins, refusedContexts } = await readTargets([fixture('exec-relative.yaml')]);
    expect(refusedContexts).toEqual(['payload']);
    expect(credentialPlugins).toEqual([]);
  });

  it('omits a context that has no server, whose helper is likewise never run', async () => {
    expect((await readTargets([fixture('no-server.yaml')])).credentialPlugins).toEqual([]);
  });

  it('carries no credential material: only the command and the interactive flag', async () => {
    const { credentialPlugins } = await readTargets([fixture('exec-secrets.yaml')]);
    for (const p of credentialPlugins) {
      expect(Object.keys(p).sort()).toEqual(['command', 'context', 'interactive']);
    }
    expect(JSON.stringify(credentialPlugins)).not.toMatch(/token|secret|password|AKIA/i);
  });
});

describe('the context kubectl itself would use', () => {
  const write = async (docs: object[]): Promise<string[]> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kubeconfig-'));
    dirs.push(dir);
    return Promise.all(docs.map(async (doc, i) => {
      const file = path.join(dir, `config-${String(i)}`);
      await fs.writeFile(file, JSON.stringify(doc));
      return file;
    }));
  };
  const dirs: string[] = [];
  afterAll(async () => { await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true }))); });
  const config = (names: string[], current?: string): object => ({
    ...(current !== undefined && { 'current-context': current }),
    clusters: names.map((name) => ({ name, cluster: { server: 'https://x.example' } })),
    contexts: names.map((name) => ({ name, context: { cluster: name } })),
  });

  it('is current-context', async () => {
    expect((await readTargets(await write([config(['prod', 'dev'], 'dev')]))).current).toBe('dev');
  });

  it('comes from the first file that sets one, as kubectl reads KUBECONFIG', async () => {
    const files = await write([config(['a']), config(['b'], 'b'), config(['c'], 'c')]);
    expect((await readTargets(files)).current).toBe('b');
  });

  it('is absent when no file sets one, and when the one set cannot be targeted', async () => {
    expect((await readTargets(await write([config(['a', 'b'])]))).current).toBeUndefined();
    expect((await readTargets(await write([config(['a'], 'gone')]))).current).toBeUndefined();
  });
});

describe('displayNames', () => {
  const names = (...ids: string[]): string[] => {
    const all = displayNames(ids.map((id) => ({ id, context: id })));
    return ids.map((id) => all[id]!);
  };

  it('tells two files apart that call a cluster the same, by the name of the file', () => {
    expect(displayNames([
      { id: 'admin', context: 'admin' }, { id: 'admin~1', context: 'admin', file: '/home/me/one.conf' },
      { id: 'admin~2', context: 'admin', file: '/home/me/two.conf' }, { id: 'admin~3', context: 'admin', file: '/tmp/two.conf' },
      { id: 'lab~1', context: 'lab', file: '/home/me/one.conf' },
    ])).toEqual({
      admin: 'admin', 'admin~1': 'admin (one.conf)', 'admin~2': 'admin (/home/me/two.conf)', 'admin~3': 'admin (/tmp/two.conf)', 'lab~1': 'lab',
    });
  });

  it('shows the cluster name of an EKS or GKE context', () => {
    expect(names('arn:aws:eks:eu-west-1:111122223333:cluster/payments', 'gke_my-project_europe-west4-a_search', 'dev'))
      .toEqual(['payments', 'search', 'dev']);
  });

  it('adds what tells two of the same name apart, and no more', () => {
    expect(names('arn:aws:eks:eu-west-1:111122223333:cluster/app', 'arn:aws:eks:us-east-1:111122223333:cluster/app'))
      .toEqual(['app (eu-west-1)', 'app (us-east-1)']);
    expect(names('arn:aws:eks:eu-west-1:111122223333:cluster/app', 'arn:aws:eks:eu-west-1:444455556666:cluster/app'))
      .toEqual(['app (eu-west-1, 111122223333)', 'app (eu-west-1, 444455556666)']);
  });

  it('never gives a cluster the name another context is called by', () => {
    expect(names('app', 'arn:aws:eks:eu-west-1:111122223333:cluster/app')).toEqual(['app', 'app (eu-west-1)']);
  });

  it('leaves a name it does not recognise alone', () => {
    expect(names('arn:aws:eks:nonsense', 'gke_only_two', 'admin@home')).toEqual(['arn:aws:eks:nonsense', 'gke_only_two', 'admin@home']);
  });
});
