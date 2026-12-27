import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { MAX_STREAM_LINE_BYTES, MAX_TEXT_BYTES } from '../src/trace.js';
import {
  createStreamRedactor, credentialHelperPaths, redact, redactArgv, redactText, redactWords, typedValues, type RedactTextOptions,
} from '../src/trace.js';

const rt = (t: string, o: Partial<RedactTextOptions> = {}) => redactText(t, { secretContext: false, ...o });
const PW = 'aHVudGVyMg==';
const KEY = 'LS0tLS1CRUdJTiBQUklWQVRFIEtFWS0tLS0tCk1JSUV2UUlCQURBTkJna3Foa2lHOXcwQkFRRUZBQVNDQktjd2dnU2pBZ0VBQW9JQkFRQw==';
const secretObj = (extra: Record<string, unknown> = {}) => ({
  apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
  data: { password: PW, 'tls.key': KEY, '.dockerconfigjson': 'eyJhdXRocyI6e319' },
  metadata: { name: 'y', namespace: 'x', annotations: { 'kubectl.kubernetes.io/last-applied-configuration': `{"data":{"password":"${PW}"}}` } },
  ...extra,
});
const leaks = (s: string) => [PW, KEY, 'eyJhdXRocyI6e319'].filter((v) => s.includes(v));

describe('redact (ruling 1: by field path, never by key name)', () => {
  it('removes data and stringData from a Secret', () => {
    const r = redact('/api/v1/namespaces/x/secrets/y', secretObj({ stringData: { a: 'plain-secret' } }));
    const b = r.body as Record<string, any>;
    expect(b.data).toBeUndefined();
    expect(b.stringData).toBeUndefined();
    expect(r.redacted).toContain('data');
    expect(r.redacted).toContain('stringData');
    expect(JSON.stringify(b)).not.toContain(PW);
    expect(b.metadata.name).toBe('y');
  });
  it('removes data from every item of a SecretList, including items with no kind', () => {
    const list = { kind: 'SecretList', apiVersion: 'v1', items: [
      { metadata: { name: 'a' }, data: { k: PW } }, { kind: 'Secret', metadata: { name: 'b' }, data: { z: KEY } } ] };
    for (const p of ['/api/v1/secrets', '/somewhere/else']) {
      const s = JSON.stringify(redact(p, list).body);
      expect(leaks(s)).toEqual([]);
      expect(s).toContain('"a"');
    }
  });
  it('removes .dockerconfigjson, tls.key and service-account token data', () => {
    const s = JSON.stringify(redact('/x', secretObj({ type: 'kubernetes.io/service-account-token' })).body);
    expect(leaks(s)).toEqual([]);
  });
  it('the fourth case: a key with any name, an annotation copy, and unknown fields are all gone', () => {
    const o = secretObj({ surprise: { nested: 'SENTINEL-1' }, data: { 'my innocuous label': 'SENTINEL-2' } });
    (o.metadata as any).managedFields = [{ fieldsV1: { 'f:data': { 'f:SENTINEL-3': {} } } }];
    const s = JSON.stringify(redact('/x', o).body);
    for (const v of ['SENTINEL-1', 'SENTINEL-2', 'SENTINEL-3', PW]) expect(s).not.toContain(v);
  });
  it('matches kind case-insensitively and any kind that mentions secret', () => {
    expect(JSON.stringify(redact('/x', { KIND: 'secret', data: { a: 'SENT' } }).body)).not.toContain('SENT');
    expect(JSON.stringify(redact('/x', { kind: 'SealedSecret', spec: { encryptedData: 'SENT' } }).body)).not.toContain('SENT');
  });
  it('finds a Secret nested anywhere: watch events, List, Table rows', () => {
    const doc = { kind: 'List', items: [{ type: 'ADDED', object: secretObj() }], rows: [{ object: secretObj() }] };
    expect(leaks(JSON.stringify(redact('/x', doc).body))).toEqual([]);
  });
  it('treats every body on a secrets path as a Secret, even with no kind (a patch)', () => {
    const patch = redact('/api/v1/namespaces/x/secrets/y', { data: { password: PW } });
    expect(JSON.stringify(patch.body)).not.toContain(PW);
    const jsonPatch = redact('/api/v1/namespaces/x/secrets/y?x=1', [{ op: 'add', path: '/data/p', value: PW }]);
    expect(JSON.stringify(jsonPatch.body)).not.toContain(PW);
    expect(redact('/api/v1/namespaces/x/secrets/y', 'raw ' + PW).body).not.toContain(PW);
  });
  it('strips data from a kindless object, unless its parent list says it is not a Secret', () => {
    expect(JSON.stringify(redact('/x', { data: { a: 'SENT' } }).body)).not.toContain('SENT');
    const cm = { kind: 'ConfigMapList', items: [{ metadata: { name: 'c' }, data: { a: 'keep-me' } }] };
    expect(redact('/api/v1/configmaps', cm).body).toEqual(cm);
  });
  it('redacts a Secret embedded as a string, parsed or truncated', () => {
    const embedded = JSON.stringify(secretObj());
    expect(leaks(JSON.stringify(redact('/x', { kind: 'Foo', v: embedded }).body))).toEqual([]);
    const truncated = embedded.slice(0, embedded.indexOf('"type"') - 5);
    expect(leaks(JSON.stringify(redact('/x', { kind: 'Foo', v: truncated }).body))).toEqual([]);
  });
  it('withholds token subresources and TokenRequest status', () => {
    expect(redact('/api/v1/namespaces/x/serviceaccounts/s/token', { status: { token: 'TOK' } }).body).not.toEqual(expect.objectContaining({ status: expect.anything() }));
    expect(JSON.stringify(redact('/x', { kind: 'TokenRequest', status: { token: 'TOK' } }).body)).not.toContain('TOK');
  });
  it('removes credentials from kubeconfig-shaped documents', () => {
    const cfg = { kind: 'Config', users: [{ name: 'u', user: { token: 'TOK', exec: { command: '/home/me/helper' } } }] };
    const s = JSON.stringify(redact('/x', cfg).body);
    expect(s).not.toContain('TOK');
    expect(s).not.toContain('/home/me/helper');
  });
  it('leaves a ConfigMap and a Status untouched', () => {
    const cm = { kind: 'ConfigMap', data: { a: 'b' }, metadata: { name: 'c', annotations: { x: 'y' } } };
    expect(redact('/api/v1/namespaces/x/configmaps/c', cm)).toEqual({ body: cm, redacted: [] });
    const st = { kind: 'Status', status: 'Failure', message: 'secrets "y" not found' };
    expect(redact('/api/v1/namespaces/x/secrets/y', st).body).toEqual(st);
  });
  it('keeps a ConfigMap string that merely looks like JSON', () => {
    const cm = { kind: 'ConfigMap', data: { 'a.json': '{ "a": 1 }' } };
    expect(redact('/x', cm).body).toEqual(cm);
  });
});

describe('redactText (stdout and stderr: ruling 2)', () => {
  const secretYaml = stringify(secretObj());
  it('redacts a Secret in YAML', () => {
    const r = rt(secretYaml);
    expect(leaks(r.text)).toEqual([]);
    expect(r.text).toContain('name: y');
    expect(r.redacted.length).toBeGreaterThan(0);
  });
  it('redacts a Secret in pretty JSON and in NDJSON', () => {
    expect(leaks(rt(JSON.stringify(secretObj(), null, 2)).text)).toEqual([]);
    const nd = JSON.stringify({ type: 'ADDED', object: secretObj() }) + '\n' + JSON.stringify({ type: 'ADDED', object: secretObj() });
    expect(leaks(rt(nd).text)).toEqual([]);
  });
  it('redacts a --v=9 response body on stderr, complete or cut off', () => {
    const body = JSON.stringify(secretObj());
    const log = `I1215 12:00:01.000000 1 round_trippers.go:466] curl -v -XGET 'https://x/api/v1/namespaces/x/secrets/y'\nI1215 12:00:01.1 round_trippers.go:632] Response Body: ${body}\n`;
    expect(leaks(rt(log).text)).toEqual([]);
    const cut = log.slice(0, log.indexOf('"data"') + 40);
    expect(leaks(rt(cut).text)).toEqual([]);
    const cutBeforeKind = `Response Body: ${body.slice(0, body.indexOf('"kind"') - 2)}`;
    expect(leaks(rt(cutBeforeKind).text)).toEqual([]);
    expect(rt(log).text).toContain('round_trippers.go:466');
  });
  it('treats unparseable input as redactable: truncated YAML with data before kind', () => {
    const cut = secretYaml.slice(0, secretYaml.indexOf('kind:'));
    expect(leaks(rt(cut).text)).toEqual([]);
    const midLine = secretYaml.slice(0, secretYaml.indexOf(PW) + 4);
    expect(leaks(rt(midLine).text)).toEqual([]);
  });
  it('withholds flat key lines and long opaque tokens in free text', () => {
    expect(rt(`tls.key: ${KEY}`).text).not.toContain(KEY);
    expect(rt(`something went wrong near ${KEY} ok`).text).not.toContain(KEY);
    expect(rt('-----BEGIN PRIVATE KEY-----\nabc\ndef\n-----END PRIVATE KEY-----').text).not.toContain('abc');
    expect(rt('-----BEGIN PRIVATE KEY-----\nabc\ndef').text).not.toContain('abc');
  });
  it('passes ordinary error text through', () => {
    const e = 'Error from server (NotFound): secrets "y" not found\nerror: unable to connect';
    expect(rt(e)).toEqual({ text: e, redacted: [] });
    const u = 'GET https://host/apis/apps/v1/namespaces/default/deployments/foo-bar 404';
    expect(rt(u).text).toBe(u);
  });
  it('withholds the whole stream above the size cap', () => {
    const r = rt('x '.repeat(5_000_000) + KEY);
    expect(r.text).not.toContain(KEY);
    expect(r.text.length).toBeLessThan(200);
  });
  it('never throws on binary, empty or hostile input', () => {
    for (const s of ['', '\u0000\u0001�', '{'.repeat(100000), '[['.repeat(50000), 'a: &a [*a]', '&a ' + '*a '.repeat(10)]) {
      expect(() => rt(s)).not.toThrow();
    }
  });
});

describe('redactText on unified diffs (ruling 3)', () => {
  const diffFor = (hdr: string, body: string) =>
    `diff -u -N /tmp/LIVE-1/${hdr} /tmp/MERGED-2/${hdr}\n--- /tmp/LIVE-1/${hdr}\t2026-01-01\n+++ /tmp/MERGED-2/${hdr}\t2026-01-01\n${body}`;
  it('withholds the body of a Secret diff, even when the hunk shows neither data: nor kind:', () => {
    const body = `@@ -8,7 +8,7 @@\n   a: 1\n   b: 2\n   c: 3\n-  zzz: ${PW}\n+  zzz: ${KEY}\n   d: 4\n   e: 5\n   f: 6\n`;
    const r = rt(diffFor('v1.Secret.default.name', body));
    expect(leaks(r.text)).toEqual([]);
    expect(r.text).toContain('v1.Secret.default.name');
  });
  it('withholds a diff whose header cannot be classified, or has no header at all', () => {
    expect(leaks(rt(diffFor('weird', `@@ -1 +1 @@\n-  p: ${PW}\n+  p: ${KEY}\n`)).text)).toEqual([]);
    expect(leaks(rt(`@@ -1 +1 @@\n-  p: ${PW}\n+  p: ${KEY}\n`).text)).toEqual([]);
    expect(leaks(rt(`--- a\n+++ b\n@@ -1 +1 @@\n-  p: ${PW}\n`).text)).toEqual([]);
  });
  it('withholds a non-Secret-labelled diff whose body says secret', () => {
    const r = rt(diffFor('v1.ConfigMap.default.x', `@@ -1 +1 @@\n-kind: Secret\n+  p: ${PW}\n`));
    expect(leaks(r.text)).toEqual([]);
  });
  it('handles several files, redacting only the Secret one', () => {
    const t = diffFor('v1.ConfigMap.default.cm', '@@ -1 +1 @@\n-  a: old\n+  a: new\n')
      + diffFor('v1.Secret.default.s', `@@ -1 +1 @@\n-  p: ${PW}\n+  p: ${KEY}\n`);
    const r = rt(t);
    expect(r.text).toContain('+  a: new');
    expect(leaks(r.text)).toEqual([]);
  });
});

describe('credential helper path (ruling 4)', () => {
  const kc = stringify({ users: [{ name: 'u', user: { exec: { command: '/Users/jane.doe/bin/acct-123-login', args: ['x'] } } }, { name: 'v', user: { token: 't' } }] });
  it('extracts exec commands from a kubeconfig', () => {
    expect(credentialHelperPaths(kc)).toEqual(['/Users/jane.doe/bin/acct-123-login']);
    expect(credentialHelperPaths('not: [valid')).toEqual([]);
  });
  it('replaces a known path wherever it appears', () => {
    const r = rt('Unable to connect: getting credentials: exec: executable /Users/jane.doe/bin/acct-123-login failed with exit code 1',
      { literals: credentialHelperPaths(kc) });
    expect(r.text).not.toContain('jane.doe');
    expect(r.text).toContain('failed with exit code 1');
  });
  it('replaces an unknown helper path by the shape of the error', () => {
    for (const e of ['getting credentials: exec: executable /opt/u-9/helper failed with exit code 1',
      'fork/exec /opt/u-9/helper: no such file or directory', 'exec: "acct-9-login": executable file not found in $PATH']) {
      const r = rt(e);
      expect(r.text).not.toMatch(/u-9|acct-9/);
    }
  });

  // The two refusals kubectl v1.36.1 actually produces when the credential-plugin policy stops a
  // helper, copied from the binary's own output. With grants shipped these are the most common
  // credential-plugin errors the app will ever show, and neither was covered: `credentialHelperPaths`
  // deliberately does not make a literal of a bare `aws` (it would shred ordinary output), on the
  // stated grounds that "the error-shape rules cover it" -- and for these two shapes they did not.
  it('replaces the helper named by a credential-plugin POLICY refusal, bare name included', () => {
    const deny = 'Unable to connect to the server: getting credentials: plugin "acct-9-login" not allowed: policy set to "DenyAll"';
    const miss = 'Unable to connect to the server: getting credentials: plugin path "acct-9-login" is not permitted by the credential plugin allowlist';
    for (const e of [deny, miss]) {
      const r = rt(e);
      expect(r.text).not.toContain('acct-9-login');
      expect(r.redacted).toContain('credential-helper');
      // The REASON has to survive: it is the whole diagnostic value of the message, and it is
      // what tells a user to run `kubectlman plugins` rather than to suspect a broken install.
      expect(r.text).toMatch(/DenyAll|not permitted by the credential plugin allowlist/);
    }
  });

  it('replaces an absolute helper path in a policy refusal too', () => {
    const r = rt('getting credentials: plugin "/opt/u-9/helper" not allowed: policy set to "DenyAll"');
    expect(r.text).not.toMatch(/u-9/);
    expect(r.text).toContain('DenyAll');
  });
});

describe('fix round 1', () => {
  it('secretContext withholds output that is nothing but Secret values', () => {
    for (const out of [PW, `{"password":"${PW}"}`, PW + '\n']) {
      expect(leaks(rt(out, { secretContext: true }).text)).toEqual([]);
    }
    expect(rt('', { secretContext: true }).text).toBe('');
    expect(rt(PW).text).toBe(PW); // without context there is nothing to recognise: the caller must pass it
  });
  it('does not vouch for a kind-less object just because its parent has a kind', () => {
    const pod = { kind: 'Pod', foo: { data: { password: 'SENT' } }, spec: { deep: { data: { p: 'SENT2' } } } };
    const s = JSON.stringify(redact('/x', pod).body);
    expect(s).not.toMatch(/SENT/);
  });
  it('a bare List does not vouch for its kind-less items; a typed list does', () => {
    const l = { kind: 'List', items: [{ data: { p: 'SENT' } }] };
    expect(JSON.stringify(redact('/x', l).body)).not.toContain('SENT');
  });
  it('admits only string label values, so an alias cannot smuggle the data map', () => {
    const text = 'kind: Secret\ndata: &d\n  password: hunter2\nmetadata:\n  name: n\n  labels: *d\n';
    expect(rt(text).text).not.toContain('hunter2');
    const nested = redact('/x', { kind: 'Secret', metadata: { labels: { a: 'ok', b: { deep: 'SENT' } } } });
    expect(JSON.stringify(nested.body)).not.toContain('SENT');
    expect(JSON.stringify(nested.body)).toContain('"a":"ok"');
  });
  it('withholds an ExecCredential token', () => {
    const s = JSON.stringify(redact('/x', { kind: 'ExecCredential', apiVersion: 'v1', status: { token: 'SENT' } }).body);
    expect(s).not.toContain('SENT');
  });
  it('removes home paths and unrecognised helper error spellings without being told', () => {
    for (const e of ['unable to read /Users/jane.doe/.kube/acct-123-config',
      'exec plugin /Users/jane.doe/bin/gke-gcloud-auth-plugin returned 1', 'exec: aws-acct-123456789-login: not found',
      'cannot open C:\\Users\\jane.doe\\bin\\login.exe', 'x /home/jdoe/.config/y z']) {
      expect(rt(e).text).not.toMatch(/jane|jdoe|acct-123/);
    }
  });
  it('scrubs a long opaque token on a line of a diff judged safe', () => {
    const t = 'diff -u -N /tmp/LIVE-1/v1.ConfigMap.d.x /tmp/MERGED-2/v1.ConfigMap.d.x\n--- a\n+++ b\n@@ -1 +1 @@\n+  blob: ' + KEY + '\n+  a: new\n';
    const r = rt(t);
    expect(r.text).not.toContain(KEY);
    expect(r.text).toContain('+  a: new');
  });
  it('is bounded: the cap is 4 MiB and hostile nesting is cheap', () => {
    expect(MAX_TEXT_BYTES).toBe(4 * 1024 * 1024);
    const t0 = performance.now();
    rt('{'.repeat(MAX_TEXT_BYTES - 1));
    rt('["a",'.repeat(200_000));
    // A ceiling, not a budget: what this separates is cheap from catastrophic, and the two are
    // orders of magnitude apart. Measured on CI 2026-12-16: linux 1225 ms, macos 1540 ms,
    // windows 2573 ms. The old 6000 could never fire anyway -- vitest's default 5 s timeout is
    // outside it -- so the explicit timeout below is what makes the assertion reachable at all.
    expect(performance.now() - t0).toBeLessThan(20_000);
  }, 30_000);
});

describe('withheld reason', () => {
  it('says that it is only the format, and what to use instead', () => {
    const r = rt('hunter2', { secretContext: true, bare: true });
    expect(r).toMatchObject({ withheld: 'bare-values', redacted: ['bare-values'] });
    expect(r.text).toMatch(/^\[redacted: .*Use -o json or -o yaml\]$/);
    // It says why, and never decides whether.
    expect(rt('hunter2', { bare: true }).text).toBe('hunter2');
  });
  it('distinguishes oversize from secret-context, and neither is set for ordinary output', () => {
    const big = rt('x '.repeat(MAX_TEXT_BYTES) + KEY);
    expect(big).toMatchObject({ withheld: 'oversize', redacted: ['oversize'] });
    expect(big.text).not.toContain(KEY);
    const sec = rt(PW, { secretContext: true });
    expect(sec).toMatchObject({ withheld: 'secret-context' });
    expect(big.withheld).not.toBe(sec.withheld);
    expect(rt('Error from server: boom').withheld).toBeUndefined();
    expect(rt(stringify(secretObj())).withheld).toBeUndefined();
  });
  /*
   * This is a CORRECTNESS test -- a realistic 2.26 MB pod list must be scanned and returned, not
   * withheld -- and it is slow because the scan is slow. The timeout is stated rather than
   * inherited because vitest's default of 5 s was never a decision, and on the first CI run it was
   * not even a safe one. Measured, for the whole test (fixture included), on 2026-12-16:
   *
   *     ubuntu-24.04   2532 ms        macos-15   3822 ms        windows-2025   6861 ms
   *
   * macOS was already inside 1.2 s of the default; Windows, at 1.8x macOS and 2.7x Linux, simply
   * spent what was left. Shrinking the fixture does not help: on a developer laptop the
   * `yaml.stringify` that builds it is 221 ms of ~1010 ms, and of the ~790 ms scan about 513 ms is
   * `yaml`'s own `parseAllDocuments` -- the parse that §2 of the decision record requires, because
   * `parse(…, {logLevel:'silent'})` returns partial data INCLUDING SECRETS on a malformed
   * document. The cost is the price of that ruling.
   *
   * The number below is therefore a ceiling on a known cost, not a budget this test defends. The
   * cost itself is §2's local-DoS note, now quantified: ~2.3 MB of synchronous single-threaded
   * work takes 2.5-6.9 s on CI-class hardware, so the 4 MiB cap admits something like 4.5-12 s
   * during which the service answers nothing.
   */
  it('scans a multi-megabyte, realistic document under the cap rather than withholding it', () => {
    const pod = (i: number) => ({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'p' + i, namespace: 'd' }, spec: { containers: [{ name: 'c', image: 'nginx:1' }] }, status: { phase: 'Running' } });
    const t = stringify({ apiVersion: 'v1', kind: 'List', items: Array.from({ length: 12000 }, (_, i) => pod(i)) });
    expect(t.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(t.length).toBeLessThan(MAX_TEXT_BYTES);
    const r = rt(t);
    expect(r.withheld).toBeUndefined();
    expect(r.text).toBe(t);
  }, 120_000);
});

describe('fix round 3', () => {
  it('withholds a document with duplicate keys instead of trusting either one', () => {
    const t = 'kind: Secret\ndata:\n  password: hunter2\nkind: ConfigMap\n';
    expect(rt(t).text).not.toContain('hunter2');
    expect(rt('kind: ConfigMap\ndata:\n  p: hunter2\nkind: Secret\n').text).not.toContain('hunter2');
  });
  it('withholds, rather than downgrades, a document with an alias', () => {
    const t = 'kind: Secret\npassword: hunter2\ndummy: &a 1\nref: *a\n';
    const r = rt(t);
    expect(r.text).not.toContain('hunter2');
    expect(r.withheld).toBe('unscannable');
  });
  it('reports secret-context before oversize', () => {
    expect(rt('x'.repeat(MAX_TEXT_BYTES + 1), { secretContext: true }).withheld).toBe('secret-context');
  });
  it('measures the cap in UTF-8 bytes', () => {
    const r = rt('\u20ac'.repeat(1_500_000)); // 1.5M code units, 4.5 MB
    expect(r.withheld).toBe('oversize');
    expect(r.text).toContain('bytes');
  });
  it('redact never throws, even on a body nested past the stack', () => {
    let deep: unknown = { data: { p: 'SENT' } };
    for (let i = 0; i < 100_000; i++) deep = { a: deep };
    const r = redact('/api/v1/x', deep);
    expect(JSON.stringify(r.body)).not.toContain('SENT');
    expect(r.redacted).toContain('unscannable');
  });
  it('does not inject a match offset into redacted helper errors', () => {
    expect(rt('exec: executable /opt/u-9/helper failed').text).toBe('exec: executable [redacted] failed');
  });
  it('strips a kind-less Data/STRINGDATA in any case', () => {
    expect(JSON.stringify(redact('/x', { Data: { password: 'SENT' } }).body)).not.toContain('SENT');
    expect(JSON.stringify(redact('/x', { STRINGDATA: { password: 'SENT' } }).body)).not.toContain('SENT');
  });
  it('collects exec args and env, and auth-provider cmd-path, as account-identifying literals', () => {
    const kc = stringify({ users: [
      { name: 'a', user: { exec: { command: 'aws', args: ['--region', 'eks', 'get-token', '--role-arn', 'arn:aws:iam::123456789012:role/x'], env: [{ name: 'P', value: 'acct-prod-77' }] } } },
      { name: 'b', user: { 'auth-provider': { name: 'gcp', config: { 'cmd-path': '/opt/gcloud/bin/gcloud', 'cmd-args': 'config config-helper' } } } },
    ] });
    const l = credentialHelperPaths(kc);
    expect(l).toEqual(expect.arrayContaining(['arn:aws:iam::123456789012:role/x', 'acct-prod-77', '/opt/gcloud/bin/gcloud']));
    expect(l).not.toContain('--region');
    const r = rt('failed: assume arn:aws:iam::123456789012:role/x for acct-prod-77', { literals: l });
    expect(r.text).not.toMatch(/123456789012|acct-prod-77/);
  });
});

describe('fix round 4', () => {
  it('withholds every duplicate-key shape, reporting unscannable rather than scanned', () => {
    for (const t of [
      'kind: Secret\npassword: hunter2\nkind: ConfigMap\n',
      'kind: ConfigMap\ndata:\n  p: hunter2\nkind: Secret\n',
      'kind: List\nitems:\n- kind: Secret\n  data:\n    p: hunter2\n  kind: ConfigMap\n',
    ]) {
      const r = rt(t);
      expect(r.text).not.toContain('hunter2');
      expect(r.withheld).toBe('unscannable');
    }
  });
  it('checks duplicates in linear time', () => {
    const work = (keys: number): number => {
      const t = stringify({ kind: 'ConfigMap', data: Object.fromEntries(Array.from({ length: keys }, (_, i) => ['k' + i, 'v'])) });
      const before = process.cpuUsage();
      expect(rt(t).withheld).toBeUndefined();
      return process.cpuUsage(before).user;
    };
    work(5_000); // or the first of the two is also the one that warms up
    /*
     * Four times the keys against each other, and in processor time, because a limit in seconds failed
     * on a busy runner with nothing wrong. This scan measures 4, on fast and slow cores alike. The
     * check in the yaml library, which holds each key against all the others, measures 11 to 15.
     */
    const small = work(10_000);
    expect(work(40_000) / small).toBeLessThan(8);
  }, 120_000);
  it('withholds a malformed document that shows document keys, but scrubs prose with colons', () => {
    expect(rt('kind: Secret\n\tpassword: hunter2\ndata: {').text).not.toContain('hunter2');
    expect(rt('kind: Secret\npassword: hunter2\n\tdummy: x').withheld).toBe('unscannable');
    const prose = 'Unable to connect: getting credentials: exec: failed: boom';
    expect(rt(prose).text).toBe(prose);
  });
  it('withholds an alias document even with a brace run, and a brace bomb', () => {
    expect(rt('kind: Secret\npassword: hunter2\nx: &a ' + '{'.repeat(40) + '\ny: *a\n').withheld).toBe('unscannable');
    expect(rt('kind: x\n' + '['.repeat(100)).withheld).toBe('unscannable');
  });
  it('account-identifier literals do not shred ordinary output', () => {
    const kc = stringify({ users: [{ name: 'u', user: { exec: { command: 'aws', args: ['--region', 'eu-west-1', 'eks', 'get-token', 'prod', 'json', '--role-arn', 'arn:aws:iam::123456789012:role/x'] } } }] });
    const lits = credentialHelperPaths(kc);
    expect(lits).toContain('arn:aws:iam::123456789012:role/x');
    for (const w of ['prod', 'eks', 'json', 'get-token', 'eu-west-1']) expect(lits).not.toContain(w);
    const out = 'pod/prod-api-7c9 in namespace prod\nconfigmaps "eks-config" not found\naws-node-7x9d2 1/1 Running\nvolume "aws-iam-token"\nkubectl.kubernetes.io/last-applied-configuration';
    const r = rt(out, { literals: lits });
    expect(r.text).toBe(out);
    expect(r.redacted).toEqual([]);
  });
  it('collects static credentials from a kubeconfig', () => {
    const kc = stringify({ users: [
      { name: 'a', user: { token: 'tok-abc', password: 'pw12', 'client-key-data': 'KEYDATA' } },
      { name: 'b', user: { 'auth-provider': { name: 'oidc', config: { 'id-token': 'IDT', 'refresh-token': 'refresh-1', 'client-secret': 'cs-123' } } } },
    ] });
    const l = credentialHelperPaths(kc);
    expect(l).toEqual(expect.arrayContaining(['tok-abc', 'pw12', 'KEYDATA', 'refresh-1', 'cs-123']));
    expect(rt('refresh failed: refresh-1 for cs-123', { literals: l }).text).not.toMatch(/refresh-1|cs-123/);
  });
});

describe('fix round 5', () => {
  it('a decoy-cased kind key cannot hide a Secret, in text and on the wire', () => {
    const y = 'KIND: ConfigMap\nkind: Secret\ndata:\n  password: hunter2\n';
    expect(rt(y).text).not.toContain('hunter2');
    expect(rt(JSON.stringify({ KIND: 'ConfigMap', kind: 'Secret', data: { password: 'hunter2' } })).text).not.toContain('hunter2');
    expect(JSON.stringify(redact('/apis/x/v1/crs/y', { Kind: 'Foo', kind: 'Secret', data: { p: 'hunter2' } }).body)).not.toContain('hunter2');
    const nested = { kind: 'MyCR', spec: { KIND: 'ConfigMap', kind: 'Secret', data: { p: 'hunter2' } } };
    expect(JSON.stringify(redact('/apis/x/v1/crs/y', nested).body)).not.toContain('hunter2');
  });
  it('a command named `aws` or `kubectl` is not a global literal', () => {
    for (const command of ['aws', 'kubectl', 'gke-gcloud-auth-plugin']) {
      expect(credentialHelperPaths(stringify({ users: [{ name: 'u', user: { exec: { command } } }] }))).toEqual([]);
    }
    expect(credentialHelperPaths(stringify({ users: [{ name: 'u', user: { exec: { command: '/usr/local/bin/aws' } } }] }))).toEqual(['/usr/local/bin/aws']);
    expect(rt('x /Users/jane.doe/bin/acct-123-login failed', { literals: credentialHelperPaths(stringify({ users: [{ name: 'u', user: { exec: { command: 'acct-123-login' } } }] })) }).text).not.toContain('acct-123');
  });
  it('does not let an explain-looking header exempt what follows it', () => {
    expect(rt('KIND: Secret\nVERSION: v1\n data:\n   password: hunter2\n').text).not.toContain('hunter2');
    expect(rt('KIND: Secret\nVERSION: v1\ndata:\n  password: hunter2\n').text).not.toContain('hunter2');
  });
});

describe('documentation, stated by the caller', () => {
  const explain = [
    'KIND:       Secret',
    'VERSION:    v1',
    '',
    'DESCRIPTION:',
    '    Secret holds secret data of a certain type.',
    '',
    'FIELDS:',
    '  data\t<map[string]string>',
    '    Data contains the secret data.',
    '',
  ].join('\n');

  it('keeps an explain page that the document reducers would have withheld', () => {
    // Without the caller saying so, this is a kind-ful document that cannot be read: withheld.
    const guessed = rt(explain);
    expect(guessed.text).not.toContain('Data contains the secret data.');
    // With the caller saying so, it survives whole.
    const stated = rt(explain, { documentation: true });
    expect(stated.text).toBe(explain);
    expect(stated.withheld).toBeUndefined();
  });

  it('does not turn the scrubs off: a prefix cannot smuggle the rest of a stream past them', () => {
    const token = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----';
    const r = rt(`${explain}\n${token}\n${pem}\n/Users/jane.doe/secrets\n`, { documentation: true, literals: ['/opt/acct-123/login'] });
    expect(r.text).not.toContain(token);
    expect(r.text).not.toContain('MIIBOgIBAAJBAK');
    expect(r.text).not.toContain('jane.doe');
    expect(r.redacted).toEqual(expect.arrayContaining(['token', 'pem', 'home-path']));
    expect(rt(`${explain}\n/opt/acct-123/login\n`, { documentation: true, literals: ['/opt/acct-123/login'] }).text)
      .not.toContain('acct-123');
  });

  it('never outranks secretContext, which is decided first', () => {
    const r = rt(explain, { documentation: true, secretContext: true });
    expect(r.withheld).toBe('secret-context');
    expect(r.text).not.toContain('FIELDS');
  });
});

describe('redactArgv', () => {
  it('replaces the value and keeps the key, in both spellings', () => {
    expect(redactArgv(['create', 'secret', 'generic', 'db', '--from-literal=password=hunter2']))
      .toEqual(['create', 'secret', 'generic', 'db', '--from-literal=password=[redacted]']);
    expect(redactArgv(['create', 'secret', 'generic', 'db', '--from-literal', 'password=hunter2']))
      .toEqual(['create', 'secret', 'generic', 'db', '--from-literal', 'password=[redacted]']);
  });

  it('replaces every occurrence, not the first', () => {
    const argv = ['create', 'secret', 'generic', 'db',
      '--from-literal=user=admin', '--from-literal', 'password=hunter2', '--from-literal=token=t0ken'];
    expect(redactArgv(argv)).toEqual(['create', 'secret', 'generic', 'db',
      '--from-literal=user=[redacted]', '--from-literal', 'password=[redacted]', '--from-literal=token=[redacted]']);
    expect(redactArgv(argv).join(' ')).not.toMatch(/admin|hunter2|t0ken/);
  });

  it('replaces a whole value that carries no key, such as a path', () => {
    expect(redactArgv(['create', 'secret', 'generic', 'db', '--from-file=/Users/jane.doe/.ssh/id_rsa']))
      .toEqual(['create', 'secret', 'generic', 'db', '--from-file=[redacted]']);
    expect(redactArgv(['create', 'secret', 'generic', 'db', '--from-env-file', '/Users/jane.doe/.env']))
      .toEqual(['create', 'secret', 'generic', 'db', '--from-env-file', '[redacted]']);
    // `key=path` keeps the key, which says what the secret is for.
    expect(redactArgv(['--from-file=ssh-privatekey=/Users/jane.doe/.ssh/id_rsa']))
      .toEqual(['--from-file=ssh-privatekey=[redacted]']);
  });

  it('covers the whole docker-registry credential, but not the registry itself', () => {
    expect(redactArgv(['create', 'secret', 'docker-registry', 'reg', '--docker-server=registry.example.com',
      '--docker-username=jane', '--docker-password', 'hunter2', '--docker-email=jane@example.com']))
      .toEqual(['create', 'secret', 'docker-registry', 'reg', '--docker-server=registry.example.com',
        '--docker-username=[redacted]', '--docker-password', '[redacted]', '--docker-email=[redacted]']);
  });

  it('removes the WHOLE value of a flag with no key side, `=` signs and all', () => {
    // Keeping a key side here retained 26 of 28 characters: base64 padding is not a separator.
    const pw = 'QWxhZGRpbjpvcGVuIHNlc2FtZQ==';
    expect(redactArgv(['create', 'secret', 'docker-registry', 'r', `--docker-password=${pw}`]))
      .toEqual(['create', 'secret', 'docker-registry', 'r', '--docker-password=[redacted]']);
    expect(redactArgv(['--docker-password', pw])).toEqual(['--docker-password', '[redacted]']);
    // The GCR `_json_key` form, where the first `=` is padding inside the private key itself.
    const jsonKey = '{"type":"service_account","private_key":"-----BEGIN PRIVATE KEY-----\nMIIEvQ==\n"}';
    expect(redactArgv(['--docker-password', jsonKey]).join(' ')).not.toContain('private_key');
    expect(redactArgv([`--docker-email=jane=doe@example.com`])).toEqual(['--docker-email=[redacted]']);
    expect(redactArgv(['--from-env-file=/Users/jane.doe/a=b.env'])).toEqual(['--from-env-file=[redacted]']);
  });

  it('keeps only the FIRST `=` as the key boundary for a keyed flag', () => {
    // A literal value may itself contain `=`; everything after the first one is the value.
    expect(redactArgv(['--from-literal=password=hunter2==padded=']))
      .toEqual(['--from-literal=password=[redacted]']);
    expect(redactArgv(['--from-literal=password=hunter2==padded=']).join('')).not.toContain('hunter2');
  });

  it('covers `create secret tls`, whose key and cert are paths like --from-file’s', () => {
    expect(redactArgv(['create', 'secret', 'tls', 'web', '--key=/Users/jane.doe/certs/web.key', '--cert', '/Users/jane.doe/certs/web.crt']))
      .toEqual(['create', 'secret', 'tls', 'web', '--key=[redacted]', '--cert', '[redacted]']);
    // Only these exact flags: kubectl v1.36.1 defines --key/--cert on `create secret tls` alone.
    expect(redactArgv(['get', 'pods', '--allow-missing-template-keys=true']))
      .toEqual(['get', 'pods', '--allow-missing-template-keys=true']);
  });

  it('leaves every other word alone, shorthands and separators included', () => {
    const argv = ['get', 'secret', 'db', '-o', 'jsonpath={.data.password}', '--', '--from-literal'];
    expect(redactArgv(argv)).toEqual(argv);
    expect(redactArgv(['apply', '-f', '/work/deploy.yaml', '-n', 'prod'])).toEqual(['apply', '-f', '/work/deploy.yaml', '-n', 'prod']);
  });

  it('does not stop at `--`: a credential on a command line is a credential', () => {
    expect(redactArgv(['exec', 'web-1', '--', 'app', '--from-literal=p=hunter2']))
      .toEqual(['exec', 'web-1', '--', 'app', '--from-literal=p=[redacted]']);
  });

  it('takes the next word whatever it looks like, because pflag does', () => {
    expect(redactArgv(['create', 'secret', 'generic', 'db', '--from-literal', '--dry-run=client']))
      .toEqual(['create', 'secret', 'generic', 'db', '--from-literal', '--dry-run=[redacted]']);
    // Nothing follows it at all: there is no value to replace and nothing to drop.
    expect(redactArgv(['create', 'secret', 'generic', 'db', '--from-literal']))
      .toEqual(['create', 'secret', 'generic', 'db', '--from-literal']);
    expect(redactArgv(['--from-literal='])).toEqual(['--from-literal=[redacted]']);
  });

  it('is idempotent, so a receipt redacted twice is unchanged', () => {
    const once = redactArgv(['--from-literal=password=hunter2', '--docker-password', 'hunter2']);
    expect(redactArgv(once)).toEqual(once);
  });
});

/*
 * The streaming redactor. Everything here is about ONE property: a credential that arrives in
 * pieces must not survive because no single piece matched. Each test names the piece boundary it
 * puts the credential across.
 */
describe('createStreamRedactor', () => {
  /** Everything the redactor let through, start to finish, as one string. */
  const through = (chunks: readonly string[], o: Partial<RedactTextOptions> = {}): string => {
    const r = createStreamRedactor({ secretContext: false, ...o });
    return chunks.map((c) => r.push(c)).join('') + r.flush();
  };

  it('passes complete lines through, redacted', () => {
    const r = createStreamRedactor({ secretContext: false });
    expect(r.push('tick 1\ntick 2\n')).toBe('tick 1\ntick 2\n');
    expect(r.flush()).toBe('');
  });

  it('holds a chunk back until it has a newline to scan to', () => {
    const r = createStreamRedactor({ secretContext: false });
    // Nothing goes out: the rest of this line has not arrived, so it cannot be scanned yet.
    expect(r.push('tick ')).toBe('');
    expect(r.push('1\n')).toBe('tick 1\n');
  });

  it('emits the tail on flush, so a last line with no newline is not lost', () => {
    const r = createStreamRedactor({ secretContext: false });
    expect(r.push('no newline here')).toBe('');
    expect(r.flush()).toBe('no newline here');
  });

  it('catches an opaque token split across two reads', () => {
    const token = 'AbCdEf0123456789AbCdEf0123456789xyz';
    const out = through(['before ' + token.slice(0, 10), token.slice(10) + ' after\n']);
    expect(out).not.toContain(token.slice(10));
    expect(out).toContain('[redacted]');
  });

  /*
   * The one that needs state across chunks rather than a wider buffer. A PEM body line can be
   * uppercase and digits only, which `isOpaque` deliberately does not match (it needs all three
   * cases, so that ordinary words survive) -- so the line-by-line scan would hand it straight
   * through. The BEGIN is in one read and the END in another, and neither read contains both.
   */
  it('withholds a PEM body whose BEGIN and END arrive in different reads', () => {
    const body = 'MIIBOGIBAAJBAKJQWERTYUIOPASDFGH1234567890';
    // Stated, so this test cannot pass for the wrong reason: the body line alone is NOT caught by
    // the opaque-token scrub, which is why the redactor has to remember it is inside a key.
    expect(rt(body + '\n').text).toContain(body);
    const out = through([
      'starting up\n-----BEGIN RSA PRIVATE KEY-----\n',
      body + '\n',
      '-----END RSA PRIVATE KEY-----\nready\n',
    ]);
    expect(out).not.toContain(body);
    expect(out).toContain('starting up');
    expect(out).toContain('ready');
  });

  it('keeps withholding when the key never ends, rather than releasing it on flush', () => {
    const body = 'MIIBOGIBAAJBAKJQWERTYUIOPASDFGH1234567890';
    const out = through(['-----BEGIN RSA PRIVATE KEY-----\n', body + '\n', body]);
    expect(out).not.toContain(body);
  });

  it('withholds a line longer than the scan cap instead of scanning half of it', () => {
    const huge = 'A'.repeat(MAX_STREAM_LINE_BYTES + 1);
    const r = createStreamRedactor({ secretContext: false });
    const out = r.push(huge);
    expect(out).not.toContain('AAAA');
    expect(out).toContain('[redacted');
    expect(r.categories()).toContain('unscannable');
  });

  it('stays inside a key across a dropped over-long line', () => {
    const body = 'MIIBOGIBAAJBAKJQWERTYUIOPASDFGH1234567890';
    // The BEGIN and a megabyte of body with no newline in it at all: the over-long line is
    // dropped, and dropping it must not forget that what follows is still key material.
    const out = through([
      '-----BEGIN RSA PRIVATE KEY-----' + 'A'.repeat(MAX_STREAM_LINE_BYTES + 1),
      body + '\n-----END RSA PRIVATE KEY-----\n',
    ]);
    expect(out).not.toContain(body);
  });

  it('says once that a Secret-reading command is not streamed, and sends none of it', () => {
    const r = createStreamRedactor({ secretContext: true });
    const first = r.push('password: hunter2\n');
    expect(first).not.toContain('hunter2');
    expect(first).toContain('[redacted');
    // Said once. A marker per chunk would be the whole stream again, in markers.
    expect(r.push('password: hunter2\n')).toBe('');
    expect(r.flush()).toBe('');
    expect(r.categories()).toContain('secret-context');
  });

  it('removes the literals it is given, across a chunk boundary', () => {
    const out = through(['run ', '/Users/x/bin/aws-helper', ' done\n'], { literals: ['/Users/x/bin/aws-helper'] });
    expect(out).not.toContain('aws-helper');
    expect(out).toContain('[redacted]');
  });

  it('accumulates what it removed, so a receipt can say what was taken out', () => {
    const r = createStreamRedactor({ secretContext: false });
    r.push('-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n');
    r.push('token AbCdEf0123456789AbCdEf0123456789\n');
    expect(r.categories()).toEqual(['pem', 'token']);
  });
});

describe('what else on a command line is remembered without its value', () => {
  it.each([
    [['set', 'env', 'deploy/web', 'DB_PASSWORD=hunter2', 'A-'], ['set', 'env', 'deploy/web', 'DB_PASSWORD=[redacted]', 'A-']],
    [['-n', 'x', 'set', 'env', 'deploy/web', '-e', 'P=hunter2'], ['-n', 'x', 'set', 'env', 'deploy/web', '-e', 'P=[redacted]']],
    [['set', 'env', 'deploy/web', '--env=P=a=b', '-l', 'app=web'], ['set', 'env', 'deploy/web', '--env=P=[redacted]', '-l', 'app=web']],
    [['run', 'x', '--image=y', '--env', 'P=hunter2'], ['run', 'x', '--image=y', '--env', 'P=[redacted]']],
    [['patch', 'secret', 'db', '-p', '{"stringData":{"p":"hunter2"}}'], ['patch', 'secret', 'db', '-p', '[redacted]']],
    [['patch', 'secret', 'db', '-p{"data":{"p":"aHVudGVyMg=="}}'], ['patch', 'secret', 'db', '-p[redacted]']],
    [['patch', 'deploy', 'w', '--patch={"spec":{"env":[{"name":"P","value":"hunter2"}]}}'], ['patch', 'deploy', 'w', '--patch=[redacted]']],
    [['patch', 'secret', 'db', '--type=json', '-p=[{"op":"add","path":"/data/p","value":"eA=="}]'], ['patch', 'secret', 'db', '--type=json', '-p=[redacted]']],
    [['run', 'x', '--overrides={"spec":{"containers":[{"env":[]}]}}'], ['run', 'x', '--overrides=[redacted]']],
  ])('%j', (argv, kept) => {
    expect(redactArgv(argv)).toEqual(kept);
    expect(redactArgv(kept)).toEqual(kept);
  });

  it('and what says nothing of the kind stays readable', () => {
    for (const argv of [
      ['patch', 'deploy', 'web', '-p', '{"spec":{"replicas":3}}'], ['logs', '-p', 'web', '-c', 'data'], ['set', 'image', 'deploy/web', 'web=nginx:1.27'],
      ['get', 'pods', '-l', 'env=data'], ['label', 'pod', 'web', 'env=prod'],
    ]) expect(redactArgv(argv)).toEqual(argv);
  });
});

describe('the values that were typed and are not kept', () => {
  const typed = (...argv: string[]) => typedValues(argv, redactArgv(argv));
  it('are those a password could be, so that they can be taken out of what came back', () => {
    expect(typed('set', 'env', 'deploy/web', 'DB_PASSWORD=hunter2')).toEqual(['hunter2']);
    expect(typed('create', 'secret', 'generic', 'db', '--from-literal=p=s3cr3t-pw')).toEqual(['s3cr3t-pw']);
    expect(typed('patch', 'deploy', 'web', '--patch={"spec":{"app.kubernetes.io/x":"y","env":[{"name":"P","value":"hunter2"}]}}')).toEqual(['hunter2']);
  });
  it('and not a word or a number that is all over a cluster', () => {
    expect(typed('set', 'env', 'deploy/web', 'A=default', 'B=1', 'C=true', 'D=IfNotPresent')).toEqual([]);
    expect(typed('get', 'pods', '-n', 'shop-2024')).toEqual([]);
  });
});

describe('a jsonpath in a text', () => {
  it('is no document that broke off, as in the notes of nearly every chart', () => {
    const notes = [
      '1. Get the URL by running these commands:',
      '  export NODE_PORT=$(kubectl get --namespace shop -o jsonpath="{.spec.ports[0].nodePort}" services web)',
      '  export IP=$(kubectl get nodes -o jsonpath="{.items[0].status.addresses[?(@.type==\'ExternalIP\')].address}")',
      '  kubectl get pods -o jsonpath=\'{range .items[*]}{.metadata.name}{end}\'', '  echo http://$IP:$NODE_PORT', '',
    ].join('\n');
    expect(rt(notes)).toEqual({ text: notes, redacted: [] });
  });

  it('does not take along what comes after it, or something that has a value in it', () => {
    for (const line of ['{.items} {"password":"hunter2"', '{.password: hunter2}', '{range: hunter2}', '{.a {b: hunter2}}', '{"a":"hunter2"', '{.a}{pw: hunter2}']) {
      expect(rt(`note ${line}\n`).text, line).not.toContain('hunter2');
    }
  });
});

describe('what kubectl describe prints', () => {
  const POD = [
    'Name:             web-1',
    'Labels:           app=web',
    'Containers:',
    '  app:',
    '    Image:         busybox:1.36',
    '    Port:          <none>',
    '    Command:',
    '      sleep',
    '      3600',
    '    Environment:',
    '      LOG_LEVEL:    debug',
    "      DB_PASSWORD:  <set to the key 'password' in secret 'db'>  Optional: false",
    '    DB_HOST:        postgres://db:5432/shop',
    'Volumes:',
    '  creds:',
    '    TokenExpirationSeconds:  3607',
    '    Type:        Secret (a volume populated by a Secret)',
    '    SecretName:  db',
    'Events:          <none>',
    '',
  ].join('\n');

  it('is all kept, down to which Secret a value comes from', () => {
    expect(rt(POD, { description: true })).toEqual({ text: POD, redacted: [] });
  });

  it('loses a password that was given to the container as it is', () => {
    for (const line of ['DB_PASSWORD:  hunter2', 'API_TOKEN:    hunter2', 'aws_secret_access_key:  hunter2', 'APIKEY: hunter2',
      'DATABASE_URL:  postgres://shop:hunter2@db/shop']) {
      const r = rt(POD.replace('LOG_LEVEL:    debug', line), { description: true });
      expect(r.text, line).not.toContain('hunter2');
      expect(r.text, line).toContain('busybox:1.36');
      expect(r.redacted, line).toEqual(['line']);
    }
  });

  it('is treated as before when a Secret is written out in it', () => {
    const cm = `Name:  seed\n\nData\n====\ndb.yaml:\n----\napiVersion: v1\nkind: Secret\ndata:\n  password: ${PW}\n`;
    expect(leaks(rt(cm, { description: true }).text)).toEqual([]);
    const json = `Name:  seed\nAnnotations:  last: {"kind":"Secret","data":{"password":"${PW}"}}\n`;
    expect(leaks(rt(json, { description: true }).text)).toEqual([]);
  });

  it('is nothing at all when it is about a Secret', () => {
    expect(rt(POD, { description: true, secretContext: true }).withheld).toBe('secret-context');
  });
});

describe('a sentence about an object', () => {
  it('has no credentials in it, also not the ones a program wrote when it stopped', () => {
    for (const [words, clean] of [
      ['cannot connect: Authorization: Bearer abcdefghijklmnop123456', 'cannot connect: Authorization: Bearer [redacted]'],
      ['no answer from postgres://app:hunter2@db:5432/shop, giving up', 'no answer from postgres://[redacted]@db:5432/shop, giving up'],
      ['no answer from amqp://app:hunter 2@mq', 'no answer from amqp://[redacted]@mq'],
      ['host=db user=app password=hunter2 sslmode=off', 'host=db user=app password=[redacted] sslmode=off'],
      ['--db.password=hunter2 is wrong', '--db.password=[redacted] is wrong'],
      ['DB_PASSWORD="hunter2 and more" is wrong', 'DB_PASSWORD=[redacted] is wrong'],
    ] as const) expect(redactWords(words)).toBe(clean);
  });

  it('keeps everything a cluster says', () => {
    for (const words of [
      'secret "db-login" not found', "couldn't find key password in Secret shop/db-login", 'no node can take it: 2 node(s) had untolerated taint {dedicated: db}',
      'Get "http://10.0.0.7:8080/ready": connection refused', 'Failed to pull image "example.com/web@sha256:0f1e2d": Get "https://example.com/v2/": denied', 'basic auth is off',
    ]) expect(redactWords(words)).toBe(words);
  });
});
