import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../src/auth.js';
import type { Binary } from '../src/binaries.js';
import { freeze } from '../src/command.js';
import { approvalToken, checkApproval } from '../src/gate.js';
import { pluginReport } from '../src/grants.js';
import { readTargets } from '../src/kubeconfig.js';
import { resolvePublicDir } from '../src/paths.js';
import { defaultPrefs, MAX_INGEST_CEILING, type Prefs } from '../src/prefs.js';
import { isUsableCwd } from '../src/resolve.js';
import { MAX_KEEP } from '../src/store.js';
import { provenanceOf } from '../src/run.js';
import type { AppDeps, BinariesReport, BinaryDeps, ServiceOptions, ViewDeps } from '../src/options.js';
import { createService } from '../src/service.js';

const fixture = (name: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', name);

const codeDir = fileURLToPath(new URL('../public/page/', import.meta.url));
/** The page's code, all of its files behind each other. */
const pageCode = async (): Promise<string> =>
  (await Promise.all((await fs.readdir(codeDir)).map((name) => fs.readFile(path.join(codeDir, name), 'utf8')))).join('\n');

/*
 * One function out of the page source, by name, counted to its matching brace.
 *
 * The page has no build step, so its behaviour is asserted by reading the bytes this service
 * serves and cutting one function out of them. It is counted rather than cut at the next
 * `\n  }\n`, because a Windows checkout has CRLF: that string is not in such a file at all,
 * `indexOf` answers -1, and `slice(0, -1)` hands back the whole rest of the file rather than
 * nothing. Measured on a converted copy, 82,608 characters where 2,027 were meant.
 *
 * Every assertion over those slices was `toContain`, which passes whether the slice is the
 * function or the file, so the idiom survived. The first NEGATIVE assertion over one is what
 * found it, green on macOS and red on windows-2025. Counting braces cares about neither the line
 * endings nor the indentation, and an unbalanced function raises rather than growing.
 */
function functionNamed(source: string, name: string): string {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  expect([name, start]).not.toEqual([name, -1]);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`${name} is not brace-balanced`);
}

const binaries: BinariesReport = {
  binaries: [
    { path: '/usr/local/bin/kubectl', version: 'v1.36.1', managed: false },
    { path: '/cache/v1.35.0/kubectl', version: 'v1.35.0', managed: true, sha256: 'ab'.repeat(32), signature: 'unavailable' },
  ],
  resolved: { path: ['/usr/local/bin', '/usr/bin'], source: 'login-shell', shell: '/bin/zsh' },
  selected: '/cache/v1.35.0/kubectl',
};

const view: ViewDeps = {
  // The real reader over a real file: the no-credentials property below is only worth asserting
  // against the thing that actually parses a kubeconfig.
  targets: () => readTargets([
    fixture('exec-secrets.yaml'), fixture('no-cluster.yaml'), fixture('malformed.yaml'),
  ]),
  binaries: () => binaries,
};

let tmp: string;
let app: FastifyInstance;
let token: string;

const host = () => `127.0.0.1:${(app.server.address() as { port: number }).port}`;
const origin = () => `http://${host()}`;

const serve = async (opts: Partial<Pick<ServiceOptions, 'view' | 'binaries' | 'helm' | 'prefs' | 'app' | 'assistant'>> = { view }) => {
  const tokenPath = path.join(tmp, 'token');
  token = await issueToken(tokenPath);
  app = createService({ tokenPath, bindHost: '127.0.0.1', ...opts });
  await app.listen({ host: '127.0.0.1', port: 0 });
};

const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { host: host(), authorization: `Bearer ${token}`, ...headers } });

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: { host: host(), authorization: `Bearer ${token}`, ...headers },
    payload: payload as object,
  });

const put = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'PUT',
    url,
    headers: { host: host(), authorization: `Bearer ${token}`, ...headers },
    payload: payload as object,
  });

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kubectlman-service-'));
});
afterEach(async () => {
  await app?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('GET /v1/targets', () => {
  it('answers 401 without the bearer token', async () => {
    await serve();
    expect((await get('/v1/targets', { authorization: 'Bearer wrong' })).statusCode).toBe(401);
    const bare = await app.inject({ method: 'GET', url: '/v1/targets', headers: { host: host() } });
    expect(bare.statusCode).toBe(401);
  });

  it('answers 403 for a foreign Host and for any origin but its own', async () => {
    await serve();
    expect((await get('/v1/targets', { host: 'evil.example' })).statusCode).toBe(403);
    expect((await get('/v1/targets', { origin: 'https://evil.example' })).statusCode).toBe(403);
    // The page the service serves is the one origin that may call it. A browser attaches this
    // header to every POST, same-origin included.
    expect((await get('/v1/targets', { origin: origin() })).statusCode).toBe(200);
    expect((await post('/v1/command', { text: 'kubectl get pods' }, { origin: origin() })).statusCode).toBe(200);
  });

  it('answers with readTargets’ whole report: targets, warnings, refusals and file errors', async () => {
    await serve();
    const res = await get('/v1/targets');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.targets).toEqual([
      { id: 'cloud', context: 'cloud', namespace: 'default', server: 'https://x.example:6443' },
    ]);
    // A context that cannot be targeted is reported with its reason, never dropped silently.
    expect(body.refusedContexts).toEqual(['orphan']);
    expect(body.warnings[0]).toMatchObject({ context: 'orphan', kind: 'no-server' });
    // So is a file that could not be read at all — with a category, never the parser's own text,
    // which would quote the kubeconfig back at the page.
    expect(body.fileErrors).toEqual([
      { file: fixture('malformed.yaml'), reason: 'malformed YAML', line: 12, col: 9 },
    ]);
    expect((await get('/v1/targets')).body).not.toContain('AKIA-SUPER-SECRET-VALUE');
  });

  it('sends the browser no credential from the kubeconfig, and no field one could come from', async () => {
    await serve();
    const text = (await get('/v1/targets')).body;
    // The fixture's user block holds a static token, an exec helper, its args and its env.
    for (const secret of ['static-bearer-value', 'AKIA-NOT-REAL', 'hunter2', '/usr/local/bin/helper']) {
      expect(text).not.toContain(secret);
    }
    for (const field of ['users', 'user', 'exec', 'token', 'client-certificate', 'client-key']) {
      expect(text).not.toContain(`"${field}"`);
    }
    expect(Object.keys((await get('/v1/targets')).json().targets[0]).sort())
      .toEqual(['context', 'id', 'namespace', 'server']);
  });

  it('omits credentialPlugins, which readTargets reports but this route must not pass through', async () => {
    await serve();
    const body = (await get('/v1/targets')).json();
    // readTargets DOES report it — the fixture's user has an exec block — and GET /v1/plugins is
    // where it is served, with the consent text. The target tree keeps its old property: no part
    // of the kubeconfig's `users` block reaches it.
    expect(body).not.toHaveProperty('credentialPlugins');
    expect(Object.keys(body).sort()).toEqual(['fileErrors', 'names', 'refusedContexts', 'targets', 'warnings']);
  });

  it('answers 503 when the service was started with no views', async () => {
    await serve({});
    expect((await get('/v1/targets')).statusCode).toBe(503);
    expect((await get('/v1/targets')).json()).toEqual({ error: 'views-not-configured' });
  });
});

describe('GET /v1/binaries', () => {
  it('answers 401 without the bearer token', async () => {
    await serve();
    expect((await get('/v1/binaries', { authorization: 'Bearer wrong' })).statusCode).toBe(401);
  });

  it('answers with every binary found, the version each reported, and the PATH behind them', async () => {
    await serve();
    const res = await get('/v1/binaries');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.binaries.map((b: { path: string; version: string }) => [b.path, b.version])).toEqual([
      ['/usr/local/bin/kubectl', 'v1.36.1'],
      ['/cache/v1.35.0/kubectl', 'v1.35.0'],
    ]);
    // A managed binary's signature state travels with it: a UI must not present 'unavailable'
    // as a verified publisher, and it cannot do that without being told.
    expect(body.binaries[1]).toMatchObject({ managed: true, signature: 'unavailable' });
    expect(body.resolved).toMatchObject({ source: 'login-shell', path: ['/usr/local/bin', '/usr/bin'] });
    expect(body.selected).toBe('/cache/v1.35.0/kubectl');
  });

  it('answers 403 for a foreign Host and 503 with no views', async () => {
    await serve();
    expect((await get('/v1/binaries', { host: 'evil.example' })).statusCode).toBe(403);
    await app.close();
    await serve({});
    expect((await get('/v1/binaries')).statusCode).toBe(503);
  });
});

describe('POST /v1/command', () => {
  it('answers 401 without the bearer token', async () => {
    await serve();
    expect((await post('/v1/command', { text: 'kubectl get pods' }, { authorization: 'Bearer no' })).statusCode)
      .toBe(401);
  });

  it('parses a command line into the fields, with the argv it freezes to', async () => {
    await serve();
    const res = await post('/v1/command', { text: 'kubectl get pods web-1 -n prod -o json' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      parsed: {
        kind: 'structured',
        value: { verb: 'get', kind: 'pods', name: 'web-1', namespace: 'prod', flags: [{ name: '-o', value: 'json', enabled: true }] },
      },
      argv: ['get', 'pods', 'web-1', '-n', 'prod', '-o', 'json'],
      verb: { kind: 'verb', index: 0, word: 'get' },
      dispatched: { kind: 'name', index: 0, word: 'get' },
      variables: [],
    });
  });

  it('renders the fields into a command line that freezes to the same words', async () => {
    await serve();
    const res = await post('/v1/command', {
      structured: { verb: 'get', kind: 'pods', namespace: 'kube-system', flags: [{ name: '-o', value: 'wide', enabled: true }] },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.text).toBe('kubectl get pods -n kube-system -o wide');
    // The binding is only worth anything if the text it produces freezes to the argv the engine
    // would execute: assert that here rather than trusting the two to agree.
    expect(freeze(body.text)).toEqual(body.argv);
  });

  it('says which namespace a command is about, and leaves it out when a manifest does', async () => {
    await serve();
    for (const [text, namespace] of [
      ['kubectl get pods -n shop', { kind: 'named', name: 'shop' }], ['kubectl logs -f web -nshop', { kind: 'named', name: 'shop' }],
      ['helm upgrade web x/y -n shop', { kind: 'named', name: 'shop' }], ['kubectl get pods', { kind: 'unset' }], ['', { kind: 'unset' }],
      ['kubectl get pods -A', { kind: 'all' }], ['helm list -A', { kind: 'all' }],
      ['kubectl apply -f -', undefined], ['kubectl apply -n shop -f -', { kind: 'named', name: 'shop' }], ['helm upgrade web x/y -f -', { kind: 'unset' }],
    ] as const) expect([text, (await post('/v1/command', { text })).json().namespace]).toEqual([text, namespace]);
  });

  it('says why a line has no field view, and names the word kubectl would dispatch on', async () => {
    await serve();
    const res = await post('/v1/command', { text: 'kubectl --force events delete --all' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.parsed).toEqual({
      kind: 'unstructured',
      reason: 'it has flags before the verb',
    });
    // The two positions differ, which is the whole reason the page is told both: a reader of the
    // argv calls `events` the verb, and cobra dispatches on `delete`.
    expect(body.verb).toMatchObject({ kind: 'verb', word: 'events' });
    expect(body.dispatched).toMatchObject({ kind: 'name', word: 'delete' });
  });

  it('reports unbalanced quoting as a freeze error rather than throwing', async () => {
    await serve();
    const res = await post('/v1/command', { text: "kubectl get 'pods" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ argv: null, freezeError: expect.stringContaining('unbalanced quoting') });
    expect(res.json().parsed.kind).toBe('unstructured');
  });

  it('keeps the variables visible instead of resolving them', async () => {
    await serve();
    const res = await post('/v1/command', { text: 'kubectl get pod {{pod}} -n {{ns}}' });
    expect(res.json().variables).toEqual(['pod', 'ns']);
    expect(res.json().text).toBe('kubectl get pod {{pod}} -n {{ns}}');
  });

  it('reads a command without kubectl in front, and the first one of a line with a pipe', async () => {
    await serve();
    const bare = (await post('/v1/command', { text: 'k get pods' })).json();
    expect(bare).toMatchObject({ text: 'k get pods', argv: ['get', 'pods'], parsed: { kind: 'structured' } });
    const piped = (await post('/v1/command', { text: 'kubectl get pods | grep web' })).json();
    expect(piped).toMatchObject({ argv: ['get', 'pods'], parsed: { kind: 'structured', value: { kind: 'pods' } }, rest: '| grep web', streams: false });
    const changed = (await post('/v1/command', { structured: { verb: 'get', kind: 'nodes', flags: [] }, rest: piped.rest })).json();
    expect(changed.text).toBe('kubectl get nodes | grep web');
    for (const [text, want] of [
      ['get pods | kubectl logs -f web', { streams: true, endless: true }], ['cat /x | kubectl apply -f -', { manifest: false, argv: ['apply', '-f', '-'], parsed: { kind: 'unstructured' } }],
      ['apply -f - | wc -l', { manifest: true }], ['apply -f - < /x', { manifest: false }], ['cat /x | wc -l', { argv: null, freezeError: expect.stringMatching(/no kubectl/) }],
      ['get pods && ls', { argv: null, freezeError: expect.stringMatching(/"&&" is for a shell/) }],
    ] as const) expect((await post('/v1/command', { text })).json(), text).toMatchObject(want);
    expect((await post('/v1/command', { text: 'kubectl logs' })).json().needs).toMatch(/name/);
  });

  it('keeps a word that comes after a file on the line in one place only', async () => {
    await serve();
    for (const [text, namespace, rest, want] of [
      ["kubectl delete pod web > '/tmp/my file' -n dev", 'dev', "> '/tmp/my file'", "kubectl delete pod web -n prod > '/tmp/my file'"],
      ['get pods 2>&1 -n dev | grep -c x >> /tmp/y -v', 'dev', '2>&1 | grep -c x >> /tmp/y -v', 'kubectl get pods -n prod 2>&1 | grep -c x >> /tmp/y -v'],
      ['get pods 2>/dev/null -n dev>/tmp/x', 'dev', '2>/dev/null >/tmp/x', 'kubectl get pods -n prod 2>/dev/null >/tmp/x'],
    ] as const) {
      const view = (await post('/v1/command', { text })).json();
      expect([view.parsed.value.namespace, view.rest]).toEqual([namespace, rest]);
      const changed = (await post('/v1/command', { structured: { ...view.parsed.value, namespace: 'prod' }, rest: view.rest })).json();
      expect(changed.text).toBe(want);
    }
  });

  it('keeps the ports and the command in the container when a field changes', async () => {
    await serve();
    for (const [text, rest, want] of [
      ['kubectl port-forward svc/web 8080:80 -n dev', '8080:80', 'kubectl port-forward svc/web -n prod 8080:80'],
      ["kubectl exec -it web-1 -n dev -- sh -c 'ls | wc'", "-- sh -c 'ls | wc'", "kubectl exec pods/web-1 -n prod -i -t -- sh -c 'ls | wc'"],
      ['kubectl exec web-1 -n dev -- env | grep A > /tmp/x', '-- env | grep A > /tmp/x', 'kubectl exec pods/web-1 -n prod -- env | grep A > /tmp/x'],
    ] as const) {
      const view = (await post('/v1/command', { text })).json();
      expect([view.parsed.value.namespace, view.rest]).toEqual(['dev', rest]);
      const changed = (await post('/v1/command', { structured: { ...view.parsed.value, namespace: 'prod' }, rest })).json();
      expect([changed.text, changed.rest]).toEqual([want, rest]);
    }
    expect((await post('/v1/command', { text: 'kubectl exec -it web-1 -- sh' })).json().terminal).toBe(true);
    // Somebody empties the field of the name to type another one in it.
    const emptied = (await post('/v1/command', { structured: { verb: 'port-forward', kind: 'svc', flags: [] }, rest: '8080:80' })).json();
    expect([emptied.text, emptied.rest]).toEqual(['kubectl port-forward 8080:80', '8080:80']);
  });

  it('answers 400 for a body that is neither text nor a structure it can render', async () => {
    await serve();
    for (const payload of [{}, { text: 42 }, { structured: { verb: 42 } }, { structured: { verb: 'get', flags: [{}] } }]) {
      const res = await post('/v1/command', payload);
      expect([JSON.stringify(payload), res.statusCode]).toEqual([JSON.stringify(payload), 400]);
    }
    // A field that would not survive the round trip is a message for that field, not a 500.
    const res = await post('/v1/command', { structured: { verb: 'get', name: 'web-1' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'bad-structure', reason: 'cannot render: a name needs a kind' });
  });
});

/**
 * Monaco's two files, made if they are not there.
 *
 * `npm run build` makes them and CI runs `npm test` BEFORE it, so on every CI leg they are absent
 * when these tests start. Guarding on their absence would make the tests pass by doing nothing,
 * which is worse than not having them -- so the script is run instead, which is also the only
 * place the Windows leg exercises it.
 */
const vendorDir = fileURLToPath(new URL('../public/vendor/', import.meta.url));
const vendorScripts = ['monaco', 'xterm'].map((n) => fileURLToPath(new URL(`../scripts/vendor-${n}.mjs`, import.meta.url)));
let vendored: Promise<void> | undefined;
const ensureVendored = async (): Promise<void> => {
  vendored ??= (async () => {
    const made = await Promise.all(['monaco/monaco.js', 'xterm/xterm.js'].map((f) => fs.access(path.join(vendorDir, f)))).then(() => true, () => false);
    if (made) return;
    for (const script of vendorScripts) await promisify(execFile)(process.execPath, [script]);
  })();
  return vendored;
};

/*
 * What nobody says anything about, a browser may keep: a 410 for good, and other answers on its disk.
 * They have the output of commands in them, and the values of an environment.
 */
it('tells a browser not to keep any answer', async () => {
  await serve();
  const nobody = (url: string) => app.inject({ method: 'GET', url, headers: { host: host() } });
  const answers = {
    page: await get('/'), code: await get('/page/boot.js'), targets: await get('/v1/targets'), runs: await get('/v1/runs'),
    unknown: await get('/v1/nothing'), broken: await post('/v1/command', '{', { 'content-type': 'application/json' }),
    challenge: await nobody('/'), unauthorized: await nobody('/v1/targets'),
  };
  expect(Object.entries(answers).map(([what, r]) => [what, r.statusCode, r.headers['cache-control']])).toEqual([
    ['page', 200, 'no-store'], ['code', 200, 'no-store'], ['targets', 200, 'no-store'], ['runs', 503, 'no-store'],
    ['unknown', 404, 'no-store'], ['broken', 400, 'no-store'],
    ['challenge', 401, 'no-store'], ['unauthorized', 401, 'no-store'],
  ]);
});

describe('the served page', () => {
  beforeAll(ensureVendored);

  it('serves no byte of the workbench without the bearer token', async () => {
    await serve();
    for (const url of ['/', '/app.css', '/page/boot.js']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: host() } });
      expect([url, res.statusCode]).toEqual([url, 401]);
      expect(res.body).not.toContain('id="literal"');
    }
  });

  it('answers an unauthenticated GET / with the challenge, which is not the page', async () => {
    await serve();
    const res = await app.inject({ method: 'GET', url: '/', headers: { host: host() } });
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toContain('text/html');
    // The challenge reads the token out of the fragment and asks again. It carries no part of the
    // workbench: no command bar, no tree, no target, no binary.
    expect(res.body).toContain('location.hash');
    expect(res.body).not.toContain('id="literal"');
    expect(res.body).not.toContain('boot.js');
  });

  it('answers the challenge for a launch URL that carries a query, which a bookmark does', async () => {
    // `req.url` is the whole request target, so comparing it to `/` answered `/?r=2#token=…` with
    // the JSON 401 and no way on — a dead end for anyone who bookmarks or reloads the link the
    // launch printed. The path is what identifies the page; the query and fragment are not.
    await serve();
    for (const url of ['/', '/?', '/?r=2', '/?token=x&r=2']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: host() } });
      expect([url, res.statusCode, res.headers['content-type']])
        .toEqual([url, 401, expect.stringContaining('text/html')]);
      expect([url, res.body.includes('location.hash')]).toEqual([url, true]);
    }
    // And only the page's own path gets it: everything else is still the JSON 401, so the
    // challenge cannot be used to probe which routes exist.
    for (const url of ['/page/boot.js', '/v1/runs', '/healthz', '/x', '//', '/%2F']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: host() } });
      expect([url, res.statusCode, res.json()]).toEqual([url, 401, { error: 'unauthorized' }]);
    }
  });

  it('answers an unauthenticated GET / with JSON when the Host is not the bound one', async () => {
    await serve();
    const res = await app.inject({ method: 'GET', url: '/', headers: { host: 'evil.example' } });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('serves the page, its CSS and its JS to a request that carries the bearer', async () => {
    await serve();
    const page = await get('/');
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    // The stacked command bar: both rows, always.
    for (const id of ['id="fieldsRow"', 'id="literal"', 'id="confirmDialog"', 'id="tree"']) {
      expect(page.body).toContain(id);
    }
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['x-content-type-options']).toBe('nosniff');

    const css = await get('/app.css');
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');

    const names = await fs.readdir(codeDir);
    expect(names).toContain('boot.js');
    for (const name of names) {
      const js = await get('/page/' + name);
      expect([name, js.statusCode, js.headers['content-type']]).toEqual([name, 200, expect.stringContaining('javascript')]);
      // The token may not be written anywhere a later visit could read it. Matched with a trailing
      // dot so the page's own comment about never doing it is not the thing that passes the test.
      // And command output is inserted as text: nothing in the page assigns markup.
      for (const sink of ['localStorage.', 'sessionStorage.', 'document.cookie', 'indexedDB', '.innerHTML', 'insertAdjacentHTML(']) {
        expect([name, sink, js.body.includes(sink)]).toEqual([name, sink, false]);
        expect([sink, page.body.includes(sink)]).toEqual([sink, false]);
      }
    }
  });

  /*
    Monaco. It is served the same way as the rest of the page and for the same reason: the page
    fetches it with the bearer and inserts it inline, because a browser cannot put a header on a
    `<script src>`. These tests exist because that is the ONLY thing keeping 3.9 MB of
    third-party JS from being the one unauthenticated path into this service.
  */
  it('serves no byte of Monaco or xterm without the bearer either', async () => {
    await serve();
    for (const url of ['/vendor/monaco/monaco.js', '/vendor/monaco/monaco.css', '/vendor/xterm/xterm.js', '/vendor/xterm/xterm.css']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: host() } });
      expect([url, res.statusCode, res.json()]).toEqual([url, 401, { error: 'unauthorized' }]);
    }
  });

  it('serves the vendored Monaco to a request that carries the bearer', async () => {
    await serve();
    const js = await get('/vendor/monaco/monaco.js');
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toContain('javascript');
    expect(js.body).toContain('self.monaco=');
    const css = await get('/vendor/monaco/monaco.css');
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');
  });

  it('serves the vendored xterm to a request that carries the bearer', async () => {
    await serve();
    const js = await get('/vendor/xterm/xterm.js');
    expect([js.statusCode, js.headers['content-type']]).toEqual([200, 'text/javascript; charset=utf-8']);
    expect(js.body).toContain('FitAddon');
    expect(js.body).not.toContain('sourceMappingURL');
    expect((await get('/vendor/xterm/xterm.css')).body).toContain('.xterm');
  });

  /*
    The policy, stated as two facts rather than a substring match, because both are decisions.
    `font-src data:` is deliberate and narrow: Monaco's stylesheet inlines the codicon font, and
    without it the browser refuses the font by falling back to `default-src 'none'`. The ABSENCE
    of `worker-src` is the other half -- Monaco runs here with no web workers at all, and a page
    that quietly grew one would be fetching a script this service never authenticated.
  */
  it('allows an inline font and still no worker', async () => {
    await serve();
    const csp = (await get('/')).headers['content-security-policy'] as string;
    expect(csp).toContain('font-src data:');
    expect(csp).toContain("worker-src 'none'");
    expect(csp).not.toContain('child-src');
    // And nothing was widened on the way: the two that keep output from reaching another origin.
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
  });

  /*
    A URL never becomes a path. Every served file is a literal in one map, so there is no
    traversal to defend against rather than a defence to get right -- the same reasoning as
    `schemasFor`'s three fences, applied where it is cheaper.
  */
  it('reads no path out of a request URL', async () => {
    await serve();
    for (const url of [
      '/vendor/monaco/../../../src/service.ts',
      '/vendor/monaco/%2e%2e/%2e%2e/%2e%2e/src/service.ts',
      '/vendor/monaco/monaco.js/',
      // Shipped beside the other two so the licence travels with the copy, and deliberately NOT
      // in the allowlist: the archive is where it has to be, not the page.
      '/vendor/monaco/LICENSE',
      '/vendor/monaco/',
      '/vendor/',
      '/page/',
      '/page/../src/service.ts',
      '/page/%2e%2e/%2e%2e/src/service.ts',
      '/page/nothing.js',
    ]) {
      const res = await get(url);
      expect([url, res.statusCode]).toEqual([url, 404]);
    }
    /*
      MEASURED, and the reason this test does not simply assert 404 for every twisted spelling:
      the router normalises `%2e%2e` before matching, so `/vendor/monaco/%2e%2e/%2e%2e/app.css`
      becomes `/app.css` and is served. That is not a traversal -- normalisation can only ever land
      on a route this service registered, which is to say on another entry in the same allowlist,
      and the file it reads is still the literal spelled in that entry. It is pinned here because
      a reader who found it in a log would otherwise have to work that out from scratch.
    */
    const sideways = await get('/vendor/monaco/%2e%2e/%2e%2e/app.css');
    expect(sideways.statusCode).toBe(200);
    expect(sideways.headers['content-type']).toContain('css');
    expect(sideways.body).toBe((await get('/app.css')).body);
  });
});

/**
 * Where the page is read from, for both layouts the service runs in. The tests above exercise the
 * source layout only — they import `src/service.ts` — and that is exactly the hole: `dist/` sits
 * inside `packages/engine/`, so a resolution of `../public/` finds the SOURCE tree's page from the
 * built tree and serves it. Every page test here, and the service's own behaviour, would look
 * right while `dist/` was borrowing the repository around it rather than carrying the page.
 *
 * So the ordering is pinned here, with `exists` injected, and the built tree is checked for real
 * by `scripts/smoke-built-service.mjs`.
 */
describe('resolvePublicDir', () => {
  // Everything goes through path.resolve, which is what pathToFileURL does to its argument, so the
  // expectations are spelled for the host platform rather than for POSIX. A `\repo\...` literal
  // compared against a round trip through a file: URL is the shape that failed the Windows leg
  // sixteen times last session.
  const pkg = path.resolve(path.sep, 'repo', 'packages', 'engine');
  const moduleIn = (dir: string) => pathToFileURL(path.join(dir, 'service.js')).href;

  it('reads the page from beside the module when a built tree has one, not from the tree above', () => {
    const dist = path.join(pkg, 'dist');
    const got = resolvePublicDir(moduleIn(dist), (d) => d === path.join(dist, 'public'));
    expect(got).toBe(path.join(dist, 'public'));
  });

  it('prefers the nearer page even when BOTH exist, which is a checkout containing a build', () => {
    const got = resolvePublicDir(moduleIn(path.join(pkg, 'dist')), () => true);
    expect(got).toBe(path.join(pkg, 'dist', 'public'));
  });

  it('falls through to the tree above for a source tree, which has no src/public', () => {
    const got = resolvePublicDir(moduleIn(path.join(pkg, 'src')), (d) => d === path.join(pkg, 'public'));
    expect(got).toBe(path.join(pkg, 'public'));
  });

  it('names the repository layout when neither exists, so the ENOENT points somewhere real', () => {
    expect(resolvePublicDir(moduleIn(path.join(pkg, 'dist')), () => false))
      .toBe(path.join(pkg, 'public'));
  });

  it('is what the running service actually reads, and that directory holds every page file', async () => {
    const dir = resolvePublicDir(pathToFileURL(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'service.ts'),
    ).href);
    for (const file of ['index.html', 'bootstrap.html', 'app.css', 'page/boot.js']) {
      await expect(fs.readFile(path.join(dir, file), 'utf8')).resolves.toContain('');
    }
  });
});

describe('the page’s copy of the approval encoding', () => {
  /**
   * The page computes its own approvals, because the service never hands one out — so the browser
   * holds a third copy of `encodeArgv`, and until this test nothing executed it. The CLI's copy is
   * pinned by a test; this one was pinned by a comment. A drift would fail closed, into a 409 that
   * never clears, appearing only when a human clicks Confirm on a real destructive command: the
   * worst possible moment to discover a typo, and the one place a comment cannot help.
   *
   * Serving the encoding from the engine instead was the alternative. Rejected: it would make the
   * page fetch and evaluate a code fragment, which the CSP story is built on it not doing, and it
   * would put a network round trip on the approval path — the one path that has to work when
   * things are already going wrong. A test runs the real bytes and changes no runtime.
   */
  /** Its file reaches for the page as it loads, so the function is taken out by its text and rebuilt here. */
  function extract(source: string, name: string): string {
    const head = `async function ${name}(`;
    const start = source.indexOf(head);
    expect([name, start]).not.toEqual([name, -1]);
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error(`${name} is not brace-balanced`);
  }

  const browserApproval = async (source: string, token: string): Promise<(argv: string[]) => Promise<string>> =>
    new Function('token', 'crypto', `${extract(source, 'approvalFor')}; return approvalFor;`)(
      token, globalThis.crypto,
    ) as (argv: string[]) => Promise<string>;

  it('computes the same approval the engine checks, for the words that make encodings differ', async () => {
    const source = await pageCode();
    const token = 'c'.repeat(64);
    const approvalFor = await browserApproval(source, token);
    for (const argv of [
      ['delete', 'ns', 'prod'],
      [],
      [''],
      ['a', 'b'], ['ab'], ['a b'],                       // the three the length prefix separates
      ['get', 'pods', '-o', 'jsonpath={.items[0].metadata.name}'],
      ['annotate', 'pod', 'web-1', 'note=líne\nbreak'],  // multi-byte, and a newline in a word
      ['apply', '-f', '/work/deploy.yaml'],
      ['label', 'pod', 'web-1', 'k=🙂'],                 // outside the BMP: bytes, not code units
      ['exec', 'web-1', '--', 'sh', '-c', 'echo "x"'],
    ]) {
      const mine = await approvalFor(argv);
      expect([argv, mine]).toEqual([argv, approvalToken(argv, token)]);
      // Through the engine's own checker, which is what actually decides whether a run proceeds.
      expect([argv, checkApproval(argv, mine, token)]).toEqual([argv, true]);
    }
  });

  it('fails this test if the page’s encoding drifts by one character', async () => {
    // The mutation this test exists to catch, run here so the test is not trusted on faith: the
    // colon the length prefix ends with, removed.
    const source = (await pageCode()).replace("+ ':' + word", "+ word");
    const approvalFor = await browserApproval(source, 'c'.repeat(64));
    expect(await approvalFor(['a', 'b'])).not.toBe(approvalToken(['a', 'b'], 'c'.repeat(64)));
  });

  it('keeps the page’s key the launch token and its digest SHA-256, where the engine has them', async () => {
    const source = await pageCode();
    // Named here so a change to either side is a visible edit rather than a silent mismatch.
    expect(source).toContain("'kubectlman/approval/v1'");
    expect(source).toContain("hash: 'SHA-256'");
  });
});

describe('the kubeconfig routes', () => {
  const calls: unknown[] = [];
  const serveFiles = async (over: object = {}): Promise<void> => {
    calls.length = 0;
    const tokenPath = path.join(tmp, 'token');
    token = await issueToken(tokenPath);
    app = createService({
      tokenPath, bindHost: '127.0.0.1', view,
      kubeconfigs: {
        list: async () => ({ usual: [], added: [], canChoose: false }),
        add: async (file: string) => { calls.push(['add', file]); return file === '/no' ? { refused: 'there is no such file' } : { file, clusters: 2 }; },
        remove: async (file: string) => { calls.push(['remove', file]); return file !== '/no'; },
        ...over,
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
  };

  it('list, add and take out, and say why not', async () => {
    await serveFiles();
    expect((await get('/v1/kubeconfigs')).json()).toEqual({ usual: [], added: [], canChoose: false });
    expect((await post('/v1/kubeconfigs', { file: '/a.conf' })).json()).toEqual({ file: '/a.conf', clusters: 2 });
    const no = await post('/v1/kubeconfigs', { file: '/no' });
    expect([no.statusCode, no.json()]).toEqual([400, { error: 'bad-kubeconfig', reason: 'there is no such file' }]);
    expect((await post('/v1/kubeconfigs/remove', { file: '/a.conf' })).statusCode).toBe(200);
    expect((await post('/v1/kubeconfigs/remove', { file: '/no' })).statusCode).toBe(404);
    for (const body of [{}, { file: 7 }]) expect((await post('/v1/kubeconfigs', body)).statusCode).toBe(400);
    expect(calls).toHaveLength(4);
  });

  it('open a dialog only where there is one, and are closed to anybody without the token', async () => {
    await serveFiles();
    expect((await post('/v1/kubeconfigs/choose', {})).statusCode).toBe(503);
    expect((await get('/v1/kubeconfigs', { authorization: 'Bearer wrong' })).statusCode).toBe(401);
    expect((await post('/v1/kubeconfigs', { file: '/a' }, { host: 'evil.example' })).statusCode).toBe(403);
    await app.close();
    await serveFiles({ choose: async () => ({ cancelled: true }) });
    expect((await post('/v1/kubeconfigs/choose', {})).json()).toEqual({ cancelled: true });
  });
});

describe('the credential-plugin routes', () => {
  let granted: string[];
  const needs = () => readTargets([fixture('exec-mixed.yaml')]);
  const report = async () => ({
    ...pluginReport(
      (await needs()).credentialPlugins, granted, ['/opt/homebrew/bin'], 'darwin',
      (p) => p === '/opt/homebrew/bin/aws' || p === '/opt/homebrew/bin/gke-gcloud-auth-plugin',
    ),
    dropped: [],
  });
  const servePlugins = async () => {
    granted = [];
    const tokenPath = path.join(tmp, 'token');
    token = await issueToken(tokenPath);
    app = createService({
      tokenPath,
      bindHost: '127.0.0.1',
      view,
      plugins: {
        report,
        grant: (c) => { if (!granted.includes(c)) granted.push(c); },
        revoke: (c) => {
          const before = granted.length;
          granted = granted.filter((g) => g !== c);
          return granted.length !== before;
        },
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
  };

  it('answers 401 without the bearer token and 403 for a foreign Host', async () => {
    await servePlugins();
    expect((await get('/v1/plugins', { authorization: 'Bearer wrong' })).statusCode).toBe(401);
    expect((await get('/v1/plugins', { host: 'evil.example' })).statusCode).toBe(403);
    expect((await post('/v1/plugins/grant', { command: 'aws' }, { host: 'evil.example' })).statusCode).toBe(403);
  });

  it('answers 503 when the service was started with no plugin surface', async () => {
    await serve();
    expect((await get('/v1/plugins')).statusCode).toBe(503);
    expect((await post('/v1/plugins/grant', { command: 'aws' })).statusCode).toBe(503);
    expect((await post('/v1/plugins/revoke', { command: 'aws' })).statusCode).toBe(503);
  });

  it('says what is needed, what it resolves to, that nothing is granted, and what granting means', async () => {
    await servePlugins();
    const body = (await get('/v1/plugins')).json();
    expect(body.policy).toBe('DenyAll');
    expect(body.plugins.map((p: { command: string; resolved?: string; granted: boolean }) =>
      [p.command, p.resolved, p.granted])).toEqual([
      ['aws', '/opt/homebrew/bin/aws', false],
      ['/opt/homebrew/bin/gke-gcloud-auth-plugin', '/opt/homebrew/bin/gke-gcloud-auth-plugin', false],
    ]);
    expect(body.plugins[0].consent.join(' ')).toContain('/opt/homebrew/bin/aws');
    expect(body.plugins[0].contexts).toEqual(['eks-prod', 'eks-staging']);
  });

  it('grants by the command the kubeconfig writes, and records the resolved path', async () => {
    await servePlugins();
    const res = await post('/v1/plugins/grant', { command: 'aws' });
    expect(res.statusCode).toBe(200);
    expect(res.json().granted).toBe('/opt/homebrew/bin/aws');
    expect(granted).toEqual(['/opt/homebrew/bin/aws']);
    expect((await get('/v1/plugins')).json().plugins[0].granted).toBe(true);
  });

  it('refuses to grant a binary no context needs, however the caller spells it', async () => {
    await servePlugins();
    for (const hostile of ['/bin/sh', 'sh', '/usr/bin/aws', '../../bin/sh']) {
      const res = await post('/v1/plugins/grant', { command: hostile });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('unknown-plugin');
    }
    expect(granted).toEqual([]);
  });

  it('refuses a JSON body whose command field is not a command, and grants nothing', async () => {
    await servePlugins();
    for (const body of [{}, { command: '' }, { command: 42 }, { command: ['aws'] }, { command: null }]) {
      const res = await post('/v1/plugins/grant', body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('bad-request');
    }
    expect(granted).toEqual([]);
  });

  it('refuses a body that is not a JSON object at all, and grants nothing', async () => {
    await servePlugins();
    // Fastify answers 415 for a body it has no parser for, before this route's handler runs, so
    // these do not reach the field check above and are not 400. Asserted as "refused, and nothing
    // granted" rather than as a specific code: which 4xx the framework picks is not the property
    // worth pinning, and `expect(415).toBe(400)` was this test failing for the wrong reason.
    for (const payload of ['aws', '"aws"', '[]']) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/plugins/grant',
        headers: { host: host(), authorization: `Bearer ${token}` },
        payload,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    }
    expect(granted).toEqual([]);
  });

  it('revokes, and says whether there was anything to revoke', async () => {
    await servePlugins();
    await post('/v1/plugins/grant', { command: 'aws' });
    expect((await post('/v1/plugins/revoke', { command: '/opt/homebrew/bin/aws' })).json())
      .toEqual({ revoked: true });
    expect(granted).toEqual([]);
    expect((await post('/v1/plugins/revoke', { command: '/opt/homebrew/bin/aws' })).json())
      .toEqual({ revoked: false });
  });

  it('never returns a credential from the kubeconfig, only the command and what it resolves to', async () => {
    await servePlugins();
    const text = (await get('/v1/plugins')).body;
    for (const secret of ['static-bearer-value', 'AKIA-NOT-REAL', 'hunter2']) {
      expect(text).not.toContain(secret);
    }
    // args and env are never read for this: only exec.command and interactiveMode.
    expect(text).not.toContain('get-token');
  });
});

/* ------------------------------------------------------- downloading a kubectl */

const RELEASES = {
  stable: 'v1.37.4',
  hostOs: 'linux',
  hostArch: 'amd64',
  channels: [{ minor: '1.37', version: 'v1.37.4' }, { minor: '1.36', version: 'v1.36.8' }],
};

const installed: Binary = {
  path: '/cache/v1.37.4/kubectl', version: 'v1.37.4', managed: true,
  sha256: 'cd'.repeat(32), signature: 'unavailable',
};

/** Records what it was asked for, so a test can assert the caller supplied no path and no arch. */
function stubBinaries(over: Partial<BinaryDeps> = {}): BinaryDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    releases: async () => RELEASES,
    install: async (v) => { asked.push(`install:${v}`); return installed; },
    remove: async (v) => { asked.push(`remove:${v}`); return true; },
    ...over,
  };
}

describe('GET /v1/releases', () => {
  it('answers 503 when the service was started without the ability to download', async () => {
    await serve({ view });
    expect((await get('/v1/releases')).statusCode).toBe(503);
    expect((await post('/v1/binaries/install', { version: 'v1.37.4' })).statusCode).toBe(503);
    expect((await post('/v1/binaries/remove', { version: 'v1.37.4' })).statusCode).toBe(503);
  });

  it('answers 401 without the bearer, like every other route', async () => {
    await serve({ view, binaries: stubBinaries() });
    const r = await app.inject({ method: 'GET', url: '/v1/releases', headers: { host: host() } });
    expect(r.statusCode).toBe(401);
  });

  it('lists the channels and states exactly what an install verifies', async () => {
    await serve({ view, binaries: stubBinaries() });
    const r = await get('/v1/releases');
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.channels).toEqual(RELEASES.channels);
    expect(body.stable).toBe('v1.37.4');
    // The honesty requirement, as a test: nothing here may read as a verified publisher.
    expect(body.verification.signature).toBe('unavailable');
    expect(body.verification.summary).toMatch(/same origin as the binary/);
    expect(body.verification.summary).toMatch(/not detect a compromised origin/);
    expect(JSON.stringify(body)).not.toMatch(/\bverified\b/i);
  });

  it('answers 502 when the release server cannot be reached, naming nothing else', async () => {
    await serve({ view, binaries: stubBinaries({ releases: async () => { throw new Error('getaddrinfo ENOTFOUND dl.k8s.io'); } }) });
    const r = await get('/v1/releases');
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe('release-list-unavailable');
  });
});

describe('the app’s own version', () => {
  const update = { current: '0.5.0', latest: '0.6.0', newer: true, url: 'https://github.com/basraayman/kubectlman/releases/tag/v0.6.0' };

  const own = (more: Partial<AppDeps>): { app: AppDeps } => ({
    app: { version: '0.5.0', check: async () => update, status: () => ({}), download: () => {}, open: async () => {}, ...more },
  });

  it('is told without asking anybody, and checked only by the route for it', async () => {
    let asked = 0;
    await serve(own({ check: async () => { asked += 1; return update; } }));
    expect((await get('/v1/update')).json()).toEqual({});
    expect((await get('/v1/version')).json()).toEqual({ version: '0.5.0' });
    expect(asked).toBe(0);
    expect((await post('/v1/update', {})).json()).toEqual(update);
    expect(asked).toBe(1);
  });

  it('answers 502 with the reason when GitHub does not answer', async () => {
    await serve(own({ check: async () => { throw new Error('could not reach api.github.com: ENOTFOUND'); } }));
    const r = await post('/v1/update', {});
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: 'update-check-failed', reason: 'could not reach api.github.com: ENOTFOUND' });
  });

  it('is downloaded and opened by name of nobody but the last check', async () => {
    const did: unknown[] = [];
    const download = { version: '0.6.0', state: 'running' as const, received: 1, size: 2 };
    await serve(own({
      status: () => ({ update, download }),
      download: (...args: unknown[]) => { did.push(['download', ...args]); },
      open: async (...args: unknown[]) => { did.push(['open', ...args]); },
    }));
    const started = await post('/v1/update/download', { version: '6.6.6', url: 'https://example.com/x', file: '/etc/passwd' });
    expect([started.statusCode, started.json()]).toEqual([202, { update, download }]);
    expect((await get('/v1/update')).json()).toEqual({ update, download });
    expect((await post('/v1/update/open', { file: '/etc/passwd' })).statusCode).toBe(200);
    expect(did).toEqual([['download'], ['open']]);
  });

  it('answers 409 with the reason when there is nothing to download or to open', async () => {
    await serve(own({
      download: () => { throw new Error('there is nothing to download'); },
      open: async () => { throw new Error('it was changed'); },
    }));
    for (const [url, reason] of [['/v1/update/download', 'there is nothing to download'], ['/v1/update/open', 'it was changed']] as const) {
      const r = await post(url, {});
      expect([r.statusCode, r.json().reason]).toEqual([409, reason]);
    }
  });

  it('answers 503 in a service that was given none, and 401 to a stranger', async () => {
    await serve({ view });
    expect((await get('/v1/version')).statusCode).toBe(503);
    expect((await get('/v1/update')).statusCode).toBe(503);
    for (const url of ['/v1/update', '/v1/update/download', '/v1/update/open']) {
      expect([url, (await post(url, {})).statusCode]).toEqual([url, 503]);
      expect([url, (await app.inject({ method: 'POST', url, headers: { host: host() } })).statusCode]).toEqual([url, 401]);
    }
  });

  it('says how to add it to an assistant, and only to who holds the token', async () => {
    await serve({ assistant: { command: '/opt/kubectlman', args: ['mcp'] } });
    expect((await get('/v1/assistant')).json()).toEqual({
      claudeCode: 'claude mcp add --scope user kubectlman -- /opt/kubectlman mcp',
      config: expect.stringContaining('"/opt/kubectlman"'),
    });
    expect((await app.inject({ url: '/v1/assistant', headers: { host: host() } })).statusCode).toBe(401);
    await app.close();
    await serve({});
    expect((await get('/v1/assistant')).statusCode).toBe(503);
  });
});

describe('POST /v1/binaries/install', () => {
  it('installs an exact version and reports the same provenance the receipt will', async () => {
    const deps = stubBinaries();
    await serve({ view, binaries: deps });
    const r = await post('/v1/binaries/install', { version: 'v1.37.4' });
    expect(r.statusCode).toBe(200);
    expect(deps.asked).toEqual(['install:v1.37.4']);
    const body = r.json();
    expect(body.installed).toEqual(installed);
    expect(body.provenance).toEqual(provenanceOf(installed));
    expect(body.provenance.signature).toBe('unavailable');
    expect(body.provenance.summary).toMatch(/the signature was not verified/);
  });

  it("resolves 'latest' to the stable channel and echoes both", async () => {
    const deps = stubBinaries();
    await serve({ view, binaries: deps });
    for (const asked of ['latest', 'stable']) {
      const r = await post('/v1/binaries/install', { version: asked });
      expect(r.statusCode).toBe(200);
      expect(r.json().requested).toBe(asked);
      expect(r.json().installed.version).toBe('v1.37.4');
    }
    expect(deps.asked).toEqual(['install:v1.37.4', 'install:v1.37.4']);
  });

  it('refuses anything that is not a release version, before any network call', async () => {
    const deps = stubBinaries();
    await serve({ view, binaries: deps });
    for (const bad of ['v1.37', '1.37.4', 'v1.37.4-rc.1', '../../etc', 'v1.37.4/../..', 'nightly', '']) {
      const r = await post('/v1/binaries/install', { version: bad });
      expect([400]).toContain(r.statusCode);
    }
    expect(deps.asked).toEqual([]);
  });

  it('refuses a body that does not name a version', async () => {
    await serve({ view, binaries: stubBinaries() });
    for (const body of [{}, { version: 42 }, { version: '' }, { version: null }, []]) {
      expect((await post('/v1/binaries/install', body)).statusCode).toBe(400);
    }
    // A bare string is not JSON object content at all: Fastify refuses the media type before the
    // route sees it, which is the same answer the plugin routes give and is still a refusal.
    expect((await post('/v1/binaries/install', 'v1.37.4')).statusCode).toBe(415);
  });

  it('answers 502 with the reason when the download or its verification fails', async () => {
    await serve({ view, binaries: stubBinaries({ install: async () => { throw new Error('digest mismatch: downloaded blob does not match the published sha256'); } }) });
    const r = await post('/v1/binaries/install', { version: 'v1.37.4' });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: 'install-failed', version: 'v1.37.4' });
    expect(r.json().reason).toMatch(/digest mismatch/);
  });
});

describe('POST /v1/binaries/remove', () => {
  it('removes a version and says so', async () => {
    const deps = stubBinaries();
    await serve({ view, binaries: deps });
    const r = await post('/v1/binaries/remove', { version: 'v1.36.8' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ removed: true, version: 'v1.36.8' });
    expect(deps.asked).toEqual(['remove:v1.36.8']);
  });

  it('reports false for a version that was not installed', async () => {
    await serve({ view, binaries: stubBinaries({ remove: async () => false }) });
    expect((await post('/v1/binaries/remove', { version: 'v1.36.8' })).json().removed).toBe(false);
  });

  it('takes a version and never a path', async () => {
    const deps = stubBinaries();
    await serve({ view, binaries: deps });
    for (const bad of ['/cache/v1.36.8/kubectl', '../../bin', 'v1.36', 'latest']) {
      expect((await post('/v1/binaries/remove', { version: bad })).statusCode).toBe(400);
    }
    expect(deps.asked).toEqual([]);
  });

  it('answers 409 rather than 500 when the removal itself is refused', async () => {
    await serve({ view, binaries: stubBinaries({ remove: async () => { throw new Error('refusing to remove: /cache/v1.36.8 is not a directory'); } }) });
    const r = await post('/v1/binaries/remove', { version: 'v1.36.8' });
    expect(r.statusCode).toBe(409);
    expect(r.json().reason).toMatch(/not a directory/);
  });
});

/* ------------------------------------------------------------------ preferences */

describe('the preferences routes', () => {
  const store = (initial = defaultPrefs()) => {
    let held = initial;
    return {
      read: () => held,
      write: (p: Prefs) => { held = p; },
      locations: () => ({ dataDir: '/data', historyDir: '/data/runs', binariesDir: '/data/binaries' }),
      get held() { return held; },
    };
  };

  it('answer 503 when the service was started without them', async () => {
    await serve({ view });
    expect((await get('/v1/prefs')).statusCode).toBe(503);
    expect((await put('/v1/prefs', defaultPrefs())).statusCode).toBe(503);
  });

  it('answer 401 without the bearer', async () => {
    await serve({ view, prefs: store() });
    expect((await app.inject({ method: 'GET', url: '/v1/prefs', headers: { host: host() } })).statusCode).toBe(401);
  });

  it('serve the stored document', async () => {
    const s = store({ schema: 1, appearance: 'dark', keep: 42, kubectl: { prod: { kind: 'latest' } }, environment: null, target: null, ingestLimit: 'all', panels: { rail: 264, cluster: 55, bottom: 30, open: null }, wrapLogs: true, mapLegend: true, checkUpdates: false });
    await serve({ view, prefs: s });
    expect((await get('/v1/prefs')).json()).toEqual({ ...s.held, ingestLimitEffective: MAX_INGEST_CEILING });
  });

  /** The page stores the PUT response into its prefs state, so both routes carry the derived field. */
  it('answer with the derived ingest limit, on GET and on PUT alike', async () => {
    const s = store();
    await serve({ view, prefs: s });
    // A fresh service: 'all' means the ceiling itself.
    expect((await get('/v1/prefs')).json()).toMatchObject({ ingestLimit: 'all', ingestLimitEffective: MAX_INGEST_CEILING });
    const r = await put('/v1/prefs', { schema: 1, ingestLimit: 2, ingestLimitEffective: 99_999 });
    expect(r.statusCode).toBe(200);
    // A derived key a client sends is not echoed: the answer computes it.
    expect(r.json().ingestLimit).toBe(2);
    expect(r.json().ingestLimitEffective).toBe(2);
    // And the following GET agrees.
    expect((await get('/v1/prefs')).json()).toEqual(r.json());
    // The derived key never lands in the file: parsePrefs strips it.
    expect(s.held).not.toHaveProperty('ingestLimitEffective');
    expect(s.held.ingestLimit).toBe(2);
  });

  it('store a replacement and answer with exactly what was stored', async () => {
    const s = store();
    await serve({ view, prefs: s });
    const sent = {
      schema: 1, appearance: 'light', keep: 10, kubectl: { prod: { kind: 'version', version: 'v1.36.8' } },
      environment: null, target: 'prod', panels: { rail: 330, cluster: 42, bottom: 30, open: 'log' },
    };
    const r = await put('/v1/prefs', sent);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ...sent, ingestLimit: 'all', wrapLogs: true, mapLegend: true, checkUpdates: false, ingestLimitEffective: MAX_INGEST_CEILING });
    expect(s.held).toEqual({ ...sent, ingestLimit: 'all', wrapLogs: true, mapLegend: true, checkUpdates: false });
  });

  /** The answer is what was stored, so a client cannot end up believing something the file denies. */
  it('drop what they cannot validate and answer with the result rather than a 400', async () => {
    const s = store();
    await serve({ view, prefs: s });
    const r = await put('/v1/prefs', {
      schema: 1,
      appearance: 'solarized',
      keep: 10_000_000,
      telemetry: true,
      kubectl: { good: { kind: 'latest' }, bad: { kind: 'version', version: 'nightly' } },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().appearance).toBe('system');
    expect(r.json().keep).toBe(MAX_KEEP);
    expect(r.json()).not.toHaveProperty('telemetry');
    expect(Object.keys(r.json().kubectl)).toEqual(['good']);
    expect(r.json().ingestLimitEffective).toBe(MAX_INGEST_CEILING);
    // What was stored is the answer minus the derived field, which parsePrefs never copies.
    expect(s.held).toEqual({ ...r.json(), ingestLimitEffective: undefined });
  });

  it('refuse a body that is not an object', async () => {
    const s = store();
    await serve({ view, prefs: s });
    for (const body of [[], 42, null]) {
      expect((await put('/v1/prefs', body)).statusCode).toBe(400);
    }
    expect(s.held).toEqual(defaultPrefs());
  });

  it('allow a per-target choice to be removed, which PATCH semantics could not express', async () => {
    const s = store({ schema: 1, appearance: 'dark', keep: 5, kubectl: { prod: { kind: 'latest' }, dev: { kind: 'latest' } }, environment: null, target: null, ingestLimit: 'all', panels: { rail: 264, cluster: 55, bottom: 30, open: null }, wrapLogs: true, mapLegend: true, checkUpdates: false });
    await serve({ view, prefs: s });
    await put('/v1/prefs', { ...s.held, kubectl: { prod: { kind: 'latest' } } });
    expect(Object.keys(s.held.kubectl)).toEqual(['prod']);
  });
});

describe('GET /v1/storage', () => {
  const store = () => ({
    read: () => ({ ...defaultPrefs(), keep: 25 }),
    write: () => undefined,
    locations: () => ({ dataDir: '/data', historyDir: '/data/runs', binariesDir: '/data/binaries' }),
  });

  it('answers 503 without preferences', async () => {
    await serve({ view });
    expect((await get('/v1/storage')).statusCode).toBe(503);
  });

  it('reports where data lives and how much is kept', async () => {
    await serve({ view, prefs: store() });
    const b = (await get('/v1/storage')).json();
    expect(b).toMatchObject({
      dataDir: '/data', historyDir: '/data/runs', binariesDir: '/data/binaries',
      keep: 25, maxKeep: MAX_KEEP,
    });
  });

  it('says history is not configured rather than reporting zero runs', async () => {
    await serve({ view, prefs: store() });
    const b = (await get('/v1/storage')).json();
    expect(b.historyConfigured).toBe(false);
    expect(b.runs).toBeNull();
  });

  it('answers 401 without the bearer', async () => {
    await serve({ view, prefs: store() });
    expect((await app.inject({ method: 'GET', url: '/v1/storage', headers: { host: host() } })).statusCode).toBe(401);
  });
});

/**
 * The preferences window is page code with no build step, so it is tested the way the approval
 * encoding is: the real bytes are read off disk and the function under test is rebuilt from them.
 * Nothing here runs a runtime the product does not.
 */
describe('the preferences window, against the real page source', () => {
  const pageDir = fileURLToPath(new URL('../public/', import.meta.url));
  const read = (name: string) => fs.readFile(path.join(pageDir, name), 'utf8');

  /** `applyTheme` with a stub document and matchMedia, so the resolution rule can be asserted. */
  const themeApplier = async (systemIsLight: boolean) => {
    const src = functionNamed(await pageCode(), 'applyTheme');
    const set: string[] = [];
    const doc = { documentElement: { setAttribute: (_k: string, v: string) => { set.push(v); } } };
    // `ed` is the editor module's state. The rule under test is the light/dark resolution, so
    // the stubs say there is no editor and no terminal to give the new colours to.
    const fn = new Function('document', 'media', 'ed', 'state', `${src}; return applyTheme;`)(
      doc, { matches: systemIsLight }, { editor: null }, { tabs: [] },
    ) as (a: string) => void;
    return { fn, set };
  };

  it('resolves the stored appearance to a concrete light or dark', async () => {
    for (const [systemIsLight, expected] of [[true, 'light'], [false, 'dark']] as const) {
      const { fn, set } = await themeApplier(systemIsLight);
      fn('light'); fn('dark'); fn('system');
      expect(set).toEqual(['light', 'dark', expected]);
    }
  });

  /**
   * The light palette exists once. If `system` were driven by a `prefers-color-scheme` block
   * instead, the palette would be written twice and the copies would drift.
   */
  it('defines the light palette exactly once, keyed on the resolved attribute', async () => {
    // Comments stripped first: the one above the palette explains why the at-rule is not used,
    // and that explanation must not be the thing that fails the test.
    const css = (await read('app.css')).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css.match(/:root\[data-theme="light"\]\s*\{/g)).toHaveLength(1);
    expect(css).not.toContain('prefers-color-scheme');
  });

  it('leaves no hardcoded colour where a theme has to change one', async () => {
    const css = await read('app.css');
    // Everything outside the two palette blocks and the dialog backdrops must go through a
    // variable; a literal would be right in one theme and wrong in the other.
    const body = css.replace(/:root(\[data-theme="light"\])?\s*\{[^}]*\}/g, '')
      .replace(/.*::backdrop[^}]*\}/g, '');
    expect(body.match(/#[0-9a-fA-F]{3,8}\b/g)).toBeNull();
  });

  it('wires every control the preferences code reaches for', async () => {
    const html = await read('index.html');
    const js = await pageCode();
    const ids = [...js.matchAll(/\$\('([A-Za-z-]+)'\)/g)].map((m) => m[1]!);
    const prefIds = ids.filter((id) => id.startsWith('pref') || id === 'openPrefs');
    expect(prefIds.length).toBeGreaterThan(8);
    for (const id of new Set(prefIds)) expect(html).toContain(`id="${id}"`);
    for (const pane of ['kubectl', 'appearance', 'storage']) {
      expect(html).toContain(`id="ppane-${pane}"`);
      expect(html).toContain(`data-ptab="${pane}"`);
    }
  });

  /**
   * The ingest limit is set in the Storage pane, the way the kubectl choice is: a row the pane
   * builds from `pstate.prefs`, saved through `savePrefs` on change, so the readout beside
   * Ingest refreshes without a reload.
   */
  it('gives the storage pane an ingest-limit control', async () => {
    const js = await pageCode();
    expect(js).toContain('prefIngestAll');
    expect(js).toContain('prefIngestLimit');
  });

  /* ------------------------------------------------- what the cluster offers */

  it('wires every control the capability code reaches for', async () => {
    const html = await read('index.html');
    const js = await pageCode();
    for (const id of ['caps', 'capWhat', 'capWhy', 'kinds']) {
      expect(js).toContain(`$('${id}')`);
      expect(html).toContain(`id="${id}"`);
    }
  });

  /**
   * The resource suggestions come from the cluster, not from this repository. A hardcoded list
   * was right for the clusters whoever wrote it had and silently wrong everywhere else, and it
   * could never name a custom resource.
   */
  it('ships an empty kinds datalist and fills it from discovery', async () => {
    const html = await read('index.html');
    expect(html).toMatch(/<datalist id="kinds"><\/datalist>/);
    expect(await pageCode()).toContain('function renderKinds');
  });

  /**
   * The design's anti-goals, as assertions on the bytes that ship.
   *
   * The page must not carry its own idea of which verbs are destructive: the marker beside a verb
   * comes off the capability, which carries the GATE'S verdict. A list of verbs in this file
   * would be a second authority, and the quiet one would be the wrong one.
   */
  it('takes the destructive marker from the capability, not from a list in the page', async () => {
    const js = await pageCode();
    expect(js).toContain("c.effect === 'confirm'");
    expect(js).toContain("c.permission === 'denied'");
    // No verb-to-danger table anywhere in the page.
    expect(js).not.toMatch(/DESTRUCTIVE|DANGEROUS|\bWRITE_VERBS\b/);
    // Nor a list of verbs: `GET /v1/commands` has the only one.
    expect(js).not.toMatch(/const\s+[A-Z_]*VERBS[A-Z_]*\s*=\s*\[/);
  });

  /* ------------------------------------------------- the editor, enhance and ingest */

  it('wires every control the enhance panel and the cluster browser reach for', async () => {
    const html = await read('index.html');
    const js = await pageCode();
    const ids = ['enhance', 'enhancePanel', 'enhanceGroups', 'enhanceSummary', 'enhanceNote',
      'enhanceApply', 'enhanceClose', 'diffHost', 'fBrowseNamespace', 'clusterRefresh',
      'clusterNote', 'clusterTypes', 'ingestSelected', 'ingestCount', 'selectAllBtn', 'ingestLimitHint'];
    for (const id of ids) {
      expect([id, js.includes(`$('${id}')`)]).toEqual([id, true]);
      expect([id, html.includes(`id="${id}"`)]).toEqual([id, true]);
    }
    expect(html).toContain('data-rail="cluster"');
    expect(js).toContain('function browseScope');
    expect(js).toContain('function selectAllGroup');
    expect(js).toContain('function selectAllNames');
  });

  /**
   * Monaco renders hover contents as MARKDOWN, and everything in one of ours is server text: a
   * field description written by whoever wrote the CRD. Rule 2 of the page says command output
   * reaches the DOM as text and never as markup, and a schema description is no different.
   */
  it('escapes the schema\'s own prose before Monaco renders it as markdown', async () => {
    const js = await pageCode();
    const line = /const md = (\(s\) =>[^;]+);/.exec(js);
    expect(line).not.toBeNull();
    const md = new Function(`return ${line![1]!}`)() as (s: string) => string;
    // A description that would otherwise become a heading, a link and an image.
    const nasty = '# Title [click](javascript:alert(1)) ![x](http://evil/p) **bold** `code`';
    const escaped = md(nasty);
    expect(escaped).not.toContain('[click](');
    expect(escaped).not.toContain('![x]');
    expect(escaped).not.toContain('**bold**');
    // And the words themselves survive: escaping must not eat the documentation.
    expect(escaped.replace(/\\/g, '')).toBe(nasty);
  });

  it('asks for a hover with the same route and the same provider registration as completion', async () => {
    const js = await pageCode();
    expect(js).toContain("registerHoverProvider('yaml'");
    expect(js).toContain("registerCompletionItemProvider('yaml'");
    // One body builder for both, so a hover cannot quietly ask the cluster for more than a
    // completion does or send a namespace one of them would not.
    expect(js).toMatch(/manifestBody\(model\.getValue\(\), undefined, model\.getOffsetAt\(position\)\)/);
  });

  /**
   * The design's rule about the diff, as an assertion on the bytes: formatting is a group of its
   * own and the page must not tick it for the user. The engine decides which groups default on
   * (`defaultOn`), and the page reads that rather than carrying a list of its own.
   */
  it('takes the default group selection from the engine, not from a list in the page', async () => {
    const js = await pageCode();
    expect(js).toContain('g.defaultOn');
    expect(js).not.toMatch(/\bDEFAULT_TRANSFORMS\b|'strip',\s*'empty'/);
  });

  /** A 413 is the HTTP server's: it answers before a route has looked, so there is no reason in it. */
  it('explains the 413 the HTTP server answers, which carries no reason of its own', async () => {
    const js = await pageCode();
    expect(js).toContain('r.status === 413');
    expect(js).toContain('function checkManifest');
    // One explanation, used by every caller, rather than a status check per request site.
    expect([...js.matchAll(/r\.status === 413/g)]).toHaveLength(1);
    expect([...js.matchAll(/whyFailed\(r\)/g)].length).toBeGreaterThan(1);
  });

  it('never offers a verb RBAC refuses, and never hides it either', async () => {
    const js = await pageCode();
    expect(js).toContain('o.disabled = !runnable(here)');
    expect(js).toContain("const runnable = (c) => c.effect !== 'reject' && c.permission !== 'denied'");
  });

  /**
   * A failure is a moment, not an answer. 503 "no kubectl" stops being true the second one is
   * installed, and the install button is in the same window; a cached null would leave the bar
   * empty until the page was reloaded. Only a 200 goes in the page's cache.
   */
  it('caches a capability answer but never a capability failure', async () => {
    const js = await pageCode();
    const body = functionNamed(js, 'askCapabilities');
    expect(body).toContain('caps[key] = r.body;');
    expect(body.match(/caps\[key\] =/g)).toHaveLength(1);
  });

  /**
   * The honesty requirement, as a test on the shipped bytes: the window renders the engine's own
   * verification sentence and never asserts one of its own.
   */
  it('never claims a download was verified', async () => {
    const html = await read('index.html');
    const js = await pageCode();
    // The engine's words are rendered; the page states nothing about verification itself.
    expect(js).toContain('r.body.provenance.summary');
    expect(js).toContain('releases.verification ? releases.verification.summary');
    for (const source of [html, js]) {
      expect(source).not.toMatch(/\bsignature verified\b|\bverified publisher\b|\bverified download\b/i);
    }
  });
});

/**
 * The caller's working directory, as the base for resolving its relative file paths.
 *
 * Tested here with an explicit platform rather than through `POST /v1/run`, and that is the whole
 * point of the test: `path.win32.isAbsolute('\\project')` is TRUE while POSIX's is false, so a
 * route test of the same thing passes on macOS and Linux whichever predicate the route uses — and
 * the Windows CI leg skips the entire `POST /v1/run` suite. A regression here would have been
 * invisible on all three legs. This is the third instance of that trap in this repository.
 */
describe('isUsableCwd', () => {
  it('refuses a Windows rooted path with no drive, which path.isAbsolute accepts', () => {
    for (const cwd of ['\\project', '\\project\\sub', '/project', '/project/sub']) {
      expect(path.win32.isAbsolute(cwd)).toBe(true);
      expect(isUsableCwd(cwd, 'win32')).toBe(false);
    }
  });

  it('accepts only a drive-qualified path or a UNC share on Windows', () => {
    for (const cwd of ['C:\\project', 'c:/project', 'Z:\\', '\\\\server\\share', '//server/share']) {
      expect(isUsableCwd(cwd, 'win32')).toBe(true);
    }
    for (const cwd of ['C:', 'C:work', 'work', './work', '', '\\\\', '\\\\\\x']) {
      expect(isUsableCwd(cwd, 'win32')).toBe(false);
    }
  });

  it('accepts an absolute POSIX path and refuses a relative one', () => {
    for (const cwd of ['/home/me/project', '/']) expect(isUsableCwd(cwd, 'linux')).toBe(true);
    for (const cwd of ['home/me', './work', '..', '', 'C:\\project']) {
      expect(isUsableCwd(cwd, 'linux')).toBe(false);
    }
  });

  it('refuses anything that is not a string, on either platform', () => {
    for (const platform of ['win32', 'linux'] as const) {
      for (const cwd of [undefined, null, 42, [], {}, ['/ok']]) {
        expect(isUsableCwd(cwd, platform)).toBe(false);
      }
    }
  });
});

/**
 * LOCAL VALIDATION, WITH NO CLUSTER AT ALL.
 *
 * This suite runs on every platform, including the Windows leg that starts no kubectl child, and
 * that is exactly what it is for: with no `targetId` the route resolves no target, runs nothing
 * and needs no kubectl, which is what "local validation is the default and must work with no
 * cluster" means in practice. The cluster-backed half is in `run.test.ts`, with the rest of the
 * suites that need a kubectl.
 */
describe('POST /v1/manifest, with no cluster', () => {
  const manifest = (payload: unknown) => post('/v1/manifest', payload);

  const POD = [
    'apiVersion: v1', 'kind: Pod', 'metadata:', '  name: web', 'spec:',
    '  containers:', '  - name: app', '    image: nginx', '',
  ].join('\n');

  it('parses, reports no schema, and invents no field errors', async () => {
    await serve();
    const r = await manifest({ text: POD });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.local).toBe(true);
    expect(b.documents).toHaveLength(1);
    expect(b.documents[0]).toMatchObject({ apiVersion: 'v1', kind: 'Pod', status: 'no-cluster' });
    // The whole point: no schema must degrade to plain YAML editing, not to a page of nonsense.
    expect(b.diagnostics).toEqual([]);
  });

  it('still reports a syntax error, which is the thing it can always answer', async () => {
    await serve();
    const b = (await manifest({ text: 'a: 1\n b: 2\n' })).json();
    expect(b.diagnostics.some((d: { severity: string }) => d.severity === 'error')).toBe(true);
  });

  it('runs no command and resolves no target: it answers with no run deps configured at all', async () => {
    // `serve()` passes no `run`, so `POST /v1/run` answers 503 here. This one still answers 200.
    await serve();
    expect((await post('/v1/run', { text: 'kubectl get pods' })).statusCode).toBe(503);
    expect((await manifest({ text: POD })).statusCode).toBe(200);
  });

  it('answers a completion request with a reason rather than an empty list', async () => {
    await serve();
    const text = 'apiVersion: v1\nkind: Pod\nspec:\n  ';
    const b = (await manifest({ text, offset: text.length })).json();
    expect(b.completion.items).toEqual([]);
    expect(b.completion.status).toBe('no-cluster');
    expect(b.completion.reason).toContain('plain YAML');
  });

  it('refuses a body that is not a manifest-shaped request', async () => {
    await serve();
    for (const bad of [{}, { text: 42 }, { text: POD, offset: -1 }, { text: POD, offset: 1.5 },
      { text: POD, targetId: 7 }, { text: POD, namespaces: 'default' },
      { text: POD, namespaces: ['Not A Namespace'] }, [1, 2]]) {
      const r = await manifest(bad);
      expect([JSON.stringify(bad), r.statusCode]).toEqual([JSON.stringify(bad), 400]);
    }
  });

  it('refuses a manifest past the analysis cap with a sentence, not a bare 413', async () => {
    await serve();
    const r = await manifest({ text: `# ${'x'.repeat(4 * 1024 * 1024)}` });
    expect([r.statusCode, r.json().error, r.json().reason]).toEqual([400, 'too-large', expect.stringContaining('up to 4 MB')]);
    // And everything below it gets there: in JSON this is twice as large.
    expect((await manifest({ text: `# ${'"'.repeat(4 * 1024 * 1024 - 100)}` })).statusCode).toBe(200);
  });

  it('names the command that applies it, which is another one for a large object', async () => {
    await serve();
    const configMap = (n: number): string => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: a\ndata:\n  a: ${'x'.repeat(n)}\n`;
    expect((await manifest({ text: configMap(10) })).json().applyWith).toBe('kubectl apply -f -');
    expect((await manifest({ text: configMap(300_000) })).json().applyWith).toBe('kubectl apply --server-side -f -');
  });

  it('answers 401 without the bearer, like every other route', async () => {
    await serve();
    const r = await app.inject({
      method: 'POST', url: '/v1/manifest', headers: { host: host() }, payload: { text: POD },
    });
    expect(r.statusCode).toBe(401);
  });

  it('answers 503 when a target is named and nothing can run', async () => {
    await serve();
    expect((await manifest({ text: POD, targetId: 'anything' })).statusCode).toBe(503);
  });
});

/**
 * The editor tab, against the real page bytes and the real vendor script.
 *
 * Same reasoning as the preferences window above: this is page code with no build step, so what
 * is checked is the file that ships. The rules here are the ones that would be expensive to
 * discover later -- a `<script src>` that bypasses the bearer, a worker that bypasses the CSP, a
 * parser that drifts from the engine's, or a confirmation that can be skipped.
 */
describe('the manifest editor, against the real page source', () => {
  it('loads Monaco with the bearer and never as a script src', async () => {
    const js = await pageCode();
    // The two vendored files are fetched, which `api`/`fetch` does with the Authorization header.
    expect(js).toContain("grab('/vendor/monaco/monaco.css')");
    expect(js).toContain("grab('/vendor/monaco/monaco.js')");
    // And inserted as text. A `src` on either would arrive at the engine with no bearer at all.
    expect(js).toContain('script.textContent = js');
    expect(js).toContain('style.textContent = css');
    expect(js).not.toMatch(/\.src\s*=\s*['"]\/vendor/);
  });

  /*
    THE PAGE HOLDS NO PARSER. The command bar keeps this rule and so does the editor: every
    suggestion, diagnostic and schema status is what POST /v1/manifest said. A second opinion
    about YAML in the page is a second opinion that can disagree with the one the engine will act
    on, which is the whole failure this avoids.
  */
  it('asks the engine for every suggestion and every diagnostic', async () => {
    const js = await pageCode();
    expect(js).toContain("api('POST', '/v1/manifest'");
    // No YAML in the page, by any spelling. (`JSON.parse` is not on this list: the page reads the
    // engine's own JSON answers, which is the opposite of forming a second opinion about them.)
    for (const sign of ['parseYaml', 'parseDocument', 'parseAllDocuments', 'yaml.parse', 'YAML.']) {
      expect([sign, js.includes(sign)]).toEqual([sign, false]);
    }
    // And the diagnostics it draws are the engine's, start to end: the page turns offsets into
    // positions and copies the message, and computes neither.
    expect(js).toContain('model.getPositionAt(d.start)');
    expect(js).toContain('message: d.message');
  });

  it('turns off the Monaco features that would want a worker or offer the buffer back', async () => {
    const js = await pageCode();
    // Word-based suggestions would offer words out of the document being edited -- in a manifest,
    // a value from somebody's stringData block, as a completion.
    expect(js).toContain("wordBasedSuggestions: 'off'");
    expect(js).toContain('links: false');
  });

  it('sends the manifest with no target when there is none, so the tab works with no cluster', async () => {
    const js = await pageCode();
    expect(js).toContain("...(state.targetId !== null ? { targetId: state.targetId } : {})");
  });
});

/** The vendor script, run for real. That a page can use what it makes is for `page/results.test.ts`. */
describe('vendor-monaco.mjs', () => {
  beforeAll(ensureVendored);

  it('makes one script that needs no other, with YAML as the only language', async () => {
    const js = await fs.readFile(path.join(vendorDir, 'monaco', 'monaco.js'), 'utf8');
    expect(js).toContain('self.monaco=');
    expect([js.includes('text/x-yaml'), js.includes('.tsx')]).toEqual([true, false]);
    // No workers, stated in the file itself rather than left to the CSP to refuse.
    expect(js).toContain('no web workers');
    // Either would be a request without the bearer.
    expect(js).not.toMatch(/\bimport\(["']/);
    expect(js).not.toContain('sourceMappingURL');
  });

  it('carries the licences beside the copy', async () => {
    const licence = await fs.readFile(path.join(vendorDir, 'monaco', 'LICENSE'), 'utf8');
    expect(licence).toContain('MIT');
    expect(licence).toContain('Microsoft');
    // Of what Microsoft took from others, such as its Markdown reader.
    expect(await fs.readFile(path.join(vendorDir, 'monaco', 'ThirdPartyNotices.txt'), 'utf8')).toContain('markedjs');
    expect(await fs.readFile(path.join(vendorDir, 'xterm', 'LICENSE'), 'utf8')).toContain('xterm.js authors');
  });
});

/**
 * The collection rail, against the real page source.
 *
 * Same reasoning as the two suites above: this is page code with no build step, so what is
 * asserted is the file that ships. The rules here are the ones that would be expensive to
 * discover later — a download that puts the bearer in a URL, a drag a keyboard cannot do, a
 * second opinion in the page about what an id may be, or a move that redraws the rail from the
 * order it had before the move.
 */
describe('the collection rail, against the real page source', () => {
  const pageDir = fileURLToPath(new URL('../public/', import.meta.url));
  const read = (name: string) => fs.readFile(path.join(pageDir, name), 'utf8');

  it('wires every control import, export and paging reach for', async () => {
    const html = await read('index.html');
    const js = await pageCode();
    const ids = ['importCollection', 'importFile', 'collectionPager', 'collectionPrev',
      'collectionNext', 'collectionCount'];
    for (const id of ids) {
      expect([id, js.includes(`$('${id}')`)]).toEqual([id, true]);
      expect([id, html.includes(`id="${id}"`)]).toEqual([id, true]);
    }
    // The grip's spoken description is a real element, or `aria-describedby` names nothing.
    expect(html).toContain('id="moveHint"');
    expect(js).toContain("'aria-describedby', 'moveHint'");
  });

  /**
   * Rule 1 of the page: the token lives in the closure and never in a URL. A download is the one
   * place that is easy to get wrong, because the obvious implementation is an `<a>` pointing at
   * the route — which a browser fetches with no Authorization header at all, so the only way to
   * make it work would be to put the token in the query string.
   */
  it('downloads an export through the bearer and never through a link to the route', async () => {
    const js = await pageCode();
    expect(js).toContain("api('GET', collUrl(summary.id) + '/file')");
    expect(js).toContain('URL.createObjectURL');
    expect(js).toContain("a.download = summary.id + '.yaml'");
    // No token in a URL, anywhere in the page.
    expect(js).not.toMatch(/[?&]token=/);
    // And no link whose href is the route itself.
    expect(js).not.toMatch(/\.href\s*=\s*collUrl/);
  });

  /**
   * What an id may be is the engine's answer and must not be re-decided here. The page offers the
   * filename's stem and reads `bad-id` off the refusal; a regex in this file testing the stem
   * would be a second authority, and the quiet one would be the wrong one.
   */
  it('lets the engine judge an imported filename rather than testing it in the page', async () => {
    const js = await pageCode();
    expect(js).toContain("r.body.error === 'bad-id'");
    const fn = functionNamed(js, 'importCollectionFile');
    // The one pattern the import path may hold is the one that takes the extension off the
    // filename. A character class or a `.test(` in here would be this page deciding what an id
    // may be, which is the engine's answer and must stay the only one.
    expect(fn).toContain('/\\.ya?ml$/i');
    expect(fn).not.toMatch(/\[A-Za-z|\[a-z|\[0-9|\.test\(/);
  });

  /** A drag a keyboard cannot do is a reorder a keyboard cannot do. Both end in one function. */
  it('moves an item from a drop and from the arrow keys, through one function', async () => {
    const js = await pageCode();
    const calls = [...js.matchAll(/await moveItem\(id, \{ itemId/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(js).toContain("grip.addEventListener('keydown'");
    expect(js).toContain("'ArrowUp', 'ArrowDown', 'Home', 'End'");
    // The grip is a real control with a name, not a styled span.
    expect(js).toContain("'aria-label', 'Move ' + item.name");
  });

  /**
   * The split that already shipped a bug once: `state.expanded` says a row is OPEN and
   * `state.open` holds what is drawn in it. Marking a collection expanded without reading the
   * file left an ingested collection showing "Reading…" for as long as the page stayed up. A move
   * changes the file and not the summary, so it has to force the same re-read.
   */
  it('re-reads the file after a move, not just the listing, on both paths out', async () => {
    const js = await pageCode();
    const fn = functionNamed(js, 'moveItem');
    // BOTH paths: the one that moved the item and the one that failed. Asserting the string is
    // merely present passed when the success path was changed to a cached read, because the
    // failure path above it still carried the forced one. Counted, and the cached spelling
    // refused outright.
    expect([...fn.matchAll(/openCollectionFile\(id, true\)/g)]).toHaveLength(2);
    expect(fn).not.toMatch(/openCollectionFile\(id,\s*(?:false|\))/);
    expect(fn).toContain('loadCollections()');
    expect(fn).toContain('r.body.reapplied');
  });

  /** A page of the directory, asked for as one, with what came back believed over what was sent. */
  it('asks for a window of the listing and pages by what the engine applied', async () => {
    const js = await pageCode();
    expect(js).toContain("'/v1/collections?offset=' + offset + '&limit=' + limit");
    expect(js).toContain('state.page = { offset: r.body.offset, limit: r.body.limit, total: r.body.total }');
  });
});

/**
 * Following a log, against the real page source. The page has no build step, so these read the
 * bytes the service serves. Each rule here is one that would be expensive to discover later: a page
 * with its own idea of what streams, a stream that reaches the DOM as markup, a token in a URL, or
 * a Stop button that leaves history saying the page vanished.
 */
describe('following a log, against the real page source', () => {
  /**
   * The line a stream ends on carries the port kubectl forwarded, from the ended frame -- the
   * frame is the page's window into the receipt's end facts. No line, no field, and no claim:
   * a stream that printed no Forwarding line says nothing about a port.
   */
  it('shows the port a forward bound on the line it ended with', async () => {
    const fn = functionNamed(await pageCode(), 'endFollow');
    expect(fn).toContain('ended.forwards');
    expect(fn).toContain("' · forwarded '");
  });

  /** The Receipt tab shows the same fact, and only when the frame carried one. */
  it('shows the forwarded port on the Receipt tab only when kubectl printed one', async () => {
    const fn = functionNamed(await pageCode(), 'showStreamReceipt');
    expect(fn).toContain('ended.forwards');
    expect(fn).toContain("'forwarded'");
  });

  /**
   * The history rail's row shows the port too, out of the listing's own summary: the stream
   * block travels in it, so a day later the row still says what the forward bound.
   */
  it('shows the port in the history row, from the summary the listing carries', async () => {
    const fn = functionNamed(await pageCode(), 'loadHistory');
    expect(fn).toContain('run.stream');
    expect(fn).toContain("'forwarded '");
  });

  /**
   * The transport comes from `POST /v1/command`, and the page keeps no rule of its own. `-f` is a
   * follow on `logs` and a filename on `get`, so a page deciding for itself would be a second
   * authority on a question whose answer depends on the verb, and the quiet one would be wrong.
   */
  it('asks the engine which transport, rather than looking for a flag itself', async () => {
    const js = await pageCode();
    expect(js).toContain('state.streams = view.streams === true;');
    // One place decides, and it reads the engine's answer and nothing else.
    expect(functionNamed(js, 'startFollow')).not.toMatch(/--follow|'-f'|"-f"/);
    expect(js.match(/state\.streams = /g)).toHaveLength(1);
  });

  /**
   * Rule 1 of this file, on a stream: the token travels in the `Authorization` header. An
   * `EventSource` cannot set one, which is why this is a `fetch` reading a chunked body -- the
   * token would otherwise have gone in the query string, where an access log keeps it.
   */
  /**
   * A stream on this page is the child's own bytes: it is the user's own screen, and nothing of it
   * is stored. The route's default stays redacted, for the caller that is not a person.
   */
  it('asks for the bytes as they are, from the one function that starts a stream', async () => {
    const js = await pageCode();
    expect(functionNamed(js, 'startFollow')).toContain("output: 'verbatim'");
    expect(js.match(/output: 'verbatim'/g)).toHaveLength(1);
  });

  it('carries the bearer in a header and never in the stream URL', async () => {
    const js = await pageCode();
    const fn = functionNamed(js, 'startFollow');
    expect(fn).toContain("Authorization: 'Bearer ' + token");
    expect(fn).toContain("fetch('/v1/stream'");
    // Not `?token=`, not `#token=`, and not an EventSource anywhere in the page.
    expect(fn).not.toMatch(/token=|token\s*\+\s*'/);
    // The comment in the page says why it is not one; what must not exist is the thing itself.
    expect(js).not.toContain('new EventSource');
    expect(js).not.toContain('new WebSocket');
  });

  /** Every reason the engine can give has words here, so no row ever reads as a code. */
  it('has plain words for every reason a stream can end with', async () => {
    const js = await pageCode();
    for (const reason of ['completed', 'stopped', 'disconnected', 'service-stopped', 'deadline']) {
      expect(js).toContain(`${reason.includes('-') ? `'${reason}'` : reason}:`);
    }
    // And for the receipt's own withheld reason, which is a fourth one.
    expect(js).toContain("'streamed':");
  });
});

describe('Helm in the service', () => {
  it('is read into the fields, with what is missing', async () => {
    await serve();
    const view = async (body: object) => (await post('/v1/command', body)).json();
    expect(await view({ text: 'helm upgrade web x/y -n shop' })).toMatchObject({
      parsed: { kind: 'structured', value: { verb: 'helm upgrade', name: 'web', kind: 'x/y', namespace: 'shop' } }, dispatched: { word: 'helm upgrade' }, streams: false, manifest: false, terminal: false,
    });
    expect(await view({ structured: { verb: 'helm history', name: 'web', namespace: 'shop', flags: [] } })).toMatchObject({ text: 'helm history web -n shop' });
    expect((await view({ text: 'helm upgrade web' })).needs).toMatch(/chart/);
    expect(await view({ text: 'helm upgrade web x/y -f -' })).toMatchObject({ manifest: true });
    expect(await view({ text: 'helm get manifest web | kubectl diff -f -' })).toMatchObject({ parsed: { value: { verb: 'helm get manifest' } }, rest: '| kubectl diff -f -', manifest: false });
    expect(await view({ text: 'kubectl get cm x -o yaml | helm template web x/y -f -' })).toMatchObject({ dispatched: { word: 'get' } });
    for (const text of ['helm', 'helm get', 'helm nonsense']) expect([text, await view({ text })]).toMatchObject([text, { argv: null, freezeError: expect.stringMatching(/helm/) }]);
  });

  it('is in the list of commands, with what its fields are for and whether it asks', async () => {
    await serve();
    const { commands } = (await get('/v1/commands')).json();
    const named = (verb: string) => commands.find((c: { verb: string }) => c.verb === verb);
    expect(named('helm upgrade')).toMatchObject({ takes: ['release', 'chart'], fields: true, asks: true, manifest: false });
    expect(named('helm list')).toMatchObject({ takes: [], fields: true, asks: false, output: true });
    expect(named('helm uninstall').output).toBe(false);
    expect(named('helm repo add')).toMatchObject({ fields: false, asks: true });
    expect(named('get')).not.toHaveProperty('takes');
  });

  it('is downloaded when somebody asks for it, and only then', async () => {
    const calls: string[] = [];
    const helm = { path: '/c/helm/v4.3.3/helm', version: 'v4.3.3', managed: true, sha256: 'a'.repeat(64), signature: 'unavailable' as const };
    let here = false;
    await serve({ helm: {
      installed: async () => (here ? helm : undefined),
      install: async () => { calls.push('install'); here = true; return helm; },
      remove: async () => { calls.push('remove'); here = false; },
    } });
    expect((await get('/v1/helm')).json()).toEqual({ installed: null });
    expect(calls).toEqual([]);
    expect((await post('/v1/helm/install', {})).json()).toEqual({ installed: { version: 'v4.3.3', path: helm.path, signature: 'unavailable' } });
    expect((await get('/v1/helm')).json().installed.version).toBe('v4.3.3');
    expect((await post('/v1/helm/remove', {})).json()).toEqual({ installed: null });
    await app.close();
    await serve({ helm: { installed: async () => undefined, install: async () => { throw new Error('could not reach get.helm.sh: ENOTFOUND'); }, remove: async () => {} } });
    const no = await post('/v1/helm/install', {});
    expect([no.statusCode, no.json()]).toEqual([502, { error: 'install-failed', reason: 'could not reach get.helm.sh: ENOTFOUND' }]);
    await app.close();
    await serve();
    expect((await get('/v1/helm')).statusCode).toBe(503);
  });
});

describe('POST /v1/command says which transport a command needs', () => {
  beforeEach(async () => { await serve(); });

  /*
   * The page asks rather than deciding. There are two routes now, and a page with its own rule for
   * which one to use would be a second answer to a question `streamsOutput` already answers -- on a
   * flag whose meaning depends on the verb it is on.
   */
  it('marks the shapes that stream, and everything else as not', async () => {
    const view = async (text: string) => (await post('/v1/command', { text })).json() as { streams: boolean };
    expect((await view('kubectl logs -f web-1')).streams).toBe(true);
    expect((await view('kubectl logs --follow web-1')).streams).toBe(true);
    // The verb-driven shape: a forward is the stream, no flag asked for it.
    expect((await view('kubectl port-forward pod/web-1 8080:80')).streams).toBe(true);
    expect((await view('kubectl logs web-1')).streams).toBe(false);
    expect((await view('kubectl get pods')).streams).toBe(false);
    // `-f` is a filename here, not a follow.
    expect((await view('kubectl apply -f /tmp/x.yaml')).streams).toBe(false);
  });

  it('and which of those somebody has to stop', async () => {
    const endless = async (text: string) => ((await post('/v1/command', { text })).json() as { endless: boolean }).endless;
    for (const text of ['logs -f web-1', 'get pods -w', 'port-forward pod/web-1 8080:80']) expect(await endless(text)).toBe(true);
    for (const text of ['wait pod/web-1 --for=condition=Ready', 'rollout status deploy/web', 'drain node-1', 'get pods', 'logs web-1']) {
      expect(await endless(text)).toBe(false);
    }
  });

  it('answers false rather than failing for text that is not a command line yet', async () => {
    const r = await post('/v1/command', { text: 'kubectl logs -f "unclosed' });
    expect(r.statusCode).toBe(200);
    expect(r.json().streams).toBe(false);
    expect(r.json().freezeError).toBeTruthy();
  });
});
