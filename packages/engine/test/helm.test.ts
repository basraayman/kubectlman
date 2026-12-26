import { describe, expect, it } from 'vitest';
import { classifyHelm, HELM_COMMANDS, helmNeeds, helmShape, readHelm, readsValues, redactHelm, resolveHelmPaths } from '../src/helm.js';
import { HELM_TABLE } from '../src/generated/helm-v4.3.3.js';
import { parseCommand, renderCommand } from '../src/command.js';

const w = (line: string): string[] => line.split(' ').filter(Boolean);
const decide = (line: string, assistant = false) => classifyHelm(w(line), assistant);

describe('reading a Helm command', () => {
  it('finds the command, its arguments and its flags the way Helm does', () => {
    expect(readHelm(w('upgrade web ./chart -i -nshop --set a=1 --wait --timeout=5m -f=x.yaml'))).toMatchObject({
      name: 'upgrade', args: [{ value: 'web' }, { value: './chart' }],
      flags: [{ flag: '--install' }, { flag: '--namespace', value: 'shop' }, { flag: '--set', value: 'a=1' }, { flag: '--wait' }, { flag: '--timeout', value: '5m' }, { flag: '--values', value: 'x.yaml' }],
    });
    // --dry-run takes a value only with an =, so here Helm reads `server` as an argument.
    expect(readHelm(w('template web x --dry-run server')).args.map((a) => a.value)).toEqual(['web', 'x', 'server']);
    expect(readHelm(w('ls -Aq')).name).toBe('list');
    expect(readHelm(w('dep up x')).name).toBe('dependency update');
    expect(readHelm(w('get values -- -web')).args.map((a) => a.value)).toEqual(['-web']);
  });

  it('says what is wrong with one', () => {
    for (const [line, why] of [
      ['', /no command/], ['--namespace x list', /right after helm/], ['secrets view x', /no command "secrets".*plugin/], ['get', /one of all, hooks/],
      ['get foo', /one of all/], ['list --kube_token=x', /no flag --kube_token/], ['list -Z', /no flag -Z/], ['list -n', /needs a value/], ['constructor', /no command/],
    ] as const) expect(() => readHelm(w(line)), line).toThrow(why);
  });
});

describe('what a Helm command may do', () => {
  it('reads without a question', () => {
    for (const line of [
      'list -A', 'ls', 'status web', 'history web -n shop', 'get notes web', 'get metadata web', 'show values bitnami/nginx', 'inspect chart /tmp/web', 'search repo nginx', 'search hub nginx',
      'template web /tmp/web -f /tmp/v.yaml', 'template web bitnami/nginx --set a=b', 'lint /tmp/web', 'repo list', 'repo update', 'env', 'version', 'help upgrade', 'upgrade --help', 'dependency list /tmp/web',
      'upgrade web /tmp/web --dry-run=server --hide-secret', 'uninstall web --dry-run', 'rollback web 1 --dry-run=server',
    ]) expect([line, decide(line).decision]).toEqual([line, 'allow']);
  });

  it('asks before it changes the cluster, this computer or the Helm settings', () => {
    for (const [line, why] of [
      ['install web bitnami/nginx', /cluster/], ['upgrade web bitnami/nginx', /cluster/], ['rollback web 2', /cluster/], ['uninstall web', /cluster/], ['del web', /cluster/], ['test web', /cluster/],
      // Only a value Helm certainly reads as "do nothing" makes it a rehearsal, and the last one counts.
      ['upgrade web x/y --dry-run=none', /cluster/], ['upgrade web x/y --dry-run=server --dry-run=none', /cluster/], ['upgrade web x/y --dry-run=false', /cluster/], ['uninstall web --dry-run=false', /cluster/],
      ['pull bitnami/nginx', /files/], ['create web', /files/], ['package /tmp/web', /files/], ['template web /tmp/web --output-dir /tmp/out', /files/], ['repo index /tmp', /files/], ['dependency update /tmp/web', /files/],
      ['template web /tmp/web --dependency-update', /files/], ['repo add x https://x.example', /settings/], ['repo remove x', /settings/], ['push /tmp/a.tgz oci://x.example/y', /sends/],
    ] as const) expect([line, decide(line)]).toMatchObject([line, { decision: 'confirm', reason: expect.stringMatching(why) }]);
  });

  it('asks before it prints what is in a release, where passwords are', () => {
    for (const line of ['get values web', 'get manifest web', 'get hooks web', 'get all web', 'status web -o yaml', 'upgrade web x/y --dry-run=server', 'install web x/y --dry-run'])
      expect([line, decide(line)]).toMatchObject([line, { decision: 'confirm', reason: expect.stringMatching(/passwords/) }]);
    // And none of it goes into the history. A manifest does, without what is in its Secrets.
    for (const line of ['get values web', 'get all web', 'status web -o json', 'upgrade web x/y --dry-run=server --hide-secret', 'template web x/y --dry-run=server', 'upgrade web x/y -o json'])
      expect([line, decide(line).touchesSecrets.stdout]).toEqual([line, true]);
    for (const line of ['get manifest web', 'template web x/y', 'list']) expect([line, decide(line).touchesSecrets]).toEqual([line, { stdout: false, stderr: false }]);
    expect(decide('list --debug').touchesSecrets.stderr).toBe(true);
  });

  it('asks before it goes to an address on the internet', () => {
    for (const line of [
      'show values https://x.example/a.tgz', 'show chart oci://x.example/a', 'template web nginx --repo https://x.example', 'template web /tmp/web -f https://x.example/v.yaml',
      'template web /tmp/web -f /tmp/a.yaml,http://x.example/v', 'template web /tmp/web --set-file a=https://x.example/v', 'search hub x --endpoint https://x.example', 'template web /tmp/web --enable-dns',
    ]) expect([line, decide(line)]).toMatchObject([line, { decision: 'confirm', reason: expect.stringMatching(/internet/) }]);
    // A value that only looks like one is not fetched.
    expect(decide('template web /tmp/web --set host=https://x.example').decision).toBe('allow');
  });

  it('never takes another cluster, a login, a program or settings of its own', () => {
    const { global, commands } = HELM_TABLE;
    const connection = Object.keys(global.flags).filter((f) => f.startsWith('--kube'));
    expect(connection.length).toBeGreaterThan(7);
    for (const flag of [...connection, '--registry-config', '--repository-config', '--repository-cache', '--content-cache'])
      expect([flag, decide(`list ${flag}${global.flags[flag] === 'none' ? '' : '=x'}`).decision]).toEqual([flag, 'reject']);
    for (const line of [
      'template web x/y --post-renderer sh', 'template web x/y --post-renderer-args=x', 'install web x/y --username a', 'install web x/y --password=a', 'pull x/y --pass-credentials-all',
      'show values x/y --insecure-skip-tls-verify', 'plugin install https://x.example', 'plugin list', 'registry login x', 'registry logout x', 'completion zsh', 'nonsense',
    ]) expect([line, decide(line).decision]).toEqual([line, 'reject']);
    // What Kubernetes version to render for is not a connection.
    expect(decide('template web x/y --kube-version 1.36').decision).toBe('allow');
    // Every command is thought about: none falls through.
    for (const name of Object.keys(commands).filter((c) => !Object.keys(commands).some((o) => o.startsWith(`${c} `))))
      expect([name, JSON.stringify(decide(`${name} x`))]).not.toMatchObject([name, expect.stringMatching(/does not know/)]);
  });

  it('asks more of an assistant', () => {
    for (const line of [
      'template web /tmp/web', 'template web x/y -f /etc/passwd', 'template web x/y --set-file a=/etc/passwd', 'show chart ./web', 'show all web', 'lint /tmp/web', 'verify /tmp/a.tgz', 'show values x/y --ca-file /tmp/x',
    ]) expect([line, decide(line, true)]).toMatchObject([line, { decision: 'confirm', reason: expect.stringMatching(/file on this computer/) }]);
    // A chart can look things up in the cluster, Secrets too, when it is rendered against one.
    for (const line of ['template web x/y --dry-run=server', 'upgrade web x/y --dry-run=server --hide-secret'])
      expect([line, decide(line, true)]).toMatchObject([line, { decision: 'confirm', reason: expect.stringMatching(/passwords/) }]);
    for (const line of ['list -A', 'history web', 'status web', 'show values x/y', 'template web x/y', 'template web x/y -f -', 'template web nginx --version 1']) expect([line, decide(line, true).decision]).toEqual([line, line.includes(' nginx ') ? 'confirm' : 'allow']);
  });
});

describe('the files a Helm command names', () => {
  it('are named in full, or refused when nobody says in which folder', () => {
    for (const [from, to] of [
      ['upgrade web ./chart -f v.yaml,/x/w.yaml --set-file=a=k.pem', 'upgrade web /work/chart -f /work/v.yaml,/x/w.yaml --set-file=a=/work/k.pem'],
      ['pull x/y -dout', 'pull x/y -d/work/out'], ['lint web', 'lint /work/web'], ['install web nginx', 'install web /work/nginx'],
    ] as const) expect(resolveHelmPaths(w(from), '/work', 'linux')).toEqual(w(to));
    // On Windows a path without a drive does not say which one: it gets that of the folder.
    for (const [from, to] of [
      ['upgrade web ./chart -f v.yaml,D:\\x\\w.yaml,\\y\\z.yaml --set-file=a=k.pem', 'upgrade web C:\\work\\chart -f C:\\work\\v.yaml,D:\\x\\w.yaml,C:\\y\\z.yaml --set-file=a=C:\\work\\k.pem'],
      ['pull x/y -dout', 'pull x/y -dC:\\work\\out'], ['lint web', 'lint C:\\work\\web'], ['install web nginx', 'install web C:\\work\\nginx'],
    ] as const) expect(resolveHelmPaths(w(from), 'C:\\work', 'win32')).toEqual(w(to));
    for (const line of ['upgrade web x/y -f -', 'upgrade web x/y -f https://x.example/v', 'upgrade web oci://x/y', 'install web nginx --repo https://x.example', 'upgrade web x/y --set a=b', 'list', 'get values web', 'search repo nginx'])
      expect(resolveHelmPaths(w(line), undefined)).toEqual(w(line));
    for (const line of ['upgrade web ./chart', 'upgrade web x/y -f v.yaml', 'lint web', 'install web nginx', 'template web x/y --set-file a=b'])
      expect(() => resolveHelmPaths(w(line), undefined), line).toThrow(/folder/);
  });

  it('can be what is in the Editor', () => {
    expect(readsValues(w('upgrade web x/y -f -'))).toBe(true);
    expect(readsValues(w('upgrade web x/y --values=/a.yaml,-'))).toBe(true);
    expect(readsValues(w('upgrade web x/y -f /a.yaml'))).toBe(false);
    expect(readsValues(w('nonsense -f -'))).toBe(false);
  });
});

describe('what the history keeps of a Helm command', () => {
  it('is not the values somebody typed', () => {
    expect(redactHelm(w('upgrade web x/y --set db.password=hunter2,a=b --set-string=x=y --set-json {"a":1} -n shop'))).toEqual(
      w('upgrade web x/y --set db.password=[redacted] --set-string=x=[redacted] --set-json [redacted] -n shop'));
    expect(redactHelm(w('repo add x https://me:hunter2@x.example --password hunter2')).join(' ')).not.toContain('hunter2');
    expect(redactHelm(w('list -n shop'))).toEqual(w('list -n shop'));
    expect(redactHelm(w('nonsense --password=hunter2 --set a=hunter2')).join(' ')).not.toContain('hunter2');
  });
});

describe('the fields', () => {
  it('hold a release and a chart, and make the same line again', () => {
    for (const [text, value] of [
      ['helm list -A', { verb: 'helm list', flags: [{ name: '-A', enabled: true }] }],
      ['helm get values web -n shop', { verb: 'helm get values', name: 'web', namespace: 'shop', flags: [] }],
      ['helm upgrade web bitnami/nginx -n shop --set=a=b --wait', { verb: 'helm upgrade', name: 'web', kind: 'bitnami/nginx', namespace: 'shop', flags: [{ name: '--set', value: 'a=b', enabled: true }, { name: '--wait', enabled: true }] }],
      ['helm rollback web 2', { verb: 'helm rollback', name: 'web', kind: '2', flags: [] }],
      ['helm show values bitnami/nginx', { verb: 'helm show values', kind: 'bitnami/nginx', flags: [] }],
      ['helm template bitnami/nginx', { verb: 'helm template', kind: 'bitnami/nginx', flags: [] }],
      ['helm install web {{chart}}', { verb: 'helm install', name: 'web', kind: '{{chart}}', flags: [] }],
      ['helm install', { verb: 'helm install', flags: [] }],
    ] as const) {
      expect([text, parseCommand(text)]).toEqual([text, { kind: 'structured', value }]);
      expect(renderCommand(value as unknown as Parameters<typeof renderCommand>[0])).toBe(text);
    }
    expect(parseCommand('helm ls -n shop')).toMatchObject({ value: { verb: 'helm list' } });
  });

  it('say why they cannot hold another one', () => {
    for (const [text, why] of [['helm repo add x y', /no fields/], ['helm secrets', /no command/], ['helm status a b', /more/], ['helm upgrade web "x y"', /quoted/], ['helm', /no command/]] as const)
      expect([text, parseCommand(text)]).toMatchObject([text, { kind: 'unstructured', reason: expect.stringMatching(why) }]);
  });

  it('say what is missing', () => {
    expect(helmNeeds(w('upgrade'))).toMatch(/release/);
    expect(helmNeeds(w('upgrade web'))).toMatch(/chart/);
    expect(helmNeeds(w('install --generate-name x/y'))).toBeUndefined();
    expect(helmNeeds(w('show values'))).toMatch(/chart/);
    expect(helmNeeds(w('install bitnami/nginx'))).toMatch(/release/);
    expect(helmNeeds(w('template bitnami/nginx'))).toBeUndefined();
    expect(helmNeeds(w('rollback web'))).toBeUndefined();
    expect(helmNeeds(w('list'))).toBeUndefined();
  });

  it('offers commands that all can be read', () => {
    for (const c of HELM_COMMANDS) expect([c.verb, c.example.startsWith(`${c.verb}`), parseCommand(c.example).kind === 'structured']).toEqual([c.verb, true, c.takes !== undefined]);
  });
});

describe('what the output is', () => {
  it('is a table of releases or revisions, a document, or text', () => {
    expect(helmShape(w('list -A'))).toEqual({ format: 'table', helm: 'releases' });
    expect(helmShape(w('list -n shop'))).toEqual({ format: 'table', helm: 'releases', namespace: 'shop' });
    expect(helmShape(w('history web -n shop'))).toEqual({ format: 'table', helm: 'revisions', release: 'web', namespace: 'shop' });
    expect(helmShape(w('list -o json'))).toEqual({ format: 'json' });
    for (const line of ['get values web', 'get manifest web', 'template web x/y', 'show values x/y']) expect(helmShape(w(line))).toEqual({ format: 'yaml' });
    expect(helmShape(w('search repo x'))).toEqual({ format: 'table', helm: 'charts' });
    expect(helmShape(w('repo list'))).toEqual({ format: 'table' });
    for (const line of ['list -q', 'list --no-headers', 'status web', 'nonsense']) expect(helmShape(w(line))).toBeUndefined();
  });
});
